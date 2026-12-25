/**
 * A queued session starts a stopped farm (ADR-0081): the other half of the idle stop (ADR-0054).
 *
 * Like `infra-idle-stop.test.ts`, most of this file is about when the farm must NOT switch a machine
 * on: a region with a host up, one started a minute ago, one whose start failed, a farm past its
 * daily cap, a farm with the auto start off, an enrolled laptop and a retired host. One test says it
 * does start one, one says a caller is told so, and one says the server does it by itself.
 *
 * The provider is faked by replacing `globalThis.fetch`, as in `infra-power.test.ts`. Every host a
 * test creates is retired at the end of it, and every queued session ended, so a sweep reads only
 * the test's own.
 */
process.env.RATE_LIMIT_MAX = '10000';
process.env.GCP_PROJECT = 'mfarm-test';
const TAG = Math.random().toString(36).slice(2, 8);
const NAMES = Array.from({ length: 20 }, (_, i) => `auto-${i}-${TAG}`);
process.env.MFARM_POWER_INSTANCES = NAMES.map((n) => `${n}:asia-south1-c`).join(',');
process.env.INFRA_POWER_SETTLE_MS = '1000';
delete process.env.MFARM_AUTO_START;
delete process.env.MFARM_AUTO_START_COOLDOWN_MINUTES;
/**
 * The cap counts the farm's own starts in the last day, farm-wide, from a log that is append-only:
 * every run of this file adds to it. So the cap is lifted here, and the one test about it sets it
 * relative to what the log already holds.
 */
const NO_CAP = '1000';
process.env.MFARM_AUTO_START_MAX_PER_DAY = NO_CAP;

