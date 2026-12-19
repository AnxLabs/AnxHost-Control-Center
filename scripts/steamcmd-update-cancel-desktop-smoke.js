// The desktop's side of SteamCMD update Cancel (issue #53). An Agent before
// Build 213 acknowledges a Cancel sent before SteamCMD starts and then runs
// the update anyway, so the desktop must not offer one it can't honour.
// The real marketplaceInstallService with agentClient calls stubbed; every
// network call and child process is blocked.
//   D1 older Agent, before SteamCMD starts: Cancel is not offered and says
//      why; a cancel through the operation is refused, nothing is sent
//   D2 older Agent: a durable-job cancel is held, sent the moment SteamCMD
//      runs, and the update ends cancelled
//   D3 Build 213 Agent (cancelBeforeStart): Cancel is offered during the
//      backup and reaches the Agent at once
//   D4 older Agent: a held cancel the update outran is reported as finished,
//      never as cancelled
//   D5 the Download Manager's Cancel (marketplace:cancelDownload) refuses an
//      update that can't be cancelled yet instead of showing "cancelled"
//   D6 an Agent before Build 221 can only back up a whole server, up to
//      512 MB: AnxHost makes the backup itself, and for a larger server the
//      saves, then updates without the Agent's own backup
//   D7 a Build 221 Agent, or one that doesn't say its build, does it itself
//   D8 when AnxHost's backup fails, or the update is cancelled during it,
//      SteamCMD is never started
//   D9 an older Agent that can't find a large server's saves: the update stops,
//      unless AnxHost sees that the game has none yet
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "anx-steam-cancel-desktop-"));
const configDir = path.join(root, "config");
fs.mkdirSync(configDir, { recursive: true });
fs.writeFileSync(path.join(configDir, "agent.json"), `${JSON.stringify({ backendMode: "local", agentUrl: "http://127.0.0.1:9", agentToken: "", schemaVersion: 1 }, null, 2)}\n`);
Object.assign(process.env, {
  ANXHUB_CONFIG_DIR: configDir,
  ANXHUB_AGENT_CONFIG_PATH: path.join(configDir, "agent.json"),
  ANXOS_CONFIG_DIR: path.join(root, "anxos-config"),
  ANXOS_LOG_DIR: path.join(root, "logs"),
  AGENT_INSTANCE_ROOT: path.join(root, "instances"),
  AGENT_BACKUP_ROOT: path.join(root, "backups"),
  AGENT_TEMP_DIR: path.join(root, "tmp"),
  AGENT_LOG_DIR: path.join(root, "agent-logs"),
  AGENT_IDENTITY_PATH: path.join(root, "identity.json"),
  AGENT_URL: "http://127.0.0.1:9",
});
for (const key of ["ANXOS_CONFIG_DIR", "ANXOS_LOG_DIR", "AGENT_INSTANCE_ROOT", "AGENT_BACKUP_ROOT", "AGENT_TEMP_DIR", "AGENT_LOG_DIR"]) fs.mkdirSync(process.env[key], { recursive: true });

global.fetch = async (url) => { throw new Error(`blocked fetch ${url}`); };
for (const name of ["http", "https"]) {
  const mod = require(name);
  mod.request = () => { throw new Error(`blocked ${name}.request`); };
  mod.get = () => { throw new Error(`blocked ${name}.get`); };
}
const childProcess = require("child_process");
for (const fn of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  childProcess[fn] = () => { throw new Error(`blocked ${fn}`); };
}
const quiet = () => {};
console.info = quiet; console.warn = quiet; console.debug = quiet;

const repo = path.resolve(__dirname, "..");
const jobLifecycle = require(path.join(repo, "src/shared/instances/jobLifecycle"));
jobLifecycle.configureJobLifecycle({ getRoot: () => path.join(process.env.AGENT_INSTANCE_ROOT, "jobs") });
const agentClient = require(path.join(repo, "src/services/agentClient"));
const marketplaceInstallService = require(path.join(repo, "src/services/marketplaceInstallService"));
const longOperations = require(path.join(repo, "src/shared/longOperationService"));
const marketplaceService = require(path.join(repo, "src/services/marketplaceService"));

