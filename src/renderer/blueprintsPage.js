// Build 219 Blueprints page (docs/anxhost/BLUEPRINTS.md). Loaded after
// app.js and reuses its helpers (showToast, activateModal,
// confirmDestructiveAction, createSecurityConfirmation, nodesState,
// showPage, selectInstance). Everything this page shows comes from the main
// process; hiding or disabling a control here is presentation only, the
// main process re-checks every plan, approval and permission.
//
// ISTU flow: Choose Blueprint -> Choose Computer -> Review -> Configure ->
// Approve -> Deploy, then the deployment's progress on the Deployments tab.
// Build 220: a service can have its own computer, and a deployment can be
// compared with its Blueprint (Compare -> Review -> Apply).
(function () {
  "use strict";

  const page = document.querySelector('[data-page="blueprints"]');
  if (!page) return;
  const api = () => window.anxos?.blueprints || null;

  const state = {
    tab: "library",
    library: null,
    deployments: [],
    loading: false,
    error: null,
    pollTimer: null,
    focusDeploymentId: null,
    drawn: null,
    // Deployments whose "What happened" list is open: the page is drawn again
    // every 2 seconds while one runs.
    openLogs: new Set(),
  };

  const STATE_LABELS = {
    pending: ["Waiting", "stopped"],
    installing: ["Installing", "updating"],
    installed: ["Installed", "updating"],
    done: ["Done", "running"],
    failed: ["Failed", "error"],
    skipped: ["Skipped", "degraded"],
    cancelled: ["Cancelled", "stopped"],
    interrupted: ["Interrupted", "degraded"],
    removed: ["Removed", "offline"],
    running: ["Deploying", "updating"],
    cancelling: ["Cancelling", "stopping"],
    succeeded: ["Deployed", "running"],
    partial: ["Finished with problems", "degraded"],
  };
  const RUNTIME_LABELS = { docker: "Docker", java: "Java", steamcmd: "SteamCMD", native: "Native", unknown: "Unknown" };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function button(label, onClick, { variant = "", action = "", disabled = false, title = "" } = {}) {
    const node = el("button", `inline-action${variant ? ` inline-action--${variant}` : ""}`, label);
    node.type = "button";
    if (action) node.dataset.blueprintAction = action;
    if (disabled) node.disabled = true;
    if (title) node.title = title;
    node.addEventListener("click", (event) => {
      event.preventDefault();
      onClick?.(event);
    });
    return node;
  }

  function statusPill(stateName) {
    const [label, status] = STATE_LABELS[stateName] || [stateName || "Unknown", "offline"];
    const node = el("span", "ahx-status", label);
    node.dataset.status = status;
    return node;
  }

  function toast(message, tone) {
    if (typeof showToast === "function") showToast(message, tone);
  }

  function unwrap(result, fallback) {
    if (result && result.ok === false) {
      const error = new Error(result.error?.message || fallback);
      error.code = result.error?.code;
      error.details = result.error?.details;
      throw error;
    }
    return result;
  }

  function formatMb(value) {
    if (!Number.isFinite(value) || value <= 0) return "Not set";
    return value >= 1024 ? `${(value / 1024).toFixed(value % 1024 === 0 ? 0 : 1)} GB` : `${value} MB`;
  }

  function formatTime(value) {
    if (!value) return "—";
    try {
      return new Date(value).toLocaleString();
    } catch {
      return String(value);
    }
  }

  function nodes() {
    // app.js declares nodesState with let: a global binding, not a window property.
    // eslint-disable-next-line no-undef
    const registry = typeof nodesState !== "undefined" ? nodesState : null;
    const list = Array.isArray(registry?.nodes) ? registry.nodes : [];
    const usable = list.filter((node) => node && node.enabled !== false);
    if (!usable.some((node) => node.id === "application-host")) {
      usable.unshift({ id: "application-host", kind: "application-host", displayName: "This PC" });
    }
    return usable;
  }

  function nodeName(node) {
    if (!node) return "Unknown computer";
    if (node.kind === "application-host") return node.displayName || "This PC";
    return node.displayName || node.name || node.id;
  }

  // --- Data ---------------------------------------------------------------

  async function refresh({ quiet = false } = {}) {
    const bridge = api();
    if (!bridge) {
      state.error = "Blueprints aren't available in this window.";
      render();
      return;
    }
    if (!quiet) {
      state.loading = true;
      render();
    }
    try {
      const [library, deployments] = await Promise.all([
        bridge.list().then((result) => unwrap(result, "Blueprints couldn't be loaded.")),
        bridge.listDeployments().then((result) => unwrap(result, "Deployments couldn't be loaded.")),
      ]);
      state.library = library;
      state.deployments = Array.isArray(deployments.deployments) ? deployments.deployments : [];
      state.error = null;
    } catch (error) {
      state.error = error?.code === "PERMISSION_DENIED" ? "Your role can't view Blueprints." : (error?.message || "Blueprints couldn't be loaded.");
    } finally {
      state.loading = false;
      // A poll that found nothing new leaves the page alone, so keyboard focus
      // and text selection survive it.
      if (!quiet || state.drawn !== drawnContent()) render();
      schedulePoll();
    }
  }

  function schedulePoll() {
    clearTimeout(state.pollTimer);
    const active = state.deployments.some((entry) => entry.running || entry.state === "running" || entry.state === "cancelling");
    const visible = page.classList.contains("is-active") && !document.hidden;
    if (active && visible) state.pollTimer = setTimeout(() => refresh({ quiet: true }), 2000);
  }

  // --- Rendering ----------------------------------------------------------

  const content = page.querySelector("[data-blueprints-content]");
  const tabs = [...page.querySelectorAll("[data-blueprints-tab]")];

  const drawnContent = () => JSON.stringify([state.tab, state.error, state.library, state.deployments]);

  function render() {
    state.drawn = drawnContent();
    tabs.forEach((tab) => {
      const selected = tab.dataset.blueprintsTab === state.tab;
      tab.setAttribute("aria-selected", selected ? "true" : "false");
      tab.classList.toggle("is-active", selected);
    });
    const count = page.querySelector("[data-blueprints-deployment-count]");
    if (count) {
      const active = state.deployments.filter((entry) => entry.state === "running" || entry.state === "cancelling").length;
      count.textContent = active ? String(active) : "";
      count.hidden = active === 0;
    }
    if (!content) return;
    content.replaceChildren();
    if (state.loading && !state.library) {
      const loading = el("div", "ahx-state", "Loading Blueprints…");
      loading.dataset.kind = "empty";
      content.append(loading);
      return;
    }
    if (state.error) {
      const error = el("div", "ahx-state");
      error.dataset.kind = "error";
      error.append(el("p", "", state.error), button("Try again", () => refresh()));
      content.append(error);
      return;
    }
    if (state.tab === "deployments") renderDeployments();
    else renderLibrary();
  }

  function renderLibrary() {
    const library = state.library || { builtin: [], blueprints: [], unavailable: [] };
    const intro = el("p", "blueprints-intro", "A Blueprint describes servers and services to set up together: which Marketplace templates, their ports, memory, order and backups. Deploying one shows you exactly what will happen on each computer you choose before anything is installed. Blueprints never carry passwords, keys or files.");
    content.append(intro);

    const mine = el("section", "blueprints-section");
    mine.setAttribute("aria-labelledby", "blueprints-mine-title");
    const mineHead = el("div", "blueprints-section__head");
    const mineTitle = el("h2", "", "Your Blueprints");
    mineTitle.id = "blueprints-mine-title";
    mineHead.append(mineTitle);
    mine.append(mineHead);
    if (!library.blueprints.length && !library.unavailable.length) {
      const empty = el("div", "ahx-state");
      empty.dataset.kind = "empty";
      empty.append(
        el("p", "", "You haven't made a Blueprint yet."),
        el("p", "blueprints-muted", "Start from an example below, build one from scratch, or save servers you already run."),
      );
      mine.append(empty);
    } else {
      const grid = el("div", "blueprints-grid");
      library.blueprints.forEach((blueprint) => grid.append(blueprintCard(blueprint)));
      library.unavailable.forEach((entry) => grid.append(unavailableCard(entry)));
      mine.append(grid);
    }
    content.append(mine);

    const builtin = el("section", "blueprints-section");
    builtin.setAttribute("aria-labelledby", "blueprints-builtin-title");
    const builtinTitle = el("h2", "", "Examples");
    builtinTitle.id = "blueprints-builtin-title";
    builtin.append(builtinTitle, el("p", "blueprints-muted", "Ready to deploy, or duplicate one to make it your own. Built from AnxHost's reviewed Marketplace templates."));
    const builtinGrid = el("div", "blueprints-grid");
    library.builtin.forEach((blueprint) => builtinGrid.append(blueprintCard(blueprint)));
    builtin.append(builtinGrid);
    content.append(builtin);
  }

  function blueprintCard(blueprint) {
    const card = el("article", "blueprint-card ahx-card");
    card.dataset.testid = "blueprints-card";
    card.dataset.blueprintId = blueprint.id;
    const header = el("div", "blueprint-card__header");
    header.append(el("h3", "blueprint-card__title", blueprint.name));
    if (blueprint.builtin) header.append(el("span", "ahx-badge", "Example"));
    else if (blueprint.source?.kind === "imported") header.append(el("span", "ahx-badge", "Imported"));
    else if (blueprint.source?.kind === "saved-environment") header.append(el("span", "ahx-badge", "Saved from servers"));
    card.append(header);
    if (blueprint.description) card.append(el("p", "blueprint-card__description", blueprint.description));
    const requirements = blueprint.requirements || {};
    const services = el("ol", "blueprint-card__services");
    services.setAttribute("aria-label", "Services, in install order");
    const order = Array.isArray(requirements.order) ? requirements.order : blueprint.services.map((service) => service.key);
    order.forEach((key) => {
      const service = (requirements.services || []).find((entry) => entry.key === key);
      if (!service) return;
      const item = el("li", "blueprint-card__service");
      item.append(el("strong", "", service.name), el("span", "blueprints-muted", ` ${service.templateName}${service.ports?.length ? ` · port ${service.ports.join(", ")}` : ""}${service.dependsOn?.length ? ` · after ${service.dependsOn.map((dependency) => (requirements.services || []).find((entry) => entry.key === dependency)?.name || dependency).join(", ")}` : ""}`));
      services.append(item);
    });
    card.append(services);
    const facts = el("dl", "blueprint-card__facts");
    const fact = (label, value) => facts.append(el("dt", "", label), el("dd", "", value));
    if (blueprint.revision?.number) fact("Revision", String(blueprint.revision.number));
    fact("Memory (estimate)", formatMb(requirements.totalMemoryMb));
    fact("Runs with", (requirements.runtimes || []).map((runtime) => RUNTIME_LABELS[runtime] || runtime).join(", ") || "—");
    fact("Systems", (requirements.platforms || []).map((platform) => (platform === "windows" ? "Windows" : "Linux")).join(" or ") || "None in common");
    card.append(facts);
    const actions = el("div", "blueprint-card__actions settings-actions");
    actions.append(button("Deploy…", () => openDeployWizard({ blueprint }), { variant: "primary", action: "deploy" }));
    if (!blueprint.builtin) actions.append(button("Edit", () => openEditor(blueprint), { action: "edit" }));
    actions.append(button("Duplicate", () => duplicate(blueprint), { action: "duplicate" }));
    actions.append(button("Export", () => exportBlueprint(blueprint), { action: "export" }));
    if (!blueprint.builtin) {
      actions.append(button("Rename", () => rename(blueprint), { action: "rename" }));
      actions.append(button("Delete", () => remove(blueprint), { variant: "danger", action: "delete" }));
    }
    card.append(actions);
    return card;
  }

  function unavailableCard(entry) {
    const card = el("article", "blueprint-card ahx-card blueprint-card--unavailable");
    card.dataset.testid = "blueprints-card";
    card.dataset.blueprintId = entry.id || "unknown";
    card.append(el("h3", "blueprint-card__title", entry.name || "Unnamed Blueprint"));
    const banner = el("p", "ahx-banner", `Can't be used: ${entry.errors?.[0]?.message || "it no longer matches this app's Marketplace."}`);
    banner.dataset.tone = "warning";
    card.append(banner);
    if (entry.id) {
      const actions = el("div", "blueprint-card__actions settings-actions");
      actions.append(button("Delete", () => remove(entry), { variant: "danger", action: "delete" }));
      card.append(actions);
    }
    return card;
  }

  function renderDeployments() {
    if (!state.deployments.length) {
      const empty = el("div", "ahx-state");
      empty.dataset.kind = "empty";
      empty.append(el("p", "", "Nothing deployed from a Blueprint yet."), el("p", "blueprints-muted", "Deployments appear here with their servers, progress and anything that needs your attention."));
      content.append(empty);
      return;
    }
    const list = el("div", "blueprint-deployments");
    state.deployments.forEach((deployment) => list.append(deploymentCard(deployment)));
    content.append(list);
    if (state.focusDeploymentId) {
      const target = list.querySelector(`[data-deployment-id="${CSS.escape(state.focusDeploymentId)}"]`);
      target?.scrollIntoView?.({ block: "nearest" });
      state.focusDeploymentId = null;
    }
  }

  function deploymentCard(deployment) {
    const card = el("article", "blueprint-deployment ahx-card");
    card.dataset.testid = "blueprints-deployment";
    card.dataset.deploymentId = deployment.id;
    const header = el("div", "blueprint-card__header");
    header.append(el("h3", "blueprint-card__title", deployment.blueprintName), statusPill(deployment.state));
    card.append(header);
    const summary = el("dl", "blueprint-card__facts");
    const fact = (label, value) => summary.append(el("dt", "", label), el("dd", "", value));
    const several = isSpread(deployment);
    fact(several ? "Computers" : "Computer", deployment.nodeName || deployment.computer?.name || "This PC");
    if (deployment.revision?.number) fact("Revision", String(deployment.revision.number));
    fact("Started", formatTime(deployment.startedAt));
    if (deployment.finishedAt) fact("Finished", formatTime(deployment.finishedAt));
    if ((deployment.attempts || 1) > 1) fact("Attempts", String(deployment.attempts));
    card.append(summary);

    const done = deployment.services.filter((service) => service.state === "done").length;
    const progress = el("div", "ahx-progress");
    progress.setAttribute("role", "progressbar");
    progress.setAttribute("aria-label", "Deployment progress");
    progress.setAttribute("aria-valuemin", "0");
    progress.setAttribute("aria-valuemax", String(deployment.services.length));
    progress.setAttribute("aria-valuenow", String(done));
    const bar = el("span", "ahx-progress__bar");
    bar.style.width = `${Math.round((done / Math.max(deployment.services.length, 1)) * 100)}%`;
    progress.append(bar);
    card.append(progress, el("p", "blueprints-muted", `${done} of ${deployment.services.length} service${deployment.services.length === 1 ? "" : "s"} done.`));

    const steps = el("ol", "ahx-steps blueprint-deployment__services");
    deployment.services.forEach((service) => {
      const step = el("li", "ahx-step blueprint-deployment__service");
      step.dataset.state = ({ done: "complete", installing: "running", installed: "running", failed: "failed", skipped: "skipped", cancelled: "skipped", interrupted: "failed", removed: "skipped" })[service.state] || "pending";
      const title = el("div", "blueprint-deployment__service-title");
      title.append(el("strong", "", service.name), statusPill(service.state));
      step.append(title);
      step.append(el("span", "blueprints-muted", `${service.templateName}${several && service.nodeName ? ` · on ${service.nodeName}` : ""}${service.instanceId ? ` · server "${service.instanceId}"` : ""}${service.ports?.length ? ` · port ${service.ports.join(", ")}` : ""}`));
      if (service.backup && service.state !== "removed") {
        step.append(el("span", "blueprints-muted", service.backup.state === "done" ? `Backups every ${service.backup.intervalHours} h` : service.backup.state === "failed" ? `Backup schedule not saved: ${service.backup.error?.message || "unknown error"}` : `Backups every ${service.backup.intervalHours} h once installed`));
      }
      if (service.error) {
        const error = el("p", "blueprint-deployment__error", service.error.message);
        step.append(error);
      }
      if (service.state === "done" && service.instanceId) {
        const open = button(service.runtime === "docker" ? "Open in Docker" : "Open in My Servers", () => openService(deployment, service), { action: "open-service" });
        step.append(open);
      }
      steps.append(step);
    });
    card.append(steps);

    if (Array.isArray(deployment.log) && deployment.log.length) {
      const details = el("details", "ahx-disclosure blueprint-deployment__log");
      details.open = state.openLogs.has(deployment.id);
      details.addEventListener("toggle", () => {
        if (!details.isConnected) return;
        if (details.open) state.openLogs.add(deployment.id);
        else state.openLogs.delete(deployment.id);
      });
      details.append(el("summary", "", "What happened"));
      const log = el("ol", "");
      deployment.log.slice(-20).forEach((line) => log.append(el("li", "", `${formatTime(line.at)} — ${line.message}`)));
      details.append(log);
      card.append(details);
    }

    if (deployment.blueprintChanged && deployment.state !== "running" && deployment.state !== "cancelling") {
      card.append(el("p", "blueprint-deployment__changed", "The Blueprint was changed after this was deployed. Compare to see what's different."));
    }
    const actions = el("div", "blueprint-card__actions settings-actions");
    const active = deployment.state === "running" || deployment.state === "cancelling";
    if (active) {
      actions.append(button("Cancel", () => cancelDeployment(deployment), { action: "cancel", disabled: deployment.state === "cancelling", title: "Stops before the next service. The service being installed finishes first." }));
    } else {
      if (["partial", "failed", "cancelled", "interrupted"].includes(deployment.state)) {
        actions.append(button("Retry", () => openDeployWizard({ deployment }), { variant: "primary", action: "retry", title: `Checks the computer${several ? "s" : ""} again and continues from the first unfinished service.` }));
      }
      if (deployment.services.some((service) => service.state !== "removed")) {
        actions.append(button("Compare with Blueprint…", () => openCompare(deployment), { action: "compare", title: "Shows what is different now. Nothing changes until you choose and approve it." }));
      }
      actions.append(button("Remove…", () => removeDeployment(deployment), { action: "remove-deployment" }));
    }
    if (deployment.hasCredentials) actions.append(button("Show passwords (once)", () => showCredentials(deployment), { action: "credentials" }));
    card.append(actions);
    return card;
  }

  function isSpread(deployment) {
    return new Set(deployment.services.map((service) => service.nodeId || deployment.nodeId || null)).size > 1;
  }

  // Opens the server on the computer it was deployed to, like the update list
  // and the fleet view do. Another computer can have a server of the same name.
  /* eslint-disable no-undef */
  async function openService(deployment, service) {
    const nodeId = service.nodeId || deployment.nodeId || "application-host";
    const docker = service.runtime === "docker";
    const sameComputer = getSelectedNodeId() === nodeId;
    // Showing a container on the same computer doesn't leave the open server.
    if (!(sameComputer && docker) && !(await confirmSwitchInstance(sameComputer ? service.instanceId : null))) return;
    if (!sameComputer) await selectNode(nodeId);
    // selectNode says why when the computer can't be selected any more.
    if (getSelectedNodeId() !== nodeId) return;
    if (docker) {
      showPage("docker");
      await refreshDockerStatus();
      setDockerTab("overview");
      selectDockerContainer(getDockerContainers().find((container) => container?.name === service.instanceId)?.id);
      return;
    }
    showPage("instances");
    await refreshInstances();
    selectInstance(service.instanceId);
  }
  /* eslint-enable no-undef */

  // --- Library actions ----------------------------------------------------

  async function duplicate(blueprint) {
    try {
      const result = unwrap(await api().duplicate(blueprint.id), "The Blueprint couldn't be duplicated.");
      toast(`Made "${result.blueprint.name}".`, "success");
      await refresh({ quiet: true });
    } catch (error) {
      toast(error.message, "warning");
    }
  }

  async function rename(blueprint) {
    const name = typeof createSecurityTextPrompt === "function"
      ? await createSecurityTextPrompt({ title: "Rename Blueprint", message: "Give this Blueprint a new name. Deployments made from it keep their own copy.", label: "Name", initialValue: blueprint.name, confirmLabel: "Rename", validate: (value) => (String(value || "").trim() ? "" : "Enter a name.") })
      : null;
    if (!name) return;
    try {
      unwrap(await api().rename(blueprint.id, String(name).trim()), "The Blueprint couldn't be renamed.");
      toast("Renamed.", "success");
      await refresh({ quiet: true });
    } catch (error) {
      toast(error.message, "warning");
    }
  }

  async function remove(blueprint) {
    const kept = state.deployments.filter((entry) => entry.blueprintId === blueprint.id).length;
    const confirmed = typeof confirmDestructiveAction === "function" ? await confirmDestructiveAction({
      title: `Delete "${blueprint.name}"?`,
      message: "This deletes the Blueprint definition only.",
      confirmLabel: "Delete Blueprint",
      impact: {
        what: "Removes the Blueprint from your library.",
        computer: "This PC (the library is stored here)",
        servers: "Not affected. Servers deployed from it keep running and stay in My Servers and Docker.",
        data: kept ? `Kept. ${kept} deployment record${kept === 1 ? "" : "s"} keep their own copy of this Blueprint.` : "No server data is touched.",
        ifFails: "Nothing changes.",
      },
    }) : window.confirm(`Delete ${blueprint.name}?`);
    if (!confirmed) return;
    try {
      unwrap(await api().delete(blueprint.id), "The Blueprint couldn't be deleted.");
      toast("Blueprint deleted. Deployed servers were not touched.", "success");
      await refresh({ quiet: true });
    } catch (error) {
      toast(error.message, "warning");
    }
  }

  async function exportBlueprint(blueprint) {
    try {
      const result = unwrap(await api().export(blueprint.id), "The Blueprint couldn't be exported.");
      if (result.canceled) return;
      toast(`Exported ${result.fileName}. It contains no passwords, keys or computer details.`, "success");
    } catch (error) {
      toast(error.message, "warning");
    }
  }

  async function importBlueprint() {
    try {
      const result = unwrap(await api().import(), "The file couldn't be imported.");
      if (result.canceled) return;
      toast(`Imported "${result.blueprint.name}". Review it before deploying.`, "success");
      state.tab = "library";
      await refresh({ quiet: true });
    } catch (error) {
      const first = error.details?.errors?.[0];
      toast(first ? `${error.message}` : error.message, "warning");
    }
  }

  // --- Dialog scaffolding ---------------------------------------------------

  function openDialog({ title, eyebrow = "Blueprints", label, wide = true, initialFocus = null }) {
    const overlay = el("div", "app-modal-backdrop");
    const dialog = el("section", `app-modal blueprint-dialog${wide ? " blueprint-dialog--wide" : ""}`);
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-label", label || title);
    dialog.tabIndex = -1;
    const close = el("button", "app-modal__close", "×");
    close.type = "button";
    close.setAttribute("aria-label", "Close");
    const header = el("div", "app-modal__header app-modal__header--stacked");
    header.append(el("p", "eyebrow", eyebrow), el("h2", "", title));
    const body = el("div", "blueprint-dialog__body");
    const footer = el("div", "settings-actions blueprint-dialog__footer");
    dialog.append(close, header, body, footer);
    overlay.append(dialog);
    let deactivate = () => {};
    const onKeyDown = (event) => {
      if (event.key === "Escape") finish();
    };
    function finish() {
      document.removeEventListener("keydown", onKeyDown);
      deactivate();
      overlay.remove();
    }
    close.addEventListener("click", finish);
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) finish();
    });
    document.addEventListener("keydown", onKeyDown);
    document.body.append(overlay);
    if (typeof activateModal === "function") deactivate = activateModal(overlay, { initialFocus: () => initialFocus?.(dialog) || dialog.querySelector("input, select, button:not(.app-modal__close)") || dialog });
    return { overlay, dialog, header, body, footer, close: finish };
  }

  function field(labelText, control, hint) {
    const wrapper = el("label", "settings-field blueprint-field");
    wrapper.append(el("span", "", labelText), control);
    if (hint) wrapper.append(el("small", "blueprints-muted", hint));
    return wrapper;
  }

  // Starts empty: AnxHost never suggests where a service should go.
  function computerSelect(options, value, onChange) {
    const select = el("select");
    [["", "Choose a computer"], ...options].forEach(([id, label]) => {
      const option = el("option", "", label);
      option.value = id;
      select.append(option);
    });
    select.value = value || "";
    select.addEventListener("change", () => onChange(select.value));
    return select;
  }

  function input(value = "", { type = "text", placeholder = "", maxLength = 120 } = {}) {
    const node = el("input");
    node.type = type;
    node.value = value === undefined || value === null ? "" : String(value);
    node.placeholder = placeholder;
    node.maxLength = maxLength;
    node.autocomplete = "off";
    return node;
  }

  function showErrors(container, error) {
    container.replaceChildren();
    const errors = Array.isArray(error?.details?.errors) && error.details.errors.length ? error.details.errors : [{ message: error?.message || "Something went wrong." }];
    const banner = el("div", "ahx-banner");
    banner.dataset.tone = "danger";
    banner.setAttribute("role", "alert");
    const list = el("ul", "");
    errors.slice(0, 6).forEach((entry) => list.append(el("li", "", entry.message)));
    banner.append(list);
    container.append(banner);
  }

  // --- Editor -------------------------------------------------------------

  function compatibleTemplates() {
    return Array.isArray(state.library?.compatibleTemplates) ? state.library.compatibleTemplates : [];
  }

  function slugKey(value, taken) {
    let base = String(value || "service").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^[^a-z]+/, "").replace(/-+$/g, "").slice(0, 28) || "service";
    let key = base;
    let suffix = 2;
    while (taken.has(key)) key = `${base}-${suffix++}`;
    return key;
  }

  // The name a service added to the list starts with. Two servers can't share
  // one (the main process refuses it), so the second Paper is "... 2".
  function newServiceName(name, services) {
    const taken = new Set(services.map((service) => String(service.name || "").trim().toLowerCase()));
    let candidate = name;
    for (let suffix = 2; taken.has(candidate.toLowerCase()); suffix += 1) candidate = `${name} ${suffix}`;
    return candidate;
  }

  function openEditor(blueprint = null) {
    const templates = compatibleTemplates();
    const draft = blueprint
      ? JSON.parse(JSON.stringify({ id: blueprint.id, name: blueprint.name, description: blueprint.description || "", version: blueprint.version, services: blueprint.services }))
      : { name: "", description: "", services: [] };
    const dialog = openDialog({ title: blueprint ? `Edit "${blueprint.name}"` : "New Blueprint" });
    dialog.dialog.dataset.testid = "blueprints-editor";
    const errors = el("div", "blueprint-dialog__errors");
    const name = input(draft.name, { maxLength: 80, placeholder: "For example: Friends' game night" });
    const description = el("textarea");
    description.value = draft.description;
    description.maxLength = 600;
    description.rows = 2;
    const servicesBox = el("div", "blueprint-editor__services");
    const typedPorts = new Map();
    dialog.body.append(errors, field("Name", name), field("Description", description, "Optional. Shown on the card."), el("h3", "", "Services"), servicesBox);

    function renderServices() {
      servicesBox.replaceChildren();
      if (!draft.services.length) servicesBox.append(el("p", "blueprints-muted", "Add the servers and services this Blueprint sets up."));
      draft.services.forEach((service, index) => servicesBox.append(serviceEditor(service, index)));
      const add = el("div", "blueprint-editor__add");
      const select = el("select");
      select.setAttribute("aria-label", "Marketplace template to add");
      select.append(new Option("Choose a Marketplace template…", ""));
      const categories = [...new Set(templates.map((template) => template.category || "Other"))];
      categories.forEach((category) => {
        const group = el("optgroup");
        group.label = category;
        templates.filter((template) => (template.category || "Other") === category).forEach((template) => group.append(new Option(template.displayName, template.id)));
        select.append(group);
      });
      const addButton = button("Add service", () => {
        const template = templates.find((entry) => entry.id === select.value);
        if (!template) {
          toast("Choose a template first.", "info");
          return;
        }
        const taken = new Set(draft.services.map((entry) => entry.key));
        draft.services.push({
          key: slugKey(template.id, taken),
          name: newServiceName(template.displayName, draft.services),
          templateId: template.id,
          ...(template.defaultPorts?.length ? { ports: [...template.defaultPorts] } : {}),
          ...(template.defaultRam ? { memory: template.defaultRam } : {}),
          autoStart: template.runtime === "docker",
          ...(template.userSecrets?.length ? { secrets: template.userSecrets.map((secret) => ({ setting: secret.setting, ref: slugKey(secret.setting.toLowerCase().replace(/_/g, "-"), new Set()), label: secret.label })) } : {}),
        });
        renderServices();
      }, { action: "add-service" });
      add.append(select, addButton);
      servicesBox.append(add);
    }

    function serviceEditor(service, index) {
      const template = templates.find((entry) => entry.id === service.templateId);
      const box = el("fieldset", "blueprint-editor__service");
      box.dataset.testid = "blueprints-editor-service";
      box.dataset.serviceKey = service.key;
      box.append(el("legend", "", `${index + 1}. ${template?.displayName || service.templateId}`));
      const serviceName = input(service.name, { maxLength: 60 });
      serviceName.addEventListener("input", () => {
        service.name = serviceName.value;
        // The other services' "Install after" boxes show this name.
        servicesBox.querySelectorAll("[data-names-service]").forEach((label) => {
          if (label.dataset.namesService === service.key) label.textContent = service.name || service.key;
        });
      });
      box.append(field("Server name", serviceName, "Used to name the server on the computer."));
      // What was typed is kept apart from the numbers read from it, so adding
      // or moving a service doesn't turn "abc" into "NaN".
      const ports = input(typedPorts.get(service) ?? (service.ports || []).join(", "), { placeholder: (template?.defaultPorts || []).join(", ") });
      ports.addEventListener("input", () => {
        typedPorts.set(service, ports.value);
        const values = ports.value.split(/[\s,]+/).filter(Boolean).map((value) => Number(value));
        if (values.length) service.ports = values;
        else delete service.ports;
      });
      box.append(field("Ports", ports, template?.defaultPorts?.length ? `Default: ${template.defaultPorts.join(", ")}. Opened on that computer only.` : "Opened on that computer only."));
      const memory = input(service.memory || "", { placeholder: template?.defaultRam || "2G", maxLength: 8 });
      memory.addEventListener("input", () => {
        const value = memory.value.trim().toUpperCase();
        if (value) service.memory = value;
        else delete service.memory;
      });
      box.append(field("Memory", memory, `Such as 512M or 4G.${template?.defaultRam ? ` Empty uses the template's default, ${template.defaultRam}.` : ""}`));
      if (template?.minecraft) {
        const version = input(service.minecraftVersion || "latest", { maxLength: 12, placeholder: "latest" });
        version.addEventListener("input", () => { service.minecraftVersion = version.value.trim().toLowerCase() || "latest"; });
        box.append(field("Minecraft version", version, "\"latest\" or a version such as 1.21.4."));
      }
      const others = draft.services.filter((entry) => entry.key !== service.key);
      if (others.length) {
        const deps = el("div", "blueprint-editor__deps");
        deps.append(el("span", "", "Install after"));
        others.forEach((other) => {
          const label = el("label", "security-option");
          const box2 = el("input");
          box2.type = "checkbox";
          box2.checked = (service.dependsOn || []).includes(other.key);
          box2.addEventListener("change", () => {
            const set = new Set(service.dependsOn || []);
            if (box2.checked) set.add(other.key);
            else set.delete(other.key);
            if (set.size) service.dependsOn = [...set];
            else delete service.dependsOn;
          });
          const otherName = el("span", "", other.name || other.key);
          otherName.dataset.namesService = other.key;
          label.append(box2, otherName);
          deps.append(label);
        });
        box.append(deps);
      }
      const start = el("label", "security-option");
      const startBox = el("input");
      startBox.type = "checkbox";
      startBox.checked = service.autoStart === true;
      startBox.addEventListener("change", () => { service.autoStart = startBox.checked; });
      start.append(startBox, el("span", "", "Start it after it's installed"));
      box.append(start);
      if (template && template.runtime !== "docker") {
        const backup = el("div", "blueprint-editor__backup");
        const toggle = el("label", "security-option");
        const toggleBox = el("input");
        toggleBox.type = "checkbox";
        toggleBox.checked = Boolean(service.backup && service.backup.enabled !== false);
        const hours = input(service.backup?.intervalHours ?? 24, { type: "number", maxLength: 4 });
        hours.min = "1";
        hours.max = "720";
        const keep = input(service.backup?.keepLast ?? 7, { type: "number", maxLength: 3 });
        keep.min = "1";
        keep.max = "100";
        const sync = () => {
          if (!toggleBox.checked) {
            delete service.backup;
            return;
          }
          // What the fields show is what is checked and saved: 0 or an empty
          // field is refused on Save, never replaced by a default.
          service.backup = { ...(service.backup || {}), enabled: true, type: service.backup?.type || (template.minecraft ? "world" : "full"), intervalHours: Number(hours.value), keepLast: Number(keep.value) };
        };
        toggleBox.addEventListener("change", sync);
        hours.addEventListener("input", sync);
        keep.addEventListener("input", sync);
        toggle.append(toggleBox, el("span", "", "Scheduled backups"));
        backup.append(toggle, field("Every (hours)", hours), field("Keep the last", keep));
        box.append(backup);
      }
      if (Array.isArray(service.secrets) && service.secrets.length) {
        const secrets = el("div", "blueprint-editor__secrets");
        secrets.append(el("p", "blueprints-muted", "Secrets are entered when you deploy. The Blueprint stores only a reference name."));
        service.secrets.forEach((secret) => {
          const ref = input(secret.ref, { maxLength: 48 });
          ref.addEventListener("input", () => { secret.ref = ref.value.trim(); });
          secrets.append(field(`${secret.label || secret.setting} — reference name`, ref));
        });
        box.append(secrets);
      }
      const actions = el("div", "settings-actions");
      if (index > 0) actions.append(button("Move up", () => { draft.services.splice(index - 1, 0, draft.services.splice(index, 1)[0]); renderServices(); }));
      actions.append(button("Remove service", () => {
        draft.services.splice(index, 1);
        draft.services.forEach((entry) => {
          if (entry.dependsOn) {
            entry.dependsOn = entry.dependsOn.filter((key) => key !== service.key);
            if (!entry.dependsOn.length) delete entry.dependsOn;
          }
        });
        renderServices();
      }, { variant: "danger" }));
      box.append(actions);
      return box;
    }

    renderServices();
    const save = button(blueprint ? "Save changes" : "Save Blueprint", async () => {
      save.disabled = true;
      try {
        const document = {
          format: "anxhost.blueprint",
          formatVersion: 1,
          ...(draft.id ? { id: draft.id } : {}),
          name: name.value.trim(),
          description: description.value.trim(),
          version: draft.version || "1.0.0",
          services: draft.services.map((service) => {
            const copy = { ...service };
            for (const key of Object.keys(copy)) if (copy[key] === undefined) delete copy[key];
            return copy;
          }),
        };
        const result = unwrap(await api().save(document), "The Blueprint couldn't be saved.");
        toast(`Saved "${result.blueprint.name}".`, "success");
        dialog.close();
        await refresh({ quiet: true });
      } catch (error) {
        showErrors(errors, error);
        errors.scrollIntoView?.({ block: "nearest" });
      } finally {
        save.disabled = false;
      }
    }, { variant: "primary", action: "save" });
    dialog.footer.append(save, button("Cancel", () => dialog.close()));
  }

  // --- Save servers as a Blueprint ------------------------------------------

  async function openSaveFromServers() {
    const dialog = openDialog({ title: "Save servers as a Blueprint" });
    dialog.dialog.dataset.testid = "blueprints-save-servers";
    const errors = el("div", "blueprint-dialog__errors");
    const computer = el("select");
    nodes().forEach((node) => computer.append(new Option(nodeName(node), node.id)));
    computer.value = typeof getSelectedNodeId === "function" ? getSelectedNodeId() : "application-host";
    const list = el("div", "blueprint-save__servers");
    const name = input("", { maxLength: 80, placeholder: "Saved environment" });
    dialog.body.append(
      el("p", "blueprints-muted", "AnxHost copies which Marketplace template each server uses, its ports, memory and Minecraft version. Worlds, files, settings files, passwords and keys are not copied."),
      errors,
      field("Computer", computer),
      list,
      field("Blueprint name", name),
    );
    async function loadServers() {
      list.replaceChildren(el("p", "blueprints-muted", "Loading servers…"));
      try {
        const result = await window.anxos.instances.list({ nodeId: computer.value });
        const instances = Array.isArray(result) ? result : Array.isArray(result?.instances) ? result.instances : [];
        list.replaceChildren();
        if (!instances.length) {
          list.append(el("p", "blueprints-muted", "No servers on this computer."));
          return;
        }
        const compatible = new Set(compatibleTemplates().map((template) => template.id));
        instances.forEach((instance) => {
          const label = el("label", "security-option");
          const box = el("input");
          box.type = "checkbox";
          box.value = instance.id;
          const ok = compatible.has(instance.templateId);
          box.disabled = !ok;
          label.append(box, el("span", "", `${instance.displayName || instance.name || instance.id}${ok ? "" : " — can't be saved (not a compatible Marketplace server)"}`));
          list.append(label);
        });
      } catch (error) {
        list.replaceChildren(el("p", "blueprints-muted", error?.message || "Servers couldn't be loaded."));
      }
    }
    computer.addEventListener("change", loadServers);
    loadServers();
    const save = button("Save Blueprint", async () => {
      const instanceIds = [...list.querySelectorAll("input[type=checkbox]:checked")].map((box) => box.value);
      if (!instanceIds.length) {
        toast("Choose at least one server.", "info");
        return;
      }
      save.disabled = true;
      try {
        const result = unwrap(await api().createFromServers({ nodeId: computer.value, instanceIds, name: name.value.trim() }), "The Blueprint couldn't be saved.");
        toast(`Saved "${result.blueprint.name}". Your servers were not changed.`, "success");
        dialog.close();
        await refresh({ quiet: true });
      } catch (error) {
        showErrors(errors, error);
      } finally {
        save.disabled = false;
      }
    }, { variant: "primary", action: "save-from-servers" });
    dialog.footer.append(save, button("Cancel", () => dialog.close()));
  }

  // --- Deploy wizard --------------------------------------------------------

  const WIZARD_STEPS = [
    ["computer", "Computer"],
    ["review", "Review"],
    ["configure", "Configure"],
    ["approve", "Approve"],
  ];

  function openDeployWizard({ blueprint = null, deployment = null }) {
    const retry = Boolean(deployment);
    const title = retry ? `Retry "${deployment.blueprintName}"` : `Deploy "${blueprint.name}"`;
    // Arrow keys and Space act on the focused radio button, so focus starts on
    // the chosen computer. On the first one, a key press changed the choice.
    const chosenComputer = (root) => root.querySelector('input[name="blueprint-computer"]:checked');
    const dialog = openDialog({ title, initialFocus: chosenComputer });
    dialog.dialog.dataset.testid = "blueprints-deploy-wizard";
    const wizard = {
      step: retry ? "review" : "computer",
      nodeId: retry ? (deployment.nodeId || "application-host") : (typeof getSelectedNodeId === "function" ? getSelectedNodeId() : "application-host"),
      // Each service on its own computer: { serviceKey: nodeId }. Only used
      // when the user asks for it; AnxHost never fills it in.
      split: false,
      placement: {},
      plan: null,
      planError: null,
      planning: false,
      secrets: {},
      eula: false,
      dependencies: false,
      acknowledged: false,
      planRequest: 0,
    };
    const stepper = el("ol", "ahx-wizard-steps blueprint-wizard__steps");
    stepper.setAttribute("aria-label", "Deployment steps");
    dialog.header.append(stepper);
    const errors = el("div", "blueprint-dialog__errors");
    const body = el("div", "blueprint-wizard__body");
    dialog.body.append(errors, body);

    function renderStepper() {
      stepper.replaceChildren();
      const index = WIZARD_STEPS.findIndex(([id]) => id === wizard.step);
      WIZARD_STEPS.forEach(([id, label], position) => {
        if (retry && id === "computer") return;
        const item = el("li", "", label);
        if (position < index) item.dataset.state = "done";
        if (id === wizard.step) item.setAttribute("aria-current", "step");
        stepper.append(item);
      });
    }

    // Every check belongs to the computer it was asked for. A reply that comes
    // back after the user went Back, chose another computer or asked again is
    // dropped: it would put one computer's review above another's Deploy.
    async function loadPlan() {
      const request = ++wizard.planRequest;
      const nodeId = wizard.nodeId;
      const placement = wizard.split ? { ...wizard.placement } : null;
      const expected = (step) => {
        if (placement) return placement[step.key];
        return retry ? deployment.services.find((service) => service.key === step.key)?.nodeId || nodeId : nodeId;
      };
      wizard.planning = true;
      wizard.plan = null;
      wizard.planError = null;
      // These approve one plan for one computer. A new plan asks again.
      wizard.acknowledged = false;
      wizard.dependencies = false;
      render();
      try {
        const payload = retry ? { deploymentId: deployment.id } : { blueprintId: blueprint.id, nodeId: placement ? null : nodeId, placement };
        const result = unwrap(await api().plan(payload), "The computer couldn't be checked.");
        if (request !== wizard.planRequest) return;
        if (!result.plan?.steps?.every((step) => (step.nodeId || "application-host") === expected(step))) throw new Error("The reply was about another computer. Check again.");
        wizard.plan = result.plan;
      } catch (error) {
        if (request !== wizard.planRequest) return;
        wizard.planError = error.message;
      }
      wizard.planning = false;
      render();
    }

    function showStep(step) {
      wizard.step = step;
      // Choosing again ends the check that was running for the old choice.
      if (step === "computer") {
        wizard.planRequest += 1;
        wizard.planning = false;
        wizard.plan = null;
      }
      render();
    }

    function render() {
      renderStepper();
      body.replaceChildren();
      dialog.footer.replaceChildren();
      errors.replaceChildren();
      if (wizard.step === "computer") renderComputer();
      if (wizard.step === "review") renderReview();
      if (wizard.step === "configure") renderConfigure();
      if (wizard.step === "approve") renderApprove();
      // Drawing a step removes the button that was pressed. Focus stays in the
      // dialog: on the chosen computer, or on the dialog for the other steps.
      if (dialog.overlay.dataset.modalActive === "true" && !dialog.overlay.contains(document.activeElement)) {
        (chosenComputer(body) || dialog.dialog).focus();
      }
    }

    function renderComputer() {
      // Only computers that can take a server; the app itself can't.
      const targets = nodes().filter((node) => node.kind !== "application-host" && node.id !== "application-host");
      const canSplit = blueprint.services.length > 1 && targets.length > 1;
      if (!canSplit) wizard.split = false;
      body.append(el("p", "", "Which computer should run these services?"));
      const list = el("div", "blueprint-wizard__computers");
      list.setAttribute("role", "radiogroup");
      list.setAttribute("aria-label", "Computer");
      let chosen = false;
      nodes().forEach((node) => {
        const label = el("label", "blueprint-wizard__computer");
        const radio = el("input");
        radio.type = "radio";
        radio.name = "blueprint-computer";
        radio.value = node.id;
        radio.checked = !wizard.split && node.id === wizard.nodeId;
        if (node.id === wizard.nodeId) chosen = true;
        radio.addEventListener("change", () => {
          wizard.nodeId = node.id;
          wizard.split = false;
          showPlacement();
        });
        const status = typeof getNodeStatusLabel === "function" ? (() => { try { return getNodeStatusLabel(node); } catch { return ""; } })() : "";
        label.append(radio, el("strong", "", nodeName(node)), el("span", "blueprints-muted", node.kind === "application-host" ? "The AnxHost app on this PC, without an Agent" : status || "Connected computer"));
        list.append(label);
      });
      // The computer selected elsewhere in the app may not be in this list.
      if (!chosen) wizard.nodeId = null;
      const placementFields = el("fieldset", "blueprint-wizard__placement");
      placementFields.append(el("legend", "", "Where each service runs"));
      if (canSplit) {
        const label = el("label", "blueprint-wizard__computer");
        const radio = el("input");
        radio.type = "radio";
        radio.name = "blueprint-computer";
        radio.value = "each-service";
        radio.checked = wizard.split;
        radio.addEventListener("change", () => {
          wizard.split = true;
          showPlacement();
        });
        label.append(radio, el("strong", "", "Choose a computer for each service"), el("span", "blueprints-muted", "AnxHost installs each one where you say. It doesn't connect them to each other or move them later."));
        list.append(label);
        const order = blueprint.requirements?.order || blueprint.services.map((service) => service.key);
        order.forEach((key) => {
          const service = blueprint.services.find((entry) => entry.key === key);
          if (!service) return;
          if (!targets.some((node) => node.id === wizard.placement[key])) delete wizard.placement[key];
          const select = computerSelect(targets.map((node) => [node.id, nodeName(node)]), wizard.placement[key], (nodeId) => {
            if (nodeId) wizard.placement[key] = nodeId;
            else delete wizard.placement[key];
          });
          select.dataset.blueprintPlacement = key;
          placementFields.append(field(service.name, select));
        });
      }
      function showPlacement() {
        placementFields.hidden = !wizard.split;
      }
      showPlacement();
      body.append(list, placementFields);
      dialog.footer.append(button("Next: review", () => {
        const unplaced = wizard.split ? [...placementFields.querySelectorAll("select")].find((select) => !select.value) : null;
        if (unplaced) {
          toast("Choose a computer for every service first.", "info");
          unplaced.focus();
          return;
        }
        if (!wizard.split && !wizard.nodeId) {
          toast("Choose a computer first.", "info");
          return;
        }
        wizard.step = "review";
        loadPlan();
      }, { variant: "primary", action: "wizard-next" }), button("Cancel", () => dialog.close()));
    }

    function findingList(findings, severity, heading) {
      const items = findings.filter((entry) => entry.severity === severity);
      if (!items.length) return null;
      const section = el("section", `blueprint-findings blueprint-findings--${severity}`);
      section.append(el("h3", "", heading));
      const list = el("ul", "");
      items.forEach((entry) => {
        const item = el("li", "blueprint-finding");
        item.dataset.findingCode = entry.code;
        item.append(el("strong", "", entry.nodeName ? `${entry.nodeName}: ${entry.title}` : entry.title), el("span", "", entry.detail));
        list.append(item);
      });
      section.append(list);
      return section;
    }

    function renderReview() {
      if (wizard.planning) {
        body.append(el("p", "blueprints-muted", `Checking ${wizard.split || (retry && isSpread(deployment)) ? "each computer" : "the computer"}: system, Agent, memory, disk, Docker, ports, existing servers and what each service needs…`));
        // An unreachable computer takes a while to answer.
        if (!retry) dialog.footer.append(button("Back", () => showStep("computer")));
        dialog.footer.append(button("Cancel", () => dialog.close()));
        return;
      }
      if (wizard.planError || !wizard.plan) {
        const banner = el("div", "ahx-banner", wizard.planError || "The computer couldn't be checked.");
        banner.dataset.tone = "danger";
        body.append(banner);
        dialog.footer.append(button("Check again", () => loadPlan(), { variant: "primary" }));
        if (!retry) dialog.footer.append(button("Back", () => showStep("computer")));
        dialog.footer.append(button("Cancel", () => dialog.close()));
        return;
      }
      const plan = wizard.plan;
      body.append(el("h3", "", "Where it runs"));
      const stepName = (key) => plan.steps.find((step) => step.key === key)?.name || key;
      plan.computers.forEach((target) => {
        const computer = el("dl", "blueprint-card__facts blueprint-wizard__computer-facts");
        computer.dataset.blueprintComputer = target.nodeId || "application-host";
        body.append(computer);
        const fact = (label, value) => computer.append(el("dt", "", label), el("dd", "", value));
        fact("Computer", target.name);
        if (plan.multiple) fact("Runs", target.services.map(stepName).join(", "));
        if (target.idle) {
          fact("Status", "Nothing left to do here, so it wasn't checked");
          return;
        }
        fact("System", `${target.platformLabel}${target.architecture ? ` (${target.architecture})` : ""}`);
        fact("Agent", target.agentBuild || (target.local ? "None" : "Not reported"));
        if (target.cpuCores) fact("Processor", `${target.cpuCores} cores`);
        // The plan words these lines (blueprintPlan.describePlanResources), so a
        // figure the computer didn't report never shows as a placeholder.
        fact("Memory needed", target.resources.memoryText || "Not reported");
        fact("Disk needed", target.resources.diskText || "Not reported");
      });
      const estimate = plan.computers.find((target) => target.resources?.label)?.resources.label;
      if (estimate) body.append(el("p", "blueprints-muted", estimate));

      body.append(el("h3", "", "What will happen"));
      const steps = el("ol", "ahx-steps blueprint-wizard__plan-steps");
      plan.steps.forEach((step) => {
        const item = el("li", "ahx-step");
        item.dataset.state = step.done ? "complete" : "pending";
        item.append(el("strong", "", plan.multiple ? `${step.name} on ${step.nodeName}` : step.name));
        const actions = el("ul", "");
        step.actions.forEach((action) => actions.append(el("li", "", action)));
        item.append(actions);
        steps.append(item);
      });
      body.append(steps);
      const interruptions = el("ul", "blueprint-wizard__interruptions");
      plan.interruptions.forEach((line) => interruptions.append(el("li", "", line)));
      body.append(interruptions);

      [
        findingList(plan.findings, "block", "Must be fixed first"),
        findingList(plan.findings, "approve", "Needs your approval"),
        findingList(plan.findings, "warn", "Worth knowing"),
        findingList(plan.findings, "info", "Good to know"),
        findingList(plan.findings, "ok", "Ready"),
      ].filter(Boolean).forEach((section) => body.append(section));

      const next = button("Next: configure", () => { wizard.step = "configure"; render(); }, { variant: "primary", action: "wizard-next", disabled: !plan.canDeploy, title: plan.canDeploy ? "" : "Fix what's listed under \"Must be fixed first\", then check again." });
      dialog.footer.append(next, button("Check again", () => loadPlan()));
      if (!retry) dialog.footer.append(button("Back", () => showStep("computer")));
      dialog.footer.append(button("Cancel", () => dialog.close()));
    }

    function renderConfigure() {
      const plan = wizard.plan;
      let anything = false;
      if (plan.secrets.length) {
        anything = true;
        body.append(el("h3", "", "Secrets"), el("p", "blueprints-muted", "Typed values go straight to each server's secret store. They aren't saved in the Blueprint or the deployment record."));
        plan.secrets.forEach((secret) => {
          const control = input(wizard.secrets[secret.service]?.[secret.setting] || "", { type: "password", maxLength: 4096 });
          control.addEventListener("input", () => {
            wizard.secrets[secret.service] = wizard.secrets[secret.service] || {};
            wizard.secrets[secret.service][secret.setting] = control.value;
          });
          body.append(field(`${secret.label}${secret.required ? "" : " (optional)"}`, control, `For ${plan.steps.find((step) => step.key === secret.service)?.name || secret.service}, reference "${secret.ref}".`));
        });
      }
      if (plan.eulas.length) {
        anything = true;
        const label = el("label", "security-option");
        const box = el("input");
        box.type = "checkbox";
        box.checked = wizard.eula;
        box.addEventListener("change", () => { wizard.eula = box.checked; });
        label.append(box, el("span", "", "I accept the Minecraft End User License Agreement (aka.ms/MinecraftEULA)."));
        body.append(el("h3", "", "Licence"), label);
      }
      if (plan.needsDependencyApproval) {
        anything = true;
        const missing = new Map();
        plan.findings.filter((entry) => entry.code === "DEPENDENCY_MISSING").forEach((entry) => {
          const name = entry.nodeName || plan.computer.name;
          missing.set(name, [...new Set([...(missing.get(name) || []), ...(entry.missing || [])])]);
        });
        const label = el("label", "security-option");
        const box = el("input");
        box.type = "checkbox";
        box.checked = wizard.dependencies;
        box.addEventListener("change", () => { wizard.dependencies = box.checked; });
        label.append(box, el("span", "", `Install ${[...missing].map(([name, programs]) => `${programs.join(", ")} on ${name}`).join(", and ")} with AnxHost's dependency installer.`));
        body.append(el("h3", "", "Programs these services need"), label, el("p", "blueprints-muted", "AnxHost won't deploy without them. To install them yourself instead, cancel, install them, and deploy again."));
      }
      if (!anything) body.append(el("p", "", "Nothing to configure: this Blueprint needs no secrets, licences or extra programs."));
      dialog.footer.append(
        button("Next: approve", () => {
          const missingSecret = plan.secrets.find((secret) => secret.required && !String(wizard.secrets[secret.service]?.[secret.setting] || "").trim());
          if (missingSecret) {
            toast(`Enter ${missingSecret.label}.`, "info");
            return;
          }
          if (plan.eulas.length && !wizard.eula) {
            toast("Accept the Minecraft EULA to continue, or cancel.", "info");
            return;
          }
          if (plan.needsDependencyApproval && !wizard.dependencies) {
            toast("Approve installing the missing programs to continue, or cancel.", "info");
            return;
          }
          wizard.step = "approve";
          render();
        }, { variant: "primary", action: "wizard-next" }),
        button("Back", () => { wizard.step = "review"; render(); }),
        button("Cancel", () => dialog.close()),
      );
    }

    function renderApprove() {
      const plan = wizard.plan;
      const toInstall = plan.steps.filter((step) => !step.done);
      const rows = [
        ["What happens", toInstall.length
          ? `${toInstall.length} service${toInstall.length === 1 ? "" : "s"} installed in this order: ${toInstall.map((step) => (plan.multiple ? `${step.name} (${step.nodeName})` : step.name)).join(" → ")}.`
          : "Nothing is installed again. The backup schedules that weren't saved are set."],
        [plan.multiple ? "Computers" : "Computer", plan.computer.name],
        ["Permission", "Owner (Marketplace install)"],
        ["Servers", "Existing servers and containers keep running and aren't changed."],
        ["Your data", "Nothing existing is removed. If a service fails, what was installed stays so you can retry or remove it."],
        ["How long", toInstall.some((step) => step.runtime === "steamcmd" || step.runtime === "docker") ? "Several minutes; downloads can take longer." : "A few minutes."],
        ["If it fails", "The deployment stops that service, keeps the others, and shows Retry. AnxHost never rolls back by deleting things for you."],
        ["Network", [...new Set(plan.findings.filter((entry) => entry.code === "NETWORK_REACH").map((entry) => entry.detail))].join(" ") || "The firewall and router are not changed."],
      ];
      const list = el("dl", "app-modal__details blueprint-wizard__impact");
      rows.forEach(([label, value]) => list.append(el("dt", "", label), el("dd", "", value)));
      body.append(list);
      const label = el("label", "security-option");
      const box = el("input");
      box.type = "checkbox";
      box.checked = wizard.acknowledged;
      box.dataset.blueprintAcknowledge = "";
      label.append(box, el("span", "", `I reviewed this plan. Deploy to ${plan.computer.name}.`));
      body.append(label);
      const deploy = button(retry ? "Retry deployment" : "Deploy", async () => {
        if (!box.checked) {
          toast("Tick the box to confirm you reviewed the plan.", "info");
          return;
        }
        deploy.disabled = true;
        try {
          const approvals = { acknowledged: true, eula: wizard.eula, dependencies: wizard.dependencies };
          const result = retry
            ? unwrap(await api().retryDeployment({ deploymentId: deployment.id, approvals, secrets: wizard.secrets, reviewKey: plan.reviewKey }), "The deployment couldn't start.")
            : unwrap(await api().deploy({ blueprintId: blueprint.id, nodeId: wizard.split ? null : plan.computer.nodeId, placement: wizard.split ? Object.fromEntries(plan.steps.map((step) => [step.key, step.nodeId])) : null, approvals, secrets: wizard.secrets, reviewKey: plan.reviewKey }), "The deployment couldn't start.");
          wizard.secrets = {};
          dialog.close();
          toast(retry ? "Retry started." : "Deployment started.", "success");
          state.tab = "deployments";
          state.focusDeploymentId = result.deployment?.id || null;
          await refresh({ quiet: true });
        } catch (error) {
          showErrors(errors, error);
          deploy.disabled = false;
        }
      }, { variant: "primary", action: "deploy-confirm" });
      deploy.disabled = !wizard.acknowledged;
      box.addEventListener("change", () => {
        wizard.acknowledged = box.checked;
        deploy.disabled = !box.checked;
      });
      dialog.footer.append(deploy, button("Back", () => { wizard.step = "configure"; render(); }), button("Cancel", () => dialog.close()));
    }

    render();
    if (retry) loadPlan();
  }

  // --- Compare with the Blueprint (Build 220) -------------------------------

  const DRIFT_LABELS = {
    "in-sync": ["Matches", "running"],
    changed: ["Different", "degraded"],
    missing: ["Not there", "error"],
    unknown: ["Not fully checked", "offline"],
    new: ["Not installed yet", "stopped"],
    unfinished: ["Not finished", "degraded"],
    different: ["Another server", "degraded"],
    extra: ["Not in the Blueprint", "stopped"],
  };
  const CHANGE_LABELS = {
    safe: "Applied right away",
    restart: "Used from the next start",
    manual: "You change this yourself",
    replacement: "Needs a new server",
    create: "Installed after your review",
  };

  // Compare -> Review -> Apply. Comparing only reads; the main process
  // compares again before it applies anything and refuses when that differs.
  function openCompare(deployment) {
    const dialog = openDialog({ title: `Compare "${deployment.blueprintName}"`, initialFocus: (root) => root });
    dialog.dialog.dataset.testid = "blueprints-compare";
    const errors = el("div", "blueprint-dialog__errors");
    const body = el("div", "blueprint-wizard__body");
    dialog.body.append(errors, body);
    const view = { request: 0, comparison: null, chosen: new Set(), placement: {}, outcome: null };
    const serviceOf = (key) => view.comparison.services.find((service) => service.key === key);

    function clear() {
      errors.replaceChildren();
      body.replaceChildren();
      dialog.footer.replaceChildren();
    }

    // Drawing again removes the button that was pressed.
    function keepFocus() {
      if (dialog.overlay.isConnected && !dialog.overlay.contains(document.activeElement)) dialog.dialog.focus();
    }

    async function compare() {
      const request = ++view.request;
      clear();
      body.append(el("p", "blueprints-muted", "Reading the servers, containers and backup schedules. Nothing is changed…"));
      dialog.footer.append(button("Close", () => dialog.close()));
      keepFocus();
      try {
        const result = unwrap(await api().compareDeployment(deployment.id), "The deployment couldn't be compared.");
        if (request !== view.request) return;
        view.comparison = result.comparison;
        view.chosen = new Set(result.comparison.changes.filter((change) => change.selected).map((change) => change.id));
        showComparison();
      } catch (error) {
        if (request !== view.request) return;
        clear();
        showErrors(errors, error);
        if (view.outcome) body.append(view.outcome);
        dialog.footer.append(button("Compare again", () => compare(), { variant: "primary" }), button("Close", () => dialog.close()));
        keepFocus();
      }
    }

    function headline({ counts, changes }) {
      const differences = changes.length + counts.different;
      if (differences) return `${differences} difference${differences === 1 ? "" : "s"} found. Nothing has been changed.`;
      if (counts.unknown || counts.unfinished) return "No differences in what could be checked, but some of it couldn't be.";
      return "Everything matches the Blueprint.";
    }

    function revisionText({ source, revision }) {
      if (source === "deployment") return "That Blueprint isn't in your library any more, or can't be used, so this compares with the copy kept when you deployed.";
      if (revision.upToDate) return `The Blueprint hasn't changed since this was deployed${revision.current ? ` (revision ${revision.current})` : ""}.`;
      return `${revision.deployed ? `Deployed from revision ${revision.deployed}.` : "Deployed before AnxHost numbered revisions."} The Blueprint is now at revision ${revision.current}.`;
    }

    function showComparison() {
      const { comparison } = view;
      clear();
      if (view.outcome) {
        body.append(view.outcome);
        view.outcome = null;
      }
      const summary = el("p", "blueprint-compare__summary", headline(comparison));
      summary.setAttribute("role", "status");
      body.append(summary, el("p", "blueprints-muted", revisionText(comparison)));

      comparison.services.forEach((service) => {
        const section = el("section", "blueprint-compare__service");
        section.dataset.compareService = service.key;
        section.dataset.compareState = service.state;
        const title = el("div", "blueprint-deployment__service-title");
        const [label, status] = DRIFT_LABELS[service.state] || [service.state, "offline"];
        const pill = el("span", "ahx-status", label);
        pill.dataset.status = status;
        title.append(el("h3", "", service.name), pill);
        section.append(title, el("p", "blueprints-muted", `${service.nodeName ? `On ${service.nodeName}. ` : ""}${service.summary}`));
        service.changes.forEach((change) => section.append(changeRow(change)));
        // A new service goes to a computer this deployment already uses.
        if (service.state === "new" && comparison.computers.length > 1) {
          const select = computerSelect(comparison.computers.map((target) => [target.nodeId, target.name]), view.placement[service.key], (nodeId) => { view.placement[service.key] = nodeId; });
          select.dataset.comparePlacement = service.key;
          section.append(field(`Computer for ${service.name}`, select));
        }
        body.append(section);
      });

      if (comparison.applicable) {
        dialog.footer.append(button("Next: review changes", () => {
          if (!view.chosen.size) {
            toast("Choose at least one change first.", "info");
            return;
          }
          const unplaced = [...body.querySelectorAll("[data-compare-placement]")].find((select) => view.chosen.has(`${select.dataset.comparePlacement}:create`) && !select.value);
          if (unplaced) {
            toast("Choose a computer for the new service first.", "info");
            unplaced.focus();
            return;
          }
          showApproval();
        }, { variant: "primary", action: "compare-next" }));
      }
      dialog.footer.append(button("Compare again", () => compare(), { action: "compare-again" }), button("Close", () => dialog.close()));
      keepFocus();
    }

    function changeRow(change) {
      const row = el(change.applicable ? "label" : "div", "blueprint-compare__change");
      row.dataset.compareChange = change.id;
      if (change.applicable) {
        const box = el("input");
        box.type = "checkbox";
        box.checked = view.chosen.has(change.id);
        box.addEventListener("change", () => (box.checked ? view.chosen.add(change.id) : view.chosen.delete(change.id)));
        row.append(box);
      }
      const text = el("div", "blueprint-compare__text");
      text.append(
        el("strong", "", `${change.label}: ${change.from} → ${change.to}`),
        el("span", "blueprint-compare__kind", CHANGE_LABELS[change.kind] || change.kind),
        el("span", "blueprints-muted", change.detail),
      );
      if (change.changedOnServer && change.setting !== "create") {
        text.append(el("span", "blueprint-compare__note", change.applicable ? "This was changed on the server. Choosing it puts the Blueprint's value back." : "This was changed on the server."));
      }
      row.append(text);
      return row;
    }

    function showApproval() {
      const { comparison } = view;
      const chosen = comparison.changes.filter((change) => view.chosen.has(change.id));
      const saved = chosen.filter((change) => change.kind !== "create");
      const installs = chosen.filter((change) => change.kind === "create");
      const left = comparison.changes.length - chosen.length;
      const where = (change) => {
        const service = serviceOf(change.service);
        const placed = comparison.computers.find((target) => target.nodeId === view.placement[change.service]) || comparison.computers[0];
        return `${service.name} on ${service.nodeName || placed?.name || "its computer"}`;
      };
      clear();
      const rows = [];
      if (saved.length) rows.push(["Changed now", saved.map((change) => `${where(change)}: ${change.label}, ${change.from} → ${change.to}`).join("\n")]);
      if (installs.length) rows.push(["Installed next", `${installs.map(where).join(", ")}. The usual deployment review opens first; nothing is installed until you approve it there.`]);
      rows.push(
        ["Running servers", saved.some((change) => change.kind === "restart") ? "They keep running. New memory settings are used the next time each server starts." : "They keep running."],
        ["Your data", "Nothing is deleted, moved or replaced."],
        ["Left alone", left ? `${left} other difference${left === 1 ? "" : "s"}, and every server that isn't in this deployment.` : "Every server that isn't in this deployment."],
        ["If it fails", "Each change is saved by itself. One that fails is listed and stays as it was."],
      );
      const list = el("dl", "app-modal__details blueprint-wizard__impact blueprint-compare__impact");
      rows.forEach(([label, value]) => list.append(el("dt", "", label), el("dd", "", value)));
      const label = el("label", "security-option");
      const box = el("input");
      box.type = "checkbox";
      box.dataset.blueprintAcknowledge = "";
      label.append(box, el("span", "", `I reviewed ${chosen.length === 1 ? "this change" : `these ${chosen.length} changes`}.`));
      body.append(el("h3", "", "What will happen"), list, label);
      const apply = button(saved.length ? "Apply changes" : "Continue to install", () => applyChosen(chosen, apply), { variant: "primary", action: "compare-apply", disabled: true });
      box.addEventListener("change", () => { apply.disabled = !box.checked; });
      dialog.footer.append(apply, button("Back", () => showComparison()), button("Cancel", () => dialog.close()));
      keepFocus();
    }

    async function applyChosen(chosen, apply) {
      dialog.footer.querySelectorAll("button").forEach((entry) => { entry.disabled = true; });
      let result;
      try {
        const placement = Object.fromEntries(Object.entries(view.placement).filter(([, nodeId]) => nodeId));
        result = unwrap(await api().applyDeploymentChanges({ deploymentId: deployment.id, selected: chosen.map((change) => change.id), placement, approvals: { acknowledged: true }, reviewKey: view.comparison.reviewKey }), "The changes couldn't be applied.");
      } catch (error) {
        if (!dialog.overlay.isConnected) toast(error.message, "warning");
        showErrors(errors, error);
        dialog.footer.replaceChildren(button("Compare again", () => compare(), { variant: "primary", action: "compare-again" }), button("Close", () => dialog.close()));
        keepFocus();
        return;
      }
      refresh({ quiet: true });
      const failed = result.results.filter((entry) => !entry.ok);
      // Closed while it was saving: the outcome still has to be seen.
      if (!dialog.overlay.isConnected) {
        toast(failed.length ? `Not changed: ${failed.map((entry) => `${entry.label} (${entry.message})`).join("; ")}` : "Changes applied.", failed.length ? "warning" : "success");
        return;
      }
      if (result.needsInstall && !failed.length) {
        dialog.close();
        if (result.results.length) toast("Changes applied. Review the install next.", "success");
        openDeployWizard({ deployment: result.deployment });
        return;
      }
      const banner = el("div", "ahx-banner");
      banner.dataset.tone = failed.length ? "warning" : "success";
      banner.setAttribute("role", "status");
      const lines = el("ul", "");
      result.results.forEach((entry) => lines.append(el("li", "", entry.ok ? `${entry.label}: changed.` : `${entry.label}: not changed. ${entry.message}`)));
      if (result.needsInstall) lines.append(el("li", "", "The service to install is waiting. Use Retry on the deployment to review it."));
      banner.append(lines);
      view.outcome = banner;
      compare();
    }

    compare();
  }

  // --- Deployment actions -------------------------------------------------

  async function cancelDeployment(deployment) {
    try {
      unwrap(await api().cancelDeployment(deployment.id), "The deployment couldn't be cancelled.");
      toast("Cancelling: the service being installed finishes first, nothing after it starts.", "info");
      await refresh({ quiet: true });
    } catch (error) {
      toast(error.message, "warning");
    }
  }

  async function removeDeployment(deployment) {
    const created = deployment.services.filter((service) => service.instanceId && (service.createdByDeployment || (service.installAttempted && service.existedBefore === false)));
    const choice = typeof createSecurityConfirmation === "function" ? await createSecurityConfirmation({
      eyebrow: "Blueprints",
      title: "Remove this deployment record?",
      message: "The record is removed from this list. Servers stay unless you choose to remove the ones this deployment created.",
      confirmLabel: "Remove",
      checkboxLabel: created.length ? `Also remove the ${created.length} server${created.length === 1 ? "" : "s"} this deployment created (${created.map((service) => service.instanceId).join(", ")}). Running servers are not removed; Docker volumes are kept.` : "",
      impact: {
        what: "Removes the deployment record.",
        computer: deployment.nodeName || "This PC",
        servers: "Servers that existed before this deployment are never touched.",
        data: created.length ? "If you tick the option, the chosen servers' files are deleted. Otherwise nothing on the computer changes." : "Nothing on the computer changes.",
        ifFails: "Anything that couldn't be removed is listed and the record stays.",
      },
    }) : window.confirm("Remove this deployment record?");
    if (!choice) return;
    const removeCreated = typeof choice === "object" && choice.checked === true;
    if (removeCreated) {
      const sure = typeof confirmDestructiveAction === "function" ? await confirmDestructiveAction({
        title: "Delete the servers this deployment created?",
        message: `This deletes ${created.map((service) => service.instanceId).join(", ")} on ${deployment.nodeName || "this computer"}.`,
        confirmLabel: "Delete servers",
        phrase: "DELETE",
      }) : false;
      if (!sure) return;
    }
    try {
      const result = unwrap(await api().removeDeployment({ deploymentId: deployment.id, removeCreated }), "The deployment couldn't be removed.");
      if (result.kept?.length) toast(`Removed ${result.removed.length}. Kept ${result.kept.map((entry) => `${entry.instanceId}: ${entry.reason}`).join(" ")}`, "warning");
      else toast(removeCreated ? `Removed the record and ${result.removed.length} server${result.removed.length === 1 ? "" : "s"}.` : "Record removed. Servers were not touched.", "success");
      await refresh({ quiet: true });
    } catch (error) {
      toast(error.message, "warning");
    }
  }

  async function showCredentials(deployment) {
    try {
      const result = unwrap(await api().takeCredentials(deployment.id), "Passwords couldn't be shown.");
      const dialog = openDialog({ title: "Generated passwords", wide: false });
      dialog.body.append(el("p", "", "Shown once. Copy them somewhere safe now: AnxHost didn't save them and can't show them again."));
      (result.credentials || []).forEach((entry) => {
        dialog.body.append(el("h3", "", entry.service));
        const list = el("dl", "app-modal__details");
        entry.credentials.forEach((credential) => {
          list.append(el("dt", "", `${credential.label}${credential.username ? ` (user ${credential.username})` : ""}`));
          const value = el("dd", "blueprint-secret", credential.secret);
          list.append(value);
        });
        dialog.body.append(list);
      });
      if (!(result.credentials || []).length) dialog.body.append(el("p", "blueprints-muted", "They were already shown."));
      dialog.footer.append(button("Done", () => dialog.close(), { variant: "primary" }));
      await refresh({ quiet: true });
    } catch (error) {
      toast(error.message, "warning");
    }
  }

  // --- Wiring ---------------------------------------------------------------

  tabs.forEach((tab) => tab.addEventListener("click", () => {
    state.tab = tab.dataset.blueprintsTab;
    render();
  }));
  page.querySelector("[data-blueprints-new]")?.addEventListener("click", () => openEditor());
  page.querySelector("[data-blueprints-import]")?.addEventListener("click", () => importBlueprint());
  page.querySelector("[data-blueprints-save-servers]")?.addEventListener("click", () => openSaveFromServers());
  document.addEventListener("visibilitychange", () => schedulePoll());

  window.AnxBlueprintsPage = {
    show: () => refresh(),
    showDeployments: () => {
      state.tab = "deployments";
      render();
    },
    refresh: () => refresh({ quiet: true }),
    hide: () => clearTimeout(state.pollTimer),
  };
  // app.js may have opened this page (last page) before this script loaded.
  if (page.classList.contains("is-active")) refresh();
})();
