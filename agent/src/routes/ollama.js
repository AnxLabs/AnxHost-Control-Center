// Build 221: the Ollama servers on this computer and their models. All rules
// (only servers found here, no addresses from a caller, deletion confirmed by
// name) live in src/shared/ollamaService.js. Reads need docker:read, changes
// docker:write, like the other workloads this Agent manages.

const ollama = require("../../../src/shared/ollamaService");

const ROUTES = Object.freeze({
  "POST /api/v1/ollama/models/pull": ["pullModel", 202],
  "POST /api/v1/ollama/pulls/cancel": ["cancelPull", 200],
  "POST /api/v1/ollama/models/test": ["testModel", 200],
  "POST /api/v1/ollama/models/unload": ["unloadModel", 200],
  "POST /api/v1/ollama/models/delete": ["deleteModel", 200],
});

function failure(statusCode, code, message) {
  return { statusCode, body: { error: { code, message } } };
}

function parseBody(request) {
  let body;
  try { body = JSON.parse(request.body || "{}"); } catch { body = null; }
  return body && typeof body === "object" && !Array.isArray(body) ? body : null;
}

async function handleOllama(request, url, service = ollama) {
  try {
    if (request.method === "GET" && url.pathname === "/api/v1/ollama/status") {
      return { statusCode: 200, body: await service.getStatus() };
    }
    const route = ROUTES[`${request.method} ${url.pathname}`];
    if (!route) return failure(404, "NOT_FOUND", "Request failed.");
    const body = parseBody(request);
    if (!body) return failure(400, "INVALID_JSON", "The request is not valid JSON.");
    return { statusCode: route[1], body: await service[route[0]](body) };
  } catch (error) {
    if (/^OLLAMA_/.test(String(error?.code || ""))) return failure(error.statusCode || 400, error.code, error.message);
    return failure(500, "OLLAMA_REQUEST_FAILED", "The Ollama request failed on this computer.");
  }
}

module.exports = { handleOllama };
