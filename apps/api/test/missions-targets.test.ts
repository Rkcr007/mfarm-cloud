// Shadow mode's targets, week by week (MFarm Arc P2-1, #310; missions/targets.ts, migration 088).
// Everything is seeded in the two COMPLETE weeks before this one, so nothing depends on today's weekday.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/http/server.ts';
import { withSystem, closePools } from '../src/db.ts';
import { upsertUser, cookieValue } from '../src/users.ts';
import { createApiKey } from '../src/auth.ts';
import { INR_PER_USD, providerPriceUsd } from '../src/ai/pricing.ts';
import { missionBudgetInr, percentileMinutes, replayCounts, TARGETS } from '../src/missions/targets.ts';

describe('the pieces of the report', () => {
  test('a percentile is a nearest rank, in minutes', () => {
    assert.equal(percentileMinutes([], 50), 0);
    assert.equal(percentileMinutes([600, 2400], 50), 10);
    assert.equal(percentileMinutes([600, 2400], 90), 40);
    assert.equal(percentileMinutes([60, 120, 180, 240, 300, 360, 420, 480, 540, 600], 90), 9);
  });

  test('a test is stable only with three runs, all without a model', () => {
    assert.deepEqual(replayCounts([[true, true, true], [false, true, true], [true, true], []]), { tests: 4, stable: 1, tooFewRuns: 2 });
  });

  test('no budget until someone agrees one', () => {
    assert.equal(missionBudgetInr({}), null);
    assert.equal(missionBudgetInr({ MFARM_MISSION_BUDGET_INR: '' }), null);
    assert.equal(missionBudgetInr({ MFARM_MISSION_BUDGET_INR: 'lots' }), null);
    assert.equal(missionBudgetInr({ MFARM_MISSION_BUDGET_INR: '0' }), null);
    assert.equal(missionBudgetInr({ MFARM_MISSION_BUDGET_INR: '150' }), 150);
  });
});

const PASSWORD = 'correct horse battery staple';
const APP = 'dev.example.targets';
let app: FastifyInstance;
const A = { id: '', cookie: '', csrf: '', key: '' };
const B = { id: '', cookie: '', csrf: '', key: '' };
const as = (who: { cookie: string; csrf: string }) => ({ cookie: who.cookie, 'x-mfarm-csrf': who.csrf });
let weekStart: Date;
/** Two weeks ago (W1) and last week (W2), each a few days in. */
let w1: Date;
let w2: Date;
const at = (base: Date, minutes: number) => new Date(base.getTime() + minutes * 60_000);

async function signIn(email: string) {
  const res = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PASSWORD } });
  assert.equal(res.statusCode, 200, res.body);
  const raw = String([res.headers['set-cookie']].flat()[0]);
  return { cookie: `mfarm_session=${cookieValue(raw, 'mfarm_session')}`, csrf: res.json().csrfToken as string };
}

/** A draft made at `when`, and its approvals in order: each decided (or not) as given. */
async function draft(orgId: string, when: Date, states: Array<'pending' | 'approved' | 'rejected' | 'expired'>, known: boolean | null = null) {
  return withSystem(async (c) => {
    const id = (await c.query<{ id: string }>(
      `INSERT INTO bug_drafts (org_id, app_package, title, severity, evidence, first_seen_at, last_seen_at, already_known)
       VALUES ($1, $2, $3, 'major', 'text_found', $4, $4, $5) RETURNING id`,
      [orgId, APP, `Draft ${randomUUID().slice(0, 8)}`, when, known])).rows[0]!.id;
    for (const [i, state] of states.entries()) {
      const asked = at(when, i * 60);
      await c.query(
        `INSERT INTO approvals (org_id, kind, bug_draft_id, rule, request, state, scope, asked_at, deadline, decided_at, decided_by_email)
         VALUES ($1, 'bug', $2, 'finding:text_found', '{}', $3, $4, $5, $6, $7, $8)`,
        [orgId, id, state, state === 'approved' ? 'once' : null, asked, at(asked, 30),
          state === 'pending' ? null : at(asked, 10), state === 'approved' || state === 'rejected' ? 'qa@example.test' : null]);
    }
    return id;
  });
}

