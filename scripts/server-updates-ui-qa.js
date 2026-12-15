#!/usr/bin/env node
"use strict";

// Build 221: updating a server Steam does not deliver, in the real app with a
// real Agent and disposable Paper servers. The download sites are
// faked, by intercepting fetch in the main process. Nothing is started.
//
//   P1 the server's page says an update exists and offers to install it
//   P2 the question says what changes and what is kept; Cancel changes nothing
//   P3 the update replaces the server's program only and records its version
//   P4 Roll Back Update brings the old program and version back, and the
//      update is offered again
//   P5 a damaged download is refused, explained and changes nothing
//   P6 Check All lists every kind of server, and Update Stopped Servers
//      updates them
//   P7 nothing clipped in three sizes; no renderer errors
//
// Usage: node scripts/server-updates-ui-qa.js [--screenshots=<folder>]

const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { _electron: electron } = require("playwright-core");
const { zipBuffer } = require("../test-helpers/zip-writer");
const { createIsolatedQaEnv } = require("./test-helpers/isolated-qa-env");
const { startServiceManagedAgent } = require("./test-helpers/service-managed-agent-fixture");
const { signInQaOwner } = require("./test-helpers/qa-owner");

const root = path.resolve(__dirname, "..");
const shots = (process.argv.find((arg) => arg.startsWith("--screenshots=")) || "").slice(14);
const NEW_JAR = zipBuffer([{ name: "new.txt", data: "build 131" }]);

const server = (id, displayName, extra = {}) => ({
  config: {
    id, displayName, type: "java-app", executable: "java", args: ["-jar", "paper.jar", "nogui"], serverJar: "paper.jar", templateId: "minecraft-paper", game: "minecraft",
    serverSoftware: "Paper", minecraftVersion: "1.21.1", paperBuild: "130", buildNumber: "130", ports: [25599], state: "Stopped", ...extra,
  },
  files: { "paper.jar": "old program", "world/level.dat": "my world", "server.properties": "motd=mine\nlevel-name=world\n", "plugins/mine.jar": "my plugin", "eula.txt": "eula=true\n" },
});

async function waitFor(page, predicate, arg, label, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await page.evaluate(predicate, arg).catch(() => false)) return;
    await page.waitForTimeout(150);
  }
  throw new Error(`Timed out waiting for ${label}. Last messages: ${await page.evaluate(() => (window.__toasts || []).slice(-4).join(" | ")).catch(() => "")}`);
}

