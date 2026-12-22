/**
 * A device host nobody has used for an hour stops itself (ADR-0054).
 *
 * ---------------------------------------------------------------- what this file is about
 *
 * The feature is a control plane switching off a machine on its own, so most of this file is about
 * when it must NOT: a session on it, a device being reset, a queue for its region, an AI run, a
 * machine somebody just started outside the console, an enrolled laptop, a machine off the
 * allow-list, and a farm with the idle stop switched off. One test only says it does stop, and one
 * says the server runs it by itself (a sweep nobody calls is a feature nobody has).
 *
 * "An hour ago" is written into the rows rather than wound in through a shorter limit, so every test
 * runs against the production hour.
 *
 * ---------------------------------------------------------------- how the provider is faked
 *
 * `globalThis.fetch` is replaced, as in `infra-power.test.ts`, and each instance has its own status
 * and last start. Every host a test creates is retired at the end of it, so the next test's sweep,
 * which reads the whole fleet, sees only its own.
 */
process.env.RATE_LIMIT_MAX = '10000';
process.env.GCP_PROJECT = 'mfarm-test';
const TAG = Math.random().toString(36).slice(2, 8);
const NAMES = Array.from({ length: 20 }, (_, i) => `idle-${i}-${TAG}`);
process.env.MFARM_POWER_INSTANCES = NAMES.map((n) => `${n}:asia-south1-c`).join(',');
process.env.INFRA_POWER_SETTLE_MS = '1000';
// Every sweep reads the provider, so a test does not wait out the five-minute read throttle.
process.env.MFARM_IDLE_STOP_READ_EVERY_MS = '0';
delete process.env.MFARM_IDLE_STOP_MINUTES;

