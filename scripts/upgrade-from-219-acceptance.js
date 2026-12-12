#!/usr/bin/env node
"use strict";

// Build 220-G: a disposable Build 219 -> Build 220 update with a running server
// (ANXH-BL-8). The Agent that is stopped is the real Build 219 one, from its
// release tag; the one that takes over is this checkout's. Both use the same
// temporary folders, as an installed Helper does. Nothing on this PC is
// installed, no startup task is looked at, and no other Agent is contacted.
//
//   V1 the update can see the running server and can ask its Helper to stop it
//   V2 the server saves through its own stop command; the Helper reports it
//   V3 a program that AnxHost doesn't manage keeps running
//   V4 saved data, settings and backups' folder are the same files afterwards
//   V5 Build 220 starts the server again only if it starts with the computer,
//      and it goes on from what it had saved
//   V6 a server that ignores the stop command is closed; Build 219 counts it as
//      stopped, and the update doesn't present that as a confirmed save
//   V7 the same two failures under Build 220: a save that fails and one that
//      times out are both counted as not saved, and the Console says why
//   V8 a Helper of Build 219 whose update was cut off starts again unharmed
//
// The stop runs through the same code Setup uses: the functions of the installed
// Build 219's own install-agent-task.ps1 on Windows.
//
// Usage: node scripts/upgrade-from-219-acceptance.js [--tag=v2.0-build219]

const assert = require("assert");
const childProcess = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const path = require("path");
const { pinAgentRoots } = require("../test-helpers/pin-agent-roots");
const { waitForAgentReady } = require("./test-helpers/agent-readiness");
const { requestAgentStop } = require("../src/shared/agentStopRequest");

const ROOT = path.resolve(__dirname, "..");
const TAG = (process.argv.find((arg) => arg.startsWith("--tag=")) || "--tag=v2.0-build219").slice(6);
const windows = process.platform === "win32";
const smokeRoot = pinAgentRoots("anx-upgrade-219-");
const configDir = process.env.ANXHUB_CONFIG_DIR;
const instanceRoot = process.env.AGENT_INSTANCE_ROOT;
const backups = path.join(smokeRoot, "backups");
const TOKEN = `anxos_${"u".repeat(40)}`;
const children = new Set();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const read = (file) => fs.readFileSync(file, "utf8");
const recordPath = path.join(configDir, "agent-process.json");

let passed = 0;
const pass = (id, text) => { passed += 1; console.log(`PASS ${id} ${text}`); };

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

function extractRelease() {
  const base = path.join(smokeRoot, "build-219");
  fs.mkdirSync(base);
  const archive = path.join(smokeRoot, "build-219.tar");
  childProcess.execFileSync("git", ["-c", "core.autocrlf=false", "archive", "--format=tar", "-o", archive, TAG, "agent", "src", "windows/install-agent-task.ps1", "package.json", "release.json"], { cwd: ROOT });
  childProcess.execFileSync(windows ? path.join(process.env.SystemRoot, "System32", "tar.exe") : "tar", ["-xf", archive, "-C", base]);
  for (const modules of ["node_modules", path.join("agent", "node_modules")]) {
    const source = path.join(ROOT, modules);
    if (fs.existsSync(source)) fs.symlinkSync(fs.realpathSync(source), path.join(base, modules), "junction");
  }
  return base;
}

