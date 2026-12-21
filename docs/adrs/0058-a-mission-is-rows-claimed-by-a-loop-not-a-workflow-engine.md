# ADR-0058 — a mission is rows in Postgres claimed by a loop, not a workflow engine

**Status:** Accepted · 2026-12-22 · no migration (the tables come with P1-2, #300) · records the Arc
plan's D-15 · settles [`ARC_REPO_MAP.md`](../ARC_REPO_MAP.md) §4 A6 · follows ADR-0001 and ADR-0044

## Context

A mission runs for minutes to days. One that waits for QA to approve a test plan may sit for a
weekend. It needs four things:

- waits of hours for a person;
- timers: an approval's deadline, and a retry's next attempt;
- retries with backoff, for the failures worth retrying;
- each step visible while it runs.

The reference material put this on Temporal. Temporal is a cluster of its own: a server, its
database and its workers. Here it would run on the control plane, which is one `e2-medium` already
holding Postgres, the API, Caddy and the media relay (ADR-0006, ADR-0047). The alternative is
Temporal Cloud, a paid service outside the project (ADR-0055).

Everything long-running in this repository today is a Postgres row and a loop that claims it. The
AI runner claims a queued run with `FOR UPDATE SKIP LOCKED` (`claimNext` in `ai/runner.ts`). It
waits up to six hours for a model that is down, and gives up with a reason (ADR-0044). The reaper
ends leases on their TTL, and since ADR-0054 it also stops idle hosts.

## Decision

1. **A mission is rows.** A `missions` row, plus one `mission_stages` row per stage. A stage's state
   is `text` with a CHECK (pending, running, waiting, done, skipped, failed, cancelled), never an
   enum (DIRECTION.md §5).
2. **A stage is claimed with `FOR UPDATE SKIP LOCKED`, as the AI runner claims a run.** A claimed
   stage carries a lease that the loop extends while it works. A stage whose lease has run out (its
   process died) is claimed again, and the attempt is counted. A stage's output and its move to
   *done* commit in one transaction, so a stage is either finished with its result or not finished.
3. **A wait for a person is an approval row with a deadline and a default** (ADR-0060). The stage
   sits in *waiting* and is woken when the approval is decided or its deadline passes. Waiting a day
   costs one row, and no open connection or process.
4. **A timer is a column.** `next_attempt_at` holds a retry's or a deferral's time, and the loop
   claims only stages whose time has come.
5. **A failure carries one category, and the category decides the retry.** The categories come from
   the plan's taxonomy: infrastructure, driver, network, app crash, assertion, script, environment,
   policy block, model error, budget, timeout, stale fence. Retryable categories back off
   exponentially up to a fixed number of attempts. An app crash, a failed assertion, a policy block,
   an exhausted budget and a stale fence are **never** retried, because each one is a finding, not
   bad luck. The farm still absorbs its own infrastructure retries (ADR-0020).
6. **Nothing starts that cannot finish** (ADR-0044). Before a stage takes a device, it asks the same
   readiness check every other entry point asks. A stage that needs the model while the model is down
   is deferred, the way a run queued by an upload is, and gives up with a reason after a limit.
7. **Each change of a stage's state writes a mission event.** The console reads the events over SSE,
   with the backlog replayed when it connects, the way run events work (`executionEvents.ts`,
   `routes/runs.ts`).
8. **The loop runs on a timer inside the API**, like the AI runner's tick. The farm runs one API
   process (ADR-0001), so there is one claimer, and `SKIP LOCKED` keeps it correct if there are ever
   more.
9. **When to revisit:** if the mission code starts growing an engine of its own, write the ADR for a
   real one. The signs are versioned workflow definitions, child steps fanned out and joined in the
   hundreds, or replay of code that was in flight. Temporal is the first candidate then.

## Consequences

- No new service on the control plane. A mission's state can be queried with SQL, is under
  row-level security, and is in the backups.
- The claiming, lease, backoff and deadline code is ours to write and test. The runner already holds
  most of it, and P1-2 can lift it out rather than write it twice.
- There is no deterministic replay of in-flight code. A stage's work must be safe to run twice, or
  must write down its progress as it goes. That is the same rule the outbox needs for external
  writes (ADR-0059).
- Migrations are expand-and-contract, because a mission row can outlive a deploy.

## Alternatives considered

**Temporal, self-hosted.** It meets all four needs, at the cost of a cluster on a machine that
already holds the farm. Nothing in the plan needs more than rows can hold.

**Temporal Cloud.** A paid service outside the project, and the mission's state would live outside
the database where row-level security and backups apply.

**A queue library on the same Postgres** (pg-boss, graphile-worker). It is reasonable, and it does
not model stages, approvals or deadlines. Arc would still write the state machine, and add a second
schema to keep current. It can be revisited if claiming becomes the hard part.
