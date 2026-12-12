"use strict";

// Build 219-A2/A3/A4: the Blueprint library, deployment planning and
// deployment (docs/anxhost/BLUEPRINTS.md).
//
// - Definitions live in <config>/blueprints.json; deployments in
//   <config>/blueprint-deployments.json. They are separate on purpose:
//   deleting a Blueprint never touches a deployment or a server, and
//   deleting a deployment record never touches a server.
// - Deployment is not a new engine. Each service is installed with the
//   Marketplace's existing installTemplate (durable job, dependency check,
//   publisher trust, cancellation at phase boundaries) and its backup
//   schedule is saved with the existing backups route.
// - Secrets typed at deploy time pass straight to installTemplate's
//   write-only user-secret path. Credentials the install generates are kept
//   in memory for one read and are never written to a file.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const model = require("../shared/blueprintModel");
const { argsWithMemory, describeDrift, revisionContent, serviceSettings } = require("../shared/blueprintDrift");
const { serviceInstanceId } = require("../shared/blueprintPlan");
const { MULTIPLE_NODE_ID, buildFleetPlan, deploymentNodeIds, hasWorkLeft, resolvePlacement, serviceNodeId, shareForComputer } = require("../shared/fleetPlan");

const STORE_SCHEMA_VERSION = 1;
const MAX_STORED_BLUEPRINTS = 200;
const MAX_STORED_DEPLOYMENTS = 200;
const MAX_REVISIONS_PER_BLUEPRINT = 50;
const MAX_LOG_ENTRIES = 80;
const TERMINAL_STATES = new Set(["succeeded", "partial", "failed", "cancelled", "interrupted"]);
const ACTIVE_STATES = new Set(["running", "cancelling"]);
const BUILTIN_PATH = path.join(__dirname, "..", "..", "config", "blueprints-builtin.json");

let configDirOverride = null;
let depsOverride = {};
let storeQueue = Promise.resolve();
const running = new Map(); // deploymentId -> { cancelRequested }
const applying = new Set(); // deploymentIds whose servers are being brought up to a revision
const oneTimeCredentials = new Map(); // deploymentId -> [{ service, credentials }]

function blueprintError(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  error.details = details;
  return error;
}

// Real dependencies are loaded lazily so the module can be required (and
// tested) without Electron or the Marketplace's executors.
function deps() {
  const real = {
    now: () => new Date(),
    randomId: () => crypto.randomBytes(6).toString("hex"),
    // Same rule as nodeService and the other stores: ANXHUB_CONFIG_DIR (set by
    // isolated QA profiles) wins over the profile's config folder.
    configDir: () => {
      if (process.env.ANXHUB_CONFIG_DIR) return process.env.ANXHUB_CONFIG_DIR;
      const { app } = require("electron");
      return path.join(app.getPath("userData"), "config");
    },
    listTemplates: () => require("./marketplaceService").listTemplates().templates,
    installTemplate: (payload) => require("./marketplaceService").installTemplate(payload),
    getInstallPlanPreview: (payload) => require("./marketplaceService").getTemplateInstallPlanPreview(payload),
    listInstances: (options) => require("./serviceRouter").listInstances(options),
    getDockerSnapshot: (options) => require("./serviceRouter").getDockerSnapshot(options),
    listDockerContainers: (options) => require("./serviceRouter").listDockerContainers(options),
    listBackupSchedules: (options) => require("./serviceRouter").listBackupSchedules(options),
    updateInstance: (instanceId, payload, options) => require("./serviceRouter").updateInstance(instanceId, payload, options),
    saveBackupSchedule: (payload) => require("./serviceRouter").saveBackupSchedule(payload),
    deleteInstance: (instanceId, options) => require("./serviceRouter").deleteInstance(instanceId, options),
    deleteDockerContainer: (name, options) => require("./serviceRouter").deleteDockerContainer(name, options),
    getExecutionTarget: (nodeId) => require("./nodeService").getExecutionTarget(nodeId),
    getNodeName: (nodeId) => {
      try {
        const node = require("./nodeService").getNode(nodeId);
        return node?.name || node?.displayName || null;
      } catch {
        return null;
      }
    },
    getAgentHealth: (config) => require("./agentClient").getHealth(config, { timeoutMs: 8000 }),
    getAgentSystem: (config) => require("./agentClient").getSystemStats(config),
  };
  return { ...real, ...depsOverride };
}

function configureBlueprintService({ configDir = null, overrides = {} } = {}) {
  configDirOverride = configDir;
  depsOverride = overrides || {};
  running.clear();
  applying.clear();
  oneTimeCredentials.clear();
  storeQueue = Promise.resolve();
}

function configDir() {
  return configDirOverride || deps().configDir();
}

function blueprintsPath() {
  return path.join(configDir(), "blueprints.json");
}

function deploymentsPath() {
  return path.join(configDir(), "blueprint-deployments.json");
}

function revisionsPath() {
  return path.join(configDir(), "blueprint-revisions.json");
}

function readStore(filePath, key) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (parsed && parsed.schemaVersion === STORE_SCHEMA_VERSION && Array.isArray(parsed[key])) return parsed[key];
    // A newer or broken file is never overwritten silently: keep it aside.
    preserveUnreadable(filePath);
    return [];
  } catch (error) {
    if (error.code === "ENOENT") return [];
    preserveUnreadable(filePath);
    return [];
  }
}

function preserveUnreadable(filePath) {
  try {
    if (fs.existsSync(filePath)) fs.copyFileSync(filePath, `${filePath}.unreadable-${Date.now()}`);
  } catch {}
}

function writeStore(filePath, key, entries) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({ schemaVersion: STORE_SCHEMA_VERSION, [key]: entries }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, filePath);
}

// All store writes are serialized so two IPC calls can't interleave a
// read-modify-write and lose an update.
function withStore(operation) {
  const next = storeQueue.then(operation, operation);
  storeQueue = next.catch(() => {});
  return next;
}

function catalogMap() {
  return new Map(deps().listTemplates().map((template) => [template.id, template]));
}

