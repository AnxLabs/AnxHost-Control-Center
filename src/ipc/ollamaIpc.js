"use strict";

const { ipcMain } = require("electron");
const modelCatalog = require("../services/aiModelCatalogService");
const { getSystemMemoryBytes, runOllamaOperation } = require("../services/serviceRouter");
const { audit, requirePermission } = require("../services/securityService");
const { createIpcError } = require("../shared/ipcError");

// Build 221 AI page. Reading the Ollama servers of a computer is docker:read;
// starting Ollama and changing its models is the owner-only docker:write tier
// and is audited. Expected refusals (Ollama stopped, unknown model, an Agent
// that is too old or offline) come back as { ok: false, error }.

const EXPECTED = /^OLLAMA_|^AI_MODEL|^AGENT_|^NODE_|^UNAUTHORIZED$|^AUTHENTICATION_FAILED$|^TIMEOUT$|^NETWORK_ERROR$|^ECONNREFUSED$/;

function text(value, max) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function invoke(operation) {
  return Promise.resolve()
    .then(operation)
    .then((result) => ({ ok: true, ...result }))
    .catch((error) => {
      const code = String(error?.payload?.error?.code || error?.code || "");
      if (EXPECTED.test(code)) return { ok: false, error: { code, message: error?.payload?.error?.message || error.message } };
      throw createIpcError(error, { code: "OLLAMA_REQUEST_FAILED", fallbackMessage: "The Ollama request failed." });
    });
}

// Copied field by field, so nothing else in the payload reaches the service.
function requestFrom(payload) {
  const input = payload && typeof payload === "object" ? payload : {};
  return {
    nodeId: /^[A-Za-z0-9._:-]{1,128}$/.test(String(input.nodeId || "")) ? String(input.nodeId) : null,
    serverId: text(input.serverId, 200),
    model: text(input.model, 250),
    confirm: text(input.confirm, 250),
    pullId: text(input.pullId, 64),
    note: text(input.note, 1000),
    allowInterrupt: input.allowInterrupt === true,
  };
}

function write(channel, action, operation) {
  ipcMain.handle(channel, (_, payload) => invoke(() => {
    const request = requestFrom(payload);
    const target = request.model || request.pullId || request.nodeId || "ollama";
    requirePermission("docker:write", target);
    audit({ action, target });
    return operation(request);
  }));
}

function registerOllamaIpc() {
  ipcMain.handle("ollama:getStatus", (_, payload) => invoke(() => {
    const request = requestFrom(payload);
    requirePermission("docker:read", request.nodeId || "ollama");
    return runOllamaOperation("getStatus", request);
  }));
  write("ollama:start", "ollama.start", (request) => runOllamaOperation("startNative", request));
  write("ollama:pullModel", "ollama.model.pull", (request) => runOllamaOperation("pullModel", request));
  write("ollama:cancelPull", "ollama.model.pull.cancel", (request) => runOllamaOperation("cancelPull", request));
  write("ollama:testModel", "ollama.model.test", (request) => runOllamaOperation("testModel", request));
  write("ollama:unloadModel", "ollama.model.unload", (request) => runOllamaOperation("unloadModel", request));
  write("ollama:deleteModel", "ollama.model.delete", (request) => runOllamaOperation("deleteModel", request));
  // Build 222: the suggestions and the saved models, and the memory of the
  // chosen computer, which the page needs to estimate whether a model fits.
  ipcMain.handle("ollama:getCatalog", () => invoke(() => {
    requirePermission("docker:read", "ollama");
    return modelCatalog.getCatalog();
  }));
  ipcMain.handle("ollama:getMemory", (_, payload) => invoke(async () => {
    const { nodeId } = requestFrom(payload);
    requirePermission("docker:read", nodeId || "ollama");
    return { systemMemoryBytes: await getSystemMemoryBytes({ nodeId: nodeId || undefined }) };
  }));
  write("ollama:saveModel", "ollama.catalog.save", (request) => modelCatalog.saveModel(request));
  write("ollama:removeSavedModel", "ollama.catalog.remove", (request) => modelCatalog.removeModel(request));
}

module.exports = { registerOllamaIpc };
