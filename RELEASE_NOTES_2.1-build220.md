# AnxHost Control Center v2.1 — Build 220

Build 220 is about running more than one computer. See at a glance which ones need you and what to do about it, deploy one Blueprint across several computers, and update your Agents safely, one at a time. Your servers, computers, settings, backups, SSH profiles and paired phones carry over when you update.

**Before you update from Build 218 or older:** if this PC runs servers, stop them in My Servers first. The older version can't save them when Setup closes it. From Build 219, Setup asks them to save and stop for you.

## Added

- **Fleet Health** on the Computers page. Every computer in one list: processor, memory, storage, servers, Docker, recent jobs, Agent build and last contact. Computers that need you come first. A value nobody reported says so, and a computer that stops answering keeps its last figures, marked as old.
- **"What can I do?"** under every problem. It shows what is confirmed and how AnxHost knows, what is only possible, safe steps, and a button to the right place. It covers offline computers, a stopped Helper, SSH tunnels, refused keys, failed servers, Docker that stopped, full drives and unfinished deployments. AnxHost never repairs anything by itself.
- **Blueprints on several computers.** Choose a computer for each server, review them all together, and approve once. Servers install in the right order across computers, and each computer is checked first.
- **Compare with Blueprint.** See where a deployment differs from its Blueprint, choose which differences to fix, and review before anything changes. It never removes, restarts or replaces a server, and leaves your own game settings alone.
- **Guided Agent updates.** Settings › Updates shows which Agents are ready, which have to wait and why, and updates them one after another. It stops when one fails.
- **Clear finished** on the Add Server downloads list.

## Changed

- **Computers no longer flip between Healthy and Degraded.** A short peak or one slow answer isn't a problem any more, and a problem is announced once, not again and again. Real problems still show.
- **Setup says what it really did.** Each step reads as to do, running or done. If a server didn't stop normally and may not have saved, Setup and the server's Console say so.
- **A Blueprint saved from your servers keeps their memory setting**, and the review shows the real number of backups kept.

## Fixed

- **Docker container details** show the real restart policy, health, networks and mounts, or say that they aren't set or weren't reported.
- **The Blueprint wizard could move to another computer** when you pressed a key. It stays on the one you chose, and what is deployed is always what you reviewed.
- **An install that was interrupted when AnxHost closed** stayed "running" for ever. It now reads as failed.
- **An empty black window** no longer opens behind Windows' approval prompt when the Helper is set up.

## Security

- A deployment or a change that isn't exactly the one you reviewed is refused, and permissions are checked again on every step.
- No fleet feature can open a port, change a firewall, or run a command of its own on another computer.

## Known limitations

- Servers of one Blueprint on different computers aren't connected to each other automatically.
- Updating from Build 219 can't confirm every save: that version counts a server it had to close as stopped. Setup tells you to check.
- Agent updates from this app are for Linux computers.
- Blueprints across several computers, Compare with Blueprint and guided Agent updates were tested with isolated test Agents, not yet on several real computers. Start with something you can afford to redo.
- See `docs/KNOWN_LIMITATIONS.md` for the full list.

## QA

- New regression checks cover fleet health, recovery advice, deployments across computers, comparing with a Blueprint, and an update from a real Build 219 Agent with running servers that save, fail to save and don't answer.
