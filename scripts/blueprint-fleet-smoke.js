#!/usr/bin/env node
"use strict";

// Build 220-C/D: Blueprints across computers, and comparing a deployment with
// its Blueprint. The real service and planner run against stand-in computers
// whose records have the Agent's shapes (memoryLimit, args, ports as numbers,
// schedules). Only the calls that would touch a computer are replaced.
//   F1-F3   placement: every service is planned, checked and installed on the
//           computer chosen for it; none is chosen for the user
//   F4-F6   one computer failing, retry and clean-up stay on the right one
//   F7      a deployment record from Build 219 still works
//   R1-R2   revisions
//   C1-C7   comparing and applying: what changed where, what is left alone

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const model = require("../src/shared/blueprintModel");
const { describeDrift } = require("../src/shared/blueprintDrift");
const service = require("../src/services/blueprintService");

const catalogList = require("../src/services/marketplaceService").listTemplates().templates;
const catalog = new Map(catalogList.map((template) => [template.id, template]));
const GB = 1024 ** 3;
const results = [];
async function check(id, label, run) {
  try {
    await run();
    results.push(true);
    console.log(`PASS ${id} ${label}`);
  } catch (error) {
    results.push(false);
    console.error(`FAIL ${id} ${label}\n  ${error?.stack || error}`);
  }
}

