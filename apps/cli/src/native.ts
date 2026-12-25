import { readFile, stat, writeFile } from 'node:fs/promises';
import type { ActionSummary, ControlPlaneClient, TestResultSummary } from './client.ts';

/**
 * `mfarm espresso` and `mfarm maestro` (ADR-0080): native tests on farm devices, from CI.
 *
 * The farm runs the tests; this only orchestrates them. Per shard: allocate a device, install the
 * app under test, ask the device to run its shard, wait, read the results the worker reported, and
 * release. Shards run at the same time, one device each, and every device is released on every exit
 * path, the same rule `mfarm run` lives by.
 *
 * EXIT CODES: 0 every test passed; 1 a test failed, a run could not start, or setup failed;
 * 75 no device became available in time (retryable); 130 interrupted.
 */

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_NO_CAPACITY = 75;
export const EXIT_INTERRUPTED = 130;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface NativeOptions {
  client: ControlPlaneClient;
  framework: 'espresso' | 'maestro';
  region: string;
  tier?: string;
  ttlMinutes: number;
  waitSeconds: number;
  /** The app under test: a path to an APK, or the id of one already uploaded. Optional for Maestro. */
  app?: string;
  /** Espresso: the test APK, as a path or an id. */
  test?: string;
  /** Maestro: the flow file. */
  flow?: string;
  shards: number;
  classes?: string[];
  runner?: string;
  timeoutSeconds: number;
  junit?: string;
  json: boolean;
  quiet: boolean;
  /** Poll interval; the worker beats every 10 s, so faster is noise. Overridable for tests. */
  pollMs?: number;
}

interface ShardOutcome {
  shard: number;
  sessionId?: string;
  results: TestResultSummary[];
  /** The shard did not get as far as running its tests: setup, capacity or the runner itself. */
  error?: string;
  noCapacity?: boolean;
}

class NoCapacity extends Error {}