function readBuiltins() {
  try {
    const raw = JSON.parse(fs.readFileSync(BUILTIN_PATH, "utf8"));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function builtinBlueprints(catalog = catalogMap()) {
  return readBuiltins().map((entry) => {
    const result = model.validateBlueprint(entry, { catalog, allowBuiltinSource: true });
    return result.ok ? { ...result.blueprint, builtin: true, readOnly: true } : null;
  }).filter(Boolean);
}

function describe(blueprint, catalog) {
  const requirements = model.summarizeRequirements(blueprint, catalog);
  return {
    ...blueprint,
    requirements: {
      services: requirements.services.map((service) => ({
        key: service.key,
        name: service.name,
        templateId: service.templateId,
        templateName: service.templateName,
        category: service.category,
        runtime: service.runtime,
        ports: service.ports,
        memory: service.memory,
        storageGb: service.storageGb,
        dependsOn: service.dependsOn,
        secrets: service.secrets,
        requiresEula: service.requiresEula,
        backup: service.backup,
        autoStart: service.autoStart,
      })),
      totalMemoryMb: requirements.totalMemoryMb,
      totalStorageGb: requirements.totalStorageGb,
      needsDocker: requirements.needsDocker,
      runtimes: requirements.runtimes,
      platforms: requirements.platforms,
      eulas: requirements.eulas,
      order: model.orderServices(blueprint.services),
    },
  };
}

// --- Revisions -----------------------------------------------------------
//
// A revision is a numbered version of what a Blueprint installs. The numbers
// are this library's own and live beside it, never in the Blueprint file, so
// the file format is unchanged and an older AnxHost still reads everything.
// Only a short fingerprint is stored; a deployment keeps its own full copy.

function revisionFingerprint(blueprint) {
  return crypto.createHash("sha256").update(revisionContent(blueprint)).digest("hex").slice(0, 16);
}

// Two Blueprints can get the same id, one after the other (delete "Web", make
// another "Web"). When it was created tells them apart.
function isSameBlueprint(left, right) {
  return left?.id === right?.id && (left?.createdAt || null) === (right?.createdAt || null);
}

function findRevision(entries, blueprint) {
  const fingerprint = revisionFingerprint(blueprint);
  const own = entries.filter((entry) => entry.blueprintId === blueprint.id && (entry.createdAt || null) === (blueprint.createdAt || null));
  return { own, fingerprint, match: own.filter((entry) => entry.fingerprint === fingerprint).pop() || null };
}

// Inside withStore. Gives this content its number, adding one when it is new.
// Going back to earlier content is a new revision too: it was a change.
function recordRevision(blueprint, { previous = null } = {}) {
  const entries = readStore(revisionsPath(), "revisions");
  let changed = false;
  const add = (definition, at) => {
    const { own, fingerprint } = findRevision(entries, definition);
    const latest = own[own.length - 1];
    if (latest?.fingerprint === fingerprint) return latest;
    const entry = { blueprintId: definition.id, createdAt: definition.createdAt || null, number: (latest?.number || 0) + 1, fingerprint, at, services: definition.services.length };
    entries.push(entry);
    changed = true;
    return entry;
  };
  // A Blueprint from before revisions existed: what it was is revision 1.
  if (previous && !findRevision(entries, previous).own.length) add(previous, previous.updatedAt || previous.createdAt || deps().now().toISOString());
  const current = add(blueprint, deps().now().toISOString());
  const mine = entries.filter((entry) => entry.blueprintId === blueprint.id);
  const dropped = new Set(mine.slice(0, Math.max(0, mine.length - MAX_REVISIONS_PER_BLUEPRINT)));
  if (changed) writeStore(revisionsPath(), "revisions", entries.filter((entry) => !dropped.has(entry)));
  return { number: current.number, fingerprint: current.fingerprint };
}

// For showing: never writes. A Blueprint nobody changed or deployed since
// revisions exist is at revision 1.
function describeRevision(blueprint, entries = readStore(revisionsPath(), "revisions")) {
  const { own, fingerprint, match } = findRevision(entries, blueprint);
  return { number: match?.number || (own.length ? null : 1), fingerprint, latest: own[own.length - 1]?.number || 1 };
}

// --- Library -------------------------------------------------------------

function listBlueprints() {
  const catalog = catalogMap();
  const stored = readStore(blueprintsPath(), "blueprints");
  const revisions = readStore(revisionsPath(), "revisions");
  const user = [];
  const invalid = [];
  for (const entry of stored) {
    const result = model.validateBlueprint(entry, { catalog });
    if (result.ok) user.push({ ...describe(result.blueprint, catalog), revision: describeRevision(result.blueprint, revisions) });
    // A saved Blueprint that no longer validates (its template left the
    // catalog) is listed as unavailable, never dropped or rewritten.
    else invalid.push({ id: entry?.id || null, name: typeof entry?.name === "string" ? entry.name.slice(0, 80) : "Unnamed Blueprint", unavailable: true, errors: result.errors.slice(0, 5) });
  }
  return {
    format: model.BLUEPRINT_FORMAT,
    formatVersion: model.BLUEPRINT_FORMAT_VERSION,
    builtin: builtinBlueprints(catalog).map((blueprint) => describe(blueprint, catalog)),
    blueprints: user,
    unavailable: invalid,
    compatibleTemplates: [...catalog.values()]
      .map((template) => ({ template, compatibility: model.templateBlueprintCompatibility(template) }))
      .filter((entry) => entry.compatibility.compatible)
      .map(({ template }) => ({
        id: template.id,
        displayName: template.displayName,
        category: template.category,
        runtime: model.templateRuntime(template),
        defaultPorts: Array.isArray(template.defaultPorts) ? template.defaultPorts.filter(Number.isInteger) : [],
        defaultRam: template.defaultRam || null,
        platforms: model.templatePlatforms(template),
        userSecrets: (template.userSecrets || []).map((secret) => ({ setting: secret.setting, label: secret.label, required: secret.required === true })),
        minecraft: template.category === "Minecraft",
      })),
  };
}

function findBlueprint(id, catalog = catalogMap()) {
  const builtin = builtinBlueprints(catalog).find((entry) => entry.id === id);
  if (builtin) return builtin;
  const stored = readStore(blueprintsPath(), "blueprints").find((entry) => entry?.id === id);
  if (!stored) throw blueprintError("BLUEPRINT_NOT_FOUND", "That Blueprint doesn't exist any more.");
  const result = model.validateBlueprint(stored, { catalog });
  if (!result.ok) throw blueprintError("BLUEPRINT_UNAVAILABLE", result.errors[0]?.message || "This Blueprint can't be used.", { errors: result.errors.slice(0, 10) });
  return result.blueprint;
}

function getBlueprint(id) {
  const catalog = catalogMap();
  return describe(findBlueprint(String(id || ""), catalog), catalog);
}

function uniqueId(base, taken) {
  let candidate = model.slugifyBlueprintId(base);
  if (candidate.startsWith("builtin-")) candidate = `my-${candidate.slice("builtin-".length)}`;
  let suffix = 2;
  const root = candidate.slice(0, 56);
  while (taken.has(candidate)) candidate = `${root}-${suffix++}`;
  return candidate;
}

function assertValid(document, catalog) {
  const result = model.validateBlueprint(document, { catalog });
  if (!result.ok) {
    throw blueprintError("BLUEPRINT_INVALID", result.errors[0]?.message || "This Blueprint isn't valid.", { errors: result.errors.slice(0, 20) });
  }
  return result.blueprint;
}

function saveBlueprint(input = {}, { sourceKind = "user" } = {}) {
  return withStore(() => {
    const catalog = catalogMap();
    const stored = readStore(blueprintsPath(), "blueprints");
    const now = deps().now().toISOString();
    const existingIndex = input.id ? stored.findIndex((entry) => entry?.id === input.id) : -1;
    if (input.id && String(input.id).startsWith("builtin-")) {
      throw blueprintError("BLUEPRINT_READ_ONLY", "Built-in Blueprints can't be changed. Duplicate it to make your own.");
    }
    if (existingIndex < 0 && stored.length >= MAX_STORED_BLUEPRINTS) {
      throw blueprintError("BLUEPRINT_LIMIT", `You can keep up to ${MAX_STORED_BLUEPRINTS} Blueprints.`);
    }
    const taken = new Set([...stored.map((entry) => entry?.id), ...readBuiltins().map((entry) => entry.id)]);
    const previous = existingIndex >= 0 ? stored[existingIndex] : null;
    const document = {
      ...input,
      format: model.BLUEPRINT_FORMAT,
      formatVersion: model.BLUEPRINT_FORMAT_VERSION,
      id: previous ? previous.id : uniqueId(input.name || "blueprint", taken),
      createdAt: previous?.createdAt || now,
      updatedAt: now,
      source: previous?.source || input.source || { kind: sourceKind },
    };
    if (document.source?.kind === "builtin") document.source = { kind: "user" };
    const blueprint = assertValid(document, catalog);
    const earlier = previous ? model.validateBlueprint(previous, { catalog }) : null;
    if (existingIndex >= 0) stored[existingIndex] = blueprint;
    else stored.push(blueprint);
    writeStore(blueprintsPath(), "blueprints", stored);
    // The Blueprint is saved; a revision that can't be numbered mustn't undo that.
    try { recordRevision(blueprint, { previous: earlier?.ok ? earlier.blueprint : null }); } catch {}
    return describe(blueprint, catalog);
  });
}

async function duplicateBlueprint(id, name = null) {
  const catalog = catalogMap();
  const original = findBlueprint(String(id || ""), catalog);
  const { id: _id, createdAt: _created, updatedAt: _updated, builtin: _builtin, readOnly: _readOnly, ...rest } = original;
  return saveBlueprint({ ...rest, name: String(name || `${original.name} (copy)`).slice(0, model.LIMITS.maxNameLength), source: { kind: "user" } });
}

async function renameBlueprint(id, name) {
  const catalog = catalogMap();
  const blueprint = findBlueprint(String(id || ""), catalog);
  if (blueprint.builtin) throw blueprintError("BLUEPRINT_READ_ONLY", "Built-in Blueprints can't be renamed. Duplicate it to make your own.");
  return saveBlueprint({ ...blueprint, name });
}

function deleteBlueprint(id) {
  return withStore(() => {
    if (String(id || "").startsWith("builtin-")) throw blueprintError("BLUEPRINT_READ_ONLY", "Built-in Blueprints can't be deleted.");
    const stored = readStore(blueprintsPath(), "blueprints");
    const next = stored.filter((entry) => entry?.id !== id);
    if (next.length === stored.length) throw blueprintError("BLUEPRINT_NOT_FOUND", "That Blueprint doesn't exist any more.");
    writeStore(blueprintsPath(), "blueprints", next);
    try {
      const revisions = readStore(revisionsPath(), "revisions");
      if (revisions.some((entry) => entry.blueprintId === id)) writeStore(revisionsPath(), "revisions", revisions.filter((entry) => entry.blueprintId !== id));
    } catch {}
    // Deployments keep their own snapshot of the Blueprint; servers are
    // untouched. Nothing else is deleted.
    return { deleted: id, deploymentsKept: readStore(deploymentsPath(), "deployments").filter((entry) => entry.blueprintId === id).length };
  });
}

// Import: the main process reads and validates; the renderer only gets the
// result. The document's own id, dates and source are replaced.
async function importBlueprintText(text) {
  const catalog = catalogMap();
  const result = model.validateBlueprint(String(text || ""), { catalog });
  if (!result.ok) {
    throw blueprintError("BLUEPRINT_IMPORT_INVALID", result.errors[0]?.message || "This file isn't a valid Blueprint.", { errors: result.errors.slice(0, 20) });
  }
  const { id: _id, createdAt: _created, updatedAt: _updated, ...rest } = result.blueprint;
  return saveBlueprint({ ...rest, source: { kind: "imported" } }, { sourceKind: "imported" });
}

function exportBlueprintText(id) {
  const blueprint = findBlueprint(String(id || ""));
  return {
    fileName: `${model.slugifyBlueprintId(blueprint.name)}.anxblueprint.json`,
    text: `${JSON.stringify(model.exportBlueprint(blueprint), null, 2)}\n`,
  };
}

// Save existing servers on one computer as a new Blueprint. Only what the
// model allows is copied: template, ports, memory, Minecraft version and
// secret references for secrets the template declares. Paths, files,
// environment, credentials and identities stay where they are.
async function createBlueprintFromServers({ nodeId = null, instanceIds = [], name = "" } = {}) {
  if (!Array.isArray(instanceIds) || instanceIds.length === 0 || instanceIds.length > model.LIMITS.maxServices) {
    throw blueprintError("BLUEPRINT_INVALID", `Choose 1 to ${model.LIMITS.maxServices} servers.`);
  }
  const catalog = catalogMap();
  const listed = await deps().listInstances({ nodeId });
  const instances = Array.isArray(listed) ? listed : Array.isArray(listed?.instances) ? listed.instances : [];
  const services = [];
  for (const instanceId of instanceIds) {
    const instance = instances.find((entry) => entry?.id === instanceId);
    if (!instance) throw blueprintError("BLUEPRINT_SERVER_NOT_FOUND", `${instanceId} isn't on that computer any more.`);
    const service = model.serviceFromInstance(instance, catalog);
    let key = service.key;
    let suffix = 2;
    while (services.some((entry) => entry.key === key)) key = `${service.key.slice(0, 28)}-${suffix++}`;
    // This dialog has no name fields, so two servers with one display name are
    // told apart here.
    services.push({ ...service, key, name: model.uniqueServiceName(service.name, services) });
  }
  const label = String(name || "").trim() || (services.length === 1 ? `${services[0].name} Blueprint` : "Saved environment");
  return saveBlueprint({
    name: label.slice(0, model.LIMITS.maxNameLength),
    description: `Saved from ${services.length} server${services.length === 1 ? "" : "s"}. Data, files and secrets are not included.`,
    services,
    source: { kind: "saved-environment", ...(services.length === 1 ? { fromServer: services[0].name } : {}) },
  }, { sourceKind: "saved-environment" });
}

// --- Planning ------------------------------------------------------------

function extractList(result, key) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.[key])) return result[key];
  return [];
}

