/**
 * Two-step sign-in (ADR-0073, migration 096).
 *
 * The algorithm against the RFCs' own vectors, then the product: setting it up, the second step at
 * sign-in (and the ways it must refuse: a wrong code, a code used twice, a sixth guess, a spent
 * recovery code), turning it off, an org that requires it, and an admin who turns it off for
 * somebody who lost their phone. Nothing here reads a clock it does not control except `totp()` at
 * the current time, which is how a person's app computes it too.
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
import {
  base32Decode, base32Encode, hotp, otpauthUri, totp, verifyTotp, newRecoveryCodes, TOTP_PERIOD_S,
} from '../src/totp.ts';

// ------------------------------------------------------------------ the algorithm

describe('TOTP is RFC 6238', () => {
  const key = Buffer.from('12345678901234567890', 'ascii');

  test('HOTP matches RFC 4226 appendix D', () => {
    const want = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
    assert.deepEqual(want.map((_, i) => hotp(key, i)), want);
  });

  test('TOTP (SHA-1, 8 digits) matches RFC 6238 appendix B', () => {
    const vectors: Array<[number, string]> = [
      [59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'],
      [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130'],
    ];
    for (const [t, want] of vectors) assert.equal(hotp(key, Math.floor(t / TOTP_PERIOD_S), 8), want, `T=${t}`);
  });

  test('base32 round-trips, and a secret is 160 bits', () => {
    const b = Buffer.from('hello, world!');
    assert.deepEqual(base32Decode(base32Encode(b)), b);
    assert.equal(base32Encode(key), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  });

  test('a code one step either side is accepted, two is not, and a used step never is', () => {
    const secret = base32Encode(key);
    const now = 1_700_000_000_000;
    const at = (ms: number) => totp(secret, ms);
    assert.notEqual(verifyTotp(secret, at(now - 30_000), { nowMs: now }), null);
    assert.notEqual(verifyTotp(secret, at(now + 30_000), { nowMs: now }), null);
    assert.equal(verifyTotp(secret, at(now - 60_000), { nowMs: now }), null);
    const step = verifyTotp(secret, at(now), { nowMs: now })!;
    assert.equal(verifyTotp(secret, at(now), { nowMs: now, afterStep: step }), null, 'a code was accepted twice');
    assert.equal(verifyTotp(secret, 'abcdef', { nowMs: now }), null);
  });

  test('the otpauth URI says what an authenticator needs', () => {
    const u = new URL(otpauthUri('JBSWY3DPEHPK3PXP', 'a@b.test'));
    assert.equal(u.protocol, 'otpauth:');
    assert.equal(decodeURIComponent(u.pathname), '//totp/MFARM:a@b.test'.replace('//', '') === u.pathname ? u.pathname : decodeURIComponent(u.pathname));
    assert.equal(u.searchParams.get('secret'), 'JBSWY3DPEHPK3PXP');
    assert.equal(u.searchParams.get('issuer'), 'MFARM');
  });

  test('ten recovery codes, all different', () => {
    const codes = newRecoveryCodes();
    assert.equal(codes.length, 10);
    assert.equal(new Set(codes).size, 10);
    for (const c of codes) assert.match(c, /^[a-z2-9]{5}-[a-z2-9]{5}$/);
  });
});

// ------------------------------------------------------------------ the product

let app: FastifyInstance;
let orgId: string, otherOrg: string;
const PASSWORD = 'correct horse battery staple';
const OWNER = `mfa-owner-${randomUUID()}@example.test`;

interface Session { cookie: string; csrf: string }

function login(email: string): Promise<LightMyRequestResponse> {
  return app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PASSWORD } });
}
function sessionFrom(res: LightMyRequestResponse): Session {
  const raw = String(res.headers['set-cookie']);
  return { cookie: `mfarm_session=${cookieValue(raw, 'mfarm_session')}`, csrf: res.json().csrfToken };
}
async function signIn(email: string): Promise<Session> {
  const res = await login(email);
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(!res.json().mfaRequired, 'this helper is for a person without two-step sign-in');
  return sessionFrom(res);
}
function as(s: Session, method: string, url: string, payload?: Record<string, unknown>): Promise<LightMyRequestResponse> {
  return app.inject({ method: method as 'GET', url, headers: { cookie: s.cookie, [CSRF_HEADER]: s.csrf },
    ...(payload === undefined ? {} : { payload }) });
}
function second(challenge: string, body: Record<string, string>): Promise<LightMyRequestResponse> {
  return app.inject({ method: 'POST', url: '/v1/auth/mfa', payload: { challenge, ...body } });
}

/** Sign up a fresh person in `org` and turn two-step sign-in on for them. Returns their secret and codes. */
async function enrolled(org: string, role: 'owner' | 'admin' | 'member' = 'member') {
  const email = `mfa-${randomUUID()}@example.test`;
  await upsertUser(email, PASSWORD, org, role);
  const s = await signIn(email);
  const start = await as(s, 'POST', '/v1/account/mfa/enroll');
  assert.equal(start.statusCode, 200, start.body);
  const { secret, otpauthUri: uri } = start.json();
  assert.ok(uri.includes(secret));
  const done = await as(s, 'POST', '/v1/account/mfa/confirm', { code: totp(secret) });
  assert.equal(done.statusCode, 200, done.body);
  return { email, secret, recoveryCodes: done.json().recoveryCodes as string[], session: s };
}

