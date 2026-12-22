"use strict";

// Build 222: the models the AI page suggests, and the ones the owner saved.
//
// - The suggestions ship with the app (config/ai-model-catalog.json). Names,
//   sizes, licenses and minimum Ollama versions come from ollama.com's own
//   registry; `node scripts/ai-model-catalog-smoke.js --live` compares them.
// - Saved models live in <config>/ai-models.json on this PC: a name and a
//   note, nothing about a computer.
// - Nothing here talks to Ollama. Downloads go through ollamaService.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { isCloudModel } = require("../shared/aiOperations/providers");
const { sameModel } = require("../shared/aiModelFit");
const { validateModelName } = require("../shared/ollamaService");

const SCHEMA_VERSION = 1;
const MAX_SAVED = 200;
const MAX_NOTE = 200;
const CATALOG_PATH = path.join(__dirname, "..", "..", "config", "ai-model-catalog.json");

function catalogError(code, message) {
  return Object.assign(new Error(message), { code });
}

function loadCatalog() {
  return JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8")).models;
}

// Same rule as the other stores: ANXHUB_CONFIG_DIR (isolated QA profiles)
// wins over the profile's config folder.
function defaultConfigDir() {
  if (process.env.ANXHUB_CONFIG_DIR) return process.env.ANXHUB_CONFIG_DIR;
  return path.join(require("electron").app.getPath("userData"), "config");
}

function cleanNote(value) {
  // eslint-disable-next-line no-control-regex
  return (typeof value === "string" ? value : "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, MAX_NOTE);
}

function createAiModelCatalogService({ configDir = defaultConfigDir, now = () => new Date() } = {}) {
  const storePath = () => path.join(configDir(), "ai-models.json");

  // Only a missing file is an empty list. One that can't be read is reported
  // and never written over.
  function readSaved() {
    let text;
    try {
      text = fs.readFileSync(storePath(), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw catalogError("AI_MODELS_UNREADABLE", "Your saved models could not be read. Nothing was changed.");
    }
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* reported below */ }
    if (parsed?.schemaVersion !== SCHEMA_VERSION || !Array.isArray(parsed.models)) {
      throw catalogError("AI_MODELS_UNREADABLE", "Your saved models file (ai-models.json) is damaged or from a newer AnxHost. It was left as it is.");
    }
    return parsed.models.flatMap((entry) => {
      try {
        return [{ name: validateModelName(entry?.name), note: cleanNote(entry?.note) }];
      } catch {
        return [];
      }
    });
  }

  function writeSaved(models) {
    const file = storePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify({ schemaVersion: SCHEMA_VERSION, savedAt: now().toISOString(), models }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
  }

  // The suggestions are shown even when the saved list can't be read.
  function getCatalog() {
    try {
      return { models: loadCatalog(), saved: readSaved(), savedError: null };
    } catch (error) {
      if (error.code !== "AI_MODELS_UNREADABLE") throw error;
      return { models: loadCatalog(), saved: [], savedError: error.message };
    }
  }

  // Saving a name that is already there changes its note.
  function saveModel({ model, note } = {}) {
    const name = validateModelName(model);
    if (isCloudModel(name)) throw catalogError("AI_MODEL_CLOUD", "That is an Ollama cloud model. It runs on ollama.com, not on your computer.");
    if (loadCatalog().some((entry) => sameModel(entry.name, name))) throw catalogError("AI_MODEL_IN_CATALOG", `${name} is already in the list.`);
    const saved = readSaved();
    const existing = saved.findIndex((entry) => sameModel(entry.name, name));
    if (existing < 0 && saved.length >= MAX_SAVED) throw catalogError("AI_MODELS_FULL", `You can save up to ${MAX_SAVED} models.`);
    const entry = { name: existing < 0 ? name : saved[existing].name, note: cleanNote(note) };
    if (existing < 0) saved.push(entry);
    else saved[existing] = entry;
    writeSaved(saved);
    return { saved, added: existing < 0 };
  }

  // Only the entry in the list; a downloaded model stays.
  function removeModel({ model } = {}) {
    const saved = readSaved();
    const left = saved.filter((entry) => !sameModel(entry.name, model));
    if (left.length === saved.length) throw catalogError("AI_MODEL_NOT_SAVED", "That model is no longer in your list.");
    writeSaved(left);
    return { saved: left };
  }

  return { getCatalog, removeModel, saveModel };
}

module.exports = { ...createAiModelCatalogService(), createAiModelCatalogService };
