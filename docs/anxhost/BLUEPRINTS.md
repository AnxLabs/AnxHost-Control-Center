# Infrastructure Blueprints (Build 219, extended in Build 220)

A Blueprint is a reusable description of an environment: which reviewed
Marketplace templates to install, on which ports, with how much memory, in
which order, with which secret references and backup schedules. Deploying it
installs each service with the same installer the Add Server page uses. It is
not a new engine and not a script runner.

Code: `src/shared/blueprintModel.js` (format and validation),
`src/shared/blueprintPlan.js` (planning), `src/services/blueprintService.js`
(library and deployment), `src/shared/fleetPlan.js` (several computers),
`src/shared/blueprintDrift.js` (comparing), `src/renderer/blueprintsPage.js` (page),
`config/blueprints-builtin.json` (examples).

## What a Blueprint can and can't say

Format `anxhost.blueprint`, version 1, at most 64 KB and 8 services.

| Can say | Can't say |
| --- | --- |
| A Marketplace template id per service | A command, script, image, download URL, path, startup argument or environment block |
| Ports (1024–65535, at most 8 per service, no two services on one port). Each service has its own name | Ports below 1024 |
| Memory (`512M`, `4G`), Minecraft version | Any field the validator doesn't know: an unknown key anywhere refuses the whole file |
| `dependsOn` other services (no cycles) | A template that needs a local file, program arguments or a destination path |
| Auto start, a backup schedule (servers only, not Docker services) | A secret value |
| Secret **references** (`{ setting, ref }`) to secrets the template itself declares | |

Everything that runs comes from the catalog that ships with the app. An
imported Blueprint can therefore never bring its own code. Text fields refuse
control and invisible characters; export refuses secret-looking content and
carries no computer, path or identity.

## Library

Blueprints › Library lists four built-in examples (read-only; duplicate one to
change it), your own Blueprints, and any that can't be used on this build
with the reason.

| Example | Services |
| --- | --- |
| Minecraft community server | Paper |
| Valheim with nightly backups | Valheim + backup schedule |
| Monitoring stack | Prometheus, then Grafana |
| Website with uptime monitoring | Nginx (Docker), then Uptime Kuma |

Actions: New, Edit, Duplicate, Rename, Export, Import, Delete, and **Save
servers as a Blueprint**, which copies only allowed fields from existing
servers (template, ports, memory, version), never their paths, environment or
secrets.

Definitions are stored in `<config>/blueprints.json`, deployments in
`<config>/blueprint-deployments.json`. Deleting a Blueprint never touches a
deployment or a server.

## Deploying: Choose → Computer → Review → Configure → Approve → Deploy

The plan reads the chosen computer and classifies each finding:

