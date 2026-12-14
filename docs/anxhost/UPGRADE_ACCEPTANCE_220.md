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
One click on Repair had no effect, once; 12 more tries all worked. Explained on RC2, below.

Found, and fixed after RC1:

- Setup's last screen said servers were "as you left them" while the ones it had stopped were
  down. It now says they were stopped, and which ones the user has to start.
- Setup read the installer's progress as UTF-8, but NSIS writes it in Windows' ANSI code page.
  An accent in the user's folder name would have hidden all progress and the Helper's result.

### Result on RC2 (2026-12-12, one fresh Sandbox, user folder `C:\Users\José`)

Smart App Control on, approval prompt on. The same stand-in servers as for RC1: one set to
start automatically, one not. The Sandbox's own user was given the accented folder; it has no
other account that can sign in.

| Case | Result |
| --- | --- |
| Update 219 to RC2 with both servers running | Pass: both worlds saved (65 of 65). The automatic one came back with its world, the other stayed stopped |
| Progress from a folder with an accent | Pass: every step, the copied size and the percentage showed, and the Helper's result arrived |
| Setup's last screen | Pass: says 2 servers were stopped, that the old build can't confirm the save, and which ones to start |
| Approval refused (timed out), twice | Pass: "Administrator approval was not given", and the server Setup stopped stays down until the Helper runs |
| Approval prompt broken off | Pass: "could not be confirmed started", with the same sentence |
| Repairs from Build 220 with a healthy server | Pass: no save warning; the server came back each time with its world |
| Data | Pass: none of 28 files missing after one update and seven repairs. After the update only server state, the Helper's record and a cache had changed |
| Program files | 625 of 625 validly signed; Code Integrity blocked nothing |

**The ignored click on Repair** came back (6 times, always the test tool's first contact with the
window). Setup's page was ready and had focus, but never received the click. A real mouse click
was never ignored: 18 of 18 worked, from 1 second after the window opened. Every case with a screenshot had
Windows' firewall question for the server's Java on top of Setup; without it the tool's click worked 6 of
6 times too. So this is the test tool, not something a user with a mouse meets. Why the tool's
click is dropped was not proven.

Still open, as for RC1: P6's button in the app and P7 need a signed-in owner.

### Result on RC2, on the owner's PC (2026-12-12)

The owner replied `confirmed`, approved the Windows prompt and was already signed in. No server
was running on this PC. The app's and the Agent's data were copied first (723 files, all matching).

| Case | Result |
| --- | --- |
| Update 219 to RC2 | Pass: every step and percentage showed. Last screen: "Build 220 · Helper running" |
| Data | Pass: no file missing. Only the Agent's process record changed. Same device ID and credential |
| Program files | 625 of 625 validly signed |
| P6 Restore AnxHost Helper | The button works: the Helper ran again, with no approval needed. **But the offer was easy to miss** (issue 1 below). The failed Setup was simulated: the task was stopped and Setup's marker written by hand |
| P7 Helper stopped | Agent Control said so, and Start Agent worked. **Computers showed nothing:** its notice needs this PC's Agent in the computer list, and the owner's list doesn't have it. Adding it would have changed the owner's settings, so only `recovery-advisor-smoke` covers the notice |

The app's pages were then used one by one (read-only for Anxlab and the VPS). Found, and fixed
after RC2:

1. The Restore AnxHost Helper offer was only in Activity, below 17 older pinned alerts, and still
   offered the restore after the Helper ran. It is now on Home under "Needs attention", and it goes away.
2. Activity said the VPS was "back online" today, while it was offline. Saved events that had expired
   or been cleared came back at the next launch with the launch's time.
3. Fleet health's "Recent jobs: 100 succeeded of 278" read as 178 failures. Only the newest 100 are read.
4. Settings > About showed the development-only Routing Diagnostics panel to the owner.
5. The Blueprints page still said "on one computer".
6. The Routes dialog's title and description were squeezed side by side (Share had the same layout).

`acceptance-fixes-ui-qa` A15 and A23 to A25 fail on RC2's code for issues 1, 2, 4 and 6. Issues 3
(A25) and 5 are wording.

### Result on RC3, on the owner's PC (2026-12-12)

The owner replied `confirmed` and the Windows prompt was approved at the PC. No server was running on
this PC. The data was copied first (722 files, all matching).

