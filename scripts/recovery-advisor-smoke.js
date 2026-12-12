#!/usr/bin/env node
"use strict";

// Build 220-E: what a problem means and what can be done
// (src/shared/recoveryAdvisor.js, src/services/fleetService.js).
//   A1-A5 connection: only what the evidence proves is called confirmed
//   A6-A7 servers, Docker, storage, unfinished deployments
//   A8    advice never names an action the app doesn't have, and every one it
//         names is handled
//   A9    the fleet service attaches the advice, asks Windows about the Helper
//         only while this PC's own Agent is offline, and puts a deployment
//         under the computer that still has work
//   A10   this PC's own Agent offline: the Helper is read, once a minute

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { pinAgentRoots } = require("../test-helpers/pin-agent-roots");

pinAgentRoots("anx-recovery-");
const configDir = process.env.ANXHUB_CONFIG_DIR;
const { startFakeFleetAgent } = require("./test-helpers/fake-fleet-agent");
const { saveAgentRuntimeConfig } = require("../src/shared/agentRuntimeConfigStore");
const { ACTIONS, adviseConnection, adviseItem } = require("../src/shared/recoveryAdvisor");
const model = require("../src/shared/fleetHealthModel");

let passed = 0;
const pass = (id, text) => { passed += 1; console.log(`PASS ${id} ${text}`); };
const offline = (errorCode, extra = {}) => adviseConnection({ name: "Attic PC", url: "http://192.168.1.20:47131", connection: { status: "offline", errorCode }, ...extra });
const ids = (help) => help.actions.map((action) => action.id);
const text = (help) => JSON.stringify(help);

