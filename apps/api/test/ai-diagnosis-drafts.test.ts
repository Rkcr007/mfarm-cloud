// A diagnosed failure becomes a bug draft when a person asks (ADR-0065, migration 090; Arc P1-6 #304).
// The diagnoses are seeded as a model would have written them: what is under test is the drafting.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/http/server.ts';
import { withSystem, closePools } from '../src/db.ts';
import { upsertUser, cookieValue } from '../src/users.ts';
import { createApiKey } from '../src/auth.ts';
import { diagnosisTitle, failureKeyOf } from '../src/ai/drafts.ts';

describe('the pieces', () => {
  test('a failing test is named by its saved test, else the suite\'s test, else the session', () => {
    assert.equal(failureKeyOf({ aiTestId: 't-1', failedTest: 'login', sessionId: 's-1' }), 'ai-test:t-1');
    assert.equal(failureKeyOf({ aiTestId: null, failedTest: 'login', sessionId: 's-1' }), 'test:login');
    assert.equal(failureKeyOf({ aiTestId: null, failedTest: null, sessionId: 's-1' }), 'session:s-1');
    assert.equal(failureKeyOf({ aiTestId: null, failedTest: 'x'.repeat(400), sessionId: 's' }).length, 5 + 290);
  });

  test('a title is the test and the diagnosis\'s first sentence, within 200 characters', () => {
    assert.equal(diagnosisTitle('Checkout', 'The total ignores the coupon. It shows ₹100.'), 'Checkout: The total ignores the coupon.');
    assert.equal(diagnosisTitle(null, 'The app crashed on launch.'), 'The app crashed on launch.');
    assert.equal(diagnosisTitle(null, ''), 'A test failed');
    const long = diagnosisTitle('T', 'w'.repeat(400));
    assert.equal(long.length, 200);
    assert.ok(long.endsWith('…'));
  });
});

const PASSWORD = 'correct horse battery staple';
const APP = 'dev.example.diagnosed';
let app: FastifyInstance;
const A = { id: '', cookie: '', csrf: '', key: '', buildId: '' };
const B = { id: '', cookie: '', csrf: '', key: '', buildId: '' };
const as = (who: { cookie: string; csrf: string }) => ({ cookie: who.cookie, 'x-mfarm-csrf': who.csrf });

async function signIn(email: string) {
  const res = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PASSWORD } });
  assert.equal(res.statusCode, 200, res.body);
  const raw = String([res.headers['set-cookie']].flat()[0]);
  return { cookie: `mfarm_session=${cookieValue(raw, 'mfarm_session')}`, csrf: res.json().csrfToken as string };
}

/** A session of the build that failed `test`, and a diagnosis of it with `verdict`. */
async function diagnosed(orgId: string, o: { verdict?: string; test?: string | null; build?: string | null; aiTestId?: string } = {}) {
  return withSystem(async (c) => {
    const build = o.build === undefined ? (orgId === A.id ? A.buildId : B.buildId) : o.build;
    const session = (await c.query<{ id: string }>(
      `INSERT INTO sessions (org_id, region, app_build_id) VALUES ($1, 'drafts-test', $2) RETURNING id`, [orgId, build])).rows[0]!.id;
    if (o.test !== null) {
      await c.query(`INSERT INTO test_results (org_id, session_id, name, status, failure) VALUES ($1, $2, $3, 'failed', $4)`,
        [orgId, session, o.test ?? 'Checkout total', 'AssertionError: expected ₹90 but saw ₹100\n  at CheckoutTest.total']);
    }
    if (o.aiTestId) {
      await c.query(
        `INSERT INTO ai_runs (org_id, prompt, profile, platform, region, step_cap, status, ai_test_id, session_id, trigger)
         VALUES ($1, 'Apply the coupon and check the total', 'flash', 'android', 'drafts-test', 20, 'failed', $2, $3, 'test')`,
        [orgId, o.aiTestId, session]);
    }
    const id = (await c.query<{ id: string }>(
      `INSERT INTO ai_diagnoses (org_id, session_id, verdict, summary, evidence, suggested_fix, model, price_inr)
       VALUES ($1, $2, $3, 'The total ignores the coupon. The cart sums before the discount.', $4, 'Apply the discount before the total.', 'claude-sonnet-5', 0.4)
       RETURNING id`,
      [orgId, session, o.verdict ?? 'app_bug', JSON.stringify(['The failure says ₹100 where ₹90 was expected.', 'Logcat shows no crash.'])])).rows[0]!.id;
    return { session, diagnosis: id };
  });
}

const draft = (diagnosisId: string, headers: Record<string, string> = as(A)) =>
  app.inject({ method: 'POST', url: `/v1/ai/diagnoses/${diagnosisId}/draft`, headers });
