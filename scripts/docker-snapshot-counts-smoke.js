#!/usr/bin/env node
"use strict";

// Docker page counts (Running, Stopped, Images, Volumes), followed the whole
// way: the docker program's output -> the shared snapshot -> the Agent's real
// route handler over HTTP -> agentClient -> the tile expressions in app.js.
// Only the docker program is faked, so this runs on any host and never reads
// or touches a real container.
//   C1 an Agent's counts reach every tile (they were dropped by agentClient)
//   C2 a real zero is shown as 0
//   C3 a read that failed is unknown ("—"), never 0; the rest still show
//   C4 an Agent that sends no counts: Stopped comes from the container list,
//      Images and Volumes stay "—"
//   C5 the same on This PC, which skips agentClient
//   C6 the health diagnostics don't record an unknown count as 0
// The selected container's details (ANXH-BL-3), followed the same way:
//   C7 Health and Restart policy are Docker's real values, per container
//   C8 "none", "not read yet", "couldn't be read" and "unhealthy" read differently
//   C9 a late reply for another container or computer never fills the panel
//   C10 a remote container keeps its health, labels and storage
// Run: node scripts/docker-snapshot-counts-smoke.js

const assert = require("assert");
const childProcess = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const vm = require("vm");

const root = path.resolve(__dirname, "..");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "anx-docker-counts-"));
process.env.ANXHUB_CONFIG_DIR = path.join(temp, "config");
process.env.ANXHUB_LOG_DIR = path.join(temp, "logs");
// Any file that exists: the lookup only checks the path, and nothing runs it.
process.env.DOCKER_BINARY = process.execPath;

// The docker program. `state` holds the rows each read prints, or an Error.
let state = {};
const lines = (rows) => rows.map((row) => JSON.stringify(row)).join("\n");
childProcess.execFile = function fakeExecFile(command, args, options, callback) {
  const key = args[0] === "volume" || args[0] === "network" || args[0] === "system" || args[0] === "compose" ? `${args[0]} ${args[1]}` : args[0];
  const replies = {
    "--version": "Docker version 27.0.0, build abc",
    info: "Server Version: 27.0.0",
    "compose version": "2.29.0",
    ps: state.containers,
    stats: [],
    images: state.images,
    "volume ls": state.volumes,
    "network ls": state.networks,
    "system df": [],
    inspect: state.inspect instanceof Error ? state.inspect : JSON.stringify((state.inspect || []).filter((entry) => entry.Id.startsWith(args[1]))),
  };
  const reply = replies[key];
  setImmediate(() => {
    if (reply === undefined) callback(new Error(`unexpected docker ${args.join(" ")}`), "", "");
    else if (reply instanceof Error) callback(reply, "", reply.message);
    else callback(null, Array.isArray(reply) ? lines(reply) : reply, "");
  });
  return { kill() {} };
};

// Loaded after the fake: they bind execFile at require time.
const dockerService = require(path.join(root, "src/shared/dockerService"));
const { handleDocker } = require(path.join(root, "agent/src/routes/docker"));
const agentClient = require(path.join(root, "src/services/agentClient"));

const container = (id, running) => ({ ID: id.repeat(64).slice(0, 64), Names: id, Image: "nginx", Status: running ? "Up 2 hours" : "Exited (0) 3 hours ago", State: running ? "running" : "exited", Ports: "" });
const images = (count) => Array.from({ length: count }, (_, index) => ({ ID: `sha256:${index}`, Repository: `repo${index}`, Tag: "latest", Size: "10MB" }));
const volumes = (count) => Array.from({ length: count }, (_, index) => ({ Name: `volume${index}`, Driver: "local" }));
const networks = (count) => Array.from({ length: count }, (_, index) => ({ ID: `n${index}`, Name: `net${index}`, Driver: "bridge", Scope: "local" }));
const healthy = () => ({ containers: [container("a", true), container("b", true), container("c", false)], images: images(4), volumes: volumes(2), networks: networks(3) });

