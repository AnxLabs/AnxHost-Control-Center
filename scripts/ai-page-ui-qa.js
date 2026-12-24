#!/usr/bin/env node
"use strict";

// Build 221 AI page in the real app, for this PC (handled by the app) and for
// "QA Computer" (handled by a real Agent). Both find one stand-in Ollama on a
// random loopback port through OLLAMA_HOST; the owner's Ollama is not used.
//
//   A1 the sidebar opens the page; the server, models and GPU use are shown
//   A2 the same through an Agent
//   A3 a download shows progress, keeps the typed text and focus, and ends
//   A4 Cancel stops a download
//   A5 Delete asks first; Cancel keeps the model, Delete removes that model only
//   A6 Use in Assistant saves address and model
//   A7 Install with Docker opens the form for the computer on the page, with
//      CPU, NVIDIA and AMD visible and CPU chosen
//   A8 nothing clipped or broken in three sizes; no renderer errors
//   A9 nothing old is shown once Ollama is gone
//   A10 Test asks before it can disturb a loaded model, then shows the result
//   A11 without Ollama, a normal installation is offered before Docker
//   Build 222:
//   A12 suggested models with an estimate for this computer; what is installed
//   A13 a model that needs a newer Ollama can't be downloaded
//   A14 Download in the list downloads exactly that model
//   A15 saved models: add, change the note, read again from disk, remove
//   A16 the list for a computer behind an Agent
//   A17 a model that is too big asks before it is downloaded
//   A18 a failed download gives the reason, not a long signed link, in the row
//       and in the pop-up
//   A19 the test result is under the tested model and on screen; the heading
//       does not add up files that models share
//
// Usage: node scripts/ai-page-ui-qa.js [--screenshots=<folder>]

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { signInQaOwner } = require("./test-helpers/qa-owner");

const shots = (process.argv.find((arg) => arg.startsWith("--screenshots=")) || "").slice(14);
const results = [];
const check = (id, ok, message) => {
  results.push(Boolean(ok));
  console.log(`${ok ? "PASS" : "FAIL"} ${id} ${message}`);
};

