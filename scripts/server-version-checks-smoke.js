// Update checks beyond SteamCMD: servers Steam does not deliver
// compare the version recorded at install time with the latest upstream
// version (via the Marketplace resolvers). Hermetic: a fake resolver replaces
// the network.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const marketplace = require("../src/services/marketplaceService");
const { getServerVersionCheckTarget } = marketplace._test;

const instances = {
  paper: { id: "paper", serverSoftware: "Paper", minecraftVersion: "1.21.4", paperBuild: "220" },
  vanilla: { id: "vanilla", serverSoftware: "Vanilla", minecraftVersion: "1.21.3" },
  fivem: { id: "fivem", templateId: "fivem", serverVersion: "12913-8bd84d0be4a3f2b4c1e3b06c1b8d1e2d8a4c90f0" },
  fivemWindows: { id: "fivem-win", templateId: "fivem-windows", serverVersion: "12913-8bd84d0be4" },
  hytale: { id: "hytale", templateId: "hytale", serverVersion: "2026.10.1-abc" },
  forge: { id: "forge", serverSoftware: "Forge", minecraftVersion: "1.20.1", buildNumber: "1.20.1-47.2.0" },
  other: { id: "bot", type: "node-app", templateId: "discord-js" },
  steam: { id: "palworld", installerType: "steamcmd-native", steamAppId: 2394010, serverSoftware: "Palworld" },
};

function targetChecks() {
  assert.deepStrictEqual(getServerVersionCheckTarget(instances.paper), { kind: "paper", track: "paper:1.21.4", minecraftVersion: "1.21.4", installedVersion: "220" });
  assert.strictEqual(getServerVersionCheckTarget(instances.vanilla).kind, "minecraft-release");
  assert.deepStrictEqual({ kind: getServerVersionCheckTarget(instances.fivem).kind, track: getServerVersionCheckTarget(instances.fivem).track }, { kind: "fivem", track: "fivem-linux" });
  assert.strictEqual(getServerVersionCheckTarget(instances.fivemWindows).track, "fivem-windows");
  assert.strictEqual(getServerVersionCheckTarget(instances.hytale).kind, "hytale");
  assert.deepStrictEqual(getServerVersionCheckTarget(instances.forge), { kind: "forge", track: "forge:1.20.1", minecraftVersion: "1.20.1", installedVersion: "47.2.0" });
  assert.strictEqual(getServerVersionCheckTarget(instances.other), null, "An imported application has no publisher to ask.");
  const line = (record) => getServerVersionCheckTarget({ serverSoftware: "NeoForge", ...record }).line;
  assert.deepStrictEqual([line({ buildNumber: "21.1.77", minecraftVersion: "1.21.1" }), line({ buildNumber: "26.1.2.130", minecraftVersion: "1.26.1" }), line({ minecraftVersion: "1.21" }), line({ minecraftVersion: "26.3" })], ["21.1.", "26.1.2.", "21.0.", "26.3.0."], "NeoForge stays on its Minecraft version.");
  assert.strictEqual(getServerVersionCheckTarget({ serverSoftware: "Vanilla", minecraftVersion: "26w12a" }), null, "A snapshot is never moved to a release.");
  const tshock = (serverVersion) => getServerVersionCheckTarget({ templateId: "terraria-tshock", serverVersion, version: "Terraria 1.0" }).installedVersion;
  assert.deepStrictEqual([tshock("1.0"), tshock("v6.2.1"), tshock("5.2.0")], [null, "v6.2.1", "5.2.0"], "The \"1.0\" older Agents recorded for TShock is not its version.");
  assert.strictEqual(getServerVersionCheckTarget(instances.steam), null, "SteamCMD servers use the Steam check instead.");
  assert.strictEqual(getServerVersionCheckTarget({ serverSoftware: "Paper", minecraftVersion: "1.21.4", paperBuild: "220; rm" }).installedVersion, null, "Malformed recorded versions are ignored.");
  assert.strictEqual(getServerVersionCheckTarget({ serverSoftware: "Paper", minecraftVersion: "../x", paperBuild: "220" }), null);
}

