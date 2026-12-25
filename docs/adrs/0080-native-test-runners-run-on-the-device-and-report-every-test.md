# ADR-0080 — native test runners run on the device, and every test they report becomes a result

**Status:** Accepted · 2026-12-25 · migration 099 · extends migrations 021 (results) and 040 (a failure asks for its evidence)

## Context

MFARM ran WebDriver suites. A team whose suite is Espresso (or UI Automator, or Compose UI tests:
anything AndroidJUnitRunner runs), or Maestro, had nothing. BrowserStack, Sauce Labs and LambdaTest
all run Espresso with sharding, and two of them run Maestro.

`am instrument` runs only on the device. MFARM's control plane cannot reach a device. It can only
queue app actions that a worker collects on its heartbeat. The results tables already hold one row
per test, keyed by session, and the run views and flake history read from them.

## Decision

1. **Two new app actions.** Both are queued through `POST /v1/sessions/:id/native-tests` on a live
   session. What to run rides on the action as `params` (migration 099).
   - `instrument` names the **test APK** as its app.
   - `maestro` names no app. The flow's `appId` names it, and it must already be installed.

   The app under test is installed first with the ordinary `install` action, so the ABI check and the
   install path are the ones already proven.

2. **Espresso on the worker.**
   - The worker downloads and installs the test APK. The blob route now allows `instrument` as well as
     `install`.
   - It reads the runner from `pm list instrumentation`, unless one was named.
   - It runs `am instrument -w -r [-e numShards N -e shardIndex i] [-e class …] <pkg>/<runner>`,
     argv only. Class filters are checked against a Java-name pattern at the API.
   - It parses AndroidJUnitRunner's raw status protocol itself:
     - 1 is start, 0 is passed, -2 is failed, -3 and -4 are skipped;
     - a test that started and never ended is failed;
     - a status block with no test in it is the run's own error.
   - A run that could not start at all (no runner, not a test APK) fails the action in
     `am instrument`'s words. A run with failing tests is a DONE action carrying its failures.

3. **Maestro on the device's host.** The worker writes the flow to a temporary file and runs
   `maestro --device <serial> test flow.yaml --format junit --output report.xml`. It parses the JUnit
   report and ignores the exit code, because a failing flow exits non-zero with a good report.
   Capability `maestro` is declared only where `maestro --version` answers (`MAESTRO_PATH` if it is
   not on PATH). The agent does not install Maestro.

4. **Tests become ordinary results.**
   - The worker's outcome carries `tests`. The API checks their shape, drops malformed entries, and
     writes each one through `recordTestResult`, the same writer a suite's own report uses. A failed
     native test therefore asks for its evidence and counts in the run and the flake history.
   - The org and the session come from the finished action row, never from the body.
   - The action keeps the counts in `result`.
   - A re-sent outcome matches no PENDING row and writes nothing twice.

5. **Sharding is the runner's, spread by the CLI.**
   - `mfarm espresso --app --test --shards N` takes N devices at once. On each it installs the app,
     then runs shard i of N with AndroidJUnitRunner's own `numShards`/`shardIndex`. It merges the
     results into one JUnit file (`--junit`) and releases every device on every exit path.
   - `mfarm maestro flow.yaml` runs one flow on one device.
   - Exit codes: 0 all passed; 1 a test failed, a shard did not run, or nothing was reported; 75 no
     device; 130 interrupted.
   - A shard that could not run is an `<error>` in the JUnit file, never an absence.

6. **Capabilities.**
   - `instrumentation`: every Cuttlefish device and every shared phone (`am instrument` needs nothing
     an installable device lacks). On a phone the test APK goes through the install ledger, so the
     release removes it.
   - `maestro`: only a Cuttlefish host with the CLI. The agent does not probe a laptop yet.

7. **Not a GitHub Action input.** The action's inputs wrap `mfarm run` one-for-one, and the CLI it pins
   predates these commands. docs/ci.md shows a `run:` step instead.

## Rejected

- **Running `adb` from the customer's CI.** The farm does not expose adb, and a tunnel for it would
  be a raw device-control channel to the internet.
- **Parsing on the control plane.** The worker holds the output, and the raw text is megabytes for a
  large suite. The parser is in `@mfarm/protocol`, so the worker and the tests read one definition.
- **Orchestrator / test-services APKs** (`androidx.test.orchestrator`). They need two more installs
  and a different `am instrument` target. A team that needs per-test process isolation can add it
  later as a `params` field.
- **Server-side sharding** (one request, N devices). The allocator and the action pipeline are both
  per-session, and the CLI already holds the release-on-every-path discipline.

## Measured

On the lab, 2026-12-25 (cf-2, Android 17), using the agent's own `instrumentOn` and the protocol
parser:
- **App and test APK.** The app was `dev.mfarm.netprobe`. The test APK was a probe instrumentation
  APK that speaks AndroidJUnitRunner's status protocol and honours `numShards`/`shardIndex`.
- **Runner.** The runner was found from `pm list instrumentation`, including a relative
  `.ProbeRunner` name.
- **Shard 0 of 2** (about 400 ms) reported two passes.
- **Shard 1 of 2** reported one failure, with its stack, and one skip.
- **Unsharded,** all four tests came back.
- **A runner that is not installed.** It first parsed as a failed test named `?#?`, because Android 17
  prints a status block with no test in it and puts INSTRUMENTATION_FAILED in the middle of a line.
  The parser was fixed before shipping, and the second run reported the run's error with no tests.

Not verified:
- Maestro on hardware: the lab has no Maestro CLI. That is an owner step.
- A run driven through the API on the farm. It needs an API key.
