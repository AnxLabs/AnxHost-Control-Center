"use strict";

const healthStability = require("./healthStability");
const buildIdentity = require("./agentBuildIdentity");

// Build 220-B: what the Fleet Health Center says about each computer
// (docs/anxhost/FLEET.md). Pure: facts in, words out; it reads nothing.
//
// - Every figure belongs to the computer it was read from and carries the time
//   it was read. A computer that stopped answering keeps its last figures,
//   marked as last known, and is never called healthy because of them.
// - "Not reported" (an older Agent, Docker that is off) is not a problem, and
//   it is never a zero.
// - CPU and memory must stay high over separate samples before they count.

const THRESHOLDS = Object.freeze({
  // The same disk limits as the alert engine and the node health panel.
  diskWarningPercent: 85,
  diskCriticalPercent: 95,
  memoryWarningPercent: 92,
  cpuWarningPercent: 95,
});
const STALE_AFTER_MS = 2 * 60 * 1000;
const SEVERITY = Object.freeze({ critical: 0, warning: 1 });
const STATE_LABELS = Object.freeze({
  healthy: "Healthy",
  attention: "Needs attention",
  critical: "Problem",
  offline: "Offline",
  disconnected: "Disconnected by you",
  disabled: "Turned off in AnxHost",
  checking: "Checking",
});

const finite = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

function percentOf(used, total) {
  return finite(used) !== null && finite(total) ? Math.round((used / total) * 100) : null;
}

// The Agent's stats reply, reduced to what is shown. A figure the Agent did
// not send stays null.
function readResources(system, measuredAt) {
  if (!system || typeof system !== "object") return null;
  const total = finite(system.memory?.total);
  const available = finite(system.memory?.available ?? system.memory?.free);
  const diskTotal = finite(system.disk?.total);
  const diskFree = finite(system.disk?.free ?? system.disk?.available);
  const percent = finite(system.disk?.percent ?? system.disk?.usagePercent ?? system.disk?.usedPercent);
  const reboot = system.rebootRequired && typeof system.rebootRequired === "object" ? system.rebootRequired : null;
  return {
    measuredAt,
    cpuPercent: finite(system.cpu?.usagePercent),
    cpuCores: finite(system.cpu?.cores),
    memoryTotal: total,
    memoryAvailable: available,
    memoryPercent: total && available !== null ? percentOf(total - available, total) : finite(system.memory?.percent),
    diskTotal,
    diskFree,
    diskPercent: percent !== null ? Math.round(percent) : diskTotal && diskFree !== null ? percentOf(diskTotal - diskFree, diskTotal) : null,
    uptimeSeconds: finite(system.uptimeSeconds),
    // true, false, or null when this Agent or system doesn't say.
    rebootRequired: reboot && reboot.supported === true ? reboot.required === true : null,
    rebootPackages: Array.isArray(reboot?.packages) ? reboot.packages.filter((name) => typeof name === "string").slice(0, 5) : [],
  };
}

const FAILED = new Set(["failed", "crashed", "unhealthy", "error"]);

function readServers(instances, readAt) {
  const list = (Array.isArray(instances) ? instances : []).filter((entry) => entry && entry.id);
  const stateOf = (entry) => String(entry.processState || entry.state || entry.status || "").toLowerCase();
  const isRunning = (entry) => entry.processRunning === true || stateOf(entry) === "running";
  const failed = list.filter((entry) => FAILED.has(stateOf(entry)) || FAILED.has(String(entry.healthState || "").toLowerCase()));
  return {
    readAt,
    total: list.length,
    running: list.filter(isRunning).length,
    failed: failed.map((entry) => ({ id: String(entry.id), name: String(entry.displayName || entry.name || entry.id), reason: entry.failureReason || null })),
  };
}