// The server list, or an error. A reply without a list is a failed read, not
// an empty computer.
async function readInstances(nodeId) {
  const result = await deps().listInstances({ nodeId });
  if (!Array.isArray(result) && !Array.isArray(result?.instances)) throw blueprintError("WORKLOADS_UNREADABLE", "The server list couldn't be read.");
  return extractList(result, "instances");
}

// What runs on a computer right now, for decisions that install or delete.
// Throws when a list this decision needs can't be read: "couldn't check" must
// never be taken as "nothing there". Docker that isn't running lists no
// containers, although they exist.
async function readWorkloads(nodeId, { docker = false, instances = true } = {}) {
  const workloads = { instances: [], containers: [] };
  if (instances) {
    workloads.instances = await readInstances(nodeId).catch(() => {
      throw blueprintError("WORKLOADS_UNREADABLE", "AnxHost couldn't read the servers on this computer, so it changed nothing. Check that the computer responds, then try again.");
    });
  }
  const snapshot = await deps().getDockerSnapshot({ nodeId }).catch(() => null);
  if (docker && !dockerAvailability(snapshot).available) {
    throw blueprintError("WORKLOADS_UNREADABLE", "AnxHost couldn't read the Docker containers on this computer, so it changed nothing. Check that Docker is running, then try again.");
  }
  workloads.containers = extractList(snapshot, "containers");
  return workloads;
}

function findWorkload(workloads, instanceId) {
  return workloads.instances.find((entry) => entry?.id === instanceId)
    || workloads.containers.find((entry) => entry?.name === instanceId)
    || null;
}

function isWorkloadRunning(entry) {
  return /^(running|starting|stopping|restarting|paused)$/i.test(String(entry?.state || "")) || /^up\b/i.test(String(entry?.status || ""));
}

function dockerAvailability(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return { available: false, reason: "Docker status couldn't be read." };
  const capability = snapshot.capabilities || snapshot.capability || snapshot.status || {};
  const running = capability.running ?? capability.daemonRunning ?? snapshot.daemonRunning ?? snapshot.running ?? snapshot.available;
  if (running === true) return { available: true, reason: null };
  return { available: false, reason: capability.repairGuidance || snapshot.message || snapshot.reason || "Docker isn't installed or isn't running." };
}

