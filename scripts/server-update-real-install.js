#!/usr/bin/env node
"use strict";

// Build 221: REAL update acceptance for servers Steam does not deliver.
//
// Not a smoke test and not part of release validation: it needs internet
// access and Java. For every type named it starts a disposable Agent (shared by
// the run) on a free loopback port with its own temp folders, installs the
// server through the real Marketplace path, adds the owner's own files, makes
// it an older version and runs the real update (marketplaceInstallService
// .updateServer, the one the window uses). It checks that:
//   - the check finds the update and the update installs it
//   - the owner's files, the world and the start settings are unchanged
//   - a backup was made and nothing of the update is left in the server folder
//   - Minecraft servers and proxies start on the new version
// Everything is deleted with the Agent's temp folder. The Minecraft EULA is
// accepted for these disposable test servers only.
//
// Run: node scripts/server-update-real-install.js [type ...]
//      node scripts/server-update-real-install.js modpack <slug> <minecraft> <loader> <old-version-id>

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const repoRoot = path.resolve(__dirname, "..");
// AGENT_REPO runs an older Agent from another checkout, for compatibility.
const agentRepo = process.env.AGENT_REPO || repoRoot;
const { pinAgentRoots } = require("../test-helpers/pin-agent-roots");
pinAgentRoots("anx-server-update-real-desktop-", { isolateLocalAgent: true });

const nodeService = require("../src/services/nodeService");
const agentClient = require("../src/services/agentClient");
const marketplaceService = require("../src/services/marketplaceService");
const installService = require("../src/services/marketplaceInstallService");
const { generateAgentToken, writeAgentConfigToken } = require("../src/shared/agentTokenStore");

// old: an older version the installer can be asked for. Where it only installs
// the newest, the record is made older instead (pretend). A proxy listens on
// the port in its own settings file, not on the one chosen here (port).
const CASES = {
  paper: { templateId: "minecraft-paper", old: { version: "1.21.11", build: "100" }, start: true },
  purpur: { templateId: "minecraft-purpur", old: { version: "1.21.11", build: "2540" }, start: true },
  fabric: { templateId: "minecraft-fabric", old: { version: "1.21.11" }, pretend: { loaderVersion: "0.16.0", buildNumber: "0.16.0", softwareVersion: "0.16.0" }, start: true },
  forge: { templateId: "minecraft-forge", old: { version: "1.21.11" }, pretend: { loaderVersion: "1.0.0", buildNumber: "1.21.11-1.0.0", softwareVersion: "1.0.0" }, start: true },
  neoforge: { templateId: "minecraft-neoforge", old: { version: "1.21.11" }, pretend: { loaderVersion: "21.11.1", buildNumber: "21.11.1", softwareVersion: "21.11.1" }, start: true },
  vanilla: { templateId: "minecraft-vanilla", old: { version: "1.21.11" }, start: true },
  velocity: { templateId: "velocity", pretend: { serverVersion: "3.4.0", buildNumber: "1" }, start: true, port: 25565 },
  waterfall: { templateId: "waterfall", pretend: { buildNumber: "1" }, start: true, port: 25577 },
  bungeecord: { templateId: "bungeecord", pretend: { buildNumber: "1" }, start: true, port: 25577 },
  tshock: { templateId: "terraria-tshock", pretend: { serverVersion: "v5.0.0", version: "v5.0.0" } },
  fivem: { templateId: "fivem", pretend: { serverVersion: "1000" } },
  factorio: { templateId: "factorio" },
};
const OWN_FILES = {
  tshock: ["server/ServerPlugins/MyPlugin.dll", "server/tshock/config.json", "server/Worlds/world.wld"],
  fivem: ["server/server.cfg", "server/resources/[local]/mine/fxmanifest.lua", "server/txData/default/config.json"],
  factorio: ["server/factorio/saves/anxos.zip", "server/factorio/mods/mod-list.json"],
};

function freeTcpPort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); });
    server.on("error", reject);
  });
}

