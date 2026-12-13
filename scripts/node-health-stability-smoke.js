// A computer's health must not flap (ANXH-BL-2).
//
// Part A checks the stability rules on their own. Part B runs the real health
// code from app.js with Anxlab's state from the owner's report: a healthy
// computer, while AnxHost's own log on this PC records warnings, its own window
// events and the failures of another computer.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.resolve(__dirname, "..");
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const results = [];
const check = (id, name, run) => { run(); results.push(`${id} ${name}`); };

// ---------------------------------------------------------------- Part A
const { createHealthStabilizer } = require(path.join(root, "src", "shared", "healthStability.js"));
const T0 = Date.parse("2026-12-10T06:00:00Z");
const reading = (state, at, extra = {}) => ({ id: "resources", label: "Resources", state, issueCount: state === "Healthy" ? 0 : 1, evidence: `${state} reading`, checkedAt: at, applicable: true, current: true, stale: false, ...extra });
const one = (stabilizer, category, now = category.checkedAt) => stabilizer.stabilize("agent:a", [category], now)[0];

check("A1", "one busy sample is not a warning, three separate samples are", () => {
  const s = createHealthStabilizer();
  const busy = (at) => one(s, reading("Warning", at, { measurement: true }));
  assert.strictEqual(busy(T0).state, "Healthy");
  assert.strictEqual(busy(T0).state, "Healthy", "Drawing the same sample again must not confirm it.");
  assert.strictEqual(busy(T0).state, "Healthy");
  assert.strictEqual(busy(T0 + 5 * SECOND).state, "Healthy");
  const confirmed = busy(T0 + 10 * SECOND);
  assert.strictEqual(confirmed.state, "Warning", "A lasting problem must be shown.");
  assert.strictEqual(confirmed.issueCount, 1);
});

check("A2", "a busy moment between calm samples starts the count again", () => {
  const s = createHealthStabilizer();
  for (let index = 0; index < 20; index += 1) {
    const state = index % 3 === 2 ? "Healthy" : "Warning";
    assert.strictEqual(one(s, reading(state, T0 + index * 5 * SECOND, { measurement: true })).state, "Healthy");
  }
});

check("A3", "recovery from a lasting measurement also needs separate samples", () => {
  const s = createHealthStabilizer();
  [0, 5, 10].forEach((at) => one(s, reading("Warning", T0 + at * SECOND, { measurement: true })));
  assert.strictEqual(one(s, reading("Healthy", T0 + 15 * SECOND, { measurement: true })).state, "Warning");
  assert.strictEqual(one(s, reading("Healthy", T0 + 20 * SECOND, { measurement: true })).state, "Healthy");
});

check("A4", "a definite failure is shown at once", () => {
  const s = createHealthStabilizer();
  assert.strictEqual(one(s, reading("Degraded", T0)).state, "Degraded");
  assert.strictEqual(one(s, reading("Healthy", T0 + SECOND)).state, "Healthy");
});

check("A5", "a problem that was not re-checked stays known, and says how old it is", () => {
  const s = createHealthStabilizer();
  one(s, reading("Degraded", T0, { evidence: "Disk 97% used" }));
  for (const unread of [{ stale: true }, { current: false }, { state: "Unknown" }]) {
    const kept = one(s, reading("Unknown", T0, { issueCount: 0, ...unread }), T0 + 5 * MINUTE);
    assert.strictEqual(kept.state, "Degraded");
    assert.strictEqual(kept.issueCount, 1);
    assert.strictEqual(kept.lastKnown, true);
    assert.strictEqual(kept.evidence, "Last known 5 min ago: Disk 97% used");
  }
  assert.strictEqual(one(s, reading("Healthy", T0 + 6 * MINUTE)).state, "Healthy", "A newer good answer ends it.");
  assert.strictEqual(one(s, reading("Unknown", T0, { stale: true }), T0 + 9 * MINUTE).state, "Unknown", "No answer must never invent a problem.");
});

