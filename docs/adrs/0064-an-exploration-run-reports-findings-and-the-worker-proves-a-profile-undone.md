# ADR-0064 — an exploration run reports findings, and a persona's device profile is the worker's to apply and to prove undone

**Status:** Accepted · 2026-12-24 · migrations from 076, one per task that needs one · settles AI
Explore (C14, tracker #396, plan [`AI_EXPLORATION_PLAN.md`](../AI_EXPLORATION_PLAN.md)) · carries
MFarm Arc's P2-2 (#311) · builds on ADR-0043 (the agent over the hub), ADR-0046 (cheap runs, saved
routes), ADR-0057 (devices only through the hub), ADR-0060 (the action policy) and ADR-0012 (what a
reset undoes)

## Context

Every AI run today checks something a person already knew to check: a task ends in a verdict, and a
saved test replays its route. Nothing looks for what nobody wrote a test for. That covers text cut
off at 200% font, a string left in English on a Japanese phone, a button under the keyboard, a
setting that does nothing, or a dead end.

[mobile-agent-testers](https://github.com/pierridotite/mobile-agent-testers) (MIT, read at `4c4be1e`)
does that job with personas. Each persona is a person (patience, skills, goal) plus a device profile
(locale, font scale, theme, contrast, tablet, flaky network, a colour-blind filter). Each one uses the
app as a new user and returns findings with screenshots. Its testers are Claude Code agents with raw
`adb` on a throwaway emulator on a GitHub runner, and there is no server. ADR-0057 §A2 forbids exactly
that path for MFARM: an agent that reaches a device without the gateway's grant check, the hub's
command log and a supervisor.

So the question this ADR answers is how MFARM does the same job on its own architecture. It splits
into two hard parts:

- **What an exploration produces.** A task run produces a verdict. An exploration produces findings,
  and a finding is only worth a person's minute if something other than the model's word backs it.
- **Who changes the device.** The hub's Appium runs without `--allow-insecure`
  (`workers/agent/src/appium.ts`), so no client, the AI runner included, can run `settings put` or
  `cmd uimode`. Something must set a persona's font scale, and something must make sure the next
  tenant never inherits it.

## Decision

### 1. Exploration is a mode of an AI run, not a second engine

`ai_runs` gains a mode, `task` (every run today) or `explore`. An explore run is the same loop as a
task run (`ai/agent.ts`): the same hub, metering, budget, call cap, named secrets, action policy,
screenshots and session evidence. It carries a **brief**: `explore` (a new user with the persona's
goal), `feature` (one feature end to end), `reproduce` (one bug report, answered yes / no / unclear),
`improve` (where the persona hesitated) or `map` (reach every screen once).

An explore run has **no verdict**. It ends `completed`, with its findings and the persona's own
summary and score out of ten, or it ends `error` / `cancelled` like any run.

### 2. A finding is reported at the step it is seen, and code anchors it

The model gets a `report_issue` tool: title, severity (`blocker`, `major`, `minor`, `cosmetic`),
expected, actual. The loop records it **against the step it was called on**: that step's screenshot,
element list, screen signature and signals. A finding written from memory at the end of a run, as
mobile-agent-testers does, cites screenshot numbers the model may have mixed up. An inline call
cannot.

### 3. Evidence is graded by code; severity is the model's and is never changed

Every finding gets one evidence grade, the strongest that holds:

| Grade | Holds when |
|---|---|
| `crash` | The step, or the one before it, carries a crash or ANR signal (§4) |
| `stuck` | Three or more actions in a row up to that step left the screen signature unchanged |
| `measured` | The step's own checks (§4) found a problem of the finding's kind: a11y, translation, truncation |
| `text found` | Text quoted in the finding is in that step's element list |
| `screenshot` | There is a screenshot to look at, and nothing more |
| `none` | The finding names no step that exists |

Findings sort by evidence, then by severity. A `none` finding never becomes a bug draft on its own
(ADR-0060: QA approves every bug). Duplicates across personas are grouped by screen signature and the
rare words they share. The grouping would rather leave a duplicate than hide one bug inside another.

### 4. Every step of every AI run carries signals that cost no model call

Stored on the step (`ai_steps.signals`, migration 076), for task runs too:

- **Screen signature.** What screen this is, without its text: the element ids when the screen has
  enough of them, else the layout (kinds and coarse positions). Text changes with the locale and the
  data; the screen does not.
- **Novelty.** Whether this exact content (kinds and texts) was seen before in this run.
- **Accessibility.** Two rules:
  - a control with no name: tappable, with no text and no label of its own or inside it;
  - a touch target under 48 dp on Android (pixels × 160 ÷ the device's density, read once through
    `mobile: deviceInfo`) or under 44 pt on iOS.
  Elements cut by the screen's edge, containers larger than a third of the screen, the keyboard and
  system UI are skipped.
- **Crash or ANR.** Two signals:
  - the system's crash or not-responding dialog, found by its resource id (`android:id/aerr_*`);
  - the app under test leaving the foreground after an action that would not explain it, from
    `mobile: queryAppState`, which needs no shell.
  The logcat artifact uploaded at release supplies the stack trace afterwards. It is evidence, not
  the trigger.

**A loop rule for every run.** After 6 model turns in a row that showed nothing new, the next prompt
says so. After 12, the run stops as `looped`. "Nothing new" means novelty, not the signature, so
scrolling a list that shows new rows is progress.

### 5. A persona's device profile is the worker's to apply, and to prove undone

A profile is `{ locale, fontScale, theme, highContrast, displaySize?, network?, colourFilter? }`.

- **Requested** as a capability, `mfarm:profile`, and recorded on the session. The session page and
  its share link say which profile the device had.
- **Applied by the worker**, before the grant opens the session. The worker is the one trusted
  process with `adb` to the device (ADR-0003, ADR-0004).
- **Only on a device whose reset restores system settings.** That means Cuttlefish in `snapshot` or
  `powerwash` reset mode. A physical or BYO phone's reset only undoes what the session installed
  (ADR-0012), so it is refused a profile with a reason. That stays true until a revert is proven on
  such a phone.
- **Read back after it is applied.** A setting that did not take fails the allocation before the
  session opens. A persona that silently runs at the default font is a test of the wrong thing: the
  "control on a false premise" shape this repository has shipped seven times.
- **Read back after reset.** A device whose settings did not return to their defaults is quarantined,
  not handed to the next tenant. A planted-leak test must fail.
- **A colour filter is applied to the screenshot, in the API, before the model sees it.** Android's
  daltonizer is not in a screen capture (mobile-agent-testers found this), so on the device it would
  change nothing the model can see.

How each setting is applied, how long it takes and whether a powerwash undoes it is measured, not
assumed: see "Measured" below (E0.2).

### 6. Personas are data

A built-in library adapted from mobile-agent-testers' `personas.json` (MIT, credited in `NOTICE`),
plus an org's own, stored with RLS like every tenant table. Android only until the farm has iOS
hosts (ADR-0055).

### 7. An exploration groups runs; a mission runs it later

An **exploration** is one build × a set of personas × one brief. It is the row a person starts and
reads: a persona × progress matrix, the findings grouped, and a map of the screens built from the
steps' signatures. Its runs queue through the existing runner and devices, about two at a time on
today's one host. Running it nightly, and turning its findings into bug drafts, is MFarm Arc's
mission work (ADR-0056, P1-6) and arrives in the plan's Phase 5.

### 8. Quality is measured with planted bugs

A small public benchmark app lives in this repository with its bugs planted on purpose and listed,
and a scorer matches findings to them. It is written in Java against the Android framework only, and
built by a script (`javac`, `d8`, `aapt2`, `apksigner`) that runs the same on a laptop and in CI.
The plan said Kotlin, but Kotlin needs a compiler and Gradle that neither the repository nor CI
carries, and the benchmark exists to be rebuilt by anyone. Recall on it is the number every prompt
and model change is judged by (Arc P2-3).

## Alternatives rejected

| Alternative | Why not |
|---|---|
| Run mobile-agent-testers (Claude Code with raw `adb`) on the device hosts | ADR-0057 §A2: no grant check, no command log, no supervisor, and a model with a shell beside the farm's credentials |
| Start Appium with `--allow-insecure adb_shell` so the runner can set profiles | It makes every client's session a shell on the device, the hub's customers included. `appium.ts`'s own argument is that an open Appium is shell-equivalent |
| Set the profile through Appium's settings capabilities (`appium:language`, `appium:locale`) | It covers locale only. Font scale, theme and contrast have no capability. Half a profile is the false premise §5 refuses |
| Profiles on every device, reset by a best-effort revert | One missed setting and the next customer runs at 200% font. A device that cannot prove it is undone does not get one |
| Findings written by the model at the end of the run | It cites screenshots from memory. An inline `report_issue` is anchored by code |
| Severity or "is it real" decided by a second model call | It costs a call per finding, and it is still a model's word. Code grades evidence; a person approves |
| Detect crashes from the release-time logcat only | It arrives after the run and has no step marker. The live signals say where; logcat says what |
| A separate Python explorer service | ADR-0057: one runtime, inside the API |

## Consequences

- Every AI run, task runs included, records signals per step. That costs a few milliseconds of
  parsing and one `mobile: deviceInfo` per run. A run going round in circles now stops itself at 12
  turns instead of spending its whole cap.
- A session can carry a device profile only on Cuttlefish. The OnePlus and other BYO phones answer a
  profile request with a refusal that says why.
- Explore results are only as good as the model's reading of screenshots. The benchmark makes that a
  number, and a cheaper model's loss of recall visible before it is shipped.

## Measured (E0.2, #399)

To be added from the hardware spike, before any code in E2.1 relies on it: each setting's apply
command, read-back, time, whether the app sees it without a restart, and whether a powerwash returns
it to its default. Snapshot reset is recorded as measured or not measured, never assumed.
