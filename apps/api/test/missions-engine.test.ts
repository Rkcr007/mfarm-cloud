/**
 * THE MISSION ENGINE (ADR-0058, migration 075, MFarm Arc P1-2 #300): rows, a claim with a lease, a
 * result and a state in one fenced transaction, and a category that decides the retry. The stages
 * here are scripted, so what is under test is the engine alone; `ai-runs.test.ts` runs a real build
 * smoke mission through the real AI runner.
 */
process.env.RATE_LIMIT_MAX = '10000';

import { test, before, after, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/http/server.ts';
import { withSystem, closePools } from '../src/db.ts';
import { createApiKey } from '../src/auth.ts';
import {
  backoffMs, cancelMission, claimStages, MAX_ATTEMPTS, settleStage, startMission, STAGES, tickMissions,
  type StageHandler, type StageName, type StageResult,
} from '../src/missions/engine.ts';
import { missionEvents, watchedMissions } from '../src/missions/events.ts';

let app: FastifyInstance;
let orgId = '';
let key = '';
let buildId = '';
const deps = { gate: () => ({ slots: [], injected: true }) };

/** Every stage done by rule, unless a test says otherwise for one of them. */
function script(over: Partial<Record<StageName, StageHandler>> = {}): Record<StageName, StageHandler> {
  const done: StageHandler = async ({ stage }) => ({ state: 'done', decidedBy: 'rule', output: { stage: stage.stage } });
  const report: StageHandler = async () => ({ state: 'done', decidedBy: 'rule', output: { verdict: 'passed' } });
  return Object.fromEntries(STAGES.map((s) => [s, over[s] ?? (s === 'report' ? report : done)])) as Record<StageName, StageHandler>;
}
const start = () => startMission(orgId, {
  kind: 'build_smoke', trigger: 'person', appPackage: 'dev.mfarm.engine', buildId, platform: 'android', region: null,
  environment: 'unknown', createdBy: null,
});
const stagesOf = (id: string) => withSystem(async (c) => (await c.query<{ stage: string; state: string; attempts: number; failure_category: string | null; next_attempt_at: Date; reason: string | null }>(
  'SELECT stage, state, attempts, failure_category, next_attempt_at, reason FROM mission_stages WHERE mission_id = $1 ORDER BY ord', [id])).rows);
const missionState = async (id: string) => (await withSystem((c) => c.query<{ state: string }>('SELECT state FROM missions WHERE id = $1', [id]))).rows[0]!.state;
/** Let a stage's timer come now, as if its backoff had passed. */
const due = (id: string) => withSystem((c) => c.query(`UPDATE mission_stages SET next_attempt_at = now() WHERE mission_id = $1 AND state IN ('pending', 'waiting')`, [id]));
/** Turn the loop until nothing is due for this mission. */
async function drain(handlers: Record<StageName, StageHandler>, rounds = 20) {
  for (let i = 0; i < rounds; i++) if (!(await tickMissions(handlers, deps, 50))) return;
}

before(async () => {
  app = await buildServer({ logger: false });
  orgId = await withSystem(async (c) => (await c.query<{ id: string }>(
    `INSERT INTO orgs (slug, name, max_concurrent) VALUES ($1, 'Engine', 5) RETURNING id`, [`engine-${randomUUID()}`])).rows[0]!.id);
  buildId = await withSystem(async (c) => (await c.query<{ id: string }>(
    `INSERT INTO app_builds (org_id, package_name, sha256, size_bytes) VALUES ($1, 'dev.mfarm.engine', $2, 1) RETURNING id`,
    [orgId, randomBytes(32).toString('hex')])).rows[0]!.id);
  key = (await createApiKey(orgId, 'engine', { scope: 'full' })).plaintext;
});

beforeEach(async () => {
  // Only this file's missions are claimable while it runs: other files' leftovers would be claimed too.
  await withSystem((c) => c.query(`UPDATE missions SET state = 'cancelled', finished_at = now() WHERE state = 'running' AND org_id <> $1`, [orgId]));
  await withSystem((c) => c.query(`UPDATE missions SET state = 'cancelled', finished_at = now() WHERE state = 'running' AND org_id = $1`, [orgId]));
});

after(async () => {
  await withSystem((c) => c.query('DELETE FROM orgs WHERE id = $1', [orgId]));
  await app?.close();
  await closePools();
});

describe('a stage runs in order, once, and its result and state commit together', () => {
  test('eight stages in order, each started and settled once, and the report decides the mission', async () => {
    const seen: string[] = [];
    const handlers = script(Object.fromEntries(STAGES.map((s) => [s, async () => {
      seen.push(s);
      return s === 'report' ? { state: 'done', decidedBy: 'rule', output: { verdict: 'failed' } } : { state: 'done', decidedBy: 'rule' };
    }])) as Partial<Record<StageName, StageHandler>>);
    const id = await start();
    await drain(handlers);
    assert.deepEqual(seen, [...STAGES]);
    assert.equal(await missionState(id), 'failed', 'the report\'s verdict, not a default');
    const kinds = (await missionEvents(orgId, id)).map((e) => `${e.kind}${e.stage ? `:${e.stage}` : ''}`);
    assert.equal(kinds[0], 'mission_started');
    assert.equal(kinds.at(-1), 'mission_finished');
    assert.equal(kinds.filter((k) => k.startsWith('stage_started')).length, 8);
    assert.equal(kinds.filter((k) => k.startsWith('stage_done')).length, 8);
  });

  test('a stage is not claimed while one before it is unfinished', async () => {
    let calls = 0;
    const id = await start();
    const handlers = script({ intake: async () => { calls++; return { state: 'waiting', afterMs: 60_000, reason: 'held' }; } });
    await drain(handlers);
    assert.equal(calls, 1);
    assert.deepEqual((await stagesOf(id)).map((s) => s.state), ['waiting', 'pending', 'pending', 'pending', 'pending', 'pending', 'pending', 'pending']);
  });

  test('a wait is re-checked, not retried: no new attempt and no second event', async () => {
    let looks = 0;
    const id = await start();
    const handlers = script({ execute: async () => (++looks < 3 ? { state: 'waiting', afterMs: 1, reason: `look ${looks}` } : { state: 'done', decidedBy: 'rule' }) });
    for (let i = 0; i < 30 && await missionState(id) === 'running'; i++) { await tickMissions(handlers, deps, 50); await due(id); }
    const ex = (await stagesOf(id)).find((s) => s.stage === 'execute')!;
    assert.equal(looks, 3);
    assert.equal(ex.attempts, 1);
    const waits = (await missionEvents(orgId, id)).filter((e) => e.kind === 'stage_waiting' && e.stage === 'execute');
    assert.equal(waits.length, 1);
  });
});

describe('a failure has one category, and the category decides the retry (ADR-0058 §5)', () => {
  test('a retryable failure backs off, doubling, and gives up after the last attempt', async () => {
    const id = await start();
    const handlers = script({ prepare: async () => ({ state: 'failed', category: 'infrastructure', reason: 'no devices yet' }) });
    await drain(handlers);
    let p = (await stagesOf(id)).find((s) => s.stage === 'prepare')!;
    assert.equal(p.state, 'pending');
    assert.equal(p.attempts, 1);
    assert.equal(p.failure_category, 'infrastructure');
    const wait = p.next_attempt_at.getTime() - Date.now();
    assert.ok(wait > backoffMs(1) - 5_000 && wait <= backoffMs(1), `the first retry waits ~30 s, not ${wait} ms`);
    for (let i = 1; i < MAX_ATTEMPTS; i++) { await due(id); await drain(handlers); }
    p = (await stagesOf(id)).find((s) => s.stage === 'prepare')!;
    assert.equal(p.state, 'failed');
    assert.equal(p.attempts, MAX_ATTEMPTS);
    assert.equal(await missionState(id), 'error', 'no verdict could be reached');
    assert.deepEqual((await stagesOf(id)).slice(4).map((s) => s.state), ['skipped', 'skipped', 'skipped', 'skipped']);
    assert.equal(backoffMs(2), 2 * backoffMs(1));
    assert.equal(backoffMs(30), 10 * 60_000, 'capped');
  });

  for (const category of ['app_crash', 'assertion', 'policy_block', 'budget', 'stale_fence', 'script'] as const) {
    test(`${category} is a finding, not bad luck: never retried`, async () => {
      let calls = 0;
      const id = await start();
      await drain(script({ execute: async () => { calls++; return { state: 'failed', category, reason: 'found' }; } }));
      assert.equal(calls, 1);
      const ex = (await stagesOf(id)).find((s) => s.stage === 'execute')!;
      assert.equal(ex.state, 'failed');
      assert.equal(ex.failure_category, category);
      assert.equal(await missionState(id), 'error');
    });
  }

  test('a stage that throws is infrastructure, retried, never lost', async () => {
    const id = await start();
    await drain(script({ plan: async () => { throw new Error('connection reset'); } }));
    const p = (await stagesOf(id)).find((s) => s.stage === 'plan')!;
    assert.equal(p.state, 'pending');
    assert.equal(p.failure_category, 'infrastructure');
    assert.match(p.reason!, /connection reset/);
  });
});

describe('a claim is a lease, and only the current claim writes', () => {
  test('a stage whose lease ran out is claimed again, counted; the stale claim writes nothing', async () => {
    const id = await start();
    const [first] = (await claimStages(50)).filter((s) => s.mission_id === id);
    assert.equal(first!.stage, 'intake');
    assert.equal(first!.attempts, 1);
    assert.equal((await claimStages(50)).filter((s) => s.mission_id === id).length, 0, 'held while its lease lasts');
    await withSystem((c) => c.query(`UPDATE mission_stages SET lease_until = now() - interval '1 second' WHERE mission_id = $1 AND stage = 'intake'`, [id]));
    const [second] = (await claimStages(50)).filter((s) => s.mission_id === id);
    assert.equal(second!.attempts, 2);
    const done: StageResult = { state: 'done', decidedBy: 'rule' };
    assert.equal(await settleStage(first!, done), false, 'the process that lost its lease writes nothing');
    assert.equal((await stagesOf(id))[0]!.state, 'running');
    assert.equal(await settleStage(second!, done), true);
    assert.equal((await stagesOf(id))[0]!.state, 'done');
    const reclaimed = (await missionEvents(orgId, id)).filter((e) => e.kind === 'stage_started');
    assert.deepEqual(reclaimed.map((e) => e.detail.reclaimed ?? false), [false, true]);
  });

  test('cancelled: every unfinished stage stops, nothing more is claimed, and a second cancel says it is over', async () => {
    const id = await start();
    await drain(script({ prepare: async () => ({ state: 'waiting', afterMs: 1, reason: 'held' }) }), 3);
    assert.equal(await cancelMission(orgId, id), 'cancelled');
    assert.deepEqual((await stagesOf(id)).map((s) => s.state), ['done', 'done', 'done', 'cancelled', 'cancelled', 'cancelled', 'cancelled', 'cancelled']);
    await due(id);
    assert.equal((await claimStages(50)).filter((s) => s.mission_id === id).length, 0);
    assert.equal(await cancelMission(orgId, id), 'finished');
    assert.equal(await cancelMission(orgId, randomUUID()), 'not_found');
  });
});

describe('the events stream: the backlog first, then live, over a real socket', () => {
  test('a watcher sees what already happened, then what happens next, and is released when it leaves', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    const id = await start();
    const received: string[] = [];
    let close!: () => void;
    const gotFinish = new Promise<void>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: `/v1/missions/${id}/events`, headers: { authorization: `Bearer ${key}` } }, (res) => {
        assert.equal(res.statusCode, 200);
        res.setEncoding('utf8');
        let buf = '';
        res.on('data', (chunk: string) => {
          buf += chunk;
          for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
            const frame = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const kind = /^event: (.+)$/m.exec(frame)?.[1];
            if (kind) received.push(kind);
            if (kind === 'mission_finished') resolve();
          }
        });
      });
      req.on('error', reject);
      req.end();
      close = () => req.destroy();
    });
    // The backlog (mission_started) is there before anything runs.
    for (let i = 0; i < 100 && !received.length; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(received, ['mission_started']);
    assert.equal(watchedMissions(), 1);
    await drain(script());
    await gotFinish;
    assert.equal(received.filter((k) => k === 'stage_done').length, 8);
    close();
    for (let i = 0; i < 100 && watchedMissions() > 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(watchedMissions(), 0, 'the listener was released');
  });
});