check("A6", "a check that no longer applies is forgotten", () => {
  const s = createHealthStabilizer();
  one(s, reading("Degraded", T0));
  assert.strictEqual(one(s, reading("Unavailable", T0, { applicable: false, current: false })).state, "Unavailable");
  assert.strictEqual(one(s, reading("Unknown", T0, { stale: true })).state, "Unknown");
});

check("A7", "computers never share what is known", () => {
  const s = createHealthStabilizer();
  s.stabilize("agent:a", [reading("Degraded", T0)], T0);
  assert.strictEqual(s.stabilize("agent:b", [reading("Unknown", T0, { stale: true })], T0)[0].state, "Unknown");
});

check("A8", "one problem gives one alert and one recovery", () => {
  const s = createHealthStabilizer();
  const events = [];
  const at = (seconds, state) => { const event = s.trackIncident("agent:a", { state }, T0 + seconds * SECOND); if (event) events.push(`${seconds}:${event}`); };
  at(0, "Healthy"); at(10, "Degraded"); at(20, "Healthy"); at(30, "Degraded"); at(40, "Warning"); at(50, "Degraded"); at(400, "Unknown");
  assert.deepStrictEqual(events, ["10:opened"], "A flapping or unreadable computer raises one alert.");
  at(410, "Healthy"); at(420, "Unknown"); at(440, "Healthy"); at(470, "Healthy"); at(500, "Healthy");
  assert.deepStrictEqual(events, ["10:opened", "470:recovered"]);
  at(900, "Degraded");
  assert.strictEqual(events.at(-1), "900:opened", "A new problem is a new alert.");
});

check("A9", "a computer that was already offline when first looked at is not announced again", () => {
  const s = createHealthStabilizer();
  assert.strictEqual(s.trackIncident("agent:vps", { state: "Unknown", quietStart: true }, T0), null);
  assert.strictEqual(s.trackIncident("agent:vps", { state: "Degraded", quietStart: true }, T0 + SECOND), null);
  [2, 3, 70].forEach((seconds) => assert.strictEqual(s.trackIncident("agent:vps", { state: "Healthy" }, T0 + seconds * SECOND), null, "An unannounced problem has no recovery message."));
  assert.strictEqual(s.trackIncident("agent:vps", { state: "Degraded", quietStart: true }, T0 + 80 * SECOND), "opened", "Losing it later is news.");
});

check("A10", "a computer is clear only after a minute without a problem", () => {
  const s = createHealthStabilizer();
  const clearAt = (seconds, state) => { s.trackIncident("agent:a", { state }, T0 + seconds * SECOND); return s.isClear("agent:a", T0 + seconds * SECOND); };
  assert.strictEqual(s.isClear("agent:a", T0), false, "A computer nobody looked at is not clear.");
  assert.strictEqual(clearAt(0, "Unknown"), false);
  assert.strictEqual(clearAt(90, "Healthy"), false, "Not on the first good answer.");
  assert.strictEqual(clearAt(149, "Healthy"), false);
  assert.strictEqual(clearAt(150, "Healthy"), true);
  assert.strictEqual(clearAt(160, "Degraded"), false);
  assert.strictEqual(clearAt(170, "Healthy"), false, "A new problem starts the minute again.");
  assert.strictEqual(clearAt(230, "Healthy"), true);
});

// ---------------------------------------------------------------- Part B
// app.js as it is, or another copy of it to compare with (ANXHOST_APP_JS).
const source = fs.readFileSync(process.env.ANXHOST_APP_JS || path.join(root, "app.js"), "utf8").replace(/\r\n/g, "\n");
function slice(from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert(start >= 0 && end > start, `app.js no longer has ${from} … ${to}`);
  return source.slice(start, end);
}
const code = [
  slice("const DIAGNOSTIC_LOG_LIMIT", "// SMOOTH-1004"),
  slice("const NODE_HEALTH_STALE_MS", "// The node details drawer can be open for any computer"),
  slice("const RECOVERED_NOTIFICATION_SUFFIX", "function readSeenOperationalEvents"),
].join("\n");