async function collectFacts(blueprint, nodeId) {
  const d = deps();
  const facts = { reachable: false, dependencies: {} };
  let target;
  try {
    target = d.getExecutionTarget(nodeId);
  } catch (error) {
    facts.error = error?.code === "NODE_NOT_FOUND" ? "That computer isn't connected to AnxHost any more." : (error?.message || "That computer can't be used.");
    return facts;
  }
  // The app's own entry has no Agent. The plan blocks it (AGENT_REQUIRED), so
  // there is nothing to read.
  if (target.type !== "agent") return facts;
  try {
    facts.health = await d.getAgentHealth(target.config);
    facts.system = await d.getAgentSystem(target.config).catch(() => null);
    facts.instanceRoot = facts.system?.instanceRoot || null;
    facts.reachable = true;
  } catch (error) {
    facts.error = error?.code === "AGENT_AUTH_FAILED"
      ? "The Agent refused AnxHost's key. Open Computers to repair the connection."
      : "AnxHost couldn't reach this computer's Agent.";
    return facts;
  }
  const requests = [
    readInstances(nodeId).then((instances) => { facts.instances = instances; }).catch(() => { facts.instances = []; facts.instancesUnavailable = true; }),
  ];
  // Docker is read even when no service needs it: containers' published
  // ports count as ports in use.
  requests.push(d.getDockerSnapshot({ nodeId }).then((snapshot) => {
    facts.docker = dockerAvailability(snapshot);
    facts.containers = extractList(snapshot, "containers");
  }).catch((error) => {
    facts.docker = { available: false, reason: error?.code === "DOCKER_DISABLED" ? "Docker is turned off for this computer in AnxHost." : "Docker status couldn't be read." };
    facts.containers = [];
    facts.containersUnavailable = true;
  }));
  for (const templateId of [...new Set(blueprint.services.map((service) => service.templateId))]) {
    requests.push(d.getInstallPlanPreview({ templateId, nodeId }).then((preview) => {
      const dependencies = preview?.dependencies || {};
      const missing = Array.isArray(dependencies.missing)
        ? dependencies.missing.map((entry) => entry?.name || entry?.id || String(entry))
        : Array.isArray(dependencies.dependencies)
          ? dependencies.dependencies.filter((entry) => entry && entry.installed === false && entry.required !== false).map((entry) => entry.name || entry.id)
          : [];
      facts.dependencies[templateId] = { checked: dependencies.checked !== false, ok: dependencies.ok !== false && missing.length === 0, missing, message: dependencies.message || null };
      if (!facts.system?.disk && preview?.disk?.ok !== null && Number.isFinite(preview?.disk?.freeBytes)) {
        facts.system = { ...(facts.system || {}), disk: { free: preview.disk.freeBytes } };
      }
    }).catch((error) => { facts.dependencies[templateId] = { checked: false, ok: null, message: error?.message || null }; }));
  }
  await Promise.all(requests);
  return facts;
}

function readDeployments() {
  return readStore(deploymentsPath(), "deployments");
}

function activeDeployments() {
  return readDeployments().filter((entry) => ACTIVE_STATES.has(entry.state));
}

// Identifies what a review showed: the services, where they go and what had to
// be approved. Deploying with the key of an older review is refused, so an
// approval can never be used for another computer or a changed Blueprint.
function planReviewKey(plan) {
  return crypto.createHash("sha256").update(JSON.stringify([
    plan.blueprintId,
    plan.computer.nodeId,
    plan.computers.map((computer) => computer.nodeId),
    plan.steps.map((step) => [step.key, step.nodeId, step.instanceId, step.templateId, step.ports, step.memory || null, step.dependsOn, step.autoStart === true, step.backup || null, step.done]),
    [...plan.approvals].sort(),
    plan.findings.filter((entry) => entry.code === "DEPENDENCY_MISSING").map((entry) => [entry.nodeId || null, entry.service, entry.missing]),
  ])).digest("hex").slice(0, 32);
}

function assertReviewed(plan, reviewKey) {
  if (reviewKey !== undefined && reviewKey !== plan.reviewKey) {
    throw blueprintError("DEPLOYMENT_PLAN_CHANGED", "The plan is different from the one you reviewed, so nothing was deployed. Review it again.");
  }
}

// placement: { serviceKey: nodeId } for a deployment across computers; without
// it every service goes to nodeId. A retry always uses the computers its record
// names: nothing is moved.
async function planDeployment({ blueprintId, nodeId = null, placement = null, deploymentId = null } = {}) {
  const catalog = catalogMap();
  const blueprint = deploymentId ? deploymentBlueprint(deploymentId, catalog) : findBlueprint(String(blueprintId || ""), catalog);
  const deployment = deploymentId ? findDeployment(deploymentId) : null;
  const resolved = resolvePlacement(blueprint, { placement, nodeId, deployment });
  const computers = await Promise.all(resolved.nodeIds.map(async (id) => {
    // A computer whose services are all in place isn't asked: it being off
    // must not stop the others from being finished.
    const idle = Boolean(deployment) && resolved.nodeIds.length > 1
      && !deployment.services.some((service) => serviceNodeId(deployment, service) === id && hasWorkLeft(service));
    return {
      node: { id, name: deps().getNodeName(id), local: !id || id === "application-host" },
      idle,
      facts: idle ? null : await collectFacts(shareForComputer(blueprint, resolved.placement, id), id),
    };
  }));
  const plan = buildFleetPlan({
    blueprint,
    catalog,
    placement: resolved.placement,
    missing: resolved.missing,
    computers,
    deployment,
    activeDeployments: activeDeployments(),
  });
  return { ...plan, reviewKey: planReviewKey(plan) };
}

// --- Deployments ---------------------------------------------------------

function findDeployment(id) {
  const deployment = readDeployments().find((entry) => entry.id === id);
  if (!deployment) throw blueprintError("DEPLOYMENT_NOT_FOUND", "That deployment record doesn't exist any more.");
  return deployment;
}

function deploymentBlueprint(id, catalog = catalogMap()) {
  const deployment = findDeployment(id);
  const result = model.validateBlueprint(deployment.blueprint, { catalog, allowBuiltinSource: true });
  if (!result.ok) throw blueprintError("BLUEPRINT_UNAVAILABLE", result.errors[0]?.message || "This deployment's Blueprint can't be used any more.");
  return result.blueprint;
}

function publicDeployment(entry) {
  if (!entry) return null;
  return {
    ...entry,
    running: running.has(entry.id),
    hasCredentials: oneTimeCredentials.has(entry.id),
  };
}

function listDeployments() {
  const library = new Map(readStore(blueprintsPath(), "blueprints").map((entry) => [entry.id, entry]));
  const withChange = (entry) => {
    const current = library.get(entry.blueprintId);
    const deployed = entry.revision?.fingerprint || revisionFingerprint(entry.blueprint);
    const changed = Boolean(current) && isSameBlueprint(current, entry.blueprint) && Array.isArray(current.services) && revisionFingerprint(current) !== deployed;
    return { ...publicDeployment(entry), blueprintChanged: changed };
  };
  return { deployments: readDeployments().map(withChange).sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt))) };
}

function getDeployment(id) {
  return publicDeployment(findDeployment(String(id || "")));
}

function updateDeployment(id, mutate) {
  return withStore(() => {
    const deployments = readDeployments();
    const index = deployments.findIndex((entry) => entry.id === id);
    if (index < 0) throw blueprintError("DEPLOYMENT_NOT_FOUND", "That deployment record doesn't exist any more.");
    const next = mutate(structuredClone(deployments[index])) || deployments[index];
    next.updatedAt = deps().now().toISOString();
    if (Array.isArray(next.log) && next.log.length > MAX_LOG_ENTRIES) next.log = next.log.slice(-MAX_LOG_ENTRIES);
    deployments[index] = next;
    writeStore(deploymentsPath(), "deployments", deployments);
    return next;
  });
}

function logLine(deployment, message) {
  deployment.log = Array.isArray(deployment.log) ? deployment.log : [];
  deployment.log.push({ at: deps().now().toISOString(), message: String(message).slice(0, 300) });
}

function safeError(error) {
  const code = String(error?.code || error?.payload?.error?.code || "INSTALL_FAILED").slice(0, 64);
  const message = String(error?.payload?.error?.message || error?.message || "The install failed.")
    .replace(/(token|secret|password|key)=\S+/gi, "$1=[redacted]")
    .slice(0, 400);
  return { code, message };
}

function validateApprovals(plan, approvals = {}, secrets = {}) {
  if (approvals.acknowledged !== true) {
    throw blueprintError("DEPLOYMENT_APPROVAL_REQUIRED", "Review the plan and approve it before deploying.");
  }
  if (plan.eulas.length && approvals.eula !== true) {
    throw blueprintError("EULA_REQUIRED", "Accept the Minecraft EULA to deploy this Blueprint.");
  }
  if (plan.needsDependencyApproval && approvals.dependencies !== true) {
    throw blueprintError("DEPENDENCY_APPROVAL_REQUIRED", "Approve installing the missing programs, or install them yourself first.");
  }
  for (const secret of plan.secrets) {
    const value = secrets?.[secret.service]?.[secret.setting];
    if (secret.required && (typeof value !== "string" || !value.trim())) {
      throw blueprintError("SECRET_REQUIRED", `Enter ${secret.label} to deploy.`, { service: secret.service, setting: secret.setting });
    }
  }
}

