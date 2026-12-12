"use strict";

// Build 220-E: what a problem means and what can safely be done about it
// (docs/anxhost/FLEET.md).
//
// Pure. It reads facts other parts of AnxHost already collected and reaches no
// computer itself. Every answer keeps three things apart: what is confirmed
// (and by which evidence), what is only possible, and what the user can do.
// `actions` name screens and buttons AnxHost already has, each with its own
// permission check and confirmation. Nothing here repairs, restarts or deletes.
//
// Returns { certain: [{ text, evidence }], possible: [text], steps: [text],
// actions: [{ id, label, instanceId? }] } or null when there is nothing
// useful to add to the problem itself.

const { explainServerFailure } = require("./instances/serverFailures");

const ACTIONS = Object.freeze({
  check: "Check again",
  reconnect: "Reconnect",
  repair: "Repair connection…",
  connection: "Connection settings…",
  "retry-tunnel": "Try the tunnel again",
  "agent-control": "Open Agent Control",
  server: "Open server",
  docker: "Open Docker",
  backups: "Open Backups",
  blueprints: "Open Blueprints",
  updates: "Open updates",
});

function advice({ certain = [], possible = [], steps = [], actions = [] }) {
  return {
    certain: certain.filter(Boolean),
    possible: possible.filter(Boolean),
    steps: steps.filter(Boolean),
    actions: actions.filter(Boolean).map((action) => (typeof action === "string" ? { id: action, label: ACTIONS[action] } : { label: ACTIONS[action.id], ...action })),
  };
}

const confirmed = (text, evidence) => ({ text, evidence });

function readAddress(url) {
  try {
    const { hostname, port, protocol } = new URL(String(url || ""));
    const host = hostname.replace(/^\[|\]$/g, "");
    return { host, port: port || (protocol === "https:" ? "443" : "80"), loopback: /^(localhost|127\.|::1$)/i.test(host) };
  } catch {
    return null;
  }
}

const TUNNEL_STEPS = {
  SSH_HOST_KEY_MISMATCH: "Find out why the key changed (a reinstall changes it) before you approve the new one in Terminal. If you don't know why, don't approve it.",
  SSH_HOST_KEY_NOT_APPROVED: "Connect to it once in Terminal and check its key. The tunnel needs that approval.",
  SSH_AUTH_FAILED: "Check in Terminal that this computer still accepts the SSH key.",
  SSH_AGENT_UNAVAILABLE: "Start the OpenSSH Authentication Agent service on this PC. The tunnel then opens by itself.",
  SSH_PROFILE_NOT_FOUND: "Choose another SSH key profile in the connection settings.",
};