| Case | Result |
| --- | --- |
| RC2 to RC3 | Pass: Setup offers Repair, because both are Build 220. Every step and percentage showed. Last screen: "Build 220 · Helper running" |
| Data | Pass: no file missing. Only the Agent's process record changed. Same device ID |
| Program files | 625 of 625 validly signed; the app shows commit `5144d28` |
| Issue 1, Restore AnxHost Helper | Pass: on Home under "Needs attention". The button started the Helper, and the offer was gone from Home afterwards. The failed Setup was simulated as for RC2 |
| Issue 2, events that came back as new | Pass: own dates kept, also after another launch |
| Issues 3 to 6 | Pass: "newest 100 of 278"; no Routing Diagnostics panel; "one computer or several"; the Routes and Share titles are above their text |

Every page was opened again, plus Task details, Maintenance, Settings > Updates, Anx Workspace and the
Blueprint editor (read-only for Anxlab and the VPS). Found, and fixed after RC3:

1. Activity repeated words: "Hytale Dedicated Server Dedicated Server Dedicated Server ... is signed in".
   Cleaning a text replaced a game's ID by its name, also inside that name, each time it was saved or
   read. Nine games' names contain their own ID and grew like this. Saved text is repaired.
2. "Anxlab health degraded" stayed critical, pinned and impossible to clear long after Anxlab was healthy.
   Nothing ended the alert. It now ends after a minute without a problem, also one from an earlier launch.
3. Computers said "No alerts for this computer" for Anxlab, while Activity had one about its backups.
4. Task details called one task "Agent updateAllAgents".

While fixing 1 and 2: alerts saved "internal reference" instead of a computer's ID, so two computers'
alerts could be merged into one. IDs are now kept.

`shell-fixes-smoke` S13, `node-health-stability-smoke` A10 and B7, and `acceptance-fixes-ui-qa` A26 and
A27 fail on RC3's code for issues 1 to 3. Issue 4 is wording.

### Result on RC4, on the owner's PC (2026-12-13)

The owner replied `confirmed`. No server was running on this PC. The data was copied first (722 files, all
matching), and also the app's saved Activity history.

| Case | Result |
| --- | --- |
| RC3 to RC4 | Pass: Setup offers Repair, because both are Build 220. Last screen: "Build 220 · Helper running" |
| Data | Pass: no file missing. Only the Agent's process record changed. Same device ID, still signed in |
| Program files | 625 of 625 validly signed; the app shows commit `011e380` |
| Issue 1, repeated words | Pass: the saved Hytale line is repaired. It still says "your Hytale Dedicated Server account", which the older build wrote; new lines say "your Hytale account" |
| Issue 2, alerts that never ended | **In part:** all twelve "Anxlab health degraded" alerts ended and can be cleared, but only after Computers had been opened. With Activity open they stayed for over two minutes |
| Issue 3, "No alerts" on Computers | Pass: Anxlab's backup alert is listed |
| Issue 4, raw task name | **In part:** "Update all Agents" has a name, but eight other actions did not, among them the Verify Access button ("Agent verifyRemoteControl"). Titles saved earlier kept the raw name |

Every page was opened again (read-only for Anxlab and the VPS), also Task details, Maintenance, Settings >
Updates and About, Anx Workspace, the Blueprint editor and the Share dialog. The Routes dialog was not opened
again; its code did not change. No other issue was found.

Fixed after RC4: Activity checks a computer's health itself while it is open. Every Agent button has a task
name, and saved titles are repaired. `shell-fixes-smoke` S14 and `acceptance-fixes-ui-qa` A28 fail on RC4's
code.

### Result on RC5, on the owner's PC (2026-12-13)

The owner replied `confirmed`. No server was running on this PC. The data was copied first (729 files, all
matching).

| Case | Result |
| --- | --- |
| RC4 to RC5 | Pass: Repair. Last screen: "Build 220 · Helper running" |
| Data | Pass: no file missing. Before the app was opened only the Agent's process record had changed. Still signed in |
| Program files | 626 of 626 executables and PowerShell scripts validly signed. The app's own files match commit `99802c9f`, apart from line endings, `package.json` (rewritten by the packager) and the build stamp |
| Agent and Helper | Agent 2.1-build220 answers; the Helper's task is running, with no time limit and 3 restarts |
| Task names | Pass: saved titles are repaired ("Update all Agents", "Verify Agent access") |
| Old health alerts | Pass on the installed package in an isolated profile (A28). On the owner's data RC4 had already ended them all; they stayed ended, and the VPS's real outage stayed open |

Opened again: Home, My Servers, Computers, Agent & connection, Network, Backups, Blueprints, Activity, Task details,
Settings and About. The only errors in the app's log were for the VPS, which is offline. The other pages and dialogs
were not opened again; only `app.js` changed since RC4.