const approvalsOf = (draftId: string) => withSystem(async (c) => (await c.query<{ id: string; state: string; rule: string; request: any }>(
  'SELECT id, state, rule, request FROM approvals WHERE bug_draft_id = $1 ORDER BY asked_at', [draftId])).rows);

before(async () => {
  app = await buildServer({ logger: false, loginRateLimitMax: 10_000 });
  await withSystem((c) => c.query(`INSERT INTO regions (code, name) VALUES ('drafts-test', 'Drafts test') ON CONFLICT (code) DO NOTHING`));
  for (const who of [A, B]) {
    who.id = (await withSystem((c) => c.query<{ id: string }>(
      `INSERT INTO orgs (slug, name, max_concurrent) VALUES ($1, 'Diagnosed', 5) RETURNING id`, [`diagnosed-${randomUUID()}`]))).rows[0]!.id;
    const email = `diagnosed-${randomUUID()}@example.test`;
    await upsertUser(email, PASSWORD, who.id, 'admin');
    Object.assign(who, await signIn(email));
    who.key = (await createApiKey(who.id, 'test fixture — diagnosed', { scope: 'full' })).plaintext;
    who.buildId = (await withSystem((c) => c.query<{ id: string }>(
      `INSERT INTO app_builds (org_id, package_name, sha256, size_bytes, version_name) VALUES ($1, $2, $3, 1, '2.4.0') RETURNING id`,
      [who.id, APP, randomBytes(32).toString('hex')]))).rows[0]!.id;
  }
});

after(async () => {
  await withSystem((c) => c.query('DELETE FROM orgs WHERE id = ANY($1::uuid[])', [[A.id, B.id]]));
  await app?.close();
  await closePools();
});

