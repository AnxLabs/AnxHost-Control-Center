// V2-G Wave 2 fleet aggregation (docs/MASTER_ROADMAP.md bullets 3 and 6).
//
// Desktop-side observation roll-up across every registered node plus
// controlled cross-node batch actions. The summary is NOT purely read-only:
// its refresh phase runs checkNodeHealth, which writes recorded connection
// state to the registry (bounded, deduplicated, and gated on
// manualDisconnect). Per-node instance/job counts reuse the Agent's existing
// read-only /api/v1/instances and /api/v1/jobs queries with the node's own
// credential. Job records stay owned by the executing node, so a node that
// cannot be reached reports its inventory as unavailable instead of inventing
// totals.
const agentClient = require("./agentClient");
const fleetHealth = require("../shared/fleetHealthModel");
const { adviseConnection, adviseItem } = require("../shared/recoveryAdvisor");
const { createHealthStabilizer } = require("../shared/healthStability");
const { normalizeAgentArtifactVersion, readDesktopBundledAgentArtifactVersion } = require("../shared/agentBuildIdentity");
const {
  APPLICATION_HOST_NODE_ID,
  checkNodeHealth,
  disconnectNode,
  getAllNodesSync,
  getNode,
  getNodeAgentConfig,
  isExplicitLocalAgentNode,
  reconnectNode,
} = require("./nodeService");

// One bound for every fleet fan-out (summary probes and batch actions) so a
// large registry can never open an unbounded number of concurrent Agent
// requests.
const FLEET_CONCURRENCY_LIMIT = 3;
const FLEET_QUERY_TIMEOUT_MS = 5000;
const FLEET_JOB_SAMPLE_LIMIT = 100;
// The fleet is read every 30 s while a window is open. Docker starts a process
// on each read, so it is asked at most this often.
const FLEET_DOCKER_READ_MS = 60 * 1000;
// Asking Windows about the Helper starts a process too, and is only done while
// this PC's own Agent doesn't answer.
const HELPER_READ_MS = 60 * 1000;
const FLEET_BATCH_MAX_TARGETS = 100;

const FLEET_ACTIONS = new Set(["start", "stop"]);
const REACHABLE_BATCH_STATES = new Set(["online", "degraded"]);
// States whose live inventory queries would only ever fail: the connection
// itself is down, rejected, or incompatible, so skip the request and say why.
const LIVE_QUERY_CONNECTION_STATES = new Set(["online", "degraded"]);

class FleetBatchError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.name = "FleetBatchError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

// Runs async tasks with at most `limit` in flight, preserving input order in
// the results. Tasks are expected to resolve (callers wrap their own errors);
// a rejecting task rejects the whole run.
async function runWithConcurrency(tasks, limit) {
  const boundedLimit = Math.max(1, Number(limit) || 1);
  const results = new Array(tasks.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(boundedLimit, tasks.length) }, async () => {
    while (nextIndex < tasks.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await tasks[index]();
    }
  });
  await Promise.all(workers);
  return results;
}

function normalizeConnectionStatus(node) {
  const status = String(node.connection?.status || node.lastConnectionState || "").toLowerCase();
  return status || "unknown";
}

function fleetStateCode(state) {
  return `NODE_${String(state || "unknown").toUpperCase().replace(/-/g, "_")}`;
}

function summarizeConnection(node) {
  if (node.kind === "application-host") {
    // The application host is the desktop itself; if this aggregation is
    // running, the host is up. Mirrors the connection publicNode fabricates.
    return {
      status: "online",
      displayStatus: "Online",
      connected: true,
      manualDisconnect: false,
      lastSeen: new Date().toISOString(),
    };
  }
  return {
    status: normalizeConnectionStatus(node),
    displayStatus: node.connection?.displayStatus || node.lastConnectionState || "Unknown",
    connected: node.connection?.connected === true,
    manualDisconnect: node.manualDisconnect === true,
    lastSeen: node.connection?.lastSeen || node.lastSuccessfulHealthCheck || null,
  };
}

function unavailableInventory(code, message) {
  return {
    available: false,
    code,
    message,
    instanceCount: null,
    runningInstanceCount: null,
    jobs: null,
  };
}

