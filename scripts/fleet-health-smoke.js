#!/usr/bin/env node
// Fleet Health Center (Build 220-B).
//
// F1-F7 drive the pure model; S1-S5 drive the production fleet service against
// Agent HTTP servers that send the real Agent's reply shapes (the stats reply
// comes from the real agent/src/services/systemService.js).
const assert = require("assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const { pinAgentRoots } = require("../test-helpers/pin-agent-roots");
const root = pinAgentRoots("anx-fleet-health-");

const model = require("../src/shared/fleetHealthModel");
const { createHealthStabilizer } = require("../src/shared/healthStability");

const NOW = Date.parse("2026-12-11T12:00:00Z");
const at = (minutesAgo) => new Date(NOW - minutesAgo * 60000).toISOString();
const GB = 1024 ** 3;
const system = (over = {}) => ({
  cpu: { usagePercent: 12, cores: 8 },
  memory: { total: 16 * GB, available: 10 * GB },
  disk: { total: 100 * GB, free: 60 * GB, percent: 40 },
  ...over,
});
const computer = (over = {}) => ({
  nodeId: "a",
  name: "Alpha",
  enabled: true,
  connection: { status: "online", lastSeen: at(0) },
  agentBuild: "2.1-build220",
  desktopBuild: "2.1-build220",
  resources: model.readResources(system(), at(0)),
  servers: model.readServers([{ id: "mc", displayName: "Survival", state: "Running", processRunning: true }], at(0)),
  containers: null,
  dockerState: "not-installed",
  readErrors: {},
  ...over,
});
const describe = (input, options) => model.describeComputer(input, { now: NOW, ...options });
let passed = 0;
const pass = (id, text) => { passed += 1; console.log(`PASS ${id} ${text}`); };

(async () => {
  // F1: a healthy computer, and older Agents that report less.
  const healthy = describe(computer());
  assert.strictEqual(healthy.state, "healthy");
  assert.deepStrictEqual([healthy.issues, healthy.maintenance, healthy.lastKnownNote], [[], [], null]);
  const old = describe(computer({ agentBuild: null, resources: model.readResources({ memory: {}, cpu: {}, disk: null }, at(0)) }));
  assert.strictEqual(old.state, "healthy", "figures an older Agent doesn't send are not a problem");
  assert.deepStrictEqual([old.resources.cpuPercent, old.resources.memoryPercent, old.resources.diskPercent, old.resources.rebootRequired, old.agentBuildLabel], [null, null, null, null, "Not reported"], "and never become 0 or 'no'");
  pass("F1", "healthy needs readings, and what isn't reported is neither a problem nor a zero");

  // F2: no current reading is never "healthy".
  const silent = describe(computer({ resources: null, servers: null }));
  assert.strictEqual(silent.state, "checking");
  const oldOnly = describe(computer({ resources: model.readResources(system(), at(10)), servers: null }));
  assert.strictEqual(oldOnly.state, "checking", "a reading from 10 minutes ago proves nothing about now");
  const full = system({ disk: { total: 100 * GB, free: 2 * GB, percent: 98 } });
  const quietDisk = describe(computer({ resources: model.readResources(full, at(10)), servers: null }));
  assert.strictEqual(quietDisk.state, "critical", "a full disk stays a problem when its check goes quiet");
  assert.match(quietDisk.issues[0].detail, /Last checked 10 min ago/);
  pass("F2", "missing and old answers are never good news");

  // F3: offline keeps the last figures, marked, and adds no guesses.
  const offline = describe(computer({ connection: { status: "offline", lastSeen: at(30) }, resources: model.readResources(full, at(30)), servers: model.readServers([{ id: "mc", state: "Failed" }], at(30)) }));
  assert.strictEqual(offline.state, "offline");
  assert.match(offline.headline, /Last contact 30 min ago/);
  assert.match(offline.lastKnownNote, /from 30 min ago/);
  assert.ok(offline.resources.stale && offline.servers.stale);
  assert.deepStrictEqual(offline.issues, [], "old figures don't raise problems for a computer nobody can ask");
  assert.strictEqual(describe(computer({ connection: { status: "offline", lastSeen: null }, resources: null, servers: null })).headline, "Not answering. It has never answered.");
  pass("F3", "an offline computer shows last known figures as last known");

  // F4: each state has its own words.
  const states = {
    disconnected: describe(computer({ connection: { status: "offline", manualDisconnect: true } })),
    disabled: describe(computer({ enabled: false })),
    refused: describe(computer({ connection: { status: "authentication_failed" } })),
    incompatible: describe(computer({ connection: { status: "agent_incompatible", message: "Update the Agent." } })),
    partial: describe(computer({ connection: { status: "degraded", message: "Stats failed." } })),
    checking: describe(computer({ connection: { status: "connecting" } })),
  };
  assert.deepStrictEqual(Object.fromEntries(Object.entries(states).map(([key, value]) => [key, value.state])), { disconnected: "disconnected", disabled: "disabled", refused: "critical", incompatible: "critical", partial: "attention", checking: "checking" });
  assert.strictEqual(new Set(Object.values(states).map((value) => value.headline)).size, 6);
  assert.strictEqual(states.incompatible.compatible, false);
  pass("F4", "disconnected, refused, incompatible and partial answers are told apart");

  // F5: CPU and memory must stay high; one busy moment is not a problem.
  const stabilizer = createHealthStabilizer();
  const busy = (seconds) => {
    const now = NOW + seconds * 1000;
    const time = new Date(now).toISOString();
    return model.describeComputer(computer({ connection: { status: "online", lastSeen: time }, resources: model.readResources(system({ cpu: { usagePercent: 99 }, memory: { total: 16 * GB, available: GB / 2 } }), time), servers: model.readServers([], time) }), { now, stabilizer });
  };
  assert.deepStrictEqual(busy(0).issues, []);
  assert.deepStrictEqual(busy(0).issues, [], "drawing one sample twice is still one sample");
  assert.deepStrictEqual(busy(30).issues, []);
  assert.deepStrictEqual(busy(60).issues.map((issue) => issue.code).sort(), ["CPU_HIGH", "MEMORY_HIGH"]);
  pass("F5", "sustained pressure counts, a spike doesn't");

  // F6: workloads and maintenance.
  const work = describe(computer({
    agentBuild: "2.0-build218",
    resources: model.readResources(system({ rebootRequired: { supported: true, required: true, packages: ["linux-image"] } }), at(0)),
    servers: model.readServers([{ id: "a", displayName: "Alpha MC", state: "Failed", failureReason: "CRASH_LOOP" }, { id: "b", processRunning: true, state: "Running" }], at(0)),
    containers: model.readContainers([{ id: "1", name: "/web", state: "running", status: "Up 2 hours (unhealthy)" }, { id: "2", name: "db", state: "running", status: "Up 2 hours (healthy)" }, { id: "3", name: "old", state: "exited", status: "Exited (0)" }], at(0)),
    dockerState: "ok",
  }));
  assert.deepStrictEqual(work.issues.map((issue) => issue.code), ["SERVERS_FAILED", "CONTAINERS_UNHEALTHY"]);
  assert.match(work.issues[0].title, /Alpha MC has failed/);
  assert.deepStrictEqual([work.containers.running, work.containers.total, work.servers.running, work.servers.total], [2, 3, 1, 2]);
  assert.deepStrictEqual(work.maintenance.map((item) => item.code), ["REBOOT_REQUIRED", "AGENT_UPDATE"]);
  assert.match(work.maintenance[1].detail, /Build 218 is installed and Build 220 is available/);
  assert.deepStrictEqual(describe(computer({ agentBuild: "2.2-build221" })).maintenance.map((item) => item.code), ["APP_OLDER"]);
  pass("F6", "failed servers, unhealthy containers, a pending restart and Agent updates are listed");

  // F7: totals only add up computers that answered.
  const fleet = model.describeFleet([healthy, offline, work]);
  assert.deepStrictEqual([fleet.totals.computers, fleet.totals.answering, fleet.totals.offline, fleet.totals.servers, fleet.totals.serversReadOn], [3, 2, 1, 3, 2]);
  assert.strictEqual(fleet.tone, "critical");
  assert.strictEqual(fleet.summary, "3 computers: 1 offline, 1 needs attention.");
  assert.strictEqual(model.describeFleet([healthy, { ...healthy, nodeId: "b" }]).summary, "All 2 computers are healthy.");
  assert.deepStrictEqual([model.describeFleet([offline]).totals.servers, model.describeFleet([]).label], [null, "No computers"]);
  pass("F7", "the fleet summary counts only what was read");

  // ---------------------------------------------------------------- service
  const { getSystemSummary, readRebootRequired } = require("../agent/src/services/systemService");
  const realStats = await getSystemSummary();
  const marker = path.join(root, "reboot-required");
  const distribution = path.join(root, "debian_version");
  fs.writeFileSync(distribution, "13\n");
  const reboot = (over = {}) => readRebootRequired({ platform: "linux", marker, distribution, ...over });
  assert.deepStrictEqual(await reboot(), { supported: true, required: false, packages: [] });
  fs.writeFileSync(marker, "*** System restart required ***\n");
  fs.writeFileSync(`${marker}.pkgs`, "linux-image-generic\nlibc6\nlibc6\n<b>bad</b>\n");
  assert.deepStrictEqual(await reboot(), { supported: true, required: true, packages: ["linux-image-generic", "libc6"] });
  assert.deepStrictEqual([(await reboot({ platform: "win32" })).supported, (await reboot({ distribution: path.join(root, "none") })).supported], [false, false], "systems without the marker give no answer");
  assert.ok(realStats.rebootRequired && typeof realStats.rebootRequired.supported === "boolean");
  pass("S1", "the Agent reports a pending restart where the system records one");

  const nodeService = require("../src/services/nodeService");
  const fleetService = require("../src/services/fleetService");
  const agents = [];
  const createAgent = async (deviceId, state) => {
    Object.assign(state, { requests: [], deviceId });
    const server = http.createServer(async (request, response) => {
      state.requests.push(request.url);
      const send = (status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
      if (request.headers.authorization !== "Bearer fleet-token") return send(401, { error: { code: "UNAUTHORIZED" } });
      if (request.url === "/api/v1/health") return send(200, { ok: true, apiVersion: "1", protocolVersion: 1, identity: { deviceId, hostname: deviceId, platform: "linux", agentVersion: "1.7.0", agentArtifactVersion: state.build } });
      if (request.url === "/api/v1/stats") return state.stats ? send(200, state.stats) : send(500, { error: { code: "STATS_FAILED", message: "Stats failed." } });
      if (request.url === "/api/v1/instances") { if (state.gate) await state.gate; return send(200, { instances: state.instances }); }
      if (request.url.startsWith("/api/v1/jobs")) return send(200, { jobs: [], total: 0 });
      if (request.url.startsWith("/api/v1/docker/containers")) return send(200, state.docker);
      return send(404, { error: { code: "NOT_FOUND" } });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    agents.push(server);
    state.url = `http://127.0.0.1:${server.address().port}`;
    state.close = () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
    return state;
  };
  const one = await createAgent("fleet-one", { build: "2.0-build219", stats: { ...realStats, rebootRequired: undefined, disk: { total: 100 * GB, free: 50 * GB, percent: 50 } }, instances: [{ id: "one-mc", displayName: "One MC", state: "Running", processRunning: true }], docker: { installed: false, daemonRunning: false, containers: [] } });
  const two = await createAgent("fleet-two", { build: "2.1-build220", stats: { ...realStats, disk: { total: 100 * GB, free: 1 * GB, percent: 99 } }, instances: [], docker: { installed: true, daemonRunning: true, containers: [{ id: "abc", name: "web", state: "running", status: "Up 1 hour" }] } });
  try {
    const nodeOne = (await nodeService.saveNode({ displayName: "One", agentUrl: one.url, agentToken: "fleet-token" })).node;
    const nodeTwo = (await nodeService.saveNode({ displayName: "Two", agentUrl: two.url, agentToken: "fleet-token" })).node;
    const find = (summary, node) => summary.health.computers.find((entry) => entry.nodeId === node.id);
    const count = (agent, prefix) => agent.requests.filter((url) => url.startsWith(prefix)).length;

    one.requests.length = 0;
    const [first, shared] = await Promise.all([fleetService.getFleetSummary(), fleetService.getFleetSummary()]);
    assert.strictEqual(first, shared, "two readers share one pass");
    assert.deepStrictEqual([count(one, "/api/v1/stats"), count(one, "/api/v1/instances"), count(one, "/api/v1/docker")], [1, 1, 1], "one pass asks each thing once");
    await fleetService.getFleetSummary();
    assert.strictEqual(count(one, "/api/v1/docker"), 1, "Docker isn't asked again within a minute");
    const a = find(first, nodeOne);
    const b = find(first, nodeTwo);
    assert.deepStrictEqual([a.name, a.resources.diskPercent, a.servers.total, a.dockerState, a.resources.rebootRequired, a.agentBuildLabel], ["One", 50, 1, "not-installed", null, "Build 219"]);
    assert.deepStrictEqual([b.name, b.resources.diskPercent, b.servers.total, b.containers.running, b.state], ["Two", 99, 0, 1, "critical"]);
    assert.strictEqual(JSON.stringify(first.health).includes("fleet-token"), false);
    pass("S2", "each computer's figures come from that computer, once per pass, from 219 and 220 Agents");

    const since = b.issues[0].since;
    assert.ok(since);
    const again = find(await fleetService.getFleetSummary(), nodeTwo);
    assert.strictEqual(again.issues[0].since, since, "a problem keeps the time it was first seen");
    two.stats = { ...two.stats, disk: { total: 100 * GB, free: 80 * GB, percent: 20 } };
    assert.deepStrictEqual(find(await fleetService.getFleetSummary(), nodeTwo).issues, []);
    pass("S3", "a problem is one incident until it ends");

    // The computer stops answering: figures stay, marked as old.
    await two.close();
    for (let check = 0; check < 4; check += 1) await fleetService.getFleetSummary();
    const gone = find(await fleetService.getFleetSummary(), nodeTwo);
    assert.strictEqual(gone.state, "offline");
    assert.deepStrictEqual([gone.resources.diskPercent, gone.resources.stale], [20, true]);
    assert.ok(gone.lastKnownNote);
    pass("S4", "a computer that stops answering keeps its last figures, marked as last known");

    // Removed while it is being read: the late answer has nowhere to go.
    let release;
    one.gate = new Promise((resolve) => { release = resolve; });
    const late = fleetService.getFleetSummary();
    const deadline = Date.now() + 20000;
    one.requests.length = 0;
    while (!one.requests.includes("/api/v1/instances") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(one.requests.includes("/api/v1/instances"), "the read is under way");
    nodeService.deleteNode(nodeOne.id);
    release();
    const after = await late;
    assert.strictEqual(find(after, nodeOne), undefined, "a removed computer isn't described");
    pass("S5", "a computer removed during a pass leaves no row and no figures behind");
  } finally {
    for (const server of agents) { server.closeAllConnections(); server.close(); }
  }
  console.log(`fleet-health-smoke passed (${passed} checks)`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
