// A nightly regression (MFarm Arc P1-8, #306; migration 089): every saved test of an app on its newest
// build, started by a schedule once a night, and its summary queued for the org's Slack reports channel.
// The stages are the smoke mission's (`ai-runs.test.ts` runs one through the real runner); what is new
// is tested here: the wider plan, the words, the schedule and the announcement.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/http/server.ts';
import { withSystem, closePools } from '../src/db.ts';
import { upsertUser, cookieValue } from '../src/users.ts';
import { createApiKey } from '../src/auth.ts';
import { SMOKE_STAGES } from '../src/missions/smoke.ts';
import { startDueRegressions } from '../src/missions/schedule.ts';
import { MISSION_KEY, missionText } from '../src/missions/announce.ts';
import type { MissionRow, StageContext } from '../src/missions/engine.ts';

const PASSWORD = 'correct horse battery staple';
const APP = 'dev.example.regression';
let app: FastifyInstance;
const A = { id: '', cookie: '', csrf: '', key: '', auto: '', buildId: '' };
const as = (who: { cookie: string; csrf: string }) => ({ cookie: who.cookie, 'x-mfarm-csrf': who.csrf });

describe('the summary\'s words', () => {
  const m = { id: 'm-1', kind: 'regression' as const, app_package: APP, trigger: 'schedule' };
  test('a failed night names what failed, and links the mission when the console has an address', () => {
    const text = missionText(m, {
      headline: '2 of 3 regression tests failed on this build.', verdict: 'failed',
      runs: [{ test: 'Sign in', status: 'passed' }, { test: 'Checkout <total>', status: 'failed' }, { test: 'Search', status: 'error' }],
    }, 'https://farm.example/');
    assert.equal(text, [
      `❌ *Nightly regression of ${APP}.* 2 of 3 regression tests failed on this build.`,
      '• Checkout total failed',
      '• Search reached no verdict',
      '<https://farm.example/#/ai/missions?m=m-1|Open the mission>',
    ].join('\n'));
  });

  test('a passing one is one line and the mission; more than ten failures are counted, not listed', () => {
    assert.equal(missionText({ ...m, trigger: 'person' }, { headline: 'All 2 regression tests passed on this build.', verdict: 'passed', runs: [] }),
      `✅ *Regression of ${APP}.* All 2 regression tests passed on this build.\nMission m-1`);
    const many = Array.from({ length: 12 }, (_, i) => ({ test: `T${i}`, status: 'failed' }));
    const text = missionText(m, { headline: 'x', verdict: 'failed', runs: many });
    assert.match(text, /• T9 failed\n• and 2 more\n/);
    assert.doesNotMatch(text, /T10/);
  });
});

async function signIn(email: string) {
  const res = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PASSWORD } });
  assert.equal(res.statusCode, 200, res.body);
  const raw = String([res.headers['set-cookie']].flat()[0]);
  return { cookie: `mfarm_session=${cookieValue(raw, 'mfarm_session')}`, csrf: res.json().csrfToken as string };
}

const missionRow = (over: Partial<MissionRow> = {}): MissionRow => ({
  id: randomUUID(), org_id: A.id, kind: 'regression', trigger: 'schedule', app_package: APP, build_id: A.buildId,
  platform: 'android', region: null, environment: 'unknown', state: 'running', created_by: null, spec: null, ...over,
});
const ctxOf = (mission: MissionRow, outputs: StageContext['outputs'] = {}): StageContext =>
  ({ mission, outputs, stage: {} as StageContext['stage'], deps: { gate: () => ({ slots: [], injected: true }) } }) as StageContext;

before(async () => {
  app = await buildServer({ logger: false, loginRateLimitMax: 10_000 });
  A.id = (await withSystem((c) => c.query<{ id: string }>(
    `INSERT INTO orgs (slug, name, max_concurrent) VALUES ($1, 'Regression', 5) RETURNING id`, [`regression-${randomUUID()}`]))).rows[0]!.id;
  const email = `regression-${randomUUID()}@example.test`;
  await upsertUser(email, PASSWORD, A.id, 'admin');
  Object.assign(A, await signIn(email));
  A.key = (await createApiKey(A.id, 'test fixture — regression', { scope: 'full' })).plaintext;
  A.auto = (await createApiKey(A.id, 'test fixture — regression ci', { scope: 'automation' })).plaintext;
  A.buildId = (await withSystem((c) => c.query<{ id: string }>(
    `INSERT INTO app_builds (org_id, package_name, sha256, size_bytes) VALUES ($1, $2, $3, 1) RETURNING id`,
    [A.id, APP, randomBytes(32).toString('hex')]))).rows[0]!.id;
  // Three live tests, one of them on the smoke floor, and one archived.
  await withSystem(async (c) => {
    for (const [name, onUpload, archived] of [['Sign in', true, false], ['Search', false, false], ['Checkout', false, false], ['Old flow', false, true]] as const) {
      await c.query(
        `INSERT INTO ai_tests (org_id, name, prompt, app_package, run_on_upload, archived_at) VALUES ($1, $2, $3, $4, $5, $6)`,
        [A.id, name, `Do ${name}`, APP, onUpload, archived ? new Date() : null]);
    }
  });
});

