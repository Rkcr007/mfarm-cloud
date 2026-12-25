/**
 * Metrics: the exposition format, the fleet collectors, and the listener that serves them.
 *
 * Three things are worth testing here and they fail in three different ways.
 *
 *   1. The TEXT FORMAT. A malformed histogram or an unescaped label makes Prometheus drop the whole
 *      scrape, and the symptom is a dashboard of "no data" that looks identical to a healthy idle
 *      farm.
 *   2. The ZERO-FILL. A gauge that vanishes when its count reaches zero cannot be alerted on with
 *      `== 0`, so the alert for "no device is allocatable" would be silent at precisely the moment
 *      it matters. That is the reason DEVICE_STATES is enumerated rather than derived, and this
 *      suite reads the enum back out of Postgres to prove the two lists have not drifted.
 *   3. The LISTENER's access rules. Every gauge here is fleet-wide and collected on the owner pool
 *      because RLS would otherwise hide it — so this endpoint crosses every tenant boundary the
 *      rest of the codebase defends.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  Counter,
  DEVICE_STATES,
  Gauge,
  HOST_STATES,
  Histogram,
  Registry,
  SESSION_STATES,
  collectFleet,
  collectRuntime,
  registry,
  scrape,
  setTunnelSource,
  collectTunnelGaps,
} from '../src/metrics.ts';
import { startMetricsServer } from '../src/http/metrics-server.ts';
import { withSystem, closePools } from '../src/db.ts';
import { mkdtemp, writeFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---------------------------------------------------------------- helpers

/** One sample out of an exposition body. Labels are matched as a substring of the `{...}` block, so
 *  a caller can name a subset — enough for assertions, deliberately not a parser. */
function sample(body: string, name: string, labels?: string): number | undefined {
  for (const line of body.split('\n')) {
    if (line.startsWith('#')) continue;
    const m = /^([^\s{]+)(\{[^}]*\})?\s+(.+)$/.exec(line);
    if (!m || m[1] !== name) continue;
    if (labels && !(m[2] ?? '').includes(labels)) continue;
    return Number(m[3]);
  }
  return undefined;
}

const lines = (body: string, name: string) =>
  body.split('\n').filter((l) => !l.startsWith('#') && l.startsWith(name));

// ---------------------------------------------------------------- format

