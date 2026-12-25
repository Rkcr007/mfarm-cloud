/**
 * Self-serve accounts (ADR-0076, migration 097): password reset by mail, sign-up (open and by
 * invitation), the address check, and the limits on all of it. Mail goes to a `FakeMailer`; every
 * link is read out of the mail the person would have received, never out of the database.
 */
process.env.RATE_LIMIT_MAX = '10000';
process.env.WORKER_REGISTRATION_TOKEN = 'test-registration-secret';

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildServer } from '../src/http/server.ts';
import { withSystem, withTenant, closePools } from '../src/db.ts';
import { upsertUser, cookieValue, CSRF_HEADER, SESSION_COOKIE } from '../src/users.ts';
import { FakeMailer } from '../src/mailer.ts';
import { MAILS_PER_ADDRESS_PER_HOUR, STARTER_AI_BUDGET_INR, STARTER_MAX_CONCURRENT } from '../src/accounts.ts';

const PASSWORD = 'correct-horse-battery';
const NEW_PASSWORD = 'a-different-long-password';
const BASE = 'https://farm.example.test';

const mailer = new FakeMailer();
let open: FastifyInstance;
let invite: FastifyInstance;
let off: FastifyInstance;
let orgId: string;

const fresh = (tag: string) => `ss-${tag}-${randomUUID()}@example.test`;

/** The token in the last mail to this address, from its link. Mail is sent after the answer: wait for it. */
async function linkIn(address: string, kind: 'reset' | 'verify' | 'invite', count = 1): Promise<string> {
  for (let i = 0; i < 100 && mailer.to(address).length < count; i++) await new Promise((r) => setTimeout(r, 10));
  const mails = mailer.to(address);
  assert.ok(mails.length >= count, `expected ${count} mail(s) to ${address}, got ${mails.length}`);
  const m = new RegExp(`${BASE.replace(/[.]/g, '\\.')}/#${kind}=([A-Za-z0-9_-]+)`).exec(mails[mails.length - 1]!.text);
  assert.ok(m, `no ${kind} link in: ${mails[mails.length - 1]!.text}`);
  return m[1]!;
}
const settle = () => new Promise((r) => setTimeout(r, 50));

const post = (app: FastifyInstance, url: string, payload: object) => app.inject({ method: 'POST', url, payload });

async function signIn(app: FastifyInstance, email: string, password: string): Promise<LightMyRequestResponse> {
  return post(app, '/v1/auth/login', { email, password });
}

before(async () => {
  open = await buildServer({ logger: false, loginRateLimitMax: 10_000, selfServeRateLimitMax: 10_000, signup: 'open', mailer, publicUrl: BASE });
  invite = await buildServer({ logger: false, loginRateLimitMax: 10_000, selfServeRateLimitMax: 10_000, signup: 'invite', mailer, publicUrl: BASE });
  off = await buildServer({ logger: false, loginRateLimitMax: 10_000, selfServeRateLimitMax: 10_000, signup: 'off', mailer: null, publicUrl: null });
  orgId = await withSystem(async (c) => (await c.query(
    `INSERT INTO orgs (slug, name) VALUES ($1, 'Self-serve') RETURNING id`, [`ss-${randomUUID()}`])).rows[0].id);
});

after(async () => {
  await open.close();
  await invite.close();
  await off.close();
  await closePools();
});

describe('off unless turned on', () => {
  test('with sign-up off and no mail, every self-serve route is a 404 and the options say so', async () => {
    assert.deepEqual((await off.inject({ method: 'GET', url: '/v1/auth/options' })).json(), { signup: 'off', passwordReset: false });
    for (const url of ['/v1/auth/signup', '/v1/auth/verify', '/v1/auth/password/forgot', '/v1/auth/password/reset']) {
      const r = await post(off, url, { email: fresh('off'), password: PASSWORD, orgName: 'X', token: 'x'.repeat(43) });
      assert.equal(r.statusCode, 404, `${url}: ${r.body}`);
    }
    assert.deepEqual((await open.inject({ method: 'GET', url: '/v1/auth/options' })).json(), { signup: 'open', passwordReset: true });
  });
});