function createDeploymentRecord({ blueprint, plan, revision }) {
  const now = deps().now().toISOString();
  const definitions = new Map(blueprint.services.map((service) => [service.key, service]));
  return {
    id: `dep-${deps().randomId()}`,
    blueprintId: blueprint.id,
    blueprintName: blueprint.name,
    blueprintVersion: blueprint.version,
    revision,
    // A snapshot of the definition as deployed (no secret values exist in
    // it). Editing or deleting the Blueprint later doesn't change this.
    blueprint: { ...blueprint, builtin: undefined, readOnly: undefined },
    nodeId: plan.computer.nodeId || null,
    nodeName: plan.computer.name,
    computer: plan.computer,
    state: "running",
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    finishedAt: null,
    attempts: 1,
    services: plan.steps.map((step) => ({
      key: step.key,
      name: step.name,
      templateId: step.templateId,
      templateName: step.templateName,
      runtime: step.runtime,
      instanceId: step.instanceId,
      nodeId: step.nodeId || null,
      nodeName: step.nodeName,
      ports: step.ports,
      dependsOn: step.dependsOn,
      // What AnxHost puts on the server, for comparing later.
      settings: serviceSettings(definitions.get(step.key)),
      state: "pending",
      createdByDeployment: false,
      backup: step.backup ? { state: "pending", intervalHours: step.backup.intervalHours, type: step.backup.type } : null,
      error: null,
      startedAt: null,
      finishedAt: null,
    })),
    log: [],
  };
}

async function deployBlueprint({ blueprintId, nodeId = null, placement = null, approvals = {}, secrets = {}, reviewKey = undefined } = {}) {
  const catalog = catalogMap();
  const blueprint = findBlueprint(String(blueprintId || ""), catalog);
  const plan = await planDeployment({ blueprintId: blueprint.id, nodeId, placement });
  // The main process enforces the plan; the Review screen only shows it.
  if (!plan.canDeploy) {
    const first = plan.findings.find((entry) => entry.severity === "block");
    throw blueprintError("DEPLOYMENT_BLOCKED", first ? `${first.title}. ${first.detail}` : "This deployment can't run.", { findings: plan.findings.filter((entry) => entry.severity === "block").map((entry) => entry.code) });
  }
  assertReviewed(plan, reviewKey);
  validateApprovals(plan, approvals, secrets);
  const record = await withStore(() => {
    const deployments = readDeployments();
    // Duplicate prevention: one active deployment per Blueprint and computer.
    const targets = plan.computers.map((computer) => computer.nodeId || null);
    if (deployments.some((entry) => ACTIVE_STATES.has(entry.state) && entry.blueprintId === blueprint.id && deploymentNodeIds(entry).some((id) => targets.includes(id)))) {
      throw blueprintError("DEPLOYMENT_IN_PROGRESS", "This Blueprint is already being deployed to that computer.");
    }
    const created = createDeploymentRecord({ blueprint, plan, revision: recordRevision(blueprint) });
    logLine(created, `Deployment approved for ${plan.computer.name}.`);
    deployments.push(created);
    while (deployments.length > MAX_STORED_DEPLOYMENTS) {
      const oldest = deployments.findIndex((entry) => TERMINAL_STATES.has(entry.state));
      if (oldest < 0) break;
      deployments.splice(oldest, 1);
    }
    writeStore(deploymentsPath(), "deployments", deployments);
    return created;
  });
  startRun(record.id, { approvals, secrets });
  return publicDeployment(record);
}

async function retryDeployment({ deploymentId, approvals = {}, secrets = {}, reviewKey = undefined } = {}) {
  const deployment = findDeployment(String(deploymentId || ""));
  if (ACTIVE_STATES.has(deployment.state) || running.has(deployment.id)) {
    throw blueprintError("DEPLOYMENT_IN_PROGRESS", "This deployment is still running.");
  }
  if (applying.has(deployment.id)) throw blueprintError("DEPLOYMENT_IN_PROGRESS", "Changes are being applied to this deployment. Wait for them to finish.");
  if (deployment.state === "succeeded") throw blueprintError("DEPLOYMENT_COMPLETE", "Everything in this deployment is already installed.");
  const plan = await planDeployment({ deploymentId: deployment.id });
  if (!plan.canDeploy) {
    const first = plan.findings.find((entry) => entry.severity === "block");
    throw blueprintError("DEPLOYMENT_BLOCKED", first ? `${first.title}. ${first.detail}` : "This deployment can't run.");
  }
  assertReviewed(plan, reviewKey);
  validateApprovals(plan, approvals, secrets);
  const updated = await updateDeployment(deployment.id, (entry) => {
    // Checked again inside the store's queue: two retries can pass the check
    // above while both plans are being made.
    if (ACTIVE_STATES.has(entry.state) || running.has(entry.id) || applying.has(entry.id)) throw blueprintError("DEPLOYMENT_IN_PROGRESS", "This deployment is still running.");
    entry.state = "running";
    entry.attempts = (entry.attempts || 1) + 1;
    entry.finishedAt = null;
    for (const service of entry.services) {
      if (service.state !== "done") {
        service.state = "pending";
        service.error = null;
      } else if (service.backup && service.backup.state !== "done") {
        service.backup = { ...service.backup, state: "pending", error: undefined };
      }
    }
    logLine(entry, `Retry ${entry.attempts} approved.`);
    return entry;
  });
  startRun(updated.id, { approvals, secrets });
  return publicDeployment(updated);
}

function cancelDeployment(deploymentId) {
  const id = String(deploymentId || "");
  const handle = running.get(id);
  if (!handle) throw blueprintError("DEPLOYMENT_NOT_RUNNING", "This deployment isn't running.");
  handle.cancelRequested = true;
  return updateDeployment(id, (entry) => {
    if (entry.state === "running") entry.state = "cancelling";
    logLine(entry, "Cancel requested. The service being installed finishes first; nothing after it starts.");
    return entry;
  }).then(publicDeployment);
}

function startRun(id, context) {
  const handle = { cancelRequested: false, done: null };
  running.set(id, handle);
  handle.done = runDeployment(id, context, handle)
    .catch(async (error) => {
      await updateDeployment(id, (entry) => {
        entry.state = "failed";
        entry.finishedAt = deps().now().toISOString();
        logLine(entry, `Deployment stopped: ${safeError(error).message}`);
        return entry;
      }).catch(() => {});
    })
    .finally(() => {
      running.delete(id);
    });
  return handle.done;
}

// A server is this deployment's own only if the deployment created it, or
// started creating it when no server of that name existed.
function ownsInstance(service) {
  return Boolean(service?.createdByDeployment || (service?.installAttempted && service.existedBefore === false));
}

// Saves a service's backup schedule and records the outcome. A failure keeps
// the server and leaves the schedule for Retry.
async function saveServiceBackups(id, nodeId, service, instanceId) {
  try {
    await deps().saveBackupSchedule({
      nodeId: nodeId || undefined,
      instanceId,
      enabled: true,
      type: service.backup.type || "full",
      intervalHours: service.backup.intervalHours,
      ...(service.backup.keepLast ? { keepLast: service.backup.keepLast } : {}),
      ...(service.backup.maxAgeDays ? { maxAgeDays: service.backup.maxAgeDays } : {}),
    });
    await updateDeployment(id, (entry) => {
      const target = entry.services.find((item) => item.key === service.key);
      target.backup = { ...(target.backup || {}), state: "done", error: undefined };
      logLine(entry, `Backups set for ${target.name}: every ${service.backup.intervalHours} h.`);
      return entry;
    });
  } catch (error) {
    await updateDeployment(id, (entry) => {
      const target = entry.services.find((item) => item.key === service.key);
      target.backup = { ...(target.backup || {}), state: "failed", error: safeError(error) };
      logLine(entry, `${target.name} is installed, but its backup schedule wasn't saved: ${safeError(error).message}`);
      return entry;
    });
  }
}

