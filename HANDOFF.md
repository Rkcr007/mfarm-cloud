# MFARM_CLOUD — state of play

Last updated **2026-10-31**, at migration 070 / ADR-0053. (Entry 125 is the newest; the header
sections below it still describe 2026-09-06 and decay — read the numbered log.)

**New here? There are three documents and this is not one of them.**
[`docs/STATUS.md`](docs/STATUS.md) — what the product is, what works, what is pending, what it costs.
[`docs/DEFECTS.md`](docs/DEFECTS.md) — everything wrong with it.
[`docs/DIRECTION.md`](docs/DIRECTION.md) — what changed and why.
For the hands-on path, `docs/START_HERE.md` goes from a closed laptop to a device you can tap.

**READ THE NUMBERED LOG, NOT THIS HEADER, WHEN THE TWO DISAGREE.** The entries at the bottom are
dated and have held up under two audits; the summary sections at the top are written in the present
tense and decay — seventeen stale claims were found here on 2026-09-02 and the note on that is kept
below because the pattern recurs. A dated entry cannot rot; a present-tense one does.

**Two machines (ADR-0006): `mfarm-cp` holds the control plane and console at
https://farm.mfarm.dev; `mfarm-lab` holds the devices.**

**As of 2026-09-06 `mfarm-lab` is STOPPED and `mfarm-cp` is RUNNING**, which is the normal resting
state rather than something half-finished: the lab is the ~₹65/hour half and the control plane is a
few rupees an hour, so keeping the second up means the console, the API and every link into them
still resolve. `./deploy/farm-online.sh` starts both and re-points the media relay;
`./deploy/farm-check.sh` waits for the devices and reports what is live. **`./deploy/check-deployed.sh`
answers the question that must come first — is this farm running `main`** — for the serving image and
both checkouts, because an hour spent verifying against a farm running something else is an hour
spent measuring nothing.

**Where things stand, 2026-09-06.** The console has been used hard and its register is empty:
twenty-five defects recorded, twenty-five closed, and **not one of them was found by the 1441-test
suite** — every single one came from clicking through a real farm. The fleet is four Cuttlefish
devices plus one physical handset that is quarantined behind a machine which stopped beating on
2026-08-29; `npx @mfarm/agent` on that machine is the whole fix and it is not something this repo
can do. The largest open gap is that **deploy is manual** (D18): a released commit reaches the farm
when somebody runs `mfarm-deploy.sh`, and that is now reported rather than silent — which is not the
same as closed. Priorities in `docs/INDEX.md` §11.

**Read `## Next session — pick up here` at the very bottom of this file first.** It is the only
section written for someone arriving cold.

**2026-09-04 — A QUARANTINED HANDSET NOW HAS A WAY BACK, AND IT IS GATED (ADR-0024). DEPLOYED AND
HARDWARE-VERIFIED** on `1782257`, migrations through 035, PR #81.** Migrations
034 and 035. `QUARANTINED` had been a state devices could enter and, at the device level, never
deliberately leave: nothing recorded WHY one was quarantined, there was no way to quarantine a
single handset, and §30's `[Recover Device]` had nowhere to land. The one-line version of that
button — `UPDATE devices SET state = 'READY'` — puts a broken phone back in the pool on an
operator's optimism, so releasing a quarantine now moves the device to a new `PREPARING` state and
**only a completed reset plus a passing health check, reported by the host that owns it, reaches
`READY`.** A failure returns it to `QUARANTINED` carrying the NEW reason. Everything is in
`device_quarantine_log`: who released it, when, what it was recovering from, and what the health
check said. Details in issue 44.

**2026-09-02 — THIS FILE WAS AUDITED FOR STALE CLAIMS, AND SEVENTEEN WERE FOUND.** Not typos: claims
that were true when written, were fixed later, and were never unwritten — so the top of the file
contradicted the bottom. Three of them ("nothing reads `last_command_at`", the `.part` leak, the
`recording` capability) had a numbered entry recording the fix **elsewhere in this same document**.
The record-holder said the hub had never spoken to a real Appium; that had been false for two weeks.
The counts said 652 tests at migration 022; it is 1100 at 033.

**The pattern, so it can be caught earlier next time:** this file appends a numbered entry when
something is fixed, but the summary sections at the top — *What is built*, *What is NOT built*,
*BLOCKERS*, *Known issues* — are written in the present tense and nothing forces a re-read. **A
present-tense claim decays; a dated entry does not.** When you close something, grep this file for
the sentence you are making false. Every correction below is dated and says what it replaced, rather
than being silently overwritten, so the decay itself stays visible.

**2026-09-01 — two checks that lied, and a flake that turned CI red.** All three were the same
shape: an answer that depends on when you happened to look.

- **`verify-live.sh`'s tunnel count** — sampled once, asserted on minutes later. Fixed and verified
  on a cold start; details below where it used to be listed as open.
- **The hub recorded nothing for a bound-path allocation.** `mfarm run` allocates the session and
  hands the hub its id, so the device was claimed minutes before the hub saw it, and stamping it
  `now()` would date somebody else's allocation wrong. That reasoning stands — but the objection was
  only ever about the TIME, and `sessions.created_at` was in the row being read anyway. It is now
  recorded honestly, `detail.allocatedBy` says `hub` or `client`, and a `mfarm run` timeline no
  longer mysteriously begins at `session-active`. **A bound run can show `device-allocated` BEFORE
  `run-created`** — which looks odd and is exactly what happened.
- **`lifecycle.test.ts` flaked in CI**, and the flake was in the assertion. "Nothing carries on after
  the pools are gone" inserted its expired session BEFORE the shutdown — it had to, since
  `insertExpiredSession()` uses the pool the close ends — while the reaper still ticked every 100ms
  through the drain. A tick in that window ended the row legitimately and failed a perfectly good
  shutdown (`'ENDED' !== 'ACTIVE'`). The row is now created AFTER the close through the independent
  `verifier` pool, so it cannot have been reaped by the drain. **The first fix written for it
  compared the state against itself, which passes vacuously in exactly the case the race produces** —
  the same trap as everything else in issue 43.

**2026-09-01 — THE EXECUTION RECORD IS BUILT AND VERIFIED ON HARDWARE.** Control plane on
`1dbbc2f`, migrations through 031. `AutomationExecutionPlan.md` §4, §17, §18 and §35 are done, and
ADR-0018 is what made them expressible.

The shape that matters: §4 (a persisted state machine), §17 (a live feed) and §18 (a timeline) look
like three features and are **the same rows read three ways**, so they are one append-only table —
`execution_events`, migration 030. §35's "attempt" needed nothing: a `sessions` row already IS one
device lease.

- **`GET /v1/runs/:id/timeline`** — verified against two real sessions joining one run:
  `run-created → device-allocated → session-active → device-allocated → session-active →
  session-ended → session-ended`, in order.
- **`GET /v1/runs/:id/events`** — server-sent events, backlog replayed on connect then live. THE
  FIRST SSE IN THIS CODEBASE. `clientGone` moved to `src/http/clientGone.ts` and is now shared with
  the hub rather than copied, on ADR-0011's rule — and it matters more here, because the wrong
  version passes every `app.inject()` test ever written.
- **`POST /v1/runs/:id/complete`** — migration 031, the declared end that migration 020 said could
  not exist. It could not be DERIVED; ADR-0018 settled that the customer owns the test process, so
  the process can say it. One column, no status: whether the run PASSED is still `test_results`.
  Verified idempotent, and it records one `run-completed` event however many times CI calls it.

**Three sections of that plan turned out to be already built rather than missing** — §32's
stuck-device detection is `mfarm_device_cleaning_age_seconds_max` plus the `MfarmDeviceResetStuck`
alert, and most of §26 and §30 predate the document. See [[mfarm-spec-docs-overstate]].

**`farm-online.sh`'s drift check is confirmed fixed in production**: the first real start since
2026-08-20 that printed no DRIFT, with both addresses matching their names.

**`farm-check.sh`'s false-negative tunnel line is FIXED and verified on hardware (2026-09-01).**
`$TUNNELS` was sampled once, up with the control-plane checks, and asserted on after a fleet wait
that can run for minutes — so on a cold start it was always a snapshot from before the agent
existed. It now re-reads with a short wait of its own (`TUNNEL_WAIT_SECONDS`, default 60), gated on
there being devices so the common control-plane-only run does not gain a minute. Verified on a cold
start: `✓ 1 agent tunnel(s) connected` and **`Farm is live.`** on the FIRST run, where the two
previous starts that day both needed a re-run. `deploy/verify-live.test.mjs` pins all three cases,
including the one that matters — a tunnel that never arrives must still fail.

**2026-09-01 — BOTH INJECTION DEFECTS ARE FIXED AND VERIFIED ON HARDWARE.** Control plane is on
`18367e0` (was `bcf757c`), migration 029 applied.

**A lease is no longer spent on a device that cannot automate.** The heartbeat now reconciles
`automation_endpoint` and the `webdriver` capability per device. The agent had ALWAYS sent this on
every beat — the handler parsed the body and read none of it, so the only writer of
`devices.capabilities` was registration, which a healthy agent never performs. Verified with Appium
held at zero processes: the farm answered *"No android device with an automation server is free in
region lab"* instead of allocating one and failing with `automation_unreachable`. It self-healed in
**109.9s** (supervisor gives up at 6 failed starts → incident → systemd restart → cold boot).

**An abandoned client no longer holds its device for thirty minutes.** Migration 029 adds
`expire_idle_webdriver_sessions()` to the reaper, keyed on `last_command_at` — a column written on
every proxied command, with an index built for exactly this in migration 006, that nothing had ever
read. Verified against the REAL 600s production default rather than a tuned-down one: **device
reclaimed 649.8s** after the client vanished.

`WEBDRIVER_IDLE_TIMEOUT_MS` defaults to 600s and must stay above the longest single COMMAND (not the
gap between commands) and above the client's own `appium:newCommandTimeout` — `examples/medishop-suite`
sets 300. It is read from `process.env` inside the sweep, like `HOST_SILENCE_TIMEOUT_MS`, so it does
not appear in the startup config line.

**2026-09-01 — FAILURE INJECTION, and three defects it found in one afternoon (issue 43).**
`deploy/verify-failure.mjs` breaks real things on real hardware and asks whether the farm comes back
clean. `AutomationExecutionPlan.md` §41 asks for this and ranks it 41st of 46; it should be first,
and this is the evidence. **ADR-0018** settles that document's central question first: MFARM owns
the execution RECORD, the customer owns the test PROCESS.

The one that matters: **a lease is spent on a device that cannot automate.** With Appium at zero
processes for 26 seconds, `GET /v1/devices` still reported `webdriver` on every device and
`POST /session` allocated one and then returned **500 `automation_unreachable`**. That is precisely
what ADR-0003 exists to prevent. The agent side is correct — `setAutomationEndpoint(undefined)`
drops the capability from what the agent reports — but its own comment says the rest: *"nothing here
reaches the control plane until the next registration"*, and `capabilityFingerprint()` is only
consulted in `start()`. A RUNNING agent never re-registers, so `devices.capabilities` stays stale and
`requireCapabilities` filters on it.

What is NOT broken, and was measured rather than assumed: the supervisor's bounded recovery is
right. Six consecutive failed starts → `appium-failure` incident → agent exits → systemd restarts →
**the farm is fully back in ~110s**, cold-booting every device. That is §11 working as specified.

Also fixed: **`farm-online.sh`'s address-drift check had been reporting DRIFT on every start since
2026-08-20** and both addresses were correct the whole time. It compared the VM's IP to
`$MFARM_TURN_HOST`, which was an IP literal under sslip.io and became `turn.mfarm.dev` when the
domain landed. A warning that fires every time is one people scroll past, so the run where an
address genuinely moved would have looked identical to the twelve days before it. Now resolves the
name first, and reports an unresolvable name as its own outcome rather than as drift —
`deploy/farm-online.test.mjs` pins all four cases.

**`farm-check.sh` reported "no agent tunnel connected" as a false negative** when run straight after
a host start. FIXED the same day and verified on a cold start — see the 2026-09-01 entry above.

**2026-08-24 — on-demand screenshots (§4.5).** `POST /v1/sessions/:id/app-actions
{"kind":"screenshot"}` captures the screen while the suite still holds the device, instead of the
release-time one that shows the launcher because Appium force-stopped the app first. Building it
found that the heartbeat **INNER JOINed `app_builds`**, so a verb naming no app matched nothing and
would have sat PENDING forever with no error anywhere. Migration 022 also converts
`app_actions.kind` from a Postgres enum to `text` + CHECK — 019 wrote down why enums are the wrong
choice here, and this is the migration that paid for it; the next verb is now one line. The
capability check is per-verb too: a tier can capture a screen without being able to install.

**2026-08-24 — outcome reporting: the farm learns whether the test passed (§4.3).** `POST
/v1/sessions/:id/result` takes one test's name, status and failure, from an `afterEach`. Migration
021 stores a row per TEST, not per session, because a suite runs eight tests on one device. The
Runs screen now shows real pass/fail counts and lists every failure with a link to the session that
produced it — which is where its logcat and screenshot live. **A run that reported nothing reads
"Not reported", never as a pass**: a green zero on a run nobody instrumented is the number that
stops people looking, and it is the only way this feature could have made things worse. A retry is
two results on purpose (failed, then passed) because that pair is the flakiness signal, and the
farm cannot tell a retry from a distinct test of the same name. `examples/medishop-suite` reports
through `farmTest`; the README shows the WebdriverIO `afterTest` one-liner for runners whose hooks
carry the outcome.

**2026-08-24 — video is COSTED but still not built,** and the order now matters: recording only
failures is what makes it affordable, and that was not expressible until §4.3 existed. Measured
against production numbers, always-on video is ~12x all other artifacts combined and would exhaust
the control plane's disk in 1.3 days at full utilisation. It also encodes in-guest on a host with
no GPU, competing with SwiftShader for the same CPU on the workload that already has least
headroom. See `docs/EXECUTION_MODEL.md` §4.4 for the arithmetic and the build order.

**2026-08-23 — both new capabilities are VERIFIED ON HARDWARE, and doing so found issue 31.**
`mfarm:appId` failed on every session in production while 634 tests passed, because both of the
hub's long waits mistook "the request body has been read" for "the client hung up". Fixed;
`deploy/verify-runs.mjs` and `deploy/verify-queue.mjs` are the checks that would have caught it.
One open question is now closed: **`appium:appPackage` alone is enough for UiAutomator2** to launch
the app, so no suite needs `appium:appActivity`.

**2026-08-23 — `runs`: twenty tests are one run.** A suite sets `mfarm:runId` to an id its CI
already has — `$GITHUB_RUN_ID`, a Jenkins build number, a uuid per `npm test` — and the FIRST
session to use that name creates the run while every later one joins it. No coordination call, no
create step that can fail, nothing to clean up when a suite dies halfway. `GET /v1/runs` rolls up
per run; `GET /v1/runs/:id` takes the uuid **or the name**, so `/v1/runs/4471` works from a job that
never saw a uuid; the console has a Runs screen and both directions are navigable. The unique index
is `(org_id, external_id)` and that is the whole safety argument for letting clients pick names —
every CI system numbers builds from 1, so a global index would have merged two tenants' runs with no
policy violated. `webdriver_sessions.app_build_id` is now a real foreign key rather than a jsonb
key, which is what makes "what failed on build X" a query. **There is deliberately no `ended_at` and
no run status**: a sequential suite ends every session before starting the next, so "the last
session ended" would mark a twenty-test run finished nineteen times before it was — and WebDriver
has no concept of an assertion, so any pass/fail today would be inference presented as fact. Both
are `docs/EXECUTION_MODEL.md` §4.2; §4.3 (outcome reporting) is what makes them real and is next.

**2026-08-23 — `mfarm:appId`: a suite names its build instead of a path on the device host.** A
WebDriver session can set `mfarm:appId` to a build in the org's app library — a uuid,
`com.acme.app@1.4.2`, `com.acme.app@latest`, or a bare package name — and the farm installs it over
the existing `app_actions` heartbeat pipeline **before** the Appium session opens. The resolved build
id comes back in the returned capabilities and is stored on the session row, so a `@latest` run
records which build it actually ran. `appium:app` still works; setting both is an error rather than a
coin toss. Unknown `mfarm:` keys are now REFUSED — they used to be stripped and forgotten, so
`mfarm:appid` would have run a whole suite against a launcher screen. `examples/medishop-suite` and
its `ci-example.yml` now upload and name a build rather than pointing at `/home/rkcr070707/apks/`.
Design notes in `docs/EXECUTION_MODEL.md` §4.1. **Not yet verified on hardware** — `mfarm-lab` has
been stopped since it shipped, so the chain hub → real worker → `adb install` → Appium has only run
with a test playing the worker.

**2026-08-20 — the farm has its own domain.** `mfarm.dev`, registered through Cloud Domains, Cloud
DNS authoritative, both A records on reserved addresses. `farm.mfarm.dev` (console, API, hub, `/dp`)
and `turn.mfarm.dev` (the relay). The old sslip.io name still answers — Caddy serves both, each with
its own certificate — until `HOSTNAME_LEGACY=` retires it. `deploy/farm.env` holds both names and is
the only place either appears. See issue 29.

**2026-08-19 — the interactive device view is BUILT AND VERIFIED ON HARDWARE** (issue 28, ADR-0007):
a Launch flow, a live device-mirroring cockpit at ~50 fps, touch, logcat and screenshots, plus a
real APK installed and launched from a browser. One constraint came with it and it is a product
decision rather than a bug: a snapshot-restored Cuttlefish publishes no display, so `CF_RESET_MODE`
chooses between a ~10s recycle and a live view.

 Deploys go through a pipeline — `deploy/README.md` "Shipping a change", and known
issue 26. The console header shows the commit it is running. Read this file first in a new session.

**2026-08-19 — `docs/E2E_MVP_PLAN.md` is the ordered plan from here to a teammate using this.** It
audits what the console actually calls (all real endpoints; no mock data anywhere in `public/`),
names the two blocking prerequisites — there is no host, and the console is built for a tailnet
rather than the internet — and sequences the six milestones left. Read it after `docs/MVP_PLAN.md`.

## SCOPE CHANGE 2026-08-17 — read `docs/MVP_PLAN.md` next

The target is now a **self-hosted 2-device Android farm** (Cuttlefish on rented Indian bare metal,
Tailscale access, Appium suites, small team) rather than a multi-tenant SaaS device cloud. The
architecture below is unchanged and reusable; what changed is sequencing and what "done" means.

Three consequences, in full detail in `docs/MVP_PLAN.md`:

1. **The gate below no longer blocks delivery.** Density is a unit-economics number, irrelevant at
   two devices on a box you already pay for; interactive latency is a manual-testing differentiator,
   not an Appium one. Still run the spikes — the same box runs them on day one — but they gate
   *scaling*, not *shipping*.
2. **Cuttlefish snapshot/restore requires `--gpu_mode=guest_swiftshader`, `--enable_virtiofs=false`
   and x86_64.** The reset story in `device.ts` is only available with a *software* GPU. A GPU-less
   rented server lands on SwiftShader regardless, so this costs nothing here — but it must be
   configured deliberately, and Flutter/RN rendering perf needs measuring in Phase 1, not assumed.

   **Measured 2026-08-18 on the lab VM (n2-standard-16, cvd 1.55.1, build 16102939): cold boot 38s,
   snapshot restore 8s, snapshot size 4.0 GB.** So recycling a device is ~4.75x cheaper than
   booting one, which is what the reset story assumed and now has a number for. The verified
   sequence, and the parts that are not guessable from the flags alone:

       cvd suspend                                        # a take on a RUNNING device is refused:
       cvd snapshot_take --snapshot_path=<dir>            # "The device is not suspended"
       cvd resume                                         # non-destructive; boot_completed stays 1

       cvd --group_name=<g> stop
       cvd --group_name=<g> start --snapshot_path=<dir> --daemon

   Three things that cost time to discover. Selector flags go *before* the verb
   (`cvd --group_name=X snapshot_take`), not after. Restore passes no `--gpu_mode` or
   `--enable_virtiofs` — the device configuration is restored from the snapshot. And restore uses
   `start`, not `create`, because `cvd stop` leaves the group in the database as `Stopped` and
   `start` is the verb for an existing group (see issue 11).
3. **Target Android 17 (API 37)**, AOSP tag `android-17.0.0_r1`, released 2026-06-16.

## What this project is

A mobile device cloud whose entire differentiation is two numbers: **glass-to-glass latency under
100ms** and **cost under $0.02 per device-hour**. Everything else is table stakes that follows once
those hold.

The strategy is in `product_guide_v2.md`. `product_guide.md` is the original (GPT-authored) v1 plan,
kept for reference — v2 supersedes it. `DEVICE_SECOND_THESIS.html` is the market review.
Architecture decisions live in `docs/adrs/`.

## THE GATE — nothing downstream is validated until this clears

Three numbers do not exist yet, and the whole plan is a hypothesis until they do:

| Number | From | Decides |
|---|---|---|
| Glass-to-glass p50, untuned | spike 1 | whether "sub-100ms" is a real claim |
| Interactive density | spike 2a | the actual $/device-hour floor |
| automated ÷ interactive ratio | spike 2a pass 2 | one price tier or two |

**The hardware is no longer the blocker — the spikes simply never ran.** Updated 2026-09-02; the
paragraph this replaces still said "blocked on hardware… $20–50 on hourly bare metal (Vultr,
Latitude.sh, Equinix Metal)", which has been wrong since the lab box existed. `mfarm-lab` is an
`n2-standard-16` on GCP with nested virt, it runs Cuttlefish, and it has been running real devices
since 2026-08-18. Nothing needs renting.

**What actually happened is that the numbers got answered by a different route, and one still is
not.** `spikes/` has no results directory and `spike1_latency.sh` / `spike2_android_density.sh` have
never been run. Instead:

* **Interactive density and the $/device-hour floor** — answered in practice by running the farm.
  `docs/RENDER_BASELINE.md` measures the real workload on the real box (2026-08-23, cvd 1.55.1).
* **Glass-to-glass p50 is STILL MISSING**, and it is the one that decides whether "sub-100ms" is a
  real claim. The receive half is measured — 50 fps, 30–35 ms RTT, direct (srflx) — but nothing
  measures input-to-photon. That is item 3 of "Do these first" at the bottom of this file, and a
  phone shooting 240fps slo-mo is still the cheapest way to get it.

So read this table as **one open number, not three**, and do not re-provision hardware to close it.

`spikes/bootstrap_cuttlefish.sh` is still the fresh-Ubuntu path and still carries the pinned build id
(see known issue 10) — but the lab box is already past that step.

**Do not let more control-plane work accumulate against an unverified latency assumption.** The
failure mode that kills projects like this is shipping six weeks of code and then discovering the
premise was wrong, at which point sunk cost argues against changing course.

Everything added on 2026-08-16 was deliberately chosen to be **gate-independent** — none of it
validates the premise, and none of it is wasted if the premise changes.

## What is built and verified

**1100 tests pass, 0 fail** (2026-09-02, at migration 033), against a real PostgreSQL 16. No mocks
for anything that matters.

```
apps/api/         control plane, app library, console,  651 tests
                  entrypoint, metrics
apps/cli/         mfarm CLI                              63 tests
workers/agent/    worker agent, Appium supervisor,      345 tests
                  automation gateway, Cuttlefish backend,
                  physical devices, tunnel
deploy/           deploy scripts and their checks         41 tests
apps/api/public/  THE console — sign-in + ten screens, served
                  by the API at /, no build step
apps/api/migrations/  038 of them; 038 is the newest
packages/protocol shared contract
docs/adrs/        architecture decision records
.github/, action.yml   CI and the customer-facing Action
spikes/           week-0 harnesses (unrun — see the gate)
```

Run everything:
```bash
cd apps/api && npm run db:up && npm run migrate    # Docker required
cd ../.. && npm test
npm run typecheck                                  # tsc --noEmit; nothing else checks types
cd apps/api && npm run db:down                     # tear down when finished
```

Node ≥ 22.6 (native TypeScript stripping, no build step). Stripping means types are **erased, never
checked**, so `npm run typecheck` is the only thing standing between the repo and a wrong field name
that runs fine until the branch that touches it. `tsconfig.json` also sets `erasableSyntaxOnly`, so
syntax Node cannot strip (enums, parameter properties) fails the check rather than the runtime.

### Control plane — `apps/api`

`org_id` + row-level security on every tenant table. Postgres allocates devices
(`FOR UPDATE SKIP LOCKED`) atomically with session creation, plus monotonic fencing tokens. Reset
means snapshot restore, enforced: a released device is not allocatable until a worker confirms.
Metering is append-only and idempotent. Two principal types (tenant / worker) that are never
interchangeable, Ed25519 session tokens, `Idempotency-Key` on session creation.

### Service entrypoint — `apps/api/src/main.ts` + `config.ts` (ADR-0001)

`npm start`. Config is parsed once by a pure `parseConfig(env)`, reports **every** problem at once,
and exits **78 (`EX_CONFIG`)** in production on: missing or half a signing keypair, unparseable key
material, a dev-default or committed-password database URL, **`DATABASE_URL == APP_DATABASE_URL`**
(that one means request handling runs as the owner, and owners bypass RLS), a reaper interval of 0
or under 1000ms, a misspelt `NODE_ENV`, a `METRICS_PORT` that collides with `PORT`, or a
non-loopback `METRICS_HOST` with no `METRICS_TOKEN` — that last one is an unauthenticated listener
serving every org's fleet state.

`/health` is liveness — no I/O, never fails while the process lives. `/ready` checks both pools and
returns 503. They must stay separate: an orchestrator restarts on failed *liveness*, so a
DB-touching liveness check turns a brief blip into a restart loop that outlasts it. Both probes are
exempt from the rate limiter, because a 429 is indistinguishable from a dead pod to a kubelet.

Shutdown drains in-flight requests, clears the reaper in `onClose`, then closes pools — in that
order, and the order is load-bearing (see the ADR). The reaper is now actually on.

### Observability — `apps/api/src/metrics.ts`, `deploy/observability/` (Phase 2)

Prometheus metrics on a **second listener** (`METRICS_PORT`, default 9464), never the API port. That
is not tidiness: every gauge is fleet-wide and collected on the **owner** pool — `mfarm_app` is
bound by RLS and with no `app.org_id` set every policy matches zero rows, so the exporter would
report a healthy fleet of nothing on the app pool. It reports every org's devices and sessions on
the owner pool, and the API listener is the one that has to carry the internet-facing WebDriver hub.
`config.ts` refuses a non-loopback `METRICS_HOST` in production without `METRICS_TOKEN`.

No client library — the exposition format is a documented text protocol and encoding it is smaller
than configuring a library to do it. Three properties in there are load-bearing and each fixes a
silent failure:

- **Gauges are zero-filled.** All eight device states are published for every placement, zeros
  included. An absent series is not a zero, `== 0` cannot fire on one, and the alert for "no device
  is allocatable" would be silent exactly when it matters. `metrics.test.ts` reads the enums back
  out of Postgres so the list cannot drift from a migration.
- **The heartbeat is a timestamp, not an age.** A host that registered and never beat reports 0;
  `time() - 0` is enormous, so it alerts. An age gauge must invent a number for "never", and every
  invented number is a false alert or a silent one.
- **A failed fleet query does not fail the scrape.** A 500 reads as "target down" to Prometheus and
  hides the counters that would say why — including the scrape-error counter itself. Stale gauges
  are served, `mfarm_scrape_errors_total` moves, and a rule watches that.

**Reset failure is alerted as a device stuck in CLEANING**, because that is the only signal there
is: a restore that throws never reports completion, and the device stays in CLEANING by design.

20 rules, `promtool`-checked. **Alertmanager ships with no receiver**, so alerts reach its UI and no
human until someone configures one and tests it by stopping the API for three minutes.

### WebDriver hub — `apps/api/src/http/routes/webdriver.ts`

The adoption path (v2 decision 10). An existing Appium suite migrates by changing one URL —
`https://mfk_key@farm.mfarm.dev/wd/hub` — and adding `mfarm:region`. W3C and legacy JSONWP dialects
both work, served at `/wd/hub` and at `/` because clients disagree about the base path. Credentials
travel as HTTP Basic (tenant keys only) since a URL is the only thing a WebDriver client is given.

**That URL used to read `hub.mfarm.dev`, which DOES NOT RESOLVE — corrected 2026-09-02.** It is the
illustrative SaaS hostname and is spelled that way deliberately in ADR-0002, `apps/api/README.md`
and `src/auth.ts`, which is fine for those. It was not fine *here*, in the state-of-play document,
where it read as the address of a farm that exists — anyone following it got a DNS failure. This
deployment serves everything from one origin (ADR-0007 as amended, `test/single-origin.test.ts`),
and `farm.mfarm.dev/wd/hub/status` was verified answering 200.

Commands are proxied to an Appium server on the worker. That is a deliberate exception to "never
proxy the data plane": a WebDriver client pins one base URL for the session's life, so one-hub-URL
and connect-straight-to-the-worker cannot both hold — and an internet-facing Appium port is
unauthenticated device control, so the hub being the sole ingress is the safer half anyway. The hop
costs a few ms on commands already taking tens to hundreds inside the device.

Every failure path releases the device — **when the hub is the one that allocated it.** A caller that
already holds a session can hand it over instead, and then owns the lifecycle itself: the URL carries
it as the HTTP Basic *password* (`https://<key>:<session-id>@hub/wd/hub`), or `mfarm:sessionId` says
it explicitly. `webdriver_sessions.hub_allocated` records which it was, and on the bound path the hub
releases nothing — including on `driver.quit()`, so a suite that quits between tests re-binds the
same device rather than buying another. That is the fix for the double-billing defect (ADR-0002 D1).

Allocation demands the `webdriver` capability, and the constraints are recorded on the session so
`promote_queued()` re-applies them. Every request to the automation server carries a two-minute
Ed25519 grant naming the session, device, org, fence and host (ADR-0004).

### CLI — `apps/cli` (ADR-0002)

`mfarm run --region us-east -- npx appium-test`. A **wrapper, not a runner**: it allocates, injects
coordinates into the child's environment (principally `MFARM_WEBDRIVER_URL`, which now carries the
session id in its Basic password half so the hub drives *this* device rather than allocating a
second one), and passes the child's exit code through **verbatim**. Exit 75 (`EX_TEMPFAIL`) means capacity, not test failure — a device
cloud that cannot distinguish those is one nobody trusts as a merge gate. The device is released on
every exit path, and a failed release never changes the exit code. Zero runtime dependencies.

### GitHub Action — `action.yml`, `.github/`

Wraps the CLI. The API key never reaches argv (it is masked and passed as env), capacity is
annotated `::warning::` while a real failure is `::error::`, and `verdict` is exposed as both an
output and `MFARM_VERDICT` so retry logic does not have to guess at exit codes. `ci.yml` reproduces
the local Postgres role split and then **verifies it** — asserting `mfarm_app` is not a superuser
and has no `BYPASSRLS`, and that every tenant table has both `relrowsecurity` and
`relforcerowsecurity`. Without that guard a misconfigured CI would run the isolation tests green
against a database with isolation switched off. It also asserts that no fleet-wide `SECURITY DEFINER`
function is EXECUTE-able by `mfarm_app` — RLS says nothing about definer functions, and Postgres
grants EXECUTE to PUBLIC by default, so "we never granted it" is not a control.

### Worker agent — `workers/agent`

Registration with credential persistence, heartbeat, deterministic-id metering, snapshot reset, and
the WebSocket data plane the browser connects to. **Three** device backends, not two: Cuttlefish
(target, Linux+KVM), AVD (fallback, runs on macOS, cannot meet the latency target and says so), and
**physical handsets** (`devices/physical.ts`, ADR-0008) — added after this line was written and
missing from it until 2026-09-02. `devices/discovery.ts` picks between them.

`CuttlefishDevice.start()` picks the cheapest correct route — adopt a running group (0s), restore a
stopped one from its snapshot (8s), cold boot (38s) — takes the golden snapshot itself on first
boot, and advertises `snapshot-reset` only once that snapshot exists. See known issue 14 for what
this replaced and why the honesty matters more than the speed.

### Bring-up — `deploy/farm-up.sh`

One command for the whole host: preflight, secrets, compose, the `mfarm_app` password reconcile,
seed, and the worker in tmux. Idempotent, and it re-runs as the normal way to use it. It exists
because the sequence previously lived only as seven copy-paste blocks in the runbook, on a box
billing ~₹65/hour, with three steps that fail silently hours later (empty `regions` table,
unrotated password, device with no snapshot). It deliberately does **not** do Tailscale, TLS, or the
observability stack — each needs a decision from a human, and `deploy/README.md` has them.

### Appium supervisor — `workers/agent/src/appium.ts` (ADR-0003)

Supervises an Appium 2 process per device: spawn, `/status` readiness (not spawn-readiness — Appium
takes seconds to bind), crash restart with exponential backoff, and a give-up threshold after which
it is permanently unhealthy. The point is **capability honesty**: the host advertises `webdriver`
only while a supervised server is genuinely ready, and withdraws it otherwise. Previously
`AUTOMATION_ENDPOINT` being set was an unchecked promise, so a dead Appium still got fed real tenant
sessions.

### Automation gateway — `workers/agent/src/gateway.ts` (ADR-0004)

The worker half of the automation transport. Appium stays on `127.0.0.1`; this is the only thing
that can reach it. Every request must carry an Ed25519 grant from the hub, verified offline, and the
checks run in a fixed order with no path to the proxy that skips one: signature → audience is this
host → `claims.did` matches the device named in the path → fence is not stale.

**This used to read "the one internet-facing listener whose correctness is a security boundary",
and ADR-0011 made that conditional — corrected 2026-09-02.** On a **tunnelled** host the gateway is
NOT internet-facing at all: automation rides the socket the agent already dialled out, and the agent
replays each request against its own gateway on loopback, so the four checks above still run in full
but nothing outside the box can reach the listener. `automationIsTunnelled()` decides, and it is read in
two places that must not disagree — what gets advertised and which interface is bound — because a
host advertising `mfarm+tunnel:` while binding `0.0.0.0` publishes the private answer and exposes
the public one.

The existing farm sets `PUBLIC_ENDPOINT` / `APPIUM_ADVERTISE_HOST` and stays on the direct path it
was verified on, so **for that deployment the original sentence is still true**. Know which one you
are looking at before hardening or exposing anything.

Deliberate properties, each of which a plausible implementation gets wrong:

- **The grant is stripped before proxying.** Appium would not check it, and forwarding a bearer token
  to a process that logs requests puts it in a log file.
- **An unknown device and a non-automation path give an identical 404**, or an unauthenticated caller
  can enumerate the host's devices.
- **No redirect following.** A 302 from a compromised Appium would otherwise become a request the
  gateway makes on its behalf, from its network position.
- **The body limit is enforced while streaming**, not after buffering — buffering to measure is the
  exhaustion the limit exists to prevent.
- **There is no unauthenticated path at all**, not one behind a flag, so no configuration mistake can
  produce one.

`AUTOMATION_GATEWAY_PORT` (default 8090), `AUTOMATION_ADVERTISE_BASE` for the public base url (a TLS
deployment sets this), falling back to `APPIUM_ADVERTISE_HOST`/`PUBLIC_HOST`. It refuses to start
without one rather than advertise `127.0.0.1` to the fleet.

## What is NOT built

- Blocker 5 below (multi-instance).
- ~~App install / launch outside Appium~~ — **built 2026-08-19** (issues 21 and 22): upload, install,
  launch, uninstall, over the heartbeat, from the CLI or the console. Never yet run against adb.
- ~~Logcat streaming~~ — **built 2026-08-19 (issue 28, ADR-0007)**, live over the data plane, with a
  filter and level chips in the cockpit. ~~NOT persisted: closing the tab loses it, because there
  is still no artifact store. Screenshots the same — on demand, downloadable, held in the tab
  only.~~ **Both persist now — corrected 2026-09-02.** Migration 019's `kind` CHECK is exactly
  `('logcat', 'screenshot')`, workers upload them per session, and 28 sessions of real production
  artifacts have been measured at 2.55 MB of logcat and 0.59 MB of screenshot each. A release is
  never blocked on an upload: a device that cannot ship its logcat is still a device to hand back.
- ~~Video recording, and artifacts generally (an `artifacts` table, retention, a blob route).~~
  **Artifacts are BUILT — corrected 2026-09-02.** Migration 019 adds the table, content-addressed
  blobs are served from `GET /v1/artifacts/:id/blob`, and `reap()` expires them on
  `ARTIFACT_RETENTION_HOURS` (default 14 days) in two steps, deleting rows before blobs so a crash
  between them orphans a file rather than stranding a row pointing at nothing.

  **Only VIDEO is still missing**, and deliberately — see the "Still open" entry near the bottom and
  `docs/EXECUTION_MODEL.md` §4.4 for the cost model. Issue 23 is fully closed: `logcat` and
  `screenshot` are implemented and honestly declared, and `recording` was REMOVED from the
  Cuttlefish capability list rather than left as a claim with nothing behind it.
- ~~Web UI~~ — **built 2026-08-19** (issue 20 and the v2 design): sign-in, devices, sessions, queue,
  apps, health, and since issue 28 a **Launch** flow and an interactive cockpit — live video, a
  control rail, logcat and screenshots. The code path is complete and the WebRTC half has never met
  a real cvd operator; see issue 28 for exactly what is verified and what is not.
- ~~Publishing. Every package is `"private": true`, so `npx mfarm` does not work yet and the
  Action's `npx --yes mfarm@latest` has nothing to resolve.~~ **PREPARED 2026-09-03 — ADR-0023, and
  this bullet was wrong twice over.** The Action does not run `npx --yes mfarm@latest`; it runs
  `npx --yes --package "@mfarm/cli@${MFARM_CLI_VERSION:-0.1.0}" mfarm` — scoped and pinned,
  deliberately, and `action.yml` carries the reasoning. And `npx mfarm` is not the story to unblock:
  the unscoped name is not ours, so the fix was to stop telling people to type it.

  **`@mfarm/cli@0.1.0` IS PUBLISHED — 2026-09-03, MIT, owner `rkcr007`.** Verified against the live
  registry, not the local tarball: a clean `npm install @mfarm/cli` into an empty project runs, and
  **the exact command `action.yml` executes** — `npx --yes --package "@mfarm/cli@0.1.0" mfarm` —
  resolves and reports `0.1.0`. The engine guard survived the round trip: the published build on
  Node 16.17 prints `mfarm needs Node 20.3.0 or newer` and exits 1. **The adoption path works for
  someone who is not us, which had never been true before.**

  **The unscoped `mfarm` CANNOT be published, and does not need to be.** npm refuses it: *"Package
  name too similar to existing package charm"* (`charm@1.0.2` is real). **The same 403 blocks
  everyone**, so the registry already enforces what the placeholder was going to — `packages/mfarm-name`
  was deleted rather than kept as a package that can never ship. The durable fix was always removing
  `npx mfarm` from the README, which is done. Near misses like `mfarm-cli` are still registrable by
  anyone; nothing points at them.

  **Publishing needs a 2FA code, so it is the owner's command to run, never an agent's.** The first
  attempt failed `EOTP` and a later one failed at a browser-auth step, both leaving nothing on the
  registry — so verify from the registry (`npm view @mfarm/cli version`) rather than from a
  "published" report.

  The private root package is named `mfarm-cloud` (renamed from `mfarm` while the placeholder
  workspace existed, and kept because it matches the GitHub repository).

  The other three packages stay private; nobody installs the API, the worker or the console.
- Observability gaps. **The backup-freshness half of this bullet was STALE and is corrected
  2026-09-03 — the eighteenth such claim found in this file.** There IS a backup-freshness alert,
  and there has been for some time: `mfarm_backup_age_seconds` and
  `mfarm_backup_offsite_age_seconds` are exported by `apps/api/src/metrics.ts` from a `:ro` mount of
  `BACKUP_DIR`, and `alerts.yml` carries four rules over them. **Measured on the live control plane
  on 2026-09-03: age 3620s against a 46800s threshold, offsite 13s against 3600s, 26 files
  retained.** Backups are running, verified and leaving the box.

  **What is actually missing is an EVALUATOR and a RECEIVER, and that is a much shorter list than
  this bullet used to describe.** `docker-compose.obs.yml` has never been run anywhere, so nothing
  evaluates those rules; and `alertmanager.yml` ships with no integrations, which its own header
  says plainly — alerts would group in a UI nobody looks at. So the six-week claim is still TRUE, but
  for a different reason, and the fix is deployment plus one webhook rather than building an alert.

  Still genuinely absent: **no host metrics** (a full disk takes the database and the backups down
  and nothing here says so first), and **no worker-side metrics** (cvd health, adb responsiveness
  and a wedged-but-alive Appium are invisible except through device state).
- Phase 2 is **partly** proven on hardware now. `deploy/docker-compose.prod.yml` runs on the lab box
  (api, postgres and the backup sidecar), which `deploy/farm-up.sh` brings up in one command.
  **The observability stack is no longer in this list — corrected 2026-09-03, it runs on `mfarm-cp`;
  see the dated entry above.** Still never run anywhere: `tailscale serve`, and **any alert
  delivered to an actual person** — `alertmanager.yml` still ships with no integrations, which its
  own header states plainly.

**2026-09-03 — A TEST THAT PASSES IN THE SUITE AND FAILS ALONE.** Found while verifying the CLI
packaging change, and it is NOT caused by it: `apps/api/test/attempts.test.ts` →
*"the usage endpoint reports both numbers, kept apart"* fails **3 runs out of 3 in isolation on
clean `main`** (`body.attempts.userAttempts` is 0, expected 1), while the full `apps/api` suite
passes 651/651.

So it depends on state some earlier test leaves behind, despite calling `reset()` first. It also
surfaces intermittently in a full run — two different tests failed across three full-suite runs, and
one run failed on `EADDRINUSE` instead, which is a separate port-collision flake in the same suite.

**This is the shape issue 43 keeps recording**: an assertion whose outcome depends on when you
happened to look. Nothing is known to be wrong in the PRODUCT here — the failure is a test reading
state it did not establish — but until that is confirmed rather than assumed, a green suite is not
evidence that attempt accounting works, which is the one thing this file exists to prove. To
reproduce: `cd apps/api && node --test --experimental-strip-types test/attempts.test.ts`.

**2026-09-03 — THE OBSERVABILITY STACK IS RUNNING ON `mfarm-cp` FOR THE FIRST TIME.** Prometheus,
Alertmanager and Grafana, started alongside the production stack. `docker-compose.obs.yml` had never
run anywhere; the line in "What is NOT built" saying so is now false and is corrected there.

**It works: 20 rules evaluated (`health: ok`), both scrape targets up, real data.** Measured
immediately after: `mfarm_backup_age_seconds` 960, `mfarm_backup_offsite_age_seconds` 866,
`mfarm_backup_files` 27. Prometheus reaches Alertmanager at `http://alertmanager:9093/api/v2/alerts`,
and a synthetic alert pushed at Alertmanager was accepted, grouped and routed to the `default`
receiver — so every hop except the last one is proven end to end.

**IT CAME UP BROKEN IN A WAY THAT LOOKED FINE, AND THIS IS THE PART TO REMEMBER.** The first start
had Prometheus healthy, its UI serving, all 20 rules loaded and every one of them `inactive` — while
the control-plane target was DOWN with `unable to read file /run/secrets/metrics_token: permission
denied`, and Grafana restart-looped on the same error. `farm-up.sh` chowns every secret to the API
container's uid at mode 640 (deliberately: the signing key's private half is in there and must never
be world-readable), and **the obs stack runs as different users** — Prometheus 65534, Grafana 472.
**A farm with no data is indistinguishable at a glance from a farm with no problems.** Fixed in
`farm-up.sh` and `deploy/README.md` so a fresh farm cannot reproduce it; the README's own runbook
told you to start the obs stack immediately after the chmod that breaks it.

**BOTH CALLS MADE 2026-09-03: `MfarmHostSilent` is now `warning`, and the receiver is Slack.** The
severity change is recorded in the rule itself and pinned by a test that fails if it drifts back —
raise it to `critical` again the day the farm runs continuously, and add the real fix at that point,
which is a maintenance silence created when the lab is stopped on purpose. The Slack webhook is read
from `/run/secrets/slack_webhook_url`; `farm-up.sh` creates that file empty if absent so the stack
still starts, and warns in yellow that alerts will reach nobody.

**The original reasoning, kept because it is the thing to re-read before changing the severity
back:**

**BEFORE A RECEIVER IS ADDED, DEAL WITH `MfarmHostSilent`.** Two rules are firing on the live farm
right now — `MfarmDeviceQuarantined` (the pre-existing physical SM-S918B) and `MfarmHostSilent`,
because **`mfarm-lab` is deliberately stopped between sessions**, which is the documented cost
posture. `MfarmHostSilent` is `severity: critical`, and critical repeats hourly. Attaching a webhook
today would page critically, every hour, for ever, about a state that was chosen on purpose — and
train whoever receives it to ignore the channel the backup alert depends on. **Alerting that cries
wolf is worse than no alerting**, because the second one does not give false confidence. Decide the
silence story first.

## BLOCKERS — decide these before the hardware session

These came out of building the above. Each is recorded in full in the linked ADR.

**~~1. `mfarm run` double-allocates and double-bills for WebDriver suites.~~ FIXED 2026-08-16.**
(ADR-0002, D1) The hub can now be handed a session that already exists. `MFARM_WEBDRIVER_URL` carries
it as `https://<key>:<session-id>@hub/wd/hub` — the Basic password half, which was empty before — so
no test suite changes; `mfarm:sessionId` is the explicit equivalent for REST callers.
`webdriver_sessions.hub_allocated` records who owns the lifecycle, and on the bound path the hub
releases nothing: not on failure, not on `driver.quit()`. A suite that quits between tests now costs
one device instead of one per test. `POST /v1/sessions` gained `requireCapabilities`, and `mfarm run`
demands `webdriver` unless given `--no-webdriver`.

**~~2. Loopback binding and hub reachability contradict each other.~~ DECIDED 2026-08-16 — ADR-0004.**
(was ADR-0003, B1) The transport is **the worker's own listener plus a signed grant**, not a private
network. Appium stays on `127.0.0.1`; the agent runs a gateway at `/automation/<deviceLocalId>/*`
that proxies to it; every hub request carries a two-minute Ed25519 token naming the session, device,
org, fence and host, which the worker verifies offline with the public key it already gets at
registration. A VPN was rejected because it authenticates the network rather than the request — every
peer on it could drive every device, which is the exposure loopback binding exists to prevent, just
moved inside the perimeter. **BOTH HALVES ARE NOW BUILT (2026-08-17)** —
`workers/agent/src/gateway.ts`, 17 tests, all four spec points. `APPIUM_ENABLED=1` no longer needs an
operator-supplied tunnel. ~~Still never tested against a real Appium.~~ **Superseded 2026-08-18 by
issue 15** — the full path ran end to end: hub → Ed25519 grant → gateway → real Appium 2 →
UiAutomator2 → adb → Android 17, in 9.0s. This sentence stayed wrong here for two weeks.

**~~3. `automationEndpoint` is host-level, so per-device Appium is inexpressible.~~ FIXED 2026-08-17.**
(ADR-0003, B2) Protocol v2 adds `devices[].automationEndpoint`; migration 010 adds
`devices.automation_endpoint`; the hub reads `COALESCE(d.automation_endpoint, h.automation_endpoint)`
so v1 workers are unaffected. `agent.ts` stamps `webdriver` per device, `index.ts` no longer refuses
multi-device hosts, and the `derivePort` collision check is back. Landed with the gateway below —
they wanted the same field.

**~~4. `appium:udid` is set to the mfarm local id, not the adb serial.~~ FIXED 2026-08-17.**
(ADR-0003, B3) Protocol v2 adds `devices[].adbSerial`, `systemPort` and `mjpegServerPort`; migration
011 stores all three; the hub sends the serial as `appium:udid` and the two ports alongside it.

The serial was never missing — `CuttlefishDevice` and `AvdDevice` both computed it and used it for
every adb call, and neither published it to `DeviceInfo`. One field on each backend.

Two decisions worth knowing:
- **A device with no serial is refused** (`no_device_identity`), not guessed at. Sending `local_id`
  is the original bug; omitting `appium:udid` lets the driver pick any attached device, possibly
  another tenant's. Pre-migration rows stay NULL and their hosts must re-register.
- **Three typed columns, not a jsonb capability bag.** A bag would be extensible without a
  migration, and would also let a worker inject arbitrary Appium capabilities — `appium:app`, say —
  into a tenant's session. Migration 008's rule applies: worker input is scoped, never trusted
  wholesale.

**5. Multi-instance is blocked twice over.** (ADR-0001) Rate limiting is in-memory, so per-instance.
And the reaper now runs inside the API process, so N instances run N fleet-wide reaps. Both are
correct at N=1 and both degrade silently rather than failing. **Before a second instance:** Redis
for the limiter, and a single owner for the reaper (leader election, advisory lock, or an external
scheduler).

**~~6. The media path has no reachability story, and it is not the one ADR-0004 settled.~~ DECIDED
2026-08-19 — ADR-0005: media reaches the browser through a coturn TURN relay with per-session
credentials, and the data plane moves off the docker bridge. No client software, no overlay; the
signed grant stays the authorisation. ~~Nothing is built yet.~~**

**BUILT AND VERIFIED ON HARDWARE the same day (issue 28); the "nothing is built yet" clause was
corrected 2026-09-02.** `deploy/setup-turn.sh` deploys the relay, `setup-ingress.sh` gained the
signalling route, and a browser has driven a real Android 17 device at ~50 fps. Measured since:
30–35 ms RTT on a **direct (srflx)** path — so coturn is the fallback it was designed to be rather
than the hot path, and the numbers below describe a decision that has already been executed.

Raised 2026-08-18 after the failure in known issue 13. `dataplane.ts` carries control and input;
**media is not proxied** — the browser negotiates WebRTC straight to Cuttlefish's own server. That
works only when the client can route to the addresses the host puts in its ICE candidates. On the lab VM it
could not, and the result was a populated device list over a dead stream.

ADR-0004 rejected a VPN, and that reasoning **does not transfer here**. It rejected a VPN as an
*authorisation* mechanism for the automation gateway, because a network grants every peer access to
every device. Media reachability is a *routing* problem, and the signed grant already answers the
authorisation half. An overlay used purely as a route, with `dataplane.ts` still verifying its token
offline, does not reopen what ADR-0004 closed. Say so explicitly in whichever ADR settles this, or
someone will read the two as contradictory.

The realistic options are an overlay (Tailscale, already chosen for `deploy/` ingress) or a TURN
relay. TURN costs a relay to run and bandwidth to push; an overlay costs client-side enrolment,
which is fine for a self-hosted farm and probably unacceptable for a public product. **Decide this
before building any viewer**, because it determines whether a browser needs client software.

## Known issues and constraints

1. ~~`devices/cuttlefish.ts` `cvd` flags are **unverified against a real install**.~~ **VERIFIED
   2026-08-18** against cvd 1.55.1 on the lab VM (B7), and encoded. Issues 11 and 12 below are what
   that cost. The flags are now also covered by `workers/agent/test/cuttlefish.test.ts`, which runs
   real fake `cvd`/`adb` binaries on a temporary PATH and asserts the exact argv — including that
   selectors come *before* the verb. That test cannot tell you cvd agrees; it can only stop the
   verified invocations drifting.
2. ~~The WebDriver hub has never spoken to a real Appium server, and the Appium supervisor has never
   supervised one.~~ **Both false since 2026-08-18 (issue 15); corrected 2026-09-02.** A real
   WebDriver session drove a real Cuttlefish device through a real Appium 2 / UiAutomator2 end to
   end, and the supervisor has since restarted a real Appium under failure injection — six
   consecutive failed starts → `appium-failure` incident → systemd restart → **farm fully back in
   ~110s**, measured, not assumed.

   **The half of this that is still true, and is the live issue:** the supervisor detects **process
   death only**. A wedged-but-alive Appium answers `/status` 200 forever and stays advertised. That
   has not been fixed and no test covers it.
3. `apps/api/docker-compose.yml` mounts Postgres data on tmpfs — fast, non-durable, **and that is
   correct for what it is**: the test stack. The farm's durable database is
   `deploy/docker-compose.prod.yml` (named volume, `--data-checksums`, restart policy, verified
   backups every 6h). `deploy/README.md` has the standing-up and recovery procedures, and
   `deploy/restore-drill.sh` proves the restore path actually works — it runs in CI.
4. `mfarm_app` has a local-dev password in `001_init.sql`. Rotate before any deployment (`config.ts`
   refuses to boot in production if it sees it). `deploy/README.md` has the exact `ALTER ROLE`.
5. ~~Allocator functions are `SECURITY DEFINER` owned by the superuser.~~ **FIXED 2026-08-17,
   migration 012.** They are owned by `mfarm_definer` — NOLOGIN, NOSUPERUSER, privileges on the
   five tables the bodies touch, plus BYPASSRLS (the tenant tables are FORCE RLS and these
   functions do fleet-wide work by design). The same migration revoked PUBLIC EXECUTE from
   `allocate_device`, `release_device` and `session_activate`, which 008 had missed — their
   explicit grants to `mfarm_app` had been decorative. `ci.yml` now asserts both.
6. Tests run `--test-concurrency=1`: the reaper is fleet-wide by design, so suites cannot share one
   database concurrently. **This also means parallel agents must not run DB-backed suites at the
   same time.**
7. ~~`db.ts` reads its connection URLs independently of `config.ts`.~~ **FIXED 2026-08-17.** Both
   go through `parseDbConfig(env, problems)`; the literals have one definition.
8. ~~`PG_POOL_MAX` / `PG_SYSTEM_POOL_MAX` are unvalidated.~~ **FIXED 2026-08-17.** Bounded via
   `intVar`, so the pool gets an integer or the default and never `NaN`; `parseConfig` reports a
   typo in the same list as everything else and `main` exits 78. Also logged at startup.
9. ~~On the queued path the CLI cannot produce `MFARM_DATA_PLANE_ENDPOINT` / `MFARM_SESSION_TOKEN`,
   because `GET /v1/sessions/:id` returns no `dataPlane` block.~~ **FIXED 2026-08-17.** A live
   session carries coordinates on GET, minted with the claims `POST` would have issued. It was two
   defects behind one symptom: a queued session had no coordinates to inherit, **and** a session
   token lives 120 seconds, so even the immediate path went stale during any run longer than two
   minutes with nowhere to refresh it. Only `ALLOCATING`/`ACTIVE` mint — a device is reassigned the
   moment it is reset, so a token for an ended session is a credential for another tenant's device.
   `mfarm session get --json` returns the block; the human rendering shows the endpoint and never
   the token. (ADR-0002, D2)
10. **`cvd fetch` can no longer discover a device image without a human at a browser.** Google has
    retired anonymous access to the v3 Android build API's *listing* endpoints — `builds?...` and
    `artifacts?...` both return `403 "Rate limit exceeded for legacy API. You must migrate to Build
    API v4"`. Confirmed 2026-08-18 from four separate IPs (laptop, the GCE lab VM, Cloud Shell) and
    across every branch tried, sustained over an hour with no decay — a deprecation, not throttling
    that waiting clears. There is no public v4 endpoint to migrate to; `/v4/builds` is a plain 404.

    *Single-artifact* lookups still work — `artifacts/<name>/url?redirect=true` returns a valid
    signed storage URL. So a build you already know downloads fine; no build can be found. This is
    why `bootstrap_cuttlefish.sh` carries `CF_PINNED_BUILD_ID` (currently `16102939`, verified) and
    why the search is only a fallback. When that build is eventually garbage-collected, the script
    says so and someone must read a fresh id off
    `https://ci.android.com/builds/branches/aosp-android-latest-release/grid?legacy=1` by hand.

    Two related traps found the same day. `ci.android.com` is a JavaScript app: fetching an artifact
    path with `curl` returns a ~4 KB HTML shell named like a zip, not the file. And release branches
    name the target `aosp_cf_x86_64_only_phone-userdebug` — with an `_only_` that `aosp-main` did
    not use — so a correct build id with the old target name still 404s.

11. **Booting a fetched image needs three things `cvd` will not infer.** All three surfaced on
    2026-08-18 against `cvd` 1.55.1 on the lab VM, each with an error that points somewhere other
    than the cause. Anything driving `cvd` — `bootstrap_cuttlefish.sh`, B7, and
    `workers/agent/src/devices/cuttlefish.ts` — has to get all three right.

    - **The verb is `create`, not `start`.** `cvd` 1.x keeps an instance database. `create` builds a
      new instance group from artifacts and boots it; `start` only restarts a group that already
      exists. On a fresh host the database is empty, so `cvd start` fails with ``Command `start...`
      is not applicable: no devices present`` — which reads like a boot failure but happens before
      anything boots. `launch_cvd`-era documentation has no such split.
    - **`--host_path` and `--product_path` are mandatory.** `cvd create` ignores the current
      directory and defaults both to `$HOME`, so it reports `'/home/<user>/bin/' does not contain
      any of '[cvd_internal_start, launch_cvd]'` while the artifacts sit in `~/cf/image`. The
      layout `cvd fetch` writes has moved between versions, so the script locates the roots by
      searching for `bin/launch_cvd` and `super.img` rather than assuming a path.
    - **Boot with the snapshot flags even when not snapshotting.** `--gpu_mode=guest_swiftshader
      --enable_virtiofs=false` (issue 2 above). Without them the cold-boot baseline is measured on a
      different device configuration than the snapshot restore it exists to be compared against.

12. **Ubuntu 24.04 blocks crosvm by default, and every log lies about it.** 24.04 ships
    `kernel.apparmor_restrict_unprivileged_userns=1`, confining unprivileged user namespaces to an
    AppArmor profile that denies `CAP_SYS_ADMIN`. crosvm sandboxes each virtual device in a user
    namespace via minijail, so it is denied mid-setup and dies. Fix, applied by
    `bootstrap_cuttlefish.sh` preflight since 2026-08-18:

        sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0   # persisted in
                                                                        # /etc/sysctl.d/99-cuttlefish-userns.conf

    Budget real time for this one if it ever recurs on a new host image — it cost most of an
    evening because **no Cuttlefish log mentions AppArmor**. The visible symptoms all point
    elsewhere: crosvm says `the architecture failed to build the vm / failed to create a PCI root
    hub`, which reads like a device-model bug; `kernel.log` and `logcat` are zero bytes, which
    reads like a hung guest; `cvd fleet` reports `"status": "Starting"` indefinitely, which reads
    like a slow boot; and the webRTC and adb helpers log `vsock: No such device` and
    `Connection refused` on a loop, which reads like a networking problem. `cvd create` itself
    exits 0. The single place the truth appears is `sudo dmesg`:

        apparmor="DENIED" operation="capable" profile="unprivileged_userns" \
          comm="crosvm" capability=21 capname="sys_admin"
        traps: crosvm[3266] general protection fault ... in libc.so.6

    Hence the diagnostic rule now baked into the script's timeout message: **check whether `crosvm`
    is in `ps` first.** Alive means a real boot problem, look at `kernel.log`. Absent means the VM
    never existed, go straight to `dmesg` — the Cuttlefish logs will only mislead. The script also
    no longer runs `cvd stop` before reporting a timeout, because that deleted the evidence.

    Note this weakens a host-wide hardening setting (unprivileged userns is a local-privilege-
    escalation surface). Fine on a single-purpose farm host; think before applying it to a shared
    machine.

    **The farm consequence:** every image refresh needs a human, and both devices must stay on one
    pinned build or differences between them become debugging noise. Revisit if upstream opens v4
    or ships an unauthenticated mirror.

13. **An SSH port-forward cannot carry the device stream, and the failure looks like a broken
    device.** Verified 2026-08-18 on the lab VM. The browser reached the Cuttlefish console over
    `ssh -L 1443:localhost:1443`, listed the device correctly, and then showed a black screen with
    *"Connection should have occurred by now"* / *"No connection to the guest device."* Everything
    on the host was healthy at the same moment:

        cvd fleet          -> "status": "Running"
        adb ... getprop sys.boot_completed  -> 1
        pgrep -f webRTC    -> alive, plus operator and adb_connector
        logs/webrtc.log    -> EMPTY — nothing errored, nothing reached it

    The cause is that WebRTC uses two independent connections and a tunnel only carries one.
    **Signaling** is TCP to the operator on 1443 — that is what the forward covers, and it is why
    the device list populates. **Media and input** are a separate peer connection negotiated by
    exchanging ICE candidates, which are literal addresses: the host offers `10.160.0.2` plus a UDP
    port range. `ssh -L` terminates on `localhost`, carries no UDP, and cannot rewrite an address
    embedded in a signaling payload. So signaling succeeds and media never connects.

    The operator states this outright if you ask it. Through the same tunnel, `GET /` returns 200
    and `GET /devices` returns the device with correct metadata — but:

        GET https://localhost:1443/infra_config
        -> {"ice_servers":[{"urls":["stun:stun.l.google.com:19302"]}]}

    **STUN only, no TURN.** STUN merely tells a peer its own public address, which helps only when
    a direct path exists; TURN is the relay used when none does, and Cuttlefish ships without one.
    On a GCE box with no external IP there is then no candidate pair that can connect at all: the
    internal address is unroutable from the client, the bridge addresses are host-local, and there
    is no reflexive candidate to discover. Check `/infra_config` first on any "device listed but
    black screen" report — it turns a guess into arithmetic.

    Forwarding more ports does not help. The candidate still names an address the client resolves
    to the wrong machine. **The client needs a genuine route to the worker**, which means either a
    routable overlay (Tailscale — `deploy/` is already Tailscale-only for ingress, and
    `dataplane.ts` says "a browser reaches this socket over the tailnet") or a TURN relay both
    sides can reach. There is no third option and no tunnel-shaped one.

    The diagnostic rule: **an empty `webrtc.log` alongside a device that appears in the UI means a
    routing problem, not a device problem.** The log is empty because the peer connection never
    arrived to be logged. Confirm the device separately with `adb ... getprop sys.boot_completed`
    before touching anything on the host — the temptation is to restart a device that is fine.

    **The farm consequence, and it is a product one:** `tokens.ts` and `dataplane.ts` both specify
    that the browser connects *directly* to the worker, with the control plane out of the loop.
    That is the right design for input latency, but "directly" is a network precondition, not a
    given — behind NAT or over any TCP-only path it fails in exactly the shape above, with a
    working device list and dead video. Whatever ships must either put clients and workers on one
    overlay or run a TURN relay, and that decision belongs with the WebDriver blockers, not with
    deployment.

    Scope note: **this affects interactive viewing only.** Automated runs go
    `routes/webdriver.ts` -> `appium.ts` -> adb, which is HTTP and TCP end to end and never
    negotiates ICE. A customer running a suite is unaffected. For local "is this device real"
    checks, `scrcpy` over an adb forward works fine and needs none of this.

14. **The snapshot path was dead code in the real agent, and the whole farm would have stalled after
    one session.** Found and fixed 2026-08-18, before the next metered day rather than on it.

    `CuttlefishOptions.snapshotDir` was optional and **nothing ever passed it** — not `index.ts`,
    not `createCuttlefishBackend`. So `snapshotPath()` threw `no snapshotDir configured` on every
    call, which means `resetToSnapshot()` threw, which means `resetAndRelease()` in `agent.ts` never
    reached `device_reset_complete` — and a device whose restore never completes stays in CLEANING
    **by design**. First session on the box: one device permanently unavailable. Two devices, two
    sessions: an empty fleet. The B7 measurement (8s restore vs 38s cold boot) was real and
    unreachable from the product.

    Three fixes, and the second is the one worth remembering:

    - `index.ts` now derives a snapshot directory **per device** (`<CF_IMAGE_DIR>/../snapshots/cf-N`,
      overridable with `CF_SNAPSHOT_DIR`) rather than requiring a fifth environment variable. Per
      device, never shared: two devices pointed at one path restore each other's state, which is the
      tenant leak `snapshot-reset` exists to prevent.
    - **`snapshot-reset` is no longer advertised at construction.** It is added by `start()` only
      once a snapshot actually exists on disk, and an *empty* snapshot directory does not count —
      `cvd snapshot_take` creates the directory before it fills it, so an empty one is the signature
      of a take that failed. This is the `AUTOMATION_ENDPOINT` rule again: a capability is a claim
      about observed state. Consequence to know: `snapshot-reset` is in `REQUIRED_FOR_TENANT_USE`,
      so a device without a snapshot registers and is **not schedulable**. That is the correct
      failure — the alternative is handing a tenant a device carrying the previous one's data.
    - `start()` takes the golden snapshot itself on first boot, so a bootstrapped host becomes a
      usable farm with no manual snapshot step. A failed take is logged and swallowed: the device
      stays up and unschedulable, rather than taking the worker down with it.

    `start()` also now picks the cheapest correct route — **adopt a running group (0s), restore a
    stopped one (8s), cold boot (38s)** — via a tolerant `cvd fleet` parse. Before this, an agent
    restart ran `cvd create` against a host whose device was already up and built a *second* group,
    because `groupName` only ever lived in the process that created it. An unparseable fleet
    document falls back to cold boot, which is exactly the old behaviour, so a shape change upstream
    costs 30 seconds rather than a broken worker.

    **Device boot stays serial** (`index.ts`). Booting two at once is the obvious next optimisation
    and it is deliberately not taken: every `cvd` verb mutates one shared instance database and
    nothing here has verified that concurrent invocations are safe against it. The cost was never
    the serialisation — it was cold booting when a restore would do.

15. **M3 IS DONE. A real WebDriver session drove a real Cuttlefish device end to end on
    2026-08-18** — the first time any part of this project spoke to something that was not a fake.
    `deploy/verify-webdriver.mjs` reproduces it, with no client library, printing the whole exchange
    on failure.

        [1/5] create session      3713ms   udid 0.0.0.0:6520, android 17
        [2/5] page source         2799ms   14591 bytes, com.android.launcher3
        [3/5] screenshot           830ms   709116 bytes, valid PNG
        [4/5] press HOME          1314ms
        [5/5] delete session       353ms
        total 9.0s

    The path was hub -> Ed25519 grant -> worker automation gateway -> real Appium 2 -> UiAutomator2
    -> adb -> Android 17. **B3 holds against a real driver**: `appium:udid` arrived as
    `0.0.0.0:6520`, the actual adb serial, not the local id.

    Four things were wrong, and none of them were findable without hardware. All are fixed:

    - **Compose ignores `uid`/`gid`/`mode` on file secrets.** Those fields are swarm-only; outside
      swarm they parse, validate and do nothing (verified on compose 2.40.3 by declaring them and
      watching the container fail identically). A secret written by the operator at mode 600 is
      unreadable to the API, which runs as `node` (uid 1000), and the only symptom is
      `cat: can't open '/run/secrets/session_signing_key': Permission denied` on a restart loop
      beside a healthy database. `farm-up.sh` now chowns them to the uid it reads back out of the
      image. **Both the README and the runbook had told you to `chmod 600`.**
    - **The containerised hub cannot reach the worker on the host's loopback.** `127.0.0.1` inside
      the API container is the container. A worker advertising
      `http://127.0.0.1:8090/automation/cf-1` stores an address the hub can never dial, and the
      session fails `automation_unreachable: fetch failed` — which reads like a dead Appium. Both
      sides share the compose network's gateway (172.18.0.1 here): the host, as seen from inside the
      containers, and still a host-local interface, so nothing becomes externally reachable and
      Appium keeps loopback with the gateway as its only door.
    - **UiAutomator2 refuses every session without `ANDROID_HOME`/`ANDROID_SDK_ROOT`**, and it
      locates adb through the SDK *layout*, not through PATH. The supervisor was never at fault —
      `ANDROID_` is already an allowed prefix in `appium.ts` — nothing ever set the variable.
      cuttlefish-common ships a real layout at `/usr/lib/android-sdk`, and every adb on the host is
      the same 1.0.41, which matters because two adb versions kill each other's servers.
    - **Ubuntu 24.04's `apt-get install nodejs` gives 18.x**, which has no TypeScript stripping, so
      the worker dies on its first `.ts` import. The runbook had told you to install exactly that.

16. **NOTHING EVER TRIGGERS A DEVICE RESET. `resetAndRelease()` has no caller.** Found 2026-08-18
    while running B8, and it is the largest hole left in the reset story.

    The control plane half is complete and correct: releasing a device puts it in CLEANING, and
    `allocate_device` will not hand out a CLEANING device until a worker confirms the restore
    through `device_reset_complete` (reported via `POST /v1/workers/events` with `resets:[…]`). The
    worker half exists too — `Agent.resetAndRelease()` restores the snapshot and queues the
    confirmation.

    **The two are not connected.** `grep -rn resetAndRelease workers/agent/src` finds the definition
    and nothing else. No heartbeat response, no data-plane event and no route tells a worker that
    one of its devices is now CLEANING, so the restore is never started and the confirmation is
    never sent. Every session therefore takes its device out of the fleet permanently: the farm
    works exactly `N` times, where `N` is the number of devices, and then reports `no_capacity`
    forever. Observed three times in a row on the lab VM during B8.

    Symptom to recognise: `no_capacity` with `available: 0`, and `select local_id,state from devices`
    showing CLEANING with a healthy worker attached. The manual unstick — which is also the shape of
    the fix — is to report the reset as the worker would:

        curl -X POST http://127.0.0.1:3000/v1/workers/events \
          -H "Authorization: Bearer $(worker token from ~/.mfarm/agent-state.json)" \
          -d '{"resets":[{"deviceId":"<uuid>","fence":<n>}]}'

    Note this is also why known issue 14's fix could not have been caught by running the farm: the
    snapshot restore is unreachable from the product for a *second*, independent reason. Both had to
    be fixed for a device to ever be recycled.

    **The fix belongs in the protocol**: the heartbeat response should carry the caller's devices
    that are in CLEANING with their fences, and the agent should restore and confirm each. That is a
    protocol version bump, an API change and an agent change, and it is the next thing to build.

17. **B9 IS DONE: two devices, three consecutive sessions, no human in the loop.** 2026-08-18,
    after issue 16 was fixed. Both devices adopted in **0.1s** each, three `verify-webdriver.mjs`
    runs went green back to back (10.3s, 9.2s, 8.4s), and the fleet returned to `available: 2`
    between each one on its own. That is the first time this project has behaved like a farm rather
    than like a demo.

    Running a *second* device found three more defects that one device could never have shown:

    - **`cvd create`'s group name was scraped out of its output, and the scrape was wrong.**
      Invisible with one device, because an unselected cvd command falls back to the only group
      there is — cf-1 worked all day. cf-2's snapshot then failed with `Multiple groups found.
      Narrow the selection with selector arguments.` The name now comes from `cvd fleet`.
    - **A restored group loses its `--webrtc_device_id`.** After `start --snapshot_path`, cf-1's
      group reported `cvd_1-1-1`, and the fleet document carries `adb_port` rather than the
      `adb_serial` the matcher used — so after the first restore the adopt path stopped recognising
      a running device, cold booted, and cvd answered `New instance conflicts with existing
      instance: cvd_1/1 with id 1`. Devices are now identified by **instance number**, the one
      identifier cvd does not rewrite.
    - **OFFLINE was a one-way door.** Registration deliberately left device state alone — correct
      for SESSION_ACTIVE and CLEANING, which an agent restart must never disturb — but it meant a
      device that registered unschedulable stayed that way forever. cf-2 registered OFFLINE when its
      first snapshot failed, took a good snapshot on the next run, and the control plane went on
      reporting OFFLINE with a healthy device attached. State is now re-asserted, but **only between
      READY and OFFLINE**; the demotion direction matters as much, since a device that has lost
      `snapshot-reset` must leave the pool.

    The pattern in all three: **a fleet of one hides every bug that is about telling devices apart.**
    Nothing here was findable with `CF_INSTANCES=1`, and nothing here was findable without hardware.

18. **A HOST RESTART BRICKED THE FARM, because cvd's instance database outlives the host.** Found
    2026-08-19 by stopping and starting the lab VM under a running farm — the first time this
    project had ever restarted a host that had devices on it.

    After the restart `cvd fleet` still listed both groups, still carrying the `start_time` from
    before the restart, with `"status": "Unreachable"` and zero `crosvm` processes behind them. The
    adopt path had nothing to adopt, and the restore path was refused outright with `Selected
    instance group is already started, use 'cvd create' to create a new one` — so the agent died
    with `fatal: cvd exited 255` and the farm never came back without a human running `cvd reset`.

    Bring-up is now self-healing: a group that cannot be restarted is discarded with **`cvd rm`
    scoped to that group** and cold booted. Measured after the fix: both ghosts cleared and rebuilt
    unattended, 45.6s and 38.3s, fleet back to `available: 2`.

    **`cvd rm`, NOT `cvd reset`**, and the difference is not stylistic:
    - `cvd reset` is host-wide. On a farm it kills every other tenant's session to fix one device.
    - `cvd reset` also cleans the instance runtime dirs, which **destroys the snapshots it looks
      like it is rescuing** (see issue 19). Verified: `create --snapshot_path` afterwards fails on a
      missing `logs/fetch.log`.
    - `cvd rm` leaves other groups running and does **not** delete an image supplied via
      `--host_path` — verified with a second device running throughout, image dir 3.2 GB before and
      after.

    A second shape of the same bug: **a group that exists is not a group that works.** Snapshot
    support is a BOOT-TIME property, so a group booted without those flags restarts, boots, and
    answers adb while being permanently unable to suspend (`cvd suspend` → `LauncherResponse::
    kError`). Every later agent start found that group and restarted into it again, so the device
    was unschedulable forever. A failed snapshot on a group this agent did not build now discards it
    and cold boots **once** — bounded, and never on a group we just created, because a fresh group
    that cannot snapshot is a host problem and rebuilding it would be a boot loop hiding the cause.

19. **A SNAPSHOT IS ONLY VALID FOR THE GROUP IT WAS TAKEN UNDER, and nothing checked.** Found
    2026-08-19, immediately after issue 18's fix, which is what made it reachable.

    `snapshot_meta_info.json` records an **absolute HOME** (`/var/tmp/cvd/<uid>/<id>/home`), cvd
    mints a new `<id>` for every group it creates, and restore copies the snapshot back into the
    HOME **the file names** rather than the one the running group has. So a snapshot that outlives
    its group restores into a directory that is gone:

    ```
    Copy from "/home/…/cf/snapshots/cf-2" to "/var/tmp/cvd/1001/1787069364409736/home/cuttlefish"
    failed to open …/1787069364409736/home/cuttlefish/instances/cvd-2/logs/fetch.log
    ```

    The symptom is the dangerous part: bring-up succeeds, the device registers **READY advertising
    `snapshot-reset`**, the first session runs green, and then every reset fails and the device is
    parked in CLEANING for good. That is the same one-session-per-device failure as issue 16,
    arriving through a different door.

    Two defences, because the group can be replaced by something other than this agent:
    - Discarding a group now discards its snapshot **and drops the `snapshot-reset` capability**,
      at the one place a group stops being the group its snapshot belongs to.
    - Every start compares the snapshot's recorded HOME against the group's current `instance_dir`
      from `cvd fleet`, which catches drift caused by an operator, a `cvd reset`, or an older build
      — the **adopt** path would otherwise re-advertise a stale snapshot without ever touching it.
      Unreadable or absent metadata is never treated as stale: a snapshot is ~4 GB and a false
      positive destroys a good one.

    Proven on the lab VM: the stuck device healed itself with no intervention (the reset request is
    re-sent every heartbeat, so it succeeded the moment a valid snapshot existed), then three
    consecutive sessions ran green across both devices with `available: 2` between each.

    **The rule this leaves:** a capability is a claim about observed state, and `snapshot-reset` is
    the one capability whose truth can be destroyed by something that never touches the device.

20. **THERE IS A WEB CONSOLE, AND WITH IT THE FIRST WAY FOR A PERSON TO AUTHENTICATE.** 2026-08-19.

    `users` and `memberships` have existed since migration 001 and neither carried a credential, so
    until now "logging in" meant holding an org-wide API key — a credential that cannot be
    attributed to a person, cannot be revoked without breaking every other holder, and cannot say
    that one member is an admin and another is not. Migration 013 adds a scrypt password and a
    `user_sessions` table.

    Design points that are load-bearing rather than taste:

    - **A session table, not a stateless signed cookie.** A browser credential has to be revocable
      the instant a password changes or a person leaves; a stateless token stays valid until it
      expires, wherever it was copied to. Four things end a session on the next request: revocation,
      expiry, losing the membership, and a `credential_epoch` bump from a password change.
    - **Scrypt cost is stored inside each digest** (`scrypt$N$r$p$salt$hash`), so N can be raised
      without a flag day — an old digest verifies under its own parameters and is rewritten on the
      next successful login.
    - **`requireTenant` now admits a logged-in member**, which widens the two-principal rule in
      `auth.ts` deliberately: a human member of an org already holds exactly that org's authority,
      and the alternative is handing them an API key, which is strictly worse. The WORKER boundary
      does not widen — a person still cannot register a host.
    - **An `Authorization` header is exclusive.** If one is present it is the only credential
      considered, even when it fails. The first implementation fell back to the cookie, which meant
      a request carrying a wrong or revoked key would silently succeed as whoever the browser
      happened to be signed in as. Caught by its own test, on the VM.
    - **CSRF is a double-submit header plus `SameSite=Strict`**, applied to every unsafe request from
      a cookie principal and to none from an API key — a key is never attached automatically, so
      there is nothing to forge.

    The console is served by the API itself from `apps/api/public/` through an ALLOWLIST of four
    paths, not a static-file plugin: there is no path to traverse and no dependency to trust. It
    ships a CSP with no inline script and no external origin, and nothing from the API is ever
    rendered with `innerHTML`.

    **A trap worth remembering:** `.dockerignore` excluded `*.html` for the repo's docs, which
    silently swallowed the console's `index.html`. The image built cleanly and served a 404 for `/`.
    Fixed with a negation that must stay below the exclusion.

    Two things the console does NOT do, both stated in the UI rather than hidden behind a disabled
    button: ~~there is no interactive device view (media needs ADR-0005's relay, which is not
    deployed)~~ **— built and verified on hardware, issue 28** — and a session cannot be pinned to a
    specific device (the allocator chooses; the Launch screen offers device *profiles*, which is
    what the API accepts). ~~App upload and install are not built.~~ **Built, and the console drives
    them — see issues 21 and 22.**

21. **THE APP LIBRARY EXISTS: UPLOAD A BUILD, INSTALL IT ON A DEVICE YOU HOLD.** 2026-08-19,
    migration 014. Phase 3's first bullet, minus launch and uninstall.

    **Names below are superseded by issue 22, one day later**: the table is `app_actions`, the
    endpoint is `POST /v1/sessions/:id/app-actions`, and the success state is `DONE`. The reasoning
    is unchanged and is the reason this entry stays as written.

    Three decisions carry the design, and each one had an obvious alternative that is worse:

    - **An install is a JOB, not a call.** The control plane cannot dial a worker — traffic only ever
      flows outward from the host, which is what lets the farm sit behind a tailnet with nothing
      listening. So `POST /v1/sessions/:id/installs` writes a row and answers **202**, the heartbeat
      carries it down, and `POST /v1/workers/events` carries the outcome up. This is the same shape
      `resets` took in issue 16, and reusing it means a missed install self-heals on the next beat
      with no retry logic anywhere. The cost is one beat of latency (10s) against an install that
      takes tens of seconds anyway.
    - **The install id is the worker's authorization, not its token.** `GET /v1/apps/:id/blob` needs
      an `installId`, and the query behind it demands an unfinished install of that exact build on a
      device belonging to the calling host. Without that the only question the route could ask is
      "is this a valid worker", and the answer would let any host in the fleet download any org's
      builds. A worker has no route that enumerates or fetches an org's apps.
    - **A build IS its sha256.** Uploading the same file twice is one blob, one row, and a 200
      instead of a 201 — so a CI job can upload unconditionally. The worker verifies the digest
      after downloading AND on a cache hit, because a truncated transfer reaches `adb install` as a
      corrupt archive and the error it produces names the app, sending whoever reads it to look at
      their own build.

    Two traps found while building it, both of the "the default is against you" kind:

    - **001's `ALTER DEFAULT PRIVILEGES` grants `mfarm_app` UPDATE on every future table.** So the
      new tables arrived with a grant that would have let any tenant mark its own install
      `INSTALLED`, or rewrite the error a failed one reported. 014 REVOKEs first and then grants
      exactly `SELECT, INSERT`. Same class as the PUBLIC EXECUTE default migration 012 had to undo,
      and there is now a test that asserts the UPDATE is refused.
    - **A named volume mounted on a path that does not exist in the image is created root-owned**,
      and the API runs as `node`. The Dockerfile creates `/var/lib/mfarm/apps` and chowns it so the
      volume inherits that ownership; without it every upload fails with EACCES on a deployment
      that looked fine until someone used it.

    APK metadata (package, version, minSdk, label) is parsed out of the binary
    `AndroidManifest.xml` by hand — `apps/api/src/apk.ts`, a zip central-directory read plus an AXML
    parse — rather than trusted from the client or shelled out to `aapt2`, which the control plane
    does not have and should not grow. The fixture generator in `apps/api/test/fixtures/apk.ts`
    writes the same two formats, so both encodings, both compression methods and resource-id-only
    attributes are covered without a megabyte of opaque binary in the repo.

    **NOTHING HERE HAS EVER RUN `adb install`.** The device side is two lines per backend and the
    tests drive a fake, so the first real APK on the lab box is the test that matters — expect the
    usual disagreements about exit codes and `Failure [...]` text. The blob store is also a plain
    directory on the API host, not MinIO, and `mfarm_appstore` is NOT covered by the backup sidecar
    (`deploy/README.md`, Known gaps).



22. **THREE VERBS, A CONSOLE THAT CAN USE THEM, AND THREE BUGS THAT ONLY RUNNING IT FOUND.**
    2026-08-19, migration 015.

    `app_installs` became `app_actions` with a `kind` of install, launch or uninstall, and
    `INSTALLED` became `DONE`. Renaming a table a day after shipping it is only available because 014
    had never been deployed anywhere — that window closes the first time it runs on the box, and it
    was worth spending: a row reading `kind = 'uninstall'` in a table called app_installs, or a
    console showing "INSTALLED" against a Launch button, is the kind of thing that reads fine to
    whoever wrote it and confuses everyone after.

    One pipeline for all three, because each is a job the control plane cannot push, so each needs
    the same delivery, host scoping, fence check and sweep. **Exactly one thing differs and it is
    load-bearing:** only `install` moves bytes, so `GET /apps/:id/blob` demands `kind = 'install'`
    alongside everything else. Without that clause a queued LAUNCH — a job carrying a package name
    and nothing else — widens into read access to the build's contents. There is a test that asks
    with a real worker credential and a real pending launch, and expects 404.

    The console got the Apps tab: upload with progress, the library, and the three verbs per build.
    The **held-device strip** above it is the part that matters. Releasing a device snapshot-restores
    it, so an app exists on a device only while the session holding it is alive; "where did my app
    go" and "which device am I holding" are the same question, and showing only the second would make
    the first inexplicable.

    **`workers/agent/scripts/fake-farm.ts` is why the rest of this entry exists.** It registers two
    devices that record what they were asked to do, so the console and the whole job pipeline run on
    a laptop with no Android anywhere. Everything below was found by clicking through it against a
    real control plane, and none of it was found by 441 passing tests:

    - **Work offered on the FIRST heartbeat of a restart was silently dropped.** `start()`
      heartbeated and only then assigned `this.state`, so the localId->uuid map was empty while that
      response was handled and every reset or action it carried was discarded with "unknown device" —
      for devices sitting right there. It self-healed on the next beat, which is exactly why it
      survived: a restart during a restore just left a device CLEANING ten seconds longer. The
      regression test went from a ten-second timeout to 103ms.
    - **`quarantine_host` had existed since migration 003 WITH NO CALLER ANYWHERE.** Kill a worker
      and its devices stayed READY forever, so the allocator kept handing them out and every session
      on them failed at connect time — the farm reporting full capacity while serving none of it. On
      two devices that is half the fleet turned into a trap. The reaper sweeps for it now, throttled
      to 15s because it is the only fleet-wide WRITE the reaper performs; recovery is registration,
      which is why the device state machine had to learn to leave QUARANTINED as well as enter it.
    - **A UI that had been lying quietly.** `POST /v1/sessions` answers `{session: {...}}` and the
      Devices drawer read id, state and deviceId off the top level, so its toast said
      "Session undefine on  is undefined". Pre-existing; nobody had read it closely.

    Two console lessons worth keeping. Upload goes through XMLHttpRequest because **fetch cannot
    report upload progress**, and a button that goes quiet for two minutes on a 200 MB APK is
    indistinguishable from a broken one. And the two-step Release confirmation keeps its armed state
    in `state`, not on the button: the view re-renders every five seconds from the poll and
    `replaceChildren` throws the node away, so the first version could not survive long enough to be
    confirmed. **Anything a user is halfway through has to live somewhere the poll cannot replace.**

    ~~**Still no interactive device view.**~~ **BUILT 2026-08-19 — see issue 28 and ADR-0007.** What
    this paragraph described as missing now exists and has run on hardware: coturn with per-session
    credentials, the split bind, a signalling relay, and a browser driving a real Android 17 device
    at ~50 fps. `adb install` has also met a real device. Kept as written because it is what was
    true here, and because the second gap it names is the one that turned out to matter least — the
    install path worked first time; the live view is what found four silent defects.

23. **`logcat` AND `recording` ARE ADVERTISED CAPABILITIES WITH NO IMPLEMENTATION.** Found by audit,
    2026-08-19, while writing `docs/E2E_MVP_PLAN.md`. **CLOSED the same day by ADR-0007, both
    halves:** `logcat` is implemented (`captureLogcat`, streamed live to the console) and so is
    `screenshot`; `recording` was DELETED from the declaration rather than implemented, which is the
    half that actually restores ADR-0003's rule. `avd.ts` had the same false claim and got the same
    implementation, because it is eight identical lines and it is what makes the console's log dock
    work for anyone developing against an AVD on a laptop.

    `devices/cuttlefish.ts:177` declares `'logcat'` and `'recording'` in its capability list.
    `DeviceControl` in `workers/agent/src/device.ts` has **no method for either** — there is no
    `captureLogcat`, no `startRecording`, no `screenshot` — and nothing in `agent.ts` collects or
    uploads anything of the kind. `avd.ts` declares `'logcat'` too, with the same nothing behind it.

    This is the one place the codebase breaks its own ADR-0003 rule: a capability is a claim about
    observed state, and these two are configuration. Nothing consumes them yet, so nothing is
    currently broken by it — the console offers no logcat or video control because neither has an
    endpoint. But the failure mode if something starts trusting them is the same one issue 13
    produced for media: a populated UI over a path that does not exist.

    **Either implement them (M3 of `docs/E2E_MVP_PLAN.md`) or stop declaring them.** Do not leave a
    third state where the list is aspirational.

24. **THE DISK SNAPSHOT IS NOT A FAST FARM START, BECAUSE RESTORING IT IS A HOST REBOOT.** Found
    2026-08-19, bringing `mfarm-farm-ready` back up for the first time since it was taken.

    `mfarm-farm-ready` contains both device snapshots, ~4 GB each, which is what made the claim
    below this — restore it and `farm-up.sh` brings the farm to `available: 2` — sound like seconds.
    It cannot be. **Restoring a disk image boots a host, and issue 18 is what cvd reports after a
    host boots:** both groups still recorded, `"status": "Unreachable"`, `start` refused with
    `Selected instance group is already started`. Bring-up then does exactly what issues 18 and 19
    taught it to do — `cvd rm` the ghost, and `discardGroup`
    (`workers/agent/src/devices/cuttlefish.ts:370`) deletes the snapshot with it, because a snapshot
    pins the absolute HOME of a group that no longer exists. So **both baked-in snapshots are
    deleted unread**, and every device pays a 38s cold boot plus a ~4 GB re-snapshot before it is
    schedulable.

    No step in that chain is wrong; each is the correct repair for issues 18 and 19. What was wrong
    is the expectation. **The fast path is per-boot state, not per-image state.** What the image
    genuinely saves is the image fetch, the Cuttlefish build and the host install — everything a
    human would otherwise sit through — and that is still most of a day. It does not save the boot.

    **Untested, and worth ten minutes on the next live box:** the only thing tying a snapshot to its
    group is one absolute path in `snapshot_meta_info.json`. If restore just copies the tree into
    the HOME that file names, rewriting that string to the new group's HOME before
    `start --snapshot_path` would make snapshots survive a rebuild — which turns every host reboot
    back into the 8s path and makes the snapshots in the image worth their 8 GB. **Do not build on
    it before it is observed.** A false positive destroys a good snapshot, which is the same reason
    `snapshotIsStale` (`cuttlefish.ts:411`) refuses to act on metadata it has not read and compared.

25. **A REBOOTED HOST CAME BACK AND THE CONTROL PLANE NEVER TOOK IT BACK — `available: 0` FOR AN
    HOUR WITH BOTH DEVICES RUNNING.** Found 2026-08-19 on the lab box, going to install the first
    real APK. Fixed by migration 016.

        hosts:   QUARANTINED | quarantined_at 09:23:52 | reason "no heartbeat for 90s"
                             | last_heartbeat_at 10:33:07     <-- beating for an hour
        devices: cf-1 QUARANTINED   cf-2 QUARANTINED     GET /v1/devices -> "available": 0
        cvd:     both groups Running, both adb-responsive

    **Three correct behaviours composing into a farm that cannot come back.**

    1. The box boots. The API container starts before the worker has any devices to register, the
       reaper reads a `last_heartbeat_at` from before the reboot, and quarantines the host. Right —
       and the entire point of the fix that added the caller (issue 17's `hostsQuarantined`).
    2. Nothing clears a quarantine except `POST /workers/register`. That was a deliberate design
       decision, written down in `index.ts`: an agent that re-registered whenever Appium flapped
       would repeatedly un-quarantine a host an operator had taken out of service.
    3. **A healthy agent never re-registers.** `agent.ts` skips registration when the stored
       capability fingerprint matches and the beat succeeds — which is issue 22's fix working
       exactly as designed. Restarting the agent changes nothing: same file, same fingerprint, same
       skip. The only exit was deleting `~/.mfarm/agent-state.json` by hand.

    So the recovery path assumed a re-registration that the normal case never performs, and the
    trigger is not exotic — **every host reboot reproduces it**, which is to say every restore of
    `mfarm-farm-ready` (issue 24) starts here.

    **THE FIX IS TO SPLIT THE TWO KINDS OF QUARANTINE BY THEIR EXIT CONDITION**, because they are
    not the same claim. A silence quarantine asserts "this host is not beating", and a heartbeat is
    that claim's own disproof — so the beat lifts it. An operator quarantine asserts a judgement no
    packet can refute, and only a human lifts it. Migration 016 records which one it is in
    `hosts.quarantine_source`, and `clear_silence_quarantine` (called from the heartbeat, source
    re-checked inside the function body per migration 005's rule) is the way back.

    **`devices.quarantined_from` is the non-obvious half.** `quarantine_host` collapses READY,
    OFFLINE, BOOTING and CLEANING into QUARANTINED, and restoring them all to READY would hand the
    next tenant a device whose previous session had ended without a snapshot restore — the exact
    leak CLEANING exists to prevent. So the prior state is recorded and put back. Devices
    quarantined before 016 have NULL there and are deliberately left QUARANTINED: their prior state
    is unknown, and guessing it is the failure the column exists to avoid.

    **Upgrading a database that is already in this state needs one manual recovery**, because the
    stuck rows predate the column: stop the worker, move `~/.mfarm/agent-state.json` aside, run
    `deploy/farm-up.sh`. That forces the registration that has always been the documented cure. It
    is the last time it should ever be needed.

    Two smaller things fell out of it, both worth keeping:

    - **The agent logged its quarantine 360 times an hour** and the fact hid in the noise — every
      line looked like news and the one that mattered was an hour old. It now logs host-state
      TRANSITIONS, including the recovery.
    - **A capability fingerprint answers "has anything changed?", not "does the control plane still
      agree with me?"** Issue 22 fixed the first question; this was the second one, unasked. Any
      cache of "I already told them" should be checked against what they say back.

26. **THERE IS A DEPLOY PIPELINE NOW, AND THE FIRST THING IT FOUND WAS THAT CI HAD BEEN RED FOR TWO
    DAYS.** 2026-08-19.

    The problem it solves is not deployment speed, it is **identity**. Deploying used to mean
    getting source onto the box somehow and running `docker compose build`, so nothing tied a
    running container to a commit and "is my fix live?" could only be answered by reading a git log
    over ssh. Two sessions a day apart could not establish whether they were looking at the same
    system, which is most of why this file kept drifting from reality.

        push to main -> CI -> (green) Release builds ghcr.io/rkcr007/mfarm-api:<sha>
                                   -> deploy/mfarm-deploy.sh <sha> on the box
                                   -> migrate, restart api only, then ASK IT WHAT IT IS

    **`/v1/version` is the piece that matters.** It reports the commit baked into the image at build
    time, when it was built, when the process started, and the last migration applied; the console
    shows the short sha in its header. The sha is baked in rather than read from a checkout, because
    a process reporting the git state of the directory it happens to run in reports the deployer's
    intent, not its own contents. The process start time is there because a redeploy that lands the
    same commit is otherwise invisible.

    **The verify step is not ceremony.** Every deployment mechanism that has bitten this project bit
    it by succeeding quietly while changing nothing — issue 14's dead snapshot path, issue 16's
    absent reset caller, issue 25's quarantine. A deploy that cannot confirm its own sha now fails.

    **What running it found, immediately:** CI had been failing on every push since migration 015,
    because the role-verification step still named `app_installs` and 015 renamed it to
    `app_actions`. Two days of the strongest guard in this repo — the one proving RLS is enforced and
    that the app role cannot write action outcomes — checking nothing, unnoticed because nothing
    consumed the result. **A gate nobody reads is not a gate**, and the fix is not vigilance, it is
    making something depend on the answer: `release.yml` builds only on green, so a red CI now means
    nothing is deployable.

    Three supporting changes, each closing a way the farm used to lose its own state:

    - **The worker is a systemd unit**, not a tmux window. It died with whoever started it and never
      came back after a reboot, so a farm could be healthy at the cvd layer with nothing registering
      it. `journalctl -u mfarm-worker -f` replaces "attach to my tmux".
    - **The box has a read-only deploy key**, so `git pull` works there. It had no GitHub credential
      at all, which is why code used to arrive by `git archive | scp` and why the checkout on the
      box was seven commits behind the branch someone thought they were running.
    - **The address is reserved.** Under sslip.io the hostname IS the IP, so an ephemeral address
      expired the console URL and its certificate together on every stop/start.

    **Not automated on purpose.** Deployment is one command a person runs, because the value of the
    manual step is that somebody decides when the farm changes underneath a running session.
    Rollback needs no plan — images are immutable and tagged by commit, so it is the same command
    with an older sha — but **migrations do not roll back**, and moving code back past one it depends
    on is a decision rather than a command.


27. **THE SPLIT, AND THE THREE VERBS FINALLY MEETING REAL adb.** 2026-08-19, ADR-0006.

    The control plane moved to its own always-on machine (`mfarm-cp`, e2-medium) and the device host
    (`mfarm-lab`, n2-standard-16) now runs only Cuttlefish, Appium and the agent. What that bought,
    in order of how much it was worth:

    **The console stopped being a property of the device fleet's cost.** It is up whether or not
    anything can run a test. The trigger was watching a scheduled 19:00 shutdown take the UI down
    mid-upload, with the operator's reasonable first guess being "it crashed".

    **The worker's data plane left the docker bridge.** It binds `10.160.0.2` now — the internal VPC
    address — because a control plane on another host cannot reach `172.18.0.1`. That was ADR-0005's
    outstanding item and it could not be deferred any longer; colocation is what had made the wrong
    address survivable.

    **Verified across the two hosts, in this order:**

    - A full WebDriver session in **6.7s** — hub on the control plane, gateway/Appium/adb on the
      device host, over the VPC. `deploy/verify-webdriver.mjs`, unchanged.
    - **install, launch AND uninstall, all DONE against real adb** (2s / 11s / 11s). Install crosses
      hosts twice: the job arrives on a heartbeat, and the worker fetches the APK blob from the
      control plane over HTTPS. **Uninstall had never run anywhere before this** — issue 22 shipped
      it with only a fake device behind it.

    Things the migration itself taught, all of which cost time:

    - **Compose file secrets are read by uid 1000 inside the image.** `tar` as a non-root user
      cannot preserve ownership, so the copied secrets came out owned by the login user and the API
      restart-looped on `cat: can't open '/run/secrets/session_signing_key'`. The README warned
      about exactly this; it is worth reading before moving a farm, not after.
    - **`ALTER ROLE mfarm_app` is part of standing up a database, not part of `farm-up.sh`.**
      Migrations create the role with the committed development password; only farm-up reconciled it
      to `.env`, so a control-plane-only host came up with a perfect schema and
      `password authentication failed for user "mfarm_app"`.
    - **A firewall rule with `targetTags` follows the tag, not the address.** Moving the reserved IP
      to the new host left `mfarm-web` on the old one, so the console answered on loopback and timed
      out from the internet — which looks exactly like a broken certificate.

Each of these came from a test failure, not from review. They are the ones most likely to be
re-broken by someone who does not know the history.

**SECURITY DEFINER bypasses RLS — re-implement authorization inside the function body.**
`release_device()` originally filtered on session id alone, so any tenant could kill any other
tenant's session. The RLS policies offered zero protection because the function never ran under them.
Fixed in `005_scope_session_mutations.sql`. Any new definer function must scope by org explicitly.

**Never connect the app as a superuser.** Superusers bypass RLS unconditionally, `FORCE` or not, so
every policy reads as enabled while doing nothing. `db.ts` keeps two pools: `appPool` (`mfarm_app`,
no BYPASSRLS) for all request handling, `systemPool` (owner) for migrations and fleet ops. **Tenant
data must go through `withTenant`.**

**Coalesce positional input, queue discrete input.** Dropping a tap that the user has moved past is
correct. Dropping a keypress means typing "hello" yields "hlo". `dataplane.ts` splits the two.

**Claim an idempotency key before doing the work, not after.** The retry that matters arrives while
the first request is still running, so check-then-do-then-record allocates twice and bills twice.

**Hook order decides whether a defence runs at all.** `@fastify/rate-limit` attaches per route, and
route hooks run after every instance-level `onRequest` hook — so rejecting bad credentials in
`onRequest` left every unauthenticated request unlimited. And the limiter *throws* whatever
`errorResponseBuilder` returns, so returning a response body instead of an `Error` turned every 429
into a 500. Both were invisible because nothing tested the limiter.

**Scope every SECURITY DEFINER mutation by the caller's identity, on BOTH sides of the fleet
boundary.** 005 fixed the tenant-facing pair and stopped. `device_reset_complete()` still filtered on
device id alone, so any worker could mark any other host's device READY mid-restore — handing the
next tenant a device with the previous one's data on it. Metering was worse: a plain INSERT with a
worker-supplied `org_id`, so a worker could bill any org, and could claim an event id ahead of time
so the real usage arrived later and was absorbed as a duplicate. Fixed in `008`, which also makes the
rule structural: the caller's id is in the signature, and the paying org is *derived* from the
session rather than accepted from the request.

**Revoke EXECUTE from PUBLIC, or the grant is not a control.** Postgres grants EXECUTE on every new
function to PUBLIC, so a `SECURITY DEFINER` function is callable by `mfarm_app` the moment it is
created. Never granting it does nothing. `008` revokes, and `ci.yml` now checks.

**The privilege a lock needs is not the privilege a write needs.** `allocate_device` runs
`SELECT max_concurrent FROM orgs WHERE id = $1 FOR UPDATE` to serialise the concurrency-cap check.
It writes nothing, so `GRANT SELECT` looked sufficient — and every allocator test failed with
"permission denied for table orgs", because a row lock requires UPDATE on at least one column.
Granted as `UPDATE (max_concurrent)` rather than table-wide: Postgres only asks for one column, and
that is the column the lock exists to protect.

**A backup is not a backup until a restore has been rehearsed.** `pg_dump` captures a database and
nothing else — roles are cluster-wide, so a restore into a fresh cluster dies on the first `GRANT`
against `mfarm_app`, and the tempting fix (restore everything as the owner) hands you request
handling that bypasses RLS. `pg_restore` also defaults to reporting errors and carrying on, so a
half-restored database exits 0 and reads as success. Both are invisible until the day they are not.
`deploy/backup.sh` dumps globals alongside the data, `restore.sh` uses `--exit-on-error` and
deliberately does NOT pass `--no-owner --no-privileges` (ownership decides whether RLS applies at
all), and `restore-drill.sh` destroys and rebuilds a scratch database in CI to prove all of it.

**A capability is a claim about observed state, not about configuration.** `AUTOMATION_ENDPOINT`
being set made a host advertise `webdriver` with nothing checking anything was listening, so a dead
Appium kept receiving real tenant sessions. Anything that advertises capacity must verify it.

**A valid credential is not evidence that the control plane's picture is still right.**
`Agent.start()` reused a stored worker token whenever the heartbeat succeeded and skipped
registration entirely. Since registration is the *only* writer of capabilities, the drain-and-exit
withdrawal in `index.ts` withdrew nothing: the agent restarted, heartbeated, never re-registered, and
the control plane went on believing `webdriver` was live on a device whose Appium was dead. Fixed by
fingerprinting what registration asserted (`AgentState.registered`) and re-registering when it
changes. **Whenever a stored credential lets you skip a write, ask what that write was also saying.**

**A backward-compatibility fallback can re-create the bug it is compatible with.** The host-level
`automationEndpoint` is resolved by the control plane as the default for any device that names none.
Reporting it on a host where only *some* devices had a server therefore stored one device's URL on
the others — B2 exactly, arriving through the compatibility path. It is now withheld unless every
device is covered by the same URL. Caught by a test, not by review.

28. **THE LIVE VIEW, AND THE FOUR THINGS BUILDING IT FOUND.** 2026-08-19, ADR-0007.

    The console now has a **Launch** screen (pick a build, pick a device profile, start) and a
    bring-up screen whose checklist is derived entirely from real state — session row, app-action
    row, socket — with a percentage rather than a spinner. It hands over to a cockpit with a live
    device view, a control rail on the WebRTC data channel, a logcat dock and screenshots.

    How it reaches the device: the browser's WebRTC **signalling** rides the data-plane WebSocket it
    already holds, and the worker relays those frames opaquely to cvd's operator on loopback. Media
    still never touches the worker (ADR-0005); it negotiates directly, through coturn where a direct
    path does not exist. `deploy/setup-turn.sh` deploys the relay; `deploy/setup-ingress.sh` gained a
    `/dp/*` route so the socket is same-origin behind the console's own TLS.

    **What is verified, and it is more than expected.** `fake-farm.ts` now runs the real `DataPlane`,
    so grant verification, the fence check, `signal-open`, batched logcat, screenshots and the honest
    refusal from a tier with no media source were all exercised end to end in a browser. What has NOT
    run is a negotiation against a real operator — that needs the device host, and two things there
    are asserted rather than measured: the operator's port (1080, not the 8443 `CuttlefishMedia` had
    hard-coded from the `launch_cvd` era) and the device id (`--webrtc_device_id` does not survive a
    snapshot restore, so it is discovered from `GET /devices` and REFUSED rather than guessed when
    two candidates are equally plausible).

    Four defects surfaced while building, none of which a test or a review would have found:

    **A browser-started session could never become ACTIVE.** `session_activate` had exactly one
    caller — the WebDriver hub — so a session opened from the console sat in `ALLOCATING` for its
    whole life. `started_at` stayed NULL, so every duration and lease bar was measured from the
    allocation rather than the attach, and the device never showed as in use. Migration 017 adds a
    host-scoped `session_attach` that the WORKER reports on its existing events channel, because the
    data plane is the only party that observes a client attaching.

    **`index.ts` declared a uuid -> backend map for the data plane and never filled it.** The comment
    beside it described a mapping "taught on first use" that nothing taught. At one device the
    single-device fallback hid it completely; at two, every data-plane connection would have been
    refused as `unknown_device`.

    **The CSP blocked the socket, silently.** `connect-src 'self'` does not match a different port,
    and a blocked WebSocket reaches JavaScript as a bare `error` event with no reason — so a console
    that could never connect looked exactly like a worker that was down. `connect-src` now names the
    one configured data-plane origin when it is not same-origin.

    **A device that cannot stream was losing its whole connection.** `signal-error` was treated as a
    connection failure, which took logcat and input down with the missing video. It is now a distinct
    `nostream` state: attached, driveable, no picture.

29. **THE DOMAIN, THE RESERVED ADDRESSES, AND THREE BUGS THAT ONLY A DEPLOYMENT FINDS.** 2026-08-20.

    `mfarm.dev` was registered through Cloud Domains ($12/yr, auto-renew, expires 2027-08-19) with
    Cloud DNS as authoritative. Both records point at RESERVED addresses, so neither name can drift:

        farm.mfarm.dev -> 34.100.138.213 (mfarm-cp)    console, /v1, the hub, /dp
        turn.mfarm.dev -> 34.100.159.34  (mfarm-lab)   coturn, and nothing else

    **The addresses were the more valuable half.** `mfarm-ip` had been sitting RESERVED and unused
    since the single-box era — billed the whole time, at the *higher* rate GCP charges an address
    attached to nothing — so attaching it cost nothing and removed the ugliest failure this project
    has produced: the device host's IP changed on every stop/start, coturn advertised the old one,
    and the console worked perfectly while video silently never arrived, with an empty relay log
    because nobody ever called it.

    **The CSP got simpler, not more complex.** Under the new domain the live-view socket is
    `wss://farm.mfarm.dev/dp` — same origin as the console — so `connect-src` is back to plain
    `'self'` with no external origin named. That is ADR-0007's design working as intended.

    Three bugs, all found by deploying rather than by review:

    **coturn's `external-ip` does not accept a hostname.** `setup-turn.sh` had started defaulting it
    from `MFARM_TURN_HOST`, which had just become `turn.mfarm.dev`. It would have produced a relay
    that starts cleanly and hands every client an unusable address. The name is resolved first now.

    **`docker compose up -d api` silently serves `:latest`.** It does not set `MFARM_IMAGE`, the
    compose file falls back, and the API comes back on an older build having reported success. This
    trap caught the person who documented it, mid-migration. Fixed where it cannot break anything:
    `mfarm-deploy.sh` writes `MFARM_IMAGE` into `deploy/.env`, which compose reads on its own.
    Removing the `:latest` default instead would break `farm-up.sh` on a fresh box.

    **`CF_RESET_MODE=powerwash` governed the reset path and not the boot path.** `restartExisting()`
    still consulted `snapshotOnDisk()`, so a snapshot left from before the mode was set was restored
    on startup — the farm came up restored, published no display, and lost the live view for exactly
    the reason the mode exists. Now `snapshotOnDisk()` returns nothing in powerwash mode.

    Also: `verify-live.sh` was reporting a green "live view available" for a farm with **no devices**,
    because it grepped an empty response. A check that reports success on no data is worse than no
    check. It now also treats "no devices AND /dp with no upstream" as the normal stopped-device-host
    state rather than three failures, and fails if the API is running a floating image tag.

30. **THE RUN, AND THE THREE COLUMNS IT DELIBERATELY DOES NOT HAVE.** 2026-08-23.

    Migration 020 plus `mfarm:runId` (`docs/EXECUTION_MODEL.md` §4.2). A run is four columns — id,
    org, the caller's name for it, created_at — and everything the Runs screen shows is derived from
    the run's sessions. Three columns that the original sketch had are absent on purpose, and each
    one is easy to add back by someone who has not read this:

    **`ended_at`.** There is no signal that a run is over. The obvious substitute — "the last session
    of the run ended" — is wrong in a way that would be believed, because a sequential suite ends
    every test's session before starting the next: a twenty-test run would be marked finished
    nineteen times before it was. The window is derived (`min(created_at)`, `max(ended_at)`) and the
    number of still-live sessions is reported as a count, which is the only honest signal available.

    **`status`.** WebDriver has no concept of an assertion. Any pass/fail on a run today would be
    inference presented as fact. §4.3 is what makes it knowable, and until then the screen says
    nothing about it rather than guessing.

    **`app_build_id` on the run.** A run's sessions can legitimately name different builds — an
    upgrade test, an A/B — so one denormalised column would silently pick a winner. The build lives
    on the session that installed it, and the run reports `buildCount`, naming a build only when
    there is exactly one. The console shows "2 builds" rather than an em-dash for that case, because
    `build: null` alone reads identically to "installed nothing".

    All three follow 019's rule: a column nothing writes is a claim with nothing behind it.

    Two things worth knowing about the implementation:

    **The unique index is `(org_id, external_id)`, and it is load-bearing rather than tidy.** Run
    names are chosen by the client, and every CI system on earth numbers builds from 1 — two tenants
    both running `mfarm:runId: '412'` is the ordinary case, not the adversarial one. A global unique
    index would have merged their runs, with each org reading the other's session list and no policy
    violated, because both would genuinely own the row they were handed.

    **The rollup is a LATERAL, not a `GROUP BY` over a three-way join.** The join form multiplies
    rows before it counts them, so a run whose sessions each hold several artifacts would report its
    session count times its artifact count — the classic shape of a number that is wrong by a factor
    nobody notices until it is quoted in an invoice.

31. **`req.raw.destroyed` DOES NOT MEAN THE CLIENT HUNG UP, AND TWO FEATURES SHIPPED BROKEN ON IT.**
    2026-08-23. Found on the first hardware run of `mfarm:appId`, not by any test.

    `req.raw` is the IncomingMessage. Its readable side is destroyed once the body has been
    consumed — which Fastify does BEFORE the handler runs — so on a perfectly healthy request it is
    false on entry and **true at the first `await`**, while the client is still waiting for its
    response. Measured over a real socket: `destroyed` true after 50 ms, with
    `req.raw.socket.destroyed` and `reply.raw.destroyed` both still false.

    Both of the hub's long waits used it as their "give up, nobody is listening" predicate:

    * `mfarm:appId` abandoned its install wait on the FIRST poll and reported *"still installing
      after 240s"* having waited about a millisecond. It failed on every session. The message named
      240s because that is the configured timeout, not because anything waited that long — which is
      why it read as a slow device rather than as a bug.
    * `mfarm:queueTimeoutSeconds` returned "no device became free" immediately, so the queue
      capability had **never queued**, on any deployment, since it was written.

    **NO TEST COULD HAVE CAUGHT IT**, and that is the part worth keeping. Every hub test drives
    `app.inject()`, whose request object is not socket-backed: `destroyed` stays false forever
    there. 410 lines of new tests, all green, against a feature that worked zero percent of the time
    in production. `test/webdriver.test.ts` now has one test that binds a real port and speaks HTTP
    over a real socket, and it withholds the install for longer than one poll interval — a worker
    that answers on the first beat cannot tell a working wait from one that gave up instantly.

    The fix is `clientGone(reply)`: the RESPONSE is what tracks the connection. `close` on a
    ServerResponse fires when the response completes or when the connection is torn down early, and
    consulted while the handler is still working — before a byte has been sent — it can only mean
    the second.

    **Both halves are now verified on hardware.** `deploy/verify-runs.mjs` drives `mfarm:appId` and
    `mfarm:runId` against real Cuttlefish (session open in 12.1 s including the install), and
    `deploy/verify-queue.mjs` fills the farm and proves a queued request is still waiting five
    seconds later — promoted after 69 s once a device was freed. Run them after any change to the
    hub's waits; neither can be replaced by a test using `app.inject()`.

    **The general rule, applied across the repo 2026-08-24: never quote a configured limit as if it
    were an elapsed time.** An error that reports a budget describes the configuration; only a
    measurement describes what happened. Four messages did the former and all four now report
    measured time — the hub's install wait and capacity wait, `mfarm app install --wait`, and
    `mfarm run`'s queue timeout. Two of them were reachable with a budget of zero, where the old
    wording claimed a wait that provably never occurred.

    The same edit also split the outcome the waits return. `awaitAppAction` used to answer PENDING
    for both "the deadline passed" and "the caller went away", so the caller could not tell them
    apart and reported a timeout either way — which is precisely what let a one-millisecond wait
    announce itself as a four-minute one. `waitForCapacity` now distinguishes four endings for the
    same reason.

    Diagnosis note for next time: the session row said `ended_at` 43 ms after `created_at` with
    `end_reason = session_not_created`, while the client had been handed a message about 240
    seconds. **Trust the timestamps over the error text.** That gap is what identified this in one
    step after the logs had suggested a device problem.

32. **DEVICE PROFILES — what is and is not verified against real hardware.**
    2026-08-29, with ADR-0016. (a) is now closed; (b) and (c) are open and (b) is the dangerous one.

    a. ~~**The cvd display flag spelling is a guess.**~~ **VERIFIED 2026-08-29** against cvd 1.55.1
       on the lab VM. `cvd create --help` documents `--display0` through `--display3`, taking
       `width` (required), `height` (required), `dpi` (default 320) and `refresh_rate_hz`
       (default 60) — exactly the form `coldBoot` emits. `--cpus` and `--memory_mb` are both real
       and spelled as written. `--displays_textproto` does not exist on this build.

    b. ~~**The Samsung build properties may not survive a reset.**~~ **CONFIRMED BROKEN AND FIXED
       2026-08-29.** They did not survive. The overlay's upper directory is on `/mnt/scratch`, and
       `cvd powerwash` wipes it — directly after a powerwash cf-3 reported
       `ro.product.model = Cuttlefish x86_64 phone 64-bit only` and `ro.product.manufacturer =
       Google`, while its geometry was untouched. Re-application now happens inside `powerwash()`
       exactly as ADR-0016 said it would have to, and is verified on hardware: an agent-driven reset
       logs `re-applied galaxy-s25-ultra identity (SM-S938B)`.

       **The cost is real and measured: a powerwash reset on a profiled device takes ~100s instead
       of ~40s**, because `adb remount` needs a reboot before the overlay is writable and `ro.*`
       properties are read once at init, so the write needs another. Unprofiled devices are
       unaffected.

    c. **QHD+ on SwiftShader is unmeasured.** `docs/RENDER_BASELINE.md` measured 60fps for ordinary
       UI at 720×1280 with no GPU; cf-3 is ~4.9× the pixels through the same software rasteriser.
       Keeping cf-1 unprofiled makes this a same-host A/B rather than a comparison across two farm
       states — run `deploy/verify-render.mjs` against both. Gate: ≥55fps on cf-3, else drop the
       Ultra profile to FHD+ 1080×2340 (which is how Samsung ships it anyway).

    Also unmeasured, and new with four devices: **four concurrent live sessions.** SwiftShader
    rasterises on the CPU, so four streams contend on 16 vCPU in a way two never did.

    The specification numbers themselves are from published sources, **not read off a handset**.
    Density is the one worth confirming with `adb shell wm density` on a real S25: Samsung ships a
    default display-size setting that is not the panel's native ppi, and it is the shipped density
    that decides dp — which is what layout bugs are expressed in.

33. **`AppStore.put` leaves a `.part` file behind when an upload is refused for size — PRE-EXISTING,
    and it makes one test flaky.** Noticed 2026-08-29 while working on something else; **not
    introduced by that work**, and confirmed by running `test/apps.test.ts` five times on a clean
    tree, where *an oversized stream is refused without writing it out* failed 4 times out of 5.

    The `unlink` after the failed `pipeline` IS awaited, so the shape of the bug is a race rather
    than a missing cleanup: `createWriteStream` opens lazily and asynchronously, and an open still in
    flight when the transform throws can recreate the file *after* the unlink has run. The leftover
    is harmless to the product — nothing reads `tmp/` — but it is real, and the test is right to
    object. Left alone deliberately as unrelated scope; it wants a `finally` that unlinks after the
    write stream has actually closed.

34. **THE CUTTLEFISH IMAGE ADVERTISES `arm64-v8a` WITH NO TRANSLATION LAYER BEHIND IT.**
    Found on hardware 2026-08-29 while verifying ADR-0016, and it corrected a claim made in that
    ADR, in the PR, and in the code.

    `adb shell getprop ro.product.cpu.abilist` on the lab image (AOSP 17, build 16102939) returns:

        x86_64,arm64-v8a

    Not `x86_64,x86`. Two separate surprises in one line: there is **no 32-bit x86** — it is a
    64-bit-only image, `ro.zygote=zygote64` — and **arm64-v8a is advertised**, which the code had
    hard-coded a denial of.

    That hard-coded list was shipped in the first cut of the install preflight and would have
    **refused arm64 builds the platform's own PackageManager accepts**, which is the precise failure
    the preflight was written to avoid, pointed the other way. Fixed by reading the list off the
    guest (`refreshAbis` in `cuttlefish.ts`) — a capability is observed state, ADR-0003, in the one
    place this file had quietly stopped obeying it.

    **WHETHER arm64 CODE ACTUALLY RUNS IS STILL OPEN, and the evidence points both ways:**

    * for — `ro.product.cpu.abilist` and `abilist64` both list `arm64-v8a`, and that list is exactly
      what PackageManager matches `lib/<abi>/` against, so an arm64-only APK should INSTALL;
    * against — `ro.enable.native.bridge.exec` is `0`, `ro.dalvik.vm.native.bridge` is empty,
      `/proc/sys/fs/binfmt_misc/` is empty, and no `ndk_translation`/houdini libraries are present.
      Nothing found on the device can execute an ARM ELF.

    The likely truth is that an arm64-only APK installs cleanly and then dies at
    `System.loadLibrary` — a mystery failure moved later rather than removed.
    **SETTLED 2026-12-25 (D128, ADR-0070): it does exactly that** — `UnsatisfiedLinkError … EM_AARCH64
    (183) instead of EM_X86_64 (62)`. The preflight now refuses it by what the device executes. **Settle it with a
    real arm64-only APK**; the sample on the box (`~/bitbar-sample-app.apk`) is pure bytecode and
    cannot answer it. If it is confirmed, the honest fix is a runtime-capability check, not an
    install-time one, and the preflight's message should say "installs but will not run".

35. **A PLAIN `cvd start` DOES NOT REMEMBER THE DISPLAY, AND THE IDENTITY SURVIVES IT — which is the
    worst possible combination to debug.** Measured on the lab VM 2026-08-29.

    cf-3, booted and running at 1440x3120 @ 600, came back from `cvd start --daemon` at
    **720x1280 @ 320** — the image default. Meanwhile `getprop ro.product.model` still answered
    `SM-S938B`, because the properties live in the guest's own overlay rather than in cvd. So the
    device kept calling itself a Galaxy S25 Ultra while rendering at the size of a 2013 phone, and
    the console would have shown the Samsung name and chrome over a 720p stream.

    This contradicts the standing comment in `cuttlefish.ts` that the device configuration comes
    back out of cvd's instance database. That is true for the SNAPSHOT path and false for the plain
    restart. The restart path is what a host reboot takes, and what a worker restart takes whenever
    it finds the group stopped — so this would have fired on the farm's own boot self-heal.

    Fixed by passing the profile's flags to `cvd start` as well as `cvd create`; `cvd start --help`
    accepts the same `--display0`, `--memory_mb` and `--cpus`. Deliberately NOT added to the
    snapshot branch, where the configuration comes from the snapshot and a disagreeing flag would
    give a device whose framebuffer and guest differ about its own size.

    **The general lesson, and the reason both this and issue 34 exist:** for a profiled device,
    every path that brings it up has to carry the profile, and every path that wipes it has to
    restore the identity. They are different mechanisms with different lifetimes — geometry lives in
    cvd, identity lives in the guest — and neither survives what the other survives:

    | | `cvd create` | `cvd start` (plain) | `cvd powerwash` |
    |---|---|---|---|
    | geometry (cvd instance db) | set | **was lost — now passed** | survives |
    | identity (guest overlay) | absent | survives | **wiped — now re-applied** |

36. **A DEVICE'S SHAPE WAS OUTSIDE THE REGISTRATION FINGERPRINT, so it could never be corrected.**
    2026-08-29. The third instance of the same class of bug, and `capabilityFingerprint()` already
    carried a comment warning about it: *"anything not in this fingerprint can never be corrected on
    a host that already exists — it resumes, heartbeats, and keeps advertising whatever it said the
    first time."*

    `devices.model`, `screen`, `profile` and `abis` are written by the registration upsert and by
    nothing else. Until device profiles they could not change on a running host — `model` was the
    constant `cuttlefish` and the other three did not exist — so nothing noticed. ADR-0016 made all
    four mutable and left them out of the fingerprint.

    The symptom: cf-3 was rebuilt at 1080x2340 @450, the guest agreed, the agent had the right value
    in memory, the worker was restarted, and the console kept showing **1440x3120 @600** for as long
    as the capabilities stayed equal. A device whose reported panel disagrees with the one it draws
    is worse than one that reports nothing — the console divides by it to place a tap, so every
    click would have landed in the wrong place.

    **The general rule, now stated three times in three places:** anything the registration upsert
    writes must be in the fingerprint, or it is write-once for the life of the host row. Worth
    checking against the upsert's column list whenever a field is added to it.

## Working notes for whoever picks this up

**Context is cache; disk is truth.** This file, `docs/adrs/`, and the test suite are the system of
record — not any chat transcript. Write a fact down when you learn it, not at the end of a session,
because a summary written late is written with the detail already lost. This file is what makes a
cold start cheap; keep it current or it stops being worth reading.

**Delegate file-heavy work to subagents.** They have their own context windows, and only their
report comes back. Four agents built this batch in parallel for roughly the cost of reading four
reports.

**Give parallel agents disjoint file ownership and one database owner.** See constraint 6 — a second
agent running a DB-backed suite will corrupt the first's run.

37. **A STRING WHERE `h()` WANTED AN OBJECT KILLED EVERY SESSION IN PRODUCTION, AND 991 TESTS SAID
    IT WAS FINE.** 2026-08-29.

    `paintFrame` drew the side buttons with `h('span', { style: `top:${b.topPct}%;…` })`. `h()`
    writes styles as `Object.assign(node.style, value)`, so a STRING there is spread across the keys
    `0`, `1`, `2`… A real `CSSStyleDeclaration` answers that with

    ```
    TypeError: Failed to set an indexed property [0] on 'CSSStyleDeclaration'
    ```

    thrown out of `paintFrame` -> `stagePanel` -> `screenCockpit` -> `render`. The cockpit therefore
    threw partway through building its tree on EVERY session, on the one screen the product is
    about. The visible symptom was not an error: the page rendered blank, then the live view sat at
    "Negotiating the media connection" forever, and the session stayed `ALLOCATING` for its whole
    life — because `session_attach` (migration 017) is reported by the worker when a client attaches,
    and the client never got far enough to attach. **Three layers of honest-looking status, all
    downstream of a `TypeError` nothing surfaced.**

    Only the side buttons take this path; the cutout and the frame use `setProperty`, which is why
    the panel drew its body and its punch-hole and lost only the code after them.

    **WHY THE SUITE WAS GREEN, which is the part worth keeping.** Two independent blind spots, and
    either one alone would have hidden it:

    a. **`dom-shim.ts` modelled `style` as a plain object**, and `Object.assign({}, 'abc')` succeeds —
       it just produces `{0:'a',1:'b',2:'c'}`. The one CSSOM behaviour that distinguishes a real
       declaration from a bag of properties was the one the shim did not have. It now throws on an
       indexed write. That is not CSSOM support and does not pretend to be; it is a single guard
       against a mistake the shim was previously blind to by construction.

    b. **The profiled-cockpit test set `state.sessionDetail`, a key that appears NOWHERE in
       `console.js`** — the cockpit reads `state.detail`. So the test spread `undefined`, rendered the
       UNPROFILED `dev-1`, and asserted `dev-body` and `dev-cutout`, both of which are built once
       with the panel and exist for every device, profiled or not. It was green because it asserted
       two things that are true of everything, about a device it never loaded.

    **THE GENERAL LESSON, and it is not "add a test".** An assertion that holds for the fallback path
    cannot detect that you are on the fallback path. `dev-body` and `dev-cutout` were the wrong
    things to assert precisely because they always exist; `dev-btn-right` was the right one because
    it exists ONLY when `chromeFor` matched a real profile. When a feature has a graceful fallback,
    at least one assertion has to be false in the fallback — otherwise the test passes hardest
    exactly when the feature is not working.

    Both halves are fixed, and reverting the one-line source bug now fails the suite with the real
    browser's error text.

38. **THE SAMSUNG IDENTITY IS GONE, AND THE RESET GOT 2.5× FASTER BECAUSE OF IT.** 2026-08-29,
    ADR-0017.

    `MFARM_PRODUCT_DIRECTION_AND_DEVELOPMENT_RESET.md` replaced the imitate-a-handset direction with
    an MFARM-owned one. `cf-3` and `cf-4` are now **MFARM X1 Pro** (1080×2340 @450, 384dp) and
    **MFARM X1** (1080×2340 @480, 360dp). Profile ids are `mfarm-x1-pro` and `mfarm-x1`.

    **WHAT WAS DELETED:** `props` and `identityProps` from `profiles.ts`, `applyProfileProps()` from
    `cuttlefish.ts`, `workers/agent/src/bin/profile-props.ts`, `deploy/apply-device-profile.sh`.

    **THE NUMBER THAT MATTERS.** A powerwash reset on a profiled device measured **~100s**; it is now
    **~40s**, the same as an unprofiled one. All of that difference was two reboots spent rewriting
    build properties that `cvd powerwash` had just wiped. Confirmed on hardware before the change —
    the worker logged `[cuttlefish] cf-3: re-applied galaxy-s25-ultra identity (SM-S938B)` 101
    seconds after the reset began.

    **THE RULE THAT SURVIVES THE DELETION, and the reason this entry exists at all:**

    > Anything a profile needs must be a **BOOT FLAG**, never a guest edit.

    Geometry survives a powerwash because it lives in cvd's instance database. Guest edits do not,
    because they live in an overlayfs on `/mnt/scratch` that the wipe clears — and this farm runs
    `CF_RESET_MODE=powerwash`. Any future profile field that cannot be expressed as a `cvd` flag is
    signing up for a re-application step on every single reset. That is what the deleted code was.

    **OPERATIONAL — this WILL bite an existing farm.** `CF_PROFILES` still naming `galaxy-s25-ultra`
    now **fails the agent at startup**. That is deliberate and tested: the alternative is the device
    booting unprofiled at 720×1280 while the console shows it as an X1 Pro, which is only ever
    discovered by someone puzzling over a screenshot. Fix `deploy/.state/worker.env` and restart.

    No migration. `model` and `profile` are both inside `capabilityFingerprint()` (issue 36), so
    every device re-registers on worker restart and the rows correct themselves.

    **WHAT DID NOT CHANGE, deliberately:** geometry, RAM and cores. Those are measured, and
    `--memory_mb`/`--cpus` only apply on a COLD BOOT — so holding them makes this a re-registration
    instead of a rebuild of every instance. The direction document's larger RAM figures need a
    recreate window. Its "120Hz-class display" is not adoptable at all: the render baseline is
    measured against 60Hz vsync, and 120 would report jank belonging to SwiftShader rather than to
    the app under test.

    **The ABI preflight stays** and its justification changed. It was introduced as the counterweight
    that made claiming a Samsung name defensible. The name is gone; the x86_64 wall is not, because
    it was never caused by the name. See issue 34, still open.

---

## Next session — pick up here

Rewritten **2026-09-06**, cold-start first. Everything below is verified unless it says otherwise.

### Where things stand

`303585f` / migration 038 / ADR-0027. **1441 tests green.** Both boxes and the serving image are on
`main` — `./deploy/check-deployed.sh` is what says so, and it is the first thing to run.

**The console's defect register is empty**: twenty-five recorded, twenty-five closed. Read that as a
statement about the list rather than about the console — every one was found by USING it, none by
the suite, and the next hour of use is what says whether it is really empty.

**The fleet is four Cuttlefish devices plus one physical `SM-S918B`, which is quarantined** behind a
machine that has not beaten since 2026-08-29. Nothing is wrong with the code path;
`npx @mfarm/agent` on that machine re-registers it. That machine is not something this repo reaches.

**The direction, unchanged:** `MFARM_PRODUCT_DIRECTION_AND_DEVELOPMENT_RESET.md` replaced the
imitate-a-Samsung direction with an MFARM-owned one, and **ADR-0017 supersedes ADR-0016**. The
devices are `MFARM X1 Pro` (384dp) and `MFARM X1` (360dp). Nothing pretends to be a handset somebody
else makes.

**What to pick up**, in order, is `docs/INDEX.md` §11. The short version: whether a four-device farm
goes in front of a second team is still the only question that matters; deploy is still manual and
is the largest operational gap; and the handset is one command away from being back in the fleet.

### Bring the farm back

```bash
./deploy/farm-online.sh     # starts both machines, re-points the media relay
./deploy/farm-check.sh      # waits for the devices, reports what is actually live
```

`mfarm-cp` is already running, so in practice this is starting `mfarm-lab`. Budget ~3 minutes: the
four devices restart sequentially at ~30s each.

### Do these first, in this order

1. ~~**PUSH THE DEMO APK THROUGH AN INSTALL.**~~ **DONE 2026-08-31 — issue 39.** A real 272 MB
   customer build (`com.alaanpay.spender.staging`) went upload → install → launch → interact with no
   special handling, at `primaryCpuAbi=x86_64` and no native-load failures. **The demo is not
   blocked.** Note what this did and did not prove: the APK is a fat APK carrying x86_64, so issue
   34 was SIDESTEPPED, not fixed — an arm64-only build would still fail. Do not re-run this to
   "check arm64"; it does not test that.

2. ~~**PORT THE LIVE VIEW INTO THE NEW CONSOLE.**~~ **DONE 2026-09-02 — ADR-0022.** `/app` now
   streams. Start a session on a device and the screen inside the chassis is the real device, with
   working taps, drags and keyboard.

   **It was not ported. It is SHARED.** `live.js` says of itself that it is the only place in the
   repo that knows Cuttlefish's signalling vocabulary, so the React console imports that exact file
   rather than reimplementing it — Vite bundles it, the old console keeps loading it unbuilt, and
   the two cannot drift apart. `live.d.ts` became a real declaration to make that possible; it used
   to type every method as `unknown` via an index signature.

   What React owns is only WHEN the connection exists, in `liveController.ts`, because effects run
   twice in development, re-run on any dependency change, and do not run when a tab closes. That is
   a leak per device opened, against `MAX_CHANNELS_PER_HOST` = 32.

   **Two things this found that were not in the plan:**

   * A refused grant reported "Disconnected." instead of the worker's actual reason. Closing the
     dying session on the retry path delivered `live.js`'s synchronous `onState('closed')` back into
     the live callback and overwrote the `failed` detail. Found by the real-socket test, invisible
     to a fake, mutation-checked.
   * `pagehide` now closes the channel. ADR-0021 pinged both ends of the AGENT tunnel and
     deliberately left browser channels unpinged; the old console got away with it because a page
     navigation tears its socket down. A single-page app has no such backstop.

   **A THIRD THING, found only by measuring on hardware:** the stage was letterboxing the video
   inside its own element, so taps were off by the crop. `stage.css` put the aspect ratio on the
   device BODY and then inset a uniform bezel — 360×640 minus 10px is 340×620, which is ratio 0.5484
   against the panel's 0.5625. Its comment claimed the opposite ("the bezel is a padding so the
   screen box inside it stays exactly the panel's aspect ratio — a border would eat into it"), and
   padding does precisely what that sentence says a border would. Fixed by moving the ratio onto the
   SCREEN; re-measured on the live stream at 349×620, ratio 0.562903 vs 0.5625.

   **The check that catches it, because no unit test can:** on a live stream, compare
   `videoWidth/videoHeight` against `offsetWidth/offsetHeight`. A delta over ~0.001 means every tap
   is wrong by the crop. `aspectRatio()` was correct throughout — the distortion is in the CSS box
   model, downstream of every number a Node test can reach.

   **Measured 2026-09-02 on `farm.mfarm.dev/app`:** 49–50 fps, 2520 kbit/s, 35 ms, direct `host`
   path, **zero console messages** across load, negotiation, streaming, taps and release. Gallery
   opened from a tap on its icon; the navigation bar went back.

   **Still on the old console:** logcat, the inspector, screenshots, the app workflow. A cutover is
   still one line in `ui.ts`'s allowlist, and it should not happen until those land.

   **Read "port" as a verb.** A 2026-09-02 brief read this line as a port *number* collision and
   asked for the console and live view to be put behind one external origin. They already are, and
   the audit that established it found a different, real bug — see item 31 below.

31. **THE LIVE VIEW WAS OFF BY DEFAULT, AND THE INGRESS DISAGREED WITH THE API.** 2026-09-02,
    ADR-0007 amended.

    `browserEndpoint()` returned null unless `DATA_PLANE_PUBLIC_BASE` named an absolute `wss://`
    origin. Two deploy scripts disagreed with that: `setup-ingress.sh` proxies `/dp/*` on the
    console's own TLS name and has since ADR-0007, while `docker-compose.prod.yml` passes the
    variable through with an **empty default**. So the ingress was routing the live view while the
    API told the browser no route existed — and on a **tunnelled** host it went further and refused
    the session outright, releasing the device. The one configuration the deploy scripts actually
    produce was the one that could not allocate.

    The fix is a same-origin relative path: `new WebSocket('/dp/<id>')` on an HTTPS page resolves to
    `wss://<this console>/dp/<id>`, which is the exact url the ingress already listens for. No
    configuration, `connect-src 'self'` unchanged, no second port. `DATA_PLANE_PUBLIC_BASE` still
    wins where set and keeps its one real use — reaching a worker **directly** on its own host and
    port, which is what a laptop running the API and a fake farm has.

    **There was never a port collision.** One external listener (Caddy :443), one origin. That was
    audited before anything was changed; `test/single-origin.test.ts` now pins it, including that
    `/dp/*` answers 426 rather than 404 and takes no credential.

32. **A RESET THAT COULD NEVER SUCCEED RETRIED FOREVER.** 2026-09-02, ADR-0019, migration 032.

    The heartbeat re-offers every `CLEANING` device on every beat — the thing that makes a missed
    reset self-healing, and an unbounded retry loop. A device whose reset always throws was offered
    again ten seconds later for the life of the process, silently out of the pool.

    Now bounded: three counted attempts, then an **ESCALATED** condition that stops the offers and
    needs an owner or admin to clear (`POST /v1/devices/:id/clear-reset-escalation`).

    **An attempt is not a heartbeat**, and that is the whole design. Counting per offer would make
    the budget a function of beat frequency — six beats a minute burns three attempts in thirty
    seconds, and a slow-but-working powerwash (40–80s measured) would escalate mid-success. An
    attempt is counted when a reset has been *outstanding too long*, on the reaper's clock.

    **Escalated is NOT quarantined**, and this is the part most likely to get "fixed" wrongly later.
    `CLEANING` already means unallocatable, which is what an escalated device must stay. Quarantining
    would also stop the resets that are the only thing which could fix it — a state the device could
    never leave.

33. **ONE USER REQUEST IS ONE USER ATTEMPT.** 2026-09-02, ADR-0020, migration 033.

    There was **no double-counting bug**: the CLI's retries are idempotency-keyed and reset recovery
    happens after the session stopped metering, so the invariant held by absence. What was missing
    was the ledger — `session_attempts`, one row per attempt, `origin` of `user` or `infra-retry`.

    The invariant is a **partial unique index**, not a convention: a second `origin = 'user'` row on
    one session is a constraint violation at the moment somebody writes the code that would cause
    it. `test/attempts.test.ts` asserts the *refusal*, because a test that only checked the counter
    would pass against an implementation that never wrote a second row for an unrelated reason.

    **Not billing.** `metering_events` and `usage()` are untouched; `device_seconds` is still what a
    tenant consumed. `GET /v1/account/usage` returns both, kept apart.

    **No `test-failure` outcome exists**, deliberately. The farm cannot see an assertion fail, so it
    may not claim one, and `record_infra_retry` raises on anything that is not an infrastructure
    failure — §34 in code, so nobody can quietly retry a failed test into a false green.

3. **Instrument latency in the product.** There is still no number for input-to-photon or for
   capture+encode on the host, and §13 and §24 of the direction document both ask for them. The
   receive path IS measured (below) and is not where the remaining latency lives.

### Numbers measured 2026-08-29, so nobody re-derives them

| | |
|---|---|
| Live stream | 50 fps, 1080×2340, VP8 |
| Network RTT | 30–35 ms, direct (srflx), no TURN relay |
| Jitter buffer | **18.7 ms** |
| Decode | 6.3 ms per frame |
| Frames dropped / lost / freezes | 0 / 0 / 0 |
| Reset (powerwash) | ~40 s, down from ~100 s |
| Data-plane socket open | 124 ms |
| Host | 16 vCPU, 62 GB, 106 GB free, load 0.52 with 4 devices idle |

**`playoutDelayHint` is NOT the lever it looks like.** The expectation was a 100–200ms jitter
buffer; it measured 18.7ms, so that change is worth ~10ms and not the 150 it was budgeted at.

### Traps that cost time on 2026-08-29

- **`systemctl stop mfarm-worker` takes every Cuttlefish instance down with it.** The worker owns
  the device lifecycle. Reset through the product (*Release & reset*), never by stopping the worker
  to reach `cvd`. Full note in `docs/RUNBOOK.md`.
- **`cvd` must run as the user that owns the host config**, and `cvd fleet` on 1.55.1 frequently
  dies in its own gflags XML parser. Neither means the fleet is unhealthy.
- **Navigating to the same `#/hash` URL does not reload the console.** A stale DOM looked exactly
  like a state bug for several minutes. Use a real reload.
- **The devices cannot be pinned by the allocator.** To reset a specific one, allocate every device
  and release them all.
- **The test suite needs Postgres on 5433, not 5432.** `apps/api/docker-compose.yml` maps
  `5433:5432` deliberately, to dodge whatever is on the default port. If it is not running, roughly
  a dozen tests in `account.test.ts` fail with RLS and password assertions that look like a real
  regression and are not — the underlying error is `ECONNREFUSED ::1:5433`, several screens down in
  the output. `npm run db:up --workspace apps/api` then `npm run migrate --workspace apps/api`.
  A container on 5432 belonging to some other project is a red herring; check the PORT, not the
  presence of a Postgres.

### The rule that keeps being paid for

> An assertion that holds on the fallback path cannot detect that you are on the fallback path.

Three separate bugs on 2026-08-29 shared this shape. When a feature has a graceful fallback, at
least one assertion must be **false** in the fallback — otherwise the test passes hardest exactly
when the feature is broken. See issues 37 and 38.

### Still open

- **Issue 34** — arm64 advertised with no translation layer. Item 1 above.
- ~~**Issue 33** — `AppStore.put` leaves a `.part` file on an oversized upload.~~ **CLOSED** —
  `appstore.ts` unlinks the temp file in the `catch` around the pipeline, which is the path a
  `BlobTooLargeError` takes, and again on the empty-upload and already-stored branches.
  `test/apps.test.ts` → *“an oversized stream is refused without writing it out”* asserts the `tmp`
  directory is **empty** afterwards rather than asserting the rejection alone — the rejection was
  always there; the leak was the bug. Worth keeping that assertion: this path is reachable by
  anyone holding a key, so a leak here is a disk-fill primitive.
- ~~**Touch accuracy has no test coverage.**~~ **COVERED 2026-09-02** by
  `apps/console/test/tap-mapping.test.ts`, which drives `live.js`'s real `attachInput` with a fake
  element whose geometry the test sets, so the zeroed `getBoundingClientRect` in the old DOM shim is
  no longer in the way. 18 tests: scaling up and down, truncation, the far corner, a tap before the
  first frame (sent at the origin, deliberately, rather than dropped), multi-touch, drag capture and
  inspect mode. Mutation-checked — making `scale()` consult `offsetHeight` fails 8 of them.

  **What is still uncovered:** the mapping is verified, the LAYOUT feeding it is not. The scale is
  only right while the element does not letterbox, which is why the stage draws the panel the worker
  reports (ADR-0022); nothing tests that in a real browser. Hardware verification is what covers it.
- ~~**A crashed client holds its device for the full 30-minute lease.**~~ **CLOSED 2026-09-01 by
  migration 029** (`63bed33`), and verified on hardware the same day — see *“An abandoned client no
  longer holds its device for thirty minutes”* near the top of this file for the measurement
  (device reclaimed **649.8s** after the client vanished, against the real 600s production
  default). The fix was the sweep this bullet asked for: `reap()` now calls
  `expire_idle_webdriver_sessions()` every tick, keyed on the `last_command_at` that migration 006
  had been indexing for a query nobody had written.

  Three properties to preserve if this is ever touched, all pinned by `test/allocator.test.ts`
  → *“idle WebDriver sweep”*:

  * **It runs BEFORE `promote_queued`.** Ending the session is what lets the org's concurrency cap
    fall, and the cap is what gates promotion — sweeping afterwards leaves the queue blocked for an
    extra tick.
  * **The device goes to CLEANING, never straight to READY.** This path exists for sessions that
    ended badly, which are the ones most likely to have left data behind.
  * **A session with no `webdriver_sessions` row is left alone.** `mfarm run --no-webdriver`
    produces no commands at all, so every such lease looks permanently idle and would be swept
    instantly; its lifecycle belongs to the CLI (ADR-0002 decision 4).

  `WEBDRIVER_IDLE_TIMEOUT_MS` defaults to 600s and must stay above the longest single COMMAND — not
  the gap between commands — and above the client's own `appium:newCommandTimeout`. Direction
  document §14.

  **This bullet outlived its fix and sat here contradicting the entry above it.** If an item in this
  list names the migration that would fix it, check whether that migration shipped before believing
  the item.
- **Video recording is not built** — still the largest genuinely-new build in the direction
  document, and §27 means the button cannot exist until the recorder does. **Reworded 2026-09-02:
  this used to read “`recording` is a capability string nothing implements”, which is no longer the
  defect.** The string is gone — `cuttlefish.ts` advertises `screen-stream`, `input-datachannel`,
  `app-install`, `logcat`, `screenshot`, `ui-hierarchy` and nothing else, with a comment saying it
  “comes back when `startRecording` does”. That was ADR-0003 being applied correctly: a capability
  is observed state, so an unimplemented one is removed rather than left as a claim. The gap is the
  recorder itself. `docs/EXECUTION_MODEL.md` §4.4 has it costed — record on the HOST reusing cvd's
  existing WebRTC encode, keep only sessions that reported a failure, 10–15 fps at ~500 kbps — and
  names the one thing still unmeasured: what `screenrecord` costs against the Flutter canvas
  workload. Recording everything fills `mfarm-cp`'s disk in **~1.3 days** at two devices saturated.
- **Exploratory testing pays better than building right now.** One hour of using the console as a
  user found five real defects (issue 42) — more than the preceding week of building it. Do a pass
  before starting the next feature, and force `document.hidden = false` first (issue 41).
- **GPU is deferred by decision**, not blocked by engineering. It is a GCP billing-tier conversion.
  Cost of deferring: continuously-painting apps stay at 30fps with ~1.35s frozen frames.

39. **THE ARM64 QUESTION IS ANSWERED FOR A REAL APP, AND ISSUE 34 IS SIDESTEPPED RATHER THAN
    FIXED.** 2026-08-31.

    A real 272 MB customer build — `com.alaanpay.spender.staging`, the Alaan expense app — went
    upload → install → launch → interact on `cf-1` with no special handling:

    | | |
    |---|---|
    | upload | HTTP 201 in 24.7s (11 MB/s) |
    | install | succeeded in 7s |
    | launch | succeeded |
    | on screen | the app's real login screen, interactive |
    | crashes / ANRs | none |

    **WHY IT WORKED, and the distinction that matters.** The APK is a FAT APK: it ships
    `arm64-v8a`, `armeabi-v7a` AND `x86_64`, 15 native libraries each. The platform chose
    `primaryCpuAbi=x86_64`, ART compiled to `oat/x86_64/base.odex`, and Firebase Crashlytics — a
    real native SDK — initialised without an `UnsatisfiedLinkError`.

    **So issue 34 is NOT closed. It was never reached.** The farm still advertises `arm64-v8a` with
    no translation layer behind it, and an arm64-ONLY APK would still install and then die at
    `System.loadLibrary`. What this proves is narrower and more useful than "arm64 works": a
    normally-built Android release carries x86_64 and runs here natively. Most production builds do.
    The ones that do not are the ones the preflight in `apk.ts` exists to refuse by name.

    Do not let a future reader conclude from this entry that arm64 execution was demonstrated. It
    was not. It was avoided, correctly.

40. **`replaceChildren` STRINGIFIES `null`; `add()` SKIPS IT — AND THE SHIM SIDED WITH `add()`.**
    2026-08-31.

    Every session on an unprofiled device (`cf-1`, `cf-2`, any physical handset) drew the literal
    word **`null`** under the device toolbar. `paintToolbar` ends with

    ```js
    hasChrome(device) ? toolBtn('phone', …) : null
    ```

    passed straight into `st.toolbar.replaceChildren(...)`. `add()` filters null; `replaceChildren`
    is a NATIVE method that converts every argument with `String()`, so the conditional child became
    a text node reading `null`.

    **The same shape as issue 37, twice over.** First, a helper that handles the edge case is
    bypassed at one call site — and `paintOverlay` at `console.js:2130` ALREADY carried
    `.filter(Boolean)`, which means somebody hit this before and fixed only the site in front of
    them. Second, `dom-shim.ts` skipped null in `append()` — copying `add()`'s behaviour rather than
    the DOM's — so the suite could not see a null that a browser renders.

    **A shim that is kinder than the platform does not fail safe; it fails silent.** That is now
    two production defects from the same cause: the indexed-style crash in issue 37, and this. The
    shim now stringifies the way the DOM does, and a new test asserts NO screen renders the words
    `null` or `undefined` — across every screen, not just the toolbar, because the next one will be
    somewhere else.

    Found by looking at a real session, not by a test. That is the third time in three sessions.

41. **TWO SCREENS DISAGREED ABOUT ONE DEVICE — AND ONE "DEFECT" I REPORTED WAS MY OWN TEST RIG.**
    2026-08-31, from an exploratory pass.

    **THE REAL ONE.** The Launch picker counted `READY` as free and lumped EVERYTHING ELSE under
    `N busy`. So a QUARANTINED handset — one that failed health checks and is never scheduled —
    displayed as `1 busy`, inviting a tester to wait for a device that was never coming. The Health
    screen, reading the same API, correctly said `Quarantined`. Two screens, same data, different
    stories.

    Fixed by counting what RESOLVES ON ITS OWN (`RESERVED`, `SESSION_ACTIVE`, `CLEANING`, `BOOTING`)
    separately from what needs somebody to intervene (`QUARANTINED`, `OFFLINE`, `EVICTED`). The
    latter now reads `N unavailable`, and the launch caption says "a session would wait forever"
    instead of "you will be queued".

    Worth a test because **the failure is a WORD, not an error**: everything renders, nothing
    throws, and the screen is confidently wrong.

    **THE ONE THAT WAS NOT REAL, recorded because the mistake is instructive.** In the same pass I
    reported that the session badge reads `Allocating` while the API says `ACTIVE` — permanently,
    beside a `LIVE · 50 fps` pill. I measured it for 27 seconds and it never corrected.

    It was my automation. `startPoll` opens with `if (document.hidden || !state.me) return;`, and a
    Chrome window driven by CDP reports `document.hidden === true` even while `hasFocus()` is true
    and screenshots render fine. So the poll never ran and NOTHING on the page refreshed. Proved by
    redefining `document.hidden` to false: the badge corrected to `Active` within four seconds and
    stayed correct.

    **THE LESSON, which is not "be careful".** A headless browser is not a user, and the difference
    is not only timing — it changes the VISIBILITY API, which real code branches on. Anything
    measured through automation that depends on a poll, a timer, `requestAnimationFrame`, or
    `IntersectionObserver` is suspect until it has been checked with visibility forced on. The same
    rig also broke an input-latency probe earlier in the week for the same underlying reason
    (rAF throttling), and I did not connect the two at the time.

    Before reporting a UI defect found by automation, force visibility and re-measure. Two of the
    findings in that exploratory pass survived that check; one did not.

42. **FIVE DEFECTS FROM ONE EXPLORATORY PASS, AND THE THREE THAT SHARE A CAUSE.** 2026-08-31.

    An hour of using the console as a user found more than the previous week of building it. All
    five are fixed; what is worth carrying forward is that three of them are the same mistake.

    **a. Apps had no names.** Every build showed as `com.alaanpay.spender.staging`. `android:label`
    in a normally-built app is `@string/app_name`, a TYPE_REFERENCE into `resources.arsc`, and the
    parser answered null for references with sound reasoning — rendering `@0x7f130023` helps nobody.
    The reasoning was right; the CONSEQUENCE went unexamined. Almost nothing hardcodes its own name,
    so the null branch was not an edge case, it was every real app.

    **b. Rotate never worked.** `/vendor/bin/cuttlefish_sensor_injection` ABORTS on this image —
    the sensors HAL does not implement `DATA_INJECTION` and the tool answers that with a CHECK. Now
    `wm user-rotation lock`. Note the fix does NOT force `fixed-to-user-rotation`: the launcher is
    portrait-locked and a real phone would not turn either, so rotate reads the rotation back and
    explains whose decision it was rather than showing a layout the app never ships.

    **c. A failed command tore down a working stream.** `case 'error'` failed the whole live view on
    every error frame, justified by a comment claiming the worker closes the socket after each one.
    It does not: `device_error` and `input_overrun` both keep it open. Worse than it looks —
    `input_overrun` fires when a device is BUSY, so the harder somebody used the farm the more
    likely it was to drop their video. Fixed by letting the SOCKET decide rather than enumerating
    fatal codes, which is a list that goes stale the moment the worker adds one.

    **d. Two screens disagreed about one device.** The Launch picker called a QUARANTINED handset
    `1 busy` while Health, on the same API, said `Quarantined`. "Busy" tells a tester to wait for
    something that is never coming.

    **e. Raw logcat.** 37% of one real session's lines were a single system service retrying. §17
    says do not dump raw logcat; it was dumping raw logcat.

    ---

    **THE SHARED CAUSE, in (a), (c) and the `SUCCEEDED` fixture below: A COMMENT THAT WAS TRUE WHEN
    WRITTEN AND STOPPED BEING TRUE, WITH NOTHING CHECKING IT.**

    Each of those three has a well-argued comment above it explaining why the code is right. Each
    argument is internally sound. Each describes a world that no longer exists — the parser's "a
    reference is unresolvable" (it is resolvable, with the resource table beside it), the socket's
    "refusals are terminal by construction" (two paths are not). **A confident comment is not
    evidence, and this codebase's comments are good enough to be believed without checking.** When
    one states a fact about ANOTHER component's behaviour, that fact needs a test, or it is a
    rumour with good grammar.

    **A FIXTURE DESCRIBING AN IMPOSSIBLE STATE, found while fixing (e).** The shared console seed
    used `state: 'SUCCEEDED'` for app actions. That value has never been emitted — migration 015
    renamed `INSTALLED` to `DONE`, and the enum is PENDING/DONE/FAILED. So `installedOn()` found
    nothing in every test using that seed, and every assertion about an installed build passed
    against an empty answer. Third occurrence of this shape after `state.sessionDetail` (issue 37):
    **a fixture keyed on something the product does not have is not a weak test, it is a test of
    nothing that reports success.**

    **AND ONE I GOT WRONG.** See issue 41: I reported the session badge as permanently stale. It was
    the automation — CDP-driven Chrome reports `document.hidden === true`, and the console's poll
    returns early on exactly that. Forcing visibility, it corrects in four seconds. Two findings from
    the pass survived that re-check; one did not.

43. **FAILURE INJECTION FOUND WHAT 1022 GREEN TESTS COULD NOT — AND THREE OF THE FOUR MISTAKES WERE
    IN THE CHECKS, NOT THE PRODUCT.** 2026-09-01.

    `deploy/verify-failure.mjs`. Two scenarios built (`abandon`, `appium`), one designed and not yet
    run (`cprestart`). The product findings are in the dated entry at the top of this file. What is
    recorded here is how nearly each one was reported wrong, because the pattern repeated four times
    in a single afternoon and it is the same pattern each time: **an assertion that cannot come out
    both ways.**

    - **`pkill -f appium` kills its own SSH session.** The remote `bash -c` cmdline contains the
      pattern, so pkill matches itself. It surfaces as `ssh exited with return code [255]` and reads
      exactly like a connectivity fault — gcloud even suggests `--troubleshoot`. Use `[a]ppium`, and
      bracket EVERY occurrence in the command, including one in an unrelated `grep` at the end of
      the same script. That second literal cost a second run.

    - **`grep -c` exits 1 when the count is zero,** so `execFile` rejects in exactly the case the
      scenario exists to detect — appium successfully killed. Reported "the injection did not take"
      on runs where the injection had worked perfectly. `|| true` is load-bearing.

    - **Killing Appium once proves nothing.** The supervisor has all four servers back in ~8s and
      the heartbeat is 10s, so the outage closes inside one reporting interval and a poller sees an
      unbroken farm. This produced a confident "ADR-0003 is violated" against a farm behaving
      correctly. An injection must outlast the OBSERVATION interval, not merely happen. The real
      finding was only reachable by holding Appium down across several beats and then asserting on
      the CONSEQUENCE — asking for a session — rather than on the capability.

    - **"Farm recovered" passed in 0.125s** because killing Appium never takes a device out of the
      pool: `available` stayed non-zero throughout, so the check was already true before recovery
      began. Recovery has to be measured on the thing the injection broke. Corrected, it measures
      **109.6s**.

    The rule this repo already had — *an assertion that holds on the fallback path cannot detect
    that you are on the fallback path* — generalises: **an injection test is only as good as its
    ability to fail.** Write the negative assertion first and prove it goes red before trusting the
    green.

    One scenario also **took the farm down for ~2 minutes** (`available: 0`), which is why `appium`
    is classified disruptive and is not in the default set. That is correct behaviour under test,
    not a defect, but it is not something to run against a farm somebody is using.

44. **A QUARANTINE A PERSON MAKES IS NOT THE FARM'S TO UNDO — AND RELEASING ONE IS NOT MARKING IT
    AVAILABLE.** 2026-09-04. ADR-0024, migrations 034 + 035.

    `AutomationExecutionPlan.md` §30 asks for a `[Recover Device]` action. The implementation that
    writes itself is one statement, and it is the whole reason this entry exists:

    ```sql
    UPDATE devices SET state = 'READY' WHERE id = $1;
    ```

    That hands a device that failed its health checks to the next tenant on the strength of somebody
    having clicked a button. **Release now means "I am authorising this device to attempt
    recovery".** It moves the device to `PREPARING`; the heartbeat starts offering it a reset again;
    the agent restores it and then probes `control.health()`; and only a passing result reaches
    `READY`. Anything else — a reset that throws, a health probe that says the handset is still
    offline, a host that never answers inside `RECOVERY_TIMEOUT_MS` — puts it back in `QUARANTINED`
    with the new failure recorded.

    **Five things worth keeping, in the order they were found:**

    - **`PREPARING` had to be a state, which is where ADR-0019 is amended rather than contradicted.**
      019 chose a *condition* over a state because `CLEANING` already meant everything an escalated
      device needed to mean, and because quarantining stops the reset offers that are the only thing
      that could fix the device. Both still hold — and neither `QUARANTINED` (not offered resets)
      nor `CLEANING` (means "a tenant's session ended") can carry a recovery. What makes a
      device-level `QUARANTINED` safe to enter *at all* is that there is now a way out of it.

    - **Registration and the withdrawal sweep would each have laundered a quarantine.** The upsert
      promotes `QUARANTINED` → `READY` for a re-registering host (correct, for the host cascade), and
      the withdrawal demotes a missing device to `OFFLINE`, from which the next good registration
      promotes it anyway. So **unplugging a quarantined phone and plugging it back in returned it to
      the pool.** Both paths now check `quarantine_source`: `host` still self-clears, `operator` and
      `health` do not. This is migration 016's rule about hosts, one level down, and it is the part
      most likely to be "fixed" wrongly later.

    - **A completed reset is not evidence a device is fit,** which is what makes an older agent
      interesting rather than merely unsupported. Such an agent performs the reset it was offered
      and confirms it through `resets`; `device_reset_complete` matches on `CLEANING` and rejects it.
      Without a branch for that, the device sat in `PREPARING` until the reaper reported "the host
      did not confirm a recovery" — untrue, and it would send somebody to look at the network. It now
      fails the recovery closed with a reason naming the agent version.

    - **The audit log needed an append order, and `occurred_at` is not one.** Two rows written in one
      transaction share it to the microsecond, so `ORDER BY (occurred_at, id)` fell back to a random
      uuid and rendered a device as released *before* it was quarantined — intermittently. Found by a
      flaking test at the end of a full-suite run, not by review. `device_quarantine_log.seq`.

    - **`mfarm_definer` cannot read `users`,** and both write paths copy the actor's email into the
      audit row so the record outlives the account. `GRANT SELECT (id, email)` — column-level, because
      `users` is the table a password hash lives beside and a blanket grant would hand every definer
      function in the schema a read of everything on that row.

    **What is deliberately NOT in this change.** §30's automatic trigger — quarantine after N
    device-health incidents — needs a threshold and a window and is its own decision; this gives that
    policy somewhere to land (`quarantine_device(..., 'health')`) when it is made. Reset escalation
    (019) is untouched: an ordinary post-session reset that exhausts its budget still stays `CLEANING`
    with the escalated condition, and only a *recovery* returns to quarantine. The two could be
    unified behind one "authorise an attempt" action later.

    25 new tests (22 control plane, 3 agent). Suite is 1206 green at migration 035.

45. **`GET /account/usage` CAN OMIT AN EVENT THAT JUST HAPPENED, AND THE TEST FOR IT FLAKES ON
    macOS.** 2026-09-04. **Found while shipping ADR-0024; NOT caused by it and NOT fixed here.**

    `attempts.test.ts` → *the usage endpoint reports both numbers, kept apart* failed once in a full
    local run with `infraRetries` 0 instead of 1, and passed on its own and in three runs before it.
    The cause is not a race in the product's own logic:

    - `session_attempts.started_at` defaults to `now()` — **the database's clock** (migration 033);
    - the route defaults its window to `to = new Date()` — **the API process's clock** — and
      `attempts.counts()` filters `started_at < to`.

    Measured on this laptop: the Postgres container's clock is **4–5 ms ahead** of the Node process.
    So a row written less than ~5 ms before the read is dated *after* the window's own upper bound
    and is filtered out. The test creates the infra-retry immediately before the GET, which is why
    that number goes missing and `userAttempts` — written at session creation, tens of ms earlier —
    does not.

    **CI is not exposed to it.** There Postgres is a service container on the same kernel as the
    Node process, so the two clocks are the same one; the skew is a Docker-Desktop-on-macOS artifact.
    That also means this will keep flaking locally and never in CI, which is the shape most likely to
    be dismissed as "just re-run it".

    The product bug is real but tiny: refresh usage in the same instant an incident lands and the
    number is briefly absent. The fix is NOT a fudge factor on the window — it is for an unsupplied
    `to` to mean *no upper bound*, or to come from the same clock the rows do. Left alone
    deliberately: it is unrelated to the change that found it, and it touches `usage()`,
    `counts()` and `deviceReliability()` together.

46. **HARDWARE VERIFICATION OF ADR-0024, INCLUDING A PATH NOBODY PLANNED TO TEST.** 2026-09-04,
    control plane and worker both on `1782257`.

    **The happy path, on a real Cuttlefish device**, from the worker's own journal:

    ```
    22:56:36  [agent] recovering cf-1 (fence 59): reset, then health check
    22:56:50  crosvm: vcpu requested reset          <- the actual snapshot restore
    22:56:51  crosvm: exiting with reset
    22:57:14  [agent] recovery of 523581b7… passed
    22:57:15  [agent] recovery for 523581b7… finished: device is READY
    ```

    39 seconds, offer to READY. The audit row carries what the device actually reported:
    `{"health":{"status":"healthy","inputLatencyMs":55.67},"probes":5,
    "automation":"http://10.160.0.2:8090/automation/cf-1","hadAutomation":true}` — so the
    automation-came-back check fired against a real Appium rather than being theory.

    **THE INTERRUPTED RECOVERY WAS VERIFIED BY ACCIDENT, AND IT IS THE MORE INTERESTING RESULT.**
    The verification ran too early: the wait loop before it polled `count(*) WHERE state='READY'`,
    which was still true of the PRE-RESTART rows, so it returned immediately while the worker was
    still bringing devices up. The host was therefore silent past 90s mid-recovery, and:

    1. `quarantine_host` collapsed the recovering device with `quarantined_from = 'PREPARING'`;
    2. the host beat again and `clear_silence_quarantine` restored it **to PREPARING**, with
       `recovery_from_reason` intact and a fresh clock — not to READY, and not lost;
    3. the agent then picked the offer up and completed the recovery normally.

    That is exactly the path migration 035's `CASE WHEN quarantined_from = 'PREPARING'` exists for,
    exercised on hardware under a real interruption rather than a backdated timestamp. **The wait
    condition was the bug**: "N devices READY" is not evidence that a restarted worker has
    re-registered, because the rows survive the restart. Assert on the host's `last_heartbeat_at`.

    **The HTTP layer, on the deployed build.** `available` 4 → 3 on quarantine; the device carries
    `quarantine: {at, reason, source}`; release returns `state: PREPARING`; and the pre-035
    `SM-S918B` correctly carries **no** quarantine object at all rather than an invented reason.

    **Metrics, scraped from the box:** `mfarm_devices{state="PREPARING",…} 0` for both tiers (the
    explicit zero, so the series exists before it is ever non-zero),
    `mfarm_device_preparing_age_seconds_max 0`, `mfarm_device_recoveries_total{outcome="recovered"} 2`.

    **What was NOT checked.** The console was verified by asserting its shipped asset contains the
    new code (`Release quarantine` in `console.js`, `Recovering from quarantine` in the React
    bundle) and by the render tests — **not by opening it in a browser on the farm**. And the
    physical `SM-S918B` was deliberately left quarantined: `resetToSnapshot` on a handset is
    `pm clear` across the owner's third-party packages, so releasing one is a decision for whoever
    owns the phone. It now HAS a way back, which it did not before.

    `mfarm-lab` was stopped afterwards.

47. **THE FIRST REAL SUITE RAN ON THE FARM, PASSED 8/8, AND FOUND TWO DEFECTS THAT FOUR MONTHS OF
    `verify-*` RUNS COULD NOT.** 2026-09-04, control plane `1782257`.

    `examples/medishop-suite` — an ordinary WebdriverIO suite, from a laptop, against
    `farm.mfarm.dev` — **8 tests, 8 passed, 59.9s**, two device leases (`cf-1`, `cf-4`), run
    `medishop-first-real-1788478376`. Everything downstream recorded it: 8 result rows with real
    per-test durations, two `install DONE` app-actions for `com.way2automation.medishop@1.0`, and
    **2 screenshots (2.0 MB) + 2 logcats (4.5 MB)** captured at release.

    **Why this was worth doing even though the path was already "hardware-verified".** Every run
    that had ever reached this farm was named `verify-*` — `deploy/verify-runs.mjs`, which drives
    the real hub, gateway, Appium and device but is OUR code asserting OUR contract. The distinct
    test names in `test_results` before today were `a pending case`, `flaky thing`,
    `checkout applies a promo`. A customer-shaped suite had never touched it, and the two defects
    below are both invisible to the synthetic driver because it never calls `driver.quit()` the way
    a suite does.

    ---------------------------------------------------------------- **1. A RUN FORGETS WHICH BUILD
    IT TESTED, AND ONLY FOR SUITES THAT BEHAVE CORRECTLY.**

    `GET /v1/runs` reported `"build": null, "buildCount": 0` for a run whose every session installed
    `com.way2automation.medishop@1.0`.

    `webdriver_sessions.app_build_id` (migration 020) is the ONLY place a run's build identity
    lives, and the rollup in `routes/runs.ts` reads it through
    `LEFT JOIN webdriver_sessions w ON w.session_id = s.id` — while `routes/webdriver.ts` runs
    `DELETE FROM webdriver_sessions WHERE session_id = $1` on `driver.quit()`. **So the row carrying
    the answer is deleted by the correct client behaviour**, and *"what failed on build 4471?"* —
    the exact question migration 020 and `EXECUTION_MODEL.md` §4.2/§4.3 exist to answer — is
    unanswerable for every suite that quits properly. It survives only for sessions that LEAKED;
    the two stale `webdriver_sessions` rows in this database are the only ones that ever reported a
    build.

    **The data is not lost, only unread.** `app_actions` keeps `session_id` + `app_id` + `DONE` for
    every install, which is how the build was recovered above. The fix is a read change.

    ---------------------------------------------------------------- **2. FOUR OF THE TIMELINE'S
    NINE EVENT KINDS ARE DECLARED AND NEVER EMITTED.**

    Migration 030's CHECK admits `run-created`, `session-queued`, `device-allocated`,
    `session-active`, `build-install-started`, `build-install-finished`, `session-ended`,
    `device-released`, `incident`. Only the first four plus `session-ended` are ever written;
    `build-install-started`, `build-install-finished`, `device-released` and `incident` exist solely
    as union members in `executionEvents.ts`.

    The timeline for this run is therefore `device-allocated → session-active → session-ended` —
    **the install, which is most of the session-open latency and the thing `mfarm:appId` exists to
    do, is invisible**, and so is any incident. This is ADR-0003's own rule inverted: a schema
    claiming a vocabulary the system does not speak.

    ---------------------------------------------------------------- **3. The example suite does not
    demonstrate run completion.**

    `POST /v1/runs/:id/complete` exists (§4.7) and `examples/medishop-suite` never calls it, so the
    run reads `"status": "incomplete"` forever. Not a defect in the product — but the example IS the
    adoption template, so the feature is effectively undiscoverable.

    ---------------------------------------------------------------- **what this cost to find**

    One suite run, sixty seconds, on a farm that was already green. **Run the customer-shaped thing,
    not only the verifier** — a driver written from the same contract as the server only proves one
    reading of that contract agrees with itself, which is the same argument `action-test.yml`
    already makes for the CLI seam and did not have for the hub.

48. **BOTH DEFECTS FROM ENTRY 47 ARE FIXED, DEPLOYED AND HARDWARE-VERIFIED.** 2026-09-04.
    Migration 036, control plane `e2304a3`, PR #82. The reason the tests missed them is the more
    useful half.

    **1. A run remembers what it tested.** `sessions.app_build_id` is the durable home for the fact;
    `webdriver_sessions.app_build_id` is kept and still written, because dropping a column the
    previous release's INSERT names would break a rollback. `routes/runs.ts` reads the session's
    column in both the rollup and the detail. Historical rows are backfilled from `app_actions` —
    the earliest successful install per session, which is what the hub queues before the session
    opens — so the runs already on the farm recover their build rather than staying blank.

    **WHY 634 GREEN TESTS COULD NOT SEE IT.** `runs.test.ts` had two tests that open a session with
    a build and read the run back. Neither of them called `quit`. The bug was *in the quit path*, so
    every assertion ran before the row was deleted and passed against an implementation that lost
    the answer a second later. The new test asserts the same fact **twice** — once before the quit,
    which is what the old ones did, and once after — and reverting 036 fails only the second.

    That generalises past this bug: **a test that never performs the teardown cannot see a defect in
    the teardown.** The same shape as issue 43's rule about assertions that cannot come out both
    ways, one step further along the lifecycle.

    **2. The timeline speaks the vocabulary its schema admits.** `build-install-started`,
    `build-install-finished`, `device-released` and `incident` are all emitted now.

    - The install carries `packageName`, `outcome` and a MEASURED `durationMs`, on the failing path
      too — an install that took 90s and then failed is a different story from one that failed at
      once, and `outcome` alone cannot tell them apart.
    - **`device-released` is deliberately not a duplicate of `session-ended`.** On the hub path they
      are one instant. On the BOUND path (`mfarm run`) `driver.quit()` ends the WebDriver session
      and releases nothing, because the caller still owns the device — so a timeline showing one
      without the other is how a reader learns their device is still held. There is a test that
      drives exactly that sequence rather than a comment asserting it.
    - `incident` inherits the insert's idempotency, pinned by a test that sends one fault three
      times and expects one event. The agent flushes its buffer on reconnect by design; thirty
      copies of one pulled cable would be worse than none.

    **STILL OPEN, and said plainly rather than left to be discovered:** the reaper's own release
    paths — `expire_sessions`, `expire_idle_webdriver_sessions`, a host quarantine — take devices
    back with no event, because they are set-based SQL returning counts rather than ids. A run
    reclaimed by the farm still ends its timeline at `session-active`. That gap predates this change
    and is not closed by it.

    Also still open from entry 47: `examples/medishop-suite` never calls
    `POST /v1/runs/:id/complete`, so every run it produces reads `"status": "incomplete"`. Not a
    product defect — but the example IS the adoption template, so §4.7 is undiscoverable from it.

49. **THE SAME SUITE, RE-RUN AGAINST THE FIX.** 2026-09-04, control plane `e2304a3`.

    `examples/medishop-suite` again: **8/8, 65.8s**, run `medishop-after-036-1788482936`.

    **The run now names what it tested**, after both sessions quit cleanly —
    `buildCount: 1, com.way2automation.medishop@1.0`, where the identical scenario reported
    `build: null, buildCount: 0` the night before.

    **The backfill recovered the history**, and was DRY-RUN against the farm's real rows before the
    migration was ever applied there — the same query, read-only, over ssh. It predicted exactly
    what it then did: every `verify-*` run and `medishop-first-real-1788478376` recovered
    `com.way2automation.medishop@1.0`, and `verify-1787507543857` stayed NULL because it never had
    a successful install. **A backfill is a write you can rehearse; rehearsing it is cheaper than
    discovering it guessed.**

    **The timeline is whole, and the install carries the number that was missing:**

    ```
    run-created
    device-allocated
    build-install-started      com.way2automation.medishop
    build-install-finished     DONE, durationMs 9588
    session-active
    session-ended              webdriver_quit
    device-released            webdriver_quit
    ... and the same seven again for the second lease (install 8578ms)
    ```

    **~9.5s of a ~10s session open is the install**, which is what "most of the session-open latency
    was invisible" meant in entry 47 — now a measured field rather than a claim. `device-released`
    sits beside `session-ended` here because this is the hub path; on the bound path it is absent
    until the CLI gives the device back, which is the whole reason the two are separate kinds.

    **A CI note worth keeping.** The tarball job's `timeout-minutes: 10` had 5-9 minute runtimes
    under it and started failing on DURATION: it took down PR #82 once and then CI on `main`,
    which skipped the Release and blocked the deploy. Re-running the single failed job cleared it.
    Measured across recent runs: 1.3m to 9.6m against a 10m wall. A commit raising it to 20 exists
    on this machine, **unpushed** — see the note in the next-session section.

    `mfarm-lab` was stopped afterwards.

50. **DESIGN STAGES 1–4, SHIPPED AND VERIFIED ON THE FARM.** 2026-09-04. Control plane `7b8f5a9`,
    migration 037, PRs #85 and #86. Two laps through the chain, because the first lap shipped a
    defect that only the live farm could show.

    The design package in `Farm_app_design_exploration/` (docs 00–08) landed stages 1–4 on the
    **vanilla console at `/`**, not the React one at `/app`. Not a preference — 01's token names ARE
    `console.css`'s, the twenty Unicode glyphs were only in `console.js`, and every copy-deck string
    lives there. The React console has no fleet/apps/runs/health screens, so stages 2 and 4 would
    have meant *building the missing screens*.

    **What is live:** `design-tokens.css` shared by both consoles; three self-hosted faces served
    ONCE at `/fonts/*` (vite was bundling a second copy into `/app/fonts/` while the old console had
    no webfonts at all); a generated Lucide sprite replacing the Unicode glyphs; `frame.js`, one
    device-frame component drawn at the cockpit, cards, picker and palette; and the copy deck.

    **THE ALLOCATOR DID NOT KEEP THE PROMISE THE COPY MADE.** The card's button became
    `Start MFARM X1 Pro`, and `allocate_device` had never matched on profile — region, platform,
    tier, capabilities, and nothing else. On a farm whose devices share a tier, that button could
    hand you an X1 or an unprofiled 720×1280 device and say nothing. The label it replaced named the
    tier and was at least ACCURATE. The design package's stated assumption, "allocation is
    class-only", was not a description of the code: allocation was TIER-only, a coarser grain.

    Migration 037 and ADR-0025 fix it. **Two parameters, not one,** because "no profile" is a class
    somebody can ask for — this farm has two unprofiled devices and the picker offers them; with a
    single nullable value that request is indistinguishable from "any device", so
    `Start Unprofiled device` would have allocated an X1 Pro. Nicer than asked for, still wrong, and
    never reported. `promote_queued` honours the same constraint, because a constraint dropped at
    promotion time holds only while you are watching.

    **THREE DEFECTS CAUGHT BEFORE THE FARM SAW THEM,** each by a different thing:

    - **CI caught a security regression the local suite could not.** Postgres grants EXECUTE to
      PUBLIC on every new function; `CREATE OR REPLACE` keeps the ACL but a DROP-then-CREATE does
      not, so migration 012's `REVOKE ... FROM PUBLIC` silently stopped applying and the explicit
      grant beside it became decorative. That assertion lived ONLY in `ci.yml`.
      `definer-acl.test.ts` is now the same checks where they fail in two seconds.
    - **Reading `mfarm-deploy.sh` before running it caught a worse one.** It migrates then restarts,
      so the old API briefly serves the new schema — calling the 8-arg signature 037 had dropped.
      And the script promises "rollback is this same command with an older sha" while migrations do
      not roll back, so a dropped signature turns any rollback into a farm that cannot allocate. The
      8-arg form survives as a forwarder.
    - **Running the console caught two more.** `stageState` tested for the LiveSession OBJECT rather
      than the state machine, so the frame's depth-as-a-state never fired; and `idle` was drawn as
      an 80% progress ring for a negotiation that had never been attempted.

    **AND THE ONE ONLY THE DEPLOYED PAGE COULD SHOW.** After the first deploy, asking production
    what it had loaded:

    ```
    ["Instrument Sans Variable loaded",
     "Bricolage Grotesque Variable unloaded",     ← shipped, wired to nothing
     "JetBrains Mono Variable loaded"]
    ```

    Stage 1 self-hosted the display face, allowlisted it, added the CSP directive and deployed it
    without a single rule referencing it. 41 KB in the image, never a glyph rendered, every heading
    falling back to Instrument Sans. **727 tests green. `verify-console.sh` green — the file serves,
    the bytes are intact woff2, the content type is right. The screenshot looked correct**, because
    a working fallback is what a fallback is for. PR #86 puts the face on the six selectors that
    already carry headings.

    The guard is two tests, and **the obvious one is false comfort**: "every family is referenced by
    a rule" passes on the unused `.t-display-*` classes, which is exactly the bug. Only the second —
    the display selectors appear in markup the console renders — goes red when reverted.

    **VERIFIED ON THE FARM, not in tests:** `verify-console.sh` 18/18 (it was 10/1 before the
    deploy, failing on "no stylesheet names any asset" — a check that had to flip rather than one
    already green); `verify-allocation.mjs` 4/4 against real devices — asked for `mfarm-x1` and got
    MFARM X1, asked for the unprofiled class and got a device with no profile, and the unconstrained
    call returned the X1 Pro, which is incidental proof the ordering was not handing back the X1 by
    luck; `farm-check.sh` green end to end; and `document.fonts` on production now reporting all
    three faces `loaded` with `.headline` computing to Bricolage Grotesque.

    **A BELIEF THAT TURNED OUT WRONG, recorded so it is not repeated.** The suite's order-dependent
    failures DO fire in CI, despite CI getting a fresh Postgres — PR #86 went red on
    `apps.test.ts`'s blob-store test, whose entire diff was a stylesheet and a test file, alongside
    an `EADDRINUSE`. I had reasoned that a clean database was the condition under which they pass.
    A red X here needs two questions — can my diff reach that code, and does the file pass alone —
    before `gh run rerun --failed`.

    **Still open:** stage 5 removes two rail controls entirely when a capability is absent, where 04
    and `RailControl` both require them visible and struck through. Stages 6 and 8 unbuilt; stage 7
    has its decision (direction B) and needs `user_id` and `expires_at` on the sessions payload.

    `mfarm-lab` was stopped afterwards.

51. **THE FLEET SURFACE — STAGE 7, SHIPPED AND VERIFIED.** 2026-09-04. Control plane `30f371b`,
    PR #87. The change that actually makes the console look like the design.

    **WHY IT WAS NEEDED, and it is a correction to entry 50 rather than a continuation.** Rakesh
    looked at the deployed fleet and said it did not match the design. He was right, and the reason
    matters: stages 1–4 are a SYSTEM layer — tokens, icons, one frame component, the words — applied
    to the layouts that were already there. None of them moves an element. I described them
    accurately and never said "the screens will look structurally the same", which is the sentence
    that was missing.

    **A HOLE IN THE PACKAGE'S OWN BUILD ORDER, found while answering him.** Document 05 — sign-in,
    catalogue, device detail, apps, runs, health, organisation — has NO STAGE. The eight stages in
    07 cover only "catalogue", buried inside stage 7. I had taken 07's build order as the complete
    scope and had not opened 05 at all until that moment. Read all eight documents before
    sequencing, not the five the build order points at.

    **WHAT SHIPPED.** Devices, Sessions and Queue answered one question between them — can I get a
    device right now, and if not, why not — with the free count on one page, the wait on another,
    and who was holding what on a third. One `Fleet` route now, four lenses: Capacity, Catalogue,
    Live, Waiting. One data source, one poll.

    `#/devices`, `#/sessions` and `#/queue` each resolve onto the lens that used to be that page,
    and `G D` / `G R` / `G Q` still work because they go through the same resolver. `parseHash` is
    exported and takes its input so the redirect table is testable — a promise nothing can test is a
    promise somebody tidies away. Live and Waiting SPLIT the existing screens rather than
    reimplementing them.

    `GET /v1/sessions` gained `expiresAt` and `holder`. "In use" tells somebody to go away; "in use
    by priya, 12 minutes left" tells them whether to wait.

    **THREE THINGS THE SCREENSHOT CAUGHT AFTER THE TESTS WERE GREEN:** the device frame in a table
    row is a fourteen-pixel sliver that reads as a smudge (it earns its place on a card at 108px,
    where the chassis and punch-hole are visible, and not at a row's height); the HOLDER column said
    "Allocatable now", restating the pill one column to its left; and the capacity lens had a rail
    whose queue card repeated the headline verbatim.

    **AND ONE CORRECTNESS BUG.** A class with every device QUARANTINED offered "Join the queue". The
    allocator only promotes onto a READY device, so that queue is never served — the button buys a
    session that waits forever and looks entirely reasonable doing it. The launch picker has drawn
    this busy-versus-unavailable distinction for months; the new surface missed it because the DATA
    was carried across and the REASONING was not. Verified fixed on the live farm: the quarantined
    class renders one button, "Full specification", and says why there is no queue.

    A test also caught the catalogue's prose claiming the Pro had "live view, UI inspection and
    screenshots" — capabilities the card's own intersection logic can contradict. No blurb names a
    capability now.

    **VERIFIED ON THE FARM:** `verify-console.sh` 22/22, including three new checks that the merged
    routes still resolve in the DEPLOYED source (a hash router's redirects never reach the server,
    so curl cannot observe them any other way); `verify-allocation.mjs` 4/4; `farm-check.sh` green;
    and the console read at `farm.mfarm.dev` with the real five-device fleet — the two unprofiled
    devices correctly collapsing into ONE catalogue card reading "2 of 2 free", which is the class
    abstraction from ADR-0025 doing its job on real data.

    **A PROCESS MISTAKE THAT COST A RELEASE CYCLE, and it is worth the space.** I merged #87 as
    `3a06f7e`, then pushed a `deploy/verify-console.sh` tweak straight to `main` minutes later.
    `ci.yml` sets `cancel-in-progress: true` on the ref, so that push CANCELLED `3a06f7e`'s CI run —
    and `release.yml` only builds on `conclusion == 'success'`, so the Fleet commit got a skipped
    Release and can never be deployed by its own sha. The way out was to deploy the later head,
    which contained both. Branch and PR for everything, including docs and deploy scripts; and never
    push to `main` while a merged commit is still waiting on its Release.

    **STILL OPEN.** Launch keeps its nav item, though direction B says it should not — it is the only
    place that can preinstall a build before handover, and no Fleet row offers that yet; removing it
    first would delete a capability rather than relocate one. No ETA on the headline: `expiresAt`
    exists now, but the soonest expiry is only an upper bound, since a holder can release early and
    a queued session ahead of you takes the device first. Stage 5's rail still REMOVES two controls
    when a capability is absent where 04 requires them struck through. Stages 6 and 8 unbuilt, and
    the six screens in document 05 that have no stage.

    `mfarm-lab` was stopped afterwards.

52. **STAGE 5 — A CONTROL THE DEVICE CANNOT HONOUR IS VISIBLE AND INERT.** 2026-09-04. Control
    plane `92c757e`, PRs #89 and #90.

    The session rail used to REMOVE a control when the device did not declare its capability.
    Document 04 requires the opposite: visible, struck through, and saying why. A missing button is
    indistinguishable from a button you have not found, and the person most likely to be looking for
    it is the one on the device that cannot do it.

    Two appearances now, because there are two facts and they had collapsed into one:

    | | appearance | what it says |
    |---|---|---|
    | waiting on the stream | dimmed, solid | "not available until the live view is connected" |
    | the device cannot honour it | dashed **and** struck | "does not declare `screen-stream`. That is a property of the device, not a fault." |

    **AND A REGRESSION I INTRODUCED IN THE FIX, caught before it mattered.** Zoom in, zoom out and
    fit were gated on the transport only, so on a device with no `screen-stream` they claimed "not
    available until the live view is connected" — which is *not yet* for a thing that is *not ever*.
    Found by re-reading my own verification plan against the deployed source rather than by a test:
    the assertion I had written counted the gated controls and I had written the number from memory.
    Five, not two. `verify-console.sh` now counts them in the deployed file.

    Verified live on `farm.mfarm.dev`: 22/22 console checks, and the deployed `console.js` grepped
    for all five `requires: 'screen-stream'` call sites.

53. **DEVICE DETAIL — DOCUMENT 05 §03, AND A COLD LOAD THAT NEVER FETCHED.** 2026-09-05.

    The operator's page, built to the design: a class badge and `<short id> · tier · region` under
    the title; the quarantine gate as a red card headed "Out of the pool since 2 September" naming
    who took it out and their note; the consequence list promoted ONTO the page; Screen, Reset story
    and Host last seen in Metadata; the WebDriver endpoint as its own card that says when it works.

    **THE CONSEQUENCE LIST IS THE POINT.** One arrow and three crosses — *permits one attempt* /
    *does not return it to the pool* / *does not clear the note* / *if the check fails it stays
    out*. It used to live only behind the confirm dialog, which is read by somebody who has already
    decided; the page is read by somebody deciding. Every one of the three crosses is a thing a
    person reasonably expects a "release" button to do, and none of them is true (ADR-0024). The
    button keeps `--bad-solid` in both themes and is not softened.

    **THE DEFECT THE SCREENSHOT FOUND, AND IT WAS NOT MINE.** `boot()` fetches for `cockpit`, `run`
    and `launching` on a cold load. `device` was in the `hashchange` listener and MISSING FROM
    `boot`, and `hashchange` does not fire on load — so the quarantine history said "Loading…"
    forever for anybody who opened a device link, hit refresh, or came back to a bookmark. It worked
    on exactly one path: clicking through from the Fleet, which is the path a developer always
    takes. It has been shipped that way for as long as the screen has existed.

    No test could see it. Every console test seeds `state` and renders — which is the right shape
    for "does this screen say the correct thing" and structurally blind to "does anything ever fill
    that state", because the test performs by hand the work it should be checking happened. This is
    the `app.inject()` blindspot in a different costume.

    Fixed by making the list of per-route fetches ONE function, `loadForRoute()`, called by both.
    Two copies of a list is what let one drift. It is exported so a test can assert what each route
    asks for, against a recording `fetch`.

    **TWO MORE FOUND THE SAME WAY, both only visible in a render.** The state pill was drawn twice —
    in the page head and again inside the gate — and the gate's headline read "Out of the pool since
    02/09/2026, 02:03:48", asking a reader to parse a timestamp to learn a three-day-old fact. Added
    `day()` for headline dates; dropped the second pill and kept its relative age.

    **A COPY DEFECT STAGE 5 CREATED.** The capabilities caption ended "it is why a control that needs
    it is missing" — which described the rail BEFORE stage 5, and stage 5 made those controls visible
    and struck instead of removing them. A caption about another screen is a claim about another
    screen, and it goes stale silently when that screen changes. Same species as issue 47.

    **`Host last seen`, and NOT `Host`** — ADR-0026. The design shows `Host lab-host-02`, and that
    field is deliberately unimplemented: migration 002 revokes `hosts` from the tenant pool
    entirely, and a hostname is a stable identifier that lets a tenant map the farm's topology and
    confirm, permanently, which of their devices sit beside somebody else's. A heartbeat sharpens a
    fact they already read off the device's state; a hostname discloses one they cannot act on. The
    timestamp is read on the system pool AFTER the tenant read has decided the device is visible —
    the ordering `/devices/:id/reset-attempts` already documents — and a test asserts the hostname
    is absent from the whole serialised body, not from a named key.

    **AND THE SCREEN WAS READING THE WRONG ENDPOINT.** It drew from `state.devices`, the 5s fleet
    poll, whose projection has never carried `last_reset_at` — so "Last reset" read "not reported"
    for every device in the fleet, forever, and looked like a farm that had never reset anything. It
    now merges `GET /devices/:id` over the poll row, so it paints immediately and fills in.

54. **THE FARM ITSELF CORRECTED THE PAGE I HAD JUST VERIFIED.** 2026-09-05. Control plane
    `06cf349` deployed and checked 34/34 and 6/6 — and then the SCREENSHOT of a real device showed
    two things no fixture could have.

    **THE SENTENCE THAT RESTATED ITSELF.** `quarantine_host` writes the reason and the source from
    the same fact, so the X1 Pro read: *"Its host was quarantined. It comes back on its own when the
    host beats again. The note reads 'its host was quarantined: no heartbeat for 90s'."* My local
    fixture had an operator's note, which adds information; a machine's note beside its own source
    sentence does not. The rule is about WHO WROTE IT rather than about matching strings — a health
    check has no actor either, and its detail ("device did not answer adb within 30s") is worth
    every character.

    **AND THE BUTTON THAT COULD ONLY MAKE THINGS WORSE.** The same card printed "it comes back on
    its own" and then offered **Authorise one recovery attempt** above a list explaining that only a
    passing health check can return the device. Two true sentences that contradict each other, one
    of them attached to a red button — and the button is worse than redundant: releasing sets the
    device PREPARING and asks the host to reset it, which is the same host that is not answering.
    Migration 035's timeout then quarantines it again with a new reason. An operator would have
    turned "waiting for a host" into "failed a recovery" and learned nothing.

    A host quarantine now gets its own list — *returns automatically / authorising does not speed
    that up / an unanswered attempt times out and lengthens the history* — with **when the farm last
    heard from that host** beside it, which is the fact the decision turns on and which only exists
    because of ADR-0026. The action stays, demoted out of `--bad-solid` and renamed "Ask for a
    recovery attempt anyway": an admin may know the host is coming back, and deleting a control an
    admin might need is the mistake stage 5 exists to correct.

    **THIS IS THE THIRD TIME THE SAME SHAPE HAS SHIPPED** — a control offered on a premise that is
    false in that state. Entry 51's quarantined class offering "Join the queue" the allocator would
    never serve; stage 5's rail claiming "not yet" for "not ever"; and now this. Each was found by
    LOOKING AT REAL DATA, never by a test, because in every case the code was internally consistent
    and the fixture agreed with it. The farm is the only place that disagrees.

55. **STAGE 5, ACTUALLY FINISHED — AND THE BAR THAT CONTRADICTED THE SENTENCE ABOVE IT.**
    2026-09-05.

    I had been calling stage 5 done since entry 52. Its spec is *"four states from 04, the new
    StreamPanel, and the capability-driven rail"*, and I had built only the rail. Correcting that in
    the log because the mislabel is what nearly let stage 6 start on an unfinished foundation.

    **THE DEFECT WORTH THE ENTRY.** `actionStatusStrip` drew `.bar.indet` — a 32% sliver sweeping
    left to right — for a queued app action, TWO LINES underneath its own caption promising *"You
    will see the outcome, not a progress bar"*. The page contradicted itself and the bar was the
    half that was lying: the control plane cannot dial a worker, so an app verb has exactly two
    reportable states, queued and finished. Document 04 says it outright — *"A filling bar here
    would be the one lie that discredits the other five."* Replaced with a mark that breathes on the
    2.2s system loop: a pulse has no extent, so it cannot be read as 40% done. The rule is not "no
    bars" — a real byte count brings one back, and is legitimate the moment it is measuring
    something.

    **WAITING IS NOT ENDING, in two places.** `live` is false for a QUEUED session because it has no
    device, and both the stage overlay and the Tools rail used that to mean "ended" — so somebody
    waiting in the queue was told their session had finished. Third and fourth instances of the
    false-premise family in two days.

    **AND A BLUR OVER MY OWN EXPLANATION.** The queued frame is deliberately unresolved (blurred,
    dim, flat, per document 04) and I put the sentence explaining that INSIDE it. `filter: blur()`
    applies to every descendant. The design had always drawn that copy as a block beside the frame,
    for the reason that only became obvious in a screenshot: there is nothing on the panel to
    annotate until a device is claimed.

    Also built: the cockpit is titled by the DEVICE with the uuid moved to an identity strip beside
    the OS and geometry (S1); S4's accounting — held for, actions, artifacts, and the reset the
    device actually declares, never an assumed "from snapshot"; and "Start another <class>",
    withheld when the class has nothing free, because offering it would queue somebody who has just
    finished.

    **A STALE REASON, FOUND ON THE WAY.** The queue card explained its missing ETA with *"the API
    does not report other sessions' lease times"*. It does now — `expiresAt` shipped in entry 51. The
    answer is unchanged and the reason is not: the soonest expiry is only an upper bound. Three
    surfaces now carry that sentence and they must not drift.

    `attempts.test.ts` failed once in three full runs (`the usage endpoint reports both numbers`),
    which is the order-dependent family issue 43 records. Nothing here can reach metering.

56. **STAGE 6 — THE BRING-UP CHOREOGRAPHY, AND THE THIRD INVENTED PERCENTAGE.** 2026-09-05.

    **THE ONE CONTINUITY RULE, which the console was breaking.** Document 04: *"The stage element is
    never unmounted between bring-up and session. If it reloads, the illusion that you watched THIS
    device arrive is gone, and with it most of the value of the sequence."* The bring-up screen drew
    its own `.phone.big` div — a rounded rectangle with a fixed 236×470 screen — and mounted the
    cockpit's `<video>` inside it once a stream arrived. A different element, a different shape, and
    a hard cut into the cockpit at the exact moment the sequence was supposed to pay off. The frame
    is now built once in `ensureStage()` and both screens append the SAME node; appending moves an
    element rather than recreating it, so the decoder never restarts. The old illustration and its
    CSS are deleted rather than left as a second, parallel way to draw a device.

    **SIX BEATS, EACH KEYED TO A CONFIRMED EVENT** — `data-beat` 0–6 on the frame, resolved from the
    checklist the console already derives from session state, socket state and action rows. Nothing
    is on a timer.

    **BEAT 3 MOVED, and that is a fix rather than a port.** Depth used to land on
    `data-state="live"` — the video — so a device declaring no `screen-stream` never became a
    physical object at all, and one with a slow negotiation stayed flat while it was already
    attached and fully driveable. The socket is what makes a session real (migration 017); the
    video is a nicety on top of it.

    **THE THIRD INVENTED PERCENTAGE.** After the cockpit's indeterminate bar (entry 55), two more:
    the bring-up stage drew a ring at `done / steps`, and the socket handshake drew one at a
    hardcoded **25 / 55 / 80**. Neither measures anything — acquiring takes a second and installing
    takes minutes, and a WebRTC negotiation has no extent to be a fraction of. `progressRing` is
    deleted. Its own comment claimed *"The percentage is real — steps completed over steps that
    apply — so it is worth showing"*, which is issue 46's comments-as-rumour exactly: true about the
    arithmetic, false about what the number was being read as.

    **BEAT 5 SHIPS ITS FALLBACK, DELIBERATELY.** The document travels the build's tile into the
    screen as bytes arrive and states its own fallback for having none: *"the tile waits outside the
    frame and lands on confirmation"*. No worker reports install bytes, so the fallback IS the
    design here — a travel animation with nothing to map travel to would be the bar again.

    **AND `undefined` IN A HEADER.** `loadSessionDetail` stores `{ id, missing: true }` on a 404 and
    `screenLaunching` accepted it as a session because the id matched, rendering "Session d946ed62 ·
    undefined". The bring-up screen is the one people are SENT a link to, so that is the screen a
    stale link lands on. It now names the session and says it is not visible.

57. **STAGE 8 — THE LIGHT THEME, AND THE BOUNDARY IT KEPT CROSSING.** 2026-09-05. The design
    package's last stage, and the one whose work is described as "mechanical". It was, and
    mechanical is exactly where the silent mistakes were.

    **THE PALETTE WAS NEVER THE PROBLEM.** `[data-theme='light']` has redefined every colour since
    stage 1. What the console did was **bypass it**: 73 colour literals painted outside any token —
    `#fff` on hovers, `rgba(255,255,255,.035)` on nav items, near-black grounds, the four log-level
    colours. The light block could redefine forty tokens and the page would still paint white text
    on a white card, because those values never went through a variable at all.

    **THE RULE THAT SPLITS THEM IS DOCUMENT 01'S ONE IDEA:** *"The console is a neutral desk. The
    device is the warm object sitting on it."* The desk changes when the lights come on; the phone
    does not. Thirty-odd chrome literals became tokens; every literal from `.mf-device` down stayed,
    because a powered-off panel is near-black in any room.

    **AND THE BOUNDARY BROKE WHILE I WAS DRAWING IT.** `.dev-overlay` is a sibling of the video
    INSIDE `.mf-glass` — the device's screen showing a message — and it read `--s-inset`. In light
    theme the phone's screen turned white. Only a screenshot could find that: the source line is
    identical to the correct one on a card.

    **THREE MORE FROM THE SAME PASS, all mine, all caught by looking:**
    - A blanket replacement of `color: #EDEDED` landed on `.avatar` instead of the rule I meant, so
      the user's initial vanished in light theme.
    - A substitution keyed on `rgba(16,16,18,.92)` assumed a floating tooltip and hit `.signin-card`
      — which would have put a permanently dark card on a bright page. There is no tooltip in this
      console; every "tooltip" is a native `title`.
    - `.empty` took a literal meant for `.mf-nosignal`, because `replace(old, new, 1)` takes the
      first match in the FILE, not the first in the section.

    **TWO TOKENS THAT WERE NEVER DEFINED AT ALL.** `--s-line` and `--s-4` are read by four rules and
    declared in neither theme, so their fallbacks have always won — and `rgba(255,255,255,.10)` as a
    hairline is invisible on a white card. Found by the guard rather than by eye.

    **`data-density` AND `data-liveness` HAD NO CONTROLS EITHER.** Both have driven the token scales
    since stage 1 and nothing in the console could set them. Settings now carries an Appearance card
    with all three. Theme is a THREE-way choice — system, dark, light — because a two-way toggle
    converts "I have not decided" into a decision on first click with no way back, and because only
    "system" can keep following an OS that changes at sunset (it does, live, via `matchMedia`).
    The stored value is the CHOICE, never the resolved theme.

    And I offered a **Dense** density, which does not exist — the three are comfortable, compact and
    **airy**. A button setting an attribute no rule matches, written by the person who has spent two
    days deleting exactly that. Caught before it shipped, by reading `design-tokens.css` rather than
    trusting the name.

    **`theme.test.ts` GUARDS THE RULE, not the colours.** Five assertions: no token is dark-only, no
    rule in the frame's namespace reads a chrome token, the overlay is painted with literals,
    `--bad-solid` is identical in both themes, and the chrome carries at most 16 hand-painted
    colours. It cannot judge contrast — that stays a screenshot's job — but it keeps the screenshots
    comparable. Its own first two versions were wrong in instructive ways: it sliced the file at
    `.mf-glass` and swept up every chrome rule below, and it matched `[data-theme='light']` inside a
    COMMENT and reported all 48 colour tokens as missing. A guard that fails loudly against correct
    code gets deleted, so both now parse instead of slicing.

    Verified in light on seven screens: fleet, device detail with the gate, cockpit, bring-up,
    settings, health and sign-in.

58. **THE RENDER PATH, MEASURED — AND A CHECK THAT FAILED AGAINST ITS OWN FIX.** 2026-09-05.
    Control plane `97f5c8a`: stages 5, 6 and 8 all deployed together, `verify-console.sh` 63/63.

    **THE CHECK THAT CRIED WOLF.** `verify-console.sh` grepped the deployed `console.js` for
    `progressRing` and reported "the progress ring is back". The only occurrence was the COMMENT
    explaining why the function had been deleted — a guard failing against the very change it was
    written to protect. It now matches `function progressRing` and `.ring-fill`, which is what its
    own neighbour two sections down warns about: a guard that cries wolf gets deleted.

    **THE RENDER PATH HAD NEVER BEEN MEASURED** and "it feels fine" is not evidence, particularly
    with a frame system, six beats and a shared stage element newly in the tree. Measured through
    `performance` in the page, at **4× CPU throttle**, against a seeded 40-device fleet with 12
    sessions and 25 actions — 30 samples each:

    | screen | nodes | build p50 / p95 | +forced layout p50 / p95 |
    |---|---|---|---|
    | fleet (capacity) | 873 | 3.1 / 7.9 ms | 16.8 / 27.1 ms |
    | catalogue | 450 | 2.1 / 5.4 ms | 11.9 / 26.9 ms |
    | cockpit | 418 | 2.7 / 6.7 ms | 11.5 / 24.4 ms |
    | health | 417 | 1.6 / 4.4 ms | 8.2 / 23.6 ms |

    Worst case is **27ms p95 at 4× throttle** — roughly 7ms on an unthrottled machine, against a
    16.7ms frame budget. One dropped frame, at most, on a heavily loaded laptop.

    **AND THE POLL ALREADY DOES THE RIGHT THING**, which the measurement is what proved. `startPoll`
    compares `pollSignature()` before and after and only calls `render()` when the fetch actually
    brought something new — so an idle farm leaves the DOM untouched entirely. A probe that waited
    seven seconds on a quiet farm saw no rebuild at all; forcing a device state change in Postgres
    underneath the page produced one immediately, and **scroll position survived it** (`<html>` is
    the scroller and the content height is stable across a rebuild).

    That first probe is worth recording as a method note: it called `mod.refreshAll?.()`, which is
    NOT exported, got `undefined`, and reported a scroll position nothing had disturbed. A sentinel
    `data-` attribute on the first row is what caught it — without something proving the render
    happened, the measurement was of nothing.

59. **DOCUMENT 05 CLOSED — APPS, AND A NAME THE COPY PASS MISSED SIX TIMES.** 2026-09-05.

    Auditing §04–§06 against the running console found §05 (Runs) and §06 (Health, organisation)
    already satisfied: the runs disclaimer, Health's "what this page cannot see" panel, the
    shown-once key rendered inline rather than as a modal, and Team's "there is no email on this
    farm" are all there. Recording that rather than re-deriving it next time.

    **A BUILD THAT FAILED TO INSTALL SAID "NOT INSTALLED" AND OFFERED "INSTALL".** The failure WAS
    on the page — in `failureCard`, deliberately scoped to the last thirty minutes so an old one
    does not sit at the top of Apps forever. The consequence nobody had followed through: after
    thirty minutes the failure vanished and the row beneath it looked exactly like a build nobody
    had ever tried. "Not installed" and "tried, and the worker refused it" are different facts, and
    only one of them tells you to read the error before pressing the button again. The row is the
    right home for it because the row is per-build and survives; the card is per-event and should
    not. The button now reads **Retry**.

    **AND THE COPY DECK'S NAMING RULE WAS BEING BROKEN IN SIX PLACES.** `session.device` is the
    WORKER'S LOCAL ID — `dd-cf-1`, `cf-2` — and it was going into the sidebar, the Apps hold strip,
    the sessions table, a toast and the bring-up title. The top bar resolved it correctly, which is
    exactly why it took a screenshot to notice: "MFARM X1 Pro" in the header and "dd-cf-1" under
    "YOUR SESSION" in the sidebar, on the same screen, at the same time. One `deviceLabel()` now,
    including the call site that was already right, so it cannot drift from the ones that were not.

    **A HAZARD WORTH RECORDING.** The full suite failed 8 tests across `reaper`, the idle WebDriver
    sweep and `allocating a device class` — because the 40 devices and 12 sessions I had seeded into
    the LOCAL database for the render measurement were still there, and those suites count rows. The
    next run was clean, because the suites delete on setup. Seeding the dev database breaks the
    suite until it self-cleans, and the failure looks like a real regression in the allocator.

60. **THE FLAKE WAS A REAL BILLING BUG, AND IT WAS NEVER ABOUT TEST ORDER.** 2026-09-05.

    Issue 43 and my own notes have recorded `attempts.test.ts` as an ORDER-DEPENDENT flake for
    weeks — "fails in a full run, passes in isolation, reproduces on `main`". Every part of that
    description was wrong except the last.

    Run in ISOLATION, eight times, it fails about one run in four. There is no ordering involved.

    **THE CAUSE IS TWO CLOCKS.** `session_attempts.started_at` and `metering_events.occurred_at` are
    written by **Postgres's** `now()`. `GET /v1/account/usage` bounded its window with
    `to = new Date()` — the **API server's** clock. Measured on this machine, the database's clock
    runs **1–2ms ahead**. A row written moments ago therefore has `started_at > to`, falls outside
    `started_at < $2`, and is not counted.

    The test asks for usage microseconds after creating a session, which is precisely the window the
    bug lives in — so it lost the race about a quarter of the time. Across two machines the skew can
    be tens of milliseconds or worse, and this is a count **used to bill**: a tenant who starts a
    session and immediately opens their usage page can be told it did not happen. They would
    refresh, see the right number, and never report it.

    **THE FIX IS AN OPEN UPPER BOUND.** Absent an explicit `to`, there is now no upper bound at all
    — "up to now" means "everything so far", and the honest way to express that is to not compare
    against a clock. `counts`, `deviceReliability` and `usage` take `Date | null` and guard with
    `($2::timestamptz IS NULL OR ...)`. An explicit `to` from a caller is still honoured exactly;
    that one is their clock and their intent. `window.to` reports `null` rather than inventing a
    timestamp — no consumer outside the tests reads it.

    **A DETERMINISTIC TEST REPLACES A STATISTICAL ONE.** Racing a 2ms skew is not a test. The new
    one stamps an attempt five seconds into the future — the same relationship a leading database
    clock produces, at a size that cannot be lost in noise — and requires it to be counted. Verified
    both ways: it fails against the old code every time, and passes against the new one. A second
    test holds the other half, that an explicit bound still excludes what falls after it.

    **BEFORE: 1 failing run in 4, in isolation. AFTER: 8/8 clean in isolation, and three consecutive
    full-suite runs at 807/807.**

    The lesson worth keeping is about the DIAGNOSIS, not the bug. "Order-dependent" was a guess
    written down once and then quoted for weeks, including by me, in a memory file. Nobody had run
    the file alone in a loop — which takes four minutes and would have falsified it immediately.

61. **THE FLEET, AGAINST THE PICTURE INSTEAD OF AGAINST MY OWN LIST.** 2026-09-05.

    Rakesh looked at the deployed console and said the overall UI had not changed — that a few
    things had, not the whole. He was right, and the reason is the entry: **I had been checking the
    design package off against my own list of stages rather than against the mockups in it.** Eight
    stages "complete" and I had never once rendered document 03's Fleet frame beside the live one.

    Doing that takes four minutes with headless Chrome and a `file://` URL. It found:

    | document 03 | what shipped |
    |---|---|
    | a device frame on every row | no frame — removed in entry 51 as "a fourteen-pixel sliver" |
    | four nav items under FARM, three under ORGANISATION | five under FARM, a lone OPERATIONS group, and Launch |
    | `Open cockpit`, primary, in the session card | `Cockpit`, ghost |
    | the waiting clause set apart in amber | one flat grey sentence |
    | `450dpi · 384dp` | `450DPI · 384 DP` — `.micro` uppercases |
    | one button per row | the action **and** a Details button on every row |
    | a substitution notice under the table | nothing |

    **THE THUMBNAIL REMOVAL WAS THE INSTRUCTIVE ONE.** Entry 51's reasoning was sound about the size
    I had given it — at 14px a device frame is a dark smudge. The conclusion did not follow. The
    answer to "too small to read" is a taller row, and at 40px with one hairline on the chassis the
    silhouette reads: a 720×1280 row is visibly stubbier than a 1080×2340 one, which is a fact you
    can see before you have read anything. It is what makes the table a rack of devices rather than
    a spreadsheet about devices.

    **THE SUBSTITUTION NOTICE IS BUILT**, and it was the one piece document 03 calls the reason for
    a single Fleet surface. Three clauses, all required: something is free, the class you have been
    working on is not, and the free device is a different SHAPE. The third is what keeps it honest —
    two classes with the same geometry are interchangeable for a layout that will not match, so
    warning about them is the noise that teaches people to dismiss the notice that is real. No ETA,
    because the document's own CONFIRM note says that line needs lease-expiry data we do not have.

    **LAUNCH IS OUT OF THE NAV, and its capability moved rather than died.** Document 06 says the
    palette is *"the reason Launch does not need to be a route"*. The objection that kept the item
    for three weeks was real — nothing else can preinstall a build before handover — so the palette
    now carries "Start a device with a build installed" and the `#/launch` route still works.

    **TWO FIXTURE BUGS FOUND WRITING THE TESTS, both worth the space.** `seed()` did not reset
    `state.lens`, so a test rendering `#/fleet` inherited whichever lens the previous test left and
    asserted against the CATALOGUE while believing it was looking at the capacity table. And my
    substitution fixture spread one device into both slots, so they were the same shape and the
    notice correctly stayed silent — which looks exactly like the feature being broken. A fixture
    that cannot produce the condition proves nothing about the code that detects it.

    And the suite failed one test on two consecutive runs, in two different files, because of the
    fleet I had seeded locally for the screenshots. Second time today; it is in
    [[mfarm-seeding-breaks-the-suite]] and I still walked into it.

62. **THE ANIMATION WAS MOSTLY FAKE, AND DOCUMENT 08 HAD A PANEL WITH NO DATA BEHIND IT.**
    2026-09-05.

    Rakesh: the screenshot inside the frame does not matter — the device that spawns fills it. What
    matters is the FRAMES AND THE ANIMATION, the multiple states of a device coming up, in sync with
    the steps, so it feels like a real device arriving.

    **THREE OF THE SIX BEATS DID NOTHING.** They had a `transition` declared for a property and no
    rule that ever changed it: beat 02's wake glow, beat 04's cross-fade, beat 06's settle. A
    transition with nothing to transition reads as correct code and moves nothing, and no static
    screenshot can see it — I had only ever taken static screenshots.

    Fixed by making every beat a real state change on `data-beat`, and VERIFIED by stepping the
    beats on the real element and capturing a frame **260ms into each transition**, where a settled
    frame would look identical whether or not anything moved. `theme.test.ts` now asserts each beat
    changes a property, which is the failure with no other symptom.

    **AND THE BEAT FOLLOWED THE ELEMENT INTO THE COCKPIT** — the cost of the continuity rule.
    Because the frame is deliberately never unmounted, a leftover `data-beat="2"` held the chassis
    flat and the contact ellipse at zero on a fully attached session: the device arrived in the
    cockpit looking like it had not finished arriving.

    **DOCUMENT 08's HANDOVER PANEL IS BUILT.** *"You asked for an X1 Pro. You have an unprofiled
    device."* It is the other half of the substitution story — the Fleet's notice fires BEFORE you
    start, when you still have a choice; this fires after, when a session already holds the wrong
    class. It needed an API field: `constraints->>'profile'`, which migration 006 already stores so
    `promote_queued` can re-apply it, now returned as `requestedProfile`.

    **AND IT IS HONEST ABOUT WHEN IT CAN FIRE.** Since ADR-0025 the console always constrains, so a
    console-started session cannot land here — the allocator queues rather than substituting. What
    can: a session started by the CLI or a WebDriver suite that named a class and accepted a
    substitute, then opened in the console. `matchedProfile` gates the whole panel, because a caller
    that named no class asked for nothing in particular and cannot have been disappointed.

    Also checked: **document 02's geometry table matches `frame.js` exactly** — all four kinds,
    every ratio, chassis radius derived rather than picked. That is the one document I built from
    the prose and got right, because the prose WAS the numbers.

    The SQL comment cost a TS1005 on a line of prose, from a backtick inside a template literal.
    Third time; it is in [[mfarm-sql-comment-backticks]] and I still wrote it.

63. **THE UI REVAMP, VERIFIED ON REAL HARDWARE — AND WHAT USING IT FOUND.** 2026-09-05. Control
    plane `886cb47`, lab up for 14 minutes.

    Rakesh asked for an exploratory pass with a user's eye, then a real bring-up. Both were worth
    more than the assertions that preceded them.

    **CLICKING EVERY CONTROL ON EVERY SCREEN** found four defects no test could see, because they
    are about what a control DOES rather than what a screen says: a session's length rendered as
    `mm:ss` so "Released by you at 14:29, after 20:00" read as two clock times (S1); "Find machine"
    with an empty field returning in silence (S2); every in-use fleet row carrying two controls to
    one destination; and an empty state pointing at a surface by its pre-IA name.

    **AND ONE THAT COST ME AN HOUR.** I explored against the wrong tenant without noticing, because
    a person in more than one org cannot tell which they are in — the org name is in the avatar's
    `title` and nowhere else. Their sessions, keys and apps silently belong to an org they did not
    choose. That is D8 and it is the most user-visible gap in the register.

    **ON REAL HARDWARE, the choreography works.** A live Cuttlefish device streams into the frame at
    1080x2340 / 50fps / 35ms, the punch-hole over its own reserved status-bar region. A full Launch
    ran acquire → ready → attach → stream → install → open, the worker confirming the install in
    about 8 seconds, and the beat cleared on handover. The build's tile waited outside the frame
    exactly as document 04's no-byte-progress fallback says.

    **THE CHOREOGRAPHY IS ALSO ALMOST UNREACHABLE**, which is the finding that matters. Pressing
    Start on a Fleet row goes STRAIGHT to the cockpit — `startSession` jumps as soon as a device
    comes back — so the six beats only play from `#/launch` or when the request queues. On a warm
    farm, which is the normal state, nobody ever watches the device arrive. That is D14 and it is
    the gap between "the animation is correct" and "the animation is seen".

    **THE LAB'S BOOT SELF-HEAL HAS BEEN DEAD SINCE 3 SEPTEMBER.** `mfarm-farm.service` exits in one
    second on every boot: a preflight refuses to continue while `BACKUP_BUCKET` is empty. The guard
    is right and the consequence is invisible — devices recover anyway because `mfarm-worker.service`
    is a separate unit. My own memory that "both VMs come back to a working 2-device farm on a plain
    `instances start`" had been stale for two days and I quoted it while starting the lab.

    `docs/DEFECTS.md` now holds all seventeen, with severity by what each costs a person.

64. **THE TWO S2s, AND A GUARD I ALMOST SHIPPED BLIND FOR THE FOURTH TIME.** 2026-09-05.
    Control plane `2390d7f`.

    **D14 — PRESSING START WENT STRAIGHT TO THE COCKPIT.** `startSession` jumped to
    `#/sessions/<id>` the moment the allocator returned a device, which on a farm of pre-booted
    devices is almost always. So every one of the six beats played only from `#/launch` or when a
    request queued: on a warm farm nobody ever saw the device arrive. The animation was correct and
    unseen, which is the whole distance between building a thing and shipping it. Start now routes
    through the bring-up screen, and it is not a delay — `bringupDone` hands over the moment the
    session is ACTIVE and the socket has settled.

    **D8 — WHICH TENANT AM I IN.** The org name lived in the avatar's `title` and nowhere else, so a
    person with two memberships had their sessions, keys and builds silently belong to a tenant they
    did not choose. `/v1/auth/me` now returns every membership — always, not only when there are
    several, because a caller who has to ask "is this longer than one" will forget to — and the
    header names the org with "1 of N orgs" where a choice is being made for them.

    **D13 — THE DEVICE HOST'S BOOT UNIT.** It failed on every boot from 3 to 5 September, exiting in
    one second on "BACKUP_BUCKET is empty" — a control-plane backup policy that a machine with no
    database has no business having an opinion about. The check for "which machine is this" already
    existed in `farm-up.sh`, four sections too late. It now runs early, and a device host stops
    before the control-plane work entirely.

    **AND THE FOURTH TIME TODAY I WROTE A GUARD THAT COULD NOT SEE ITS OWN SUBJECT.** The first
    version of that check sat ABOVE `. "$ENV_FILE"` and read `CONTROL_PLANE_URL` before anything had
    defined it — so it would have been dead code protecting against dead code. Caught by asking
    where the variable comes from before committing. The other three today: a grep for
    `progressRing` matching the comment explaining its deletion; a theme test slicing the stylesheet
    and reporting eighteen correct rules as violations; and an empty-fleet guard counting passing
    assertions instead of attempted allocations. `deploy/farm-up.test.mjs` now asserts the ORDER of
    the guard against the source line, which is the only part that was ever wrong.

    Suite: 1374 tests across every workspace. One unidentified failure in five full runs, name not
    captured, three clean runs after it — recorded in `docs/DEFECTS.md` rather than called resolved.

65. **"THE ONLY PART THAT WAS EVER WRONG" WAS THE WRONG PART.** 2026-09-05. Control plane
    `c5f0af5` → `dc7299c`.

    Entry 64 ends: *"`deploy/farm-up.test.mjs` now asserts the ORDER of the guard against the source
    line, which is the only part that was ever wrong."* It was not. **The D13 fix did not work, and
    a watched boot was the only thing in the system capable of saying so.**

    **WHAT THE BOOT SAID.** Lab started, checkout moved to `c5f0af5`, rebooted.
    `mfarm-farm.service`: failed 13:11:42 → 13:11:43, `status=1/FAILURE`. The same one-second exit
    on the same `BACKUP_BUCKET` message as before the fix, now with the fix in it.

    **WHY.** The guard read `CONTROL_PLANE_URL` out of `$ENV_FILE` — `deploy/.env`. That file has
    never contained the key. `install-worker-service.sh:79` writes it to
    `deploy/.state/worker.env`, which is the **worker unit's `EnvironmentFile`**: a different file,
    read by a different process, for a different unit. On the lab it holds
    `CONTROL_PLANE_URL=https://34-100-138-213.sslip.io`. The guard read the right variable from the
    wrong file, so on the only machine it exists for it always saw empty and fell through to the
    control plane's backup policy.

    **THE TEST AGREED WITH THE BUG.** It asserted the guard appeared on a line below
    `. "$ENV_FILE"`. That is a true statement about the text of the script, it stayed true, and it
    is compatible with the variable being absent from every file on the machine. Entry 64 called
    the ordering "the only part that was ever wrong" — the ordering was the part that was *right*.
    Guard and test were built on one premise nobody checked against the box, so they confirmed each
    other. This is [[mfarm-false-premise-controls]] with a test attached, and the test made it
    worse: it converted an unverified claim into a green one.

    **THE FIX IS A FUNCTION, BECAUSE A GUARD YOU CANNOT EXECUTE HAS ONLY BEEN REVIEWED.**
    `deploy/lib/host-role.sh` takes the deploy directory and the kvm node as arguments, so a test on
    a laptop with no `/dev/kvm` can put the lab's real file shape behind it and watch it decide.
    Eight tests run it. Proved non-vacuous with a negative control: the shipped logic answers "not a
    device host" on that fixture; the new logic answers "device host". Loopback is rejected **by
    value**, so a single-host farm keeps its own control plane — not by the absence of `worker.env`,
    because reasoning from a file's absence is what produced the first fix.

    **AFTER `dc7299c`:** `active (exited)`, `status=0/SUCCESS` at 13:22:09, printing
    `==> Device host … a control plane at https://34-100-138-213.sslip.io that is not here`. First
    clean boot of that unit since 3 September. `verify-live.sh`: 3 devices READY, screen-stream
    declared, `farm.mfarm.dev` serving, coturn answering. `verify-console.sh` 62/62.

    **TWO THINGS THE LAB WINDOW FOUND THAT NOBODY WAS LOOKING FOR.**

    **D18 — RELEASED IS NOT DEPLOYED.** The farm was serving
    `ghcr.io/rkcr007/mfarm-api:886cb47` while `main` was two merges further on. PR #102's D14 and D8
    merged at 11:28 and released at 11:34, and the farm went on serving the previous image until I
    deployed at 13:08 — ninety minutes in which `docs/DEFECTS.md` claimed they were "in the deployed
    build". Found by reading `docker ps` for an unrelated reason. The console's build badge reports
    what IS serving; nothing anywhere reports what SHOULD be.

    **D19 — THE CHECKOUTS ON BOTH BOXES HAD DRIFTED.** `mfarm-cp` was on a **detached HEAD at
    `886cb47`** — a state a memory explicitly records as fixed. `mfarm-lab` was **66 commits
    behind**, on PR #81. That one is not cosmetic: the lab's boot unit and worker unit both
    `ExecStart` out of that working tree, so the farm had been running agent code from 66 commits
    ago while the control plane ran today's.

    **AND THE DISCIPLINE THAT ACTUALLY CAUGHT THIS**, which is worth more than the fix: D13 was
    written down as *"reasoned and unit-tested, not watched boot — needs one lab start to confirm"*
    instead of being filed with the other fixes. Had it been recorded as fixed, the boot unit would
    have stayed dead and green.

66. **THE SEVEN UI DEFECTS, AND A TEST FILE WRITTEN AGAINST THE LESSON FROM ENTRY 65.** 2026-09-05.
    Console `db8f2fa` → this change.

    All seven of the console-only defects in `docs/DEFECTS.md`, implemented in
    `apps/api/public/console.js` and `console.css`. Not D1, D2 or D4: those need data the API and
    the worker do not send — the last health-check outcome and its age, `screen` on a physical
    handset, and a lease-derived ETA — and building the UI for absent data is how a console starts
    depicting things nobody reported.

    **THE CONSOLE PEOPLE USE IS THE VANILLA ONE**, checked before a line was written rather than
    assumed. `https://farm.mfarm.dev/` loads `/console.js`; `apps/console/` is a React app whose
    build output is served at `/app/` and is not what the Fleet, the cockpit or the bring-up screen
    render from. Asking the deployed page what it LOADED is [[mfarm-unused-asset-looks-fine]], and
    it would have been an easy day's work in the wrong file.

    **D3 (S2) — THE BUILD, FROM WHERE THE DEVICE IS CHOSEN.** Preinstall lived only behind
    `#/launch`, so somebody on the Fleet looking at the device they wanted had to leave the surface
    they were choosing on and re-pick the same class from a picker. `startSession` takes a build
    now, and sets `state.bringup` BEFORE navigating — after would race `watchBringup`, which treats
    a missing bringup as "somebody followed a link" and rejoins with `appId: null`, silently
    dropping the build on exactly the fast path this was added for. Offered on the fleet row, the
    catalogue card and device detail; never on an empty library and never on a busy device.

    **D9 — HEALTH NAMED A DEVICE AND GAVE NO WAY TO REACH IT.** The name is now the same
    `fleet-open` control the Fleet uses. `Recover` carries both of its gates: admin, because the
    route is admin-only and a member would get a 403; and NOT on a host-sourced quarantine, which is
    entry 54's defect — that device returns on its own, and authorising a recovery asks the host
    that is not answering.

    **D10 and D11 — the ended cockpit**, which is one screen and document 04 S4. A third stage mode:
    the rail is EMPTIED rather than disabled (none of it will ever work again for that session,
    which is a different thing from a capability the device lacks), the frame shrinks, flattens and
    dims instead of being replaced, and the four numbers move beside it. QUEUED is explicitly not
    ENDED — the same conflation `paintOverlay` already had to be corrected for.

    **D15 — the tile was anchored to the wrong box.** `top: 6px` measured from the STAGE, whose
    height is the viewport's, so how far the frame's top edge sat below it varied: roomy on a short
    screen, about twenty pixels on a tall one, at which point the tile overlapped the bezel it was
    waiting above. It is a child of `.dev-fit` now at `bottom: 100%`, so "outside the frame" is a
    fact in every viewport and the landing travel is measured from the same edge. Also found while
    in there: the tile never got hidden on handover, so the cockpit could inherit it.

    **D16 — the two beats a worker answers for.** Document 04: *"Steps 5 and 6 are different, and
    look different… There is nothing to fill, so these beats breathe — the amber mark pulses on the
    2.2s system loop. A filling bar here would be the one lie that discredits the other five."* They
    were a spinning purple ring, which is a depiction of travel toward a destination on the two
    steps where nothing is travelling and the wait is longest.

    **D17 — two unprofiled devices.** NOTHING IS INVENTED, because there is nothing to invent: no
    serial, no instance number, and ADR-0026 keeps the host off tenant surfaces deliberately. The id
    IS the distinguishing fact, so it stops being styled as caption grey — the console's word for
    "you may skip this" — on exactly the rows where it is the whole answer, and the title says why.
    Rows whose name is unique keep the quiet caption, or the emphasis would mean nothing.

    **AND THE TESTS, WHICH ARE THE POINT.** Twenty new assertions, every one of them rendering the
    screen and reading the tree rather than reading the source. Then the thing entry 65 says to do:
    **a negative control**. Reverted `console.js` and `console.css` to `main`, ran the same file, and
    16 of the 20 fail. The four that pass either way are absence assertions — an empty library, a
    busy row, a host-sourced quarantine, a member without the admin route — which correctly hold in
    both directions and are worth having for the day somebody removes a gate.

    That control also caught a bad test while it was being written. `assert.doesNotMatch(sheet,
    /\.dev-tile\s*{[^}]*top:\s*6px/)` failed against the FIXED stylesheet, because the rule's new
    comment explains why `top: 6px` was the wrong anchor — and a regex over a file cannot tell an
    explanation from a declaration. The helper strips comments now. It is the same shape as the
    `progressRing` grep in `verify-console.sh` that matched the comment describing its own deletion,
    and as entry 65's line-number assertion: **a test that reads text will eventually read prose
    about the bug and call it the bug.**

67. **THE SEVEN, WATCHED ON THE FARM — INCLUDING THE TWO THAT ONLY EXIST WHILE A WORKER IS BEING
    WAITED ON.** 2026-09-05. Console `45683f9`.

    Deployed and verified in one window. Signed in to `https://farm.mfarm.dev` in a real browser as
    the farm's own `admin@mfarm.local` (the account `farm-up.sh` provisions; password in
    `deploy/.state/console_password`), with the build badge asserted on every capture — a
    screenshot that cannot name its own build proves nothing, and a cached bundle looks exactly
    like a fix that landed.

    **D3, D9, D10, D11, D12, D15, D16, D17 all closed.** The static ones were read off the page.
    The two that could not be: D15 and D16 exist only while a worker is being waited on, which no
    fixture and no static route produces — so "With a build…" was pressed for real, the dialog
    allocated an MFARM X1, queued Alaan staging, and the worker confirmed the install about twelve
    seconds later. That single run verified D3 end to end and both bring-up defects at once.

    **The tall viewport was the point for D15.** Captured at 1500×1500 deliberately: the tile's
    overlap was viewport-dependent and a short window was the case that always looked fine. It
    waits clearly above the frame while queued, and lands inside the screen, green, on
    confirmation. **D16 is visible as two different marks in one list** — "Installing Alaan
    staging" amber while "Device ready" above it keeps the purple ring, then "Opening …" turning
    amber as it becomes the beat being waited on. Document 04's "steps 5 and 6 are different, and
    look different", which is the sort of claim only a photograph settles.

    **D12 was confirmed by eye for the first time** on the way past — "ran 1 minute", "Released by
    you at 18:51, after 1 minute". It shipped in `f632e86` and had been suite-covered only.

    **TWO THINGS THE HARNESS GOT WRONG FIRST, both of which produced a plausible artefact.**

    Injecting the session cookie into headless Chrome gave three screenshots of the SIGN-IN PAGE.
    They were real PNGs of the right size and would have been filed as evidence by anybody who did
    not open them. The cause: `curl`'s cookie jar writes an HttpOnly cookie with a `#HttpOnly_`
    prefix on the domain, and the parser skipped every line starting with `#` as a comment. Filling
    the login form is what the harness does now — it exercises the real path and has no cookie
    plumbing to get wrong. **The general form: a capture that succeeded is not a capture of the
    thing you asked for.** Same family as [[mfarm-unused-asset-looks-fine]].

    And the CSS assertion in the new tests failed against the FIXED stylesheet, because
    `/\.dev-tile\s*{[^}]*top:\s*6px/` matched the COMMENT explaining why `top: 6px` was the wrong
    anchor. A regex over a file cannot tell an explanation from a declaration. The helper strips
    comments now. Third instance of this exact shape: entry 65's line-number assertion, the
    `progressRing` grep in `verify-console.sh` that matched the comment describing its own
    deletion, and this.

    **Left behind, deliberately:** the session created for the verification (`1c2e67f0`) was not
    released. Cookie-authenticated `DELETE` needs a CSRF token the script did not carry, and by
    then the lab was stopped — firing a reset at a host that no longer exists is worse than letting
    the 30-minute lease expire, which the control-plane reaper handles on its own.

    **Not D1, D2 or D4**, which need data the API and worker do not send. Lab up ~35 minutes, stopped.

68. **D1 AND D4 BUILT; D2 WAS NOT A DEFECT.** 2026-09-05/06. Control plane `08fa8a0` → this change.

    The three that were "waiting on data". Two of them genuinely were. The third was waiting on
    somebody checking.

    **D1 — WHAT THE FARM LAST CONFIRMED, AND WHEN.** Document 05 §06 puts an outcome and an age on
    every Health row; the list projection carried neither, so a row could only repeat its own state
    pill. `GET /v1/devices` now sends `lastResetAt` and the page says "reset confirmed 4m ago",
    "check failed 2d ago", "host stopped beating 90s ago", or "no check recorded".

    **AND NOT THE JOIN THE DEFECT ASKED FOR**, which is the part worth keeping. `docs/DEFECTS.md`
    proposed a lateral join onto `device_reset_attempts`. That table is written by migration 032
    only when a reset has been outstanding too long or has been escalated — outcomes
    `timed-out | succeeded | escalated` — so **a healthy device has no rows in it at all**. The join
    would have answered "nothing recorded" for exactly the devices that are fine, on most of the
    fleet, and it would have looked like a working feature. `last_reset_at` is the column that means
    what the design is reaching for: stamped both by a worker confirming a snapshot restore and by
    `complete_recovery` when a released quarantine passes its check. There is a test whose whole job
    is to assert the attempt ledger is EMPTY for a confirmed device, so the join cannot come back.

    The words are not the design's and that is deliberate. "Check passed" would overclaim: this farm
    runs a health check in one place only — the recovery gate — not on a sweep of healthy devices.
    The failing side IS the design's verbatim, because there it is exactly true.

    **D4 — "AT MOST", NOT "ABOUT".** Document 03 wants "the next X1 Pro frees in about 12 minutes"
    and its CONFIRM note says it needs lease-derived data. The data was always there. What was
    missing was a form of words the data supports: `expiresAt` is an UPPER bound, because a holder
    can release early and because somebody ahead of you takes the device first. Both objections are
    about the word "about". Neither touches what the bound does support — the device WILL be free by
    then, since the reaper enforces the lease. So the line reads "frees in at most 12 minutes": a
    fact rather than an estimate, and about the DEVICE rather than about your wait.

    **D2 — THE CLAIM WAS FALSE, AND IT TOOK FOUR READS AND ONE QUERY.**

    It said "the worker registers no `screen` for real devices". The agent has read a handset's
    panel with `wm size` / `wm density` since `c00114f`, **2026-08-24 — twelve days before the
    defect was written down**. `physical.ts` falls back to a real geometry when that read fails, so
    the field cannot be empty. `agent.ts` sends `info.screen` for every tier, on the same line the
    two Cuttlefish devices arrive through. The API upsert stores it and re-asserts it. And
    `physical.test.ts:99` has been asserting the backend reports a usable geometry the whole time.

    The contradiction that had to be resolved before calling it stale: the row was CREATED
    2026-08-27, after the screen code landed, and still has NULL screen. One query settled it —
    `last_heartbeat_at` for that device's host is `2026-08-29 01:30`, and the device row's
    `updated_at` is `01:32` the same morning. **The host has been silent for eight days**; nothing
    with the current agent has ever registered that phone. Most likely it ran an older published
    agent, which is [[mfarm-released-is-not-deployed]] wearing a third hat.

    So D2 stays open and is NOT a code change. What it needed was the guard nobody had written:
    `device-health-fields.test.ts` registers a handset with a panel through the real route and
    asserts it comes back out of the tenant list. **That test passes against unmodified code** — it
    is a guard, not a fix, and saying so is the difference between closing a defect and hiding one.
    Closing it for real needs the handset plugged into a host running a current agent.

    **THE SHAPE TO REMEMBER**: a defect register decays exactly like a memory or a comment does. Two
    of these three entries named a cause, and one of the two causes was wrong. Grep the VERB before
    building against the noun — [[mfarm-spec-docs-overstate]] said this about specs, and it is just
    as true of a bug list I wrote myself yesterday.

    Suite 1415 green, typecheck clean. Typecheck caught two implicit `any`s in the new test helpers
    that `node --test` had happily stripped and run — step 3 of the definition of done, doing its job.

69. **D1 AND D4 WATCHED, AND D1 CAUGHT SOMETHING ON ITS FIRST DAY.** 2026-09-06. Console `0141e8e`.

    **D4, with the farm deliberately filled.** Four sessions taken through the API until
    `available` hit 0, one of which queued — the design's own scenario. The headline read: *"Every
    device is in use. One person is waiting — the next Unprofiled device frees in at most 25
    minutes."* Document 03's structure, its amber emphasis on the waiting clause, and "at most"
    where it says "about".

    **D1, and the row that earned the feature.** The Health page showed MFARM X1 as
    **`RESTORING` — "reset gave up 12m ago"**, in red. That was not a fixture. The session I left
    un-released at the end of entry 67, on a lab I then stopped mid-reset, had exhausted its reset
    budget (migration 032). **The state pill said the device was busy restoring; only the new line
    said the restore had given up twelve minutes earlier.** That gap — between "not allocatable"
    and "not allocatable and nobody is coming" — is the whole reason document 05 §06 puts an
    outcome on the row, and it took one deploy to demonstrate it on a real device.

    Cleared with `clear-reset-escalation` and the X1 was READY in 80 seconds. Which also closes the
    loose end entry 67 recorded: letting that lease expire was the cheap choice at the time, and it
    cost a device an escalation. **A session on a host you are about to stop is worth releasing
    before you stop it**, even when the reaper would eventually cope.

    The handset read "reset confirmed 9d ago" — D2's staleness, rendered on the page, without
    anybody having to run a query.

    **TWO AUTH SHAPES, LEARNED BY GETTING THEM WRONG.** `DELETE /v1/sessions/:id` takes a tenant API
    key on `authorization: Bearer` and needs no CSRF; `POST /v1/devices/:id/clear-reset-escalation`
    is an ADMIN USER route and refuses an API key outright — "This endpoint requires a signed-in
    user session". Cookie plus `x-mfarm-csrf`, from the login response's `csrfToken`. Entry 67's
    un-released session was a CSRF failure on the first of those two; it was the wrong credential
    for the route, not a missing token.

    Lab up ~25 minutes, farm left at 4 READY + 1 quarantined, lab stopped.

70. **AN EXPLORATORY PASS OVER THE WHOLE CONSOLE — FIVE DEFECTS, AND ONE OF THEM IS THE FARM.**
    2026-09-06. Console `034b1dd`.

    Rakesh asked for exploratory testing after the integration, on the reasonable suspicion that
    nine changes across three layers verified in isolation might not hold together. **They did.**
    Every one of D1, D3, D4, D9, D10, D11, D15, D16 and D17 behaved on a live farm, in both themes,
    with **zero console exceptions and zero failed requests across every surface**. The full
    journey — Fleet → "With a build…" → bring-up → cockpit → install → launch → release → ended —
    ran end to end with the app visibly on screen at 50fps.

    What the pass found was five defects that had nothing to do with the integration, which is what
    exploratory testing is for.

    **D21 (S2) — an escalated device is invisible and unrecoverable in the console.**
    `resetEscalation` has been on both API projections since migration 032. The console renders it
    in exactly ONE place: the Health line I added yesterday for D1. Not on the device's own page —
    the page a person opens to act on it. And `clear-reset-escalation` has **no UI at all**;
    recovering MFARM X1 twice today needed `curl`. Yesterday's feature is currently the only thing
    in the product that can see this state.

    **D22 (S2) — the Fleet's "Live" lens lists ended sessions.** 50 of 50 rows read ENDED, under a
    tab whose badge counts only live ones — so the tab shows no number above a full table.
    `screenSessionsBody()` renders all of `state.sessions`; nothing filters to the states the badge
    is computed from. Two numbers on one screen derived from different sets.

    **D23 (S2) — the cockpit's default log filter hides everything.** "This app" matched **0 of 270
    lines** on a session where the build was installed, launched and visibly on screen. Every tag on
    this device class is a system one — `adbd`, `logd`, `WifiService` — and there is no
    `ActivityManager` line at all, which is precisely the fallback `visibleLog`'s own comment says
    the name-match relies on: *"catches the framework's own lines about the app (`ActivityManager`,
    `JobInfo`, install and launch)"*. It does not, here. [[mfarm-comments-as-rumour]] again, and the
    comment is one I wrote.

    **D24 (S3) — releasing leaves a live rail on screen for ~7–12 seconds.** `releaseSession`
    refreshes `devices` and `sessions` and calls `render()` immediately, but never `state.detail` —
    and `screenCockpit` PREFERS `state.detail`. So the confirm actively repaints a stale live
    cockpit: fourteen enabled controls aimed at a device that is being wiped. Measured across a
    fresh session: `mode=session` at t+2s and t+7s, `mode=ended` at t+12s, when the poll's 10s
    staleness rule finally re-reads the detail.

    **D25 (S4) — "after 7 seconds" beside "00:06 held for"** on one card, because `lengthInWords`
    rounds and `clock` floors.

    **AND THE FARM ONE, which is the most serious.** `cf-4` burned two full reset budgets in thirty
    minutes. The worker log has the cause: Appium for cf-4 exited at `19:51:23`, the agent logged
    `incident on cf-4: appium-failure` and announced it would drain the device — and **no
    `resetting cf-4` line appears in that window at all**. The control plane offered a reset three
    times, the worker never performed one, and migration 032 escalated the device out of the pool.
    Two recovery mechanisms fighting: the agent withdraws a device because its AUTOMATION server is
    unhealthy, the control plane escalates it because its RESET did not happen. A reset is a
    `cvd`/adb operation with nothing to do with Appium — a device that cannot take a WebDriver
    session can still be restored, and should be.

    **THE INSTRUMENTATION IS WHY THIS PASS WAS WORTH RUNNING.** Console exceptions, page exceptions
    and every response ≥400 were collected for the whole session and printed whether or not
    anything looked wrong. That is what makes "zero errors" a finding rather than an absence of
    looking — and it is what let me state plainly that the integration held, instead of hedging.

71. **THE FIVE THE EXPLORATORY PASS FOUND, AND THE FARM ONE UNDERNEATH THEM.** 2026-09-06.

    **MIGRATION 038 — A RESET NOBODY WAS THERE TO ATTEMPT IS NOT A STALLED RESET.** `cf-4` escalated
    itself out of the pool twice in thirty minutes with nothing wrong with it. The agent drains and
    EXITS to withdraw a capability, which stops every backend on the host and cold-boots them on the
    way back; that took thirteen minutes, during which the host sent no heartbeats and performed no
    resets, and the reaper counted three attempts against a device that had never been offered one.

    `count_stalled_resets` now requires the host to have beaten inside the same window the reset is
    judged over. **The two mechanisms were both firing on one outage, and only one of them heals** —
    a silence quarantine is undone by the next heartbeat (016's whole point is that its evidence is
    falsifiable), while a reset escalation is deliberately terminal and waits for a human. Letting a
    host outage produce the non-self-healing one meant every agent restart permanently cost a device.
    It is not a forgiving budget: a host that is beating and failing to reset burns it exactly as
    before, and there is a test whose only job is that contrast.

    **AND THE SECURITY TESTS CAUGHT WHAT THE MIGRATION LOST.** `DROP FUNCTION` + `CREATE` resets
    ownership and grants. A SECURITY DEFINER function recreated by the migration runner is owned by
    `mfarm` — a superuser — so every caller would have run as one with RLS off; and Postgres grants
    EXECUTE to PUBLIC on every new function, so `mfarm_app` could reach a fleet-wide write. 032 had
    set both; recreating it silently undid them. `definer-acl.test.ts` failed on both halves, by
    name. **A migration that recreates a definer function must re-assert `OWNER TO mfarm_definer`
    and `REVOKE EXECUTE … FROM PUBLIC, mfarm_app`** — that is now written into 038 with the reason.

    **D21 — an escalated device can finally be seen and resumed.** Device detail carries its own
    amber panel: what gave up, when, how many attempts, and why the device still reads CLEANING
    rather than QUARANTINED (032 is explicit that quarantining would also stop the offers that are
    the only thing which could fix it). Admin-gated **Resume recovery** behind the same confirm shape
    the quarantine release uses. The Fleet row stops saying "Snapshot restore in progress" about a
    restore that gave up.

    **D22 — one predicate.** `liveSessions()` now feeds BOTH the Live badge and the Live table, so
    they cannot describe different sets again. `#/sessions` keeps every row; it is the history.

    **D23 — the default cannot be a filter that hides everything.** Scope defaults to `all`. The
    scope remains as a narrowing you turn on, and an empty pane says why it is empty, naming the
    package — the counter already admitted it was filtering ("260 hidden") and that was not enough,
    because the thing a person looks at is the pane.

    **D24 — `releaseSession` awaits the detail before rendering.** It refreshed devices and sessions,
    called `render()`, and never touched `state.detail`, which `screenCockpit` PREFERS. The confirm
    repainted a live cockpit with fourteen enabled controls aimed at a device being wiped.

    **D25 — both forms floor now**, so "after 6 seconds" and "00:06 held for" agree.

    **AND A TEST OF MY OWN THAT WAS VACUOUS TWICE.** First
    `mod.lengthInWordsForTest?.(…) ?? '6 seconds'` — an optional call with the expected value as its
    fallback passes whether or not the function exists. Deleted. Then
    `assert.equal(mod.state.log.scope, 'all')`, which reads a SHARED MUTABLE SINGLETON that earlier
    tests in the same file have already written to — it passed against the unfixed console, which is
    how it got caught. Rewritten to import the module fresh under a query string, since ESM caches
    by URL and a new URL gives pristine state. **The negative control is what found both**: 7 of the
    new assertions fail against `main`, and any that did not had to be explained.

    Suite 1430 green, typecheck clean.

72. **ALL FIVE WATCHED, INCLUDING THE ONE THAT NEEDED A FAULT TO EXIST FIRST.** 2026-09-06.
    Console `1eba6c6`.

    D22 and D23 were visible the moment the deploy landed — the Live lens went from fifty ENDED rows
    to "No sessions", and the log pane from empty to 600 lines on a fresh session. D24 re-measured
    the way it was found: `mode=ended`, rail 0, at **t+2s**, against `session`/14 buttons at t+7s
    before.

    **D21 could not be verified by waiting**, because it needs a device whose reset budget is spent
    and the farm had just healed itself. So I induced one — set `reset_escalated_at` on `523581b7`
    directly, watched the whole path, and cleared it: the Fleet row read *"its reset gave up · 12m
    ago — open it to resume"* instead of "Snapshot restore in progress", the panel explained why the
    device still reads CLEANING rather than QUARANTINED, the dialog authorised it, the escalation
    cleared, and the device was READY again eighty seconds later. Inducing the fault is the only way
    to see a recovery path, and it is worth doing deliberately rather than waiting for the farm to
    break on its own.

    **AND THE DRIVER CAUGHT A NAMING SLIP OF MINE.** Clicking "Resume recovery" hit the PANEL's
    button rather than the dialog's confirm, because I had given both the same label. A human is
    protected by the scrim, so this would have gone unnoticed — but it also breaks the convention
    device detail already follows: the quarantine dialog's confirm says "Authorise recovery" rather
    than repeating its panel's button, because **a confirm should name what is being granted**. Mine
    now says **"Queue a reset"**, which is exactly what it authorises.

    Farm left at 4 available, lab stopped.

73. **THE PROTOCOL CHANGE HAD ALREADY SHIPPED — THE FIX WAS DELETING WHAT IT REPLACED.** 2026-09-06.

    Asked to make the protocol change that would let the agent withdraw a capability without
    restarting. **It was made on 2026-09-01.** `POST /workers/heartbeat` reconciles the per-device
    automation map the agent had always been sending — endpoint gone, `webdriver` stripped; endpoint
    back, `webdriver` restored; host-scoped; never touching `state` — and `http.test.ts` has covered
    every branch of it since.

    What nobody removed was the mechanism it replaced. `index.ts` still read: *"capabilities are
    written at registration only, so one device's `webdriver` cannot be withdrawn without
    re-registering the host… That needs the heartbeat to carry capabilities."* It carried them
    already. **The comment outlived the constraint by five days and cost a thirteen-minute farm
    outage** — and I quoted that comment back to Rakesh as the reason a protocol change was needed,
    which is [[mfarm-comments-as-rumour]] doing it to me twice in one week.

    So the fix was deletion: the withdraw timer, the grace window, the drain-and-exit, and a warning
    telling people to restart the agent to pick up a recovery that is now automatic. ADR-0027
    records it and marks ADR-0003's implementation note superseded. **What still drains, and must: a
    device ARRIVING** — the heartbeat reconciles devices it knows and cannot create one.

    `agent.test.ts` gains the assertion the deletion rests on, end to end against a real control
    plane: withdraw an endpoint at runtime, and the next beat strips `webdriver` from that device
    only, leaves the sibling advertised, leaves the device READY, and restores it later.

    **D18/D19 — "is this farm running main?" now has an answer.** `deploy/check-deployed.sh` reports
    the serving image, the control plane's checkout and the device host's, and `verify-live.sh` —
    the script already run after every `instances start` — asks it too. The assertion that matters
    is that **`unknown` never scores as up to date**: every gatherer is an ssh that can fail, and a
    check going green on a farm it never reached is worse than no check.

    **D20 — the boot unit is in the repo**, without the `CF_INSTANCES` it had no business declaring.

    **D2 — the console stops reporting a stale row as a fact about the device.** The list carries
    `hostLastSeenAt` now, so a blank geometry reads "last heard from this device 9d ago" where the
    host is silent and a bare "not reported" where it is beating. Those call for opposite actions.

    **TWO THINGS THE EXISTING TESTS CAUGHT THAT REVIEW DID NOT.**

    `definer-acl.test.ts` failed because migration 038's `DROP` + `CREATE` reset the function's owner
    to a superuser and re-granted EXECUTE to PUBLIC — see entry 71 and architecture rule 5.

    And `device-health-fields.test.ts` returned **500** because I joined `hosts` inside `withTenant`.
    Migration 002 revokes `hosts` from `mfarm_app` entirely; the correct shape is the one
    `/devices/:id` already uses — the tenant read is the authorisation, and only the ids that
    survived RLS are carried into a system-pool read. The code comment explaining that was four rows
    from where I was typing.

    Also: TS1005 on a line of prose, because a SQL comment inside a template literal contained
    backticks. [[mfarm-sql-comment-backticks]], exactly as written down.

    **The open register is empty for the first time** — twenty-five recorded, twenty-five closed.
    Which says the last pass found everything it found, and nothing more.

74. **ALL FOUR WATCHED, AND THE INSTALLER GOT ONE WRONG IN A WAY ONLY RUNNING IT SHOWED.**
    2026-09-06. Control plane `c588ee2`.

    **ADR-0027, on hardware.** Killed Appium for `cf-4` on the lab and read the journal:

    ```
    10:41:28  no automation endpoint is serving cf-4; `webdriver` dropped for it
    10:41:28  Appium for cf-4 is no longer ready — withdrawing `webdriver` for that device on the
              next heartbeat. Every other device on this host, and every live session, is unaffected.
    10:41:31  automation endpoint for cf-4 is http://…; `webdriver` advertised for it
    10:41:31  Appium for cf-4 is ready — `webdriver` advertised again on the next beat
    ```

    **`MainPID` 9173 before and 9173 after.** Withdrawn and restored in THREE SECONDS, one device,
    no restart, no cold boot, the other three untouched. The same sequence used to start a 60s timer
    and then take the host down for thirteen minutes.

    **D18/D19 earned their keep on the first run.** `check-deployed.sh` immediately reported the lab's
    checkout at `6c1202e` against a `main` of `c588ee2` — the tree the worker and the boot unit both
    `ExecStart` from, behind, and nothing else would have said so. Brought forward, and it now reads
    "The farm is running main."

    **D2 on the real handset**: `SM-S918B … not reported · last heard from this device 8d ago`, and
    it is the ONLY row carrying that note — the four Cuttlefish devices, whose host is beating, keep
    a bare "not reported". That is the whole distinction: one is fixed by plugging a machine in, the
    other by looking at the device.

    **AND THE INSTALLER WROTE THE WRONG USER INTO THE UNIT.** `RUN_USER="${SUDO_USER:-$USER}"` looks
    obviously right and is wrong through a nested sudo: `gcloud compute ssh` as one account, then
    `sudo -u rkcr070707`, and `SUDO_USER` is the OUTER login. The unit installed as
    `User=rakeshkumarbarik` on a farm whose devices belong to `rkcr070707` — and cvd's instance
    database is per-uid, so that unit would have found no devices and built a second set. Worse, as
    the wrong user it could not read `deploy/.state/worker.env`, so `CONTROL_PLANE_URL` would be
    empty, the device-host guard would not fire, and it would die on `BACKUP_BUCKET` — **D13, exactly,
    re-created by the fix for D20.**

    It now resolves `stat -c '%U' "$REPO_ROOT"`: the owner of the checkout is the account that owns
    the cvd database, the snapshots and `deploy/.state`, and it is a fact about the machine rather
    than about how somebody happened to invoke the script. Caught by installing it for real and
    reading the file back — `bash -n` passes either way, and so would any test that did not install.

    Also fixed: the unit's `Documentation=` carried a hardcoded `/opt/mfarm` that no substitution
    touched.

    Lab stopped, farm at 4 READY.

75. **THE DOCS, BROUGHT INTO SYNC — AND SEVEN CLAIMS THAT WERE FALSE WHEN CHECKED.** 2026-09-06.

    Asked to get every document in sync and to say where each part stands, what is working, what is
    not, and in what order to pick things up. Done by RE-DERIVING rather than editing, because the
    thing being fixed was exactly the habit of editing around a stale claim.

    **`docs/INDEX.md` — the declared "one page" — was pinned at `95f6701` / migration 022, thirteen
    days and sixteen migrations behind.** Its §11 "What is next" carried four claims that were false:

    - *"bounded escalation for a stuck reset — today it is re-offered on every heartbeat forever"* —
      built as migration 032 / ADR-0019.
    - *"publishing is blocked because every package is private"* — `@mfarm/cli` is published
      (ADR-0023); the three that are private are private on purpose.
    - *"observability has no host metrics"* — `mfarm_host_last_heartbeat_timestamp_seconds` and
      `mfarm_tunnel_hosts_connected` both exist.
    - *"Milestone 0 … has never run on hardware"* — the physical path is built and was verified.

    One claim in that section WAS still true and is kept: rate limiting is in-memory, so the API is
    single-instance. That is the value of checking rather than assuming in either direction.

    **New: `INDEX.md` §4a, "Where each part actually stands"** — console, API, hub, virtual devices,
    physical devices, agent, deploy, observability, video, timeline — each with its state and its
    honest caveat. And §11 rewritten as an ordered priority list with the reasoning, headed by the
    only question that is not a capability: whether a four-device farm goes in front of a second
    team.

    **`HANDOFF.md`'s own header was four days and twelve entries stale**, which is the failure it
    documents. It now says to read the numbered log when the two disagree, and why: a dated entry
    cannot rot, a present-tense one does.

    **Also corrected**, each verified first: `START_HERE.md` (a dead commit and "two Cuttlefish"
    where there are four), `RUNBOOK.md` and `EXECUTION_MODEL.md` (the same count),
    `E2E_MVP_PLAN.md` (a historical doc, so corrected IN PLACE with a date rather than rewritten),
    and `AGENT_BUILD_PLAN.md` (a stale test count, and a hardware claim I deliberately did NOT
    upgrade — nobody has been able to exercise that path since the handset's host went quiet).

    **NO NEW STATUS PAGE, deliberately.** The obvious move was `docs/STATUS.md`. This repo already
    has four documents that claim some part of that role, and adding a fifth adds a surface that
    decays without adding a fact. The status went into the page that already says it is the one to
    read.

76. **THREE DOCUMENTS, AND THE REASON THE ONE PAGE HAD TO STOP BEING ONE.** 2026-09-06.

    Rakesh asked for exactly three: progress/status, defect management, and what changed and what we
    have — so that opening the repo tells you what it does, what is done, what is pending and what it
    costs. I had argued one turn earlier AGAINST adding a status page, on the grounds that a fifth
    document is a fifth surface to decay. He asked anyway, and he is right for a reason my objection
    missed.

    **The objection was about count; the real problem was MIXTURE.** `INDEX.md` carried status,
    decisions and roadmap in one file, and those three things decay at completely different rates —
    status weekly, defects on their own lifecycle, decisions never. Keeping them together meant the
    parts that never change dragged the part that changes constantly out of date, and nothing forced
    a re-read. That is exactly how it ended up thirteen days behind with four "pending" items already
    built. **Splitting by rate of change is not more surface; it is less, because each file now has
    one reason to be edited.**

    - **`docs/STATUS.md`** — what the app is, the cost table (the ₹65/hour device host is 95% of the
      bill and shapes every operational decision in the repo), where each part stands with its
      honest caveat, what is pending in priority order, the measured numbers, and how to verify any
      of it. Opens with the three-document map.
    - **`docs/DEFECTS.md`** — unchanged as a register, with a preamble that makes it a management
      document: the rule for when a defect closes (fixed AND verified on the farm, because twice
      this month a merged fix was inert), and where they come from — **all 25 found by using it,
      none by the 1441-test suite.**
    - **`docs/DIRECTION.md`** — the four pivots with dates and what each reversed, what we have as
      capabilities, and the decisions/roads-not-taken/invariants/lessons carried over VERBATIM from
      INDEX rather than retyped, because that content was correct and re-typing it is how a
      transcription error gets in.

    **`INDEX.md` is now four lines and a signpost.** Kept at that filename because a lot of things
    link to it, and it says why it shrank — a page that stops being the answer should explain
    itself rather than quietly redirect. README, HANDOFF's header and START_HERE all retarget to the
    three, and every internal link in all five files was checked to resolve.

77. **THE HUB LEARNED TO TAKE A LABEL, AND FOUR PANELS STOPPED READING CAPACITY OFF THE SESSION
    TABLE.** 2026-09-09. Migration 048.

    Rakesh had gathered five competitor/gap documents into `docs/ltcomp/` — a LambdaTest Automation
    clone spec, a Real Device clone spec, the App Automation context for his own Java suite, an
    authenticated MFARM review, and a development brief joining them. He asked what we actually need
    so an automation script runs here with a good experience, iOS out of scope.

    **A third of the "P0 gaps" in those documents were already built, and saying so was the most
    useful part of the answer.** The command timeline (`commandLog.ts`, migration 041, `stepsCard`),
    the video player with failure-seek (045, `failureOffsetSeconds`, the "Watch the failure"
    deep-link from the run screen), the UI hierarchy inspector, per-device `hostLastSeenAt`, and the
    metering ingest are all shipped. The review had them as missing. **Same shape as entry 75 and as
    `docs/DEFECTS.md`'s own two wrong entries: a document about the product is not evidence about the
    product.** Grep the verb before budgeting the work.

    **What WAS wrong, and was smaller than the review said.** The P0 "state consistency" defect is
    real and I found a fourth instance the review missed. Four surfaces answered "can a session
    start?" and three answered it from `state.sessions`: the queue card, both Waiting empty states,
    and — the one nobody had noticed — `fleetHeadline`, whose `'Every device is in use.'` was the
    else-branch of `free === 0`. With five devices quarantined and no session anywhere, the console
    said "Every device is on its clean snapshot", "All devices are available" and "Every device is in
    use" on three panels while its own header said 0 of 5. Every sentence was true about sessions and
    false about capacity. `fleetHeadline` also promised a queued caller that "the farm hands over the
    moment a lease ends" on a farm where nobody held a lease, so nothing was ever going to end.

    `capacityState()` derives it once from device state, splitting three ways — ready / busy /
    blocked — because a busy device comes back on its own and a quarantined one needs a person, and
    telling somebody to wait for the second is the actual harm. Three regression tests, each verified
    RED against the unfixed file before being kept.

    **The real adoption gap was not a console feature; it was the hub contract.** The accepted
    namespace was `region, tier, ttlMinutes, queueTimeoutSeconds, sessionId, appId, runId` — no name.
    So a session was anonymous until the suite POSTed a result, which is after the test finished and
    never for a passing one. The Runs screen showed uuids for exactly the window somebody would be
    looking. Added:

    - **`mfarm:name`** — the test, at creation. `lt:options.name`, and the reason their dashboards
      read.
    - **`mfarm:runName`** — the readable half. Two fields because `runId` is the join key back to CI
      (`$GITHUB_RUN_ID`, a number) and the name is what a person scans for. First session sets it;
      later ones do not move it. **Deliberately not called `mfarm:build`**, which is what
      `EXECUTION_MODEL.md` §5 had on its wish list: in MFARM a "build" is an APK in the app library
      and a second meaning on the same screen would be unreadable. §5 now says so and reassigns the
      old row to `mfarm:commit` / `mfarm:branch`, which is what it was really asking for.
    - **`mfarm:deviceClass`** — the allocator has taken `profile`/`matchProfile` since migration 037
      and `POST /v1/sessions` has passed it since ADR-0025; **the hub never did**. Two fields, not
      one nullable one, so "the unprofiled devices, specifically" stays askable. A class the farm
      lacks now fails naming the class, because waiting works for a busy class and never for an
      absent one.
    - **`executeScript("mfarm-status=passed|failed|skipped")`** and `mfarm-name=`. This is
      `lambda-status` renamed, and that is the whole point — a Java `@After` changes one string
      instead of acquiring an HTTP client, a dependency and somewhere to put the key. It writes the
      same row through the same function as the REST endpoint (`recordTestResult`, extracted for
      this), because a farm where the outcome depends on which door you used has numbers nobody can
      trust. Non-`mfarm-` scripts proxy untouched; a misspelled status is refused rather than
      forwarded into Appium's "unknown command".

    **Typed createSession errors were already done** — `no_such_app`, `no_capacity`, `no_region`,
    `no_automation_endpoint`, `upstream_rejected`, and 401 preserved through `fromApiError`. I had
    listed them as work; they were not.

    `examples/java-testng/` is the adapter their actual suite needs, with the LambdaTest→MFARM
    mapping table. Not a library, on purpose: sixty lines of `setCapability` is a file to copy and
    read, not a jar to publish and trust.

    **Three things this entry should be held to.** The `rollback.test.ts` gate caught both new CHECK
    constraints and they are recorded in `ACCEPTED_NEW_CHECKS` with the reason they are safe (new
    nullable columns; the previous release writes neither, and `name IS NULL` is the first disjunct).
    A TS1005 pointing at prose was the backtick-in-a-SQL-comment trap again — third time. And an
    error message I wrote pointed at `mfarm run --profile`, **a flag that does not exist**; the CLI
    has `--tier`, `--ttl`, `--wait`. Caught by checking `bin.ts` rather than by any test, which is
    the same lesson as always: a remedy that reads as a fix and is not costs an afternoon.

    **Not built, and named so nobody thinks it was:** a run still lists only its FAILURES as test
    rows. Every passing test's name is now written down and rendered nowhere. Runs has no search,
    filter or pagination. API keys still have no label, scope, expiry or last-used. There is still no
    host read endpoint for disk/CPU/agent version (migration 044 feeds Prometheus only), no usage
    view over the metering that exists, no share link, and no customer-facing tunnel. Deployment of
    this branch has not happened; nothing here has been seen on hardware.

78. **DEPLOYED, AND THE TIMER GOT THERE FIRST.** 2026-09-09, `7faf06c`.

    PR #149 merged, 14/14 checks. I then ran `deploy/mfarm-deploy.sh` **on my laptop**, which its own
    header says not to do — "Runs ON THE BOX". It built a local image and stopped at migrations
    because the local `deploy/.env` has no `POSTGRES_USER`. Nothing remote was touched and nothing
    local was left behind except an image tag I deleted. Worth recording because the script is
    otherwise well-signposted and I read past it.

    **The auto-deploy timer (ADR-0030) had already done it properly** — `7faf06c` in service at
    14:52 UTC, migration 048 applied at 14:52:43, health gate five consecutive `/ready`. That is the
    timer doing exactly what it was built for, and it is the first time it has beaten a human to a
    deploy in this log.

    **Verified four ways, and the last one is the only one that proves the CODE changed:**

    - `check-deployed.sh` — serving image and checkout both `7faf06c`.
    - `verify-console.sh` — 64/64 including the build badge.
    - `/v1/version` on the box — `"migration":"048_a_session_says_which_test_it_is.sql"`.
    - **A capability probe against the running hub.** `mfarm:nope` comes back naming all ten known
      capabilities including `runName`, `name` and `deviceClass`; `mfarm:runName` without
      `mfarm:runId` comes back with the rule. An image tag and a migration row say a deploy
      happened; only this says the parser somebody edited is the parser answering.

    **NOT verified, and it is the important half.** `mfarm-lab` is stopped, so no session has carried
    a name to a real device, no `mfarm-status` hook has been sent through a live driver, and the
    capacity fix has not been seen with a quarantined fleet in front of it — which is the exact state
    it was written for. Every defect in `docs/DEFECTS.md` was found by using the farm and none by the
    suite; this branch has only the suite behind it so far.

79. **THE HUB CONTRACT ON REAL DEVICES — 30/30 — AND TWO THINGS I HAD WRITTEN DOWN WRONG.**
    2026-09-11, `975693f`, migration 048.

    Entry 78 deployed ADR-0033 and said plainly that the important half was unverified: no session
    had carried a name to a real device, no `mfarm-status` hook had been through a live driver, and
    the capacity fix had not been seen with the quarantined fleet it was written for. This closes
    all three.

    **The free one first, and the ordering mattered.** The quarantined fleet D35 was written for
    EXISTED while `mfarm-lab` was stopped, and starting the lab destroys it. So before touching the
    expensive half: header `0 of 5 ready`, Fleet *"Nothing can be allocated — 5 quarantined."*, and
    both Waiting empty states repeating that same sentence. Four surfaces, one answer, where three
    of them used to say "All devices are available" and "Every device is in use". D36 too — nobody
    held a lease, and the false promise that "the farm hands over the moment a lease ends" was
    correctly absent. Neither check cost a rupee.

    **`deploy/verify-hub-contract.mjs`, 30/30 on real Cuttlefish.** Two devices at once, because
    "the first session names the run and later ones do not move it" is a claim about two sessions.
    It asserts the session reads back its test name BEFORE any result is posted (the whole point of
    048 — that is the window a person is looking in); that `mfarm:deviceClass=mfarm-x1-pro` lands on
    the X1 Pro and the session records what was asked for; that an absent class is refused NAMING
    the class; that the teardown hook writes a row named from the session rather than a uuid
    fallback; that a misspelled status is refused AND THE SESSION SURVIVES IT; and that an ordinary
    `executeScript` still reaches Appium — `mobile: getDeviceTime` comes back with the device's own
    clock, which is the regression this feature could most easily have caused.

    **The first run was 27/30, and all three failures were mine.** The run name lives at
    `session.run.name` and the counts at `session.tests.total`; my script guessed the flat spellings
    and reported a working farm as broken. Third time this project has had an instrument defect read
    as a real finding — the encode measurement was the last one. **A verification script is code
    under test until its first green run.**

    **Then the correction worth more than the verification.** This log, `STATUS.md` and `DEFECTS.md`
    all said a run "lists only its failures as test rows, so every passing test's name is written
    down and rendered nowhere." I said it to Rakesh this morning as the largest remaining product
    gap. **It is false for the shape that matters.** The run screen's Sessions table has a TEST
    column: with one test per session — the LambdaTest shape, and what `examples/java-testng/`
    migrates — every test renders by name, passing ones with a green PASSED pill. My own run shows
    exactly that. What is actually missing is the many-tests-per-session case, where
    `medishop-after-036` shows `c9dd5f62-8959-…` · PASSED 3/3 and PASSED 5/5: eight passing tests,
    counted, none named. Smaller and later than what I had been carrying. **Three sources agreed
    with each other and none of them had looked at the screen.**

    **And the register had two of every id.** D28-D31 were used TWICE — once by the 2026-09-07 video
    series and the 2026-09-08 exploratory series, once by the 2026-09-09 competitor review, which
    started again at 28. Nothing outside `DEFECTS.md` pointed at the wrong one, but a register whose
    ids do not identify anything is worse than no ids. Renumbered to D35-D38. The next id is the one
    after the highest in the FILE, not after the last thing you personally wrote.

    **What this does NOT prove.** Every session here was opened by a script sending raw JSON to
    `/wd/hub/session`. `examples/java-testng/MfarmCapabilities.java` is still a file nobody has
    compiled, and no Maven/TestNG/Cucumber suite has run against this farm. The contract is
    verified; the adapter for it is not.

80. **A SUITE IN A LANGUAGE THIS REPO HAD NEVER USED, RUNNING THE SAME HOUR IT WAS WRITTEN.**
    2026-09-11, `c290950`.

    Rakesh asked whether any test can execute here regardless of language and framework, or whether
    specific capabilities have to be built for each. The way to answer it was not to reason about
    W3C WebDriver but to write a suite in a language with no presence in this repo and see what the
    farm did.

    **`examples/python-pytest/` — three tests, written and green on real Cuttlefish within the hour,
    with zero farm-side changes.** No capability, no adapter, no migration, no deploy. Deliberately
    the same three assertions as `medishop-suite/specs/login.spec.js` against the same app, so the
    only variable is the language. The console shows `MediShop_pytest_11_09_2026_00_13_40` ·
    ALL PASSED 3/3, three named rows on three devices (cf-2, cf-1, cf-3).

    **So the answer is: nothing to build, for anything that speaks WebDriver.** The `mfarm:`
    namespace is a JSON object every language can construct, and the result hook is `executeScript`,
    which every client already has. What is NOT covered is a framework that does not speak WebDriver
    at all — Espresso and native UIAutomator go through `adb shell am instrument`, Maestro drives its
    own agent. Grepped for it: there is no instrumentation door anywhere in `apps/api` or
    `workers/agent`. Those need a new EXECUTION PATH, not a new capability, and that is a much bigger
    piece of work than the question implies.

    **The client trap is the same one in both languages, wearing different clothes.** WebdriverIO
    drops `user`/`key` for hostnames it does not recognise as cloud providers; Python's stack can
    drop `https://key@host/…` userinfo. Both end at "Missing or invalid credentials" for a request
    that looked right. `conftest.py` subclasses `AppiumConnection` to set the header explicitly, and
    says why.

    **AND THE PART WORTH THE WHOLE EXERCISE.** I ran a deliberately-failing test to check the
    example's failure path before shipping it — and **it PASSED**. A test asserting that copy which
    exists nowhere in the app is on screen, reported green.

    The instinct was that my selector helper was vacuous, which would have made all three passing
    tests meaningless. It was not: a diagnostic on a real device returned `showing(absent) -> False`
    and `find_elements(absent) -> 0`. Four re-runs of the identical file failed correctly. **The
    anomaly is roughly one in six and I could not reproduce it or explain it**, so it is written down
    in the example's README rather than smoothed away.

    What the hub's own trace says about that session: six element lookups and then nothing — no
    `execute/sync`, no `DELETE`. The client went quiet mid-poll. `sessionsReporting=0`.

    **The farm did not claim a pass.** With nothing reported it shows "Not reported", which is
    exactly the refusal to infer an outcome from a session ending that
    `docs/ltcomp/mfarm-ci-session-console-analysis.md` §10 names as the thing not to copy from
    LambdaTest. Only pytest claimed the pass. The design held under a case nobody had constructed
    for it, and the reason I have evidence at all is that the hub writes down what it forwards
    (ADR-0029) — without the command trace this would be one unexplainable green tick.

81. **A KEY SAYS WHAT IT IS FOR, AND THE REVIEW'S FRAMING OF WHY WAS WRONG.** 2026-09-11,
    `55614c2`, migration 049, ADR-0034.

    Rakesh picked named/scoped API keys as the next priority from four options. The 2026-09-09
    review had it as P1 — *"New API key creates immediately, with no name, scope, expiry, or
    confirmation. A harmless exploratory click created a live org-wide credential."*

    **Reading that as a blast-radius problem would have produced the wrong feature, and checking the
    code first is what stopped it.** `requireOrgAdmin` calls `requireUser`, so an API key already
    cannot mint another key, change the team, change retention or enroll an agent. That boundary
    predates this work. **The actual defect is that ROTATION IS IMPOSSIBLE**: with four unlabelled
    prefixes and no record of use, revoking one is a coin flip on whether CI stops, so nobody
    rotates and a leaked key stays valid forever. The org cannot reduce its own exposure — which is
    worse than any single key being over-powered.

    **Scope names a boundary that already existed rather than a permission matrix.** Exactly three
    tenant routes destroy data (`DELETE /artifacts/:id`, `/sessions/:id/artifacts`,
    `/sessions/:id/record`), so `automation` — the default for new keys — is every key that does not
    need them. A capability list was the alternative and would have been eleven strings of which the
    code checks one: aspiration in a column, reading as a security feature while enforcing nothing.

    **The label requirement went in `createApiKey`'s SIGNATURE, not in a validated field**, and the
    compiler immediately found all 19 places that minted an anonymous key. That is the argument for
    putting a rule in a type rather than in a handler.

    **`rollback.test.ts` caught a genuine hazard and is the most valuable test in this repo.** My
    first version made `label` NOT NULL with no default. Roll the API image back to a release whose
    `createApiKey` inserts `(org_id, prefix, key_hash)` and minting fails outright — a rollback
    would have taken key creation down completely. The column now carries a DEFAULT whose only
    purpose is that rollback, and nothing in the new code relies on it. I had written the migration
    believing it was obviously backward-compatible; the guard disagreed and was right.

    **Verified on the deployed farm, and the console told the truth about two different nulls.** The
    live key reads `last used 11/09/2026, 07:40:36` — so `touchKey` fires in production — while the
    revoked ones read *"not used since this farm started recording it"* rather than "never used".
    Rendering "never used" over a live CI credential would be an invitation to revoke it, and the
    distinction only exists because the column is newer than the keys.

    **What is NOT verified.** The dialog was opened and cancelled rather than submitted: minting a
    real credential on production was not necessary to see the screen, and the API half has 24 tests
    against a real Postgres. And no suite has yet run with an `automation` key — the examples were
    run with `full` ones before this existed. The scope refuses only evidence deletion, which
    neither example does, so they should be unaffected; "should be" is the phrase this register
    exists to catch.

    **Four instrument defects in one day** — a verify script guessing two field names, a test using
    `x-csrf-token` where the server wants `x-mfarm-csrf`, and a deploy-wait loop whose grep matched
    the commit in "origin/main is 55614c2" rather than in the serving-image line, so it reported a
    deploy that had not happened. Each looked like a finding about the product for a few minutes.

82. **THE NARROW SCOPE COSTS A SUITE NOTHING, MEASURED.** 2026-09-11, `35c1518`.

    Entry 81 shipped ADR-0034 and named what it had not proved: no suite had run with an
    `automation`-scoped key, and "should be unaffected" is the phrase this register exists to catch.

    **Both halves now checked on real Cuttlefish.** `examples/python-pytest` with an
    `automation` key: **3 passed in 56s**, three named rows, same as with a `full` one. The same key
    asking to delete a session's evidence: **403**, naming the scope that can. The scope is real in
    exactly one direction and invisible in the other, which is what it was designed to be.

    **The plaintext never entered this conversation.** Keys were minted by `createApiKey` inside the
    running API container and piped straight into the test container's environment, so what came
    back was test output and a prefix. Worth keeping as the pattern for any future check that needs
    a live credential.

    **A false alarm on the way, and it was mine again.** The first attempt produced three errors in
    0.34 seconds and looked like the scope refusing session creation. It was not: a raw
    `POST /wd/hub/session` with an `automation` key returns **200**, and the suite passes. The key
    my shell extracted in that first run was malformed, and the `case "$KEY" in mfk_*)` guard I had
    written to catch exactly that matched anyway, because a trailing-junk key still starts with
    `mfk_`. **A validity check that only looks at a prefix is not a validity check.** Fifth
    instrument defect in two days.

    **Five keys minted for the check, five revoked by label in one statement** — which is ADR-0034
    demonstrating its own argument. Before 049 those would have been five indistinguishable prefixes
    sitting beside the live deploy key, and revoking them would have meant guessing.

83. **RUNS BECAME FINDABLE, AND THEN THE FILTER FOUND TWO DEFECTS IN ITSELF — ONE OF WHICH I
    DIAGNOSED WRONG FIRST.** 2026-09-11, `7357eed`.

    `GET /v1/runs` took only `limit`: correct for nineteen runs, useless the first week anyone runs
    CI daily. It now takes `q`, `status`, `from`/`to` and a keyset `cursor`, and the console has a
    search box, four status chips and Load more.

    **Two decisions worth keeping.** Keyset rather than OFFSET, because a run list is a feed with
    writes landing at its head — there is a test that creates a run BETWEEN page one and page two
    and asserts page two neither repeats nor swallows a row. And the `status` filter and the row's
    badge are **one derivation**: `outcome` is computed server-side and the console's pill now reads
    it instead of re-deriving the category from counts. That is the D35 lesson applied before
    shipping rather than after, for the first time in this repo.

    **Then I pressed a chip on the farm and it did nothing.** *Not reported* looked active above
    rows reading ALL PASSED and 1 FAILED.

    **I filed that as a stale-response race and I was wrong.** The story was plausible —
    `refreshRuns` racing the 5s poll — and I shipped a generation guard for it with two tests. Then
    the network panel settled it: on a failed press there was **no request at all**, and a race
    makes two. `refreshRuns` is not in the poll loop; the poll refreshes devices, sessions, actions
    and held, and touches `refreshApps` only on the apps screen.

    **The real one.** `render()` replaces the screen wholesale and the poll calls it whenever fleet
    data changed — most five-second ticks on a live farm. A button rebuilt between a mousedown and
    its mouseup never receives the click. The box on the chip was a **focus ring**, not an active
    state. Fixed by keeping the chip elements across renders and writing only their class, which is
    the treatment the search input already had — I had cached the input for exactly this reason and
    did not think to ask what else rendered inside the same loop.

    The race is real too and is kept as **D40**, honestly separated: a filter pressed while the
    route's initial load is in flight would apply the older answer. Its tests still go red without
    the guard. Two defects, one symptom, and only one of them was the one I saw.

    **Third time this register has named a cause that did not survive checking**, and the cheap
    instrument each time was to ask what the page actually DID rather than what the code could do.

    **Verified on the deployed farm by driving it**: five chip presses, five requests, five correct
    results — 18 failed, 7 passed, 4 not reported, 0 live, each matching what the API returns for
    that status — and a second press of the same chip clearing the filter. **Load more is untested
    by hand**: 29 runs against a page size of 50 means there is no second page to press it on.

    **And nothing in this repo catches D39.** A click lost between a mousedown and a re-render needs
    a browser. `console-runs-loader.test.ts` — the first LOADER test here, stubbing `fetch` so
    answers resolve out of order — catches D40 and could never have caught D39. The register says
    so rather than implying the suite covers it.

84. **THE FARM LEARNED WHAT BEING READY COSTS, AND THE FEATURE I WAS ASKED FOR WOULD NOT HAVE
    CAUGHT IT.** 2026-09-11, `cf729a7`, migration 050, ADR-0035.

    The device host ran for **twenty hours and forty-eight minutes** after a verification that needed
    it for two — roughly **₹1,350** — on a farm whose operating design is "the device host is ~95% of
    the bill, so it is stopped between sessions". The status bar read *4 of 5 ready* the whole time.
    True, and silent about the fact that ready is the expensive state.

    Rakesh picked "usage and cost view" off a list of four. **The usage half would not have helped**,
    and noticing that before building it is the whole of this entry. `metering_events` records
    device-seconds per org and records them correctly; across those twenty hours it recorded a few
    minutes, because the devices were idle. The per-org usage page the product review asked for
    would have shown a nearly empty chart while the money left the account.

    **Usage is what a SESSION holds. Cost is what a HOST burns while powered on.** They differed by
    twenty hours in the incident, so the Health screen now carries both, adjacent, with the
    distinction in the copy — a reader who conflated them would conclude the meter was broken.

    **The design decisions that took the most thought were all about refusing to invent a number.**
    `up_since` is not backfilled, because `now()` would claim every existing host booted the instant
    the migration ran. Uptime is null for a stopped host, because `up_since` on a DOWN machine is the
    last time it came up and subtracting it reports a VM switched off on Tuesday as having run four
    days. `HOST_HOURLY_COST` is configuration with no default, because MFARM is self-hosted and a
    rate invented in `config.ts` would be rendered as though the farm had measured it — unset shows
    elapsed time with no money, which still catches this, since "host up 20h" is alarming alone. And
    the status-bar segment is hidden when nothing is on rather than reading zero, because a permanent
    ₹0 is a number people stop seeing.

    It also stamps `up_since` only when the host had actually gone away: ADR-0027 has a host
    re-register when its device set changes, and stamping unconditionally would reset the clock every
    time somebody plugged in a handset.

    **A second review gap closed as a side effect, and a third deliberately not claimed.** Migration
    044's disk, load and memory had reached Prometheus and nothing else since 2026-09-07; `GET
    /v1/hosts` is the read model, and Health's card headed *"What this page cannot see"* — whose text
    read "the API exposes no host read endpoint" — is **deleted rather than softened**. Fifth
    comments-as-rumour instance here. The "agent version" half is NOT closed: there is no such
    column, only `protocol_version`, which is what the agent speaks rather than what somebody
    shipped, and relabelling it would have been the same class of lie.

    **VERIFIED ON THE FARM ONLY AS FAR AS THE DATA, AND THE PREDICTION HELD.** Both hosts read
    `up_since: null`, because neither has re-registered since 050 — so the cost segment correctly
    does NOT appear, which is the non-backfill decision behaving exactly as designed on real rows.
    The lab's 044 gauges are live (`stats_at` minutes old), so the Machines card has real numbers to
    show. **The console itself is unchecked by eye**: the browser session expired and the console
    password is not readable from here.

    **The cost path lights up on the next lab start**, when the worker re-registers and stamps
    `up_since` for the first time. That is the moment to look at the status bar — and to set
    `HOST_HOURLY_COST=65` in `deploy/.env`, which is unset, so today the farm would show hours
    without money.

85. **AN EXPLORATION PASS, TWO DEFECTS IN MY OWN DAY-OLD CODE, AND A CONTEXT DOCUMENT THAT NAMES ITS
    EVIDENCE.** 2026-09-11, `5a052f2`.

    Rakesh asked for a document somebody could be handed cold — what the app is, what genuinely works
    today, how it works — and asked that it be produced by exploring the app rather than by reading
    the repo. Doing it in that order is what made it worth anything.

    **The first screen I opened was blank.** Health, which I had shipped an hour earlier. `usageCard`
    passed `style` as a string; `h()` writes styles through CSSOM because the console's CSP kills the
    style attribute, and a real `CSSStyleDeclaration` throws on an indexed write. One throw inside
    `render()` produces no tree at all. **The guard for this already existed** — `dom-shim` has
    refused indexed style writes since the last time this shape cost something — and could not fire,
    because `usageCard` returns early while `state.usage.loaded` is false and every seeded test left
    it that way. **A guard only guards code that runs, and seeding chooses which code that is** (D41).

    **Then the chart was invisible.** Fourteen bars, correct widths and heights, painting nothing.
    Every check available said it was fine: the CSS was served, the class matched, the elements
    existed. The only instrument that could see it was asking the browser for a COMPUTED style —
    `rgba(0, 0, 0, 0)`. `var(--accent)` is not a token in this design system, and **CSS drops a
    property with an undefined variable silently**. `theme.test.ts` now refuses any `var(--x)` with
    no definition and no fallback, and it found a second one in the same two lines immediately
    (D42).

    **Then the app was driven end to end and it works.** Allocate → live view at 49–50 fps, 35 ms,
    direct path → install MediShop, worker-confirmed in 4.5 s → launch, 5.6 s → **tap Sign In on the
    streamed screen and watch the app answer "Invalid credentials"** → release, powerwash, and a
    3.7 MB logcat plus a 152 KB screenshot captured without being asked. That tap is the whole
    product in one round trip: browser, data channel, device, app, back.

    **`docs/APP_CONTEXT.md` is the deliverable**, and its rule is that every capability claim names
    how it was verified — by hand, by script, or only by tests — and that section 6 (what does NOT
    work) is as long as section 4. It ends by telling a reader to open the thing and press buttons,
    because the three defects above were all invisible to 1,590 passing tests.

    **One instrument note worth keeping.** `get_page_text` on this console returns the HIDDEN
    signed-out landing markup, not the screen — the sign-in controls stay in the DOM at
    `display:none` after login, which `DEFECTS.md` already records as a non-defect. Screenshots are
    the reliable instrument here; text extraction is not.

86. **THE REGISTER'S REAL DEFECTS ARE CLOSED, AND THE FIRST FIX WAS A HALF-FIX.** 2026-09-11,
    `e157535`.

    "Known and not fixed" had four entries. Two are not defects and now say so: the CSP `webrtc`
    warning is deliberate (ADR-0007), and app network capture is an unbuilt feature that needs its
    own privacy decision. The other two are fixed.

    **`mfarm-deploy.sh` no longer reports failure on a deploy that worked.** A container name left by
    an out-of-band `docker compose up -d api` made compose answer `Conflict`, and `set -e` ended the
    script on that line — skipping the verification step, which is the only part that decides whether
    a deploy happened. The restart is now non-fatal, clears the name, retries once, and **continues
    to verify whatever happens**. The message parse is in `lib/restart-conflict.sh` with executed
    tests, including that a busy PORT is not a container to remove: "is already in use" is said about
    ports and volumes too, and removing a container because a port was taken is precisely the wrong
    action.

    **The Steps table folds repeated commands — and my first version fixed the wrong noise.** The
    recorded defect said "repeated SUCCESSFUL commands" and I implemented exactly that, with a rule I
    was pleased with: a failed step is the row the table exists for, so it never folds. Then I opened
    a real trace off this farm and found what an Appium suite actually makes — a `WebDriverWait`
    polling `no such element` — and **one session in the register with eighteen of them in a row**.
    The dominant noise is repeated FAILED lookups. My fix touched none of it.

    Failures fold too now, keeping **the last one of a run**, because in a polling wait that is the
    attempt the suite acted on and the ones before it are the wait working. Verified on that exact
    session: `20 steps, 17 failed, 12 rows hidden`, with `5–17 POST element ×13 — no such element —
    while waiting` in plain type and **row 18 still red**. A slow step breaks a run in both kinds.

    **The lesson is where the defect text came from.** It was written by reading a screen, so it
    described the noise visible on a short manual session. The noise that mattered was in a stored
    trace nobody had opened, and looking would have cost one query.

    **D43 came out of the CSS for the above.** Five variables painted from their fallback and never
    from a token — `--accent-line`, `--c-ok`, `--c-bad`, `--t-dim`, `--mf-accent-text` — so those
    colours never changed with the theme, which is the exact failure `theme.test.ts` exists for. Two
    were minutes old; three had been sitting in the stylesheet. **Yesterday's D42 guard deliberately
    skipped them**, on the grounds that a fallback cannot paint nothing. It took writing two more to
    notice that *invisible* and *wrong* are different failures. A fallback hides a typo; it does not
    forgive one.

    **Still open and needing hardware**: the device host's checkout is behind on `dumpLogcat`'s
    `-v year -v UTC`, so the console cannot time-align a captured log to a failure on this farm. The
    lab was stopped during this work, so that waits for its next start — which is also when
    `up_since` first gets stamped and the cost display lights up.

87. **BROUGHT THE LAB UP TO VERIFY, AND THE VERIFICATION FOUND TWO MORE DEFECTS IN THE SAME
    FEATURE.** 2026-09-11, `0ffa7cb`.

    Two things were waiting on hardware: the worker's logcat format, and whether ADR-0035's cost
    display actually worked. The first was fine. The second was **dead on arrival, twice over**, and
    only starting the machine could show it.

    **The device host's checkout was fast-forwarded from `0bf19f1` to `dcf7919` and the worker
    restarted onto it**, done while devices were still cold-booting so they came up once. Verified by
    capturing a logcat: `2026-09-11 23:41:17.991 +0000` — year present, UTC explicit. Before it, that
    line had no year and was in the device's local zone, so the console could not align a log to a
    failure's timestamp and silently declined to try.

    **D44: `up_since` never got stamped.** Migration 050 wrote it in the registration upsert only. The
    farm came back and recorded **twelve heartbeats and zero registrations** — and
    `/workers/heartbeat`'s own comment says registration is something *"a healthy agent never
    performs, because its stored capability fingerprint has not changed"*. I had read that file to
    write the feature and had not read that sentence. Fourteen tests covered the column, every one
    seeding it directly, so all fourteen were about what it MEANS and none about whether anything
    writes it.

    The fix keys on a **gap in beats**, not on the state column: an operator-quarantined host keeps
    beating, so "state is not UP" would rewrite `up_since` to `now()` on every beat and report a
    machine that had been on a week as up for five seconds.

    **D45: nine settings could be configured and did nothing.** `HOST_HOURLY_COST` went into
    `deploy/.env`, the API never saw it, and the console showed a powered-on host with no money
    beside it. `deploy/.env` is COMPOSE'S env file — a variable not named on the service is read for
    interpolation and passed to nothing. **The warning was in the block directly below the one I was
    editing**, describing D29 from 2026-09-07 in the same words. Eight other knobs were in the same
    state.

    The guard that should have caught it was a hand-kept list of five names. It derives every `env.X`
    from `config.ts` now and allows only an explicit set arriving by docker secret, each with its
    route named.

    **All of it then verified on the farm**: header reads `host up 23m · ~₹25`, and the Machines card
    `up 23m · ~₹25 so far` beside `disk 27% used · load 0.06 · mem 25% used · as of 9s ago`.

    **THE PATTERN ACROSS D41, D42, D44 AND D45 IS ONE PATTERN.** Every one shipped green, and every
    one was found by doing the thing rather than by testing it: opening the screen, asking the
    browser for a computed style, starting the machine, setting the variable. Each also had a written
    warning nearby that I had not read — a shim guard, a token naming convention, a comment about
    registration, a comment about compose. **The repo knew. The tests could not.**

    One caveat recorded rather than smoothed: `up_since` is now the first beat under the new code
    (00:00:24), not the actual VM boot (~23:39), so this one reading understates uptime by twenty
    minutes. It is right from the next boot onward, and the column's contract is "used at or after",
    not "exactly".

88. **A FAILURE CAN NOW BE SHOWN TO SOMEBODY WITH NO ACCOUNT HERE.** 2026-09-12, ADR-0036,
    migration 051.

    First of four items picked in order: share link, test rows for multi-test sessions, a customer
    tunnel to a private staging host, a second device host. This is the first, and it is the one a
    QA team reaches for daily — pasting a failure into a channel and asking "is this you?" required
    the reader to have an account on the farm, so what happened instead was a screenshot of a
    screenshot with the stack retyped and the step trace lost.

    **What shipped:** `/s/<token>` — revocable, expiring, scoped to ONE test result. Its own page
    (40 lines of HTML, one fetch), sharing `design-tokens.css` and `/profiles.js` with the console so
    a device is named there exactly as it is named here. A `Share` button on the session's failure
    card and on the run screen's failures list, with a dialog that shows the links already
    circulating and how often each has been opened — because a person about to create a fourth link
    needs to see the three that exist.

    **The two exclusions are decisions, and the page says so out loud.** No logcat: it is the one
    artifact nobody curated before sending, and an app logs auth headers and deep links with tokens
    in them. No recording: a video covers the whole session, which is every other test on it.

    **FOUR DEFECTS FOUND WHILE BUILDING, THREE OF THEM BY OPENING A BROWSER.** None existed in the
    register — all four were caught before merge — and all four are the shape this repo keeps
    meeting, *a thing that looks right and does nothing*:

    - **The migration's RLS policy named a setting nothing sets.** The draft
      (untracked, from a previous session) read `current_setting('mfarm.org_id', true)` where
      `withTenant` sets `app.org_id`. Every read and write on `result_shares` was refused: the
      feature was dead on arrival, in a file that reads like ordinary care. Caught by a six-line
      probe against the running schema **before a line of route code existed** — architecture rule 8.
    - **`shareJson` returned a link built from the PREFIX.** `/s/mfs_g4M9wlev` — right shape,
      resolves to nothing, because a prefix is 12 characters of a 47-character credential. The
      console would have put a copy button beside a dead link and the sender would have had no way
      to tell. Found by reading **one real HTTP response**; 32 tests were green.
    - **`replaceChildren` stringified a `null` into the dialog.** The whole console is written
      `cond ? node : null` because `h()` drops those; the DOM does not. `confirmDialog` and
      `formDialog` had the same shape and were saved only by every caller happening to pass the
      optional argument. `fill()` fixes all three. **`dom-shim.ts` already carried a comment about
      this exact bug** from the last time it cost something — the repo knew, again.
    - **`min-width: 0` did not stop a row wrapping.** Flex decides wrapping BEFORE shrinking, so the
      row has to be told `nowrap` first. Symptom: a list that looked broken because one person's
      email address was longer than another's.

    **The mutation check was worth it.** Three bugs were injected into the finished code — ignore the
    step window's lower bound, ignore `revoked_at`, widen the screenshot query from the result to the
    session — and each was caught by the test written for it. That is the answer to
    `mfarm-tests-that-pass-locally`, done deliberately rather than hoped for.

    **The step window is the part to re-read before changing anything.** `session_commands` is the
    whole SESSION's trace, so on the one-test-per-session shape a naive implementation passes every
    test in the file; a suite running eight scenarios would hand the link holder all eight. The share
    carries only the commands between the previous result's `reported_at` and this one's. Its honest
    error — `reported_at` is when the suite POSTED, not when the assertion fired — is written into
    `windowedSteps` and stated on the page.

    **Not on the farm yet.** Migration 051 is applied locally only; the lab was not needed for this
    work and was not started. Verified end to end against a local API and a real Chrome: the payload,
    the window (steps 1–3 of test one excluded, 4–9 of test two present), both themes, the
    expired-link page, Withdraw taking a live link from 200 to 404, and zero console errors.

89. **TEST ROWS FOR A MULTI-TEST SESSION, AND THE TEST HARNESS LEARNED TO PRESS A BUTTON.**
    2026-09-12.

    Second of the four. `docs/STATUS.md` §4.6 has carried this as the last real gap in the debugging
    story, with the correction already attached: for the **one-test-per-session** shape the run
    screen has named every test since migration 048, and this page once claimed otherwise. What was
    genuinely missing was the other shape — a session running five tests showing `PASSED 5/5`, five
    counted and none named.

    **No new endpoint.** `GET /v1/sessions/:id/results` already returns every result with its name,
    status, duration and failure. The run screen's count became a control that fetches it on press;
    the session screen grew a Tests card off the results it already loads. One request per row a
    person opens, so a nightly run of two hundred sessions costs nothing until somebody asks.

    **THE HARNESS CHANGE IS THE PART WORTH KNOWING ABOUT.** `dom-shim.ts` had
    `addEventListener(): void {}` — every handler `h()` bound went straight into the bin. So **a
    control wired to nothing rendered identically to one that worked**, and no test in this repo
    could tell them apart. That is a structural reason, not a coincidental one, for the ratio
    `STATUS.md` §5 keeps reporting: every console defect found by clicking, none by the suite.

    Proved rather than asserted. Three bugs were injected: (a) the Tests card falling back to
    failures only — caught by three tests; (b) the count's `onclick` replaced with `() => {}` —
    **not caught**, because my loader test called `toggleSessionTests` by name; (c) the same bug
    again after the shim recorded listeners and the test pressed the rendered button — caught. Step
    (b) is `mfarm-false-premise-controls` exactly: a test that seeds state tests the renderer and
    never the loader, and a test that calls the handler tests the handler and never the wiring.

    The shim now keeps listeners, has `dispatch()`/`click()` returning how many handlers ran (so
    "did nothing" is distinguishable from "did nothing visible"), and `findByText` finds a control
    the way a person does. **This is available to every future console test** and is the more
    valuable half of this entry.

    **Two smaller things.** `duration(0, ms)` returns `'—'` for every test, because `0` is falsy and
    it reads that as "no start instant" — there was no helper for a raw millisecond LENGTH, so
    `testLength` is new and the trap is written down at it. And a zero duration now renders as
    nothing rather than `0ms`: no test takes zero milliseconds, so a zero means the suite never
    timed it, which is the ordinary case for a skipped test.

    Verified in a browser against a seeded five-test session: all five named on both surfaces, the
    failure's first line in red, Share on the red row, and the fold-out re-styled after the first
    attempt read as five more rows of the parent table rather than as one row's contents.

90. **A DEVICE CAN REACH A HOST ON THE CUSTOMER'S OWN NETWORK.** 2026-09-12, ADR-0037,
    migration 052.

    Third of the four, and the biggest: `docs/ltcomp/` has carried it as the last P1 gap, and
    LambdaTest sells it as *Local Connection*. An app under test talks to `staging.acme.internal`,
    not to production — so the most common thing a team wants to test was the one thing the product
    could not do.

    **The shape is every other tunnel in this repo, pointed the other way.** `npx @mfarm/cli tunnel`
    dials out from inside the customer's network and holds one socket; a session sets
    `mfarm:tunnel=<name>` and the device's HTTP traffic goes device → agent proxy → agent tunnel →
    control plane → customer client → private host. Four hops, two of them existing machinery.

    **WHO DECIDES WHAT IS THE WHOLE DESIGN.** The agent names ONE DEVICE — the only thing it
    legitimately knows. The control plane resolves org and tunnel from ROWS (the device's live
    session). The customer's client decides what may be reached, default deny, `--allow` required.
    A rule the farm enforced would be a rule the customer had to take our word for, and the second
    authorization check that eventually contradicts the first.

    **A device with no live session reaches nothing**, and that is a security property rather than
    bookkeeping: a device between tenants could otherwise let whatever the last tenant left running
    phone home into the NEXT tenant's network.

    **The one structural protocol change: the channel id space is split by parity.** `ch` was
    allocated by the control plane alone — single-writer, no collision rule. A `proxy` channel is
    opened by the AGENT, because a device decides when it wants to fetch something. Control plane
    takes even, agent takes odd, which is HTTP/2's trick for the same problem. Ids are opaque, so an
    old agent reads even ids exactly as it read odd ones.

    **FOUR DEFECTS, THREE OF THEM ONLY EXISTING BECAUSE THE PIECES WERE JOINED:**

    - **A race that made the feature not work at all.** The agent sends `open` then the request head
      immediately; the router does a DB lookup first. The head reliably arrived before there was
      anywhere to put it, so every SUCCESS timed out at sixty seconds with nothing wrong in any log.
      **The signature was diagnostic**: every refusal passed and every success hung — that shape
      means "decided before data" works and "needs data" does not.
    - **One flag doing two jobs ate every response body.** `settled` meant both "the response
      started" and "this is over", so each chunk after the head was dropped: a correct 200 with zero
      bytes, which reads from the far side as `Unexpected end of JSON input`.
    - **The client never forwarded request bodies.** I had left it stubbed with a comment. A POST is
      the ordinary case for an app talking to staging — it would have failed on the second screen of
      every app.
    - **"Forget" looked broken because it worked.** The client reconnects with backoff by design, so
      closing 1001 meant forgetting a tunnel dropped it and the client re-registered one second
      later — the console said "No tunnels yet" while the API said one was connected. 1008 now,
      which the client already treats as a refusal. **Found in a browser against a real client, with
      every test green.**

    **Verified with nothing stubbed except the thing that needs hardware.** The end-to-end test runs
    a real `http.request` as the device, the real `DeviceProxy`, a real WebSocket to a real
    listening control plane, the real `runTunnel` from the CLI, and a real server as staging. Two
    security mutations were injected — allow-list always passes, routing ignores the org — and both
    were caught, including cross-tenant.

    **WHAT IS NOT VERIFIED, and it is one command.** `adb shell settings put global http_proxy
    <host>:<port>` against a live Cuttlefish guest, and whether it survives the reset between
    sessions. An Android guest with that setting makes exactly the request the test makes by
    pointing an HTTP client at the same listener — so what is unproven is the SETTING, not the path.
    Ten minutes of lab time. `STATUS.md` §7.

    **Also deliberately unbuilt: `https://` through the tunnel.** It needs a raw byte-stream channel
    beside the framed one, because a CONNECT is a TLS stream rather than a request and a response.
    The proxy answers 405 naming the limitation instead of accepting the CONNECT and producing a
    socket that speaks nothing — which would surface in an app as a certificate error and send
    somebody to debug the wrong machine.

    **And the lab was found RUNNING at the start of this session** — up since 23:39 the previous
    night, ~₹230, while `STATUS.md` asserted it had "returned to rest". Stopped. The console had been
    saying `host up 3h 1m · ~₹196` the whole time, so ADR-0035's instrument worked and nobody was
    looking at it; there is still no alert. That sentence in `STATUS.md` is now a correction rather
    than a claim.

    **A FIFTH DEFECT, AND CI FOUND IT RATHER THAN ME.** `apps/cli/src/tunnel.ts` imported
    `@mfarm/protocol`, which is `private: true` and exports raw TypeScript — so the published
    tarball could not resolve it, and because `bin.ts` imports the tunnel module at the top level
    that took down the **whole CLI**, not just the new command. The npm-tarball job and the
    real-CLI e2e job both went red with `Cannot find package '@mfarm/protocol'`.

    The fix keeps the CLI's zero-dependency property, which is a real one for a program a customer
    runs inside their own network: `apps/cli/src/wire.ts` is **generated from the protocol's marked
    regions and committed**, with a drift test that re-runs the generator in memory — the same
    arrangement `public/icons.js` already has and defends in a comment. There is still one source of
    truth, and the test is what makes "copied" mean "checked" rather than "diverging". A further
    test asserts that NO file under `apps/cli/src` imports a workspace package, because that is the
    defect rather than its symptom.

    Verified the way the defect was missed: built the tarball, installed it into an empty directory,
    and ran `mfarm tunnel` from it — it reaches the API-key check instead of a module error, and
    `dependencies` is empty.

91. **THE TOOLING STOPPED ASSUMING ONE DEVICE HOST, AND THE RUNBOOK FOUND MY OWN PLAN WRONG.**
    2026-09-12. Fourth of the four.

    **Not provisioned — that was the user's call.** A second `n2-standard-16` is ~₹65/hour running
    and ~₹1,260/month in disk stopped, so what shipped is everything needed to add one, and the
    `gcloud compute instances create` is left for whoever decides to pay for it.

    `EXECUTION_ROADMAP.md` S7.2 had already audited the control plane and found nothing that assumes
    a single host — the allocator, the queue, the reaper, the hub, the metrics and the console are
    per-host already, and `/dp/*` relays through the API rather than naming one worker. That audit
    held up. What assumed one host was `deploy/`, through `MFARM_LAB=mfarm-lab`.

    **`MFARM_LABS` is a space-separated list** in `farm-online.sh` and `check-deployed.sh`, with
    `MFARM_LAB` still honoured so no existing runbook or habit changes. Two distinctions came out of
    building it that the audit had not predicted:

    - **Only the RELAY host is compared to `MFARM_TURN_HOST`.** coturn is a relay, not a device
      service, so a second host needs no second reserved address — and comparing its ephemeral IP to
      the relay's name would report DRIFT on every start. That is the always-on warning
      `farm-online.test.mjs` exists to keep from coming back, and I nearly reintroduced it.
      `MFARM_RELAY_LAB` names it, defaulting to the first in the list.
    - **A host that cannot be DESCRIBED is an error, not "stopped".** The old code treated any
      non-`RUNNING` status as stopped; an empty status means gcloud could not read the instance. On a
      two-host farm that silently drops a host from the report while printing something reassuring.

    **THE RUNBOOK IS WHERE THE REAL FINDING WAS, and it was in my own first draft.** I wrote §4 as
    "run `farm-up.sh` on the new box" from memory of what that script is for. Reading it says
    otherwise: it stands up a **control plane** — secrets, Postgres, the API image, the seed, a
    console user — before it ever checks for `/dev/kvm`, so running it on a second device host gives
    you a second control plane with its own empty database. `farm-up.sh`'s own comment says the
    device host runs `install-worker-service.sh` instead. The real path is
    `bootstrap_cuttlefish.sh` → `install-build-tools.sh` → `install-worker-service.sh` →
    `install-farm-service.sh`.

    Two more things the draft had wrong and reading fixed: the variable is `REGION`, not
    `MFARM_REGION`; and the registration token is read from a **file**, not the environment, so the
    runbook now says `printf` rather than `echo` — a trailing newline is a token the control plane
    rejects with a 401 that reads like a wrong token rather than a whitespace one.

    **And I cited a HANDOFF entry number that was about something else.** "It took two attempts —
    entry 77" — entry 77 is the hub learning to take a label. Replaced with D20, which is checkable
    in `DEFECTS.md`. `mfarm-handoff-decays` says verify before quoting; this is the third time that
    has earned its keep.

    **Two stale rows in `STATUS.md` corrected while there**, both verified rather than assumed:
    deploy has not been manual since ADR-0030 (I watched the timer carry 51ab5f5 to the farm by
    itself today), and "one device host" is now a funding decision rather than a capability.

    Mutation-checked: making `farm-online.sh` start only the relay host — the silent half-farm — is
    caught by the new test.

92. **THE INFRASTRUCTURE OPERATIONS CENTER — the top bar lost its machines and a page gained them.**
    2026-09-12/13, ADR-0038, migrations 053–055, PRs #178–#182, deployed and verified on the farm.

    The header segment that read `2 hosts up 20h · ~₹410` is gone. It was the right alarm — ADR-0035
    added it because the device host ran for twenty hours and forty-eight minutes after a check that
    needed two — and the wrong place: one fact about the machines on a bar that follows the reader
    around every screen, with no way to act on it, so every reading of it ended in a terminal. It is
    now a dot on an Infrastructure nav item, in front of a page that can say which host, since when,
    whether anything is using it, and offer to stop it.

    **Operating the farm is a capability, not a role.** `users.operator` (053) is farm-wide and
    orthogonal to `memberships.role`, which is per-org. On today's single-tenant farm the two sets
    are the same three people, which is exactly why it had to be written down now: the day a second
    tenant arrives, "org admin" would silently come to mean "may stop the production device host".
    No API key can hold it; it is re-read on every request; only `grant-operator.ts` grants it.

    **Two things were already built and merely unrouted.** `quarantine_host(..., 'operator')` from
    migration 016 is maintenance mode exactly — it withdraws idle devices, leaves a tenant
    mid-session alone, and remembers each device's previous state — and had never had a caller
    outside the reaper. What it had never had is an inverse; 053 adds one, refusing a reaper
    quarantine for the same reason its counterpart refuses to be argued with by a heartbeat.

    **`up_since` could not answer a single cost question.** It is one timestamp, so it describes only
    the current power-on; the moment a host stops, yesterday is gone. `host_power_intervals` (054) is
    derived BY TRIGGER rather than written by the start/stop routes, because most power transitions
    come from a laptop script, a maintenance event or a reboot — a row written only where the product
    acts would undercount exactly the hours nobody was watching.

    **The security decision is the allow-list, and it is not defence in depth.** `hosts.hostname` is
    a string a WORKER chooses for itself at registration. A driver resolving a host name to an
    instance name would let an agent that registered as `mfarm-cp` put a Stop button for the control
    plane on the console — and a *misconfigured* agent would do it by accident. `MFARM_POWER_INSTANCES`
    is configuration; nothing outside it is reachable; the API also refuses to act on the instance it
    is running on.

    **Scopes cap IAM, which nobody had checked.** `mfarm-cp`'s service account holds only logWriter
    and metricWriter, and the INSTANCE's OAuth scopes carry no compute scope at all — so granting the
    role alone changes nothing and the 403 reads like an IAM problem. `set-service-account` needs a
    TERMINATED instance, so enabling power costs a planned control-plane outage. `RUNBOOK.md` has it.

    **Four defects found by opening the page, not by a test.** A loading branch that pinned a browser
    tab at 100% CPU; `style` as a string, which computes to nothing under `style-src 'self'`, so every
    meter would have rendered at zero width; a health panel that listed every hostname; and
    `beat 0m ago` beside an alert reading `Last heartbeat 53s ago`.

    **And two more that only the DEPLOYED farm could show** (#182). `No heartbeat for 21310 minutes`
    for a laptop switched off for a fortnight. And the real device host registers as
    `mfarm-lab.asia-south1-c.c.mfarm-lab.internal`, not `mfarm-lab` — so the allow-list I had written
    into the runbook would have matched nothing and failed with no error, no log line and no button.
    Matching loosely would have "fixed" it and destroyed the boundary, so the match stays exact, the
    mismatch is reported on the page, and the runbook now says to READ the names out of the database.

    **It took four attempts to write a test that failed on the console loop.** Counting fetches
    passed against the bug; starting from the wrong state passed against it; the correct state made
    the test HANG rather than fail. See `mfarm-test-seams-for-timing`: a test about WHEN something
    happens is racing an interval, and it cannot tell a working push from a fallback that landed
    unless the interval is configurable and wound away from the behaviour under test.

    Not built, and said so on the page rather than quietly: per-service restart (Caddy, coturn,
    Appium, cvd). It needs the agent to learn a job kind and a fleet-wide agent deployment.

93. **CONSOLE V2 — THE PHONE STAYS ON SCREEN WHILE YOU READ ITS LOG.** 2026-09-14, ADR-0041 (amends
    0038), with ADR-0039 and ADR-0040 behind it. PRs #191 shell, #193 cockpit, #194 Apps, #195 Run
    detail, and the overlays PR; #192 and #196 are the backend, built in parallel by a subagent in its
    own worktree while it owned the local Postgres.

    **The handoff was a re-layout, not a re-skin.** `design_handoff_mfarm_console 2/`'s palette is
    already `design-tokens.css`'s, so every value still goes through a token and the light theme
    survived. The complaint it names was real on the farm: on the session screen, reading a log line
    scrolled the phone out of sight. The cockpit is now a workspace that never scrolls as a page —
    header strip, device panel, one tabbed dock (Logs · Steps · Actions · Evidence · Inspector ·
    Connect) — and it stacks by a CONTAINER query, because collapsing the rail changes the usable
    width without changing the window.

    **Four decisions went against a shipped ADR or my recommendation, and are the owner's:** share
    links carry the logcat and the recording, ticked by default (ADR-0040 — I recommended keeping
    0036); one host fact returns to the top bar for OPERATORS only; flake history and run cost were
    built rather than deferred; Connect became a sixth tab.

    **Every dock panel is built and the others are hidden** — the recording on Evidence is seeked from
    Steps, and log lines land in Logs while another tab is open. **Log levels are four switches with
    their own counts**, not a threshold; a line whose level did not parse is never hidden. **The
    Inspector is the tab**, so inspect mode cannot outlive its panel and swallow taps.

    **Two defects the shim tests could not have caught, found by reading the diff:** the Apps row grid
    was first written on `.buildrow`, which Health and Infrastructure also draw as flex rows; and a
    replace-all turned `openedDialog()` into a function that called itself, eight red tests that
    looked like a dialog bug.

    **I merged #193 on a red Test job.** The background watch reported exit 0 — the exit code of the
    `tail` at the end of its pipeline, not of the checks. It was ADR-count drift between two branches
    each adding an ADR (`deploy/doc-numbers.test.mjs`), and #192 had already fixed it on main; that was
    luck. Merges since are gated on a foreground count of non-passing checks
    (`mfarm-ci-watch-exit-code`).

    Deliberately not built: "Share this run" (a share is one test result, so the button would promise
    a link that does not exist), an amber flake cell (the API reports passed or failed per run), and
    the prototype's width chips and "What changed" drawer, which are review tools.

    **Verified on the deployed farm (`c02785c`), in Chrome, on a real MFARM X1 Pro session.** The
    cockpit header measured `49–51 fps · 27 ms · direct` with the lease counting down; the level chips
    counted their own lines (Debug 222 hidden by default); `S` and `I` switched tabs, and opening the
    Inspector turned inspect mode on (22 elements) while leaving it turned it off. Apps, Run detail (a
    real flake strip reading "failing every time — 4 of 4 runs", the backend's cost note verbatim), the
    share dialog, the palette and focus-return on Escape all held, with zero console errors. The shell
    at 820px collapsed the rail and dropped the who block as specified.

    **And two defects only the farm showed, fixed in the follow-up PR.** At 1000px the stacked cockpit
    drew the phone and its fifteen-button hardware column over the dock's tabs: a 440px floor inside a
    stretched grid row wins over the content. And live log rows carry `09-14 07:24:51.444`, which
    wrapped every row in a column sized for a clock. A third reading — the operator pill saying "Hosts
    off" two minutes after the host came up — was the automation tab being `document.hidden`, where the
    poll deliberately does nothing; it is NOT verified in a visible tab.

94. **A STOPPED HOST IS NOT CAPACITY, AND EVERY SCREEN THAT NOTICED IT WAS A DEAD END.** 2026-09-15,
    ADR-0042, migration 058.

    **The defect.** A console Stop wrote `hosts.state = 'DOWN'` and nothing else. The reaper sweeps
    only `UP` hosts and `allocate_device` never looks at the host, so a stopped lab's devices stayed
    READY forever: Fleet and Apps read "4 of 4 ready" after eight hours off, and the allocator would
    have handed them out. A stop made outside the console did NOT show it — that host was still `UP`,
    went silent, and the reaper caught it — which is why the walkthrough on 2026-09-15 saw correct
    counts on a lab stopped from a laptop. The bug lived only on the path the product offers.

    **The fix mirrors the silence quarantine exactly.** `mark_host_down` collapses the devices (source
    `host`, `quarantined_from` kept); `lift_host_down` restores them, called by the heartbeat and by
    registration when the host is DOWN. The host stays DOWN so the card still says `stopped`. 058
    repairs hosts already DOWN.

    **Start had no in-progress state**, so the button stayed for the 25-second settle and then for
    the whole boot. Now the card is one disabled "Starting…" while the request is in flight
    (client-side), and `power: 'starting'` holds it afterwards until the first beat — derived from
    the latest power operation, so a reload or a second operator sees it too.

    **A read-only walkthrough by a subagent, with the lab off, found the rest.** Fleet offered Recover
    on host-off devices (Health already refused it); Apps sent you to a Fleet with nothing to press;
    the device page said to wait for the host with no way to start one; the CRITICAL alert was plain
    text; "Hosts off" opened Farm health. All now offer Start host (operators) or say to ask one. The
    walkthrough's 24 findings are summarised in the PR; the P2/P3 remainder is listed, not built.

    **Test trap found on the way:** `findByText` matches by SUBSTRING, so `!findByText(tree, 'Start')`
    is true of no card holding a "Starting…" button — the new tests match labels exactly. Both new
    server tests and both busy-state console tests were checked by putting the bug back.

95. **THE FIX FROM ENTRY 94, PRESSED ON THE REAL FARM, WAS A NINETY-SECOND FIX.** 2026-09-15,
    ADR-0042 corrected, migration 059.

    Deployed 94 and used it: started the lab from the console (the card read STARTING with a disabled
    "Starting…", the devices came back on the first beat as 3 READY + 1 CLEANING — the restore
    putting one device back to CLEANING rather than guessing READY is the whole point of
    `quarantined_from`), then stopped it from the console and watched the database.

    **It withdrew the devices at 08:56:28 and gave them back seconds later.** A GCE stop takes about
    ninety seconds to silence the agent; it beats every ten throughout, and ADR-0038 made a beat lift
    `DOWN`. The reaper re-quarantined them at 08:58:12. So 058 had turned "READY until the reaper
    notices" into "READY for ninety seconds" — an improvement that still did not do what its own ADR
    said.

    **059: a beat does not lift `DOWN` while a stop asked for inside a grace window is in progress**
    (three minutes, env-overridable so a test can stand on either side of it). Registration still
    lifts it immediately — a worker registers once per boot, so it has demonstrably come back, which
    is 056's distinction one level down. `power: 'stopping'` is the mirror of `starting`.

    **The test caught what the farm would have made a 500:** `mfarm_definer` had no SELECT on
    `infra_operations`, so the guard threw `permission denied` on every beat from a stopped host.
    ADR-0038 recorded the identical omission about the power ledger. **A definer function that reads a
    new table needs a grant, every time, and the failure lands on the busiest route.**

    Also fixed on the way: the Fleet/Apps banner said the host was "off" when a start could be in
    flight — those screens do not load the infrastructure snapshot — so it says "not running"; and it
    read "1 device return when it starts".

96. **AND THAT FIX BILLED A SWITCHED-OFF VM FOR EVER.** 2026-09-15, migration 060, same sitting as 95.

    After 059 deployed I stopped the lab again and watched the database: the devices were withdrawn
    once and STAYED withdrawn for four minutes, with no reaper churn behind them — 059 worked. Then I
    read the top bar: **"Host on · ₹65/hr"**, beside an Infrastructure page saying "0 of 1 hosts
    powered on", for a VM the provider called TERMINATED.

    `host_power_intervals` had an interval opened at 09:40 and nothing that would ever close it. 054
    case 2 opens one whenever a host speaks and none is open; that was harmless while the same beat
    lifted `DOWN`, because the host went UP and the reaper's silence quarantine closed the interval
    ninety seconds later. **059 removed the lift, the reaper only sweeps UP hosts, and so the meter
    ran for ever.** ADR-0035 exists because a stopped host was billed for twelve hours.

    060: a beat only opens an interval when the host is not `DOWN`, a `DOWN -> UP` lift opens one
    (that transition now arrives carrying nothing else), and every interval left open on a DOWN host
    is closed at its last beat.

    **Three defects in one feature, all three found by pressing the button on the farm and reading
    what it wrote down, none by 1400 green tests.** Each fix moved the failure somewhere the previous
    version could not reach: the withdrawal that never happened, the withdrawal that lasted ninety
    seconds, the meter that never stopped. Verify the LEDGER after a power change, not only the
    device states — the two are written by different mechanisms and only one of them is on screen.

97. **MFARM AI — the Artemis-inspired product line, C1–C10 built.** 2026-09-24, ADR-0043, migrations
    061–063, PRs #202–#209. Tracker and pricing: `docs/AI_PRODUCT_LINE.md` (the system of record).

    Owner decisions: a NATIVE agent over our own `/wd/hub` rather than embedding Google's Python
    Artemis (Android and iOS, our evidence and billing, no ADB for customers); MFARM pays the model
    provider and bills per AI step. Built: `mfarm mcp` (C1), the AI run engine with Flash/Pro and a
    per-step ledger with budget (C2–C4), Farm › AI testing in the console (C5), saved tests and runs
    on every new build (C6–C7), "Explain this failure" (C8), export a passed run as WebdriverIO or
    pytest (C9), and share links that carry the trajectory with typed text redacted (C10).

    **State of the farm, which is the part that decays:** the farm is NOT serving any of it. The
    control plane's ghcr.io login expired and auto-deploy read `denied` as `waiting` from 09-14 —
    #206 makes that a loud `denied` verdict, but the login itself needs the owner (a token with
    `read:packages`; commands in `docs/RUNBOOK.md`). AI is also OFF until `ANTHROPIC_API_KEY` is set
    in `deploy/.env`. C1 was verified on hardware anyway (it only needs the hub, which the old build
    serves) and that run found two defects fixed in #209. C2–C10 have never met a real model or a
    real device; the prices in `ai/pricing.ts` are derived, not measured.

98. **AN AI LOGIN COST ~11 PAID CALLS, AND EVERY RE-RUN PAID AGAIN.** 2026-09-27, ADR-0046 (amends
    ADR-0043), tracker row C12. The owner: a login test costs ₹40–50 "and that's not even a test
    started … not worth it". The ₹4 is a flat price per MODEL CALL (`pricing.ts`, derived from Opus 5
    and never recalibrated; the farm runs on a free tier), and the loop spent one call per action: tap
    a field, type, tap, type, tap, wait, finish. Saved tests and run-on-upload re-ran the whole loop.

    The owner accepted ADR-0046 — the model writes and repairs a test, the farm runs it — and its
    pricing (measured cost × margin; replays free). Phase 1a, this entry: one call names up to six
    actions and is billed once; `type_text` taps its own field; the loop waits for the screen to settle,
    answers permission prompts by rule, and checks the verdict's `expect` on the screen itself. The
    agent's own unit suite (`ai-agent.test.ts`) was checked by planting each bug it guards — the first
    version missed one (an element renumbered by a banner above it). **Not measured on hardware yet**;
    1b, 1c and phase 2 (compiled replay) follow.

99. **THE SCREENSHOT WAS MOST OF EVERY CALL, AND MOST CALLS DID NOT NEED IT.** 2026-09-27, ADR-0046
    phase 1b. A call now reads the element list alone unless the picture helps: the first turn, a
    turn after something went wrong or changed nothing, a verdict being confirmed, a control with no
    name. When sent it is 768 px on its long side (~350 tokens on Claude, not ~3,400) — except on a
    screen the list cannot read, where the model taps by pixel and a scaled image would move its taps.
    The first version of the test phone did not show what was typed into it, so every typing turn
    read as "changed nothing" and earned a screenshot; the fake now behaves like a field. One planted
    bug (no look after a failure) hid behind that same rule until the test made the screen change.

100. **A CALL IS NOW BILLED AT WHAT IT USED, AND A RUN CAN USE A CHEAP MODEL.** 2026-09-27, ADR-0046
    phase 1c. The flat ₹4/₹9 per call is gone: a call is billed from its measured tokens × its
    model's list price × 3, up to the paisa (`ai/pricing.ts`); a diagnosis too. On the farm's Groq model
    a typical call is well under a rupee. A model the table does not know is billed as Sonnet 5 and the
    boot log says so — never free (`MFARM_AI_PRICES` names others). `MFARM_AI_STRONG_MODEL` lets
    `MFARM_AI_MODEL` be the fast, cheap one: the Pro plan and the call after two turns in a row went
    wrong go to the strong one. **`deploy/docker-compose.prod.yml` must name every new variable** or it
    never reaches the container — both are added. A planted rounding bug first slipped past its test,
    because the "exact" example (₹2.55) happens to be exact in floating point; 58,000 tokens (₹14.79,
    computed 14.790000000000003) is not.

101. **THE FIRST HARDWARE EVAL: EVERY AI RUN DIED (D56), AND WHAT IT COST WHEN IT RAN.** 2026-09-27,
    after 1c deployed (`c24e76e`). `deploy/ai-eval.mjs` on the control plane, lab up 14:52–15:20 UTC
    (~28 min). 3 of 3 runs ended `model_error`: `400 tool_use_failed` from Groq — asked by 1a for up
    to six tools a turn, qwen wrote tool calls Groq could not parse, and a 400 is never retried. The
    calls that did work never batched (API Demos' form: 5 calls, one field each). What they cost is
    the good news: ₹0.51–0.65 a call at measured price (the flat price was ₹4), 2.1–2.9k input tokens
    a call, ~0.5–0.8 s a call when Groq's free tier was not making it wait (~17 s when it was).
    Fix: `MFARM_AI_PARALLEL_TOOLS` (off for openai-compatible servers by default), and `tool_use_failed`
    asked again with one tool an answer, remembered per model. Re-run the eval to close D56. Also:
    `pgrep -f` over `gcloud ssh` matched its own command line again — the eval looked "still running"
    after it had finished ([[ssh + pkill self-match]] in memory).

102. **D56 VERIFIED CLOSED, AND A FORM IS ONE CALL ON A ONE-ACTION MODEL.** 2026-09-27. The eval
    after #234 deployed: 3 of 3 passed on the farm (lab up 16:23–16:34 UTC). ₹8.08 for 13 calls that
    the old flat price billed at ₹52. Then `fill_form`: a model that can write one tool call an answer
    (qwen on Groq) fills every field of a form and taps its button in one call; the loop runs it as the
    `type_text`/`tap_element` steps it stands for, so exports and share pages are unchanged. Offered
    only in one-action mode. Measured on the next lab session.

103. **A SAVED TEST NOW PAYS FOR AI ONCE.** 2026-09-27, ADR-0046 phase 2, migration 065, tracker C13.
    A run of a saved test that passes with an `expect` is kept as its route (`ai_test_plans`); the next
    run replays it with no model at all — 0 calls, ₹0 AI — finding each element by the locator that
    named it alone when it was recorded, waiting for it while the screen loads. Where the app changed,
    the model takes over at that step and a pass is the next version. Deliberately conservative: a
    route is not kept when any step could not be found again for certain, because a replay that taps
    the wrong thing is worse than a model call. Not yet run on the farm.

104. **REPLAY AND `fill_form`, VERIFIED ON THE FARM.** 2026-09-27, `e616e09`, lab up 17:04–17:17 UTC.
    `ai-eval.mjs SAVED=1`: each task as a saved test, run twice. API Demos' form: run 1 by the model
    in 5 calls (was 7 before `fill_form` — name, password and OK are one call now), ₹3.07, 106 s; run 2
    replayed its route — 0 calls, ₹0, 31 s. Settings search: 4 calls / ₹2.53 / 72 s, then 0 / ₹0 / 17 s.
    The third task hit Groq's free-tier DAILY token allowance mid-eval, and its replayable second run
    was refused at the door (`503 ai_not_ready`): the readiness gate wants a model every run needs,
    and a replay does not. That is the next change. Groq's daily cap is also why the free tier cannot
    serve customers (~45 model steps a day).

105. **A SAVED TEST WITH A ROUTE RUNS WHILE THE MODEL IS DOWN.** 2026-09-27, the gap entry 104 found.
    ADR-0044's gate asked for a model every run needs; a replay needs none. Now, with the provider
    down: the door lets a routed saved test in (devices and budget still decide), the runner claims
    routed runs past the ones waiting for the model and never gives them up (`hasRouteSql` — the task
    hashed in SQL the way `promptSha` hashes it in JS, which holds because tasks are stored trimmed),
    the tests list carries `routeVersion`, and the console keeps Run with a `route vN` chip. Two
    planted bugs first went uncaught (a routed run past a stopped host; a routed run given up after a
    long queue) — both now have tests.

106. **REPLAY'S THREE LOOSE ENDS: SCROLLING, AN "ALWAYS AI" SWITCH, AND WHAT A REPAIR CHANGED.**
    2026-09-27, migration 066. A route step whose element is further down a list is scrolled for —
    down only (up at the top is pull-to-refresh), three times at most, stopping when the list stops
    moving — and those scrolls are not kept in the route, since the next replay looks again (the first
    version kept them, and the healed route of a renamed button grew a pointless scroll). A saved test
    can be set to ask the AI every run (`replay: false`); it then needs a model like any run. And a run
    that repaired its route says so: "Route repaired: version 1 → 2", with each changed, added or dropped
    step in words. One planted bug first went uncaught — the runner claiming an "always AI" test while
    the model was down — now tested.

107. **REPLAY WHILE THE MODEL IS DOWN, SEEN LIVE.** 2026-09-27, `cd1a251` deployed (migration 066
    applied; existing saved tests default to `replay: true`), lab up 18:32–18:46 UTC. The saved-test
    eval: all four runs of the two routed tests replayed with 0 AI calls. The third task then spent
    Groq's daily allowance again — and with the model's readiness red, `POST /v1/ai/tests/:id/run` on a
    routed test answered 201 and passed by replay (6 steps, ₹0): #238 on hardware, not only in tests.
    Scroll-search and the repair diff need an app that changed and were not exercised here.

108. **A ONEPLUS JOINED THE FLEET, AND USING IT FOUND NINE DEFECTS.** 2026-10-03, #241–#250,
    migrations 067–068. The handset is a OnePlus 8T (`3e541fc0`) on the MacBook. Each defect is
    verified on the farm in the console:
    - **D57:** an unshared phone drained the agent on every start.
    - **D58:** ticking Share was answered with a dropped connection.
    - **D59:** a retired laptop could not come back.
    - **D60:** OxygenOS's permission monitoring refuses adb's `settings put`, `pm grant` and
      `pm clear` while every surface said ready. The agent now detects it by attempting them, and
      withholds `webdriver`.
    - **D61:** a phone's reboot restarted the agent.
    - **D62:** an absent phone read AVAILABLE (fixed by 067, `away`).
    - **D63:** a device back in service kept its quarantine reason (fixed by 068).
    - **D64:** the release dialog promised a snapshot restore that a phone does not have.
    - **D65:** the readiness probe wrote two errors a minute into the phone's logcat.

109. **M4 — A PHONE OPERATED WITHOUT VIDEO.** 2026-10-03, #251–#253. A device with no
    `screen-stream` is shown as its latest picture. The picture is read on open, then 0.7 s and 2.6 s
    after each input, never on a poll. Tap, swipe and type go over the data plane, and the Inspector
    works without a stream.
    - **D66:** on this OnePlus a FLAG_SECURE screen gives `screencap` zero bytes, not a blank image,
      and the cockpit kept showing the previous screen. It now shows the labelled element tree.
      Verified by operating Android's own PIN-entry screen from its elements.

110. **M6 — A PHONE STREAMS LIVE, AND ITS INPUT GOES LIVE.** 2026-10-03, #254–#256. The agent is
    the phone's WebRTC peer (werift 0.24.4). It turns scrcpy's H.264 into RTP and speaks
    Cuttlefish's signalling. The stream runs at 60 fps. Input goes over scrcpy's control socket
    (#255), and in Chrome a touch reaches its first frame in 57–121 ms, median about 76.
    - **D68 (#256):** Chrome probes a still screen with a PLI every 3 s, and answering it restarted
      the encoder about every 4 s. A PLI after 2 s of stillness, to a viewer that already has a
      keyframe, is now left alone. Only Chrome could find this: the headless werift viewer never
      sends that probe.

111. **D69 — A RELEASED SESSION KEPT STREAMING, WITH INPUT OPEN.** 2026-10-03, #257. Found releasing a
    session in the console: two minutes later the tab still received frames, and scrcpy still ran on
    the phone. The previous holder could have touched the phone under the next one. Cuttlefish had
    hidden this, because its restore kills the WebRTC it served. The fix uses the reset request,
    which is the one end-of-lease signal on every path. It now closes every live connection to the
    device and retires the ended allocation's fence, so its grants are refused.

112. **THE RELAY MOVED TO THE CONTROL PLANE (ADR-0047), AND D70.** 2026-10-03, #258. coturn ran on
    `mfarm-lab`, which is stopped most of the time, so a viewer off the phone's network had no relay
    (D67). It now runs on `mfarm-cp` as `turn.mfarm.dev`, using the API's own secret.
    - **D70, found by the move:** once the relay answered, the agent's werift relayed through it
      itself and nominated its own pair, and Chrome's picture froze on every path. The agent now
      keeps STUN only, and the browser holds the relay.
    - Relayed, a touch reaches its frame in about 175 ms, against about 75 ms direct.

113. **D71 AND D72 — THE RELAYED VIEW IN CHROME.** 2026-10-04, #259.
    - **D71:** a 3.7 s stall over the relay was treated as fatal. On recovery the view showed
      "connected, but no display" over a playing picture, and swallowed touches. `disconnected` now
      gets 8 s to recover.
    - **D72:** werift nominated Chrome's relay over TCP, which queued to a 6.2 s round trip. The agent
      now holds TCP relay candidates for 1.5 s, so a UDP relay is nominated first.
    - The same night measured the next gap. On a 3 Mbit/s downlink, the fixed 4 Mbit/s stream queued
      the relayed view to a 1.7 s round trip.

114. **BANDWIDTH ADAPTATION (ADR-0048).** 2026-10-09, #260. The encoder steps between 4, 2.5, 1.5,
    0.8 and 0.4 Mbit/s based on the viewers' RTCP reports: a round trip rising above its floor, or
    loss over 30 or more packets. It steps down fast and up slowly, and the slowest viewer sets the
    rate. A new rate is a new scrcpy server, because scrcpy 4.1 has no bitrate message.
    - Running it on the OnePlus found two defects in werift's sender clock: the round trip read 4 ms
      or −56 ms on a 90 ms path. It also found a step-down at 4 a.m. for a queue the stream was not
      causing.
    - Writing the ADR found that the starting rate was not a ceiling: a stream capped at 2.5 Mbit/s
      climbed to 4. That is fixed, with a test that fails without the fix.
    - **Not verified in Chrome on a narrow link.** The phone was off USB with its battery at 10%. The
      agent's last log (04:03–13:43 IST) shows the Mac sleeping, with DNS failures, adb not
      answering and missed pongs. That is not a farm fault. No rate change appears in that log.

115. **THE RECORD REALIGNED.** 2026-10-09.
    - **Branches.** Every branch was checked against `main`. The 61 local and 15 remote leftovers
      are all merged, by squash or fast-forward; nothing is unmerged. They were left in place,
      because deleting them is the owner's call.
    - **STATUS.md.**
      - The Video row said "Not built" a month after §4.5 closed it.
      - The idle-host alert it said did not exist has existed since #186, as
        `MfarmHostIdleAndBilling`.
      - §5 is re-measured: 2430 tests, 68 migrations, 260 PRs.
      - §4 now opens with a table of open work.
    - **APP_CONTEXT §6.** Four rows described built things as missing.
    - **DIRECTION.md.** Its decision table stopped at ADR-0027 and now runs to 0048.
    - **INDEX.md.** It counted 44 ADRs; there are 47.
    - **This log.** It had stopped at 107. Entries 108–114 fill the gap from the PR titles,
      `DEFECTS.md` and `AGENT_BUILD_PLAN.md`.

116. **BANDWIDTH ADAPTATION, RUN IN CHROME ON A NARROW LINK: THE LOOP WORKS, AND IT DOES NOT YET HELP.**
    2026-10-09, `4e271dc` on the OnePlus.
    - **Setup.** Chrome was forced onto the relay (UDP), the screen was kept scrolling over adb, and
      dummynet on the Mac shaped only the agent's UDP to the relay, to 2 Mbit/s with 400 KB of buffer.
    - **Passed.** On a clear link it held 4 Mbit/s with no false step-down. It stepped down within
      seconds of the link narrowing, and back up one tier per 15 s once it cleared. The viewer
      survived every encoder restart. The agent's round trip now matches Chrome's.
    - **Failed.** The OnePlus's encoder produces about 2 Mbit/s whatever rate it is asked for
      (D77), so the queue never drained: 600–945 ms against a 75 ms floor. werift's round trip
      freezes under a queue (D78): 70 ms reported against Chrome's 730 ms. A queue over half a second
      for 30 s expires werift's consent and closes the view, with or without adaptation (D79).
    - **Against the fixed rate on the same link,** adaptation traded heavy loss and multi-second
      freezes for a smooth, delayed picture, until D79 closed it.
    - **Seen along the way:**
      - D80: the first Try again after a failure says "Session token rejected"; the second works.
      - D81: Fleet stayed RESTORING after the API said READY.
      - An auto-deploy of #271 at about 20:05 answered 502 and dropped the agent's tunnel. The tunnel
        reconnected as designed, but the live view did not.
    - **What it took.**
      - The throttle needed the owner's sudo once.
      - The agent was relaunched from recovered settings (`REGION=lab`, read from earlier launches;
        `PHYSICAL_KEEP_PACKAGES` could not be recovered and is unset).
      - A database read for the region was refused by the permission check.

117. **D77, D78 AND D79 FIXED, AND THE NARROW LINK HELD — VERIFIED IN CHROME ON THE ONEPLUS.**
    2026-10-09, ADR-0048 amended.
    - **Measured before building.** `createCapture` alone, with the screen scrolling, at nine bitrate ×
      frame-rate settings. Frame rate barely moved the default rate control (about 2.0 Mbit/s at
      60 fps, 1.7 at 30). A constant bitrate held every target down to a floor per frame rate: 1.37 at
      60, 0.80 at 30, 0.44 at 15.
    - **D77.** A constant bitrate, with the two lowest tiers at 30 and 15 fps (`frameRateFor`). An
      encoder that refuses a constant bitrate falls back once to its own rate control.
    - **D78.** The agent logs every sender-report time it hands werift and computes the round trip
      from LSR and DLSR.
    - **D79.** That round trip goes onto the ICE pair, so werift's consent wait grows with the queue.
    - **Three governor faults, found running the fix and fixed with it.** A failed probe went down
      two tiers. A draining queue was answered twice. The doubled wait never reset.
    - **On the phone, over the same 2 Mbit/s relayed link:**
      - One step, 4 → 1.5 Mbit/s, then 1.5 Mbit/s at 60 fps, 60–100 ms, 0 loss and 0 freezes in
        Chrome. Probes to 2.5 fall back to 1.5.
      - Cleared, it was back to 4 Mbit/s in about 25 s.
      - With adaptation off, a 1.7 s queue held for 80 s did not close the view, and the view
        recovered by itself.
    - **Tests.** Eight mutations, each caught by its own test. One injects a real werift receiver
      report echoing an older sender report.
    - **Still open:** D80, D81. Five- and six-day-old hung `node --test` phone-stream runs (pids 33544, 94351)
      are still holding UDP sockets on the Mac.

118. **THE INFRASTRUCTURE AUDIT: ADR-0049 TO ADR-0053, D73 TO D76.** 2026-10-09, #262–#271,
    migrations 069 and 070. Written on 2026-10-10: this log went from #261 (entry 115) to #272
    (entry 116) and had no entry for these ten. In time they sit between those two.
    - **ADR-0049, #262.** Every ssh in `deploy/` and in the docs goes through IAP. The cloud half
      was the owner's to apply, and it is applied. Read from the project on 2026-10-10:
      `default-allow-ssh` admits `35.235.240.0/20` only, `default-allow-rdp` is gone, `mfarm-cp` has
      deletion protection and the snapshot `mfarm-cp-20261009`, and `mfarm-lab` runs as its own
      service account. `mfarm-lab` still carries the `mfarm-turn` tag.
    - **D73, ADR-0050, #263.** A laptop that enrolled an agent was priced and alarmed as a rented
      cloud host: 34.4 laptop hours were shown as about ₹2,236 of October spend. `hosts.org_id` is
      now the kind. An enrolled host has no rate and no silence alarm, and is listed apart. No
      migration. Checked the same day by running the deployed rollup against the live rows; the
      page itself was not looked at.
    - **D74, ADR-0051, #264.** A retired host is listed with who retired it, when and why, and an
      operator can restore it. A retired host's devices had stayed in every tenant's Fleet; the
      device list and the gauges now leave them out. Not watched on the live farm.
    - **ADR-0052, migration 069, #265.** A device that is gone can be forgotten and restored. It is
      hidden only while it is OFFLINE or QUARANTINED, and it comes back when its agent sees it.
    - **#266.** A test from #263 compared a farm-wide spend total before and after, and that total
      grows by the second. It turned `main` red after #265, so no image was built for #265.
    - **D75, #267.** The Forget button sent its body as a JSON string and was refused on every
      press. No test had pressed Confirm and read the request. One does now.
    - **ADR-0053, migration 070, #268.** A fleet operator can take a snapshot of a disk named in
      `MFARM_SNAPSHOT_DISKS` and delete an older one, never the newest READY one. Off until that
      variable and the `mfarmSnapshots` role are set. Tested against a fake provider.
    - **D76, #270.** "The newest snapshot" was decided by sorting timestamps as text, and the
      provider answers with a local offset that changes twice a year. `snapshotTakenAt` parses the
      instant, and the page and the delete both use it.
    - **#269, #271.** The runbook said to restart the API to switch snapshots on; it has to be
      recreated. Its catastrophe plan named `mfarm-cf-ready`, which was deleted on 2026-10-09; it
      now points at Infrastructure → Cloud.
    - **Not built, deliberately:** an editable host rate, releasing an address, a snapshot schedule,
      restoring from a snapshot.

119. **THE RECORD REALIGNED AGAIN, ONE DAY AFTER ENTRY 115.** 2026-10-10, at `75bf6cd`.
    - **Commits.** 273 pull requests, all merged; none open, none closed unmerged, and every merge
      commit is reachable from `main`. 28 branches still look ahead of `main`. Each one's tip is the
      head its pull request merged: 26 match by patch id, and the two multi-commit squashes (#173,
      #214) match file for file. They were left in place; deleting them is the owner's call.
    - **The farm.** `check-deployed.sh`: the control plane serves `75bf6cd`, the device host is
      stopped. `verify-console.sh`: 64 passed, 0 failed.
    - **What had drifted.**
      - This log had no entry for #262–#271, and its header named entry 115 as the newest.
      - `STATUS.md`: §2 said the lab had not started since 2026-09-27 (it ran for six minutes on
        2026-10-09) and put coturn on the lab. Four rows of §3 did not carry ADR-0049 to ADR-0053.
        §5 said 2508 tests (CI on `75bf6cd`: 2523), 260 pull requests (273), and a closed-defect
        count it said it had not re-counted (now counted: 79 fixed, 2 open).
      - `DIRECTION.md`: the decision table stopped at ADR-0048, and its row for 0048 still said
        "not yet verified end to end in Chrome".
      - `DEFECTS.md`: the Open section's count was the one from 2026-09-12.
      - `APP_CONTEXT.md`: coturn on the lab, and no mention of AI runs, the operations centre or a
        phone's live video.
      - The two top documents disagreed on `verify-console.sh`: 62 checks and 64.
    - **Why CI did not see it.** `doc-numbers.test.mjs` checks counts, and each of the five pull
      requests that added an ADR moved the count. It now also requires a `DIRECTION.md` row for
      every ADR file, and that this log names the newest ADR. Both fail against yesterday's files.
    - **Not checked.** Whether snapshots are switched on on the farm: reading the farm's database
      was refused by the permission check.
    - **Still open:** D80, D81. Restoring a host, forgetting a device and a snapshot from the
      console have not been watched on the live farm (`STATUS.md` §4, row 10). The two hung
      `node --test` phone-stream runs from 2026-10-03 (pids 33544, 94351) are still alive.

120. **THE DEVICE HOST WAS THIRTEEN DAYS BEHIND, AND ITS DEPLOY STEP WOULD HAVE STOPPED IT (D82).**
    2026-10-10. Asked to deploy `main` everywhere and verify it.
    - **Control plane.** Already on `2523721` by auto-deploy. `verify-console.sh` with
      `BUILD=2523721`: 64 passed, 0 failed. Read from outside: `/health` and `/ready` answer 200,
      every protected route answers 401, `/dp` answers 426, HTTP redirects to HTTPS, HSTS and the
      CSP are sent, and the certificate runs to 2026-11-17.
    - **Device host.** Started at 14:17 UTC. `farm-check.sh`: four devices READY, the data plane
      and the relay answering. `check-deployed.sh`: its checkout is `cd1a251`, from 2026-09-27,
      sixteen worker commits behind.
    - **D82.** The documented deploy for that host was `git pull` and a restart, in five places.
      The agent runs out of the checkout's `node_modules`, #254 added `werift`, `index.ts` reaches
      it on its first import, and the host does not have it. The restart would have stopped the
      worker. Derived, not seen: nobody ran it.
    - **Fixed in the repo.** `deploy/worker-deploy.sh` fast-forwards, installs, refuses to restart
      while a dependency the agent declares does not resolve, and checks the worker kept one pid.
      Twelve tests; three injected faults each fail one. The five places name it.
    - **Not done.** The host is still on `cd1a251`. A remote command on it was refused by the
      permission check as a remote write, and `verify-live.sh` on the control plane as a production
      read. Both were handed to the owner. No WebDriver session, no console sign-in and no on-box
      verify script ran, so nothing device-side is verified against `main`.
    - **Seen on the device host:** its old coturn is still active and enabled (`STATUS.md` §4,
      row 5). `farm-check.sh` cannot read the tunnel metric, so it reports agent reachability as
      unverified on every run.

121. **THE DEVICE HOST IS ON `main`, AND THE CHECK THAT WATCHES ITS TUNNEL HAD NEVER RUN (D83).**
    2026-10-10, the same afternoon as entry 120. The owner ran the on-box lines.
    - **The deploy.** The device host was started at 14:57 UTC. `worker-deploy.sh` ran on it:
      `cd1a251` → `c9c8d0a`, `werift` installed, the worker restarted at 15:01:12. Read from the
      host at 15:05:50: the same pid, no restarts. D82 is closed.
    - **Passed against the new worker.** `verify-live.sh`: control plane on `c9c8d0a`, four devices
      READY, the relay answering. `verify-webdriver.mjs`: 5 of 5, a session end to end in 7.0 s.
      `verify-execution.mjs`: 26 passed, 0 failed.
    - **D83.** `verify-live.sh` printed `Permission denied` thirteen times and called agent
      reachability unverified. The metrics token has belonged to the API's uid and Prometheus's gid
      since 2026-09-03, the script only tested that the file existed, and every test wrote a
      readable one. Fixed: read once, through `sudo -n` when the user cannot. Three new tests fail
      against the old script. Not yet run on the farm.
    - **Not verified against the new worker.** The live view, video recording and an app install.
      `verify-hub-contract.mjs` was started and its result was not seen. `STATUS.md` §4, row 12.
    - **Cost.** The device host ran 14:17–14:41 and 14:57–15:06 UTC, about 34 minutes.

122. **THE TUNNEL GAUGE WAS READ FOR THE FIRST TIME, AND IT WAS COUNTING A LAPTOP (D84).**
    2026-10-10, after #276 reached the farm (`739be28`).
    - **D83 closed.** `farm-check.sh` against the deployed farm printed no `Permission denied` and
      read the gauge: "1 agent tunnel(s) connected".
    - **D84, open.** The device host had been TERMINATED for 28 minutes. The one tunnel was an agent
      on the owner's MacBook. `mfarm_tunnel_hosts_connected` is every host with a tunnel, enrolled
      ones included, so with a laptop connected `verify-live.sh` cannot say whether the device
      host's tunnel is up, reports the resting farm as "NOT fully live", and
      `MfarmLiveViewHasNoAgent` cannot fire. Not built: a gauge of fleet tunnels only.
    - **The agent on the Mac.** pid 20762, started 2026-10-09 15:44 UTC from the scratchpad worktree
      of the session that wrote #273 (`…/5a8dd915…/scratchpad/fix`), with no phone attached and a
      `caffeinate -dims -w 20762` (pid 20914) holding the display on since then. Left running:
      stopping it is the owner's call. Removing that worktree would break it.
    - **`farm-check.sh` on a stopped farm takes ten minutes.** It waits for devices before it will
      say "looks STOPPED". `check-deployed.sh` is the one to ask about the resting farm.
    - **State at the end.** Control plane on `739be28`. Device host stopped at 15:06 UTC, its
      checkout on `c9c8d0a`; nothing the worker runs changed after that commit.

123. **THE FASTIFY ADVISORIES ARE CLOSED IN THE REPO, AND THE DEVICE HOST STILL HAS THE OLD VERSION.**
    2026-10-30, the first work after twenty days without a commit.
    - **The finding.** `npm audit --omit=dev` listed Fastify 5.12.0 (four high advisories, one of them
      an authentication bypass), fast-uri and ip-address, on an API that faces the internet.
    - **The change.** Fastify `^5.12.7` in `apps/api` and `workers/agent`; the lockfile moves fast-uri
      to 3.1.9 and 4.2.3 and ip-address to 10.7.5. No source changed. `npm audit --omit=dev` reports 0.
    - **What the farm was exposed to, read from the code and not tested with an exploit.** The
      high-severity Fastify four need something this code does not have: a not-found handler
      registered inside a plugin (there is one, on the root, GHSA-p68q-wchp-6fh7), a `$async` schema
      (GHSA-667r-xxjv-c9mm), a schema of `false` (GHSA-hwr6-493r-vm6h) or a header schema
      (GHSA-9q9j-q6p8-xq58). No sign of exposure, and the moderate and low advisories were not read
      the same way.
    - **Tests.** `npm run typecheck` and the full `npm test` on a fresh Postgres: 2540 passed.
    - **Not done.** The device host runs the agent out of its own checkout, so it keeps 5.12.0 until
      `worker-deploy.sh` runs there (`STATUS.md` §4, row 14). Nothing was read from either machine:
      the SSH key's passphrase is not in the keychain.
    - **A trap.** `npm audit fix --omit=dev` removes the dev dependencies from `node_modules`, and
      `tsc` then says `TS2688: Cannot find type definition file for 'node'`. `npm ci` restores them.
    - **State read from `gcloud`.** `mfarm-cp` RUNNING, `mfarm-lab` TERMINATED since 2026-10-10 15:06
      UTC. The newest database backup in the bucket is from 09:42 UTC that day.

124. **THE CONTROL PLANE CANNOT DEPLOY: ITS REGISTRY LOGIN EXPIRED, AND NOTHING SAID SO FOR SIX DAYS (D85).**
    2026-10-31. #278 merged at 09:08 UTC, Release finished at 09:13:58, and the farm did not move.
    - **What it runs.** `check-deployed.sh`: the image and the checkout are both on `3a6c870`, so #277
      did deploy. `/health` and `/ready` answer 200, and `verify-console.sh` passes 63 of 63.
    - **Why it stayed there.** `~/autodeploy.log` says `released=denied verdict=denied` on every tick
      since the merge. The verdict is in that file, not in `journalctl`, which shows only systemd's
      own lines.
    - **D85, open.** The login was written on 2026-09-24 at 23:47 UTC and stopped working on 2026-10-24
      at 23:47, thirty days to the minute. `current` outranks `denied`, so until the merge every tick
      reported success, and the unit's `SuccessExitStatus=0 1` makes the same true of `systemctl`,
      against what the comment in `auto-deploy.sh` says.
    - **So neither machine has Fastify 5.12.7.** The control plane needs the login renewed; the device
      host needs `worker-deploy.sh` (`STATUS.md` §4, rows 14 and 15).
    - **The device host was not started.** The permission check refused `farm-online.sh` as "Modify
      Shared Resources", so the checks in `STATUS.md` §4, row 12 are still not run.

125. **THE LOGIN IS RENEWED, AND THE CONTROL PLANE BROUGHT ITSELF TO `main`.** 2026-10-31, later the
    same day.
    - **The login.** The owner ran `docker login` on the box at 15:26:27 UTC. The first attempt was
      refused with `denied: denied`, because the instructions said to copy the token and then a
      command, and copying the command replaced the token on the clipboard.
    - **Proof it can pull.** `docker manifest inspect` on the box read `7b42d21`. `Login Succeeded`
      alone does not show that.
    - **The deploy.** The next tick deployed it with nobody asking: five consecutive `/ready` answers,
      then "deployed and healthy" at 15:29:13. `check-deployed.sh` passes for the image and the
      checkout, and the running API reports Fastify 5.12.7. `verify-console.sh` passes 63 of 63.
    - **Still open.** D85's missing signal, so another expired login would be just as silent. The
      device host still has Fastify 5.12.0 and the checks in `STATUS.md` §4, rows 12 and 14, need its
      visit.

126. **MFARM ARC IS MAPPED ONTO THE REPOSITORY, AND THE FARM HAS BEEN OFF SINCE 2026-11-16.**
    2026-12-04. The first task of MFarm Arc, P0-1 (#290).
    - **The tracking.** The Arc plan's issue script created 16 labels, three milestones and #281 to
      #319: nine needs-input issues, 26 tasks, a tracker per phase (#316 to #318) and a deferred
      backlog (#319). The plan stays outside the repository because it describes the pilot app.
    - **The map.** `docs/ARC_REPO_MAP.md`: each Arc piece on the code that exists, what Arc adds,
      nine conflicts with an accepted ADR or with the code, each with a proposed resolution, and seven
      corrections to the plan's picture of the repository. Every path in it was opened, not quoted.
    - **Two things the documents said that the code does not.** `AI_PRODUCT_LINE.md` listed a
      pre-action check under C3; Pro has a plan and a re-checked verdict, and nothing classifies or
      holds an action (row corrected, noted on #301). The plan's physical device is the quarantined
      `SM-S918B`; the one that works is the OnePlus (noted on #292).
    - **The farm is off.** Billing is disabled on the project, every Compute read is refused, the
      last log line from either machine is 2026-11-16 14:21 UTC, and `farm.mfarm.dev` does not
      resolve. Filed as #320, which blocks every Phase 0 task that needs a device. `STATUS.md` §2 said
      `mfarm-cp` RUNNING until this change.
    - **The licence.** The plan says Arc is not open source; the repository is public under MIT. Filed
      as #321, which blocks P0-2.
    - **Tests.** `npm run test:deploy`: 139 of 139. Docs only, so the API suite was left to CI.
    - **Next.** P0-2 (#291), the ADRs from 0054, once #321 is answered. No feature code before they
      merge.

127. **THE REPOSITORY STAYS PUBLIC, AND THE FARM MOVES TO A NEW PROJECT.** 2026-12-04, later the same
    day. The owner's answers to #321 and #320.
    - **#321, public for now.** The rule was to go private only if nothing broke, and three things
      would. GitHub Free gives private repositories $12 of Actions usage a month, about 2,000 Linux
      minutes, and then blocks usage. A merged PR measured on #322 used about 19 minutes (about 36 if
      each job is rounded up), and September merged 179. A private action owned by a personal account
      is usable only by that user's repositories, so the pilot's CI could not use `action.yml`. And
      `auto-deploy.sh` and `worker-deploy.sh` fetch `main` without credentials. Nothing else would
      have been lost: no stars, forks or watchers, no protected branch (the one ruleset is disabled),
      and secret scanning was already off. Closed; P0-2 (#291) is unblocked.
    - **#320, a new project.** The old project is not restored. The owner makes a new account and
      project, and the farm is rebuilt with `MFARM_PROJECT` set. Before the old project is deleted:
      its backups bucket is still readable and holds only database dumps, the newest from
      2026-11-16 09:34 UTC, and the `mfarm.dev` domain is managed from it. A restore in the new
      project cannot read saved named secrets, because `farm-up.sh` makes a new signing key and the
      vault's key is derived from it (ADR-0045).

128. **THE FARM IS REBUILT FROM NOTHING IN A NEW PROJECT, `mfarm-cloud`, ON `mfarm.app`.** 2026-12-04,
    evening. #320, continued.
    - **Entry 127 was wrong about the backups.** The old bucket LISTS its 576 objects, but every
      download answers 403: "The billing account for the owning project is disabled in state
      closed." Cloud Domains and Cloud DNS refuse to read at all. Nothing leaves `mfarm-lab` without
      its billing, and the owner chose not to turn it back on. So nothing is carried over: an empty
      database, a new domain, and the device host rebuilt. `mfarm.dev` is registered to 2027-08-19
      but becomes unmanageable when Google deletes the project (about 2026-12-16).
    - **New account, project `mfarm-cloud`, domain `mfarm.app`** (Cloud Domains, zone `mfarm-app`,
      registered to 2027-12-04). The project and the billing link were made from this Mac with
      gcloud; the domain was registered by the owner in the console.
    - **`deploy/project-up.sh` is new**: the August build, which was done by hand and written down
      in five places, as one idempotent script. Its test runs it against a fake gcloud that keeps
      state, and was checked by breaking the script three ways (the device host given
      `cloud-platform`, the SSH rule rewritten on every run, the power role bound at the project);
      each made a test fail. It ran on `mfarm-cloud`, and a second run changed nothing. It now also
      sets the control plane's deletion protection, the one hygiene step the first pass missed.
    - **A free trial allows 12 CPUs in all (`CPUS_ALL_REGIONS`) and cannot ask for more**, so the
      device host is n2-standard-8 rather than 16. E2 instances work although `E2_CPUS` reads 0.
    - **Retired:** the first farm's sslip.io name as `setup-ingress.sh`'s default second name. It
      encodes an address that died with `mfarm-lab`, so on the new control plane it would have asked
      for a certificate on a name pointing at another machine.
    - **Not done yet:** the control plane's software, the device host, and any verification. The
      `mfarm-api` image is still private on ghcr, so auto-deploy needs a `read:packages` token again
      unless the owner makes it public.
    - **D86, found by the rebuild and fixed in the same PR.** The first `farm-up.sh --no-worker` on
      `mfarm-cp` stopped at "could not read the API image's uid", with no image on the machine at
      all. `docker compose build` has built nothing since 8a8245c removed the compose file's
      `build:`, and `farm-up.sh` then looked for a `mfarm-api:latest` that only the first farm's old
      control plane still had. `deploy/lib/resolve-image.sh` now pulls or builds the checked-out
      commit's image and writes `MFARM_IMAGE` into `deploy/.env`.
    - **D87, the next step along.** `setup-turn.sh` generated the relay secret only when the file was
      absent, and `farm-up.sh` leaves it empty, so the documented order refused a fresh control
      plane. An empty file is now filled in place, keeping the API's ownership.
    - **Where it stood at merge (about 17:30 UTC):** the control plane serving `https://farm.mfarm.app`
      with TLS and the relay; `mfarm-lab` created and through bootstrap phase 1 (the host packages now
      come ready-built from Artifact Registry). Phase 2 stopped: the pinned build 16102939 has expired
      and the anonymous build listing is gone, as the script's comment predicted. Continued in the next
      entry.

129. **THE DEVICE HOST JOINS, AND THE FARM IS VERIFIED END TO END IN `mfarm-cloud`.** 2026-12-04,
    night. #320, continued from entry 128. Branch `infra/320-device-host`.
    - **Two devices, on an n2-standard-8**: `cf-1` plain and `cf-2` an MFARM X1
      (`CF_INSTANCES=2 CF_PROFILES=cf-2=mfarm-x1`), six of the eight vCPUs. Fresh Android 17 image,
      build 17087704. Both restart from snapshot in about 11 s.
    - **Seven defects, one per step of the documented bring-up, all fixed here (D88 to D94).** cvd
      1.57 puts devices on `127.0.0.1:<port>` and the agent asked adb for `0.0.0.0:<port>` (D88; the
      serial now comes from `cvd fleet`, with three tests and a fake adb that refuses a wrong serial).
      The bootstrap's pinned build had expired and its listing fallback was dead (D89; cvd's own
      newest-build lookup now). `install-build-tools.sh` could not find the renamed download and died
      silently under `pipefail` (D90), then installed build tools only root could run (D91).
      `install-worker-service.sh` assumed a `deploy/.state/` only `farm-up.sh` makes (D92). Appium
      had no installer at all (D93; `deploy/install-appium.sh`, Appium 3.9.1 and UiAutomator2 8.7.3,
      4.0 passed over on purpose), and the agent's own message said fixing it needed no restart when
      it does (D94).
    - **Verified on the farm, all passing:** `farm-check.sh` ("Farm is live", 2 devices READY, the
      relay answering); `verify-webdriver` (M3: a real session through the hub in 9.2 s);
      `verify-dataplane` (through `https://farm.mfarm.app`); `verify-allocation` 4/4;
      `verify-execution` 26/26; `verify-queue`; `verify-hub-contract` 30/30;
      `verify-device-detail` 7/7.
    - **`verify-allocation` needed a fix of its own.** Its no-class check picked a device from a list
      read before the two class checks released theirs; on a two-device farm both were still
      resetting, the claim queued, and the allocator was reported broken on every run. It now asks
      the fleet again and waits up to 120 s. Running the scripts back to back also fails `execution`
      and `queue` for the same reason; wait for both devices to be READY between scripts.
    - **The control plane's power and snapshots are on**: `GCP_PROJECT=mfarm-cloud`,
      `MFARM_POWER_INSTANCES=mfarm-lab.asia-south1-c.c.mfarm-cloud.internal=mfarm-lab:asia-south1-c`,
      `MFARM_SNAPSHOT_DISKS=mfarm-cp:asia-south1-c,mfarm-lab:asia-south1-c`. The startup line
      confirms all three. Neither has been pressed yet.
    - **RUNBOOK's "On an empty project" now has the on-box order**, and SECOND_HOST has the Appium
      step, the 8-vCPU defaults and the trial's CPU limit (no room for a second host until the
      billing account is upgraded). RUNBOOK also named `/etc/mfarm/worker.env`, which no script
      writes; it is `~/mfarm/deploy/.state/worker.env`.
    - **Not done:** the live view checked in a browser (needs a person signed in); auto-deploy (the
      ghcr decision); the Slack webhook; a disk snapshot; the trial's end date in STATUS. The API
      runs `909eee4`, whose API code is identical to main's; it is redeployed to this PR's merge
      commit after merge.

130. **THE CONTROL PLANE COULD BUILD ITS OWN IMAGE ONLY ONCE (D95).** 2026-12-04, night. #320.
    - Deploying #325's merge commit (`b66c015`) to the API stopped at "checking context: no
      permission to read from deploy/secrets/metrics_token". `mfarm-deploy.sh` builds on the box
      because the registry refuses the pull (the package is private, the box has no login), and the
      box's Docker has no buildx, so the legacy builder reads the whole context. `deploy/secrets` and
      `deploy/.state` were not in `.dockerignore`; the first build had worked only because it ran
      before `farm-up.sh` wrote any secrets. The Dockerfile copies neither directory, so no image
      ever held a secret.
    - Both directories are now ignored, with a test that reads them out of `farm-up.sh` and fails
      when the line is removed. A throwaway build on the control plane passed with the fix.
    - The ghcr decision would also have avoided this: with a pull, nothing is built on the box.

131. **THE FARM'S ONLY USER COULD NOT SEE INFRASTRUCTURE (D96).** 2026-12-04, night. #320.
    - The owner signed in to `https://farm.mfarm.app` and found no Infrastructure in the menu. It is
      shown only to a fleet operator (migration 053), the grant is a shell command by design, and
      `farm-up.sh` never ran it; the first farm's admin had been granted by hand. None of the
      verify scripts in entry 129 signs in as a person, so all of them passed without it.
    - `admin@mfarm.local` was granted on `mfarm-cp` with
      `docker exec mfarm-api-1 node --experimental-strip-types apps/api/src/bin/grant-operator.ts`.
    - `farm-up.sh` now grants the user it creates, only on creation (a re-grant rewrites
      `operator_granted_at`). The block was run against the local database exactly as written: the
      user came out an operator with a grant time. No automated test: `farm-up.test.mjs` covers the
      host-role decision only and has no database. RUNBOOK gives the command for a farm built before.

132. **THE CONSOLE, PAGE BY PAGE, AS ITS OWNER WOULD USE IT; THREE SESSION-PAGE DEFECTS FIXED (D97–D99).**
    2026-12-05. #328, #339, #340, #341.
    - Every page of `https://farm.mfarm.app` was opened in Chrome and every control pressed as a
      person would. Each finding is a sub-issue of #328 (#329–#345); #328's body lists what was
      pressed for real and what was only opened and cancelled. The lab's console **Stop** was pressed
      (the VM really stopped at the provider), and the owner had pressed **Start** earlier, so both
      power directions have now run on `mfarm-cloud`.
    - D97 (#339): returning to a cockpit after two minutes dialled with an expired data-plane token.
      D98 (#340): no captured Cuttlefish log line parsed, because the device prints a zone the
      pattern did not allow. D99 (#341): straight after Release the page said no log existed and the
      device was back, and never updated. All three were in code with green tests.
    - Still open from the test, in order of weight: no live view on this farm until
      `CF_RESET_MODE=powerwash` is in the lab's `worker.env` (#335; writing it on the lab is the
      owner's command); the cost trend counts 24 h on every day the farm was off (#343); dialogs
      close when the server refuses them (#332); the console's CLI commands cannot work (#344).

133. **FOUR MORE FROM THE EXPLORATORY TEST (D100–D103): THE COST TREND, DIALOGS, CLI COMMANDS, THE LIVE VIEW.**
    2026-12-05. #328, #343, #332, #344, #335.
    - D100 (#343): the cost trend drew every day the farm was off as 24 powered hours. GREATEST and
      LEAST ignore NULLs, and the trend's LEFT JOIN gives an idle day a row of them. Its test now
      reads the idle days from the ledger and requires zero; it reads 24 against the old query.
    - D101 (#332): both dialog helpers closed before awaiting, so every refusal closed its form. A
      refusal is now said under the fields; success closes only the dialog still on screen.
    - D102 (#344): Tunnels and AI testing print commands built from the page's origin, with the key,
      and say which CLI release has the command. npm still serves 0.1.0, which has neither
      `tunnel` nor `mcp`, so publishing 0.2.0 (the owner's 2FA) is what makes them run.
    - D103 (#335): `install-worker-service.sh` writes `CF_RESET_MODE`, defaulting to `powerwash`;
      a test runs the script against stubs. **Still open on `mfarm-lab`**: its `worker.env` needs
      the line and the worker a restart, which is the owner's command. The live view on this farm
      has not been seen yet.
    - `deploy/doc-numbers.test.mjs` learnt the hundreds: its number words stopped at ninety-nine.
    - `seed-lab.mjs` labels the bootstrap key it creates (#345's Settings item).

134. **THE DEVICE PAGE, TWO DIALOG HEADINGS AND THE CONNECT TAB (D104–D107).**
    2026-12-05. #328, #331, #333, #334, #337.
    - D104 (#331): an open device page never re-read its device, so "Host last seen" grew while the
      host beat. The poll re-reads it at ten seconds. The poll's body is now `pollOnce`, exported,
      and tests run a turn of it; before this, no test could run the poll.
    - D105 (#333): a quarantine or a recovery re-reads the device as well as the list, so the page
      stops offering Start session on a device the allocator will refuse.
    - D106 (#334): Recover and Resume recovery head their steps "What happens".
    - D107 (#337): Connect shows `wss://<farm>/dp/<host>`; only an operator sees the VPC address.
    - Still open from #328: #329 (palette), #330 (quarantine history after a host outage, API),
      #336 (screenshots lost on reload), #338 (holding two devices), #342 (retention ceiling, the
      owner's decision), #335's lab half, and the #345 polish list.

135. **THE PALETTE AND THE CAPTURES CARD (D108, D109).** 2026-12-05. #328, #329, #336.
    - D108 (#329): the palette's Go-to list is built from `NAV_PAGES`, and a test holds it to
      `index.html`'s sidebar, so a new page cannot be left out of it. Fleet's tabs go by their
      names ("Fleet: Live"), and the old words still find them.
    - D109 (#336): the captures card no longer says the farm has no artifact store, and the
      Evidence tab counts the captures. #336 stays open as an enhancement: keeping a deliberate
      capture with the session's evidence is feature work, after the P0-2 ADRs.
    - Deployed to `mfarm-cp` this session: 67ea7ab (#346, #347), then main after #348. Checked on
      the farm: the cost trend reads 0h on idle days, an unlabelled key is refused inside the
      dialog, and both CLI commands name `https://farm.mfarm.app`. The session-page and
      device-page fixes need the lab running to see.

136. **A DEVICE BACK FROM ITS HOST SAYS SO (D110, MIGRATION 071).** 2026-12-05. #328, #330.
    - The three functions that give a host's devices back now log a `recovered` row per device,
      source `host`, rewritten from their live definitions (invariant 8). The console says "Back in
      service — its host returned" for it, not "health check passed".
    - `apps/api/test/host-return-log.test.ts` drives the silence, stop and Resume paths through the
      real routes. Past returns are not backfilled.
    - 071 reaches `mfarm-cp` with the next `mfarm-deploy.sh`, which migrates before it restarts.

137. **HOLDING TWO DEVICES SHOWS BOTH (D111).** 2026-12-05. #328, #338.
    - `heldSessions()` lists every held session, soonest lease first. The header counts them, the
      sidebar card names the lease that ends first and opens Fleet → Live, every held device's
      Fleet row offers its cockpit, and the palette opens and releases each by name.
      `heldSession()` stays for actions that need one device (Apps installs onto it).
    - "Held" still means held by this org, not by this person; the card says "Your sessions"
      as it always said "Your session". Whether a person should see only their own is not decided.
138. **THE FIXES, WATCHED ON HARDWARE, AND THREE MORE (D112–D114).** 2026-12-05. #328, #352–#355.
    - With the lab started, the #328 fixes were checked in Chrome on a real device:
      - the live view after a powerwash (D103, now closed on the lab too);
      - a cockpit re-entered after its token expired;
      - the captured log, and Release's captions;
      - the Connect tab's addresses;
      - two held devices;
      - the device page refreshing itself;
      - quarantine, recovery, and the host-return row in the history;
      - the inline dialog error.
    - D112 (#352): `farm-up.sh` decides the host's role before it checks Docker or mints secrets, so a
      device host's boot unit stops failing every boot. `SECOND_HOST.md` no longer calls that unit
      what brings devices back: the worker unit does.
    - D113 (#353): the launch checklist's "Device ready" follows the attach, and no longer claims a
      snapshot restore at allocation.
    - D114 (#354): a session opened by a signed-in person records them, so Fleet can name the holder.
    - #355 asks the owner whether "Your sessions" should mean the person's own sessions or the org's.
      It is not changed until that is decided.
139. **"KEEP UNTIL DELETED" IS BOUNDED BY THE FARM (D115).** 2026-12-05. #328, #342.
    - Decided by applying the issue's recommended answer, after the owner handed these items over:
      the operator's ceiling bounds every org's choice, which is what migration 046 said it was for.
    - Migration 072: with the sweep off, `artifact_record` stamps `now() + p_ttl`, the farm's limit
      for that kind (14 days for a log, 3 for a video), instead of no expiry.
    - The Settings chip is now "the farm's limit". The aside and toast say how many days.
    - Not backfilled: rows already written with no expiry keep it, because the ceiling lives in the
      API's environment, not in the database.
140. **THE CONSOLE STOPS SAYING THINGS THAT ARE NOT TRUE (#345, BATCH 1).** 2026-12-05. #328, #345.
    - A device that is resetting or being prepared is no longer "in use". The Fleet sentence names
      what each busy device is doing, and the catalogue says "back shortly" unless someone holds one.
    - Nothing names a snapshot any more: the release dialog, its toasts, the ended summary and the
      device-state notes all say "reset to a clean state", because a powerwash host
      (`CF_RESET_MODE=powerwash`) advertises the same capability. The dialog removes "any app
      installed during the session", not "the app".
    - The log pane counts lines that a level button hides, instead of "Nothing matches"
      (`logEmptyMessage`).
    - The MFARM X1's blurb no longer compares it with the X1 Pro.
    - The Actions card points at the panel above it. An ended session is told it has ended.
    - The Live lens says "Nobody is holding a device right now"; the history page keeps "No
      sessions yet".
    - The summary's reset tile reads full / data / apps (`resetTile`) instead of "snapsh…".
    - An action's outcome replaces its queued toast, which is now a plain toast, not a warning.
      Device notices share one key and are taken down when the connection reattaches. The
      duplicated "Could not add" toast was already fixed by #332.
    - `test/dom-shim.ts` now matches an exact `[data-…="…"]` selector. Without that, a keyed toast's
      `querySelector(…)?.remove()` removed nothing, so the toast tests could not fail.
141. **APPS, CAPTURES, RUNS AND HEALTH SHOW WHAT THEY HAVE (#345, BATCH 2).** 2026-12-05. #328, #345.
    - Apps: **Details** is on every row, so the sha256 and versionCode of the build actually on the
      device can be read. The row says how the last launch went (launched, queued, or failed with the
      worker's reason). A launch older than a reinstall is not shown.
    - Cockpit: a captured screenshot opens a preview instead of downloading at once; **Download** is
      in the preview.
    - Runs: the filter chips carry `aria-pressed`, and the filter is in the address
      (`#/runs?status=failed&q=4471`), replaced rather than pushed, as the AI list's is. A bare
      `#/runs` keeps the filter it was left with and writes it into the address (`syncRunsFilter`).
    - Health: a "Recent failures" row opens the session it happened in.
    - The `hashchange` wiring for the Runs address cannot be driven by the shim (its `window`
      listeners are discarded). It is checked after the deploy by loading a pasted link on the
      farm, and the result is recorded on #345.
142. **THE LAST "CLEAN SNAPSHOT" STRINGS, FOUND ON THE FARM (#345).** 2026-12-05. #345.
    - Verifying batches 1 and 2 on the lab showed the Apps subtitle still saying a release
      "restores the clean snapshot". Four more strings said the same: the launch picker's "No build"
      row and its caption, and the device card's summary and release note. All now say "reset to a
      clean state".
    - A test draws Apps, Launch, Devices and Fleet with a build and a held device, and fails on any
      "snapshot" in prose. The `snapshot-reset` capability chip is the capability's own name and is
      excluded.
    - Found on the way: `#/devices` and `#/sessions` redirect to Fleet lenses (`LENS_FOR_ROUTE`),
      so `screenDevices` and the `#/sessions` history page are drawn only by tests. Not removed here.
    - Also verified on the lab (c2e6a99), before stopping it:
      - The queued install toast was replaced by "Install completed" under one key.
      - Relaunch wrote "Launched 1s ago" on the row, and Details showed the installed build's sha256.
      - A screenshot opened the preview.
      - The log pane counted 19 lines hidden by the level buttons.
      - The release dialog and toast said "reset to a clean state".
      - With one device held and one resetting, the Fleet said "Nothing is free right now: 1 in use,
        1 resetting".
      - A pasted `#/runs?status=…` link set the filter, both on a cold load and on `hashchange`.
143. **INFRASTRUCTURE SAYS WHAT THE MACHINES ARE DOING, AND THE SIDEBAR NAMES ITS BUTTONS (#345).**
    2026-12-05. #328, #345.
    - **STOPPING at the provider is `stopping`.** `providerPower()` (routes/infra.ts) reads
      STOPPING and SUSPENDING from the same cached inventory, and `hostSnapshots` takes them as a
      third set. The agent goes quiet before the VM is off, and `DOWN` then read the host as stopped,
      so the headline said "Nothing is powered on" over a machine still powering down.
      - A stopping host is never a silence. It counts with the switched-off ones for "put away", so
        the Device farm no longer goes red for the ~90 s of every stop.
      - The headline names it: "mfarm-lab is being powered off".
    - **A new health status, `maintenance`,** ranked below `degraded`, so it never hides a fault.
      Hosts uses it when the only issue is a drain. Device farm uses it when every powered host is
      drained. Draining the only host used to read "Infrastructure down" in red; the page now says
      "Infrastructure under maintenance", the headline names the drained host, and its badge says
      `drained` (the word on its button), not `quarantined`.
    - Services: a stopped or stopping host's Worker agent row says no heartbeat is expected, as its
      tunnel row does, instead of a red DOWN.
    - Events: a device event carries `device: { tier, profile, model, what }`, and the console names
      the device with `deviceName` ("Unprofiled device quarantined (host)", not "cuttlefish
      quarantined (host)"). `title` is unchanged for any other reader.
    - Operations: a Reason column shows `params.reason`, what the operator typed into the dialog.
    - **A tab brought back catches up the page it is on.** `onVisible()` (exported, as `pollOnce`
      is) re-reads the infra payload, the device page or the cockpit's session alongside
      `refreshAll`. `pollSignature` now includes whether the "stopped refreshing" banner is up, so
      fresh data that matches the old still repaints it away.
    - Sidebar: `labelNavItems` gives every nav button an `aria-label`, and a tooltip only while
      collapsed. The toggle's label says Expand or Collapse to match.
144. **A HOST BEING STARTED IS STARTING, NOT DOWN (#345).** 2026-12-05.
    Found while verifying #361 on the farm. Pressing Start on the only host turned the page red,
    "Hosts and Device farm are down", for the few minutes the machine took to boot. It is the mirror
    of the STOPPING item: the per-host alert already said the silence was expected, and the
    components did not.
    - **A new component status, `starting`,** ranked with `maintenance`: below `down` and
      `degraded`. A starting host is neither silent nor serving. Hosts, Worker agents, Network and
      Device farm say `starting` only while **no host is serving yet**, so a working farm with a
      second host booting stays healthy, and a booting host beside a crashed one is still `down`.
      `startPending`'s give-up horizon still ends it: a start that never lands becomes an ordinary
      silence.
    - The `machine-stats-stale` warning no longer fires on a starting host. Its figures date from
      before it was switched off, as a stopped host's do. The power test that should have caught
      this filtered alert codes to `host-*`.
    - Services: a starting host's Worker agent and Agent tunnel rows say it is starting, not red
      DOWN and "not powered on". A stopping host's tunnel row now says "being powered off".
    - Overview: the Devices available tile was red whenever nothing was ready. It now takes the
      Device farm light's tone when that is `off`, `maintenance` or `starting` and says why, and is
      amber when the farm is merely full (`devicesAvailableTone`).
    - **Verified on the farm, the #361 half:** drained → "Infrastructure under maintenance", the
      badge DRAINED, events "MFARM X1 quarantined (host)"; Stop → "mfarm-lab is being powered off"
      from 07:47:48 to 07:49:38. GCE finished the stop at 07:48:35, so the page says "being powered
      off" for up to a minute after the VM is off, until the last beat ages out. It errs towards
      "still costing", so it was left. The lab was stopped afterwards.
145. **"NOTHING IS COSTING MONEY" WAS SAID OVER A MACHINE BOOTING (#345).** 2026-12-05.
    Found while verifying #362 on the farm. The Overview's Hosts powered on tile counts hosts whose
    agent answers, so a host starting or stopping counted as off and the tile said "Nothing is
    costing money", beside a Start dialog that had just said billing starts again.
    `poweredOnTone(hosts)` now says "Starting: billed from the moment it boots" and "Being powered
    off: billed until it is off".
    - **#362 verified on the farm:** a real Start of `mfarm-lab` read "Infrastructure starting",
      with every touched light STARTING, both Services rows STARTING, no stale-figures warning, and
      the Devices available tile reading "Their host is starting". In ten samples, from the press
      (08:12:16 UTC) to healthy with 2 devices READY (08:13:53), nothing read down or degraded. The
      lab was stopped from the console afterwards.
146. **EXPLORATORY PASS 2: ADDRESSES, KEYBOARD, THEMES AND ASSISTIVE TECH (#364).** 2026-12-05.
    #328 visited every page once, with a mouse, in a wide window. This pass covered the rest:
    cold loads of every route, addresses that do not resolve, Back and Forward, the keyboard, the
    light theme with a measured contrast pass, and what assistive tech is told. Most of it was
    already right (see #364's coverage list). Fixed:
    - `#/launch/<an id that does not exist>` drew the bring-up checklist and a Cancel button for a
      session that was not there. It now ends in a "not visible to this org" page with Launch a
      device, as the cockpit, device, run and AI run pages do.
    - **Light theme: a hovered filled button turned its white text near-black (1.94:1).**
      `.btn:hover` sets `--t-primary`, near-black in light; the primary and danger-solid hovers
      now keep their text colour. `theme.test.ts` checks every filled variant does.
    - The one `#dialog` was always `alertdialog`; `openedDialog(role)` now sets `alertdialog` for
      `confirmDialog` and `dialog` for forms and previews. The dialog and the palette are
      `aria-modal`.
    - The selected state is said, not only drawn: `markNavCurrent` sets `aria-current="page"`;
      Fleet's lenses and Infrastructure's sections are a tablist with `aria-selected` (as AI
      testing's already were); the theme, density, motion and retention choices carry
      `aria-pressed`.
    - A skip link, the console's first stop, focuses `#main`. It is a button, because `#main` as an
      href would be a route in this hash-routed console.
    - The health board is 3 × 2 (then 2 × 3 and 1 × 6): `auto-fit` gave five columns and a grey
      block of four empty cells.
    - **The DOM shim's `classList.toggle` was a no-op,** so every `toggle(c, force)` the console
      makes was invisible to its tests. It now behaves as the browser's; all 566 console tests
      still pass with it.
    - **Not changed, the owner's decision:** caption and micro text sit at 2.2–3.8:1 in both themes,
      under WCAG AA's 4.5:1. The table is on #364. Phone width was not exercised: the window could
      not be resized from the harness.
147. **LEAVING THE CONSOLE PUTS DOWN WHAT IT WAS HOLDING (#364).** 2026-12-05.
    Found by answering the page's requests with 401 in the page (the real session was untouched).
    The sign-in screen said "Your session ended", but:
    - a toast over it said "Lost the connection to the farm … Retrying", frozen at "from 5s ago"
      with nothing retrying. The poll's `catch` ran after `signedOut()` and read the 401 as a
      network failure; it now returns when nobody is signed in;
    - Infrastructure's event stream stayed open behind the sign-in screen, and neither way out
      closed a cockpit's live connection to the device.
    `leaveConsole()` is now the one teardown for both ways out (the session dying under the page,
    and Sign out): polls, overlays, the infra stream, the live view and the connection toast.
    Losing the network was already right: a keyed toast with the data's age, cleared on recovery.
148. **EVERY RELEASE SINCE 2026-12-04 FAILED, AND NOTHING SAID SO (D116).** 2026-12-05.
    Found by the 2026-12-05 audit, which read `gh run list` on `main`. `Release` was red on twenty
    merges in a row (`65ec516` to `5b84ab0`) while CI stayed green. Two things hid it:
    - CI never builds the image;
    - `mfarm-deploy.sh` builds on the control plane from a base image it had cached.
    The cause: `FROM node:22-alpine` floated to Alpine 3.25, which has no `postgresql16-client`.
    Both stages now name `node:22-alpine3.22`, and `deploy/dockerfile-base.test.mjs` keeps them
    pinned and keeps the client's major equal to the server's. **The merge gate is now CI AND the
    previous merge's Release:** after merging, wait for `gh run list --branch main --workflow
    Release --limit 1` to say `success`.
149. **A RESET THAT HAD ALREADY HAPPENED WIPED THE NEXT HOLDER'S DEVICE (D117).** 2026-12-08.
    Found by the 2026-12-05 audit, in the device host's log while the verify chain ran: cf-2 was
    reset at fence 14 at 13:45:32, handed to the next session at fence 15, and reset AGAIN at fence
    14 at 13:47:12. One beat had listed cf-1 then cf-2; cf-1's restore took 46 s, and by the time
    the loop reached cf-2's entry, that reset had finished and the device had a new holder. The
    agent closed their live view, filed their screen and logcat as the old session's evidence, and
    powerwashed the device under them. The control plane's "stale" refusal came after all of that.
    The agent now remembers the fence of each device's last finished reset and drops any request at
    or below it, logging `ignoring a stale reset request`. A failed restore is not remembered, so the
    control plane's re-offer still heals it. **The 2026-12-05 audit session left the lab running for
    54 hours** (stopped 2026-12-07 19:41 UTC): a session that starts the lab stops it before it ends.
150. **`ws` 8.23.1, FOR AN ADVISORY REACHABLE BEFORE ANY CREDENTIAL (GHSA-37g9-w4hg-h9qr).**
    2026-12-08. `npm audit` listed `ws` 8.21.3 as high: a peer that floods pings while never reading
    the pongs grows the sender's memory without bound. The API and the agent both depend on it
    directly. On the API the browser's `/dp/` socket and the customer tunnel are upgraded before
    anything is authenticated (the grant is read afterwards, with a few seconds to present it), so
    this was reachable on the internet-facing control plane by anyone, a few seconds per socket.
    That is from reading the code, not an exploit. Both packages now ask for `^8.23.1`, not only the
    lockfile, because `npx @mfarm/agent` installs from the agent's own ranges and never reads our
    lockfile; the floor reaches those hosts at the next publish of the agent.
151. **A LEAK CHECK THAT MATCHED AN ID MADE `main` RED.** 2026-12-08. CI on the merge of #368
    (`4e380a1`) failed in `ai-runs.test.ts`, and that commit got no Release. The check searched for
    the made-up PIN `4812` in a whole response, and the response's session id was
    `c882ee50-a079-4812-…`. D117 did not cause it; the same code passed on its PR. The seven
    whole-response checks now take UUIDs out first (`withoutIds`), and still fail when `hideSecrets`
    is broken. DEFECTS' "Suite health" has the note. `4e380a1` has no image of its own; `bf3d1c7`
    (#369) contains everything it did.
152. **A DEVICE HOST IDLE FOR AN HOUR STOPS ITSELF (ADR-0054).** 2026-12-08. The owner's request
    after the lab was found running for 54 hours. The control plane sweeps on the reaper's timer:
    a fleet host with no session, no busy device, nothing queued for its region and no AI run, and
    no power-on, session or console operation for 60 minutes, is stopped through the console's own
    `stopHost` as `the farm (idle stop)`. The provider's `lastStartTimestamp` is read first, so a
    machine started outside the console is not judged by the database. The Infrastructure card says
    when it will stop or what holds it. `MFARM_IDLE_STOP_MINUTES` (default 60, 0 off). This reverses
    ADR-0035's refusal; a pipeline that pauses longer than the limit finds the host stopped, and
    nothing starts it again yet. Arc's ADRs now start at 0055.
    Same day: `bf3d1c7` (D116, D117, `ws` 8.23.1) deployed to both machines; D117 seen working on
    the lab at 20:31:04 UTC (DEFECTS has the line). `verify-dataplane` and `verify-hub-contract` did
    not run properly that time (no host id passed; the default class is X1 Pro, this farm has X1).
153. **THE IDLE STOP, SEEN STOPPING THE REAL LAB (ADR-0054).** 2026-12-08. Control plane at
    `aeef771`. The lab was started with `gcloud` (outside the console) at 20:59:28 UTC and not
    stopped by the sweep. `verify-dataplane` (with the host id) and `verify-hub-contract`
    (`DEVICE_CLASS=mfarm-x1`, 30/30) passed, the two that did not run properly the day before. The
    last session ended about 21:02. At 22:02:29 `mfarm-cp`'s service account stopped `mfarm-lab`,
    and the API logged `idle for 60 minutes; stop accepted`. The card and the Events row were not
    looked at in a browser.
154. **MFARM ARC'S DECISIONS, AS ADR-0055 TO ADR-0061 (P0-2, #291).** 2026-12-22. Seven ADRs
    settle the nine conflicts `ARC_REPO_MAP.md` §4 listed, each as proposed there:
    in-house, public under MIT, staging only, Android only (0055);
    eight stages, where code checks every citation a model makes (0056);
    inside the API, reaching devices only through the hub (0057);
    rows claimed by a loop, with no Temporal (0058);
    signed webhooks behind Caddy, an outbox, and credentials in their own sealed table (0059);
    QA approves every bug, PR checks advise, eleven action classes at level 2 (0060);
    Vertex AI first, and the ledger as the trace, with a mission costed at the provider's price
    (0061, which amends 0044's single fallback to an ordered list).
    No code and no migration; the tables come with P1-2, P1-3, P1-6, P1-12 and P0-6. #291 stays open
    for its last item: the explorer and the replay chain, after the P0-4 and P0-5 bake-offs, which
    need the lab and the pilot's inputs (#281, #282). Arc feature code may now start where nothing
    else blocks it.
155. **THE INTEGRATION GATEWAY AND OUTBOX (MFARM ARC P1-12, #298).** 2026-12-22. Migration 073 and
    `apps/api/src/integrations/`, built to ADR-0059. Each org gets connections with sealed
    credentials (a key of their own, never returned). GitHub and Linear webhooks are accepted at
    `/v1/integrations/hooks/<provider>/<connection>`, checked over the raw bytes (GitHub's published
    test vector is a test), and stored once per delivery id; every refusal stores nothing and tells
    the org why. The outbox is written in the caller's transaction and sent on a 2 s timer: failure
    categories, backoff, dead after about an hour, a rate per provider, and an `uncertain` row is
    looked up before it is written again, so a lost answer never posts twice. Metrics published at
    zero, three alerts tested with promtool, a runbook section. 26 tests; three injected faults
    (signature always accepted, no look-up before a retry, a reclaimed row not marked uncertain)
    each failed them. **Not built here:** no provider has a sender and nothing consumes the events;
    P1-4, P1-5 and P1-11 add those. No console page yet.
156. **AN AI RUN COUNTED DEVICES THE FLEET DOES NOT SHOW (D118).** 2026-12-22. Found running the
    full API suite for #298 on a local database that older test files had left a retired host in:
    four saved-AI-test tests failed with "Choose a region: … in ai-test, idle-…". `resolveRegion`
    and the readiness check read `devices` directly, so a retired host's quarantined devices and a
    forgotten phone still counted. On a one-region farm with a retired host, the console (which
    reads the Fleet) shows no picker, and the server refused every saved test and every
    run-on-upload. Both now use `ai/fleet.ts`, the device list's three rules. Never seen on
    `mfarm-cloud`, which has not retired a host. The same four tests pass on that local database
    now.
157. **THE ACTION POLICY AND APPROVALS (MFARM ARC P1-3, #301).** 2026-12-22. Migration 074 adds
    `approvals`, with a deadline and a safe default. `ai/policy.ts` classifies every action into the
    ADR-0060 classes; the model's required `risk` can raise a class, never lower it, and an
    ambiguous action takes the screen's class. `ai/guard.ts` runs the outcomes: allow, deny with
    words, or ask and wait while reading the screen every minute. `runAgent({ guard })` puts every
    action through it: the model's, `fill_form`'s, a replayed route's, and the permission rule's
    taps. It fails closed. `/v1/approvals` is the queue, and only a signed-in person decides. Every
    screen sent to a model now says its text is data. **Not wired:** no run passes a guard until
    the mission runner (P1-2, #300). Eight injected bugs were each caught by a test.
158. **THE MISSION ENGINE, ON A BUILD SMOKE TEST (MFARM ARC P1-2, #300).** 2026-12-22. Migration
    075 adds `missions`, `mission_stages`, `mission_events` and `ai_runs.mission_id`; the trigger
    CHECK gains `mission` (rewritten from the live constraint). `missions/engine.ts` claims due
    stages with SKIP LOCKED under a lease, settles result and state in one transaction fenced by the
    attempt, and retries by category. `missions/smoke.ts` runs the eight stages with rules only.
    `/v1/missions` starts, lists, reads and cancels one; `/events` is SSE with the backlog first.
    **The runner now guards a mission's runs (ADR-0060), so P1-3's guard has its first caller.**
    Ticket missions are refused until P0-7 (#296); the console page is not built. In tests the
    mission's runs install their build, so `ai-runs.test.ts` plays the worker. Nine injected bugs
    were caught.

159. **MISSIONS AND APPROVALS IN THE CONSOLE (MFARM ARC, #300 AND #301).** 2026-12-22. Two AI
    lenses. **Missions** starts a build smoke test (an Android build from the library, and a staging
    tick that only widens what may ask), lists missions, and opens one at `#/ai/missions?m=<id>`: the
    eight stages in order with state, who decided, reason, attempt and failure category, the plan's
    picks and links to the queued runs. It follows the mission's SSE stream and re-reads the rows on
    every event, never patching them from it; the poll is the fallback. Cancel is offered only
    while it runs. **Approvals** lists what waits (Approve once, Approve for this run, Reject) and the
    last decided. A request past its deadline offers no button, because the run has already taken
    the safe default. Its tab counts what waits on every AI page, polled there. Two injected bugs
    were caught; a third (Reject sending a scope) was equivalent, since the scope is undefined.

160. **MISSIONS ARE MEASURED (MFARM ARC P1-10, #308).** 2026-12-22. The engine counts each settlement
    once, after it commits: missions by kind and outcome with their durations, stages by outcome,
    stage failures by category (retried or given up), and each finished mission's model cost at the
    PROVIDER's price (`providerPriceUsd`, ADR-0061 §6; the AI line's price is three times that).
    `GET /v1/missions/:id` and the mission page show the cost, and say which price it is. The scrape
    samples what is running and what is late: a due stage nobody took (the claim's own predicate),
    the oldest running mission, and the AI queue. Four alerts are promtool-tested both ways:
    MfarmMissionLoopStalled, MfarmMissionRunningLong, MfarmMissionStagesFailing (the farm's
    categories only; a crash or a failed assertion is a finding) and MfarmAiQueueNotDraining (queued
    with NOTHING running, because a mission queues all its runs at once and a long moving queue is
    normal). Integration latency and failures by category were already measured (P1-12). The
    dashboard gains a row. **26 of the 35 existing alerts had no runbook entry**: RUNBOOK now has "Alerts
    and what to do" for all 36, and `deploy/alerts-runbook.test.mjs` fails when a rule has no entry or
    an entry outlives its rule. Seven injected bugs were caught: four in the engine, two in the alert
    rules and one removed runbook entry. Device time is not yet in the cost.

161. **THE PHONE-STREAM HANG NAMES ITS HOLDER (#374).** 2026-12-22. Once in CI, `phone-stream.test.ts`
    passed its last test and its process never exited, and a Release was lost. Not reproduced: 15
    local runs exit in about 14 s. The suite that last ran (adaptation on, the consent wait stretched)
    now awaits the viewer's close and waits for every ICE socket to go, as the first live suite
    already did. An unref'd watchdog prints what holds the process if it is alive ten seconds after
    the file's last test. Injected, an agent peer that never closes its connection fails the suite in
    seven seconds, the watchdog names its three UDP sockets, and the process then outlives its tests
    indefinitely, which is #374's symptom exactly. werift's own `close()` stops consent and closes
    every socket, so the cause is still unknown; the next occurrence will say what it is.
162. **THE FARM RUNS NO PROMETHEUS (D119).** 2026-12-22. After #380 was deployed, the farm's Prometheus was
    asked for the new mission series, and there is none. `mfarm-cp` has never had a Prometheus,
    Alertmanager or Grafana container or volume since the rebuild, so no rule in `alerts.yml` has ever
    fired there, and STATUS's Observability row read Working. Recorded as open and the row corrected;
    starting the stack is the owner's (an Alertmanager receiver, memory on the control plane). The
    command is in D119.

163. **A LAPTOP'S TUNNEL IS NOT THE FARM'S (D84, FIXED).** 2026-12-22. A worker's principal now says
    whether its host is the farm's or one an org enrolled (`hosts.org_id`), and the tunnel registry
    keeps it. `mfarm_tunnel_hosts_connected` counts the farm's tunnels only, so `verify-live.sh` reads
    the same line and a stopped device host reads as stopped with a laptop connected. Laptops are
    `mfarm_tunnel_enrolled_hosts_connected`. `MfarmLiveViewHasNoAgent` now reads
    `mfarm_fleet_hosts_ready_without_tunnel`, per host, so it also catches one of two hosts losing its
    tunnel. It had no promtool case; it has two now, and the old rule fails them. Nothing fires until
    D119 is done.

164. **D80 AND D81 REPRODUCED ON THE FARM; A PERSON HAS THEIR OWN RATE LIMIT (ADR-0062).** 2026-12-23.
    The device host was started for it and driven in Chrome, about 95 minutes in two runs.
    - **D80 was already fixed**, by #339 on 2026-12-05. Try again dialled with the session token in
      memory, which the poll stops refreshing while a tab is hidden; the fresh token the same press
      fetched was never used. On the farm, a press after two hidden minutes sent one token, minted at
      the press, and streamed. The worker refuses a stale token as `expired`: "Session token
      rejected.", October's words. A new console test fails without #339's check.
    - **D81 was the rate limiter.** A signed-in person shared the org's 120 a minute with every API
      key, one console tab asks for 48, and October's curl was polling with the org's key. With a
      second same-org client at 20 a second, a reset finished at 06:20:54 and the Fleet row said
      "Resetting", with no Start, until 06:21:07. ADR-0062 gives a person their own bucket
      (`person:<org>:<user>`, `RATE_LIMIT_PERSON_MAX`, default 600 or the org's limit if higher).
    - **Found with it:** D120, the console called a refusal "Lost the connection to the farm"; D121,
      one refused request ended the bring-up screen for good, all steps ticked over a streaming device.
      A poll turn now draws what did arrive when one of its requests was refused.
    - **Measuring trap:** my first sampler polled 120 a minute itself and spent the budget it was
      measuring. Two `console-screens` runs from 2026-12-05 had hung for 17 days; a filtered run of
      that file needs `--test-force-exit`.

165. **ADR-0062 DEPLOYED AND WATCHED ON THE FARM.** 2026-12-23. #384 merged as `c1504b1`, deployed to
    `mfarm-cp` by hand, and the device host started for twelve minutes to check it.
    - **D81:** a signed-in console reads `x-ratelimit-limit: 600`, an org API key `120`. A temporary
      `automation` key (labelled as such, revoked after, now 401) held the org's bucket spent at 20 a
      second; a released device finished its reset at 13:35:06.044 and its Fleet row said Available
      at 13:35:06.288, with none of the console's requests refused. The same load left it 13 s stale
      in the morning.
    - **D120 and D121:** with the console's own bucket spent during a bring-up, the toast said "The
      farm is limiting this console" and counted down to the reset; the bring-up asked every 1.5 s
      for 37 s and opened the cockpit 1.2 s after the minute reset, streaming at 49.5 fps.
    - **Trap:** the cockpit's "ReleaseR" only opens a confirm; the release is "Release & reset".
      And navigating to `/#/fleet` from `/` is a hash change, so the old console.js kept running
      until a real reload: check the build badge after a deploy.
166. **D119'S STACK STARTED ON THE FARM; A SWITCHED-OFF FARM NO LONGER PAGES (D122, ADR-0063).**
    2026-12-23.
    - **Started** on `mfarm-cp` with `docker compose -f deploy/docker-compose.prod.yml -f
      deploy/docker-compose.obs.yml --env-file deploy/.env up -d --no-deps prometheus alertmanager
      grafana`. `--no-deps` leaves the API and the database alone. Both targets are up, with 938 API
      series, and 36 rules are healthy. The secrets' ownership was already right. It uses about
      0.5 GB of the e2-medium's 4 GB, on loopback only.
    - **D119 stays open:** `deploy/secrets/slack_webhook_url` is empty, so nothing is delivered.
      The webhook is the owner's.
    - **D122:** five alerts went pending in the first minute, with the lab switched off. Four were
      the farm being off. A `DOWN` host (console Stop, idle auto-stop) kept its ageing heartbeat,
      and its devices counted as quarantined and unusable: two critical pages an hour, every night.
      ADR-0063 takes a `DOWN` host and its devices out of the alerting gauges, into
      `mfarm_devices_on_stopped_hosts`. The fifth, MfarmDeployerNotRunning, is true: the
      auto-deployer was never installed on `mfarm-cloud`, so every deploy since the rebuild has been
      by hand.
    - **Habit to change:** stop the lab from the console, not with `gcloud compute instances stop`.
      The control plane is not told about the second, so the host reads as dead and pages.
167. **D122 WATCHED ON THE FARM; GRAFANA SERVES.** 2026-12-23. #386 deployed as `093cd10`.
    - The lab came up at 15:41:30 and the idle auto-stop switched it off at 16:42. Since then
      Prometheus reads the host as DOWN, with 2 devices on `mfarm_devices_on_stopped_hosts` and
      none in `mfarm_devices_total`. For 2 h 8 min no host or device alert went even pending. Only
      MfarmDeployerNotRunning fires, and it is true. The control was earlier that day, 15:30 to
      15:41: the `gcloud`-stopped lab had all four firing.
    - Grafana has the "MFARM — farm health" dashboard provisioned and its Prometheus datasource
      healthy. The admin user is the default one. The stack added about 130 MB on `mfarm-cp`, which
      still has 2.9 GB available.
168. **THE AUTO-DEPLOYER IS INSTALLED ON `mfarm-cloud`, AND CANNOT YET DEPLOY.** 2026-12-23.
    - Installed with `./deploy/install-autodeploy-service.sh --enable` on `mfarm-cp`. Its guards
      passed: no `/dev/kvm`, `deploy/.state/api_key` present. It made the root-owned
      `deploy/.state/autodeploy` the deploy user's. The timer ticks every 5 minutes;
      MfarmDeployerNotRunning cleared.
    - **First tick: `want=563d1ff running=093cd10 released=denied verdict=denied`.** `mfarm-api` on
      ghcr.io is private and the box has never had a `docker login` (D95). Every deploy on this farm,
      #384 and #386 included, was BUILT ON THE BOX by `mfarm-deploy.sh`'s fallback, not pulled. The
      note saying so was below the `tail` of every deploy command. It needs the package made public
      (the repo already is, and the image holds only `apps/api` and `packages/protocol`), or a
      `read:packages` token logged in on the box. Either is the owner's. Until then,
      MfarmFarmBehindMain warns half an hour after a merge.
    - The `denied` message now says "no working login (never set up, expired or revoked)" rather
      than "expired". Its comment no longer claims the unit shows FAILED (D85).
169. **`mfarm-api` IS PUBLIC; THE CONTROL PLANE READS IT WITH NO LOGIN.** 2026-12-23.
    - The owner made the ghcr package public. The registry first gave an anonymous pull token at
      22:22:50 UTC (a control image got one throughout, so the check was sound). From this Mac, main's
      `d2f3821` manifest answers 200 with no credential, and the package lists 318 tags.
    - On `mfarm-cp`, which has no `~/.docker/config.json`, `docker manifest inspect` for `d2f3821`
      now succeeds. The deployer's 22:25:02 tick read `released=yes verdict=current`; every tick
      before it read `released=denied`.
    - The farm still ran the image built on the box at 19:58. `docker pull` always asks the registry,
      so the next deploy replaces it with CI's. This PR's merge is that test: the timer should deploy
      it by itself and say "pulled from the registry".
    - RUNBOOK, `deploy/README.md`, STATUS and the two scripts' messages now say the package is
      public, and that `denied` on this farm first means it went private again. D85 stays open: a
      refused registry is still silent while the farm is on main.
170. **THE CONTROL PLANE DEPLOYED A MERGE BY ITSELF, FROM CI'S IMAGE.** 2026-12-23. The test #389 set.
    - #389 merged as `a07f5e0`. Release finished at 22:40:51 UTC. The 22:40:31 tick had read
      `released=no verdict=waiting`. At 22:45:42 the next tick read `released=yes verdict=deploy`,
      fast-forwarded the checkout, and ran `mfarm-deploy.sh`, which said **"pulled from the
      registry"**. It logged "deployed and healthy: a07f5e0" at 22:46:20, and the 22:51:42 tick read
      `verdict=current`.
    - The running image's digest, `sha256:aeaa97bc…`, is the one ghcr.io serves anonymously for
      `a07f5e0`. `/v1/version` reports `builtAt` 22:39:55, which is Release's build. This is the first
      deploy on `mfarm-cloud` of an image CI built; every earlier one was built on the box (D95).
    - Trap: `docker images` dates that image 15:38:20, hours before the commit existed. A docs-only
      commit reuses every cached layer, and the image's creation time comes from the cache. Prove
      the image with the digest, or with `builtAt`, not with its creation time.
171. **AN AUDIT OF WHAT IS OPEN; EACH OWNER STEP HAS AN ISSUE.** 2026-12-24. Read from `gh`, `gcloud`
    and npm; nothing on either machine.
    - Four steps that only the owner can take lived only in STATUS §4. Each now has an issue:
      #391, the Slack webhook (D119's open half); #392, `@mfarm/cli` 0.2.0 (npm still serves 0.1.0);
      #393, no snapshot of `mfarm-cp`, and its backups in a bucket inside the same project (the shape
      that lost the first farm); #394, the trial's end, around 2027-03-04, with no date recorded.
    - #320 is closed. Its body still described the old project's closed billing, and Arc's Phase 0
      tasks read as blocked by it after the farm was serving. The body now says what was done and
      where the rest went.
    - STATUS §4: rows 5, 7 and 14 were about machines in the closed project and are struck. Row 13
      (D84) was fixed by #383 and is struck. Row 12 is restated for the rebuilt host: the live view
      and the hub contract were run there, video and an app install were not.
    - Corrections to carry: the CPU quota is **16**, not 12, so a second 8-vCPU device host (18)
      still does not fit. `gcloud compute snapshots list` is empty, and no disk has a snapshot
      schedule.
172. **AI EXPLORE IS PLANNED, AND ITS DECISION IS ADR-0064.** 2026-12-24.
    - pierridotite/mobile-agent-testers (MIT) and explore-compile-replay (Apache-2.0) were evaluated.
      Their ideas are taken and their code is not, because their agents get raw `adb` (ADR-0057 §A2).
      The plan is `docs/AI_EXPLORATION_PLAN.md` (#422). Its tracker is #396, with tasks #398–#421 and
      the label `explore`. Which model explores is the owner's open call, #397.
    - The owner decided: a product-line capability first (C14), joining Arc in Phase 5 (it carries
      P2-2, #311); our own benchmark app; no device profiles on physical phones yet. The owner also
      said: build, verify, merge and continue until a real blocker; they verify at the end.
    - ADR-0064 settles it:
      - explore is a mode of an AI run, with no verdict;
      - `report_issue` is anchored to its step;
      - evidence is graded by code;
      - every run's steps carry no-model signals, and 12 turns of nothing new stop a run as `looped`;
      - a device profile is the worker's, only on devices whose reset restores settings, read back
        on apply and after reset.
    - The benchmark app is Java against the Android framework, built by a script, not Kotlin. This
      Mac and CI have no Kotlin compiler and no Gradle.
173. **EVERY AI STEP SAYS WHAT ITS SCREEN SHOWED, WITH NO MODEL (E1.1–E1.3).** 2026-12-24.
    - `apps/api/src/ai/signals.ts`, migration 076 (`ai_steps.signals`). Each step records:
      - the screen's signature and whether its content is new to the run;
      - the a11y check: unnamed controls, and targets under 48 dp / 44 pt;
      - a crash, ANR or freeze.
      The loop rule warns after 6 turns of nothing new and stops the run as `looped` at 12. The
      console shows chips on each step line and the detail under the chosen step.
    - **The farm corrected the design.** The benchmark app (E0.3) crashed on purpose on `mfarm-cloud`:
      - There was no crash dialog, and `queryAppState` read the app as running. Android restarted
        it on its first screen within a second.
      - Only logcat saw the crash. A run now reads it every step through the hub (Appium's `logcat`
        log type, no shell). It keeps the exception's class and the app's first frame, never the
        message.
      - The planted 8 s freeze never became an ANR either, because UiAutomator2 waits for idle. The
        next screen read took 8087 ms, so a read over 5 s is the `frozen` signal.
      - ADR-0064 §4 is amended with both.
    - The a11y check was run on the farm's own Pantry screen at 480 dpi. It flagged the unnamed
      settings icon and the 24×24 dp delete button, and found nothing on Welcome.
    - Not yet seen: the loop rule and the signals inside a real model run. That needs a model key
      (#397).
174. **PANTRY, THE PLANTED-BUG BENCHMARK (E0.3).** 2026-12-24.
    - `bench/android`: a small Java app with 13 deliberate bugs, its answer key `BUGS.json`, and
      `deploy/bench-score.mjs` to score an explore run's findings against it (recall, misses, findings
      nothing planted).
    - It is built by `build.sh` with the SDK alone (`aapt2`, `javac`, `d8`, `apksigner`); this Mac and
      CI have no Gradle or Kotlin. CI builds it on every push (`bench-apk`).
    - Uploaded and run on `mfarm-cloud`:
      - B01 (crash) seen, but only in logcat;
      - B02 was a freeze, not an ANR, and the key now says so;
      - B03 and B04 caught by E1's a11y check on the real screen;
      - B13 ("1 items") shown as planted.
    - The baseline run, today's engine scored on Pantry, needs a model key (#397).
175. **A SESSION CAN SET THE PHONE UP AS A PERSONA, AND THE RESET HAS TO PROVE IT UNDONE (E2.1).** 2026-12-24.
    - `mfarm:deviceSettings` `{ fontScale, theme, highContrast, locale, screen }`, migration 077.
      It is called that, not `mfarm:profile`, because "profile" already means a device class.
      ADR-0064 §5 is amended to say so.
    - The hub refuses before taking a device when:
      - a setting is unknown or out of range;
      - a language is asked for with no `mfarm:appId` (the language is the app's);
      - the platform is iOS.
    - Only devices that declare `device-settings` are allocated. Cuttlefish declares it only in
      powerwash mode; snapshot mode is not measured yet.
    - The worker gets one `settings` app action after the install and before Appium's session. It
      applies each setting with adb and reads every one back
      (`workers/agent/src/device-settings.ts`). A setting that did not take fails the session in the
      worker's words.
    - After every reset of such a device the worker reads the settings back:
      - a survivor gets one more reset;
      - a survivor of that is reported as `leaked`, and the control plane quarantines the device
        (host-, fence- and CLEANING-guarded);
      - recovery is held to the same read-back.
    - The session page and the share link say "Set up as: …", from one function
      (`describeDeviceSettings`).
    - Tests:
      - a simulated phone answers like the farm's;
      - the agent tests drive the real API: a leak that survives quarantines the device with its
        reason, and another host's device cannot be touched;
      - a planted leak (the read-back skipped) fails them.
    - The farm check (a 200%-font Arabic session, then an ordinary one on the same device) runs after
      deploy, with the worker on the lab redeployed (`deploy/worker-deploy.sh`).
176. **PERSONAS: THE LIBRARY'S TEN AND AN ORG'S OWN (E2.2).** 2026-12-24.
    - `apps/api/src/ai/personas.ts` holds ten built-in personas, mobile-agent-testers' Android ones
      (MIT, credited in the new `NOTICE`). Each one's `settings` are `mfarm:deviceSettings` and pass
      the hub's own parser. Two changes from MAT:
      - Kenji's flaky network is dropped, because `svc` gives only on and off;
      - Felipe's colour filter stays on the persona, for the run to apply to screenshots (E2.3).
    - An org's own personas: migration 078 (`ai_personas`, RLS), archived and never deleted, because
      findings will name who found them. A live name is unique, case aside.
    - API: `GET/POST /v1/ai/personas`, `PATCH /:id`, `POST /:id/archive|restore`. A built-in is
      refused an edit by name.
    - Console: AI → Personas lists the library and the org's own, each with its phone in the
      server's words. Creating one is API-only until the exploration screen (E2.5).
177. **E2.1 ON THE FARM, AND THE DEFECT IT FOUND (D123).** 2026-12-24.
    - The lab's worker was redeployed to `02e10b9` with `deploy/worker-deploy.sh`, and both devices
      declared `device-settings`. The control plane auto-deployed `02e10b9` (migration 077). The lab
      had idle-stopped and was started with `gcloud`.
    - A Pantry session with `{fontScale: 2, theme: dark, locale: ar-EG}` opened in 25 s; the worker
      logged that the settings were applied and read back. The session page said "font 200%, dark
      theme, app language ar-EG". After release the device was READY in 55 s. adb on it then read
      font 1.0, night mode no, contrast null and no size override, and the worker had reported no
      leak.
    - **D123.** The app opened in English: its language read `[]` afterwards, while font and dark
      mode had held. Appium's default `noReset: false` clears the app's data as the session starts,
      and that clears the per-app language. The same session with `appium:noReset: true` opened in
      Arabic. Fix: the hub sends `noReset: true` when the settings name a language, and refuses a
      language together with a reset.
    - The fixed path still has to be watched once on the farm after this deploys (open the same
      persona session with no `noReset` of the caller's: it must read Arabic).
178. **E2.3: AN AI RUN CAN EXPLORE.** 2026-12-24. #406.
    - `POST /v1/ai/runs {mode: "explore", persona, brief, appId}`. The persona is resolved when the
      run is queued (`builtin:<key>` or an org's live one) and kept on the run as a snapshot, so
      editing or archiving it never rewrites a past run. Migration 079 adds `mode`, `brief`,
      `persona`, `score` and the status `explored`; the status CHECK was rewritten from the live one.
    - `ai/explore.ts` holds the briefs, the two tools and the persona's system prompt. The agent
      swaps `finish` for `report_issue` and `end_exploration`. A finding is recorded as its own step
      on the screen the model decided on, even when a tap earlier in the same turn changed it. The
      same title twice, or a finding with nothing seen, is refused in words.
    - The turn budget (30, 60 for a map), the loop rule and three idle turns end an exploration
      `explored` with the reason. A turn that reported something does not count toward the loop
      rule. No replay and no Pro plan for an exploration.
    - The runner sends the persona's settings as `mfarm:deviceSettings` (E2.1) and runs the agent
      under the action policy (`runGuard`, environment `unknown`). It posts no session result. A
      colour-blind persona's screenshots are passed through Machado's matrix before the model sees
      them (`filterColours`); the step keeps the real image.
    - Tests: `ai-explore.test.ts` (10, the loop-rule exemption mutation-checked), three in
      `ai-runs.test.ts` (refusals; Layla end to end with her settings action, the policy class on her
      tap and no session result; the map budget and the person's own words), and a console test
      (the `explored · 4/10` pill, its filter, "Reported (major): …").
    - Local trap: a killed `ai-runs.test.ts` leaves its `ai-a`/`ai-b` orgs behind, and the next run's
      `before()` fails on the unique slug, so every test in the file reads as cancelled, with no
      error printed. Delete the fixture orgs and run it again.
    - Not watched on the farm: that needs a model (#397).
    - **D123's fix watched on the farm** the same day (`abf6651`, the lab started for it): the persona
      session with no `noReset` from the caller opened in 18 s with Pantry in Arabic ("المؤن", "ابدأ")
      and "font 200%, dark theme, app language ar-EG" on the session. The device was READY 60 s after
      release, not quarantined. That closes entry 177's last open step.
179. **E2.4: FINDINGS, GRADED BY CODE, GROUPED ACROSS PERSONAS.** 2026-12-24. #407.
    - Migration 080 `ai_findings`: one row per finding the loop accepted, written by the runner's sink
      in the same transaction as its step. Severity is the model's; `evidence` and its one-line
      `evidence_detail` are code's, graded in the agent at the moment of the report, from the screen
      the model decided on (`ai/findings.ts` `gradeFinding`).
    - **Stuck is not "same signature".** The first draft counted three actions on one screen
      signature. A signature ignores text, so typing into three fields of one form would have graded
      an unrelated finding there `stuck`. It now counts turns whose actions left the element list
      exactly as it was (the loop's existing "did not change the screen" test).
    - **Turkish broke word matching.** `"İ".toLowerCase()` is `i` + U+0307, a combining mark, and a
      letters-only match cut "İstanbul" to "stanbul". Title words now keep marks (`\p{M}`), which
      Hindi's vowel signs need too. A test planted it.
    - Groups are computed when read, not stored, so a new finding can never leave an old group stale.
      Same screen + a rare shared title word = one group; a rare word on different screens = "maybe
      the same", kept apart. `GET /v1/ai/findings?build=<id>` (or `run=`) returns findings evidence
      first and the groups led by their best-evidenced member; a run's page carries its `findings`.
    - Tests: `ai-findings.test.ts` (8), five planted bugs in `ai-explore.test.ts` (a logged NPE, three
      fruitless turns, an unlabelled icon, an untranslated button, no screenshot), and an API test with
      Layla and Ravi on one build (one group, both personas, evidence, RLS, the 400s).
180. **E2.5: THE EXPLORE TAB.** 2026-12-24. #408.
    - Console AI → Explore (`#/ai/explore`). Start with an Android build, any number of personas and
      a brief. One `POST /v1/ai/runs` per persona, one after another, so a refusal (budget, no
      device) stops the rest instead of queueing half an exploration. Then `?build=<id>`:
      - a matrix of every exploration of that build: persona and phone, brief, status, turns,
        findings and report;
      - the build's findings as groups across personas, with an evidence chip (crash in the log,
        stuck, measured, text on screen, screenshot only, no evidence), the AI's severity, who found
        it, and a link per member to `#/ai/<run>?step=<n>`, which opens the run on that step.
      Both refresh on the poll while a persona is moving.
    - An exploration's run page shows its persona's report instead of a verdict: the summary, the
      score, the phone, and its findings evidence first, each button choosing its step. Run again
      copies the exploration into the Explore form, never into a task.
    - Trap: `console-screens.test.ts`'s `aiState()` builds `state.ai` from scratch. A field the
      console adds to `state.ai` must be added there too, or a handler that touches it throws inside
      an unawaited promise and the test sees only that nothing happened.
    - Not watched: the Phase 2 farm check (four personas on the benchmark, recall, false findings,
      cost and minutes per persona, no leaked profile) needs a model (#397).
181. **E3.1: THE SCREEN MAP.** 2026-12-24. #409.
    - `ai/screen-map.ts` draws the map from the steps already recorded; no new store. A screen is a
      step's `signals.screen`, a move is a step's action followed by the next step's screen, and a
      tap is its `target`.
    - A finding is not a move: it is anchored to the screen the model decided on, which may be the
      one before that turn's tap. But the screen a run ENDED on is known only from its last step,
      often `end_exploration`, so that one counts as an arrival. The first draft dropped it, and a
      unit test caught the lost last move.
    - `GET /v1/ai/screen-map?build=<id>` covers the build's last 100 runs, task runs too (named
      "Task: …", masked). It returns screens, moves, lanes and, per persona, the screens others
      reached and they did not.
    - A person's merge is the only thing stored (migration 081, `ai_screen_merges`, per app package
      so it carries to the next build). A merge into a merged screen goes to its end, a cycle is
      refused, and what pointed at the alias is re-pointed (hence the UPDATE grant). Split deletes
      the row.
    - Console: the Explore build page gains a Screen map card. Each screen has its first screenshot
      with a dot per tap that worked, its visits and who, "via “…”", "Not reached by …", Pick two
      to Merge, Split on a merged card, and the lanes.
    - Process note: a background suite command chained `tsc && …; npm test`, so a failing typecheck
      still ran the suite, and its output went unread; #431 went to CI with two TS2304s. The
      typecheck now runs in the foreground before any suite.
182. **E3.2: WHAT A BUILD CHANGED, WITH NO MODEL.** 2026-12-24. #410.
    - `diffMaps(base, head)` compares two builds' maps. A screen's signature changes with its layout,
      so "changed" is defined by the way in: the same control on the same screen now leads to a
      screen the old build never showed. Any other screen only the new build reached is new. A screen
      only the old build reached is "not reached", which may mean gone or only not visited yet. The
      API says so when the new build has had fewer runs. A replaced screen counts as changed, not
      lost.
    - `aimWords(diff)` gives the words that aim an exploration: how to reach each changed or new
      screen, in the controls' own words, at most 8. It is null when nothing changed.
    - `GET /v1/ai/screen-map/diff?build=&base=` compares two builds of one app only; anything else
      is a 400. Console: the Screen map card gets a Compare with picker (this app's builds only),
      counts and lists, changed/new marks on the cards, and Explore what changed, which fills the
      Explore form's focus with `aim`.
183. **E3.3: A ROBOT MAPS THE APP, AND THE MODEL ONLY GETS WHAT STALLS IT.** 2026-12-24. #411.
    - `ai/crawl.ts` walks a build depth-first through the agent's `Device`. It fills each field
      once with a made-up value of its kind, taps each control once, goes Back when a screen is
      done, and relaunches the app when it is lost. Its steps are recorded like any run's, as
      `model: 'robot'`, never billed, so the screen map (E3.1) and the diff (E3.2) read them.
    - A control is skipped when the action policy (`classify` + `ruling`) would not allow it, and
      the summary names it. There is no word list of the crawler's own.
    - A form whose every control leaves the screen where it was is a stall. It goes to the model
      (`runAgent`, `STALL_TASK`, 6 steps, under the policy guard), at most `stall_calls` times
      (migration 082), with the calls counted apart (`crawl.modelCalls` on the run). The budget is
      asked only during a stall. A crash after a robot tap is a finding with `crash` evidence.
    - **Behaviour change:** without a model credential the API now starts the AI runner anyway
      (`main.ts`). It claims only crawls, and `POST /v1/ai/runs` queues only crawls
      (`stallCalls` > 0 is a 400 there). A farm with no key can map a build.
    - Console: Map with the crawler on the Screen map card. A crawl reads as "mapped", and its page
      is the crawler's map with its model calls.
184. **E3.4: PERSONAS GO WHERE NOBODY HAS, AND CODE COMPARES THEIR PHONES.** 2026-12-24. #412.
    - Steering: before an exploration, the runner reads the build's map. `unreachedPaths` gives the
      screens no persona has reached (the crawler's, a task's), each as the shortest way there in
      the controls' words, nearest first, at most 6. The system prompt lists them.
    - Checks: explorations and crawls keep each new screen's texts and boxes (`signals.layout`).
      After an exploration or crawl ends, `crossCheckBuild` (`ai/cross-store.ts`) compares each
      persona's screen with the same screen on a plain phone (the crawler's is the natural one),
      elements matched by unique id: untranslated, truncated at a large font, not mirrored under RTL.
      Each is a `measured` finding, kept as a `report_issue` step by rule on the original
      screenshot, once per run, screen and kind. `check` on the finding says which.
    - Limits, said in the plan row: an app without ids gets only the checks that need no partner,
      and a screen whose layout signature changes under the profile has no partner.
    - `mapOfBuild` moved to `ai/screen-map-store.ts`, so the runner can read it.
    - Ordering: the checks run BEFORE the run is marked ended, with the ending run counted in. Run
      after `finishRun`, a reader could see the run `explored` before code's findings were added
      (found by the E2.4 test, which saw them only sometimes).
    - E3.3 on the farm (c093ef7, deployed with migration 082, no model key): a robot-only crawl of
      the benchmark build took 40 s: 6 screens, 12 robot steps, cost 0, no model call, one control
      left alone as destructive. The screen map drew all 6 screens in the Crawler's lane. The no-key
      runner start is verified there too: nothing else could have claimed the run.
185. **E4.6: A ROUTE AS A FILE A TEAM OWNS: AN ECR TRACE AND A MAESTRO FLOW.** 2026-12-24. #418.
    - `GET /v1/ai/runs/:id/script?lang=ecr|maestro` (`ai/ecr.ts`). The trace is `ecr.trace/0` for
      ECR's `mobile-maestro` adapter. The flow is compiled the way ECR's compiler does; on ECR's own
      example trace our body is theirs line for line.
    - Typed values by name only: a secret is its own parameter, anything else `TYPED_<step>`. The
      value never leaves the run.
    - A trace starts by launching the app the session installed, so a run on no app is a 400. What
      Maestro has no command for (the app switcher) is left out and said.
    - Validated against ECR's own JSON schemas, vendored unchanged in `test/fixtures/ecr` (Apache-2.0,
      NOTICE, `LICENSES/Apache-2.0.txt`). `ajv` is now a declared dev dependency of the API.
    - Console: Export ECR trace / Export Maestro flow under More, for runs on an app.
186. **E4.4: WHY A SAVED ROUTE STOPPED.** 2026-12-24. #416.
    - A replay that hands over to the model records a `replay_stopped` step (`ai/replay-stop.ts`),
      billed nothing. The reason, most fundamental first: a crash or ANR dialog, the app not running,
      another app in front, the element there under another name (same id, or same place), the
      keyboard up, else missing / failed / refused / the `expect` absent. The model is told the same.
    - The data is what the hub already had: every page-source node's `package`, `queryAppState`, the
      system dialogs' resource ids, and Appium's `is_keyboard_shown` (new on the runner's device).
    - A share link shows the kind and the step only: never the old and new names, never the package.
    - Farm check still owed: a reworded button on the benchmark (needs a model to take over, #397).
187. **E4.1: A BUG KEPT AS A TEST — `bug`, THEN `fixed`, THEN A GUARD.** 2026-12-24. #413. Migration 083.
    - Routes carry checks (`ai/checks.ts`): `visible` / `not_visible`, `observed: 'failed'` for a known
      bug. Verdicts passed / failed (a guard broke) / bug / fixed; a fixed run writes the next version
      with the check as a guard. A repair never drops or weakens a check.
    - `POST /v1/ai/findings/:id/test`: the exploration's steps up to the finding, its quoted or
      measured text as the known bug, the persona's phone (`ai_tests.device_settings`).
    - A test with a route now runs on a farm with NO model configured (queue, runner claim, console Run).
      A stale route there ends `model_error` saying nothing could take over.
    - `bug` reports the session result as `skipped`, not failed: a kept bug must not turn every build red.
    - A `not_visible` check is watched for the whole expect window: a loading screen never reads `fixed`.
    - Farm check owed: a planted bug ends `bug`, the fixed build `fixed` — needs a persona finding,
      so a model (#397). The no-model path can be checked on the farm once a route exists.
188. **E4.5: AN EXPLORATION STARTS SET UP.** 2026-12-24. #417. Migration 084.
    - `setup` on an explore run (`ai/setup.ts`): permissions, files (≤256 KB, bytes dropped once
      pushed), a saved sign-in test replayed with NO model, a deep link — in that order, each a
      `setup` step by rule, with no shell (driver commands only).
    - The persona's steps are numbered after the setup's, and its context holds none of it.
    - The first part that fails ends the run `setup_failed` on that screen, before any model call.
    - On the farm (1761144, a lab Cuttlefish, plain WebDriver session through the hub): `push_file`
      round-trips (pulled back intact); `mobile: deepLink` reaches `am start` (an unhandled URL is an
      error, so a setup stops on it); E4.4's `is_keyboard_shown` answers `false`. `changePermissions`
      answers success EVEN for a permission the app never declared — Appium's silence proves nothing.
    - Farm check owed: the benchmark explored from behind its sign-in (needs a model for the persona, #397).
189. **E4.3: TWO BUILDS, THE SAME PERSONAS, ONE TABLE.** 2026-12-24. #415. No migration.
    - `GET /v1/ai/compare?build=&base=` (`ai/compare.ts`): each persona's newest exploration per
      build — score and its move, findings, screens — and each problem new / gone / on both.
    - Grouping across builds adds one rule to `groupFindings`: code's own check, by the same persona,
      is one problem on both builds (the change may have renamed the screen).
    - Console: the screen map's "compare with" now also shows a Compared-with card.
    - Farm check owed: the benchmark with and without its fixes, explored by personas (needs a model, #397).
190. **E4.2: DOES IT HAPPEN ON THESE PHONES?** 2026-12-24. #414. Migration 085.
    - A reproduce brief offers `record_try` (`ai/reproduce.ts`); each try is a step with its screenshot.
    - The answer is code's: yes on the try that saw it, no only after the report + 3 variations, else
      unclear; kept on `ai_runs.reproduced` / `reproduced_step`. The report is quoted as data.
    - Console: a "Does it happen?" card on the build, one table per report.
    - Farm check owed: a benchmark bug reproduced on the personas it should, not the others (model, #397).
191. **E5.1: AN EXPLORATION EVERY NIGHT.** 2026-12-24. #419 (carries Arc P2-2, #311). Migration 086.
    - `explore` is a mission kind (`missions/explore.ts`, dispatched by `missions/kinds.ts`): eight stages
      around one exploration per persona; its `passed` means they all ran, never that the app is good.
    - `explore_schedules` + `missions/schedule.ts`: once a day at an hour (UTC), the newest build, one
      UPDATE claims the night; the same build twice is skipped and `last_note` says so.
    - The schedule loop runs only when `scheduleIntervalMs` is given (`main.ts`: 60 s), so a test server
      never starts another file's schedule.
    - Farm check owed: a nightly exploration that ran by itself (needs a model, #397).
192. **E5.1 ON THE FARM, NO MODEL.** 2026-12-24, cc08f74 (migration 086) on mfarm-cp.
    - An explore mission for Layla and Ravi on the bench: intake, understand (skipped) and plan done.
      Prepare failed `environment` ("no model key"); retried 5 times, then the mission ended `error`
      with that reason, as a smoke mission does. No run was queued and no device was touched.
    - My RUNBOOK line had said `model_error`, without running it. Corrected.
    - A schedule saved after its hour read back with `lastStartedOn` = today (first night tomorrow),
      then deleted (204).
193. **#336: A COCKPIT SCREENSHOT IS KEPT WITH THE SESSION'S EVIDENCE.** 2026-12-24.
    - The console asks the worker to keep a capture someone took (`keep: true`). The M4 frame (a device
      without video shows a silent screenshot AS its screen) never asks, so it is never stored.
    - The worker sends the picture first, then uploads it as a `screenshot` artifact with
      `context.source = console` (`Agent.keepCapture`), and says `screenshot-kept` with the artifact id.
    - A kept capture leaves the tab list (no double count) and appears under Evidence, "taken in the
      console". One not kept says why. A worker older than this never answers; after 20 s the card
      says "this device's worker does not keep captures yet".
    - Needs a WORKER deploy (mfarm-lab, `deploy/worker-deploy.sh`) to work on the farm. Until then the
      console shows the 20 s "not kept" line, never a false "kept".
194. **THE BENCHMARK, SCORED ON THE FARM.** 2026-12-24. E0.3 (#400), the first half of E5.3 (#421). No migration.
    - `GET /v1/ai/bench?build=` scores a build of `dev.mfarm.bench`: recall, found / missed, each run's own,
      and findings matching nothing planted. Console: a Benchmark card on the Explore tab.
    - The key is a copy in `apps/api/src/ai/bench-key.json` (the image holds `apps/api` only).
      `test/ai-bench.test.ts` fails if it drifts from `bench/android/BUGS.json`, or if the scorer stops
      agreeing with `deploy/bench-score.mjs`. Change BUGS.json, then copy it over.
    - Words only, the screen unchecked: it can read higher than the CLI with screens, never lower.

195. **AN EXPLORATION'S FINDINGS BECOME BUG DRAFTS.** 2026-12-24. E5.2 (#420), part of P1-6 (#304). Migration 087.
    - `ai/drafts.ts`: as an exploration ends (after the cross-persona checks, before it reads as ended), its
      findings are grouped with the app's drafts. A repeat joins its draft and counts; a group with evidence
      becomes a draft and an `approvals` row of kind `bug` (`approvals.bug_draft_id`).
    - Compared against ONE finding per draft. "Rare" in `groupFindings` is relative to what is compared,
      so comparing every occurrence made a problem's own words common: its third repeat was drafted again.
      The E5.2 test caught it; `ai-drafts.test.ts` pins why.
    - A bug is approved once; a rejection needs a reason; the title is editable while pending; two weeks to
      decide (`MFARM_BUG_APPROVAL_HOURS`); found again after expiring, asked again. **Approving files
      nothing**: no tracker sender exists. Copy as Markdown in the console's Approvals card.
    - D124 (fixed in 087): a person who had decided an approval could never be deleted.
    - Owed: a farm check with real explorations (needs a model, #397); filing, Slack's buttons, video and
      the accessibility tree on a draft stay with #304.

196. **A PHONE CAN SIGN OUT AGAIN (D125).** 2026-12-24. #364's phone-width line. No migration.
    - Below 760 px the palette's button was hidden "because ⌘K opens it"; below 980 px the palette is the only
      Sign out. Now the button is a magnifier there. Test: `ui.test` D125.
    - How the pass was run, since Chrome's window stops near 600 px: the API on 127.0.0.1:3999 against the
      local database, a throwaway org and user (`src/bin/create-user.ts`), and a proxy on :4000 that relaxes
      `frame-ancestors` and serves a 390 × 844 frame. Local only; the farm's headers are unchanged.
    - Found nothing else: no route overflows sideways at 390, dialogs fit, Launch scrolls 8 px in its column.

197. **A NIGHTLY SAYS WHAT IT DRAFTED.** 2026-12-24. E5.1 × E5.2 (#419, #420). No migration.
    - An explore mission's verify stage counts the bug drafts its runs touched: new (written from one of its
      runs' findings), found again, and waiting for a person. In `summary.drafts`, and in the headline
      ("… 2 new bug drafts; 2 wait for a person in Approvals."). Nothing drafted adds nothing.

198. **A DRAFT CARRIES ITS EVIDENCE.** 2026-12-24. #304's evidence line, on E5.2's drafts. No migration.
    - `GET /v1/ai/bug-drafts/:id` → `kept`: the lead run's session, its newest recording and system log
      (artifact links), and the lead step's signals (crash, fault, frozen ms, the a11y check's own list,
      at most 8 of each kind). The Markdown gains a "Measured" section and says what is kept in MFARM.
    - Not the screen's whole accessibility tree: no step stores it. The check's list names what it found.
    - Console: the bug card reads each draft's detail once per queue load and links the recording and log.

199. **AN APPROVED BUG IS FILED IN LINEAR.** 2026-12-24. #304's filing line. No migration.
    - The farm's first outbox sender (`integrations/linear.ts`): one operation, `create_issue`. Its
      external id is the issue's URL. A personal key (`lin_api_…`) is sent bare, an OAuth token as a
      bearer. GraphQL refusals in a 200's body are read (`AUTHENTICATION` → auth, `RATELIMITED` → rate limit).
    - A Linear connection names its bug team: `PATCH /v1/integrations/:id {"bugs":{"teamId","labelIds"}}`
      (Linear only). Approve then enqueues in the deciding transaction (`decideApproval`'s `inTx`), the
      decision answers `filing: "queued" | "no_tracker"`, and the draft's `filed` has the link.
    - `MFARM_LINEAR_API_URL` is for tests and refused unless it is Linear or loopback.
    - Test: `ai-bug-filing.test.ts` against a fake Linear (filed once with the marker, a lost answer
      found rather than refiled, an auth refusal dead). Making `find` never find fails it.
    - Owed: the owner's Linear key and team (RUNBOOK "File approved bugs in Linear"); missions from Linear
      tickets stay P1-5 (#303, needs #283).

200. **SHADOW MODE IS MEASURED, WEEK BY WEEK.** 2026-12-24. MFarm Arc P2-1 (#310). Migration 088.
    - `missions/targets.ts`, `GET /v1/missions/targets?weeks=` (default 5: four complete weeks and this
      one). It reads the plan's §8 targets from what the farm keeps, with no model. Bug precision is
      approved over judged, by the week a draft was first seen, read from its latest approval. Replay
      stability counts a saved test (with a route, `replay` on) in a week it ran: its last 3 finished runs
      must pass, or meet their known bug, with no step whose `model` is not `replay`/`rule`. Mission
      p50/p90 is per kind; only `ticket` has a target. Model cost per mission is priced as the mission's
      own settlement is, and checked against `MFARM_MISSION_BUDGET_INR` (unset means "no budget agreed").
      `weeksOfResults` counts complete weeks in a row with anything measured.
    - 088 `bug_drafts.already_known` (null, nobody said; true, known; false, new). It is the one answer
      only a person has. `PATCH /v1/ai/bug-drafts/:id {"alreadyKnown"}` is a person only, at any time,
      even after the decision. Real value counts approved drafts in the first 30 days not marked known.
    - Console: a "Shadow mode targets" card on Missions (a row per target, a column per week). The
      Decided list gets "We already knew this" / "No, it was new" on an approved bug.
    - Tests: `missions-targets.test.ts` (11, two complete weeks seeded so the weekday cannot matter); a
      console test. Counting a run in which a model took a step as a clean replay fails the replay test.
    - Not built: the weekly Slack post (no Slack sender yet; P1-4 #302 and D119), and unattended days
      (P2-6, #315).

201. **THE WEEKLY REPORT GOES TO SLACK.** 2026-12-24. MFarm Arc P2-1 (#310). No migration.
    - The outbox's second sender, `integrations/slack.ts`, does one thing: `post_message`
      (`chat.postMessage`, bot token as a bearer). It carries Slack's message metadata
      `{event_type: "mfarm_message", event_payload: {key}}`. `find` reads `conversations.history` for
      the last 2 days, looking for that key. `ok: false` errors are mapped: auth errors, then
      `ratelimited`, then Slack's outage errors; anything else is a bad payload.
    - `missions/weekly.ts`: `weekDue(now, hour)` gives the complete week due, and `weeklyText` its
      words. `queueWeeklyReports(now)` runs on the schedule loop's tick. A Slack connection with
      `config.reportsChannel` (`PATCH /v1/integrations/:id {"reports":{"channel"}}`, Slack only, a channel
      id) and a token gets one row per week. The numbers are `missionTargets` as of `now`. Its weeks are
      now computed from the passed `now`, not the database's clock.
    - Test: `slack-weekly.test.ts` (6) against a fake Slack: posted once with the key, a lost answer
      found rather than reposted, and `invalid_auth` stopped. Making `find` never find fails it.
    - Owed: the owner's Slack app, token and channel (RUNBOOK "Post the weekly report in Slack"). This
      is not D119 (Alertmanager's webhook) and not the Slack buttons (P1-4, #302).

202. **A REGRESSION EVERY NIGHT.** 2026-12-24. MFarm Arc P1-8 (#306). Migration 089.
    - A new mission kind, `regression`. `missions_kind_check` is rewritten from the live constraint. It
      runs the smoke mission's eight stages with a wider plan: every live saved test of the app (`plan`
      `source: "regression"`). The words say regression. When the report stage ends, `announceMission`
      (`missions/announce.ts`) queues `missionText` for the org's Slack reports channel, keyed
      `mission:<id>`, so a report run twice posts once. A smoke test is not announced.
    - `regression_schedules` (one per app; RLS) and `startDueRegressions` on the schedule loop's
      tick, claimed in one UPDATE as 086's are. `only_new_builds` defaults to off. Routes are
      `/v1/ai/regression-schedules` (GET, PUT, DELETE; starting is a person or a `full` key), and
      `POST /v1/missions` takes `kind: "regression"`.
    - Console: Missions → "Test a build" picks Smoke test or Regression. A regression shows "Every
      night" (hour, Run every night, Pause, Stop, the last night's mission). The list and detail say
      regression.
    - Tests: `missions-regression.test.ts` (8) and a console test. Narrowing the plan back to the smoke
      floor fails it.
    - Not built: hub suites (P1-1, #299), and waking a stopped host for the night.

203. **A DIAGNOSED FAILURE BECOMES A DRAFT, WHEN A PERSON ASKS.** 2026-12-24. ADR-0065, Arc P1-6 (#304).
     Migration 090.
    - `POST /v1/ai/diagnoses/:id/draft` (a person only) → `draftFromDiagnosis` in `ai/drafts.ts`. It works only on
      an `app_bug` verdict (anything else is a 409 `not_app_bug`) and only for a session with a build
      (otherwise 409 `no_app`). The draft's `failure_key` is `ai-test:<id>`, else `test:<first failed
      name>`, else `session:<id>`. It joins the key's draft only while that draft's latest approval is
      pending; the same diagnosis twice is `already`.
    - 090: `bug_drafts.lead_diagnosis_id` and `failure_key`, evidence `test_failed` (the CHECK is
      rewritten from the live one), and `bug_draft_diagnoses` (RLS). Exploration grouping is unchanged:
      it compares only drafts that have findings.
    - Detail: `diagnosis` (test, failure, summary, evidence lines, fix, model, build, device), an AI
      run's steps, and the session's kept recording and log. The Markdown has "What failed", then "Why,
      in the diagnosis", labelled as a model's account. The console shows "Draft a bug" on an app-bug
      diagnosis. The bug card says "From a diagnosed failure".
    - Tests: `ai-diagnosis-drafts.test.ts` (7) and a console test. Letting a diagnosis join a decided
      draft fails it.
    - Real use needs a model (diagnosis is a model call, #397).

204. **THE BENCHMARK GATES THE EXPLORER'S PROMPT.** 2026-12-24. AI Explore E5.3, Arc P2-3 (#312, #421).
    - `ai/prompt-fingerprint.ts` hashes what the explorer is told: the task and explore system prompts
      (every brief, with placeholders for a persona), the tools and their schemas, the crawl prompt and
      a run's limits. The model and the environment are not in the hash. `bench/baseline.json` keeps
      that hash beside the last measured score.
    - CI: `bench-gate.test.ts` fails when the code's hash is not the recorded one.
      `npm run -s bench:fingerprint -w apps/api` records a deliberate change and marks the old score stale.
    - `GET /v1/ai/bench` now returns `promptFingerprint` and `model`.
    - `deploy/bench-gate.mjs bench.json [--record]` refuses a score in these cases: of another prompt,
      lower recall, more than 2 extra unmatched findings, a changed key, or nothing found. On PASS,
      `--record` rewrites the baseline. RUNBOOK "The benchmark gate".
    - The gate runs after a deploy, not before a merge, because the farm measures the prompt it runs.
      The first score waits on a model key (#397).

205. **ONE DEPLOY AND ONE MIGRATOR AT A TIME (D126).** 2026-12-24. No migration.
    - #454's merge was deployed twice in the same minute: once by me with `mfarm-deploy.sh`, once by
      the auto-deployer. Both migrators read 090 as unapplied. The auto-deployer's applied it and
      deployed 6e6c182, healthy. Mine failed on 090's column and stopped. My script piped the remote
      run through `tail`, so it printed `exit=0`.
    - `migrate.mjs` takes `pg_advisory_lock(hashtext('mfarm migrate'))` before reading
      `schema_migrations`. `mfarm-deploy.sh` takes `deploy/lib/deploy-lock.sh`'s lock, a `flock -n`
      retried each second (BusyBox's flock has no `-w`), up to 20 minutes.
    - Tests:
      - `migrate-lock.test.ts` runs the migrator while the lock is held; it fails without the lock.
      - `deploy-lock.test.mjs` runs the lock on Linux. It was run here in `node:22-alpine`, and a lock
        that never waits fails it.
    - The way to ship changes: after a merge, wait for `auto-deploy: deployed and healthy: <sha>` in
      `~/autodeploy.log` on `mfarm-cp` rather than deploying by hand (RUNBOOK, "Ship a change").

206. **A TEST ACCOUNT IS LEASED TO ONE RUN AT A TIME.** 2026-12-24. ADR-0066, Arc P1-7 (#305). Migration 091.
    - 091: `test_account_pools` (name, the secret names it supplies), `test_accounts` (label),
      `test_account_values` (sealed per account, own HKDF info), `test_account_leases` with a partial
      unique index on the account among unreleased leases. All under RLS.
    - `ai/accounts.ts`:
      - `leaseRunAccounts` runs before `POST /session` in `driveRun` (`takeAccounts`). It takes one
        account per pool, in pool-name order, least recently used first, with SKIP LOCKED, the index
        as the backstop, and a wait for a full pool.
      - `releaseRunAccounts` runs beside `revokeRunKeys`, and in `sweepInterrupted`.
      - `sweepAccountLeases` runs every minute on the runner's own timer.
      - `heldAccountValues` is called from `loadRunSecrets(…, runId)`.
    - Doors: `refuseUnknownSecrets` accepts a pool's names and refuses a pool with no usable account.
      `PUT /v1/ai/secrets/:name` refuses a name a pool supplies, and a pool refuses a store name.
    - Routes: `/v1/ai/account-pools` (GET, PUT, DELETE) and `/v1/ai/account-pools/:pool/accounts`
      (POST, PATCH, DELETE). Run detail has `testAccounts`. The stop reason is `no_account`.
    - Console: a Test accounts card under AI testing › Secrets; the pool's names are offered under the
      task box; the run page says which account it signed in as.
    - Tests: 3 in `ai-runs.test.ts` (routes, the door, and a real run that leases, waits, takes the
      other account, is swept, and races) and 3 console tests.
      - Leaving the release out fails the run test.
      - So does offering a held account, now that the held account is the one used least recently.
    - The accounts themselves are the owner's (#286): until then pools are tested with made-up values.

207. **EVERY MODEL CALL OF A RUN IS TRACED.** 2026-12-24. ADR-0067, Arc P0-6 (#295). Migration 092.
    - 092 adds:
      - `ai_steps.model_ms`: the call's own latency, from `call()` in `agent.ts`, on the step that
        carries the cost only;
      - `ai_runs.prompt_fingerprint`: `explorerFingerprint()`, now memoised, set in `driveRun` when a
        model is asked.
    - `GET /v1/ai/runs/:id/trace` lists calls, fallbacks (neither the run's model nor the strong model),
      totals and `timedCalls`. Run detail steps carry `modelMs`, and the run carries `promptFingerprint`.
    - Metrics: `mfarm_ai_model_calls_total{model,outcome}`, `mfarm_ai_model_call_seconds{model}` and
      `mfarm_ai_model_tokens_total{model,kind}`, counted in the runner's `record` beside the ledger
      row. A failure is counted when a run ends on `model_error`.
    - Console: `aiModelCallsLine` on the run page.
    - The test harness's scripted turn can say `servedAs`, which is how a fallback answering is played.
    - Tests: one in `ai-runs.test.ts` (the trace, the bill equal to the trace, a fallback, the
      series, 404s) and one console test. Dropping `model_ms` from the insert fails the run test.
    - Still open on #295:
      - Vertex AI (the owner's IAM grant);
      - on-screen redaction of codes, cards and personal data (ADR-0061 §8, waits on the pilot app,
        #281);
      - an input hash per call (§9).

208. **A CARD NUMBER THE APP SHOWS NEVER REACHES THE MODEL.** 2026-12-24. ADR-0061 §8, Arc P0-6 (#295).
     No migration.
    - `ai/pii.ts`: `maskCardNumbers` finds digit runs, grouped or not. Each must have a card network's
      prefix (Visa, Mastercard, Amex, Discover, RuPay, JCB, Diners, UnionPay, Maestro), its length,
      and a valid Luhn digit. It masks them to `•••• 4242`.
    - It runs inside `masked()` in `agent.ts` on every observation, secrets or not. A changed element
      is painted over in the screenshot, as a secret's is.
    - Order numbers, ids, phone numbers and a wrong check digit are left alone, so a task can still
      check them.
    - Tests:
      - `ai-pii.test.ts` (3): the networks' published test numbers, groupings and look-alikes;
      - a run in `ai-runs.test.ts`: the model sees `Visa •••• 4242` and a painted box. Removing the
        mask fails it.
    - Not covered:
      - one-time codes and personal data (#281);
      - a diagnosis's screenshot (see 209).

209. **A DIAGNOSIS'S TEXT IS MASKED TOO.** 2026-12-24. ADR-0061 §8. No migration.
    - `diagnose.ts` passes everything it renders through `maskCardNumbers`: the reported failures,
      the WebDriver commands, the logcat tail and an AI run's steps.
    - Its screenshot is sent as it was. A session keeps no element tree to say where a number is
      drawn, and withholding the image would blind most diagnoses to protect a few.
    - Test: a card number in the log reaches the model as `•••• 4242`; without the mask the test fails.

210. **A RELEASE BUILD KEEPS ITS SENSITIVE SCREENS FROM CAPTURE.** 2026-12-25. ADR-0068, Arc P1-9 (#307).
     Migration 093.
    - `secure_screens`: each app's sensitive screens, a deep link each, as configuration
      (`PUT /v1/ai/secure-screens/:package`, or AI settings → Release check).
    - `POST /v1/ai/release-checks { appId }` queues a `capture` run on that build. No model, no cost,
      and an automation key may start it.
    - `ai/capture-check.ts`: each screen is opened by its deep link and judged by rule.
      - It is refused if the device errors, or if every box where the element tree says text is drawn
        is one colour.
      - It is captured if any of those boxes has more than one colour.
      - It is not reached if the screen's words are missing.
      - Any capture fails the run. No picture is kept.
    - The benchmark app gained `pantry://card` (FLAG_SECURE) and `pantry://receipt` (no flag), for the
      hardware run.
    - Tests:
      - `ai-capture.test.ts` (4, pure);
      - a run in `ai-runs.test.ts` through the hub: one screen refused, one leaked, one landing on a
        sign-in wall, then a refused screenshot;
      - a console test that presses Save and Run.
    - Mutations caught: every pixel counted as one colour; an error counted as refused before the tree
      was checked.
    - Not yet watched on Cuttlefish: which way the farm's devices refuse (an error, or a blanked
      window). Starting the lab needs a signed-in operator (the API key cannot), so it waits for the
      owner.

211. **A VIBIUM CLIENT CAN DRIVE A FARM DEVICE — PROPOSED.** 2026-12-25. ADR-0069 (Proposed, not built).
    - R&D on VibiumDev's vibium / roadie / station. Vibium is BiDi browser automation with a CLI, an
      MCP server and clients. Roadie is a phone rig serving a small device dialect. Station is their
      hub, and its design mirrors ours.
    - Spike `spikes/vibium-bidi/bridge.ts` (local, not deployed) serves that dialect plus Vibium's
      proposed `roadie:tree.get` by calling `/wd/hub`. The real `vibium` 26.11.16 drove a lab
      Cuttlefish through it:
      - find by description, from our tree;
      - click on a ref;
      - type and Enter, as W3C key actions under UiAutomator2;
      - swipe, screenshot and record.
    - Found by the spike, and written into the ADR:
      - Vibium hangs up `session.new` at 60 s. A 77 s reset left a device held until the 10-minute
        reaper. Fixed in the spike: release on late arrival, queue 50 s. Verified on the farm.
      - Vibium echoes the connect key inside a command, so no parameter may be logged.
      - The two lab devices are different sizes (720×1348 and 1080×2340). Each is self-consistent.
    - Next: the owner accepts or changes ADR-0069, then build it on the API's upgrade chain. Agree
      `roadie:tree.get` with VibiumDev before calling it stable.

212. **AN ORG ADMIN CAN NO LONGER SET ANOTHER ORG'S PASSWORDS (D127).** 2026-12-25.
    - `POST /v1/account/members` was one upsert on `users` by email, so a password typed into Team → Add
      someone replaced the farm-wide password of whoever owned that address, in any org.
    - Now, in one transaction with the person's row locked:
      - a new address needs a password; an existing person is added without one and keeps their own;
      - a password for an existing person is a reset, allowed only when the caller's org is their only
        org, they are not a fleet operator, and an admin is not acting on an owner (409
        `password_not_yours` / 403 otherwise);
      - only an owner grants, changes or removes `owner`; the last owner cannot be demoted;
      - removing a member bumps the farm-wide credential epoch only when no other org is left;
      - with no org named, sign-in lands in the org the person last signed in to.
    - Console: the Add someone dialog says to empty the password for an existing account, and the toast
      reads `passwordSet` rather than `created`.
    - Audit of the same shape elsewhere: every definer function the app pool can execute takes `p_org`
      (or a host); API key and enrollment revokes are scoped by org; device forget checks visibility
      through RLS first. Nothing else found.
    - Tests: eight in `account.test.ts`; seven fail on the old route. A live attempt was not run.

213. **AN ARM-ONLY BUILD IS REFUSED BY NAME.** 2026-12-25. ADR-0070, D128, migration 094.
    - Measured on the lab: two probe APKs differing only in one native library. The arm64-only one
      installed (`primaryCpuAbi=arm64-v8a`) and crashed at `System.loadLibrary` with `EM_AARCH64 (183)
      instead of EM_X86_64 (62)`; the x86_64 one printed `native answer=42`. The image has
      `ro.dalvik.vm.native.bridge=0`. HANDOFF issue 34 is settled.
    - The worker reports `nativeAbis` (from `ro.product.cpu.abi`) and `abiBridge` beside `abis`
      (`workers/agent/src/abi.ts`); stored in `devices.native_abis`, `devices.abi_bridge`.
    - One preflight (`installAbiVerdict`) for the console/CLI install and the hub's `mfarm:appId`,
      which had none: `abi_not_executable` names the fix; a bridge is allowed with a warning.
    - The upload returns `abiCheck`; the CLI warns on stderr, the console toasts.
    - Not done: ARM translation on the image (rejected for now, ADR-0070 §4); the arm64 host is
      written down as the path, `/dev/kvm` on a GCP Arm shape unchecked.

214. **"YOUR SESSIONS" ARE THE ONES YOU OPENED (#355, D129).** 2026-12-25.
    - Decision on #355: yours means the signed-in person opened it. `GET /v1/sessions` now carries
      `holderId`, and `heldSessions()` / `heldSession()` keep only those. The sidebar card, the header,
      Fleet's Open cockpit, Apps' install target and the palette all read it.
    - A session an API key opened (CI, an AI run's own key) has no person and is nobody's here; it is
      listed on Fleet → Live, which shows every lease.
    - Owners and admins get other people's live sessions in a separate palette group, "Organisation
      (admin)", one entry per session naming its holder. The release dialog says "held by …, not you".
      A member is never offered one. The API still lets any member release any session in the org (a
      stuck CI run must be freeable); PR 3's audit log records a release of somebody else's session.
    - Tests: four console tests (three fail on the old console), two `holderId` assertions in `http.test`.
215. **THE FARM'S MODEL IS GEMINI ON VERTEX AI, WITH NO KEY.** 2026-12-25. ADR-0071, #295, #397. No migration.
    - `MFARM_AI_PROVIDER=vertex` (`ai/vertex.ts`): the VM's service-account token from the GCE
      metadata server, cached and renewed on a 401; the project from the metadata server unless
      `MFARM_AI_VERTEX_PROJECT` names one; `MFARM_AI_VERTEX_LOCATION` defaults to `global`.
    - Vertex's own `generateContent`, translated at the boundary: tools as `parametersJsonSchema`,
      a diagnosis as `responseJsonSchema`, the plan's effort as Gemini 3's thinking level. Thinking
      tokens are counted as output, cached input apart, so the ledger and the bill stay right.
    - 429/5xx retried inside the device's idle budget (Google's `RetryInfo` honoured); an output
      ceiling a refusal names is learnt (D54's rule); a refused thinking level dropped and
      remembered; `MALFORMED_FUNCTION_CALL` asked again twice; an input too large is the request's
      fault.
    - Default model `gemini-3.8-flash`; Gemini list prices in `pricing.ts` (the 2027 price, since the
      introductory one ends 2026-12-31). `docker-compose.prod.yml` now defaults the farm to `vertex`.
    - D130: the API probes each provider once at start, so readiness knows before a run takes a device.
    - `mfarm_ai_model_retries_total{provider,reason}`: every request sent again inside a call.
    - `apps/api/scripts/vertex-smoke.mjs`: three real calls through the farm's own code (probe, tool
      step, JSON answer). `deploy/ai-first-run.mjs`: the first real-model run in one command — an
      English task, one exploration per persona of the benchmark app, the bench score, cost and
      failures; it refuses to start unless readiness says go.
    - Tests: `ai-vertex.test.ts` (fake metadata server and fake Vertex endpoint),
      `deploy/ai-first-run.test.mjs` (a fake farm API), three in `config.test.ts`, and
      `ai-vertex-boot.test.ts`, which starts the real service against a refusing fake Vertex and
      waits for the refusal in the health table (removing the probe from `main.ts` fails it).
    - **Not run against Google.** The Vertex AI API is not enabled in `mfarm-cloud` and the cp's
      account has no `roles/aiplatform.user`; this laptop has no application-default credentials.
      The VM already has the `cloud-platform` scope, so the owner's two commands need no downtime
      (RUNBOOK "Vertex AI (Gemini)").

216. **THE CLI AND THE ACTION POINT AT THE FARM THAT EXISTS (D131).** 2026-12-25.
    - `@mfarm/cli` defaulted to `https://api.mfarm.dev`, dead since 2026-11-16 and never a name the
      farm answered on. The default is now `https://farm.mfarm.app` (one origin serves the console,
      `/v1` and `/wd/hub`); the CLI is 0.2.1.
    - `action.yml` still pins the published 0.1.0, whose built-in default stays dead, so `api-url`
      now defaults to the farm itself instead of to empty. The pin moves when 0.2.1 is on npm (owner,
      2FA, #392).
    - Every current `mfarm.dev` pointer moved: CLI and API READMEs, `docs/ci.md`, PHYSICAL_DEVICES,
      STATUS §1, APP_CONTEXT, the examples and the tests' fixtures. Historical records (ADRs, this
      log, DEFECTS, the design exploration) keep the name they had.
    - Test: `--help` names `https://farm.mfarm.app` and no `mfarm.dev`; putting the old default back
      fails it.

217. **`@mfarm/agent` IS PUBLISHABLE; THE FIRST PUBLISH IS THE OWNER'S.** 2026-12-25.
    - It was `private: true`, with no bin and no build, so `npx @mfarm/agent` (STATUS §4 row 6,
      PHYSICAL_DEVICES) answered E404.
    - `workers/agent/build.mjs` (the `prepack`): stages `src/` with `packages/protocol/src/` copied
      beside it, rewrites the 12 `@mfarm/protocol` imports to relative ones, compiles with
      `tsconfig.build.json` into `dist/`, puts `#!/usr/bin/env node` on `dist/index.js` (the
      `mfarm-agent` bin), and fails if any emitted file still names the protocol package or a `.ts`.
      `@mfarm/protocol` moved to devDependencies; werift and ws stay real dependencies.
    - `mfarm-agent --version` answers before anything starts, which is what the new CI job ("The
      agent tarball installs and runs", Node 22 and 24) calls after a cold install of the tarball.
    - Not a replacement for ADR-0009's single binary: npm is the channel that needs no new
      infrastructure, for people who already have Node.
    - Owner: `npm publish` from `workers/agent` with the `@mfarm` 2FA code; the commands are in the
      fix-all hand-over.

218. **A SECURITY AUDIT LOG, PER ORG (ADR-0072).** 2026-12-25. Migration 095.
    - `security_events`: append-only, under forced RLS. The app can only `INSERT` and `SELECT`, a
      trigger refuses `UPDATE` for everyone, and only the owner pool deletes it (retention or org
      deletion). It has no foreign key to `users`: the person's id and email are copied in.
    - Recorded:
      - sign-in success and failure (a failure is filed in the target person's orgs; an unknown
        address in no org);
      - sign-out;
      - member added, re-roled, reset or removed, written in the same transaction as the change;
      - API key created or revoked;
      - retention setting changed, with before and after;
      - a session released by someone other than its opener.
    - Every row names the actor, the target, the IP and the user agent. No password, key or digest
      is ever written.
    - `GET /v1/account/audit` is for owners and admins only. It pages by an id cursor, filters by kind
      or area, and exports CSV (`format=csv`, formula cells defused). Console: Organisation → Audit log,
      shown to owners and admins only, with filter, older events and Export CSV.
    - Retention: the reaper deletes rows older than `AUDIT_RETENTION_DAYS` (400), 5,000 at a time.
    - No definer function writes the log (`mfarm_definer` has BYPASSRLS). Writes use `withTenant`, or
      the caller's own system transaction, scoped to the authenticated org.
    - Tests: `security-audit.test.ts` (each event; the org boundary through the API and the tenant
      pool; append-only for app and owner; member and key refused; cursor paging; CSV; retention),
      a released-other test in `http.test`, and two console tests.

219. **TWO-STEP SIGN-IN (ADR-0073).** 2026-12-25. Migration 096.
    - TOTP (RFC 6238, six digits, 30 s, one step either side) in `src/totp.ts`, on `node:crypto`,
      checked against the RFC 4226 and 6238 vectors. No new dependency.
    - Settings → Two-step sign-in: Turn on draws the `otpauth://` URI as a QR code in the page (an SVG
      data image, never fetched), confirms with a code, and shows ten recovery codes once. Turn off
      and New recovery codes each need a code.
    - Sign-in: a right password for a person with it on returns a challenge and no cookie;
      `POST /v1/auth/mfa` takes a code or a recovery code. A challenge lives 5 minutes and dies after
      5 wrong codes; a code's time step is never accepted twice.
    - Rate limits: `/v1/auth/mfa` has its own per-IP budget; confirm, disable and new codes allow
      each person ten attempts a minute.
    - Team: a "2-step" pill, and Turn off 2-step for an admin, under D127's password-reset rule
      (only for a person whose only org is this one; 409 `mfa_not_yours` otherwise).
    - Settings → Require two-step sign-in for everyone (`PATCH /v1/account/security`, refused with
      `enroll_first` to an admin without it). A member without it then gets 403
      `mfa_enrollment_required` everywhere except the setup routes; the console shows only the setup.
      API keys are not affected.
    - Audit: `mfa.enrolled`, `mfa.disabled`, `mfa.recovery_used`, refused second steps and the
      `require_mfa` setting.
    - Tables `user_mfa`, `user_recovery_codes`, `login_challenges` are deny-all to the tenant pool;
      the secret is sealed in the vault. Rotating `SESSION_SIGNING_KEY` invalidates every
      authenticator (recovery codes still work).
    - Tests: `mfa.test.ts` and five console tests.

220. **A TEST FILE THAT OUTLIVES ITS TESTS FAILS IN A MINUTE, AND SAYS WHY (#374).** 2026-12-25.
    - On 2026-12-21 `phone-stream.test.ts` passed its last test and its process lived until CI's
      20-minute limit cancelled the job, so `main` lost a Release. `node --test` waits for a file's
      process with no bound.
    - `scripts/test-hang-guard.mjs` is loaded with `--import` by every workspace's `test` script and
      by `test:deploy`. It registers a root `after` hook: a minute after the file's last test and
      teardown, a process still alive prints `process.getActiveResourcesInfo()` and its handles, and
      exits 1. The file goes red with the leak named, instead of the job hanging.
    - Not `--test-force-exit`: that would pass a leaked socket silently, and the issue's worry is a
      socket a closed phone stream leaves on the agent, which is a product leak.
    - `MFARM_TEST_HANG_GUARD_MS` changes the grace; `0` turns it off for a filtered local run.
    - phone-stream's last un-awaited viewer close is awaited; its own 10 s print-only watchdog is gone.
    - Tests: `deploy/test-hang-guard.test.mjs` runs a leaking and a clean file. Dropping the exit or
      the `unref` fails it.

221. **EVERY PUBLIC CLAIM MATCHES THE CODE (D132).** 2026-12-25. #394 recorded.
    - The signed-out page (`index.html`) and its sign-in diagram (`renderSigninDiagram`) no longer
      claim iOS, BUILD YOUR OWN, "compose a device", a version `v2.4`, "Sessions last 12 hours",
      billing or per-team usage. They say Android, Appium/WebDriver, self-hosted, 7 days (from
      `SESSION_TTL_MS`), metered by the minute, per org.
    - `apps/api/test/landing-claims.test.ts` serves `/` and `/console.js` from the real server and
      fails on each false claim. Every assertion names its claim: on Node 23 a default-message
      `doesNotMatch` over the whole page hung instead of failing.
    - README, START_HERE, `docs/ci.md` (Appium/WebdriverIO for Android; other runners as `mfarm
      --help` lists them), AI_PRODUCT_LINE and STATUS: Android only, two Cuttlefish plus shared
      phones, counts read from CI. The two product briefs carry a "plan, not a description" banner;
      ADR-0010 says it was never built.
    - #394: the trial ends on or about 2027-03-04 (derived: project created 2026-12-04 16:05 UTC; the
      billing API has no trial date). STATUS and RUNBOOK "When the free trial ends" say what stops.
      The decision (upgrade, budget) is the owner's.

222. **A FARM CAN BE REBUILT WITHOUT ITS PROJECT: FILES, KEY AND DISK LEAVE THE MACHINE.** 2026-12-25.
    ADR-0074, #393 (the repo half).
    - `backup-offsite.sh`: `BACKUP_BUCKET` takes several `gs://` targets (each gets every upload and
      its own size check; the receipt waits for all), and `BACKUP_FILES` (default: the app store and
      the artifact store, mounted read-only) is copied incrementally with `gcloud storage rsync` to
      `<target>/files/<name>/`, never deleting there, with its own receipt `.files-receipt`.
    - API: `mfarm_backup_files_offsite_age_seconds`; alerts `MfarmFilesNotOffsite` and
      `MfarmFilesOffsiteUnconfirmed` (warnings), with promtool tests and runbook entries.
    - `deploy/escrow-secrets.sh`: every non-empty `deploy/secrets/*` into Secret Manager as
      `mfarm-escrow-<name>`, a version only on change, read back, never printed; `--check`;
      `--restore <dir>` (0600). `ESCROW_PROJECT` puts it in another project.
    - `deploy/snapshot-schedule.sh`: `mfarm-cp-daily`, daily 21:30 UTC, 14 days, stored in `asia`,
      attached to the boot disk; idempotent; `--check`.
    - `restore-drill.sh`: `DRILL_FILES` (a sample, each file's sha256 against its own name) and
      `DRILL_ESCROW=1` (restore and compare). Run locally against a scratch Postgres with a fake
      gcloud: passed, and failed on a planted corrupt file.
    - Tests: `backup-offsite` 13 → 22, `escrow-secrets` 8, `snapshot-schedule` 6, a metrics test.
    - Nothing changes on the farm until the owner runs the hand-over steps: the deploy restarts only
      the API, so the sidecar keeps its old definition until it is recreated.

223. **THE FARM IS WATCHED FROM OUTSIDE ITSELF.** 2026-12-25. ADR-0075, #391 (the repo half), D119's other half.
    - `deploy/outside-watch.sh`: an e-mail notification channel (address from `ALERT_EMAIL`, never in
      the repo, never printed), an uptime check `mfarm-public-health` on `https://farm.mfarm.app/health`
      (HTTPS, body must contain `"status":"ok"`), and a policy that fires when more than one region
      fails for 5 minutes. Each is found by name before it is created; `--check` writes nothing.
    - `MfarmWatchdog` (`vector(1)`) always fires; Alertmanager's first route sends it alone, every
      5 minutes, to the URL in `/run/secrets/deadman_url`. `farm-up.sh` creates the file empty.
    - CI's promtool job also runs `amtool check-config` on `alertmanager.yml`.
    - RUNBOOK "Watched from outside": the three layers, each switch-on, and an outage test for each.
      No Alertmanager e-mail receiver (SMTP credentials on the box, the address in a public repo).
    - Tests: `outside-watch.test.mjs` (7, a fake gcloud), a promtool test for the watchdog.
    - Nothing is watched yet: the uptime check, the heartbeat and Slack are the owner's steps.

224. **SELF-SERVE SIGN-UP AND PASSWORD RESET, OFF UNLESS TURNED ON (ADR-0076).** 2026-12-25. Migration 097.
    - Mailer: `src/mailer.ts`. SMTP on `node:net`/`node:tls` (implicit TLS, or STARTTLS before
      AUTH), no dependency, built from `SMTP_URL`, `MAIL_FROM` and `MFARM_PUBLIC_URL`; nothing
      without them. Tests use `FakeMailer` and a loopback SMTP server.
    - Reset: `POST /v1/auth/password/forgot` (always 202, same body) mails a 30-minute single-use
      link to an account that is not a fleet operator's; `POST /v1/auth/password/reset` sets the
      password, bumps `credential_epoch` and spends the person's other reset links.
    - Sign-up: `MFARM_SIGNUP=off|invite|open`, default `off`. `POST /v1/auth/signup` makes a person
      and an org they own (one device at a time, AI budget 0). `open` needs mail, and the account
      cannot sign in until `POST /v1/auth/verify` takes the mailed link (a right password before that
      gets 403 `email_unverified` and the link again). A taken address gets the same answer and a
      notice in its inbox. `invite`: an operator mints `POST /v1/infra/signup-invites`, and the
      account is confirmed at once.
    - Tokens are in the URL fragment (`#reset=`, `#verify=`, `#invite=`), stored as SHA-256 in
      `account_tokens` (deny-all to the tenant pool), and removed from the address bar by the console.
      `users.email_verified_at` defaults to now(), so every existing and admin-made account is confirmed.
    - Limits: each public route has a per-IP budget (5 per 10 minutes); three mails per address an hour,
      counted in the database.
    - Sign-in page: "Forgot password?" and "Create an account" are drawn only when
      `GET /v1/auth/options` says they work; one hidden block under the form is the whole landing change.
    - Audit: `password.reset_requested`, `password.reset`, `account.signed_up`, `account.email_verified`.
    - Production is unchanged: nothing is set there. The variables are in the RUNBOOK and in the
      owner's hand-over.
    - Tests: `self-serve.test.ts` (12), `mailer.test.ts` (9), four console tests.

225. **DOCS-ACCURACY PASS AFTER THE OPS STREAM.** 2026-12-25. Docs only.
    - STATUS: tests 3186 (api 2337, cli 97, agent 540, deploy 212) from CI's log on `cf143b1`; 381
      merged PRs. Migrations, ADRs and defects were already right.
    - STATUS §8: Espresso, UIAutomator and Maestro do not run on the farm as of today; when a runner
      lands, `mfarm --help` and `docs/ci.md` say so. README: "a farm device", not "a real device".
    - Checked and true: README, START_HERE and `docs/ci.md` say Android only, two Cuttlefish plus
      shared phones, and `farm.mfarm.app`.

226. **`https://` CROSSES THE STAGING TUNNEL.** 2026-12-25. ADR-0037 amended. No migration.
    - The device proxy answered a CONNECT with 405, so an https staging host was unreachable. A
      `connect` frame now rides the existing `proxy` channel: the customer's client checks
      `host:port` against its allow rules, dials, answers 200, then bytes flow both ways as `d`
      frames. TLS is end to end; no hop sees plaintext.
    - `workers/agent/src/device-proxy.ts` (`onConnect`, `parseAuthority`), `apps/cli/src/tunnel.ts`
      (`handleConnect`), `isProxyFrame` (re-vendored into `apps/cli/src/wire.ts`).
    - Tests: a real TLS server through all four hops with a plaintext check on the tunnel; 403 by the
      allow rules; 503 with no session.
    - Not watched on the lab: needs the worker redeployed and the new CLI as the client.

227. **A SESSION CAN SAY WHERE THE DEVICE IS.** 2026-12-25. ADR-0077. No migration.
    - `DeviceSettings.location` (`parseDeviceLocation`: lat ±90, lng ±180, altitude −500..9000 m)
      rides the existing `settings` action. A new capability, `location`, is separate from
      `device-settings` (`settingsCapabilities`), so a phone can take a location but not a font.
    - Cuttlefish: `cvd_update_location` run with the cvd group's own HOME (with the user's HOME it
      fails, as measured on the lab), declared only when the tool is in the image's `bin/`. Every
      reset sends the boot default (37.422001, −122.084061) back.
    - Phone: a `gps` test provider under `android:mock_location`, declared only if granting it from
      adb works. The release removes it and hands `mock_location` back.
    - `locationLeft()` joins `settingsLeft()` in the agent's post-reset read-back and in recovery: a
      second failure quarantines the device.
    - Doors:
      - `mfarm:deviceSettings: { location }`;
      - `POST /v1/sessions/:id/device-settings` (202 plus an action);
      - `mfarm session location <id> <lat>,<lng>[,<alt>]`;
      - the cockpit's Device conditions card (Actions tab).
    - The hub's no-capacity message now names `location` instead of "device settings" when that is
      what was asked for.
    - Tests:
      - cuttlefish (3);
      - physical-reset (4, including a failed undo);
      - agent (4: location-only touches no other setting, a device without the methods refuses, two
        failed resets quarantine, a clean one returns READY);
      - apps route (5);
      - hub (2);
      - CLI (2);
      - console (3, pressing the button and reading the body).
    - **Watched on the lab, 2026-12-25**, at the device level with the exact command the worker runs.
      A probe app listening on `gps` logged `fix lat=12.9716 lng=77.594597 alt=920.0 mock=false
      provider=gps` within a second. The reset's restore then moved it to `37.422001, -122.084061,
      1.6`. Not yet driven through the API on the farm: that needs an API key (owner step).

228. **A SESSION CAN THROTTLE A VIRTUAL DEVICE'S NETWORK.** 2026-12-25. ADR-0078. No migration.
    - `DeviceSettings.network` is a preset (`none`, `offline`, `2g`, `3g`, `4g`, `lossy`) expanded into
      numbers at the edge (`NETWORK_PRESETS`, `parseNetworkProfile`), or custom numbers: `downKbps`,
      `upKbps`, `latencyMs` (round trip), `jitterMs`, `lossPercent`.
    - `workers/agent/src/netshape.ts` shapes on the host, every command `sudo -n`:
      - download: `netem` on each of the instance's taps (`cvd-mtap`, `cvd-etap`, `cvd-wifiap`);
      - upload: the tap's ingress redirected to an `ifb` device and shaped there;
      - half the round trip and jitter go each way.
    - New capability `network-shaping`. It is declared only after a probe on the host works (the taps
      exist, passwordless `tc`, an `ifb` can be made) and any leftover shape is removed. A phone never
      declares it.
    - Every reset removes the shape, and `networkLeft` reads `tc qdisc show` back. It joins the agent's
      post-reset proof; a second failure quarantines the device.
    - Doors:
      - `mfarm:deviceSettings: { network }`;
      - `POST /v1/sessions/:id/device-settings`;
      - `mfarm session network <id> <preset>|down=…,up=…`;
      - the Device conditions card's **Apply network**.
    - Tests:
      - netshape (6, pure);
      - cuttlefish (5, against a fake `tc` that keeps qdisc state, including a leftover shape at start
        and a reset that could not remove it);
      - agent (3);
      - apps route (3);
      - hub (2);
      - CLI (2);
      - console (1).
    - **Watched on the lab, 2026-12-25**, running this `netshape.ts` against cf-2's real taps:
      - probe: `canShape true`;
      - 3G: RTT from the guest went from 1.1 ms to 158.8 ms, and a 3 MB download timed on the host
        took 15.7 s (1.53 Mbps against 1.6 configured);
      - offline: 100% loss, with adb still answering;
      - clear: RTT back to 1.1 ms, `fq_codel` on the tap and no `ifb` left.
      Not yet driven through the API on the farm: that needs an API key (owner step).

229. **A SESSION CAN RECORD ITS NETWORK AS A HAR.** 2026-12-25. ADR-0079. Migration 098.
    - `DeviceSettings.captureNetwork: true`. Doors:
      - `mfarm:deviceSettings`;
      - `POST /v1/sessions/:id/device-settings`;
      - `mfarm session capture <id>`;
      - the Device conditions card's **Record network (HAR)**.
    - New agent files:
      - `mitm-ca.ts`: one P-256 CA per host, and leaves per SNI name;
      - `capture-proxy.ts`: plain HTTP and `CONNECT`; a pinned app's refusal is recorded by host;
      - `har.ts`: HAR 1.2, redacted on the host, echoes scrubbed, bounded;
      - `guest-ca.ts`: the system-CA mount over the Conscrypt APEX store.
    - Cuttlefish:
      - installs the CA with `su 0`, restarts zygote, and sets the proxy last;
      - clears the proxy and stops the listener before every reset;
      - `captureLeft` reads the CA back.
    - The agent uploads the HAR as artifact kind `har` at release (migration 098 widens the CHECK).
      The console's Evidence card names it "network log" and lists method, status and URL in place.
    - New capability `network-capture`; a phone never has it. The hub refuses `captureNetwork` with
      `mfarm:tunnel`.
    - Tests:
      - capture proxy (6, real TLS on loopback, including the byte budget);
      - cuttlefish (4, a stateful guest; a reset that leaves the CA is caught);
      - agent (4);
      - apps route (2);
      - hub (2);
      - artifacts (1);
      - CLI (1);
      - console (2).
    - **Watched on the lab, 2026-12-25** on cf-2 with a probe app:
      - the CA was mounted and present in zygote's namespace, but the app still failed with "Trust
        anchor not found";
      - after a zygote restart the app's POST to httpbin came back 200 through the proxy;
      - the HAR held the POST with authorization, token and password redacted;
      - before the scrub step, the echoed secrets were in the response text; that is what added it.
      Not yet driven through the API on the farm (needs an API key, owner step), and the reset
      removing the mount was not watched.

230. **NATIVE RUNNERS: ESPRESSO AND MAESTRO RUN ON THE FARM.** 2026-12-25. ADR-0080. Migration 099.
    - `POST /v1/sessions/:id/native-tests` queues an app action:
      - `instrument`: the test APK, with optional `numShards`/`shardIndex`, `classes` and `runner`;
      - `maestro`: one flow as YAML.
      `params` rides on the action. The blob route now also lets an `instrument` action read its test
      APK.
    - The worker:
      - installs the test APK, reads the runner from `pm list instrumentation`, and runs
        `am instrument -w -r`;
      - or runs the host's `maestro --device <serial> test … --format junit`;
      - parses the output with `parseInstrumentation` / `parseJUnitXml` (`@mfarm/protocol`) and
        sends the tests on the action's outcome.
    - The API writes each test through `recordTestResult`, so a native test counts in runs and flake
      history, and a failure asks for its evidence. The action keeps `{passed, failed, skipped}` in
      `result`.
    - Capabilities:
      - `instrumentation`: Cuttlefish and shared phones;
      - `maestro`: a Cuttlefish host whose `maestro --version` answers (`MAESTRO_PATH`).
    - CLI:
      - `mfarm espresso --app --test [--shards N] [--class] [--runner] [--junit]`;
      - `mfarm maestro flow.yaml [--app] [--junit]`;
      - one device per shard, one merged JUnit file, every device released;
      - exit 0/1/75/130.
    - docs/ci.md has a section. The GitHub Action's inputs are unchanged (it wraps `mfarm run`).
    - Tests:
      - parsers (7);
      - agent (3);
      - cuttlefish (3, a fake Maestro that exits 1 with a good report);
      - API (2);
      - CLI (2).
    - **Watched on the lab, 2026-12-25** on cf-2, with the agent's `instrumentOn` and the parser:
      - a probe test APK speaking AndroidJUnitRunner's protocol against `dev.mfarm.netprobe`;
      - shard 0/2 gave two passes;
      - shard 1/2 gave a failure with its stack, and a skip;
      - unsharded gave all four.
      - A runner that is not installed first parsed as a failed test named `?#?`: Android 17 prints a
        status block with no test in it. The parser was fixed and re-run on the lab before this
        shipped.
      Maestro was not run on hardware: the lab has no Maestro CLI (owner step). Nothing was driven
      through the farm's API (it needs a key).

231. **A QUEUED SESSION STARTS A STOPPED FARM.** 2026-12-25. ADR-0081. No migration.
    - The other half of the idle stop (ADR-0054). Before this, after the idle hour, a queued session
      waited for a person to press Start.
    - `sweepQueuedDemand` (`apps/api/src/infra/autoStart.ts`) runs on the reaper's timer. A region
      with a QUEUED session and no fleet host UP or DRAINING gets ONE host started: the most
      recently powered one on `MFARM_POWER_INSTANCES`. `POST /v1/sessions` acts at once too, without
      waiting for the start.
    - The start is the console's own `startHost`, which now takes an `Actor`. The actor is
      `the farm (auto start)`, and the start writes an ordinary `start-host` row with the reason.
    - Bounds:
      - a 15-minute cool-down per region, counting a person's start too; a failed start is tried
        once per cool-down;
      - at most 8 starts by the farm a day;
      - `MFARM_AUTO_START=off`;
      - never an enrolled or retired host;
      - a farm with no power configured says nothing.
    - The caller is told: `session.hostStart` `{state, hostname, etaMinutes, message}` on the 202 and
      on GET while queued, and the 202's message is the same sentence. `mfarm run`, `espresso` and
      `maestro` print it once and again on change. The ETA is 8 minutes, the long end of the
      RUNBOOK's 5–8.
    - Docs: RUNBOOK (env), docs/ci.md (raise `wait` to 900 on such a farm), deploy/.env.example,
      EXECUTION_MODEL §4.15.
    - Tests:
      - `infra-auto-start.test.ts` (10, fake provider): a cold region starts one; warm does nothing;
        no queue does nothing; a person's start counts; a failed start is tried once per cool-down;
        the cap; never with it off, an enrolled, retired or off-list host; a race starts one; the
        202 and GET; the reaper does it by itself;
      - CLI `run` (1).
      - Mutation check: with the cool-down and the reaper wiring both taken out, five of the ten
        fail.
    - **Not watched on hardware.** That needs a session queued through the farm's API with the lab
      stopped, so an API key (owner step).

232. **DEPENDENCY SWEEP AFTER DEPENDABOT WAS TURNED ON.** 2026-12-25. No ADR, no migration.
    - Dependabot alerts were switched on during the 2026-12-25 evaluation and reported 94 open on
      main. None was in what production runs: the API image installs from the root lockfile, which
      already had fastify 5.12.7 and fast-uri 3.1.9 / 4.2.3 (all patched).
    - `apps/api/package-lock.json` deleted: untouched since the initial commit, never used by the
      Dockerfile, CI or npm workspaces, and the source of 33 alerts (an old fastify 5.12.0).
    - Root: semver 7.8.5 → 7.8.6 (the one alert on the real lockfile, moderate).
    - `examples/medishop-suite`: webdriverio ^9.0.0 → ^10.2.0 plus `npm audit fix` (60 → 13 alerts,
      the critical cross-spawn included). The suite uses only `remote`, `$`, `back`,
      `takeScreenshot` and `deleteSession`; the package imports and every file parses on v10, but the
      suite was **not run against the farm** on v10. The 13 left sit inside webdriverio 10's own
      tree (cheerio/parse5/css-what/minimatch) and have no fix upstream yet. `engines` now says
      Node ≥ 22.12, which v10 needs; `ci-example.yml` already uses Node 22.
    - Supersedes Dependabot PRs #464–#469 and #479–#483.

233. **A VIBIUM CLIENT DRIVES A FARM DEVICE (ADR-0069, ACCEPTED AND BUILT).** 2026-12-26. No migration.
    - `apps/api/src/http/bidi.ts` serves `wss://<farm>/bidi/session`.
      - `tunnel.ts` gives it the upgrade for that path, before the customer tunnel and the 404.
      - The key must be in the `Authorization` header; a cookie is never read.
      - Each command is a hub request made with `app.inject`: allocation, quota, metering, evidence
        and release are the hub's.
      - One socket holds one session. Closing it ends the session, and a session that arrives after
        the close is released.
      - The queue is held at 50 s, under Vibium's 60 s. A socket idle for 5 minutes is closed.
      - Limits: 64 upgrades authenticating, 1 MiB per frame, and `orgs.max_concurrent` + 2 sockets
        per org.
      - Parameters are never logged.
      - Metrics: `mfarm_bidi_sockets`, and `mfarm_bidi_commands_total{method,outcome}`, where an
        unknown method is counted as `other`.
    - On a stopped farm (ADR-0081), a failed `session.new` names the host that is starting and says
      to run `vibium start` again. It starts the host if the sweep has not yet.
    - Tests: `bidi.test.ts`, 13, against a listening server with a real `ws` client and a stub
      Appium. Mutations caught:
      - a late session not released;
      - a mouse left as a mouse;
      - parameters logged;
      - no socket cap;
      - no cold-farm note.
    - The local test database was at migration 093 while main was at 099. `http.test.ts` failed with
      500s until `npm run migrate` was run; that was the database, not this change.
    - Not yet watched on the farm: the real Vibium CLI against `wss://farm.mfarm.app/bidi/session`.
      It needs the lab started and a temporary key (owner steps).
