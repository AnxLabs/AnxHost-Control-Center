# Build 219 to Build 220: update acceptance

For ANXH-BL-8. It has two parts. Part 1 runs on any development PC and was run
before RC1. Part 2 needs the signed RC1 and the owner's `confirmed`.

## Part 1: the Agents, on disposable data (done)

`npm run upgrade-from-219:acceptance` takes the Build 219 Agent from its release
tag, runs it in a temporary folder with disposable servers, stops it through
Build 219's own `install-agent-task.ps1` functions (what Setup calls) and starts
Build 220's Agent on the same folders.

| Check | Result (2026-12-11) |
| --- | --- |
| V1 the running servers and the Helper are visible before the update | passed |
| V2 each server saves what was only in memory, then the Helper ends with code 0 | passed |
| V3 a program AnxHost doesn't manage keeps running | passed |
| V4 the same servers, files and backups are there under Build 220 | passed |
| V5 a server that starts with the computer resumes; another one stays stopped | passed |
| V6 a server that ignores the stop command is not shown as a confirmed save | passed |
| V7 Build 220 reports a failed save and a timed-out save, with the reason in the Console | passed |
| V8 an update that is cut off leaves a working Build 219 Helper | passed |

What this part can't show: the servers are stand-ins that behave like a
Minecraft server's console, and Setup, the startup task and Windows' approval
prompt are not involved.

**Found here:** the Build 219 Agent counts a server it had to close as stopped,
so it reports "failed=0". That can't be corrected from Build 220, because the
installed Agent does the stopping. Build 220's Agent marks its own record
(`countsUnsaved`), and Setup says "The old build can't confirm the save" when
the mark is missing. Updates from Build 220 on report the real number.

## Part 2: the signed installers, in Windows Sandbox (after RC1)

Windows Sandbox is thrown away when it is closed, so no real server, startup
task or setting is touched. It blocks unsigned programs, so this needs the
signed RC1.

Prepare:

1. Map a folder with the published Build 219 Setup and the RC1 Setup into the
   Sandbox, read-only.
2. Install Build 219 with the Helper. Add a **Paper** server on This PC, start
   it, and turn on "Start with the computer".
3. In its Console, give it known data that only a real save writes to disk:
   `scoreboard objectives add known219 dummy`, then
   `scoreboard players set marker known219 219`.
4. Start another program that is not a server (Notepad).

| Step | Expect |
| --- | --- |
| P1 open RC1's Setup while the server runs | It says AnxHost is running and that servers are asked to save and stop |
| P2 update | The list ends with "Stopped the Helper and 1 server, after asking it to save. The old build can't confirm the save" |
| P3 after the update | `scoreboard players get marker known219` answers 219; the server started again by itself |
| P4 the Helper | Agent Control shows Build 220 and "Running"; Notepad is still open |
| P5 Windows' approval prompt (ANXH-BL-4) | The prompt appears; no empty black window does |
| P6 update again with the prompt refused | Setup says the Helper was not started; the app offers **Restore AnxHost Helper**, and it works |
| P7 end the startup task in Task Scheduler, then open the app | Computers says "The AnxHost Helper on this PC isn't running", and Agent Control starts it |
| P8 repair with RC1, with the server's java.exe paused in Resource Monitor (Suspend Process), so it can't answer | Setup says 1 server did not stop normally and may not have saved; its Console says why |

ANXH-BL-8 is done when P1 to P8 pass. Until then it stays open.

### Result on RC1 (2026-12-12, two fresh Sandboxes)

The server was a small Java stand-in, not Paper: Paper only starts once someone accepts
Mojang's licence, which is the owner's to accept. It was created as a Paper server through the
Agent's API, keeps its world in memory and writes it only on `stop`, so a server that is ended
instead of stopped loses its data. Two ran: one set to start automatically, one not.

| Step | Result |
| --- | --- |
| P1 | Pass |
| P2 | Pass: both worlds saved (61 of 61) about a second after the stop |
| P3 | Pass: the automatic one was back with its world, the other stayed stopped. No data file was lost; only the servers' state, the Helper's record and caches changed. The computer kept its identity |
| P4 | Pass for the Agent (`2.1-build220`, running) and an unrelated Java program, read from the Agent and Windows. Not read in Agent Control |
| P5 | Pass: the prompt appeared and no other window did (checked about every quarter second) |
| P6 | Setup passes: refused, and the prompt broken off. The code behind Restore works with the task stopped (no approval needed) and with the task removed. **Not clicked in the app:** that needs a signed-in owner |
| P7 | **Not run:** needs a signed-in owner |
| P8 | Pass: one server's save failed and one took longer than its limit. Setup said 2 servers did not stop normally, and each Console said why. A repair with healthy servers showed no warning |

All 625 program files were validly signed, and Smart App Control (on) blocked nothing.
One click on Repair had no effect, once; 12 more tries all worked. Not explained.

Found, and fixed after RC1:

- Setup's last screen said servers were "as you left them" while the ones it had stopped were
  down. It now says they were stopped, and which ones the user has to start.
- Setup read the installer's progress as UTF-8, but NSIS writes it in Windows' ANSI code page.
  An accent in the user's folder name would have hidden all progress and the Helper's result.
