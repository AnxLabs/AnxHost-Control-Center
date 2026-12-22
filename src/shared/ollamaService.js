"use strict";

// Build 221: the Ollama servers on one computer and their models. Shared by
// the Agent (agent/src/routes/ollama.js) and the desktop app when it manages
// this PC directly, like src/shared/dockerService.js.
//
// Rules:
//   * Existing native installations first. Nothing here installs, configures
//     or stops Ollama; a container is only another server in the same list.
//   * Only servers on this computer. A server is found here and named by id
//     ("native" or "docker:<container>"); a caller can never send an address,
//     so a request cannot be steered to another host.
//   * Say only what was measured. GPU or CPU comes from what Ollama reports for
//     a loaded model, the backend (ROCm, CUDA, Vulkan) from Ollama's own start
//     log. Neither is guessed from the name of the graphics card, because the
//     same card can work on one start and fall back to the CPU on the next.
//   * A model is never unloaded or deleted unless that exact model was asked
//     for: other programs may share this Ollama.

const childProcess = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { isCloudModel, isThisPcAddress } = require("./aiOperations/providers");

const DEFAULT_PORT = 11434;
const REQUEST_TIMEOUT_MS = 5000;
const UNLOAD_TIMEOUT_MS = 30 * 1000;
// Loading a large model from disk takes a while. Below the Agent's 2 minute
// limit for one request, so the reason reaches the app.
const TEST_TIMEOUT_MS = 110 * 1000;
const COMMAND_TIMEOUT_MS = 4000;
const PULL_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_PULL_LINE = 64 * 1024;
const LOG_HEAD_BYTES = 256 * 1024;
const COMPUTE_CACHE_MS = 5 * 60 * 1000;
const MAX_ACTIVE_PULLS = 2;
const MAX_FINISHED_PULLS = 20;
const MAX_MODELS = 500;
const CONTAINER_IMAGE = /(?:^|\/)ollama(?::[^/]*)?(?:@sha256:[a-f0-9]+)?$/i;
const MODEL_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MODEL_TAG = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
// A name with three parts names the registry it is downloaded from.
const MODEL_REGISTRIES = new Set(["registry.ollama.ai", "ollama.com", "hf.co", "huggingface.co"]);

function ollamaError(code, message, statusCode = 400) {
  return Object.assign(new Error(message), { code, statusCode });
}

// "llama3.2", "llama3.2:3b", "someone/model:tag", "hf.co/org/repo:Q4_K_M".
function validateModelName(value) {
  const name = typeof value === "string" ? value.trim() : "";
  const invalid = () => ollamaError("OLLAMA_MODEL_INVALID", "Enter a model name such as llama3.2:3b.");
  const segments = name.split("/");
  if (!name || name.length > 250 || segments.length > 3) throw invalid();
  const last = segments.pop();
  const [model, tag, ...rest] = last.split(":");
  if (rest.length || !MODEL_SEGMENT.test(model) || (tag !== undefined && !MODEL_TAG.test(tag))) throw invalid();
  if (segments.some((segment) => !MODEL_SEGMENT.test(segment))) throw invalid();
  if (segments.length === 2 && !MODEL_REGISTRIES.has(segments[0].toLowerCase())) {
    throw ollamaError("OLLAMA_REGISTRY_NOT_ALLOWED", "AnxHost downloads models from ollama.com and Hugging Face (hf.co) only.");
  }
  return name;
}