describe('POST /v1/ai/diagnoses/:id/draft', () => {
  test('a person drafts an app bug; it waits in the queue with what failed and why', async () => {
    const { diagnosis, session } = await diagnosed(A.id);
    assert.equal((await draft(diagnosis, { authorization: `Bearer ${A.key}` })).statusCode, 403, 'a key did not read it');
    assert.equal((await draft(diagnosis, as(B))).statusCode, 404, 'another org cannot see it');

    const res = await draft(diagnosis);
    assert.equal(res.statusCode, 201, res.body);
    const d = res.json().bugDraft;
    assert.equal(res.json().outcome, 'created');
    assert.equal(d.title, 'Checkout total: The total ignores the coupon.');
    assert.equal(d.app, APP);
    assert.equal(d.evidence, 'test_failed');
    assert.equal(d.lead, null);
    assert.equal(d.diagnosis.id, diagnosis);
    assert.equal(d.diagnosis.sessionId, session);
    assert.equal(d.diagnosis.test, 'Checkout total');
    assert.match(d.diagnosis.failure, /^AssertionError: expected ₹90 but saw ₹100/);
    assert.equal(d.diagnosis.build, '2.4.0');
    assert.equal(d.kept.sessionId, session);
    assert.match(d.markdown, /^## Checkout total: The total ignores the coupon\./);
    assert.match(d.markdown, /\*\*Evidence:\*\* a test failed/);
    assert.match(d.markdown, /The test \*\*Checkout total\*\* failed\./);
    assert.match(d.markdown, /### Why, in the diagnosis\nThe total ignores the coupon/);
    assert.match(d.markdown, /- Logcat shows no crash\./);
    assert.match(d.markdown, /\*\*Suggested fix:\*\* Apply the discount before the total\./);
    assert.match(d.markdown, /a model's account \(claude-sonnet-5\)/);
    assert.match(d.markdown, /_Drafted from an MFARM failure diagnosis and approved by a person\._$/);

    const [a] = await approvalsOf(d.id);
    assert.equal(a!.state, 'pending');
    assert.equal(a!.rule, 'diagnosis:app_bug');
    assert.equal(a!.request.diagnosisId, diagnosis);
    assert.equal(a!.request.expected, '“Checkout total” passes.');
    assert.match(a!.request.actual, /^AssertionError/);

    const again = await draft(diagnosis);
    assert.equal(again.statusCode, 200);
    assert.deepEqual([again.json().outcome, again.json().bugDraft.id], ['already', d.id], 'the same diagnosis twice is one draft');
  });

  test('the same failing test joins its waiting draft; once decided, the next is new', async () => {
    const first = (await draft((await diagnosed(A.id, { test: 'Search empty' })).diagnosis)).json().bugDraft;
    const second = await draft((await diagnosed(A.id, { test: 'Search empty' })).diagnosis);
    assert.equal(second.json().outcome, 'joined');
    assert.equal(second.json().bugDraft.id, first.id);
    assert.equal(second.json().bugDraft.occurrences, 2);
    assert.equal((await approvalsOf(first.id)).length, 1, 'joined, not asked again');

    // Decided (approved): the next diagnosis of that test is a new draft.
    const [a] = await approvalsOf(first.id);
    const ok = await app.inject({ method: 'POST', url: `/v1/approvals/${a!.id}/decision`, headers: as(A), payload: { decision: 'approve' } });
    assert.equal(ok.statusCode, 200, ok.body);
    const third = await draft((await diagnosed(A.id, { test: 'Search empty' })).diagnosis);
    assert.equal(third.json().outcome, 'created');
    assert.notEqual(third.json().bugDraft.id, first.id);

    // A different test is a different draft.
    const other = await draft((await diagnosed(A.id, { test: 'Profile photo' })).diagnosis);
    assert.equal(other.json().outcome, 'created');
  });

  test('an AI run\'s failure is named by its saved test, and its steps are on the draft', async () => {
    const aiTestId = (await withSystem((c) => c.query<{ id: string }>(
      `INSERT INTO ai_tests (org_id, name, prompt, app_package) VALUES ($1, 'Coupon total', 'Apply the coupon and check the total', $2) RETURNING id`,
      [A.id, APP]))).rows[0]!.id;
    const { session, diagnosis } = await diagnosed(A.id, { test: 'AI: Coupon total', aiTestId });
    const run = (await withSystem((c) => c.query<{ id: string }>('SELECT id FROM ai_runs WHERE session_id = $1', [session]))).rows[0]!.id;
    await withSystem((c) => c.query(
      `INSERT INTO ai_steps (org_id, ai_run_id, n, phase, model, price_inr, started_at, duration_ms, action, result) VALUES
       ($1, $2, 1, 'act', 'replay', 0, now(), 0, '{"tool":"tap_element","target":{"text":"Apply coupon"}}', 'ok'),
       ($1, $2, 2, 'act', 'replay', 0, now(), 0, '{"tool":"type_text","input":{"text":"SAVE10"}}', 'ok')`, [A.id, run]));
    const res = await draft(diagnosis);
    const d = res.json().bugDraft;
    assert.equal(d.title, 'Coupon total: The total ignores the coupon.', 'the saved test\'s own name');
    assert.equal(d.diagnosis.runId, run);
    assert.deepEqual(d.steps.map((s: { words: string }) => s.words), ['Tap “Apply coupon”', 'Type “SAVE10”']);
    assert.match(d.markdown, /### Steps\n1\. Tap “Apply coupon”\n2\. Type “SAVE10”/);
    const again = await draft((await diagnosed(A.id, { test: 'AI: Coupon total', aiTestId })).diagnosis);
    assert.equal(again.json().outcome, 'joined', 'by the saved test, not by the result\'s name');
  });

  test('only the app\'s bug, and only with an app', async () => {
    for (const verdict of ['test_bug', 'environment', 'unknown']) {
      const res = await draft((await diagnosed(A.id, { verdict })).diagnosis);
      assert.equal(res.statusCode, 409, verdict);
      assert.equal(res.json().error.code, 'not_app_bug');
      assert.match(res.json().error.message, /not the app's bug/);
    }
    const none = await draft((await diagnosed(A.id, { build: null })).diagnosis);
    assert.equal(none.statusCode, 409);
    assert.equal(none.json().error.code, 'no_app');
    assert.equal((await draft(randomUUID())).statusCode, 404);
    assert.equal((await draft('not-a-uuid')).statusCode, 404);
  });

  test('it is a draft like any other: listed, filed as its Markdown, and marked known', async () => {
    const d = (await draft((await diagnosed(A.id, { test: 'Wishlist' })).diagnosis)).json().bugDraft;
    const listed = await app.inject({ method: 'GET', url: `/v1/ai/bug-drafts?app=${APP}&limit=200`, headers: as(A) });
    assert.ok(listed.json().bugDrafts.some((x: { id: string; evidence: string }) => x.id === d.id && x.evidence === 'test_failed'));
    const known = await app.inject({ method: 'PATCH', url: `/v1/ai/bug-drafts/${d.id}`, headers: as(A), payload: { alreadyKnown: true } });
    assert.equal(known.json().bugDraft.alreadyKnown, true);
    const retitled = await app.inject({ method: 'PATCH', url: `/v1/ai/bug-drafts/${d.id}`, headers: as(A), payload: { title: 'Wishlist total wrong' } });
    assert.match(retitled.json().bugDraft.markdown, /^## Wishlist total wrong/);
  });
});
