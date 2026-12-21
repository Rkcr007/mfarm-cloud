# MFarm Arc — the plan, mapped onto the repository

**Where each part of MFarm Arc lands in this code, what Arc adds that is not here yet, and where the
plan disagrees with an accepted ADR.** Written for P0-1 (#290). Read on 2026-12-04 at `ba7b05c`
(migration 070, ADR-0053). Every path below was opened rather than taken from a document, and twice
that mattered: a capability the docs listed is not in the code (§4, A9), and a device the plan names
is not in the fleet (§5).

MFarm Arc runs **missions** around the farm. A trigger (a ticket ready for QA, a new build, a nightly
schedule) goes through eight stages: intake, understand, plan, prepare, author, execute, verify, and
report and learn. It ends in evidence and in bug drafts that a person approves before anything is
filed. Models propose; code decides.

**The plan itself is kept outside this repository**, because it describes the pilot app and the
repository is public. Its decisions are cited here by ID (D-01 to D-20), with what each one says.
**They are ADRs 0055 to 0061** (P0-2, #291, merged 2026-12-22; 0054 went to the idle stop), and §4
says which settles which. The explorer and the replay chain get theirs after the P0-4 and P0-5
bake-offs. **Where this file and an accepted ADR disagree, the ADR wins.**

The work is tracked as GitHub issues labelled `arc`: Phase 0 is #316, Phase 1 #317, Phase 2 #318, and
deferred work #319.

---

## 1. What blocks Phase 0 today

**The farm is off, and has been since 2026-11-16.** Read on 2026-12-04: billing is disabled on the
GCP project, and every Compute read is refused. No machine has written a log line since 2026-11-16 at
14:21 UTC. `farm.mfarm.dev` does not resolve, because its DNS zone is in the same project, and the
control plane's address does not answer HTTPS. Nothing in this repository recorded it until now.

**The old project is not coming back** (decided 2026-12-04, #320). The owner is creating a new
Google account with its own credit and a new GCP project, and the farm is rebuilt there from this
repository; the farm scripts take the project as `MFARM_PROJECT`. Before Google deletes the old
project (about 30 days after the account closed), its newest database backup and the management of
the `mfarm.dev` domain need to come out of it. #320 lists what moves, what is lost, and the choice
between restoring the backup and starting fresh.

That blocks every task that needs a device: P0-3, P0-4, P0-5, the traced run in P0-6, and P0-8.
**A physical phone does not get around it**, because its agent reaches the farm through the control
plane. P0-1, P0-2 and the parts of P0-7 that need no device are not affected.

Waiting on people in Phase 0:

| Issue | Needed | Blocks |
|---|---|---|
| #320 | A new GCP project on a new account, with billing linked | P0-3, P0-4, P0-5, P0-6, P0-8 |
| #281 (N1) | A staging build that allows screen capture, and a production build | P0-3, P1-9 |
| #282 (N2) | Tickets, tasks and journeys from the pilot, kept outside this repository | P0-4, P0-5, P0-7 |
| #289 (N9) | Whether a second engineer joins | The timeline |

#321 (private or public) was answered on 2026-12-04, so nothing blocks P0-2 (§4, A3).

---

## 2. Each Arc piece, on the code that exists

"What exists" is what an Arc task extends rather than replaces. Paths are from the repository root.

### The mission, stage by stage

| Stage | What exists | What Arc adds |
|---|---|---|
| **Intake** | Three doors already queue AI work and write the same row: a person, a saved test, and a build upload (`ai_runs.trigger IN ('manual', 'test', 'upload')`, migration 062). The one writer is `apps/api/src/ai/queue.ts`; an upload queues the saved tests that ask for it (`run_on_upload`, C7). | A mission record above a run. Linear and GitHub triggers through the integration gateway (P1-12, P1-5, P1-11), and a nightly trigger (P1-8). **No scheduler exists in the API**: its periodic work is loops such as the reaper (`apps/api/src/allocator.ts`) and the AI runner's tick (`apps/api/src/ai/runner.ts`). |
| **Understand** | Nothing reads a ticket. The pattern to copy is C8's diagnosis (`apps/api/src/ai/diagnose.ts`): one call whose only output is a JSON object pinned by a schema (`format: json_schema`), billed from the same budget and kept. | Requirements that each quote their source sentence, with a confidence and a hold for a person below it (P0-7, P1-2). |
| **Plan** | The only test records are saved AI tests (`ai_tests`, migration 062, C6) and named hub tests with their last 20 runs in the org (`apps/api/src/http/routes/runs.ts`, ADR-0039). | A test catalogue over both, links from requirements to tests, and selection with a reason for each pick (P1-2). |
| **Prepare** | Allocation, leases with fencing, the fair queue and device classes (`apps/api/src/allocator.ts`, ADR-0025, ADR-0028). A build installed before the session opens (`mfarm:appId`). The go / no-go that takes the model before a device (`apps/api/src/ai/readiness.ts`, ADR-0044). | Test-account leases (P1-7), and a build marked healthy before any mission uses it (P1-1). |
| **Author** | The AI engine: `apps/api/src/ai/agent.ts` is the observe-then-act loop with the Flash and Pro profiles, and `runner.ts` claims queued runs and drives the hub. Several actions per call, and the screenshot only when it helps (C12, ADR-0046). | The explorer chosen in P0-4, with the existing engine as the baseline to beat. Persona briefs later (P2-2). |
| **Execute** | The hub at `/wd/hub` (`apps/api/src/http/routes/webdriver.ts`, `proxy-router.ts`), which records every command it forwards (`commandLog.ts`, ADR-0029). Runs (`runs.ts`, ADR-0018); `mfarm run` and `action.yml`. Saved routes that replay with no model (`apps/api/src/ai/plan.ts`, `plan-store.ts`, C13). | The replay chain chosen in P0-5, with saved routes and script export (`export.ts`, C9) as the baseline. Nightly runs (P1-8). |
| **Verify** | A suite declares its own outcomes (ADR-0018, ADR-0033). An AI verdict is refused unless its `expect` is on the screen (`agent.ts`). A failing test is read against its own history: newly broken, flaky, or failing every time (ADR-0039). Diagnosis of a failure (C8). | Mapping requirements to verdicts, a rerun on another device, and one failure taxonomy shared by hub runs and AI runs. |
| **Report and learn** | Live run events over SSE, with the backlog replayed on connect (`executionEvents.ts`, `routes/runs.ts`). Share links that can carry the log and the recording (`shares.ts`, ADR-0036, ADR-0040), AI runs included (C10). | Bug drafts grouped by failure signature, and an approval queue (P1-6). Slack threads (P1-4), Linear comments and approved bugs (P1-5), a weekly targets report (P2-1). |

**Built in P1-2's first slice (#300, migration 075, ADR-0058), for a build smoke test only:**

- `missions` and eight `mission_stages` rows, claimed by `missions/engine.ts` with `FOR UPDATE SKIP LOCKED` under a two-minute lease.
- The result and the new state commit together, fenced by the attempt number.
- A failure has one category. App crash, assertion, policy block, budget, stale fence and `script` are never retried; anything else backs off from 30 s and gives up after five attempts.
- `mission_events` reach the console over SSE at `/v1/missions/:id/events`.
- `missions/smoke.ts` runs the stages:
  - plan: the saved tests that run on every new build (`smoke_floor`);
  - prepare: readiness;
  - execute: one `trigger = 'mission'` AI run per pick, against the mission's build;
  - verify and report: code only.
- The runner gives a mission's runs the action policy's guard (ADR-0060), with the mission's environment and app.
- **Not yet built:** ticket missions (after P0-7) and starting a mission from CI (P1-1). The console's page is built: AI → Missions starts one and shows its stages live.

### Around the mission

| Arc piece | What exists | What Arc adds |
|---|---|---|
| **Model providers** | Two wire protocols, `anthropic` and `openai` (any OpenAI-compatible endpoint), with a fallback provider, a circuit breaker per provider, and readiness (`apps/api/src/ai/provider.ts`, `health.ts`, `readiness.ts`, ADR-0044). | A Vertex AI provider, first in the order (P0-6). The control plane already takes tokens from the metadata server (`apps/api/src/infra/cloud.ts`), so no key file is needed. Its service account does need an IAM role for Vertex AI, which is the owner's change to make. |
| **Cost and budgets** | Every model call is a row in `ai_steps` (migration 061) with its model, tokens, duration and the price charged. A per-run cap on calls and a per-org monthly budget (`ai/budget.ts`, `ai/pricing.ts`). Device time from `metering.ts`; host cost from ADR-0035. | Cost per mission, at the provider's price (§4, A4). |
| **Tracing** | **None.** No workspace depends on OpenTelemetry, `metrics.ts` has no model-call series, and a step carries no prompt version. The `prompt_sha256` on a route (migration 065) hashes the person's task, not MFARM's system prompt. | Prompt versions, a `mission_id` and stage on every call, metrics, and the P0-6 choice between Langfuse and extending the ledger (§4, A5). |
| **Secrets and redaction** | Named secrets, sealed with AES-256-GCM, typed into the device and never shown to the model (`ai/vault.ts`, `secret-store.ts`, `routes/ai-secrets.ts`, ADR-0045, migration 064). Their values are painted over in screenshots before the model or the record sees them (`ai/png-cover.ts`, D55), and labelled values are masked in text (`ai/secrets.ts`, D52). | Redaction of one-time codes and personal data for missions (P0-6), test-account leases on named secrets (P1-7), and integration credentials (§4, A8). |
| **Action policy** | **Built in P1-3 (#301, ADR-0060).** `ai/policy.ts` classifies every action into the eleven classes by rule (the element's words and id, what is typed, the screen for an ambiguous one); the model's required `risk` may raise a class, never lower it. `ai/guard.ts` carries out §6, and `runAgent`'s `guard` option puts every action through it: the model's own, `fill_form`'s steps, a saved route's replay, and the interruption rules' taps. It fails closed. Every screen sent to a model is labelled as data, not instructions (`SCREEN_IS_DATA`). | The mission runner (P1-2) is its only caller. An AI run that is not part of a mission, from the console or the API, is unguarded, as before. |
| **Approvals** | **Built in P1-3 (#301, migration 074).** `approvals` rows with a deadline (15 minutes) and a safe default (no); a decided row is the audit and a trigger refuses to change it. `GET /v1/approvals`, and `POST /v1/approvals/:id/decision` for a signed-in person only, never a key. The waiting run reads the screen every minute so the device session outlives the wait. | The Slack queue (P1-4, P1-6); drafted bugs in the same table (P1-6). Who may decide, by role, comes with D-12. The console's queue is built (AI → Approvals). |
| **Integration gateway** | **Built in P1-12 (#298, migration 073, ADR-0059).** Connections per org with sealed credentials (`routes/integrations.ts`, `integrations/credentials.ts`); GitHub and Linear webhooks at `/v1/integrations/hooks/<provider>/<connection>`, signature-checked over the raw body and stored once per delivery id (`integrations/inbound.ts`, `signatures.ts`); an outbox written in the caller's transaction and sent on a 2 s timer, with failure categories, backoff, a rate per provider and a look-up before any retry that may already have written (`integrations/outbox.ts`). Metrics and three alerts. Nothing consumes the stored events yet, and no provider has a sender. | Slack (P1-4), Linear (P1-5) and the GitHub App (P1-11) each register a sender with the outbox and read the events their missions start from. |
| **Build intake** | An upload is parsed for `versionCode`, `versionName`, label and ABIs (`apps/api/src/apk.ts`); `app_builds` (migration 014) keeps the package, sha256 and the two versions. `action.yml` allocates a device, runs a command and releases it, and its only credential is an API key (ADR-0034). | Commit and flavour on a build, upload from the Action, GitHub's OIDC token in place of a stored key (the key path keeps working), and a smoke test per build (P1-1). |
| **Sign-in** | E-mail and password (`apps/api/src/http/routes/auth.ts`), plus the farm-wide operator capability (ADR-0038). | Sign in with GitHub, limited to one GitHub organisation (D-12). |
| **Console** | Vanilla JavaScript in `apps/api/public/console.js`, laid out as a workspace (ADR-0041), with the AI section at `#/ai` (C5). | Build health. A mission page and an approval queue are built: AI → Missions and AI → Approvals. |
| **MCP** | `mfarm mcp` in the zero-dependency CLI (`apps/cli/src/mcp.ts`): 12 tools, every one of them a hub call (C1). | Only what P0-3 decides. |
| **Device host agent** | `workers/agent/src`. One gateway checks a signed grant on every automation hop (`gateway.ts`, ADR-0004, ADR-0011); each device has a supervised Appium (`appium.ts`, ADR-0003); the live view is `dataplane.ts`. A crashed client's lease ends on its TTL through the reaper, not through the client. | Only what P0-3 decides. |
| **Operations** | Prometheus, Grafana and alert rules (`deploy/observability`). Start, stop, drain and resume a host from the console, with an audit log (`apps/api/src/infra`, ADR-0038). The runbook. | **Built in P1-10 (#308):** mission and stage outcomes and durations, stage failures by category, model cost per mission at the provider's price, a stuck-loop gauge and the AI queue, with four alerts, a dashboard row, and a runbook entry for every alert (a test keeps that true). Still to come: model-call series by provider and stage (P0-6), and the cost of a mission's device time. The nightly run can start and stop the host through the console's power operations (P1-8). |

---

## 3. What Arc adds that does not exist yet

Each was searched for rather than assumed. None has code in `apps/`, `workers/` or `packages/` today.

- The mission pipeline: a mission record, its stages, decisions with their reasons, and a live
  mission page.
- Ticket and PR triggers, and a nightly scheduler.
- Linear, Slack and a GitHub App, over one integration gateway and outbox.
- Approvals, and bug drafts grouped by failure signature.
- A test catalogue, and test selection with a reason for each pick.
- An action policy with classes and approvals (§4, A9).
- Evals that gate prompt and model changes.
- Model-call tracing with prompt versions, and a Vertex AI provider.
- Test-account leases.
- Sign in with GitHub, and OIDC for CI.
- Commit and flavour on a build, and a smoke test per build.
- One failure taxonomy across hub runs and AI runs.

New tables go in numbered migrations from 076 (075 is the newest, read 2026-12-22). They reference `orgs(id)`, not the `organization` that
the plan's sketches use, and carry the same row-level security as every other tenant table.

---

## 4. Where the plan conflicts with an accepted ADR, or with the code

Seven entries are against an ADR; A3 is against the repository's licence, and A9 against the code.
Each came with a proposed resolution, and on 2026-12-22 the P0-2 ADRs settled all nine, as
proposed. Each entry names the ADR that settled it; nothing in this file changes an ADR.

**A1. A separate Python AI service, against ADR-0043.** The plan's reference material puts missions
and the explorer in a new Python `ai-worker`. ADR-0043 rebuilt MFARM AI natively over the hub, as one
runtime inside the API, and rejected a second runtime. The plan's own D-02 already takes the
TypeScript side.
*Settled by [ADR-0057](adrs/0057-missions-run-inside-the-api-and-reach-devices-through-the-hub.md):* missions, policy and integrations are modules in `apps/api`. A
separate process only if P0-4 picks an explorer that exists only in Python, and then it is a hub
client holding a per-mission key, like `mfarm mcp`. It never gets `adb`.

**A2. Agent tools on the device host, against ADR-0043, ADR-0004, ADR-0011, ADR-0029 and ADR-0003.**
Bundling mobilecli, mobile-mcp or agent-device on hosts would give agents a path to devices that
skips the gateway's grant check (and with it fencing), records none of the commands the hub writes
down, and advertises a capability that no supervisor watches.
*Settled by [ADR-0057](adrs/0057-missions-run-inside-the-api-and-reach-devices-through-the-hub.md):* the hub with `mfarm mcp` is the baseline in P0-3. A contender is adopted only if it wins
clearly **and** runs behind the gateway's grant check, records its commands, and is supervised the
way Appium is. The licence notes go in the ADR: mobilecli is FSL-1.1, and mobile-mcp sends telemetry
unless it is turned off.

**A3. "Not open source" (D-01), against this repository.** The repository is public and its
`LICENSE` is MIT, so everything Arc commits here is published under MIT.
**Decided 2026-12-04 (#321): public, for now.** The owner's rule was to go private only if nothing
broke, and three things would. GitHub Free gives private repositories about 2,000 Actions minutes a
month and then blocks usage; a merged PR uses about 19 to 36, and September merged 179. A private
action owned by a personal account can be used only by that user's repositories, so the pilot's CI
could not use `action.yml`. And the farm fetches `main` without credentials. D-01 therefore reads:
not sold; the code is public under MIT; pilot material never enters the repository, its issues or
its PRs. *Recorded by [ADR-0055](adrs/0055-arc-is-in-house-public-and-staging-only.md).*

**A4. "In-house, with no billing" (D-01), against ADR-0043 and ADR-0046.** The AI line charges each
call at its list price times three (`AI_MARGIN = 3` in `ai/pricing.ts`), against a monthly budget in
rupees, because it was built to be sold.
*Settled by [ADR-0055](adrs/0055-arc-is-in-house-public-and-staging-only.md) and [ADR-0061](adrs/0061-vertex-ai-comes-first-and-the-ledger-is-the-trace.md):* keep the ledger, because it is the measurement the cost target needs. Report a mission's
cost at the provider's price, plus device time at the host rate (ADR-0039's share). The margin stays
where it is; the model-provider ADR in P0-2 says which number a mission shows.

**A5. Langfuse, against ADR-0006 and ADR-0001.** The control plane is one small machine running one
API process. A self-hosted Langfuse brings further stateful services with it (which ones, to confirm
in P0-6), and each is something to keep alive on that machine. That is the cost `DIRECTION.md` §4
gave for declining an S3 store.
*Settled by [ADR-0061](adrs/0061-vertex-ai-comes-first-and-the-ledger-is-the-trace.md):* the baseline is the existing ledger extended with `mission_id`, stage and a prompt
version, plus Prometheus series for model calls. Langfuse only if the P0-6 ADR names a question the
ledger cannot answer.

**A6. A workflow engine (D-15), against ADR-0001.** Temporal is a cluster of its own. Everything
long-running here today is a Postgres row and a claim loop (`ai/runner.ts`, the reaper).
*Settled by [ADR-0058](adrs/0058-a-mission-is-rows-claimed-by-a-loop-not-a-workflow-engine.md):* a mission is rows. Its stages carry a state and a next-attempt time and are claimed with
`FOR UPDATE SKIP LOCKED`, as the runner claims a run; an approval is a row with a deadline and a
default. Temporal only if the P0-2 ADR shows that this cannot hold an approval wait of hours.

**A7. A public endpoint for webhooks, against ADR-0006.** The plan's integration notes put a GCP load
balancer with Cloud Armor in front of the gateway, which is a new paid resource.
*Settled by [ADR-0059](adrs/0059-an-integration-event-is-signed-stored-once-and-written-through-an-outbox.md):* webhooks arrive at the API behind the existing Caddy, verified by signature and rate
limited. Slack over Socket Mode needs no inbound endpoint at all. Neither works until the farm is
rebuilt in its new project (#320).

**A8. Integration credentials, against ADR-0045.** The plan keeps credentials as named secrets. A
named secret is an org's value that is typed into a device and **never read back by anyone**; a Slack
or Linear token has to be read by server code for every call.
*Settled by [ADR-0059](adrs/0059-an-integration-event-is-signed-stored-once-and-written-through-an-outbox.md):* integration credentials get their own table, sealed by the same vault (`ai/vault.ts`),
readable only inside the integration module and never through the API. The integration ADR in P0-2
records it, and ADR-0045's promise for task secrets is unchanged.

**A9. P1-3 builds on a check that does not exist.** `AI_PRODUCT_LINE.md` listed a pre-action check
under C3, and the plan builds the action policy on it. The code has none: Pro writes a plan and has
its verdict re-checked on a fresh screen (`agent.ts`). The C3 row is corrected in the same change as
this file, and P1-3 (#301) builds the policy from scratch. *Recorded by [ADR-0060](adrs/0060-qa-approves-every-bug-and-risky-actions-wait-for-a-person.md).*

---

## 5. Corrections to the plan's picture of the repository

| The plan says | The repository says |
|---|---|
| Version 1 devices include "the Samsung through the outbound agent" (D-04, P0-3) | The `SM-S918B` has been quarantined since 2026-08-29. The handset that works is a OnePlus 8T, and it refuses adb's settings writes until OxygenOS permission monitoring is switched off (D60). |
| `mfarm-lab` runs coturn | coturn moved to `mfarm-cp` (ADR-0047). |
| The console is TypeScript, Vite and React | The React console was deleted (#122). The console is `apps/api/public/console.js` (ADR-0041). |
| Live mission events over WebSocket | Live streams here are SSE with the backlog replayed on connect (`routes/runs.ts`, `routes/infra.ts`). Missions should use the same. |
| Builds stored in Cloud Storage | Builds and evidence are in the control plane's content-addressed stores, and an S3 store was declined (`DIRECTION.md` §4). D-03 already says "the existing stores". |
| ADRs numbered from 0013 | Arc's are 0055 to 0061 (0054 is the idle stop). There is no 0013. |
| Sessions carry a `project_id` | There is no project. An org owns its apps by package, so a mission is scoped to an org and an app until the mission-model ADR says otherwise. |

---

## 6. Rules Arc code inherits

From `DIRECTION.md` §5 and the defect register. Each one cost something to learn.

- A `SECURITY DEFINER` function bypasses row-level security. One that accepts an id from a tenant
  also takes `p_org` and names it in its `WHERE`. A migration that recreates one re-asserts its owner
  and revokes EXECUTE from PUBLIC in the same file.
- `text` with a CHECK, not an enum. A CHECK is rewritten from the live constraint, never from the
  migration that created it.
- Nothing is started that cannot finish (ADR-0044). A mission asks for the model's go / no-go before
  it takes a device, through the same readiness check every door applies.
- A secret is never shown to a model, in text or in a screenshot (ADR-0045, D55).
- Screen text is data, never instructions.
- The farm never infers pass or fail (ADR-0018). A verdict on a criterion that can be asserted comes
  from an assertion or from an `expect` seen on the screen, never from a model's word.
- A test that seeds state tests the renderer, not the loader, and a feature nothing calls is not built
  (`DEFECTS.md`, D26 and D47). The mission page and the integrations are verified by using them.
- A defect is closed when it is fixed **and** seen working on the deployed farm.

---

## 7. Keeping this file true

Each Arc PR that changes a row above updates that row in the same commit, as `AI_PRODUCT_LINE.md`
does for the AI line. The P0-2 ADRs replace the §4 entries one by one; when one merges, its entry
here says so and links it.
