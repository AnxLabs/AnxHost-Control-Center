// Applies updates to servers that Steam does not deliver: Minecraft servers
// and proxies, TShock, FiveM, Factorio and Hytale. (SteamCMD servers and
// modpacks have their own steps in marketplaceInstallService; modpacks use the
// staging below.)
//
// Every new file is first downloaded and checked in a work folder inside the
// server. Only then is it exchanged with the old one, by renaming, so a failed
// download or installer leaves the server as it was, and a failure while
// exchanging puts the old files back. Worlds and settings are never exchanged.

const crypto = require("crypto");
const agentClient = require("./agentClient");
const { serverUpdateTools: tools } = require("./marketplaceService");
const { getWorldScopeCandidates } = require("../shared/instances/instanceServiceCore");

const WORK = ".anxhost-update";
const JOURNAL = `${WORK}/journal.json`;
const START_FIELDS = ["executable", "args", "workingDirectory", "restartPolicy", "startupTimeoutMs"];
// An Agent before Build 221 points these at the installer while it runs.
const JAR_FIELDS = ["serverJar", "serverJarPath", "startJar"];
const HYTALE_STAGED = ["server/updater/staging/Server/HytaleServer.jar", "server/updater/staging/Assets.zip"];
let hytaleTiming = { pollMs: 10000, downloadMs: 60 * 60 * 1000, applyMs: 15 * 60 * 1000 };

function createUpdateError(message, code, details = {}) {
  return Object.assign(new Error(message), { code, details });
}

const errorCode = (error) => String(error?.code || error?.details?.code || "");
const textOf = (file) => (typeof file === "string" ? file : String(file?.content ?? ""));

function assertWorkPath(filePath) {
  const normalized = String(filePath || "").replace(/\\/g, "/").replace(/^data\//, "");
  const segments = normalized.split("/");
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || segments.some((segment) => !segment || segment === "." || segment === "..") || segments[0] === WORK) {
    throw createUpdateError("The update contains a file path that is not allowed.", "SERVER_UPDATE_PATH_INVALID");
  }
  return normalized;
}

// New files waiting in the work folder, and their exchange with the old ones.
class StagedFiles {
  constructor(instanceId, agentConfig = null) {
    this.instanceId = instanceId;
    this.agentConfig = agentConfig;
    this.entries = new Map();
    this.journal = { settings: null, entries: [] };
  }

  exists(filePath) {
    return agentClient.instanceFileExists(this.instanceId, filePath, this.agentConfig).then((result) => result?.exists === true);
  }

  rename(from, to) {
    return agentClient.renameInstanceFile(this.instanceId, from, to, this.agentConfig);
  }

  write(filePath, buffer) {
    return agentClient.writeInstanceFile(this.instanceId, filePath, Buffer.from(buffer).toString("base64"), { encoding: "base64", config: this.agentConfig });
  }

  async list(folder) {
    const listing = await agentClient.listInstanceFiles(this.instanceId, folder, this.agentConfig);
    return listing?.entries || [];
  }

  async begin() {
    await this.recover();
    await this.saveJournal();
  }

  saveJournal() {
    return this.write(JOURNAL, Buffer.from(JSON.stringify(this.journal)));
  }

  has(filePath) {
    return this.entries.has(assertWorkPath(filePath));
  }

  async stage(filePath, buffer) {
    const target = assertWorkPath(filePath);
    await this.write(`${WORK}/new/${target}`, buffer);
    this.entries.set(target, "replace");
  }

  remove(filePath) {
    const target = assertWorkPath(filePath);
    if (!this.entries.has(target)) this.entries.set(target, "remove");
  }

