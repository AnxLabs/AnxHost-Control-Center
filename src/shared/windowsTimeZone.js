"use strict";

// Electron's time zone data doesn't know every Windows time zone. For an
// unknown one ("Alberta Standard Time", UTC-6 all year since 2026) it uses the
// zone's base offset, so every time was an hour off and daily restarts ran an
// hour late. Windows itself knows the offset in force; use that.
// Must run before the first window opens: an open window keeps its zone.

const { execFileSync } = require("child_process");

const ZONE_KEY = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\TimeZoneInformation";

function readActiveBias() {
  const reg = `${process.env.SystemRoot || "C:\\Windows"}\\System32\\reg.exe`;
  return execFileSync(reg, ["query", ZONE_KEY, "/v", "ActiveTimeBias"], { encoding: "utf8", timeout: 5000, windowsHide: true });
}

// Minutes to add to local time to get UTC, as Date#getTimezoneOffset counts them.
function parseActiveBias(output) {
  const match = String(output || "").match(/ActiveTimeBias\s+REG_DWORD\s+0x([0-9a-f]{1,8})\b/i);
  if (!match) return null;
  const minutes = Number.parseInt(match[1], 16) | 0;
  return Math.abs(minutes) <= 14 * 60 ? minutes : null;
}

function formatOffsetZone(bias) {
  const size = Math.abs(bias);
  return `GMT${bias > 0 ? "-" : "+"}${String(Math.floor(size / 60)).padStart(2, "0")}:${String(size % 60).padStart(2, "0")}`;
}

// Returns the zone it set, or null when nothing had to change.
function applyWindowsTimeZone({ platform = process.platform, env = process.env, zone = Intl.DateTimeFormat().resolvedOptions().timeZone, offset = new Date().getTimezoneOffset(), read = readActiveBias } = {}) {
  if (platform !== "win32" || zone || env.TZ) return null;
  let bias = null;
  try {
    bias = parseActiveBias(read());
  } catch {
    return null;
  }
  if (bias === null || bias === offset) return null;
  const name = formatOffsetZone(bias);
  env.TZ = name;
  // Game servers and tools started later must not inherit it: Windows programs
  // read TZ in another format and would fall back to UTC. Node applies the zone
  // when "TZ" is written; removing it under another spelling (Windows ignores
  // the case) clears the variable without undoing that.
  delete env.tz;
  return name;
}

module.exports = { applyWindowsTimeZone, formatOffsetZone, parseActiveBias };
