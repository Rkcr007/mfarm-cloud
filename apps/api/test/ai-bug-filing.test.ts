// An approved bug draft is filed in Linear through the outbox (E5.2, #304, ADR-0059 §5).
// Linear here is a fake GraphQL server on loopback: MFARM_LINEAR_API_URL is allowed only that, or Linear.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/http/server.ts';
import { withSystem, closePools } from '../src/db.ts';
import { upsertUser, cookieValue } from '../src/users.ts';
import { sendDue, resetOutbox } from '../src/integrations/outbox.ts';
import { linearEndpoint, markerOf } from '../src/integrations/linear.ts';
import { filingKey } from '../src/ai/drafts.ts';

const PASSWORD = 'correct horse battery staple';
// A made-up value of a personal key's shape: sent bare, not as a bearer.
const TOKEN = 'lin_api_madeUpForTests0000000000000000';

let app: FastifyInstance;
let pem: string;
let fake: http.Server;
const A = { id: '', cookie: '', csrf: '' };
const B = { id: '', cookie: '', csrf: '' };

/** What the fake Linear was asked, and how it answers the next create. */
const linear = {
  calls: [] as Array<{ auth: string | undefined; query: string; variables: any }>,
  issues: [] as Array<{ url: string; description: string }>,
  next: 'ok' as 'ok' | 'write-then-502' | 'auth-error',
};