async function main() {
  const agent = await startServiceManagedAgent({
    initial: "stopped",
    extraInstanceConfigs: [
      server("survival", "Survival"),
      server("creative", "Creative with a rather long name for a server"),
      { config: { id: "my-bot", displayName: "My bot", type: "node-app", executable: "node", args: ["bot.js"], state: "Stopped" }, files: { "bot.js": "0" } },
    ],
  });
  const dataFile = (id, file) => fs.readFileSync(path.join(agent.home, "instances", id, "data", file));
  const record = (id) => JSON.parse(fs.readFileSync(path.join(agent.home, "instances", id, "config.json"), "utf8"));
  const qa = createIsolatedQaEnv("anx-server-updates-qa-config-");
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "anx-server-updates-qa-profile-"));
  const write = (name, value) => fs.writeFileSync(path.join(qa.configDir, name), `${JSON.stringify(value, null, 2)}\n`);
  write("agent.json", { backendMode: "agent", agentUrl: "http://127.0.0.1:9", agentToken: "legacy-token-must-not-be-used" });
  write("nodes.json", { schemaVersion: 2, selectedNodeId: "qa-node", nodes: [{ id: "qa-node", kind: "agent", name: "QA Computer", displayName: "QA Computer", baseUrl: agent.url, agentUrl: agent.url, enabled: true }] });
  write("node-agent-credentials.json", { schemaVersion: 1, nodes: { "qa-node": { agentToken: agent.token } } });
  const env = { ...process.env, ...qa.env, ANXOS_QA_MODE: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  for (const key of Object.keys(env)) if (key.startsWith("VSCODE_")) delete env[key];
  const app = await electron.launch({ args: [`--user-data-dir=${userData}`, "--no-sandbox", root, "--qa-mode"], env });
  const errors = [];
  try {
    const page = await app.firstWindow();
    const shot = async (name) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `${name}.png`) }); } };
    page.on("pageerror", (error) => errors.push(error.message));
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1440, 960));
    await waitFor(page, () => typeof window.showPage === "function", null, "app start", 60000);
    const useDevice = page.getByRole("button", { name: "Use this device" }).first();
    if (await useDevice.isVisible().catch(() => false)) await useDevice.click();
    await waitFor(page, () => (document.querySelector('[data-testid="shell-sidebar"]')?.getBoundingClientRect().width || 0) > 0, null, "app shell", 60000);
    await signInQaOwner(page);
    await app.evaluate((_electron, { jar, sha256 }) => {
      const realFetch = globalThis.fetch;
      globalThis.__damaged = false;
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input?.url || input));
        const json = (value) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
        if (url.hostname === "fill.papermc.io") {
          return /\/builds$/.test(url.pathname)
            ? json([{ id: 131, channel: "STABLE", downloads: { "server:default": { url: "https://fill-data.papermc.io/paper.jar", checksums: { sha256 } } } }])
            : json({ versions: [{ version: { id: "1.21.1" } }] });
        }
        if (url.hostname === "changelogs-live.fivem.net") return json({ recommended: "38435", recommended_download: "https://cfx-downloads.akamaized.net/prod/x/fx.tar.xz" });
        if (url.hostname === "fill-data.papermc.io") return new Response(globalThis.__damaged ? Buffer.from(`${Buffer.from(jar, "base64").toString("latin1")}x`, "latin1") : Buffer.from(jar, "base64"), { status: 200 });
        return realFetch(input, init);
      };
    }, { jar: NEW_JAR.toString("base64"), sha256: crypto.createHash("sha256").update(NEW_JAR).digest("hex") });
    await page.evaluate(() => {
      const original = showToast;
      window.__toasts = [];
      showToast = (message, tone) => { window.__toasts.push(String(message)); return original(message, tone); };
    });

    const button = (selector) => page.locator(`.instance-quick-actions ${selector}`);
    const UPDATE = '[data-instance-action="update-steam"]';
    const usable = (selector) => { const element = document.querySelector(`.instance-quick-actions ${selector}`); return Boolean(element && !element.hidden && !element.disabled && element.offsetParent); };
    const dialogText = () => page.evaluate(() => document.querySelector(".app-modal:has([data-confirm-ok])")?.innerText || "");
    const confirm = () => page.locator(".app-modal [data-confirm-ok]").click();
    const cancel = () => page.locator(".app-modal .settings-actions [data-confirm-cancel]").click();
    const openServer = async (id) => {
      await page.evaluate(() => window.showPage("instances"));
      if (await page.evaluate(() => document.querySelector('.page[data-page="instances"]').dataset.serverView) === "open") await page.locator("[data-server-view-back]").click();
      await waitFor(page, (value) => Boolean(document.querySelector(`[data-instances-list] tr[data-instance-id="${value}"]`)), id, "server row", 40000);
      await page.locator(`[data-instances-list] tr[data-instance-id="${id}"] td`).first().click();
    };

    // P1
    await openServer("survival");
    await waitFor(page, usable, UPDATE, "Update Server Files");
    await waitFor(page, () => { const badge = document.querySelector("[data-steam-update-badge]"); return badge && !badge.hidden && /build 131/.test(badge.title); }, null, "the update badge");
    assert.strictEqual(await page.evaluate(() => document.querySelector("[data-steam-rollback]").hidden), true, "nothing to roll back yet");
    await shot("1-update-available");
    console.log("PASS P1 the server's page shows the update and can install it");

    // P2
    await button(UPDATE).click();
    await waitFor(page, () => Boolean(document.querySelector(".app-modal [data-confirm-ok]")), null, "the question");
    const question = await dialogText();
    assert(/to build 131/.test(question) && /Worlds, settings, plugins and mods stay/.test(question) && !/SteamCMD/i.test(question), question);
    await shot("2-question");
    await cancel();
    await page.waitForTimeout(800);
    assert.strictEqual(String(dataFile("survival", "paper.jar")), "old program", "Cancel changes nothing");
    console.log("PASS P2 the question says what changes; Cancel changes nothing");

    // P3
    const update = async () => {
      await waitFor(page, usable, UPDATE, "Update Server Files");
      await button(UPDATE).click();
      await waitFor(page, () => Boolean(document.querySelector(".app-modal [data-confirm-ok]")), null, "the question");
      await confirm();
    };
    await update();
    await waitFor(page, () => /Update Complete/.test(document.querySelector(".app-modal:has([data-confirm-ok])")?.innerText || ""), null, "the result", 60000);
    const result = await dialogText();
    assert(/Version: 131/.test(result) && /Rollback point: /.test(result), result);
    await shot("3-result");
    await cancel();
    assert(dataFile("survival", "paper.jar").equals(NEW_JAR), "the new program is installed");
    assert.deepStrictEqual([String(dataFile("survival", "world/level.dat")), String(dataFile("survival", "plugins/mine.jar"))], ["my world", "my plugin"]);
    assert.deepStrictEqual([record("survival").paperBuild, record("survival").preUpdateBackup?.scope, record("survival").state], ["131", "full", "Stopped"]);
    await waitFor(page, () => document.querySelector("[data-steam-update-badge]").hidden, null, "the badge to go");
    console.log("PASS P3 the update replaces the program only and records the version");

    // P4
    const ROLLBACK = "[data-steam-rollback]";
    await waitFor(page, usable, ROLLBACK, "Roll Back Update");
    assert.strictEqual(await button(ROLLBACK).textContent(), "Roll Back Update");
    await button(ROLLBACK).click();
    await waitFor(page, () => /will be restored|will replace/.test(document.querySelector(".app-modal:has([data-confirm-ok])")?.innerText || ""), null, "the restore question");
    await confirm();
    await waitFor(page, () => /Restart after restore/.test(document.querySelector(".app-modal:has([data-confirm-ok])")?.innerText || ""), null, "the restart question");
    await confirm();
    await waitFor(page, () => (window.__toasts || []).includes("Backup restored."), null, "the restore", 60000);
    assert.deepStrictEqual([String(dataFile("survival", "paper.jar")), record("survival").paperBuild], ["old program", "130"], "the old program and version are back");
    await waitFor(page, () => !document.querySelector("[data-steam-update-badge]").hidden, null, "the update to be offered again");
    console.log("PASS P4 Roll Back Update brings the old version back");

    // P5
    await app.evaluate(() => { globalThis.__damaged = true; });
    await page.evaluate(() => { window.__toasts = []; });
    await update();
    await waitFor(page, () => (window.__toasts || []).some((text) => /does not match its publisher's checksum/.test(text)), null, "the explanation", 60000);
    const told = await page.evaluate(() => window.__toasts.join(" | "));
    assert(!/code=|\| url/.test(told), `no technical text: ${told}`);
    assert.strictEqual(String(dataFile("survival", "paper.jar")), "old program");
    assert(!fs.existsSync(path.join(agent.home, "instances", "survival", "data", ".anxhost-update")), "nothing temporary is left");
    await shot("4-refused");
    await app.evaluate(() => { globalThis.__damaged = false; });
    console.log("PASS P5 a damaged download is refused and explained");

    // P6
    await page.evaluate(() => window.showPage("nodes"));
    await page.locator('[data-server-updates-action="check"]').click();
    await waitFor(page, () => document.querySelectorAll("[data-server-updates-rows] > *").length >= 2 && !document.querySelector('[data-server-updates-action="update-stopped"]').disabled, null, "the list of servers", 60000);
    const listed = await page.evaluate(() => document.querySelector("[data-server-updates-rows]").innerText);
    assert(/Survival/.test(listed) && /Creative/.test(listed) && /Paper build 131 is available/.test(listed) && !/My bot/.test(listed) && /AnxRP/.test(listed), listed);
    await page.locator("[data-server-updates-panel]").scrollIntoViewIfNeeded();
    await shot("5-check-all");
    await page.locator('[data-server-updates-action="update-stopped"]').click();
    await waitFor(page, () => Boolean(document.querySelector(".app-modal [data-confirm-ok]")), null, "the question");
    await confirm();
    await waitFor(page, () => (window.__toasts || []).some((text) => /^2 server\(s\) updated/.test(text)), null, "both updates", 90000);
    for (const id of ["survival", "creative"]) assert.deepStrictEqual([dataFile(id, "paper.jar").equals(NEW_JAR), record(id).paperBuild], [true, "131"], id);
    await shot("6-all-updated");
    console.log("PASS P6 Check All lists and updates every kind of server");

    // P7
    for (const [width, height] of [[1440, 960], [1100, 760], [900, 700]]) {
      await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setSize(...size), [width, height]);
      await page.waitForTimeout(400);
      const overflow = await page.evaluate(() => [...document.querySelectorAll("[data-server-updates-panel], [data-server-updates-panel] *")].filter((element) => element.offsetParent && element.getBoundingClientRect().right > window.innerWidth + 1).length);
      assert.strictEqual(overflow, 0, `nothing leaves the window at ${width}`);
    }
    await openServer("survival");
    await waitFor(page, usable, UPDATE, "Update Server Files");
    assert.strictEqual(await page.evaluate(() => document.querySelector("[data-steam-update-badge]").hidden), true, "the server's own page knows it was updated");
    await shot("7-small");
    assert.deepStrictEqual(errors, [], "no renderer errors");
    console.log("PASS P7 fits three sizes; no renderer errors");
    console.log("Server updates UI QA passed (7 checks).");
  } finally {
    await app.close().catch(() => {});
    await agent.stop().catch(() => {});
    try { qa.cleanup(); } catch {}
    try { fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
