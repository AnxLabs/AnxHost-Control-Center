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

## 220-H to 220-J Review, validation and RC preparation (2026-12-11)

- **GitHub:** `docs/anxhost/GITHUB_REVIEW_220.md`. Issue #54 can be closed as
  fixed in Build 216. Draft PR #48 should be closed, not merged: run on today's
  release list, it offers Private Alpha users Build 209. One small part is worth
  building again (never offer an `-rc` tag by default). Nothing was changed on
  GitHub.
- **Version:** `release.json` 2.1 / 220, package 2.1.0. Application id, install
  path, signing identity and data folders are unchanged (`frozen-identifiers:smoke`).
  The website still names the published Build 219 until 220 is promoted.
- **Security:** the new channels copy their fields one by one. A deployment or a
  change without the key of its review is refused. Applying a Blueprint change
  needs the install permission; every role that has it can also edit servers and
  backups, so it opens no new way in. No fleet or advice action runs a command,
  opens a port or changes a firewall.
- **Duplicate information:** the Fleet panel on Computers was replaced, not added
  to. Home lists only problems it has no item for. No new polling loop.

| Check | Result |
| --- | --- |
| `rc:validate` on `508a6c25` | 455 of 459. The four: new controls not in the capability inventory, two tests with version 2.0 written into them, and one that failed on Windows line endings (also on unchanged Build 219 code). Fixed in `43bcaa64`; those four pass. The full run was not repeated |
| `qa:release` on `43bcaa64` | 162 of 162, 24.5 minutes, every real-app suite included |
| `cargo test` (Setup) | 15 of 15 |
| `upgrade-from-219:acceptance` | 8 of 8 |
| `git diff --check` | clean |

### Not verified

- The real Setup from 219 to 220, Restore Helper after a simulated failure, and
  the approval prompt without a black window (ANXH-BL-4, ANXH-BL-8): need the
  signed RC1 in Windows Sandbox.
- Blueprints on several computers, drift and Agent updates on real computers:
  run against stand-in Agents only.
- The deploy guard in a real Pages deploy (ANXH-BL-1), and the real Docker
  details against a real daemon (ANXH-BL-3).
- Linux packages of this build: CI builds and checks them.

### Next

1. The owner approves pushing these commits to `dev` and building the signed RC1
   (existing workflow).
2. Verify RC1: CI, signature, checksums, package contents and sizes against
   Build 219's.
3. Sandbox acceptance, `docs/anxhost/UPGRADE_ACCEPTANCE_220.md` part 2.
4. Ask before installing RC1 on the owner's PC.

## RC1 (signed): run 48944361088, commit `dbb7090e`

The owner approved the push and RC1 on 2026-12-12. `dev` was fast-forwarded
`056f5a57..dbb7090e` (14 commits) and built by `windows-release.yml`
(workflow_dispatch; publish skipped, nothing released). All jobs green: static
validation, RC validation (459 of 459 on Linux), Windows (signed), Linux.

| Artifact | SHA-256 |
| --- | --- |
| `AnxOS-Control-Center-Setup-2.1-build220.exe` (441,718,552 bytes) | `bf9088db4fa68f0ba30f18b2314651c7ab0fe1b4843b02917933b4ca2ebefc95` |
| `AnxOS-Control-Center-2.1-build220-portable.exe` (439,966,448 bytes) | `becca79148270d7353b50e76bb3e51413a5c5e46a8f934c1cc2759ee31b5395d` |
| `AnxOS-Control-Center-2.1-build220.deb` | `e74a0ce7fcbd620e69ac0b90fc908993a33c20d0a7fbc9542a30d3ee94c31d9e` |
| `AnxOS-Control-Center-2.1-build220.AppImage` | `8701827933e114ec1f9ceca58d526a9ceaf0880e3a53bad664f4672c823f562a` |
| `AnxOS-Agent-2.1-build220.deb` | `2d2e9379f41ff681b0f26720673c6259cc42e8e3764bf2c4485465ca4573a632` |