function createApp() {
  let now = T0;
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const alerts = [];
  const context = vm.createContext({
    Date: FakeDate, console,
    window: { AnxHealthStability: require(path.join(root, "src", "shared", "healthStability.js")) },
    createNotification: (entry) => alerts.push(entry),
    notificationState: { items: [] },
    saved: { count: 0 },
  });
  vm.runInContext(`
    let previousNodeHealthState = null;
    const NOTIFICATION_MAX_MESSAGE_LENGTH = 520;
    const loadNotificationHistory = () => {}; const renderNotificationCenter = () => {};
    const persistNotificationHistory = () => { saved.count += 1; };
    const sanitizeNotificationText = (value, limit) => String(value).trim().slice(0, limit);
    const nodeHealthStabilizer = window.AnxHealthStability.createHealthStabilizer();
    let nodeHealthState = null; const nodeHealthSnapshotCache = new Map();
    let nodes = new Map(); let selectedId = "anxlab";
    let agentLogEntries = []; let agentControlState = null; let agentControlMessage = null;
    let latestSystemSnapshot = null; let latestSystemSnapshotAt = 0; let latestSystemSnapshotNodeId = null;
    let latestDependencyResult = null; let latestDependencyResultAt = 0;
    let latestInstancesSnapshot = { instances: [] }; let latestInstancesSnapshotAt = 0;
    let latestFilesListing = null; let latestFilesListingAt = 0; let filesConnectionState = {}; let filesConnectionFailure = null;
    let operationsState = { items: new Map() }; let updateUiState = {}; let latestUpdateInfo = null; let runtimeInfoState = { electron: "1" };
    let maintenanceState = { categories: [], lastScanAt: null }; let agentControlLastRuntimeSnapshot = null;
    const AGENT_BUILD_NOT_REPORTED = "Build not reported";
    const getSelectedNode = () => nodes.get(selectedId); const getSelectedNodeId = () => selectedId;
    const getAgentStatusSnapshot = (node) => ({ state: node.state, primary: node.state, secondary: "", tone: "", checkedAt: node.checkedAt });
    const getNodeVisualState = (node) => ({ Connected: "online", Offline: "offline", Connecting: "installing", "Authentication Required": "error", Degraded: "warning" })[node.state];
    const getNodeConnectionState = getAgentStatusSnapshot;
    const getAgentControlOverviewTarget = (state) => state?.target || null; const getAgentRuntime = (target) => target?.runtime;
    const isAgentTargetRunning = () => true; const formatAgentProcess = () => ""; const getAgentBuildLabel = () => "Build 219";
    const getDesktopApiState = () => ({ hasInstances: true, hasFiles: true, hasUpdates: true });
    const getInstances = () => latestInstancesSnapshot.instances; const isInstanceRunning = (item) => item.state === "Running";
    const summarizeDependencyStatus = () => ({ state: "ready", attention: [] });
    const getNodeIdentity = () => ({ runningState: "running" }); const isWindowsAgentNode = () => false; const getNodeCapabilities = () => ({ supportsGameServers: true });
    const formatPercent = (value) => value + "%"; const formatBytes = String; const formatDuration = String; const formatDateTime = String;
    ${code}
    globalThis.api = {
      add(node) { nodes.set(node.id, node); }, select(id) { selectedId = id; },
      log(entries, filtered) { agentLogEntries = entries; diagnosticsIssueGroups = filtered ? groupDiagnosticIssues(filtered) : []; },
      vitals(nodeId, cpu, disk, at) { latestSystemSnapshotNodeId = nodeId; latestSystemSnapshotAt = at; latestSystemSnapshot = { cpu: { usagePercent: cpu }, memory: { percent: 40 }, disk: { percent: disk, free: 1e12 * (100 - disk) / 100 } }; },
      servers(list, at) { latestInstancesSnapshot = { instances: list }; latestInstancesSnapshotAt = at; },
      latency(ms, at) { agentControlState = { target: { nodeId: "anxlab", state: "Connected", latencyMs: ms, lastHeartbeat: new Date(at).toISOString() } }; },
      read() { const health = buildNodeHealthModel(); syncNodeHealthNotifications(health); return health; },
    };`, context);
  return {
    api: context.api,
    alerts,
    history: context.notificationState,
    saved: context.saved,
    set now(value) { now = value; },
    node(id, state, checkedAt, lastSeen = checkedAt) {
      const iso = new Date(checkedAt).toISOString();
      context.api.add({ id, kind: "agent", displayName: id, agentUrl: "http://10.0.0.1", state, checkedAt: iso, lastHealthCheckedAt: iso, connection: { status: state, checkedAt: iso, lastSeen: new Date(lastSeen).toISOString() } });
    },
  };
}