// input: { name, url, local, connection: { status, manualDisconnect,
//   errorCode, lastSeen }, tunnel: status of AnxHost's own SSH tunnel or null,
//   helper: { installed, active } for this PC or null }
function adviseConnection({ name, url, local = false, connection = {}, tunnel = null, helper = null } = {}) {
  if (connection.manualDisconnect === true) {
    return advice({
      certain: [confirmed("You disconnected it in AnxHost.", "AnxHost remembers that choice, also after a restart.")],
      steps: ["Reconnect it when you want to manage it again. Its servers weren't stopped by this."],
      actions: ["reconnect"],
    });
  }
  if (String(connection.status || "").toLowerCase() !== "offline") return null;
  const code = String(connection.errorCode || "").toUpperCase();
  const address = readAddress(url);
  const at = address ? `${address.host}:${address.port}` : "its address";

  if (local) {
    if (helper?.installed && !helper.active) {
      return advice({
        certain: [confirmed("The AnxHost Helper on this PC isn't running, so its servers aren't managed.", "Its startup task is set up, and Windows says it isn't running.")],
        steps: ["Start it in Agent Control. Servers that start with the computer come back with it; start the others yourself."],
        actions: ["agent-control", "check"],
      });
    }
    if (helper && !helper.installed) {
      return advice({
        certain: [confirmed("No Agent is running on this PC.", `${at} refused or didn't answer, and the AnxHost Helper isn't set up.`)],
        steps: ["Start the Agent in Agent Control, or set up the Helper there so it starts when you sign in."],
        actions: ["agent-control", "check"],
      });
    }
    return advice({
      possible: ["The Agent on this PC is still starting, or it stopped with an error."],
      steps: ["Wait a minute and check again. If it stays like this, Agent Control shows its state and log."],
      actions: ["check", "agent-control"],
    });
  }

  if (tunnel && tunnel.state !== "connected") {
    const reason = tunnel.lastError?.message || "";
    return advice({
      certain: [confirmed(`The SSH tunnel AnxHost uses to reach ${name} isn't open.`, reason || `The tunnel is ${tunnel.state || "not started"}.`)],
      possible: tunnel.lastError?.code === "SSH_UNREACHABLE" || !tunnel.lastError ? [`${name} is off, or its network or yours is down.`, "Its SSH service is stopped, or a firewall blocks it."] : [],
      steps: [TUNNEL_STEPS[tunnel.lastError?.code] || `Check that ${name} is on and that you can connect to it in Terminal.`],
      actions: ["retry-tunnel", "connection"],
    });
  }
  if (tunnel) {
    return advice({
      certain: [confirmed(`${name} is on and SSH to it works.`, "AnxHost's SSH tunnel to it is open.")],
      possible: ["Its Agent is stopped or restarting.", "The Agent uses another port than the tunnel."],
      steps: ["Check the Agent on that computer from Terminal: systemctl status anxos-agent"],
      actions: ["check", "connection"],
    });
  }
  if (code === "ECONNREFUSED" && address?.loopback) {
    return advice({
      certain: [confirmed(`Nothing answers at ${at} on this PC, where AnxHost expects ${name}.`, "This PC refused the connection itself.")],
      possible: [`The tunnel to ${name} isn't running. AnxHost doesn't manage this one, so it was started outside the app.`],
      steps: ["Start that tunnel again, or let AnxHost keep one open: Connection settings › SSH tunnel."],
      actions: ["check", "connection"],
    });
  }
  if (code === "ECONNREFUSED") {
    return advice({
      certain: [confirmed(`Something at ${address?.host || "its address"} answered, but refused the connection.`, `Port ${address?.port || "of the Agent"} refused it. A computer that is off doesn't do that.`)],
      possible: ["The Agent there is stopped or restarting.", "The Agent uses another port, or a firewall refuses it."],
      steps: ["Check the Agent on that computer: systemctl status anxos-agent on Linux, or Agent Control in AnxHost on Windows."],
      actions: ["check", "connection"],
    });
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return advice({
      certain: [confirmed(`This PC can't find the address ${address?.host || "of this computer"}.`, "The name lookup failed.")],
      possible: ["The name is wrong or was changed.", "This PC has no internet or VPN connection right now."],
      steps: ["Check this PC's connection first, then the address in the connection settings."],
      actions: ["check", "connection"],
    });
  }
  if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) {
    return advice({
      certain: [confirmed(`AnxHost doesn't trust the certificate at ${address?.host || "this address"}, so it didn't connect.`, code)],
      steps: ["Check that the address is right. If the certificate expired or the server was replaced, renew it there. AnxHost doesn't skip this check."],
      actions: ["check", "connection"],
    });
  }
  return advice({
    possible: [`${name} is off, asleep or restarting.`, "Its network or yours is down, or a VPN such as Tailscale isn't connected.", "A firewall blocks the Agent's port."],
    steps: [`Check that ${name} is on and that you can reach it another way. AnxHost keeps checking and shows it as soon as it answers.`],
    actions: ["check", "connection"],
  });
}

// What the Agent records as the reason, and how sure that makes AnxHost.
const SEEN_IN_OUTPUT = new Set(["PORT_IN_USE", "OUT_OF_MEMORY", "DISK_FULL"]);

function adviseServers(failed = []) {
  const certain = [];
  const steps = [];
  let unknown = 0;
  for (const server of failed.slice(0, 3)) {
    const known = explainServerFailure(server.reason);
    if (!known) {
      unknown += 1;
      continue;
    }
    certain.push(confirmed(`${server.name}: ${known.title.charAt(0).toLowerCase()}${known.title.slice(1)}.`, SEEN_IN_OUTPUT.has(known.code) ? "Read from the server's own output or its start check." : known.detail));
    if (!steps.includes(known.fix)) steps.push(known.fix);
  }
  const guess = unknown || failed.some((server) => ["PROCESS_EXITED", "CRASH_LOOP"].includes(String(server.reason || "").toUpperCase()));
  if (unknown) steps.push("Open the server's console to see its last messages, then start it again.");
  return advice({
    certain,
    possible: guess ? ["A wrong setting, a mod or plugin, or a damaged file. The last lines in the console usually say which."] : [],
    steps,
    actions: failed.slice(0, 3).map((server) => ({ id: "server", instanceId: server.id, label: failed.length > 1 ? `Open ${server.name}` : ACTIONS.server })),
  });
}