function summarizeInstances(instancesResponse) {
  const instances = Array.isArray(instancesResponse?.instances) ? instancesResponse.instances : [];
  const running = instances.filter((instance) => instance?.processRunning === true).length;
  return {
    available: true,
    instanceCount: instances.length,
    runningInstanceCount: running,
  };
}

function summarizeJobs(jobsResponse) {
  const jobs = Array.isArray(jobsResponse?.jobs) ? jobsResponse.jobs : [];
  const byState = {};
  for (const job of jobs) {
    const state = String(job?.state || "unknown");
    byState[state] = (byState[state] || 0) + 1;
  }
  return {
    available: true,
    sampled: jobs.length,
    total: Number.isFinite(Number(jobsResponse?.total)) ? Number(jobsResponse.total) : jobs.length,
    byState,
  };
}

const FLEET_READ_OPTIONS = { suppressConnectionRefusedLog: true, logThrottleMs: 60000 };

// What each computer last reported (Build 220-B), so one that stops answering
// still shows its last figures, marked as such. Kept in memory only. The key
// includes the address and device, so a computer saved again under the same id
// never inherits another computer's figures.
const lastFacts = new Map();
const incidentStarts = new Map();
let stabilizer = createHealthStabilizer();

function factsKey(node) {
  return [node.id, node.agentUrl || node.baseUrl || "", node.agentIdentity?.deviceId || ""].join("\u0000");
}

function resetFleetHealth() {
  lastFacts.clear();
  incidentStarts.clear();
  stabilizer = createHealthStabilizer();
  helperRead = { at: 0, value: null };
}

// `check` is the health check this pass just made; it carries the resource
// figures it read from the computer.
async function readComputerFacts(node, config, inventory, check) {
  const key = factsKey(node);
  const previous = lastFacts.get(key) || {};
  const facts = { ...previous, readErrors: {} };
  const options = { ...FLEET_READ_OPTIONS, timeoutMs: FLEET_QUERY_TIMEOUT_MS };
  if (inventory.available) facts.servers = fleetHealth.readServers(inventory.list, new Date().toISOString());
  else facts.readErrors.servers = inventory.message;
  if (check?.stats && check.stale !== true) facts.resources = fleetHealth.readResources(check.stats, check.checkedAt || new Date().toISOString());
  else facts.readErrors.resources = "This computer didn't send its readings.";
  if (!previous.dockerAskedAt || Date.now() - previous.dockerAskedAt >= FLEET_DOCKER_READ_MS) {
    facts.dockerAskedAt = Date.now();
    Object.assign(facts, await readDocker(config, options, previous, facts.readErrors));
  }
  lastFacts.set(key, facts);
  return facts;
}

// Docker that is missing, stopped or switched off is a normal state and not a
// problem. Only those say "no containers"; a failed read keeps the last list.
async function readDocker(config, options, previous, readErrors) {
  try {
    const response = await agentClient.getDockerContainers(config, { ...options, stats: false });
    if (response?.installed === false) return { dockerState: "not-installed", containers: null };
    if (response?.daemonRunning === false) return { dockerState: "not-running", containers: null };
    const containers = Array.isArray(response) ? response : response?.containers;
    if (!Array.isArray(containers)) return { dockerState: "unavailable", containers: previous.containers || null };
    const read = fleetHealth.readContainers(containers, new Date().toISOString());
    return { dockerState: "ok", containers: read, dockerHad: { total: read.total, readAt: read.readAt } };
  } catch (error) {
    if (/DOCKER_(DISABLED|NOT_INSTALLED|UNAVAILABLE|DAEMON|NOT_RUNNING)|FEATURE_DISABLED|PERMISSION_DENIED|FORBIDDEN/i.test(String(error?.code || ""))) {
      return { dockerState: "off", containers: null };
    }
    readErrors.containers = error?.message || "Docker couldn't be read.";
    return { dockerState: "unavailable", containers: previous.containers || null };
  }
}

// Is the Helper (the startup task that runs this PC's Agent) there and running?
// A read; null when it can't be told.
let helperRead = { at: 0, value: null };
async function readLocalHelper() {
  if (Date.now() - helperRead.at < HELPER_READ_MS) return helperRead.value;
  let value = null;
  try {
    value = await require("./agentControlService").getHelperState();
  } catch {}
  helperRead = { at: Date.now(), value };
  return value;
}

