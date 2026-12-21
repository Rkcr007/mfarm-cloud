/**
 * THE INTEGRATION GATEWAY AND OUTBOX (ADR-0059, migration 073, MFarm Arc P1-12 #298).
 *
 * Inbound: a delivery is stored only when its signature over the RAW bytes checks out, once per
 * delivery id, and every refusal stores nothing and tells the owning org why. Outbound: a write lives
 * or dies with the transaction that caused it, is sent by a loop, and is never posted twice, including
 * when an attempt's answer was lost.
 *
 * Each refusal below was asserted against a request that SHOULD pass, built the same way, so a test
 * cannot go green because every delivery is refused.
 */
process.env.RATE_LIMIT_MAX = '10000';

import { test, before, after, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/http/server.ts';
import { withSystem, withTenant, withAppUnscoped, closePools } from '../src/db.ts';
import { createApiKey } from '../src/auth.ts';
import { upsertUser, cookieValue } from '../src/users.ts';
import {
  githubSignatureOk, linearSignatureOk, linearFresh, kindOf,
} from '../src/integrations/signatures.ts';
import {
  enqueue, errorFromStatus, IntegrationError, MAX_ATTEMPTS, registerSender, resetOutbox, retryAfterMs, sendDue,
  setSendRate, setSendTimeout, type OutboxMessage, type SendContext, type Sender,
} from '../src/integrations/outbox.ts';
import { scrape } from '../src/metrics.ts';

const PASSWORD = 'correct horse battery staple';
const SECRET = 'whsec-made-up-for-tests-7c1f';

let app: FastifyInstance;
let pem: string;
const orgA = { id: '', cookie: '', csrf: '', full: '', automation: '', memberCookie: '', memberCsrf: '' };
const orgB = { id: '', cookie: '', csrf: '' };

async function signIn(email: string) {
  const res = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PASSWORD } });
  assert.equal(res.statusCode, 200, res.body);
  const raw = String(Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'][0] : res.headers['set-cookie']);
  return { cookie: `mfarm_session=${cookieValue(raw, 'mfarm_session')}`, csrf: res.json().csrfToken as string };
}

async function newOrg(name: string) {
  return withSystem(async (c) => (await c.query<{ id: string }>(
    `INSERT INTO orgs (slug, name, max_concurrent) VALUES ($1, $2, 5) RETURNING id`, [`int-${randomUUID()}`, name])).rows[0]!.id);
}

const as = (who: { cookie: string; csrf: string }) => ({ cookie: who.cookie, 'x-mfarm-csrf': who.csrf });
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

async function connect(provider: 'github' | 'linear' | 'slack', label = `${provider} test`, who: { cookie: string; csrf: string } = orgA) {
  const res = await app.inject({ method: 'POST', url: '/v1/integrations', headers: as(who), payload: { provider, label } });
  assert.equal(res.statusCode, 201, res.body);
  return res.json().integration as { id: string; webhookPath: string | null; provider: string };
}

async function setCredential(id: string, kind: 'webhook_secret' | 'token', value: string, who: { cookie: string; csrf: string } = orgA) {
  const res = await app.inject({
    method: 'PUT', url: `/v1/integrations/${id}/credentials/${kind}`, headers: as(who), payload: { value },
  });
  assert.equal(res.statusCode, 200, res.body);
  return res;
}

const hex = (secret: string, body: string | Buffer) => createHmac('sha256', secret).update(body).digest('hex');

function deliverGithub(id: string, body: string, opts: { secret?: string; delivery?: string; event?: string; sig?: string } = {}) {
  return app.inject({
    method: 'POST', url: `/v1/integrations/hooks/github/${id}`, payload: body,
    headers: {
      'content-type': 'application/json',
      'x-github-event': opts.event ?? 'pull_request',
      ...(opts.delivery === '' ? {} : { 'x-github-delivery': opts.delivery ?? randomUUID() }),
      'x-hub-signature-256': opts.sig ?? `sha256=${hex(opts.secret ?? SECRET, body)}`,
    },
  });
}