const logLine = (severity, operation, message, at) => ({ severity, source: "desktop", operation, message, timestamp: new Date(at).toISOString(), code: operation === "SELECTED_NODE_DEFAULT" ? operation : undefined });
const ownLog = (at) => [
  logLine("error", "console-error", "renderer message", at - SECOND),
  logLine("error", "list-failed", "VPS: REMOTE_AGENT_UNREACHABLE", at - SECOND),
  logLine("warn", "window-state-save-skipped", "hidden window", at - SECOND),
  logLine("info", "SELECTED_NODE_DEFAULT", "default computer", at - SECOND),
];

check("B1", "Anxlab stays Healthy while this PC's own log fills, empties and is filtered", () => {
  const app = createApp();
  const states = [];
  for (let tick = 0; tick < 40; tick += 1) {
    const at = T0 + tick * 15 * SECOND;
    app.now = at;
    app.node("anxlab", "Connected", at);
    app.api.vitals("anxlab", 12, 40, at);
    // Pages load, filter and clear the log as the user moves between them.
    app.api.log(tick % 4 === 0 ? [] : ownLog(at), tick % 4 === 2 ? ownLog(at).slice(0, 1) : null);
    const health = app.api.read();
    states.push(`${health.state}/${health.issueCount}`);
  }
  assert.deepStrictEqual([...new Set(states)], ["Healthy/0"]);
  assert.strictEqual(app.alerts.length, 0, `No alert expected, got ${app.alerts.map((entry) => entry.title).join(", ")}`);
});

check("B2", "a full disk is Degraded at once, alerted once, and stays known when not re-read", () => {
  const app = createApp();
  const at = (seconds) => T0 + seconds * SECOND;
  app.node("anxlab", "Connected", at(0));
  app.api.vitals("anxlab", 12, 40, at(0));
  app.now = at(0);
  assert.strictEqual(app.api.read().state, "Healthy");
  app.now = at(15);
  app.api.vitals("anxlab", 12, 97, at(15));
  assert.strictEqual(app.api.read().state, "Degraded");
  // Another page is open for ten minutes: the connection is checked, the disk is not.
  for (let seconds = 30; seconds <= 630; seconds += 30) {
    app.now = at(seconds);
    app.node("anxlab", "Connected", at(seconds));
    const health = app.api.read();
    assert.strictEqual(health.state, "Degraded", `after ${seconds} s: ${health.summary}`);
    assert(health.issueCount >= 1);
  }
  assert.strictEqual(app.alerts.length, 1);
  assert.match(app.alerts[0].title, /health degraded/);
  for (let seconds = 645; seconds <= 720; seconds += 15) {
    app.now = at(seconds);
    app.node("anxlab", "Connected", at(seconds));
    app.api.vitals("anxlab", 12, 60, at(seconds));
    assert.strictEqual(app.api.read().state, "Healthy");
  }
  assert.deepStrictEqual(app.alerts.map((entry) => entry.title), ["anxlab health degraded", "anxlab health recovered"]);
});

