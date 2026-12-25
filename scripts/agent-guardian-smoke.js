"use strict";
// The Local Agent on Windows starts again after a crash, and only then
// (src/agentGuardian.js). The scheduled task itself is never touched here.

const assert = require("assert");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { MAX_RESTARTS, RESTART_WINDOW_MS, mayRestart, parseTaskRow, restartAgent } = require("../src/agentGuardian");

const ROOT = path.join(__dirname, "..");
const executable = "C:\\Program Files\\AnxOS\\AnxOS Control Center.exe";
const temporary = [];
const configFolder = () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "anxhost-guardian-"));
  temporary.push(folder);
  return folder;
};
const writeRecord = (configDir, record) => fs.writeFileSync(path.join(configDir, "agent-process.json"), JSON.stringify(record));
const taskRow = ({ lastResult = "-2147483645", command = `${executable} --agent` } = {}) =>
  `\r\n"PC","\\AnxOSAgent","N/A","Ready","Interactive only","24/12/2026 17:38:16","${lastResult}","N/A","${command}","C:\\Program Files\\AnxOS"\r\n`;

// Returns the outcome and how often the task was run.
async function outcomeOf({ configDir = configFolder(), record = { pid: 100, stopped: false }, row = taskRow(), startsAtRun = 1 } = {}) {
  if (record) writeRecord(configDir, record);
  let runs = 0;
  const outcome = await restartAgent({
    configDir,
    agentPid: 100,
    executable,
    wait: async () => {},
    run: async ([verb]) => {
      if (verb === "/Query") return { ok: Boolean(row), stdout: row };
      runs += 1;
      if (runs === startsAtRun) writeRecord(configDir, { pid: 200, stopped: false });
      return { ok: true, stdout: "" };
    },
  });
  return { outcome, runs };
}

async function checkDecisions() {
  assert.deepStrictEqual(await outcomeOf(), { outcome: "restarted", runs: 1 }, "a crashed Agent must be started again");
  assert.deepStrictEqual(await outcomeOf({ startsAtRun: 2 }), { outcome: "restarted", runs: 2 }, "a start Windows ignored must be repeated");
  assert.deepStrictEqual(await outcomeOf({ startsAtRun: 99 }), { outcome: "not-started", runs: 3 }, "starting must not be tried forever");
  assert.deepStrictEqual(await outcomeOf({ record: { pid: 100, stopped: true } }), { outcome: "stopped-on-purpose", runs: 0 }, "an Agent that was asked to stop must stay stopped");
  assert.deepStrictEqual(await outcomeOf({ row: taskRow({ lastResult: "267014" }) }), { outcome: "stopped-on-purpose", runs: 0 }, "an ended task must stay ended");
  assert.deepStrictEqual(await outcomeOf({ record: { pid: 300, stopped: false } }), { outcome: "already-running", runs: 0 }, "an Agent that is back must not be started twice");
  assert.deepStrictEqual(await outcomeOf({ row: taskRow({ command: "D:\\Other\\AnxOS Control Center.exe --agent" }) }), { outcome: "other-task", runs: 0 }, "another installation's task must not be run");
  assert.deepStrictEqual(await outcomeOf({ row: "" }), { outcome: "other-task", runs: 0 }, "an uninstalled task must not be run");
}

async function checkCrashLoop() {
  const configDir = configFolder();
  for (let crash = 1; crash <= MAX_RESTARTS; crash += 1) assert.strictEqual((await outcomeOf({ configDir })).outcome, "restarted");
  assert.deepStrictEqual(await outcomeOf({ configDir }), { outcome: "gave-up", runs: 0 }, "an Agent that keeps crashing must not be started forever");
  assert.strictEqual(mayRestart(configDir, Date.now() + RESTART_WINDOW_MS + 1000), true, "old crashes must not count");
}

function checkTaskRow() {
  assert.deepStrictEqual(parseTaskRow(taskRow({ lastResult: "1", command: '""C:\\A B\\x.exe"" --agent' })), { lastResult: "1", command: '"C:\\A B\\x.exe" --agent' });
  assert.deepStrictEqual(parseTaskRow("ERROR: The system cannot find the file specified."), { lastResult: null, command: "" });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function goneWithin(pid, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (!isAlive(pid)) return true;
  return false;
}

// Real processes. The task name doesn't exist, so nothing can be started.
async function guardianOf(command) {
  const agent = spawn(process.execPath, ["-e", `
    const guardian = require(${JSON.stringify(path.join(ROOT, "src", "agentGuardian.js"))}).startGuardian({ taskName: "AnxHostGuardianSmokeNoSuchTask" });
    console.log(guardian.pid);
    process.stdin.once("data", () => process.exit(0));
  `], { env: { ...process.env, ANXHUB_CONFIG_DIR: configFolder() }, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const pid = Number(await new Promise((resolve) => agent.stdout.once("data", resolve)));
  assert(pid > 0 && isAlive(pid), "the guardian must run beside the Agent");
  await sleep(1000);
  const ended = new Promise((resolve) => agent.once("exit", resolve));
  command(agent);
  await ended;
  return pid;
}

async function checkProcesses() {
  const [crashed, stopped] = await Promise.all([
    guardianOf((agent) => agent.kill("SIGKILL")).then(async (pid) => {
      await sleep(500);
      const survived = isAlive(pid);
      return { survived, gone: await goneWithin(pid, 30000) };
    }),
    guardianOf((agent) => agent.stdin.write("stop\n")).then((pid) => goneWithin(pid, 2000)),
  ]);
  assert.strictEqual(crashed.survived, true, "the guardian must outlive a crashed Agent");
  assert.strictEqual(crashed.gone, true, "the guardian must end once it has decided");
  assert.strictEqual(stopped, true, "a normal exit must end the guardian at once");
}

function checkAgentMode() {
  const main = fs.readFileSync(path.join(ROOT, "main.js"), "utf8").replace(/\r\n/g, "\n");
  const early = main.match(/\nif \(agentMode\) \{\n[\s\S]*?\n\}\n/)?.[0] || "";
  for (const part of ["app.disableHardwareAcceleration()", 'appendSwitch("disable-gpu")', 'appendSwitch("in-process-gpu")']) {
    assert(early.includes(part), `Agent mode must start no GPU helper: ${part}`);
  }
  const ready = main.slice(main.indexOf("app.whenReady().then(async () => {\n  if (agentMode) {"));
  const agentStart = ready.indexOf("require(agentControl._test.getAgentScript())");
  const guardianStart = ready.indexOf("startGuardian()");
  assert(agentStart > 0 && guardianStart > agentStart && guardianStart < ready.indexOf("    return;\n"), "Agent mode must start the guardian");
  assert(/agentGuardian\\\.js/.test(fs.readFileSync(path.join(ROOT, "windows", "install-agent-task.ps1"), "utf8")), "Setup must stop the guardian with the Agent");
}

(async () => {
  try {
    checkAgentMode();
    checkTaskRow();
    await checkDecisions();
    await checkCrashLoop();
    await checkProcesses();
    console.log("Agent guardian smoke checks passed.");
  } finally {
    for (const folder of temporary) fs.rmSync(folder, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