async function runDeployment(id, { approvals = {}, secrets = {} }, handle) {
  const d = deps();
  const catalog = catalogMap();
  const initial = findDeployment(id);
  const blueprint = deploymentBlueprint(id, catalog);
  const order = model.orderServices(blueprint.services);
  for (const key of order) {
    const current = findDeployment(id);
    const record = current.services.find((entry) => entry.key === key);
    if (!record) continue;
    if (handle.cancelRequested) break;
    const service = blueprint.services.find((entry) => entry.key === key);
    // Every step below acts on this service's own computer.
    const nodeId = serviceNodeId(initial, record);
    const where = initial.nodeId === MULTIPLE_NODE_ID ? ` on ${record.nodeName || nodeId}` : "";
    const wantsBackups = Boolean(service.backup && service.backup.enabled !== false);
    if (record.state === "done") {
      // Installed by an earlier attempt: only a schedule that wasn't saved is
      // left to do.
      if (wantsBackups && record.backup?.state === "pending") await saveServiceBackups(id, nodeId, service, record.instanceId);
      continue;
    }
    const blockedBy = (service.dependsOn || []).find((dependency) => current.services.find((entry) => entry.key === dependency)?.state !== "done");
    if (blockedBy) {
      const blockedByName = current.services.find((entry) => entry.key === blockedBy)?.name || blockedBy;
      await updateDeployment(id, (entry) => {
        const target = entry.services.find((item) => item.key === key);
        target.state = "skipped";
        target.error = { code: "DEPENDENCY_NOT_READY", message: `Skipped because ${blockedByName} didn't install.` };
        logLine(entry, `${target.name} skipped: ${blockedByName} didn't install.`);
        return entry;
      });
      continue;
    }
    const instanceId = record.instanceId || serviceInstanceId(service);
    // Race protection: a server with this name may have appeared since the
    // plan. Unless this deployment created it, it is never touched. If that
    // can't be checked, nothing is installed: the installer would reuse an
    // existing server of the same template.
    let exists;
    try {
      exists = Boolean(findWorkload(await readWorkloads(nodeId, { docker: record.runtime === "docker" }), instanceId));
    } catch (error) {
      await updateDeployment(id, (entry) => {
        const target = entry.services.find((item) => item.key === key);
        target.state = "failed";
        target.error = safeError(error);
        logLine(entry, `${target.name} not installed: ${target.error.message}`);
        return entry;
      });
      continue;
    }
    if (exists && !ownsInstance(record)) {
      await updateDeployment(id, (entry) => {
        const target = entry.services.find((item) => item.key === key);
        target.state = "failed";
        target.error = { code: "NAME_TAKEN", message: `A server named "${instanceId}" already exists, so it wasn't replaced.` };
        logLine(entry, `${target.name} not installed: the name is taken.`);
        return entry;
      });
      continue;
    }
    let installRun = 1;
    await updateDeployment(id, (entry) => {
      const target = entry.services.find((item) => item.key === key);
      target.state = "installing";
      target.startedAt = d.now().toISOString();
      target.error = null;
      // Saved before the install starts, so after a crash a retry still
      // knows the server under this name was started by this deployment.
      if (!target.installAttempted) target.existedBefore = exists;
      target.installAttempted = true;
      // The job store replays a finished install for the same key. That is
      // right while its server exists (the app stopped before this record was
      // saved) and wrong once it is gone: nothing would be installed.
      if (!exists) target.installRun = (target.installRun || 0) + 1;
      installRun = target.installRun || 1;
      logLine(entry, `Installing ${target.name} (${target.templateName})${where}.`);
      return entry;
    });
    try {
      const needsEula = Boolean(model.summarizeRequirements({ services: [service] }, catalog).services[0]?.requiresEula);
      const options = {
        id: instanceId,
        name: service.name,
        ...(Array.isArray(service.ports) && service.ports.length ? { port: service.ports[0], ports: service.ports } : {}),
        ...(service.memory ? { memory: service.memory } : {}),
        ...(service.minecraftVersion ? { version: service.minecraftVersion } : {}),
        // Only the user's tick at deploy time accepts a EULA.
        ...(needsEula ? { acceptEula: approvals.eula === true } : {}),
        start: service.autoStart === true,
        autoInstallDependencies: approvals.dependencies === true,
      };
      const typed = secrets?.[key] && typeof secrets[key] === "object" ? secrets[key] : null;
      if (typed && Object.keys(typed).length) options.userSecrets = { ...typed };
      for (const field of Object.keys(options)) if (options[field] === undefined) delete options[field];
      const result = await d.installTemplate({
        templateId: service.templateId,
        nodeId: nodeId || undefined,
        // A replay of a finished install (app restarted after the install
        // but before this record saved) returns the earlier result instead
        // of installing twice.
        idempotencyKey: `blueprint:${id.slice(0, 24)}:${key}:${installRun}`,
        options,
      });
      const installedId = result?.instance?.id || result?.container?.name || instanceId;
      if (Array.isArray(result?.credentials) && result.credentials.length) {
        const list = oneTimeCredentials.get(id) || [];
        list.push({ service: service.name, credentials: result.credentials.map((entry) => ({ label: entry.label || entry.id, username: entry.username || null, secret: entry.secret })) });
        oneTimeCredentials.set(id, list);
      }
      await updateDeployment(id, (entry) => {
        const target = entry.services.find((item) => item.key === key);
        target.state = "installed";
        target.instanceId = installedId;
        target.createdByDeployment = target.createdByDeployment || target.existedBefore === false;
        logLine(entry, `${target.name} installed as ${installedId}${where}.`);
        return entry;
      });
      if (wantsBackups) await saveServiceBackups(id, nodeId, service, installedId);
      await updateDeployment(id, (entry) => {
        const target = entry.services.find((item) => item.key === key);
        target.state = "done";
        target.finishedAt = d.now().toISOString();
        return entry;
      });
    } catch (error) {
      const failure = safeError(error);
      // A native install that fails keeps its server folder on purpose (the
      // Marketplace reuses it on retry). Whether it was left behind is
      // checked, so clean-up knows what this deployment created. null means it
      // couldn't be checked; the deployment then keeps its claim on the name.
      const leftBehind = await readWorkloads(nodeId, { docker: record.runtime === "docker" })
        .then((workloads) => Boolean(findWorkload(workloads, instanceId)), () => null);
      await updateDeployment(id, (entry) => {
        const target = entry.services.find((item) => item.key === key);
        target.state = failure.code === "INSTALL_CANCELLED" ? "cancelled" : "failed";
        target.error = failure;
        target.finishedAt = d.now().toISOString();
        if (leftBehind && !exists) target.createdByDeployment = true;
        if (leftBehind === false) {
          // Nothing is there, so nothing is owned: a server made by hand under
          // this name later is the user's, not this deployment's.
          target.createdByDeployment = false;
          target.installAttempted = false;
        }
        logLine(entry, `${target.name} failed${where}: ${failure.message}`);
        return entry;
      });
    }
  }
  return updateDeployment(id, (entry) => {
    if (handle.cancelRequested) {
      for (const service of entry.services) if (service.state === "pending") service.state = "cancelled";
    }
    const states = entry.services.map((service) => service.state);
    const backupMissing = entry.services.some((service) => service.state === "done" && service.backup && service.backup.state !== "done");
    const allDone = states.every((state) => state === "done");
    const anyDone = states.some((state) => state === "done");
    entry.state = allDone && !backupMissing
      ? "succeeded"
      : handle.cancelRequested
        ? "cancelled"
        : anyDone
          ? "partial"
          : "failed";
    entry.finishedAt = deps().now().toISOString();
    logLine(entry, entry.state === "succeeded" ? "Deployment finished." : entry.state === "partial" ? "Deployment finished with problems. Retry repairs what didn't finish." : entry.state === "cancelled" ? "Deployment cancelled." : "Deployment failed. Nothing it installed was removed.");
    return entry;
  });
}