| Kind | Examples | Effect |
| --- | --- | --- |
| Block | The app's own entry ("Windows Desktop"), which has no Agent (`AGENT_REQUIRED`), Agent unreachable or read-only, platform or architecture unsupported, Docker missing (never installed for you), a server name or port already taken, the computer's servers can't be read, not enough memory or disk, the same Blueprint already deploying | Deploy stays disabled |
| Approve | Minecraft EULA, a secret to type, a missing dependency AnxHost would install with its existing installer | Must be ticked or typed in Configure |
| Warn | Memory or disk tight, containers that couldn't be read | Acknowledged in Approve |
| Info | Who can connect to the ports (`NETWORK_REACH`: everyone who can reach the computer, so everyone on the internet if it has a public address; Docker's ports pass a Linux firewall such as ufw), existing workloads on the computer (listed, never touched), where files go | Shown; "who can connect" is repeated in Approve |

Resource numbers are estimates from template defaults and are labelled that
way. The plan never installs anything, changes a firewall or router, or
publishes a service.

Approve lists what will happen and needs an explicit acknowledgement. The
main process checks the approvals again; the page's buttons are not the
boundary.

### More than one computer (Build 220)

With two or more computers and two or more services, the Computer step also
offers **Choose a computer for each service**. Nothing is preselected and a
service without a computer blocks the plan (`PLACEMENT_REQUIRED`): AnxHost
doesn't schedule, balance or move anything.

- The choice belongs to the deployment, not to the Blueprint file, so the file
  format is still version 1.
- Each computer's share is planned with the same rules as a single-computer
  deployment; findings, resources and steps name their computer.
- Services still install one at a time, in dependency order across computers.
  A dependency on another computer is only an order. AnxHost doesn't connect
  the two, and says which address and port the user has to enter
  (`CROSS_COMPUTER_DEPENDENCY`).
- If a computer fails, only what depends on its services is skipped. Retry asks
  only the computers that still have work, and installs where the record says.
- Clean-up deletes each server on its own computer and keeps the record while
  one of them can't be checked.
- A record for several computers stores `nodeId: "multiple"` and a `nodeId` per
  service. Build 219 can't find a computer called "multiple", so it refuses
  such a record instead of using the wrong computer.

## Revisions and comparing (Build 220)

Saving a Blueprint whose services changed gives it the next **revision**
number. A new name or description doesn't. Numbers and fingerprints are kept in
`<config>/blueprint-revisions.json`; a deployment keeps its revision and its
own copy of the Blueprint.

**Compare with Blueprint…** on a deployment reads its servers, containers and
backup schedules and compares three things: what the Blueprint says now, what
AnxHost last put there, and what is there. It changes nothing.

| Difference | What AnxHost can do, when you choose it |
| --- | --- |
| Backup schedule | Saves the schedule. The server keeps running |
| Memory of a Java server | Saves it. Used the next time the server starts; AnxHost doesn't restart it |
| New or missing service, or one that never installed | Adds it to the deployment; the normal review and approval install it |
| Ports, Minecraft version, memory AnxHost can't set | Explained only |
| Server type, a container's ports | Explained only; would need a new server |

- A value somebody changed on the server is marked and never ticked for you.
- Something that couldn't be read is "Not fully checked", never "matches" or
  "missing".
- Applying needs an explicit approval and the same comparison: the main process
  compares again and refuses if anything changed meanwhile.
- A service that left the Blueprint is listed and its server is kept. Comparing
  never deletes, restarts, replaces or moves anything.

## Running, failure and recovery

- Services install one at a time in dependency order, each as a durable
  Marketplace job, then its backup schedule is saved.
- If a service fails, the services that depend on it are **skipped**, the
  others stay installed, and the deployment ends as **partial** with the
  error redacted. **Retry** re-plans and installs only what isn't done; it
  reuses its own servers instead of treating them as conflicts. What is already
  installed needs no new approvals. A backup schedule that wasn't saved is
  saved by the retry; until then the deployment isn't done.
- An existing server with the same name is never replaced. The list of servers
  is read again right before each install, and if it can't be read, that
  service isn't installed: the Marketplace reuses an existing server of the same
  template, so "couldn't check" must not count as "free".
- **Cancel** stops at the next safe boundary.
- If the app closes during a deployment, it is marked **interrupted** at the
  next start. Nothing resumes without you.
- **Remove…** deletes the deployment record; servers are kept unless you tick
  "also remove the servers it created" and confirm a second time. Running
  servers and containers are kept, and so are ones that can't be checked; the
  record then stays with the reason.
- Passwords a template generates are shown **once** ("Show passwords (once)")
  and never written to a file. Secrets you type go to the template's
  write-only secret store.

## Tests

`blueprint-smoke` M1–M16 (format and validation), P1–P12 (planning), S1–S6
(library), D1–D15 (deployment, partial success, cancel, recovery);
`blueprint-fleet-smoke` F1–F7 (several computers), R1–R2 (revisions), C1–C10
(comparing and applying); `blueprints-ui-qa` B1–B15 and `build220-ui-qa` P1–P4
in the real app (release tier).

## Limits

- The computer needs an Agent. On the PC that runs AnxHost, that is its Local
  Agent, not the app's own entry.
- A service's computer can't be changed after the deployment started. Remove the
  unfinished deployment and deploy again to choose another one.
- One port can be used once per Blueprint, also when the services go to
  different computers.
- Comparing happens when you ask for it; AnxHost doesn't watch for differences
  or apply them by itself. Names, secrets and "start after install" aren't
  compared.
- AnxHost doesn't set up networking between computers.
- On a computer without Docker, Docker-based Blueprints are blocked with
  `DOCKER_MISSING` (expected; AnxHost doesn't install Docker).