describe('exposition format', () => {
  test('a counter renders HELP, TYPE and one line per series', () => {
    const r = new Registry();
    const c = r.register(new Counter('t_requests_total', 'Requests.', ['route']));
    c.inc({ route: '/a' });
    c.inc({ route: '/a' }, 2);
    c.inc({ route: '/b' });
    const out = r.render();
    assert.match(out, /# HELP t_requests_total Requests\./);
    assert.match(out, /# TYPE t_requests_total counter/);
    assert.equal(sample(out, 't_requests_total', 'route="/a"'), 3);
    assert.equal(sample(out, 't_requests_total', 'route="/b"'), 1);
    assert.ok(out.endsWith('\n'), 'the format requires a trailing newline');
  });

  test('label values are escaped, and the quote escape is not double-escaped', () => {
    const r = new Registry();
    const c = r.register(new Counter('t_escaped_total', 'x', ['v']));
    c.inc({ v: 'a\\b"c\nd' });
    const out = r.render();
    // Backslash doubled, quote as \", newline as \n — and NOT \\" for the quote, which is what
    // escaping the quote before the backslash produces.
    assert.ok(out.includes('v="a\\\\b\\"c\\nd"'), out);
  });

  test('help text cannot break out of its line', () => {
    const r = new Registry();
    r.register(new Gauge('t_help', 'first\nsecond', []));
    const out = r.render();
    assert.ok(out.includes('# HELP t_help first second'));
    assert.equal(out.split('\n').filter((l) => l.startsWith('# HELP')).length, 1);
  });

  test('a histogram emits cumulative buckets, +Inf equal to _count, and a _sum', () => {
    const r = new Registry();
    const h = r.register(new Histogram('t_seconds', 'x', [], [0.1, 1]));
    h.observe({}, 0.05);
    h.observe({}, 0.5);
    h.observe({}, 10);
    const out = r.render();
    assert.equal(sample(out, 't_seconds_bucket', 'le="0.1"'), 1);
    assert.equal(sample(out, 't_seconds_bucket', 'le="1"'), 2);
    assert.equal(sample(out, 't_seconds_bucket', 'le="+Inf"'), 3);
    assert.equal(sample(out, 't_seconds_count'), 3);
    assert.equal(sample(out, 't_seconds_sum'), 10.55);
  });

  test('an untouched unlabelled counter still publishes its zero', () => {
    // An absent series is not a zero: `increase(x[5m]) > 0` cannot fire on one, `absent()` reads it
    // as a dead target, and a panel says "No data" for a healthy farm. Failure counters spend most
    // of their life at zero, which is exactly when they have to be visible.
    const r = new Registry();
    r.register(new Counter('t_failures_total', 'x'));
    r.register(new Histogram('t_untouched_seconds', 'x', [], [0.1]));
    const out = r.render();
    assert.equal(sample(out, 't_failures_total'), 0);
    assert.equal(sample(out, 't_untouched_seconds_count'), 0);
    assert.equal(sample(out, 't_untouched_seconds_bucket', 'le="+Inf"'), 0);
  });

  test('a gauge reset drops series rather than freezing them at their last value', () => {
    const r = new Registry();
    const gg = r.register(new Gauge('t_devices', 'x', ['state']));
    gg.set({ state: 'READY' }, 2);
    assert.equal(sample(r.render(), 't_devices', 'state="READY"'), 2);
    gg.reset();
    assert.equal(sample(r.render(), 't_devices', 'state="READY"'), undefined);
  });

  test('an invalid metric or label name is refused at construction', () => {
    assert.throws(() => new Counter('9lives', 'x'), /valid Prometheus metric name/);
    assert.throws(() => new Counter('ok_total', 'x', ['not-a-label']), /valid Prometheus label name/);
    // `le` is the bucket boundary; a histogram that also carried it as a user label would emit two
    // `le` keys in one label set and the scrape would be rejected outright.
    assert.throws(() => new Histogram('t_h', 'x', ['le']), /cannot take a label called "le"/);
  });

  test('registering the same name twice is refused', () => {
    const r = new Registry();
    r.register(new Counter('t_dup_total', 'x'));
    assert.throws(() => r.register(new Counter('t_dup_total', 'x')), /already registered/);
  });

  test('unbounded labels are capped and counted rather than growing forever', () => {
    const r = new Registry();
    const c = r.register(new Counter('t_unbounded_total', 'x', ['id']));
    for (let i = 0; i < 2_100; i++) c.inc({ id: `id-${i}` });
    assert.equal(r.totalDroppedSeries(), 100);
    assert.equal(lines(r.render(), 't_unbounded_total').length, 2_000);
  });

  test('a missing label is an empty value, not a throw', () => {
    const r = new Registry();
    const c = r.register(new Counter('t_partial_total', 'x', ['a', 'b']));
    // Instrumentation must never be able to fail the request it is measuring.
    assert.doesNotThrow(() => c.inc({ a: 'x' }));
    assert.equal(sample(r.render(), 't_partial_total', 'b=""'), 1);
  });
});

// ---------------------------------------------------------------- collectors

const REGION = 'metrics-test';
let hostId: string;
let orgId: string;

before(async () => {
  await withSystem(async (c) => {
    await c.query(
      `INSERT INTO regions (code,name) VALUES ($1,'Metrics Test') ON CONFLICT (code) DO NOTHING`,
      [REGION],
    );
    orgId = (await c.query(
      `INSERT INTO orgs (slug,name,max_concurrent) VALUES ('metrics-org','Metrics',50) RETURNING id`,
    )).rows[0].id;
    hostId = (await c.query(
      `INSERT INTO hosts (region,hostname,state,protocol_version,cores,memory_mb,endpoint,last_heartbeat_at)
       VALUES ($1,'metrics-test-host','UP',2,16,32768,'wss://metrics.example:8443', now()) RETURNING id`,
      [REGION],
    )).rows[0].id;
  });
});

after(async () => {
  await withSystem(async (c) => {
    await c.query('DELETE FROM sessions WHERE region = $1', [REGION]);
    await c.query('DELETE FROM devices WHERE region = $1', [REGION]);
    await c.query('DELETE FROM hosts WHERE region = $1', [REGION]);
    await c.query('DELETE FROM orgs WHERE id = $1', [orgId]);
    await c.query('DELETE FROM regions WHERE code = $1', [REGION]);
  });
  await closePools();
});

/** `age` is how long the device has been in `state` — `updated_at` is what the CLEANING gauge
 *  measures from, because that is the column every transition into CLEANING sets. */
const seedDevice = (state: string, age = '0 seconds') =>
  withSystem(async (c) => {
    const { rows } = await c.query(
      `INSERT INTO devices (host_id, region, platform, tier, model, os_version, state, local_id, updated_at)
       VALUES ($1,$2,'android','cuttlefish','cf_x86_64','17',$3,$4, now() - $5::interval)
       RETURNING id`,
      [hostId, REGION, state, `metrics-${randomUUID()}`, age],
    );
    return rows[0].id as string;
  });

describe('the auto-deployer, measured', () => {
  /**
   * The gap this closes is the same one `deploy/auto-deploy.sh` exists for, one level up: a timer
   * that has silently stopped looks exactly like a farm with nothing to deploy. D18 was ninety
   * minutes of a released commit sitting undeployed with nothing anywhere reporting the gap, and
   * replacing the forgetful human with a mechanism nobody measures would not have fixed it.
   *
   * Every assertion here is about telling "fine" apart from "cannot see", because the whole family
   * of failures this metric family covers is one of them being reported as the other.
   */
  let dir: string;

  const collect = async () => {
    const { collectAutodeploy, scrape } = await import('../src/metrics.ts');
    await collectAutodeploy();
    return scrape();
  };
  const touch = async (name: string, agoMs = 0) => {
    const f = join(dir, name);
    await writeFile(f, '');
    if (agoMs) { const t = new Date(Date.now() - agoMs); await utimes(f, t, t); }
  };

  before(async () => { dir = await mkdtemp(join(tmpdir(), 'mfarm-autodeploy-')); });
  after(async () => { await rm(dir, { recursive: true, force: true }); delete process.env.DEPLOY_STATE_DIR; });

  test('an unset DEPLOY_STATE_DIR is -1 everywhere, never a healthy zero', async () => {
    // Zero would read as "the timer ran this instant" and "the farm is up to date" — the two most
    // reassuring things this metric can say — about a box where the deployer is not installed.
    delete process.env.DEPLOY_STATE_DIR;
    const body = await collect();
    for (const m of ['mfarm_autodeploy_check_age_seconds', 'mfarm_autodeploy_pending_seconds',
                     'mfarm_autodeploy_blocked', 'mfarm_autodeploy_paused']) {
      assert.equal(sample(body, m), -1, m);
    }
  });

  test('a directory with no completed tick is -1, not a deployer that is merely quiet', async () => {
    process.env.DEPLOY_STATE_DIR = dir;
    assert.equal(sample(await collect(), 'mfarm_autodeploy_check_age_seconds'), -1);
  });

  test('a recent tick reports a small age and a farm that is not pending', async () => {
    process.env.DEPLOY_STATE_DIR = dir;
    await touch('last-check');
    await writeFile(join(dir, 'status'), 'current\n');
    const body = await collect();
    const age = sample(body, 'mfarm_autodeploy_check_age_seconds')!;
    assert.ok(age >= 0 && age < 60, `age was ${age}`);
    // 0 EXPLICITLY, not absent: an alert on a series that disappears is silent exactly when it
    // matters, which is the same rule DEVICE_STATES follows.
    assert.equal(sample(body, 'mfarm_autodeploy_pending_seconds'), 0);
    assert.equal(sample(body, 'mfarm_autodeploy_blocked'), 0);
  });

  test('a timer that stopped an hour ago reports an hour, which is what the alert fires on', async () => {
    process.env.DEPLOY_STATE_DIR = dir;
    await touch('last-check', 3_600_000);
    const age = sample(await collect(), 'mfarm_autodeploy_check_age_seconds')!;
    assert.ok(age > 3500 && age < 3700, `age was ${age}`);
  });

  test('a farm behind main reports how long it has been behind — D18, as a number', async () => {
    process.env.DEPLOY_STATE_DIR = dir;
    await touch('last-check');
    await touch('pending-since', 1_800_000);
    const pending = sample(await collect(), 'mfarm_autodeploy_pending_seconds')!;
    assert.ok(pending > 1700 && pending < 1900, `pending was ${pending}`);
  });

  test('a blocked commit is the one that pages; waiting and paused are not', async () => {
    process.env.DEPLOY_STATE_DIR = dir;
    await touch('last-check');
    for (const [status, blocked, paused] of [
      ['blocked', 1, 0], ['paused', 0, 1], ['waiting', 0, 0], ['current', 0, 0],
    ] as const) {
      await writeFile(join(dir, 'status'), `${status}\n`);
      const body = await collect();
      assert.equal(sample(body, 'mfarm_autodeploy_blocked'), blocked, `blocked for ${status}`);
      assert.equal(sample(body, 'mfarm_autodeploy_paused'), paused, `paused for ${status}`);
    }
  });

  /**
   * `failed-sha` is the deployer's MEMORY and outlives the incident on purpose — it is what stops
   * the timer redeploying a bad commit every five minutes. Alerting on the file's existence would
   * page forever after a farm was fixed by hand, until somebody deleted a file nobody documented,
   * so the gauge reads the status the last tick actually reached.
   */
  test('a leftover failed-sha does not page a farm that has since recovered', async () => {
    process.env.DEPLOY_STATE_DIR = dir;
    await touch('last-check');
    await writeFile(join(dir, 'failed-sha'), 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n');
    await writeFile(join(dir, 'status'), 'current\n');
    assert.equal(sample(await collect(), 'mfarm_autodeploy_blocked'), 0);
  });
});

describe('backup freshness', () => {
  // The gap these close: the sidecar logged failures and nothing scraped it, so backups could stop
  // for six weeks and every dashboard would look identical.
  let dir: string;

  const collect = async () => {
    const { collectBackups, scrape } = await import('../src/metrics.ts');
    await collectBackups();
    return scrape();
  };

  before(async () => { dir = await mkdtemp(join(tmpdir(), 'mfarm-backups-')); });
  after(async () => { await rm(dir, { recursive: true, force: true }); delete process.env.BACKUP_DIR; });

  test('an unset BACKUP_DIR reports -1, not zero', async () => {
    // Zero would read as "a backup was written this instant", which is the most dangerous possible
    // answer to give about a directory nobody has configured.
    delete process.env.BACKUP_DIR;
    assert.equal(sample(await collect(), 'mfarm_backup_age_seconds'), -1);
  });

  test('an unreadable directory reports -1 rather than a large age', async () => {
    // "We cannot see the backups" and "the backups are old" are different incidents with different
    // fixes, and the two alert rules key on exactly this difference.
    process.env.BACKUP_DIR = join(dir, 'does-not-exist');
    assert.equal(sample(await collect(), 'mfarm_backup_age_seconds'), -1);
  });

  test('an empty directory is -1, because no backup is not a fresh backup', async () => {
    process.env.BACKUP_DIR = dir;
    assert.equal(sample(await collect(), 'mfarm_backup_age_seconds'), -1);
    assert.equal(sample(await collect(), 'mfarm_backup_files'), 0);
  });

  test('a recent dump reports a small age', async () => {
    process.env.BACKUP_DIR = dir;
    await writeFile(join(dir, 'mfarm-20260823-120000.dump'), 'x');
    const body = await collect();
    const age = sample(body, 'mfarm_backup_age_seconds')!;
    assert.ok(age >= 0 && age < 60, `age was ${age}`);
    assert.equal(sample(body, 'mfarm_backup_files'), 1);
  });

  test('an old dump reports its real age, which is what the alert fires on', async () => {
    process.env.BACKUP_DIR = dir;
    const old = join(dir, 'mfarm-20260801-000000.dump');
    await writeFile(old, 'x');
    const twoDays = Date.now() - 2 * 86_400_000;
    await utimes(old, twoDays / 1000, twoDays / 1000);
    // The newest file wins, so remove the fresh one from the previous case.
    await rm(join(dir, 'mfarm-20260823-120000.dump'), { force: true });
    const age = sample(await collect(), 'mfarm_backup_age_seconds')!;
    assert.ok(age > 46_800, `MfarmBackupStale fires above 46800s; age was ${age}`);
  });

  test('a half-written dump does not count as a backup', async () => {
    // `backup.sh` writes `.dump.partial`, verifies it with `pg_restore --list`, and only then
    // renames. Counting a partial would report a backup that was never proven readable.
    process.env.BACKUP_DIR = dir;
    await rm(join(dir, 'mfarm-20260801-000000.dump'), { force: true });
    await writeFile(join(dir, 'mfarm-20260823-130000.dump.partial'), 'x');
    assert.equal(sample(await collect(), 'mfarm_backup_age_seconds'), -1);
  });

  test('the globals file alone is not a backup either', async () => {
    // It is written FIRST. A run that died inside pg_dump leaves one behind, and treating it as a
    // backup would make the most dangerous failure look like the healthiest state.
    process.env.BACKUP_DIR = dir;
    await writeFile(join(dir, 'mfarm-20260823-140000.globals.sql'), 'x');
    assert.equal(sample(await collect(), 'mfarm_backup_age_seconds'), -1);
  });
});

describe('offsite backup confirmation', () => {
  /**
   * The state this measures is the one that looks healthiest and is not: dumps being written,
   * verified and retained, every one of them on the same disk as the database. Local freshness
   * cannot see it, which is why this is a second gauge rather than a condition on the first.
   */
  let dir: string;

  const collect = async () => {
    const { collectBackups, scrape } = await import('../src/metrics.ts');
    await collectBackups();
    return scrape();
  };

  before(async () => { dir = await mkdtemp(join(tmpdir(), 'mfarm-offsite-')); });
  after(async () => { await rm(dir, { recursive: true, force: true }); delete process.env.BACKUP_DIR; });

  test('no receipt is -1, not zero', async () => {
    process.env.BACKUP_DIR = dir;
    assert.equal(sample(await collect(), 'mfarm_backup_offsite_age_seconds'), -1,
      'zero would claim a copy was confirmed this instant');
  });

  test('a receipt is reported as its age', async () => {
    process.env.BACKUP_DIR = dir;
    await writeFile(join(dir, '.offsite-receipt'), '{"newest":"mfarm-x.dump"}');
    const age = sample(await collect(), 'mfarm_backup_offsite_age_seconds')!;
    assert.ok(age >= 0 && age < 60, `expected a fresh age, got ${age}`);
  });

  test('an unreadable BACKUP_DIR is -1 here too, not a stale receipt', async () => {
    process.env.BACKUP_DIR = join(dir, 'nope');
    assert.equal(sample(await collect(), 'mfarm_backup_offsite_age_seconds'), -1);
  });

  test('the files have their own receipt and their own gauge (#393)', async () => {
    process.env.BACKUP_DIR = dir;
    await rm(join(dir, '.files-receipt'), { force: true });
    assert.equal(sample(await collect(), 'mfarm_backup_files_offsite_age_seconds'), -1,
      'the dump receipt must not vouch for the files');
    await writeFile(join(dir, '.files-receipt'), '{"files":["appstore"]}');
    const age = sample(await collect(), 'mfarm_backup_files_offsite_age_seconds')!;
    assert.ok(age >= 0 && age < 60, `expected a fresh age, got ${age}`);
  });

  test('offsite confirmation is independent of whether any dump is on disk', async () => {
    // Read before the dump listing on purpose. An empty directory says nothing about the bucket,
    // and letting one imply the other would make two separate incidents page as one.
    process.env.BACKUP_DIR = dir;
    await writeFile(join(dir, '.offsite-receipt'), '{"newest":"mfarm-x.dump"}');
    const body = await collect();
    assert.equal(sample(body, 'mfarm_backup_age_seconds'), -1, 'no dumps here');
    assert.ok(sample(body, 'mfarm_backup_offsite_age_seconds')! >= 0,
      'and yet the offsite confirmation is still measurable');
  });
});

describe('fleet collectors', () => {
  test('the enum lists in metrics.ts still match the ones in the database', async () => {
    const read = (name: string) =>
      withSystem(async (c) => {
        const { rows } = await c.query<{ v: string }>(
          `SELECT e.enumlabel AS v FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
            WHERE t.typname = $1 ORDER BY e.enumsortorder`,
          [name],
        );
        return rows.map((r) => r.v);
      });
    // If a migration adds a state and this list is not updated, the new state is still REPORTED —
    // it just never gets a zero-filled series, so an alert on it is silent until the first row
    // exists. That is the failure this catches.
    assert.deepEqual(await read('device_state'), [...DEVICE_STATES]);
    assert.deepEqual(await read('session_state'), [...SESSION_STATES]);
    assert.deepEqual(await read('host_state'), [...HOST_STATES]);
  });

  test('every device state gets a series even at zero', async () => {
    await seedDevice('READY');
    await collectFleet();
    const out = registry.render();
    for (const state of DEVICE_STATES) {
      assert.equal(
        typeof sample(out, 'mfarm_devices', `state="${state}",region="${REGION}"`),
        'number',
        `mfarm_devices{state="${state}"} is missing — an alert on it would never fire`,
      );
    }
    assert.equal(sample(out, 'mfarm_devices', `state="READY",region="${REGION}"`), 1);
    assert.equal(sample(out, 'mfarm_devices', `state="CLEANING",region="${REGION}"`), 0);
  });

  test('a device stuck in CLEANING shows up as reset-restore age', async () => {
    await seedDevice('CLEANING', '10 minutes');
    await collectFleet();
    const out = registry.render();
    assert.equal(sample(out, 'mfarm_devices', `state="CLEANING",region="${REGION}"`), 1);
    // The reset-failure signal: a restore that never completed leaves the device here by design,
    // because a device must never return to READY without a worker confirming it.
    assert.ok((sample(out, 'mfarm_device_cleaning_age_seconds_max') ?? 0) >= 600);
  });

  test('queue depth and queue age are reported', async () => {
    await withSystem((c) =>
      c.query(
        `INSERT INTO sessions (org_id, region, state, created_at)
         VALUES ($1,$2,'QUEUED', now() - interval '5 minutes')`,
        [orgId, REGION],
      ),
    );
    await collectFleet();
    const out = registry.render();
    assert.ok((sample(out, 'mfarm_sessions', 'state="QUEUED"') ?? 0) >= 1);
    assert.ok((sample(out, 'mfarm_session_queue_oldest_seconds') ?? 0) >= 300);
    for (const state of SESSION_STATES) {
      assert.equal(typeof sample(out, 'mfarm_sessions', `state="${state}"`), 'number');
    }
  });

  test('a host reports the TIMESTAMP of its last heartbeat, not an age', async () => {
    await collectFleet();
    const out = registry.render();
    const beat = sample(out, 'mfarm_host_last_heartbeat_timestamp_seconds', 'hostname="metrics-test-host"');
    assert.ok(beat && beat > 1_600_000_000, `expected a unix timestamp, got ${beat}`);
    // A timestamp is what makes "registered and never heartbeated" expressible as 0, which an age
    // gauge has to invent a number for.
    assert.ok((sample(out, 'mfarm_hosts', 'state="UP"') ?? 0) >= 1);
    for (const state of HOST_STATES) {
      assert.equal(typeof sample(out, 'mfarm_hosts', `state="${state}"`), 'number');
    }
  });

  /**
   * D73. Every non-retired host was exported, so a laptop an org enrolled to share a phone paged
   * `MfarmHostSilent` each time its lid closed and was "a device host powered on and unused" to
   * `MfarmHostIdleAndBilling` whenever it was open. Neither alert is about somebody's laptop.
   */
  test('a host an org enrolled itself is not exported as one of the farm\'s hosts', async () => {
    const up = async () => {
      await collectFleet();
      return sample(registry.render(), 'mfarm_hosts', 'state="UP"') ?? 0;
    };
    const before = await up();
    await withSystem((c) => c.query(
      `INSERT INTO hosts (region,hostname,state,protocol_version,cores,memory_mb,last_heartbeat_at,org_id)
       VALUES ($1,'metrics-enrolled-laptop','UP',2,8,16384, now() - interval '3 hours', $2)`,
      [REGION, orgId]));

    assert.equal(await up(), before, 'an enrolled laptop was counted in mfarm_hosts{state="UP"}');
    assert.equal(
      sample(registry.render(), 'mfarm_host_last_heartbeat_timestamp_seconds', 'hostname="metrics-enrolled-laptop"'),
      undefined, 'its heartbeat age is exported, which is what MfarmHostSilent fires on');
    // The control: the farm's own host is still there.
    assert.ok(sample(registry.render(), 'mfarm_host_last_heartbeat_timestamp_seconds', 'hostname="metrics-test-host"'));
  });

  /**
   * `retireHost` leaves a retired machine's devices quarantined, for the record (056). They were
   * still exported, so one retired host kept mfarm_devices{state="QUARANTINED"} above zero for good.
   */
  test('a retired host\'s devices are not exported as part of the fleet', async () => {
    const quarantined = async () => {
      await collectFleet();
      return sample(registry.render(), 'mfarm_devices', `state="QUARANTINED",region="${REGION}"`) ?? 0;
    };
    const before = await quarantined();
    const gone = (await withSystem((c) => c.query(
      `INSERT INTO hosts (region,hostname,state,protocol_version,retired_at)
       VALUES ($1,'metrics-retired-host','QUARANTINED',2, now()) RETURNING id`, [REGION]))).rows[0].id;
    await withSystem((c) => c.query(
      `INSERT INTO devices (host_id, region, platform, tier, model, os_version, state, local_id)
       VALUES ($1,$2,'android','cuttlefish','cf_x86_64','17','QUARANTINED',$3)`,
      [gone, REGION, `metrics-${randomUUID()}`]));
    assert.equal(await quarantined(), before, 'a device on a retired host was counted');

    // The control: the same device on a current host is counted.
    await seedDevice('QUARANTINED');
    assert.equal(await quarantined(), before + 1);
  });

  /**
   * D122. A host stopped from the console, or by the idle auto-stop, is DOWN, and `mark_host_down`
   * quarantines its devices. Exported like any other host, that raised MfarmHostSilent,
   * MfarmHostStatsStale, MfarmDeviceQuarantined and MfarmNoUsableDevice every night the farm was
   * switched off on purpose — two of them critical.
   */
  test('a host switched off from the console is not silent, and its devices are not quarantined capacity', async () => {
    const read = async () => {
      await collectFleet();
      const out = registry.render();
      return {
        quarantined: sample(out, 'mfarm_devices', `state="QUARANTINED",region="${REGION}"`) ?? 0,
        total: sample(out, 'mfarm_devices_total') ?? 0,
        stopped: sample(out, 'mfarm_devices_on_stopped_hosts') ?? 0,
        down: sample(out, 'mfarm_hosts', 'state="DOWN"') ?? 0,
        beat: sample(out, 'mfarm_host_last_heartbeat_timestamp_seconds', 'hostname="metrics-stopped-host"'),
        disk: sample(out, 'mfarm_host_disk_free_bytes', 'hostname="metrics-stopped-host"'),
      };
    };
    // Last heard from three hours ago: what a stopped machine looks like, and also what a dead one does.
    const host = (await withSystem((c) => c.query(
      `INSERT INTO hosts (region,hostname,state,protocol_version,cores,memory_mb,last_heartbeat_at,
                          disk_free_bytes,disk_total_bytes,stats_at)
       VALUES ($1,'metrics-stopped-host','UP',2,8,16384, now() - interval '3 hours',
               10000000000, 50000000000, now() - interval '3 hours') RETURNING id`, [REGION]))).rows[0].id;
    try {
      for (let i = 0; i < 2; i++) {
        await withSystem((c) => c.query(
          `INSERT INTO devices (host_id, region, platform, tier, model, os_version, state, local_id)
           VALUES ($1,$2,'android','cuttlefish','cf_x86_64','17','READY',$3)`,
          [host, REGION, `metrics-${randomUUID()}`]));
      }
      // The control: a host that went quiet WITHOUT being stopped still publishes its heartbeat, so
      // a machine that dies on its own still pages.
      const on = await read();
      assert.ok(on.beat && on.beat > 1_600_000_000, 'a silent host that was not stopped stopped paging');
      assert.equal(typeof on.disk, 'number');

      // Where the console's Stop and the idle auto-stop both end (operations.ts, `markDown`).
      await withSystem((c) => c.query(`SELECT mark_host_down($1, 'stopped from the console')`, [host]));
      const off = await read();
      assert.equal(off.down, on.down + 1, 'the stopped host is still counted, as DOWN');
      assert.equal(off.beat, undefined, 'a stopped host\'s heartbeat is exported — what MfarmHostSilent fires on');
      assert.equal(off.disk, undefined, 'a stopped host\'s last disk reading is exported as if it were current');
      assert.equal(off.quarantined, on.quarantined, 'the stop\'s quarantine is counted as a fault — MfarmDeviceQuarantined');
      assert.equal(off.total, on.total - 2, 'a stopped host\'s devices are counted as the fleet\'s — MfarmNoUsableDevice');
      assert.equal(off.stopped, on.stopped + 2, 'and they must still be counted where the dashboard can show them');

      // Started again: its first beat lifts the stop (`lift_host_down`) and it is the fleet's again.
      await withSystem((c) => c.query('SELECT lift_host_down($1)', [host]));
      const back = await read();
      assert.equal(back.total, on.total);
      assert.equal(back.stopped, on.stopped);
      assert.ok(back.beat);
    } finally {
      await withSystem(async (c) => {
        await c.query('DELETE FROM devices WHERE host_id = $1', [host]);
        await c.query('DELETE FROM hosts WHERE id = $1', [host]);
      });
    }
  });

  /** Migration 069. A device somebody forgot is gone, and a gauge that still counts it says it is not. */
  test('a forgotten device is not exported as part of the fleet', async () => {
    const offline = async () => {
      await collectFleet();
      return sample(registry.render(), 'mfarm_devices', `state="OFFLINE",region="${REGION}"`) ?? 0;
    };
    const id = await seedDevice('OFFLINE');
    const before = await offline();
    await withSystem((c) => c.query('UPDATE devices SET retired_at = now() WHERE id = $1', [id]));
    assert.equal(await offline(), before - 1, 'a forgotten device is still counted');

    // Hidden is never allocatable: the moment it could be handed out, it is counted again.
    await withSystem((c) => c.query(`UPDATE devices SET state = 'READY' WHERE id = $1`, [id]));
    await collectFleet();
    assert.ok((sample(registry.render(), 'mfarm_devices', `state="READY",region="${REGION}"`) ?? 0) >= 1);
  });

  test('runtime metrics need no database', () => {
    collectRuntime();
    const out = registry.render();
    assert.equal(sample(out, 'mfarm_build_info'), 1);
    assert.ok((sample(out, 'mfarm_process_resident_memory_bytes') ?? 0) > 0);
    assert.equal(typeof sample(out, 'mfarm_pg_pool_connections', 'pool="app",state="waiting"'), 'number');
  });

  test('a healthy scrape reports no scrape error and still carries the fleet gauges', async () => {
    const before = sample(await scrape(), 'mfarm_scrape_errors_total') ?? 0;
    const body = await scrape();
    // Nothing is broken here, so the counter must NOT have moved — the point of the assertion is
    // that a healthy scrape does not report an error, since the error path is what keeps a database
    // outage from turning into "target down" and hiding every other signal with it.
    assert.equal(sample(body, 'mfarm_scrape_errors_total'), before);
    assert.ok((sample(body, 'mfarm_scrape_total') ?? 0) >= 2);
    assert.match(body, /# TYPE mfarm_devices gauge/);
  });
});

// ---------------------------------------------------------------- the listener

describe('metrics listener', () => {
  test('serves /metrics on its own port and refuses everything else', async () => {
    const s = await startMetricsServer({ host: '127.0.0.1', port: 0 });
    try {
      const base = `http://127.0.0.1:${s.port}`;
      const ok = await fetch(`${base}/metrics`);
      assert.equal(ok.status, 200);
      assert.match(ok.headers.get('content-type') ?? '', /^text\/plain; version=0\.0\.4/);
      assert.match(await ok.text(), /# TYPE mfarm_devices gauge/);

      // No API routes are reachable here. That is the entire reason it is a separate server:
      // a hook or a PUBLIC_PATHS entry on the main listener cannot expose this data by mistake.
      assert.equal((await fetch(`${base}/v1/devices`)).status, 404);
      assert.equal((await fetch(`${base}/metrics`, { method: 'POST' })).status, 405);
      assert.equal((await fetch(`${base}/health`)).status, 200);
    } finally {
      await s.close();
    }
  });

  test('a token, when set, is required — and a wrong one gets no hint', async () => {
    const s = await startMetricsServer({ host: '127.0.0.1', port: 0, token: 'scrape-secret' });
    try {
      const base = `http://127.0.0.1:${s.port}`;
      const anon = await fetch(`${base}/metrics`);
      assert.equal(anon.status, 401);
      assert.equal(anon.headers.get('www-authenticate'), null, 'a challenge invites guessing');

      assert.equal((await fetch(`${base}/metrics`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
      assert.equal((await fetch(`${base}/metrics`, { headers: { authorization: 'scrape-secret' } })).status, 401);
      assert.equal(
        (await fetch(`${base}/metrics`, { headers: { authorization: 'Bearer scrape-secret' } })).status,
        200,
      );
      // Liveness stays open: a probe on this port must not need the scrape credential.
      assert.equal((await fetch(`${base}/health`)).status, 200);
    } finally {
      await s.close();
    }
  });

  test('close() releases the port', async () => {
    const s = await startMetricsServer({ host: '127.0.0.1', port: 0 });
    const port = s.port;
    await s.close();
    const again = await startMetricsServer({ host: '127.0.0.1', port });
    assert.equal(again.port, port);
    await again.close();
  });
});

// ---------------------------------------------------------------- the tunnel gauge

/**
 * `mfarm_tunnel_hosts_connected` exists because nothing else in this file observes the connection a
 * live view rides. A host beats over plain HTTPS, so it can report every device READY, pass every
 * other gauge here, and still have every live view dead.
 */
describe('mfarm_tunnel_hosts_connected', () => {
  after(() => setTunnelSource(undefined));

  /** A registry holding `fleet` of the farm's tunnels and `enrolled` laptops'. */
  const view = (fleet: number, enrolled = 0, has: (id: string) => boolean = () => false) =>
    ({ fleetSize: fleet, enrolledSize: enrolled, has });

  test('reports what the source says', () => {
    setTunnelSource(view(3));
    collectRuntime();
    assert.equal(sample(registry.render(), 'mfarm_tunnel_hosts_connected'), 3);
  });

  test('is present as an explicit zero, not absent', () => {
    setTunnelSource(view(0));
    collectRuntime();
    // The whole point of the gauge is the == 0 case. A series that disappears when it reaches zero
    // makes that condition unalertable, which is the failure DEVICE_STATES exists to avoid.
    assert.equal(sample(registry.render(), 'mfarm_tunnel_hosts_connected'), 0);
  });

  test('reads at scrape time, so a tunnel opening or closing shows up', () => {
    // A laptop opens and closes its lid. A count captured once at startup would be a permanent zero.
    let live = 0;
    setTunnelSource({ get fleetSize() { return live; }, enrolledSize: 0, has: () => false });
    collectRuntime();
    assert.equal(sample(registry.render(), 'mfarm_tunnel_hosts_connected'), 0);
    live = 2;
    collectRuntime();
    assert.equal(sample(registry.render(), 'mfarm_tunnel_hosts_connected'), 2);
  });

  test('with no source wired, reports zero rather than vanishing', () => {
    setTunnelSource(undefined);
    collectRuntime();
    assert.equal(sample(registry.render(), 'mfarm_tunnel_hosts_connected'), 0);
  });

  /**
   * D84. An enrolled laptop's tunnel was counted as the farm's, so a stopped device host read as
   * running and a device host with a dead tunnel read as connected.
   */
  test('a laptop an org enrolled is counted apart, never as one of the farm\'s tunnels', () => {
    setTunnelSource(view(0, 1));
    collectRuntime();
    assert.equal(sample(registry.render(), 'mfarm_tunnel_hosts_connected'), 0, 'the laptop was counted as the farm\'s');
    assert.equal(sample(registry.render(), 'mfarm_tunnel_enrolled_hosts_connected'), 1);
  });

  /**
   * D84's alert side. "READY devices and no tunnel", read across the whole farm, could not fire while a
   * laptop was connected and could not see one of two hosts losing its tunnel. Per host, it can.
   */
  test('a fleet host with a READY device and no tunnel is counted; a laptop and a host with nothing READY are not', async () => {
    const ids = await withSystem(async (c) => {
      const host = async (name: string, org: string | null) => (await c.query<{ id: string }>(
        `INSERT INTO hosts (region,hostname,state,protocol_version,cores,memory_mb,last_heartbeat_at,org_id)
         VALUES ($1,$2,'UP',2,8,16384, now(), $3) RETURNING id`, [REGION, name, org])).rows[0]!.id;
      const device = (h: string, state: string) => c.query(
        `INSERT INTO devices (host_id, region, platform, tier, model, os_version, state, local_id)
         VALUES ($1,$2,'android','cuttlefish','cf_x86_64','17',$3,$4)`, [h, REGION, state, `metrics-${randomUUID()}`]);
      const fleet = await host('metrics-gap-fleet', null);
      const laptop = await host('metrics-gap-laptop', orgId);
      const busy = await host('metrics-gap-busy', null);
      await device(fleet, 'READY');
      await device(laptop, 'READY');
      await device(busy, 'CLEANING');
      return { fleet, laptop, busy };
    });
    const ours = new Set(Object.values(ids));
    const gap = async () => {
      await collectTunnelGaps();
      return sample(registry.render(), 'mfarm_fleet_hosts_ready_without_tunnel');
    };
    // Every other host on this database holds a tunnel; none of these three does.
    setTunnelSource(view(1, 0, (id) => !ours.has(id)));
    assert.equal(await gap(), 1, 'only the fleet host with a READY device is a dead live view');
    setTunnelSource(view(1, 0, (id) => id === ids.fleet || !ours.has(id)));
    assert.equal(await gap(), 0, 'its tunnel came back');
    setTunnelSource(undefined);
    assert.equal(await gap(), 0, 'no registry, nothing to compare against');
  });
});
