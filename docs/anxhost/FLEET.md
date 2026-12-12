# Fleet: health, advice and updates (Build 220)

How AnxHost describes several computers. It is a view, not a monitoring system:
it keeps no history and does nothing while the app is closed.

## One snapshot

`src/services/fleetService.js` `getFleetSummary()` reads every registered
computer once per pass, and everyone who asks during a pass shares it. The
renderer asks every 30 s on a visible page; there is no second polling loop.
Docker is read at most once a minute per computer, and this PC's Helper only
while its own Agent is offline.

Each pass gives `health.computers[]`, one entry per computer:

| Field | Meaning |
| --- | --- |
| `state` | `healthy`, `attention`, `critical`, `offline`, `disconnected`, `disabled`, `checking` |
| `resources`, `servers`, `containers`, `jobs` | That computer's own last answer, or `null` when it never gave one |
| `dockerState` | `ok`, `not-installed`, `not-running`, `off`, `unavailable`, `not-read` |
| `issues[]` | Problems, each with `code`, `severity`, `title`, `detail`, `since` |
| `maintenance[]` | Things to plan: a restart, an Agent update, an unfinished deployment |
| `help` | Advice for the connection itself; each issue has its own `help` |

Rules (`src/shared/fleetHealthModel.js`, pure):

- Evidence belongs to one computer. Nothing read for another one, or from the
  app's own log, changes its state.
- "Not asked", "not reported" and "asked, and bad" are different answers.
- Measured values need several samples before a problem starts or ends. A
  confirmed failure (a refused key, a failed server) counts at once.
- A computer that stops answering keeps its last figures, marked as old, and has
  no issues of its own: they can't be known.

## Advice

`src/shared/recoveryAdvisor.js` (pure) turns an issue into
`{ certain: [{ text, evidence }], possible: [], steps: [], actions: [] }`.

- `certain` needs evidence from that computer, Windows or AnxHost's own tunnel.
  Silence proves nothing, so a timeout has no confirmed cause.
- `actions` are names of screens and buttons the app already has
  (`handleFleetHelpAction` in `app.js`), each with its own permission check and
  confirmation. Adding one that repairs, restarts, deletes or runs a command is
  not allowed here.

## Blueprints on several computers

`src/shared/fleetPlan.js` turns an explicit choice per server into one plan. See
`docs/anxhost/BLUEPRINTS.md`. Placement belongs to the deployment; the Blueprint
file doesn't name computers.

## Agent updates

`src/services/agentUpdateManager.js` decides who is ready. One computer at a
time, and the run stops at the first failure. A computer waits when servers run
under its Agent, because an Agent update stops them. Containers and servers run
by their own system service keep running and are not counted.

## Checks

`fleet-health:smoke`, `recovery-advisor:smoke`, `blueprint-fleet:smoke`,
`agent-update-manager:smoke`, `node-health-stability:smoke`, and
`build220-ui-qa` in the real app.
