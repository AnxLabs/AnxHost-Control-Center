#!/usr/bin/env node
"use strict";

// When the selected computer changes without the computer picker, the server
// list must belong to the new computer. Real app and two real Agents.
//
//   P1 pairing a second computer selects it and shows only its servers
//   P2 Refresh and Home keep it that way; pairing shows no "unavailable" note
//   P3 pairing the selected computer again keeps its servers
//   P4 removing the selected computer drops its servers
//   P5 no renderer errors
//
// Usage: node scripts/computer-switch-ui-qa.js [--screenshots=<folder>]

const fs = require("fs");
const path = require("path");
const { launchRealApp, waitFor } = require("./test-helpers/anxhost-real-app");
const { startServiceManagedAgent } = require("./test-helpers/service-managed-agent-fixture");
const { signInQaOwner } = require("./test-helpers/qa-owner");

const shots = (process.argv.find((arg) => arg.startsWith("--screenshots=")) || "").slice(14);
const results = [];
const check = (id, ok, message) => {
  results.push(Boolean(ok));
  console.log(`${ok ? "PASS" : "FAIL"} ${id} ${message}`);
};

async function run() {
  const second = await startServiceManagedAgent({ extraInstances: ["second-only"] });
  let real = null;
  try {
    real = await launchRealApp({ prefix: "anx-221-switch-", agentOptions: { extraInstances: ["first-only"] } });
    const { page } = real;
    await signInQaOwner(page);
    await real.setViewport(1280, 800);
    const shot = (name) => (shots ? page.screenshot({ path: path.join(shots, `${name}.png`) }) : null);
    const servers = () => page.evaluate(() => [...document.querySelectorAll("tr[data-instance-id]")].map((row) => row.dataset.instanceId).sort().join());
    const computer = () => page.evaluate(() => window.anxos.nodes.list().then((state) => state.nodes.find((node) => node.id === state.selectedNodeId)?.agentUrl || state.selectedNodeId));
    const listed = (id) => waitFor(page, (name) => Boolean(document.querySelector(`tr[data-instance-id="${name}"]`)), id, `${id} in the list`, 80);
    const pair = async (agent) => {
      // Pairing replaces the Agent's credential, so read the one it has now.
      const { agentToken } = JSON.parse(fs.readFileSync(path.join(agent.configDir, "agent.json"), "utf8"));
      const response = await fetch(`${agent.url}/api/v1/pairing/start`, { method: "POST", headers: { "x-agent-token": agentToken, authorization: `Bearer ${agentToken}`, "content-type": "application/json" }, body: "{}" });
      const json = await response.json();
      if (!response.ok) throw new Error(`pairing could not start: HTTP ${response.status}`);
      await page.evaluate(() => { window.__toasts = []; new MutationObserver((list) => list.forEach((entry) => entry.addedNodes.forEach((node) => window.__toasts.push(node.textContent)))).observe(document.body, { childList: true, subtree: true }); });
      await page.evaluate((code) => {
        setNodeModalVisible(true);
        document.querySelector("[data-node-pairing-code]").value = code;
        document.querySelector('[data-node-action="pair-code"]').disabled = false;
        document.querySelector('[data-node-action="pair-code"]').click();
      }, json.pairingCode || json.session?.pairingCode || json.data?.pairingCode);
      // The form empties when the pairing worked and shows an error when not.
      await waitFor(page, () => !document.querySelector("[data-node-pairing-code]").value && !nodePairingSubmitInFlight, null, "the pairing to finish", 60);
      const problem = await page.evaluate(() => document.querySelector("[data-node-pairing-error]")?.textContent.trim() || "");
      if (problem) throw new Error(`pairing failed: ${problem}`);
      return page.evaluate(() => window.__toasts.some((text) => /Selected node was unavailable/.test(text)));
    };

    await page.evaluate(() => window.showPage("instances"));
    await listed("first-only");

    const wrongNote = await pair(second);
    await listed("second-only");
    await page.waitForTimeout(500);
    check("P1", await servers() === "fivem-fxserver,second-only" && await computer() === second.url, `after pairing: ${await servers()}`);
    await shot("after-pairing");

    await page.evaluate(() => window.refreshInstances?.({ refreshMetrics: true }));
    await page.waitForTimeout(1500);
    const refreshed = await servers();
    await page.evaluate(() => window.showPage("dashboard"));
    await page.waitForTimeout(1500);
    const home = await page.evaluate(() => [...document.querySelectorAll('[data-page="dashboard"] [data-instance-id]')].map((card) => card.dataset.instanceId).sort().join());
    await shot("home-after-pairing");
    check("P2", refreshed === "fivem-fxserver,second-only" && home === refreshed && !wrongNote, `after Refresh: ${refreshed}; Home: ${home}; "unavailable" note: ${wrongNote ? "shown" : "not shown"}`);

    await page.evaluate(() => window.showPage("instances"));
    const noteAgain = await pair(second);
    await page.waitForTimeout(1500);
    check("P3", await servers() === "fivem-fxserver,second-only" && !noteAgain, `after pairing again: ${await servers()}`);

    await page.evaluate(() => window.anxos.nodes.list().then((state) => window.anxos.nodes.delete(state.selectedNodeId)));
    await page.evaluate(() => window.showPage("nodes"));
    await page.waitForTimeout(2500);
    await page.evaluate(() => window.showPage("instances"));
    await page.waitForTimeout(1500);
    check("P4", !/second-only/.test(await servers()) && await computer() !== second.url, `after removing it: ${await servers() || "none"}`);
    check("P5", real.rendererErrors.length === 0, `renderer errors: ${real.rendererErrors.join(" | ") || "none"}`);
  } finally {
    await real?.close();
    await second.stop();
  }
  const failed = results.filter((ok) => !ok).length;
  console.log(`Computer switch UI QA: ${results.length - failed}/${results.length} passed.`);
  if (failed || results.length !== 5) process.exitCode = 1;
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