import { test, before, after, afterEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/http/server.ts';
import { withSystem, closePools } from '../src/db.ts';
import { resetCloudCache } from '../src/infra/cloud.ts';
import { sweepIdleHosts, resetIdleStop, IDLE_STOP_ACTOR } from '../src/infra/idleStop.ts';
import { autoStopByHost, idleStopMs } from '../src/infra/idleness.ts';

const REGION = `idle-${TAG}`;
let orgId = '';
let next = 0;
const created: string[] = [];

const realFetch = globalThis.fetch;
let calls: Array<{ method: string; url: string }> = [];

/** What each instance reports: GCE's status word and when it was last started. */
let machines: Record<string, { status: string; startedAgoMs?: number; refuse?: number }> = {};

function fakeCloud(): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ method, url });
    if (url.includes('/computeMetadata/v1/instance/name')) return new Response('mfarm-cp-test');
    if (url.includes('/service-accounts/default/token')) {
      return new Response(JSON.stringify({ access_token: 'fake', expires_in: 3600 }),
        { headers: { 'content-type': 'application/json' } });
    }
    const name = /\/instances\/([^/]+)/.exec(url)?.[1] ?? '';
    const m = machines[name] ?? { status: 'TERMINATED' };
    if (/\/(start|stop|reset)$/.test(url)) {
      if (m.refuse) return new Response('refused', { status: m.refuse });
      m.status = url.endsWith('/stop') ? 'TERMINATED' : 'RUNNING';
      return new Response('{}', { headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      status: m.status,
      ...(m.startedAgoMs !== undefined
        ? { lastStartTimestamp: new Date(Date.now() - m.startedAgoMs).toISOString() } : {}),
    }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

const q = <T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  withSystem(async (c) => (await c.query<T>(sql, params)).rows);

const HOUR = 3600_000;

/**
 * A fleet host on the allow-list, powered on `poweredAgoMs` ago, and the machine behind it RUNNING
 * since then unless the test says otherwise.
 */
async function host(poweredAgoMs = 2 * HOUR, opts: { org?: string } = {}) {
  const hostname = NAMES[next++]!;
  const [{ id }] = await q<{ id: string }>(
    `INSERT INTO hosts (region, hostname, state, protocol_version, up_since, last_heartbeat_at, cores, memory_mb, org_id)
     VALUES ($1, $2, 'UP', 2, now() - make_interval(secs => $3::float8 / 1000), now(), 8, 32768, $4) RETURNING id`,
    [REGION, hostname, poweredAgoMs, opts.org ?? null]);
  await q(`INSERT INTO host_power_intervals (host_id, started_at)
           VALUES ($1, now() - make_interval(secs => $2::float8 / 1000))`, [id, poweredAgoMs]);
  machines[hostname] = { status: 'RUNNING', startedAgoMs: poweredAgoMs };
  created.push(id);
  return { id, hostname };
}

const device = (hostId: string, state = 'READY') => q<{ id: string }>(
  `INSERT INTO devices (host_id, region, platform, tier, model, os_version, state, capabilities, local_id)
   VALUES ($1, $2, 'android', 'cuttlefish', 'Pixel Test', '14', $3, '[]'::jsonb, $4) RETURNING id`,
  [hostId, REGION, state, `cf-${randomUUID().slice(0, 6)}`]).then((r) => r[0]!.id);

const stopsOf = (hostname: string) =>
  calls.filter((c) => c.method === 'POST' && c.url.includes(`/instances/${hostname}/stop`));
const readsOf = (hostname: string) =>
  calls.filter((c) => c.method === 'GET' && c.url.includes(`/instances/${hostname}`));

before(async () => {
  await withSystem(async (c) => {
    await c.query(`INSERT INTO regions (code, name) VALUES ($1, 'Idle Test') ON CONFLICT (code) DO NOTHING`, [REGION]);
    orgId = (await c.query(`INSERT INTO orgs (slug, name, max_concurrent) VALUES ($1, 'Idle', 50) RETURNING id`,
      [`idle-${randomUUID()}`])).rows[0].id;
    /**
     * A run left queued by an earlier file holds EVERY host, because a run with no region can take
     * a device anywhere. That is the rule this file tests, so it would fail every "it stops" case
     * here for a reason that is not this file's. Nothing runs them in this process.
     */
    await c.query(`UPDATE ai_runs SET status = 'cancelled' WHERE status IN ('queued', 'running') AND region IS NULL`);
  });
  fakeCloud();
});

afterEach(async () => {
  // Out of the fleet, so the next test's sweep sees only its own hosts.
  if (created.length) await q('UPDATE hosts SET retired_at = now() WHERE id = ANY($1::uuid[])', [created]);
  created.length = 0;
  calls = [];
  machines = {};
  resetIdleStop();
  resetCloudCache();
  delete process.env.MFARM_IDLE_STOP_MINUTES;
});

after(async () => {
  globalThis.fetch = realFetch;
  /**
   * DELETED, not only retired. Each host here is UP with an open power interval, and nothing in this
   * process ever marks it DOWN, so a retired one kept its interval open for good: 166 of them on one
   * developer's database, which made every past day read as powered and left `infra-api`'s #343 test
   * with nothing to judge. Deleting a host cascades to its devices and its power intervals (056).
   */
  await q('DELETE FROM hosts WHERE region = $1', [REGION]);
  await q('DELETE FROM orgs WHERE id = $1', [orgId]);
  await q('DELETE FROM regions WHERE code = $1', [REGION]);
  await closePools();
});

describe('an idle host stops itself (ADR-0054)', () => {
  test('idle for over an hour: stopped through the console\'s own Stop, with the farm as the actor', async () => {
    const h = await host(2 * HOUR);
    const out = await sweepIdleHosts();

    assert.equal(stopsOf(h.hostname).length, 1, 'the idle machine was not stopped');
    assert.match(stopsOf(h.hostname)[0]!.url, /\/projects\/mfarm-test\/zones\/asia-south1-c\/instances\//);
    assert.deepEqual(out.stopped.map((s) => s.hostname), [h.hostname]);

    const [op] = await q<{ action: string; result: string; actor_email: string; actor_user_id: string | null;
                           actor_org_id: string | null; params: { reason: string } }>(
      `SELECT action, result, actor_email, actor_user_id, actor_org_id, params
         FROM infra_operations WHERE target_id = $1`, [h.id]);
    assert.equal(op!.action, 'stop-host', 'the same row a console Stop writes');
    assert.equal(op!.result, 'succeeded');
    assert.equal(op!.actor_email, IDLE_STOP_ACTOR.system, 'the log says the farm did it');
    assert.equal(op!.actor_user_id, null, 'and no person');
    assert.equal(op!.actor_org_id, null);
    assert.match(op!.params.reason, /^idle for 1[12]\d minutes: no session, queue or AI run since /);

    const [row] = await q<{ state: string }>('SELECT state::text AS state FROM hosts WHERE id = $1', [h.id]);
    assert.equal(row!.state, 'DOWN', 'marked DOWN as a console stop marks it, so the ledger closes');
  });

  test('just under the hour is not over it', async () => {
    const h = await host(55 * 60_000);
    await sweepIdleHosts();
    assert.equal(stopsOf(h.hostname).length, 0);
    assert.equal(readsOf(h.hostname).length, 0, 'not even read: the database said it was not idle');
    const card = (await autoStopByHost()).get(h.id)!;
    assert.equal(card.heldBy, null);
    assert.equal(card.afterMinutes, 60);
    const left = Date.parse(card.at!) - Date.now();
    assert.ok(left > 4 * 60_000 && left < 6 * 60_000, `the card says it stops in ${left} ms, not about five minutes`);
  });

  test('a session on it keeps it on, however long ago it was powered on', async () => {
    const h = await host(5 * HOUR);
    const d = await device(h.id, 'SESSION_ACTIVE');
    await q(`INSERT INTO sessions (org_id, device_id, state, requested, constraints, region, started_at, created_at)
             VALUES ($1, $2, 'ACTIVE', '{}'::jsonb, '{}'::jsonb, $3, now() - interval '4 hours', now() - interval '4 hours')`,
      [orgId, d, REGION]);
    await sweepIdleHosts();
    assert.equal(stopsOf(h.hostname).length, 0, 'stopped a machine with a session on it');
    assert.equal((await autoStopByHost()).get(h.id)!.heldBy, 'a session is running on it');
  });

  test('a device being reset keeps it on', async () => {
    const h = await host(5 * HOUR);
    await device(h.id, 'CLEANING');
    await sweepIdleHosts();
    assert.equal(stopsOf(h.hostname).length, 0);
    assert.equal((await autoStopByHost()).get(h.id)!.heldBy, 'one of its devices is in use or being reset');
  });

  test('a session that ended ten minutes ago starts the hour again', async () => {
    const h = await host(5 * HOUR);
    const d = await device(h.id);
    await q(`INSERT INTO sessions (org_id, device_id, state, requested, constraints, region, created_at, started_at, ended_at)
             VALUES ($1, $2, 'ENDED', '{}'::jsonb, '{}'::jsonb, $3,
                     now() - interval '40 minutes', now() - interval '40 minutes', now() - interval '10 minutes')`,
      [orgId, d, REGION]);
    await sweepIdleHosts();
    assert.equal(stopsOf(h.hostname).length, 0);
    const left = Date.parse((await autoStopByHost()).get(h.id)!.at!) - Date.now();
    assert.ok(left > 49 * 60_000 && left < 51 * 60_000, `measured from the session's end; it said ${left} ms`);
  });

  test('a session queued for its region, or an AI run with no region, keeps it on', async () => {
    const h = await host(5 * HOUR);
    const [queued] = await q<{ id: string }>(
      `INSERT INTO sessions (org_id, state, requested, constraints, region, created_at)
       VALUES ($1, 'QUEUED', '{}'::jsonb, '{}'::jsonb, $2, now() - interval '3 hours') RETURNING id`, [orgId, REGION]);
    await sweepIdleHosts();
    assert.equal(stopsOf(h.hostname).length, 0, 'stopped the capacity a queued session is waiting for');
    assert.equal((await autoStopByHost()).get(h.id)!.heldBy, 'a session is queued for its region');
    await q(`UPDATE sessions SET state = 'FAILED', ended_at = now() - interval '2 hours' WHERE id = $1`, [queued!.id]);

    const [run] = await q<{ id: string }>(
      `INSERT INTO ai_runs (org_id, prompt, profile, platform, region, step_cap, created_at)
       VALUES ($1, 'Open the app', 'flash', 'android', NULL, 40, now() - interval '3 hours') RETURNING id`, [orgId]);
    try {
      await sweepIdleHosts();
      assert.equal(stopsOf(h.hostname).length, 0, 'an AI run with no region can take a device on any host');
      assert.equal((await autoStopByHost()).get(h.id)!.heldBy, 'an AI run is queued or running');
    } finally {
      await q(`UPDATE ai_runs SET status = 'cancelled' WHERE id = $1`, [run!.id]);
    }
    await sweepIdleHosts();
    assert.equal(stopsOf(h.hostname).length, 1, 'with nothing left holding it, it stops');
  });

  test('a machine started outside the console is not judged by what the database last heard', async () => {
    // The ledger says three days; the provider says somebody started it five minutes ago and its
    // worker has not beaten yet. Stopping it would switch off a machine somebody is waiting for.
    const h = await host(72 * HOUR);
    machines[h.hostname] = { status: 'RUNNING', startedAgoMs: 5 * 60_000 };
    await sweepIdleHosts();
    assert.equal(readsOf(h.hostname).length, 1, 'the provider was asked');
    assert.equal(stopsOf(h.hostname).length, 0, 'stopped a machine five minutes after somebody started it');
  });

  test('a console operation on the host is activity, so a Start is never undone by the next sweep', async () => {
    const h = await host(3 * HOUR);
    machines[h.hostname] = { status: 'RUNNING' };  // the provider gives no start time
    await q(`INSERT INTO infra_operations (actor_email, action, target_kind, target_id, target_label, result, finished_at)
             VALUES ('someone@example.test', 'resume-host', 'host', $1, $2, 'succeeded', now())`, [h.id, h.hostname]);
    await sweepIdleHosts();
    assert.equal(stopsOf(h.hostname).length, 0);
  });

  test('never: an enrolled host, a stopped machine, or a farm with the idle stop off', async () => {
    const laptop = await host(9 * HOUR, { org: orgId });
    const stopped = await host(9 * HOUR);
    machines[stopped.hostname] = { status: 'TERMINATED', startedAgoMs: 9 * HOUR };
    await sweepIdleHosts();
    assert.equal(readsOf(laptop.hostname).length, 0, 'an enrolled laptop is not the farm\'s to switch off');
    assert.equal(stopsOf(laptop.hostname).length, 0);
    assert.equal(stopsOf(stopped.hostname).length, 0, 'a stopped machine was asked to stop');
    assert.equal(await q('SELECT 1 FROM infra_operations WHERE target_id = $1', [stopped.id]).then((r) => r.length), 0,
      'and nothing was written about it');

    const idle = await host(9 * HOUR);
    process.env.MFARM_IDLE_STOP_MINUTES = '0';
    assert.equal(idleStopMs(), null);
    await sweepIdleHosts();
    assert.equal(calls.filter((c) => c.url.includes(idle.hostname)).length, 0, 'switched off means not even read');
    assert.equal((await autoStopByHost()).size, 0, 'and the card says nothing');

    process.env.MFARM_IDLE_STOP_MINUTES = '600';
    await sweepIdleHosts();
    assert.equal(stopsOf(idle.hostname).length, 0, 'nine hours is not over a ten-hour limit');
    process.env.MFARM_IDLE_STOP_MINUTES = 'an hour';
    assert.equal(idleStopMs(), 60 * 60_000, 'a typo falls back to the hour, not to off');
  });

  test('a stop the provider refused is in the log once, not once a sweep', async () => {
    const h = await host(2 * HOUR);
    machines[h.hostname]!.refuse = 403;
    await sweepIdleHosts();
    await sweepIdleHosts();
    await sweepIdleHosts();
    assert.equal(stopsOf(h.hostname).length, 1, 'retried a refused stop on every sweep');
    const ops = await q<{ result: string }>('SELECT result FROM infra_operations WHERE target_id = $1', [h.id]);
    assert.deepEqual(ops.map((o) => o.result), ['failed']);
  });
});

describe('the server runs it by itself', () => {
  let app: FastifyInstance;
  after(async () => { await app?.close(); });

  test('on the reaper\'s timer, with nobody calling it', async () => {
    app = await buildServer({ logger: false, reaperIntervalMs: 100 });
    const h = await host(2 * HOUR);
    const deadline = Date.now() + 10_000;
    while (stopsOf(h.hostname).length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(stopsOf(h.hostname).length, 1, 'the server never swept: a sweep nobody calls stops nothing');
  });
});