// Unfinished Blueprint deployments, each with the services left on one computer.
function readUnfinishedDeployments() {
  try {
    const { serviceNodeId } = require("../shared/fleetPlan");
    const byNode = new Map();
    for (const deployment of require("./blueprintService").listDeployments().deployments) {
      if (deployment.running || !["interrupted", "partial", "failed"].includes(deployment.state)) continue;
      for (const service of deployment.services) {
        if (service.state === "done" || service.state === "removed") continue;
        const nodeId = serviceNodeId(deployment, service);
        const list = byNode.get(nodeId) || new Map();
        const entry = list.get(deployment.id) || { id: deployment.id, blueprintName: deployment.blueprintName, state: deployment.state, services: [] };
        entry.services.push({ name: service.name, state: service.state, error: service.error ? { message: service.error.message } : null });
        list.set(deployment.id, entry);
        byNode.set(nodeId, list);
      }
    }
    return new Map([...byNode].map(([nodeId, list]) => [nodeId, [...list.values()]]));
  } catch {
    return new Map();
  }
}

function readTunnel(node) {
  if (node.transport?.type !== "ssh-tunnel") return null;
  try { return require("./nodeTunnelService").getNodeTunnelService().getStatus(node.id) || null; } catch { return null; }
}

// What each problem means and what can be done, next to the problem.
function addAdvice(health, { node, connection, helper, deployments }) {
  const context = { name: health.name, resources: health.resources, servers: health.servers };
  health.help = adviseConnection({
    name: health.name,
    url: node.agentUrl || node.baseUrl,
    local: isExplicitLocalAgentNode(node),
    connection: { ...connection, errorCode: node.lastHealthErrorCode },
    tunnel: readTunnel(node),
    helper,
  });
  for (const item of [...health.issues, ...health.maintenance]) {
    item.help = adviseItem(item.code, { ...context, deployment: deployments.find((entry) => entry.id === item.id) });
  }
  return health;
}

// One computer's health, from its own registry entry and its own last facts.
function describeNodeHealth(node, { now = Date.now(), helper = null, deployments = [] } = {}) {
  const key = factsKey(node);
  const facts = lastFacts.get(key) || {};
  const connection = summarizeConnection(node);
  const health = fleetHealth.describeComputer({
    nodeId: node.id,
    name: node.displayName || node.name || node.id,
    enabled: node.enabled !== false,
    connection: { ...connection, message: node.connection?.message || "" },
    agentBuild: normalizeAgentArtifactVersion(node.connection?.agentArtifactVersion || node.agentIdentity?.agentArtifactVersion || ""),
    desktopBuild: readDesktopBundledAgentArtifactVersion(),
    resources: facts.resources || null,
    servers: facts.servers || null,
    containers: facts.containers || null,
    dockerState: facts.dockerState || "not-read",
    dockerHad: facts.dockerHad || null,
    deployments,
    readErrors: facts.readErrors || {},
  }, { now, stabilizer });
  // When each problem was first seen while AnxHost was open.
  const starts = incidentStarts.get(key) || new Map();
  const open = new Set(health.issues.map((issue) => issue.code));
  for (const code of [...starts.keys()]) if (!open.has(code)) starts.delete(code);
  health.issues.forEach((issue) => {
    if (!starts.has(issue.code)) starts.set(issue.code, new Date(now).toISOString());
    issue.since = starts.get(issue.code);
  });
  incidentStarts.set(key, starts);
  return addAdvice(health, { node, connection, helper, deployments });
}

function forgetRemovedComputers(nodes) {
  const current = new Set(nodes.map(factsKey));
  for (const store of [lastFacts, incidentStarts]) {
    for (const key of [...store.keys()]) if (!current.has(key)) store.delete(key);
  }
}

