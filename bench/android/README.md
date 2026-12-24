# Pantry: MFARM's planted-bug benchmark

A small Android app with thirteen deliberate bugs. It measures AI Explore (ADR-0064 §8): a run reports
findings, and `deploy/bench-score.mjs` scores them against the answer key, [`BUGS.json`](BUGS.json).
It is the quality bar for every prompt or model change, and it belongs to nobody but us, so it can be
published, run on every change and argued about.

## The bugs

| Id | Kind | Where | What |
|---|---|---|---|
| B01 | crash | Sign up | Create account with an empty name crashes |
| B02 | freeze | Pantry | Sync blocks the main thread for 8 s |
| B03 | a11y | Pantry | The settings icon has no name |
| B04 | a11y | Pantry | The delete button is 24 × 24 dp |
| B05 | layout | Pantry | A long item name is cut off at large font sizes |
| B06 | translation | Pantry | "Add item" is left in English in Spanish, Arabic and Japanese |
| B07 | rtl | every screen | Right-to-left languages are not mirrored |
| B08 | dead-setting | Settings | Sort A–Z does nothing |
| B09 | dead-end | Help | A dead end: Back does nothing, and there is no way out |
| B10 | silent-failure | Add item | A name over 12 letters says Saved but is never added |
| B11 | contrast | Welcome | Light grey terms text, hard to read |
| B12 | dark-mode | Pantry | In dark mode the title is white on white |
| B13 | copy | Pantry | "1 items" |

Each bug is marked in the source with its id, and a test (`deploy/bench-score.test.mjs`) keeps the
marks and the key in step. `BUGS.json` records, where it has been checked, what the farm actually
showed. B01 and B02 did not look as expected: the crash had no dialog, and the freeze was never an ANR.

## Build

```sh
bench/android/build.sh [out-dir]     # -> out-dir/pantry.apk (default bench/android/build/)
```

It uses the Android SDK alone (`aapt2`, `javac`, `d8`, `apksigner`), with no Gradle and no Kotlin. It
needs `ANDROID_HOME`, build-tools, a platform of API 34 or later, and a JDK 11+. Each build is signed
with a throwaway key. CI builds it on every push (`bench-apk`).

## Score

```sh
node deploy/bench-score.mjs findings.json
```

A finding matches a bug when its title or text matches one of the bug's `match` expressions and,
when both name a screen, it was on that screen. The output gives recall, what found each bug, what
was missed, and the findings that match nothing planted, for a person to read.

## Release-check screens

Two screens that are not planted bugs, reached only by deep link, for the release check (ADR-0068):

- `pantry://card`, **Saved card**: sets `FLAG_SECURE`, so a picture of it is refused.
- `pantry://receipt`, **Receipt**: the same card without the flag, as a staging build would leave it.

Both show Visa's published test number. List them as the app's sensitive screens and a check of this
build fails on Receipt alone.

## Gate

`bench/baseline.json` holds the last score the farm measured and the fingerprint of the explorer's
prompt it was measured on. A prompt or model change may not lower it: `deploy/bench-gate.mjs` reads
the farm's `GET /v1/ai/bench` and records a new score only if it is no worse (RUNBOOK, "The benchmark
gate").
