# ADR-0054 — a device host stops itself after an hour with nothing to do

**Status:** Accepted · 2026-12-08 · no migration · **amends ADR-0035**, whose "auto-stopping an idle
host" alternative it reverses · builds on ADR-0038 (named, audited operations)

**Verified on hardware, 2026-12-07** (control plane at `aeef771`). `mfarm-lab` was started with
`gcloud`, outside the console, at 20:59:28 UTC; the sweep, already running, left it alone. The last
session (`verify-hub-contract`) ended about 21:02. Nothing touched the farm after that, and at 22:02:29
the control plane's service account stopped the machine. Its log said `[idle-stop]
mfarm-lab.asia-south1-c.c.mfarm-cloud.internal was idle for 60 minutes; stop accepted` (a GCE stop
outlasts the 25-second settle window, so the row is settled by the reconciler). Not looked at in a
browser: the card's line and the Events row, which need a person signed in.

## Context

The device host is nearly the whole bill (about ₹33 an hour on `mfarm-cloud`), and the farm's rule was
"stop it when you are done". It was forgotten twice:

- **2026-09-11:** 20 hours 48 minutes after a two-hour verification (ADR-0035).
- **2026-12-05:** 54 hours after an audit session that started the lab and ended without stopping it,
  about ₹1,800. Nobody noticed until a status check on 2026-12-07.

ADR-0035 answered the first with a cost display and refused an automatic stop: *"The farm cannot tell
'idle' from 'between two suites in a CI pipeline', and a control plane that powers off a machine
somebody is about to use turns a cost problem into an availability problem."* The display was on the
console the whole time the second happened. A display only works while someone is looking at it.

On 2026-12-08 the owner asked for the trade the other way: a host idle for an hour stops itself.

## Decision

1. **A fleet host idle for 60 minutes is stopped by the control plane.** The check runs on the
   reaper's timer (every 30 s) as `sweepIdleHosts` (`apps/api/src/infra/idleStop.ts`).
2. **Held, whatever the clock says, while any of these is true** (`infra/idleness.ts`):
   - a session on one of its devices is allocating, active or ending;
   - one of its devices is reserved, in use, or being reset or recovered;
   - a session is queued for its region;
   - an AI run is queued or running for its region, or for no region (it can take a device anywhere).
3. **Idle since the latest of** the host's last power-on (the power ledger), the last time a session
   on it was created, started or ended, and the last console operation on it (a Start, Resume or
   Drain means a person is working on the machine, even without a session).
4. **The provider is asked before anything is stopped.** Only a `RUNNING` machine is stopped. Its
   `lastStartTimestamp` also counts as activity, so a machine someone switched on outside the
   console, whose worker has not reported in yet, is not judged by what the database last heard. A
   failed read stops nothing.
5. **One way to switch a machine off.** The stop is the console's own `stopHost`, with a system
   actor, `the farm (idle stop)`. The same allow-list and the same refusal to stop the control
   plane apply, the operations log gets an ordinary `stop-host` row with the reason ("idle for 61
   minutes: no session, queue or AI run since …"), and the host is marked DOWN, so the power ledger
   closes.
6. **Never touched:** a host an org enrolled (ADR-0050), a machine not on `MFARM_POWER_INSTANCES`,
   and any machine that is not running.
7. **A failed stop is not retried every sweep.** Its operations-log row counts as activity, so the
   next attempt is an hour later. A refusal costs one red row, not one every thirty seconds.
8. **`MFARM_IDLE_STOP_MINUTES`** on the control plane: unset is 60, `0` turns it off, and anything
   else is a whole number of minutes up to a week. A typo falls back to 60 with a warning, not to
   off.
9. **The host card says when.** The snapshot carries `autoStop` (`at`, or `heldBy`), from the same
   function the sweep acts on. A running host reads "Idle. Stops itself at 21:40 (in 42m) unless
   something uses it" or "Stays on while a session is running on it."

## Consequences

- **A pipeline that pauses for more than an hour finds the host stopped.** Its next session queues
  and then fails for lack of capacity, as it would on a farm somebody stopped by hand. That is
  ADR-0035's objection, accepted as the price: a forgotten host now costs about one hour instead of
  days. A team with long gaps raises the limit or sets it to 0.
- **Nothing starts the host again by itself.** Starting on demand, when a session queues for a
  stopped host, is the natural next step and is not built here.
- The control plane reads the provider about every five minutes for a fleet host that is past the
  limit, including a stopped one at rest, because the database cannot tell a stopped machine from
  one started outside the console with a worker that never came up. That is a few hundred free
  reads a day.

## Alternatives considered

**A timer on the device host that powers itself off.** It would work with the control plane down,
but it cannot see the queue or AI runs, which live on the control plane. A shutdown from inside the
guest also bypasses the operations log and the ledger, and reads on the console as a host that went
silent.

**A GCE instance schedule.** Time-based, not use-based: it stops a machine in the middle of work at
the scheduled hour and does nothing for one left on at 10:00.

**An alert only** (ADR-0035's "second step"). It still needs someone to act on it, which is the
step that failed twice.

**Warn, then stop.** The card already shows the time. A warning that nobody reads changes nothing.