check("B3", "one slow reply or one busy moment changes nothing", () => {
  const app = createApp();
  for (let tick = 0; tick < 12; tick += 1) {
    const at = T0 + tick * 5 * SECOND;
    app.now = at;
    app.node("anxlab", "Connected", at);
    app.api.vitals("anxlab", tick === 4 ? 99 : 20, 40, at);
    app.api.latency(tick === 7 ? 2400 : 20, at);
    assert.strictEqual(app.api.read().state, "Healthy", `tick ${tick}`);
  }
});

check("B4", "an offline computer stays Degraded however old its last contact is", () => {
  const app = createApp();
  for (let minutes = 0; minutes <= 30; minutes += 1) {
    const at = T0 + minutes * MINUTE;
    app.now = at;
    app.node("anxlab", "Offline", at, T0 - MINUTE);
    const health = app.api.read();
    assert.strictEqual(health.state, "Degraded", `after ${minutes} min: ${health.state}`);
  }
  assert.strictEqual(app.alerts.length, 0, "The offline alert already reports a computer that was offline from the start.");
});

check("B5", "reconnecting is not a recovery", () => {
  const app = createApp();
  const steps = [["Connected", 0], ["Offline", 30], ["Connecting", 60], ["Offline", 90], ["Connecting", 120], ["Offline", 150]];
  for (const [state, seconds] of steps) {
    app.now = T0 + seconds * SECOND;
    app.node("anxlab", state, T0 + seconds * SECOND);
    app.api.read();
  }
  assert.deepStrictEqual(app.alerts.map((entry) => entry.title), ["anxlab health degraded"]);
});

check("B6", "a failed server is counted, and another computer never inherits it", () => {
  const app = createApp();
  app.now = T0;
  app.node("anxlab", "Connected", T0);
  app.node("node-01", "Connected", T0);
  app.api.servers([{ id: "a", state: "Failed" }], T0);
  assert.strictEqual(app.api.read().state, "Degraded");
  app.api.select("node-01");
  app.api.servers([], T0);
  const other = app.api.read();
  assert.strictEqual(other.state, "Healthy");
  assert.strictEqual(other.issueCount, 0);
});

check("B7", "alerts left from an earlier launch end once the computer is healthy again", () => {
  const app = createApp();
  const alert = (id, dedupKey, title) => ({ id, dedupKey, title, message: "7 current issues.", resolved: false });
  app.history.items = [
    alert("own", "node-health:anxlab:Degraded", "anxlab health degraded"),
    // Builds before 220 RC4 saved these words instead of the computer's ID.
    alert("older", "node-health:internal reference:Degraded", "anxlab health degraded"),
    alert("other", "node-health:vps:Degraded", "vps health degraded"),
    alert("other-older", "node-health:internal reference:Degraded", "vps health degraded"),
    alert("unrelated", "op:evt-1", "Backup failed"),
  ];
  const resolved = () => app.history.items.filter((item) => item.resolved).map((item) => item.id);
  const readAt = (seconds, state) => {
    app.now = T0 + seconds * SECOND;
    app.node("anxlab", state, T0 + seconds * SECOND);
    return app.api.read().state;
  };
  assert.strictEqual(readAt(0, "Offline"), "Degraded");
  assert.strictEqual(readAt(90, "Offline"), "Degraded");
  assert.deepStrictEqual(resolved(), [], "Nothing ends while the computer has a problem.");
  assert.strictEqual(readAt(120, "Connected"), "Healthy");
  assert.deepStrictEqual(resolved(), [], "Not on the first good answer.");
  assert.strictEqual(readAt(185, "Connected"), "Healthy");
  assert.deepStrictEqual(resolved(), ["own", "older"], "Only this computer's health alerts end.");
  assert.strictEqual(app.history.items[0].message, "7 current issues. — recovered");
  readAt(200, "Connected");
  assert.strictEqual(app.history.items[0].message, "7 current issues. — recovered", "The note is added once.");
  assert.strictEqual(app.saved.count, 1, "The history is saved once.");
});

results.forEach((line) => console.log(line));
console.log("Node health stability smoke passed.");