function deliverLinear(id: string, payload: Record<string, unknown>, opts: { secret?: string; delivery?: string } = {}) {
  const body = JSON.stringify(payload);
  return app.inject({
    method: 'POST', url: `/v1/integrations/hooks/linear/${id}`, payload: body,
    headers: {
      'content-type': 'application/json', 'linear-event': 'Issue',
      'linear-delivery': opts.delivery ?? randomUUID(),
      'linear-signature': hex(opts.secret ?? SECRET, body),
    },
  });
}

const listOf = async (who: { cookie: string; csrf: string } = orgA) => (await app.inject({ method: 'GET', url: '/v1/integrations', headers: as(who) })).json()
  .integrations as Array<Record<string, any>>;
const eventsOf = (id: string) => withSystem(async (c) => (await c.query<{ delivery_id: string; kind: string; payload: unknown }>(
  'SELECT delivery_id, kind, payload FROM integration_events WHERE connection_id = $1 ORDER BY received_at', [id])).rows);

before(async () => {
  app = await buildServer({ logger: false, loginRateLimitMax: 10_000 });
  pem = app.signingKey.privateKeyPem;
  orgA.id = await newOrg('Integrations A');
  orgB.id = await newOrg('Integrations B');
  const adminA = `int-admin-${randomUUID()}@example.test`;
  const memberA = `int-member-${randomUUID()}@example.test`;
  const adminB = `int-admin-${randomUUID()}@example.test`;
  await upsertUser(adminA, PASSWORD, orgA.id, 'admin');
  await upsertUser(memberA, PASSWORD, orgA.id, 'member');
  await upsertUser(adminB, PASSWORD, orgB.id, 'admin');
  ({ cookie: orgA.cookie, csrf: orgA.csrf } = await signIn(adminA));
  ({ cookie: orgA.memberCookie, csrf: orgA.memberCsrf } = await signIn(memberA));
  ({ cookie: orgB.cookie, csrf: orgB.csrf } = await signIn(adminB));
  orgA.full = (await createApiKey(orgA.id, 'integrations full', { scope: 'full' })).plaintext;
  orgA.automation = (await createApiKey(orgA.id, 'integrations automation', { scope: 'automation' })).plaintext;
  // A message left waiting by an earlier, interrupted run would be claimed by these sweeps.
  await withSystem((c) => c.query(`UPDATE integration_outbox SET state = 'dead' WHERE state IN ('pending', 'sending')`));
});

after(async () => { resetOutbox(); await app?.close(); await closePools(); });

// --------------------------------------------------------------------------------------- signatures

describe('a signature is checked over the bytes the tool sent', () => {
  test('GitHub\'s own published example verifies, and a changed byte does not', () => {
    // From GitHub's "Validating webhook deliveries" page.
    const secret = 'It\'s a Secret to Everybody';
    const sig = 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17';
    assert.equal(githubSignatureOk(secret, Buffer.from('Hello, World!'), sig), true);
    assert.equal(githubSignatureOk(secret, Buffer.from('Hello, World?'), sig), false);
    assert.equal(githubSignatureOk('another secret', Buffer.from('Hello, World!'), sig), false);
    assert.equal(githubSignatureOk(secret, Buffer.from('Hello, World!'), sig.replace('sha256=', 'sha1=')), false);
    assert.equal(githubSignatureOk(secret, Buffer.from('Hello, World!'), sig.toUpperCase().replace('SHA256=', 'sha256=')), true,
      'hex case does not matter');
    assert.equal(githubSignatureOk(secret, Buffer.from('Hello, World!'), 'sha256=zz'), false);
    assert.equal(githubSignatureOk(secret, Buffer.from('Hello, World!'), undefined), false);
  });

  test('Linear\'s is the bare hex, and its delivery must be within a minute of now', () => {
    const body = Buffer.from('{"type":"Issue","action":"update"}');
    assert.equal(linearSignatureOk(SECRET, body, hex(SECRET, body)), true);
    assert.equal(linearSignatureOk(SECRET, body, hex('wrong', body)), false);
    assert.equal(linearSignatureOk(SECRET, body, undefined), false);
    const now = 1_800_000_000_000;
    assert.equal(linearFresh({ webhookTimestamp: now - 59_000 }, now), true);
    assert.equal(linearFresh({ webhookTimestamp: now + 59_000 }, now), true);
    assert.equal(linearFresh({ webhookTimestamp: now - 61_000 }, now), false);
    assert.equal(linearFresh({ webhookTimestamp: String(now) }, now), false);
    assert.equal(linearFresh({}, now), false);
  });

  test('what happened is named from the header and the body', () => {
    assert.equal(kindOf('github', { 'x-github-event': 'pull_request' }, { action: 'opened' }), 'pull_request.opened');
    assert.equal(kindOf('github', { 'x-github-event': 'ping' }, { zen: 'Keep it logically awesome.' }), 'ping');
    assert.equal(kindOf('linear', { 'linear-event': 'Issue' }, { type: 'Issue', action: 'update' }), 'Issue.update');
  });
});

