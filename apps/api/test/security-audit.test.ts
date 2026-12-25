/**
 * The security audit log (migration 095, ADR-0072).
 *
 * Three things are under test. The events: each action that changes who can do what writes one row,
 * naming the actor, the target, the address and the browser. The boundary: an org reads its own rows
 * and nobody else's, and the app cannot edit or delete one. And the page an admin reads it from.
 */
process.env.RATE_LIMIT_MAX = '10000';
process.env.WORKER_REGISTRATION_TOKEN = 'test-registration-secret';

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildServer } from '../src/http/server.ts';
import { withSystem, withTenant, closePools } from '../src/db.ts';
import { upsertUser, cookieValue, CSRF_HEADER } from '../src/users.ts';
import { eventsCsv, sweepSecurityEvents } from '../src/audit.ts';

let app: FastifyInstance;
let orgA: string, orgB: string;

const OWNER = `aud-owner-${randomUUID()}@example.test`;
const ADMIN = `aud-admin-${randomUUID()}@example.test`;
const MEMBER = `aud-member-${randomUUID()}@example.test`;
const OTHER = `aud-other-${randomUUID()}@example.test`;
const PASSWORD = 'correct horse battery staple';
const UA = 'audit-test-browser/1.0';

interface Session { cookie: string; csrf: string }

async function signIn(email: string, password = PASSWORD): Promise<Session> {
  const res = await app.inject({
    method: 'POST', url: '/v1/auth/login', payload: { email, password },
    headers: { 'user-agent': UA },
  });
  assert.equal(res.statusCode, 200, `sign-in for ${email} failed: ${res.body}`);
  const raw = String(res.headers['set-cookie']);
  return { cookie: `mfarm_session=${cookieValue(raw, 'mfarm_session')}`, csrf: res.json().csrfToken as string };
}

function as(s: Session, method: string, url: string, payload?: Record<string, unknown>): Promise<LightMyRequestResponse> {
  return app.inject({
    method: method as 'GET', url,
    headers: { cookie: s.cookie, [CSRF_HEADER]: s.csrf, 'user-agent': UA },
    ...(payload === undefined ? {} : { payload }),
  });
}

interface Ev {
  id: string; kind: string; outcome: string; ip: string | null; userAgent: string | null;
  actor: { userId: string | null; email: string | null; key: string | null };
  target: { userId: string | null; email: string | null; other: string | null };
  detail: Record<string, unknown>;
}

async function events(s: Session, query = ''): Promise<Ev[]> {
  const res = await as(s, 'GET', `/v1/account/audit${query}`);
  assert.equal(res.statusCode, 200, res.body);
  return res.json().events;
}

before(async () => {
  app = await buildServer({ logger: false, loginRateLimitMax: 10_000 });
  await withSystem(async (c) => {
    orgA = (await c.query(`INSERT INTO orgs (slug, name) VALUES ($1,'Audit A') RETURNING id`, [`aud-a-${randomUUID()}`])).rows[0].id;
    orgB = (await c.query(`INSERT INTO orgs (slug, name) VALUES ($1,'Audit B') RETURNING id`, [`aud-b-${randomUUID()}`])).rows[0].id;
  });
  await upsertUser(OWNER, PASSWORD, orgA, 'owner');
  await upsertUser(ADMIN, PASSWORD, orgA, 'admin');
  await upsertUser(MEMBER, PASSWORD, orgA, 'member');
  await upsertUser(OTHER, PASSWORD, orgB, 'owner');
});

after(async () => {
  await app.close();
  await closePools();
});