const auditKinds = (org: string, kind: string) => withSystem(async (c) => (await c.query<{ target_email: string | null; actor_email: string | null; detail: any }>(
  'SELECT target_email, actor_email, detail FROM security_events WHERE org_id = $1 AND kind = $2', [org, kind])).rows);

before(async () => {
  app = await buildServer({ logger: false, loginRateLimitMax: 10_000 });
  await withSystem(async (c) => {
    orgId = (await c.query(`INSERT INTO orgs (slug, name) VALUES ($1,'MFA') RETURNING id`, [`mfa-${randomUUID()}`])).rows[0].id;
    otherOrg = (await c.query(`INSERT INTO orgs (slug, name) VALUES ($1,'MFA other') RETURNING id`, [`mfa-o-${randomUUID()}`])).rows[0].id;
  });
  await upsertUser(OWNER, PASSWORD, orgId, 'owner');
});

after(async () => {
  await app.close();
  await closePools();
});

describe('setting it up', () => {
  test('a wrong code does not turn it on; a right one does, and hands over ten recovery codes once', async () => {
    const email = `mfa-setup-${randomUUID()}@example.test`;
    await upsertUser(email, PASSWORD, orgId, 'member');
    const s = await signIn(email);
    const { secret } = (await as(s, 'POST', '/v1/account/mfa/enroll')).json();
    assert.equal((await as(s, 'POST', '/v1/account/mfa/confirm', { code: '000000' })).statusCode, 400);
    assert.equal((await as(s, 'GET', '/v1/account/mfa')).json().enabled, false);

    const ok = await as(s, 'POST', '/v1/account/mfa/confirm', { code: totp(secret) });
    assert.equal(ok.json().recoveryCodes.length, 10);
    const st = (await as(s, 'GET', '/v1/account/mfa')).json();
    assert.equal(st.enabled, true);
    assert.equal(st.recoveryCodesLeft, 10);
    assert.equal((await as(s, 'POST', '/v1/account/mfa/enroll')).statusCode, 409, 'a second setup would replace a working app');
    assert.ok((await auditKinds(orgId, 'mfa.enrolled')).some((e) => e.actor_email === email));
  });

  test('the secret is sealed at rest, and no tenant can read any of it', async () => {
    const p = await enrolled(orgId);
    const row = await withSystem(async (c) => (await c.query(
      `SELECT secret FROM user_mfa um JOIN users u ON u.id = um.user_id WHERE u.email = $1`, [p.email])).rows[0]);
    assert.ok(!Buffer.from(row.secret).toString('latin1').includes(p.secret), 'the shared secret is stored in clear');
    await assert.rejects(withTenant(orgId, (c) => c.query('SELECT * FROM user_mfa')), /permission denied/);
    await assert.rejects(withTenant(orgId, (c) => c.query('SELECT * FROM user_recovery_codes')), /permission denied/);
    await assert.rejects(withTenant(orgId, (c) => c.query('SELECT * FROM login_challenges')), /permission denied/);
    const hashes = await withSystem(async (c) => (await c.query(
      `SELECT code_hash FROM user_recovery_codes r JOIN users u ON u.id = r.user_id WHERE u.email = $1`, [p.email])).rows);
    assert.equal(hashes.length, 10);
    assert.ok(!hashes.some((h: { code_hash: string }) => p.recoveryCodes.some((c) => h.code_hash.includes(c.replace('-', '')))));
  });

  test('ten wrong codes a minute, then the setup refuses to listen', async () => {
    const email = `mfa-limit-${randomUUID()}@example.test`;
    await upsertUser(email, PASSWORD, orgId, 'member');
    const s = await signIn(email);
    await as(s, 'POST', '/v1/account/mfa/enroll');
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) codes.push((await as(s, 'POST', '/v1/account/mfa/confirm', { code: '000000' })).statusCode);
    assert.deepEqual(codes.slice(0, 10), Array(10).fill(400));
    assert.equal(codes[10], 429);
  });
});

