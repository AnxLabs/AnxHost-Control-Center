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