  // What an installer or archive put in the work folder. A folder named in
  // "merge" may hold the owner's files too, so its contents are exchanged one
  // by one; every other folder belongs to the program and goes as a whole.
  async stageExtracted({ merge = [], keepExisting = [], into = "" } = {}) {
    const visit = async (relative) => {
      for (const entry of await this.list(`${WORK}/new/${relative}`.replace(/\/$/, ""))) {
        const target = relative ? `${relative}/${entry.name}` : entry.name;
        const inner = into && target.startsWith(`${into}/`) ? target.slice(into.length + 1) : target;
        if (this.entries.has(target)) continue;
        // A folder that also holds files staged one by one is not exchanged whole.
        const holdsStaged = [...this.entries.keys()].some((staged) => staged.startsWith(`${target}/`));
        if (entry.isDirectory && (holdsStaged || target === into || `${into}/`.startsWith(`${target}/`) || merge.includes(inner))) await visit(target);
        else if (!(keepExisting.includes(inner) && await this.exists(target))) this.entries.set(assertWorkPath(target), "replace");
      }
    };
    await visit("");
  }

  // Runs the installer through the server's own start command, as an install
  // does. The server's real start settings are in the journal until they are back.
  async runInstaller(instance, startPatch, timeoutMs, context) {
    const startSettings = Object.fromEntries(START_FIELDS.filter((field) => instance[field] !== undefined && instance[field] !== null).map((field) => [field, instance[field]]).concat(JAR_FIELDS.map((field) => [field, instance[field] || null])));
    this.journal.settings = startSettings;
    await this.saveJournal();
    try {
      await agentClient.updateInstance(this.instanceId, { ...startPatch, workingDirectory: "data", restartPolicy: "never", startupTimeoutMs: timeoutMs }, this.agentConfig);
      await tools.startAndWaitForInstanceInstaller(this.instanceId, timeoutMs, this.agentConfig, context);
    } finally {
      await agentClient.updateInstance(this.instanceId, startSettings, this.agentConfig);
      this.journal.settings = null;
      await this.saveJournal();
    }
  }

  // "patch" is what the instance will say about its new version. Until the
  // update is finished its old values are kept, so undoing never leaves the old
  // files beside the new version number.
  async apply(instance, patch = {}) {
    this.journal.settings = Object.fromEntries(Object.keys(patch).filter((field) => field !== "versionInfo").map((field) => [field, instance[field] ?? null]));
    this.journal.entries = [...this.entries].map(([filePath, action]) => ({ path: filePath, action }));
    await this.saveJournal();
    try {
      for (const { path: filePath, action } of this.journal.entries) {
        if (await this.exists(filePath)) await this.rename(filePath, `${WORK}/old/${filePath}`);
        if (action === "replace") await this.rename(`${WORK}/new/${filePath}`, filePath);
      }
    } catch (error) {
      await this.recover();
      throw error;
    }
  }

  // Puts everything back the way it was before the exchange. Also finishes an
  // update that the app could not (a crash, a lost connection).
  async recover() {
    if (!(await this.exists(WORK))) return false;
    let journal = null;
    if (await this.exists(JOURNAL)) {
      try {
        journal = JSON.parse(textOf(await agentClient.readInstanceFile(this.instanceId, JOURNAL, this.agentConfig)));
      } catch (error) {
        throw createUpdateError(`An earlier update did not finish and its record cannot be read. The old files are in ${WORK}/old in the server's folder.`, "SERVER_UPDATE_RECOVERY_FAILED", { causeCode: errorCode(error) });
      }
    }
    if (journal?.settings) await agentClient.updateInstance(this.instanceId, journal.settings, this.agentConfig);
    for (const entry of [...(journal?.entries || [])].reverse()) {
      const filePath = assertWorkPath(entry.path);
      if (await this.exists(`${WORK}/old/${filePath}`)) {
        if (await this.exists(filePath)) await agentClient.deleteInstanceFile(this.instanceId, filePath, this.agentConfig);
        await this.rename(`${WORK}/old/${filePath}`, filePath);
      } else if (entry.action === "replace" && !(await this.exists(`${WORK}/new/${filePath}`)) && await this.exists(filePath)) {
        // Already in place and nothing was there before it.
        await agentClient.deleteInstanceFile(this.instanceId, filePath, this.agentConfig);
      }
    }
    await agentClient.deleteInstanceFile(this.instanceId, WORK, this.agentConfig);
    return true;
  }