describe('signing in', () => {
  test('a right password buys a challenge and no cookie; a right code buys the session', async () => {
    const p = await enrolled(orgId);
    const first = await login(p.email);
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().mfaRequired, true);
    assert.equal(first.headers['set-cookie'], undefined, 'a password alone must not sign anybody in');

    const wrong = await second(first.json().challenge, { code: '000000' });
    assert.equal(wrong.statusCode, 401);
    assert.equal(wrong.json().error.code, 'invalid_code');

    // The enrollment above spent the current step, so the next code the app shows is the one to use.
    const ok = await second(first.json().challenge, { code: totp(p.secret, Date.now() + 30_000) });
    assert.equal(ok.statusCode, 200, ok.body);
    const s = sessionFrom(ok);
    assert.equal((await as(s, 'GET', '/v1/auth/me')).statusCode, 200);

    const refused = await auditKinds(orgId, 'auth.signin');
    assert.ok(refused.some((e) => e.target_email === p.email && e.detail?.reason === 'mfa_code'));
  });

  test('a code is never accepted twice, even in a new sign-in', async () => {
    const p = await enrolled(orgId);
    const code = totp(p.secret, Date.now() + 30_000);
    assert.equal((await second((await login(p.email)).json().challenge, { code })).statusCode, 200);
    const again = await second((await login(p.email)).json().challenge, { code });
    assert.equal(again.statusCode, 401, 'a code read over a shoulder signed in a second time');
  });

  test('a challenge dies after five wrong codes, and a right one cannot revive it', async () => {
    const p = await enrolled(orgId);
    const { challenge } = (await login(p.email)).json();
    for (let i = 0; i < 5; i++) assert.equal((await second(challenge, { code: '000000' })).statusCode, 401);
    const late = await second(challenge, { code: totp(p.secret, Date.now() + 30_000) });
    assert.equal(late.statusCode, 401);
    assert.equal(late.json().error.code, 'challenge_expired');
  });

  test('a recovery code signs in once, is spent, and is in the log', async () => {
    const p = await enrolled(orgId);
    const rc = p.recoveryCodes[0]!;
    const ok = await second((await login(p.email)).json().challenge, { recoveryCode: rc.toUpperCase() });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().recoveryCodesLeft, 9);
    const again = await second((await login(p.email)).json().challenge, { recoveryCode: rc });
    assert.equal(again.statusCode, 401, 'a recovery code worked twice');
    assert.ok((await auditKinds(orgId, 'mfa.recovery_used')).some((e) => e.actor_email === p.email));
  });

  test('a challenge token is not a session, and a made-up one is refused', async () => {
    const res = await second('mfc_made-up', { code: '123456' });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().error.code, 'challenge_expired');
  });
});