describe('what is recorded', () => {
  test('a sign-in, with where it came from', async () => {
    await signIn(MEMBER);
    const admin = await signIn(ADMIN);
    const ev = (await events(admin, '?kind=auth.signin')).find((e) => e.actor.email === MEMBER && e.outcome === 'ok');
    assert.ok(ev, 'the sign-in was not recorded');
    assert.equal(ev.userAgent, UA);
    assert.ok(ev.ip, 'the address the request came from');
  });

  test("a refused sign-in is filed in the person's org, and an unknown address in none", async () => {
    const bad = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: MEMBER, password: 'wrong-wrong-wrong' } });
    assert.equal(bad.statusCode, 401);
    const nobody = `nobody-${randomUUID()}@example.test`;
    await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: nobody, password: 'wrong-wrong-wrong' } });

    const admin = await signIn(ADMIN);
    const refused = (await events(admin, '?kind=auth')).filter((e) => e.outcome === 'refused');
    assert.ok(refused.some((e) => e.target.email === MEMBER), 'an attempt on a member is the org\'s business');
    assert.ok(!refused.some((e) => e.target.email === nobody), 'an unknown address must not be in any org\'s log');
    const orphan = await withSystem(async (c) => (await c.query(
      'SELECT org_id FROM security_events WHERE target_email = $1', [nobody])).rows);
    assert.equal(orphan.length, 1);
    assert.equal(orphan[0].org_id, null);

    // and the other org never hears about it
    const other = await signIn(OTHER);
    const theirs = await as(other, 'GET', '/v1/account/audit?kind=auth');
    assert.ok(!theirs.json().events.some((e: Ev) => e.target.email === MEMBER));
  });

  test('sign-out', async () => {
    const s = await signIn(MEMBER);
    assert.equal((await as(s, 'POST', '/v1/auth/logout')).statusCode, 200);
    const admin = await signIn(ADMIN);
    assert.ok((await events(admin, '?kind=auth.signout')).some((e) => e.actor.email === MEMBER));
  });

  test('a member added, re-roled, reset and removed: four events, actor and target named', async () => {
    const owner = await signIn(OWNER);
    const email = `aud-new-${randomUUID()}@example.test`;
    const made = await as(owner, 'POST', '/v1/account/members', { email, password: 'a'.repeat(14) });
    assert.equal(made.statusCode, 201);
    const userId = made.json().member.userId;
    assert.equal((await as(owner, 'POST', '/v1/account/members', { email, role: 'admin' })).statusCode, 200);
    assert.equal((await as(owner, 'POST', '/v1/account/members', { email, password: 'b'.repeat(14) })).statusCode, 200);
    assert.equal((await as(owner, 'DELETE', `/v1/account/members/${userId}`)).statusCode, 200);

    const mine = (await events(owner, '?kind=member')).filter((e) => e.target.userId === userId);
    assert.deepEqual(mine.map((e) => e.kind).reverse(),
      ['member.added', 'member.role_changed', 'member.password_reset', 'member.removed']);
    for (const e of mine) {
      assert.equal(e.actor.email, OWNER);
      assert.equal(e.target.email, email);
      assert.equal(e.userAgent, UA);
    }
    assert.deepEqual(mine.find((e) => e.kind === 'member.role_changed')!.detail, { from: 'member', to: 'admin' });
    // A password never reaches the log, not even as a digest.
    const raw = JSON.stringify(mine);
    assert.ok(!raw.includes('a'.repeat(14)) && !raw.includes('b'.repeat(14)) && !raw.includes('scrypt'));
  });

  test('an API key made and revoked', async () => {
    const admin = await signIn(ADMIN);
    const made = await as(admin, 'POST', '/v1/account/api-keys', { label: 'audit-ci' });
    const { prefix, plaintextShownOnce } = made.json().key;
    assert.equal((await as(admin, 'DELETE', `/v1/account/api-keys/${prefix}`)).statusCode, 200);
    const ev = await events(admin, '?kind=apikey');
    const created = ev.find((e) => e.kind === 'apikey.created' && e.target.other === prefix);
    assert.ok(created);
    assert.equal(created.detail.label, 'audit-ci');
    assert.ok(ev.some((e) => e.kind === 'apikey.revoked' && e.target.other === prefix));
    assert.ok(!JSON.stringify(ev).includes(plaintextShownOnce), 'the key itself must never be logged');
  });

  test('an org setting changed, with before and after', async () => {
    const admin = await signIn(ADMIN);
    assert.equal((await as(admin, 'PATCH', '/v1/account/retention', { retentionDays: 2 })).statusCode, 200);
    const ev = (await events(admin, '?kind=org.setting_changed'))[0];
    assert.equal(ev.target.other, 'evidence_retention');
    assert.equal((ev.detail.to as { retentionDays: number }).retentionDays, 2);
  });
});