async function collectNodeInventory(config) {
  // Sequential inside the node task so the fleet-wide fan-out stays at the
  // shared concurrency bound (each node holds one request slot at a time).
  try {
    const instancesResponse = await agentClient.listInstances(config, { ...FLEET_READ_OPTIONS, timeoutMs: FLEET_QUERY_TIMEOUT_MS });
    const instances = summarizeInstances(instancesResponse);
    let jobs = null;
    try {
      jobs = summarizeJobs(await agentClient.listJobs(config, { ...FLEET_READ_OPTIONS, limit: FLEET_JOB_SAMPLE_LIMIT, timeoutMs: FLEET_QUERY_TIMEOUT_MS }));
    } catch (error) {
      jobs = { available: false, code: error?.code || "JOB_QUERY_FAILED", message: error?.message || "Job records are unavailable for this node." };
    }
    return { available: true, ...instances, jobs, list: Array.isArray(instancesResponse?.instances) ? instancesResponse.instances : [] };
  } catch (error) {
    return unavailableInventory(
      error?.code || "INSTANCE_QUERY_FAILED",
      error?.message || "Instance inventory is unavailable for this node.",
    );
  }
}

function buildFleetEntry(node, inventory) {
  const connection = summarizeConnection(node);
  return {
    nodeId: node.id,
    displayName: node.displayName || node.name || node.id,
    kind: node.kind,
    group: node.kind === "agent" ? String(node.group || "") : "",
    enabled: node.enabled !== false,
    connection,
    instances: inventory?.available ? {
      available: true,
      instanceCount: inventory.instanceCount,
      runningInstanceCount: inventory.runningInstanceCount,
    } : {
      available: false,
      code: inventory?.code || "INVENTORY_UNAVAILABLE",
      message: inventory?.message || "Instance inventory is unavailable for this node.",
    },
    jobs: inventory?.jobs?.available ? {
      available: true,
      sampled: inventory.jobs.sampled,
      total: inventory.jobs.total,
      byState: inventory.jobs.byState,
    } : {
      available: false,
      code: inventory?.jobs?.code || inventory?.code || "JOBS_UNAVAILABLE",
      message: inventory?.jobs?.message || inventory?.message || "Job records are unavailable for this node.",
    },
    checkedAt: new Date().toISOString(),
  };
}

async function buildAgentFleetEntry(node, check = null) {
  const status = normalizeConnectionStatus(node);
  const canQueryLive = node.enabled !== false
    && node.manualDisconnect !== true
    && LIVE_QUERY_CONNECTION_STATES.has(status);
  let inventory;
  if (!canQueryLive) {
    inventory = unavailableInventory(
      node.enabled === false ? "NODE_DISABLED" : fleetStateCode(node.manualDisconnect === true ? "disconnected" : status),
      node.enabled === false
        ? "Node is disabled."
        : node.manualDisconnect === true
          ? "Node is manually disconnected; reconnect it to aggregate inventory."
          : "Node connection is not online; live inventory was not queried.",
    );
  } else {
    // Node credentials live in the protected per-node credential store, so the
    // request config must go through nodeService's resolver; an unlock or
    // lookup failure degrades this node's inventory instead of the whole fleet.
    try {
      const config = getNodeAgentConfig(node.id);
      inventory = await collectNodeInventory(config);
      await readComputerFacts(node, config, inventory, check);
    } catch (error) {
      inventory = unavailableInventory(
        error?.code || "NODE_CONFIG_UNAVAILABLE",
        error?.message || "Node credentials are unavailable; live inventory was not queried.",
      );
    }
  }
  return buildFleetEntry(node, inventory);
}

function buildApplicationHostFleetEntry(node) {
  return buildFleetEntry(node, unavailableInventory(
    "APPLICATION_HOST_NOT_AGENT",
    "The application host is this desktop; live fleet inventory applies to Agent nodes.",
  ));
}

function addByState(totals, byState) {
  for (const [state, count] of Object.entries(byState || {})) {
    totals[state] = (totals[state] || 0) + count;
  }
}