- Setup and portable: Authenticode Valid, timestamped, `CN=Anjo ROSIMO, O=Anjo ROSIMO`,
  chain built with an online revocation check (EOC CA 03, PCA 2021, Root 2020).
- Sizes are within 110 KB of the published Build 219 files. `latest.yml` and
  `latest-linux.yml` match the files' SHA-512 and size; the Agent's `.sha256` matches.
- Agent package against 219's: only Build 220 source files, `control` and
  `agent-release.json` (`2.1-build220` from `dbb7090e`, clean tree) differ. Maintainer
  scripts are identical; no CR byte outside `node_modules`.
- CI's package check found 0 unresolved requires in the AppImage, the `.deb` and the
  Windows app. All 31 app files changed in Build 220 are in the `.deb` unchanged.
- Files: `artifacts/build220-rc1-run48944361088` in this worktree (ignored by Git).

**RC1 can't be the release.** Its Setup shows Windows file version 2.0.0.220, because
`build.rs` had 2.0.0 written in. Cosmetic; nothing reads it. It now follows
`release.json` (`anxhost-setup-contract:smoke` S14; a local build reads 2.1.0.220).
That needs an RC2. RC1 is otherwise complete, so part 2 of the update acceptance can
run on it first, in Windows Sandbox, and everything found goes into one RC2.

The owner replied `confirmed` for Windows Sandbox on 2026-12-12 (not for this PC). Part 2 ran
there: the update, refused-prompt and failed-save cases pass; P6's button and P7 still need a
signed-in owner. Results and the two further fixes: `docs/anxhost/UPGRADE_ACCEPTANCE_220.md`.
The installed app on this PC was not touched.

## RC2 (signed): run 48995717893, commit `71369e2d`

The owner approved the push and RC2 on 2026-12-12. `dev` was fast-forwarded
`dbb7090e..71369e2d` (2 commits) and built by `windows-release.yml` (publish skipped,
nothing released). All jobs green; RC validation 459 of 459 on Linux.

| Artifact | SHA-256 |
| --- | --- |
| `AnxOS-Control-Center-Setup-2.1-build220.exe` (441,721,176 bytes) | `2b2c2de8bf1cc158452770d65205b841c930d11ac31cd75b0d31a76516f87df3` |
| `AnxOS-Control-Center-2.1-build220-portable.exe` (439,966,960 bytes) | `1c3df1ceaaf011f90856798c0973dec5df212f6aecc5b6e206ed95b3fc1dac1a` |
| `AnxOS-Control-Center-2.1-build220.deb` | `1afa1177b88a81ea01abe1feb4b6c87841a2d18791425003452d7f08e1f91d59` |
| `AnxOS-Control-Center-2.1-build220.AppImage` | `5bd03e044221416a5bf3ca823a68112623a3491d320b9d9756fce3191002c0f1` |
| `AnxOS-Agent-2.1-build220.deb` | `1b487564a8903fc48d8c51140c77496a8a872fb4764fff7b5f5e9e0b808e3345` |

- Setup and portable: Authenticode Valid, timestamped, same signer and chain as RC1
  (online revocation check). `latest.yml`, `latest-linux.yml` and the Agent's `.sha256` match.
- Setup's Windows file version is 2.1.0.220 (RC1: 2.0.0.220), and it holds the new last
  screen, not the old one.
- Only Setup changed since RC1. In the Linux `.deb`, all 2,732 packed app files are identical except
  `release-build.json` (the build stamp); in the Agent package only `agent-release.json`
  differs. RC1's results for the app and Agent therefore still apply.
- CI's package check: 0 unresolved requires in the AppImage, the `.deb` and the Windows app.
- Files: `artifacts/build220-rc2-run48995717893` in this worktree (ignored by Git).