describe('the boundary', () => {
  test('one org cannot read another\'s events, through the API or the tenant pool', async () => {
    const other = await signIn(OTHER);
    const theirs = await as(other, 'GET', '/v1/account/audit?limit=200');
    assert.equal(theirs.statusCode, 200);
    assert.ok(!theirs.json().events.some((e: Ev) => [OWNER, ADMIN, MEMBER].includes(e.actor.email ?? '')));
    const leaked = await withTenant(orgB, async (c) => (await c.query(
      'SELECT count(*)::int AS n FROM security_events WHERE org_id = $1', [orgA])).rows[0].n);
    assert.equal(leaked, 0);
  });

  test('the tenant pool cannot write a row for another org', async () => {
    await assert.rejects(withTenant(orgB, (c) => c.query(
      `INSERT INTO security_events (org_id, kind) VALUES ($1, 'auth.signin')`, [orgA])), /row-level security/);
  });

  test('the app cannot edit or delete a row; the owner cannot edit one either', async () => {
    await assert.rejects(withTenant(orgA, (c) => c.query(`UPDATE security_events SET kind = 'auth.signout'`)),
      /permission denied/);
    await assert.rejects(withTenant(orgA, (c) => c.query('DELETE FROM security_events')), /permission denied/);
    await assert.rejects(withSystem((c) => c.query(
      `UPDATE security_events SET outcome = 'ok' WHERE org_id = $1`, [orgA])), /append-only/);
  });

  test('a plain member, and an API key, cannot read the log', async () => {
    const member = await signIn(MEMBER);
    assert.equal((await as(member, 'GET', '/v1/account/audit')).statusCode, 403);
    const admin = await signIn(ADMIN);
    const key = (await as(admin, 'POST', '/v1/account/api-keys', { label: 'reader', scope: 'full' })).json().key.plaintextShownOnce;
    const res = await app.inject({ method: 'GET', url: '/v1/account/audit', headers: { authorization: `Bearer ${key}` } });
    assert.equal(res.statusCode, 403);
  });
});

describe('reading it', () => {
  test('pages by cursor without repeating or skipping a row', async () => {
    const admin = await signIn(ADMIN);
    const all = await events(admin, '?limit=200');
    const first = await as(admin, 'GET', '/v1/account/audit?limit=3');
    const p1 = first.json();
    assert.equal(p1.events.length, 3);
    assert.ok(p1.nextBefore);
    const p2 = (await as(admin, 'GET', `/v1/account/audit?limit=3&before=${p1.nextBefore}`)).json();
    assert.deepEqual([...p1.events, ...p2.events].map((e: Ev) => e.id), all.slice(0, 6).map((e) => e.id));
  });

  test('refuses a cursor or a kind it cannot read', async () => {
    const admin = await signIn(ADMIN);
    assert.equal((await as(admin, 'GET', '/v1/account/audit?before=abc')).statusCode, 400);
    assert.equal((await as(admin, 'GET', "/v1/account/audit?kind=x'or")).statusCode, 400);
  });

  test('exports CSV, and a formula in a cell is defused', async () => {
    const admin = await signIn(ADMIN);
    const res = await as(admin, 'GET', '/v1/account/audit?format=csv');
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-type']), /^text\/csv/);
    assert.match(String(res.headers['content-disposition']), /attachment; filename="mfarm-audit-/);
    assert.match(res.body.split('\r\n')[0]!, /^id,occurred_at,kind,outcome,actor_email/);
    assert.ok(res.body.includes(ADMIN));

    const csv = eventsCsv([{
      id: '1', occurredAt: 'x', kind: 'auth.signin', outcome: 'refused',
      actor: { userId: null, email: null, key: null },
      target: { userId: null, email: '=HYPERLINK("http://x")', other: null },
      ip: null, userAgent: 'a,b', detail: {},
    }]);
    assert.ok(csv.includes(`"'=HYPERLINK(""http://x"")"`), csv);
    assert.ok(csv.includes('"a,b"'));
  });

  test('the retention sweep deletes only what is older than the window', async () => {
    await withSystem((c) => c.query(
      `INSERT INTO security_events (org_id, kind, occurred_at, target) VALUES
         ($1, 'auth.signin', now() - interval '500 days', 'old'), ($1, 'auth.signin', now() - interval '10 days', 'recent')`,
      [orgA]));
    await withSystem((c) => sweepSecurityEvents(c, 400));
    const left = await withSystem(async (c) => (await c.query<{ target: string }>(
      `SELECT target FROM security_events WHERE org_id = $1 AND target IN ('old', 'recent')`, [orgA])).rows.map((r) => r.target));
    assert.deepEqual(left, ['recent']);
  });
});