function buildFleetTotals(entries) {
  const totals = {
    nodes: entries.length,
    agents: entries.filter((entry) => entry.kind === "agent").length,
    applicationHosts: entries.filter((entry) => entry.kind === "application-host").length,
    online: 0,
    offline: 0,
    degraded: 0,
    authenticationFailed: 0,
    agentIncompatible: 0,
    connecting: 0,
    unknown: 0,
    disabled: 0,
    manuallyDisconnected: 0,
    instanceCount: 0,
    runningInstanceCount: 0,
    inventoryAvailableNodes: 0,
    inventoryUnavailableNodes: 0,
    jobs: {},
    jobsAvailableNodes: 0,
    jobsUnavailableNodes: 0,
  };
  for (const entry of entries) {
    if (entry.enabled === false) totals.disabled += 1;
    const status = entry.connection.status;
    if (status === "online") totals.online += 1;
    else if (status === "offline") totals.offline += 1;
    else if (status === "degraded") totals.degraded += 1;
    else if (status === "authentication_failed") totals.authenticationFailed += 1;
    else if (status === "agent_incompatible") totals.agentIncompatible += 1;
    else if (status === "connecting") totals.connecting += 1;
    else totals.unknown += 1;
    if (entry.connection.manualDisconnect === true) totals.manuallyDisconnected += 1;
    if (entry.instances.available) {
      totals.inventoryAvailableNodes += 1;
      totals.instanceCount += entry.instances.instanceCount || 0;
      totals.runningInstanceCount += entry.instances.runningInstanceCount || 0;
    } else {
      totals.inventoryUnavailableNodes += 1;
    }
    if (entry.jobs.available) {
      totals.jobsAvailableNodes += 1;
      addByState(totals.jobs, entry.jobs.byState);
    } else {
      totals.jobsUnavailableNodes += 1;
    }
  }
  return totals;
}

// Read-only fleet roll-up. Phase 1 refreshes each Agent node's connection
// state with the desktop's existing per-node health check (the same check the
// node registry polling runs), so the roll-up reflects current reachability
// instead of a stale snapshot; a failed probe keeps the node's last recorded
// state and the roll-up reports it honestly. Phase 2 aggregates registry
// connection state plus best-effort live instance/job counts for Agent nodes
// the desktop can currently reach. Every fan-out respects the shared bound.
//
// Build 220-B: the same pass reads each reachable computer's resources and
// Docker, and `health` describes the fleet from them. Callers that ask while a
// pass is running share it, so opening a page never doubles the requests.
let summaryInFlight = null;

function getFleetSummary(options = {}) {
  if (options.concurrencyLimit) return readFleetSummary(options);
  if (!summaryInFlight) {
    summaryInFlight = readFleetSummary(options).finally(() => { summaryInFlight = null; });
  }
  return summaryInFlight;
}

async function readFleetSummary(options = {}) {
  const limit = Number(options.concurrencyLimit) || FLEET_CONCURRENCY_LIMIT;
  const agentNodes = getAllNodesSync().filter((node) => node.kind === "agent");
  const checks = new Map();
  await runWithConcurrency(agentNodes.map((node) => async () => {
    try {
      checks.set(node.id, await checkNodeHealth(node.id, { timeoutMs: FLEET_QUERY_TIMEOUT_MS }));
    } catch {
      // checkNodeHealth resolves agent failures into recorded states; reaching
      // here means the probe itself failed, so the roll-up falls back to the
      // registry's last recorded state for this node.
    }
  }), limit);
  const entries = await runWithConcurrency(getAllNodesSync().map((node) => async () => {
    return node.kind === "application-host"
      ? buildApplicationHostFleetEntry(node)
      : buildAgentFleetEntry(node, checks.get(node.id));
  }), limit);
  // The registry as it is now: a computer removed, or moved to another address,
  // while the others were being read is described by what it is now.
  const nodes = getAllNodesSync().filter((node) => node.kind === "agent");
  forgetRemovedComputers(nodes);
  const helper = nodes.some((node) => isExplicitLocalAgentNode(node) && node.enabled !== false && node.manualDisconnect !== true && normalizeConnectionStatus(node) === "offline") ? await readLocalHelper() : null;
  const unfinished = readUnfinishedDeployments();
  const computers = nodes.map((node) => describeNodeHealth(node, { helper, deployments: unfinished.get(node.id) || [] }));
  return {
    checkedAt: new Date().toISOString(),
    concurrencyLimit: FLEET_CONCURRENCY_LIMIT,
    nodes: entries,
    totals: buildFleetTotals(entries),
    health: { ...fleetHealth.describeFleet(computers), computers },
  };
}

function normalizeBatchTargets(nodeIds) {
  const raw = Array.isArray(nodeIds) ? nodeIds : [];
  const targets = [];
  const seen = new Set();
  for (const value of raw) {
    const nodeId = String(value || "").trim();
    if (!nodeId || seen.has(nodeId)) continue;
    seen.add(nodeId);
    targets.push(nodeId);
  }
  return targets;
}

