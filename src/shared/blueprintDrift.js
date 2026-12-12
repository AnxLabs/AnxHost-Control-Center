"use strict";

// Build 220-D: how a deployment differs from its Blueprint
// (docs/anxhost/BLUEPRINTS.md).
//
// Pure. Three values are compared for each setting: what the Blueprint says
// now, what AnxHost last put on the server, and what the server has. So a
// change made in the Blueprint and a change made on the server are told apart,
// and the second is never overwritten unless the user picks it.
//
// Kinds of change, and what AnxHost does with each:
//   safe        — saved without touching the running server (backup schedule)
//   restart     — saved now, used the next time the server starts (memory)
//   manual      — explained, never done here: it can change saved data or what
//                 players connect to (ports, game version)
//   replacement — explained, never done here: it would need another server
//   create      — a service to install; goes through the normal review
// Nothing is deleted, restarted, replaced or moved by any of them.

const { parseMemoryMb } = require("./blueprintModel");
const { formatMb } = require("./blueprintPlan");

const APPLICABLE_KINDS = new Set(["safe", "restart", "create"]);

// The content two revisions are compared by. A new name, description or icon
// isn't a new revision: nothing on a server would change.
function revisionContent(blueprint) {
  const services = (blueprint?.services || []).map((service) => {
    const { name: _name, storageGb: _storage, ...rest } = service;
    return rest;
  });
  return JSON.stringify(sortKeys(services));
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => [key, sortKeys(value[key])]));
}

// The settings of one service that a server can be compared with. `autoStart`
// is left out: in a Blueprint it only says whether to start it after install.
function serviceSettings(service = {}) {
  return {
    templateId: service.templateId || null,
    ports: Array.isArray(service.ports) && service.ports.length ? service.ports : null,
    memory: service.memory || null,
    minecraftVersion: service.minecraftVersion && service.minecraftVersion !== "latest" ? service.minecraftVersion : null,
    backup: service.backup && service.backup.enabled !== false ? service.backup : null,
  };
}

function portNumbers(entry) {
  return (Array.isArray(entry?.ports) ? entry.ports : [])
    .map((port) => Number(port && typeof port === "object" ? port.port ?? port.hostPort ?? port.publicPort ?? port.PublicPort ?? port.host : port))
    .filter((port) => Number.isInteger(port) && port > 0);
}

function backupText(backup) {
  if (!backup) return "No schedule";
  if (backup.enabled === false) return "Turned off";
  const hours = Number(backup.intervalHours);
  return `Every ${hours} hour${hours === 1 ? "" : "s"}, ${backup.type === "world" ? "world only" : "whole server"}${backup.keepLast ? `, keep ${backup.keepLast}` : ""}`;
}

// Only what the Blueprint states is compared; the rest is the Agent's default.
function backupMatches(wanted, actual) {
  if (!actual || actual.enabled === false) return false;
  return Number(actual.intervalHours) === Number(wanted.intervalHours)
    && (actual.type === "world" ? "world" : "full") === (wanted.type === "world" ? "world" : "full")
    && (!wanted.keepLast || Number(actual.keepLast) === Number(wanted.keepLast))
    && (!wanted.maxAgeDays || Number(actual.maxAgeDays) === Number(wanted.maxAgeDays));
}

function heapArgumentMb(args, flag) {
  const found = (Array.isArray(args) ? args : []).map((arg) => String(arg).match(new RegExp(`^-${flag}(.+)$`, "i"))).find(Boolean);
  return found ? parseMemoryMb(found[1]) : null;
}

// The server's arguments with a new Java memory limit; everything else as is.
function argsWithMemory(args, memory) {
  return args.map((arg) => (/^-Xmx/i.test(String(arg)) ? `-Xmx${memory}` : arg));
}

function coversPorts(actual, wanted) {
  return wanted.every((port) => actual.includes(port));
}