let agentPort = null;
async function startAgent(root) {
  agentPort = agentPort || await freePort();
  for (const dir of [configDir, instanceRoot, backups]) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(path.join(configDir, "agent.json"))) fs.writeFileSync(path.join(configDir, "agent.json"), JSON.stringify({ backendMode: "agent", agentUrl: `http://127.0.0.1:${agentPort}`, agentToken: TOKEN }));
  const env = { ...process.env, ANXHUB_AGENT_CONFIG_PATH: path.join(configDir, "agent.json"), AGENT_ENROLLMENT_PATH: path.join(configDir, "enrollment.json"), AGENT_IDENTITY_PATH: path.join(smokeRoot, "device-identity.json"), AGENT_HOST: "127.0.0.1", AGENT_PORT: String(agentPort), AGENT_BACKUP_ROOT: backups, ANXOS_LOG_DIR: path.join(smokeRoot, "logs"), ANXOS_TEST_STOP_REQUESTS: "1" };
  delete env.AGENT_URL;
  delete env.ANXOS_AGENT_RUNTIME_CONFIG;
  const child = childProcess.spawn(process.execPath, [path.join(root, "agent", "src", "server.js")], { cwd: path.join(root, "agent"), env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  children.add(child);
  child.exited = new Promise((resolve) => child.once("exit", (code, signal) => { children.delete(child); resolve({ code, signal }); }));
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const url = `http://127.0.0.1:${agentPort}`;
  await waitForAgentReady({ label: path.basename(root), child, stderr: () => output, probe: async () => (await fetch(`${url}/api/v1/health`)).ok });
  const api = async (method, route, body) => {
    const response = await fetch(`${url}${route}`, { method, headers: { "x-agent-token": TOKEN, ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  return { child, api };
}

// A stand-in game server with a world: it counts its starts and its unsaved
// changes, and writes them only when it is told to stop. "refuse" ends with an
// error instead of saving, "ignore" never answers.
const SERVER = `
const fs=require("fs");const mode=process.argv[2];
const world=JSON.parse(fs.readFileSync("world.json","utf8"));world.starts+=1;
console.log("Loaded world, day "+world.day);console.log('Done (0.1s)! For help, type "help"');
fs.writeFileSync("session.txt",String(process.pid));world.day+=1;
process.stdin.on("data",(chunk)=>{if(!/stop/.test(String(chunk)))return;
  if(mode==="ignore")return;
  if(mode==="refuse"){console.error("java.io.IOException: No space left on device");setTimeout(()=>process.exit(1),200);return;}
  setTimeout(()=>{fs.writeFileSync("world.json",JSON.stringify(world));console.log("All dimensions are saved");process.exit(0)},600)});
process.on("SIGTERM",()=>{});setInterval(()=>{},1000);`;

async function createServer(api, id, mode, extra = {}) {
  const created = await api("POST", "/api/v1/instances", { id, displayName: id, type: "custom-command", tags: ["minecraft"], gameFamily: "minecraft", executable: "node", args: ["server.js", mode], workingDirectory: "data", restartPolicy: "never", startupTimeoutMs: 20000, shutdownTimeoutMs: mode === "ignore" ? 2000 : 15000, ...extra });
  assert.strictEqual(created.status, 201, JSON.stringify(created.body));
  const folder = path.join(instanceRoot, id, "data");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "server.js"), SERVER);
  fs.writeFileSync(path.join(folder, "world.json"), JSON.stringify({ seed: "known-seed-219", day: 41, starts: 0 }));
  fs.writeFileSync(path.join(folder, "builds.dat"), crypto.createHash("sha256").update(id).digest("hex").repeat(2000));
  return folder;
}

async function status(api, id) {
  return (await api("GET", `/api/v1/instances/${id}/status`)).body?.instance || {};
}

async function until(test, label, ms = 60000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await test();
    if (value) return value;
    assert(Date.now() < deadline, `timed out waiting for ${label}`);
    await wait(250);
  }
}

async function startServer(api, id) {
  const started = await api("POST", `/api/v1/instances/${id}/start`, {});
  assert.strictEqual(started.status, 200, JSON.stringify(started.body));
  await until(async () => (await status(api, id)).healthy === true, `${id} to be ready`);
}

// What Setup runs: the installed build's own script (its two functions only, so
// no startup task and no other process on this PC is looked at).
async function stopLikeSetup(base) {
  if (!windows) return requestAgentStop({ configDir, executable: process.execPath });
  const harness = "$ErrorActionPreference='Stop';$t=$null;$e=$null;$ast=[Management.Automation.Language.Parser]::ParseFile($env:ANX_PS1,[ref]$t,[ref]$e);if($e.Count){throw $e[0].Message};$ast.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Request-AgentStop'},$true)|ForEach-Object{. ([scriptblock]::Create($_.Extent.Text))};Request-AgentStop -ConfigDirectory $env:ANX_CFG -ExpectedExecutable $env:ANX_EXE";
  const env = { ...process.env, ANX_PS1: path.join(base, "windows", "install-agent-task.ps1"), ANX_CFG: configDir, ANX_EXE: process.execPath };
  delete env.PSModulePath;
  const out = await new Promise((resolve, reject) => childProcess.execFile("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", harness], { env, timeout: 120000 }, (error, stdout, stderr) => (error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(stdout.trim()))));
  const match = /^graceful servers=(\d+) failed=(\d+)$/.exec(out);
  return { stopped: Boolean(match), said: out, servers: match ? Number(match[1]) : null, failed: match ? Number(match[2]) : null };
}

function fingerprint(folder, skip = []) {
  const hash = crypto.createHash("sha256");
  for (const name of fs.readdirSync(folder, { recursive: true }).map(String).sort()) {
    const file = path.join(folder, name);
    if (skip.includes(path.basename(name)) || !fs.statSync(file).isFile()) continue;
    hash.update(name).update(fs.readFileSync(file));
  }
  return hash.digest("hex");
}

async function main() {
  const base = extractRelease();
  console.log(`Build 219 Agent from ${TAG} (${childProcess.execFileSync("git", ["rev-parse", `${TAG}^{commit}`], { cwd: ROOT, encoding: "utf8" }).trim()})`);

  // A program that has nothing to do with AnxHost.
  const bystander = childProcess.spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore", windowsHide: true });
  children.add(bystander);

  let old = await startAgent(base);
  const daily = await createServer(old.api, "survival", "save", { autoStart: true });
  const weekend = await createServer(old.api, "weekend", "save");
  await startServer(old.api, "survival");
  await startServer(old.api, "weekend");
  fs.writeFileSync(path.join(backups, "kept.txt"), "a backup folder from before");

  const record = JSON.parse(read(recordPath));
  assert.deepStrictEqual([record.pid, record.stopped], [old.child.pid, false], "Setup finds the Helper's own record");
  const running = (await old.api("GET", "/api/v1/instances")).body.instances.filter((entry) => entry.state === "Running").map((entry) => entry.id).sort();
  assert.deepStrictEqual(running, ["survival", "weekend"]);
  pass("V1", "the running servers and the Helper that can stop them are visible before the update");

  const before = fingerprint(daily, ["world.json", "session.txt"]);
  const stopped = await stopLikeSetup(base);
  assert.deepStrictEqual([stopped.stopped, stopped.servers, stopped.failed], [true, 2, 0], JSON.stringify(stopped));
  assert.deepStrictEqual(await old.child.exited, { code: 0, signal: null });
  for (const folder of [daily, weekend]) assert.deepStrictEqual(JSON.parse(read(path.join(folder, "world.json"))), { seed: "known-seed-219", day: 42, starts: 1 }, "the day that was only in memory is on disk");
  pass("V2", "both servers saved what was only in memory, then the Helper ended normally");
  assert.strictEqual(bystander.exitCode, null);
  pass("V3", "a program AnxHost doesn't manage kept running");

  const oldIds = fs.readdirSync(instanceRoot).filter((name) => fs.existsSync(path.join(instanceRoot, name, "config.json"))).sort();
  let next = await startAgent(ROOT);
  await until(async () => (await status(next.api, "survival")).healthy === true, "survival to start with the new build");
  const listed = (await next.api("GET", "/api/v1/instances")).body.instances;
  assert.deepStrictEqual(listed.map((entry) => entry.id).sort(), oldIds);
  assert.strictEqual(fingerprint(daily, ["world.json", "session.txt"]), before, "the server's other files are untouched");
  assert.strictEqual(read(path.join(backups, "kept.txt")), "a backup folder from before");
  assert.strictEqual((await next.api("GET", "/api/v1/health")).status, 200);
  pass("V4", "the same servers, files and backups are there under Build 220");

  const log = (await next.api("GET", "/api/v1/instances/survival/logs?limit=50")).body;
  assert.ok(JSON.stringify(log).includes("Loaded world, day 42"), "it goes on from the saved day");
  assert.strictEqual((await status(next.api, "weekend")).state, "Stopped", "a server that doesn't start with the computer stays stopped");
  pass("V5", "the server that starts with the computer is back where it was; the other one waits");
  assert.strictEqual((await stopLikeSetup(ROOT)).stopped, true);
  await next.child.exited;

  // Build 219 again, with a server that won't stop.
  const ignoring = await (async () => {
    old = await startAgent(base);
    await until(async () => (await status(old.api, "survival")).healthy === true, "survival under Build 219");
    const folder = await createServer(old.api, "stubborn", "ignore");
    await startServer(old.api, "stubborn");
    return folder;
  })();
  const closed = await stopLikeSetup(base);
  await old.child.exited;
  assert.strictEqual(JSON.parse(read(path.join(ignoring, "world.json"))).day, 41, "its last day was lost");
  assert.deepStrictEqual([closed.servers, closed.failed], [2, 0], "this is what Build 219 says, and it is wrong");
  assert.notStrictEqual(JSON.parse(read(recordPath)).countsUnsaved, true, "so Setup shows the save as not confirmed");
  pass("V6", "Build 219 counts a closed server as stopped; its record lets the update say that isn't confirmed");

  // The same failures with Build 220's Agent.
  next = await startAgent(ROOT);
  await until(async () => (await status(next.api, "survival")).healthy === true, "survival under Build 220");
  const refusing = await createServer(next.api, "full-disk", "refuse");
  await startServer(next.api, "full-disk");
  await startServer(next.api, "stubborn");
  const honest = await stopLikeSetup(ROOT);
  await next.child.exited;
  assert.deepStrictEqual([honest.servers, honest.failed], [3, 2], JSON.stringify(honest));
  assert.strictEqual(JSON.parse(read(recordPath)).countsUnsaved, true);
  assert.strictEqual(JSON.parse(read(path.join(refusing, "world.json"))).day, 41);
  const consoleOf = (id) => fs.readdirSync(path.join(instanceRoot, id), { recursive: true }).map((name) => path.join(instanceRoot, id, String(name))).filter((file) => /\.(log|jsonl|ndjson)$/.test(file)).map(read).join("\n");
  assert.match(consoleOf("full-disk"), /stopped with error code 1\. Its last save may be incomplete/);
  assert.match(consoleOf("stubborn"), /did not stop within 2 s of .*so it was closed/);
  pass("V7", "a save that failed and one that timed out are both reported, with the reason in the Console");

  // An update that stops after the Helper was asked, before anything was replaced.
  old = await startAgent(base);
  await until(async () => (await status(old.api, "survival")).healthy === true, "survival after a cut-off update");
  const world = JSON.parse(read(path.join(daily, "world.json")));
  assert.ok(world.day > 42 && world.seed === "known-seed-219", JSON.stringify(world));
  await stopLikeSetup(base);
  await old.child.exited;
  pass("V8", "an update that was cut off leaves a Build 219 Helper that starts and resumes its server");

  console.log(`upgrade-from-219-acceptance passed (${passed} checks)`);
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
}).finally(async () => {
  // Only processes this run started.
  for (const child of children) { try { child.kill("SIGKILL"); } catch {} }
  for (const id of fs.existsSync(instanceRoot) ? fs.readdirSync(instanceRoot) : []) {
    try { if (JSON.parse(read(path.join(instanceRoot, id, "config.json"))).pid) process.kill(Number(read(path.join(instanceRoot, id, "data", "session.txt"))), "SIGKILL"); } catch {}
  }
  await wait(300);
  // Links first, so clean-up can never reach this checkout's own folders.
  for (const modules of ["node_modules", path.join("agent", "node_modules")]) { try { fs.unlinkSync(path.join(smokeRoot, "build-219", modules)); } catch {} }
  try { fs.rmSync(smokeRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
  process.exit(process.exitCode || 0);
});