/** A saved test, its route if it has one, and its runs: true passed with no model, false a model took a step. */
async function savedTest(orgId: string, opts: { replay?: boolean; route?: Date | null; runs: Array<[Date, boolean]> }) {
  return withSystem(async (c) => {
    const id = (await c.query<{ id: string }>(
      `INSERT INTO ai_tests (org_id, name, prompt, replay) VALUES ($1, $3, 'Sign in and see the home screen', $2) RETURNING id`,
      [orgId, opts.replay ?? true, `Sign in ${randomUUID().slice(0, 8)}`])).rows[0]!.id;
    if (opts.route) {
      await c.query(
        `INSERT INTO ai_test_plans (org_id, ai_test_id, version, prompt_sha256, platform, steps, expect, created_at)
         VALUES ($1, $2, 1, $3, 'android', '[]', 'The home screen', $4)`, [orgId, id, 'a'.repeat(64), opts.route]);
    }
    for (const [ended, clean] of opts.runs) {
      const run = (await c.query<{ id: string }>(
        `INSERT INTO ai_runs (org_id, prompt, profile, platform, region, step_cap, status, ai_test_id, trigger, created_at, started_at, ended_at)
         VALUES ($1, 'Sign in and see the home screen', 'flash', 'android', 'targets-test', 20, 'passed', $2, 'test', $3, $3, $4) RETURNING id`,
        [orgId, id, at(ended, -2), ended])).rows[0]!.id;
      await c.query(
        `INSERT INTO ai_steps (org_id, ai_run_id, n, phase, model, price_inr, started_at, duration_ms) VALUES ($1, $2, 1, 'act', $3, 0, $4, 0)`,
        [orgId, run, clean ? 'replay' : 'claude-sonnet-5', ended]);
    }
    return id;
  });
}

/** A mission that took `minutes`, finishing at `finished`; with one run that spent `tokens` input tokens. */
async function mission(orgId: string, kind: 'build_smoke' | 'ticket', finished: Date, minutes: number, tokens = 0) {
  return withSystem(async (c) => {
    const id = (await c.query<{ id: string }>(
      `INSERT INTO missions (org_id, kind, trigger, app_package, state, created_at, finished_at)
       VALUES ($1, $2, $3, $4, 'passed', $5, $6) RETURNING id`,
      [orgId, kind, kind === 'ticket' ? 'ticket' : 'build', APP, at(finished, -minutes), finished])).rows[0]!.id;
    if (tokens) {
      const run = (await c.query<{ id: string }>(
        `INSERT INTO ai_runs (org_id, prompt, profile, platform, region, step_cap, status, mission_id, trigger, created_at, started_at, ended_at)
         VALUES ($1, 'smoke', 'flash', 'android', 'targets-test', 20, 'passed', $2, 'mission', $3, $3, $4) RETURNING id`,
        [orgId, id, at(finished, -6), at(finished, -1)])).rows[0]!.id;
      await c.query(
        `INSERT INTO ai_steps (org_id, ai_run_id, n, phase, model, input_tokens, price_inr, started_at, duration_ms)
         VALUES ($1, $2, 1, 'act', 'claude-sonnet-5', $3, 0, $4, 0)`, [orgId, run, tokens, finished]);
    }
    return id;
  });
}

const report = async (who = A, q = '') => {
  const res = await app.inject({ method: 'GET', url: `/v1/missions/targets${q}`, headers: { authorization: `Bearer ${who.key}` } });
  assert.equal(res.statusCode, 200, res.body);
  return res.json().targets;
};
/** The report's row for the week a seeded moment falls in. */
const weekOf = (r: any, d: Date) => {
  const monday = new Date(weekStart.getTime() - Math.ceil((weekStart.getTime() - d.getTime()) / (7 * 86_400_000)) * 7 * 86_400_000);
  return r.weeks.find((w: any) => w.week === monday.toISOString().slice(0, 10));
};