// ---------------------------------------------------------------------------------- connections

describe('a connection is made by an owner or admin, or a full key, and never shows its secrets', () => {
  test('who may connect a tool', async () => {
    const asMember = await app.inject({ method: 'POST', url: '/v1/integrations',
      headers: { cookie: orgA.memberCookie, 'x-mfarm-csrf': orgA.memberCsrf }, payload: { provider: 'github', label: 'x' } });
    assert.equal(asMember.statusCode, 403);
    const asAutomation = await app.inject({ method: 'POST', url: '/v1/integrations', headers: bearer(orgA.automation),
      payload: { provider: 'github', label: 'x' } });
    assert.equal(asAutomation.statusCode, 403);
    assert.match(asAutomation.json().error.message, /automation/);
    const asFull = await app.inject({ method: 'POST', url: '/v1/integrations', headers: bearer(orgA.full),
      payload: { provider: 'linear', label: 'by a full key' } });
    assert.equal(asFull.statusCode, 201, asFull.body);
    const nobody = await app.inject({ method: 'GET', url: '/v1/integrations' });
    assert.equal(nobody.statusCode, 401, 'only the hook is anonymous');
    const unknown = await app.inject({ method: 'POST', url: '/v1/integrations', headers: as(orgA), payload: { provider: 'jira', label: 'x' } });
    assert.equal(unknown.statusCode, 400);
  });

  test('a webhook path for GitHub and Linear, none for Slack (Socket Mode)', async () => {
    const gh = await connect('github');
    assert.equal(gh.webhookPath, `/v1/integrations/hooks/github/${gh.id}`);
    const slack = await connect('slack');
    assert.equal(slack.webhookPath, null);
  });

  test('a credential goes in and is never returned, to anyone', async () => {
    const gh = await connect('github', 'never echoed');
    const res = await setCredential(gh.id, 'webhook_secret', SECRET);
    assert.doesNotMatch(res.body, new RegExp(SECRET));
    const listed = await app.inject({ method: 'GET', url: '/v1/integrations', headers: as(orgA) });
    assert.doesNotMatch(listed.body, new RegExp(SECRET));
    const mine = listed.json().integrations.find((i: { id: string }) => i.id === gh.id);
    assert.deepEqual(mine.credentials.map((c: { kind: string; readable: boolean }) => [c.kind, c.readable]), [['webhook_secret', true]]);
    const stored = await withSystem(async (c) => (await c.query<{ sealed: Buffer }>(
      'SELECT sealed FROM integration_credentials WHERE connection_id = $1', [gh.id])).rows[0]!.sealed);
    assert.equal(stored.includes(Buffer.from(SECRET)), false, 'sealed at rest');
  });

  test('another org sees none of it and can change none of it', async () => {
    const gh = await connect('github', 'org A only');
    await setCredential(gh.id, 'webhook_secret', SECRET);
    assert.equal((await listOf(orgB)).some((i) => i.id === gh.id), false);
    for (const [method, url, payload] of [
      ['GET', `/v1/integrations/${gh.id}/events`, undefined],
      ['GET', `/v1/integrations/${gh.id}/outbox`, undefined],
      ['PUT', `/v1/integrations/${gh.id}/credentials/token`, { value: 'stolen' }],
      ['PATCH', `/v1/integrations/${gh.id}`, { status: 'disabled' }],
      ['DELETE', `/v1/integrations/${gh.id}`, undefined],
    ] as const) {
      const res = await app.inject({ method, url, headers: as(orgB), ...(payload ? { payload } : {}) });
      assert.equal(res.statusCode, 404, `${method} ${url} from another org: ${res.body}`);
    }
    assert.equal((await listOf()).find((i) => i.id === gh.id)?.status, 'active', 'still there and still active');
    const unscoped = await withAppUnscoped(async (c) => (await c.query('SELECT count(*)::int AS n FROM integration_connections')).rows[0].n);
    assert.equal(unscoped, 0, 'with no org set, row-level security returns nothing');
    // A row written for another org is refused by the policy, not only by the routes.
    await assert.rejects(withTenant(orgB.id, (c) => c.query(
      `INSERT INTO integration_outbox (org_id, connection_id, provider, operation, dedupe_key, payload)
       VALUES ($1, $2, 'github', 'x', 'y', '{}')`, [orgA.id, gh.id])));
  });
});