(async () => {
  // A1: silence proves nothing.
  for (const code of ["AGENT_TIMEOUT", "ETIMEDOUT", "EHOSTUNREACH", "AGENT_UNAVAILABLE", null]) {
    const help = offline(code);
    assert.deepStrictEqual(help.certain, [], `${code} confirms nothing`);
    assert.ok(help.possible.length >= 2 && help.steps.length);
  }
  assert.strictEqual(adviseConnection({ name: "A", connection: { status: "online" } }), null);
  assert.strictEqual(adviseConnection({ name: "A", connection: { status: "connecting" } }), null, "a short interruption gets no advice");
  pass("A1", "a computer that doesn't answer gets possible reasons, none of them confirmed");

  // A2: a refusal proves that something is there.
  const refused = offline("ECONNREFUSED");
  assert.match(refused.certain[0].text, /192\.168\.1\.20 answered, but refused/);
  assert.match(refused.possible.join(" "), /Agent there is stopped/);
  const manual = adviseConnection({ name: "VPS", url: "http://127.0.0.1:47132", connection: { status: "offline", errorCode: "ECONNREFUSED" } });
  assert.match(manual.certain[0].text, /Nothing answers at 127\.0\.0\.1:47132 on this PC, where AnxHost expects VPS/);
  assert.ok(!/VPS is off|Agent there/.test(text(manual)), "this says nothing about the VPS itself");
  pass("A2", "a refused connection is told apart from silence, and a dead local tunnel from a dead computer");

  // A3: AnxHost's own tunnel.
  const tunnel = (state, lastError) => adviseConnection({ name: "VPS", url: "http://127.0.0.1:47132", connection: { status: "offline", errorCode: "ECONNRESET" }, tunnel: { state, lastError } });
  const changed = tunnel("failed", { code: "SSH_HOST_KEY_MISMATCH", message: "The node's SSH host key changed." });
  assert.match(changed.steps[0], /If you don't know why, don't approve it/);
  assert.deepStrictEqual([changed.possible, ids(changed)], [[], ["retry-tunnel", "connection"]]);
  assert.match(tunnel("reconnecting", { code: "SSH_UNREACHABLE", message: "Timed out." }).possible[0], /VPS is off/);
  assert.match(tunnel("connected", null).certain[0].text, /VPS is on and SSH to it works/);
  pass("A3", "a broken tunnel names its reason; an open one proves the computer is on");

  // A4: this PC.
  const here = (helper) => adviseConnection({ name: "This PC", url: "http://127.0.0.1:47131", local: true, connection: { status: "offline", errorCode: "ECONNREFUSED" }, helper });
  assert.match(here({ installed: true, active: false }).certain[0].text, /Helper on this PC isn't running/);
  assert.match(here({ installed: false, active: false }).certain[0].text, /No Agent is running on this PC/);
  assert.deepStrictEqual([here({ installed: true, active: true }).certain, here(null).certain], [[], []], "a Helper that runs, or can't be read, confirms nothing");
  pass("A4", "a stopped Helper is confirmed only when Windows says so");

  // A5: other confirmed connection problems.
  assert.deepStrictEqual(ids(adviseConnection({ name: "A", connection: { status: "offline", manualDisconnect: true } })), ["reconnect"]);
  assert.match(offline("ENOTFOUND", { url: "http://attic.example:47131" }).certain[0].text, /can't find the address attic\.example/);
  assert.match(offline("CERT_HAS_EXPIRED").steps[0], /AnxHost doesn't skip this check/);
  assert.match(adviseItem("KEY_REFUSED", { name: "A" }).steps[0], /changes no key by itself/);
  pass("A5", "disconnected by the user, name lookup, certificate and a refused key");

  // A6: servers.
  const servers = model.readServers([
    { id: "mc", displayName: "Survival", state: "Failed", failureReason: "PORT_IN_USE" },
    { id: "vh", displayName: "Valheim", state: "Failed", failureReason: "PROCESS_EXITED" },
    { id: "x", displayName: "Other", state: "Failed", failureReason: "SOMETHING_NEW" },
  ], new Date().toISOString());
  const failed = adviseItem("SERVERS_FAILED", { servers });
  assert.deepStrictEqual(failed.certain.map((entry) => entry.text), ["Survival: its port is already taken.", "Valheim: it crashed."]);
  assert.match(failed.certain[0].evidence, /own output or its start check/);
  assert.match(failed.possible[0], /wrong setting, a mod/, "why it crashed is only a guess");
  assert.deepStrictEqual(failed.actions.map((action) => [action.label, action.instanceId]), [["Open Survival", "mc"], ["Open Valheim", "vh"], ["Open Other", "x"]]);
  const onlyPort = adviseItem("SERVERS_FAILED", { servers: { failed: [servers.failed[0]] } });
  assert.deepStrictEqual([onlyPort.possible, onlyPort.actions[0].label], [[], "Open server"]);
  pass("A6", "a failure the server named is confirmed; a crash without a reason isn't explained away");

  // A7: Docker that stopped, as opposed to Docker that was never used.
  const now = Date.now();
  const at = new Date(now - 120000).toISOString();
  const describe = (over) => model.describeComputer({ nodeId: "a", name: "A", connection: { status: "online", lastSeen: at }, resources: model.readResources({ cpu: {}, memory: {}, disk: { total: 100, free: 60, percent: 40 } }, new Date(now).toISOString()), ...over }, { now });
  assert.deepStrictEqual(describe({ dockerState: "not-running" }).issues, []);
  const stopped = describe({ dockerState: "not-running", dockerHad: { total: 2, readAt: at } });
  assert.deepStrictEqual([stopped.issues[0].code, stopped.issues[0].detail], ["DOCKER_STOPPED", "2 containers were there 2 min ago. None of them can run until Docker does."]);
  assert.match(adviseItem("DOCKER_STOPPED").steps[1], /AnxHost doesn't start Docker for you/);
  assert.match(adviseItem("DISK_PRESSURE", { resources: { diskPercent: 97 } }).certain[0].evidence, /97% used/);
  pass("A7", "stopped Docker is a problem only where containers were");

  // A8: every action named exists in the window.
  const app = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  const handler = app.slice(app.indexOf("async function handleFleetHelpAction"), app.indexOf("fleetRows?.addEventListener"));
  for (const id of Object.keys(ACTIONS)) assert.ok(handler.includes(`"${id}"`), `${id} is handled`);
  for (const name of [...handler.matchAll(/\b(?:await )?([a-z][A-Za-z]+)\(/g)].map((match) => match[1])) {
    if (["if", "catch", "click", "assign", "querySelector", "reconnectTunnel"].includes(name)) continue;
    assert.ok(new RegExp(`function ${name}\\(`).test(app) || name.startsWith("showDeployments"), `${name} exists in app.js`);
  }
  const all = [refused, manual, changed, failed, stopped, ...["KEY_REFUSED", "AGENT_INCOMPATIBLE", "PARTLY_ANSWERING", "SERVERS_UNREADABLE", "DISK_PRESSURE", "MEMORY_HIGH", "CPU_HIGH", "DOCKER_STOPPED", "CONTAINERS_UNHEALTHY", "CONTAINERS_RESTARTING", "AGENT_UPDATE"].map((code) => adviseItem(code, {}))];
  for (const help of all) for (const action of help.actions || []) assert.ok(ACTIONS[action.id] && action.label, JSON.stringify(action));
  assert.strictEqual(adviseItem("REBOOT_REQUIRED"), null, "nothing to add is nothing shown");
  pass("A8", "every button named here exists and is handled");

  // A9: the fleet service.
  const nodeService = require("../src/services/nodeService");
  const agentControl = require("../src/services/agentControlService");
  const fleetService = require("../src/services/fleetService");
  const blueprintService = require("../src/services/blueprintService");
  blueprintService.configureBlueprintService({ configDir });
  let helperReads = 0;
  agentControl.getHelperState = async () => { helperReads += 1; return { installed: true, active: false }; };
  // Registered while it answers, then it goes away. It had containers.
  const agent = await startFakeFleetAgent({ deviceId: "away", docker: { installed: true, daemonRunning: true, containers: [{ id: "c1", name: "web", state: "running", status: "Up 1 hour" }] } });
  const away = (await nodeService.saveNode({ displayName: "Away", agentUrl: agent.url, agentToken: agent.token })).node;
  const read = async () => (await fleetService.getFleetSummary()).health.computers.find((entry) => entry.nodeId === away.id);
  const up = await read();
  assert.deepStrictEqual([up.state, up.help, up.issues.length], ["healthy", null, 0]);
  await agent.stop();
  fs.writeFileSync(path.join(configDir, "blueprint-deployments.json"), JSON.stringify({ schemaVersion: 1, deployments: [
    { id: "dep-1", blueprintId: "x", blueprintName: "Stack", nodeId: "multiple", state: "interrupted", createdAt: at, services: [{ key: "a", name: "Web", nodeId: away.id, state: "failed", error: { message: "Download failed" } }, { key: "b", name: "Db", nodeId: "other", state: "done" }], blueprint: { id: "x", services: [] } },
    { id: "dep-2", blueprintId: "x", blueprintName: "Fine", nodeId: away.id, state: "succeeded", createdAt: at, services: [{ key: "a", name: "Web", nodeId: away.id, state: "done" }], blueprint: { id: "x", services: [] } },
  ] }));
  for (let round = 0; round < 5; round += 1) await read();
  const computer = await read();
  assert.strictEqual(computer.state, "offline");
  assert.match(computer.help.certain[0].text, /Nothing answers at 127\.0\.0\.1:\d+ on this PC, where AnxHost expects Away/);
  assert.strictEqual(helperReads, 0, "Windows isn't asked about the Helper for another computer");
  const unfinished = computer.maintenance.filter((item) => item.code === "DEPLOYMENT_UNFINISHED");
  assert.deepStrictEqual(unfinished.map((item) => item.title), ['"Stack" isn\'t fully installed']);
  assert.deepStrictEqual(unfinished[0].help.certain.map((entry) => entry.text), ["AnxHost was closed while this was being installed.", "Web didn't install."]);
  pass("A9", "the fleet service attaches the advice to the right computer");

  // A10: the same, when the Agent that stopped is this PC's own.
  saveAgentRuntimeConfig(path.join(configDir, "agent-runtime.json"), { port: Number(new URL(agent.url).port) });
  const nodesPath = nodeService.getNodesPath();
  const saved = JSON.parse(fs.readFileSync(nodesPath, "utf8"));
  saved.nodes.find((node) => node.id === away.id).localAgent = true;
  fs.writeFileSync(nodesPath, JSON.stringify(saved));
  const summary = await fleetService.getFleetSummary();
  const local = summary.health.computers.find((entry) => /Helper on this PC isn't running/.test(entry.help?.certain[0]?.text || ""));
  assert.ok(local, JSON.stringify(summary.health.computers.map((entry) => [entry.name, entry.state, entry.help?.certain])));
  await fleetService.getFleetSummary();
  assert.strictEqual(helperReads, 1, "Windows is asked once a minute at most");
  pass("A10", "a stopped Helper is named on this PC's own row");

  console.log(`recovery-advisor-smoke passed (${passed} checks)`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