import { test, before, after, afterEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/http/server.ts';
import { withSystem, closePools } from '../src/db.ts';
import { resetCloudCache } from '../src/infra/cloud.ts';
import { createApiKey } from '../src/auth.ts';
import {
  AUTO_START_ACTOR, actOnPlan, autoStartSentence, planAutoStart, resetAutoStart, sweepQueuedDemand,
} from '../src/infra/autoStart.ts';

const REGION = `auto-${TAG}`;
let orgId = '';
let next = 0;
const created: string[] = [];
const sessions: string[] = [];

const realFetch = globalThis.fetch;
let calls: Array<{ method: string; url: string }> = [];
let machines: Record<string, { status: string; refuse?: number }> = {};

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
      if (m.refuse) return new Response('refused by the provider', { status: m.refuse });
      m.status = url.endsWith('/stop') ? 'TERMINATED' : 'RUNNING';
      machines[name] = m;
      return new Response('{}', { headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ status: m.status }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

const q = <T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  withSystem(async (c) => (await c.query<T>(sql, params)).rows);

const HOUR = 3600_000;

/** A fleet host on the allow-list, stopped (DOWN) since it was last powered `poweredAgoMs` ago. */
async function host(opts: { state?: string; org?: string; poweredAgoMs?: number; retired?: boolean } = {}) {
  const hostname = NAMES[next++]!;
  const [{ id }] = await q<{ id: string }>(
    `INSERT INTO hosts (region, hostname, state, protocol_version, last_heartbeat_at, cores, memory_mb, org_id, retired_at)
     VALUES ($1, $2, $3::host_state, 2, now() - interval '2 hours', 8, 32768, $4, CASE WHEN $5 THEN now() END) RETURNING id`,
    [REGION, hostname, opts.state ?? 'DOWN', opts.org ?? null, opts.retired ?? false]);
  const ago = opts.poweredAgoMs ?? 3 * HOUR;
  await q(`INSERT INTO host_power_intervals (host_id, started_at, ended_at)
           VALUES ($1, now() - make_interval(secs => $2::float8 / 1000), now() - interval '2 hours')`, [id, ago]);
  machines[hostname] = { status: opts.state === 'UP' ? 'RUNNING' : 'TERMINATED' };
  created.push(id);
  return { id, hostname };
}

async function queued(): Promise<string> {
  const [{ id }] = await q<{ id: string }>(
    `INSERT INTO sessions (org_id, state, requested, constraints, region, created_at)
     VALUES ($1, 'QUEUED', '{}'::jsonb, '{}'::jsonb, $2, now() - interval '1 minute') RETURNING id`, [orgId, REGION]);
  sessions.push(id);
  return id;
}

const startsOf = (hostname: string) =>
  calls.filter((c) => c.method === 'POST' && c.url.includes(`/instances/${hostname}/start`));
const allStarts = () => calls.filter((c) => c.method === 'POST' && c.url.endsWith('/start'));

before(async () => {
  await withSystem(async (c) => {
    await c.query(`INSERT INTO regions (code, name) VALUES ($1, 'Auto Start Test') ON CONFLICT (code) DO NOTHING`, [REGION]);
    orgId = (await c.query(`INSERT INTO orgs (slug, name, max_concurrent) VALUES ($1, 'AutoStart', 50) RETURNING id`,
      [`auto-${randomUUID()}`])).rows[0].id;
  });
  fakeCloud();
});

afterEach(async () => {
  if (sessions.length) {
    await q(`UPDATE sessions SET state = 'FAILED', ended_at = now() WHERE id = ANY($1::uuid[])`, [sessions]);
  }
  sessions.length = 0;
  if (created.length) await q('UPDATE hosts SET retired_at = now() WHERE id = ANY($1::uuid[])', [created]);
  created.length = 0;
  // The cool-down reads the operations log by host, and every test has hosts of its own, so a
  // start one test made is never another's. The log is append-only and keeps them.
  calls = [];
  machines = {};
  resetAutoStart();
  resetCloudCache();
  delete process.env.MFARM_AUTO_START;
  delete process.env.MFARM_AUTO_START_COOLDOWN_MINUTES;
  process.env.MFARM_AUTO_START_MAX_PER_DAY = NO_CAP;
});

after(async () => {
  globalThis.fetch = realFetch;
  await q('DELETE FROM sessions WHERE region = $1', [REGION]);
  await q('DELETE FROM hosts WHERE region = $1', [REGION]);
  await q('DELETE FROM orgs WHERE id = $1', [orgId]);
  await q('DELETE FROM regions WHERE code = $1', [REGION]);
  await closePools();
});

describe('a queued session starts a stopped farm (ADR-0081)', () => {
  test('a cold region with a queue: ONE host started, the most recently powered, with the farm as the actor', async () => {
    const older = await host({ poweredAgoMs: 30 * HOUR });
    const newer = await host({ poweredAgoMs: 3 * HOUR });
    await queued();
    await queued();

    const out = await sweepQueuedDemand();
    assert.deepEqual(out.filter((r) => r.region === REGION), [{ region: REGION, plan: 'start' }]);
    assert.equal(startsOf(newer.hostname).length, 1, 'the host last powered is the one started');
    assert.equal(startsOf(older.hostname).length, 0, 'two queued sessions are one start, not two');
    assert.match(startsOf(newer.hostname)[0]!.url, /\/projects\/mfarm-test\/zones\/asia-south1-c\/instances\//);

    const [op] = await q<{ action: string; result: string; actor_email: string; actor_user_id: string | null;
                           params: { reason: string } }>(
      `SELECT action, result, actor_email, actor_user_id, params FROM infra_operations WHERE target_id = $1`, [newer.id]);
    assert.equal(op!.action, 'start-host', 'the same row a console Start writes');
    assert.equal(op!.result, 'succeeded');
    assert.equal(op!.actor_email, AUTO_START_ACTOR.system, 'the log says the farm did it');
    assert.equal(op!.actor_user_id, null);
    assert.match(op!.params.reason, /^a session has been queued for auto-\w+ since .* UTC and no device host there was running$/);

    // The next sweep, a minute later, sees the start it made and does not make another.
    const again = await sweepQueuedDemand();
    assert.deepEqual(again.filter((r) => r.region === REGION), [{ region: REGION, plan: 'starting' }]);
    assert.equal(allStarts().length, 1, 'a host that is still booting was started again');
  });

  test('a host up in the region: an ordinary queue, nothing started, nothing said', async () => {
    await host({ state: 'UP' });
    await host();
    await queued();
    const plan = await planAutoStart(REGION);
    assert.deepEqual(plan, { kind: 'none' });
    assert.equal(autoStartSentence(plan), null);
    await sweepQueuedDemand();
    assert.equal(allStarts().length, 0);

    // A draining host still serves, so it is not a cold region either.
    await q(`UPDATE hosts SET state = 'DRAINING' WHERE id = $1`, [created[0]]);
    assert.deepEqual(await planAutoStart(REGION), { kind: 'none' });
  });

  test('no queue, no start: a stopped farm nobody is waiting for stays stopped', async () => {
    await host();
    await sweepQueuedDemand();
    assert.equal(allStarts().length, 0, 'started a machine nobody asked for');
  });

  test('a start a person made counts: the farm says it is starting and starts nothing', async () => {
    const h = await host();
    await queued();
    await q(`INSERT INTO infra_operations (actor_email, action, target_kind, target_id, target_label, result, finished_at)
             VALUES ('someone@example.test', 'start-host', 'host', $1, $2, 'accepted', now())`, [h.id, h.hostname]);
    const plan = await planAutoStart(REGION);
    assert.equal(plan.kind, 'starting');
    assert.match(autoStartSentence(plan)!, new RegExp(`^A device host \\(${h.hostname}\\) is starting: about 8 minutes more\\.`));
    await sweepQueuedDemand();
    assert.equal(allStarts().length, 0);
  });

  test('a start the provider refused is tried once per cool-down, and the caller is told why', async () => {
    const h = await host();
    machines[h.hostname]!.refuse = 403;
    await queued();
    await sweepQueuedDemand();
    await sweepQueuedDemand();
    await sweepQueuedDemand();
    assert.equal(startsOf(h.hostname).length, 1, 'retried a refused start on every sweep');
    const plan = await planAutoStart(REGION);
    assert.equal(plan.kind, 'refused');
    assert.match(autoStartSentence(plan)!,
      new RegExp(`^No device host is running: starting ${h.hostname} failed at \\d\\d:\\d\\d UTC \\(.+\\); the farm tries again after a cool-down`));

    // After the cool-down it is tried again: a provider that refused once may not refuse twice.
    process.env.MFARM_AUTO_START_COOLDOWN_MINUTES = '0';
    delete machines[h.hostname]!.refuse;
    await sweepQueuedDemand();
    assert.equal(startsOf(h.hostname).length, 2);
  });

  test('the daily cap: past it the farm starts nothing and says so', async () => {
    await host();
    await queued();
    const [{ n }] = await q<{ n: string }>(
      `SELECT count(*) AS n FROM infra_operations
        WHERE action = 'start-host' AND actor_email = $1 AND requested_at > now() - interval '24 hours'`,
      [AUTO_START_ACTOR.system]);
    const already = Number(n) + 2;
    process.env.MFARM_AUTO_START_MAX_PER_DAY = String(already);
    for (let i = 0; i < 2; i++) {
      // Earlier auto starts today, for hosts this region no longer has.
      await q(`INSERT INTO infra_operations (actor_email, action, target_kind, target_id, target_label, result, finished_at, requested_at)
               VALUES ($1, 'start-host', 'host', $2, $3, 'succeeded', now(), now() - interval '3 hours')`,
        [AUTO_START_ACTOR.system, randomUUID(), NAMES[19]]);
    }
    const plan = await planAutoStart(REGION);
    assert.equal(plan.kind, 'refused');
    assert.match(autoStartSentence(plan)!, new RegExp(`has already started ${already} today, its limit \\(MFARM_AUTO_START_MAX_PER_DAY\\)`));
    await sweepQueuedDemand();
    assert.equal(allStarts().length, 0, 'started a machine past the cap');

    process.env.MFARM_AUTO_START_MAX_PER_DAY = String(already + 1);
    assert.equal((await planAutoStart(REGION)).kind, 'start', 'the cap counts, it does not latch');
  });

  test('never: with the auto start off, an enrolled laptop, a retired host, or a host off the allow-list', async () => {
    await queued();
    await host({ org: orgId });
    await host({ retired: true });
    // On no allow-list: the farm cannot switch it on, and does not try.
    const [{ id: offList }] = await q<{ id: string }>(
      `INSERT INTO hosts (region, hostname, state, protocol_version, cores, memory_mb)
       VALUES ($1, $2, 'DOWN', 2, 8, 32768) RETURNING id`, [REGION, `elsewhere-${TAG}`]);
    created.push(offList);

    let plan = await planAutoStart(REGION);
    assert.deepEqual(plan, { kind: 'refused',
      why: 'every device host in this region is stopped, and none of them is one the farm can switch on' });
    await sweepQueuedDemand();
    assert.equal(allStarts().length, 0, 'started a laptop, a retired host, or one off the allow-list');

    const h = await host();
    process.env.MFARM_AUTO_START = 'off';
    plan = await planAutoStart(REGION);
    assert.equal(plan.kind, 'refused');
    assert.match(autoStartSentence(plan)!, /MFARM_AUTO_START=off/);
    await sweepQueuedDemand();
    assert.equal(startsOf(h.hostname).length, 0, 'switched off means off');
  });

  test('one region at a time: a request and the sweep racing start one machine, not two', async () => {
    const h = await host();
    await queued();
    const plan = await planAutoStart(REGION);
    await Promise.all([actOnPlan(REGION, plan, 'a request'), actOnPlan(REGION, plan, 'the sweep')]);
    assert.equal(startsOf(h.hostname).length, 1);
  });
});

describe('the caller is told, and the server does it by itself', () => {
  let app: FastifyInstance;
  after(async () => { await app?.close(); });

  test('POST /v1/sessions on a cold farm: 202, "starting one", the host and the ETA; GET says it is on its way', async () => {
    app = await buildServer({ logger: false });
    const h = await host();
    const apiKey = (await createApiKey(orgId, 'test fixture — auto start', { scope: 'full' })).plaintext;
    const created202 = await app.inject({
      method: 'POST', url: '/v1/sessions',
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { region: REGION, platform: 'android' },
    });
    assert.equal(created202.statusCode, 202, created202.body);
    const body = created202.json() as {
      session: { id: string; state: string; hostStart?: { state: string; hostname?: string; etaMinutes?: number; message: string } };
      message: string;
    };
    sessions.push(body.session.id);
    assert.equal(body.session.state, 'QUEUED');
    assert.deepEqual(body.session.hostStart && { ...body.session.hostStart, message: undefined },
      { state: 'starting', hostname: h.hostname, etaMinutes: 8, message: undefined });
    assert.match(body.message, new RegExp(`^No device host is running, so the farm is starting one \\(${h.hostname}\\): about 8 minutes\\.`));
    assert.equal(body.session.hostStart!.message, body.message);

    // The start is not awaited by the request; it lands a moment later.
    const deadline = Date.now() + 5_000;
    while (startsOf(h.hostname).length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.equal(startsOf(h.hostname).length, 1, 'the request said it was starting one and did not');
    await waitForOp(h.id);

    const got = await app.inject({
      method: 'GET', url: `/v1/sessions/${body.session.id}`, headers: { authorization: `Bearer ${apiKey}` },
    });
    assert.equal(got.statusCode, 200, got.body);
    const s = (got.json() as { session: { hostStart?: { state: string; hostname?: string; message: string } } }).session;
    assert.equal(s.hostStart?.state, 'starting');
    assert.equal(s.hostStart?.hostname, h.hostname);
    assert.match(s.hostStart!.message, /is starting: about \d+ minutes? more/);
    assert.equal(startsOf(h.hostname).length, 1, 'reading the session started another');
  });

  test('on the reaper\'s timer, with nobody calling it', async () => {
    await app?.close();
    app = await buildServer({ logger: false, reaperIntervalMs: 100 });
    const h = await host();
    await queued();
    const deadline = Date.now() + 10_000;
    while (startsOf(h.hostname).length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    assert.equal(startsOf(h.hostname).length, 1, 'the server never swept: a queue nobody reads starts nothing');
    await waitForOp(h.id);
  });
});

/** The start's audit row is closed after the settle window; wait for it so the next test's cleanup sees it. */
async function waitForOp(hostId: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const rows = await q(`SELECT 1 FROM infra_operations WHERE target_id = $1 AND finished_at IS NOT NULL`, [hostId]);
    if (rows.length) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}
