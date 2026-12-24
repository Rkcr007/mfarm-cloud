# ADR-0068 — a release build keeps its sensitive screens from capture

**Status:** Accepted · 2026-12-25 · migration 093 · Arc P1-9 (#307) · builds on #252 (a screen that
refuses capture is shown by its elements)

## Context

The farm tests a staging build by looking at it: every AI step, live view and recording is a picture
of the screen. So a staging build lets its payment and one-time-code screens be captured. A release
build must not: on Android the window sets `FLAG_SECURE`, so nothing on the phone (a screen recorder,
the app switcher's thumbnail, malware with a capture permission) can photograph a card number.

The two builds differ in one flag, usually set from a build variant. The day the staging exemption is
left in a release, nothing fails: the app works and every test passes. Only someone who looks for it
finds it, after the release.

## Decision

**1. The screens are configuration, per app.** `secure_screens` lists, for one app, the screens a
release build must keep from capture. Each has a name, the deep link that opens it, and optionally
words it shows. They are edited in the console (AI settings) or with
`PUT /v1/ai/secure-screens/:package`, by a person or a full key, as the test accounts are. A new
sensitive screen is an edit, not a deploy. At most 30 per app.

**2. A release check is a run with no model.** `POST /v1/ai/release-checks { appId }` queues an AI run
of mode `capture` (migration 093) on that build, by its id, so a check is of that upload and not of
whichever is newest when it starts. An `automation` key may start one: it costs nothing, and it is
what a release job in CI holds. It refuses an app with no screens listed. Like a crawl, it needs no
model, so a farm without a model key still runs it.

**3. Each screen is judged by rule, from two readings.** The run opens the screen by its deep link,
waits for it to draw (`MFARM_CAPTURE_SETTLE_MS`, 2.5 s), then reads its element tree and asks for a
picture:

- **not reached**: the tree shows no text, or not the screen's words. A deep link that lands on a
  sign-in wall is not judged as the screen.
- **refused**: the device answers the picture with an error, or every box where the tree says text is
  drawn is one colour in the picture. A secure window still gives up its element tree (#252). On
  Android 12 and later the status bar is still drawn over a blanked window, so "the whole image is one
  colour" would be wrong; the text boxes are what is compared. Only the app's own nodes count: a
  tree that lists the status bar's clock (another package) would otherwise read as a leak, because
  that text really is drawn.
- **captured**: any of those boxes has more than one colour in it. The check fails.
- **unreadable**: a picture this check cannot decode. Said, never passed.

The run fails if any screen was captured, has no verdict (`not_judged`) if any could not be judged,
and passes only if every screen refused. Every screen is checked even after one fails, so a release
that leaks three screens is told about three.

A list emptied after the check was queued checks nothing, and is `not_judged`, never passed. A
cancelled check is cancelled, unless a screen it already checked was captured: that still fails.

**4. Nothing is photographed or billed.** A step records the screen, its link and the verdict in words.
It keeps no picture: a captured one is the card number this check protects. A field's digits are
masked in the words (`•••• •••• •••• ••••`). The run's model is `rule` and its cost is 0.

## What was rejected

- **Reading the flag from the APK.** `FLAG_SECURE` is set in code at run time, often behind a build
  variant or a remote switch, so there is nothing in the manifest to read. Only asking the running
  build for a picture tests what ships.
- **"The whole picture is black".** Android 12+ draws the status bar over a blanked secure window, and
  another device may blank to white. One colour where the text is drawn holds for both.
- **A mission kind.** Missions run on `staging` or `unknown` environments only, and a release check
  needs none of the eight stages: it has no tests to pick and no model to guard. A run is enough, and
  it shows on the Runs page and in the session's verdict like any other.
- **A model reaching the screen.** Navigating to a payment screen with a model would put a release
  build's sensitive screens in front of a provider, which is what this check exists to prevent. A deep
  link reaches the screen with no model.

## What this does not do

- **Prove the device's answer.** The judgement handles both ways a device may refuse (an error, or a
  blanked window). Which one the farm's Cuttlefish and Appium give has not been watched yet: the
  benchmark app has a screen of each kind (`pantry://card` refuses, `pantry://receipt` does not) for
  that run, on the lab.
- **Start on its own.** A build carries no release or staging mark, so nothing knows an upload is a
  release. A release job calls `POST /v1/ai/release-checks`; a mark on the build would let an upload
  start it.
- **iOS.** iOS has no `FLAG_SECURE`; what an app does there (blur on capture) is a different check.
- **Screens without a deep link.** A screen reached only by tapping through needs a saved route
  replayed to it (ADR-0046) first; not built.
