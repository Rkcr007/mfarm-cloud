# MFARM AI — the product line and its tracker

> **This file is the system of record for the AI product line.** Every PR that ships, changes or
> drops a capability below updates its row in the same commit. A row says `Shipped` only when it is
> merged, deployed and was exercised against the deployed farm — the same bar as
> `docs/AGENT_BUILD_PLAN.md`. Decisions live in [ADR-0043](adrs/0043-mfarm-ai-is-an-agent-on-our-own-hub.md).

Started 2026-09-24. Prompted by [google/artemis](https://github.com/google/artemis), an Android
agent that turns an English instruction into taps, types and swipes.

## 1. What we are selling

**One sentence:** *describe the test in English, and a real device does it — with the video, logcat
and step-by-step evidence MFARM already records, on Android and iOS.*

MFARM today sells the **hub** (ADR-0018 Model A): bring your Appium suite, we supply clean devices,
evidence and flake history. That market is people who already write WebDriver code. The AI line
opens three markets the hub cannot reach:

| Buyer | Their problem today | What MFARM AI gives them |
|---|---|---|
| **Manual QA teams** (the largest group in Indian app shops) | Regression is a spreadsheet of click-paths run by hand before every release | Paste the click-path in English; it runs on a real device with a recording, every build |
| **Product / release managers** | "Does checkout still work on the new build?" needs an engineer | A one-line smoke check they can type themselves, from the console |
| **Developers using AI coding agents** (Claude Code, Cursor, Codex…) | The agent can write the fix but cannot see a phone | `mfarm mcp` — the agent borrows a farm device, reproduces, reads logcat, verifies |
| **Existing hub customers** | Flutter/canvas screens break locators; a red run needs a human to triage | Vision-backed steps where locators fail, and an AI read of why a run failed |

### Why us and not Artemis / a competitor

- **Artemis needs a phone on your desk and ADB.** We have the phones. Our agent drives them through
  the hub, so the customer never gets raw ADB, every device is still reset after use (ADR-0012), and
  the run lands in the same evidence, share-link and flake history as a scripted run.
- **Android and iOS from one agent** — the hub already speaks UiAutomator2 and XCUITest. Artemis is
  Android-only.
- **Priced by what it used, not per seat.** A team pays for the model calls it ran, at cost × 3.

### Packaging and price (first cut — recalibrate from measured tokens, §4)

MFARM pays the model provider and meters every AI step (owner decision, 2026-09-24).

| Item | Unit | Price | Why |
|---|---|---|---|
| Device time | per device-minute | existing rate (unchanged) | AI runs hold a device like any session |
| **AI call** (Flash or Pro) | per model call | its measured tokens × its model's list price × 3, up to the paisa (ADR-0046 §6) | One call may take several steps; only the call is billed. Steps taken by rule are free |
| AI diagnosis of a failed run | per diagnosis | the same: what the one call used | One model call over the steps, logcat tail and final screen |
| MCP server | free | — | It only drives the hub; the customer pays device-minutes as usual |

The price list is one server module (`ai/pricing.ts`), never restated in the console: the console
shows the API's estimate of a typical call, and every billed step stores the price it was charged,
worked from the tokens it used, so history is never re-priced. **Guard-rails a customer can see:** a
per-run cap on model calls (default 40 Flash / 80 Pro) and a per-org monthly AI budget; a run that
would exceed either stops with a clear reason instead of billing past it. (Until 2026-09-27 every call
was a flat ₹4 / ₹9 derived from Opus 5 prices — ADR-0046 replaced it.)

## 2. Capabilities and where each fits

| # | Capability | What it is | Fits MFARM because… |
|---|---|---|---|
| C1 | **MCP server** (`mfarm mcp`) | Stdio MCP server in the zero-dep CLI: list devices/apps, start a session, screenshot, UI tree, tap/type/swipe/key, launch app, logcat, end session | Pure Model A — the customer's agent is the process; we only expose the hub |
| C2 | **AI run engine** | Server-side observe→act loop over the hub: screenshot + accessibility tree in, one action out, per-step persistence | Reuses sessions, evidence, reset and billing; one engine for Android and iOS |
| C3 | **Flash / Pro profiles** | Flash: act each turn. Pro: plan with checkpoints, then a final verdict re-checked on a fresh screen. *(Corrected 2026-12-04: this row also listed a pre-action check, which was never built. Nothing classifies or holds an action before it reaches the device; MFarm Arc's P1-3, #301, builds that policy.)* | Mirrors Artemis's two modes; lets a customer trade speed for rigour |
| C4 | **AI step metering** | Every step billed at a server price, tokens recorded; step cap and monthly budget | Owner decision: MFARM pays, bills per step |
| C5 | **Console "AI testing" section** | New nav section: write a prompt, pick app/device/profile, run; list and detail with a step trajectory (screenshot, reasoning, action) and live progress | The sellable surface for non-coders |
| C6 | **Saved AI tests** | Name and save a prompt+app+profile; re-run in one click; history per saved test | Turns a one-off into a regression suite |
| C7 | **Exploratory run on upload** | Opt-in: when a build is uploaded, run a saved exploratory prompt against it | Finds bugs nobody wrote a test for |
| C8 | **AI failure diagnosis** | On a failed run (scripted or AI), explain why from steps + logcat + last screenshot | Complements failure classification (ADR-0039) |
| C9 | **Export as script** | Turn a passed AI run's actions into a WebdriverIO / pytest script | Moves a customer from AI runs onto the hub, where runs are deterministic and cheap |
| C10 | **Share an AI run** | Share links carry the trajectory, like result shares | Reuses ADR-0036/0040 |
| C11 | **Named secrets** | A task writes `{{PIN}}`; the value is saved once per org, sealed, typed into the device and never shown to the model | A task can then be shared, exported and shown on a public link with nothing to hide (ADR-0045) |
| C12 | **Cheap AI runs** | The model writes a test once and repairs it; the farm runs it. Several actions per call, no call for waiting or permission prompts, a verdict checked on the screen, then compiled plans that replay with no model at all (ADR-0046) | A login cost ~11 paid calls (₹44) and every re-run paid again; the owner called it "not worth it" (2026-09-27) |
| C13 | **Saved routes, replayed** | A saved test's passing run is kept as its route; the next run replays it with no model, and asks one only where the app no longer matches (ADR-0046 phase 2) | A regression suite that pays for AI once, not on every build |

## 3. Tracker

Status: `Planned` → `Building` → `Merged` → `Shipped` (deployed and exercised on the farm).

| # | Capability | Status | PR | Notes |
|---|---|---|---|---|
| C1 | MCP server | **Verified on hardware** | #202, #209, #215 | `mfarm mcp`: 12 tools over `/wd/hub`. 2026-09-24 a real MCP client drove a real MFARM X1 Pro on the farm end to end (allocate, tree, screenshot, tap opened Gallery, swipe, keys, logcat, release; 0 stray stdout lines). That run found two defects, fixed in #209. Customers get it after `npm publish` (2FA — owner runs it) **2026-09-26: `type_text` was broken** — it asked for the focused field with `POST element/active`, which Appium 2 answers "unknown command"; the 09-24 hardware run never typed. #215 uses the W3C GET, proven on a real device (typed "Display" into Settings search and read it back). Ships to customers in `@mfarm/cli` 0.2.0, not yet published. |
| C2 | AI run engine | **Shipped** | #203, #215 | 2026-09-26 on the farm (Groq `qwen/qwen3.8-27b`, Cuttlefish): Flash and Pro runs drove real devices end to end. `src/ai/agent.ts` (loop) + `runner.ts` (claims, per-run key, hub via `inject`); `/v1/ai/*`; migration 061 **Typing was broken until #215:** 7 of 7 `type_text` steps failed on the farm (`POST element/active` → "unknown command"), and the run still reached a verdict — the agent gave up and said the field "never registered". Re-verify a typing run after deploy. |
| C3 | Flash / Pro profiles | **Shipped** | #203 | 2026-09-26 on the farm (Groq `qwen/qwen3.8-27b`, Cuttlefish): Pro planned, recovered from a launch that did not land, and re-confirmed "Dark theme" on a fresh screen (10 steps). Flash read "Android version 17" in 5. Pro = a plan step + verdict re-confirmed on a fresh screen; effort `low`/`high` |
| C4 | AI step metering | **Shipped** | #203 | 2026-09-26 on the farm (Groq `qwen/qwen3.8-27b`, Cuttlefish): every step metered at its price with real tokens (~2.4–3.4k in); the budget meter moved ₹0 → ₹150. `ai_steps` is the ledger (price at the time of the step, real tokens); step cap; monthly budget (`orgs.ai_monthly_budget_inr`, default ₹2000); screenshots expire with artifact retention |
| C5 | Console AI section | **Shipped** | #204, #216, #224 | Farm › AI testing (`#/ai`, `G E`): prompt, Flash/Pro, build, region; recent runs; budget meter; run page with step trajectory + the screen at each step, Stop, Run again, link to the session's recording & log. Prices only from `/v1/ai/pricing` **2026-09-26, explored on the farm by hand:** the run list could say "Loading…" for good (D49 — a person could not find the run they had just started); the run page had no visible way back, hid why a run stopped (a provider's daily cap showed as "could not be reached"), called a step that failed "Typed…", showed a model's tool-call markup, lost its screenshot off-screen, offered no diagnosis on a failed run, and "Run again" dropped the app build; Share said "Share this failure" on a passed run. All fixed in #216, each with a test that fails with it put back. **2026-09-27 redesign (#224):** Runs, New run and Saved tests are separate tabs, each with its own address; the list is one line per run with running ones pinned on top, and its search and filters live in the address, so Back returns to the same place and Newer/Older walk the runs. A run's page is titled by its task (the browser tab too), with one line of facts and the rest under Details; one line per step, and a failed step says why in plain words; the screenshot marks where the agent tapped (each step now records the screen size its coordinates are measured on — points on iOS, not the screenshot's pixels); recording and log open in a side panel; ←/→ step through screens, J/K move between runs, Esc closes then goes back; extra actions under More; a notice when a run you started finishes while you are elsewhere. **Verified on the farm 2026-09-27** (build `1ea7c9c`, headless Chrome signed in as the farm admin, 0 exceptions, 0 console errors, 0 failed requests): tabs and their addresses, one line per run, the filter kept in the address and Esc returning to it, Newer / Older and J / K in the list's order, the task as the tab title, Details collapsed, every failed step in words ("There was no text field ready to type into."), the tap outlined and dotted exactly on "Search Settings" on a real Android screenshot, the recording and log panel, More, and the finish notice arriving on Fleet with an Open that goes to the run. **Not verified on hardware:** `action.screen` on a new run — the one run started was refused by the model provider before its first step (D54); tests cover it. |
| C6 | Saved AI tests | **Shipped** | #205, #214 | 2026-09-26 on the farm (Groq `qwen/qwen3.8-27b`, Cuttlefish): a saved test ran on demand against `io.appium.android.apis@latest` and passed; its history shows each run. #214: a saved test with no region (what the console saves on a one-region farm) now resolves one per run. `ai_tests` (migration 062): name, prompt, mode, the app package it is about; Run = `<package>@latest`; last 10 verdicts on the row; archive keeps history **2026-09-27 (#224):** a saved test can be edited. The edit box starts from the whole task (`GET /v1/ai/tests/:id/prompt`, the twin of the run's read-back), and a task that still holds `••••` is refused at every door — New run, Save as test, Edit — so the mask can never be saved over a PIN and typed into the app. On the farm 2026-09-27: all three doors answer 400 with the reason and queue nothing, a refused edit leaves the task as it was, and Edit on a saved test with a hidden value fetched the whole task into the box. |
| C7 | Exploratory run on upload | **Shipped** | #205, #214 | 2026-09-26 on the farm (Groq `qwen/qwen3.8-27b`, Cuttlefish): uploading API Demos 6.0.17 answered 201 with `aiRuns` and the saved test ran against THAT build id (`trigger=upload`) and passed. `run_on_upload` on a saved test: a NEW build of its package (not a re-upload) queues it against that build id. Best effort — an upload never fails for AI; the answer carries `aiRuns` / `aiRunsSkipped`; `mfarm app upload` prints them |
| C8 | AI failure diagnosis | Merged — **failed on hardware, fixed in #214** | #207, #214, #215 | 2026-09-26 on the farm (Groq `qwen/qwen3.8-27b`, Cuttlefish): a 500 — the request was 17.5k tokens and Groq's free tier refuses any over 7k (413), and a model error escaped as "Internal error". #214: a 503 saying what the provider said, nothing billed; `MFARM_AI_MAX_INPUT_TOKENS` trims oldest log lines first. Re-verify after deploy. `POST /v1/ai/diagnoses {sessionId}` (migration 063): the reported failure, last 40 WebDriver commands, the last 250 logcat lines, the last screenshot and any AI steps → one structured call → app_bug / test_bug / environment / unknown + evidence + fix. Billed from the same budget; kept, so it is shown rather than re-bought. "Explain this failure" under every failed result 09-26 after #214: the 503 and the input budget work on the farm; one diagnosis then failed inside Groq's strict JSON mode (`json_validate_failed`) — the same request parsed on 2 of 2 re-sends, so #215 asks once more. |
| C9 | Export as script | Merged — **defect fixed in #214** | #208, #214 | 2026-09-26 on the farm (Groq `qwen/qwen3.8-27b`, Cuttlefish): both files generated, but the Settings "Display" tap exported as `id=android:id/title` — an id every row shares, so the script taps the first row. #214: a step records which locators are unique on its screen; only those are used. `GET /v1/ai/runs/:id/script?lang=webdriverio\|python`: each step now records the element it landed on (`action.target`); locators best-first (id → accessibility → text → marked FRAGILE coordinates); auth by header exactly as `examples/` do; ends in a TODO assertion, never a fake one. Generated files are parse-checked in tests (TypeScript + Python `ast`), including a hostile prompt |
| C10 | Share an AI run | **Shipped** | #208 | 2026-09-26 on the farm (Groq `qwen/qwen3.8-27b`, Cuttlefish): a passed run's result link opened anonymously with the task, verdict and every step's screen. "Share" on a passed/failed AI run → the existing result link; the public page adds the task, verdict and every step with its screen (`/v1/shares/:token/ai-steps/:n/screenshot`, scoped to that run). **Typed text is never sent** — only its length |
| C11 | Named secrets | **Shipped** | #228, #229 | **Verified on the farm 2026-09-27** (build `e50188f`, a real phone): saved from the console, a run typed `{{NOTE}}` into Settings' search and passed; the model's verdict said the field showed "the value (redacted in the screenshot)"; nothing kept held the value; the kept screenshot shows the field painted over; removed through the confirmation. The first try found D55 — the model read the value off the screenshot, fixed in #229. ADR-0045, migration 064. `PUT/GET/DELETE /v1/ai/secrets/:name` — values in, names out, never read back by anyone; sealed with AES-256-GCM under a key derived from the signing key, bound to org and name. The model is told `{{NAME}}` exists and types the placeholder; the runner fills it in at the device and hides any value from the element list and everything recorded. A run or saved test naming an unsaved secret is refused at the door. Export as script writes `secret("PIN")`, read from the environment. Console: AI testing › Secrets; New run offers the names and its example writes `{{PASSWORD}}`. |
| C12 | Cheap AI runs | **Verified on hardware** | #231–#235 | **1a (fewer calls):** one call may name up to 6 actions on the screen it saw, each recorded as its own step and only the first billed; `type_text` names its field and taps it, so a form field is no longer two calls; the loop waits for the screen to settle after every action; Android permission prompts and "isn't responding" are answered by rule (recorded, model `rule`, unbilled; left to the model when the task is about permissions); `finish` carries `expect`, checked on the screen for up to 5 s — a pass the screen does not show is refused, and on Pro it replaces the confirm call. A later action in a call finds its element again by id/label/text on the screen as it is then, or is not done. Unit suite `ai-agent.test.ts`; every behaviour was checked by planting its bug. **1b (smaller calls):** a call is sent the screenshot only when it helps — the first turn, after a turn that failed, was refused or changed nothing (and the prompt says it changed nothing), when confirming a verdict, when a tappable control has no name the list can show — and otherwise the element list alone; when sent it is scaled to 768 px on its long side (`shrinkPng`: ~350 image tokens on Claude instead of ~3,400 for a 1080×2400 screen), except on a screen the list cannot read (canvas, games), where the model taps by pixel and gets it full size. The run keeps the full screenshot as evidence either way. History: the last 15 steps word for word, a count of the rest. **1c (the right model, the real price):** a call is billed from its measured tokens × its model's list price × 3, up to the paisa (`pricing.ts`: Haiku 4.5, Sonnet 5, Opus 5, Opus 5.5, Groq qwen3.8-27b; an unknown model is billed as Sonnet 5 and the boot log says so; `MFARM_AI_PRICES` names others); diagnoses too; the console quotes an estimate of a typical call. `MFARM_AI_STRONG_MODEL`: the Pro plan and the call after two turns in a row went wrong go to a stronger model, every other call to `MFARM_AI_MODEL`; Haiku is not sent `effort` or adaptive thinking. **First hardware eval (2026-09-27, Groq qwen3.8-27b): every run died — D56**, `400 tool_use_failed` once the model was invited to call several tools a turn; the calls that ran cost ₹0.51–0.65 each at measured price (was ₹4) with 2.1–2.9k input tokens. Fix: `MFARM_AI_PARALLEL_TOOLS` (off for openai-compatible servers), and an unreadable tool call is asked for again with one tool an answer. **Re-run after #234 (2026-09-27): 3 of 3 passed** — API Demos' form 7 calls / ₹4.33 / 174 s, Settings search 2 / ₹1.19 / 53 s, Android version 4 / ₹2.56 / 138 s (₹8.08 for what the flat price billed at ₹52; the seconds are Groq's free-tier rate limit). **`fill_form`**, for one-action models: a whole form and its button in one call, run as the steps it stands for — the form task's name, password and OK become one call — **verified on the farm: that task's model-driven run went from 7 calls (₹4.33, 174 s) to 5 (₹3.07, 106 s)**. Phase 2 is C13 |
| C13 | Saved routes, replayed | **Verified on hardware** | #236 | Migration 065 `ai_test_plans`. A run of a saved test that PASSES with an `expect` is kept as a route: the steps that worked, each with the element it landed on and the locator that named it alone (`ai/plan.ts`); none is kept when a step could not be found again for certain (a bare coordinate, an element nothing named alone). The next run replays it with no model — each element found by that locator and waited for while the screen loads, secrets typed from their names, rules still answering prompts — and passes when `expect` is on the screen: **0 calls, ₹0 AI**. Where a step's element is gone (a renamed button) the model takes over from there, told what the route did, and a pass is the next version. An edited task does not replay its old route (`prompt_sha256`); one-off runs keep none. Steps say `replayed` / `by rule`; the run's details name the route version. 20 tests (pure, loop and DB), 11 planted bugs all caught. **Verified on the farm 2026-09-27** (`e616e09`, Groq qwen3.8-27b, `ai-eval.mjs SAVED=1`): API Demos' form — run 1 by the model, 5 calls, ₹3.07, 106 s; run 2 **replayed its 6 steps with 0 calls, ₹0, in 31 s**. Settings search — run 1, 4 calls, ₹2.53, 72 s; run 2 **0 calls, ₹0, 17 s**. **Gap found:** the third task's run 2 was refused at the door (`503 ai_not_ready`) because Groq's daily allowance was spent — but a saved test with a route needs no model to replay. **Fixed** (same day): with the model down, a saved test with a route is let in, claimed ahead of runs waiting for the model, never given up, and keeps its Run button (`route vN` chip); the devices and the budget still decide. **Then (same day):** scroll-search in replay (down only, at most 3, until the list stops moving; not kept as route); a per-test switch `replay` (migration 066) — off, the AI drives every run (exploratory), routes still kept; and the run page's "Route repaired: version 1 → 2" card listing what changed step by step (`diffRoutes`). 11 planted bugs, all caught. **On the farm after `cd1a251` (2026-09-27, lab 18:32–18:46 UTC):** four runs of the two routed eval tests all replayed with 0 AI calls on the new code; then, with Groq's daily allowance spent (model readiness red), a routed saved test was **accepted (201) and passed by replay — 6 steps, ₹0** — the #238 fix, live. Scroll-search and the repair diff did not arise (no app changed) and rest on their tests. |

## 4. Open questions and what would change them

- **Real cost per step.** Unknown until measured on the farm. The first 20 real runs set the price.
- **Which model.** Defaults to `claude-opus-5` for both profiles (effort `low` for Flash, `high` for
  Pro), overridable by `MFARM_AI_MODEL`. A cheaper model for Flash is a pricing decision for the
  owner, not an engineering default.
- **Turning it on.** `MFARM_AI_API_KEY` in `deploy/.env` on the control plane (runbook: "Turn on AI
  runs"). Unset, `POST /v1/ai/runs` answers 503 and the runner never starts — every farm is AI-off
  until its owner opts in. The key is provider-agnostic: `MFARM_AI_PROVIDER` picks the wire protocol
  (`anthropic`, or `openai` for any OpenAI-compatible endpoint) and `MFARM_AI_BASE_URL` a gateway.
  `ANTHROPIC_API_KEY` still works as a fallback.
- **Determinism.** AI runs are not a CI gate. The console says so; C9 is the path to a gate.
- **Verifying without a paid key (2026-09-26).** The owner wants C2–C10 exercised on the farm before
  paying for model calls. The first key tried (Gemini, prepaid project) was valid but out of credit —
  402 on every current model; 2.5-series ids answer 404 to new users. GitHub Models, which #213 named
  here as a free path, is NOT one: it was retired 2026-07-30 and `models.github.ai` now answers
  `200 OK` in plain text to every path. What worked is **Groq's free tier** with `qwen/qwen3.8-27b`,
  its only model that takes an image and tools: ~0.8s per model call, but **7,000 input tokens a
  minute** and ~4.4k counted per step, so about one step every 35s and **one run at a time**
  (`AI_MAX_CONCURRENT_RUNS=1`) — two at once starved each other into `model_error`. Runbook: "Turn on
  AI runs". ****2026-09-27: a third ceiling, and this one refuses rather than waits — 1,000 OUTPUT tokens a minute (OTPM), and an uncapped request is assumed to want 1,748, so every call was refused (D54, fixed in #226: the adapter learns the limit from the refusal and asks for 500).** The day's real ceiling is 200,000 tokens (TPD)** — about 45 steps; one afternoon of
  verification used all of it, and the next call is refused for ~45 minutes (a wait the retry does
  not sit through). Caveat: a free model's token counts do NOT calibrate the price of the model we
  will sell on.
- **Nothing is started that cannot finish (ADR-0044, 2026-09-26).** A run used to take a device and
  only then discover the provider was capped. Now every model call feeds a health tracker, a fallback
  provider can serve while the primary cannot, `GET /v1/ai/readiness` is the go / no-go (model,
  devices, budget) that the console's buttons and every door apply, uploads' runs wait for a provider
  to return, and the runner probes a recovering provider with one tiny request before taking a device.
- **Named secrets — built (C11, ADR-0045, 2026-09-27).** Masking (D52) finds a secret by the label before it
  ("pin : …"), so a secret written without one is shown, and the model still sees every value. The
  real fix is a secret the task names — `{{PIN}}` — kept out of the task text and never sent to the
  model, filled in only when the agent types it. Proposal 17 of the 2026-09-27 console review, the one
  it deferred; it changes what is stored and what the model is told, so it gets its own ADR and PR.
- **Flash and Pro on a non-Anthropic provider are the same model.** `effort` is Anthropic-only and is
  dropped by the `openai` adapter, so the only Pro difference there is the plan step and the verdict
  re-check. Open: a separate Pro model id before Pro is sold on such a provider.