function readContainers(containers, readAt) {
  const list = (Array.isArray(containers) ? containers : []).filter((entry) => entry && (entry.id || entry.name));
  const name = (entry) => String(entry.name || entry.id).replace(/^\//, "");
  const status = (entry) => String(entry.status || "");
  const running = (entry) => String(entry.state || "").toLowerCase() === "running" || /^up\b/i.test(status(entry));
  const unhealthy = (entry) => running(entry) && (String(entry.health || "").toLowerCase() === "unhealthy" || /\(unhealthy\)/i.test(status(entry)));
  const restarting = (entry) => String(entry.state || "").toLowerCase() === "restarting";
  return {
    readAt,
    total: list.length,
    running: list.filter(running).length,
    unhealthy: list.filter(unhealthy).map(name),
    restarting: list.filter(restarting).map(name),
  };
}

function names(entries, limit = 3) {
  const labels = entries.map((entry) => (typeof entry === "string" ? entry : entry.name));
  return labels.length > limit ? `${labels.slice(0, limit).join(", ")} and ${labels.length - limit} more` : labels.join(", ");
}

function connectionIssue(status, name, connection) {
  if (status === "authentication_failed") return { code: "KEY_REFUSED", severity: "critical", title: "The Agent refused AnxHost's key", detail: `${name} answers, but it doesn't accept the saved key. Nothing on it can be managed until the connection is repaired.` };
  if (status === "agent_incompatible") return { code: "AGENT_INCOMPATIBLE", severity: "critical", title: "This Agent can't work with this version of AnxHost", detail: connection.message || "Update the older of the two." };
  if (status === "degraded") return { code: "PARTLY_ANSWERING", severity: "warning", title: "The Agent answers only part of its checks", detail: connection.message || "Some information may be missing." };
  return null;
}

// input: {
//   nodeId, name, enabled, platform,
//   connection: { status, manualDisconnect, lastSeen, checkedAt, message },
//   agentBuild, desktopBuild,
//   resources, servers, containers   (from the readers above) or null,
//   dockerHad: { total, readAt } of the last container list that was read,
//   deployments: unfinished Blueprint deployments on this computer,
//   dockerState: "ok" | "not-installed" | "not-running" | "off" |
//     "unavailable" | "not-read",
//   readErrors: { resources, servers, containers }  (text) }
// stabilizer: one createHealthStabilizer() kept by the caller, so repeated
// samples of the same computer can be compared.
function describeComputer(input = {}, { now = Date.now(), stabilizer = null } = {}) {
  const connection = input.connection || {};
  const name = input.name || input.nodeId || "This computer";
  const status = String(connection.status || "unknown").toLowerCase();
  const answered = status === "online" || status === "degraded";
  const stale = (at) => !answered || !at || now - Date.parse(at) > STALE_AFTER_MS;
  const age = (at) => {
    const time = Date.parse(at || "");
    return Number.isFinite(time) ? healthStability.formatAge(now - time) : null;
  };
  const mark = (facts, at) => (facts ? { ...facts, stale: stale(at), age: age(at) } : null);
  const resources = mark(input.resources, input.resources?.measuredAt);
  const servers = mark(input.servers, input.servers?.readAt);
  const containers = mark(input.containers, input.containers?.readAt);

  const issues = [];
  const fromConnection = connectionIssue(status, name, connection);
  if (fromConnection) issues.push(fromConnection);

  // Only a computer that answers can have a problem reported from its figures.
  // A check that has gone quiet keeps the last problem it found and says when:
  // no answer is never good news. CPU and memory change too fast for that.
  const dated = (facts, detail) => (facts.stale ? `${detail} Last checked ${facts.age}.` : detail);
  if (answered && resources) {
    const { diskPercent } = resources;
    if (diskPercent !== null && diskPercent >= THRESHOLDS.diskWarningPercent) {
      const full = diskPercent >= THRESHOLDS.diskCriticalPercent;
      issues.push({ code: "DISK_PRESSURE", severity: full ? "critical" : "warning", title: full ? "The disk is almost full" : "Disk space is running low", detail: dated(resources, `${diskPercent}% is used on the drive that holds the servers. Saves and backups fail when it is full.`) });
    }
    const measured = (id, percent, limit) => {
      const high = percent !== null && percent >= limit;
      if (resources.stale) return false;
      if (!stabilizer || percent === null) return high;
      const [result] = stabilizer.stabilize(`fleet:${input.nodeId}:${id}`, [{ id, state: high ? "Warning" : "Healthy", issueCount: high ? 1 : 0, evidence: "", checkedAt: resources.measuredAt, measurement: true }], now);
      return result.state !== "Healthy";
    };
    if (measured("memory", resources.memoryPercent, THRESHOLDS.memoryWarningPercent)) issues.push({ code: "MEMORY_HIGH", severity: "warning", title: "Memory has stayed almost full", detail: `${resources.memoryPercent}% is in use. Servers may slow down or be closed by the system.` });
    if (measured("cpu", resources.cpuPercent, THRESHOLDS.cpuWarningPercent)) issues.push({ code: "CPU_HIGH", severity: "warning", title: "The processor has stayed busy", detail: `${Math.round(resources.cpuPercent)}% is in use. Games may lag.` });
  }
  if (answered && servers && servers.failed.length) {
    const [first] = servers.failed;
    issues.push({ code: "SERVERS_FAILED", severity: "warning", title: servers.failed.length === 1 ? `${first.name} has failed` : `${servers.failed.length} servers have failed`, detail: dated(servers, servers.failed.length === 1 ? "Open it to see why and start it again." : `${names(servers.failed)}. Open each one to see why.`), instanceId: first.id });
  }
  if (answered && input.readErrors?.servers) issues.push({ code: "SERVERS_UNREADABLE", severity: "warning", title: "The list of servers couldn't be read", detail: input.readErrors.servers });
  if (answered && containers) {
    if (containers.unhealthy.length) issues.push({ code: "CONTAINERS_UNHEALTHY", severity: "warning", title: `${plural(containers.unhealthy.length, "container")} failing ${containers.unhealthy.length === 1 ? "its" : "their"} health check`, detail: dated(containers, `${names(containers.unhealthy)}.`) });
    if (containers.restarting.length) issues.push({ code: "CONTAINERS_RESTARTING", severity: "warning", title: `${plural(containers.restarting.length, "container")} restarting again and again`, detail: dated(containers, `${names(containers.restarting)}.`) });
  }

  // Docker that was never used is nobody's problem. Containers that were there
  // and can't run now are.
  if (answered && input.dockerState === "not-running" && input.dockerHad?.total > 0) {
    issues.push({ code: "DOCKER_STOPPED", severity: "warning", title: "Docker has stopped", detail: `${plural(input.dockerHad.total, "container")} ${input.dockerHad.total === 1 ? "was" : "were"} there ${age(input.dockerHad.readAt)}. None of them can run until Docker does.` });
  }

  // Things to plan, not problems.
  const maintenance = [];
  for (const deployment of input.deployments || []) {
    const left = deployment.services.filter((service) => service.state !== "done" && service.state !== "removed").map((service) => service.name);
    maintenance.push({ code: "DEPLOYMENT_UNFINISHED", id: deployment.id, title: `"${deployment.blueprintName}" isn't fully installed`, detail: `${deployment.state === "interrupted" ? "Interrupted" : "Stopped"} before ${names(left)} ${left.length === 1 ? "was" : "were"} installed.` });
  }
  if (answered && resources?.rebootRequired === true) maintenance.push({ code: "REBOOT_REQUIRED", title: "A restart of the computer is waiting", detail: `The system asks for a restart to finish its updates${resources.rebootPackages.length ? ` (${resources.rebootPackages.join(", ")})` : ""}. Stop its servers first. AnxHost never restarts a computer.` });
  const comparison = input.agentBuild && input.desktopBuild ? buildIdentity.compareAgentArtifactVersions(input.agentBuild, input.desktopBuild) : null;
  if (comparison !== null && comparison < 0) maintenance.push({ code: "AGENT_UPDATE", title: "An Agent update is available", detail: `${buildLabel(input.agentBuild)} is installed and ${buildLabel(input.desktopBuild)} is available. Updating restarts the Agent, which stops the servers it runs itself.` });
  if (comparison !== null && comparison > 0) maintenance.push({ code: "APP_OLDER", title: "This app is older than the Agent", detail: "Update AnxHost on this PC." });

  issues.sort((left, right) => SEVERITY[left.severity] - SEVERITY[right.severity]);
  const state = input.enabled === false ? "disabled"
    : connection.manualDisconnect === true ? "disconnected"
      : status === "offline" ? "offline"
        : status === "connecting" || status === "unknown" ? "checking"
          : issues.some((issue) => issue.severity === "critical") ? "critical"
            : issues.length ? "attention"
              // "Healthy" needs a current reading, not only an answer.
              : (resources && !resources.stale) || (servers && !servers.stale) ? "healthy" : "checking";
  const lastContact = connection.lastSeen || null;
  const headline = state === "healthy" ? "Everything checked is fine."
    : state === "offline" ? `Not answering. ${lastContact ? `Last contact ${age(lastContact)}.` : "It has never answered."}`
      : state === "disconnected" ? "AnxHost doesn't contact this computer until you reconnect it. Disconnecting doesn't stop its servers."
        : state === "disabled" ? "AnxHost doesn't contact this computer."
          : state === "checking" && answered ? "It answers, but its readings haven't arrived yet."
          : state === "checking" ? `Waiting for an answer.${lastContact ? ` Last contact ${age(lastContact)}.` : ""}`
            : issues.length === 1 ? issues[0].title : `${issues[0].title}, and ${plural(issues.length - 1, "other problem")}.`;

  return {
    nodeId: input.nodeId,
    name,
    state,
    stateLabel: STATE_LABELS[state],
    headline,
    answered,
    lastContact,
    lastContactAge: age(lastContact),
    agentBuild: input.agentBuild || null,
    agentBuildLabel: input.agentBuild ? buildLabel(input.agentBuild) : "Not reported",
    compatible: status === "agent_incompatible" ? false : answered ? true : null,
    issues,
    maintenance,
    resources,
    servers,
    containers,
    dockerState: input.dockerState || "not-read",
    // For a computer that isn't answering: what the figures are worth.
    lastKnownNote: !answered && (resources || servers) ? `The figures below are from ${age(resources?.measuredAt || servers?.readAt)}. They may have changed.` : null,
  };
}

function buildLabel(build) {
  const match = /^(.+)-build(\d+)$/.exec(String(build || ""));
  return match ? `Build ${match[2]}` : String(build || "");
}

function describeFleet(computers) {
  const count = (state) => computers.filter((computer) => computer.state === state).length;
  const live = computers.filter((computer) => computer.servers && !computer.servers.stale);
  const liveDocker = computers.filter((computer) => computer.containers && !computer.containers.stale);
  const sum = (list, read) => list.reduce((total, computer) => total + read(computer), 0);
  const totals = {
    computers: computers.length,
    answering: computers.filter((computer) => computer.answered).length,
    healthy: count("healthy"),
    attention: count("attention"),
    critical: count("critical"),
    offline: count("offline"),
    disconnected: count("disconnected") + count("disabled"),
    checking: count("checking"),
    // Only computers that answered are added up, and the text says how many.
    serversReadOn: live.length,
    servers: live.length ? sum(live, (computer) => computer.servers.total) : null,
    serversRunning: live.length ? sum(live, (computer) => computer.servers.running) : null,
    containersReadOn: liveDocker.length,
    containers: liveDocker.length ? sum(liveDocker, (computer) => computer.containers.total) : null,
    containersRunning: liveDocker.length ? sum(liveDocker, (computer) => computer.containers.running) : null,
    incidents: sum(computers, (computer) => computer.issues.length) + count("offline"),
    maintenance: sum(computers, (computer) => computer.maintenance.length),
  };
  const problem = totals.critical + totals.offline;
  const tone = problem ? "critical" : totals.attention ? "warning" : totals.checking || !totals.computers ? "planned" : "ok";
  const parts = [];
  if (totals.offline) parts.push(`${totals.offline} offline`);
  if (totals.critical) parts.push(`${totals.critical} with a problem`);
  if (totals.attention) parts.push(`${totals.attention} ${totals.attention === 1 ? "needs" : "need"} attention`);
  if (totals.checking) parts.push(`${totals.checking} being checked`);
  return {
    totals,
    tone,
    label: !totals.computers ? "No computers" : parts.length ? (problem ? "Problem" : totals.attention ? "Needs attention" : "Checking") : totals.healthy ? "Healthy" : "Disconnected",
    summary: !totals.computers ? "Add a computer to see its health here."
      : parts.length ? `${plural(totals.computers, "computer")}: ${parts.join(", ")}.`
        : totals.disconnected ? `${totals.healthy} healthy, ${totals.disconnected} disconnected by you.`
          : `${totals.computers === 1 ? "Your computer is" : `All ${totals.computers} computers are`} healthy.`,
  };
}

module.exports = { STALE_AFTER_MS, STATE_LABELS, THRESHOLDS, buildLabel, describeComputer, describeFleet, readContainers, readResources, readServers };