// ---------------------------------------------------------------------------------------- inbound

describe('a delivery is stored once, and only when it is signed', () => {
  let gh: { id: string };
  beforeEach(async () => {
    gh = await connect('github');
    await setCredential(gh.id, 'webhook_secret', SECRET);
  });

  test('a signed delivery is stored, as the bytes arrived; its retry changes nothing', async () => {
    // Spacing and key order that a parse-and-serialise would change: the signature is over THESE bytes.
    const body = '{"action":"opened",  "number": 7,"pull_request":{"title":"made up"}}';
    const delivery = randomUUID();
    const first = await deliverGithub(gh.id, body, { delivery });
    assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual(first.json(), { received: true, duplicate: false });
    const again = await deliverGithub(gh.id, body, { delivery });
    assert.equal(again.statusCode, 200);
    assert.deepEqual(again.json(), { received: true, duplicate: true });
    const rows = await eventsOf(gh.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.kind, 'pull_request.opened');
    assert.deepEqual(rows[0]!.payload, JSON.parse(body));
    const listed = await app.inject({ method: 'GET', url: `/v1/integrations/${gh.id}/events`, headers: as(orgA) });
    assert.equal(listed.json().events[0].deliveryId, delivery);
    assert.equal(listed.json().events[0].payload, undefined, 'the list does not carry the other tool\'s data');
    assert.ok((await listOf()).find((i) => i.id === gh.id)?.lastDeliveryAt);
  });

  test('a wrong signature stores nothing, and the org is told why', async () => {
    const body = '{"action":"opened"}';
    const res = await deliverGithub(gh.id, body, { secret: 'not the secret' });
    assert.equal(res.statusCode, 401);
    assert.equal((await eventsOf(gh.id)).length, 0);
    const mine = (await listOf()).find((i) => i.id === gh.id)!;
    assert.match(mine.lastRejected.reason, /signature did not match/);
    assert.equal((await deliverGithub(gh.id, body)).statusCode, 200, 'the same delivery, signed right, is taken');
  });

  test('an unknown, mistyped or unconfigured hook is one 404, and stores nothing', async () => {
    const body = '{"action":"opened"}';
    assert.equal((await deliverGithub(randomUUID(), body)).statusCode, 404, 'no such connection');
    assert.equal((await app.inject({ method: 'POST', url: '/v1/integrations/hooks/github/not-a-uuid', payload: body,
      headers: { 'content-type': 'application/json' } })).statusCode, 404);
    const asLinear = await app.inject({ method: 'POST', url: `/v1/integrations/hooks/linear/${gh.id}`, payload: body,
      headers: { 'content-type': 'application/json', 'linear-delivery': randomUUID(), 'linear-signature': hex(SECRET, body) } });
    assert.equal(asLinear.statusCode, 404, 'a GitHub connection is not a Linear hook');
    const slack = await connect('slack');
    assert.equal((await app.inject({ method: 'POST', url: `/v1/integrations/hooks/slack/${slack.id}`, payload: body,
      headers: { 'content-type': 'application/json' } })).statusCode, 404, 'Slack has no webhook');
    const bare = await connect('github', 'no secret yet');
    assert.equal((await deliverGithub(bare.id, body)).statusCode, 404);
    assert.match((await listOf()).find((i) => i.id === bare.id)!.lastRejected.reason, /no webhook secret is set/);
    const disabled = await app.inject({ method: 'PATCH', url: `/v1/integrations/${gh.id}`, headers: as(orgA), payload: { status: 'disabled' } });
    assert.equal(disabled.statusCode, 200, disabled.body);
    assert.equal((await deliverGithub(gh.id, body)).statusCode, 404, 'a disabled connection takes nothing');
    assert.equal((await eventsOf(gh.id)).length, 0);
    assert.equal((await eventsOf(bare.id)).length, 0);
  });

  test('signed but malformed: no delivery id, or a body that is not JSON', async () => {
    assert.equal((await deliverGithub(gh.id, '{"action":"opened"}', { delivery: '' })).statusCode, 400);
    assert.equal((await deliverGithub(gh.id, 'payload=%7B%7D')).statusCode, 400);
    assert.match((await listOf()).find((i) => i.id === gh.id)!.lastRejected.reason, /not JSON/);
    assert.equal((await eventsOf(gh.id)).length, 0);
  });

  test('only POST is anonymous under the hook path', async () => {
    const res = await app.inject({ method: 'GET', url: `/v1/integrations/hooks/github/${gh.id}` });
    assert.equal(res.statusCode, 401);
  });

  test('Linear: a fresh delivery is stored, a replayed old one is refused', async () => {
    const lin = await connect('linear');
    await setCredential(lin.id, 'webhook_secret', SECRET);
    const fresh = await deliverLinear(lin.id, { type: 'Issue', action: 'update', webhookTimestamp: Date.now(), data: { id: 'x' } });
    assert.equal(fresh.statusCode, 200, fresh.body);
    const old = await deliverLinear(lin.id, { type: 'Issue', action: 'update', webhookTimestamp: Date.now() - 5 * 60_000 });
    assert.equal(old.statusCode, 401);
    const rows = await eventsOf(lin.id);
    assert.deepEqual(rows.map((r) => r.kind), ['Issue.update']);
    assert.match((await listOf()).find((i) => i.id === lin.id)!.lastRejected.reason, /more than a minute/);
  });

  test('disconnecting removes the connection with its deliveries', async () => {
    assert.equal((await deliverGithub(gh.id, '{"action":"opened"}')).statusCode, 200);
    const res = await app.inject({ method: 'DELETE', url: `/v1/integrations/${gh.id}`, headers: as(orgA) });
    assert.equal(res.statusCode, 204);
    assert.equal((await eventsOf(gh.id)).length, 0);
    assert.equal((await deliverGithub(gh.id, '{"action":"opened"}')).statusCode, 404);
  });

  test('every outcome is counted, and each one an alert reads exists before it first happens', async () => {
    const text = await scrape();
    assert.match(text, /mfarm_integration_inbound_total\{provider="linear",outcome="bad_request"\} 0/);
    assert.match(text, /mfarm_integration_outbox_dead_total\{provider="slack",category="unknown"\} 0/);
    assert.match(text, /mfarm_integration_inbound_total\{provider="github",outcome="stored"\} [1-9]/);
    assert.match(text, /mfarm_integration_inbound_total\{provider="github",outcome="bad_signature"\} [1-9]/);
    assert.match(text, /mfarm_integration_inbound_total\{provider="github",outcome="duplicate"\} [1-9]/);
  });
});