function settingChanges({ key, name, wanted, applied, server, schedule, schedulesKnown, docker }) {
  const changes = [];
  const unchecked = [];
  const add = (setting, label, kind, from, to, { matches, detail, changedOnServer }) => {
    if (matches) return;
    changes.push({
      id: `${key}:${setting}`,
      service: key,
      setting,
      label,
      kind,
      from,
      to,
      changedOnServer: changedOnServer === true,
      applicable: APPLICABLE_KINDS.has(kind),
      // A value someone set on the server is kept unless it is picked.
      selected: APPLICABLE_KINDS.has(kind) && changedOnServer !== true,
      detail,
    });
  };

  if (wanted.ports) {
    const actual = portNumbers(server);
    if (!actual.length) unchecked.push("ports");
    else {
      add("ports", "Ports", docker ? "replacement" : "manual", actual.join(", "), wanted.ports.join(", "), {
        matches: coversPorts(actual, wanted.ports),
        changedOnServer: applied.ports && !coversPorts(actual, applied.ports),
        detail: docker
          ? "A container's ports are fixed when it's made. Changing them means making a new container, which AnxHost doesn't do for you."
          : `Change it in ${name}'s settings. Everyone who connects needs the new port afterwards.`,
      });
    }
  }
  if (wanted.memory) {
    // Only a Java heap argument really limits the server; elsewhere the number
    // is a note AnxHost keeps.
    const heapMb = docker ? null : heapArgumentMb(server.args, "Xmx");
    const actualMb = heapMb || (docker ? null : parseMemoryMb(server.memoryLimit || ""));
    if (!actualMb) unchecked.push("memory");
    else {
      // Java won't start with a starting size above the limit.
      const startMb = heapArgumentMb(server.args, "Xms");
      const heap = Boolean(heapMb) && !(startMb && startMb > parseMemoryMb(wanted.memory));
      const appliedMb = applied.memory ? parseMemoryMb(applied.memory) : null;
      add("memory", "Memory", heap ? "restart" : "manual", formatMb(actualMb), formatMb(parseMemoryMb(wanted.memory)), {
        matches: actualMb === parseMemoryMb(wanted.memory),
        changedOnServer: appliedMb !== null && appliedMb !== actualMb,
        detail: heap ? "Saved now and used the next time this server starts. AnxHost doesn't restart it." : heapMb
          ? `${name} has a starting memory (-Xms) above this, so Java wouldn't start. Change both in its settings.`
          : `Change it in ${name}'s settings. AnxHost can't see how this server sets its memory.`,
      });
    }
  }
  if (wanted.minecraftVersion) {
    const actual = String(server.minecraftVersion || server.gameVersion || server.version || "").trim();
    if (!actual) unchecked.push("the Minecraft version");
    else {
      add("minecraftVersion", "Minecraft version", "manual", actual, wanted.minecraftVersion, {
        matches: actual === wanted.minecraftVersion,
        changedOnServer: applied.minecraftVersion && applied.minecraftVersion !== actual,
        detail: "A world opened in a newer version can't go back to an older one. Back it up, then change the version from the server's page.",
      });
    }
  }
  if (wanted.backup) {
    if (!schedulesKnown) unchecked.push("the backup schedule");
    else {
      add("backup", "Scheduled backups", "safe", backupText(schedule), backupText(wanted.backup), {
        matches: backupMatches(wanted.backup, schedule),
        changedOnServer: Boolean(applied.backup) && !backupMatches(applied.backup, schedule),
        detail: "Only the schedule changes. The server keeps running and existing backups stay.",
      });
    }
  }
  return { changes, unchecked };
}