// OLLAMA_HOST the way Ollama reads it: host, :port, host:port, [v6]:port or a
// URL. `all` means every network address; it is reached through loopback.
function parseOllamaHost(value) {
  let text = String(value || "").trim().replace(/^["']|["']$/g, "");
  let port = DEFAULT_PORT;
  let protocol = "http:";
  const scheme = /^(https?):\/\//i.exec(text);
  if (scheme) {
    protocol = `${scheme[1].toLowerCase()}:`;
    port = protocol === "https:" ? 443 : 80;
    text = text.slice(scheme[0].length);
  }
  text = text.replace(/\/.*$/, "");
  let host = text;
  const bracketed = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(text);
  const plain = /^([^:]*):(\d{1,5})$/.exec(text);
  let portText = null;
  if (bracketed) [, host, portText] = bracketed;
  else if (plain) [, host, portText] = plain;
  if (portText) port = Number(portText);
  if (!(port >= 1 && port <= 65535) || /[\s@\\?#]/.test(host)) return null;
  host = host || "127.0.0.1";
  const all = host === "0.0.0.0" || host === "::" || host === "*";
  return { protocol, host: all ? "127.0.0.1" : host, port, all };
}

function originOf({ protocol = "http:", host, port }) {
  return `${protocol}//${host.includes(":") ? `[${host}]` : host}:${port}`;
}

function isLoopback(host) {
  return isThisPcAddress(host, {});
}

// "127.0.0.1:11434->11434/tcp, [::]:11434->11434/tcp" -> where the container's
// own Ollama port can be reached on this computer, IPv4 first.
function readPublishedOllamaPort(rawPorts) {
  const published = [...String(rawPorts || "").matchAll(/(\d{1,3}(?:\.\d{1,3}){3}|\[[^\]]*\]|::):(\d{1,5})->11434\/tcp/g)]
    .map(([, address, port]) => ({ address: address.replace(/^\[|\]$/g, ""), port: Number(port) }));
  const entry = published.find((candidate) => !candidate.address.includes(":")) || published[0];
  if (!entry) return null;
  const all = entry.address === "0.0.0.0" || entry.address === "::";
  return { protocol: "http:", host: all ? "127.0.0.1" : entry.address, port: entry.port, all };
}

// Ollama writes one line for each device it will use when it starts:
//   msg="inference compute" id=0 library=ROCm ... description="AMD Radeon ..."
// Only the lines of the last start in the text count. With `port`, that start
// must be the server on that port: a second Ollama started by hand writes no
// log here, and the other one's log says nothing about it.
function parseInferenceCompute(text, { port = null } = {}) {
  const lines = String(text || "").split(/\r?\n/);
  let start = 0;
  lines.forEach((line, index) => { if (/msg="Listening on /.test(line)) start = index; });
  if (port && !new RegExp(`msg="Listening on \\S+:${port}[ "]`).test(lines[start])) return null;
  const field = (line, name) => {
    const match = new RegExp(`(?:^|\\s)${name}=(?:"([^"]*)"|(\\S+))`).exec(line);
    return match ? String(match[1] ?? match[2] ?? "").slice(0, 80) : "";
  };
  const devices = lines.slice(start)
    .filter((line) => line.includes('msg="inference compute"'))
    .map((line) => {
      const library = field(line, "library");
      return {
        backend: library.toLowerCase() === "cpu" ? "CPU" : library || "Unknown",
        name: field(line, "description") || field(line, "name") || null,
        memory: field(line, "total") || null,
      };
    });
  return devices.length ? devices.slice(0, 16) : null;
}

// "gpu", "cpu" or "mixed", from the share of the loaded model in GPU memory.
function describeProcessor(size, sizeVram) {
  const total = Number(size);
  const vram = Number(sizeVram);
  if (!(total > 0) || !Number.isFinite(vram) || vram < 0) return { processor: "unknown", gpuPercent: null };
  if (vram === 0) return { processor: "cpu", gpuPercent: 0 };
  if (vram >= total) return { processor: "gpu", gpuPercent: 100 };
  // Never round a partly offloaded model up to 100%.
  return { processor: "mixed", gpuPercent: Math.min(99, Math.max(1, Math.round((vram / total) * 100))) };
}

function shortText(value, max = 80) {
  return typeof value === "string" && value ? value.slice(0, max) : null;
}

// A web address in one of Ollama's errors can be a temporary signed link,
// longer than the reason that follows it. Only a short, plain address is kept.
function shortenAddress(address) {
  const [, link, ending] = /^(.*?)([:;,.)\]]*)$/.exec(address);
  try {
    const url = new URL(link);
    const plain = !url.search && !url.username && !url.password && link.length <= 80;
    return `${plain ? link : `${url.protocol}//${url.host}/…`}${ending}`;
  } catch {
    return `(web address)${ending}`;
  }
}

// Ollama's own words, short enough to show. Null when it gave no reason.
function readOllamaReason(value, max = 400) {
  if (typeof value !== "string") return null;
  const reason = value.replace(/https?:\/\/[^\s"'<>]+/gi, shortenAddress).replace(/\s+/g, " ").trim();
  return reason.length > max ? `${reason.slice(0, max - 1)}…` : reason || null;
}

// A download fails like this when the computer running Ollama cannot reach the
// server that holds the model. The rest of Go's message only makes sense to
// its programmers, so it comes last.
function describePullFailure(value) {
  const reason = readOllamaReason(value, 1000);
  const network = reason && /\b(?:dial tcp|lookup \S+:|read tcp|write tcp|TLS handshake timeout)[^]*$/i.exec(reason)?.[0];
  if (!network) return readOllamaReason(value);
  const ipv6 = /^dial tcp \[/i.test(network);
  return `Ollama could not reach the download server${ipv6 ? " over IPv6" : ""}. Check that computer's internet connection, then download it again. Ollama said: ${readOllamaReason(network, 200)}`;
}

function sizeOf(value) {
  return Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;
}

function normalizeModels(payload) {
  return (Array.isArray(payload?.models) ? payload.models : []).slice(0, MAX_MODELS).map((entry) => {
    const name = shortText(entry?.name || entry?.model, 250);
    return name && {
      name,
      sizeBytes: sizeOf(entry.size),
      parameters: shortText(entry.details?.parameter_size, 40),
      quantization: shortText(entry.details?.quantization_level, 40),
      modifiedAt: shortText(entry.modified_at, 40),
      // A cloud model is only a pointer here; it runs on ollama.com.
      cloud: Boolean(entry.remote_host) || isCloudModel(name),
    };
  }).filter(Boolean);
}

function normalizeLoaded(payload) {
  return (Array.isArray(payload?.models) ? payload.models : []).slice(0, 50).map((entry) => {
    const name = shortText(entry?.name || entry?.model, 250);
    return name && {
      name,
      sizeBytes: sizeOf(entry.size),
      gpuBytes: Number.isFinite(Number(entry.size_vram)) ? Number(entry.size_vram) : null,
      ...describeProcessor(entry.size, entry.size_vram),
      expiresAt: shortText(entry.expires_at, 40),
    };
  }).filter(Boolean);
}

function defaultRun(command, args) {
  return new Promise((resolve) => {
    try {
      childProcess.execFile(command, args, { timeout: COMMAND_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        resolve({ ok: !error, stdout: String(stdout || "") });
      });
    } catch {
      resolve({ ok: false, stdout: "" });
    }
  });
}

async function readHead(filePath, bytes = LOG_HEAD_BYTES) {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
}

function createOllamaService({
  platform = process.platform,
  env = process.env,
  interfaces = () => os.networkInterfaces(),
  fetchImpl = (...args) => globalThis.fetch(...args),
  run = defaultRun,
  fileExists = (file) => fs.existsSync(file),
  readLogHead = readHead,
  docker = null,
  spawnApp = (file) => childProcess.spawn(file, [], { detached: true, stdio: "ignore", windowsHide: true }),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  pullIdleTimeoutMs = PULL_IDLE_TIMEOUT_MS,
} = {}) {
  const pulls = new Map();
  const computeCache = new Map();
  const dockerApi = () => docker || require("./dockerService");

  // --- Talking to one server ----------------------------------------------

  // Redirects are refused: an answer must come from the server that was found.
  async function request(origin, pathname, { method = "GET", body, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    let response;
    let text;
    try {
      response = await fetchImpl(`${origin}${pathname}`, {
        method,
        redirect: "error",
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const declared = Number(response.headers?.get?.("content-length"));
      if (declared > MAX_RESPONSE_BYTES) throw ollamaError("OLLAMA_RESPONSE_INVALID", "Ollama's answer was too large.", 502);
      text = await response.text();
    } catch (error) {
      if (error?.code === "OLLAMA_RESPONSE_INVALID") throw error;
      const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
      throw ollamaError(timedOut ? "OLLAMA_TIMEOUT" : "OLLAMA_UNREACHABLE", timedOut ? "Ollama did not answer in time." : "Ollama is not running.", 503);
    }
    if (text.length > MAX_RESPONSE_BYTES) throw ollamaError("OLLAMA_RESPONSE_INVALID", "Ollama's answer was too large.", 502);
    let payload = null;
    try { payload = text ? JSON.parse(text) : {}; } catch { /* handled below */ }
    if (response.status === 404 && method !== "GET") throw ollamaError("OLLAMA_MODEL_NOT_FOUND", "That model is not installed.", 404);
    if (!response.ok) throw ollamaError("OLLAMA_REQUEST_FAILED", `Ollama refused the request: ${readOllamaReason(payload?.error, 300) || `status ${response.status}`}`, 502);
    if (!payload || typeof payload !== "object") throw ollamaError("OLLAMA_RESPONSE_INVALID", "The program at that address did not answer like Ollama.", 502);
    return payload;
  }

  // --- Finding servers ----------------------------------------------------

  function nativeInstallPath() {
    const candidates = platform === "win32"
      ? [env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, "Programs", "Ollama", "ollama.exe")]
      : ["/usr/local/bin/ollama", "/usr/bin/ollama", "/opt/homebrew/bin/ollama"];
    return candidates.filter(Boolean).find((file) => fileExists(file)) || null;
  }

  // The Linux installer runs Ollama as a systemd service with its own
  // settings. Only OLLAMA_HOST is taken from them; the rest may be private.
  async function readSystemdService() {
    if (platform !== "linux") return null;
    const result = await run("systemctl", ["show", "ollama.service", "--property=LoadState,ActiveEnterTimestamp,Environment"]);
    if (!result.ok || !/^LoadState=loaded$/m.test(result.stdout)) return null;
    const environment = /^Environment=(.*)$/m.exec(result.stdout)?.[1] || "";
    return {
      host: /(?:^|[\s"])OLLAMA_HOST=([^\s"]+)/.exec(environment)?.[1] || "",
      startedAt: /^ActiveEnterTimestamp=(.+)$/m.exec(result.stdout)?.[1] || null,
    };
  }

  async function findNative() {
    const service = await readSystemdService();
    const configured = (service && service.host) || env.OLLAMA_HOST || "";
    const parsed = parseOllamaHost(configured);
    // OLLAMA_HOST can also point this computer's ollama command at a server
    // elsewhere. That one is not this computer's to manage.
    const elsewhere = Boolean(parsed) && !isThisPcAddress(parsed.host, interfaces());
    const target = !parsed || elsewhere ? parseOllamaHost("") : parsed;
    return { id: "native", kind: "native", name: "Ollama", target, elsewhere, service, installed: Boolean(service) || Boolean(nativeInstallPath()) };
  }

  async function findContainers() {
    let listed;
    try {
      listed = await dockerApi().getDockerContainers({ stats: false });
    } catch {
      return [];
    }
    return (listed?.containers || [])
      .filter((container) => container?.name && CONTAINER_IMAGE.test(String(container.image || "")))
      .map((container) => ({
        id: `docker:${container.name}`,
        kind: "docker",
        name: container.name,
        image: container.image,
        containerRunning: /^(running|up)/i.test(String(container.state || container.status || "")),
        target: readPublishedOllamaPort(container.rawPorts),
      }));
  }

  async function findServers() {
    const [native, containers] = await Promise.all([findNative(), findContainers()]);
    // A container published where the native server would be answers for it.
    const takenByContainer = containers.some((entry) => entry.containerRunning && entry.target
      && entry.target.port === native.target.port
      && (entry.target.all || entry.target.host === native.target.host));
    return { native, containers, takenByContainer };
  }

  // --- What Ollama says it computes on ------------------------------------

  async function readComputeLog(server) {
    if (server.kind === "docker") {
      return (await dockerApi().getContainerLogs(server.name, { tail: 5000 }))?.logs || "";
    }
    // Ollama starts a new server.log each time, so the start is at the top.
    if (platform === "win32" && env.LOCALAPPDATA) return readLogHead(path.win32.join(env.LOCALAPPDATA, "Ollama", "server.log"));
    if (platform === "linux" && server.service) {
      const result = await run("journalctl", ["--unit=ollama.service", "--boot", "--output=cat", "--no-pager", "--lines=200", "--grep=inference compute|Listening on"]);
      return result.ok ? result.stdout : "";
    }
    return "";
  }

  // null means Ollama's log could not be read or says nothing: not reported.
  async function readCompute(server) {
    const key = `${server.id}|${server.target.port}|${server.service?.startedAt || ""}`;
    const cached = computeCache.get(key);
    if (cached && now() - cached.at < COMPUTE_CACHE_MS) return cached.devices;
    const devices = parseInferenceCompute(await Promise.resolve(readComputeLog(server)).catch(() => ""), server.kind === "native" ? { port: server.target.port } : {});
    // Just after a start the line may not be there yet, so only a result is kept.
    if (devices) computeCache.set(key, { at: now(), devices });
    return devices;
  }

  async function describeServer(server) {
    const summary = {
      id: server.id,
      kind: server.kind,
      name: server.name,
      image: server.image || null,
      address: server.target ? originOf(server.target) : null,
      // Ollama has no sign-in, so who can reach it matters.
      sharedOnNetwork: server.target ? server.target.all || !isLoopback(server.target.host) : false,
      state: "stopped",
      message: null,
      version: null,
      models: [],
      loaded: [],
      compute: null,
    };
    if (server.kind === "docker" && !server.containerRunning) return summary;
    if (!server.target) return { ...summary, state: "unreachable", message: "This container does not publish Ollama's port, so AnxHost cannot manage its models." };
    const origin = originOf(server.target);
    try {
      const version = await request(origin, "/api/version");
      if (typeof version.version !== "string") throw ollamaError("OLLAMA_RESPONSE_INVALID", "The program at that address did not answer like Ollama.", 502);
      summary.version = shortText(version.version, 40);
    } catch (error) {
      if (error.code === "OLLAMA_UNREACHABLE") {
        return server.kind === "docker" ? { ...summary, state: "unreachable", message: "The container is running but Ollama does not answer yet." } : summary;
      }
      return { ...summary, state: "unreachable", message: error.message };
    }
    const [tags, loaded, compute] = await Promise.allSettled([
      request(origin, "/api/tags"),
      request(origin, "/api/ps"),
      readCompute(server),
    ]);
    return {
      ...summary,
      state: "running",
      message: tags.status === "rejected" ? `The model list could not be read. ${tags.reason.message}` : null,
      modelsKnown: tags.status === "fulfilled",
      loadedKnown: loaded.status === "fulfilled",
      models: tags.status === "fulfilled" ? normalizeModels(tags.value) : [],
      loaded: loaded.status === "fulfilled" ? normalizeLoaded(loaded.value) : [],
      compute: compute.status === "fulfilled" ? compute.value : null,
    };
  }

  async function getStatus() {
    const { native, containers, takenByContainer } = await findServers();
    const [nativeStatus, ...containerStatus] = await Promise.all([
      takenByContainer ? null : describeServer(native),
      ...containers.map(describeServer),
    ]);
    const servers = containerStatus;
    if (nativeStatus && (native.installed || nativeStatus.state !== "stopped")) {
      servers.unshift({
        ...nativeStatus,
        canStart: nativeStatus.state === "stopped" && Boolean(nativeAppPath()),
        message: nativeStatus.message || (native.elsewhere ? "OLLAMA_HOST on this computer points to another computer, so the default local address is shown here." : null),
      });
    }
    return { servers, pulls: listPulls(), checkedAt: new Date(now()).toISOString() };
  }

  async function resolveServer(serverId) {
    const { native, containers, takenByContainer } = await findServers();
    const server = serverId === "native" ? (takenByContainer ? null : native) : containers.find((entry) => entry.id === serverId);
    if (!server) throw ollamaError("OLLAMA_SERVER_NOT_FOUND", "That Ollama server is no longer on this computer.", 404);
    if (!server.target) throw ollamaError("OLLAMA_UNREACHABLE", "This container does not publish Ollama's port.", 503);
    return server;
  }

  // --- Starting an installed Ollama (Windows, this PC) ----------------------

  function nativeAppPath() {
    if (platform !== "win32" || !env.LOCALAPPDATA) return null;
    const file = path.win32.join(env.LOCALAPPDATA, "Programs", "Ollama", "ollama app.exe");
    return fileExists(file) ? file : null;
  }

  // Opens the installed Ollama app, exactly as its own startup shortcut does.
  async function startNative({ attempts = 20, delayMs = 1000 } = {}) {
    const app = nativeAppPath();
    if (!app) throw ollamaError("OLLAMA_START_UNSUPPORTED", "Start Ollama on that computer, then refresh.", 409);
    const server = await resolveServer("native");
    const origin = originOf(server.target);
    const answers = () => request(origin, "/api/version", { timeoutMs: 2000 }).then(() => true, () => false);
    if (await answers()) return { started: false, running: true };
    let failed = null;
    const child = spawnApp(app);
    child.once?.("error", (error) => { failed = error; });
    child.unref?.();
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      await sleep(delayMs);
      if (failed) break;
      if (await answers()) return { started: true, running: true };
    }
    throw ollamaError("OLLAMA_START_FAILED", "Ollama was opened but does not answer yet. Open the Ollama app to see why, then refresh.", 504);
  }

  // --- Models ---------------------------------------------------------------

  function publicPull(pull) {
    const { controller: _controller, layers: _layers, ...rest } = pull;
    return rest;
  }

  function listPulls() {
    return [...pulls.values()].map(publicPull).reverse();
  }

  function trimPulls() {
    const finished = [...pulls.values()].filter((pull) => pull.state !== "downloading");
    finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_PULLS)).forEach((pull) => pulls.delete(pull.id));
  }

  function applyPullLine(pull, line) {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event?.error) throw ollamaError("OLLAMA_PULL_FAILED", describePullFailure(event.error) || "Ollama stopped the download without giving a reason.", 502);
    if (typeof event?.status === "string") pull.step = event.status.slice(0, 120);
    if (event?.status === "success") pull.state = "complete";
    if (typeof event?.digest === "string" && Number(event.total) > 0) {
      pull.layers.set(event.digest, { total: Number(event.total), completed: Number(event.completed) || 0 });
      let total = 0;
      let completed = 0;
      for (const layer of pull.layers.values()) {
        total += layer.total;
        completed += Math.min(layer.completed, layer.total);
      }
      pull.totalBytes = total;
      pull.completedBytes = completed;
    }
  }

  async function runPull(pull, origin) {
    let idleTimer = null;
    let stalled = false;
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { stalled = true; pull.controller.abort(); }, pullIdleTimeoutMs);
      idleTimer.unref?.();
    };
    try {
      armIdle();
      const response = await fetchImpl(`${origin}/api/pull`, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: pull.model, stream: true }),
        signal: pull.controller.signal,
      });
      if (!response.ok || !response.body) {
        const reply = await response.text().catch(() => "");
        let reason = "";
        try { reason = JSON.parse(reply).error; } catch { /* no reason given */ }
        throw ollamaError("OLLAMA_PULL_FAILED", describePullFailure(reason) || `Ollama refused the download (status ${response.status}).`, 502);
      }
      const decoder = new TextDecoder();
      let buffered = "";
      for await (const chunk of response.body) {
        armIdle();
        buffered += decoder.decode(chunk, { stream: true });
        const lines = buffered.split("\n");
        buffered = lines.pop();
        if (buffered.length > MAX_PULL_LINE) throw ollamaError("OLLAMA_RESPONSE_INVALID", "Ollama's progress report could not be read.", 502);
        lines.filter((line) => line.trim()).forEach((line) => applyPullLine(pull, line));
      }
      if (buffered.trim()) applyPullLine(pull, buffered);
      // The stream can end without "success" when Ollama is stopped.
      if (pull.state !== "complete") throw ollamaError("OLLAMA_PULL_FAILED", "The download stopped before it was finished. Download it again to continue.", 502);
    } catch (error) {
      if (pull.state !== "complete") {
        const cancelled = pull.cancelRequested && !stalled;
        pull.state = cancelled ? "cancelled" : "failed";
        pull.error = cancelled ? null
          : stalled ? "The download stopped making progress. Download it again to continue."
            : error?.code ? error.message : "The connection to Ollama was lost. Download it again to continue.";
      }
    } finally {
      clearTimeout(idleTimer);
      pull.finishedAt = new Date(now()).toISOString();
      trimPulls();
    }
  }

  async function pullModel({ serverId, model } = {}) {
    const name = validateModelName(model);
    if (isCloudModel(name)) throw ollamaError("OLLAMA_CLOUD_MODEL", "That is an Ollama cloud model. It runs on ollama.com, not on your computer.");
    const server = await resolveServer(serverId);
    const origin = originOf(server.target);
    await request(origin, "/api/version");
    // Checked after the last wait, so two quick clicks cannot both pass.
    const active = [...pulls.values()].filter((pull) => pull.state === "downloading");
    const same = active.find((pull) => pull.serverId === server.id && pull.model === name);
    if (same) return { pull: publicPull(same) };
    if (active.length >= MAX_ACTIVE_PULLS) throw ollamaError("OLLAMA_PULL_LIMIT", `${MAX_ACTIVE_PULLS} downloads are already running on this computer. Wait for one to finish.`, 409);
    const pull = {
      id: crypto.randomUUID(),
      serverId: server.id,
      model: name,
      state: "downloading",
      step: "starting",
      totalBytes: null,
      completedBytes: null,
      error: null,
      cancelRequested: false,
      startedAt: new Date(now()).toISOString(),
      finishedAt: null,
      layers: new Map(),
      controller: new AbortController(),
    };
    pulls.set(pull.id, pull);
    runPull(pull, origin);
    return { pull: publicPull(pull) };
  }

  // Ollama stops a download when its connection closes and keeps what it has.
  function cancelPull({ pullId } = {}) {
    const pull = pulls.get(String(pullId || ""));
    if (!pull) throw ollamaError("OLLAMA_PULL_NOT_FOUND", "That download is no longer listed.", 404);
    if (pull.state === "downloading") {
      pull.cancelRequested = true;
      pull.controller.abort();
    }
    return { pull: publicPull(pull) };
  }

  async function unloadModel({ serverId, model } = {}) {
    const name = validateModelName(model);
    const server = await resolveServer(serverId);
    await request(originOf(server.target), "/api/generate", { method: "POST", body: { model: name, keep_alive: 0, stream: false }, timeoutMs: UNLOAD_TIMEOUT_MS });
    return { model: name, unloaded: true };
  }

  // Asks the model for one short answer and reports where it ran and how fast.
  // Loading it can push out, or restart, a model another program is using, so
  // with anything in memory the caller must have agreed to that.
  async function testModel({ serverId, model, allowInterrupt = false } = {}) {
    const name = validateModelName(model);
    if (isCloudModel(name)) throw ollamaError("OLLAMA_CLOUD_MODEL", "That is an Ollama cloud model. It runs on ollama.com, not on your computer.");
    const server = await resolveServer(serverId);
    const origin = originOf(server.target);
    const before = normalizeLoaded(await request(origin, "/api/ps"));
    if (before.length && allowInterrupt !== true) {
      throw ollamaError("OLLAMA_MODELS_IN_MEMORY", `In memory now: ${before.map((entry) => entry.name).join(", ")}.`, 409);
    }
    // Keep a model that was already loaded for as long as it had left; Ollama
    // would otherwise shorten the time another program asked for.
    const remaining = Math.round((Date.parse(before.find((entry) => entry.name === name)?.expiresAt || "") - now()) / 1000);
    const keepAlive = remaining > 365 * 24 * 3600 ? -1 : Math.max(120, remaining || 0);
    const reply = await request(origin, "/api/generate", {
      method: "POST",
      body: { model: name, prompt: "Reply with one short, friendly sentence.", stream: false, keep_alive: keepAlive === -1 ? -1 : `${keepAlive}s`, options: { num_predict: 48 } },
      timeoutMs: TEST_TIMEOUT_MS,
    });
    const used = await request(origin, "/api/ps").then((payload) => normalizeLoaded(payload).find((entry) => entry.name === name), () => null);
    const seconds = Number(reply.eval_duration) / 1e9;
    return {
      model: name,
      reply: shortText(String(reply.response || "").trim(), 300),
      tokensPerSecond: seconds > 0 && Number(reply.eval_count) > 0 ? Math.round((Number(reply.eval_count) / seconds) * 10) / 10 : null,
      loadSeconds: Number(reply.load_duration) > 0 ? Math.round(Number(reply.load_duration) / 1e8) / 10 : null,
      processor: used?.processor || "unknown",
      gpuPercent: used?.gpuPercent ?? null,
    };
  }

  // `confirm` must repeat the model's name: the window's dialog is
  // presentation, this is the check.
  async function deleteModel({ serverId, model, confirm } = {}) {
    const name = validateModelName(model);
    if (confirm !== name) throw ollamaError("OLLAMA_DELETE_NOT_CONFIRMED", "Confirm which model to delete.");
    const server = await resolveServer(serverId);
    if ([...pulls.values()].some((pull) => pull.state === "downloading" && pull.serverId === server.id && pull.model === name)) {
      throw ollamaError("OLLAMA_MODEL_BUSY", "That model is being downloaded. Cancel the download first.", 409);
    }
    // Older Ollama versions read "name", newer ones "model".
    await request(originOf(server.target), "/api/delete", { method: "DELETE", body: { model: name, name }, timeoutMs: UNLOAD_TIMEOUT_MS });
    return { model: name, deleted: true };
  }

  return { getStatus, startNative, pullModel, cancelPull, testModel, unloadModel, deleteModel };
}

let shared = null;
function service() {
  if (!shared) shared = createOllamaService();
  return shared;
}

module.exports = {
  createOllamaService,
  describeProcessor,
  parseInferenceCompute,
  parseOllamaHost,
  readPublishedOllamaPort,
  validateModelName,
  getStatus: () => service().getStatus(),
  startNative: () => service().startNative(),
  pullModel: (payload) => service().pullModel(payload),
  cancelPull: (payload) => service().cancelPull(payload),
  testModel: (payload) => service().testModel(payload),
  unloadModel: (payload) => service().unloadModel(payload),
  deleteModel: (payload) => service().deleteModel(payload),
};
