#!/usr/bin/env node
"use strict";

// Build 220 (Operation Fleet) in the REAL Electron app, with the real test
// Agent of scripts/test-helpers/anxhost-real-app.js ("QA Computer") and HTTP
// stand-ins for computers in states a test PC can't be put in.
//   H1 Fleet health: every computer is listed with its own state and figures;
//      a full disk, a failed server, a pending restart and an older Agent are
//      named; what isn't reported says so
//   H2 a computer that stops answering keeps its last figures, marked as last
//      known, and comes back by itself
//   H3 a background check doesn't rebuild rows whose content is the same
//   H4 Home names a failed server on a computer that isn't selected
//   H5 the panel fits at 1280 and 760 px; no text is cut off
//   R1 "What can I do?": what is confirmed, what is possible and the steps;
//      a button opens the failed server on its own computer
//   R2 an explanation stays open, with focus, when a check draws the row again
//   R3 a computer that stops answering gets reasons; nothing is confirmed that
//      isn't known
//   P1 Blueprints: a computer per service; nothing is preselected; the review
//      and the result name the computer of each service; each install went to
//      the computer chosen for it
//   P2 comparing finds what changed in the Blueprint and on the servers, shows
//      a server's own change without choosing it, and changes nothing
//   P3 applying changes only what was chosen; a new service goes through the
//      normal review on the chosen computer
//   P4 the wizard and the comparison fit at 1280 and 900 px
// Set BUILD220_QA_SHOTS=<dir> to keep screenshots.
// Usage: node scripts/build220-ui-qa.js

const fs = require("fs");
const path = require("path");
const { evaluateMain, launchRealApp, waitFor } = require("./test-helpers/anxhost-real-app");
const { GB, defaultStats, startFakeFleetAgent } = require("./test-helpers/fake-fleet-agent");
const { signInQaOwner } = require("./test-helpers/qa-owner");

const shotsDir = process.env.BUILD220_QA_SHOTS || "";
const failures = [];
let passed = 0;
function check(id, ok, label) {
  if (ok) passed += 1;
  else failures.push(`${id} ${label}`);
  console.log(`${ok ? "PASS" : "FAIL"} ${id} ${label}`);
}

async function shot(page, name) {
  if (!shotsDir) return;
  fs.mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: path.join(shotsDir, `${name}.png`) });
}

const readRow = (page, nodeId) => page.evaluate((id) => {
  const row = document.querySelector(`[data-fleet-node-id="${id}"]`);
  if (!row) return null;
  const facts = Object.fromEntries([...row.querySelectorAll("dl > div")].map((cell) => [cell.querySelector("dt").textContent, { value: cell.querySelector("dd").textContent, note: cell.querySelector("small")?.textContent || "" }]));
  return {
    name: row.querySelector("h3").textContent,
    state: row.dataset.fleetState,
    badge: row.querySelector(".fleet-health__state").textContent,
    headline: row.querySelector(".fleet-health__headline").textContent,
    lastKnown: row.querySelector(".fleet-health__last-known")?.textContent || "",
    facts,
    items: [...row.querySelectorAll("[data-fleet-item]")].map((item) => `${item.dataset.fleetItem}: ${item.innerText.replace(/\n+/g, " | ")}`),
  };
}, nodeId);

async function checkNow(page) {
  await page.waitForFunction(() => !document.querySelector('[data-fleet-action="refresh"]').disabled, null, { timeout: 30000 });
  const before = await page.evaluate(() => fleetState?.checkedAt || "");
  await page.click('[data-fleet-action="refresh"]');
  await page.waitForFunction((previous) => (fleetState?.checkedAt || "") > previous, before, { timeout: 30000 });
}

