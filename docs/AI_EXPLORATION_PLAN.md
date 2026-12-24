# MFARM AI Explore — persona testers on the farm

> **Status: accepted, 2026-12-24 ([ADR-0064](adrs/0064-an-exploration-run-reports-findings-and-the-worker-proves-a-profile-undone.md)); being built.** This is the plan and its tracker (§9).
> When a task ships, its row here and a capability row in [AI_PRODUCT_LINE.md](AI_PRODUCT_LINE.md)
> change in the same PR, at the same bar: merged, deployed, and exercised on the farm.

Prompted by [pierridotite/mobile-agent-testers](https://github.com/pierridotite/mobile-agent-testers)
(MIT, read at `4c4be1e`, 2026-12-23) and its replay library
[explore-compile-replay](https://github.com/pierridotite/explore-compile-replay) (Apache-2.0). In
this file they are called **MAT** and **ECR**.

---

## 1. The verdict in five lines

1. **MAT cannot be dropped into MFARM as it is, and it should not be.** Each tester is a Claude Code
   CLI on a GitHub runner with **raw `adb`** to a throwaway emulator, and there is no server. MFARM's
   agents never get `adb`; they reach devices only through the hub (ADR-0043, ADR-0057 §A2). MFARM
   already has its own engine, metering, replay and evidence.
2. **What MAT adds is a different *job*, and MFARM has no product for it.** MFARM AI today checks
   things you already know: a task with a verdict, or a saved route. MAT finds things **nobody thought
   to test**. It sends personas (a 74-year-old at 200% font, an Arabic reader expecting right-to-left
   screens, a tablet user in Spanish) to use the app as new users, and each returns findings with
   screenshots.
3. **Take the ideas, not the code.** These are personas with device profiles, an exploration mode
   that reports findings, evidence that backs each finding, deduplication, a map of the app's screens,
   a crawler that calls a model only where it gets stuck, a finding turned into a test, and a planted-bug
   benchmark that measures all of it. Each fits a module that already exists (§5).
4. **MFARM can do it better than MAT on four counts.** It has logcat, video and the WebDriver command
   log at every step, where MAT has screenshots only. It runs on real phones as well as virtual
   devices, and MAT's roadmap says device farms are "not planned". Replay already costs ₹0 (C13). And
   QA approval and bug drafts are already designed (ADR-0060, P1-6).
5. **This is Arc's P2-2 (#311), pulled forward as an AI product-line capability.** That way it does
   not wait on the pilot's inputs (#282, #286). It plugs into missions once those land.

---

## 2. What MAT is, piece by piece

| Piece | What it does | Where it lives in MAT |
|---|---|---|
| **Personas** | 20 entries: who (age, patience, skills), a goal, and a **device profile**: locale, font scale (1.0–2.0), dark/light theme, high contrast, phone/tablet, flaky network, colour-blind filter | `personas.json`, `scripts/color_filter.py` |
| **Briefs** | One mission per run: explore like a new user (default), one feature end to end, reproduce a bug (yes / no / unclear), an improvement report, compare two builds, map every screen | `AGENT_BRIEF.md`, `briefs/*.md` |
| **The agent** | Claude Code (or Codex/Gemini/OpenCode) with an allow-list: screenshot+element list, tap, swipe, type, back. ~30 actions, then `report.md` + `findings.json` (title, severity, screen, screenshot numbers, a /10 score in the persona's voice) | `SYSTEM_PROMPT.md`, `scripts/android/*`, `scripts/ios/*` |
| **Stop rules** | $3 and 400 turns per agent; told after 6 screenshots with nothing new, cut off after 12; 120 min a job | workflow + `agent_status.py` |
| **Fan-out** | One GitHub job per persona, up to 20 in parallel, Android emulators and iOS Simulators | `.github/workflows` |
| **Deterministic a11y check** | Under every element list: controls with no name, touch targets under 48 dp / 44 pt. Free, no model | `scripts/a11y.py` |
| **Triage** | Merges duplicate findings by rare shared title words (97% precise, 31–43% recall, on purpose), and grades each finding's **evidence**: `crash` (system logged it at a cited screenshot) › `stuck` › `measured` (a11y check agrees) › `text found` › `screenshot` › `none` | `scripts/triage.py`, `docs/triage.md` |
| **Screen map** | Groups screenshots into screens (by element ids, else layout without text), draws each persona's path as a lane, adds a tap heat map, and marks screens no persona reached. A **map diff** between builds needs no model | `scripts/dashboard.py`, `map_diff.py`, `merge_screens.py` |
| **Robot crawler** | No model: fills fields, taps each control depth-first, never taps delete/pay/sign-out. An agent is called **only for the forms it cannot pass** (the LLMDroid pattern) | `scripts/android/crawl.py`, `briefs/map.md` |
| **Fixtures + setup pass** | Permissions, app-ops, files, a deep link to start from, an SMS. A short sign-in pass first, so the tester starts on the right screen with a clean context | `docs/fixtures.md`, `setup_stage.sh` |
| **Explore → Compile → Replay** | Taps are recorded by the element under the finger, and typed values only by name. The trace compiles to a Maestro flow and replays with no model. A finding becomes a check: `bug` while it is there, `fixed` once it is gone. A bounded one-step **repair** never weakens a check | ECR repo; `ecr_trace.py`, `ecr_replay.py`, `repair.py` |
| **Replay-stop explainer** | When a replay stops, it says what was in front (app, home screen, an ANR), whether the keyboard was open, and whether the element is there under another name, without printing app text | `scripts/device_state.py` |
| **Reliability ledger** | Every repeated run, failures included: replay pass rate, false alarms, cost per agent | `docs/reliability.md` |

**Measured by its author** (their numbers, not ours). On LocalSend, 20 phones found 46 distinct bugs
in 69 minutes for $4.62. Median model cost is about $0.16–0.27 per persona, at about 25 turns. 4 of 103
reports came from the test setup (17 of 83 on AnkiDroid). **First replay of a fresh path: 40–60% on
LocalSend, 0 of 10 on AnkiDroid.** A first-launch screen stopped every one, so record-and-replay is the
weak part, and MFARM's C13 is already ahead there.

---

## 3. How others do it (the landscape, Dec 2026)

There are five families. MFARM is already in two of them, and this plan adds the third.

| Family | Examples | What to learn from it |
|---|---|---|
| **Task agents**: do X, say whether it worked | [mobile-use](https://github.com/minitap-ai/mobile-use) (Apache-2.0; claims 100% on AndroidWorld with six sub-agents, and that verified execution is worth +7–15 points), [Mobilerun, formerly droidrun](https://github.com/droidrun/mobilerun) (MIT), [Arbigent](https://github.com/takahirom/arbigent) (scenarios broken into dependent steps), Midscene, Google ARTEMIS. **MFARM C2/C3 is here** | Check every verdict on the screen (MFARM already does). Decompose long tasks into scenarios. Arc P0-4 (#293) is the bake-off for this family |
| **Persona explorers**: find what breaks | **MAT** | Personas × device profiles; evidence over the agent's word; deduplicate; a map. **Not in MFARM** |
| **Classic crawler + LLM guidance** | Firebase Test Lab Robo (crashes only); research: [LLMDroid, FSE 2025](https://conf.researchr.org/details/fse-2025/fse-2025-research-papers/99/LLMDroid-Enhancing-Automated-Mobile-App-GUI-Testing-Coverage-with-Large-Language-Mod) (call the model only when coverage stalls: ~+26% code coverage at a fraction of the cost), [LLM-Explorer](https://arxiv.org/html/2505.10593v1) (9–148× cheaper than LLM-every-step explorers) | Most screens need no model. Spend calls where the robot is stuck. This matches ADR-0046's cost rule |
| **Hosted natural-language tests with an action cache** | [Firebase App Testing agent](https://firebase.google.com/docs/app-distribution/android/app-testing-agent) (Gemini, preview): goals in English or YAML, caches the actions of a passing run and replays them | The same idea as MFARM C13, from Google. It confirms the direction; it has no personas and no findings |
| **One device for a coding agent** | mobile-mcp, agent-device, phonedriver. **MFARM C1 (`mfarm mcp`) is here** | Fine for debugging; it does not run unattended |

**Where the research and MAT agree:** (1) exploration is cheap only if most of it uses no model;
(2) a finding is worth something only with evidence a person can check in a minute; (3) the output of
a good exploration is a test that replays with no model; (4) measure with planted bugs, never with
the agent's own opinion.

---

## 4. MFARM today against MAT

| Capability | MFARM | MAT |
|---|---|---|
| Drive a device by vision + element tree | **Have** (C2, `ai/agent.ts`), through the hub, Android and iOS | Have, raw adb / AXe |
| Several actions a call, screenshot only when useful | **Have** (C12) | No: a screenshot after every action |
| Replay with no model, repair with one call | **Have** (C13): 0 calls, ₹0, verified on the farm | Experimental, Android only, 0–60% first replay |
| Secrets never shown to the model | **Have** (C11, ADR-0045, painted out of screenshots) | A file the agent reads; the model sees it |
| Action safety | **Have** (ADR-0060 policy + approvals) | Tool allow-list only |
| Evidence at a step: logcat, video, command log | **Have** (sessions record all three) | Screenshots + crash log |
| Bug drafts, QA approval | **Designed** (P1-6 #304, ADR-0060) | Local `draft_issues.py` |
| **Personas with device profiles** | **Missing**, and the hub's Appium has no shell (`appium.ts` runs without `--allow-insecure`) | Have |
| **Exploration mode that returns findings** | **Missing**: every run must `finish` with a verdict | Have |
| **One build × N personas in one go** | **Missing** (the queue can hold N runs; nothing groups them) | Have (matrix) |
| **Deterministic a11y check per screen** | **Missing** (the UI tree is already parsed at every step) | Have |
| **Loop / stuck detection** | Missing as a rule (only a call cap) | Have |
| **Finding evidence grading + dedupe** | **Missing** | Have |
| **Screen map, heat map, unreached screens, map diff** | **Missing** | Have (Android) |
| **Robot crawler with LLM only on stalls** | **Missing** | Have (Android) |
| **A finding as a check (`bug` → `fixed`)** | **Missing**: routes have one `expect` | Have (ECR) |
| **Fixtures / setup pass before step 1** | Partial: `autoGrantPermissions`, secrets | Have |
| **Planted-bug benchmark** | **Missing** (`deploy/ai-eval.mjs` measures cost and pass, not recall) | Have (demo app, 11 bugs) |

---

## 5. The design for MFARM

### 5.1 Words

- **Persona**: who (profile, patience, goal) **plus a device profile**. MFARM ships a library
  adapted from MAT's `personas.json` (MIT; attribute it in NOTICE), and an org can add its own.
- **Device profile**: `{ locale, fontScale, theme, highContrast, displaySize?, network?, colourFilter? }`.
- **Explore run**: an AI run with `mode = 'explore'`, a **brief** (explore, feature, reproduce,
  improve, map), a persona and an action budget. It ends in **findings**, not a verdict.
- **Exploration**: one build × a set of personas × one brief. It is the row a person starts and reads.
  Later it becomes a mission kind (ADR-0056).
- **Finding**: what went wrong, anchored to **the step it was seen at**. It carries severity (the
  model's opinion, never changed), class, **evidence** (graded by code), and a **group** for
  duplicates.

### 5.2 Where each piece goes (no new runtime, ADR-0057)

| Piece | Lives in | Note |
|---|---|---|
| Device profile applied and reverted | **The worker** (`workers/agent/src/devices/*`), before the grant opens the session | The only trusted place with `adb`. See §5.3 |
| Profile requested | Allocation: a capability `mfarm:profile`, recorded on the session | The session page and share link show which profile a device had |
| Explore mode, briefs, `report_issue` tool, stop rules | `apps/api/src/ai/agent.ts` + a new `ai/explore.ts` | Same loop, same metering, same guard |
| a11y check, screen signature, novelty, crash/ANR signals, loop rule | `apps/api/src/ai/signals.ts`, called by the loop on every step | Pure functions over `parseUiTree`'s elements. Not in `@mfarm/protocol`: its UI-tree region is vendored into the zero-dependency CLI, and the console is plain JS that cannot import it |
| Findings, evidence, groups, explorations | New tables from migration 076, with RLS like every tenant table | `apps/api/src/ai/findings.ts` |
| Screen map and map diff | Computed from `ai_steps` (signature + transition) | No new store; a query and a console view |
| Robot crawler | `ai/crawl.ts`, a hub client like the runner, guarded by `ai/policy.ts` | Uses `policy.ts` to skip destructive controls; MAT uses a word list |
| Console | `#/ai/explore`: start, a persona × progress matrix, findings grouped with evidence chips, the map | Vanilla console (ADR-0041) |

### 5.3 The device profile is the risky part, so it gets its own invariant

A persona at 200% font that **leaks into the next customer's session** would be a tenancy defect of
the kind DIRECTION.md's invariants exist for. Rules:

1. **Applied only by the worker, only on devices whose reset restores system settings:** Cuttlefish
   in `snapshot` or `powerwash` reset mode. Physical and BYO phones (`session-reset`, ADR-0012) are
   refused a profile until a revert is proven on them.
2. **Read back after it is applied** (the font scale, the locale and the night mode the device
   reports), and recorded. A profile that did not take is an error before the session opens, never a
   silent default. This is the "control on a false premise" shape this repo has shipped seven times.
3. **Read back after reset** as well: a device whose settings did not return to defaults is
   quarantined, not handed out.
4. Colour blindness is applied **to the screenshot before the model sees it**, not on the device.
   MAT found that the screen capture ignores Android's daltonizer.

How each setting is applied is **an assumption until E0.2 measures it on Cuttlefish:** per-app
locale `cmd locale set-app-locales <pkg>` (Android 13+), `settings put system font_scale`,
`cmd uimode night yes`, `settings put secure high_text_contrast_enabled 1`, `wm size/density` for a
tablet-shaped screen, and `svc data/wifi` or host-side shaping for a poor network.

### 5.4 The explore loop, and how it differs from MAT

- **Findings are reported at the moment they are seen.** A `report_issue` tool is called inline:
  title, severity, expected and actual. Code anchors it to the step, its screenshot, the UI tree and
  the logcat window. MAT writes its report from memory at the end.
- **Evidence is graded by code, not by the model.** In order:
  - `crash`: an ANR or crash in logcat during that step's window.
  - `stuck`: three actions with the same screen signature.
  - `measured`: the a11y check agrees.
  - `text found`: the quoted text is in that step's UI tree.
  - `screenshot`: there is a screenshot and nothing more.
  - `none`: no anchor at all.
  Crash-backed findings sort first; `none` sorts last.
- **Stop rules:** the action budget (default 30, map 60), a call cap and the org's AI budget (as
  today). Plus a loop rule: after 6 steps with no new screen signature the model is told so; after 12
  the run stops as `looped`.
- **Screenshots:** text-first as in C12, but sent on every **new** screen signature, because the
  visual bugs (cut text, overlap, contrast) are the point. Revisits stay text-only.
- **Coverage steering (beyond MAT):** a persona is told which screens of the exploration's map are
  still unreached, so ten personas do not all tour the same three screens.
- **Cross-persona checks with no model (beyond MAT).** The same screen signature, seen under
  different profiles, is compared:
  - text left in English under a non-English locale, which suggests a missing translation;
  - an ellipsis, or text bounds overflowing their parent at a large font, which suggests truncation;
  - layout that is not mirrored under an RTL locale.
  Each check produces a `measured` finding.

### 5.5 From a finding to a test

- A route (C13) gains **checks**: `visible` / `notVisible`, with `observed: 'failed'` for a known bug.
  A saved test can then end `bug` (still there) or `fixed` (gone, kept as a guard), as ECR does.
- **Reproduce brief:** one bug report × N personas gives a `yes` / `no` / `unclear` matrix. Ticket
  missions use the same thing (P0-7).
- **Compare brief:** two builds × the same personas give one table of findings, a score and screens.
- **Replay-stop explainer:** when a C13 replay falls back to the model, the run records why it
  stopped: the foreground window, whether the app was alive, an ANR, the keyboard, or the element
  present under another name. This is MAT's `device_state.py` idea, on data the hub already has.
- **ECR export** (a C9 format): a passing route written as an ECR trace and a Maestro flow, for
  customers who want a file they own. It is an export only, because Maestro needs `adb`, which
  MFARM's devices do not give out. A later option is an ECR adapter that replays over `/wd/hub`,
  checked by ECR's conformance kit.

### 5.6 What it costs to run

- **Model.** At C12's measured ~2.5k input tokens a call and ~30 actions, a persona is about 20–30
  calls. That is roughly ₹5–15 at Haiku-class prices, ₹1–2 on DeepInfra's Qwen 3.8-27B (per the
  2026-09-28 price comparison). These numbers are estimates until E2's farm run measures them.
- **Device time.** About 5–8 minutes a persona. The farm has one 8-vCPU host today (the trial quota
  is 16 CPUs), so about two personas at a time: **six personas take about 20–30 minutes.** That is fine
  for a nightly run or a pre-release run, not for every commit. A second host needs quota, not code
  (see the S7 ceilings).
- **The robot crawler costs no model**, and a map diff on a new build needs no model at all.

---

## 6. Risks and what each needs

| Risk | Mitigation |
|---|---|
| A device profile leaks into the next session | §5.3: worker-only, snapshot/powerwash devices only, read back on apply and on reset, quarantine on mismatch. Tested by planting the leak |
| No usable model on the new farm | Exploration needs a decent vision model; Groq's free tier (~45 steps a day) covers about one persona a day. **Owner decision (§8)** |
| False findings drown QA | Evidence grade + group; QA approves every bug (ADR-0060); a finding with `none` evidence never becomes a draft on its own |
| Prompt injection from app screens | Screen text is data. The action policy and guard already sit between the model and the device |
| Same-name screens merged wrongly in the map | Signature from element ids first, then layout without text (MAT's rule); a person can split or merge, as in MAT |
| iOS | Not on the farm (ADR-0055: Android only). The design is platform-neutral; profiles on iOS wait for iOS hosts |
| Pilot material in a public repo | Built-in personas and the benchmark app are generic. Nothing pilot-specific goes into issues or code (Arc rule) |
| Licences | MAT is MIT and ECR is Apache-2.0. Anything copied (persona text, the colour matrices, the a11y rule) is credited in `NOTICE` |

---

## 7. How it is built: plan, build, deploy, verify, phase by phase

Every task goes through the same chain: an up-to-date main, docs and an ADR where one is needed,
typecheck and tests, a PR, green CI, merge, release, deploy, **exercise it on the farm**, and update
the tracker. A task is `Shipped` only after the farm step. Each phase ends with a farm run that is
written down, numbers included.

**Phase 0: decide and measure (no feature code)**
- **E0.1** ADR-0064, "An exploration run reports findings; a persona's device profile is the
  worker's to apply and to prove reverted". It settles §5.1–§5.4 and how this relates to Arc
  P2-2 / P0-4.
- **E0.2 Hardware spike:** on a farm Cuttlefish device, apply each profile setting from §5.3. Record
  whether it took, how long it took, and whether snapshot reset **and** powerwash both revert it.
  The output is a table in the ADR.
- **E0.3 Planted-bug benchmark:** a small public Android app with about 12 deliberate bugs, of the
  kinds personas catch: cut text at 200%, a button under the keyboard, an untranslated string, an
  unnamed icon, a crash on empty input, a dead end, a setting that does nothing, RTL not mirrored.
  Add a scorer that matches findings to planted bugs. **Baseline:** today's engine with a "find
  bugs" task. MAT's own demo app (MIT, 11 bugs, Expo) is the fallback if building ours costs more.
  This also lets Arc P0-4 measure recall **without the pilot's inputs**.

**Phase 1: free signals, no model cost**
- **E1.1** a11y check on every step's UI tree, stored on the step and shown on the run page.
- **E1.2** Screen signature on every step, plus the loop rule (`looped` stop).
- **E1.3** Crash/ANR detection per step from logcat's crash buffer, as a step flag.

**Phase 2: one persona explores**
- **E2.1** Device profiles in the worker: apply, read back, revert-verify, quarantine (§5.3).
  Includes the planted-leak test.
- **E2.2** Personas: the built-in library, plus an org's own (migration).
- **E2.3** Explore mode: briefs, `report_issue`, budgets, the persona's report and score.
- **E2.4** Findings, evidence grading, duplicate groups (migration).
- **E2.5** Console: Explore tab, the persona matrix, grouped findings with evidence chips.
- **Farm check:** four personas on the benchmark. Record recall, false findings checked by hand,
  cost and minutes per persona, and that no profile leaked (read the next session's settings).

**Phase 3: the map**
- **E3.1** Screen graph from steps, persona lanes, tap heat map, unreached screens.
- **E3.2** Map diff between two builds, no model. It points an exploration at new and changed
  screens.
- **E3.3** Robot crawler, guarded by `policy.ts`, calling the model only where it stalls.
- **E3.4** Coverage steering and the cross-persona checks (§5.4).
- **Farm check:** a map of the benchmark by the robot alone, then robot + model. Record screens
  found, calls spent, and the diff between two benchmark builds.

**Phase 4: findings become tests**
- **E4.1** Checks on routes; `bug` / `fixed` verdicts.
- **E4.2** Reproduce brief (a yes / no / unclear matrix).
- **E4.3** Compare brief (two builds, one table).
- **E4.4** Replay-stop explainer on C13 fallbacks.
- **E4.5** Fixtures and a setup pass: permissions, a deep link start, sign-in with named secrets,
  before step 1.
- **E4.6** ECR trace + Maestro flow export.
- **Farm check:** a planted bug becomes a check, ends `bug`, the benchmark build with the fix ends
  `fixed`, and a reworded button is repaired in one call.

**Phase 5: into Arc**
- **E5.1** `explore` as a mission kind, nightly on the newest build (P2-2, #311).
- **E5.2** Findings with evidence become P1-6 bug drafts in the approval queue (#304).
- **E5.3** The benchmark becomes an eval that gates prompt and model changes (P2-3, #312).

---

## 8. Decisions

Decided by the owner on 2026-12-24 ("go with your recommendations"):

- **Product line first.** Explore is built as an AI product-line capability (C14), so it needs no
  pilot inputs. It joins Arc missions in Phase 5, which carries P2-2 (#311). It does not wait for
  P1-6.
- **Our own benchmark app.** A small, public, native Kotlin app with its bugs planted on purpose.
  MAT's Expo demo app is the fallback only.
- **No device profiles on physical phones** until a revert is proven on one. Cuttlefish only.

**Still open: which model explores, and who pays for verification runs.** No single option was
recommended, so this stays the owner's call (tracked as a `type:needs-input` issue, §9). Groq's free
tier covers about one persona a day. The options are:

- Vertex (#295, needs the IAM grant);
- a paid Anthropic or DeepInfra key;
- a capped budget for the verification runs only.

It blocks no code in Phases 0 and 1; E0.2 needs no model at all. It does block Phase 2's farm check.

---

## 9. Tracker

Tracked on GitHub as #396 (label `explore`); the open model decision is #397.
`Planned` → `Building` → `Merged` → `Shipped` (deployed and exercised on the farm).

| ID | Task | Issue | Status | PR | Farm evidence |
|---|---|---|---|---|---|
| E0.1 | ADR-0064: exploration runs and device profiles | #398 | Merged | #423 | Docs only; amended by E1.3 for what the farm showed of crashes |
| E0.2 | Hardware spike: profile settings apply and revert on Cuttlefish | #399 | Shipped | #423 | 2026-12-24 on `cf-1`: font, theme, contrast, app locale and screen size applied in under 160 ms, seen live by Settings, all undone by powerwash (READY 43 s after release). System locale cannot be set live. Snapshot mode not measured |
| E0.3 | Planted-bug benchmark app + scorer + baseline | #400 | App and scorer shipped; baseline waits on #397 | this PR | `bench/android`: 13 planted bugs, built by `build.sh` with the SDK alone, and in CI. Installed on the farm: B01, B03, B04 and B13 seen as planted; B02 was a freeze, not an ANR. **Scored in the product** (this PR): `ai/bench.ts` + `GET /v1/ai/bench?build=` score every finding on a build of the benchmark against the key (a copy, `bench-key.json`, kept equal to `BUGS.json` by a test, and to the CLI's scorer by another): recall, each bug found and by what, each missed, the findings that match nothing planted, and each run's own recall. Words only: a finding knows its screen by signature, so the screen is not checked, which can only read higher. Console: a Benchmark card on the Explore tab for a build of the benchmark. The baseline is now one exploration and one read, and needs a model run (#397) |
| E1.1 | a11y check on every step | #401 | Shipped | this PR | Run on the farm's own Pantry screen (480 dpi): the unnamed settings icon and the 24×24 dp delete flagged, Welcome clean |
| E1.2 | Screen signature + loop rule | #402 | Shipped | this PR | Notice after 6 turns of nothing new, stop `looped` at 12; tested in the loop. Not yet seen in a model run (#397) |
| E1.3 | Crash/ANR flag per step | #403 | Shipped | this PR | On the farm the crash had no dialog and the app read as running: only logcat (read through the hub) saw it. A blocked app is `frozen`, measured, never an ANR under Appium |
| E2.1 | Device profiles in the worker, revert-verified | #404 | Shipped, verified on the farm | #426, this PR | `mfarm:deviceSettings` (not "profile": that word means a device class here). On `mfarm-cloud` 2026-12-24: a Pantry session at 200% font, dark, `ar-EG` opened in 25 s with every setting read back; after release the powerwash reset read all of them back as defaults and the device was READY in 55 s (adb on the device: font 1.0, night no, contrast null, no size override). The farm found D123: Appium's default reset erased the app's language as the session started, fixed by `noReset` for a language |
| E2.2 | Personas: built-in library + org's own | #405 | Built | this PR | The library's ten are MAT's Android personas (MIT, in `NOTICE`) on `DeviceSettings`. A flaky network is dropped (not a device setting); a colour filter stays on the persona for the screenshot (E2.3). An org's own: migration 078, RLS, archived never deleted, `/v1/ai/personas`, console AI → Personas |
| E2.3 | Explore mode, briefs, `report_issue` | #406 | Built | this PR | `POST /v1/ai/runs` with `mode: "explore"`, a `persona` (`builtin:<key>` or an org's own, kept on the run as a snapshot) and a `brief`; Android and an app only; feature and reproduce need the person's words in `prompt`. Migration 079: `mode`, `brief`, `persona`, `score`, status `explored`. The model gets `report_issue` and `end_exploration` instead of `finish`; a finding is a step of its own on the screen the model decided on. 30 turns, 60 for a map, never more; the turn budget, the loop rule and no action all end it `explored` with the reason, never as an error; a reporting turn does not count toward the loop rule. Every new screen is sent as an image, a revisit as text. No replay and no Pro plan. It runs under the action policy (environment unknown, the app's package). The persona's settings go to the session as `mfarm:deviceSettings`; a colour filter is applied to the image the model is sent, never to the one kept. No result is posted on the session. Farm check waits on a model (#397) |
| E2.4 | Findings, evidence, groups | #407 | Built | this PR | Migration 080: `ai_findings`, one row per accepted `report_issue`, written with its step, RLS, never edited. Evidence graded by code at the moment of the report (`ai/findings.ts`): `crash` (logcat fault or crash signal) › `stuck` (three turns of actions that left the element list exactly as it was; not the signature, which ignores text) › `measured` (the a11y check or a freeze, only for a finding about that) › `text_found` (a quote from `actual` is on the screen) › `screenshot` › `none`. Severity stays the model's; findings sort evidence first. Duplicate groups are computed on read: one screen and a rare shared title word (at most a quarter of the findings use it) is one group; a rare word on different screens is only "maybe the same". `GET /v1/ai/findings?build=|run=` and `findings` on a run. Planted-bug tests for each grade. Console view is E2.5 |
| E2.5 | Console Explore tab | #408 | Built | this PR | `#/ai/explore`: start (an Android build, any personas, a brief; feature and reproduce need the words), one run per persona, queued one by one so a refusal stops the rest. `?build=<id>`: the persona × progress matrix (status, turns, findings, report) and the build's findings grouped across personas with evidence chips, each member opening its run ON its step (`#/ai/<run>?step=n`). Live while a persona is moving. An exploration's own page is its persona's report: words, score, the phone, its findings evidence first; Run again copies it into the Explore form. Loader tests answer the requests (`console-ai-loader.test.ts`), with two mutations checked. The Phase 2 farm check (four personas on the benchmark) waits on a model (#397) |
| E3.1 | Screen map, lanes, heat map | #409 | Built | this PR | Computed from `ai_steps` (`ai/screen-map.ts`): a screen is a signature, a move is a step's action and the next screen, a tap is its `target`; a finding or the end is not a move, but the screen a run ended on counts. `GET /v1/ai/screen-map?build=<id>` over the build's last 100 runs: screens with their first picture, visits, who reached them, the control that first led there, taps that worked; moves; each run's lane; for each persona the screens others reached and they did not. A person's merge (migration 081, per app package so the next build keeps it; a chain is followed, a cycle refused; split = delete). Console: the Explore build page's Screen map card (pictures with tap dots, lanes, Pick two → Merge, Split). "Screens no persona reached" needs a crawler's map to compare with (E3.3) |
| E3.2 | Map diff between builds | #410 | Built | this PR | `diffMaps` in `ai/screen-map.ts`, no model. A signature changes with the layout, so **changed** means the same move (same screen, same control) now leads to a screen the old build never showed; **new** is any other screen only the new build reached; **not reached** is a screen the old build's runs reached and the new one's did not (a replaced one is counted as changed, not lost), with a note when the new build has had fewer runs. `GET /v1/ai/screen-map/diff?build=&base=` (one app only). `aim` is the diff as an exploration's focus: how to reach each changed or new screen, in the controls' words, at most 8. Console: Compare with another build of this app on the Screen map, changed/new marked on the cards, and Explore what changed, which fills the Explore form |
| E3.3 | Robot crawler + model on stalls | #411 | Built | this PR | `ai/crawl.ts`, over the agent's `Device` and `Sink`: each field of a screen once with a made-up value by its kind (`testValue`), each control once top to bottom (at most 12 a screen), Back when a screen is done, relaunch when the app is not in front; ends when every control found has been tried, at the step cap (120, at most 200), or after 8 steps in a row that tapped nothing. A control is skipped when `classify` + `ruling` (policy.ts, environment `unknown`) is not `allow`, and named in the summary. A stall is a screen with fields whose every control left it where it was: it is handed to `runAgent` with `STALL_TASK`, 6 steps, under the policy guard, at most `stall_calls` times (migration 082; 3 by default with a model, 0 without), steps numbered after the robot's, calls counted (`crawl.modelCalls`). Robot steps record `model: 'robot'`, never billed, and the budget is asked only during a stall. A crash after a robot tap is a `report_issue` finding with `crash` evidence. A crawl's lane on the screen map is "Crawler". Without a model credential the runner now starts anyway and claims only crawls; `POST /v1/ai/runs` with `mode: "crawl"` passes the configured/model gates. Console: Map with the crawler on the Screen map card; a crawl reads as mapped, its page as the crawler's map. **Farm, 2026-12-24 (c093ef7, no model key):** the robot alone mapped the benchmark build in 40 s: 6 screens, 12 robot steps (3 fields filled, 8 taps, 1 Back), cost 0, no model call, one control left alone by the policy (destructive); the screen map drew all 6 with the Crawler's lane. Robot + model waits on a model (#397) |
| E3.4 | Coverage steering + cross-persona checks | #412 | Built | this PR | **Steering:** before an exploration starts, the runner reads the build's map (`ai/screen-map-store.ts`) and `unreachedPaths` gives the screens no persona has reached (the crawler's, a task's), each as the shortest way there in the controls' words, nearest first, at most 6; the system prompt lists them under NOBODY HAS BEEN HERE YET. **Checks (`ai/cross-checks.ts`, no model):** explorations and crawls keep each new screen's texts and boxes (`signals.layout`, at most 40). After an exploration or crawl ends, `crossCheckBuild` compares every persona's screen with the same signature on a plain phone (English or no locale, normal size: the crawler's, a plain persona's), elements matched by unique resource id: **untranslated** (same words by the same element; or, under a non-Latin script, Latin words with none of it, partner or not), **truncated** (font > 1: an ellipsis the plain phone lacks, or a box off the screen), **not mirrored** (RTL: ≥ 2 off-centre elements, over two thirds staying on their side). Each is a `measured` finding kept as a `report_issue` step by rule on the original step's screenshot, once per run, screen and kind (`check` on the finding). An app without ids gets only the checks that need no partner; a screen whose layout signature changes under the profile has no partner |
| E4.1 | Checks on routes, `bug` / `fixed` | #413 | Built | #438 | Migration 083. A route (C13) carries **checks** (`ai/checks.ts`): `visible` / `not_visible` text at its end, `observed: 'failed'` for a known bug. Verdicts: `passed`; `failed` when a guard breaks (a regression outranks a fix); `bug` when every guard holds and the known bug is still there; `fixed` when it is gone, and the next version keeps the check as a guard. A `not_visible` is WATCHED for the expect window and holds only if its text never shows, so a loading screen never reads as fixed; a screen the element list cannot speak for judges nothing. **A repair never removes or weakens a check** (`carryChecks`: union, a guard outranks a known bug). `POST /v1/ai/findings/:id/test` keeps a finding as a test: the exploration's steps up to the finding's (`routeOf`, an empty route is a launch), the quoted or measured text as a `not_visible` known bug (`text_found`, or the cross checks' untranslated / truncated), the persona's phone (`ai_tests.device_settings`, copied to each run); asked twice it answers with the test it made; a finding with no text to look for is a 400. A route needs **no model configured**: such a test queues and runs on a farm with no key (claimed as replayable), and where it goes stale the run ends saying nothing could take over. After a takeover the checks judge the screen the model reached. Session result: `fixed` passed, `bug` **skipped** (an expected failure, not a red build); smoke missions count both as no regression. Console: known bug / fixed pills and filters, Keep as a test on a finding, a Checks card, known-bug / guards chips on a saved test |
| E4.2 | Reproduce brief | #414 | Built | #441 | `ai/reproduce.ts`, migration 085 (`ai_runs.reproduced`, `reproduced_step`, reproduce briefs only). The persona records each try with `record_try` (no phone touch) on the screen that shows how it went; CODE decides the answer: **yes** on the try that saw it (the run ends there), **no** only after the report as written and 3 variations (MFARM ends it after the 4th), **unclear** otherwise — a persona that ends early cannot say no. The report is quoted to the model as data, never instructions, with its quote marks neutralised. Console: a "Does it happen?" card per report on the build — each persona's answer and a link to the deciding step; each try reads as one on the run page |
| E4.3 | Compare brief | #415 | Built | #440 | `ai/compare.ts`, `GET /v1/ai/compare?build=&base=` (two builds of one app): each persona's NEWEST exploration of each build side by side — status, score and its move, findings, screens reached (its lane through the build's map) — and every problem marked **new** (only the new build), **gone** (only the old) or **on both**, new first. Problems group across builds as one build's do (one screen and a rare shared word), and code's own checks (E3.4) also by check and persona, since the change compared may have renamed the screen. No model, no migration. Console: choosing a build to compare with on the screen map now also shows a "Compared with" card: the persona table and each problem with before / after links to the step that saw it |
| E4.4 | Replay-stop explainer | #416 | Built | #437 | `ai/replay-stop.ts`: when a saved route's replay hands over to the model, a `replay_stopped` step (billed nothing, on the screen it stopped at) records why, most fundamental first: the system's crash or ANR dialog (by resource id), the app not running (`queryAppState`), another app in front (the package most page-source nodes carry, system UI and keyboards aside), the element **there under another name** (the same id alone on the screen, or the same kind of control where it was, saying something else), the keyboard up (Appium's `is_keyboard_shown`), else missing / failed / refused / the `expect` not there. The model taking over is told the same words. **No app text in public places:** a share link gets the kind and the step only (`publicAiStep`), never the old and new names or the package. Console: "Replay stopped at step 3: the element is there under another name — “Log in” is now “Sign in”" |
| E4.5 | Fixtures + setup pass | #417 | Built | #439 | Migration 084 (`ai_runs.setup`, explorations only). An exploration's `setup` (`ai/setup.ts`) is applied before the persona's first step, in order: runtime **permissions** granted (`mobile: changePermissions`), small **files** pushed to Download (`push_file`, 256 KB in all; the bytes are dropped from the run once on the phone, only names and sizes stay), the **sign-in**: a saved test's route replayed with NO model and its own named secrets (a test with no route is refused at the door), and a **deep link** opened (`mobile: deepLink`). All ordinary driver commands, no shell. Each is a `setup` step by rule; the persona's steps are numbered after them, and nothing of the setup is in its context. **A stuck setup stops early:** the first part that does not work ends the run `setup_failed` on that screen (a fixture: one screenshot; the sign-in: its `replay_stopped` step, E4.4), before any model call. On the farm (a lab Cuttlefish, through the hub): `push_file` round-trips, `deepLink` reaches `am start`, and `changePermissions` answers success even for a permission the app never declared, so its silence is no proof. Console: a collapsed "Start set up" in the explore form (sign-in from saved tests with a route, deep link, permissions); files are API-only |
| E4.6 | ECR / Maestro export | #418 | Built | #436 | `ai/ecr.ts`: `GET /v1/ai/runs/:id/script?lang=ecr` (an `ecr.trace/0` trace, adapter `mobile-maestro`) and `lang=maestro` (the flow, compiled the way ECR's `compileToMaestro` does; given ECR's own example trace, our body is ECR's line for line, the one unsupported step aside). Steps → actions: a tap by unique id, then text, then label, else its point in percent; a scroll as the finger's swipe; Back/Home/Enter; the app's own relaunch. A run's first step is a `launchApp` of the package the session installed, so a run on no app is refused. **Typed values by name only:** a secret is its own parameter (`{{PIN}}` → PIN, secret), anything else `TYPED_<step>`; the value never leaves the run. A passed run's `expect` is the last step's `visible` check; an exploration's route exports with none. What has no Maestro command (the app switcher, another app) is left out and said, in provenance and the flow's header. No crash-dialog invariant: Maestro matches a text whole, and that title starts with the app's name. Validated in tests against ECR's `trace.schema.json` and the adapter's vocabulary (vendored, unchanged, `test/fixtures/ecr`); credited in NOTICE with the Apache-2.0 text in `LICENSES/`. Console: Export ECR trace / Export Maestro flow under More |
| E5.1 | `explore` mission kind, nightly | #419 | Built | #442 | Migration 086 (`missions.kind` adds `explore`, rewritten from the live CHECK; `missions.spec`; `explore_schedules`, RLS). `missions/explore.ts`: the eight stages around one exploration per persona — understand and author skipped, personas resolved at plan, readiness at prepare (a model is needed), one explore run each against THIS build, findings and scores counted, a report with no verdict on the app (`passed` = every exploration ran) and the build before it for the compare card. `missions/kinds.ts` dispatches by kind. `missions/schedule.ts`: one schedule per app, once a day at its hour (UTC), on the newest build, claimed in one UPDATE; a night with no new build since the last mission is skipped (`only_new_builds`), and says why in `last_note`. `POST /v1/missions {kind:'explore', personas, brief}`; `GET/PUT/DELETE /v1/ai/explore-schedules`. Console: an "Every night" card on the Explore tab, saved from the form's personas and brief; explore missions read "Explored", never "Passed". RUNBOOK section |
| E5.2 | Findings → bug drafts → approvals | #420 | Built | this PR | Migration 087 (`bug_drafts`, `bug_draft_findings`, `approvals.bug_draft_id`), `ai/drafts.ts`. When an exploration ends, its findings are grouped with its app's drafts (`groupFindings`, against ONE finding per draft, or a problem's own words stop being rare by its third occurrence): a repeat joins its draft and counts, never asked again; a group becomes a draft only with evidence. Each draft waits in `/v1/approvals` as kind `bug`: approved once only, a rejection must say why (the eval set), the title editable before deciding (`PATCH /v1/ai/bug-drafts/:id`), two weeks to decide, asked again if found after that. `GET /v1/ai/bug-drafts/:id` gives steps, expected and actual, build, device, where it was seen, and the Markdown that would be filed. **Approving files it in Linear** (#450) when a Linear connection names a team for bugs (`PATCH /v1/integrations/:id {bugs}`): an outbox row in the approving transaction, one `issueCreate` with a marker so a retry never files twice, the issue's URL on the draft (`filed`); with no such connection nothing is filed and the Markdown can be copied. Slack's buttons stay #304's. Since #449 a draft carries what the farm kept (`kept`): the lead run's recording and system log as links, and what code measured on the step (the crash, the log's exception, a frozen screen, the accessibility check's unnamed and small controls), all in its Markdown. Console: the bug card in AI → Approvals, with Copy as Markdown. An explore mission (E5.1) counts what its runs drafted (`summary.drafts`: new, found again, waiting) and says it in its headline, so a nightly reads "2 new bug drafts; 2 wait for a person in Approvals". Found D124. Farm check owed: needs explorations, so a model (#397) |
| E5.3 | Benchmark as an eval gate | #421 | Built, first score waits on #397 | this PR | The score it gates on is read from the farm (`GET /v1/ai/bench`, see E0.3), which also says which prompt and model it is of. In CI the explorer's prompt is hashed and must match `bench/baseline.json`, so a prompt change is recorded and marks the old score stale. After the deploy, `deploy/bench-gate.mjs` refuses a lower recall. The first score needs a model key (#397) |
