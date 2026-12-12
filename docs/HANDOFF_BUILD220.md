# Build 220 handoff: Operation Fleet

Development record for **AnxHost Control Center v2.1 Build 220**. The plan is in
`PLANS.md`. This file holds what was found, what changed, how it was checked and
what is still open. Newest section last.

| Field | Value |
| --- | --- |
| Branch | `claude/anxhost-build-220-recovery-b9fcef` |
| Baseline | `056f5a57` (published `v2.0-build219`, RC9 `f992e530`) |
| Gate | Stops at the signed RC1 approval gate. Nothing is pushed, built or deployed without the owner's approval. |

## 220-0 Context recovery (2026-12-11)

The references in the brief were checked against the repository; the table is in
`PLANS.md` section 1. No Build 220 work existed on any branch or worktree.

Read-only evidence collected before any change:

- **Health flapping (ANXH-BL-2).** The owner's real `desktop.log` was replayed
  through the Build 219 grouping code for the RC9 acceptance window
  (2026-12-10 05:30 to 07:12 UTC). The Diagnostics category read "Degraded" the
  whole time, with 4 to 19 issues, all from this PC's own log: renderer console
  lines, window events, and failures of *other* computers. Anxlab was healthy.
- **Docker details (ANXH-BL-3).** `docker ps` has no restart policy field, and
  reports health only for a container with a health check.
- **Blueprint wizard (ANXH-BL-5).** The dialog focuses its first control, the
  first computer, whichever one is chosen; Space or an arrow key then changes
  the choice. (First noted here: a late plan for computer A could be approved
  for computer B. Checked again: Build 219's review offers only Cancel while it
  is checking, so no user could reach that. The plan request still had no
  identity, and the main process never checked what had been reviewed.)
- **Setup's "saved and stopped" (ANXH-BL-8).** A server that ignores its stop
  command is force-ended, and is still counted as stopped, not as forced.

## 220-A Backlog stabilization (2026-12-11)

| Item | Cause | Fix | Check (fails on Build 219 unless noted) |
| --- | --- | --- | --- |
| ANXH-BL-1 | The Pages deploy guard asked the GitHub API without a token. | It sends the workflow's own token on that step only, and still fails closed. | `website-deploy-guard:smoke` W1-W5 |
| ANXH-BL-2 | App-wide log entries were counted as each computer's problem, and one slow sample changed the state. | Only evidence about that computer counts. Measurements need 3 samples over 10 s; a problem is announced once. | `node-health-stability:smoke` A1-A9, B1-B6 |
| ANXH-BL-3 | Docker's inspect values were not read, and the Agent client dropped them. | The details show the real values, or say "not set", "unsupported" or "not reported". | `docker-snapshot-counts:smoke` C7-C10 |
| ANXH-BL-5 | The dialog focused the first computer, and nothing tied an approval to a review. | Focus starts on the chosen computer, late replies are dropped, and a deployment that isn't the reviewed one is refused. | `blueprints-ui-qa` B15 |
| ANXH-BL-4 | The elevated Helper script was started with a normal window. | It starts hidden. Windows' own approval prompt still appears. | `anxhost-setup-contract:smoke` S12. **Not seen with a real approval prompt yet.** |
| ANXH-BL-6 | Finished downloads were stored across restarts with no way to remove them, and the page never dropped one. An install AnxHost was closed during read "running" for ever. | **Clear finished**; an interrupted install reads as failed. | `anxhost-add-server-ui-qa` AS2 |
| ANXH-BL-7 | Every step had one label, some in the past tense. | Each step is worded for to do, running and done. | `anxhost-setup-layout-ui-qa` "step wording" |
| ANXH-BL-8 (part) | A server that ignored its stop command and was ended by force counted as stopped, so Setup said it had been asked to save and nothing more. | Force-closed servers are reported apart, in Setup's list, on its last screen and in the server's Console. | `agent-graceful-stop:smoke` G7, `instance-shutdown:smoke` |

BL-8 itself stays open: it asks for a real update with a running server (220-G).
The stop is done by the Agent that is already installed, so an update **from**
219 still gets 219's count, which calls a force-closed server "stopped".

## 220-B to 220-F Fleet, Blueprints and recovery advice (2026-12-11)

| Part | Commit | What it does | Checks |
| --- | --- | --- | --- |
| 220-B Fleet Health | `89ab4920` | One health view for all computers, from the one fleet snapshot. Unknown, unreported and last-known values are marked. | `fleet-health:smoke`, `build220-ui-qa` H1-H5 |
| 220-F Fleet updates | `99e81f2b` | Says which Agents are ready to update and why others wait; updates one at a time. | `agent-update-manager:smoke`, `update-experience:smoke`, `build220-ui-qa` U1-U2 |
| 220-C/D Blueprints | `92dd24f7` | Deploys to several chosen computers in order, and compares a deployment with its Blueprint. Changes need approval. | `blueprint-fleet:smoke`, `build220-ui-qa` P1-P4 |
| 220-E Recovery advice | `78879368` | "What can I do?" under each problem: confirmed and possible causes apart, with evidence, steps and buttons the app already had. | `recovery-advisor:smoke`, `build220-ui-qa` R1-R3 |

No real server, container or Agent on Anxlab or the VPS was changed. Fleet
actions were run against stand-in Agents only.

## 220-G Update acceptance (2026-12-11)

`docs/anxhost/UPGRADE_ACCEPTANCE_220.md`. Part 1 (the real Build 219 Agent on
disposable data) passed V1 to V8. Part 2 (the signed installers in Windows
Sandbox) waits for RC1, because Sandbox blocks unsigned programs. ANXH-BL-8
stays open until part 2 passes.

Two more defects were found and fixed on the way:

- A server that ended with an error after its stop command, for example because
  its save failed, counted as stopped normally.
- An update from Build 219 repeated 219's wrong count. Setup now says that the
  old build can't confirm the save.

Read-only check of the owner's computers on 2026-12-11:

| Computer | Found |
| --- | --- |
| Anxlab | Debian 13, Agent 2.0-build218 active since 2026-11-29, no restarts, disk 80% used |
| VPS | Debian 13, Agent 2.0-build218 active since 2026-11-29, no restarts, a system restart is pending. The desktop shows it as offline because its tunnel is started by hand |
| Node 01 | Not registered in AnxHost, no SSH alias, and not visible on the private network. Nothing to inspect |
| SAUS | No SAUS service on either computer |