async function standInOllama() {
  const models = new Map([
    ["llama3.2:3b", { name: "llama3.2:3b", size: 2019393189, details: { parameter_size: "3.2B", quantization_level: "Q4_K_M" } }],
    ["a-very-long-model-name-from-someone/with-a-long-repository-name-GGUF:Q4_K_M", { name: "a-very-long-model-name-from-someone/with-a-long-repository-name-GGUF:Q4_K_M", size: 9019393189, details: { parameter_size: "14B", quantization_level: "Q4_K_M" } }],
  ]);
  const pulls = new Map();
  const changes = [];
  const server = http.createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => { text += chunk; });
    request.on("end", () => {
      const body = text ? JSON.parse(text) : {};
      const json = (value) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
      if (request.method !== "GET") changes.push(`${request.method} ${request.url} ${body.model}`);
      if (request.url === "/api/version") return json({ version: "0.40.8" });
      if (request.url === "/api/tags") return json({ models: [...models.values()] });
      if (request.url === "/api/ps") return json({ models: [{ name: "llama3.2:3b", size: 4000000000, size_vram: 3000000000, expires_at: "2318-01-01T00:00:00Z" }] });
      if (request.url === "/api/generate") return json({ response: "Hello there!", eval_count: 48, eval_duration: 500000000, load_duration: 2500000000 });
      if (request.url === "/api/delete") { models.delete(body.model); return json({}); }
      if (request.url === "/api/pull") {
        response.writeHead(200);
        response.write(`${JSON.stringify({ status: "pulling", digest: "sha256:a", total: 1000000000, completed: 250000000 })}\n`);
        const pull = { response, closed: false };
        request.socket.on("close", () => { pull.closed = true; });
        pulls.set(body.model, pull);
        return undefined;
      }
      response.writeHead(404);
      return response.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { models, pulls, changes, host: `127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

async function run() {
  const ollama = await standInOllama();
  process.env.OLLAMA_HOST = ollama.host;
  // An empty folder: an Ollama really installed on this computer is not seen.
  const localAppData = fs.mkdtempSync(path.join(os.tmpdir(), "anx-221-ai-local-"));
  process.env.LOCALAPPDATA = localAppData;
  // What Ollama writes when it starts, for a 16 GB card (Windows path).
  fs.mkdirSync(path.join(localAppData, "Ollama"), { recursive: true });
  fs.writeFileSync(path.join(localAppData, "Ollama", "server.log"), [
    `level=INFO source=routes.go:2512 msg="Listening on ${ollama.host} (version 0.40.8)"`,
    'level=INFO source=types.go:32 msg="inference compute" id=0 library=ROCm name=ROCm0 description="QA Radeon" type=discrete total="15.9 GiB" available="15.8 GiB"',
  ].join("\n"));
  const { launchRealApp, waitFor } = require("./test-helpers/anxhost-real-app");
  const real = await launchRealApp({ prefix: "anx-221-ai-" });
  const { page, rendererErrors } = real;
  const ai = '[data-page="ai"]';
  const shot = (name) => (shots ? page.screenshot({ path: path.join(shots, `${name}.png`) }) : null);
  const pageText = () => page.evaluate((scope) => document.querySelector(scope).innerText, ai);
  const serverReady = (label) => waitFor(page, (scope) => document.querySelectorAll(`${scope} [data-testid="ai-models"] tbody tr`).length >= 1, ai, label);
  const choose = async (value) => {
    await page.selectOption(`${ai} [data-ai-computer]`, value);
    await waitFor(page, (scope) => !document.querySelector(`${scope} [data-ai-refresh]`).disabled, ai, "the check to finish");
  };
  const confirmButton = (label) => page.locator(".app-modal:visible button", { hasText: label }).last();
  try {
    await signInQaOwner(page);
    await real.setViewport(1280, 800);

    await page.locator('.nav-group [data-page-target="ai"]').click();
    await waitFor(page, (scope) => document.querySelector(scope)?.classList.contains("is-active"), ai, "the AI page");
    const options = await page.$$eval(`${ai} [data-ai-computer] option`, (list) => list.map((option) => option.value));
    await choose("application-host");
    await serverReady("this PC's Ollama");
    const local = await pageText();
    check("A1", /Version 0\.40\.8/.test(local) && /llama3\.2:3b/.test(local) && /75% GPU, the rest on the CPU/.test(local) && options.includes("qa"), "this PC: version, models and partial GPU use are shown");
    await shot("ai-this-pc");

    await choose("qa");
    await serverReady("the Agent's Ollama");
    const remote = await pageText();
    check("A2", /Version 0\.40\.8/.test(remote) && !/Use in Assistant/.test(remote), "QA Computer: the same through its Agent, without this PC's assistant");

    const input = page.locator(`${ai} [data-ai-model-input]`);
    await input.fill("qwen3:4b");
    await input.press("Enter");
    await waitFor(page, (scope) => document.querySelector(`${scope} [role="progressbar"]`)?.getAttribute("aria-valuenow") === "25", ai, "25% progress");
    await input.fill("next-mod");
    const drawnBefore = await page.evaluate((scope) => { const node = document.querySelector(`${scope} [data-testid="ai-pull"]`); node.dataset.kept = "1"; return Boolean(node); }, ai);
    ollama.pulls.get("qwen3:4b").response.write(`${JSON.stringify({ status: "pulling", digest: "sha256:a", total: 1000000000, completed: 600000000 })}\n`);
    await waitFor(page, (scope) => document.querySelector(`${scope} [role="progressbar"]`)?.getAttribute("aria-valuenow") === "60", ai, "60% progress");
    const during = await page.evaluate((scope) => ({ focus: document.activeElement?.dataset?.aiModelInput || "", text: document.querySelector(`${scope} [data-ai-model-input]`).value, kept: document.querySelector(`${scope} [data-testid="ai-pull"]`).dataset.kept }), ai);
    await shot("ai-download");
    ollama.models.set("qwen3:4b", { name: "qwen3:4b", size: 1000000000, details: {} });
    ollama.pulls.get("qwen3:4b").response.end(`${JSON.stringify({ status: "success" })}\n`);
    await waitFor(page, (scope) => !document.querySelector(`${scope} [role="progressbar"]`) && document.querySelector(`${scope} [data-testid="ai-models"]`).innerText.includes("qwen3:4b"), ai, "the finished model");
    const after = await page.evaluate((scope) => ({ focus: document.activeElement?.dataset?.aiModelInput || "", text: document.querySelector(`${scope} [data-ai-model-input]`).value }), ai);
    check("A3", drawnBefore && during.kept === "1" && during.focus === "native" && during.text === "next-mod" && after.focus === "native" && after.text === "next-mod", "progress moves from 25% to 60%, the model appears, the typed text and focus stay");

    await input.fill("big:70b");
    await input.press("Enter");
    await page.locator(`${ai} [data-ai-action="cancel"]`).click();
    await waitFor(page, (scope) => !document.querySelector(`${scope} [data-testid="ai-pull"]`), ai, "the cancelled download to leave");
    for (let i = 0; i < 50 && !ollama.pulls.get("big:70b").closed; i += 1) await page.waitForTimeout(100);
    check("A4", ollama.pulls.get("big:70b").closed, "Cancel closes the download at Ollama");

    await input.fill("unreachable:1b");
    await input.press("Enter");
    await waitFor(page, (scope) => document.querySelector(`${scope} [role="progressbar"]`), ai, "the download that will fail");
    ollama.pulls.get("unreachable:1b").response.end(`${JSON.stringify({ error: `max retries exceeded: Get "https://storage.example/ollama/blobs/data?X-Amz-Signature=${"a".repeat(600)}": dial tcp [2001:db8::1]:443: connectex: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond.` })}\n`);
    await waitFor(page, (scope) => /could not reach/.test(document.querySelector(`${scope} [data-testid="ai-pull"]`)?.innerText || ""), ai, "the reason");
    const reason = await page.evaluate((scope) => { const row = document.querySelector(`${scope} [data-testid="ai-pull"]`); return { text: row.innerText, popup: document.querySelector(".toast.is-visible")?.textContent || "", everywhere: document.body.innerText, fits: row.scrollWidth <= row.clientWidth }; }, ai);
    await page.locator(`${ai} [data-testid="ai-pull"]`).scrollIntoViewIfNeeded();
    await shot("ai-download-failed");
    check("A18", /download server over IPv6\. .*internet connection.*dial tcp \[2001:db8::1\]:443/s.test(reason.text) && !/X-Amz|aaaa/.test(reason.everywhere) && reason.fits && /^unreachable:1b was not downloaded\. Ollama could not reach the download server over IPv6/.test(reason.popup), `${reason.text.replace(/\s+/g, " ")} | pop-up: ${reason.popup}`);

    const remove = page.locator(`${ai} button[aria-label="Delete qwen3:4b"]`);
    await remove.click();
    await page.locator(".app-modal:visible").first().waitFor();
    await shot("ai-delete");
    await confirmButton("Cancel").click();
    await page.waitForTimeout(300);
    const keptAfterCancel = ollama.models.has("qwen3:4b");
    await remove.click();
    await confirmButton("Delete model").click();
    await waitFor(page, (scope) => !document.querySelector(`${scope} [data-testid="ai-models"]`).innerText.includes("qwen3:4b"), ai, "the deleted model to leave");
    check("A5", keptAfterCancel && ollama.models.size === 2 && ollama.changes.filter((entry) => entry.startsWith("DELETE")).join() === "DELETE /api/delete qwen3:4b", "Cancel keeps it; Delete removes only qwen3:4b");

    await choose("application-host");
    await serverReady("this PC's Ollama again");
    await page.locator(`${ai} button[aria-label="Use llama3.2:3b in the AI Assistant"]`).click();
    await waitFor(page, async () => (await window.anxos.settings.getPreferences())?.settings?.["ai.ollamaModel"] === "llama3.2:3b", null, "the saved model");
    // The Settings page must show what was just saved, not its older values.
    await page.evaluate(() => window.showPage("settings"));
    await page.waitForTimeout(800);
    const saved = await page.evaluate(() => ["ai.provider", "ai.ollamaUrl", "ai.ollamaModel"].map((key) => document.querySelector(`[data-setting="${key}"]`)?.value));
    await page.evaluate(() => window.showPage("ai"));
    await serverReady("the AI page again");
    check("A6", JSON.stringify(saved) === JSON.stringify(["ollama", `http://${ollama.host}`, "llama3.2:3b"]), `assistant settings: ${saved.join(", ")}`);

    // A10: a test asks first while a model is in memory.
    const tests = () => ollama.changes.filter((entry) => entry.startsWith("POST /api/generate"));
    const test = page.locator(`${ai} button[aria-label="Test llama3.2:3b"]`);
    await test.click();
    await confirmButton("Cancel").click();
    await waitFor(page, (scope) => !document.querySelector(`${scope} [data-testid="ai-test-result"]`), ai, "the cancelled test to leave");
    const askedFirst = tests().length === 0;
    await test.click();
    await confirmButton("Test anyway").click();
    await waitFor(page, (scope) => /works/.test(document.querySelector(`${scope} [data-testid="ai-test-result"]`)?.innerText || ""), ai, "the test result");
    const tested = await page.evaluate((scope) => document.querySelector(`${scope} [data-testid="ai-test-result"]`).innerText, ai);
    check("A10", askedFirst && tests().length === 1 && /75% GPU/.test(tested) && /about 96 tokens per second/.test(tested) && /Hello there!/.test(tested) && /Until unloaded/.test(await pageText()), `Cancel sends nothing; result: ${tested.replace(/\n/g, " | ")}`);
    // The result belongs to the model's row, on screen, and shared files are not added up.
    const placed = await page.evaluate((scope) => {
      const result = document.querySelector(`${scope} [data-testid="ai-test-result"]`);
      const box = result.getBoundingClientRect();
      return {
        under: result.closest("tr")?.previousElementSibling?.cells[0]?.innerText || "",
        visible: box.height > 0 && box.top >= 0 && box.bottom <= window.innerHeight,
        heading: document.querySelector(`${scope} [data-testid="ai-models"] h3`).innerText,
      };
    }, ai);
    check("A19", placed.under === "llama3.2:3b" && placed.visible && placed.heading === "Models (2)", `result under "${placed.under}", on screen: ${placed.visible}, heading "${placed.heading}"`);
    await shot("ai-test");
    if (shots) {
      await page.evaluate(() => applyShellTheme("light"));
      await page.waitForTimeout(300);
      await shot("ai-light");
      await page.evaluate(() => applyShellTheme("dark"));
    }

    // Build 222: the list. The estimates need Ollama's start log, which only
    // Windows keeps where this test can write one.
    const windows = process.platform === "win32";
    const catalogRows = () => page.$$eval(`${ai} [data-testid="ai-catalog"] tbody tr`, (rows) => Object.fromEntries(rows.map((row) => [row.querySelector("strong").textContent, {
      size: row.children[1].textContent,
      fit: row.children[2].textContent,
      note: row.querySelector(".ai-muted")?.textContent || "",
      action: row.children[3].textContent,
      disabled: row.querySelector('[data-ai-action="catalog-pull"]')?.disabled ?? null,
    }])));
    const checked = () => waitFor(page, (scope) => !/Checking/.test(document.querySelector(`${scope} [data-testid="ai-catalog"]`)?.innerText || "Checking"), ai, "the estimates");
    const show = async (filter) => {
      await page.locator(`${ai} [data-ai-action="filter-${filter}"]`).click();
      await waitFor(page, ([scope, key]) => document.querySelector(`${scope} [data-ai-action="filter-${key}"]`)?.getAttribute("aria-pressed") === "true", [ai, filter], `the ${filter} list`);
      return catalogRows();
    };
    await waitFor(page, (scope) => document.querySelector(`${scope} [data-testid="ai-catalog"] tbody tr`), ai, "the suggested models");
    await checked();
    const chat = await catalogRows();
    const small = await show("small");
    const focusKept = await page.evaluate(() => document.activeElement?.dataset?.aiAction);
    check("A12", chat["gemma4:12b"]?.size === "7.5 GB" && (!windows || (chat["gemma4:12b"].fit === "Fits the GPU" && chat["gemma4:26b"].fit === "Partly on CPU, slower"))
      && !chat["qwen2.5-coder:7b"] && small["llama3.2:3b"]?.action === "Installed" && small["phi4-mini:3.8b"]?.action === "Download" && focusKept === "filter-small",
    `gemma4:12b ${JSON.stringify(chat["gemma4:12b"])}, gemma4:26b ${chat["gemma4:26b"]?.fit}, llama3.2:3b ${small["llama3.2:3b"]?.action}, focus ${focusKept}`);
    await page.locator(`${ai} [data-testid="ai-catalog"]`).scrollIntoViewIfNeeded();
    await shot("ai-catalog");
    const coding = await show("coding");
    check("A13", coding["mimo-v2.6:9b"]?.fit === "Needs Ollama 0.40.15" && coding["mimo-v2.6:9b"].disabled === true && coding["qwen2.5-coder:7b"]?.disabled === false, `mimo-v2.6:9b: ${JSON.stringify(coding["mimo-v2.6:9b"])}`);

    const pullsBefore = ollama.changes.filter((entry) => entry.startsWith("POST /api/pull")).length;
    await page.locator(`${ai} button[aria-label="Download qwen2.5-coder:7b"]`).click();
    await waitFor(page, (scope) => document.querySelector(`${scope} [data-testid="ai-pull"]`), ai, "the download from the list");
    const pullingRow = (await catalogRows())["qwen2.5-coder:7b"];
    const sent = ollama.changes.filter((entry) => entry.startsWith("POST /api/pull")).slice(pullsBefore);
    await page.locator(`${ai} [data-ai-action="cancel"]`).click();
    await waitFor(page, (scope) => !document.querySelector(`${scope} [data-testid="ai-pull"]`), ai, "the cancelled list download to leave");
    check("A14", sent.join() === "POST /api/pull qwen2.5-coder:7b" && pullingRow.action === "Downloading…" && pullingRow.disabled === true, `${sent.join()}; the row said ${pullingRow.action}`);

    await show("saved");
    const save = async (name, note) => {
      await page.locator(`${ai} [data-ai-focus="name:native"]`).fill(name);
      await page.locator(`${ai} [data-ai-focus="note:native"]`).fill(note);
      await page.locator(`${ai} [data-ai-action="saved-save"]`).click();
    };
    const savedRow = (name, note) => waitFor(page, ([scope, model, text]) => [...document.querySelectorAll(`${scope} [data-testid="ai-catalog"] tbody tr`)].some((row) => row.querySelector("strong").textContent === model && (row.querySelector(".ai-muted")?.textContent || "") === text), [ai, name, note], `${name} saved`);
    const longName = "hf.co/a-long-owner-name/with-a-long-repository-name-GGUF:Q4_K_M";
    await save(longName, "Stories <b>only</b>");
    await savedRow(longName, "Stories <b>only</b>");
    await page.locator(`${ai} button[aria-label="Edit the note of ${longName}"]`).click();
    const editFocus = await page.evaluate(() => [document.activeElement?.dataset?.aiFocus, document.activeElement?.value]);
    await page.locator(`${ai} [data-ai-focus="note:native"]`).fill("For stories");
    await page.locator(`${ai} [data-ai-focus="note:native"]`).press("Enter");
    await savedRow(longName, "For stories");
    await save("gemma4:12b", "");
    await page.waitForTimeout(500);
    const refused = Object.keys(await catalogRows());
    // Choosing a computer reads the saved file again.
    await choose("qa");
    await serverReady("the other computer");
    await choose("application-host");
    await serverReady("this PC after reading the list again");
    await savedRow(longName, "For stories");
    const restarted = await catalogRows();
    const toList = () => page.locator(`${ai} [data-testid="ai-save-form"]`).scrollIntoViewIfNeeded();
    await toList();
    await shot("ai-saved");
    if (shots) {
      await page.evaluate(() => applyShellTheme("light"));
      await page.waitForTimeout(300);
      await shot("ai-saved-light");
      await page.evaluate(() => applyShellTheme("dark"));
    }
    const savedClipped = {};
    for (const [width, height] of [[1280, 800], [700, 640]]) {
      await real.setViewport(width, height);
      savedClipped[width] = await page.evaluate((scope) => [...document.querySelectorAll(`${scope} [data-testid="ai-catalog"] button, ${scope} [data-testid="ai-catalog"] input`)].filter((node) => {
        const rect = node.getBoundingClientRect();
        const box = (node.closest(".ahx-table-wrap") || node.closest(".ai-server")).getBoundingClientRect();
        return rect.left < box.left - 1 || rect.right > box.right + 1 || (node.tagName === "BUTTON" && rect.height > 44);
      }).map((node) => node.getAttribute("aria-label") || node.textContent), ai);
    }
    await toList();
    await shot("ai-saved-700");
    await real.setViewport(1280, 800);
    await page.locator(`${ai} button[aria-label="Remove ${longName} from your list"]`).click();
    await waitFor(page, (scope) => /Nothing saved yet/.test(document.querySelector(`${scope} [data-testid="ai-catalog"]`).innerText), ai, "the empty saved list");
    check("A15", editFocus.join() === "note:native,Stories <b>only</b>" && refused.join() === longName && restarted[longName]?.note === "For stories" && restarted[longName].size === "Unknown" && restarted[longName].fit === "Unknown" && Object.values(savedClipped).every((list) => !list.length),
      `read again: ${JSON.stringify(restarted)}; clipped ${JSON.stringify(savedClipped)}`);

    await choose("qa");
    await serverReady("the Agent's Ollama for the list");
    await waitFor(page, (scope) => document.querySelector(`${scope} [data-ai-action="filter-chat"]`), ai, "the list through the Agent");
    await show("chat");
    await checked();
    const remoteChat = await catalogRows();
    check("A16", remoteChat["gemma4:12b"]?.action === "Download" && (!windows || remoteChat["gemma4:26b"].fit === "Partly on CPU, slower"), `gemma4:26b on QA Computer: ${remoteChat["gemma4:26b"]?.fit}`);

    // 4 GB of memory next to the 16 GB card.
    await real.app.evaluate(() => { process.getBuiltinModule("os").totalmem = () => 4 * 1024 ** 3; });
    await choose("application-host");
    await serverReady("this PC with little memory");
    await waitFor(page, (scope) => document.querySelector(`${scope} [data-testid="ai-catalog"] tbody tr`), ai, "the list with little memory");
    await checked();
    if (windows) {
      const pulled = () => ollama.changes.filter((entry) => entry === "POST /api/pull gemma4:26b").length;
      const tooBig = (await catalogRows())["gemma4:26b"].fit;
      await page.locator(`${ai} button[aria-label="Download gemma4:26b"]`).click();
      await confirmButton("Cancel").click();
      await page.waitForTimeout(300);
      const afterCancel = pulled();
      await page.locator(`${ai} button[aria-label="Download gemma4:26b"]`).click();
      await confirmButton("Download anyway").click();
      await waitFor(page, (scope) => document.querySelector(`${scope} [data-testid="ai-pull"]`), ai, "the agreed download");
      const afterAgree = pulled();
      await page.locator(`${ai} [data-ai-action="cancel"]`).click();
      await waitFor(page, (scope) => !document.querySelector(`${scope} [data-testid="ai-pull"]`), ai, "the agreed download to leave");
      check("A17", tooBig === "Too big" && afterCancel === 0 && afterAgree === 1, `${tooBig}: Cancel sent ${afterCancel}, Download anyway sent ${afterAgree}`);
    } else check("A17", true, "skipped: no Ollama start log to write on this system");
    await show("all");

    const broken = {};
    const clipped = {};
    for (const [width, height] of [[1280, 800], [1000, 700], [700, 640]]) {
      await real.setViewport(width, height);
      clipped[`${width}x${height}`] = await page.evaluate((scope) => [...document.querySelectorAll(`${scope} button, ${scope} input, ${scope} select`)].filter((node) => {
        const rect = node.getBoundingClientRect();
        const box = node.closest(".ahx-table-wrap, .ai-server, .page").getBoundingClientRect();
        return rect.width && (rect.left < box.left - 1 || rect.right > box.right + 1);
      }).map((node) => node.getAttribute("aria-label") || node.textContent), ai);
      // A label that breaks inside the button makes the button taller.
      broken[`${width}x${height}`] = await page.evaluate((scope) => [...document.querySelectorAll(`${scope} button, ${scope} a.inline-action`)].filter((node) => node.scrollWidth > node.clientWidth + 1 || node.getBoundingClientRect().height > 44).map((node) => node.textContent), ai);
      await page.locator(`${ai} [data-testid="ai-models"]`).scrollIntoViewIfNeeded();
      await shot(`ai-${width}`);
    }
    check("A8", [...Object.values(clipped), ...Object.values(broken)].every((list) => !list.length) && !rendererErrors.length, `clipped ${JSON.stringify(clipped)}; broken labels ${JSON.stringify(broken)}; renderer errors: ${rendererErrors.join(" | ") || "none"}`);
    await real.setViewport(1280, 800);

    await ollama.close();
    await page.locator(`${ai} [data-ai-refresh]`).click();
    await waitFor(page, (scope) => /was not found/.test(document.querySelector(scope).innerText), ai, "Ollama gone");
    await shot("ai-not-found");
    const firstChoice = await page.evaluate((scope) => { const link = document.querySelector(`${scope} [data-ai-action="download-ollama"]`); return [link?.href, link?.target, link?.parentElement.firstElementChild === link]; }, ai);
    check("A11", JSON.stringify(firstChoice) === JSON.stringify(["https://ollama.com/download", "_blank", true]), `a normal installation is offered first: ${firstChoice.join(", ")}`);
    check("A9", !/Version 0\.40\.8/.test(await pageText()), "old facts are not shown once Ollama is gone");

    // The app's selected computer is QA Computer; this page shows this PC.
    const selectedBefore = await page.evaluate(() => getSelectedNodeId());
    await page.locator(`${ai} [data-ai-action="install"]`).click();
    await waitFor(page, () => {
      const field = document.querySelector('[data-marketplace-field="gpu"]');
      return field?.options.length === 3 && field.getBoundingClientRect().width > 0;
    }, null, "the visible GPU choice");
    const gpu = await page.evaluate(() => {
      const field = document.querySelector('[data-marketplace-field="gpu"]');
      field.scrollIntoView({ block: "center" });
      const real = window.resolveActiveManagementTarget;
      const on = (platform) => {
        window.resolveActiveManagementTarget = () => ({ ...real(), platform });
        field.value = "amd";
        syncMarketplaceGpuField(findMarketplaceTemplate("ollama"));
        return [field.disabled, field.value];
      };
      const linux = on("linux");
      const windows = on("win32");
      window.resolveActiveManagementTarget = real;
      field.value = "";
      syncMarketplaceGpuField(findMarketplaceTemplate("ollama"));
      return { options: [...field.options].map((option) => option.text), value: field.value, computer: getSelectedNodeId(), linux, windows, storageHidden: document.querySelector('[data-marketplace-field-wrap="storageLocation"]').hidden };
    });
    await shot("ai-wizard");

    if (shots) {
      await page.evaluate(() => { applyShellTheme("light"); });
      await page.waitForTimeout(300);
      await shot("ai-wizard-light");
    }
    const hiddenForOthers = await page.evaluate(() => (openMarketplaceWizard("grafana"), document).querySelector('[data-marketplace-field-wrap="gpu"]').hidden);
    check("A7", gpu.options.join() === "None (CPU only),NVIDIA,AMD" && gpu.value === "" && selectedBefore === "qa" && gpu.computer === "application-host" && hiddenForOthers && gpu.storageHidden && JSON.stringify([gpu.linux, gpu.windows]) === '[[false,"amd"],[true,""]]', `GPU field ${JSON.stringify(gpu)}`);
  } finally {
    await real.close();
    await ollama.close().catch(() => {});
    fs.rmSync(localAppData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  const failed = results.filter((ok) => !ok).length;
  console.log(`ai-page-ui-qa: ${results.length - failed}/${results.length} passed`);
  if (failed || results.length !== 19) process.exitCode = 1;
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
