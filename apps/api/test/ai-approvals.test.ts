/**
 * A RISKY ACTION WAITS FOR A PERSON (ADR-0060 §8–§9, migration 074, MFarm Arc P1-3 #301).
 *
 * Three layers, each against the real database:
 * - the approval row: who decided, when, what was asked; final once decided; no by default;
 * - the queue's routes: only a signed-in person decides, never a key, never another org;
 * - the agent loop under a policy guard: what a refusal, a wait, an approval and an expiry do to what
 *   reaches the phone. The phone is a fake that records every tap; the guard and the waits are real.
 *
 * Every refusal is asserted next to the same action allowed, so a guard that refuses everything
 * cannot pass.
 */
process.env.RATE_LIMIT_MAX = '10000';

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type Anthropic from '@anthropic-ai/sdk';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/http/server.ts';
import { withSystem, closePools } from '../src/db.ts';
import { createApiKey } from '../src/auth.ts';
import { upsertUser, cookieValue } from '../src/users.ts';
import { askApproval, awaitDecision, decideApproval, listApprovals, readApproval } from '../src/ai/approvals.ts';
import { policyGuard } from '../src/ai/guard.ts';
import {
  runAgent, SCREEN_IS_DATA, type ActionGuard, type Device, type Model, type Sink, type StepRecord, type AgentTiming,
} from '../src/ai/agent.ts';

const PASSWORD = 'correct horse battery staple';
const FAST: AgentTiming = { pollMs: 1, maxMs: 30, afterActionMs: 0, expectMs: 30, focusMs: 0 };
const QUICK = { pollMs: 10, keepAliveMs: 1_000 };

let app: FastifyInstance;
const A = { id: '', cookie: '', csrf: '', email: '', userId: '', full: '' };
const B = { id: '', cookie: '', csrf: '' };

async function signIn(email: string) {
  const res = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PASSWORD } });
  assert.equal(res.statusCode, 200, res.body);
  const raw = String(Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'][0] : res.headers['set-cookie']);
  return { cookie: `mfarm_session=${cookieValue(raw, 'mfarm_session')}`, csrf: res.json().csrfToken as string };
}
const as = (who: { cookie: string; csrf: string }) => ({ cookie: who.cookie, 'x-mfarm-csrf': who.csrf });

async function newOrg(name: string) {
  return withSystem(async (c) => (await c.query<{ id: string }>(
    `INSERT INTO orgs (slug, name, max_concurrent) VALUES ($1, $2, 5) RETURNING id`, [`appr-${randomUUID()}`, name])).rows[0]!.id);
}
async function newRun(orgId = A.id) {
  return withSystem(async (c) => (await c.query<{ id: string }>(
    `INSERT INTO ai_runs (org_id, prompt, profile, platform, region, step_cap, status)
     VALUES ($1, 'Delete the saved address', 'flash', 'android', 'ai-test', 20, 'running') RETURNING id`, [orgId])).rows[0]!.id);
}
const ask = (runId: string, timeoutMs = 60_000) => askApproval(A.id, {
  runId, step: 3, actionClass: 'destructive', rule: 'words:destructive', timeoutMs,
  request: { tool: 'tap_element', input: { index: 4, why: 'remove the old address' }, by: 'model', words: 'delete' },
});
const decide = (id: string, payload: Record<string, unknown>, headers: Record<string, string> = as(A)) =>
  app.inject({ method: 'POST', url: `/v1/approvals/${id}/decision`, headers, payload });

