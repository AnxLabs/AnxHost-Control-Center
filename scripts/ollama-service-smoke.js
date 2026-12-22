#!/usr/bin/env node
"use strict";

// Build 221: Ollama servers, models and GPU choices. Every Ollama here is a
// stand-in HTTP server on a random loopback port; the real one on this
// computer (port 11434) is never contacted.
//
//   O1  OLLAMA_HOST is read the way Ollama reads it
//   O2  model names; only known registries; no addresses
//   O3  the backend comes from Ollama's own start log, last start only
//       (the AMD and CPU lines are copied from a real Windows log)
//   O4  GPU, CPU and mixed are told apart; never rounded up to 100%
//   O5  status of a native server; nothing is claimed without a log
//   O6  Linux: only OLLAMA_HOST is taken from the systemd service
//   O7  OLLAMA_HOST of another computer is never contacted
//   O8  Docker: published port, stopped, unpublished, not listed twice
//   O9  stopped and foreign programs are told apart
//   O10 download: progress, success, a stream that ends early, refusal, cancel
//   O11 unload and delete touch only the named, confirmed model
//   O12 the Agent route and its permissions
//   O13 GPU choices: fixed arguments, refused without a grant, per platform
//   O14 Marketplace: template, image per GPU, kept by an update
//   O16 errors: the reason is kept, signed links are not shown (the first
//       message is a real one, with a made-up signature)
//   O15 a test never disturbs a model in memory without agreement

const assert = require("assert");
const http = require("http");
const { createOllamaService, describeProcessor, parseInferenceCompute, parseOllamaHost, readPublishedOllamaPort, validateModelName } = require("../src/shared/ollamaService");
const { GPU_PROFILES, findGpuProblem, readContainerGpu, readGpuChoice } = require("../src/shared/dockerGpu");

const AMD_LOG = [
  'time=2026-12-11T07:28:30.403-07:00 level=INFO source=routes.go:2512 msg="Listening on 100.64.0.5:11434 (version 0.40.8)"',
  'time=2026-12-11T07:28:50.760-07:00 level=INFO source=types.go:32 msg="inference compute" id=0 filter_id=0 library=ROCm compute=gfx1200 name=ROCm0 description="AMD Radeon RX 9060 XT" libdirs=ollama,rocm_v7_1 driver=0.0 pci_id=0000:2d:00.0 type=discrete total="15.9 GiB" available="15.8 GiB"',
].join("\n");
const CPU_LOG = [
  'time=2026-11-19T00:29:27.958-07:00 level=INFO source=routes.go:2512 msg="Listening on 100.64.0.5:11434 (version 0.40.8)"',
  'time=2026-11-19T00:29:30.096-07:00 level=INFO source=types.go:50 msg="inference compute" id=cpu library=cpu compute="" name=cpu description=cpu libdirs=ollama driver="" pci_id="" type="" total="47.9 GiB" available="10.4 GiB"',
].join("\n");

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

async function fakeOllama(handlers = {}) {
  const calls = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const parsed = body ? JSON.parse(body) : null;
      calls.push({ route: `${request.method} ${request.url}`, body: parsed });
      const handler = handlers[`${request.method} ${request.url}`];
      if (handler) return handler(response, parsed, request);
      const replies = {
        "GET /api/version": { version: "0.40.8" },
        "GET /api/tags": { models: [
          { name: "llama3.2:3b", size: 2019393189, modified_at: "2026-12-01T00:00:00Z", details: { parameter_size: "3.2B", quantization_level: "Q4_K_M" } },
          { name: "gemma4:31b-cloud", size: 300, details: {} },
        ] },
        "GET /api/ps": { models: [{ name: "llama3.2:3b", size: 1000, size_vram: 1000 }] },
        "POST /api/generate": { done: true, done_reason: "unload" },
      };
      const reply = replies[`${request.method} ${request.url}`];
      response.writeHead(reply ? 200 : 404, { "content-type": "application/json" });
      response.end(JSON.stringify(reply || { error: "not found" }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { port, calls, host: `127.0.0.1:${port}`, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }) };
}