  async finish() {
    // The journal goes first: without it a leftover folder is only leftovers.
    // Everything is in place by now, so a short interruption is waited out.
    for (let attempt = 1; ; attempt += 1) {
      try {
        await agentClient.deleteInstanceFile(this.instanceId, JOURNAL, this.agentConfig);
        break;
      } catch (error) {
        if (attempt === 5) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    await agentClient.deleteInstanceFile(this.instanceId, WORK, this.agentConfig).catch(() => {});
  }
}

const isStopped = (instance = {}) => !instance.pid && !["Starting", "Running", "Stopping", "Restarting"].includes(String(instance.state || instance.status || ""));

async function readInstance(instanceId, agentConfig) {
  const status = await agentClient.getInstanceStatus(instanceId, agentConfig);
  return status?.instance || status || {};
}

const readTextFrom = (instanceId, agentConfig) => async (filePath) => textOf(await agentClient.readInstanceFile(instanceId, filePath, agentConfig));

// The rollback point. A full copy when the server fits in a backup, otherwise
// its saves. The update stops when neither can be made.
async function createPreUpdateBackup(instance, fromVersion, agentConfig) {
  const name = `Pre-update backup ${fromVersion || ""}`.trim().slice(0, 80);
  const request = { instanceId: instance.id, consistency: "crash", createdBy: "server-update", reason: "pre-update" };
  const create = async (type, label) => {
    const created = await agentClient.createBackup({ ...request, type, name: label }, agentConfig);
    const backup = created?.backup || created;
    if (!backup?.id) throw createUpdateError("The backup was not recorded.", "BACKUP_NOT_RECORDED");
    return { id: backup.id, name: backup.name || label, createdAt: backup.createdAt || new Date().toISOString(), scope: type === "world" ? "saves" : "full", fromVersion: fromVersion || null };
  };
  let failure;
  try {
    return await create("full", name);
  } catch (error) {
    failure = error;
  }
  if (errorCode(failure) === "BACKUP_SOURCE_LIMIT_EXCEEDED") {
    try {
      return await create("world", `${name} (saves)`);
    } catch (error) {
      failure = error;
    }
    if (errorCode(failure) === "WORLD_PATH_NOT_FOUND" && !(await mayHaveSaves(instance.id, agentConfig))) return null;
  }
  const reasons = {
    BACKUP_SOURCE_LIMIT_EXCEEDED: ["SERVER_UPDATE_BACKUP_TOO_LARGE", "This server's saves are too large for a backup (512 MB), so nothing was updated. Copy them yourself, then update again with the backup option off."],
    BACKUP_DISK_SPACE_INSUFFICIENT: ["SERVER_UPDATE_BACKUP_DISK_FULL", "There isn't enough free disk space for the backup, so nothing was updated. Free some space, or update again with the backup option off."],
    WORLD_PATH_NOT_FOUND: ["SERVER_UPDATE_BACKUP_FAILED", "This computer's Agent could not find this server's saves to back them up, so nothing was updated. Update the Agent if a newer one is available, or copy the saves yourself and update again with the backup option off."],
  };
  const [code, message] = reasons[errorCode(failure)] || ["SERVER_UPDATE_BACKUP_FAILED", `The backup before the update failed (${errorCode(failure) || "unknown reason"}), so nothing was updated.`];
  throw createUpdateError(message, code, { causeCode: errorCode(failure) || null });
}

// An Agent knows the save folders of fewer games the older it is, so "not found"
// only means "nothing to back up" when AnxHost knows this game's folders and
// sees that none exist. An unknown game, or folders that can't be read, may
// hold saves.
async function mayHaveSaves(instanceId, agentConfig) {
  try {
    const folders = getWorldScopeCandidates(await readInstance(instanceId, agentConfig));
    if (!folders.length) return true;
    for (const folder of folders) {
      if ((await agentClient.instanceFileExists(instanceId, folder, agentConfig))?.exists !== false) return true;
    }
    return await hasWorldFolder(instanceId, agentConfig);
  } catch {
    return true;
  }
}

async function hasWorldFolder(instanceId, agentConfig) {
  const listing = await agentClient.listInstanceFiles(instanceId, ".", agentConfig);
  for (const entry of (listing?.entries || []).filter((item) => item.isDirectory)) {
    if ((await agentClient.instanceFileExists(instanceId, `${entry.name}/level.dat`, agentConfig))?.exists) return true;
  }
  return false;
}

async function downloadProgram(resolved, { signal, onProgress = () => {} } = {}) {
  const response = await tools.fetchWithDetails(resolved.url, { signal, timeoutMs: tools.DOWNLOAD_TIMEOUT_MS });
  if (!response.ok) throw createUpdateError(`The download failed with HTTP ${response.status}. Nothing was changed.`, "DOWNLOAD_FAILED", { status: response.status });
  const total = Number.parseInt(response.headers.get("content-length") || "", 10);
  const chunks = [];
  let received = 0;
  for await (const chunk of response.body) {
    chunks.push(Buffer.from(chunk));
    received += chunk.length;
    onProgress(received, Number.isFinite(total) ? total : null);
  }
  const buffer = Buffer.concat(chunks);
  const digests = tools.getResolvedDownloadDigests(resolved);
  if (digests.some((digest) => crypto.createHash(digest.algorithm).update(buffer).digest("hex") !== digest.value)) {
    throw createUpdateError("The download does not match its publisher's checksum, so it was not used. Nothing was changed.", "DOWNLOAD_CHECKSUM_MISMATCH");
  }
  return buffer;
}

// "PK": every jar and zip starts with it. An error page saved as a jar does not.
const isZip = (buffer) => buffer.length > 4 && buffer.readUInt32LE(0) === 0x04034b50;

function assertNotCancelled(signal) {
  if (signal?.aborted) throw createUpdateError("Server update cancelled.", "SERVER_UPDATE_CANCELLED");
}

// The jar the server starts, and its name after the update: a name that holds
// the old build ("paper-1.21.4-120.jar") gets the new one.
function getServerJar(instance) {
  const index = (instance.args || []).indexOf("-jar");
  const jar = String(index >= 0 ? instance.args[index + 1] : instance.serverJar || instance.jar || "").replace(/\\/g, "/").replace(/^\.\//, "");
  return /\.jar$/i.test(jar) && !/installer/i.test(jar) ? { jar, index } : null;
}

function nextJarName(jar, fromVersion, toVersion) {
  // A proxy's version reads "3.4.0 build 523"; its jar may name both parts.
  const [from, to] = [fromVersion, toVersion].map((value) => String(value || "").split(" build "));
  const slash = jar.lastIndexOf("/") + 1;
  let name = jar.slice(slash);
  from.forEach((part, index) => {
    if (!/^[\w.+-]{2,64}$/.test(part) || !/^[\w.+-]{2,64}$/.test(to[index] || "")) return;
    const escaped = part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    name = name.replace(new RegExp(`(^|[-_])${escaped}(?=\\.jar$|[-_])`), `$1${to[index]}`);
  });
  return jar.slice(0, slash) + name;
}

// Archives: the folder the program lives in, and which folders inside it can
// also hold the owner's files.
const ARCHIVE_LAYOUTS = Object.freeze({
  fivem: { into: "server", merge: [] },
  tshock: { into: "server", merge: ["ServerPlugins"] },
  factorio: { into: "server", merge: ["factorio"] },
});

async function stageProgram(files, instance, target, plan, buffer) {
  const { template, download } = plan;
  if (target.kind === "forge" || target.kind === "neoforge") {
    if (!isZip(buffer)) throw createUpdateError("The download is not a valid installer. Nothing was changed.", "DOWNLOAD_INVALID");
    const startsByScript = [instance.startupScript, ...(instance.args || [])].some((value) => /(?:^|[\\/])(?:run|start)[\w-]*\.(?:sh|bat)$/i.test(String(value || "")));
    if (!startsByScript) {
      throw createUpdateError("This server starts an older kind of Forge directly from its jar file, which AnxHost can't update. Nothing was changed.", "SERVER_UPDATE_LAYOUT_UNSUPPORTED");
    }
    // Not named "...-installer.jar": an Agent before Build 221 would start the
    // server's own run script instead of that.
    const jar = `${WORK}/loader-setup.jar`;
    await files.write(jar, buffer);
    await agentClient.createInstanceFolder(files.instanceId, `${WORK}/new`, files.agentConfig);
    const timeoutMs = template.postInstall.timeoutMs || 300000;
    await files.runInstaller(instance, { executable: "java", args: ["-jar", jar, "--installServer", `${WORK}/new`] }, timeoutMs, { templateId: template.id, step: "Update", installerType: "java-runtime" });
    if (!(await files.exists(`${WORK}/new/libraries`))) throw createUpdateError("The installer did not produce the server files. Nothing was changed.", "SERVER_UPDATE_INSTALLER_INCOMPLETE");
    await files.stageExtracted({ keepExisting: ["user_jvm_args.txt"] });
    return {};
  }
  if (ARCHIVE_LAYOUTS[target.kind]) {
    const layout = ARCHIVE_LAYOUTS[target.kind];
    const archive = `${WORK}/${String(download.fileName).replace(/[^\w.-]/g, "_")}`;
    await files.write(archive, buffer);
    const windows = target.windows === true;
    const installer = { ...template.installer, archive, extractDir: `${WORK}/new/${layout.into}`, additionalArchives: [] };
    // Checks that name what only a first install puts there are left out.
    installer.verifyFiles = template.installer.verifyFiles.filter((file) => !file.includes("/resources/")).map((file) => `${WORK}/new/${file}`);
    const updateTemplate = { ...template, installer };
    const script = windows ? tools.buildWindowsArchiveInstallerScript({ ...installer, template: updateTemplate }) : tools.buildTemplateInstallerScript(updateTemplate);
    const scriptPath = `${WORK}/extract.${windows ? "ps1" : "sh"}`;
    await files.write(scriptPath, Buffer.from(script));
    const timeoutMs = template.installer.timeoutMs || 600000;
    await files.runInstaller(instance, windows
      ? { executable: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath] }
      : { executable: "bash", args: [scriptPath] }, timeoutMs, { templateId: template.id, step: "Extract files", installerType: "archive-download" });
    for (const file of installer.verifyFiles) {
      if (!(await files.exists(file))) throw createUpdateError("The new version's files are incomplete. Nothing was changed.", "SERVER_UPDATE_INSTALLER_INCOMPLETE");
    }
    await files.stageExtracted(layout);
    return {};
  }
  if (!isZip(buffer)) throw createUpdateError("The download is not a valid server file. Nothing was changed.", "DOWNLOAD_INVALID");
  const current = getServerJar(instance);
  if (!current) throw createUpdateError("AnxHost could not tell which jar file this server starts, so it can't replace it. Nothing was changed.", "SERVER_UPDATE_JAR_UNKNOWN");
  const jar = nextJarName(current.jar, target.installedVersion, plan.latest);
  await files.stage(jar, buffer);
  if (jar === current.jar) return {};
  files.remove(current.jar);
  const args = [...instance.args];
  if (current.index >= 0) args[current.index + 1] = jar;
  return { args, serverJar: jar };
}

// What the instance says about its version after the update.
function buildVersionPatch(target, plan) {
  const metadata = tools.buildResolvedVersionMetadata(plan.template, plan.resolved);
  const patch = Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== null && value !== undefined && value !== ""));
  if (["fabric", "forge", "neoforge"].includes(target.kind)) patch.loaderVersion = plan.latest;
  return patch;
}