// On start-up: a deployment that was running when the app stopped is
// marked interrupted, honestly. Nothing is resumed without the user.
function recoverDeployments() {
  return withStore(() => {
    const deployments = readDeployments();
    let changed = 0;
    for (const entry of deployments) {
      if (!ACTIVE_STATES.has(entry.state) || running.has(entry.id)) continue;
      entry.state = "interrupted";
      entry.finishedAt = deps().now().toISOString();
      for (const service of entry.services || []) {
        if (service.state === "installing" || service.state === "installed") {
          service.state = "interrupted";
          service.error = { code: "INTERRUPTED", message: "AnxHost stopped while this service was installing. Retry checks it and finishes the install." };
        }
      }
      entry.log = Array.isArray(entry.log) ? entry.log : [];
      entry.log.push({ at: deps().now().toISOString(), message: "AnxHost stopped during this deployment. Retry continues from the first unfinished service." });
      changed += 1;
    }
    if (changed) writeStore(deploymentsPath(), "deployments", deployments);
    return { recovered: changed };
  });
}

// --- Comparing a deployment with its Blueprint (220-D) --------------------

// The Blueprint to compare with: the library's current one, or the
// deployment's own copy when that Blueprint is gone or can't be used.
function currentDefinition(deployment, catalog) {
  try {
    const current = findBlueprint(deployment.blueprintId, catalog);
    if (isSameBlueprint(current, deployment.blueprint)) return { blueprint: current, source: "library" };
  } catch {}
  return { blueprint: deploymentBlueprint(deployment.id, catalog), source: "deployment" };
}

// One computer's servers, containers and backup schedules. Anything that
// can't be read is marked, never returned as empty.
async function readComputerForDrift(nodeId, { docker, schedules }) {
  const d = deps();
  const computer = { name: d.getNodeName(nodeId) || nodeId, known: false, dockerKnown: false, instances: [], containers: [], schedules: null };
  await Promise.all([
    readInstances(nodeId).then((instances) => { computer.instances = instances; computer.known = true; }).catch(() => {}),
    docker ? d.getDockerSnapshot({ nodeId }).then((snapshot) => {
      computer.dockerKnown = dockerAvailability(snapshot).available;
      computer.containers = extractList(snapshot, "containers");
    }).catch(() => {}) : null,
    schedules ? d.listBackupSchedules({ nodeId }).then((result) => {
      if (Array.isArray(result) || Array.isArray(result?.schedules)) computer.schedules = extractList(result, "schedules");
    }).catch(() => {}) : null,
  ]);
  return computer;
}

// Reads only. `computers` is for applyDeploymentChanges, not for the window.
async function readDrift(deployment) {
  const catalog = catalogMap();
  const { blueprint, source } = currentDefinition(deployment, catalog);
  const nodeOf = (service) => serviceNodeId(deployment, service);
  const wantsSchedule = new Set(blueprint.services.filter((service) => service.backup && service.backup.enabled !== false).map((service) => service.key));
  const computers = Object.fromEntries(await Promise.all(deploymentNodeIds(deployment).filter(Boolean).map(async (nodeId) => {
    const mine = deployment.services.filter((service) => nodeOf(service) === nodeId);
    return [nodeId, await readComputerForDrift(nodeId, { docker: mine.some((service) => service.runtime === "docker"), schedules: mine.some((service) => wantsSchedule.has(service.key)) })];
  })));
  const drift = describeDrift({ deployment, blueprint, computers, serviceNodeId: nodeOf, templateName: (id) => catalog.get(id)?.displayName || id });
  const latest = describeRevision(blueprint);
  const deployedNumber = deployment.revision?.number || (revisionFingerprint(deployment.blueprint) === latest.fingerprint ? latest.number : null);
  return {
    blueprint,
    catalog,
    computers,
    view: {
      ...drift,
      deploymentId: deployment.id,
      blueprintName: blueprint.name,
      source,
      revision: {
        deployed: deployedNumber,
        current: source === "library" ? latest.number || latest.latest : deployedNumber,
        // Content, not numbers: a deployment from before revisions has none.
        upToDate: deployment.revision ? deployment.revision.fingerprint === latest.fingerprint : revisionFingerprint(deployment.blueprint) === latest.fingerprint,
      },
      computers: Object.entries(computers).map(([nodeId, computer]) => ({ nodeId, name: computer.name, known: computer.known })),
      checkedAt: deps().now().toISOString(),
      reviewKey: crypto.createHash("sha256").update(JSON.stringify([deployment.id, deployment.updatedAt, latest.fingerprint, drift.changes.map((change) => [change.id, change.from, change.to, change.kind])])).digest("hex").slice(0, 32),
    },
  };
}

async function compareDeployment(deploymentId) {
  const deployment = findDeployment(String(deploymentId || ""));
  if (ACTIVE_STATES.has(deployment.state) || running.has(deployment.id)) throw blueprintError("DEPLOYMENT_IN_PROGRESS", "Wait for this deployment to finish, then compare it.");
  return (await readDrift(deployment)).view;
}