async function main() {
  const attic = await startFakeFleetAgent({
    deviceId: "attic",
    build: "2.0-build218",
    stats: { ...defaultStats(), disk: { mount: "/", total: 100 * GB, free: 3 * GB, percent: 97 }, rebootRequired: { supported: true, required: true, packages: ["linux-image-amd64"] } },
    instances: [{ id: "valheim", displayName: "Valheim", state: "Failed", processState: "Failed", healthState: "crashed", processRunning: false, failureReason: "PROCESS_EXITED" }],
    docker: { installed: true, daemonRunning: true, containers: [{ id: "aaaaaaaaaaaa", name: "web", state: "running", status: "Up 2 hours (healthy)" }, { id: "bbbbbbbbbbbb", name: "old", state: "exited", status: "Exited (0) 2 days ago" }] },
  });
  const rented = await startFakeFleetAgent({ deviceId: "rented", build: null, stats: { ...defaultStats(), rebootRequired: undefined }, instances: [{ id: "mc", displayName: "Survival", state: "Running", processState: "Running", healthState: "healthy", processRunning: true }] });
  const qa = await launchRealApp({ prefix: "anx-220-", extraNodes: [{ id: "attic", name: "Attic PC", url: attic.url, token: attic.token }, { id: "rented", name: "Rented server", url: rented.url, token: rented.token }] });
  const { page, app } = qa;
  try {
    await qa.setViewport(1280, 800);
    await signInQaOwner(page);
    await page.evaluate(() => window.showPage("nodes"));
    await waitFor(page, () => ["qa", "attic", "rented"].every((id) => document.querySelector(`[data-fleet-node-id="${id}"]`)), null, "the fleet rows");
    await checkNow(page);

    // ---------------------------------------------------------------- H1
    const atticRow = await readRow(page, "attic");
    const rentedRow = await readRow(page, "rented");
    const qaRow = await readRow(page, "qa");
    console.log(JSON.stringify(atticRow, null, 1));
    check("H1", atticRow.name === "Attic PC" && atticRow.state === "critical" && atticRow.badge === "Problem" && /^The disk is almost full, and 1 other problem\.$/.test(atticRow.headline), `the computer with a full disk says so (${atticRow.headline})`);
    check("H1", /^97% · 3\.0 GB free$/.test(atticRow.facts.Storage.value) && atticRow.facts["Game servers"].value === "0 of 1 running" && atticRow.facts.Docker.value === "1 of 2 containers running" && atticRow.facts.Agent.value === "Build 218", "its storage, servers, containers and Agent build are its own");
    check("H1", ["DISK_PRESSURE", "SERVERS_FAILED", "REBOOT_REQUIRED", "AGENT_UPDATE"].every((code) => atticRow.items.some((item) => item.startsWith(`${code}:`))) && atticRow.items.length === 4, `problems and things to plan are listed once each (${atticRow.items.length})`);
    check("H1", rentedRow.state === "healthy" && rentedRow.items.length === 0 && rentedRow.facts.Agent.value === "Not reported" && rentedRow.facts.Docker.value === "Not installed" && rentedRow.facts["Game servers"].value === "1 of 1 running", `an older Agent that reports less is healthy and says what it doesn't report (${rentedRow.headline})`);
    check("H1", qaRow && qaRow.state !== "offline" && /%/.test(qaRow.facts.Storage.value), `the real test Agent is read too (${qaRow?.facts.Storage.value}, ${qaRow?.facts.Docker.value})`);
    const header = await page.evaluate(() => ({ pill: document.querySelector("[data-fleet-status]").textContent, message: document.querySelector("[data-fleet-message]").textContent }));
    check("H1", header.pill === "Problem" && /^4 computers: 1 offline, 1 with a problem\. Checked /.test(header.message), `the heading sums it up (${header.pill}: ${header.message})`);
    await page.evaluate(() => document.querySelector("[data-fleet-panel]").scrollIntoView());
    await shot(page, "h1-fleet-1280");

    // ---------------------------------------------------------------- H3
    await page.evaluate(() => { window.__row = document.querySelector('[data-fleet-node-id="rented"]'); });
    await checkNow(page);
    const kept = await page.evaluate(() => window.__row === document.querySelector('[data-fleet-node-id="rented"]'));
    check("H3", kept, "a check that changes nothing keeps the row as it is");

    // ---------------------------------------------------------------- H4
    await page.evaluate(() => window.showPage("dashboard"));
    await waitFor(page, () => /Attic PC: Valheim has failed/.test(document.querySelector('[data-page="dashboard"]')?.innerText || ""), null, "the failed server on Home");
    const home = await page.evaluate(() => (document.querySelector('[data-page="dashboard"]').innerText.match(/Valheim has failed/g) || []).length);
    check("H4", home === 1, `Home names the failed server on the other computer once (${home})`);
    await page.evaluate(() => window.showPage("nodes"));

    // ---------------------------------------------------------------- H2
    await rented.stop();
    let offlineRow = null;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await checkNow(page);
      offlineRow = await readRow(page, "rented");
      if (offlineRow.state === "offline") break;
      await page.waitForTimeout(4000);
    }
    console.log(JSON.stringify(offlineRow, null, 1));
    check("H2", offlineRow.state === "offline" && /^Not answering\. Last contact /.test(offlineRow.headline) && /may have changed/.test(offlineRow.lastKnown), `a computer that stops answering is offline (${offlineRow.headline})`);
    check("H2", offlineRow.facts["Game servers"].value === "1 of 1 running" && /^Last known, /.test(offlineRow.facts["Game servers"].note) && /^Last known, /.test(offlineRow.facts.Storage.note), "its last figures stay, each marked as last known");
    check("H2", (await readRow(page, "attic")).facts.Storage.note === "", "the other computers' figures aren't marked");
    await shot(page, "h2-offline");
    const silent = page.locator('[data-fleet-node-id="rented"] [data-fleet-help="CONNECTION"]');
    await silent.locator("summary").click();
    const why = await silent.innerText();
    check("R3", /Nothing answers at 127\.0\.0\.1:\d+ on this PC, where AnxHost expects Rented server\./.test(why) && /Possible reasons/.test(why) && !/Rented server is off/.test(why), `an offline computer: ${why.replace(/\s+/g, " ").slice(0, 160)}`);
    await shot(page, "r3-offline");
    await silent.locator("summary").click();
    await rented.start();
    await checkNow(page);
    const back = await readRow(page, "rented");
    check("H2", back.state === "healthy" && back.lastKnown === "" && back.facts.Storage.note === "", `it recovers by itself (${back.badge})`);

    // ---------------------------------------------------------------- R1-R2
    const help = (nodeId, code) => page.locator(`[data-fleet-node-id="${nodeId}"] [data-fleet-help="${code}"]`);
    attic.state.instances = [{ id: "valheim", displayName: "Valheim", state: "Failed", processState: "Failed", healthState: "crashed", processRunning: false, failureReason: "PORT_IN_USE" }];
    await checkNow(page);
    const failedHelp = help("attic", "SERVERS_FAILED");
    const closedFirst = await failedHelp.evaluate((node) => !node.open);
    await failedHelp.locator("summary").click();
    const said = await failedHelp.innerText();
    check("R1", closedFirst && /Confirmed\s+Valheim: its port is already taken\.\s+How AnxHost knows: Read from the server's own output or its start check\./.test(said) && /What you can do\s+Stop the other program/.test(said) && !/Possible/.test(said), `a failed server: ${said.replace(/\s+/g, " ").slice(0, 140)}`);
    await shot(page, "r1-help");
    await failedHelp.locator("summary").focus();
    attic.state.stats = { ...attic.state.stats, disk: { mount: "/", total: 100 * GB, free: 2 * GB, percent: 98 } };
    await checkNow(page);
    await failedHelp.locator("summary").focus();
    attic.state.stats = { ...attic.state.stats, disk: { mount: "/", total: 100 * GB, free: 1 * GB, percent: 99 } };
    await page.evaluate(() => refreshFleetSummary());
    const redrawn = await page.evaluate(() => {
      const row = document.querySelector('[data-fleet-node-id="attic"]');
      const details = row.querySelector('[data-fleet-help="SERVERS_FAILED"]');
      return { storage: row.textContent.includes("99%"), open: details.open, focused: document.activeElement === details.querySelector("summary") };
    });
    check("R2", redrawn.storage && redrawn.open && redrawn.focused, `after the row was drawn again: ${JSON.stringify(redrawn)}`);
    await failedHelp.locator('[data-fleet-help-action="server"]').click();
    const opened = await waitFor(page, () => getSelectedNodeId() === "attic" && window.getActivePageName() === "instances" && selectedInstanceId === "valheim", null, "the failed server", 60).then(() => true, () => false);
    check("R1", opened, "its button opens that server on its own computer");
    await page.evaluate(async () => { await selectNode("qa"); window.showPage("nodes"); });

    // ---------------------------------------------------------------- H5
    for (const width of [1280, 760]) {
      await qa.setViewport(width, 800);
      await page.waitForTimeout(300);
      const layout = await page.evaluate(() => {
        const panel = document.querySelector("[data-fleet-panel]");
        const box = panel.getBoundingClientRect();
        const cut = [...panel.querySelectorAll("h3, dt, dd, small, p, li strong, li span, button")].filter((item) => {
          const own = item.getBoundingClientRect();
          return own.width > 0 && (own.right > box.right + 1 || item.scrollWidth > item.clientWidth + 1 && getComputedStyle(item).overflow !== "visible");
        });
        return { cut: cut.map((item) => item.textContent.slice(0, 40)), fits: box.right <= window.innerWidth + 1 };
      });
      check("H5", layout.fits && layout.cut.length === 0, `at ${width} px nothing is cut off (${layout.cut.join(", ") || "none"})`);
      await page.evaluate(() => document.querySelector("[data-fleet-panel]").scrollIntoView());
      await shot(page, `h5-${width}`);
    }

    // ---------------------------------------------------------------- U1-U3
    // Only the SSH profile lookup is a stand-in: no update is started.
    await evaluateMain(app, () => {
      const ssh = process.mainModule.require("./src/services/remoteAgentUpdateService").getDefaultSshService();
      ssh.getProfileForNode = (nodeId) => (["attic", "rented"].includes(nodeId) ? { id: "qa", displayName: "QA key", authType: "privateKey" } : null);
    });
    attic.state.instances = [
      { id: "valheim", displayName: "Valheim", type: "custom-command", state: "Running", processState: "Running", processRunning: true },
      { id: "site", displayName: "Website", type: "systemd-service", state: "Running", processState: "Running", processRunning: true },
    ];
    rented.state.build = "2.0-build217";
    rented.state.instances = [];
    await qa.setViewport(1280, 800);
    await checkNow(page);
    const hub = await page.evaluate(async () => {
      await refreshUpdateHubDetails();
      const rows = [...document.querySelectorAll("[data-update-hub-agents] > li")].map((item) => [item.querySelector("strong").textContent, item.textContent]);
      return { rows: Object.fromEntries(rows), summary: document.querySelector("[data-update-hub-agents-summary]").textContent };
    });
    check("U1", /stop servers first/.test(hub.rows["Attic PC"]) && /Stop Valheim first\./.test(hub.rows["Attic PC"]) && /Website and Docker containers keep running/.test(hub.rows["Attic PC"]), `a computer with a running server says which one to stop (${hub.rows["Attic PC"]})`);
    check("U1", /Update available/.test(hub.rows["Rented server"]) && /puts the previous one back/.test(hub.rows["Rented server"]) && !/first\./.test(hub.rows["Rented server"]), `a ready computer says what happens if it fails (${hub.rows["Rented server"]})`);
    check("U1", /1 can be updated from here, one at a time\. 1 waits until running servers are stopped\./.test(hub.summary), hub.summary);

    const pending = page.evaluate(() => confirmUpdateAllAgents());
    const updateDialog = '.app-modal[aria-label="Update the Agent on Rented server?"]';
    await page.waitForSelector(updateDialog, { timeout: 15000 });
    const modal = await page.evaluate((selector) => {
      const dialog = document.querySelector(selector);
      const rows = Object.fromEntries([...dialog.querySelectorAll("dt")].map((dt) => [dt.textContent, dt.nextElementSibling.textContent]));
      return { title: dialog.querySelector("h2").textContent, rows };
    }, updateDialog);
    check("U2", modal.title === "Update the Agent on Rented server?" && /^Build 217 → Build \d+$/.test(modal.rows["1. Rented server"]) && /Stop Valheim first/.test(modal.rows["Not now: Attic PC"]), `Update all names the order and what waits (${JSON.stringify(modal)})`);
    await shot(page, "u2-update-all");
    await page.click(`${updateDialog} .app-modal__close`);
    check("U2", !(await pending), "cancelling it updates nothing");

    rented.state.routes["/api/v1/instances"] = (request, send) => send(500, { error: { code: "LIST_FAILED", message: "List failed." } });
    const none = await page.evaluate(async () => ({ answer: await confirmUpdateAllAgents(), message: agentControlMessage.textContent, open: Boolean(document.querySelector('.app-modal[aria-label^="Update the Agent"]')) }));
    check("U3", !none.answer && !none.open && !/QA Computer/.test(none.message) && /No Agent can be updated now\./.test(none.message) && /Rented server: AnxHost couldn't read this computer's servers/.test(none.message), `a server list that can't be read is not taken as empty (${none.message})`);

    // ---------------------------------------------------------------- P1-P4
    delete rented.state.routes["/api/v1/instances"];
    await qa.setViewport(1280, 800);
    const servicePath = path.resolve(__dirname, "..", "src", "services", "blueprintService.js");
    // Only the calls that reach a computer are replaced.
    const blueprintId = await evaluateMain(app, async (_electron, target) => {
      const blueprints = process.mainModule.require(target);
      const computer = (name) => ({ name, instances: [], containers: [], schedules: [] });
      const fake = global.__fleetQa = { attic: computer("Attic PC"), rented: computer("Rented server"), installs: [], updates: [] };
      blueprints.configureBlueprintService({ overrides: {
        getExecutionTarget: (nodeId) => ({ type: "agent", nodeId, config: { nodeId } }),
        getAgentHealth: async () => ({ mode: "read-write", identity: { platform: "linux", architecture: "x64", agentArtifactVersion: "2.1-build220" } }),
        getAgentSystem: async () => ({ cpu: { cores: 8 }, memory: { total: 32 * 1024 ** 3, available: 24 * 1024 ** 3 }, disk: { free: 200 * 1024 ** 3 } }),
        listInstances: async ({ nodeId }) => ({ instances: structuredClone(fake[nodeId].instances) }),
        getDockerSnapshot: async ({ nodeId }) => ({ capabilities: { running: true }, containers: structuredClone(fake[nodeId].containers) }),
        getInstallPlanPreview: async () => ({ dependencies: { checked: true, ok: true, dependencies: [] } }),
        installTemplate: async ({ nodeId, templateId, options }) => {
          fake.installs.push([nodeId, options.id]);
          if (templateId !== "minecraft-paper") {
            fake[nodeId].containers.push({ name: options.id, state: "running", ports: (options.ports || []).map((port) => ({ hostPort: port })) });
            return { container: { name: options.id } };
          }
          const memory = options.memory || "2G";
          fake[nodeId].instances.push({ id: options.id, displayName: options.name, templateId, state: "Stopped", ports: options.ports, memoryLimit: memory, args: [`-Xmx${memory}`, "-jar", "server.jar"], minecraftVersion: "1.21.4" });
          return { instance: { id: options.id } };
        },
        saveBackupSchedule: async ({ nodeId, ...schedule }) => { fake[nodeId].schedules = [{ keepLast: 10, maxAgeDays: 30, ...schedule }]; },
        listBackupSchedules: async ({ nodeId }) => ({ schedules: structuredClone(fake[nodeId].schedules) }),
        updateInstance: async (id, { expectedConfig, ...changes }, { nodeId }) => { void expectedConfig; fake.updates.push([nodeId, id, changes.memoryLimit]); Object.assign(fake[nodeId].instances.find((entry) => entry.id === id), changes); },
      } });
      const saved = await blueprints.saveBlueprint({ format: "anxhost.blueprint", formatVersion: 1, version: "1.0.0", name: "Two homes", services: [
        { key: "db", name: "Database", templateId: "postgresql", ports: [5432] },
        { key: "lobby", name: "Lobby", templateId: "minecraft-paper", ports: [25565], memory: "2G", dependsOn: ["db"] },
        { key: "survival", name: "Survival", templateId: "minecraft-paper", ports: [25566], memory: "2G", backup: { enabled: true, type: "world", intervalHours: 6, keepLast: 5 } },
      ] });
      return saved.id;
    }, servicePath);
    const fleetFake = () => evaluateMain(app, () => structuredClone(global.__fleetQa));
    const wizard = page.locator('[data-testid="blueprints-deploy-wizard"]');
    const compareDialog = page.locator('[data-testid="blueprints-compare"]');
    const next = () => wizard.locator('[data-blueprint-action="wizard-next"]').click();
    const approveWizard = async () => {
      await next();
      const licence = wizard.locator('label:has-text("Minecraft End User License Agreement") input');
      // Ticked for the stand-in installer only; nothing is downloaded.
      if (await licence.isVisible().catch(() => false)) await licence.check();
      await next();
      const text = await wizard.locator(".blueprint-wizard__impact").innerText();
      await wizard.locator("[data-blueprint-acknowledge]").check();
      await wizard.locator('[data-blueprint-action="deploy-confirm"]').click();
      await wizard.waitFor({ state: "detached", timeout: 15000 });
      return text;
    };
    const card = page.locator('[data-testid="blueprints-deployment"]').filter({ hasText: "Two homes" });
    const cardState = (label) => waitFor(page, (wanted) => [...document.querySelectorAll('[data-testid="blueprints-deployment"]')].some((entry) => entry.textContent.includes("Two homes") && entry.querySelector(".blueprint-card__header .ahx-status").textContent === wanted), label, `deployment ${label}`);
    const layout = async (selector, width) => {
      await qa.setViewport(width, 720);
      await page.waitForTimeout(250);
      return page.evaluate((target) => {
        const dialog = document.querySelector(target);
        const box = dialog.getBoundingClientRect();
        return [...dialog.querySelectorAll("button, select, input, strong, span, p, dd, legend")].filter((item) => {
          const own = item.getBoundingClientRect();
          return own.width > 0 && (own.right > box.right + 1 || own.left < box.left - 1);
        }).map((item) => item.textContent.trim().slice(0, 40) || item.tagName).concat(box.right > innerWidth + 1 || box.bottom > innerHeight + 1 ? ["the dialog itself"] : []);
      }, selector);
    };

    await page.evaluate(() => window.showPage("blueprints"));
    await page.locator(`[data-testid="blueprints-card"][data-blueprint-id="${blueprintId}"] [data-blueprint-action="deploy"]`).click();
    await wizard.waitFor({ state: "visible", timeout: 10000 });
    const hiddenFirst = await wizard.locator("[data-blueprint-placement]").first().isVisible();
    await wizard.locator('input[value="each-service"]').check();
    const placements = await wizard.locator("[data-blueprint-placement]").evaluateAll((selects) => selects.map((select) => [select.dataset.blueprintPlacement, select.value, [...select.options].map((option) => option.textContent).join("|")]));
    await wizard.locator('[data-blueprint-placement="db"]').selectOption("attic");
    await wizard.locator('[data-blueprint-placement="lobby"]').selectOption("rented");
    await next();
    const held = await page.evaluate(() => document.activeElement?.dataset.blueprintPlacement || "");
    check("P1", !hiddenFirst && placements.length === 3 && placements.every(([, value, options]) => value === "" && /Attic PC\|Rented server/.test(options) && !/Windows Desktop|This PC/.test(options)) && held === "survival", `each service asks for a computer and none is suggested; one without (${held}) holds the review`);
    for (const width of [900, 1280]) {
      const cut = await layout('[data-testid="blueprints-deploy-wizard"]', width);
      check("P4", !cut.length, `choosing computers fits at ${width} px (${cut.join(", ") || "nothing cut off"})`);
    }
    await shot(page, "p1-placement");
    await wizard.locator('[data-blueprint-placement="survival"]').selectOption("attic");
    await next();
    await waitFor(page, () => Boolean(document.querySelector(".blueprint-wizard__plan-steps")), null, "the review");
    const review = await page.evaluate(() => ({
      computers: [...document.querySelectorAll(".blueprint-wizard__computer-facts")].map((list) => [list.dataset.blueprintComputer, list.innerText.replace(/\s+/g, " ")]),
      steps: [...document.querySelectorAll(".blueprint-wizard__plan-steps > li > strong")].map((item) => item.textContent),
      crossing: document.querySelector('[data-finding-code="CROSS_COMPUTER_DEPENDENCY"]')?.innerText || "",
    }));
    check("P1", review.computers.length === 2 && /Attic PC Runs Database, Survival/i.test(review.computers.map(([, text]) => text).join(" ")) && /Rented server Runs Lobby/i.test(review.computers.map(([, text]) => text).join(" ")), `the review shows both computers (${review.computers.map(([, text]) => text.slice(0, 60)).join(" / ")})`);
    check("P1", review.steps.join(", ") === "Database on Attic PC, Lobby on Rented server, Survival on Attic PC" && /doesn't connect them/.test(review.crossing), `in order: ${review.steps.join(", ")}; ${review.crossing.split("\n")[0]}`);
    for (const width of [900, 1280]) {
      const cut = await layout('[data-testid="blueprints-deploy-wizard"]', width);
      check("P4", !cut.length, `the review fits at ${width} px (${cut.join(", ") || "nothing cut off"})`);
    }
    await shot(page, "p1-review");
    const impact = await approveWizard();
    await cardState("Deployed");
    const cardText = await card.innerText();
    const installs = (await fleetFake()).installs;
    check("P1", JSON.stringify(installs) === '[["attic","database"],["rented","lobby"],["attic","survival"]]' && /Database \(Attic PC\) → Lobby \(Rented server\)/.test(impact) && /on Rented server · server "lobby"/.test(cardText), `installed on ${installs.map(([node, id]) => `${node}: ${id}`).join(", ")}`);

    // Someone changes Survival's memory; the Blueprint gets more memory for
    // Lobby, another backup interval, another port and a new service.
    await evaluateMain(app, async (_electron, [target, id]) => {
      const survival = global.__fleetQa.attic.instances[0];
      Object.assign(survival, { memoryLimit: "6G", args: ["-Xmx6G", "-jar", "server.jar"] });
      const blueprints = process.mainModule.require(target);
      const { requirements, ...document } = blueprints.getBlueprint(id);
      void requirements;
      document.services.find((service) => service.key === "lobby").memory = "4G";
      document.services.find((service) => service.key === "lobby").ports = [25570];
      document.services.find((service) => service.key === "survival").backup.intervalHours = 12;
      document.services.push({ key: "creative", name: "Creative", templateId: "minecraft-paper", ports: [25580], memory: "2G" });
      await blueprints.saveBlueprint(document);
    }, [servicePath, blueprintId]);
    await page.evaluate(() => window.AnxBlueprintsPage.refresh());
    await waitFor(page, () => Boolean(document.querySelector(".blueprint-deployment__changed")), null, "the changed note");
    const beforeCompare = JSON.stringify(await fleetFake());
    await card.locator('[data-blueprint-action="compare"]').click();
    await waitFor(page, () => Boolean(document.querySelector("[data-compare-change]")), null, "the comparison");
    const compared = await page.evaluate(() => ({
      text: document.querySelector('[data-testid="blueprints-compare"]').innerText,
      rows: Object.fromEntries([...document.querySelectorAll("[data-compare-change]")].map((row) => [row.dataset.compareChange, { text: row.innerText, box: row.querySelector("input")?.checked ?? null }])),
    }));
    check("P2", /^5 differences found\. Nothing has been changed\.$/m.test(compared.text) && /Deployed from revision 1\. The Blueprint is now at revision 2\./.test(compared.text), "the heading counts the differences and names both revisions");
    check("P2", compared.rows["lobby:memory"].box === true && /2 GB → 4 GB/.test(compared.rows["lobby:memory"].text) && compared.rows["lobby:ports"].box === null && /You change this yourself/.test(compared.rows["lobby:ports"].text) && compared.rows["survival:backup"].box === true && compared.rows["creative:create"].box === true, "what AnxHost can apply is ticked; a port is only explained");
    check("P2", compared.rows["survival:memory"].box === false && /changed on the server/.test(compared.rows["survival:memory"].text), "memory somebody set on the server is shown and not ticked");
    check("P2", JSON.stringify(await fleetFake()) === beforeCompare, "comparing changed nothing");
    for (const width of [900, 1280]) {
      const cut = await layout('[data-testid="blueprints-compare"]', width);
      check("P4", !cut.length, `the comparison fits at ${width} px (${cut.join(", ") || "nothing cut off"})`);
    }
    await shot(page, "p2-compare");
    await compareDialog.locator('[data-compare-change="survival:backup"] input').uncheck();
    const compareNext = compareDialog.locator('[data-blueprint-action="compare-next"]');
    await compareNext.click();
    const heldCompare = await page.evaluate(() => document.activeElement?.dataset.comparePlacement || "");
    await compareDialog.locator('[data-compare-placement="creative"]').selectOption("rented");
    await compareNext.click();
    const applyButton = compareDialog.locator('[data-blueprint-action="compare-apply"]');
    const disabledFirst = await applyButton.isDisabled();
    const approval = await compareDialog.innerText();
    await shot(page, "p3-approve");
    check("P3", heldCompare === "creative" && disabledFirst && /Lobby on Rented server: Memory, 2 GB → 4 GB/.test(approval) && /Creative on Rented server/.test(approval) && /3 other differences/.test(approval) && !/Survival on/.test(approval), "the review lists exactly what was chosen, and Apply waits for the tick");
    await compareDialog.locator("[data-blueprint-acknowledge]").check();
    await applyButton.click();
    await wizard.waitFor({ state: "visible", timeout: 15000 });
    await waitFor(page, () => Boolean(document.querySelector(".blueprint-wizard__plan-steps")), null, "the install review");
    const midway = await fleetFake();
    const installReview = await wizard.innerText();
    check("P3", JSON.stringify(midway.updates) === '[["rented","lobby","4G"]]' && midway.attic.instances[0].memoryLimit === "6G" && midway.attic.schedules[0].intervalHours === 6 && midway.installs.length === 3, "only Lobby's memory was changed; nothing is installed yet");
    check("P3", /Creative on Rented server/.test(installReview) && /wasn't checked/.test(installReview), "the new service opens the normal review; the finished computer isn't asked");
    await shot(page, "p3-install-review");
    await approveWizard();
    await cardState("Deployed");
    const finished = await fleetFake();
    check("P3", JSON.stringify(finished.installs.slice(3)) === '[["rented","creative"]]', `then ${finished.installs.slice(3).map(([node, id]) => `${node}: ${id}`).join(", ")} is installed`);
    await evaluateMain(app, (_electron, target) => process.mainModule.require(target).configureBlueprintService(), servicePath);

    const errors = qa.rendererErrors.filter((message) => !/ResizeObserver/.test(message));
    check("--", errors.length === 0, `no renderer errors (${errors.slice(0, 2).join("; ") || "none"})`);
    void app;
    void evaluateMain;
  } finally {
    await qa.close();
    await attic.stop().catch(() => {});
    await rented.stop().catch(() => {});
  }
  console.log(failures.length ? `build220-ui-qa FAILED: ${failures.length} failed, ${passed} passed\n  ${failures.join("\n  ")}` : `build220-ui-qa passed (${passed} checks)`);
  process.exitCode = failures.length ? 1 : 0;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