describe('password reset by mail', () => {
  test('the link sets a new password once, ends every session, and the old password stops working', async () => {
    const email = fresh('reset');
    await upsertUser(email, PASSWORD, orgId, 'member');
    const before = await signIn(open, email, PASSWORD);
    const cookie = cookieValue(before.headers['set-cookie'] as string, SESSION_COOKIE)!;

    const asked = await post(open, '/v1/auth/password/forgot', { email: email.toUpperCase() });
    assert.equal(asked.statusCode, 202);
    const token = await linkIn(email, 'reset');
    assert.match(mailer.to(email)[0]!.text, /30 minutes/);

    assert.equal((await post(open, '/v1/auth/password/reset', { token, password: 'short' })).statusCode, 400);
    const done = await post(open, '/v1/auth/password/reset', { token, password: NEW_PASSWORD });
    assert.equal(done.statusCode, 200, done.body);
    assert.equal((await post(open, '/v1/auth/password/reset', { token, password: NEW_PASSWORD })).statusCode, 400, 'a reset link worked twice');

    const me = await open.inject({ method: 'GET', url: '/v1/auth/me', headers: { cookie: `${SESSION_COOKIE}=${cookie}` } });
    assert.equal(me.statusCode, 401, 'a session from before the reset survived it');
    assert.equal((await signIn(open, email, PASSWORD)).statusCode, 401);
    assert.equal((await signIn(open, email, NEW_PASSWORD)).statusCode, 200);

    const kinds = await withSystem(async (c) => (await c.query<{ kind: string }>(
      `SELECT kind FROM security_events WHERE org_id = $1 AND (target_email = $2 OR actor_email = $2) ORDER BY id`,
      [orgId, email])).rows.map((r) => r.kind));
    assert.ok(kinds.includes('password.reset_requested') && kinds.includes('password.reset'), kinds.join());
  });

  test('an unknown address gets the same answer and no mail; a fleet operator gets no mail', async () => {
    const nobody = fresh('nobody');
    const r = await post(open, '/v1/auth/password/forgot', { email: nobody });
    assert.equal(r.statusCode, 202);
    const known = fresh('known');
    await upsertUser(known, PASSWORD, orgId, 'member');
    const k = await post(open, '/v1/auth/password/forgot', { email: known });
    assert.deepEqual(r.json(), k.json(), 'the answer says whether the address has an account');

    const op = fresh('operator');
    await upsertUser(op, PASSWORD, orgId, 'member');
    await withSystem((c) => c.query('UPDATE users SET operator = true WHERE lower(email) = $1', [op]));
    assert.equal((await post(open, '/v1/auth/password/forgot', { email: op })).statusCode, 202);
    await settle();
    assert.equal(mailer.to(nobody).length, 0);
    assert.equal(mailer.to(op).length, 0, 'an operator account was offered a reset by mail');
  });

  test(`an address gets at most ${MAILS_PER_ADDRESS_PER_HOUR} mails an hour, and a made-up or expired token does nothing`, async () => {
    const email = fresh('limit');
    await upsertUser(email, PASSWORD, orgId, 'member');
    for (let i = 0; i < MAILS_PER_ADDRESS_PER_HOUR + 2; i++) {
      assert.equal((await post(open, '/v1/auth/password/forgot', { email })).statusCode, 202);
    }
    await settle();
    assert.equal(mailer.to(email).length, MAILS_PER_ADDRESS_PER_HOUR);

    const token = await linkIn(email, 'reset', MAILS_PER_ADDRESS_PER_HOUR);
    await withSystem((c) => c.query(`UPDATE account_tokens SET expires_at = now() - interval '1 second' WHERE lower(email) = $1`, [email]));
    assert.equal((await post(open, '/v1/auth/password/reset', { token, password: NEW_PASSWORD })).statusCode, 400, 'an expired link worked');
    assert.equal((await post(open, '/v1/auth/password/reset', { token: 'A'.repeat(43), password: NEW_PASSWORD })).statusCode, 400);
  });

  test('tokens are stored as digests and the tenant pool cannot read them', async () => {
    const email = fresh('digest');
    await upsertUser(email, PASSWORD, orgId, 'member');
    await post(open, '/v1/auth/password/forgot', { email });
    const token = await linkIn(email, 'reset');
    const stored = await withSystem(async (c) => (await c.query<{ token_hash: string }>(
      'SELECT token_hash FROM account_tokens WHERE lower(email) = $1', [email])).rows[0]!.token_hash);
    assert.notEqual(stored, token);
    await assert.rejects(withTenant(orgId, (c) => c.query('SELECT * FROM account_tokens')), /permission denied/);
  });

  test('each route has a per-IP budget of its own', async () => {
    const tight = await buildServer({ logger: false, selfServeRateLimitMax: 2, signup: 'open', mailer: new FakeMailer(), publicUrl: BASE });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 3; i++) codes.push((await post(tight, '/v1/auth/password/forgot', { email: fresh('ip') })).statusCode);
      assert.deepEqual(codes, [202, 202, 429]);
      assert.equal((await post(tight, '/v1/auth/password/reset', { token: 'A'.repeat(43), password: NEW_PASSWORD })).statusCode, 400,
        'one route spent another route\'s budget');
    } finally {
      await tight.close();
    }
  });
});

