"use strict";
// Starts the Local Agent again after a crash (Windows, `--agent` task only).
//
// Task Scheduler's "restart on failure" covers a task that could not start, not
// a program that dies later, so a crashed Agent stayed away until the next
// sign-in. The Agent starts this small process (plain Node, no Electron) and
// ends it itself before every normal exit. If the Agent is gone and this is
// still here, nobody asked it to stop: the startup task is run again.
//
// An Agent ended on purpose in another way is not started again either:
// Windows reports a task that was ended (TASK_ENDED), `taskkill /T` takes this
// process along, and windows/install-agent-task.ps1 looks for this file name.

const { execFile, spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const { AGENT_PROCESS_RECORD } = require("./shared/agentStopRequest");
const { StructuredLogger } = require("./shared/structuredLogger");
const { WINDOWS_AGENT_TASK_NAME } = require("./shared/windowsAgentScheduledTask");

const RESTARTS_FILE = "agent-restarts.json";
const MAX_RESTARTS = 5;
const RESTART_WINDOW_MS = 10 * 60 * 1000;
// Task Scheduler needs a moment to see that the Agent ended (IgnoreNew).
const RESTART_DELAY_MS = 3000;
const START_CHECK_MS = 20000;
const START_ATTEMPTS = 3;
// A task query took 10 s while this PC compiled a game.
const SCHTASKS_TIMEOUT_MS = 120000;
// 0x41306, "the last run of the task was terminated by the user".
const TASK_ENDED = "267014";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readJson(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "")); } catch { return null; }
}

// Records this restart. False when the Agent keeps crashing.
function mayRestart(configDir, now = Date.now()) {
  const filePath = path.join(configDir, RESTARTS_FILE);
  const saved = readJson(filePath);
  const recent = (Array.isArray(saved) ? saved : []).filter((time) => Number.isFinite(time) && time <= now && now - time < RESTART_WINDOW_MS);
  if (recent.length >= MAX_RESTARTS) return false;
  try { fs.writeFileSync(filePath, JSON.stringify([...recent, now])); } catch { return false; }
  return true;
}

// `schtasks /Query /V /FO CSV /NH`: the column order is the same in every
// Windows language. 6 is the last result, 8 the program and its arguments.
function parseTaskRow(csv = "") {
  const line = String(csv).split(/\r?\n/).find((entry) => entry.startsWith('"')) || "";
  const cells = [...line.matchAll(/"((?:[^"]|"")*)"/g)].map((match) => match[1].replace(/""/g, '"'));
  return { lastResult: cells[6] ?? null, command: cells[8] || "" };
}

// The Agent's own log (agent/src/services/diagnosticsLogger.js). The desktop's
// diagnosticsService needs Electron, which a plain Node process doesn't have.
function writeAgentLog(configDir, severity, message, details) {
  const directory = process.env.ANXOS_LOG_DIR || path.join(path.dirname(configDir), "logs");
  new StructuredLogger({ directory, source: "agent", processName: "guardian" }).write(severity, "unexpected-stop", message, details);
}

const schtasks = (args) => new Promise((resolve) => {
  execFile("schtasks.exe", args, { windowsHide: true, timeout: SCHTASKS_TIMEOUT_MS }, (error, stdout) => resolve({ ok: !error, stdout: String(stdout || "") }));
});

async function restartAgent({ configDir, agentPid, taskName = WINDOWS_AGENT_TASK_NAME, executable = process.execPath, run = schtasks, wait = sleep }) {
  const log = (...entry) => writeAgentLog(configDir, ...entry);
  await wait(RESTART_DELAY_MS);
  const readRecord = () => readJson(path.join(configDir, AGENT_PROCESS_RECORD));
  const isBack = () => {
    const record = readRecord();
    return Boolean(record) && Number(record.pid) !== agentPid;
  };
  if (isBack()) return "already-running";
  if (readRecord()?.stopped === true) return "stopped-on-purpose";
  // A second installation or a test run must not start the installed app's task.
  const task = parseTaskRow((await run(["/Query", "/TN", taskName, "/V", "/FO", "CSV", "/NH"])).stdout);
  if (!task.command.replace(/"/g, "").toLowerCase().startsWith(executable.toLowerCase())) return "other-task";
  if (task.lastResult === TASK_ENDED) return "stopped-on-purpose";
  if (!mayRestart(configDir)) {
    log("error", "The Agent keeps stopping unexpectedly. It is not started again automatically.", { lastResult: task.lastResult, restarts: MAX_RESTARTS });
    return "gave-up";
  }
  log("error", "The Agent stopped unexpectedly and is started again.", { agentPid, lastResult: task.lastResult });
  for (let attempt = 1; attempt <= START_ATTEMPTS; attempt += 1) {
    await run(["/Run", "/TN", taskName]);
    await wait(START_CHECK_MS);
    if (isBack()) return "restarted";
  }
  log("error", "The Agent could not be started again.", { attempts: START_ATTEMPTS });
  return "not-started";
}

// Agent side.
function startGuardian({ env = process.env, taskName = WINDOWS_AGENT_TASK_NAME } = {}) {
  const child = spawn(process.execPath, [__filename, String(process.pid), taskName], {
    env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
    // Its input closes when the Agent is gone, however it ended.
    stdio: ["pipe", "ignore", "ignore"],
    windowsHide: true,
    // Windows ends a child that is not detached together with its parent.
    detached: true,
  });
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  child.unref();
  child.stdin.unref?.();
  process.on("exit", (code) => { if (code === 0) child.kill(); });
  return child;
}

function main() {
  const configDir = process.env.ANXHUB_CONFIG_DIR;
  const agentPid = Number(process.argv[2]);
  if (!configDir || !Number.isInteger(agentPid)) return;
  process.stdin.on("error", () => {});
  process.stdin.once("close", () => restartAgent({ configDir, agentPid, taskName: process.argv[3] }).finally(() => process.exit(0)));
  process.stdin.resume();
}

if (require.main === module) main();

module.exports = { MAX_RESTARTS, RESTART_WINDOW_MS, mayRestart, parseTaskRow, restartAgent, startGuardian };
