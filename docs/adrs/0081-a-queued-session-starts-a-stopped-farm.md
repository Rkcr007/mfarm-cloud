# ADR-0081 — a queued session starts a stopped farm

**Status:** Accepted · 2026-12-25 · no migration · **the other half of ADR-0054** (the idle stop) ·
builds on ADR-0038 (named, audited operations) and ADR-0042 (a stopped host is not capacity)

**Not verified on hardware.** The tests run against a fake provider. Watching it on the real farm
needs a session queued through the farm's API while `mfarm-lab` is stopped, and that needs an API key
(an owner step; see "How to watch it" below).

## Context

ADR-0054 made a device host stop itself after an idle hour, and said what it cost: *"A suite that
pauses for longer than the limit will find the host stopped. Nothing starts it again by itself
yet."* After that hour, the next session queued behind a machine that nobody would start. The queue
said "No device is free right now. The session is queued and will start automatically." That was
not true: the session waited until an operator opened the console and pressed Start, or until the
caller's `--wait` ran out.

BrowserStack, Sauce Labs and LambdaTest never show a customer a stopped farm. A farm that stops
itself to save money has to start itself when someone needs it, or the saving turns into an outage
every evening.

## Decision

1. **A region with a queued session and no host up gets one host started.** The check is
   `sweepQueuedDemand` (`apps/api/src/infra/autoStart.ts`). It runs on the reaper's timer, beside the
   idle stop, so a session queued through any route is covered: REST, the WebDriver hub, or an AI
   run's allocation. `POST /v1/sessions` also acts as soon as it queues a session, without waiting
   for the next tick.
2. **"No host up" means no fleet host in the region is UP or DRAINING.** A draining host still
   serves its sessions, so a region with one is not cold.
3. **One host is started: the fleet host that was powered most recently** (the power ledger) **and
   is on `MFARM_POWER_INSTANCES`.** The first host up serves the queue. Starting a second machine is
   a decision for a person, or for the queue's next turn.
4. **One way to switch a machine on.** The start goes through the console's own `startHost`, with a
   system actor, `the farm (auto start)`. So the allow-list, the second lock, the provider read
   before acting and the audit row are the same as when a person presses Start. The operations log
   gets an ordinary `start-host` row, with the reason ("a session has been queued for … since …
   UTC and no device host there was running"). `startHost` now takes an `Actor` rather than a
   request, as `stopHost` already did.
5. **Bounds:**
   - **Cool-down.** No second start in a region within `MFARM_AUTO_START_COOLDOWN_MINUTES`
     (default 15) of the last `start-host` on any of its hosts, whoever made it. A machine that is
     booting still reads as cold for minutes, and a start a person made counts the same way.
   - **A failed start is not retried every sweep.** It is tried once per cool-down. Until then, the
     caller is told it failed and why.
   - **Cap.** At most `MFARM_AUTO_START_MAX_PER_DAY` (default 8) starts by the farm in 24 hours,
     farm-wide. Without it, a bug that stops machines combined with this code that starts them could
     cost a day of VMs.
   - **Off switch:** `MFARM_AUTO_START=off`.
   - **One region at a time in process.** A request and the sweep that race each other make one
     start, not two.
6. **Never started:** a host an org enrolled (ADR-0050), a retired host, and a machine that is not
   on the allow-list. A farm with no power configured does nothing and says nothing: its queued
   callers keep the sentence they always had.
7. **The caller is told.** On a cold region, a queued `POST /v1/sessions` (202) and
   `GET /v1/sessions/:id` carry `session.hostStart`:
   `{ state: 'starting' | 'not-starting', hostname?, etaMinutes?, message }`. The `message` on the
   202 is the same sentence:
   - "No device host is running, so the farm is starting one (lab-1): about 8 minutes. The session
     starts by itself when it is up."
   - "A device host (lab-1) is starting: about 5 minutes more. …" (counted from the start's row)
   - "No device host is running: … has already started 8 today, its limit …; an operator can start
     one from the console."

   `mfarm run`, `mfarm espresso` and `mfarm maestro` print it once, and again only when it changes.
   The ETA is `MFARM_AUTO_START_ETA_MINUTES` (default 8). That is the long end of the "5–8 minutes"
   that docs/RUNBOOK.md budgets for a host start, during which every device cold boots and
   re-snapshots.
8. **The idle stop cannot undo it.** A queued session for the region holds every host there
   (ADR-0054, rule 2). The `start-host` row is console activity on the host, so the host gets a full
   hour after the session ends.

## Alternatives rejected

- **Start every stopped host in the region.** That doubles the bill for a queue that one machine
  clears. If the queue is long enough to need a second host, a person should decide that, and the
  console has the button.
- **Start on the request only.** A session queued by the hub or by an AI run's allocation would
  never start anything. The sweep covers every route; the request path only answers sooner.
- **Wait for the start inside the request.** A GCE start can take longer than the 25-second settle
  window. The caller already has a session id and a sentence. The start is not awaited.
- **Raise the CLI's default `--wait` (300 s) above the ETA.** The CLI's defaults are not this
  change's to move. docs/ci.md says to raise `wait` on a farm that stops itself. A run that gives
  up anyway exits 75 (retryable), and the retry finds the host up, because a started host stays on
  for its idle hour.
- **Keep a minimum number of hosts warm.** That is a cost decision, and it is the opposite of the
  one ADR-0054 made. `MFARM_IDLE_STOP_MINUTES` can already lengthen the hour.

## How to watch it

With `mfarm-lab` stopped from the console (not with gcloud; ADR-0063), queue a session for its
region with an API key: `mfarm run --region <lab region> --wait 900 -- true`. The CLI should print
the "starting one" sentence. Events should show a `start-host` row by `the farm (auto start)`. The
session should start when the devices are READY, and the idle stop should stop the lab an hour later.

## Consequences

- An evening with nobody on the farm costs nothing, and the first session the next morning waits
  about eight minutes instead of waiting for a person.
- The operations log now has starts nobody pressed. They are labelled, and the cap bounds them.
- `GET /v1/sessions/:id` on a queued session reads the operations log and the hosts (two or three
  small queries). Only a queued session pays that cost.