after(async () => {
  await withSystem((c) => c.query('DELETE FROM orgs WHERE id = $1', [A.id]));
  await app?.close();
  await closePools();
});

describe('a regression is the smoke mission with a wider plan', () => {
  test('it picks every live saved test of the app; a smoke test only its floor', async () => {
    const wide = await SMOKE_STAGES.plan(ctxOf(missionRow()));
    assert.equal(wide.state, 'done');
    const picks = (wide as unknown as { output: { picks: Array<{ name: string; source: string }> } }).output.picks;
    assert.deepEqual(picks.map((p) => p.name), ['Sign in', 'Search', 'Checkout']);
    assert.ok(picks.every((p) => p.source === 'regression'));
    assert.match((wide as { reason: string }).reason, new RegExp(`all 3 saved tests of ${APP.replace(/\./g, '\\.')}`));

    const narrow = await SMOKE_STAGES.plan(ctxOf(missionRow({ kind: 'build_smoke', trigger: 'person' })));
    assert.deepEqual((narrow as unknown as { output: { picks: Array<{ name: string }> } }).output.picks.map((p) => p.name), ['Sign in']);

    const understand = await SMOKE_STAGES.understand(ctxOf(missionRow()));
    assert.equal(understand.state, 'skipped', 'a regression has no ticket either');
  });

  test('its report says regression, and is queued for the Slack reports channel once', async () => {
    const runs = [
      { testId: 't1', name: 'Sign in', aiRunId: randomUUID(), status: 'passed', summary: null },
      { testId: 't2', name: 'Search', aiRunId: randomUUID(), status: 'failed', summary: null },
    ];
    const outputs = { execute: { runs }, verify: { passed: 1, failed: 1, noVerdict: 0 } };
    const m = missionRow();

    // No reports channel: the report is the same, and nothing is queued.
    let r = await SMOKE_STAGES.report(ctxOf(m, outputs)) as { reason: string; output: Record<string, unknown> };
    assert.equal(r.reason, '1 of 2 regression tests failed on this build.');
    assert.equal(r.output.announced, 0);

    const made = await app.inject({ method: 'POST', url: '/v1/integrations', headers: as(A), payload: { provider: 'slack', label: 'Reports' } });
    const conn = made.json().integration.id as string;
    await app.inject({ method: 'PUT', url: `/v1/integrations/${conn}/credentials/token`, headers: as(A), payload: { value: 'xoxb-made-up-for-tests-0000' } });
    await app.inject({ method: 'PATCH', url: `/v1/integrations/${conn}`, headers: as(A), payload: { reports: { channel: 'C0REGRESSION' } } });

    r = await SMOKE_STAGES.report(ctxOf(m, outputs)) as typeof r;
    assert.equal(r.output.announced, 1);
    await SMOKE_STAGES.report(ctxOf(m, outputs));
    const rows = (await withSystem((c) => c.query<{ dedupe_key: string; operation: string; payload: { channel: string; text: string } }>(
      'SELECT dedupe_key, operation, payload FROM integration_outbox WHERE connection_id = $1', [conn]))).rows;
    assert.equal(rows.length, 1, 'a report stage that runs twice posts once');
    assert.equal(rows[0]!.dedupe_key, `${MISSION_KEY}${m.id}`);
    assert.equal(rows[0]!.operation, 'post_message');
    assert.equal(rows[0]!.payload.channel, 'C0REGRESSION');
    assert.match(rows[0]!.payload.text, /^❌ \*Nightly regression of dev\.example\.regression\.\* 1 of 2 regression tests failed on this build\.\n• Search failed\n/);

    // A smoke test is not announced: it already has its build's upload as its audience.
    const smoke = await SMOKE_STAGES.report(ctxOf(missionRow({ kind: 'build_smoke', trigger: 'build' }), outputs)) as typeof r;
    assert.equal(smoke.reason, '1 of 2 smoke tests failed on this build.');
    assert.equal(smoke.output.announced, undefined);
    await app.inject({ method: 'DELETE', url: `/v1/integrations/${conn}`, headers: as(A) });
  });
});

