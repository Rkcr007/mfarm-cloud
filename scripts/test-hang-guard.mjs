/**
 * A test file whose tests have all finished must not keep its process alive (#374).
 *
 * Loaded into every test file's process with `--import` (see each workspace's `test` script).
 * `node --test` runs a file in its own process and waits for that process to exit; nothing bounds
 * the wait. On 2026-12-21 `workers/agent/test/phone-stream.test.ts` passed its last test and its
 * process then lived until CI's 20-minute job limit cancelled the run, so `main` lost a Release and
 * nothing said what held it.
 *
 * This registers a root-level `after` hook. Once the file's last test and its own teardown have run,
 * an unref'd timer starts (unref'd, so it can never be what holds the process). If the process is
 * still alive when it fires, it prints what holds it and exits 1. The runner then reports that file
 * as failed, a minute after its last test instead of twenty, and the log names the open handles.
 *
 * WHY NOT `--test-force-exit`. It ends the process as soon as the tests are done, which also ends
 * the evidence: a socket a closed phone stream leaves behind would pass silently, and that would be
 * a product leak, not a test problem. A leak here is a red file that says what leaked.
 *
 * `MFARM_TEST_HANG_GUARD_MS` sets the grace (default 60 s: generous enough for any teardown in this
 * repo, short enough that a hang costs a minute). `0` turns the guard off, for a filtered local
 * run that leaves a server up on purpose.
 */
import { after } from 'node:test';

const grace = Number(process.env.MFARM_TEST_HANG_GUARD_MS ?? 60_000);

if (grace > 0) {
  after(() => {
    setTimeout(() => {
      let handles = [];
      try {
        handles = process._getActiveHandles().map((h) => {
          let where = '';
          try { if (typeof h.address === 'function') where = JSON.stringify(h.address()); } catch { /* closing */ }
          return `${h?.constructor?.name ?? typeof h}${where ? ` ${where}` : ''}`;
        });
      } catch { /* an internal API; the resource list below is the public one */ }
      console.error(`[hang-guard #374] ${process.argv[1]} is still running ${grace} ms after its last test. `
        + `Held by: ${JSON.stringify(process.getActiveResourcesInfo())}; handles: ${handles.join(', ')}`);
      process.exit(1);
    }, grace).unref();
  });
}