// Applies the differences the user picked from one comparison, and nothing
// else. Backup schedules and memory are saved here; services to install are
// only added to the deployment, for the normal review. The comparison is made
// again first: if anything moved since the user looked, nothing is changed.
async function applyDeploymentChanges({ deploymentId, selected = [], placement = {}, approvals = {}, reviewKey } = {}) {
  const id = String(deploymentId || "");
  const deployment = findDeployment(id);
  if (approvals.acknowledged !== true) throw blueprintError("DEPLOYMENT_APPROVAL_REQUIRED", "Choose the changes and approve them first.");
  if (ACTIVE_STATES.has(deployment.state) || running.has(id) || applying.has(id)) throw blueprintError("DEPLOYMENT_IN_PROGRESS", "This deployment is busy. Wait for it to finish.");
  applying.add(id);
  try {
    const { blueprint, catalog, computers, view } = await readDrift(deployment);
    if (reviewKey !== view.reviewKey) throw blueprintError("DEPLOYMENT_PLAN_CHANGED", "Something changed since you compared, so nothing was applied. Compare again.");
    const chosen = view.changes.filter((change) => change.applicable && selected.includes(change.id));
    if (!chosen.length || chosen.length !== new Set(selected).size) throw blueprintError("DEPLOYMENT_NOTHING_SELECTED", "Choose at least one change AnxHost can apply.");

    const nodeIds = deploymentNodeIds(deployment).filter(Boolean);
    const wanted = new Map(blueprint.services.map((service) => [service.key, service]));
    const recorded = new Map(deployment.services.map((service) => [service.key, service]));
    const placed = {};
    for (const change of chosen.filter((entry) => entry.kind === "create" && !recorded.has(entry.service))) {
      const target = placement?.[change.service] || (nodeIds.length === 1 ? nodeIds[0] : null);
      if (!target || !nodeIds.includes(target)) throw blueprintError("DEPLOYMENT_PLACEMENT_REQUIRED", `Choose which computer runs ${wanted.get(change.service).name}.`);
      placed[change.service] = target;
    }
    // A name that is taken would leave a service that can never install.
    for (const change of chosen.filter((entry) => entry.kind === "create")) {
      const record = recorded.get(change.service);
      const installed = record && (record.state === "done" || record.state === "removed");
      const instanceId = installed ? record.instanceId : serviceInstanceId(wanted.get(change.service));
      const nodeId = record ? serviceNodeId(deployment, record) : placed[change.service];
      const owner = deployment.services.find((entry) => entry.key !== change.service && entry.instanceId === instanceId && serviceNodeId(deployment, entry) === nodeId);
      if (owner || findWorkload(computers[nodeId], instanceId)) {
        throw blueprintError("DEPLOYMENT_NAME_TAKEN", `A server named "${instanceId}" already exists on ${computers[nodeId].name}. Rename ${wanted.get(change.service).name} in the Blueprint, then compare again. Nothing was changed.`);
      }
    }

    const results = [];
    for (const change of chosen.filter((entry) => entry.kind !== "create")) {
      const record = recorded.get(change.service);
      const nodeId = serviceNodeId(deployment, record);
      const service = wanted.get(change.service);
      try {
        if (change.setting === "backup") {
          const { intervalHours, type, keepLast, maxAgeDays } = service.backup;
          const existing = (computers[nodeId].schedules || []).find((entry) => entry.instanceId === record.instanceId) || {};
          await deps().saveBackupSchedule({ nodeId, instanceId: record.instanceId, enabled: true, type: type || "full", intervalHours, keepLast: keepLast || existing.keepLast || undefined, maxAgeDays: maxAgeDays || existing.maxAgeDays || undefined });
        } else if (change.setting === "memory") {
          const server = computers[nodeId].instances.find((entry) => entry.id === record.instanceId);
          // expectedConfig: refused if someone saved other settings meanwhile.
          await deps().updateInstance(record.instanceId, {
            memoryLimit: service.memory,
            args: argsWithMemory(server.args, service.memory),
            expectedConfig: { args: server.args, memoryLimit: server.memoryLimit ?? null },
          }, { nodeId });
        }
        results.push({ id: change.id, label: `${record.name}: ${change.label}`, ok: true });
      } catch (error) {
        results.push({ id: change.id, label: `${record.name}: ${change.label}`, ok: false, message: safeError(error).message });
      }
    }

    const applied = new Set(results.filter((entry) => entry.ok).map((entry) => entry.id));
    const creates = new Set(chosen.filter((entry) => entry.kind === "create").map((entry) => entry.service));
    const revision = view.source === "library" ? await withStore(() => recordRevision(blueprint)) : deployment.revision || null;
    const updated = await updateDeployment(id, (entry) => {
      const before = new Map((entry.blueprint?.services || []).map((service) => [service.key, service]));
      for (const service of entry.services) {
        service.settings = service.settings || serviceSettings(before.get(service.key));
        const definition = wanted.get(service.key);
        if (applied.has(`${service.key}:memory`)) service.settings.memory = definition.memory;
        if (applied.has(`${service.key}:backup`)) service.settings.backup = definition.backup;
      }
      const requirements = new Map(model.summarizeRequirements(blueprint, catalog).services.map((service) => [service.key, service]));
      for (const key of creates) {
        const definition = wanted.get(key);
        const needs = requirements.get(key);
        let service = entry.services.find((item) => item.key === key);
        if (!service) {
          service = { key, name: definition.name, instanceId: serviceInstanceId(definition), nodeId: placed[key], nodeName: computers[placed[key]].name, startedAt: null };
          entry.services.push(service);
        }
        // Nothing was installed under the old name: follow the Blueprint's.
        if (!["done", "removed"].includes(service.state)) Object.assign(service, { name: definition.name, instanceId: serviceInstanceId(definition) });
        Object.assign(service, {
          templateId: definition.templateId,
          templateName: needs.templateName,
          runtime: needs.runtime,
          ports: needs.ports,
          dependsOn: definition.dependsOn || [],
          settings: serviceSettings(definition),
          state: "pending",
          createdByDeployment: false,
          installAttempted: false,
          backup: definition.backup && definition.backup.enabled !== false ? { state: "pending", intervalHours: definition.backup.intervalHours, type: definition.backup.type } : null,
          error: null,
          finishedAt: null,
        });
      }
      // The deployment's own copy moves to this revision, without services the
      // user didn't add: a retry must never install one of those.
      const keys = new Set(entry.services.map((service) => service.key));
      entry.blueprint = {
        ...blueprint,
        builtin: undefined,
        readOnly: undefined,
        services: blueprint.services.filter((service) => keys.has(service.key)).map((service) => ({ ...service, dependsOn: (service.dependsOn || []).filter((key) => keys.has(key)) })),
      };
      entry.blueprintName = blueprint.name;
      entry.blueprintVersion = blueprint.version;
      if (revision) entry.revision = revision;
      if (creates.size) {
        entry.state = "partial";
        entry.finishedAt = null;
      }
      for (const result of results) logLine(entry, result.ok ? `${result.label} changed.` : `${result.label} wasn't changed: ${result.message}`);
      if (creates.size) logLine(entry, `${[...creates].map((key) => entry.services.find((service) => service.key === key).name).join(", ")} added. Review and deploy to install.`);
      return entry;
    });
    return { results, needsInstall: creates.size > 0, deployment: publicDeployment(updated) };
  } finally {
    applying.delete(id);
  }
}

// Credentials an install generated (database passwords...) are returned once
// and then forgotten. They were never written to disk.
function takeDeploymentCredentials(deploymentId) {
  const id = String(deploymentId || "");
  const list = oneTimeCredentials.get(id) || [];
  oneTimeCredentials.delete(id);
  return { credentials: list };
}

// Removes the deployment record. With removeCreated, also removes servers and
// containers this deployment itself created (never anything that existed
// before it). Docker volumes are kept. Running servers are not removed.
async function removeDeployment({ deploymentId, removeCreated = false } = {}) {
  const deployment = findDeployment(String(deploymentId || ""));
  if (applying.has(deployment.id)) throw blueprintError("DEPLOYMENT_IN_PROGRESS", "Changes are being applied to this deployment. Wait for them to finish.");
  if (ACTIVE_STATES.has(deployment.state) || running.has(deployment.id)) {
    throw blueprintError("DEPLOYMENT_IN_PROGRESS", "Cancel the deployment and wait for it to stop first.");
  }
  const removed = [];
  const kept = [];
  if (removeCreated) {
    const d = deps();
    for (const service of deployment.services) {
      if (!ownsInstance(service) || !service.instanceId) continue;
      const nodeId = serviceNodeId(deployment, service);
      try {
        // Only remove what is actually there under the recorded name. When
        // that can't be checked, the record stays.
        const docker = service.runtime === "docker";
        const workloads = await readWorkloads(nodeId, { docker, instances: !docker });
        const found = findWorkload({ instances: workloads.instances, containers: docker ? workloads.containers : [] }, service.instanceId);
        if (!found) continue;
        // Checked here because removing a container is "docker rm -f".
        if (isWorkloadRunning(found)) throw blueprintError("WORKLOAD_RUNNING", "It's running. Stop it first, then remove it.");
        if (service.runtime === "docker") await d.deleteDockerContainer(service.instanceId, { nodeId: nodeId || undefined });
        else await d.deleteInstance(service.instanceId, { nodeId: nodeId || undefined });
        removed.push(service.instanceId);
      } catch (error) {
        kept.push({ instanceId: service.instanceId, reason: safeError(error).message });
      }
    }
    if (kept.length) {
      await updateDeployment(deployment.id, (entry) => {
        logLine(entry, `Clean-up removed ${removed.length} and kept ${kept.length}: ${kept.map((item) => `${item.instanceId} (${item.reason})`).join("; ")}`);
        for (const service of entry.services) {
          if (removed.includes(service.instanceId)) {
            service.createdByDeployment = false;
            service.installAttempted = false;
            service.state = service.state === "done" ? "removed" : service.state;
          }
        }
        return entry;
      });
      return { removedRecord: false, removed, kept };
    }
  }
  await withStore(() => {
    writeStore(deploymentsPath(), "deployments", readDeployments().filter((entry) => entry.id !== deployment.id));
  });
  oneTimeCredentials.delete(deployment.id);
  return { removedRecord: true, removed, kept };
}

module.exports = {
  configureBlueprintService,
  listBlueprints,
  getBlueprint,
  saveBlueprint,
  duplicateBlueprint,
  renameBlueprint,
  deleteBlueprint,
  importBlueprintText,
  exportBlueprintText,
  createBlueprintFromServers,
  planDeployment,
  deployBlueprint,
  retryDeployment,
  cancelDeployment,
  listDeployments,
  getDeployment,
  compareDeployment,
  applyDeploymentChanges,
  recoverDeployments,
  removeDeployment,
  takeDeploymentCredentials,
  _test: {
    collectFacts,
    dockerAvailability,
    waitForRun: (id) => running.get(id)?.done || Promise.resolve(),
    paths: () => ({ blueprints: blueprintsPath(), deployments: deploymentsPath(), revisions: revisionsPath() }),
  },
};