function resolveBatchTarget(nodeId) {
  let node = null;
  try {
    node = getNode(nodeId);
  } catch (error) {
    if (error?.code !== "NODE_NOT_FOUND") throw error;
  }
  if (!node) {
    return { ok: false, code: "NODE_NOT_FOUND", message: `Node ${nodeId} is not registered.`, node: null };
  }
  if (node.kind === "application-host" || nodeId === APPLICATION_HOST_NODE_ID || nodeId === "default") {
    return {
      ok: false,
      code: "APPLICATION_HOST_READ_ONLY",
      message: "The built-in application host is not a fleet batch target.",
      node,
    };
  }
  return { ok: true, code: "OK", message: "", node };
}

function buildBatchRecord(nodeId, node, outcome) {
  return {
    nodeId,
    nodeName: node?.displayName || node?.name || nodeId,
    ok: outcome.ok === true,
    code: outcome.code || (outcome.ok ? "OK" : "FLEET_BATCH_FAILED"),
    message: outcome.message || "",
    ...(outcome.state ? { state: outcome.state } : {}),
  };
}

// Cross-node batch actions. "start" reconnects the node connection (clears an
// owner disconnect and re-runs the health check); "stop" disconnects it. Every
// action resolves its own target from the registry, so a wrong or missing node
// id becomes a per-node failure record instead of touching another node.
// Stopping connections is destructive and requires explicit confirmation.
async function runFleetBatchAction(payload = {}) {
  const action = String(payload.action || "").trim().toLowerCase();
  if (!FLEET_ACTIONS.has(action)) {
    throw new FleetBatchError("FLEET_BATCH_ACTION_INVALID", 'Batch action must be "start" or "stop".');
  }
  if (action === "stop" && payload.confirm !== true) {
    throw new FleetBatchError(
      "FLEET_BATCH_CONFIRMATION_REQUIRED",
      "Confirm before disconnecting nodes: this stops AnxHost management of each target.",
      409,
    );
  }
  const targets = normalizeBatchTargets(payload.nodeIds);
  if (!targets.length) {
    throw new FleetBatchError("FLEET_BATCH_TARGETS_REQUIRED", "Select at least one node for the batch action.");
  }
  if (targets.length > FLEET_BATCH_MAX_TARGETS) {
    throw new FleetBatchError(
      "FLEET_BATCH_TOO_LARGE",
      `Batch actions are limited to ${FLEET_BATCH_MAX_TARGETS} nodes per run.`,
      413,
    );
  }
  const startedAt = new Date().toISOString();
  const results = await runWithConcurrency(targets.map((nodeId) => async () => {
    const target = resolveBatchTarget(nodeId);
    if (!target.ok) {
      return buildBatchRecord(nodeId, target.node, target);
    }
    try {
      if (action === "stop") {
        disconnectNode(nodeId);
        return buildBatchRecord(nodeId, target.node, { ok: true, code: "OK", message: "Node disconnected." });
      }
      const outcome = await reconnectNode(nodeId);
      const state = String(outcome?.state || "unknown");
      const ok = REACHABLE_BATCH_STATES.has(state);
      return buildBatchRecord(nodeId, target.node, {
        ok,
        code: ok ? "OK" : fleetStateCode(state),
        message: outcome?.message || (ok ? "Node connection restored." : "Node could not be reconnected."),
        state,
      });
    } catch (error) {
      return buildBatchRecord(nodeId, target.node, {
        ok: false,
        code: error?.code || "FLEET_BATCH_FAILED",
        message: error?.message || "Batch action failed for this node.",
      });
    }
  }), FLEET_CONCURRENCY_LIMIT);
  const succeeded = results.filter((result) => result.ok).length;
  return {
    action,
    startedAt,
    finishedAt: new Date().toISOString(),
    concurrencyLimit: FLEET_CONCURRENCY_LIMIT,
    results,
    summary: {
      total: results.length,
      succeeded,
      failed: results.length - succeeded,
    },
  };
}

module.exports = {
  FLEET_BATCH_MAX_TARGETS,
  FLEET_CONCURRENCY_LIMIT,
  getFleetSummary,
  resetFleetHealth,
  runFleetBatchAction,
  runWithConcurrency,
};