async function waitFor(label, check, { timeoutMs = 60000, intervalMs = 1000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await Promise.resolve().then(check).catch(() => null);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function startAgent(agentRoot) {
  const configDir = path.join(agentRoot, "config");
  for (const dir of [configDir, path.join(agentRoot, "instances"), path.join(agentRoot, "backups"), path.join(agentRoot, "logs")]) fs.mkdirSync(dir, { recursive: true });
  const bootstrapToken = generateAgentToken();
  writeAgentConfigToken(path.join(configDir, "agent.json"), bootstrapToken, { backendMode: "agent" });
  const port = await freeTcpPort();
  const url = `http://127.0.0.1:${port}`;
  // As in marketplace-modpack-real-install.js: the installed app's bundled Java, read only.
  const bundled = process.platform === "win32" && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, "Programs", "AnxOS Control Center", "resources", "bundled-runtimes", "win-x64")
    : "";
  const runtimeEnv = bundled && fs.existsSync(path.join(bundled, "bundle-manifest.json"))
    ? { ANXOS_BUNDLED_RUNTIME_ROOT: bundled, AGENT_INSTANCE_EXECUTABLE_ROOTS: [path.dirname(process.execPath), bundled].join(path.delimiter) }
    : {};
  const child = spawn(process.execPath, [path.join(agentRepo, "agent", "src", "server.js")], {
    cwd: path.join(agentRepo, "agent"),
    env: {
      ...process.env,
      ...runtimeEnv,
      // Some shells set this; then cmd.exe does not find run.bat in its own folder.
      NoDefaultCurrentDirectoryInExePath: undefined,
      ANXHUB_CONFIG_DIR: configDir,
      ANXHUB_AGENT_CONFIG_PATH: path.join(configDir, "agent.json"),
      AGENT_HOST: "127.0.0.1",
      AGENT_PORT: String(port),
      AGENT_IDENTITY_PATH: path.join(configDir, "identity.json"),
      AGENT_INSTANCE_ROOT: path.join(agentRoot, "instances"),
      AGENT_BACKUP_ROOT: path.join(agentRoot, "backups"),
      ANXOS_LOG_DIR: path.join(agentRoot, "logs"),
    },
    stdio: "ignore",
  });
  await waitFor("the disposable Agent", async () => (await fetch(`${url}/api/v1/health`)).ok, { timeoutMs: 20000, intervalMs: 150 });
  const registered = await nodeService.saveNode({ displayName: "Update real-install Agent", agentUrl: url, agentToken: bootstrapToken });
  const pairing = await (await fetch(`${url}/api/v1/pairing/start`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json();
  await nodeService.pairNodeFromCode({ pairingCode: pairing.pairingCode });
  return { child, nodeId: registered.node.id };
}

const readInstance = async (id, config) => { const reply = await agentClient.getInstanceStatus(id, config); return reply.instance || reply; };
const startFields = (instance) => JSON.stringify([instance.executable, instance.args, instance.workingDirectory, instance.restartPolicy, instance.startupTimeoutMs]);

async function runCase(name, agent, agentRoot, agentConfig, modpack) {
  const steps = [];
  const id = `update-${name}`;
  const port = CASES[name]?.port || await freeTcpPort();
  const data = path.join(agentRoot, "instances", id, "data");
  try {
    const definition = CASES[name] || {};
    if (modpack) {
      await installService.installPack({ provider: "modrinth", nodeId: agent.nodeId, ...modpack, options: { ...modpack, id, name: id, port, primaryPort: port, memory: "4G", acceptEula: true, start: false, autoInstallDependencies: false, playitTunnel: false } });
    } else {
      await marketplaceService.installTemplate({ templateId: definition.templateId, nodeId: agent.nodeId, options: { id, name: id, port, memory: "2G", acceptEula: true, start: false, autoInstallDependencies: false, ...definition.old } });
    }
    steps.push("installed");
    if (definition.pretend) await agentClient.updateInstance(id, definition.pretend, agentConfig);
    if (name === "factorio") {
      const info = path.join(data, "server/factorio/data/base/info.json");
      fs.writeFileSync(info, fs.readFileSync(info, "utf8").replace(/"version": *"[^"]+"/, '"version": "1.0.0"'));
    }
    const ownFiles = OWN_FILES[name] || ["world/level-own.txt", "plugins/mine.jar", "config/mine.toml", "mods/owner-added.jar", ...(modpack ? [] : ["server.properties"])];
    for (const file of ownFiles) {
      fs.mkdirSync(path.dirname(path.join(data, file)), { recursive: true });
      if (file !== "server.properties") fs.writeFileSync(path.join(data, file), `own ${file}`);
    }
    const own = ownFiles.map((file) => [file, fs.existsSync(path.join(data, file)) ? fs.readFileSync(path.join(data, file), "utf8") : null]);

    const before = await readInstance(id, agentConfig);
    const readText = async (file) => { const reply = await agentClient.readInstanceFile(id, file, agentConfig); return typeof reply === "string" ? reply : reply.content; };
    const check = await marketplaceService.checkServerVersionUpdate(before, { refresh: true, readText });
    assert.strictEqual(check.updateAvailable, true, `the check finds an update (${JSON.stringify(check)})`);
    steps.push(`check: ${check.installedVersion} -> ${check.latestVersion}`);

    const started = Date.now();
    const { result } = await installService.updateServer({ nodeId: agent.nodeId, instanceId: id, backupBeforeUpdate: true });
    steps.push(`updated in ${Math.round((Date.now() - started) / 1000)} s to ${result.buildIdAfter}, backup ${result.preUpdateBackup?.scope}`);
    assert.strictEqual(result.buildChanged, true);
    assert.ok(result.preUpdateBackup?.id, "a backup was made");
    const after = await readInstance(id, agentConfig);
    assert.strictEqual(startFields(after), startFields(before), "the start settings are the same");
    assert.strictEqual(after.state === "Failed" || after.crashed === true, false, `the server is not shown as failed (${after.state}, ${after.failureReason})`);
    for (const [file, content] of own) assert.strictEqual(fs.existsSync(path.join(data, file)) ? fs.readFileSync(path.join(data, file), "utf8") : null, content, `${file} is unchanged`);
    assert.ok(!fs.existsSync(path.join(data, ".anxhost-update")), "no work folder is left");
    const again = await marketplaceService.checkServerVersionUpdate(after, { refresh: false, readText });
    assert.strictEqual(again.updateAvailable, false, `the check agrees afterwards (${JSON.stringify(again)})`);
    assert.strictEqual(after.preUpdateBackup?.id, result.preUpdateBackup.id, "the rollback point is recorded");
    steps.push("own files, start settings and record are right");

    if (definition.start || modpack) {
      await fs.promises.rm(path.join(data, "plugins/mine.jar"), { force: true });
      await fs.promises.rm(path.join(data, "mods/owner-added.jar"), { force: true });
      await agentClient.startInstance(id, agentConfig);
      const ready = await waitFor("the server to be ready", async () => {
        const current = await readInstance(id, agentConfig);
        if (current.state === "Failed" || current.state === "Stopped") return current;
        return current.state === "Running" && current.readinessState === "ready" ? current : null;
      }, { timeoutMs: 420000, intervalMs: 3000 });
      assert.strictEqual(ready.state, "Running", `it starts (${ready.state}, ${ready.failureReason})`);
      await new Promise((resolve) => setTimeout(resolve, 6000));
      const running = await readInstance(id, agentConfig);
      const late = await marketplaceService.checkServerVersionUpdate(running, { refresh: false, readText });
      assert.strictEqual(late.updateAvailable, false, `still the new version once it runs (${JSON.stringify(late)})`);
      steps.push(`starts and is ready (${running.displayVersion || running.version})`);
    }
    console.log(`PASS ${name}: ${steps.join("; ")}`);
    return true;
  } catch (error) {
    console.log(`FAIL ${name}: ${steps.join("; ")} | ${error?.code || ""} ${String(error?.message || error).slice(0, 900)}`);
    const failed = await readInstance(id, agentConfig).catch(() => ({}));
    console.log(`STATE| ${failed.state} ${failed.failureReason || ""} ${startFields(failed)}`);
    const logs = await agentClient.getInstanceLogs(id, { limit: 25 }, agentConfig).catch(() => null);
    for (const entry of logs?.entries || []) console.log(`LOG| ${String(entry.message).slice(0, 220)}`);
    return false;
  } finally {
    await agentClient.stopInstance(id, agentConfig).catch(() => {});
    await waitFor("the server to stop", async () => !(await readInstance(id, agentConfig)).pid, { timeoutMs: 60000 }).catch(() => {});
    await agentClient.deleteInstance(id, agentConfig).catch(() => {});
  }
}

async function main() {
  const agentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "anx-server-update-real-"));
  let agent = null;
  let failures = 0;
  try {
    agent = await startAgent(agentRoot);
    const agentConfig = marketplaceService._test.resolveMarketplaceAgentConfig(agent.nodeId);
    const [first, slug, minecraftVersion, loader, versionId] = process.argv.slice(2);
    if (first === "modpack") {
      const modpack = { providerProjectId: slug, projectId: slug, providerVersionId: versionId, minecraftVersion, version: minecraftVersion, loader };
      if (!await runCase("modpack", agent, agentRoot, agentConfig, modpack)) failures += 1;
    } else {
      const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(CASES).filter((name) => name !== "factorio" || process.platform === "linux");
      for (const name of names) if (!await runCase(name, agent, agentRoot, agentConfig)) failures += 1;
    }
  } finally {
    if (agent?.child && agent.child.exitCode === null) agent.child.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    try { fs.rmSync(agentRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch {}
    console.log(`Cleanup: temp folder ${fs.existsSync(agentRoot) ? `still present: ${agentRoot}` : "removed"}`);
  }
  if (failures) process.exitCode = 1;
}

main().then(() => process.exit(process.exitCode || 0), (error) => { console.error(error); process.exit(1); });