describe('sign-up, open', () => {
  test('a new person gets an org they own with the starter quota, and cannot sign in until the link comes back', async () => {
    const email = fresh('open');
    const r = await post(open, '/v1/auth/signup', { email, password: PASSWORD, orgName: 'Acme QA' });
    assert.equal(r.statusCode, 202, r.body);
    assert.equal(r.json().verified, false);

    const row = await withSystem(async (c) => (await c.query(
      `SELECT o.max_concurrent, o.ai_monthly_budget_inr::float AS budget, m.role, o.slug, u.email_verified_at
         FROM users u JOIN memberships m ON m.user_id = u.id JOIN orgs o ON o.id = m.org_id
        WHERE lower(u.email) = $1`, [email])).rows);
    assert.equal(row.length, 1);
    assert.equal(row[0].role, 'owner');
    assert.equal(row[0].max_concurrent, STARTER_MAX_CONCURRENT);
    assert.equal(row[0].budget, STARTER_AI_BUDGET_INR);
    assert.match(row[0].slug, /^acme-qa-[0-9a-f]{6}$/);
    assert.equal(row[0].email_verified_at, null);

    const early = await signIn(open, email, PASSWORD);
    assert.equal(early.statusCode, 403);
    assert.equal(early.json().error.code, 'email_unverified');
    assert.equal(early.headers['set-cookie'], undefined, 'an unconfirmed account got a session');
    assert.equal((await signIn(open, email, 'not-the-password')).statusCode, 401, 'a wrong password learnt the account is unconfirmed');

    const token = await linkIn(email, 'verify', 2); // the sign-up mail, and the one the early sign-in re-sent
    assert.equal((await post(open, '/v1/auth/verify', { token })).statusCode, 200);
    assert.equal((await post(open, '/v1/auth/verify', { token })).statusCode, 400, 'a confirmation link worked twice');
    const ok = await signIn(open, email, PASSWORD);
    assert.equal(ok.statusCode, 200, ok.body);

    const org = await withSystem(async (c) => (await c.query<{ org_id: string }>(
      'SELECT m.org_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE lower(u.email) = $1', [email])).rows[0]!.org_id);
    const kinds = await withSystem(async (c) => (await c.query<{ kind: string }>(
      'SELECT kind FROM security_events WHERE org_id = $1 ORDER BY id', [org])).rows.map((x) => x.kind));
    assert.deepEqual(kinds.filter((k) => k.startsWith('account.')), ['account.signed_up', 'account.email_verified']);
  });

  test('an address that has an account gets the same answer, its password is untouched, and its inbox hears about it', async () => {
    const email = fresh('taken');
    await upsertUser(email, PASSWORD, orgId, 'member');
    const fresher = fresh('new');
    const a = await post(open, '/v1/auth/signup', { email, password: NEW_PASSWORD, orgName: 'Squatter' });
    const b = await post(open, '/v1/auth/signup', { email: fresher, password: NEW_PASSWORD, orgName: 'Squatter' });
    assert.equal(a.statusCode, b.statusCode);
    assert.deepEqual(a.json(), b.json(), 'sign-up says whether an address has an account');
    assert.equal((await signIn(open, email, PASSWORD)).statusCode, 200, 'sign-up changed somebody else\'s password');
    await settle();
    assert.match(mailer.to(email)[0]!.subject, /tried to sign up/);
    const orgs = await withSystem(async (c) => (await c.query(
      'SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE lower(u.email) = $1', [email])).rowCount);
    assert.equal(orgs, 1, 'sign-up added an org to an existing account');
  });

  test('bad input is refused before anything is written', async () => {
    assert.equal((await post(open, '/v1/auth/signup', { email: 'not-an-address', password: PASSWORD, orgName: 'X' })).statusCode, 400);
    assert.equal((await post(open, '/v1/auth/signup', { email: fresh('pw'), password: 'short', orgName: 'X' })).statusCode, 400);
    assert.equal((await post(open, '/v1/auth/signup', { email: fresh('org'), password: PASSWORD, orgName: ' ' })).statusCode, 400);
    assert.equal((await post(open, '/v1/auth/signup', { email: 'a@b.test\r\nBcc: x@y.test', password: PASSWORD, orgName: 'X' })).statusCode, 400);
  });
});