// ----------------------------------------------------------------------------------------- outbox

/** A tool that does what each test scripts, and remembers what it was asked. */
function fakeTool() {
  const sent: Array<{ m: OutboxMessage; token: string | null }> = [];
  const found: string[] = [];
  let next: Array<(m: OutboxMessage) => Promise<{ externalId: string }>> = [];
  let existing: string | null = null;
  const sender: Sender = {
    async send(m: OutboxMessage, ctx: SendContext) {
      sent.push({ m, token: ctx.token });
      const step = next.shift();
      return step ? step(m) : { externalId: `ext-${sent.length}` };
    },
    async find(m: OutboxMessage) { found.push(m.id); return existing; },
  };
  return {
    sender, sent, found,
    script(...steps: Array<(m: OutboxMessage) => Promise<{ externalId: string }>>) { next = steps; },
    alreadyWritten(id: string | null) { existing = id; },
  };
}

const rowOf = (id: string) => withSystem(async (c) => (await c.query<{
  state: string; attempts: number; uncertain: boolean; external_id: string | null; last_category: string | null;
  last_error: string | null; wait_s: number;
}>(`SELECT state, attempts, uncertain, external_id, last_category, last_error,
           EXTRACT(EPOCH FROM (next_attempt_at - now()))::float AS wait_s
      FROM integration_outbox WHERE id = $1`, [id])).rows[0]!);