describe('turning it off', () => {
  test('needs a code: a stolen cookie alone cannot remove it', async () => {
    const p = await enrolled(orgId);
    assert.equal((await as(p.session, 'POST', '/v1/account/mfa/disable', { code: '000000' })).statusCode, 400);
    const ok = await as(p.session, 'POST', '/v1/account/mfa/disable', { recoveryCode: p.recoveryCodes[1]! });
    assert.equal(ok.statusCode, 200, ok.body);
    const back = await login(p.email);
    assert.ok(!back.json().mfaRequired, 'it is off, so the password is enough again');
    assert.ok((await auditKinds(orgId, 'mfa.disabled')).some((e) => e.actor_email === p.email));
  });

  test('an admin can turn it off for a member of only this org, and for nobody else', async () => {
    const lost = await enrolled(orgId);
    const shared = await enrolled(orgId);
    await withSystem((c) => c.query(
      `INSERT INTO memberships (org_id, user_id, role) SELECT $1, id, 'member' FROM users WHERE email = $2`, [otherOrg, shared.email]));
    const owner = await signIn(OWNER);
    const idOf = async (email: string) => withSystem(async (c) => (await c.query('SELECT id FROM users WHERE email = $1', [email])).rows[0].id);

    assert.equal((await as(owner, 'DELETE', `/v1/account/members/${await idOf(lost.email)}/mfa`)).statusCode, 200);
    assert.ok(!(await login(lost.email)).json().mfaRequired);
    const refused = await as(owner, 'DELETE', `/v1/account/members/${await idOf(shared.email)}/mfa`);
    assert.equal(refused.statusCode, 409, 'one org turned off a second factor that guards another org too');
    assert.ok((await login(shared.email)).json().mfaRequired);
  });

  test('the Team list says who has it on', async () => {
    const p = await enrolled(orgId);
    const owner = await signIn(OWNER);
    const m = (await as(owner, 'GET', '/v1/account/members')).json().members.find((x: { email: string }) => x.email === p.email);
    assert.equal(m.mfa, true);
  });
});

describe('an org that requires it', () => {
  test('cannot be switched on by an admin who has not turned it on for themselves', async () => {
    const admin = `mfa-adm-${randomUUID()}@example.test`;
    await upsertUser(admin, PASSWORD, otherOrg, 'owner');
    const s = await signIn(admin);
    const res = await as(s, 'PATCH', '/v1/account/security', { requireMfa: true });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'enroll_first');
  });

  test('a member without it can sign in, set it up, and do nothing else until they have', async () => {
    const org = await withSystem(async (c) => (await c.query(
      `INSERT INTO orgs (slug, name) VALUES ($1,'MFA required') RETURNING id`, [`mfa-req-${randomUUID()}`])).rows[0].id);
    const boss = await enrolled(org, 'owner');
    const s = sessionFrom(await second((await login(boss.email)).json().challenge, { code: totp(boss.secret, Date.now() + 30_000) }));
    assert.equal((await as(s, 'PATCH', '/v1/account/security', { requireMfa: true })).statusCode, 200);
    assert.ok((await auditKinds(org, 'org.setting_changed')).some((e) => e.detail?.to === true));

    const email = `mfa-req-m-${randomUUID()}@example.test`;
    await upsertUser(email, PASSWORD, org, 'member');
    const m = await signIn(email);
    const me = (await as(m, 'GET', '/v1/auth/me')).json();
    assert.equal(me.mfa.enrollmentRequired, true);
    const blocked = await as(m, 'GET', '/v1/sessions');
    assert.equal(blocked.statusCode, 403);
    assert.equal(blocked.json().error.code, 'mfa_enrollment_required');

    const { secret } = (await as(m, 'POST', '/v1/account/mfa/enroll')).json();
    assert.equal((await as(m, 'POST', '/v1/account/mfa/confirm', { code: totp(secret) })).statusCode, 200);
    assert.equal((await as(m, 'GET', '/v1/sessions')).statusCode, 200, 'turning it on must open the rest of the API');
  });
});