before(async () => {
  app = await buildServer({ logger: false, loginRateLimitMax: 10_000 });
  for (const who of [A, B]) {
    who.id = (await withSystem((c) => c.query<{ id: string }>(
      `INSERT INTO orgs (slug, name, max_concurrent) VALUES ($1, 'Targets', 5) RETURNING id`, [`targets-${randomUUID()}`]))).rows[0]!.id;
    const email = `targets-${randomUUID()}@example.test`;
    await upsertUser(email, PASSWORD, who.id, 'admin');
    Object.assign(who, await signIn(email));
    who.key = (await createApiKey(who.id, 'test fixture — targets', { scope: 'full' })).plaintext;
  }
  weekStart = (await withSystem((c) => c.query<{ s: Date }>(`SELECT date_trunc('week', $1::timestamptz, 'UTC') AS s`, [new Date()]))).rows[0]!.s;
  const W1 = new Date(weekStart.getTime() - 14 * 86_400_000);
  const W2 = new Date(weekStart.getTime() - 7 * 86_400_000);
  w1 = at(W1, 3 * 24 * 60);
  w2 = at(W2, 3 * 24 * 60);

  // Bugs. W1: two approved, one rejected. W2: an approved one people knew, an approved one that was
  // first left to expire and asked again, an expired one, and one still waiting.
  await draft(A.id, w1, ['approved']);
  await draft(A.id, at(w1, 5), ['approved']);
  await draft(A.id, at(w1, 10), ['rejected']);
  await draft(A.id, w2, ['approved'], true);
  await draft(A.id, at(w2, 5), ['expired', 'approved']);
  await draft(A.id, at(w2, 10), ['expired']);
  await draft(A.id, at(w2, 15), ['pending']);

  // Replays. One test is stable in W1, then a model takes a step in W2. One has too few runs. One
  // always asks the AI, and one has no route yet: neither counts.
  const route = at(w1, -24 * 60);
  await savedTest(A.id, { route, runs: [[w1, true], [at(w1, 60), true], [at(w1, 120), true], [w2, false]] });
  await savedTest(A.id, { route, runs: [[w2, true], [at(w2, 60), true]] });
  await savedTest(A.id, { route, replay: false, runs: [[w2, true], [at(w2, 60), true], [at(w2, 120), true]] });
  await savedTest(A.id, { route: null, runs: [[w2, true], [at(w2, 60), true], [at(w2, 120), true]] });

  // Missions, W2: two smoke tests (10 and 40 minutes, one spending model tokens) and a ticket.
  await mission(A.id, 'build_smoke', w2, 10, 1_000_000);
  await mission(A.id, 'build_smoke', at(w2, 60), 40);
  await mission(A.id, 'ticket', at(w2, 120), 20);
});

after(async () => {
  delete process.env.MFARM_MISSION_BUDGET_INR;
  await withSystem((c) => c.query('DELETE FROM orgs WHERE id = ANY($1::uuid[])', [[A.id, B.id]]));
  await app?.close();
  await closePools();
});