// The page's own expressions, taken from renderDockerSnapshot.
const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
function tiles(snapshot) {
  const start = appSource.indexOf("function renderDockerSnapshot(snapshot)");
  const body = appSource.slice(start, appSource.indexOf("\n}", start));
  const statements = body.split(/\r?\n/).filter((line) => /^\s*setField\("docker(Running|Stopped|Total)Containers"|^\s*setField\("docker(Images|Volumes)"/.test(line));
  assert.strictEqual(statements.length, 5, "the five count tiles are rendered in renderDockerSnapshot");
  const fields = {};
  vm.runInNewContext(statements.join("\n"), { snapshot, dockerWorkspaceState: { countsAvailable: true }, setField: (name, value) => { fields[name] = value; }, Number });
  return { running: fields.dockerRunningContainers, stopped: fields.dockerStoppedContainers, total: fields.dockerTotalContainers, images: fields.dockerImages, volumes: fields.dockerVolumes };
}

let override = null;
const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  const reply = override && url.pathname === "/api/v1/docker/snapshot" ? { statusCode: 200, body: override } : await handleDocker(request, url);
  response.writeHead(reply.statusCode, { "content-type": "application/json" });
  response.end(JSON.stringify(reply.body));
});

const results = [];
async function check(id, name, fn) {
  try {
    await fn();
    results.push(true);
    console.log(`PASS ${id} ${name}`);
  } catch (error) {
    results.push(false);
    console.log(`FAIL ${id} ${name}\n  ${error.message}`);
  }
}

