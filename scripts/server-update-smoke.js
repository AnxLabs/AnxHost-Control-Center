// Updates of every server Steam does not deliver (Build 221): the real update
// code against the real instance and backup services in temp folders, with a
// fake internet and fake installers. scripts/server-update-real-install.js is
// the same against real downloads.
//
// U1 every catalog entry has an update path (or is named here as having none)
// U2 each type gets the new program files and nothing else changes
// U3 whatever fails, the server is left exactly as it was
// U4 an update the app could not finish is put back by the next one
// U5 a server over the backup limit still gets its saves backed up
// U6 modpacks: the pack's mods are replaced, the owner's stay
// U7 Hytale updates itself from inside the running server
const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const base = fs.mkdtempSync(path.join(os.tmpdir(), "anxhost-server-update-"));
require("../test-helpers/pin-agent-roots").pinAgentRoots("anxhost-server-update-desktop-", { isolateLocalAgent: true });
const instanceRoot = path.join(base, "instances");
fs.mkdirSync(instanceRoot, { recursive: true });
process.env.AGENT_INSTANCE_ROOT = instanceRoot;
process.env.AGENT_BACKUP_ROOT = path.join(base, "backups");

const { zipBuffer } = require("../test-helpers/zip-writer");
const instanceService = require("../agent/src/services/instances/instanceService");
const backupService = require("../agent/src/services/backupService");
const agentClient = require("../src/services/agentClient");
const marketplace = require("../src/services/marketplaceService");
const updates = require("../src/services/serverUpdateService");
const install = require("../src/services/marketplaceInstallService");
const templates = require("../config/marketplace-templates.json");

const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");
const sha1 = (buffer) => crypto.createHash("sha1").update(buffer).digest("hex");
const MC = "1.21.4";
const WORK = ".anxhost-update";
const windows = process.platform === "win32";

// --- The Agent: its real services, called directly ------------------------
let failOn = null;
const calls = { started: [], commands: [] };
const guarded = (name, run) => async (...args) => {
  if (failOn?.(name, args)) throw Object.assign(new Error("connection lost"), { code: "AGENT_UNAVAILABLE" });
  return run(...args);
};
let instanceOverride = null;
const dataOf = (id) => path.join(instanceRoot, id, "data");
const recordOf = (id) => JSON.parse(fs.readFileSync(path.join(instanceRoot, id, "config.json"), "utf8"));

Object.assign(agentClient, {
  getInstanceStatus: guarded("status", async (id) => {
    const status = await instanceService.getStatus(id);
    return { instance: { ...(status.instance || status), ...(instanceOverride || {}) } };
  }),
  updateInstance: guarded("update", async (id, patch) => ({ instance: await instanceService.updateInstance(id, patch) })),
  listInstanceFiles: guarded("list", (id, folder) => instanceService.listInstanceFiles(id, folder)),
  readInstanceFile: guarded("read", (id, file) => instanceService.readInstanceFile(id, file)),
  instanceFileExists: guarded("exists", (id, file) => instanceService.instanceFileExists(id, file)),
  writeInstanceFile: guarded("write", (id, file, content, options) => instanceService.writeInstanceFile(id, file, content, { encoding: options?.encoding })),
  renameInstanceFile: guarded("rename", (id, from, to) => instanceService.renameInstanceFile(id, from, to)),
  deleteInstanceFile: guarded("delete", (id, file) => instanceService.deleteInstanceFile(id, file)),
  createInstanceFolder: guarded("mkdir", (id, folder) => instanceService.createInstanceFolder(id, folder)),
  createBackup: guarded("backup", (payload) => backupService.createBackup(payload)),
  checkDependencies: async () => ({ ok: true, dependencies: [{ id: "java", installed: true, version: "21.0.1" }] }),
  sendInstanceCommand: async (id, command) => { calls.commands.push(command); },
  startInstance: guarded("start", async (id, _config, options) => {
    assert.strictEqual(options?.role, "installer", "an update only ever starts an installer");
    const record = recordOf(id);
    calls.started.push([record.executable, ...record.args].join(" "));
    runInstaller(dataOf(id), record);
    return { instance: record };
  }),
});

function writeFiles(root, files) {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}
const put = (id, files) => writeFiles(dataOf(id), files);