function computer(name, extra = {}) {
  return { name, instances: [], containers: [], schedules: [], docker: true, up: true, health: { mode: "read-write", identity: { platform: "linux", architecture: "x64", agentArtifactVersion: "2.1-build220" } }, system: { cpu: { cores: 8 }, memory: { total: 16 * GB, available: 12 * GB }, disk: { free: 200 * GB } }, ...extra };
}

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anx-blueprint-fleet-"));
  const nodes = { attic: computer("Attic PC"), rented: computer("Rented server") };
  const log = { installs: [], updates: [], deleted: [], asked: [] };
  let clock = Date.parse("2026-12-11T12:00:00.000Z");
  const at = (nodeId) => {
    const node = nodes[nodeId];
    if (!node) throw Object.assign(new Error("No such computer."), { code: "NODE_NOT_FOUND" });
    log.asked.push(nodeId);
    if (!node.up) throw Object.assign(new Error("connect ETIMEDOUT"), { code: "AGENT_UNAVAILABLE" });
    return node;
  };
  const overrides = {
    now: () => new Date(clock += 1000),
    listTemplates: () => catalogList,
    getExecutionTarget: (nodeId) => {
      if (!nodes[nodeId]) throw Object.assign(new Error("No such computer."), { code: "NODE_NOT_FOUND" });
      return { type: "agent", nodeId, config: { nodeId } };
    },
    getNodeName: (nodeId) => nodes[nodeId]?.name || null,
    getAgentHealth: async ({ nodeId }) => at(nodeId).health,
    getAgentSystem: async ({ nodeId }) => at(nodeId).system,
    listInstances: async ({ nodeId }) => ({ instances: structuredClone(at(nodeId).instances) }),
    getDockerSnapshot: async ({ nodeId }) => { const node = at(nodeId); return { capabilities: { running: node.docker }, containers: node.docker ? structuredClone(node.containers) : [] }; },
    getInstallPlanPreview: async () => ({ dependencies: { checked: true, ok: true, dependencies: [] } }),
    installTemplate: async (payload) => {
      log.installs.push([payload.nodeId, payload.options.id]);
      const node = at(payload.nodeId);
      const { id, name, memory = "2G", ports = [25565], version } = payload.options;
      if (model.templateRuntime(catalog.get(payload.templateId)) === "docker") {
        node.containers.push({ id: `${id}-0123456789ab`, name: id, state: "running", ports: ports.map((port) => ({ hostPort: port })) });
        return { container: { name: id } };
      }
      node.instances.push({ id, displayName: name, templateId: payload.templateId, type: "minecraft-paper", state: "Stopped", ports, memoryLimit: memory, args: [`-Xmx${memory}`, "-jar", "server.jar", "nogui"], minecraftVersion: version || "1.21.4" });
      return { instance: { id } };
    },
    // As the Agent saves it: unset limits become its defaults.
    saveBackupSchedule: async ({ nodeId, instanceId, ...rest }) => {
      const node = at(nodeId);
      const schedule = { id: instanceId, instanceId, enabled: rest.enabled !== false, type: rest.type === "world" ? "world" : "full", intervalHours: rest.intervalHours, keepLast: rest.keepLast || 10, maxAgeDays: rest.maxAgeDays || 30 };
      node.schedules = node.schedules.filter((entry) => entry.instanceId !== instanceId).concat(schedule);
      return { schedule };
    },
    listBackupSchedules: async ({ nodeId }) => ({ schedules: structuredClone(at(nodeId).schedules) }),
    updateInstance: async (instanceId, payload, { nodeId }) => {
      const instance = at(nodeId).instances.find((entry) => entry.id === instanceId);
      const { expectedConfig, ...changes } = payload;
      if (JSON.stringify(expectedConfig.args) !== JSON.stringify(instance.args)) throw Object.assign(new Error("Settings changed."), { code: "INSTANCE_CONFIG_CONFLICT" });
      log.updates.push([nodeId, instanceId, changes]);
      Object.assign(instance, changes);
      return instance;
    },
    deleteInstance: async (id, { nodeId }) => { log.deleted.push([nodeId, id]); at(nodeId).instances = nodes[nodeId].instances.filter((entry) => entry.id !== id); },
    deleteDockerContainer: async (name, { nodeId }) => { log.deleted.push([nodeId, name]); at(nodeId).containers = nodes[nodeId].containers.filter((entry) => entry.name !== name); },
  };
  service.configureBlueprintService({ configDir: dir, overrides });
  return { dir, nodes, log, overrides, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const paper = (key, name, extra = {}) => ({ key, name, templateId: "minecraft-paper", ports: [25565], memory: "2G", ...extra });
const network = () => ({
  format: "anxhost.blueprint", formatVersion: 1, version: "1.0.0", name: "Network",
  services: [
    paper("lobby", "Lobby", { dependsOn: ["db"] }),
    { key: "db", name: "Database", templateId: "postgresql", ports: [5432] },
    paper("survival", "Survival", { ports: [25566], backup: { enabled: true, type: "world", intervalHours: 6, keepLast: 5 } }),
  ],
});
const split = { lobby: "rented", db: "attic", survival: "attic" };
const approvals = { acknowledged: true, eula: true };
const codes = (plan, severity) => plan.findings.filter((entry) => entry.severity === severity).map((entry) => entry.code);

async function deploy(document, options) {
  const saved = document.id ? document : await service.saveBlueprint(document);
  const plan = await service.planDeployment({ blueprintId: saved.id, ...options });
  const record = await service.deployBlueprint({ blueprintId: saved.id, ...options, approvals, reviewKey: plan.reviewKey });
  await service._test.waitForRun(record.id);
  return { saved, plan, record: service.getDeployment(record.id) };
}

async function placementChecks() {
  await check("F1", "a plan across computers checks each service on its own computer and says what crossing means", async () => {
    const { nodes, done } = fresh();
    nodes.rented.name = "Rented server";
    nodes.attic.instances.push({ id: "old", displayName: "Old", ports: [25565] });
    const saved = await service.saveBlueprint(network());
    const plan = await service.planDeployment({ blueprintId: saved.id, placement: split });
    assert.strictEqual(plan.canDeploy, true, JSON.stringify(plan.findings.filter((entry) => entry.severity === "block")));
    assert.deepStrictEqual(plan.steps.map((step) => [step.key, step.nodeName, step.dependsOn]), [["db", "Attic PC", []], ["lobby", "Rented server", ["db"]], ["survival", "Attic PC", []]]);
    const crossing = plan.findings.find((entry) => entry.code === "CROSS_COMPUTER_DEPENDENCY");
    assert.match(crossing.detail, /installs Database on Attic PC first, then Lobby on Rented server.*doesn't connect them.*port 5432/);
    assert.strictEqual(plan.findings.filter((entry) => entry.code === "EULA_REQUIRED").length, 1, "one licence covers both");
    assert.deepStrictEqual(plan.computers.map((entry) => [entry.name, entry.services]), [["Rented server", ["lobby"]], ["Attic PC", ["db", "survival"]]]);
    // The same port is taken on the other computer only.
    const swapped = await service.planDeployment({ blueprintId: saved.id, placement: { ...split, lobby: "attic" } });
    const taken = swapped.findings.find((entry) => entry.code === "PORT_IN_USE");
    assert.deepStrictEqual([taken.service, swapped.canDeploy], ["lobby", false]);
    done();
  });
  await check("F2", "a service without a computer blocks; nothing is chosen for the user", async () => {
    const { log, done } = fresh();
    const saved = await service.saveBlueprint(network());
    const plan = await service.planDeployment({ blueprintId: saved.id, placement: { lobby: "rented", db: "attic" } });
    assert.deepStrictEqual(codes(plan, "block"), ["PLACEMENT_REQUIRED"]);
    assert.match(plan.findings[0].title, /Choose a computer for Survival/);
    await assert.rejects(service.deployBlueprint({ blueprintId: saved.id, placement: { lobby: "rented", db: "attic" }, approvals }), (error) => error.code === "DEPLOYMENT_BLOCKED");
    assert.strictEqual(log.installs.length, 0);
    done();
  });
  await check("F3", "each service installs on its own computer, in dependency order; another placement needs another review", async () => {
    const { nodes, log, done } = fresh();
    const { plan, record, saved } = await deploy(network(), { placement: split });
    assert.strictEqual(record.state, "succeeded", JSON.stringify(record.log));
    assert.deepStrictEqual(log.installs, [["attic", "database"], ["rented", "lobby"], ["attic", "survival"]]);
    assert.deepStrictEqual(nodes.attic.schedules.map((entry) => [entry.instanceId, entry.intervalHours]), [["survival", 6]]);
    assert.deepStrictEqual(record.services.map((entry) => [entry.key, entry.nodeId, entry.nodeName]), [["db", "attic", "Attic PC"], ["lobby", "rented", "Rented server"], ["survival", "attic", "Attic PC"]]);
    assert.strictEqual(record.nodeId, "multiple", "Build 219 can't find this computer and so refuses to touch it");
    await assert.rejects(service.deployBlueprint({ blueprintId: saved.id, placement: { ...split, lobby: "attic" }, approvals, reviewKey: plan.reviewKey }), (error) => ["DEPLOYMENT_PLAN_CHANGED", "DEPLOYMENT_BLOCKED"].includes(error.code));
    done();
  });
  await check("F4", "one computer failing leaves the other's services installed; a retry finishes the rest where it belongs", async () => {
    const { nodes, log, overrides, done } = fresh();
    const saved = await service.saveBlueprint(network());
    const install = overrides.installTemplate;
    // The rented server drops off right after the database is installed.
    overrides.installTemplate = async (payload) => { const result = await install(payload); if (payload.options.id === "database") nodes.rented.up = false; return result; };
    const { record } = await deploy(saved, { placement: split });
    assert.strictEqual(record.state, "partial");
    assert.deepStrictEqual(record.services.map((entry) => [entry.key, entry.state]), [["db", "done"], ["lobby", "failed"], ["survival", "done"]]);
    assert.match(record.services[1].error.message, /couldn't read the servers/);
    // Retry while it is still off: blocked, and nothing goes to the other computer.
    const blocked = await service.planDeployment({ deploymentId: record.id });
    assert.deepStrictEqual(codes(blocked, "block"), ["AGENT_UNREACHABLE"]);
    nodes.rented.up = true;
    // The computer that has nothing left to do may be off.
    nodes.attic.up = false;
    const plan = await service.planDeployment({ deploymentId: record.id });
    assert.strictEqual(plan.canDeploy, true, JSON.stringify(codes(plan, "block")));
    await service.retryDeployment({ deploymentId: record.id, approvals, reviewKey: plan.reviewKey });
    await service._test.waitForRun(record.id);
    assert.strictEqual(service.getDeployment(record.id).state, "succeeded");
    assert.deepStrictEqual(log.installs, [["attic", "database"], ["attic", "survival"], ["rented", "lobby"]]);
    done();
  });
  await check("F5", "a failed dependency on another computer skips what needs it, and nothing else", async () => {
    const { overrides, log, done } = fresh();
    const install = overrides.installTemplate;
    overrides.installTemplate = async (payload) => { if (payload.options.id === "database") throw Object.assign(new Error("no space"), { code: "DOWNLOAD_FAILED" }); return install(payload); };
    const { record } = await deploy(network(), { placement: split });
    assert.deepStrictEqual(record.services.map((entry) => [entry.key, entry.state]), [["db", "failed"], ["lobby", "skipped"], ["survival", "done"]]);
    assert.deepStrictEqual(log.installs, [["attic", "survival"]]);
    done();
  });
  await check("F6", "clean-up removes each server from its own computer, and keeps the record for one it can't check", async () => {
    const { nodes, log, done } = fresh();
    const { record } = await deploy(network(), { placement: split });
    // The same name on the other computer is someone else's server.
    nodes.attic.instances.push({ id: "lobby", displayName: "Not ours", ports: [1] });
    nodes.attic.containers[0].state = "exited";
    nodes.rented.up = false;
    const first = await service.removeDeployment({ deploymentId: record.id, removeCreated: true });
    assert.deepStrictEqual([first.removedRecord, first.kept.map((entry) => entry.instanceId)], [false, ["lobby"]]);
    nodes.rented.up = true;
    const second = await service.removeDeployment({ deploymentId: record.id, removeCreated: true });
    assert.strictEqual(second.removedRecord, true);
    assert.deepStrictEqual(log.deleted, [["attic", "database"], ["attic", "survival"], ["rented", "lobby"]]);
    assert.ok(nodes.attic.instances.some((entry) => entry.displayName === "Not ours"));
    done();
  });
  await check("F7", "a deployment made by Build 219 is compared and retried on the computer it names", async () => {
    const { nodes, done } = fresh();
    const { record } = await deploy(network(), { nodeId: "attic" });
    assert.strictEqual(record.nodeId, "attic");
    const file = service._test.paths().deployments;
    const store = JSON.parse(fs.readFileSync(file, "utf8"));
    delete store.deployments[0].revision;
    for (const entry of store.deployments[0].services) { delete entry.nodeId; delete entry.nodeName; delete entry.settings; }
    fs.writeFileSync(file, JSON.stringify(store));
    fs.rmSync(service._test.paths().revisions);
    let comparison = await service.compareDeployment(record.id);
    assert.deepStrictEqual([comparison.state, comparison.revision], ["in-sync", { deployed: 1, current: 1, upToDate: true }]);
    nodes.attic.instances.find((entry) => entry.id === "lobby").args[0] = "-Xmx5G";
    comparison = await service.compareDeployment(record.id);
    assert.deepStrictEqual(comparison.changes.map((change) => [change.id, change.changedOnServer, change.selected]), [["lobby:memory", true, false]]);
    done();
  });
}

async function revisionChecks() {
  await check("R1", "what a Blueprint installs is numbered; its name and description aren't", async () => {
    const { done } = fresh();
    const saved = await service.saveBlueprint(network());
    const number = () => service.listBlueprints().blueprints.find((entry) => entry.id === saved.id).revision.number;
    assert.strictEqual(number(), 1);
    await service.renameBlueprint(saved.id, "Renamed");
    assert.strictEqual(number(), 1);
    const bigger = network();
    bigger.services[0].memory = "4G";
    await service.saveBlueprint({ ...bigger, id: saved.id });
    assert.strictEqual(number(), 2);
    await service.saveBlueprint({ ...network(), id: saved.id });
    assert.strictEqual(number(), 3, "going back is a change too");
    assert.ok(!/revision/i.test(service.exportBlueprintText(saved.id).text), "the file format is unchanged");
    done();
  });
  await check("R2", "a new Blueprint with a deleted one's name isn't taken for it", async () => {
    const { done } = fresh();
    const { saved, record } = await deploy(network(), { placement: split });
    await service.deleteBlueprint(saved.id);
    const other = await service.saveBlueprint({ ...network(), services: [{ key: "db", name: "Other", templateId: "postgresql", ports: [5999] }] });
    assert.strictEqual(other.id, saved.id, "the id is reused");
    assert.strictEqual(service.listBlueprints().blueprints[0].revision.number, 1);
    const comparison = await service.compareDeployment(record.id);
    assert.deepStrictEqual([comparison.source, comparison.state], ["deployment", "in-sync"]);
    done();
  });
}

async function compareChecks() {
  const edited = (saved, change) => { const next = network(); change(next.services); return service.saveBlueprint({ ...next, id: saved.id }); };
  await check("C1", "comparing only reads; a newer Blueprint's changes are sorted by what they'd do", async () => {
    const { nodes, log, done } = fresh();
    const { saved, record } = await deploy(network(), { placement: split });
    assert.strictEqual((await service.compareDeployment(record.id)).state, "in-sync");
    await edited(saved, (services) => {
      services[0].memory = "4G";
      services[0].ports = [25570];
      services[0].minecraftVersion = "1.21.8";
      services[1].ports = [5433];
      services[2].backup.intervalHours = 12;
    });
    const before = JSON.stringify(nodes);
    const comparison = await service.compareDeployment(record.id);
    assert.strictEqual(JSON.stringify(nodes), before);
    assert.deepStrictEqual(comparison.changes.map((change) => [change.id, change.kind, change.selected]), [
      ["lobby:ports", "manual", false], ["lobby:memory", "restart", true], ["lobby:minecraftVersion", "manual", false],
      ["db:ports", "replacement", false], ["survival:backup", "safe", true],
    ]);
    assert.deepStrictEqual(comparison.revision, { deployed: 1, current: 2, upToDate: false });
    assert.deepStrictEqual(comparison.changes[1].from + " → " + comparison.changes[1].to, "2 GB → 4 GB");
    assert.deepStrictEqual([log.updates.length, log.deleted.length], [0, 0]);
    done();
  });
  await check("C2", "a change made on the server is named as that and is never picked for the user", async () => {
    const { nodes, done } = fresh();
    const { saved, record } = await deploy(network(), { placement: split });
    Object.assign(nodes.rented.instances[0], { memoryLimit: "6G", args: ["-Xmx6G", "-jar", "server.jar"] });
    nodes.attic.schedules[0].enabled = false;
    let comparison = await service.compareDeployment(record.id);
    assert.deepStrictEqual(comparison.changes.map((change) => [change.id, change.from, change.changedOnServer, change.selected]), [["lobby:memory", "6 GB", true, false], ["survival:backup", "Turned off", true, false]]);
    // The Blueprint moving to the server's value settles it.
    await edited(saved, (services) => { services[0].memory = "6G"; delete services[2].backup; });
    comparison = await service.compareDeployment(record.id);
    assert.strictEqual(comparison.state, "in-sync", JSON.stringify(comparison.changes));
    done();
  });
  await check("C3", "only what was picked is applied, on the right computer, and the running server isn't restarted", async () => {
    const { nodes, log, done } = fresh();
    const { saved, record } = await deploy(network(), { placement: split });
    nodes.rented.instances[0].state = "Running";
    await edited(saved, (services) => { services[0].memory = "4G"; services[0].ports = [25570]; services[2].backup.intervalHours = 12; });
    const comparison = await service.compareDeployment(record.id);
    const apply = (extra) => service.applyDeploymentChanges({ deploymentId: record.id, selected: ["lobby:memory"], approvals, reviewKey: comparison.reviewKey, ...extra });
    await assert.rejects(apply({ approvals: {} }), (error) => error.code === "DEPLOYMENT_APPROVAL_REQUIRED");
    await assert.rejects(apply({ selected: ["lobby:ports"] }), (error) => error.code === "DEPLOYMENT_NOTHING_SELECTED");
    await assert.rejects(apply({ reviewKey: "older" }), (error) => error.code === "DEPLOYMENT_PLAN_CHANGED");
    assert.deepStrictEqual(log.updates, []);
    const outcome = await apply();
    assert.deepStrictEqual(outcome.results.map((entry) => [entry.id, entry.ok]), [["lobby:memory", true]]);
    assert.deepStrictEqual(log.updates, [["rented", "lobby", { memoryLimit: "4G", args: ["-Xmx4G", "-jar", "server.jar", "nogui"] }]]);
    assert.strictEqual(nodes.rented.instances[0].state, "Running");
    assert.strictEqual(nodes.attic.schedules[0].intervalHours, 6, "the other change wasn't picked");
    const after = await service.compareDeployment(record.id);
    // What is left is still the Blueprint's change, not "changed on the server".
    assert.deepStrictEqual(after.changes.map((change) => [change.id, change.changedOnServer]), [["lobby:ports", false], ["survival:backup", false]]);
    assert.deepStrictEqual([after.revision.deployed, after.revision.current, service.getDeployment(record.id).state], [2, 2, "succeeded"]);
    done();
  });
  await check("C4", "a change that fails is reported and stays a difference", async () => {
    const { overrides, done } = fresh();
    const { saved, record } = await deploy(network(), { placement: split });
    await edited(saved, (services) => { services[0].memory = "4G"; services[2].backup.intervalHours = 12; });
    const comparison = await service.compareDeployment(record.id);
    overrides.updateInstance = async () => { throw Object.assign(new Error("Settings changed (token=abc)."), { code: "INSTANCE_CONFIG_CONFLICT" }); };
    const outcome = await service.applyDeploymentChanges({ deploymentId: record.id, selected: ["lobby:memory", "survival:backup"], approvals, reviewKey: comparison.reviewKey });
    assert.deepStrictEqual(outcome.results.map((entry) => [entry.id, entry.ok]), [["lobby:memory", false], ["survival:backup", true]]);
    assert.ok(!/token=abc/.test(JSON.stringify(outcome)));
    assert.deepStrictEqual((await service.compareDeployment(record.id)).changes.map((change) => [change.id, change.changedOnServer]), [["lobby:memory", false]]);
    done();
  });
  await check("C5", "a service added later installs through the normal review, on the computer the user picks", async () => {
    const { log, done } = fresh();
    const { saved, record } = await deploy(network(), { placement: split });
    await edited(saved, (services) => { services.push(paper("creative", "Creative", { ports: [25580] }), paper("events", "Events", { ports: [25590], dependsOn: ["creative"] })); });
    const comparison = await service.compareDeployment(record.id);
    assert.deepStrictEqual(comparison.changes.map((change) => [change.id, change.kind]), [["creative:create", "create"], ["events:create", "create"]]);
    const apply = (placement) => service.applyDeploymentChanges({ deploymentId: record.id, selected: ["creative:create"], placement, approvals, reviewKey: comparison.reviewKey });
    await assert.rejects(apply({}), (error) => error.code === "DEPLOYMENT_PLACEMENT_REQUIRED");
    await assert.rejects(apply({ creative: "somewhere-else" }), (error) => error.code === "DEPLOYMENT_PLACEMENT_REQUIRED");
    const outcome = await apply({ creative: "rented" });
    assert.deepStrictEqual([outcome.needsInstall, outcome.deployment.state, log.installs.length], [true, "partial", 3], "nothing is installed yet");
    const plan = await service.planDeployment({ deploymentId: record.id });
    assert.deepStrictEqual(plan.steps.filter((step) => !step.done).map((step) => [step.key, step.nodeId]), [["creative", "rented"]], "the one that wasn't picked isn't planned");
    await service.retryDeployment({ deploymentId: record.id, approvals, reviewKey: plan.reviewKey });
    await service._test.waitForRun(record.id);
    assert.deepStrictEqual(log.installs.slice(3), [["rented", "creative"]]);
    assert.deepStrictEqual((await service.compareDeployment(record.id)).changes.map((change) => change.id), ["events:create"]);
    done();
  });
  await check("C6", "missing, replaced, removed and unreadable are told apart; none of them is acted on by itself", async () => {
    const { nodes, log, done } = fresh();
    const { saved, record } = await deploy(network(), { placement: split });
    const state = async (key) => (await service.compareDeployment(record.id)).services.find((entry) => entry.key === key);
    nodes.rented.instances = [];
    assert.deepStrictEqual([(await state("lobby")).state, (await state("lobby")).changes[0].selected], ["missing", false]);
    nodes.rented.instances = [{ id: "lobby", displayName: "Mine", templateId: "palworld", ports: [25565] }];
    assert.deepStrictEqual([(await state("lobby")).state, (await state("lobby")).changes.length], ["different", 0]);
    nodes.rented.up = false;
    assert.match((await state("lobby")).summary, /couldn't be read/);
    nodes.attic.docker = false;
    assert.deepStrictEqual([(await state("db")).state, (await state("survival")).state], ["unknown", "in-sync"], "Docker being off isn't a missing container");
    nodes.rented.up = true;
    nodes.attic.docker = true;
    await edited(saved, (services) => { services.splice(2, 1); });
    assert.match((await state("survival")).summary, /No longer in the Blueprint\. The server is kept/);
    assert.deepStrictEqual([log.deleted, log.updates, log.installs.length], [[], [], 3]);
    done();
  });
  await check("C7", "a new service can't take the name of one that is already installed", async () => {
    const { log, done } = fresh();
    const { saved, record } = await deploy(network(), { nodeId: "attic" });
    await edited(saved, (services) => { services[0].name = "Old lobby"; services.push(paper("hub", "Lobby", { ports: [25580] })); });
    const comparison = await service.compareDeployment(record.id);
    await assert.rejects(service.applyDeploymentChanges({ deploymentId: record.id, selected: ["hub:create"], approvals, reviewKey: comparison.reviewKey }), (error) => error.code === "DEPLOYMENT_NAME_TAKEN");
    assert.strictEqual(service.getDeployment(record.id).services.length, 3, "nothing was added");
    // The planner refuses it too, should a record ever get there.
    const { buildDeploymentPlan } = require("../src/shared/blueprintPlan");
    const blueprint = model.validateBlueprint({ ...network(), id: "x-network", services: [paper("a", "Old"), paper("b", "Lobby", { ports: [25580] })] }, { catalog }).blueprint;
    const plan = buildDeploymentPlan({ blueprint, catalog, facts: { reachable: true, instances: [{ id: "lobby", ports: [25565] }], docker: { available: true } }, node: { id: "attic", name: "Attic PC" }, deployment: { services: [{ key: "a", instanceId: "lobby", state: "done", createdByDeployment: true }, { key: "b", instanceId: "lobby", state: "pending" }] } });
    assert.deepStrictEqual(plan.findings.filter((entry) => entry.code === "NAME_TAKEN").map((entry) => entry.service), ["b"]);
    assert.strictEqual(log.installs.length, 3);
    done();
  });
  await check("C8", "memory is only changed where Java really uses it", () => {
    const one = (server, memory = "4G") => describeDrift({
      deployment: { services: [{ key: "a", name: "A", instanceId: "a", templateId: "minecraft-paper", state: "done", runtime: "java", nodeId: "n", settings: { memory: "2G" } }], blueprint: { services: [] } },
      blueprint: { services: [{ key: "a", name: "A", templateId: "minecraft-paper", memory }] },
      computers: { n: { name: "N", known: true, instances: [{ id: "a", templateId: "minecraft-paper", ...server }], containers: [], schedules: [] } },
      serviceNodeId: (entry) => entry.nodeId,
    });
    assert.strictEqual(one({ memoryLimit: "2G", args: ["-Xmx2G", "-jar", "x.jar"] }).changes[0].kind, "restart");
    assert.strictEqual(one({ memoryLimit: "2G", args: ["@user_jvm_args.txt"] }).changes[0].kind, "manual");
    assert.match(one({ memoryLimit: "8G", args: ["-Xms6G", "-Xmx8G"] }).changes[0].detail, /starting memory \(-Xms\) above this/);
    assert.deepStrictEqual([one({ args: [] }).state, one({ args: [] }).services[0].unchecked], ["unknown", ["memory"]]);
  });
  await check("C10", "a service that couldn't install is fixed by editing the Blueprint, then retried", async () => {
    const { nodes, log, overrides, done } = fresh();
    const install = overrides.installTemplate;
    overrides.installTemplate = async (payload) => { if (payload.options.id === "lobby") throw Object.assign(new Error("busy"), { code: "DOWNLOAD_FAILED" }); return install(payload); };
    const { saved, record } = await deploy(network(), { placement: split });
    overrides.installTemplate = install;
    nodes.rented.instances.push({ id: "mine", displayName: "Mine", ports: [25565] });
    assert.deepStrictEqual(codes(await service.planDeployment({ deploymentId: record.id }), "block"), ["PORT_IN_USE"]);
    assert.deepStrictEqual((await service.compareDeployment(record.id)).changes, [], "nothing to use while the Blueprint is the same");
    await edited(saved, (services) => { services[0].ports = [25571]; services[0].name = "Main lobby"; });
    const comparison = await service.compareDeployment(record.id);
    assert.deepStrictEqual(comparison.changes.map((change) => [change.id, change.selected]), [["lobby:create", true]]);
    await service.applyDeploymentChanges({ deploymentId: record.id, selected: ["lobby:create"], approvals, reviewKey: comparison.reviewKey });
    const plan = await service.planDeployment({ deploymentId: record.id });
    assert.strictEqual(plan.canDeploy, true, JSON.stringify(codes(plan, "block")));
    await service.retryDeployment({ deploymentId: record.id, approvals, reviewKey: plan.reviewKey });
    await service._test.waitForRun(record.id);
    assert.deepStrictEqual(log.installs.slice(2), [["rented", "main-lobby"]]);
    assert.strictEqual((await service.compareDeployment(record.id)).state, "in-sync");
    done();
  });
  await check("C9", "a server saved as a Blueprint keeps its memory (the Agent calls it memoryLimit)", () => {
    const made = model.serviceFromInstance({ id: "mc", displayName: "Friends", templateId: "minecraft-paper", ports: [25570], memoryLimit: "6G", minecraftVersion: "1.21.4" }, catalog);
    assert.strictEqual(made.memory, "6G");
  });
}

(async () => {
  await placementChecks();
  await revisionChecks();
  await compareChecks();
  const passed = results.filter(Boolean).length;
  console.log(`\nBlueprint fleet smoke: ${passed}/${results.length} passed.`);
  process.exit(passed === results.length ? 0 : 1);
})();