function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function waitFor(check, label, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out: ${label}`);
}

let status = {};
let execution = deferred();
const cancels = [];
agentClient.repairLegacySteamCmdMetadata = async () => ({ repaired: false });
agentClient.beginSteamCmdUpdateSession = async (_id, payload) => ({ token: "t", operationId: payload.operationId });
agentClient.executeSteamCmdUpdate = () => execution.promise;
agentClient.getSteamCmdUpdateStatus = async () => ({ ...status });
agentClient.cancelInstallationSession = async (_id, proof) => { cancels.push(proof.operationId); return { cancelled: true }; };
agentClient.closeSteamCmdUpdateSession = async () => ({ closed: true });

function startUpdate(instanceId) {
  const run = marketplaceInstallService.updateSteamCmdInstance({ nodeId: "application-host", instanceId });
  run.catch(() => {});
  return run;
}

const operationFor = (instanceId) => longOperations.listOperations({}).find((entry) => entry.metadata?.instanceId === instanceId && entry.metadata?.type === "steamcmd-update");
const polled = async (instanceId, predicate, label) => waitFor(() => { const operation = operationFor(instanceId); return operation && predicate(operation) ? operation : null; }, label);
const jobFor = async (instanceId) => (await jobLifecycle.listJobs({ instanceId })).jobs.find((job) => !["succeeded", "failed", "cancelled"].includes(job.state));

async function main() {
  // D1
  status = { stage: "backup", label: "Backing up the server before the update...", running: false };
  execution = deferred();
  cancels.length = 0;
  const run1 = startUpdate("old-agent-1");
  const op1 = await polled("old-agent-1", (operation) => /Cancel is available once SteamCMD starts/.test(operation.message || ""), "waiting note");
  assert.strictEqual(op1.canCancel, false, "an older Agent's update can't be cancelled before SteamCMD starts");
  await assert.rejects(longOperations.cancelOperation(op1.id), (error) => error.code === "OPERATION_NOT_CANCELLABLE");
  assert.strictEqual(cancels.length, 0, "nothing is sent to the Agent");
  status = { stage: "downloading", label: "Downloading...", running: true };
  const op1b = await polled("old-agent-1", (operation) => operation.canCancel === true, "Cancel offered once SteamCMD runs");
  assert.ok(!/Cancel is available once/.test(op1b.message || ""));
  execution.resolve({ buildIdBefore: "41", buildIdAfter: "42", buildChanged: true });
  await run1;
  console.log("  ok D1 older Agent: no Cancel before SteamCMD starts (refused, nothing sent), offered once it runs");

  // D2
  status = { stage: "preparing", label: "Waiting for another SteamCMD task on this node...", running: false };
  execution = deferred();
  cancels.length = 0;
  const run2 = startUpdate("old-agent-2");
  await polled("old-agent-2", (operation) => operation.canCancel === false && /Waiting for another SteamCMD task/.test(operation.message || ""), "queued");
  const job2 = await waitFor(() => jobFor("old-agent-2"), "job record");
  await jobLifecycle.cancelJob(job2.jobId || job2.id, { reason: "smoke" });
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.strictEqual(cancels.length, 0, "the held cancel is not sent while the Agent would ignore it");
  status = { stage: "connecting", label: "Connecting to Steam...", running: true };
  await waitFor(() => cancels.length === 1, "held cancel sent once SteamCMD runs");
  execution.reject(Object.assign(new Error("cancelled"), { code: "STEAMCMD_UPDATE_CANCELLED" }));
  await assert.rejects(run2);
  assert.strictEqual(operationFor("old-agent-2").status, "cancelled");
  console.log("  ok D2 older Agent: a job cancel is held, sent when SteamCMD runs, and the update ends cancelled");

  // D3
  status = { stage: "backup", label: "Backing up the server before the update...", running: false, cancelBeforeStart: true };
  execution = deferred();
  cancels.length = 0;
  const run3 = startUpdate("new-agent-3");
  const op3 = await polled("new-agent-3", (operation) => operation.canCancel === true, "Cancel offered during backup");
  assert.ok(!/Cancel is available once/.test(op3.message || ""));
  await longOperations.cancelOperation(op3.id);
  await waitFor(() => cancels.length === 1, "cancel sent at once");
  execution.reject(Object.assign(new Error("cancelled"), { code: "STEAMCMD_UPDATE_CANCELLED" }));
  await assert.rejects(run3);
  console.log("  ok D3 Build 213 Agent: Cancel is offered during the backup and sent at once");

  // D4
  status = { stage: "backup", label: "Backing up the server before the update...", running: false };
  execution = deferred();
  cancels.length = 0;
  const run4 = startUpdate("old-agent-4");
  await polled("old-agent-4", (operation) => operation.canCancel === false && /Backing up/.test(operation.message || ""), "backup");
  const job4 = await waitFor(() => jobFor("old-agent-4"), "job record");
  await jobLifecycle.cancelJob(job4.jobId || job4.id, { reason: "smoke" });
  execution.resolve({ buildIdBefore: "41", buildIdAfter: "42", buildChanged: true });
  await run4.catch(() => {});
  const op4 = operationFor("old-agent-4");
  assert.strictEqual(cancels.length, 0);
  assert.notStrictEqual(op4.status, "cancelled", "an update that finished is never reported as cancelled");
  assert.match(op4.message || op4.metadata?.body || "", /finished before the cancel could stop it/);
  console.log("  ok D4 a held cancel the update outran is reported as finished, not cancelled");

  // D5
  status = { stage: "backup", label: "Backing up the server before the update...", running: false };
  execution = deferred();
  cancels.length = 0;
  const run5 = startUpdate("old-agent-5");
  const op5 = await polled("old-agent-5", (operation) => operation.canCancel === false && /Backing up/.test(operation.message || ""), "backup");
  assert.throws(() => marketplaceService.cancelDownload(op5.id, { nodeId: "application-host" }), (error) => error.code === "DOWNLOAD_NOT_CANCELLABLE");
  assert.notStrictEqual(operationFor("old-agent-5").status, "cancelled", "nothing is marked cancelled");
  assert.strictEqual(cancels.length, 0);
  status = { stage: "downloading", label: "Downloading...", running: true };
  const op5b = await polled("old-agent-5", (operation) => operation.canCancel === true, "Cancel offered once SteamCMD runs");
  marketplaceService.cancelDownload(op5b.id, { nodeId: "application-host" });
  await waitFor(() => cancels.length === 1, "cancel sent");
  execution.reject(Object.assign(new Error("cancelled"), { code: "STEAMCMD_UPDATE_CANCELLED" }));
  await assert.rejects(run5);
  console.log("  ok D5 Download Manager Cancel is refused before it can work, and works once SteamCMD runs");

  // D6-D8
  const executed = [];
  const backups = [];
  let build = "2.0-build218";
  let refuse = { full: "BACKUP_SOURCE_LIMIT_EXCEEDED" };
  let duringBackup = async () => {};
  agentClient.getHealth = async () => ({ identity: build ? { agentArtifactVersion: build } : {} });
  agentClient.createBackup = async (request) => {
    backups.push(request.type);
    await duringBackup();
    if (refuse[request.type]) throw Object.assign(new Error("refused"), { code: refuse[request.type] });
    return { backup: { id: `backup-${request.type}`, name: request.name } };
  };
  agentClient.executeSteamCmdUpdate = async (_id, payload) => { executed.push(payload.backupBeforeUpdate); return { buildIdBefore: "41", buildIdAfter: "42", buildChanged: true }; };
  const update = (instanceId, backupBeforeUpdate = true) => marketplaceInstallService.updateSteamCmdInstance({ nodeId: "application-host", instanceId, backupBeforeUpdate });
  const updated6 = await update("old-agent-6");
  assert.deepStrictEqual({ backups, executed }, { backups: ["full", "world"], executed: [false] });
  const result6 = updated6.result || updated6;
  assert.deepStrictEqual([result6.preUpdateBackup?.id, result6.preUpdateBackup?.scope], ["backup-world", "saves"], "the owner is told about the backup");
  await update("old-agent-6b", false);
  assert.deepStrictEqual({ backups: backups.length, executed }, { backups: 2, executed: [false, false] }, "no backup when the owner turned it off");
  console.log("  ok D6 older Agent: AnxHost backs up the saves of a large server, then updates it");

  for (build of ["2.1-build221", "2.1-build230", null]) await update(`current-agent-7-${build}`);
  assert.deepStrictEqual({ backups: backups.length, executed: executed.slice(2) }, { backups: 2, executed: [true, true, true] });
  console.log("  ok D7 a Build 221 Agent makes the backup itself");

  build = "2.0-build218";
  refuse = { full: "BACKUP_SOURCE_LIMIT_EXCEEDED", world: "BACKUP_SOURCE_LIMIT_EXCEEDED" };
  await assert.rejects(update("old-agent-8"), (error) => error.code === "SERVER_UPDATE_BACKUP_TOO_LARGE" && /nothing was updated/.test(error.message));
  refuse = {};
  duringBackup = async () => {
    const job = await waitFor(() => jobFor("old-agent-8b"), "job record");
    jobLifecycle.cancelJob(job.jobId || job.id, { reason: "smoke" }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 300));
  };
  cancels.length = 0;
  await assert.rejects(update("old-agent-8b"));
  assert.strictEqual(operationFor("old-agent-8b").status, "cancelled");
  assert.strictEqual(cancels.length, 1, "the Agent's update session is cancelled");
  assert.strictEqual(executed.length, 5, "SteamCMD is not started");
  console.log("  ok D8 a failed backup or a cancel during it leaves the server untouched");

  duringBackup = async () => {};
  refuse = { full: "BACKUP_SOURCE_LIMIT_EXCEEDED", world: "WORLD_PATH_NOT_FOUND" };
  let instance = {};
  let existing = [];
  agentClient.getInstanceStatus = async (id) => ({ instance: { id, ...instance } });
  agentClient.listInstanceFiles = async () => ({ entries: [] });
  agentClient.instanceFileExists = async (_id, file) => ({ exists: existing.includes(file) });
  const rust = { steamAppId: 258550, steamInstallDir: "server" };
  const stops = [
    ["Rust with a world", rust, ["server/server"]],
    ["Rust with only plugins", rust, ["server/oxide"]],
    ["a Steam game AnxHost has no folders for", { steamAppId: 999999, displayName: "Some game" }, []],
  ];
  for (const [index, [name, record, files]] of stops.entries()) {
    [instance, existing] = [record, files];
    await assert.rejects(update(`old-agent-9-${index}`), (error) => error.code === "SERVER_UPDATE_BACKUP_FAILED" && /nothing was updated/.test(error.message) && /[Uu]pdate the Agent/.test(error.message), name);
  }
  agentClient.instanceFileExists = async () => { throw Object.assign(new Error("offline"), { code: "AGENT_UNAVAILABLE" }); };
  [instance, existing] = [rust, []];
  await assert.rejects(update("old-agent-9-offline"), "folders that could not be read are not called empty");
  assert.strictEqual(executed.length, 5, "SteamCMD is not started");
  agentClient.instanceFileExists = async () => ({ exists: false });
  await update("old-agent-9-new");
  assert.strictEqual(executed.length, 6, "a game that was never played has nothing to back up");
  console.log("  ok D9 saves the older Agent can't find are never passed over");

  console.log("SteamCMD update cancel desktop smoke passed (9 cases).");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  setTimeout(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    process.exit(process.exitCode || 0);
  }, 200);
});