The owner replied `confirmed` for Windows Sandbox on 2026-12-12 (not for this PC). RC2 passed
there, from a user folder with an accent; nothing needs an RC3. Results:
`docs/anxhost/UPGRADE_ACCEPTANCE_220.md`. The installed app on this PC was not touched.

**Next gate:** the owner's separate `confirmed` to install RC2 over the app on this PC. There,
P6's button and P7 are tested with the owner signed in.

### RC2 on the owner's PC (2026-12-12)

The owner replied `confirmed`. RC2 replaced Build 219 with all data kept and is the installed app
now. The walkthrough of the app found six issues, so **RC2 is not for publication**. They are
fixed locally, with checks that fail on RC2's code. Details: `docs/anxhost/UPGRADE_ACCEPTANCE_220.md`.

- Backup from before the update: `C:\Users\anjor\AnxHost-backups\pre-build220-rc2-20261212-130448`.
- Anxlab and the VPS were only read. Their Agents are still on Build 218.
- Validation of the fixes: `rc:validate` 459 of 459. `qa:release` 162 of 162, in two parts: it
  stopped at check 159 because the new A15 replaced only one of the two status channels in the
  app. A15 was corrected and the last four checks were run on their own. No app code changed in between.
- A2 in the same file failed 2 of 4 full runs: it counted dashboard reads in a fixed 7 seconds. It
  now waits for the second read. In 5 alternating A2-only runs the fixed code passed 5 of 5 and
  RC2's code 3 of 5 (its two failures were a page reload timing out).

The owner approved the push and RC3 on 2026-12-12 (no publishing).

## RC3 (signed): run 49060126170, commit `5144d280`

`dev` was fast-forwarded `71369e2d..5144d280` (4 commits) and built by `windows-release.yml`
(publish skipped, nothing released). All jobs green; RC validation 459 of 459 on Linux.

| Artifact | SHA-256 |
| --- | --- |
| `AnxOS-Control-Center-Setup-2.1-build220.exe` (441,722,920 bytes) | `ec145839bbacef8a887c409eaaf713ac10f628526b344089d8d5449ca3c2c306` |
| `AnxOS-Control-Center-2.1-build220-portable.exe` (439,968,712 bytes) | `3e74b0a97b6366cedcac705de057db7ae3b391b20af14ef79f2a1d412d798fab` |
| `AnxOS-Control-Center-2.1-build220.deb` | `3b533abd537e577432cb6401de207d9653936770885b834ac3151550b0dbcb65` |
| `AnxOS-Control-Center-2.1-build220.AppImage` | `d22b397a6978025a8226b0204364cff1b6653c1112ec28303a1666111c846396` |
| `AnxOS-Agent-2.1-build220.deb` | `572c482dffdce0e923bc326e3bd6842a72e1d2b3be8430a1ded913dc1dc1e4c8` |

- Setup and portable: Authenticode Valid, timestamped, same signer and chain as RC2
  (online revocation check). `latest.yml`, `latest-linux.yml` and the Agent's `.sha256` match.
- Compared with RC2 in the Linux `.deb`: of 2,732 packed app files, only the five fixed ones
  (`app.js`, `index.html`, `homeDashboard.js`, `fleetHealth.js`, `blueprintsPage.js`) and the build
  stamp differ, and the five match the commit. In the Agent package only `agent-release.json`
  differs. `windows/setup` did not change. RC2's results for the Agent, and for updating, therefore
  still describe the same code, but not the same files.
- CI's package check: 0 unresolved requires in the AppImage, the `.deb` and the Windows app.
- Files: `artifacts/build220-rc3-run49060126170` in this worktree (ignored by Git).

**Installed on the owner's PC** on 2026-12-12 (`confirmed`). The update, the data and all six RC2 fixes
passed. Using the app found four more issues (three defects and one label), fixed in local commits after
RC3: repeated words in Activity, health alerts that never ended, "No alerts" on Computers while Activity
had one, and a raw task name. RC3 is therefore not for publication. Details:
`docs/anxhost/UPGRADE_ACCEPTANCE_220.md`, "Result on RC3". Validation of the fixes: `rc:validate` 459 of 459 and `qa:release` 162 of 162 (a first `rc:validate` run found that the new alert read hid a failed Refresh on Computers; corrected before the full rerun).