const makeDue = (id: string) => withSystem((c) => c.query('UPDATE integration_outbox SET next_attempt_at = now() WHERE id = $1', [id]));
const sweep = () => sendDue({ signingKeyPem: pem });

describe('a write is recorded with its cause, and sent once', () => {
  let gh: { id: string };
  let tool: ReturnType<typeof fakeTool>;
  let undo: () => void;
  beforeEach(async () => {
    resetOutbox();
    // A message an earlier test left waiting would be claimed by this test's sweep, in its place.
    await withSystem((c) => c.query(`UPDATE integration_outbox SET state = 'dead' WHERE state IN ('pending', 'sending')`));
    gh = await connect('github');
    tool = fakeTool();
    undo = registerSender('github', tool.sender);
  });
  const put = (key: string = randomUUID(), payload: unknown = { body: 'made up' }) =>
    withTenant(orgA.id, (c) => enqueue(c, { orgId: orgA.id, connectionId: gh.id, operation: 'github.comment', dedupeKey: key, payload }));

  test('a rolled-back change leaves no message; the same key twice is one message', async () => {
    await assert.rejects(withTenant(orgA.id, async (c) => {
      await enqueue(c, { orgId: orgA.id, connectionId: gh.id, operation: 'github.comment', dedupeKey: 'rolled-back', payload: {} });
      throw new Error('the change that caused it failed');
    }));
    const a = await put('same');
    const b = await put('same');
    assert.equal(a.created, true);
    assert.equal(b.created, false);
    assert.equal(a.id, b.id);
    const n = await withSystem(async (c) => (await c.query('SELECT count(*)::int AS n FROM integration_outbox WHERE connection_id = $1', [gh.id])).rows[0].n);
    assert.equal(n, 1);
    await assert.rejects(withTenant(orgB.id, (c) => enqueue(c, { orgId: orgB.id, connectionId: gh.id, operation: 'github.comment', dedupeKey: 'x', payload: {} })),
      /No integration/, 'another org cannot write through this connection');
    undo();
  });

  test('sent once, with the tool\'s id and the connection\'s token', async () => {
    await setCredential(gh.id, 'token', 'made-up-token-42');
    const { id } = await put();
    const r = await sweep();
    assert.equal(r.sent, 1);
    assert.deepEqual((({ state, external_id, attempts }) => ({ state, external_id, attempts }))(await rowOf(id)),
      { state: 'sent', external_id: 'ext-1', attempts: 1 });
    assert.equal(tool.sent[0]!.token, 'made-up-token-42');
    assert.equal((await sweep()).claimed, 0, 'a sent message is not sent again');
    undo();
  });

  test('an outage is retried later, and the retry looks for the first write before making another', async () => {
    const { id } = await put();
    tool.script(async () => { throw errorFromStatus(502, 'bad gateway'); });
    await sweep();
    let row = await rowOf(id);
    assert.equal(row.state, 'pending');
    assert.equal(row.last_category, 'outage');
    assert.equal(row.uncertain, true, 'a 502 may have written');
    assert.ok(row.wait_s > 20 && row.wait_s <= 31, `backed off about 30 s, not ${row.wait_s}`);
    assert.equal((await sweep()).claimed, 0, 'not before its time');
    await makeDue(id);
    tool.alreadyWritten('ext-from-the-first-attempt');
    const r = await sweep();
    assert.equal(r.found, 1);
    row = await rowOf(id);
    assert.equal(row.state, 'sent');
    assert.equal(row.external_id, 'ext-from-the-first-attempt');
    assert.equal(tool.sent.length, 1, 'posted once, not twice');
    assert.deepEqual(tool.found, [id]);
    undo();
  });

  test('a process that died mid-call: the row is taken back as uncertain', async () => {
    const { id } = await put();
    await withSystem((c) => c.query(
      `UPDATE integration_outbox SET state = 'sending', attempts = 1, lease_until = now() - interval '1 second' WHERE id = $1`, [id]));
    tool.alreadyWritten(null);
    await sweep();
    assert.deepEqual(tool.found, [id], 'asked the tool before writing');
    assert.equal((await rowOf(id)).state, 'sent');
    assert.equal(tool.sent.length, 1);
    undo();
  });

  test('a refused token and a refused request are dead at once; a rate limit waits as told', async () => {
    const auth = await put();
    const bad = await put();
    const slow = await put();
    const answer = (m: OutboxMessage): never => {
      if (m.id === auth.id) throw errorFromStatus(401, 'Bad credentials');
      if (m.id === bad.id) throw errorFromStatus(422, 'Validation Failed');
      throw errorFromStatus(429, 'slow down', '5');
    };
    tool.script(async (m) => answer(m), async (m) => answer(m), async (m) => answer(m));
    const r = await sweep();
    assert.equal(r.dead, 2);
    assert.deepEqual([(await rowOf(auth.id)).state, (await rowOf(auth.id)).last_category], ['dead', 'auth']);
    assert.deepEqual([(await rowOf(bad.id)).state, (await rowOf(bad.id)).last_category], ['dead', 'bad_payload']);
    const s = await rowOf(slow.id);
    assert.deepEqual([s.state, s.last_category, s.uncertain], ['pending', 'rate_limit', false]);
    assert.ok(s.wait_s > 3 && s.wait_s <= 6, `waited as Retry-After said, not ${s.wait_s}`);
    const text = await scrape();
    assert.match(text, /mfarm_integration_outbox_dead_total\{provider="github",category="auth"\} [1-9]/);
    assert.match(text, /mfarm_integration_calls_total\{provider="github",outcome="failed",category="rate_limit"\} [1-9]/);
    undo();
  });

  test(`an outage that never ends is given up on at attempt ${MAX_ATTEMPTS}`, async () => {
    const { id } = await put();
    await withSystem((c) => c.query('UPDATE integration_outbox SET attempts = $2 WHERE id = $1', [id, MAX_ATTEMPTS - 1]));
    tool.script(async () => { throw errorFromStatus(503, 'unavailable'); });
    await sweep();
    const row = await rowOf(id);
    assert.deepEqual([row.state, row.attempts], ['dead', MAX_ATTEMPTS]);
    undo();
  });

  test('a call that never answers is an outage that may have written', async () => {
    setSendTimeout(150);
    const { id } = await put();
    tool.script(() => new Promise(() => {}));
    const t0 = Date.now();
    await sweep();
    assert.ok(Date.now() - t0 < 5_000, 'the sweep was not held by the hung call');
    const row = await rowOf(id);
    assert.deepEqual([row.state, row.last_category, row.uncertain], ['pending', 'outage', true]);
    undo();
  });

  test('the farm\'s own rate per provider turns a burst into a queue', async () => {
    setSendRate('github', 0.5, 1);
    const ids = [await put(), await put(), await put()].map((x) => x.id);
    const r = await sweep();
    assert.deepEqual([r.sent, r.deferred], [1, 2]);
    for (const id of ids) {
      const row = await rowOf(id);
      if (row.state === 'pending') assert.equal(row.attempts, 0, 'a message held back here has not been tried');
    }
    undo();
  });

  test('a disabled connection\'s messages wait; with no sender for its tool, a message is dead and says so', async () => {
    const waiting = await put();
    await app.inject({ method: 'PATCH', url: `/v1/integrations/${gh.id}`, headers: as(orgA), payload: { status: 'disabled' } });
    assert.equal((await sweep()).claimed, 0);
    assert.equal((await rowOf(waiting.id)).state, 'pending');
    await app.inject({ method: 'PATCH', url: `/v1/integrations/${gh.id}`, headers: as(orgA), payload: { status: 'active' } });
    undo();
    await sweep();
    const row = await rowOf(waiting.id);
    assert.equal(row.state, 'dead');
    assert.match(row.last_error ?? '', /Nothing on this farm sends github writes yet/);
    const listed = await app.inject({ method: 'GET', url: `/v1/integrations/${gh.id}/outbox`, headers: as(orgA) });
    assert.equal(listed.json().messages[0].lastFailure.category, 'bad_payload');
    assert.equal(listed.json().messages[0].payload, undefined);
  });
});