async function checkChecks() {
  let clockMs = Date.parse("2026-10-31T12:00:00Z");
  const lookups = [];
  let latest = { paper: "231", "minecraft-release": "1.21.4", fivem: "13050-aaaaaaaa", hytale: "2026.10.1-abc" };
  let failNext = false;
  marketplace._test.resetServerVersionChecks();
  marketplace._test.setServerVersionCheckClock(() => clockMs);
  marketplace._test.setServerVersionLatestResolver(async (target) => {
    lookups.push(target.track);
    if (failNext) {
      failNext = false;
      throw Object.assign(new Error("offline"), { code: "DOWNLOAD_RESOLVE_FAILED" });
    }
    return latest[target.kind];
  });

  let result = await marketplace.checkServerVersionUpdate(instances.paper);
  assert.deepStrictEqual({ available: result.updateAvailable, installed: result.installedVersion, latest: result.latestVersion }, { available: true, installed: "220", latest: "231" });
  assert.match(result.note, /Paper build 231 is available for Minecraft 1\.21\.4/);

  result = await marketplace.checkServerVersionUpdate(instances.vanilla);
  assert.strictEqual(result.updateAvailable, true);
  assert.match(result.note, /upgrades the world, so back up first/, "A Minecraft release update warns about world upgrades.");

  latest["minecraft-release"] = "1.21.2";
  marketplace._test.resetServerVersionChecks();
  result = await marketplace.checkServerVersionUpdate(instances.vanilla);
  assert.strictEqual(result.updateAvailable, false, "Minecraft is never moved back: an older version cannot open the world.");

  result = await marketplace.checkServerVersionUpdate(instances.fivem);
  assert.strictEqual(result.updateAvailable, true, "A higher FXServer artifact number is an update.");
  latest.fivem = "12000-bbbbbbbb";
  marketplace._test.resetServerVersionChecks();
  result = await marketplace.checkServerVersionUpdate(instances.fivem);
  assert.strictEqual(result.updateAvailable, false, "An older listed artifact is not an update.");

  result = await marketplace.checkServerVersionUpdate(instances.hytale);
  assert.strictEqual(result.updateAvailable, false);
  assert.strictEqual(result.link, null);

  // The FiveM step reset the cache, so prime the Paper track again first.
  await marketplace.checkServerVersionUpdate(instances.paper);
  const before = lookups.length;
  await marketplace.checkServerVersionUpdate(instances.paper);
  await marketplace.checkServerVersionUpdate(instances.paper, { refresh: true });
  assert.strictEqual(lookups.length, before, "Cached within the TTL, and a forced refresh within the floor does not re-query.");
  clockMs += 3 * 60 * 1000;
  failNext = true;
  result = await marketplace.checkServerVersionUpdate(instances.paper, { refresh: true });
  assert.strictEqual(lookups.length, before + 1);
  assert.deepStrictEqual({ error: result.error, latest: result.latestVersion }, { error: "DOWNLOAD_RESOLVE_FAILED", latest: "231" }, "A failed lookup keeps the last known version.");

  result = await marketplace.checkServerVersionUpdate({ ...instances.paper, type: "systemd-service" });
  assert.deepStrictEqual([result.supported, result.updateAvailable, result.checkOnly], [true, true, true], "A server run by a system service is watched, not updated.");

  const unsupported = await marketplace.checkServerVersionUpdate(instances.other);
  assert.deepStrictEqual(unsupported, { supported: false, updateAvailable: null });
  marketplace._test.setServerVersionLatestResolver(null);
  marketplace._test.setServerVersionCheckClock(null);
}

function rendererChecks() {
  const source = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  const extract = (name) => {
    const start = source.indexOf(`function ${name}(`);
    const open = source.indexOf("{", source.indexOf(")", start));
    let depth = 0;
    for (let index = open; index < source.length; index += 1) {
      if (source[index] === "{") depth += 1;
      if (source[index] === "}" && --depth === 0) return source.slice(start, index + 1);
    }
    throw new Error(name);
  };
  const context = {};
  vm.createContext(context);
  const shown = vm.runInNewContext(`${extract("dropMisreadVersion")}\ndropMisreadVersion`);
  const old = shown({ id: "t", templateId: "terraria-tshock", version: "Terraria 1.0", serverVersion: "1.0", templateVersion: "1.0", versionInfo: { displayVersion: "1.0", game: "terraria" } });
  assert.deepStrictEqual([old.version, old.serverVersion, old.templateVersion, old.versionInfo.displayVersion, old.versionInfo.game], [null, null, "1.0", null, "terraria"], "The card doesn't show it either.");
  assert.strictEqual(shown({ templateId: "terraria-tshock", serverVersion: "v6.2.1" }).serverVersion, "v6.2.1");
  assert.strictEqual(shown({ templateId: "other", serverVersion: "1.0" }).serverVersion, "1.0", "A real 1.0 of something else stays.");
  vm.runInContext(`${extract("isSteamCmdUpdateInstance")}\n${extract("isServerVersionCheckable")}\nthis.checkable = isServerVersionCheckable;`, context);
  for (const [name, expected] of [["paper", true], ["vanilla", true], ["fivem", true], ["hytale", true], ["forge", true], ["other", false], ["steam", false]]) {
    assert.strictEqual(context.checkable(instances[name]), expected, `Renderer asks for ${name}: ${expected}`);
  }
  // Normalised so the check holds on CRLF (Windows autocrlf) checkouts too.
  const ipc = fs.readFileSync(path.join(__dirname, "..", "src", "ipc", "instancesIpc.js"), "utf8").replace(/\r\n/g, "\n");
  assert(ipc.includes('"instances:checkServerUpdate"') && ipc.includes('requirePermission("instance:read", payload.instanceId);\n    const status = await getInstanceStatus'), "The check is instance:read and reads the instance from its node.");
  assert(source.includes('"Stop the server"}, then use Update Server Files.'), "The badge says how to update.");
  assert(source.includes("check?.supported === true && check.checkOnly !== true"), "A server run by a system service is only watched.");
}

async function main() {
  targetChecks();
  await checkChecks();
  rendererChecks();
  console.log("Server version checks smoke passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