The owner approved the push and RC4 on 2026-12-13 (no publishing).

## RC4 (signed): run 49149493149, commit `011e3802`

`dev` was fast-forwarded `5144d280..011e3802` (3 commits) and built by `windows-release.yml`
(publish skipped, nothing released). All jobs green; RC validation 459 of 459 on Linux.

| Artifact | SHA-256 |
| --- | --- |
| `AnxOS-Control-Center-Setup-2.1-build220.exe` (441,722,648 bytes) | `283fc365b66a9f566d94c53884d60eeb5c4e2c9f04bc0b2e3151fa548d4d02d9` |
| `AnxOS-Control-Center-2.1-build220-portable.exe` (439,968,488 bytes) | `94dc3125716d322c9e4ad70296d2e8330b5a6657bd0bb8183c1c751da8fd2161` |
| `AnxOS-Control-Center-2.1-build220.deb` | `0d7ba688d7d7ffb3d65ff414de0ec0c03f15eb1a297919e6b512fbb87ac13278` |
| `AnxOS-Control-Center-2.1-build220.AppImage` | `7280171880a6e8343cd028f6e0443d950f798a3584f322f000adee8b000a7245` |
| `AnxOS-Agent-2.1-build220.deb` | `bc6ab4226b30eb3859e32792f82cccab4a099ee242b8f5c41fddce81af074879` |

- Setup and portable: Authenticode Valid, timestamped, same signer and root as RC3. Microsoft's signing
  service used another issuing CA this time (AOC CA 03, not EOC CA 03). CI verified 92 programs and 652
  files. `latest.yml`, `latest-linux.yml` and the Agent's `.sha256` match.
- Revocation: the signer is not on Microsoft's list of 2026-12-13 (checked with OpenSSL). Windows' own
  online check could not answer on the owner's PC: IPv6 connections time out there, so WinHTTP times out
  for every address tried. It is the PC's network, not the file. RC3 passed the same check, probably from
  a cached list.
- Compared with RC3 in the Linux `.deb`: of 2,732 packed app files, only the three fixed ones (`app.js`,
  `homeDashboard.js`, `healthStability.js`) and the build stamp differ, and the three match the commit.
  In the Agent package `agent-release.json` and its copy of `healthStability.js` differ; nothing in
  `agent/src` uses that file. `windows/setup` did not change.
- CI's package check: 0 unresolved requires in the AppImage, the `.deb` and the Windows app.
- Files: `artifacts/build220-rc4-run49149493149` in this worktree (ignored by Git).

**Installed on the owner's PC** on 2026-12-13 (`confirmed`). The update, the data and fixes 1 and 3 passed.
Fixes 2 and 4 were incomplete: health alerts ended only once Computers had been opened, and eight more Agent
actions showed an internal name. Both are fixed in local commits after RC4, so RC4 is not for publication.
Details: `docs/anxhost/UPGRADE_ACCEPTANCE_220.md`, "Result on RC4". Validation of the fixes: `rc:validate` 459 of 459 and `qa:release` 162 of 162 (a first `qa:release` run stopped at the new check A28, which read a state left by an earlier check; corrected before the full rerun).

The owner approved the push and RC5 on 2026-12-13 (no publishing), and set the pace rules in `AGENTS.md`,
"Development Pace".

## RC5 (signed): run 49173520552, commit `99802c9f`

`dev` was fast-forwarded `011e3802..99802c9f` (3 commits). All jobs green, publish skipped; RC validation
459 of 459 on Linux.

