#!/usr/bin/env node
"use strict";

// A Windows time zone that Electron's data doesn't know must still give the
// time Windows shows, and game servers must not inherit the correction.
const assert = require("assert");
const { execFileSync } = require("child_process");
const path = require("path");
const { applyWindowsTimeZone, parseActiveBias } = require("../src/shared/windowsTimeZone");

const answer = (hex) => `\r\nHKEY_LOCAL_MACHINE\\SYSTEM\r\n    ActiveTimeBias    REG_DWORD    0x${hex}\r\n`;
const apply = (options) => {
  const written = [];
  const env = new Proxy({ ...options.env }, { set: (target, key, value) => { written.push(value); target[key] = value; return true; } });
  return { zone: applyWindowsTimeZone({ platform: "win32", zone: undefined, offset: 420, ...options, env }), written };
};

assert.deepStrictEqual(["168", "ffffff88", "0", "ffffffff00", "5000"].map((hex) => parseActiveBias(answer(hex))), [360, -120, 0, null, null]);
assert.strictEqual(parseActiveBias("ERROR: access denied"), null);

assert.deepStrictEqual(apply({ read: () => answer("168") }), { zone: "GMT-06:00", written: ["GMT-06:00"] }, "Alberta");
assert.strictEqual(apply({ read: () => answer("fffffeb6"), offset: -300 }).zone, "GMT+05:30", "half-hour zones");
const untouched = { zone: null, written: [] };
const never = () => { throw new Error("must not be read"); };
assert.deepStrictEqual(apply({ read: () => answer("1a4") }), untouched, "already right");
assert.deepStrictEqual(apply({ read: never, zone: "America/Toronto" }), untouched, "a known zone is left alone");
assert.deepStrictEqual(apply({ read: never, platform: "linux" }), untouched);
assert.deepStrictEqual(apply({ read: never, env: { TZ: "UTC" } }), untouched, "the owner's own TZ wins");
assert.deepStrictEqual(apply({ read: () => { throw new Error("no reg.exe"); } }), untouched, "a failure changes nothing");

if (process.platform === "win32") {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toUpperCase() === "TZ") delete env[key];
  const module = JSON.stringify(path.resolve(__dirname, "../src/shared/windowsTimeZone"));
  const output = execFileSync(process.execPath, ["-e", `
    const { applyWindowsTimeZone } = require(${module});
    const zone = applyWindowsTimeZone({ zone: undefined, offset: NaN, read: () => "ActiveTimeBias REG_DWORD 0xffffff79" });
    const child = require("child_process").execFileSync("cmd.exe", ["/d", "/c", "set TZ 2>nul & exit 0"]).toString();
    console.log(JSON.stringify({ zone, offset: new Date().getTimezoneOffset(), child: child.split(/\\r?\\n/).filter((line) => /^TZ=/i.test(line)) }));
  `], { env, encoding: "utf8" });
  assert.deepStrictEqual(JSON.parse(output), { zone: "GMT+02:15", offset: -135, child: [] }, "applied here, not inherited by what is started");
}

console.log("Windows time zone smoke passed.");