const noDocker = { getDockerContainers: async () => ({ containers: [] }), getContainerLogs: async () => ({ logs: "" }) };
const windows = (host, overrides = {}) => createOllamaService({
  platform: "win32",
  env: { OLLAMA_HOST: host, LOCALAPPDATA: "C:\\Users\\qa\\AppData\\Local" },
  interfaces: () => ({}),
  fileExists: () => true,
  readLogHead: async () => AMD_LOG.replace(":11434 ", `:${host.split(":").pop()} `),
  docker: noDocker,
  ...overrides,
});

async function until(fn, what) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out: ${what}`);
}

const code = (expected) => (error) => { assert.strictEqual(error.code, expected, `${error.code}: ${error.message}`); return true; };

async function main() {
  await check("O1 OLLAMA_HOST forms", () => {
    const read = (value) => { const host = parseOllamaHost(value); return host && `${host.protocol}//${host.host}:${host.port}${host.all ? " all" : ""}`; };
    assert.strictEqual(read(""), "http://127.0.0.1:11434");
    assert.strictEqual(read("0.0.0.0"), "http://127.0.0.1:11434 all");
    assert.strictEqual(read(":5000"), "http://127.0.0.1:5000");
    assert.strictEqual(read("100.64.0.5"), "http://100.64.0.5:11434");
    assert.strictEqual(read("http://localhost:1234/"), "http://localhost:1234");
    assert.strictEqual(read("https://box.example"), "https://box.example:443");
    assert.strictEqual(read("[::]:11434"), "http://127.0.0.1:11434 all");
    assert.strictEqual(read("[::1]"), "http://::1:11434");
    assert.strictEqual(read('"0.0.0.0:11434"'), "http://127.0.0.1:11434 all");
    for (const bad of ["127.0.0.1:99999", "user@host", "a b"]) assert.strictEqual(parseOllamaHost(bad), null, bad);
  });

  await check("O2 model names", () => {
    for (const good of ["llama3.2", "llama3.2:3b", "someone/model:tag", "hf.co/bartowski/Llama-3.2-GGUF:Q4_K_M", "registry.ollama.ai/library/x"]) assert.strictEqual(validateModelName(` ${good} `), good);
    for (const bad of ["", null, {}, "a b", "../x", "a:b:c", "http://x/y", "a/b/c/d", "-x", "x;rm"]) assert.throws(() => validateModelName(bad), code("OLLAMA_MODEL_INVALID"), String(bad));
    assert.throws(() => validateModelName("10.0.0.1/a/b"), code("OLLAMA_REGISTRY_NOT_ALLOWED"));
  });

  await check("O3 backend from Ollama's log", () => {
    assert.deepStrictEqual(parseInferenceCompute(AMD_LOG), [{ backend: "ROCm", name: "AMD Radeon RX 9060 XT", memory: "15.9 GiB" }]);
    assert.strictEqual(parseInferenceCompute(CPU_LOG)[0].backend, "CPU");
    assert.strictEqual(parseInferenceCompute(`${AMD_LOG}\n${CPU_LOG}`)[0].backend, "CPU", "the last start counts");
    assert.strictEqual(parseInferenceCompute(`${AMD_LOG}\n${CPU_LOG.split("\n")[0]}`), null, "a new start has not reported yet");
    assert.strictEqual(parseInferenceCompute(""), null);
    assert.strictEqual(parseInferenceCompute(AMD_LOG.replace("library=ROCm", "library=CUDA").replace("AMD Radeon RX 9060 XT", "NVIDIA GeForce RTX 4070"))[0].backend, "CUDA");
  });

  await check("O4 GPU, CPU and mixed", () => {
    assert.deepStrictEqual(describeProcessor(1000, 1000), { processor: "gpu", gpuPercent: 100 });
    assert.deepStrictEqual(describeProcessor(1000, 0), { processor: "cpu", gpuPercent: 0 });
    assert.deepStrictEqual(describeProcessor(1000, 999), { processor: "mixed", gpuPercent: 99 });
    assert.deepStrictEqual(describeProcessor(100000, 1), { processor: "mixed", gpuPercent: 1 });
    assert.strictEqual(describeProcessor(1000, undefined).processor, "unknown");
  });

  await check("O5 native server status", async () => {
    const fake = await fakeOllama();
    try {
      const [server] = (await windows(fake.host).getStatus()).servers;
      assert.strictEqual(server.state, "running");
      assert.strictEqual(server.version, "0.40.8");
      assert.strictEqual(server.compute[0].backend, "ROCm");
      assert.strictEqual(server.sharedOnNetwork, false);
      assert.deepStrictEqual(server.models.map((model) => [model.name, model.cloud]), [["llama3.2:3b", false], ["gemma4:31b-cloud", true]]);
      assert.strictEqual(server.loaded[0].processor, "gpu");
      const noLog = await windows(fake.host, { readLogHead: async () => { throw new Error("missing"); } }).getStatus();
      assert.strictEqual(noLog.servers[0].compute, null, "no log, no claim");
      const other = await windows(fake.host, { readLogHead: async () => AMD_LOG }).getStatus();
      assert.strictEqual(other.servers[0].compute, null, "the log of an Ollama on another port is not this one's");
      const all = await windows(`0.0.0.0:${fake.port}`).getStatus();
      assert.strictEqual(all.servers[0].sharedOnNetwork, true);
      assert.ok(fake.calls.every((call) => call.route.startsWith("GET ")), "reading status changes nothing");
    } finally { await fake.close(); }
  });

  await check("O6 Linux service settings", async () => {
    const fake = await fakeOllama();
    const commands = [];
    try {
      const service = createOllamaService({
        platform: "linux", env: {}, interfaces: () => ({}), fileExists: () => false, docker: noDocker,
        run: async (command, args) => {
          commands.push(command);
          if (command === "systemctl") return { ok: true, stdout: `LoadState=loaded\nActiveEnterTimestamp=Mon 2026-12-14\nEnvironment=PRIVATE_KEY=abc "OLLAMA_HOST=${fake.host}" OLLAMA_DEBUG=1\n` };
          return { ok: true, stdout: AMD_LOG.replace("library=ROCm", "library=Vulkan").replace(":11434 ", `:${fake.port} `) };
        },
      });
      const status = await service.getStatus();
      assert.strictEqual(status.servers[0].state, "running");
      assert.strictEqual(status.servers[0].compute[0].backend, "Vulkan");
      assert.ok(!JSON.stringify(status).includes("abc"), "other service settings stay private");
      assert.deepStrictEqual([...new Set(commands)].sort(), ["journalctl", "systemctl"]);
    } finally { await fake.close(); }
  });

  await check("O7 another computer's Ollama is not contacted", async () => {
    const requested = [];
    const service = windows("198.51.100.7:11434", { fetchImpl: async (url) => { requested.push(url); throw new Error("refused"); } });
    const status = await service.getStatus();
    assert.ok(requested.length && requested.every((url) => url.startsWith("http://127.0.0.1:11434/")), requested.join(" "));
    assert.match(status.servers[0].message, /another computer/);
    // This computer's own network address is its own (a tailnet address here).
    requested.length = 0;
    await windows("100.64.0.5", { interfaces: () => ({ net: [{ address: "100.64.0.5" }] }), fetchImpl: async (url) => { requested.push(url); throw new Error("refused"); } }).getStatus();
    assert.strictEqual(requested[0], "http://100.64.0.5:11434/api/version");
  });

  await check("O8 Docker containers", async () => {
    assert.deepStrictEqual(readPublishedOllamaPort("0.0.0.0:8080->11434/tcp, [::]:8080->11434/tcp"), { protocol: "http:", host: "127.0.0.1", port: 8080, all: true });
    assert.strictEqual(readPublishedOllamaPort("127.0.0.1:8080->80/tcp"), null);
    assert.strictEqual(readPublishedOllamaPort("11434/tcp"), null);
    const fake = await fakeOllama();
    try {
      const container = (name, rawPorts, state = "running", image = "ollama/ollama:rocm") => ({ name, image, state, rawPorts });
      const service = windows(fake.host, { docker: {
        getDockerContainers: async () => ({ containers: [
          container("ai", `127.0.0.1:${fake.port}->11434/tcp`),
          container("off", null, "exited"),
          container("hidden", "11434/tcp"),
          container("web", "0.0.0.0:3000->8080/tcp", "running", "someone/ollama-webui:1"),
        ] }),
        getContainerLogs: async () => ({ logs: AMD_LOG }),
      } });
      const { servers } = await service.getStatus();
      assert.deepStrictEqual(servers.map((server) => [server.id, server.state]), [["docker:ai", "running"], ["docker:off", "stopped"], ["docker:hidden", "unreachable"]], "the container is not also listed as a native server");
      assert.strictEqual(servers[0].compute[0].backend, "ROCm");
      await assert.rejects(service.unloadModel({ serverId: "native", model: "llama3.2:3b" }), code("OLLAMA_SERVER_NOT_FOUND"));
      await assert.rejects(service.pullModel({ serverId: "http://198.51.100.7", model: "x" }), code("OLLAMA_SERVER_NOT_FOUND"));
    } finally { await fake.close(); }
  });

  await check("O9 stopped, missing and foreign programs", async () => {
    const fake = await fakeOllama({ "GET /api/version": (response) => { response.writeHead(200); response.end("<html>"); } });
    const { port } = fake;
    try {
      assert.strictEqual((await windows(fake.host).getStatus()).servers[0].state, "unreachable");
    } finally { await fake.close(); }
    const stopped = (await windows(`127.0.0.1:${port}`).getStatus()).servers[0];
    assert.deepStrictEqual([stopped.state, stopped.canStart], ["stopped", true]);
    assert.deepStrictEqual((await windows(`127.0.0.1:${port}`, { fileExists: () => false }).getStatus()).servers, [], "not installed");
    const spawned = [];
    const revived = await fakeOllama();
    try {
      let up = false;
      const service = windows(revived.host, {
        sleep: async () => {},
        spawnApp: (file) => { spawned.push(file); up = true; return { once() {}, unref() {} }; },
        fetchImpl: (...args) => (up ? fetch(...args) : Promise.reject(new Error("refused"))),
      });
      assert.deepStrictEqual(await service.startNative(), { started: true, running: true });
      assert.deepStrictEqual(await service.startNative(), { started: false, running: true });
      assert.deepStrictEqual(spawned, ["C:\\Users\\qa\\AppData\\Local\\Programs\\Ollama\\ollama app.exe"]);
    } finally { await revived.close(); }
  });

  await check("O10 downloads", async () => {
    let held = null;
    const line = (response, event) => response.write(`${JSON.stringify(event)}\n`);
    const fake = await fakeOllama({
      "POST /api/pull": (response, body, request) => {
        if (body.model === "missing") { response.writeHead(500); return response.end(JSON.stringify({ error: "pull model manifest: file does not exist" })); }
        response.writeHead(200);
        line(response, { status: "pulling manifest" });
        line(response, { status: "pulling a", digest: "sha256:a", total: 100, completed: 50 });
        line(response, { status: "pulling b", digest: "sha256:b", total: 100, completed: 0 });
        if (body.model === "short") return response.end();
        held = { response, closed: false };
        request.socket.on("close", () => { held.closed = true; });
        return undefined;
      },
    });
    try {
      const service = windows(fake.host);
      const { pull } = await service.pullModel({ serverId: "native", model: "llama3.2:3b" });
      const find = async (id = pull.id) => (await service.getStatus()).pulls.find((entry) => entry.id === id);
      const running = await until(async () => { const entry = await find(); return entry.totalBytes === 200 && entry; }, "progress");
      assert.deepStrictEqual([running.state, running.completedBytes], ["downloading", 50]);
      assert.ok(!("controller" in running) && !("layers" in running));
      assert.strictEqual((await service.pullModel({ serverId: "native", model: "llama3.2:3b" })).pull.id, pull.id, "a second click joins the same download");
      await assert.rejects(service.deleteModel({ serverId: "native", model: "llama3.2:3b", confirm: "llama3.2:3b" }), code("OLLAMA_MODEL_BUSY"));
      held.response.end(`${JSON.stringify({ status: "success" })}`);
      assert.strictEqual((await until(async () => { const entry = await find(); return entry.state !== "downloading" && entry; }, "success")).state, "complete");

      const settled = async (model) => {
        const started = await service.pullModel({ serverId: "native", model });
        return until(async () => { const entry = await find(started.pull.id); return entry.state !== "downloading" && entry; }, model);
      };
      const short = await settled("short");
      assert.strictEqual(short.state, "failed", "a stream without success is not a success");
      assert.match((await settled("missing")).error, /does not exist/);

      const cancelled = await service.pullModel({ serverId: "native", model: "other" });
      await until(async () => (await find(cancelled.pull.id)).totalBytes, "cancel progress");
      service.cancelPull({ pullId: cancelled.pull.id });
      assert.strictEqual((await until(async () => { const entry = await find(cancelled.pull.id); return entry.state !== "downloading" && entry; }, "cancelled")).state, "cancelled");
      await until(() => held.closed, "Ollama sees the connection close");

      const stalling = windows(fake.host, { pullIdleTimeoutMs: 80 });
      const stalled = await stalling.pullModel({ serverId: "native", model: "slow" });
      const result = await until(async () => { const entry = (await stalling.getStatus()).pulls.find((item) => item.id === stalled.pull.id); return entry.state !== "downloading" && entry; }, "stall");
      assert.deepStrictEqual([result.state, /stopped making progress/.test(result.error)], ["failed", true]);

      await assert.rejects(service.pullModel({ serverId: "native", model: "gemma4:31b-cloud" }), code("OLLAMA_CLOUD_MODEL"));
    } finally { await fake.close(); }
  });

  await check("O16 readable errors", async () => {
    const signed = `https://dd20bb89.r2.cloudflarestorage.com/ollama/docker/registry/v2/blobs/sha256/de/${"d".repeat(64)}/data?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=QAKEY%2F20261222&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=${"a".repeat(400)}`;
    const noAnswer = "connectex: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond.";
    const messages = {
      ipv6: `max retries exceeded: Get "${signed}": dial tcp [2606:4700:113::1]:443: ${noAnswer}`,
      ipv4: `max retries exceeded: Get "${signed}": dial tcp 172.64.66.1:443: ${noAnswer}`,
      dns: 'pull model manifest: Get "https://registry.ollama.ai/v2/library/dns/manifests/latest": dial tcp: lookup registry.ollama.ai: no such host',
      disk: `write ${signed}: There is not enough space on the disk.`,
      login: "Get http://qa:hidden@proxy.example/v2/: denied",
      old: "The model you are attempting to pull requires a newer version of Ollama.\n\nPlease download the latest version at:\n\n\thttps://ollama.com/download",
      object: { reason: "unexpected" },
    };
    const fake = await fakeOllama({
      "POST /api/pull": (response, body) => {
        const [kind, refused] = body.model.split(":");
        response.writeHead(refused === "refused" ? 500 : 200);
        response.end(`${JSON.stringify({ error: messages[kind] })}\n`);
      },
      "POST /api/generate": (response) => { response.writeHead(500); response.end(JSON.stringify({ error: `load failed: ${signed}: not enough memory` })); },
    });
    try {
      const service = windows(fake.host);
      const failure = async (model) => {
        const { pull } = await service.pullModel({ serverId: "native", model });
        const entry = await until(async () => { const found = (await service.getStatus()).pulls.find((item) => item.id === pull.id); return found.state !== "downloading" && found; }, model);
        assert.strictEqual(entry.state, "failed");
        assert.ok(entry.error.length <= 400 && !/X-Amz|QAKEY|hidden|aaaa/.test(entry.error), entry.error);
        return entry.error;
      };
      // Ollama reports a failure in the stream or as a refused request.
      for (const how of ["latest", "refused"]) {
        assert.match(await failure(`ipv6:${how}`), /^Ollama could not reach the download server over IPv6\. Check .* Ollama said: dial tcp \[2606:4700:113::1\]:443: connectex: A connection attempt failed/);
        assert.match(await failure(`ipv4:${how}`), /^Ollama could not reach the download server\. .*dial tcp 172\.64\.66\.1:443/);
        assert.match(await failure(`dns:${how}`), /^Ollama could not reach the download server\. .*no such host$/);
        assert.strictEqual(await failure(`disk:${how}`), "write https://dd20bb89.r2.cloudflarestorage.com/…: There is not enough space on the disk.");
        assert.strictEqual(await failure(`login:${how}`), "Get http://proxy.example/…: denied");
        assert.match(await failure(`old:${how}`), /latest version at: https:\/\/ollama\.com\/download$/, "a short, plain address stays usable");
        assert.match(await failure(`object:${how}`), /^Ollama (stopped|refused) the download/);
      }
      await assert.rejects(service.testModel({ serverId: "native", model: "a", allowInterrupt: true }), (error) => {
        assert.strictEqual(error.message, "Ollama refused the request: load failed: https://dd20bb89.r2.cloudflarestorage.com/…: not enough memory");
        return true;
      });
    } finally { await fake.close(); }
  });

  await check("O11 unload and delete", async () => {
    const fake = await fakeOllama({ "DELETE /api/delete": (response, body) => { response.writeHead(body.model === "gone" ? 404 : 200); response.end(); } });
    try {
      const service = windows(fake.host);
      await service.unloadModel({ serverId: "native", model: "llama3.2:3b" });
      assert.deepStrictEqual(fake.calls.at(-1), { route: "POST /api/generate", body: { model: "llama3.2:3b", keep_alive: 0, stream: false } });
      const before = fake.calls.length;
      for (const confirm of [undefined, true, "llama3.2"]) await assert.rejects(service.deleteModel({ serverId: "native", model: "llama3.2:3b", confirm }), code("OLLAMA_DELETE_NOT_CONFIRMED"));
      assert.strictEqual(fake.calls.length, before, "nothing is sent without the confirmation");
      await service.deleteModel({ serverId: "native", model: "llama3.2:3b", confirm: "llama3.2:3b" });
      assert.strictEqual(fake.calls.at(-1).body.model, "llama3.2:3b");
      await assert.rejects(service.deleteModel({ serverId: "native", model: "gone", confirm: "gone" }), code("OLLAMA_MODEL_NOT_FOUND"));
    } finally { await fake.close(); }
  });

  await check("O15 testing a model", async () => {
    let loaded = [];
    const far = "2318-01-01T00:00:00Z";
    const fake = await fakeOllama({
      "GET /api/ps": (response) => { response.writeHead(200); response.end(JSON.stringify({ models: loaded })); },
      "POST /api/generate": (response, body) => {
        if (body.model === "embed") { response.writeHead(400); return response.end(JSON.stringify({ error: '"embed" does not support generate' })); }
        loaded = [{ name: body.model, size: 1000, size_vram: 1000, expires_at: loaded.find((entry) => entry.name === body.model)?.expires_at || new Date(Date.now() + 120000).toISOString() }];
        response.writeHead(200);
        return response.end(JSON.stringify({ response: " Hello there! ", eval_count: 48, eval_duration: 500000000, load_duration: 2500000000 }));
      },
    });
    try {
      const service = windows(fake.host);
      const sent = () => fake.calls.filter((call) => call.route === "POST /api/generate").map((call) => call.body);
      assert.deepStrictEqual(await service.testModel({ serverId: "native", model: "a" }), { model: "a", reply: "Hello there!", tokensPerSecond: 96, loadSeconds: 2.5, processor: "gpu", gpuPercent: 100 });
      assert.strictEqual(sent()[0].keep_alive, "120s");
      for (const allowInterrupt of [undefined, "yes", 1]) await assert.rejects(service.testModel({ serverId: "native", model: "b", allowInterrupt }), code("OLLAMA_MODELS_IN_MEMORY"));
      assert.strictEqual(sent().length, 1, "nothing is loaded while another model is in memory");
      loaded = [{ name: "b", size: 1, size_vram: 1, expires_at: far }];
      await service.testModel({ serverId: "native", model: "b", allowInterrupt: true });
      assert.strictEqual(sent().at(-1).keep_alive, -1, "a model kept loaded stays kept loaded");
      loaded = [];
      await assert.rejects(service.testModel({ serverId: "native", model: "embed" }), /does not support generate/);
      await assert.rejects(service.testModel({ serverId: "native", model: "gemma4:31b-cloud" }), code("OLLAMA_CLOUD_MODEL"));
    } finally { await fake.close(); }
  });

  await check("O12 Agent route and permissions", async () => {
    const { handleOllama } = require("../agent/src/routes/ollama");
    const service = { getStatus: async () => ({ servers: [] }), pullModel: async (body) => ({ pull: body }), deleteModel: async () => { throw Object.assign(new Error("Confirm which model to delete."), { code: "OLLAMA_DELETE_NOT_CONFIRMED", statusCode: 400 }); }, unloadModel: async () => { throw new Error("C:\\private\\path"); } };
    const call = (method, pathname, body) => handleOllama({ method, body }, new URL(`http://agent${pathname}`), service);
    assert.strictEqual((await call("GET", "/api/v1/ollama/status")).statusCode, 200);
    assert.strictEqual((await call("POST", "/api/v1/ollama/models/pull", '{"model":"x"}')).statusCode, 202);
    assert.strictEqual((await call("POST", "/api/v1/ollama/models/delete", "{}")).body.error.code, "OLLAMA_DELETE_NOT_CONFIRMED");
    const hidden = await call("POST", "/api/v1/ollama/models/unload", "{}");
    assert.deepStrictEqual([hidden.statusCode, JSON.stringify(hidden).includes("private")], [500, false]);
    for (const body of ["[]", "nope", '"x"']) assert.strictEqual((await call("POST", "/api/v1/ollama/models/pull", body)).statusCode, 400);
    assert.strictEqual((await call("GET", "/api/v1/ollama/models/pull")).statusCode, 404);
    assert.strictEqual((await call("POST", "/api/v1/ollama/start", "{}")).statusCode, 404, "an Agent never starts programs here");
    const source = require("fs").readFileSync(require("path").join(__dirname, "..", "agent", "src", "server.js"), "utf8");
    assert.match(source, /startsWith\("\/api\/v1\/ollama\/"\)\) return method === "GET" \? "docker:read" : "docker:write"/);
  });

  await check("O13 GPU choices", () => {
    const { policeContainerRequest } = require("../src/shared/dockerPolicy");
    assert.deepStrictEqual(GPU_PROFILES.nvidia.args, ["--gpus", "all"]);
    assert.deepStrictEqual(GPU_PROFILES.amd.args, ["--device", "/dev/kfd", "--device", "/dev/dri"]);
    assert.strictEqual(readGpuChoice(""), null);
    for (const bad of ["intel", "constructor", ["amd"], true]) assert.throws(() => readGpuChoice(bad), code("INVALID_DOCKER_GPU"));
    const ask = (extra) => policeContainerRequest({ image: "x:1", gpu: "amd", ...extra });
    assert.deepStrictEqual(ask().denials.map((flag) => flag.key), ["gpuAccess"]);
    assert.strictEqual(ask({ policyGrant: { gpuAccess: true } }).allowed, true);
    assert.strictEqual(ask({ policyGrant: { gpuAccess: true }, trustLevel: "sandboxed" }).allowed, false, "a declared trust level still refuses devices");
    assert.strictEqual(policeContainerRequest({ image: "x:1", policyGrant: { gpuAccess: true }, devices: ["/dev/sda"] }).allowed, false, "free-form devices stay refused");
    const linux = { platform: "linux", fileExists: () => true, runtimes: ["runc", "nvidia"] };
    assert.strictEqual(findGpuProblem("amd", linux), null);
    assert.strictEqual(findGpuProblem("nvidia", linux), null);
    assert.match(findGpuProblem("amd", { ...linux, fileExists: (file) => file !== "/dev/kfd" }), /\/dev\/kfd is missing/);
    assert.match(findGpuProblem("nvidia", { ...linux, runtimes: ["runc"] }), /Container Toolkit/);
    for (const gpu of ["amd", "nvidia"]) assert.match(findGpuProblem(gpu, { ...linux, platform: "win32" }), /only on a Linux computer/);
    assert.strictEqual(findGpuProblem(null, { platform: "win32" }), null);
  });

  await check("O14 Marketplace template and update", () => {
    const template = require("../config/marketplace-templates.json").find((entry) => entry.id === "ollama");
    const { buildDockerInstallRequest, findDockerTemplateProblems } = require("../src/shared/marketplaceDockerTemplate");
    assert.deepStrictEqual(findDockerTemplateProblems(template), []);
    assert.ok(template.docker.ports.every((port) => port.startsWith("127.0.0.1:")), "no sign-in, so this computer only");
    const build = (gpu) => buildDockerInstallRequest(template, { containerName: "ollama", hostPorts: [11434], portMappings: template.docker.ports, gpu }).payload;
    assert.deepStrictEqual([build("").gpu, build("").image, build("").policyGrant], [undefined, "ollama/ollama:latest", undefined]);
    assert.deepStrictEqual([build("amd").gpu, build("amd").image, build("amd").policyGrant], ["amd", "ollama/ollama:rocm", { gpuAccess: true }]);
    assert.strictEqual(build("nvidia").image, "ollama/ollama:latest");
    const grafana = require("../config/marketplace-templates.json").find((entry) => entry.id === "grafana");
    assert.throws(() => buildDockerInstallRequest(grafana, { containerName: "g", gpu: "amd" }), code("INVALID_DOCKER_GPU"));
    assert.ok(findDockerTemplateProblems({ docker: { image: "a:1", gpu: { amd: { image: "a:1", args: ["--privileged"] } } } }).length);
    assert.ok(findDockerTemplateProblems({ docker: { image: "a:1", gpu: { intel: { image: "a:1" } } } }).length);

    const { buildReplacementSpec } = require("../src/services/dockerServiceUpdateService")._test;
    const entry = (HostConfig, image = "ollama/ollama:rocm") => ({ Name: "/ollama", Config: { Image: image, Labels: {} }, Mounts: [], HostConfig: { PortBindings: { "11434/tcp": [{ HostIp: "127.0.0.1", HostPort: "11434" }] }, ...HostConfig } });
    const amd = [{ PathOnHost: "/dev/kfd" }, { PathOnHost: "/dev/dri" }];
    const updated = buildReplacementSpec(entry({ Devices: amd }), template);
    assert.deepStrictEqual([updated.gpu, updated.image, updated.policyGrant, updated.ports], ["amd", "ollama/ollama:rocm", { gpuAccess: true }, ["127.0.0.1:11434:11434"]]);
    assert.strictEqual(buildReplacementSpec(entry({ DeviceRequests: [{ Driver: "", Count: -1, Capabilities: [["gpu"]] }] }), template).gpu, "nvidia");
    assert.strictEqual(buildReplacementSpec(entry({ Devices: [] }), template).gpu, undefined);
    assert.throws(() => buildReplacementSpec(entry({ Devices: [...amd, { PathOnHost: "/dev/sda" }] }), template), code("DOCKER_UPDATE_UNEXPECTED_DEVICE"));
    assert.throws(() => buildReplacementSpec(entry({ Devices: amd }), { docker: {} }), code("DOCKER_UPDATE_UNEXPECTED_DEVICE"));
    assert.deepStrictEqual(readContainerGpu({}), { gpu: null, other: [] });
  });

  console.log(`ollama-service-smoke passed (${passed} checks)`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
