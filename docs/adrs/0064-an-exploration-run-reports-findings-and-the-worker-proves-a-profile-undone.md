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
  - a touch target under 48 dp on Android (pixels × 160 ÷ the device's density, from the session's
    `deviceScreenDensity`, else `mobile: deviceInfo`) or under 44 pt on iOS.
  Elements cut by the screen's edge, containers larger than a third of the screen, the keyboard and
  system UI are skipped.
- **Crash or ANR.** Three signals, the first outranking the rest:
  - the system log since the last step, read through Appium's `logcat` log type (no shell):
    `FATAL EXCEPTION` for the app's process, `ANR in` the app, or a native `Fatal signal` in its
    pid. The step keeps the exception's class and the app's own first stack frame
    (`SignUpActivity.java:30`), never the exception's message, which is the app's text and may be the
    customer's data. Whatever the log held before the run began is read once and dropped;
  - the system's crash or not-responding dialog, found by its resource id (`android:id/aerr_*`);
  - the app under test leaving the foreground after an action that would not explain it, from
    `mobile: queryAppState`.
  *Amended 2026-12-24 by what E0.3 saw on the farm:* Android 17 Cuttlefish shows no crash dialog. It
  restarts the crashed app on its first screen within a second, and `queryAppState` reads it as
  running. The dialog and the app state never fired; only the log saw the crash. Reading Appium's
  buffer takes nothing from the session's logcat artifact, which the worker dumps over adb at release.
- **Frozen.** The first read of the screen after an action took at least 5 s, Android's own input
  timeout. Driven by Appium, a blocked main thread never becomes an ANR: UiAutomator2 waits for the app
  to go idle before its next touch. The wait is the measurement (on the farm, 8087 ms against ~400).

**A loop rule for every run.** After 6 model turns in a row that showed nothing new, the next prompt
says so. After 12, the run stops as `looped`. "Nothing new" means novelty, not the signature, so
scrolling a list that shows new rows is progress.

### 5. A persona's device profile is the worker's to apply, and to prove undone

A profile is `{ locale, fontScale, theme, highContrast, displaySize?, network?, colourFilter? }`.

- **Requested** as a capability, `mfarm:deviceSettings`, and recorded on the session. The session
  page and its share link say what the device was set to. *Amended 2026-12-24 (E2.1):* not
  `mfarm:profile`, because "profile" already means a device class here (`mfarm:deviceClass` is the
  allocator's `profile`). The first version takes `{ fontScale, theme, highContrast, locale,
  screen }`. A network setting waits for host-side shaping. The colour filter is applied to
  screenshots, so it belongs to the explore run (E2.3), not the device.
- **Applied by the worker**, before the grant opens the session. The worker is the one trusted
  process with `adb` to the device (ADR-0003, ADR-0004).
- **Only on a device whose reset restores system settings.** That means Cuttlefish in `powerwash` reset
  mode, measured below. `snapshot` mode joins once it is measured too. A physical or BYO phone's reset only undoes what the session installed
  (ADR-0012), so it is refused a profile with a reason. That stays true until a revert is proven on
  such a phone.
- **Read back after it is applied.** A setting that did not take fails the allocation before the
  session opens. A persona that silently runs at the default font is a test of the wrong thing: the
  "control on a false premise" shape this repository has shipped seven times.
- **Read back after reset.** A device whose settings did not return to their defaults is quarantined,
  not handed to the next tenant. A planted-leak test must fail. *As built (E2.1):* after every reset
  of a device that declares `device-settings`, the worker reads every setting back. If one
  survived, it resets once more and reads again. If it is still there, the reset is reported with
  `leaked`, and the control plane calls `quarantine_device(..., 'host')`, but only for a device on
  that host, at that fence, that is still CLEANING. A quarantine recovery is held to the same
  read-back. A read that fails is neither a pass nor a leak: the reset goes unreported and is
  offered again.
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

## Measured (E0.2, #399), 2026-12-24 on `mfarm-cloud`

Cuttlefish, Android 17 (API 37, build 17087704), device `cf-1` (`127.0.0.1:6520`), in a real hub
session opened with the farm's key. Every command was run by `adb` on the device host, as the worker
would. The app checked was Settings, through the same session.

| Setting | Applied with | Time | Read back | Seen by the app without a restart | After powerwash |
|---|---|---|---|---|---|
| Font scale 2.0 | `settings put system font_scale 2.0` | 47 ms | `2.0` | Yes: median text height 38 → 95 px | `1.0` |
| Dark theme | `cmd uimode night yes` | 110 ms | `Night mode: yes` | Yes | `no` |
| High-contrast text | `settings put secure high_text_contrast_enabled 1` | 138 ms | `1` | Yes (outlined text) | `null` (off) |
| App locale ar-EG | `cmd locale set-app-locales <pkg> --locales ar-EG` | 100 ms | `[ar-EG]` | Yes: Arabic, laid out right to left | `[]` |
| Tablet screen | `wm size 1600x2560` + `wm density 320` | 154 + 142 ms | override shown; `mobile: deviceInfo` reports `1600x2560`, 320 | Yes | physical `720x1348`, 280 |
| Network off | `svc wifi disable` + `svc data disable` | 51 + 52 ms | `ping`: "Network is unreachable" | n/a | re-enabled by hand in the spike; the reset left `wifi_on=0 mobile_data=1`, its defaults |
| System locale | `cmd locale set-system-locales` | — | **Unknown command** on this build. `settings put system system_locales ja-JP` writes the setting, but `mobile: deviceInfo` still reports `en_US` | No | `null` |

What this decides for E2.1:

- **The locale is the app's, not the system's.** Per-app locale is the one that works live on this
  build, and it is scoped to the app under test, so the system UI stays in English. The worker
  applies it after the build is installed: it names a package.
- **Everything else is applied before the session opens, never during it.** `wm size` changed the
  screen under a live session; the agent reads the window size once, at the start of a run.
- **Read-back works for every setting**, so §5's "a setting that did not take fails the allocation"
  is implementable as written.
- **Powerwash undid all of it.** Release at 00:13:38 UTC, the worker's reset began at 00:13:45, and
  the device was `READY` at 00:14:28. **Snapshot reset was not measured.** The lab runs
  `CF_RESET_MODE=powerwash`, and neither device had a snapshot. Until it is measured, a profile is
  allowed only on a device in powerwash mode.
- **"Flaky network" is not a device setting.** `svc` gives on and off only. Intermittent loss needs
  shaping on the host and is left out of the first profile.
- **The density needs no extra call.** The hub's session answer carries Appium's
  `deviceScreenDensity` (280 here), and `mobile: deviceInfo` answers too.
- Found on the way: Android 17's own Settings leaves "Sleeping" in English on its Arabic Modes row.
  This is the kind of string the cross-persona translation check (§4, E3.4) is meant to find.