function adviseDeployment(deployment) {
  const left = deployment.services.filter((service) => service.state !== "done" && service.state !== "removed");
  const reasons = left.filter((service) => service.error?.message).map((service) => confirmed(`${service.name} didn't install.`, service.error.message));
  return advice({
    certain: deployment.state === "interrupted"
      ? [confirmed("AnxHost was closed while this was being installed.", "The deployment was still running when the app stopped."), ...reasons]
      : reasons,
    steps: ["Use Retry on the deployment. It checks the computer again, shows what is left, and waits for your approval. What is installed already stays."],
    actions: ["blueprints"],
  });
}

// The problems and planned work of fleetHealthModel.describeComputer.
function adviseItem(code, context = {}) {
  const { name = "This computer", resources = null, servers = null } = context;
  switch (code) {
    case "KEY_REFUSED":
      return advice({
        certain: [confirmed(`${name} is on and its Agent answers.`, "It answered and refused the key AnxHost has for it.")],
        possible: ["The Agent was set up again or its key was changed.", "Another computer now uses this address."],
        steps: ["Make a pairing code on that computer's Agent, then repair the connection with it. AnxHost changes no key by itself."],
        actions: ["repair"],
      });
    case "AGENT_INCOMPATIBLE":
      return advice({ steps: ["Update the older of the two. Updates lists what is ready and what has to be stopped first."], actions: ["updates"] });
    case "PARTLY_ANSWERING":
    case "SERVERS_UNREADABLE":
      return advice({
        possible: ["The Agent is busy or was just started.", "The Agent is an older build that doesn't support this check."],
        steps: ["Check again in a minute. Servers that run aren't affected by this."],
        actions: ["check"],
      });
    case "DISK_PRESSURE":
      return advice({
        certain: [confirmed("The drive that holds the servers is nearly full.", resources ? `The computer reports ${resources.diskPercent}% used.` : "The computer's own figures.")],
        possible: ["Old backups, which are often the largest files.", "Large worlds, logs or Docker images."],
        steps: ["Delete backups you don't need, or keep fewer in each server's backup schedule.", "Don't delete files inside a server's folder while it runs. AnxHost deletes nothing by itself."],
        actions: ["backups"],
      });
    case "MEMORY_HIGH":
      return advice({ possible: ["Servers are allowed more memory together than the computer has.", "Another program uses it."], steps: ["Stop a server you don't need, or lower the memory of one. It is used from the server's next start."], actions: [] });
    case "CPU_HIGH":
      return advice({ possible: ["A server is busy, for example creating new terrain.", "A backup or an update is running.", "Another program uses it."], steps: ["If it doesn't settle, look at each server's CPU on its page."], actions: [] });
    case "SERVERS_FAILED":
      return servers?.failed?.length ? adviseServers(servers.failed) : null;
    case "DOCKER_STOPPED":
      return advice({
        certain: [confirmed("Docker is installed and isn't running.", "The Agent asked Docker and got no answer from its service.")],
        possible: ["Docker Desktop was closed, or the service failed to start."],
        steps: ["On that computer, start Docker Desktop, or run: sudo systemctl start docker", "Containers set to restart come back with it. AnxHost doesn't start Docker for you."],
        actions: ["docker", "check"],
      });
    case "CONTAINERS_UNHEALTHY":
      return advice({
        certain: [confirmed("The container runs, but its own health check fails.", "Docker reports it as unhealthy.")],
        possible: ["The service inside is still starting, or waits for something it needs."],
        steps: ["Read the container's logs before you restart it."],
        actions: ["docker"],
      });
    case "CONTAINERS_RESTARTING":
      return advice({
        certain: [confirmed("It stops right after each start, and Docker starts it again.", "Docker reports it as restarting.")],
        possible: ["A wrong setting, a missing password or a port that is taken."],
        steps: ["Read the container's logs. Stop it if it shouldn't keep trying."],
        actions: ["docker"],
      });
    case "AGENT_UPDATE":
      return advice({ actions: ["updates"] });
    case "DEPLOYMENT_UNFINISHED":
      return context.deployment ? adviseDeployment(context.deployment) : null;
    default:
      return null;
  }
}

module.exports = { ACTIONS, adviseConnection, adviseItem };