export async function runNative(opts: NativeOptions): Promise<number> {
  const log = (m: string) => { if (!opts.quiet && !opts.json) process.stderr.write(`mfarm: ${m}\n`); };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const poll = opts.pollMs ?? 5_000;
  /** Held sessions by shard, not by id: each shard releases its own, and SIGINT releases the rest. */
  const sessions = new Map<number, string>();
  let interrupted = false;

  const releaseAll = async () => {
    await Promise.all([...sessions].map(async ([shard, id]) => {
      sessions.delete(shard);
      try { await opts.client.deleteSession(id); } catch (e) { log(`could not release ${id}: ${(e as Error).message}`); }
    }));
  };
  const onSignal = () => { interrupted = true; };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    // Each build is uploaded once, before any device is taken: an upload is the slow, failure-prone
    // step, and a device held while it runs is billed for nothing.
    const resolveApk = async (what: string | undefined, label: string): Promise<string | undefined> => {
      if (!what) return undefined;
      if (UUID.test(what)) return what;
      if (!(await stat(what).catch(() => null))?.isFile()) throw new Error(`${label}: ${what} is neither a file nor an app id`);
      const up = await opts.client.uploadApp(what);
      log(`${label}: ${up.app.packageName} ${up.app.versionName ?? ''} (${up.app.id})${up.deduplicated ? ', already uploaded' : ''}`);
      return up.app.id;
    };
    const appId = await resolveApk(opts.app, 'app');
    const testAppId = opts.framework === 'espresso' ? await resolveApk(opts.test, 'test APK') : undefined;
    const flow = opts.framework === 'maestro' ? await readFile(opts.flow!, 'utf8') : undefined;

    const waitAction = async (a: ActionSummary, budgetMs: number): Promise<ActionSummary> => {
      const until = Date.now() + budgetMs;
      let cur = a;
      while (cur.state === 'PENDING') {
        if (interrupted) throw new Error('interrupted');
        if (Date.now() > until) throw new Error(`${cur.kind} did not finish within ${Math.round(budgetMs / 1000)} s`);
        await sleep(poll);
        cur = await opts.client.getAction(cur.id);
      }
      return cur;
    };

    const runShard = async (shard: number): Promise<ShardOutcome> => {
      const out: ShardOutcome = { shard, results: [] };
      try {
        const created = await opts.client.createSession({
          region: opts.region, platform: 'android', tier: opts.tier, ttlMinutes: opts.ttlMinutes,
          requireCapabilities: [opts.framework === 'espresso' ? 'instrumentation' : 'maestro', ...(appId ? ['app-install'] : [])],
        });
        const id = created.session.id;
        out.sessionId = id;
        sessions.set(shard, id);
        // Queued: wait out the queue for --wait, as `mfarm run` does.
        const deadline = Date.now() + opts.waitSeconds * 1000;
        let state = created.session.state;
        // A stopped farm says so once, with how long a host takes to start (ADR-0081).
        let said = created.session.hostStart?.state ?? null;
        if (created.session.hostStart) log(`shard ${shard + 1}/${opts.shards}: ${created.session.hostStart.message}`);
        while (state === 'QUEUED') {
          if (interrupted) throw new Error('interrupted');
          if (Date.now() > deadline) throw new NoCapacity(`no device within ${opts.waitSeconds} s`);
          await sleep(poll);
          const polled = (await opts.client.getSession(id)).session;
          state = polled.state;
          if (polled.hostStart && polled.hostStart.state !== said) {
            said = polled.hostStart.state;
            log(`shard ${shard + 1}/${opts.shards}: ${polled.hostStart.message}`);
          }
        }
        if (state !== 'ACTIVE' && state !== 'ALLOCATING') throw new Error(`the session is ${state}`);
        log(`shard ${shard + 1}/${opts.shards}: session ${id}`);

        if (appId) {
          const inst = await waitAction(await opts.client.requestAction(id, appId, 'install'), 10 * 60_000);
          if (inst.state !== 'DONE') throw new Error(`installing the app failed: ${inst.error ?? inst.state}`);
        }
        const body: Record<string, unknown> = opts.framework === 'espresso'
          ? {
              framework: 'espresso', testAppId, timeoutSeconds: opts.timeoutSeconds,
              ...(opts.shards > 1 ? { numShards: opts.shards, shardIndex: shard } : {}),
              ...(opts.classes?.length ? { classes: opts.classes } : {}),
              ...(opts.runner ? { runner: opts.runner } : {}),
            }
          : { framework: 'maestro', flow, timeoutSeconds: opts.timeoutSeconds };
        // The worker's own timeout, plus room for its heartbeat and an install of the test APK.
        const ran = await waitAction(await opts.client.runNativeTests(id, body), (opts.timeoutSeconds + 300) * 1000);
        if (ran.state !== 'DONE') throw new Error(ran.error ?? `the run ended ${ran.state}`);
        out.results = await opts.client.getResults(id);
      } catch (e) {
        out.error = (e as Error).message;
        out.noCapacity = e instanceof NoCapacity;
      } finally {
        if (out.sessionId && sessions.get(shard) === out.sessionId) {
          sessions.delete(shard);
          await opts.client.deleteSession(out.sessionId).catch(() => undefined);
        }
      }
      return out;
    };

    const shards = await Promise.all(Array.from({ length: opts.shards }, (_, i) => runShard(i)));
    const results = shards.flatMap((s) => s.results);
    const failed = results.filter((r) => r.status === 'failed');
    const passed = results.filter((r) => r.status === 'passed').length;
    const skipped = results.filter((r) => r.status === 'skipped').length;

    if (opts.junit) await writeFile(opts.junit, junitXml(opts.framework, results, shards));
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ passed, failed: failed.length, skipped, shards })}\n`);
    } else {
      for (const r of results) process.stdout.write(`${r.status.padEnd(7)} ${r.name}\n`);
      for (const f of failed) process.stdout.write(`\n--- ${f.name}\n${(f.failure ?? '').split('\n').slice(0, 12).join('\n')}\n`);
      for (const s of shards) if (s.error) process.stderr.write(`mfarm: shard ${s.shard + 1}/${opts.shards} did not run: ${s.error}\n`);
      log(`${passed} passed, ${failed.length} failed, ${skipped} skipped${opts.junit ? `; JUnit written to ${opts.junit}` : ''}`);
    }
    if (interrupted) return EXIT_INTERRUPTED;
    if (shards.some((s) => s.error && !s.noCapacity) || failed.length) return EXIT_FAILED;
    if (shards.some((s) => s.noCapacity)) return EXIT_NO_CAPACITY;
    // Nothing reported at all is not a pass: an empty suite or a filter that matched nothing.
    if (results.length === 0) {
      process.stderr.write('mfarm: the run reported no tests\n');
      return EXIT_FAILED;
    }
    return EXIT_OK;
  } finally {
    await releaseAll();
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}

/** One JUnit document for every shard, so a CI system that reads one gets the whole run. */
export function junitXml(suite: string, results: TestResultSummary[], shards: Array<{ shard: number; error?: string }> = []): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const cases = results.map((t) => {
    const hash = t.name.lastIndexOf('#');
    const cls = hash > 0 ? t.name.slice(0, hash) : suite;
    const nm = hash > 0 ? t.name.slice(hash + 1) : t.name;
    const time = typeof t.durationMs === 'number' ? ` time="${(t.durationMs / 1000).toFixed(3)}"` : '';
    const inner = t.status === 'failed'
      ? `<failure message="${esc((t.failure ?? 'failed').split('\n')[0]!)}">${esc(t.failure ?? '')}</failure>`
      : t.status === 'skipped' ? '<skipped/>' : '';
    return `  <testcase classname="${esc(cls)}" name="${esc(nm)}"${time}>${inner}</testcase>`;
  });
  // A shard that never ran is an error in the report, not an absence: CI must not read it as green.
  for (const s of shards.filter((x) => x.error)) {
    cases.push(`  <testcase classname="mfarm" name="shard ${s.shard + 1}"><error message="${esc(s.error!)}"/></testcase>`);
  }
  const failures = results.filter((t) => t.status === 'failed').length;
  const errors = shards.filter((s) => s.error).length;
  const skipped = results.filter((t) => t.status === 'skipped').length;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="${esc(suite)}" tests="${cases.length}" failures="${failures}" errors="${errors}" skipped="${skipped}">\n${cases.join('\n')}\n</testsuite>\n`;
}
