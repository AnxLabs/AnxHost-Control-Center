// Build 222: will a model fit the computer an Ollama server runs on, and is
// that Ollama new enough for it? An estimate made before a download, from the
// download size and what Ollama itself reported about its GPUs when it
// started. It never says where a model really runs: only a loaded model or
// the Test button can (src/shared/ollamaService.js).
// Side-effect free; the AI page and the Node smokes load the same file.
(function initializeAiModelFit(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.AnxAiModelFit = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function createAiModelFitApi() {
  "use strict";

  const GIB = 1024 ** 3;
  const UNITS = { B: 1, KIB: 1024, MIB: 1024 ** 2, GIB, TIB: 1024 ** 4, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 };
  // A loaded model also needs room for the conversation and Ollama's buffers.
  const OVERHEAD = 1.1;
  const EXTRA_BYTES = GIB;
  // The system and other programs keep the rest of the memory.
  const USABLE_MEMORY = 0.75;

  // "15.9 GiB", the way Ollama writes it in its start log.
  function parseMemory(value) {
    const match = /^\s*(\d+(?:\.\d+)?)\s*([KMGT]?I?B)\s*$/i.exec(String(value ?? ""));
    const bytes = match ? Number(match[1]) * UNITS[match[2].toUpperCase()] : 0;
    return bytes > 0 ? bytes : null;
  }

  function neededBytes(sizeBytes) {
    const size = Number(sizeBytes);
    return Number.isFinite(size) && size > 0 ? size * OVERHEAD + EXTRA_BYTES : null;
  }

  // "gpu", "partial", "cpu", "too-big" or "unknown". `compute` is the list
  // Ollama reported (null: not reported). With several GPUs only the largest
  // counts, because Ollama's own choice between them is not known here.
  function assessFit({ sizeBytes, compute, systemMemoryBytes } = {}) {
    const needed = neededBytes(sizeBytes);
    if (!needed || !Array.isArray(compute) || !compute.length) return "unknown";
    const gpus = compute.filter((device) => device?.backend !== "CPU");
    const memories = gpus.map((device) => parseMemory(device?.memory));
    // A GPU whose memory was not reported could be the one that fits.
    if (memories.some((bytes) => bytes && needed <= bytes)) return "gpu";
    if (memories.some((bytes) => !bytes)) return "unknown";
    const system = Number(systemMemoryBytes);
    if (!Number.isFinite(system) || system <= 0) return "unknown";
    const largest = Math.max(0, ...memories);
    if (needed > largest + system * USABLE_MEMORY) return "too-big";
    return gpus.length ? "partial" : "cpu";
  }

  function versionParts(value) {
    const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(value ?? "").trim());
    return match ? [Number(match[1]), Number(match[2]), Number(match[3] || 0)] : null;
  }

  // false only when both versions are known and the installed one is older.
  function isNewEnough(installed, required) {
    const have = versionParts(installed);
    const need = versionParts(required);
    if (!have || !need) return true;
    for (let index = 0; index < 3; index += 1) {
      if (have[index] !== need[index]) return have[index] > need[index];
    }
    return true;
  }

  // "llama3.2" and "llama3.2:latest" are the same model to Ollama, and so are
  // names that differ only in case.
  function sameModel(left, right) {
    const key = (name) => {
      const text = String(name || "").trim().toLowerCase();
      return text.split("/").pop().includes(":") ? text : `${text}:latest`;
    };
    return key(left) === key(right);
  }

  return Object.freeze({ assessFit, isNewEnough, parseMemory, sameModel });
});