test('what a tool\'s answer means', () => {
  assert.equal(errorFromStatus(401, 'x').category, 'auth');
  assert.equal(errorFromStatus(403, 'x').category, 'auth');
  const secondary = errorFromStatus(403, 'secondary rate limit', '60');
  assert.deepEqual([secondary.category, secondary.retryAfterMs], ['rate_limit', 60_000], 'GitHub\'s 403 with Retry-After');
  assert.deepEqual([errorFromStatus(500, 'x').category, errorFromStatus(500, 'x').maybeWritten], ['outage', true]);
  assert.deepEqual([errorFromStatus(422, 'x').category, errorFromStatus(422, 'x').maybeWritten], ['bad_payload', false]);
  assert.equal(retryAfterMs('Wed, 21 Oct 2026 07:28:00 GMT', Date.parse('Wed, 21 Oct 2026 07:27:00 GMT')), 60_000);
  assert.ok(new IntegrationError('unknown', 'x').maybeWritten);
});

test('the server sends the outbox on its own timer', async () => {
  resetOutbox();
  const timed = await buildServer({ logger: false, reaperIntervalMs: 600_000, outboxIntervalMs: 100 });
  const tool = fakeTool();
  const undo = registerSender('linear', tool.sender);
  try {
    const lin = await connect('linear', 'timer');
    const { id } = await withTenant(orgA.id, (c) => enqueue(c, {
      orgId: orgA.id, connectionId: lin.id, operation: 'linear.comment', dedupeKey: randomUUID(), payload: { body: 'made up' } }));
    const end = Date.now() + 5_000;
    while ((await rowOf(id)).state !== 'sent') {
      assert.ok(Date.now() < end, 'the timer never sent it');
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(tool.sent.length, 1);
  } finally {
    undo();
    await timed.close();
  }
});