function tree(folder, prefix = "") {
  const files = {};
  for (const entry of fs.readdirSync(path.join(folder, prefix), { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(files, tree(folder, name));
    else files[name] = fs.readFileSync(path.join(folder, name), "utf8");
  }
  return files;
}

// What the real installers and archives put in the folder they are given.
let installerResult = null;
function runInstaller(data, record) {
  if (record.executable === "java") {
    const target = record.args[record.args.indexOf("--installServer") + 1];
    assert(target.startsWith(`${WORK}/`), "the loader installer writes to the work folder, not over the server");
    writeFiles(path.join(data, target), installerResult);
    return;
  }
  const script = fs.readFileSync(path.join(data, record.args.at(-1)), "utf8");
  const target = script.match(/(?:EXTRACT_DIR=|\$extractDir = )'([^']+)'/)[1];
  assert(target.startsWith(`${WORK}/new/`), "an archive is unpacked to the work folder, not over the server");
  writeFiles(path.join(data, target), installerResult);
}

// --- The internet ----------------------------------------------------------
const NEW_JAR = zipBuffer([{ name: "new.txt", data: "new version" }]);
const NEW_TEXT = NEW_JAR.toString("utf8");
let downloadBytes = NEW_JAR;
let vanillaJava = 21;
const packMod = (name) => Buffer.from(`mod ${name}`);
const packModEntry = (name) => ({ path: `mods/${name}`, hashes: { sha1: sha1(packMod(name)) }, env: { server: "required" }, downloads: [`https://cdn.modrinth.com/data/pack/${name}`], fileSize: 8 });
const PACK = zipBuffer([
  { name: "modrinth.index.json", data: JSON.stringify({ formatVersion: 1, game: "minecraft", files: [packModEntry("lib-2.jar"), packModEntry("shared.jar")], dependencies: { minecraft: MC, "fabric-loader": "0.17.0" } }) },
  { name: "overrides/config/pack.toml", data: "pack setting 2" },
  { name: "overrides/server.properties", data: "motd=pack default" },
  { name: "overrides/world/datapacks/extra.txt", data: "pack world file" },
]);
const PACK_VERSION = {
  id: "NEWVER01", project_id: "packproj", name: "Pack 2", version_number: "2.0.0", game_versions: [MC], loaders: ["fabric"], version_type: "release", date_published: "2026-02-01T00:00:00Z",
  files: [{ primary: true, filename: "pack.mrpack", url: "https://cdn.modrinth.com/data/pack/pack.mrpack", hashes: { sha1: sha1(PACK) }, size: PACK.length }],
};

function internet(href) {
  const url = new URL(href);
  const json = (value) => Buffer.from(JSON.stringify(value));
  if (url.hostname === "fill.papermc.io") {
    const [, , , project, , version] = url.pathname.split("/");
    if (!version) return json({ versions: [{ version: { id: project === "paper" ? MC : "3.5.0", java: { version: { minimum: 21 } } } }] });
    return json([{ id: 232, channel: "STABLE", downloads: { "server:default": { url: "https://files.test/program", checksums: { sha256: sha256(NEW_JAR) } } } }]);
  }
  if (url.hostname === "api.purpurmc.org") {
    if (url.pathname.endsWith("/download")) return downloadBytes;
    return json(url.pathname.split("/").length === 3 ? { versions: [MC] } : { builds: { latest: "2400", all: ["2400"] } });
  }
  if (url.hostname === "meta.fabricmc.net") {
    if (url.pathname.endsWith("/jar")) return downloadBytes;
    if (url.pathname.endsWith("/game")) return json([{ version: MC, stable: true }]);
    return json([{ version: url.pathname.endsWith("/loader") ? "0.17.2" : "1.1.0", stable: true }]);
  }
  if (href.includes("promotions_slim.json")) return json({ promos: { [`${MC}-recommended`]: "54.1.0" } });
  if (/hytale/.test(href)) return Buffer.from("<metadata><versioning><release>0.9.0</release></versioning></metadata>");
  if (url.hostname.startsWith("maven.")) {
    return url.pathname.endsWith(".jar") ? downloadBytes
      : Buffer.from("<metadata><versioning><release>26.4.0.1-beta</release><versions><version>21.4.10</version><version>21.4.156</version><version>21.4.99</version><version>21.4.157-beta</version><version>26.4.0.1-beta</version></versions></versioning></metadata>");
  }
  if (url.hostname === "api.github.com") {
    const asset = (name) => ({ name, browser_download_url: "https://files.test/program", digest: `sha256:${sha256(NEW_JAR)}` });
    return href.includes("BungeeCord")
      ? json({ tag_name: "build/b2118", assets: [asset("BungeeCord.jar")] })
      : json({ tag_name: "v6.2.1", assets: ["linux-arm64", "linux-x64", "win-x64"].map((name) => asset(`TShock-${name}-Release.zip`)) });
  }
  if (url.hostname === "changelogs-live.fivem.net") return json({ recommended: "38435", recommended_download: `https://cfx-downloads.akamaized.net/prod/x/${href.includes("win32") ? "server.zip" : "fx.tar.xz"}` });
  if (url.hostname === "cfx-downloads.akamaized.net" || url.hostname === "files.test") return downloadBytes;
  if (href === "https://factorio.com/api/latest-releases") return json({ stable: { headless: "2.1.25" } });
  if (href.includes("sha256sums")) return Buffer.from(`${sha256(NEW_JAR)}  factorio-headless_linux_2.1.25.tar.xz\n`);
  if (url.hostname === "factorio.com") return downloadBytes;
  if (href.includes("version_manifest")) return json({ latest: { release: "1.21.11" }, versions: [{ id: "1.21.11", url: "https://mojang.test/v.json" }] });
  if (url.hostname === "mojang.test") return json({ downloads: { server: { url: "https://files.test/program", sha1: sha1(NEW_JAR) } }, javaVersion: { majorVersion: vanillaJava } });
  if (url.hostname === "api.modrinth.com") {
    if (url.pathname.endsWith("/version")) return json([PACK_VERSION]);
    if (url.pathname.includes("/version/")) return json(PACK_VERSION);
    return json({ id: "packproj", slug: "packproj", title: "Pack", project_type: "modpack", server_side: "required", client_side: "required" });
  }
  if (href.endsWith("pack.mrpack")) return PACK;
  if (url.hostname === "cdn.modrinth.com") return packMod(path.posix.basename(url.pathname));
  throw new Error(`Unexpected address: ${href}`);
}
global.fetch = async (address) => new Response(internet(String(address)), { status: 200 });

// --- Servers ---------------------------------------------------------------
const java = (jar) => ({ type: "java-app", executable: "java", args: ["-Xmx2G", "-jar", jar, "nogui"], jar });
const script = { type: "custom-command", ...(windows ? { executable: "cmd.exe", args: ["/c", "run.bat", "nogui"] } : { executable: "bash", args: ["run.sh", "nogui"] }) };
const loaderFiles = (version) => ({ "run.sh": `java @libraries/${version}/unix_args.txt`, "run.bat": `java @libraries/${version}/win_args.txt`, "user_jvm_args.txt": "# default", [`libraries/${version}/server.jar`]: `server ${version}` });
const OLD_LOADER = { "run.sh": "old", "run.bat": "old", "libraries/old/server.jar": "old" };
const WORLD = { "world/level.dat": "my world", "server.properties": "motd=mine\nlevel-name=world\n", "ops.json": "[me]" };
const minecraft = (templateId, serverSoftware, extra) => ({ templateId, serverSoftware, game: "minecraft", minecraftVersion: MC, ...extra });

const CASES = {
  paper: { record: { ...java("paper.jar"), ...minecraft("minecraft-paper", "Paper", { paperBuild: "120", buildNumber: "120" }) }, own: { ...WORLD, "plugins/mine.jar": "mine" }, program: ["paper.jar"], to: "232" },
  "paper with its build in the file name": {
    record: { ...java(`paper-${MC}-120.jar`), ...minecraft(null, "Paper", { paperBuild: "120" }) }, own: WORLD,
    oldProgram: { [`paper-${MC}-120.jar`]: "old" }, program: [`paper-${MC}-232.jar`], args: ["-Xmx2G", "-jar", `paper-${MC}-232.jar`, "nogui"], to: "232",
  },
  purpur: { record: { ...java("purpur.jar"), ...minecraft("minecraft-purpur", "Purpur", { buildNumber: "2300" }) }, own: WORLD, program: ["purpur.jar"], to: "2400" },
  fabric: { record: { ...java("fabric-server.jar"), ...minecraft("minecraft-fabric", "Fabric", { softwareVersion: "0.16.10" }) }, own: { ...WORLD, "mods/mine.jar": "mine", "config/mine.toml": "mine" }, program: ["fabric-server.jar"], to: "0.17.2" },
  vanilla: { record: { ...java("server.jar"), ...minecraft("minecraft-vanilla", "Vanilla") }, own: WORLD, program: ["server.jar"], to: "1.21.11" },
  forge: { record: { ...script, ...minecraft("minecraft-forge", "Forge", { buildNumber: `${MC}-54.0.1` }) }, own: { ...WORLD, "mods/mine.jar": "mine", "user_jvm_args.txt": "-Xmx6G" }, oldProgram: OLD_LOADER, installer: loaderFiles("54.1.0"), to: "54.1.0" },
  neoforge: { record: { ...script, ...minecraft("minecraft-neoforge", "NeoForge", { buildNumber: "21.4.10" }) }, own: { ...WORLD, "mods/mine.jar": "mine", "user_jvm_args.txt": "-Xmx6G" }, oldProgram: OLD_LOADER, installer: loaderFiles("21.4.156"), to: "21.4.156" },
  velocity: { record: { ...java("velocity.jar"), templateId: "velocity", serverVersion: "3.4.0", buildNumber: "500" }, own: { "velocity.toml": "mine", "plugins/mine.jar": "mine" }, program: ["velocity.jar"], to: "3.5.0 build 232" },
  waterfall: { record: { ...java("waterfall.jar"), templateId: "waterfall", serverVersion: "1.20", buildNumber: "500" }, own: { "config.yml": "mine" }, program: ["waterfall.jar"], to: "3.5.0 build 232" },
  bungeecord: { record: { ...java("BungeeCord.jar"), templateId: "bungeecord", serverVersion: "latest" }, own: { "config.yml": "mine" }, program: ["BungeeCord.jar"], to: "2118" },
  tshock: {
    record: { type: "custom-command", executable: windows ? "TShock.Server.exe" : "bash", args: ["-port", "7777"], workingDirectory: "data/server", templateId: "terraria-tshock", game: "terraria", serverVersion: "v5.2.4" },
    own: { "server/tshock/config.json": "mine", "server/Worlds/world.wld": "mine", "server/ServerPlugins/Mine.dll": "mine" },
    oldProgram: { "server/TShock.Server": "old", "server/TShock.Server.exe": "old", "server/bin/old.dll": "old", "server/ServerPlugins/TShockAPI.dll": "old" },
    installer: { "TShock.Server": "new", "TShock.Server.exe": "new", "bin/new.dll": "new", "ServerPlugins/TShockAPI.dll": "new" }, under: "server", to: "v6.2.1",
  },
  fivem: {
    record: { type: "custom-command", executable: windows ? "FXServer.exe" : "bash", args: ["+exec", "server.cfg"], workingDirectory: "data/server", templateId: "fivem", game: "fivem", serverVersion: "12913-8bd84d0be4" },
    own: { "server/server.cfg": "hostname mine", "server/resources/[local]/mine/fxmanifest.lua": "mine", "server/txData/default/config.json": "mine" },
    oldProgram: { "server/run.sh": "old", "server/FXServer.exe": "old", "server/citizen/old.lua": "old", "server/alpine/old": "old" },
    installer: { "run.sh": "new", "FXServer.exe": "new", "citizen/new.lua": "new", "alpine/new": "new" }, under: "server", to: "38435",
  },
  factorio: {
    record: { type: "custom-command", executable: "bash", args: ["-lc", "exec ./factorio"], workingDirectory: "data/server", templateId: "factorio", game: "factorio" },
    own: { "server/factorio/saves/anxos.zip": "mine", "server/factorio/mods/mod-list.json": "mine", "server/factorio/anxos-server-settings.json": "mine" },
    oldProgram: { "server/factorio/bin/x64/factorio": "old", "server/factorio/data/base/info.json": JSON.stringify({ version: "2.0.60" }), "server/factorio/data/base/old.lua": "old" },
    installer: { "factorio/bin/x64/factorio": "new", "factorio/data/base/info.json": JSON.stringify({ version: "2.1.25" }) }, under: "server", to: "2.1.25",
  },
};

let counter = 0;
async function createServer(definition) {
  const id = `server-${counter += 1}`;
  const { record } = definition;
  await instanceService.createInstance({ id, displayName: "My server", type: "node-app", args: ["-e", "0"], restartPolicy: "on-failure" });
  // Written directly: which programs this computer allows does not matter here.
  fs.writeFileSync(path.join(instanceRoot, id, "config.json"), JSON.stringify({ ...recordOf(id), workingDirectory: "data", ...record, jar: undefined, serverJar: record.jar || null }));
  put(id, { ...(definition.oldProgram || { [definition.program[0]]: "old" }), ...definition.own, "metadata.json": JSON.stringify({ note: "kept" }) });
  await instanceOf(id); // the first look records the version the Agent detects
  return id;
}
const readText = (id) => async (file) => { const reply = await instanceService.readInstanceFile(id, file); return typeof reply === "string" ? reply : reply.content; };
const startOf = (record) => [record.executable, record.args, path.normalize(record.workingDirectory), record.restartPolicy, record.startupTimeoutMs];
const versionOf = (record) => ["serverVersion", "minecraftVersion", "loaderVersion", "softwareVersion", "buildNumber", "paperBuild", "preUpdateBackup"].map((field) => record[field] || null);
const instanceOf = async (id) => (await agentClient.getInstanceStatus(id)).instance;
async function check(id) {
  marketplace._test.resetServerVersionChecks();
  return marketplace.checkServerVersionUpdate(await instanceOf(id), { readText: readText(id) });
}

async function update(id, { backup = true, signal = new AbortController().signal } = {}) {
  const loaded = await updates.loadServerUpdate(id, null);
  assert(loaded.target, "the server is recognised");
  const run = loaded.target.kind === "hytale" ? updates.updateHytale : updates.updateProgram;
  return run(loaded.instance, loaded.target, { agentConfig: null, signal, report: () => {}, backupBeforeUpdate: backup });
}

function catalogCoverage() {
  const updatable = new Set(Object.values(marketplace.serverUpdateTools.SERVER_UPDATE_TEMPLATES));
  for (const template of templates) {
    const steam = template.installerType === "steamcmd-native";
    // Docker services update their image (dockerServiceUpdateService).
    const docker = /^docker-/.test(template.installerType || "");
    // The owner's own application: nobody publishes a newer version of it.
    const own = template.installerType === "local-import";
    assert(steam || docker || own || updatable.has(template.id), `${template.id} can be updated`);
  }
  for (const id of updatable) assert(templates.some((template) => template.id === id), `${id} is in the catalog`);
  console.log(`  ok U1 all ${templates.length} catalog entries have an update path or nothing to update`);
}

async function everyType() {
  for (const [name, definition] of Object.entries(CASES)) {
    const id = await createServer(definition);
    installerResult = definition.installer || null;
    const before = recordOf(id);
    const found = await check(id);
    assert.strictEqual(found.updateAvailable, name === "bungeecord" ? null : true, `${name}: ${JSON.stringify(found)}`);
    assert.strictEqual(found.latestVersion, definition.to, name);

    const result = await update(id);
    assert.deepStrictEqual([result.buildChanged, result.buildIdAfter, result.preUpdateBackup?.scope], [true, definition.to, "full"], name);
    const files = tree(dataOf(id));
    for (const [file, content] of Object.entries(definition.own)) assert.strictEqual(files[file], content, `${name}: ${file} is the owner's`);
    const under = definition.under ? `${definition.under}/` : "";
    const expected = definition.installer
      ? Object.fromEntries(Object.entries(definition.installer).map(([file, content]) => [under + file, content]))
      : Object.fromEntries(definition.program.map((file) => [file, NEW_TEXT]));
    for (const [file, content] of Object.entries(expected)) if (!(file in definition.own)) assert.strictEqual(files[file], content, `${name}: ${file} is the new one`);
    const known = new Set([...Object.keys(definition.own), ...Object.keys(expected), "metadata.json"]);
    assert.deepStrictEqual(Object.keys(files).filter((file) => !known.has(file)), [], `${name}: nothing old or temporary is left`);
    assert.strictEqual(JSON.parse(files["metadata.json"]).note, "kept");

    const after = recordOf(id);
    assert.deepStrictEqual(startOf(after), startOf({ ...before, args: definition.args || before.args }), `${name}: the server starts as before`);
    assert.deepStrictEqual([after.preUpdateBackup.id, after.preUpdateBackup.toVersion], [result.preUpdateBackup.id, definition.to], `${name}: the rollback point is recorded`);
    const again = await check(id);
    assert.strictEqual(again.updateAvailable, false, `${name}: up to date afterwards (${JSON.stringify(again)})`);
    assert.strictEqual((await update(id)).buildChanged, false, `${name}: nothing to do a second time`);
  }
  assert(!calls.started.some((command) => /installer\.jar/.test(command)), "an older Agent would start the server instead of a jar with that name");
  console.log(`  ok U2 ${Object.keys(CASES).length} kinds of server get the new program, and nothing else changes`);
}

async function failuresChangeNothing() {
  const once = (name, when = () => true) => { let left = 1; return (call, args) => call === name && when(args) && left-- > 0; };
  const unchanged = async (label, definition, prepare, code) => {
    const id = await createServer(definition);
    installerResult = definition.installer || null;
    const [files, record] = [tree(dataOf(id)), recordOf(id)];
    const options = prepare(id) || {};
    const error = await update(id, { backup: false, ...options }).then(() => null, (caught) => caught);
    failOn = null;
    downloadBytes = NEW_JAR;
    instanceOverride = null;
    vanillaJava = 21;
    assert(error, `${label}: refused`);
    assert.match(String(error.code), code, `${label}: ${error.code} ${error.message}`);
    assert.deepStrictEqual(tree(dataOf(id)), files, `${label}: every file is as it was`);
    assert.deepStrictEqual([startOf(recordOf(id)), versionOf(recordOf(id))], [startOf(record), versionOf(record)], `${label}: the server starts as before, on the version it says`);
  };
  await unchanged("wrong checksum", CASES.paper, () => { downloadBytes = zipBuffer([{ name: "x", data: "changed on the way" }]); }, /^DOWNLOAD_CHECKSUM_MISMATCH$/);
  await unchanged("an error page instead of a jar", CASES.purpur, () => { downloadBytes = Buffer.from("<html>down</html>"); }, /^DOWNLOAD_INVALID$/);
  await unchanged("running server", CASES.paper, () => { instanceOverride = { state: "Running", pid: 4242 }; }, /^SERVER_UPDATE_REQUIRES_STOPPED$/);
  await unchanged("server run by a system service", CASES.fivem, () => { instanceOverride = { type: "systemd-service" }; }, /^SERVER_UPDATE_SERVICE_MANAGED$/);
  await unchanged("Java too old", CASES.vanilla, () => { vanillaJava = 25; }, /^JAVA_VERSION_UNSUPPORTED$/);
  await unchanged("cancelled", CASES.paper, () => { const controller = new AbortController(); controller.abort(); return { signal: controller.signal }; }, /^SERVER_UPDATE_CANCELLED$/);
  await unchanged("installer without result", CASES.neoforge, () => { installerResult = { "installer.log": "failed" }; }, /^SERVER_UPDATE_INSTALLER_INCOMPLETE$/);
  await unchanged("incomplete archive", CASES.fivem, () => { installerResult = { "readme.txt": "x" }; }, /^SERVER_UPDATE_INSTALLER_INCOMPLETE$/);
  await unchanged("installer cannot start", CASES.forge, () => { failOn = once("start"); }, /^AGENT_UNAVAILABLE$/);
  for (const [name, part] of [["neoforge", "libraries"], ["tshock", "server/bin"], ["paper", "paper.jar"]]) {
    await unchanged(`${name}: failure while exchanging files`, CASES[name], () => { failOn = once("rename", ([, from]) => from === `${WORK}/new/${part}`); }, /^AGENT_UNAVAILABLE$/);
  }
  await unchanged("failure while saving the version", CASES.paper, () => { failOn = once("update", ([, patch]) => patch.paperBuild !== undefined); }, /^AGENT_UNAVAILABLE$/);
  await unchanged("version saved, but the answer was lost", CASES["paper with its build in the file name"], (id) => {
    failOn = once("update", ([, patch]) => {
      if (patch.paperBuild === undefined) return false;
      const file = path.join(instanceRoot, id, "config.json");
      fs.writeFileSync(file, JSON.stringify({ ...recordOf(id), ...patch }));
      return true;
    });
  }, /^AGENT_UNAVAILABLE$/);
  await unchanged("backup failed", CASES.paper, () => { failOn = once("backup"); return { backup: true }; }, /^SERVER_UPDATE_BACKUP_FAILED$/);
  await unchanged("old Forge started from its jar", { ...CASES.forge, record: { ...CASES.forge.record, ...java("forge-1.12.2.jar") } }, () => {}, /^SERVER_UPDATE_LAYOUT_UNSUPPORTED$/);
  console.log("  ok U3 every failure leaves the server as it was");
}

async function interruptedUpdate() {
  const stops = [["neoforge", (call, args) => call === "rename" && args[1] === `${WORK}/new/run.bat`], ["forge", (call) => call === "start"], ["paper", (call, args) => call === "delete" && args[1] === `${WORK}/journal.json`]];
  for (const [name, stopAt] of stops) {
    const definition = CASES[name];
    const id = await createServer(definition);
    installerResult = definition.installer;
    const [files, record] = [tree(dataOf(id)), recordOf(id)];
    // From here on the Agent cannot be reached, as when the app is closed.
    let gone = false;
    failOn = (call, args) => { gone = gone || stopAt(call, args); return gone; };
    await assert.rejects(update(id, { backup: false }));
    failOn = null;
    assert(fs.existsSync(path.join(dataOf(id), WORK, "journal.json")), "the unfinished update is on record");
    assert.notDeepStrictEqual([tree(dataOf(id)), startOf(recordOf(id)), versionOf(recordOf(id))], [files, startOf(record), versionOf(record)]);

    await new updates.StagedFiles(id, null).recover();
    assert.deepStrictEqual(tree(dataOf(id)), files, `${name}: the old files are back`);
    assert.deepStrictEqual([startOf(recordOf(id)), versionOf(recordOf(id))], [startOf(record), versionOf(record)], `${name}: the start settings and the version are back`);
    assert.strictEqual((await update(id, { backup: false })).buildChanged, true, "and then it updates");
  }
  const id = await createServer(CASES.paper);
  put(id, { [`${WORK}/journal.json`]: JSON.stringify({ entries: [{ path: "../../other/config.json", action: "replace" }] }) });
  await assert.rejects(new updates.StagedFiles(id, null).recover(), { code: "SERVER_UPDATE_PATH_INVALID" }, "a record that names a file outside the server is not followed");
  console.log("  ok U4 an unfinished update is put back by the next one");
}

async function largeServers() {
  const big = async (own) => {
    const id = await createServer({ ...CASES.paper, own });
    // 300 MB without using the disk: over the limit for one file.
    const handle = await fs.promises.open(path.join(dataOf(id), "big.bin"), "w");
    await handle.truncate(300 * 1024 * 1024);
    await handle.close();
    return id;
  };
  const id = await big({ "Island/level.dat": "w", "Island_nether/level.dat": "n", "server.properties": "level-name=Island\n" });
  assert.strictEqual((await update(id)).preUpdateBackup.scope, "saves");
  const [backup] = (await backupService.listBackups({ instanceId: id })).backups;
  assert.deepStrictEqual([backup.reason, ...[...backup.sourcePaths].sort()], ["pre-update", "data/Island", "data/Island_nether"]);

  const first = await update(await big({ "server.properties": "level-name=world\n" }));
  assert.deepStrictEqual([first.buildChanged, first.preUpdateBackup], [true, null], "a server that never made a world has nothing to back up");

  await assert.rejects(update(await big({ "Other/level.dat": "w", "server.properties": "level-name=world\n" })), { code: "SERVER_UPDATE_BACKUP_FAILED" }, "a world that was not found is never passed over");
  console.log("  ok U5 large servers get their saves backed up");
}

async function modpacks() {
  const nodeId = "application-host";
  const record = {
    provider: "modrinth", providerProjectId: "packproj", providerVersionId: "OLDVER01", modpackVersion: "1.0.0", loader: "fabric", minecraftVersion: MC, loaderVersion: "0.16.0",
    mods: [{ file: "mods/lib-1.jar" }, { file: "mods/shared.jar" }], downloads: [{ file: "mods/lib-1.jar" }, { file: "config/pack.toml" }],
  };
  const definition = {
    record: { ...java("fabric-server-launch.jar"), game: "minecraft", minecraftVersion: MC, loader: "fabric" },
    own: { ...WORLD, "mods/owner.jar": "mine", "config/mine.toml": "mine" },
    oldProgram: { "fabric-server-launch.jar": "old", "mods/lib-1.jar": "old", "mods/shared.jar": "old", "config/pack.toml": "pack setting 1" },
  };
  const setup = async (changes = {}) => {
    const id = await createServer(definition);
    put(id, { "metadata.json": JSON.stringify({ ...record, ...changes }) });
    return id;
  };
  const run = async (id) => (await install.updateServer({ nodeId, instanceId: id, backupBeforeUpdate: true })).result;

  const id = await setup();
  const found = await check(id);
  assert.deepStrictEqual([found.kind, found.updateAvailable, found.installedLabel], ["modrinth-modpack", true, "1.0.0"], "the pack is read from the server's own record");
  const result = await run(id);
  assert.deepStrictEqual([result.buildChanged, result.buildIdAfter, result.preUpdateBackup.scope], [true, "2.0.0", "full"]);
  const files = tree(dataOf(id));
  for (const [file, content] of Object.entries(definition.own)) assert.strictEqual(files[file], content, `${file} is the owner's`);
  assert.deepStrictEqual(Object.keys(files).filter((file) => file.startsWith("mods/")).sort(), ["mods/lib-2.jar", "mods/owner.jar", "mods/shared.jar"], "old pack mods go, the owner's stay");
  assert.deepStrictEqual([files["mods/shared.jar"], files["config/pack.toml"], files["world/datapacks/extra.txt"]], ["mod shared.jar", "pack setting 2", undefined]);
  assert.strictEqual(files["fabric-server-launch.jar"], NEW_TEXT, "the newer loader the pack needs is installed");
  const saved = JSON.parse(files["metadata.json"]);
  assert.deepStrictEqual([saved.providerVersionId, saved.modpackVersion], ["NEWVER01", "2.0.0"]);
  assert(!Object.keys(files).some((file) => file.startsWith(WORK)), "nothing temporary is left");
  assert.strictEqual((await run(id)).buildChanged, false);

  const broken = await setup();
  const before = tree(dataOf(broken));
  let left = 1;
  failOn = (call, args) => call === "rename" && args[1] === `${WORK}/new/mods/shared.jar` && left-- > 0;
  await assert.rejects(run(broken));
  failOn = null;
  assert.deepStrictEqual(tree(dataOf(broken)), before, "a failed pack update puts every mod back");

  const unknown = await setup({ mods: [], downloads: [] });
  await assert.rejects(run(unknown), (error) => error.code === "SERVER_UPDATE_RECORD_MISSING" && /Install the new pack version as a new server/.test(error.message));
  console.log("  ok U6 modpacks: the pack's files are replaced, the owner's stay");
}

async function hytale() {
  const id = await createServer({
    record: { type: "custom-command", executable: "bash", args: ["./anxos-hytale-start.sh"], workingDirectory: "data/server", templateId: "hytale", game: "hytale", serverVersion: "0.8.0" },
    own: { "server/Server/universe/world.bin": "mine" },
    oldProgram: { "server/Server/HytaleServer.jar": "old" },
  });
  const staging = "server/updater/staging";
  updates._test.setHytaleTiming({ pollMs: 40, downloadMs: 5000, applyMs: 5000 });
  await assert.rejects(update(id), (error) => error.code === "SERVER_UPDATE_REQUIRES_RUNNING" && /Start this server/.test(error.message));
  const running = { state: "Running", readinessState: "ready", pid: 1, serverVersion: "0.8.0" };
  instanceOverride = running;
  agentClient.sendInstanceCommand = async (_id, command) => {
    calls.commands.push(command);
    if (command === "update download") {
      put(id, { [`${staging}/Server/HytaleServer.jar`]: "n" });
      setTimeout(() => put(id, { [`${staging}/Assets.zip`]: "a" }), 120);
      return;
    }
    assert(fs.existsSync(path.join(dataOf(id), staging, "Assets.zip")), "applied only once everything is downloaded");
    setTimeout(() => { fs.rmSync(path.join(dataOf(id), "server/updater"), { recursive: true }); instanceOverride = { ...running, serverVersion: "0.9.0" }; }, 120);
  };
  const result = await update(id);
  assert.deepStrictEqual([result.buildChanged, result.buildIdAfter, result.restarted], [true, "0.9.0", true]);
  assert.deepStrictEqual(calls.commands, ["update download", "update apply --confirm"]);

  calls.commands.length = 0;
  agentClient.sendInstanceCommand = async (_id, command) => { calls.commands.push(command); };
  instanceOverride = running;
  updates._test.setHytaleTiming({ downloadMs: 100 });
  await assert.rejects(update(id, { backup: false }), { code: "SERVER_UPDATE_TIMEOUT" });
  assert.deepStrictEqual(calls.commands, ["update download"], "nothing is applied when the download does not finish");
  instanceOverride = null;
  console.log("  ok U7 Hytale downloads and applies its own update");
}

async function main() {
  catalogCoverage();
  await everyType();
  await failuresChangeNothing();
  await interruptedUpdate();
  await largeServers();
  await modpacks();
  await hytale();
  console.log("Server update smoke passed.");
}

main().then(() => 0, (error) => { console.error(error); return 1; }).then((code) => {
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  process.exit(code);
});
