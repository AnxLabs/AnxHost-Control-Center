// Computers › Fleet health (Build 220-B).
//
// Draws what the main process found about every computer (fleetState.health,
// src/shared/fleetHealthModel.js). It makes no decisions and reads nothing
// itself: app.js's renderFleetSummary passes it the newest fleet summary. Rows
// are redrawn only when what they say has changed, so a background check never
// moves the focus or the text being read. All text goes in with textContent.
(function initializeFleetHealth(root) {
  "use strict";

  const TONES = { healthy: "ok", attention: "warning", critical: "critical", offline: "critical", disconnected: "planned", disabled: "planned", checking: "planned" };
  const DOCKER_TEXT = {
    "not-installed": "Not installed",
    "not-running": "Installed, not running",
    off: "Turned off",
    unavailable: "Couldn't be read",
    "not-read": "Not checked yet",
  };
  const NOT_REPORTED = "Not reported";

  function el(tag, className, text) {
    const node = root.document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  const size = (bytes) => root.formatBytes(bytes);
  const counted = (number, word) => `${number} ${word}${number === 1 ? "" : "s"}`;

  // "—" is never shown: every figure is a value or says why there is none.
  function facts(computer, jobsText) {
    const { resources, servers, containers } = computer;
    const percent = (value, detail) => (Number.isFinite(value) ? `${Math.round(value)}%${detail ? ` · ${detail}` : ""}` : NOT_REPORTED);
    const missing = computer.answered ? NOT_REPORTED : "Unknown";
    return [
      ["Processor", resources ? percent(resources.cpuPercent) : missing, resources],
      ["Memory", resources ? percent(resources.memoryPercent, Number.isFinite(resources.memoryAvailable) ? `${size(resources.memoryAvailable)} free` : "") : missing, resources],
      ["Storage", resources ? percent(resources.diskPercent, Number.isFinite(resources.diskFree) ? `${size(resources.diskFree)} free` : "") : missing, resources],
      ["Game servers", servers ? `${servers.running} of ${servers.total} running` : missing, servers],
      ["Docker", containers ? `${containers.running} of ${counted(containers.total, "container")} running` : computer.answered ? DOCKER_TEXT[computer.dockerState] || NOT_REPORTED : "Unknown", containers],
      ["Recent jobs", computer.answered ? jobsText : "Unknown", null],
      ["Agent", computer.agentBuildLabel, null],
      ["Last contact", computer.lastContactAge || "Never", null],
    ];
  }

  function list(title, items, kind) {
    const section = el("div", `fleet-health__list fleet-health__list--${kind}`);
    section.append(el("h4", "", title));
    const body = el("ul");
    items.forEach((item) => {
      const row = el("li");
      row.dataset.fleetItem = item.code;
      if (item.severity) row.dataset.severity = item.severity;
      row.append(el("strong", "", item.title), el("span", "", item.detail));
      body.append(row);
    });
    section.append(body);
    return section;
  }

  function buildRow(computer, entry) {
    const row = el("article", "download-item fleet-row fleet-health");
    row.dataset.fleetNodeId = computer.nodeId;
    row.dataset.fleetState = computer.state;
    const header = el("div", "fleet-health__header");
    const names = el("div", "fleet-health__name");
    names.append(el("h3", "", computer.name));
    if (entry?.group) names.append(el("small", "", `Group: ${entry.group}`));
    header.append(names, el("span", `status-pill status-pill--${TONES[computer.state] || "planned"} fleet-health__state`, computer.stateLabel));
    row.append(header, el("p", "fleet-health__headline", computer.headline));
    if (computer.lastKnownNote) row.append(el("p", "fleet-health__last-known", computer.lastKnownNote));

    const grid = el("dl", "fleet-health__facts");
    facts(computer, entry ? root.formatFleetJobs(entry) : NOT_REPORTED).forEach(([label, value, source]) => {
      const cell = el("div");
      cell.append(el("dt", "", label), el("dd", "", value));
      // An old figure says when it was read, next to the figure.
      if (source?.stale) {
        cell.dataset.stale = "true";
        cell.append(el("small", "", `Last known, ${source.age}`));
      }
      grid.append(cell);
    });
    row.append(grid);
    if (computer.issues.length) row.append(list("Problems", computer.issues, "issues"));
    if (computer.maintenance.length) row.append(list("To plan", computer.maintenance, "maintenance"));
    return row;
  }

  // `entries` are the fleet rows of the computers the group filter shows.
  function render(container, health, entries) {
    const computers = new Map((health?.computers || []).map((computer) => [computer.nodeId, computer]));
    const existing = new Map([...container.children].map((row) => [row.dataset.fleetNodeId, row]));
    const rows = entries.filter((entry) => computers.has(entry.nodeId)).map((entry) => {
      const row = buildRow(computers.get(entry.nodeId), entry);
      const current = existing.get(entry.nodeId);
      return current?.isEqualNode(row) ? current : row;
    });
    if (rows.length === container.children.length && rows.every((row, index) => container.children[index] === row)) return;
    container.replaceChildren(...rows);
  }

  root.AnxFleetHealthPanel = { render };
})(typeof window !== "undefined" ? window : globalThis);