describe('GET /v1/missions/targets', () => {
  test('five weeks by default: four complete and this one, oldest first', async () => {
    const r = await report();
    assert.equal(r.weeks.length, TARGETS.weeksBeforeAutonomy + 1);
    assert.equal(r.weeks.at(-1).week, weekStart.toISOString().slice(0, 10));
    assert.equal(r.weeks.at(-1).partial, true);
    assert.ok(r.weeks.slice(0, -1).every((w: any) => !w.partial));
    assert.equal(r.weeksOfResults, 2, 'last week and the one before had results; the week before that had none');
    assert.equal((await report(A, '?weeks=12')).weeks.length, 12);
    for (const bad of ['0', '13', 'two']) {
      const res = await app.inject({ method: 'GET', url: `/v1/missions/targets?weeks=${bad}`, headers: { authorization: `Bearer ${A.key}` } });
      assert.equal(res.statusCode, 400, bad);
    }
  });

  test('bug precision is approved over judged; an expired draft is counted beside it', async () => {
    const r = await report();
    assert.deepEqual(weekOf(r, w1).bugs, { drafted: 3, approved: 2, rejected: 1, expired: 0, waiting: 0, precision: 0.667, status: 'missed' });
    assert.deepEqual(weekOf(r, w2).bugs, { drafted: 4, approved: 2, rejected: 0, expired: 1, waiting: 1, precision: 1, status: 'met' },
      'a draft asked again after it expired is read by its latest answer');
    assert.equal(r.weeks.at(-1).bugs.status, 'no_data');
  });

  test('replay stability: three runs, all without a model, once the test has a route', async () => {
    const r = await report();
    assert.deepEqual(weekOf(r, w1).replays, { tests: 1, stable: 1, tooFewRuns: 0, ratio: 1, status: 'met' });
    assert.deepEqual(weekOf(r, w2).replays, { tests: 2, stable: 0, tooFewRuns: 1, ratio: 0, status: 'missed' },
      'the model took a step in its newest run; the other has two runs; always-AI and route-less tests are left out');
  });

  test('mission time per kind, and the ticket target', async () => {
    const r = await report();
    const w = weekOf(r, w2);
    assert.deepEqual(w.missions, [
      { kind: 'build_smoke', finished: 2, p50Minutes: 10, p90Minutes: 40 },
      { kind: 'ticket', finished: 1, p50Minutes: 20, p90Minutes: 20 },
    ]);
    assert.equal(w.ticketTime.status, 'met');
    assert.equal(weekOf(r, w1).ticketTime.status, 'no_data');
  });

  test('cost per mission, against a budget only once one is agreed', async () => {
    const inr = Math.round(providerPriceUsd('claude-sonnet-5', { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }) * INR_PER_USD * 100) / 100;
    assert.ok(inr > 0);
    let w = weekOf(await report(), w2);
    assert.equal(w.cost.missions, 3);
    assert.equal(w.cost.modelInr, inr);
    assert.equal(w.cost.modelInrPerMission, Math.round((inr / 3) * 100) / 100);
    assert.equal(w.cost.deviceMinutesPerMission, Math.round((5 / 3) * 10) / 10);
    assert.equal(w.cost.status, 'no_budget');
    assert.equal(weekOf(await report(), w1).cost.status, 'no_data');

    process.env.MFARM_MISSION_BUDGET_INR = String(inr);
    w = weekOf(await report(), w2);
    assert.equal(w.cost.status, 'met');
    process.env.MFARM_MISSION_BUDGET_INR = String(inr / 10);
    const r = await report();
    assert.equal(weekOf(r, w2).cost.status, 'missed');
    assert.equal(r.targets.missionBudgetInr, inr / 10);
    delete process.env.MFARM_MISSION_BUDGET_INR;
  });

  test('real value: approved in the first month and not marked as already known', async () => {
    const r = await report();
    assert.equal(r.realValue.approved, 4);
    assert.equal(r.realValue.alreadyKnown, 1);
    assert.equal(r.realValue.foundByMfarm, 3);
    assert.equal(r.realValue.status, 'met');
    assert.equal(r.realValue.since.slice(0, 16), w1.toISOString().slice(0, 16));
    assert.equal(r.unattended.status, 'not_measured');
  });

  test('another org sees none of it', async () => {
    const r = await report(B);
    assert.equal(r.weeksOfResults, 0);
    assert.ok(r.weeks.every((w: any) => w.bugs.drafted === 0 && w.replays.tests === 0 && w.cost.missions === 0));
    assert.equal(r.realValue.status, 'no_data');
  });
});

describe('a person says whether a bug was already known (088)', () => {
  test('only a person, at any time, and it moves the real-value count', async () => {
    const id = await draft(A.id, at(w2, 20), ['approved']);
    const patch = (headers: Record<string, string>, payload: unknown) =>
      app.inject({ method: 'PATCH', url: `/v1/ai/bug-drafts/${id}`, headers, payload: payload as object });

    assert.equal((await patch({ authorization: `Bearer ${A.key}` }, { alreadyKnown: true })).statusCode, 403);
    assert.equal((await patch(as(A), {})).statusCode, 400, 'a PATCH says what it changes');
    assert.equal((await patch(as(B), { alreadyKnown: true })).statusCode, 404, 'another org cannot mark it');

    // Nobody has said yet, so it counts as found by MFARM.
    const before = (await report()).realValue;
    const res = await patch(as(A), { alreadyKnown: true });
    assert.equal(res.statusCode, 200, 'a decided draft can still be marked: a team often finds its old ticket later');
    assert.equal(res.json().bugDraft.alreadyKnown, true);
    let after = (await report()).realValue;
    assert.deepEqual([after.approved, after.alreadyKnown, after.foundByMfarm], [before.approved, before.alreadyKnown + 1, before.foundByMfarm - 1]);

    assert.equal((await patch(as(A), { alreadyKnown: false })).json().bugDraft.alreadyKnown, false);
    after = (await report()).realValue;
    assert.deepEqual([after.alreadyKnown, after.foundByMfarm], [before.alreadyKnown, before.foundByMfarm]);
    assert.equal((await patch(as(A), { alreadyKnown: null })).json().bugDraft.alreadyKnown, null);

    const listed = await app.inject({ method: 'GET', url: `/v1/ai/bug-drafts?app=${APP}&limit=200`, headers: { authorization: `Bearer ${A.key}` } });
    assert.equal(listed.json().bugDrafts.find((d: any) => d.id === id).alreadyKnown, null);
    assert.equal((await patch(as(A), { title: 'A new title' })).statusCode, 409, 'the title still cannot change once decided');
  });
});