function startFake(): Promise<string> {
  fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const { query, variables } = JSON.parse(body);
      linear.calls.push({ auth: req.headers.authorization, query, variables });
      const send = (status: number, json: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
      if (/issueCreate/.test(query)) {
        if (linear.next === 'auth-error') return send(200, { errors: [{ message: 'Authentication required', extensions: { code: 'AUTHENTICATION_ERROR' } }] });
        const url = `https://linear.app/example/issue/BUG-${linear.issues.length + 1}`;
        linear.issues.push({ url, description: variables.input.description });
        // It wrote, and the answer was lost: the farm cannot know which.
        if (linear.next === 'write-then-502') { linear.next = 'ok'; return send(502, { error: 'bad gateway' }); }
        return send(200, { data: { issueCreate: { success: true, issue: { id: randomUUID(), url } } } });
      }
      if (/issues\(/.test(query)) {
        const hit = linear.issues.find((i) => i.description.includes(variables.marker));
        return send(200, { data: { issues: { nodes: hit ? [{ url: hit.url }] : [] } } });
      }
      send(400, { errors: [{ message: 'unknown query' }] });
    });
  });
  return new Promise((r) => fake.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(fake.address() as AddressInfo).port}/graphql`)));
}

async function signIn(email: string) {
  const res = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PASSWORD } });
  assert.equal(res.statusCode, 200, res.body);
  const raw = String([res.headers['set-cookie']].flat()[0]);
  return { cookie: `mfarm_session=${cookieValue(raw, 'mfarm_session')}`, csrf: res.json().csrfToken as string };
}
const as = (who: { cookie: string; csrf: string }) => ({ cookie: who.cookie, 'x-mfarm-csrf': who.csrf });

/** A drafted bug waiting for a person, as an exploration leaves it. */
async function seedDraft(orgId: string, title = 'Checkout total ignores the coupon') {
  return withSystem(async (c) => {
    const run = (await c.query<{ id: string }>(
      `INSERT INTO ai_runs (org_id, prompt, profile, platform, region, step_cap, status)
       VALUES ($1, 'explore', 'flash', 'android', 'filing-test', 20, 'explored') RETURNING id`, [orgId])).rows[0]!.id;
    const finding = (await c.query<{ id: string }>(
      `INSERT INTO ai_findings (org_id, ai_run_id, step_n, title, severity, expected, actual, evidence, evidence_detail, persona_name)
       VALUES ($1, $2, 3, $3, 'major', '₹90', 'It reads “₹100”', 'text_found', '“₹100” is on this screen.', 'Layla') RETURNING id`,
      [orgId, run, title])).rows[0]!.id;
    const draft = (await c.query<{ id: string }>(
      `INSERT INTO bug_drafts (org_id, app_package, lead_finding_id, title, severity, evidence)
       VALUES ($1, 'dev.example.shop', $2, $3, 'major', 'text_found') RETURNING id`, [orgId, finding, title])).rows[0]!.id;
    await c.query('INSERT INTO bug_draft_findings (draft_id, finding_id, org_id) VALUES ($1, $2, $3)', [draft, finding, orgId]);
    const approval = (await c.query<{ id: string }>(
      `INSERT INTO approvals (org_id, kind, bug_draft_id, rule, request, deadline)
       VALUES ($1, 'bug', $2, 'finding:text_found', $3, now() + interval '1 day') RETURNING id`,
      [orgId, draft, JSON.stringify({ title, app: 'dev.example.shop' })])).rows[0]!.id;
    return { draft, approval };
  });
}

async function linearConnection(teamId: string | null = 'team-bugs') {
  const made = await app.inject({ method: 'POST', url: '/v1/integrations', headers: as(A), payload: { provider: 'linear', label: 'Linear bugs' } });
  assert.equal(made.statusCode, 201, made.body);
  const id = made.json().integration.id as string;
  assert.equal((await app.inject({ method: 'PUT', url: `/v1/integrations/${id}/credentials/token`, headers: as(A), payload: { value: TOKEN } })).statusCode, 200);
  if (teamId) {
    const p = await app.inject({ method: 'PATCH', url: `/v1/integrations/${id}`, headers: as(A), payload: { bugs: { teamId, labelIds: ['label-from-mfarm'] } } });
    assert.equal(p.statusCode, 200, p.body);
    assert.deepEqual(p.json().integration.bugs, { teamId, labelIds: ['label-from-mfarm'] });
  }
  return id;
}

const approve = (approvalId: string, who = A) =>
  app.inject({ method: 'POST', url: `/v1/approvals/${approvalId}/decision`, headers: as(who), payload: { decision: 'approve' } });

/** Send until the draft's filing settles; the server's own timer may get there first. */
async function settled(draftId: string) {
  for (let i = 0; i < 100; i++) {
    await sendDue({ signingKeyPem: pem });
    const row = (await withSystem((c) => c.query<{ state: string; external_id: string | null; last_category: string | null; uncertain: boolean }>(
      'SELECT state, external_id, last_category, uncertain FROM integration_outbox WHERE dedupe_key = $1', [filingKey(draftId)]))).rows[0];
    if (row && (row.state === 'sent' || row.state === 'dead' || row.last_category)) return row;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('the filing never settled');
}

before(async () => {
  process.env.MFARM_LINEAR_API_URL = await startFake();
  app = await buildServer({ logger: false, loginRateLimitMax: 10_000 });
  pem = app.signingKey.privateKeyPem;
  for (const who of [A, B]) {
    who.id = (await withSystem((c) => c.query<{ id: string }>(
      `INSERT INTO orgs (slug, name, max_concurrent) VALUES ($1, 'Filing', 5) RETURNING id`, [`filing-${randomUUID()}`]))).rows[0]!.id;
    const email = `filing-${randomUUID()}@example.test`;
    await upsertUser(email, PASSWORD, who.id, 'admin');
    Object.assign(who, await signIn(email));
  }
});

after(async () => {
  delete process.env.MFARM_LINEAR_API_URL;
  resetOutbox();
  await withSystem(async (c) => {
    await c.query('DELETE FROM orgs WHERE id = ANY($1::uuid[])', [[A.id, B.id]]);
  });
  await app?.close();
  await new Promise<void>((r) => fake.close(() => r()));
  await closePools();
});

describe('an approved bug draft is filed in Linear', () => {
  test('with no Linear connection that takes bugs, approving files nothing, and says so', async () => {
    const { draft, approval } = await seedDraft(B.id);
    const res = await approve(approval, B);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().filing, 'no_tracker');
    const d = (await app.inject({ method: 'GET', url: `/v1/ai/bug-drafts/${draft}`, headers: as(B) })).json().bugDraft;
    assert.equal(d.filed, null);
  });

  test('approved: one issue in the named team, with its labels, the draft as its body and a marker; the draft links it', async () => {
    await linearConnection();
    const { draft, approval } = await seedDraft(A.id);
    linear.calls.length = 0;
    const res = await approve(approval);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().filing, 'queued', 'written in the transaction that approved it');
    const row = await settled(draft);
    assert.equal(row.state, 'sent');
    const create = linear.calls.find((c) => /issueCreate/.test(c.query))!;
    assert.equal(create.auth, TOKEN, 'a personal key is sent bare');
    assert.equal(create.variables.input.teamId, 'team-bugs');
    assert.deepEqual(create.variables.input.labelIds, ['label-from-mfarm']);
    assert.equal(create.variables.input.title, 'Checkout total ignores the coupon');
    assert.match(create.variables.input.description, /### Actual\nIt reads “₹100”/);
    assert.doesNotMatch(create.variables.input.description, /^## /, 'the title is the issue\'s, not repeated as a heading');
    assert.ok(create.variables.input.description.endsWith(markerOf(filingKey(draft))));
    const d = (await app.inject({ method: 'GET', url: `/v1/ai/bug-drafts/${draft}`, headers: as(A) })).json().bugDraft;
    assert.deepEqual(d.filed, { provider: 'linear', state: 'sent', url: row.external_id, error: null });
    assert.match(d.filed.url, /^https:\/\/linear\.app\/example\/issue\/BUG-\d+$/);
  });

  test('a write whose answer was lost is looked for before it is sent again: found means filed, never twice', async () => {
    const { draft, approval } = await seedDraft(A.id, 'Search returns stale results');
    linear.next = 'write-then-502';
    const before = linear.issues.length;
    assert.equal((await approve(approval)).json().filing, 'queued');
    const first = await settled(draft);
    assert.equal(first.uncertain, true, 'a 502 may have written');
    await withSystem((c) => c.query(`UPDATE integration_outbox SET next_attempt_at = now() WHERE dedupe_key = $1`, [filingKey(draft)]));
    let row = first;
    for (let i = 0; i < 50 && row.state !== 'sent'; i++) row = await settled(draft);
    assert.equal(row.state, 'sent');
    assert.equal(linear.issues.length, before + 1, 'one issue, though the farm asked twice');
    assert.equal(row.external_id, linear.issues.at(-1)!.url);
  });

  test('a refusal in the body of a 200 is read: an expired token is dead at once, as auth', async () => {
    const { draft, approval } = await seedDraft(A.id, 'Profile photo upload hangs');
    linear.next = 'auth-error';
    assert.equal((await approve(approval)).json().filing, 'queued');
    const row = await settled(draft);
    linear.next = 'ok';
    assert.equal(row.state, 'dead');
    assert.equal(row.last_category, 'auth');
  });

  test('only a Linear connection names a bug team; and only Linear or loopback is ever called', async () => {
    const gh = await app.inject({ method: 'POST', url: '/v1/integrations', headers: as(A), payload: { provider: 'github', label: 'repo' } });
    const refused = await app.inject({ method: 'PATCH', url: `/v1/integrations/${gh.json().integration.id}`, headers: as(A), payload: { bugs: { teamId: 't' } } });
    assert.equal(refused.statusCode, 400);
    assert.match(refused.body, /Linear only/);
    assert.throws(() => linearEndpoint({ MFARM_LINEAR_API_URL: 'https://attacker.example/graphql' }), /only Linear's API or a loopback/);
    assert.equal(linearEndpoint({}), 'https://api.linear.app/graphql');
  });
});