async function run() {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const config = { agentUrl: `http://127.0.0.1:${server.address().port}`, agentToken: "test-token-docker-counts" };
  const throughAgent = async (next) => {
    state = next;
    dockerService._test.resetDockerProbeCache();
    return agentClient.getDockerSnapshot(config);
  };

  await check("C1", "an Agent's counts reach every tile", async () => {
    const snapshot = await throughAgent(healthy());
    assert.strictEqual(snapshot.containers.length, 3);
    assert.deepStrictEqual(tiles(snapshot), { running: 2, stopped: 1, total: 3, images: 4, volumes: 2 });
    assert.strictEqual(snapshot.summary.networks, 3);
  });
  await check("C2", "a real zero is shown as 0", async () => {
    const snapshot = await throughAgent({ containers: [], images: [], volumes: [], networks: networks(3) });
    assert.deepStrictEqual(tiles(snapshot), { running: 0, stopped: 0, total: 0, images: 0, volumes: 0 });
  });
  await check("C3", "a failed read is unknown, never 0", async () => {
    const timedOut = Object.assign(new Error("command timed out"), { killed: true, signal: "SIGTERM" });
    const snapshot = await throughAgent({ ...healthy(), images: timedOut, volumes: timedOut, networks: timedOut });
    assert.deepStrictEqual(tiles(snapshot), { running: 2, stopped: 1, total: 3, images: "—", volumes: "—" });
    assert.strictEqual(snapshot.summary.networks, null);
  });
  await check("C4", "an Agent that sends no counts", async () => {
    override = { installed: true, daemonRunning: true, containers: healthy().containers };
    const snapshot = await throughAgent(healthy());
    override = null;
    assert.deepStrictEqual(tiles(snapshot), { running: 2, stopped: 1, total: 3, images: "—", volumes: "—" });
  });
  await check("C5", "This PC reports the same way", async () => {
    dockerService._test.resetDockerProbeCache();
    state = healthy();
    assert.deepStrictEqual(tiles(await dockerService.getDockerSnapshot()), { running: 2, stopped: 1, total: 3, images: 4, volumes: 2 });
    state = { ...healthy(), images: new Error("boom"), volumes: new Error("boom") };
    assert.deepStrictEqual(tiles(await dockerService.getDockerSnapshot()), { running: 2, stopped: 1, total: 3, images: "—", volumes: "—" });
  });
  await check("C6", "health diagnostics keep unknown counts unknown", async () => {
    const start = appSource.indexOf("function captureDockerDiagnostics(");
    const source = appSource.slice(start, appSource.indexOf("\n}", start) + 2);
    let captured = null;
    const context = {
      latestDockerSnapshot: null,
      dockerWorkspaceState: { key: "ready", ready: true },
      getDesktopApiState: () => ({ api: { diagnostics: { capture: (payload) => { captured = payload.dockerHealth; return Promise.resolve(); } } } }),
      getSelectedNodeId: () => "node",
      getSelectedNode: () => null,
      getDockerContainers: (snapshot) => snapshot?.containers || [],
    };
    vm.runInNewContext(`${source}; capture = captureDockerDiagnostics;`, context);
    context.capture(await throughAgent({ ...healthy(), images: new Error("boom"), volumes: new Error("boom") }));
    assert.strictEqual(captured.imageCount, null);
    assert.strictEqual(captured.volumeCount, null);
    assert.strictEqual(captured.networkCount, 3);
    assert.strictEqual(captured.containerCounts.stopped, 1);
  });

  // ---- The details panel ----
  const id = (letter) => letter.repeat(64);
  const inspected = (letter, policy, health, running = true) => ({
    Id: id(letter),
    State: { Status: running ? "running" : "exited", ...(health ? { Health: { Status: health, FailingStreak: 0, Log: [] } } : {}) },
    HostConfig: { RestartPolicy: policy },
  });
  const listed = (letter, status) => ({ ...container(letter, true), Status: status });
  const detailed = {
    containers: [
      listed("a", "Up 2 hours"),
      listed("b", "Up 2 hours (healthy)"),
      listed("c", "Up 2 hours (unhealthy)"),
      listed("d", "Up 3 seconds (health: starting)"),
      listed("e", "Exited (0) 3 hours ago"),
    ],
    images: [], volumes: [], networks: [],
    inspect: [
      inspected("a", { Name: "unless-stopped", MaximumRetryCount: 0 }),
      inspected("b", { Name: "always", MaximumRetryCount: 0 }, "healthy"),
      inspected("c", { Name: "on-failure", MaximumRetryCount: 5 }, "unhealthy"),
      inspected("d", { Name: "no", MaximumRetryCount: 0 }, "starting"),
      inspected("e", { Name: "", MaximumRetryCount: 0 }, "healthy", false),
    ],
  };
  const region = (from, to) => appSource.slice(appSource.indexOf(from), appSource.indexOf(to, appSource.indexOf(from)));
  // The real panel functions, with a stand-in for the screen and the computer.
  function createPanel(inspect) {
    const context = {
      window: { AnxDockerContainerFacts: require(path.join(root, "src/shared/dockerContainerFacts.js")) },
      screen: {}, inspect, computer: "anxlab", snapshot: null, Date, Number, String,
    };
    vm.runInNewContext(`
      let selectedDockerContainerId = null; let dockerContainerFacts = null; const DOCKER_CONTAINER_FACTS_MAX_AGE_MS = 30000;
      const dockerWorkspaceState = { ready: true };
      const getSelectedNodeId = () => computer; const getNodeRequestContext = () => ({ nodeId: computer });
      const getDockerContainerTarget = (entry) => entry?.id || entry?.name || null;
      const findDockerContainer = (wanted) => snapshot.containers.find((entry) => entry.id === wanted) || null;
      const getDesktopApiState = () => ({ hasDocker: true, api: { docker: { inspectContainer: (target, options) => inspect(target, options) } } });
      const withTimeout = (promise) => promise; const setDockerDetail = (name, value) => { screen[name] = value; };
      ${region("function getDockerContainerFactsKey(", "function setDockerTab(")}
      open = (wanted) => { selectedDockerContainerId = wanted; const entry = findDockerContainer(wanted); renderDockerContainerFacts(entry); return refreshDockerContainerFacts(entry); };
    `, context);
    return context;
  }
  const short = (letter) => letter.repeat(12);
  const panelValues = (panel) => [panel.screen.health, panel.screen.restart];

  await check("C7", "Health and Restart policy are Docker's values, per container", async () => {
    const panel = createPanel((target) => agentClient.inspectDockerContainer(target, config));
    panel.snapshot = await throughAgent(detailed);
    const seen = {};
    for (const letter of "abcde") {
      await panel.open(panel.snapshot.containers.find((entry) => entry.id.startsWith(letter)).id);
      seen[letter] = panelValues(panel);
    }
    assert.deepStrictEqual(seen, {
      a: ["No health check", "Unless stopped"],
      b: ["Healthy", "Always"],
      c: ["Unhealthy", "On failure (up to 5 times)"],
      d: ["Starting (health check has not passed yet)", "Never restarts by itself"],
      e: ["Healthy", "Never restarts by itself"],
    });
  });

  await check("C8", "none, not read yet and couldn't be read are different", async () => {
    let finish;
    const panel = createPanel(() => new Promise((resolve, reject) => { finish = { resolve, reject }; }));
    panel.snapshot = await throughAgent(detailed);
    const opened = panel.open(panel.snapshot.containers[0].id);
    assert.deepStrictEqual(panelValues(panel), ["Checking...", "Checking..."]);
    finish.reject(new Error("offline"));
    await opened;
    assert.deepStrictEqual(panelValues(panel), ["Couldn't be read", "Couldn't be read"]);
    // The list itself says this one is unhealthy, whatever inspect answers.
    const unhealthy = panel.open(panel.snapshot.containers[2].id);
    assert.strictEqual(panel.screen.health, "Unhealthy");
    finish.resolve({ inspect: [] });
    await unhealthy;
    assert.deepStrictEqual(panelValues(panel), ["Unhealthy", "Couldn't be read"]);
  });

  await check("C9", "a late reply never fills another container's or computer's panel", async () => {
    const waiting = [];
    const panel = createPanel((target, options) => new Promise((resolve) => waiting.push({ target, options, resolve })));
    panel.snapshot = await throughAgent(detailed);
    const answer = (entry, letter) => entry.resolve({ inspect: detailed.inspect.filter((row) => row.Id.startsWith(letter)) });
    const [a, b] = panel.snapshot.containers.map((entry) => entry.id);
    const first = panel.open(a);
    const second = panel.open(b);
    answer(waiting[1], "b");
    await second;
    answer(waiting[0], "a");
    await first;
    assert.deepStrictEqual(panelValues(panel), ["Healthy", "Always"]);
    // The same container ID on another computer is read again, for that computer.
    panel.computer = "node-01";
    const other = panel.open(b);
    assert.strictEqual(waiting[2].options.nodeId, "node-01");
    assert.strictEqual(panel.screen.restart, "Checking...");
    answer(waiting[2], "b");
    await other;
    // Redrawing the list every few seconds doesn't ask again.
    await panel.open(b);
    assert.strictEqual(waiting.length, 3);
  });

  await check("C10", "a remote container keeps its health, labels and storage", async () => {
    const label = "com.docker.compose.project";
    const snapshot = await throughAgent({ ...detailed, containers: [{ ...listed("b", "Up 2 hours (healthy)"), Labels: `${label}=media`, Mounts: "media-data", Networks: "bridge" }] });
    const [entry] = snapshot.containers;
    assert.strictEqual(entry.health, "healthy");
    assert.strictEqual(entry.labels[label], "media");
    assert.deepStrictEqual([entry.mounts, entry.networks], [["media-data"], ["bridge"]]);
    assert.strictEqual(short("b"), entry.id);
  });
}

run().catch((error) => {
  results.push(false);
  console.error(error);
}).finally(() => {
  server.close();
  server.closeAllConnections?.();
  fs.rmSync(temp, { recursive: true, force: true });
  const passed = results.filter(Boolean).length;
  console.log(`Docker snapshot counts smoke: ${passed}/${results.length} passed.`);
  process.exitCode = results.length === 10 && passed === 10 ? 0 : 1;
});