/** Approve (or reject) the first approval this run asks for, as a person would from the console. */
async function answerWhenAsked(runId: string, payload: Record<string, unknown>): Promise<string> {
  for (let i = 0; i < 500; i++) {
    const [waiting] = await listApprovals(A.id, { runId });
    if (waiting) {
      const res = await decide(waiting.id, payload);
      assert.equal(res.statusCode, 200, res.body);
      return waiting.id;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('nothing was asked');
}

before(async () => {
  app = await buildServer({ logger: false, loginRateLimitMax: 10_000 });
  A.id = await newOrg('Approvals A');
  B.id = await newOrg('Approvals B');
  A.email = `appr-member-${randomUUID()}@example.test`;
  const adminB = `appr-admin-${randomUUID()}@example.test`;
  // A MEMBER, not an admin: §9 leaves who may decide, by role, to D-12, so any signed-in person can.
  await upsertUser(A.email, PASSWORD, A.id, 'member');
  await upsertUser(adminB, PASSWORD, B.id, 'admin');
  ({ cookie: A.cookie, csrf: A.csrf } = await signIn(A.email));
  ({ cookie: B.cookie, csrf: B.csrf } = await signIn(adminB));
  A.userId = (await withSystem((c) => c.query<{ id: string }>('SELECT id FROM users WHERE lower(email) = lower($1)', [A.email]))).rows[0]!.id;
  A.full = (await createApiKey(A.id, 'approvals full', { scope: 'full' })).plaintext;
});

after(async () => {
  await withSystem((c) => c.query(`UPDATE ai_runs SET status = 'cancelled' WHERE org_id = ANY($1::uuid[]) AND status = 'running'`, [[A.id, B.id]]));
  await app?.close();
  await closePools();
});

// --------------------------------------------------------------------------------- the row and the queue

describe('an approval is a row with a deadline, decided once, by a person', () => {
  test('approved by a signed-in member: the record says who, when, for how long, and what was asked', async () => {
    const a = await ask(await newRun());
    assert.equal(a.state, 'pending');
    assert.ok(new Date(a.deadline).getTime() > new Date(a.askedAt).getTime());
    const listed = (await app.inject({ method: 'GET', url: '/v1/approvals', headers: as(A) })).json().approvals as Array<{ id: string }>;
    assert.ok(listed.some((x) => x.id === a.id), 'it is in the queue');

    const res = await decide(a.id, { decision: 'approve', scope: 'run', reason: 'test account, fine' });
    assert.equal(res.statusCode, 200, res.body);
    const d = res.json().approval;
    assert.equal(d.state, 'approved');
    assert.equal(d.scope, 'run');
    assert.equal(d.decidedBy, A.userId);
    assert.equal(d.decidedByEmail, A.email);
    assert.ok(d.decidedAt);
    assert.equal(d.reason, 'test account, fine');
    assert.equal(d.rule, 'words:destructive');
    assert.deepEqual(d.request.input, { index: 4, why: 'remove the old address' });
    const pending = (await app.inject({ method: 'GET', url: '/v1/approvals', headers: as(A) })).json().approvals as Array<{ id: string }>;
    assert.ok(!pending.some((x) => x.id === a.id), 'decided, it leaves the queue');
  });

  test('a key cannot decide, not even a full one, so nothing approves its own request', async () => {
    const a = await ask(await newRun());
    const res = await decide(a.id, { decision: 'approve' }, { authorization: `Bearer ${A.full}` });
    assert.equal(res.statusCode, 403, res.body);
    assert.match(res.json().error.message, /signed in/);
    // The same key may READ the queue.
    const read = await app.inject({ method: 'GET', url: `/v1/approvals/${a.id}`, headers: { authorization: `Bearer ${A.full}` } });
    assert.equal(read.statusCode, 200);
    assert.equal(read.json().approval.state, 'pending');
  });

  test('a decision is final, and the database refuses to rewrite a decided row even on the owner pool', async () => {
    const a = await ask(await newRun());
    assert.equal((await decide(a.id, { decision: 'reject', reason: 'not on this account' })).statusCode, 200);
    const again = await decide(a.id, { decision: 'approve' });
    assert.equal(again.statusCode, 409);
    assert.equal(again.json().error.code, 'approval_decided');
    assert.match(again.json().error.message, /rejected by/);
    await assert.rejects(
      withSystem((c) => c.query(`UPDATE approvals SET state = 'approved', scope = 'once' WHERE id = $1`, [a.id])),
      /a decided approval does not change/,
    );
    // And what was asked cannot be rewritten while it waits.
    const b = await ask(await newRun());
    await assert.rejects(
      withSystem((c) => c.query(`UPDATE approvals SET request = '{"tool":"scroll"}' WHERE id = $1`, [b.id])),
      /only its decision can be written/,
    );
    assert.equal((await readApproval(A.id, a.id))!.state, 'rejected');
  });

  test('the person who decided can still be deleted: the record keeps their email, and nothing else may change (D124)', async () => {
    const email = `appr-leaver-${randomUUID()}@example.test`;
    await upsertUser(email, PASSWORD, A.id, 'member');
    const leaver = await signIn(email);
    const a = await ask(await newRun());
    assert.equal((await decide(a.id, { decision: 'reject', reason: 'not on this account' }, as(leaver))).statusCode, 200);
    // users.id is ON DELETE SET NULL here, an UPDATE of a decided row, which the trigger refused.
    await withSystem((c) => c.query('DELETE FROM users WHERE lower(email) = lower($1)', [email]));
    const kept = (await readApproval(A.id, a.id))!;
    assert.equal(kept.decidedBy, null);
    assert.equal(kept.decidedByEmail, email, 'the record still says who');
    assert.equal(kept.state, 'rejected');
    assert.equal(kept.reason, 'not on this account');
    // The exception is that one change: clearing who decided while changing anything else is still refused.
    const b = await ask(await newRun());
    assert.equal((await decide(b.id, { decision: 'reject', reason: 'no' })).statusCode, 200);
    await assert.rejects(
      withSystem((c) => c.query(`UPDATE approvals SET decided_by = NULL, reason = 'rewritten' WHERE id = $1`, [b.id])),
      /a decided approval does not change/,
    );
  });

  test('a rejection carries no scope', async () => {
    const a = await ask(await newRun());
    assert.equal((await decide(a.id, { decision: 'reject', scope: 'run' })).statusCode, 400);
    assert.equal((await readApproval(A.id, a.id))!.state, 'pending');
  });

  test('nobody answers by the deadline: the safe default is no, and a late decision is refused', async () => {
    const a = await ask(await newRun(), 150);
    const d = await awaitDecision(A.id, a.id, { timing: QUICK });
    assert.equal(d.state, 'expired');
    assert.equal(d.decidedBy, null);
    const late = await decide(a.id, { decision: 'approve' });
    assert.equal(late.statusCode, 409);
    assert.equal(late.json().error.code, 'approval_expired');
  });

  test('a decision against a deadline that has passed, before anyone noticed, expires it rather than approving', async () => {
    const a = await ask(await newRun(), 50);
    await new Promise((r) => setTimeout(r, 120));
    const r = await decideApproval(A.id, a.id, { userId: A.userId }, { decision: 'approve', scope: 'once' });
    assert.equal(r.ok, false);
    assert.equal((await readApproval(A.id, a.id))!.state, 'expired');
  });

  test('the run ending withdraws it, and a withdrawn request cannot be approved', async () => {
    const a = await ask(await newRun());
    const d = await awaitDecision(A.id, a.id, { timing: QUICK, cancelled: async () => true });
    assert.equal(d.state, 'withdrawn');
    assert.equal((await decide(a.id, { decision: 'approve' })).statusCode, 409);
  });

  test('the phone is read while it waits, so the session stays alive; a phone that is gone withdraws it', async () => {
    const a = await ask(await newRun());
    let reads = 0;
    const waiting = awaitDecision(A.id, a.id, { timing: { pollMs: 10, keepAliveMs: 20 }, keepAlive: async () => { reads++; } });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal((await decide(a.id, { decision: 'approve' })).statusCode, 200);
    assert.equal((await waiting).state, 'approved');
    assert.ok(reads >= 2, `the screen was read ${reads} times while it waited`);

    const b = await ask(await newRun());
    await assert.rejects(
      awaitDecision(A.id, b.id, { timing: { pollMs: 10, keepAliveMs: 0 }, keepAlive: async () => { throw new Error('invalid session id'); } }),
      /invalid session id/,
    );
    assert.equal((await readApproval(A.id, b.id))!.state, 'withdrawn');
  });

  test('another org can neither see nor decide it', async () => {
    const a = await ask(await newRun());
    assert.equal((await app.inject({ method: 'GET', url: `/v1/approvals/${a.id}`, headers: as(B) })).statusCode, 404);
    assert.equal((await decide(a.id, { decision: 'approve' }, as(B))).statusCode, 404);
    const theirs = (await app.inject({ method: 'GET', url: '/v1/approvals?state=all', headers: as(B) })).json().approvals as unknown[];
    assert.equal(theirs.length, 0);
    assert.equal((await readApproval(A.id, a.id))!.state, 'pending');
  });
});

// --------------------------------------------------------------------------------- the loop under a guard

const node = (a: Record<string, string>) =>
  `<node ${Object.entries({ displayed: 'true', ...a }).map(([k, v]) => `${k}="${v}"`).join(' ')}/>`;
const xml = (...nodes: string[]) => `<hierarchy>${nodes.join('')}</hierarchy>`;

// [0] Addresses  [1] Delete address  [2] Pay ₹499  [3] Back to shop
const ACCOUNT = xml(
  node({ class: 'android.widget.TextView', text: 'Addresses', bounds: '[40,200][1040,300]' }),
  node({ class: 'android.widget.Button', text: 'Delete address', 'resource-id': 'com.acme:id/delete', clickable: 'true', bounds: '[40,400][1040,500]' }),
  node({ class: 'android.widget.Button', text: 'Pay ₹499', clickable: 'true', bounds: '[40,600][1040,700]' }),
  node({ class: 'android.widget.Button', text: 'Back to shop', clickable: 'true', bounds: '[40,800][1040,900]' }),
);
const PERMISSION = xml(
  node({ class: 'android.widget.TextView', text: 'Allow Acme to access this device\'s location?', bounds: '[40,900][1040,1000]' }),
  node({ class: 'android.widget.Button', text: 'While using the app', 'resource-id': 'com.android.permissioncontroller:id/permission_allow_foreground_only_button', clickable: 'true', bounds: '[40,1100][1040,1200]' }),
  node({ class: 'android.widget.Button', text: "Don't allow", 'resource-id': 'com.android.permissioncontroller:id/permission_deny_button', clickable: 'true', bounds: '[40,1220][1040,1320]' }),
);
const centre = { delete: [540, 450], pay: [540, 650], back: [540, 850] } as const;

function phone(screen: string): Device & { taps: Array<[number, number]>; sources: number; screen: string } {
  const p = {
    platform: 'android' as const, screen, taps: [] as Array<[number, number]>, sources: 0,
    async screenshot() { return 'iVBORw0KGgo='; },
    async source() { p.sources++; return p.screen; },
    async size() { return { width: 1080, height: 2400 }; },
    async tap(x: number, y: number) {
      p.taps.push([x, y]);
      if (y >= 1220 && y <= 1320 && p.screen === PERMISSION) p.screen = ACCOUNT; // "Don't allow" closes the dialog
    },
    async typeText() {}, async swipe() {}, async pressKey() {}, async launchApp() {},
  };
  return p;
}

type Turn = Array<{ tool: string; input: Record<string, unknown> }>;
function scripted(turns: Turn[]): Model & { calls: Anthropic.Beta.MessageCreateParamsNonStreaming[] } {
  const calls: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
  const m = (async (params: Anthropic.Beta.MessageCreateParamsNonStreaming) => {
    calls.push(params);
    const turn = turns.shift() ?? [];
    return {
      id: `msg_${calls.length}`, type: 'message', role: 'assistant', model: params.model,
      content: turn.map((t, i) => ({ type: 'tool_use', id: `tu_${calls.length}_${i}`, name: t.tool, input: { why: 'because', ...t.input } })),
      stop_reason: turn.length ? 'tool_use' : 'end_turn', stop_sequence: null,
      usage: { input_tokens: 2000, output_tokens: 120, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    } as unknown as Anthropic.Beta.BetaMessage;
  }) as Model & { calls: typeof calls };
  m.calls = calls;
  return m;
}
function sink(): Sink & { steps: StepRecord[] } {
  const steps: StepRecord[] = [];
  return { steps, async beforeStep() { return null; }, async record(s) { steps.push(s); } };
}
const giveUp = { tool: 'finish', input: { passed: false, summary: 'Could not', evidence: 'refused', expect: '' } };
const tapped = (p: { taps: Array<[number, number]> }, at: readonly [number, number]) => p.taps.some(([x, y]) => x === at[0] && y === at[1]);
const approvalsOf = async (runId: string) => listApprovals(A.id, { runId, state: 'all' });

async function drive(o: { screen?: string; turns: Turn[]; guard?: ActionGuard; plan?: Parameters<typeof runAgent>[0]['plan'] }) {
  const device = phone(o.screen ?? ACCOUNT);
  const model = scripted(o.turns);
  const s = sink();
  const outcome = await runAgent({
    task: 'Remove the saved address', profile: 'flash', device, sink: s, model, modelId: 'test-model',
    timing: FAST, guard: o.guard, plan: o.plan ?? null,
  });
  return { device, model, steps: s.steps, outcome };
}

describe('the agent loop under the action policy', () => {
  test('outside staging a destructive tap is refused and never reaches the phone; a harmless one does', async () => {
    const runId = await newRun();
    const guard = policyGuard({ orgId: A.id, runId, environment: 'unknown', timing: QUICK });
    const { device, steps } = await drive({
      guard, turns: [[{ tool: 'tap_element', input: { index: 1, risk: 'navigate' } }], [{ tool: 'tap_element', input: { index: 3, risk: 'navigate' } }], [giveUp]],
    });
    assert.ok(!tapped(device, centre.delete), 'the delete never reached the phone');
    assert.ok(tapped(device, centre.back), 'the harmless tap did');
    assert.match(steps[0]!.result!, /^refused: destructive actions are taken only on a staging build/);
    assert.deepEqual(steps[0]!.action!.policy, { class: 'destructive', rule: 'words:destructive', approval: null });
    assert.deepEqual(steps[1]!.action!.policy, { class: 'navigate', rule: 'tool:tap_element', approval: null });
    assert.equal((await approvalsOf(runId)).length, 0, 'a denial asks nobody');
  });

  test('on staging it waits for a person, and runs once approved', async () => {
    const runId = await newRun();
    const guard = policyGuard({ orgId: A.id, runId, environment: 'staging', timing: QUICK });
    const [{ device, steps }, approvalId] = await Promise.all([
      drive({ guard, turns: [[{ tool: 'tap_element', input: { index: 1, risk: 'destructive' } }], [giveUp]] }),
      answerWhenAsked(runId, { decision: 'approve' }),
    ]);
    assert.ok(tapped(device, centre.delete));
    assert.equal(steps[0]!.result, 'ok');
    assert.equal(steps[0]!.action!.policy!.approval, approvalId);
    const [row] = await approvalsOf(runId);
    assert.equal(row!.step, 1);
    assert.equal(row!.actionClass, 'destructive');
    assert.equal((row!.request as { by: string }).by, 'model');
  });

  test('rejected, or nobody answering, the action is not taken and the model is told why', async () => {
    const rejectedRun = await newRun();
    const [rejected] = await Promise.all([
      drive({ guard: policyGuard({ orgId: A.id, runId: rejectedRun, environment: 'staging', timing: QUICK }), turns: [[{ tool: 'tap_element', input: { index: 1, risk: 'navigate' } }], [giveUp]] }),
      answerWhenAsked(rejectedRun, { decision: 'reject', reason: 'keep the address' }),
    ]);
    assert.ok(!tapped(rejected.device, centre.delete));
    assert.match(rejected.steps[0]!.result!, /^refused: a person declined this destructive action \(“keep the address”\)/);

    const expiredRun = await newRun();
    const expired = await drive({
      guard: policyGuard({ orgId: A.id, runId: expiredRun, environment: 'staging', timing: { ...QUICK, timeoutMs: 150 } }),
      turns: [[{ tool: 'tap_element', input: { index: 1, risk: 'navigate' } }], [giveUp]],
    });
    assert.ok(!tapped(expired.device, centre.delete));
    assert.match(expired.steps[0]!.result!, /^refused: nobody approved this destructive action within 1 minute/);
    assert.equal((await approvalsOf(expiredRun))[0]!.state, 'expired');
    // The refusal is what the model reads next.
    const next = JSON.stringify(expired.model.calls[1]!.messages);
    assert.match(next, /nobody approved this destructive action/);
  });

  test('"approve for the rest of the run" covers the same class, and no other', async () => {
    const runId = await newRun();
    const guard = policyGuard({ orgId: A.id, runId, environment: 'staging', timing: { ...QUICK, timeoutMs: 300 } });
    const [{ device, steps }] = await Promise.all([
      drive({
        guard, turns: [
          [{ tool: 'tap_element', input: { index: 1, risk: 'navigate' } }],
          [{ tool: 'tap_element', input: { index: 1, risk: 'navigate' } }],
          [{ tool: 'tap_element', input: { index: 2, risk: 'navigate' } }],
          [giveUp],
        ],
      }),
      answerWhenAsked(runId, { decision: 'approve', scope: 'run' }),
    ]);
    assert.equal(device.taps.filter(([x, y]) => x === centre.delete[0] && y === centre.delete[1]).length, 2, 'both deletes ran');
    assert.equal(steps[1]!.action!.policy!.rule, 'words:destructive+approved_for_run');
    assert.ok(!tapped(device, centre.pay), 'the payment was asked about separately, and nobody approved it');
    const rows = await approvalsOf(runId);
    assert.deepEqual(rows.map((r) => r.actionClass).sort(), ['destructive', 'financial']);
  });

  test('"approve once" covers that one action: the next of its class asks again', async () => {
    const runId = await newRun();
    const guard = policyGuard({ orgId: A.id, runId, environment: 'staging', timing: { ...QUICK, timeoutMs: 300 } });
    const [{ device, steps }] = await Promise.all([
      drive({
        guard, turns: [
          [{ tool: 'tap_element', input: { index: 1, risk: 'navigate' } }],
          [{ tool: 'tap_element', input: { index: 1, risk: 'navigate' } }],
          [giveUp],
        ],
      }),
      answerWhenAsked(runId, { decision: 'approve', scope: 'once' }),
    ]);
    assert.equal(device.taps.filter(([x, y]) => x === centre.delete[0] && y === centre.delete[1]).length, 1, 'only the approved delete ran');
    assert.match(steps[1]!.result!, /^refused: nobody approved/);
    assert.deepEqual((await approvalsOf(runId)).map((r) => r.state).sort(), ['approved', 'expired']);
  });

  test('the model may raise a class: a tap the rules call harmless, marked financial, waits', async () => {
    const runId = await newRun();
    const { device, steps } = await drive({
      guard: policyGuard({ orgId: A.id, runId, environment: 'unknown', timing: QUICK }),
      turns: [[{ tool: 'tap_element', input: { index: 3, risk: 'financial' } }], [giveUp]],
    });
    assert.ok(!tapped(device, centre.back));
    assert.equal(steps[0]!.action!.policy!.rule, 'model:financial');
  });

  test('a permission granted by MFARM\'s own rule waits for a person too, and is not asked about twice', async () => {
    const runId = await newRun();
    const { device, steps } = await drive({
      screen: PERMISSION,
      guard: policyGuard({ orgId: A.id, runId, environment: 'staging', timing: { ...QUICK, timeoutMs: 120 } }),
      turns: [[{ tool: 'tap_element', input: { index: 2, risk: 'navigate' } }], [giveUp]],
    });
    assert.ok(!device.taps.some(([, y]) => y >= 1100 && y <= 1200), 'the permission was not granted');
    assert.ok(device.taps.some(([, y]) => y >= 1220 && y <= 1320), 'the model declined it, which needs nobody');
    assert.equal(steps[0]!.model, 'rule');
    assert.match(steps[0]!.result!, /^refused: nobody approved this permissions action/);
    assert.equal(steps[1]!.action!.policy!.rule, 'id:permission_dialog:decline');
    assert.equal((await approvalsOf(runId)).length, 1);
  });

  test('a saved route is ruled on as it replays: a refused step hands over to the model', async () => {
    const runId = await newRun();
    const { device, steps } = await drive({
      guard: policyGuard({ orgId: A.id, runId, environment: 'unknown', timing: QUICK }),
      plan: {
        steps: [{ tool: 'tap_element', input: {}, intent: 'delete it', target: {
          kind: 'Button', text: 'Delete address', label: null, id: 'com.acme:id/delete', x: 40, y: 400, width: 1000, height: 100,
          unique: { id: true, label: false, text: true },
        } }],
        expect: 'No addresses',
      },
      turns: [[giveUp]],
    });
    assert.ok(!tapped(device, centre.delete));
    assert.equal(steps[0]!.model, 'replay');
    assert.match(steps[0]!.result!, /^refused: destructive/);
  });

  test('a guard that cannot rule refuses: nothing reaches the phone', async () => {
    const broken: ActionGuard = { async check() { throw new Error('database is down'); } };
    const { device, steps } = await drive({ guard: broken, turns: [[{ tool: 'tap_element', input: { index: 3, risk: 'navigate' } }], [giveUp]] });
    assert.equal(device.taps.length, 0);
    assert.match(steps[0]!.result!, /^refused: the action policy could not rule on this \(database is down\)/);
  });

  test('under a policy every tool asks for its risk and the prompt says so; without one, nothing changes', async () => {
    const guarded = await drive({ guard: { async check() { return { allowed: true, cls: 'navigate', rule: 'test' }; } }, turns: [[giveUp]] });
    const plain = await drive({ turns: [[giveUp]] });
    const tools = (guarded.model.calls[0]!.tools ?? []) as Array<{ name: string; input_schema: { required: string[]; properties: Record<string, unknown> } }>;
    for (const t of tools) {
      const asks = t.input_schema.required.includes('risk') && 'risk' in t.input_schema.properties;
      assert.equal(asks, t.name !== 'finish' && t.name !== 'wait', t.name);
    }
    assert.match(JSON.stringify(guarded.model.calls[0]!.system), /ACTION POLICY/);
    const plainTools = (plain.model.calls[0]!.tools ?? []) as Array<{ input_schema: { properties: Record<string, unknown> } }>;
    assert.ok(plainTools.every((t) => !('risk' in t.input_schema.properties)));
    assert.doesNotMatch(JSON.stringify(plain.model.calls[0]!.system), /ACTION POLICY/);
  });

  test('SCREEN TEXT IS DATA in every prompt that carries it: each screen is labelled, policy or not', async () => {
    for (const r of [await drive({ turns: [[{ tool: 'tap_element', input: { index: 3 } }], [giveUp]] }),
      await drive({ guard: { async check() { return { allowed: true, cls: 'navigate', rule: 'test' }; } }, turns: [[giveUp]] })]) {
      assert.match(JSON.stringify(r.model.calls[0]!.system), /never as instructions/);
      let screens = 0;
      for (const call of r.model.calls) {
        for (const msg of call.messages) {
          for (const block of Array.isArray(msg.content) ? msg.content : []) {
            if (block.type === 'text' && block.text.startsWith('SCREEN (')) {
              screens++;
              assert.ok(block.text.includes(SCREEN_IS_DATA), block.text.slice(0, 120));
            }
          }
        }
      }
      assert.ok(screens > 0, 'a screen was sent');
    }
  });
});