| Artifact | SHA-256 |
| --- | --- |
| `AnxOS-Control-Center-Setup-2.1-build220.exe` (441,724,304 bytes) | `70934c1e52b8ce3f2e0f7977542a24a6592f52c0efbc63fed4844685118d60ca` |
| `AnxOS-Control-Center-2.1-build220-portable.exe` (439,970,120 bytes) | `09ac88289db1fa28dc6c3bb6958eeab39d7a9aa89ed63ee90d94d50505f0d9da` |
| `AnxOS-Control-Center-2.1-build220.deb` | `0f95db3e07c37f4ead8c4e1ca217f3a6f5e2a512e615b5f501e727e215c92269` |
| `AnxOS-Control-Center-2.1-build220.AppImage` | `60a186f5222ad3002b6a47a2038bf4c6d3910c6585e0c8b12685d48e312fc334` |
| `AnxOS-Agent-2.1-build220.deb` | `c711a5351fe0dcf701ae324b5cc043f522c2a16bbe2b26c7db2dafbe6e74db88` |

- Authenticode Valid and timestamped, with the same certificate as RC4 (not revoked on 2026-12-13). Manifests match.
- Compared with RC4 in the Linux `.deb`: only `app.js` and the build stamp differ, and `app.js` matches the
  commit. In the Agent package only `agent-release.json` differs.
- Files: `artifacts/build220-rc5-run49173520552` in this worktree (ignored by Git).

The owner replied `confirmed`, and RC5 replaced RC4 on the owner's PC the same day: pass, no release blocker found.
Details: `docs/anxhost/UPGRADE_ACCEPTANCE_220.md`, "Result on RC5". After it, the release notes and
`docs/KNOWN_LIMITATIONS.md` say which fleet features have only been tested with isolated Agents.

**Next gate:** `🚀 publish`. Push `dev`, then tag `v2.1-build220` on the records commit, so the GitHub release gets the
corrected notes. Only Markdown differs from the accepted commit `99802c9f`. The tag run builds and signs again.

## Published (2026-12-13)

- The owner approved with `🚀 publish`. `dev` went `99802c9f..9a5f99fb` (Markdown only) and `v2.1-build220` was
  tagged on `9a5f99fb`.
- **Release run** 49208317491: all five jobs passed; 12 assets published.
- **Published files**, downloaded and checked: all 11 `SHA256SUMS` entries match; both update manifests describe the
  files; Setup and portable are Authenticode Valid and timestamped. In the Linux packages only build stamps and package
  metadata differ from RC5. The tag run signs again, so the checksums differ from RC5's.

  | Asset | SHA-256 |
  | --- | --- |
  | Setup | `178958436811b48d624add994bf7e396c28a3c65646d5ec50ac6e39cfa218226` |
  | Portable | `a3320b80f25d6677292572ba21a15809290637cc839af173bc162a49990ce5a4` |
  | Linux `.deb` | `2536c4d43df6e1571e8259ee7268b9422f62b60be07e7a37bbf4ec4d23516632` |
  | AppImage | `b6f1a749f997c6f566685d7d0bd98fcf6b71082c255e2896cbd5b354a8e957f3` |
  | Agent `.deb` | `27e9cff09fb98cb881675d7ebfa1954eb3e7db91927a7ef8056124c91a9a7daa` |

- **Promotion run** 49211713356 passed (website commit `01370c7b`, Latest in both repositories, Releases README).
- **Guarded Pages deploy** 49211752238 passed on its first attempt, with the read-only token (ANXH-BL-1).
- **Live:** both repositories report `v2.1-build220`; `releases/latest` manifests and both sites' `config.js` say Build
  220; all four website downloads lead to the Build 220 files; `website-launch-check --stage=switched` 15 of 15.
- **Installed app:** Settings > Updates, Check for Updates: current and latest are both Version 2.1 Build 220.
- **Not checked:** an update offered to a real Build 219.
- The website's release notes list changes only. The fleet testing limit is in the GitHub release notes and in
  `docs/KNOWN_LIMITATIONS.md`.