async function assertJavaFits(plan, instance, agentConfig) {
  if (!plan.resolved.javaMinimum) return;
  const check = await agentClient.checkDependencies({ dependencyIds: ["java"], instanceId: instance.id }, agentConfig).catch(() => null);
  try {
    tools.assertResolvedJavaCompatible(plan.resolved, tools.resolveAvailableJavaMajor(check));
  } catch (error) {
    throw createUpdateError(`${plan.resolved.version} needs Java ${error.details?.requiredJavaMajor}, but this computer has Java ${error.details?.availableJavaMajor}. Install the newer Java, then update again. Nothing was changed.`, "JAVA_VERSION_UNSUPPORTED", error.details);
  }
}

async function updateProgram(instance, target, options) {
  const { agentConfig, signal, report, backupBeforeUpdate } = options;
  if (!isStopped(instance)) throw createUpdateError("Stop this server before updating its files.", "SERVER_UPDATE_REQUIRES_STOPPED");
  const files = new StagedFiles(instance.id, agentConfig);
  if (await files.recover()) instance = await readInstance(instance.id, agentConfig);
  report("resolving", "Looking for the newest version...", 2);
  const plan = await tools.resolveServerProgramUpdate(target, { operation: "server-update" });
  if (!plan) throw createUpdateError("The publisher does not list a version for this server. Nothing was changed.", "SERVER_VERSION_UNAVAILABLE");
  if (target.installedVersion && tools.compareServerVersions(target, plan.latest) !== true) {
    return { buildChanged: false, buildIdBefore: target.installedVersion, buildIdAfter: target.installedVersion, preUpdateBackup: null };
  }
  await assertJavaFits(plan, instance, agentConfig);
  assertNotCancelled(signal);
  let preUpdateBackup = null;
  if (backupBeforeUpdate) {
    report("backup", "Backing up the server first...", 5);
    preUpdateBackup = await createPreUpdateBackup(instance, target.installedVersion, agentConfig);
  }
  assertNotCancelled(signal);
  const buffer = await downloadProgram(plan.resolved, {
    signal,
    onProgress: (received, total) => report("downloading", `Downloading ${plan.latest}...`, total ? 10 + Math.round((received / total) * 60) : 10),
  });
  assertNotCancelled(signal);
  report("installing", "Preparing the new files...", 75, { canCancel: false });
  await files.begin();
  const versionPatch = buildVersionPatch(target, plan);
  let startPatch;
  try {
    startPatch = await stageProgram(files, instance, target, plan, buffer);
    // The Agent reads the version from this file too, so it must not keep the old one.
    const record = await readTextFrom(instance.id, agentConfig)("metadata.json").then(JSON.parse).catch(() => null);
    await files.stage("metadata.json", Buffer.from(`${JSON.stringify({ ...(record && typeof record === "object" ? record : {}), ...versionPatch }, null, 2)}\n`));
  } catch (error) {
    await files.recover();
    throw error;
  }
  report("installing", "Replacing the old files...", 90, { canCancel: false });
  const patch = {
    ...versionPatch,
    ...startPatch,
    ...(preUpdateBackup ? { preUpdateBackup: { ...preUpdateBackup, toVersion: plan.latest } } : {}),
  };
  await files.apply(instance, patch);
  try {
    await agentClient.updateInstance(instance.id, patch, agentConfig);
  } catch (error) {
    await files.recover();
    throw error;
  }
  await files.finish();
  return { buildChanged: true, buildIdBefore: target.installedVersion, buildIdAfter: plan.latest, preUpdateBackup };
}