describe('sign-up by invitation', () => {
  let operatorCookie: string;
  let operatorCsrf: string;

  before(async () => {
    const op = fresh('inviter');
    await upsertUser(op, PASSWORD, orgId, 'owner');
    await withSystem((c) => c.query('UPDATE users SET operator = true WHERE lower(email) = $1', [op]));
    const r = await signIn(invite, op, PASSWORD);
    operatorCookie = cookieValue(r.headers['set-cookie'] as string, SESSION_COOKIE)!;
    operatorCsrf = r.json().csrfToken;
  });

  const mintInvite = (app: FastifyInstance, email: string, cookie = operatorCookie, csrf = operatorCsrf) => app.inject({
    method: 'POST', url: '/v1/infra/signup-invites', payload: { email },
    headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrf },
  });

  test('an operator invites; the invitation works once, for that address only, and the account is ready at once', async () => {
    const email = fresh('invited');
    const inv = await mintInvite(invite, email);
    assert.equal(inv.statusCode, 201, inv.body);
    assert.equal(inv.json().mailed, true);
    const token = await linkIn(email, 'invite');
    assert.ok(inv.json().link.endsWith(token), 'the operator was not handed the same link');

    assert.equal((await post(invite, '/v1/auth/signup', { email, password: PASSWORD, orgName: 'Invited' })).statusCode, 400, 'no invitation, and in');
    const wrong = await post(invite, '/v1/auth/signup', { email: fresh('other'), password: PASSWORD, orgName: 'Invited', invite: token });
    assert.equal(wrong.statusCode, 400, 'an invitation worked for another address');
    const ok = await post(invite, '/v1/auth/signup', { email, password: PASSWORD, orgName: 'Invited', invite: token });
    assert.equal(ok.statusCode, 201, `the wrong address burnt the invitation: ${ok.body}`);
    assert.equal((await post(invite, '/v1/auth/signup', { email, password: PASSWORD, orgName: 'Again', invite: token })).statusCode, 400);
    assert.equal((await signIn(invite, email, PASSWORD)).statusCode, 200);
  });

  test('only a fleet operator can invite', async () => {
    const member = fresh('notop');
    await upsertUser(member, PASSWORD, orgId, 'owner');
    const r = await signIn(invite, member, PASSWORD);
    const res = await mintInvite(invite, fresh('x'), cookieValue(r.headers['set-cookie'] as string, SESSION_COOKIE)!, r.json().csrfToken);
    assert.equal(res.statusCode, 403);
  });
});

describe('accounts that already existed', () => {
  test('a person an admin added is confirmed and signs in as before', async () => {
    const email = fresh('legacy');
    await upsertUser(email, PASSWORD, orgId, 'member');
    assert.equal((await signIn(off, email, PASSWORD)).statusCode, 200);
  });
});
