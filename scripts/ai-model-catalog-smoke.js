#!/usr/bin/env node
"use strict";

// Build 222: suggested models, saved models and the fit estimate. No Ollama
// is contacted.
//
//   C1 every suggestion is a valid, downloadable name with a size and license
//   C2 the fit estimate: GPU, partly, CPU only, too big, and never a guess
//   C3 the minimum Ollama version
//   C4 names Ollama treats as the same model
//   C5 saved models: add, change the note, remove, read by a new start
//   C6 refused: addresses, cloud models, what is already suggested, a full list
//   C7 a damaged or newer file is reported and never written over
//   C8 the catalog is in the packaged app and the page is allowed to use it
//
//   --live also compares sizes and minimum versions with ollama.com's registry.

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { assessFit, isNewEnough, parseMemory, sameModel } = require("../src/shared/aiModelFit");
const { createAiModelCatalogService } = require("../src/services/aiModelCatalogService");
const { validateModelName } = require("../src/shared/ollamaService");

const root = path.join(__dirname, "..");
const catalog = JSON.parse(fs.readFileSync(path.join(root, "config", "ai-model-catalog.json"), "utf8"));
const GIB = 1024 ** 3;
const code = (value) => (error) => error.code === value;

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

async function compareWithRegistry() {
  const differences = await Promise.all(catalog.models.map(async (entry) => {
    const [model, tag] = entry.name.split(":");
    const base = `https://registry.ollama.ai/v2/library/${model}`;
    const reply = await fetch(`${base}/manifests/${tag}`, { signal: AbortSignal.timeout(20000) });
    if (!reply.ok) return `${entry.name}: status ${reply.status}`;
    const manifest = await reply.json();
    const size = manifest.layers.reduce((sum, layer) => sum + layer.size, manifest.config.size);
    const config = await (await fetch(`${base}/blobs/${manifest.config.digest}`, { signal: AbortSignal.timeout(20000) })).json();
    if (size !== entry.sizeBytes) return `${entry.name}: size ${size}, listed ${entry.sizeBytes}`;
    if ((config.requires || undefined) !== entry.minOllama) return `${entry.name}: needs ${config.requires}, listed ${entry.minOllama}`;
    return null;
  }));
  assert.deepStrictEqual(differences.filter(Boolean), []);
}