// Hytale updates itself from inside the running server, with the account the
// server is signed in to: "update download" puts the new version in its
// staging folder and "update apply" restarts into it.
async function updateHytale(instance, target, options) {
  const { agentConfig, signal, report, backupBeforeUpdate } = options;
  if (String(instance.state) !== "Running" || instance.readinessState !== "ready") {
    throw createUpdateError("Hytale updates itself from inside the server. Start this server, wait until players can join, then update it.", "SERVER_UPDATE_REQUIRES_RUNNING");
  }
  const latest = await tools.resolveLatestServerVersion(target);
  if (target.installedVersion && latest === target.installedVersion) {
    return { buildChanged: false, buildIdBefore: target.installedVersion, buildIdAfter: target.installedVersion, preUpdateBackup: null };
  }
  let preUpdateBackup = null;
  if (backupBeforeUpdate) {
    report("backup", "Backing up the worlds first...", 5);
    preUpdateBackup = await createPreUpdateBackup(instance, target.installedVersion, agentConfig);
  }
  const wait = () => new Promise((resolve) => setTimeout(resolve, hytaleTiming.pollMs));
  const stagedSizes = async () => {
    const sizes = [];
    for (const file of HYTALE_STAGED) {
      const listing = await agentClient.listInstanceFiles(instance.id, file.slice(0, file.lastIndexOf("/")), agentConfig).catch(() => null);
      sizes.push(listing?.entries?.find((entry) => entry.name === file.split("/").pop())?.size || 0);
    }
    return sizes.every(Boolean) ? sizes.join() : null;
  };
  report("downloading", "Hytale is downloading the new version...", 20);
  await agentClient.sendInstanceCommand(instance.id, "update download", agentConfig);
  const downloadDeadline = Date.now() + hytaleTiming.downloadMs;
  for (let previous = null; ;) {
    await wait();
    assertNotCancelled(signal);
    const sizes = await stagedSizes();
    // Complete once the files stopped growing between two looks.
    if (sizes && sizes === previous) break;
    previous = sizes;
    if (Date.now() > downloadDeadline) throw createUpdateError("Hytale did not finish downloading the update in time. The server keeps running on its current version; its console says why.", "SERVER_UPDATE_TIMEOUT");
  }
  report("installing", "Hytale is restarting into the new version...", 80, { canCancel: false });
  await agentClient.sendInstanceCommand(instance.id, "update apply --confirm", agentConfig);
  const applyDeadline = Date.now() + hytaleTiming.applyMs;
  for (;;) {
    await wait();
    const current = await readInstance(instance.id, agentConfig).catch(() => null);
    if (current && String(current.state) === "Running" && current.readinessState === "ready" && !(await stagedSizes())) {
      const version = current.serverVersion && current.serverVersion !== target.installedVersion ? current.serverVersion : latest;
      if (preUpdateBackup) await agentClient.updateInstance(instance.id, { preUpdateBackup: { ...preUpdateBackup, toVersion: version } }, agentConfig).catch(() => {});
      return { buildChanged: true, buildIdBefore: target.installedVersion, buildIdAfter: version, preUpdateBackup, restarted: true };
    }
    if (Date.now() > applyDeadline) throw createUpdateError("Hytale did not come back with the new version in time. Open its console to see why.", "SERVER_UPDATE_TIMEOUT");
  }
}

async function loadServerUpdate(instanceId, agentConfig) {
  const instance = await readInstance(instanceId, agentConfig);
  if (instance.type === "systemd-service") {
    throw createUpdateError("This server is run by a system service on its computer, so AnxHost doesn't change its files. Update it where that service is managed.", "SERVER_UPDATE_SERVICE_MANAGED");
  }
  const subject = await tools.readServerUpdateSubject(instance, readTextFrom(instanceId, agentConfig));
  return { instance, subject, target: tools.getServerVersionCheckTarget(subject) };
}

module.exports = {
  StagedFiles,
  stageProgram,
  createPreUpdateBackup,
  createUpdateError,
  downloadProgram,
  isStopped,
  loadServerUpdate,
  readTextFrom,
  updateHytale,
  updateProgram,
  _test: {
    nextJarName,
    setHytaleTiming(timing = {}) {
      hytaleTiming = { ...hytaleTiming, ...timing };
    },
  },
};