// deployment: the saved record. blueprint: the definition to compare with (the
// library's current one, or the deployment's own copy when that one is gone).
// computers: { [nodeId]: { name, known, message, instances, containers,
//   dockerKnown, schedules (null when they couldn't be read) } }
// serviceNodeId(service) says which computer a recorded service is on.
function describeDrift({ deployment, blueprint, computers = {}, serviceNodeId, templateName = (id) => id }) {
  const recorded = new Map((deployment.services || []).map((service) => [service.key, service]));
  const deployedDefinition = new Map((deployment.blueprint?.services || []).map((service) => [service.key, service]));
  const services = [];
  for (const service of blueprint.services) {
    const record = recorded.get(service.key);
    const wanted = serviceSettings(service);
    if (!record) {
      services.push({
        key: service.key,
        name: service.name,
        state: "new",
        nodeId: null,
        instanceId: null,
        summary: "Not installed here yet: it was added to the Blueprint later.",
        changes: [{ id: `${service.key}:create`, service: service.key, setting: "create", label: "Install", kind: "create", from: "Not installed", to: templateName(service.templateId), changedOnServer: false, applicable: true, selected: true, detail: "You review and approve the install before anything happens." }],
        unchecked: [],
      });
      continue;
    }
    const nodeId = serviceNodeId(record);
    const computer = computers[nodeId] || { known: false };
    const base = { key: service.key, name: record.name || service.name, nodeId, nodeName: computer.name || record.nodeName || nodeId, instanceId: record.instanceId, changes: [], unchecked: [] };
    if (record.state !== "done" && record.state !== "removed") {
      // Nothing is there yet, so the Blueprint's newer settings can simply be
      // used. Without this a retry blocked by a taken port or name could
      // never be fixed by editing the Blueprint.
      const started = record.createdByDeployment || (record.installAttempted && record.existedBefore === false);
      const edited = JSON.stringify(sortKeys(service)) !== JSON.stringify(sortKeys(deployedDefinition.get(service.key) || {}));
      services.push({
        ...base,
        state: "unfinished",
        summary: "This service didn't finish installing. Use Retry on the deployment.",
        changes: edited && !started ? [{ id: `${service.key}:create`, service: service.key, setting: "create", label: "Use the Blueprint's current settings", kind: "create", from: "Not installed", to: `${service.name} (${templateName(service.templateId)}${service.ports?.length ? `, port ${service.ports.join(", ")}` : ""})`, changedOnServer: false, applicable: true, selected: true, detail: "Nothing was installed for it yet. You review and approve the install next." }] : [],
      });
      continue;
    }
    const docker = record.runtime === "docker";
    if (!computer.known || (docker && computer.dockerKnown !== true)) {
      services.push({ ...base, state: "unknown", summary: computer.known ? "Docker on this computer couldn't be read, so this service wasn't compared." : `${base.nodeName || "Its computer"} couldn't be read, so this service wasn't compared.` });
      continue;
    }
    const server = docker
      ? (computer.containers || []).find((entry) => entry?.name === record.instanceId)
      : (computer.instances || []).find((entry) => entry?.id === record.instanceId);
    if (!server) {
      services.push({
        ...base,
        state: "missing",
        summary: `"${record.instanceId}" isn't on ${base.nodeName} any more.`,
        changes: [{ id: `${service.key}:create`, service: service.key, setting: "create", label: "Install again", kind: "create", from: "Not there", to: templateName(service.templateId), changedOnServer: true, applicable: true, selected: false, detail: "Installs a new, empty server. Data that was removed with the old one doesn't come back; restore a backup for that." }],
      });
      continue;
    }
    const installedTemplate = record.templateId || null;
    if (!docker && server.templateId && installedTemplate && server.templateId !== installedTemplate) {
      services.push({ ...base, state: "different", summary: `A different server now uses the name "${record.instanceId}". It isn't part of this deployment, so AnxHost leaves it alone.` });
      continue;
    }
    const applied = record.settings || serviceSettings(deployedDefinition.get(service.key));
    const schedule = (computer.schedules || []).find((entry) => entry?.instanceId === record.instanceId) || null;
    const { changes, unchecked } = settingChanges({ key: service.key, name: base.name, wanted, applied, server, schedule, schedulesKnown: Array.isArray(computer.schedules), docker });
    if (wanted.templateId && installedTemplate && wanted.templateId !== installedTemplate) {
      changes.unshift({ id: `${service.key}:template`, service: service.key, setting: "template", label: "Server type", kind: "replacement", from: templateName(installedTemplate), to: templateName(wanted.templateId), changedOnServer: false, applicable: false, selected: false, detail: "This would need a new server. AnxHost never replaces one: add the new type as another service, move your data, then remove the old one yourself." });
    }
    const state = changes.length ? "changed" : unchecked.length ? "unknown" : "in-sync";
    services.push({
      ...base,
      changes,
      unchecked,
      state,
      summary: state === "in-sync"
        ? "Matches the Blueprint."
        : state === "unknown"
          ? `What could be compared matches. Not checked: ${unchecked.join(", ")}.`
          : `${changes.length} difference${changes.length === 1 ? "" : "s"}.${unchecked.length ? ` Not checked: ${unchecked.join(", ")}.` : ""}`,
    });
  }
  const wantedKeys = new Set(blueprint.services.map((service) => service.key));
  for (const record of deployment.services || []) {
    if (wantedKeys.has(record.key)) continue;
    const nodeId = serviceNodeId(record);
    services.push({ key: record.key, name: record.name, nodeId, nodeName: computers[nodeId]?.name || record.nodeName || nodeId, instanceId: record.instanceId, state: "extra", summary: "No longer in the Blueprint. The server is kept; remove it yourself from My Servers if you don't need it.", changes: [], unchecked: [] });
  }

  const changes = services.flatMap((service) => service.changes);
  const count = (state) => services.filter((service) => service.state === state).length;
  const needsLook = changes.length > 0 || count("different") > 0;
  return {
    services,
    changes,
    counts: { inSync: count("in-sync"), changed: count("changed"), missing: count("missing"), unknown: count("unknown"), new: count("new"), extra: count("extra"), unfinished: count("unfinished"), different: count("different") },
    applicable: changes.filter((change) => change.applicable).length,
    state: needsLook ? "changed" : count("unknown") || count("unfinished") ? "unknown" : "in-sync",
  };
}

module.exports = { APPLICABLE_KINDS, argsWithMemory, backupText, describeDrift, revisionContent, serviceSettings };