async function run() {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "anx-222-catalog-"));
  try {
    await check("C1 suggestions", () => {
      const uses = new Set(["chat", "coding", "vision", "small"]);
      assert.ok(catalog.models.length >= 15);
      for (const entry of catalog.models) {
        assert.strictEqual(validateModelName(entry.name), entry.name);
        assert.match(entry.name, /:[^:]+$/, "a fixed tag, so the size belongs to it");
        assert.ok(!/cloud/.test(entry.name));
        assert.ok(entry.uses.length && entry.uses.every((use) => uses.has(use)), entry.name);
        assert.ok(Number.isInteger(entry.sizeBytes) && entry.sizeBytes > 1e8, entry.name);
        assert.ok(entry.summary && entry.summary.length <= 90 && entry.license, entry.name);
        assert.ok(entry.minOllama === undefined || /^\d+\.\d+\.\d+$/.test(entry.minOllama), entry.name);
      }
      assert.strictEqual(new Set(catalog.models.map((entry) => entry.name)).size, catalog.models.length);
      for (const use of uses) assert.ok(catalog.models.filter((entry) => entry.uses.includes(use)).length >= 3, use);
    });

    await check("C2 fit", () => {
      const amd = [{ backend: "ROCm", memory: "15.9 GiB" }];
      const cpu = [{ backend: "CPU", memory: "47.9 GiB" }];
      const ask = (gib, compute, systemGib = 47.9) => assessFit({ sizeBytes: gib && gib * GIB, compute, systemMemoryBytes: systemGib && systemGib * GIB });
      assert.strictEqual(parseMemory("15.9 GiB"), 15.9 * GIB);
      assert.strictEqual(parseMemory("512 MiB"), 512 * 1024 ** 2);
      for (const bad of ["", null, undefined, "lots", "0 B", "-1 GiB"]) assert.strictEqual(parseMemory(bad), null);
      assert.strictEqual(ask(7.5, amd), "gpu");
      assert.strictEqual(ask(13.5, amd), "gpu");
      assert.strictEqual(ask(14.5, amd), "partial", "room for the conversation is counted");
      assert.strictEqual(ask(17, amd), "partial");
      assert.strictEqual(ask(50, amd), "too-big");
      assert.strictEqual(ask(17, amd, 4), "too-big");
      assert.strictEqual(ask(7, cpu), "cpu");
      assert.strictEqual(ask(40, cpu), "too-big");
      // Not known is said, never guessed.
      assert.strictEqual(ask(7, null), "unknown");
      assert.strictEqual(ask(7, []), "unknown");
      assert.strictEqual(ask(null, amd), "unknown");
      assert.strictEqual(ask(17, amd, null), "unknown");
      assert.strictEqual(ask(7, [{ backend: "CUDA", memory: null }]), "unknown");
      assert.strictEqual(assessFit(), "unknown");
      const two = [{ backend: "CUDA", memory: "8.0 GiB" }, { backend: "CUDA", memory: "24.0 GiB" }];
      assert.strictEqual(ask(17, two), "gpu", "the larger of two cards");
      assert.strictEqual(ask(25, two), "partial", "memory of two cards is not added up");
      assert.strictEqual(ask(17, [{ backend: "CUDA", memory: "8.0 GiB" }, { backend: "CUDA", memory: null }]), "unknown");
    });

    await check("C3 minimum Ollama version", () => {
      assert.strictEqual(isNewEnough("0.40.8", "0.40.15"), false, "compared as numbers, not text");
      assert.strictEqual(isNewEnough("0.40.15", "0.40.15"), true);
      assert.strictEqual(isNewEnough("0.41.0", "0.40.15"), true);
      assert.strictEqual(isNewEnough("1.0.0", "0.40.15"), true);
      assert.strictEqual(isNewEnough("0.9.9", "0.40.15"), false);
      assert.strictEqual(isNewEnough("v0.40.15-rc1", "0.40.15"), true);
      for (const [have, need] of [[null, "0.40.15"], ["0.40.8", undefined], ["dev", "0.40.15"]]) assert.strictEqual(isNewEnough(have, need), true);
    });

    await check("C4 the same model", () => {
      assert.ok(sameModel("llama3.2", "llama3.2:latest"));
      assert.ok(sameModel("hf.co/Owner/Repo-GGUF:Q4_K_M", "hf.co/owner/repo-gguf:q4_k_m"));
      assert.ok(!sameModel("llama3.2:3b", "llama3.2"));
      assert.ok(!sameModel("someone/llama3.2:3b", "llama3.2:3b"));
    });

    const configDir = path.join(temporary, "Ünï çonfig");
    const file = path.join(configDir, "ai-models.json");
    const start = () => createAiModelCatalogService({ configDir: () => configDir });

    await check("C5 saved models", () => {
      assert.deepStrictEqual(start().getCatalog().saved, []);
      assert.ok(!fs.existsSync(file), "reading creates nothing");
      assert.strictEqual(start().saveModel({ model: " hf.co/owner/repo:Q4_K_M ", note: "  For\nstories  " }).added, true);
      assert.strictEqual(start().saveModel({ model: "tinyllama" }).added, true);
      assert.deepStrictEqual(start().getCatalog().saved, [{ name: "hf.co/owner/repo:Q4_K_M", note: "For stories" }, { name: "tinyllama", note: "" }]);
      const changed = start().saveModel({ model: "HF.co/owner/repo:q4_k_m", note: "x".repeat(500) });
      assert.strictEqual(changed.added, false);
      assert.strictEqual(changed.saved.length, 2);
      assert.strictEqual(changed.saved[0].name, "hf.co/owner/repo:Q4_K_M");
      assert.strictEqual(changed.saved[0].note.length, 200);
      assert.deepStrictEqual(start().removeModel({ model: "tinyllama:latest" }).saved.map((entry) => entry.name), ["hf.co/owner/repo:Q4_K_M"]);
      assert.throws(() => start().removeModel({ model: "tinyllama" }), code("AI_MODEL_NOT_SAVED"));
      assert.deepStrictEqual(fs.readdirSync(configDir), ["ai-models.json"], "no temporary file is left");
    });

    await check("C6 refusals", () => {
      const before = fs.readFileSync(file, "utf8");
      for (const model of ["", null, "http://example.com/x", "../x", "a b", "x".repeat(300)]) assert.throws(() => start().saveModel({ model }), code("OLLAMA_MODEL_INVALID"));
      assert.throws(() => start().saveModel({ model: "example.com/a/b" }), code("OLLAMA_REGISTRY_NOT_ALLOWED"));
      assert.throws(() => start().saveModel({ model: "gemma4:31b-cloud" }), code("AI_MODEL_CLOUD"));
      assert.throws(() => start().saveModel({ model: catalog.models[0].name.toUpperCase() }), code("AI_MODEL_IN_CATALOG"));
      assert.strictEqual(fs.readFileSync(file, "utf8"), before);
      const models = Array.from({ length: 200 }, (_, index) => ({ name: `model-${index}`, note: "" }));
      fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, models }));
      assert.throws(() => start().saveModel({ model: "one-more" }), code("AI_MODELS_FULL"));
      assert.strictEqual(start().saveModel({ model: "model-5", note: "still editable" }).saved[5].note, "still editable");
    });

    await check("C7 a file that can't be used stays as it is", () => {
      for (const text of ["{ broken", "[]", JSON.stringify({ schemaVersion: 2, models: [] }), ""]) {
        fs.writeFileSync(file, text);
        const shown = start().getCatalog();
        assert.ok(shown.savedError && shown.models.length, "the suggestions are still shown, with the reason");
        assert.throws(() => start().saveModel({ model: "tinyllama" }), code("AI_MODELS_UNREADABLE"));
        assert.throws(() => start().removeModel({ model: "tinyllama" }), code("AI_MODELS_UNREADABLE"));
        assert.strictEqual(fs.readFileSync(file, "utf8"), text);
      }
    });

    await check("C8 packaging and permissions", () => {
      const configFiles = require("../package.json").build.files.find((entry) => entry.from === "config").filter;
      assert.ok(configFiles.includes("ai-model-catalog.json"));
      const ipc = fs.readFileSync(path.join(root, "src", "ipc", "ollamaIpc.js"), "utf8");
      const preload = fs.readFileSync(path.join(root, "preload.js"), "utf8");
      for (const channel of ["ollama:getCatalog", "ollama:getMemory", "ollama:saveModel", "ollama:removeSavedModel"]) {
        assert.ok(ipc.includes(`"${channel}"`) && preload.includes(`"${channel}"`), channel);
      }
      for (const channel of ["ollama:saveModel", "ollama:removeSavedModel"]) assert.ok(ipc.includes(`write("${channel}"`), `${channel} is owner-only and audited`);
      const page = fs.readFileSync(path.join(root, "index.html"), "utf8");
      assert.ok(page.indexOf("src/shared/aiModelFit.js") > 0 && page.indexOf("src/shared/aiModelFit.js") < page.indexOf("src/renderer/aiPage.js"));
    });

    if (process.argv.includes("--live")) await check("LIVE sizes and versions match ollama.com", compareWithRegistry);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
  console.log(`ai-model-catalog-smoke: ${passed} passed`);
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