describe('a regression every night', () => {
  const put = (headers: Record<string, string>, payload: unknown) =>
    app.inject({ method: 'PUT', url: '/v1/ai/regression-schedules', headers, payload: payload as object });

  test('saved by a person or a full key, never an automation key; one per app', async () => {
    assert.equal((await put({ authorization: `Bearer ${A.auto}` }, { appPackage: APP, hourUtc: 1 })).statusCode, 403);
    assert.equal((await put(as(A), { appPackage: APP, hourUtc: 24 })).statusCode, 400);
    const first = await put(as(A), { appPackage: APP, hourUtc: 1 });
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().schedule.onlyNewBuilds, false, 'the same build again is how a flaky test shows itself');
    const second = await put({ authorization: `Bearer ${A.key}` }, { appPackage: APP, hourUtc: 2 });
    assert.equal(second.json().schedule.id, first.json().schedule.id);
    const list = await app.inject({ method: 'GET', url: '/v1/ai/regression-schedules', headers: { authorization: `Bearer ${A.auto}` } });
    assert.deepEqual(list.json().schedules.map((s: { hourUtc: number }) => s.hourUtc), [2]);
  });

  test('a night starts one regression on the newest build, once, whoever ticks', async () => {
    const id = (await withSystem((c) => c.query<{ id: string }>(
      `UPDATE regression_schedules SET hour_utc = 0, last_started_on = NULL WHERE org_id = $1 RETURNING id`, [A.id]))).rows[0]!.id;
    // Only this file's schedules may start here.
    await withSystem((c) => c.query('UPDATE regression_schedules SET enabled = false WHERE org_id <> $1 AND enabled', [A.id]));
    const now = new Date();
    const [started, again] = await Promise.all([startDueRegressions(now), startDueRegressions(now)]);
    assert.equal(started.length + again.length, 1, 'two ticks at once start one');
    const missionId = [...started, ...again][0]!;
    const m = (await withSystem((c) => c.query<{ kind: string; trigger: string; build_id: string; spec: unknown }>(
      'SELECT kind, trigger, build_id, spec FROM missions WHERE id = $1', [missionId]))).rows[0]!;
    assert.deepEqual(m, { kind: 'regression', trigger: 'schedule', build_id: A.buildId, spec: null });
    const s = (await withSystem((c) => c.query<{ last_mission_id: string; last_note: string | null }>(
      'SELECT last_mission_id, last_note FROM regression_schedules WHERE id = $1', [id]))).rows[0]!;
    assert.deepEqual(s, { last_mission_id: missionId, last_note: null });
    assert.deepEqual(await startDueRegressions(now), [], 'the same night again starts nothing');
    await withSystem((c) => c.query(`UPDATE missions SET state = 'cancelled', finished_at = now() WHERE id = $1`, [missionId]));
  });

  test('a person can start one by hand, and it reads as a regression', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/missions', headers: as(A), payload: { kind: 'regression', build: A.buildId } });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(res.json().mission.kind, 'regression');
    await withSystem((c) => c.query(`UPDATE missions SET state = 'cancelled', finished_at = now() WHERE id = $1`, [res.json().mission.id]));
    const bad = await app.inject({ method: 'POST', url: '/v1/missions', headers: as(A), payload: { kind: 'regression', build: A.buildId, personas: ['builtin:anna'] } });
    assert.equal(bad.statusCode, 400, 'personas belong to an exploration');
  });

  test('stopped, its missions stay', async () => {
    const list = await app.inject({ method: 'GET', url: '/v1/ai/regression-schedules', headers: as(A) });
    const id = list.json().schedules[0].id as string;
    assert.equal((await app.inject({ method: 'DELETE', url: `/v1/ai/regression-schedules/${id}`, headers: { authorization: `Bearer ${A.auto}` } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'DELETE', url: `/v1/ai/regression-schedules/${id}`, headers: as(A) })).statusCode, 204);
    assert.equal((await app.inject({ method: 'DELETE', url: `/v1/ai/regression-schedules/${id}`, headers: as(A) })).statusCode, 404);
    const kept = await withSystem((c) => c.query('SELECT 1 FROM missions WHERE org_id = $1 AND kind = $2', [A.id, 'regression']));
    assert.ok(kept.rows.length >= 2);
  });
});
