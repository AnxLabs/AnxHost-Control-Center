// Build 221 AI page: the Ollama servers on one computer, their models, and
// whether they run on the GPU. Build 222 adds suggested and saved models. Loaded after app.js and reuses its helpers
// (showToast, confirmDestructiveAction, nodesState, showPage, formatBytes).
// Everything shown comes from the main process, which re-checks every
// permission, server and model name; this page only presents it.
(function () {
  "use strict";

  const page = document.querySelector('[data-page="ai"]');
  if (!page) return;
  const content = page.querySelector("[data-ai-content]");
  const computerSelect = page.querySelector("[data-ai-computer]");
  const refreshButton = page.querySelector("[data-ai-refresh]");
  const api = () => window.anxos?.ollama || null;
  const THIS_PC = "application-host";
  const PULL_POLL_MS = 2000;

  const state = {
    nodeId: null,
    status: null,
    loading: false,
    error: null,
    request: 0,
    pollTimer: null,
    drawn: null,
    drafts: new Map(),
    busy: new Set(),
    tests: new Map(),
    // Build 222: the list is the same for every computer; the memory is the
    // chosen computer's: { nodeId, bytes }.
    catalog: null,
    memory: null,
    filter: "chat",
  };
  const fit = window.AnxAiModelFit;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function button(label, onClick, { variant = "", action = "", disabled = false, name = "" } = {}) {
    const node = el("button", `inline-action${variant ? ` inline-action--${variant}` : ""}`, label);
    node.type = "button";
    if (action) node.dataset.aiAction = action;
    if (name) node.setAttribute("aria-label", name);
    node.disabled = disabled;
    node.addEventListener("click", onClick);
    return node;
  }

  function toast(message, tone, options) {
    if (typeof showToast === "function") showToast(message, tone, options);
  }

  function unwrap(result, fallback) {
    if (result?.ok) return result;
    throw Object.assign(new Error(result?.error?.message || fallback), { code: result?.error?.code });
  }

  function bytes(value) {
    return Number.isFinite(value) && value > 0 && typeof formatBytes === "function" ? formatBytes(value) : "—";
  }

  // --- Computers --------------------------------------------------------------

  function computers() {
    // app.js declares nodesState with let: a global binding, not a window property.
    const registry = typeof nodesState !== "undefined" ? nodesState : null;
    const list = (Array.isArray(registry?.nodes) ? registry.nodes : []).filter((node) => node?.id && node.enabled !== false);
    if (!list.some((node) => node.id === THIS_PC)) list.unshift({ id: THIS_PC, displayName: "This PC" });
    return list;
  }

  function computerName(id) {
    const node = computers().find((entry) => entry.id === id);
    return node?.displayName || node?.name || (id === THIS_PC ? "This PC" : id);
  }

  function drawComputers() {
    const list = computers();
    if (!list.some((node) => node.id === state.nodeId)) {
      const selected = typeof getSelectedNodeId === "function" ? getSelectedNodeId() : null;
      state.nodeId = list.some((node) => node.id === selected) ? selected : THIS_PC;
      state.status = null;
    }
    computerSelect.replaceChildren(...list.map((node) => new Option(computerName(node.id), node.id)));
    computerSelect.value = state.nodeId;
  }

  // --- Data -------------------------------------------------------------------

  async function refresh({ quiet = false } = {}) {
    clearTimeout(state.pollTimer);
    drawComputers();
    const nodeId = state.nodeId;
    const request = ++state.request;
    if (!quiet) {
      state.loading = true;
      render();
      loadCatalog();
      loadMemory(nodeId);
    }
    let status = null;
    let failure = null;
    try {
      if (!api()) throw new Error("The AI page isn't available in this window.");
      status = unwrap(await api().getStatus({ nodeId }), "Ollama could not be checked on this computer.");
    } catch (error) {
      failure = { code: error?.code || "", message: error?.message || "Ollama could not be checked on this computer." };
    }
    // Another computer was chosen, or a newer check started, while waiting.
    if (request !== state.request || nodeId !== state.nodeId) return;
    noticeFinishedPulls(state.status, status);
    state.status = status;
    state.error = failure;
    state.loading = false;
    if (quiet && state.drawn === signature()) updateProgress();
    else render();
    schedulePoll();
  }

  // Without the list the rest of the page still works.
  async function loadCatalog() {
    try {
      state.catalog = unwrap(await api().getCatalog(), "The model list could not be read.");
    } catch (error) {
      state.catalog = { models: [], saved: [], error: error?.message || "The model list could not be read." };
    }
    if (state.drawn !== signature()) render();
  }

  // Apart from the list, so a computer that answers slowly only delays its
  // own estimates and nothing on the page moves.
  async function loadMemory(nodeId) {
    const result = await Promise.resolve(api()?.getMemory({ nodeId })).catch(() => null);
    if (nodeId !== state.nodeId) return;
    state.memory = { nodeId, bytes: result?.ok ? result.systemMemoryBytes : null };
    updateFits();
  }

  function activePulls() {
    return (state.status?.pulls || []).filter((pull) => pull.state === "downloading");
  }

  // Only while a download runs and the page is seen; nothing polls otherwise.
  function schedulePoll() {
    clearTimeout(state.pollTimer);
    if (activePulls().length && page.classList.contains("is-active") && !document.hidden) {
      state.pollTimer = setTimeout(() => refresh({ quiet: true }), PULL_POLL_MS);
    }
  }

  function noticeFinishedPulls(before, after) {
    const running = new Set((before?.pulls || []).filter((pull) => pull.state === "downloading").map((pull) => pull.id));
    for (const pull of after?.pulls || []) {
      if (!running.has(pull.id)) continue;
      if (pull.state === "complete") toast(`${pull.model} is ready to use.`, "success");
      if (pull.state === "failed") toast(`${pull.model} was not downloaded. ${pull.error || ""}`.trim(), "error", { plain: true });
    }
  }

  async function act(key, operation, fallback) {
    if (state.busy.has(key)) return;
    state.busy.add(key);
    render();
    try {
      await operation();
    } catch (error) {
      // This page's own errors say what went wrong; others, such as an Agent that
      // does not answer, still get the app's usual explanation.
      toast(error?.message || fallback, "error", { plain: /^(?:OLLAMA|AI)_/.test(error?.code || "") });
    } finally {
      state.busy.delete(key);
      await refresh({ quiet: true });
    }
  }

  function pullModel(server, model) {
    const nodeId = state.nodeId;
    return act(`pull:${server.id}`, async () => {
      unwrap(await api().pullModel({ nodeId, serverId: server.id, model }), "The download could not be started.");
      state.drafts.delete(draftKey(server));
    }, "The download could not be started.");
  }

  // From the list. One that is too big can still be wanted, so it asks.
  async function pullListed(server, model, assessment) {
    if (assessment === "too-big") {
      const agreed = await createSecurityConfirmation({
        eyebrow: "Download a model",
        title: `Download ${model.name} anyway?`,
        message: `It looks too big for the memory of ${computerName(state.nodeId)}, so it may not load.`,
        confirmLabel: "Download anyway",
      });
      if (!agreed) return;
    }
    await pullModel(server, model.name);
  }

  function saveModel(server) {
    const [nameKey, noteKey] = [`${draftKey(server)}|name`, `${draftKey(server)}|note`];
    const model = (state.drafts.get(nameKey) || "").trim();
    if (!model) {
      toast("Enter a model name such as llama3.2:3b.", "error");
      return undefined;
    }
    return act("saved", async () => {
      const result = unwrap(await api().saveModel({ model, note: state.drafts.get(noteKey) || "" }), "The model could not be saved.");
      if (state.catalog) state.catalog.saved = result.saved;
      state.drafts.delete(nameKey);
      state.drafts.delete(noteKey);
      toast(result.added ? `${model} is in your list.` : `${model} was updated.`, "success");
    }, "The model could not be saved.");
  }

  function removeSaved(model) {
    return act("saved", async () => {
      const result = unwrap(await api().removeSavedModel({ model: model.name }), "The model could not be removed from your list.");
      if (state.catalog) state.catalog.saved = result.saved;
      toast(`${model.name} is no longer in your list. If it was downloaded, it is still there.`, "success");
    }, "The model could not be removed from your list.");
  }

  async function deleteModel(server, model) {
    const nodeId = state.nodeId;
    const confirmed = typeof confirmDestructiveAction === "function" && await confirmDestructiveAction({
      title: `Delete ${model.name}?`,
      message: "This deletes the downloaded model.",
      confirmLabel: "Delete model",
      impact: {
        what: `Deletes ${model.name}${model.sizeBytes ? ` (${bytes(model.sizeBytes)})` : ""} from ${server.name}.`,
        computer: computerName(nodeId),
        servers: "Other programs that use this Ollama can no longer use this model.",
        data: "The model must be downloaded again to use it. Changes you made to a model yourself are lost.",
        ifFails: "The model stays as it is.",
      },
    });
    if (!confirmed) return;
    await act(`model:${server.id}:${model.name}`, async () => {
      unwrap(await api().deleteModel({ nodeId, serverId: server.id, model: model.name, confirm: model.name }), "The model could not be deleted.");
      toast(`${model.name} was deleted.`, "success");
    }, "The model could not be deleted.");
  }

  function unloadModel(server, model) {
    const nodeId = state.nodeId;
    return act(`model:${server.id}:${model.name}`, async () => {
      unwrap(await api().unloadModel({ nodeId, serverId: server.id, model: model.name }), "The model could not be unloaded.");
      toast(`${model.name} no longer uses memory.`, "success");
    }, "The model could not be unloaded.");
  }

  function testModel(server, model) {
    const nodeId = state.nodeId;
    const key = `${nodeId}|${server.id}`;
    return act(`model:${server.id}:${model.name}`, async () => {
      state.tests.set(key, { state: "running", model: model.name });
      render();
      [...content.querySelectorAll("[data-ai-server-id]")].find((card) => card.dataset.aiServerId === server.id)
        ?.querySelector("[data-ai-test-result]")?.scrollIntoView({ block: "nearest" });
      const ask = (allowInterrupt) => api().testModel({ nodeId, serverId: server.id, model: model.name, allowInterrupt });
      try {
        let result = await ask(false);
        if (result?.error?.code === "OLLAMA_MODELS_IN_MEMORY") {
          const agreed = await createSecurityConfirmation({
            eyebrow: "Test a model",
            title: `Test ${model.name} now?`,
            message: `${result.error.message} The test can make Ollama remove or restart a model that another program is using.`,
            confirmLabel: "Test anyway",
          });
          if (!agreed) {
            state.tests.delete(key);
            return;
          }
          result = await ask(true);
        }
        state.tests.set(key, { state: "done", ...unwrap(result, "The model could not be tested.") });
      } catch (error) {
        state.tests.set(key, { state: "failed", model: model.name, message: error?.message || "The model could not be tested." });
      }
    }, "The model could not be tested.");
  }

  function useInAssistant(server, model) {
    return act(`model:${server.id}:${model.name}`, async () => {
      // Also refreshes the fields on the Settings page, so saving there later
      // cannot put the old model back.
      await saveSettingsPatch({ "ai.provider": "ollama", "ai.ollamaUrl": server.address, "ai.ollamaModel": model.name });
      const settings = getCurrentSettings();
      if (settings["ai.ollamaModel"] !== model.name) throw new Error("Your role can't change the assistant's settings.");
      toast(settings["ai.enabled"] === true
        ? `The AI Assistant now uses ${model.name}.`
        : `${model.name} is chosen. Turn the assistant on in Settings, AI Assistant.`, "success");
    }, "The assistant's model could not be changed.");
  }

  // --- Drawing ----------------------------------------------------------------

  const draftKey = (server) => `${state.nodeId}|${server.id}`;

  // Progress numbers are left out: they are updated in place, so typing and
  // keyboard focus survive a running download.
  function signature() {
    const status = state.status && {
      servers: state.status.servers,
      pulls: (state.status.pulls || []).map((pull) => [pull.id, pull.state, pull.error]),
    };
    return JSON.stringify([state.nodeId, state.loading, state.error, status, [...state.busy], [...state.tests], state.catalog, state.filter]);
  }

  function message(kind, title, text, ...actions) {
    const box = el("div", "ahx-state");
    box.dataset.kind = kind;
    box.append(el("p", "ahx-state__title", title));
    if (text) box.append(el("p", "ai-muted", text));
    if (actions.length) {
      const row = el("div", "ai-actions");
      row.append(...actions);
      box.append(row);
    }
    return box;
  }

  function banner(tone, text) {
    const node = el("div", "ahx-banner", text);
    node.dataset.tone = tone;
    return node;
  }

  function render() {
    // Keep the field being typed in across a redraw.
    const focused = content.contains(document.activeElement) ? document.activeElement : null;
    const focusKey = focused?.dataset?.aiFocus;
    const caret = focusKey ? focused.selectionStart ?? null : null;
    state.drawn = signature();
    refreshButton.disabled = state.loading;
    content.replaceChildren(...view());
    updateProgress();
    if (focusKey) {
      const field = [...content.querySelectorAll("[data-ai-focus]")].find((node) => node.dataset.aiFocus === focusKey);
      field?.focus();
      if (caret !== null) field?.setSelectionRange?.(caret, caret);
    }
  }

  function view() {
    if (state.loading && !state.status) return [message("empty", "Looking for Ollama…", "")];
    if (state.error) {
      const update = state.error.code === "OLLAMA_AGENT_UPDATE_REQUIRED";
      return [message(update ? "empty" : "error", update ? "This computer's Agent is too old" : "Ollama could not be checked", state.error.message,
        ...(update ? [button("Open Computers", () => showPage("nodes"), { action: "computers" })] : []),
        button("Try again", () => refresh(), { action: "retry" }))];
    }
    const servers = state.status?.servers || [];
    if (!servers.length) {
      // A normal installation comes first: it is the one that can use the GPU
      // on Windows, and it needs no Docker.
      const download = el("a", "inline-action inline-action--primary", "Get Ollama");
      download.href = "https://ollama.com/download";
      download.target = "_blank";
      download.rel = "noopener noreferrer";
      download.dataset.aiAction = "download-ollama";
      return [message("empty", `Ollama was not found on ${computerName(state.nodeId)}`,
        "Install Ollama on that computer, then choose Check again. If it runs Linux with Docker, AnxHost can also install Ollama in a container.",
        download,
        button("Check again", () => refresh(), { action: "retry" }),
        button("Install with Docker", openInstall, { action: "install" }))];
    }
    return servers.map(drawServer);
  }

  // Add Server installs on the app's selected computer, so the one chosen on
  // this page becomes it first. If that fails, nothing is opened.
  async function openInstall() {
    const nodeId = state.nodeId;
    if (getSelectedNodeId() !== nodeId) await selectNode(nodeId);
    if (getSelectedNodeId() !== nodeId) {
      toast(`${computerName(nodeId)} could not be selected. Select it and try again.`, "error");
      return;
    }
    await openCreateServerWorkspace({ id: "ollama" });
  }

  const SERVER_STATES = { running: ["Running", "running"], stopped: ["Stopped", "stopped"], unreachable: ["Not answering", "degraded"] };

  function drawServer(server) {
    const card = el("article", "ahx-card ai-server");
    card.dataset.testid = "ai-server";
    card.dataset.aiServerId = server.id;

    const header = el("header", "ai-server__header");
    const title = el("div", "ai-server__title");
    title.append(el("h2", "", server.kind === "docker" ? `Ollama in Docker: ${server.name}` : "Ollama"));
    const facts = [server.version ? `Version ${server.version}` : "", server.address || ""].filter(Boolean).join(" · ");
    if (facts) title.append(el("p", "ai-muted", facts));
    const [label, tone] = SERVER_STATES[server.state] || ["Unknown", "offline"];
    const pill = el("span", "ahx-status", label);
    pill.dataset.status = tone;
    header.append(title, pill);
    card.append(header);

    if (server.message) card.append(banner("info", server.message));
    if (server.state === "stopped") card.append(drawStopped(server));
    if (server.state !== "running") return card;

    if (server.sharedOnNetwork) {
      card.append(banner("warning", "Ollama listens on this computer's network address. It has no sign-in, so any device that can reach that address can use it and change its models."));
    }
    card.append(drawCompute(server), drawLoaded(server), drawModels(server), drawCatalog(server), drawDownload(server));
    return card;
  }

  function drawStopped(server) {
    const row = el("div", "ai-actions");
    if (server.canStart && state.nodeId === THIS_PC) {
      const busy = state.busy.has("start");
      row.append(button(busy ? "Starting…" : "Start Ollama", () => act("start", async () => {
        unwrap(await api().start({ nodeId: state.nodeId }), "Ollama could not be started.");
        toast("Ollama is running.", "success");
      }, "Ollama could not be started."), { action: "start", variant: "primary", disabled: busy }));
    } else if (server.kind === "docker") {
      row.append(el("p", "ai-muted", "Start its container to manage its models."), button("Open Docker", () => showPage("docker"), { action: "docker" }));
    } else {
      row.append(el("p", "ai-muted", "Ollama is installed but not running. Start it on that computer, then refresh."));
    }
    return row;
  }

  function section(title) {
    const node = el("section", "ai-section");
    node.append(el("h3", "", title));
    return node;
  }

  // What Ollama said when it started. Without that, nothing is claimed.
  function drawCompute(server) {
    const node = section("Runs on");
    node.dataset.testid = "ai-compute";
    if (!server.compute) {
      node.append(el("p", "ai-muted", "Ollama's own report could not be read here. Test a model below to see whether it uses the GPU."));
      return node;
    }
    const gpus = server.compute.filter((device) => device.backend !== "CPU");
    if (!gpus.length) {
      node.append(el("p", "", "CPU only. Ollama did not find a GPU it can use when it started."));
      return node;
    }
    gpus.forEach((device) => {
      node.append(el("p", "", [`${device.name || "GPU"} through ${device.backend}`, device.memory ? `${device.memory} memory` : ""].filter(Boolean).join(", ")));
    });
    return node;
  }

  function processorText(model) {
    if (model.processor === "gpu") return "GPU";
    if (model.processor === "cpu") return "CPU only (slow)";
    if (model.processor === "mixed") return `${model.gpuPercent}% GPU, the rest on the CPU (slower)`;
    return "Not reported";
  }

  function keptUntil(value) {
    const until = Date.parse(value || "");
    if (!Number.isFinite(until)) return "Not reported";
    // "Keep loaded" is a date centuries ahead.
    if (until - Date.now() > 365 * 24 * 3600 * 1000) return "Until unloaded";
    return new Date(until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }

  function drawLoaded(server) {
    const node = section("In memory now");
    node.dataset.testid = "ai-loaded";
    if (!server.loadedKnown) {
      node.append(el("p", "ai-muted", "Ollama did not report which models are loaded."));
    } else if (!server.loaded.length) {
      node.append(el("p", "ai-muted", "No model is loaded. Ollama loads one when a program asks for it and removes it again after a while."));
    } else {
      node.append(table(["Model", "Runs on", "Memory", "Stays until", ""], server.loaded.map((model) => [
        model.name,
        processorText(model),
        bytes(model.sizeBytes),
        keptUntil(model.expiresAt),
        [button("Unload", () => unloadModel(server, model), { action: "unload", name: `Unload ${model.name}`, disabled: state.busy.has(`model:${server.id}:${model.name}`) })],
      ])));
    }
    return node;
  }

  function drawModels(server) {
    // No total size: models share files, and Ollama does not say which ones.
    const node = section(!server.modelsKnown ? "Models" : `Models (${server.models.length})`);
    node.dataset.testid = "ai-models";
    if (!server.modelsKnown) return node;
    if (!server.models.length) {
      node.append(el("p", "ai-muted", "No models yet. Download one below."));
      return node;
    }
    const list = table(["Model", "Details", "Size", ""], server.models.map((model) => {
      const disabled = state.busy.has(`model:${server.id}:${model.name}`);
      const details = model.cloud ? "Runs on ollama.com, not on this computer" : [model.parameters, model.quantization].filter(Boolean).join(", ") || "—";
      const actions = [];
      if (!model.cloud) actions.push(button("Test", () => testModel(server, model), { action: "test", name: `Test ${model.name}`, disabled: disabled || state.tests.get(`${state.nodeId}|${server.id}`)?.state === "running" }));
      if (state.nodeId === THIS_PC && !model.cloud) actions.push(button("Use in Assistant", () => useInAssistant(server, model), { action: "assistant", name: `Use ${model.name} in the AI Assistant`, disabled }));
      actions.push(button("Delete", () => deleteModel(server, model), { action: "delete", name: `Delete ${model.name}`, disabled, variant: "danger" }));
      return [model.name, details, model.cloud ? "—" : bytes(model.sizeBytes), actions];
    }));
    node.append(list);
    const test = state.tests.get(`${state.nodeId}|${server.id}`);
    if (test) {
      // Under the tested model, where Test was clicked: the list can be long.
      const row = list.querySelectorAll("tbody tr")[server.models.findIndex((model) => model.name === test.model)];
      if (row) {
        const line = el("tr", "ai-test-row");
        const cell = el("td");
        cell.colSpan = row.cells.length;
        cell.append(drawTest(test));
        line.append(cell);
        row.after(line);
      } else node.append(drawTest(test));
    }
    return node;
  }

  function drawTest(test) {
    let node;
    if (test.state === "running") node = banner("info", `Testing ${test.model}. Loading a large model can take a minute or two.`);
    else if (test.state === "failed") node = banner("danger", `${test.model} did not pass the test. ${test.message}`);
    else {
      const speed = test.tokensPerSecond ? `about ${test.tokensPerSecond} tokens per second` : "";
      const place = test.processor === "unknown" ? "Ollama did not report whether it used the GPU" : `Ran on: ${processorText(test)}`;
      node = banner(test.processor === "cpu" || test.processor === "mixed" ? "warning" : "success", "");
      const body = el("div", "ai-test");
      body.append(el("strong", "", `${test.model} works`), el("span", "", [place, speed, test.loadSeconds ? `loaded in ${test.loadSeconds} s` : ""].filter(Boolean).join(" · ")));
      if (test.reply) body.append(el("span", "ai-muted", `It answered: ${test.reply}`));
      node.append(body);
    }
    node.dataset.testid = "ai-test-result";
    node.dataset.aiTestResult = "";
    return node;
  }

  // --- Suggested and saved models (Build 222) -----------------------------------

  const FILTERS = [["chat", "Chat"], ["coding", "Coding"], ["vision", "Pictures"], ["small", "Small and fast"], ["all", "All"], ["saved", "Saved by you"]];
  const FITS = {
    gpu: ["Fits the GPU", "running"],
    partial: ["Partly on CPU, slower", "degraded"],
    cpu: ["CPU only, slow", "degraded"],
    "too-big": ["Too big", "error"],
    unknown: ["Unknown", "offline"],
    checking: ["Checking…", "offline"],
  };

  function pill(text, status) {
    const node = el("span", "ahx-status", text);
    node.dataset.status = status;
    return node;
  }

  function drawCatalog(server) {
    const node = section("Find a model");
    node.dataset.testid = "ai-catalog";
    const { catalog } = state;
    if (!catalog) {
      node.append(el("p", "ai-muted", "Reading the list…"));
      return node;
    }
    if (catalog.error) {
      node.append(banner("warning", `${catalog.error} You can still download a model by its name below.`));
      return node;
    }
    const filters = el("div", "ai-actions ai-filters");
    filters.setAttribute("role", "group");
    filters.setAttribute("aria-label", "Kind of model");
    FILTERS.forEach(([key, label]) => {
      const choice = button(label, () => {
        state.filter = key;
        render();
      }, { action: `filter-${key}` });
      choice.setAttribute("aria-pressed", String(state.filter === key));
      choice.dataset.aiFocus = `filter:${server.id}:${key}`;
      filters.append(choice);
    });
    node.append(filters);

    const mine = state.filter === "saved";
    if (mine && catalog.savedError) {
      node.append(banner("danger", catalog.savedError));
      return node;
    }
    const models = mine ? catalog.saved : catalog.models.filter((model) => state.filter === "all" || model.uses.includes(state.filter));
    if (models.length) {
      node.append(table(["Model", "Size", "On this computer", ""], models.map((model) => catalogRow(server, model, mine)), "ai-catalog-table"));
      node.append(el("p", "ai-muted", "This is an estimate from the size and the memory of this computer. After the download, Test shows where a model really runs."));
    } else {
      node.append(el("p", "ai-muted", "Nothing saved yet. Save models you want to remember, from ollama.com or Hugging Face."));
    }
    if (mine) node.append(drawSaveForm(server));
    return node;
  }

  // What the page can say now. While the memory is still being read, a model
  // that does not fit the GPU is being checked, not unknown.
  function assess(server, sizeBytes) {
    const known = state.memory?.nodeId === state.nodeId;
    const result = fit.assessFit({ sizeBytes, compute: server.compute, systemMemoryBytes: known ? state.memory.bytes : null });
    return result === "unknown" && !known && sizeBytes && server.compute ? "checking" : result;
  }

  function updateFits() {
    for (const node of content.querySelectorAll("[data-ai-fit]")) {
      const server = (state.status?.servers || []).find((entry) => entry.id === node.dataset.aiFit);
      if (server) node.replaceWith(fitPill(server, Number(node.dataset.aiSize) || null));
    }
  }

  function fitPill(server, sizeBytes) {
    const node = pill(...FITS[assess(server, sizeBytes)]);
    node.dataset.aiFit = server.id;
    node.dataset.aiSize = sizeBytes || "";
    return node;
  }

  function catalogRow(server, model, mine) {
    const installed = server.models.find((entry) => fit.sameModel(entry.name, model.name));
    const pulling = activePulls().some((pull) => pull.serverId === server.id && fit.sameModel(pull.model, model.name));
    // A saved model has no size until Ollama has it.
    const sizeBytes = model.sizeBytes || installed?.sizeBytes || null;
    const newEnough = fit.isNewEnough(server.version, model.minOllama);

    const about = el("div", "ai-model");
    about.append(el("strong", "", model.name));
    const text = mine ? model.note : `${model.summary} License: ${model.license}.`;
    if (text) about.append(el("span", "ai-muted", text));

    const actions = [];
    if (installed) actions.push(el("span", "ahx-badge", "Installed"));
    else {
      actions.push(button(pulling ? "Downloading…" : "Download", () => pullListed(server, model, assess(server, sizeBytes)), {
        action: "catalog-pull",
        name: `Download ${model.name}`,
        disabled: pulling || !newEnough || state.busy.has(`pull:${server.id}`),
      }));
    }
    if (mine) {
      const disabled = state.busy.has("saved");
      actions.push(button("Edit note", () => {
        state.drafts.set(`${draftKey(server)}|name`, model.name);
        state.drafts.set(`${draftKey(server)}|note`, model.note);
        render();
        [...content.querySelectorAll("[data-ai-focus]")].find((entry) => entry.dataset.aiFocus === `note:${server.id}`)?.focus();
      }, { action: "saved-edit", name: `Edit the note of ${model.name}`, disabled }));
      actions.push(button("Remove", () => removeSaved(model), { action: "saved-remove", name: `Remove ${model.name} from your list`, disabled }));
    }
    return [about, sizeBytes ? bytes(sizeBytes) : "Unknown", newEnough ? fitPill(server, sizeBytes) : pill(`Needs Ollama ${model.minOllama}`, "degraded"), actions];
  }

  function drawSaveForm(server) {
    const form = el("form", "ai-download");
    form.dataset.testid = "ai-save-form";
    const field = (key, label, placeholder, maxLength) => {
      const wrap = el("label", "ssh-field");
      const input = el("input");
      const draft = `${draftKey(server)}|${key}`;
      input.type = "text";
      input.placeholder = placeholder;
      input.maxLength = maxLength;
      input.autocomplete = "off";
      input.spellcheck = false;
      input.dataset.aiFocus = `${key}:${server.id}`;
      input.value = state.drafts.get(draft) || "";
      input.addEventListener("input", () => state.drafts.set(draft, input.value));
      wrap.append(el("span", "", label), input);
      return wrap;
    };
    const submit = button("Save to your list", () => {}, { action: "saved-save", disabled: state.busy.has("saved") });
    submit.type = "submit";
    form.append(field("name", "Model name", "hf.co/owner/model", 250), field("note", "Note (optional)", "What you use it for", 200), submit);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      saveModel(server);
    });
    return form;
  }

  function table(headings, rows, className = "") {
    const wrap = el("div", "ahx-table-wrap");
    const node = el("table", `ahx-table ai-table${className ? ` ${className}` : ""}`);
    const head = el("tr");
    headings.forEach((heading) => {
      const cell = el("th", "", heading || "Actions");
      cell.scope = "col";
      head.append(cell);
    });
    const body = el("tbody");
    rows.forEach((row) => {
      const line = el("tr");
      row.forEach((value) => {
        const cell = el("td");
        if (Array.isArray(value)) {
          const actions = el("div", "ai-actions ai-actions--end");
          actions.append(...value);
          cell.append(actions);
        } else if (value instanceof Node) cell.append(value);
        else cell.textContent = value;
        line.append(cell);
      });
      body.append(line);
    });
    const headGroup = el("thead");
    headGroup.append(head);
    node.append(headGroup, body);
    wrap.append(node);
    return wrap;
  }

  function drawDownload(server) {
    const node = section("Download by name");
    node.dataset.testid = "ai-download";
    const form = el("form", "ai-download");
    const field = el("label", "ssh-field");
    const input = el("input");
    input.type = "text";
    input.placeholder = "llama3.2:3b";
    input.maxLength = 250;
    input.autocomplete = "off";
    input.spellcheck = false;
    input.dataset.aiModelInput = server.id;
    input.dataset.aiFocus = `model:${server.id}`;
    input.value = state.drafts.get(draftKey(server)) || "";
    input.addEventListener("input", () => state.drafts.set(draftKey(server), input.value));
    field.append(el("span", "", "Model name"), input);
    const submit = button("Download", () => {}, { action: "pull", variant: "primary", disabled: state.busy.has(`pull:${server.id}`) });
    submit.type = "submit";
    form.append(field, submit);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const model = input.value.trim();
      if (!model) {
        toast("Enter a model name such as llama3.2:3b.", "error");
        input.focus();
        return;
      }
      pullModel(server, model);
    });
    node.append(form, el("p", "ai-muted", "Use a name from ollama.com/library, or hf.co/owner/model for Hugging Face. Models are often several GB."));
    (state.status?.pulls || []).filter((pull) => pull.serverId === server.id && ["downloading", "failed"].includes(pull.state)).forEach((pull) => node.append(drawPull(pull)));
    return node;
  }

  function drawPull(pull) {
    const node = el("div", "ai-pull");
    node.dataset.aiPullId = pull.id;
    node.dataset.testid = "ai-pull";
    if (pull.state === "failed") {
      node.append(el("strong", "", pull.model), banner("danger", pull.error || "The download failed."));
      return node;
    }
    const nodeId = state.nodeId;
    const head = el("div", "ai-pull__head");
    const bar = el("div", "ahx-progress");
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-label", `Downloading ${pull.model}`);
    bar.append(el("span"));
    head.append(el("strong", "", pull.model), button("Cancel", () => act(`cancel:${pull.id}`, async () => {
      unwrap(await api().cancelPull({ nodeId, pullId: pull.id }), "The download could not be cancelled.");
    }, "The download could not be cancelled."), { action: "cancel", name: `Cancel downloading ${pull.model}` }));
    node.append(head, bar, el("p", "ai-muted", ""));
    return node;
  }

  function updateProgress() {
    for (const pull of activePulls()) {
      const node = [...content.querySelectorAll("[data-ai-pull-id]")].find((entry) => entry.dataset.aiPullId === pull.id);
      const bar = node?.querySelector(".ahx-progress");
      if (!bar) continue;
      const known = pull.totalBytes > 0;
      const percent = known ? Math.min(100, Math.floor((pull.completedBytes / pull.totalBytes) * 100)) : 0;
      bar.dataset.indeterminate = known ? "false" : "true";
      bar.firstElementChild.style.width = known ? `${percent}%` : "";
      if (known) bar.setAttribute("aria-valuenow", String(percent));
      else bar.removeAttribute("aria-valuenow");
      node.querySelector(".ai-muted").textContent = known ? `${percent}%, ${bytes(pull.completedBytes) === "—" ? "0 B" : bytes(pull.completedBytes)} of ${bytes(pull.totalBytes)}` : "Preparing the download…";
    }
  }

  // --- Assistant settings: offer the installed models -----------------------------

  const modelField = document.querySelector('[data-setting="ai.ollamaModel"]');
  const modelList = document.getElementById("ai-ollama-models");
  modelField?.addEventListener("focus", async () => {
    const result = await api()?.getStatus({ nodeId: THIS_PC }).catch(() => null);
    const origin = (value) => {
      try { return new URL(value).origin.replace("//localhost", "//127.0.0.1"); } catch { return null; }
    };
    const wanted = origin(document.querySelector('[data-setting="ai.ollamaUrl"]')?.value);
    const server = (result?.servers || []).find((entry) => entry.state === "running" && wanted && origin(entry.address) === wanted);
    modelList?.replaceChildren(...(server?.models || []).filter((model) => !model.cloud).map((model) => new Option("", model.name)));
  });

  // --- Wiring -------------------------------------------------------------------

  computerSelect.addEventListener("change", () => {
    state.nodeId = computerSelect.value;
    state.status = null;
    state.error = null;
    refresh();
  });
  refreshButton.addEventListener("click", () => refresh());
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && activePulls().length && page.classList.contains("is-active")) refresh({ quiet: true });
    else schedulePoll();
  });

  window.AnxAiPage = {
    show: () => refresh(),
    refresh: () => refresh({ quiet: Boolean(state.status) }),
    hide: () => clearTimeout(state.pollTimer),
  };
  // app.js may have opened this page (last page) before this script loaded.
  if (page.classList.contains("is-active")) refresh();
})();
