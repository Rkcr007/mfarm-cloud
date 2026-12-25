/**
 * HTTP layer and auth.
 *
 * Focus is the boundary: who can call what, what leaks in an error, and whether a retry costs the
 * customer twice. Uses fastify.inject() so no port is bound.
 */
process.env.RATE_LIMIT_MAX = '10000';          // the limiter has its own test below
process.env.WORKER_REGISTRATION_TOKEN = 'test-registration-secret';

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword } from '../src/users.ts';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildServer, rateLimitKey } from '../src/http/server.ts';
import { withSystem, closePools } from '../src/db.ts';
import { createApiKey, generateApiKey } from '../src/auth.ts';
import { verifySessionToken } from '../src/tokens.ts';

let app: FastifyInstance;
let orgA: string, orgB: string, hostId: string;
let keyA: string, keyB: string, workerToken: string;
const REGION = 'http-test';

const auth = (k: string) => ({ authorization: `Bearer ${k}` });

async function seedDevices(n: number) {
  return withSystem(async (c) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const { rows } = await c.query(
        `INSERT INTO devices (host_id, region, platform, tier, model, os_version, state, capabilities, local_id)
         VALUES ($1,$2,'android','cuttlefish','cf_x86_64','15','READY',
                 '["screen-stream","input-datachannel","snapshot-reset"]'::jsonb, $3)
         RETURNING id`,
        [hostId, REGION, `seed-${randomUUID()}`],
      );
      ids.push(rows[0].id);
    }
    return ids;
  });
}

const clearDevices = () => withSystem(async (c) => {
  await c.query('DELETE FROM idempotency_keys');
  await c.query('DELETE FROM metering_events');
  await c.query('DELETE FROM sessions');
  await c.query('DELETE FROM devices WHERE host_id = $1', [hostId]);
});

before(async () => {
  await withSystem(async (c) => {
    await c.query(`INSERT INTO regions (code,name) VALUES ($1,'HTTP Test')
                   ON CONFLICT (code) DO NOTHING`, [REGION]);
    orgA = (await c.query(`INSERT INTO orgs (slug,name,max_concurrent)
                           VALUES ('http-a','A',50) RETURNING id`)).rows[0].id;
    orgB = (await c.query(`INSERT INTO orgs (slug,name,max_concurrent)
                           VALUES ('http-b','B',50) RETURNING id`)).rows[0].id;
    hostId = (await c.query(
      `INSERT INTO hosts (region,hostname,state,protocol_version,cores,memory_mb,endpoint,last_heartbeat_at)
       VALUES ($1,'http-test-host','UP',1,64,262144,'wss://worker-1.example:8443', now()) RETURNING id`,
      [REGION])).rows[0].id;
  });
  keyA = (await createApiKey(orgA, 'test fixture — http', { scope: 'full' })).plaintext;
  keyB = (await createApiKey(orgB, 'test fixture — http', { scope: 'full' })).plaintext;
  app = await buildServer({ logger: false });
});

after(async () => {
  await app.close();
  await withSystem(async (c) => {
    await c.query('DELETE FROM idempotency_keys');
    await c.query('DELETE FROM metering_events');
    await c.query('DELETE FROM sessions');
    await c.query('DELETE FROM devices WHERE host_id IN (SELECT id FROM hosts WHERE region = $1)', [REGION]);
    await c.query('DELETE FROM api_keys WHERE org_id = ANY($1)', [[orgA, orgB]]);
    await c.query('DELETE FROM hosts WHERE region = $1', [REGION]);
    await c.query('DELETE FROM orgs WHERE id = ANY($1)', [[orgA, orgB]]);
    await c.query('DELETE FROM regions WHERE code = $1', [REGION]);
  });
  await closePools();
});

describe('auth boundary', () => {
  test('health needs no credentials', async () => {
    const r = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(r.statusCode, 200);
  });

  test('a protected route without credentials is 401', async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/devices' });
    assert.equal(r.statusCode, 401);
    assert.equal(r.json().error.code, 'unauthorized');
  });

  test('a well-formed but unknown key is 401', async () => {
    const r = await app.inject({
      method: 'GET', url: '/v1/devices', headers: auth(generateApiKey().plaintext),
    });
    assert.equal(r.statusCode, 401);
  });

  test('a key that shares a prefix but not the secret is rejected', async () => {
    // Guards the lookup-by-prefix design: the prefix is an index, never the credential.
    const forged = keyA.slice(0, 12) + 'x'.repeat(keyA.length - 12);
    const r = await app.inject({ method: 'GET', url: '/v1/devices', headers: auth(forged) });
    assert.equal(r.statusCode, 401);
  });

  test('a revoked key stops working', async () => {
    const temp = await createApiKey(orgA, 'test fixture — http', { scope: 'full' });
    assert.equal((await app.inject({ method: 'GET', url: '/v1/devices', headers: auth(temp.plaintext) })).statusCode, 200);
    await withSystem((c) => c.query('UPDATE api_keys SET revoked_at = now() WHERE prefix = $1', [temp.prefix]));
    assert.equal((await app.inject({ method: 'GET', url: '/v1/devices', headers: auth(temp.plaintext) })).statusCode, 401);
  });

  test('error bodies never echo the credential', async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/devices', headers: auth(keyA + 'tampered') });
    assert.equal(r.statusCode, 401);
    assert.ok(!r.body.includes(keyA.slice(4)), 'response must not contain any part of the secret');
  });
});

describe('principal separation', () => {
  before(async () => {
    const r = await app.inject({
      method: 'POST', url: '/v1/workers/register',
      headers: { 'x-worker-registration-token': 'test-registration-secret' },
      payload: {
        protocolVersion: 1, hostname: 'http-test-host', region: REGION,
        endpoint: 'wss://worker-1.example:8443', cores: 64, memoryMb: 262144,
        capabilities: ['screen-stream', 'input-datachannel', 'snapshot-reset'],
        devices: [],
      },
    });
    workerToken = r.json().workerToken;
  });

  test('a worker token cannot read tenant data', async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/devices', headers: auth(workerToken) });
    assert.equal(r.statusCode, 403);
    assert.equal(r.json().error.code, 'forbidden');
  });

  test('a tenant key cannot post worker events', async () => {
    const r = await app.inject({
      method: 'POST', url: '/v1/workers/events', headers: auth(keyA), payload: {},
    });
    assert.equal(r.statusCode, 403);
  });

  test('registration requires the bootstrap token', async () => {
    const r = await app.inject({
      method: 'POST', url: '/v1/workers/register',
      headers: { 'x-worker-registration-token': 'wrong' },
      payload: { protocolVersion: 1, hostname: 'x', region: REGION, cores: 1, memoryMb: 1, capabilities: [], devices: [] },
    });
    assert.equal(r.statusCode, 401);
  });

  test('a device lacking snapshot-reset registers but is not READY', async () => {
    const localId = `nores-${randomUUID()}`;
    const reReg = await app.inject({
      method: 'POST', url: '/v1/workers/register',
      headers: { 'x-worker-registration-token': 'test-registration-secret' },
      payload: {
        protocolVersion: 1, hostname: 'http-test-host', region: REGION,
        endpoint: 'wss://worker-1.example:8443', cores: 64, memoryMb: 262144,
        capabilities: ['screen-stream', 'input-datachannel', 'snapshot-reset'],
        devices: [{ localId, platform: 'android', tier: 'cuttlefish', model: 'cf', osVersion: '15',
                    capabilities: ['screen-stream', 'input-datachannel'] }],
      },
    });
    // Registration is the credential-issuing operation, so re-registering rotates the token.
    // Track the newest one, exactly as a real worker would persist it.
    workerToken = reReg.json().workerToken;

    const state = await withSystem(async (c) =>
      (await c.query('SELECT state FROM devices WHERE local_id = $1', [localId])).rows[0].state);
    assert.equal(state, 'OFFLINE', 'must not be allocatable — it would leak the previous tenant');
    await withSystem((c) => c.query('DELETE FROM devices WHERE local_id = $1', [localId]));
  });

  test('a device that gains the missing capability is promoted out of OFFLINE', async () => {
    // Registration deliberately leaves most states alone, which used to mean OFFLINE was a trap: a
    // device that registered unschedulable stayed that way forever. Observed on the lab VM — cf-2's
    // first snapshot failed, the next run took one, and the control plane still said OFFLINE.
    const localId = `promote-${randomUUID()}`;
    const register = (capabilities: string[]) => app.inject({
      method: 'POST', url: '/v1/workers/register',
      headers: { 'x-worker-registration-token': 'test-registration-secret' },
      payload: {
        protocolVersion: 1, hostname: 'http-test-host', region: REGION,
        endpoint: 'wss://worker-1.example:8443', cores: 64, memoryMb: 262144,
        capabilities: ['screen-stream', 'input-datachannel', 'snapshot-reset'],
        devices: [{ localId, platform: 'android', tier: 'cuttlefish', model: 'cf', osVersion: '15', capabilities }],
      },
    });
    const stateOf = async () => (await withSystem(async (c) =>
      (await c.query('SELECT state FROM devices WHERE local_id = $1', [localId])).rows[0]))?.state;

    await register(['screen-stream', 'input-datachannel']);
    assert.equal(await stateOf(), 'OFFLINE');

    const promoted = await register(['screen-stream', 'input-datachannel', 'snapshot-reset']);
    workerToken = promoted.json().workerToken;
    assert.equal(await stateOf(), 'READY', 'a device that can now be reset must rejoin the pool');

    // And symmetrically: losing it takes the device back out, exactly as withdrawing an automation
    // endpoint does. A device that cannot be wiped must not keep taking tenants.
    const demoted = await register(['screen-stream', 'input-datachannel']);
    workerToken = demoted.json().workerToken;
    assert.equal(await stateOf(), 'OFFLINE');

    await withSystem((c) => c.query('DELETE FROM devices WHERE local_id = $1', [localId]));
  });

  test('registration does not disturb a device that is mid-session', async () => {
    const localId = `insession-${randomUUID()}`;
    const reg = await app.inject({
      method: 'POST', url: '/v1/workers/register',
      headers: { 'x-worker-registration-token': 'test-registration-secret' },
      payload: {
        protocolVersion: 1, hostname: 'http-test-host', region: REGION,
        endpoint: 'wss://worker-1.example:8443', cores: 64, memoryMb: 262144,
        capabilities: ['screen-stream', 'input-datachannel', 'snapshot-reset'],
        devices: [{ localId, platform: 'android', tier: 'cuttlefish', model: 'cf', osVersion: '15',
                    capabilities: ['screen-stream', 'input-datachannel', 'snapshot-reset'] }],
      },
    });
    workerToken = reg.json().workerToken;
    await withSystem((c) => c.query(`UPDATE devices SET state = 'SESSION_ACTIVE' WHERE local_id = $1`, [localId]));

    // An agent restart must not yank a device out from under a running session, nor hand back one
    // still being cleaned. Only READY <-> OFFLINE is registration's to decide.
    const again = await app.inject({
      method: 'POST', url: '/v1/workers/register',
      headers: { 'x-worker-registration-token': 'test-registration-secret' },
      payload: {
        protocolVersion: 1, hostname: 'http-test-host', region: REGION,
        endpoint: 'wss://worker-1.example:8443', cores: 64, memoryMb: 262144,
        capabilities: ['screen-stream', 'input-datachannel', 'snapshot-reset'],
        devices: [{ localId, platform: 'android', tier: 'cuttlefish', model: 'cf', osVersion: '15',
                    capabilities: ['screen-stream', 'input-datachannel', 'snapshot-reset'] }],
      },
    });
    workerToken = again.json().workerToken;
    const state = await withSystem(async (c) =>
      (await c.query('SELECT state FROM devices WHERE local_id = $1', [localId])).rows[0].state);
    assert.equal(state, 'SESSION_ACTIVE');
    await withSystem((c) => c.query('DELETE FROM devices WHERE local_id = $1', [localId]));
  });
});

/**
 * WHAT THE FLEET'S CAPACITY VIEW NEEDS, and it is two fields the list did not return.
 *
 * "In use" tells somebody to go away. "In use by priya, twelve minutes left" tells them whether to
 * wait, and that is the whole question the fleet page exists to answer. Without `expiresAt` there is
 * no lease to count down and without `holder` the column is an em-dash.
 */
describe('the sessions list carries the holder and the lease', () => {
  test('an allocated session reports when it expires', async () => {
    await clearDevices();
    await seedDevices(1);
    const created = await app.inject({
      method: 'POST', url: '/v1/sessions', headers: auth(keyA),
      payload: { region: REGION, platform: 'android', ttlMinutes: 30 },
    });
    assert.equal(created.statusCode, 201);

    const list = await app.inject({ method: 'GET', url: '/v1/sessions', headers: auth(keyA) });
    assert.equal(list.statusCode, 200);
    const row = list.json().sessions.find((x: { id: string }) => x.id === created.json().session.id);

    assert.ok(row, 'the session it just created is not in the list');
    assert.ok(row.expiresAt, 'no expiresAt — the fleet cannot show a lease remaining');
    assert.ok(
      new Date(row.expiresAt).getTime() > Date.now(),
      `expiresAt is in the past: ${row.expiresAt}`,
    );
  });

  /**
   * `holder` is NULL for an API key, which is the ordinary case rather than an edge one — every CI
   * run opens its sessions that way. The column has to be honest about that instead of inventing a
   * name, because "nobody" and "somebody we did not record" are different answers.
   */
  test('a session opened by an API key has no holder, and says so', async () => {
    await clearDevices();
    await seedDevices(1);
    const created = await app.inject({
      method: 'POST', url: '/v1/sessions', headers: auth(keyA),
      payload: { region: REGION, platform: 'android' },
    });

    const list = await app.inject({ method: 'GET', url: '/v1/sessions', headers: auth(keyA) });
    const row = list.json().sessions.find((x: { id: string }) => x.id === created.json().session.id);
    assert.equal(row.holder, null, 'an API key is not a person and must not be given a name');
    assert.equal(row.holderId, null, 'nor an id the console could read as somebody\'s (#355)');
  });

  /**
   * #354: AND A PERSON IS GIVEN THEIRS. The test above was the only holder test, and it opened its
   * session with a key, so `holder: null` passed for the right reason while the route passed
   * `userId: null` for EVERY caller. On the farm the Fleet called a device the admin had just
   * started "A session is holding it". Signed in for real, the way the console opens a session.
   */
  test('a session a signed-in person opens names them as its holder', async () => {
    await clearDevices();
    await seedDevices(1);
    const email = `holder-${randomUUID()}@example.test`;
    const password = 'a-long-enough-password';
    await withSystem(async (c) => {
      const u = (await c.query('INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id',
        [email, await hashPassword(password)])).rows[0].id;
      await c.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'admin')`, [orgA, u]);
    });
    const login = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password } });
    assert.equal(login.statusCode, 200, login.body);
    const cookie = String(login.headers['set-cookie']).split(';')[0];

    const created = await app.inject({
      method: 'POST', url: '/v1/sessions', headers: { cookie, 'x-mfarm-csrf': login.json().csrfToken },
      payload: { region: REGION, platform: 'android' },
    });
    assert.equal(created.statusCode, 201, created.body);

    const list = await app.inject({ method: 'GET', url: '/v1/sessions', headers: auth(keyA) });
    const row = list.json().sessions.find((x: { id: string }) => x.id === created.json().session.id);
    assert.equal(row.holder, email, 'the person who opened it is not named, so the Fleet cannot say who has it');
    // #355: the console's "Your sessions" compares this with `/auth/me`'s user id.
    assert.equal(row.holderId, login.json().user.id);
  });

  /**
   * AND THE HOLDER STAYS INSIDE THE ORG. The join reaches `users`, which is a table another tenant
   * also has rows in — so this asserts the thing that would be a genuine disclosure if row-level
   * security ever stopped covering the sessions list.
   */
  test('another org cannot see this org sessions at all', async () => {
    await clearDevices();
    await seedDevices(1);
    await app.inject({
      method: 'POST', url: '/v1/sessions', headers: auth(keyA),
      payload: { region: REGION, platform: 'android' },
    });

    const other = await app.inject({ method: 'GET', url: '/v1/sessions', headers: auth(keyB) });
    assert.equal(other.statusCode, 200);
    assert.deepEqual(other.json().sessions, [], 'org B can see org A sessions');
  });

  /**
   * ADR-0072: releasing a session SOMEBODY ELSE opened is an audit event; releasing your own is not.
   * A person opens it in the console, and the org's CI key releases it.
   */
  test("a key releasing a person's session is in the audit log; the person releasing their own is not", async () => {
    const open = async () => {
      await clearDevices();
      await seedDevices(1);
      const email = `released-${randomUUID()}@example.test`;
      const password = 'a-long-enough-password';
      await withSystem(async (c) => {
        const u = (await c.query('INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id',
          [email, await hashPassword(password)])).rows[0].id;
        await c.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgA, u]);
      });
      const login = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password } });
      const headers = { cookie: String(login.headers['set-cookie']).split(';')[0], 'x-mfarm-csrf': login.json().csrfToken };
      const created = await app.inject({ method: 'POST', url: '/v1/sessions', headers, payload: { region: REGION, platform: 'android' } });
      assert.equal(created.statusCode, 201, created.body);
      return { id: created.json().session.id as string, email, headers };
    };
    const logged = (sid: string) => withSystem(async (c) => (await c.query(
      `SELECT actor_key, target_email FROM security_events WHERE kind = 'session.released_other' AND target = $1`, [sid])).rows);

    const theirs = await open();
    assert.equal((await app.inject({ method: 'DELETE', url: `/v1/sessions/${theirs.id}`, headers: auth(keyA) })).statusCode, 204);
    const rows = await logged(theirs.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].target_email, theirs.email);
    assert.equal(rows[0].actor_key, keyA.slice(0, 12));

    const own = await open();
    assert.equal((await app.inject({ method: 'DELETE', url: `/v1/sessions/${own.id}`, headers: own.headers })).statusCode, 204);
    assert.equal((await logged(own.id)).length, 0, 'ending your own session is not an audit event');
  });
});

describe('session creation', () => {
  test('allocates and returns a verifiable data-plane token', async () => {
    await clearDevices();
    await seedDevices(1);
    const r = await app.inject({
      method: 'POST', url: '/v1/sessions', headers: auth(keyA),
      payload: { region: REGION, platform: 'android' },
    });
    assert.equal(r.statusCode, 201);
    const body = r.json();
    assert.equal(body.session.state, 'ALLOCATING');
    assert.equal(body.dataPlane.endpoint, 'wss://worker-1.example:8443');

    const v = verifySessionToken(body.dataPlane.token, app.signingKey.publicKeyPem, hostId);
    assert.equal(v.ok, true, 'worker must be able to verify offline');
    assert.equal(v.ok && v.claims.sid, body.session.id);
    assert.equal(v.ok && v.claims.fence, body.session.fence);
  });

  /**
   * The verifier is the last thing that may throw on hostile input, because throwing is how it
   * stops being a verifier. Every caller hands it a value a stranger chose — the `token: string`
   * in its signature is a compile-time promise about a runtime value out of JSON.parse — and one
   * caller ran inside an async handler on an endpoint that takes no credential, where a throw
   * became an unhandledRejection and took a whole device host down with it.
   */
  for (const [name, bad] of [
    ['undefined', undefined],
    ['null', null],
    ['a number', 12345],
    ['an object', { sig: 'x' }],
    ['an array', ['v1', 'a', 'b']],
  ] as const) {
    test(`${name} is malformed, not an exception`, () => {
      const v = verifySessionToken(bad as unknown as string, app.signingKey.publicKeyPem);
      assert.equal(v.ok, false);
      assert.equal(v.ok === false && v.reason, 'malformed');
    });
  }

  test('a token minted for one host is rejected by another', async () => {
    await clearDevices();
    await seedDevices(1);
    const r = await app.inject({
      method: 'POST', url: '/v1/sessions', headers: auth(keyA),
      payload: { region: REGION, platform: 'android' },
    });
    const v = verifySessionToken(r.json().dataPlane.token, app.signingKey.publicKeyPem, randomUUID());
    assert.equal(v.ok, false);
    assert.equal(v.ok === false && v.reason, 'wrong_audience');
  });

  test('an expired token is rejected', async () => {
    await clearDevices();
    await seedDevices(1);
    const r = await app.inject({
      method: 'POST', url: '/v1/sessions', headers: auth(keyA),
      payload: { region: REGION, platform: 'android' },
    });
    const future = Math.floor(Date.now() / 1000) + 99999;
    const v = verifySessionToken(r.json().dataPlane.token, app.signingKey.publicKeyPem, hostId, future);
    assert.equal(v.ok === false && v.reason, 'expired');
  });

  test('no free device queues with 202 rather than failing', async () => {
    await clearDevices();
    await seedDevices(1);
    await app.inject({ method: 'POST', url: '/v1/sessions', headers: auth(keyA),
                       payload: { region: REGION, platform: 'android' } });
    const second = await app.inject({ method: 'POST', url: '/v1/sessions', headers: auth(keyB),
                                      payload: { region: REGION, platform: 'android' } });
    assert.equal(second.statusCode, 202);
    assert.equal(second.json().session.state, 'QUEUED');
  });

  test('invalid platform is a 400 with a usable message', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/sessions', headers: auth(keyA),
                                 payload: { region: REGION, platform: 'windows-phone' } });
    assert.equal(r.statusCode, 400);
    assert.equal(r.json().error.code, 'bad_request');
  });

  test('unknown body fields are rejected, not silently ignored', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/sessions', headers: auth(keyA),
                                 payload: { region: REGION, platform: 'android', ttlMinutes: 5, typo: true } });
    assert.equal(r.statusCode, 400);
  });
});

describe('idempotency', () => {
  test('a retried request returns the first response and allocates once', async () => {
    await clearDevices();
    await seedDevices(2);
    const key = randomUUID();
    const payload = { region: REGION, platform: 'android' };

    const first = await app.inject({ method: 'POST', url: '/v1/sessions',
      headers: { ...auth(keyA), 'idempotency-key': key }, payload });
    const second = await app.inject({ method: 'POST', url: '/v1/sessions',
      headers: { ...auth(keyA), 'idempotency-key': key }, payload });

    assert.equal(first.statusCode, 201);
    assert.equal(second.statusCode, 201);
    assert.equal(second.headers['idempotent-replay'], 'true');
    assert.equal(first.json().session.id, second.json().session.id, 'same session, not a second one');

    const live = await withSystem(async (c) =>
      (await c.query(`SELECT count(*)::int AS n FROM sessions
                       WHERE org_id = $1 AND state IN ('ALLOCATING','ACTIVE')`, [orgA])).rows[0].n);
    assert.equal(live, 1, 'a retry must not consume a second device or a second bill');
  });

  test('two concurrent retries of one key do not allocate two devices', async () => {
    // The retry that matters is the one sent because the first request is taking too long, so it
    // arrives while the first is still running. "Check, then allocate, then record" misses that
    // window entirely and bills the customer twice for one session.
    await clearDevices();
    await seedDevices(2);
    const key = randomUUID();
    const payload = { region: REGION, platform: 'android' };
    const headers = { ...auth(keyA), 'idempotency-key': key };

    const [a, b] = await Promise.all([
      app.inject({ method: 'POST', url: '/v1/sessions', headers, payload }),
      app.inject({ method: 'POST', url: '/v1/sessions', headers, payload }),
    ]);

    const live = await withSystem(async (c) =>
      (await c.query(`SELECT count(*)::int AS n FROM sessions
                       WHERE org_id = $1 AND state IN ('ALLOCATING','ACTIVE')`, [orgA])).rows[0].n);
    assert.equal(live, 1, 'one key, one session, one bill');

    const busy = [a, b].filter((r) => r.statusCode === 409);
    const created = [a, b].filter((r) => r.statusCode === 201);
    assert.equal(busy.length + created.length, 2, `unexpected statuses: ${a.statusCode}/${b.statusCode}`);
    // Whichever loses the race is told to retry rather than being handed a second device.
    if (busy.length > 0) assert.equal(busy[0].json().error.code, 'idempotency_in_flight');
    if (created.length === 2) {
      assert.equal(created[0].json().session.id, created[1].json().session.id, 'same session replayed');
    }
  });

  test('a failed request releases its key so the retry is not locked out', async () => {
    // Claiming the key before doing the work means a transient failure could otherwise burn it: the
    // client's own retry would collide with its abandoned claim and 409 until the TTL expired.
    await clearDevices();
    const brokenHost = await withSystem(async (c) => {
      const { rows } = await c.query(
        `INSERT INTO hosts (region,hostname,state,protocol_version,cores,memory_mb,last_heartbeat_at)
         VALUES ($1,'no-endpoint-host','UP',1,4,4096, now()) RETURNING id`, [REGION]);
      await c.query(
        `INSERT INTO devices (host_id, region, platform, tier, model, os_version, state, capabilities, local_id)
         VALUES ($1,$2,'android','cuttlefish','cf','15','READY','[]'::jsonb,$3)`,
        [rows[0].id, REGION, `broken-${randomUUID()}`]);
      return rows[0].id;
    });

    const key = randomUUID();
    const headers = { ...auth(keyA), 'idempotency-key': key };
    const payload = { region: REGION, platform: 'android' };

    const failed = await app.inject({ method: 'POST', url: '/v1/sessions', headers, payload });
    assert.equal(failed.statusCode, 400, 'a host with no data-plane endpoint cannot serve a session');

    await withSystem(async (c) => {
      await c.query('DELETE FROM sessions WHERE org_id = $1', [orgA]);
      await c.query('DELETE FROM devices WHERE host_id = $1', [brokenHost]);
      await c.query('DELETE FROM hosts WHERE id = $1', [brokenHost]);
    });
    await seedDevices(1);

    const retry = await app.inject({ method: 'POST', url: '/v1/sessions', headers, payload });
    assert.equal(retry.statusCode, 201, 'the same key must work once the cause is fixed');
  });

  test('an oversized Idempotency-Key is rejected rather than indexed', async () => {
    const r = await app.inject({
      method: 'POST', url: '/v1/sessions',
      headers: { ...auth(keyA), 'idempotency-key': 'x'.repeat(300) },
      payload: { region: REGION, platform: 'android' },
    });
    assert.equal(r.statusCode, 400);
  });

  test('reusing a key with a different body is a 409', async () => {
    await clearDevices();
    await seedDevices(2);
    const key = randomUUID();
    await app.inject({ method: 'POST', url: '/v1/sessions',
      headers: { ...auth(keyA), 'idempotency-key': key }, payload: { region: REGION, platform: 'android' } });
    const r = await app.inject({ method: 'POST', url: '/v1/sessions',
      headers: { ...auth(keyA), 'idempotency-key': key },
      payload: { region: REGION, platform: 'android', ttlMinutes: 99 } });
    assert.equal(r.statusCode, 409);
    assert.equal(r.json().error.code, 'idempotency_key_reuse');
  });

  test('the same key in two orgs does not collide', async () => {
    await clearDevices();
    await seedDevices(2);
    const key = 'shared-key-value';
    const a = await app.inject({ method: 'POST', url: '/v1/sessions',
      headers: { ...auth(keyA), 'idempotency-key': key }, payload: { region: REGION, platform: 'android' } });
    const b = await app.inject({ method: 'POST', url: '/v1/sessions',
      headers: { ...auth(keyB), 'idempotency-key': key }, payload: { region: REGION, platform: 'android' } });
    assert.equal(a.statusCode, 201);
    assert.equal(b.statusCode, 201);
    assert.notEqual(a.json().session.id, b.json().session.id);
  });
});

/**
 * Known issue 9. `GET /v1/sessions/:id` used to return the session and nothing else, which broke two
 * things quietly: a session created on the QUEUED path never got data-plane coordinates at all — the
 * POST that created it had no device to name — and a session token lives 120 seconds, so even the
 * immediate path went stale during any run longer than two minutes with nowhere to refresh.
 */
describe('data-plane coordinates on GET', () => {
  test('a live session carries an endpoint and a token that verifies', async () => {
    await clearDevices();
    const [deviceId] = await seedDevices(1);
    const created = await app.inject({ method: 'POST', url: '/v1/sessions', headers: auth(keyA),
                                       payload: { region: REGION, platform: 'android' } });
    assert.equal(created.statusCode, 201);
    const id = created.json().session.id;

    const got = await app.inject({ method: 'GET', url: `/v1/sessions/${id}`, headers: auth(keyA) });
    assert.equal(got.statusCode, 200);
    const dp = got.json().dataPlane;
    assert.ok(dp, 'a live session must carry coordinates');
    assert.equal(dp.endpoint, created.json().dataPlane.endpoint);

    // Verified against the host it names, not merely parsed. A token that parses and does not
    // verify is the failure that reaches the worker instead of the test.
    const v = verifySessionToken(dp.token, app.signingKey.publicKeyPem, hostId);
    assert.equal(v.ok, true, 'the worker must be able to verify this offline');
    assert.equal(v.ok && v.claims.sid, id);
    assert.equal(v.ok && v.claims.did, deviceId);
    assert.equal(v.ok && v.claims.org, orgA);
    // The fence is what makes a replayed command refusable, and it must be the session's own.
    assert.equal(v.ok && v.claims.fence, created.json().session.fence);
  });

  test('a token minted here names the same host as the one minted at creation', async () => {
    await clearDevices();
    await seedDevices(1);
    const created = await app.inject({ method: 'POST', url: '/v1/sessions', headers: auth(keyA),
                                       payload: { region: REGION, platform: 'android' } });
    const id = created.json().session.id;
    const got = await app.inject({ method: 'GET', url: `/v1/sessions/${id}`, headers: auth(keyA) });
    // `aud` is the host the worker checks the token against, and it is checked offline — a refreshed
    // token naming a different host is simply rejected, and the symptom is a session that worked
    // and then stopped mid-run. Verifying both against the same hostId is the assertion.
    for (const token of [created.json().dataPlane.token, got.json().dataPlane.token]) {
      assert.equal(verifySessionToken(token, app.signingKey.publicKeyPem, hostId).ok, true);
    }
  });

  test('a queued session gets no coordinates, because there is no device to name', async () => {
    await clearDevices();                       // no devices at all
    const created = await app.inject({ method: 'POST', url: '/v1/sessions', headers: auth(keyA),
                                       payload: { region: REGION, platform: 'android' } });
    assert.equal(created.statusCode, 202);
    const got = await app.inject({
      method: 'GET', url: `/v1/sessions/${created.json().session.id}`, headers: auth(keyA),
    });
    assert.equal(got.statusCode, 200);
    assert.equal(got.json().session.state, 'QUEUED');
    assert.equal(got.json().dataPlane, undefined);
  });

  test('an ended session gets no coordinates', async () => {
    await clearDevices();
    await seedDevices(1);
    const created = await app.inject({ method: 'POST', url: '/v1/sessions', headers: auth(keyA),
                                       payload: { region: REGION, platform: 'android' } });
    const id = created.json().session.id;
    assert.equal((await app.inject({ method: 'DELETE', url: `/v1/sessions/${id}`, headers: auth(keyA) })).statusCode, 204);

    const got = await app.inject({ method: 'GET', url: `/v1/sessions/${id}`, headers: auth(keyA) });
    assert.equal(got.statusCode, 200);
    // The device is already in CLEANING and will be handed to someone else. A token naming it would
    // be a credential for another tenant's device — the worker's fence check would reject it, but a
    // token that has to be rejected should never have been minted.
    assert.equal(got.json().dataPlane, undefined);
  });
});

/**
 * The device DETAIL read, which is a strictly larger row than the list's — and one field larger
 * than the tenant pool can reach on its own.
 */
describe('device detail says when the farm last heard from the host, and never names it', () => {
  let id: string;
  before(async () => { [id] = await seedDevices(1); });
  after(async () => { await clearDevices(); });

  test('hostLastSeenAt comes back, and it is the host beat', async () => {
    const res = await app.inject({ method: 'GET', url: `/v1/devices/${id}`, headers: auth(keyA) });
    assert.equal(res.statusCode, 200);
    const { device } = res.json();
    assert.ok(device.hostLastSeenAt, 'the fixture host beat at insert time, so this must be set');
    // Not `devices.updated_at` wearing a new name. Registration writes that column and the beat
    // does not, so the two are only equal by accident on a freshly inserted row — this asserts the
    // value tracks the HOST, by moving the host's beat and nothing else.
    const moved = new Date(Date.now() - 3_600_000).toISOString();
    await withSystem((c) => c.query('UPDATE hosts SET last_heartbeat_at = $1 WHERE id = $2', [moved, hostId]));
    const again = await app.inject({ method: 'GET', url: `/v1/devices/${id}`, headers: auth(keyA) });
    assert.equal(new Date(again.json().device.hostLastSeenAt).toISOString(), moved,
      'the device row did not change; only the host beat did, and that is what this field reports');
    await withSystem((c) => c.query('UPDATE hosts SET last_heartbeat_at = now() WHERE id = $1', [hostId]));
  });

  /**
   * THE FIELD THAT IS DELIBERATELY NOT THERE (ADR-0026).
   *
   * The design package's device detail screen shows `Host lab-host-02`. A hostname is a stable
   * identifier: given it, a tenant can map how many machines the farm has and confirm, permanently,
   * which of their devices sit beside which of somebody else's. The heartbeat leaks no fact they
   * cannot already infer from a device going OFFLINE — it only sharpens one.
   *
   * Asserted against the WHOLE SERIALISED BODY rather than a named key, because the way this
   * regresses is somebody adding `host: { ... }` in one go and the hostname riding along inside it.
   */
  test('the hostname is not in the payload, under any key', async () => {
    const res = await app.inject({ method: 'GET', url: `/v1/devices/${id}`, headers: auth(keyA) });
    assert.doesNotMatch(res.body, /http-test-host/,
      'hosts are farm topology; migration 002 revokes the table from the tenant pool for this reason');
  });

  /**
   * The system-pool read is reached only AFTER the tenant read has proved the device visible, which
   * is the same ordering `/devices/:id/reset-attempts` documents. A device belonging to another org
   * must 404 before that second read happens at all.
   */
  test('a device another org owns still 404s, beat or no beat', async () => {
    await withSystem((c) => c.query('UPDATE devices SET org_id = $1 WHERE id = $2', [orgB, id]));
    const res = await app.inject({ method: 'GET', url: `/v1/devices/${id}`, headers: auth(keyA) });
    assert.equal(res.statusCode, 404);
    await withSystem((c) => c.query('UPDATE devices SET org_id = NULL WHERE id = $1', [id]));
  });
});

/**
 * D8 — WHICH TENANT AM I IN, AND HOW WOULD I KNOW.
 *
 * A user with two memberships gets whichever org `login` ordered first, and everything they do
 * belongs to it. Until this, the only place the console named it was the avatar's `title`. The
 * symptom is that a person's sessions and builds "disappear" — which happened during the
 * exploratory pass on 2026-09-05, for an hour, to somebody who knew the system.
 */
describe('a person can tell which organisation they are in', () => {
  test('auth/me lists every org the user belongs to', async () => {
    const email = `two-orgs-${randomUUID()}@mfarm.local`;
    const password = 'a-long-enough-password';
    await withSystem(async (c) => {
      const u = (await c.query(
        'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id',
        [email, await hashPassword(password)],
      )).rows[0].id;
      for (const org of [orgA, orgB]) {
        await c.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'admin')
                       ON CONFLICT (org_id, user_id) DO NOTHING`, [org, u]);
      }
    });

    const login = await app.inject({
      method: 'POST', url: '/v1/auth/login',
      payload: { email, password },
    });
    assert.equal(login.statusCode, 200, login.body);
    const cookie = String(login.headers['set-cookie']).split(';')[0];

    const me = await app.inject({ method: 'GET', url: '/v1/auth/me', headers: { cookie } });
    assert.equal(me.statusCode, 200, me.body);
    const body = me.json();

    assert.ok(Array.isArray(body.orgs), 'the list is always sent, so no caller has to ask for it');
    assert.equal(body.orgs.length, 2, 'both memberships');
    assert.ok(body.orgs.some((o: { id: string }) => o.id === body.org.id),
      'the org they are actually in is one of them');
    // The console reads this to say "1 of 2 orgs" rather than leaving the number to a tooltip.
    for (const o of body.orgs) {
      assert.ok(o.name && o.slug && o.role, 'each is nameable, addressable and says the role');
    }

    await withSystem((c) => c.query('DELETE FROM users WHERE lower(email) = lower($1)', [email]));
  });
});

describe('tenant isolation over HTTP', () => {
  test("another org's session is 404, not 403", async () => {
    await clearDevices();
    await seedDevices(1);
    const created = await app.inject({ method: 'POST', url: '/v1/sessions', headers: auth(keyA),
                                       payload: { region: REGION, platform: 'android' } });
    const id = created.json().session.id;

    const asB = await app.inject({ method: 'GET', url: `/v1/sessions/${id}`, headers: auth(keyB) });
    // 403 would confirm the id exists. 404 leaks nothing.
    assert.equal(asB.statusCode, 404);

    const asA = await app.inject({ method: 'GET', url: `/v1/sessions/${id}`, headers: auth(keyA) });
    assert.equal(asA.statusCode, 200);
  });

  test("another org cannot delete a session it does not own", async () => {
    await clearDevices();
    await seedDevices(1);
    const created = await app.inject({ method: 'POST', url: '/v1/sessions', headers: auth(keyA),
                                       payload: { region: REGION, platform: 'android' } });
    const id = created.json().session.id;
    assert.equal((await app.inject({ method: 'DELETE', url: `/v1/sessions/${id}`, headers: auth(keyB) })).statusCode, 404);
    assert.equal((await app.inject({ method: 'DELETE', url: `/v1/sessions/${id}`, headers: auth(keyA) })).statusCode, 204);
  });
});

describe('rate limiting', () => {
  /** A second server with a tiny limit, so the shared one stays usable for every other test. */
  async function strictServer(max: number) {
    const previous = process.env.RATE_LIMIT_MAX;
    process.env.RATE_LIMIT_MAX = String(max);
    const strict = await buildServer({ logger: false });
    process.env.RATE_LIMIT_MAX = previous;
    return strict;
  }

  test('an authenticated caller is limited per org, not per IP', async () => {
    const strict = await strictServer(3);
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) {
      codes.push((await strict.inject({ method: 'GET', url: '/v1/devices', headers: auth(keyA) })).statusCode);
    }
    assert.deepEqual(codes, [200, 200, 200, 429, 429]);

    // A different org shares the IP (one CI fleet behind one NAT is not everyone's problem).
    const other = await strict.inject({ method: 'GET', url: '/v1/devices', headers: auth(keyB) });
    assert.equal(other.statusCode, 200, 'org B must not be throttled by org A');
    await strict.close();
  });

  test('unauthenticated attempts are limited too', async () => {
    // The gap this closes: rejecting a bad credential before the limiter's hook runs leaves key
    // guessing — and registration-token guessing — completely unlimited, at one database round trip
    // per attempt.
    const strict = await strictServer(3);
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await strict.inject({
        method: 'GET', url: '/v1/devices', headers: auth(generateApiKey().plaintext),
      });
      codes.push(r.statusCode);
    }
    assert.deepEqual(codes, [401, 401, 401, 429, 429], 'guessing must hit a wall, not a database');
    await strict.close();
  });

  test('an oversized body is a 413, not a crash report', async () => {
    // Fastify throws this with a status attached rather than as our own ApiError. Rendering it as a
    // 500 tells the caller to file a bug for a mistake only they can fix, and buries real crashes
    // among false alarms in the log.
    const tooBig = await app.inject({
      method: 'POST', url: '/v1/sessions', headers: auth(keyA),
      payload: { region: REGION, platform: 'android', requested: { pad: 'x'.repeat(1_100_000) } },
    });
    assert.equal(tooBig.statusCode, 413);
    assert.equal(tooBig.json().error.code, 'payload_too_large');
  });

  /**
   * D81, ADR-0062. A signed-in person shared their org's 120 a minute with every API key, so a CI
   * suite, a script or a colleague's tabs could spend it and leave the console refused for the
   * rest of the minute. On the farm a device was READY at 06:20:54 and its Fleet row still said
   * "Resetting", with no Start button, at 06:21:07.
   */
  describe('a person is not rationed by their org’s automation (D81)', () => {
    async function person(server: Awaited<ReturnType<typeof buildServer>>) {
      const email = `ratelimit-${randomUUID()}@example.test`;
      const password = 'a-long-enough-password';
      await withSystem(async (c) => {
        const u = (await c.query('INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id',
          [email, await hashPassword(password)])).rows[0].id;
        await c.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'admin')`, [orgA, u]);
      });
      const login = await server.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password } });
      assert.equal(login.statusCode, 200, login.body);
      return { cookie: String(login.headers['set-cookie']).split(';')[0] };
    }
    const asKey = (s: Awaited<ReturnType<typeof buildServer>>) =>
      s.inject({ method: 'GET', url: '/v1/devices', headers: auth(keyA) }).then((r) => r.statusCode);
    const asPerson = (s: Awaited<ReturnType<typeof buildServer>>, p: { cookie: string }) =>
      s.inject({ method: 'GET', url: '/v1/devices', headers: { cookie: p.cookie } }).then((r) => r.statusCode);

    test('the org’s key spending its budget leaves a signed-in member answered', async () => {
      const strict = await buildServer({ logger: false, rateLimitMax: 3, rateLimitPersonMax: 5, loginRateLimitMax: 100 });
      try {
        const member = await person(strict);
        const keyCodes = [];
        for (let i = 0; i < 4; i++) keyCodes.push(await asKey(strict));
        assert.deepEqual(keyCodes, [200, 200, 200, 429], 'the org’s automation is still limited');
        assert.equal(await asPerson(strict, member), 200,
          'the console was refused because the org’s key had spent the org’s budget');
      } finally { await strict.close(); }
    });

    test('a member’s console does not spend the budget the org’s automation runs on', async () => {
      const strict = await buildServer({ logger: false, rateLimitMax: 3, rateLimitPersonMax: 5, loginRateLimitMax: 100 });
      try {
        const member = await person(strict);
        for (let i = 0; i < 5; i++) assert.equal(await asPerson(strict, member), 200);
        assert.equal(await asKey(strict), 200, 'a console tab spent the CI suite’s budget');
      } finally { await strict.close(); }
    });

    test('a person is still limited, by their own budget, and one person does not spend another’s', async () => {
      const strict = await buildServer({ logger: false, rateLimitMax: 3, rateLimitPersonMax: 5, loginRateLimitMax: 100 });
      try {
        const one = await person(strict);
        const two = await person(strict);
        const codes = [];
        for (let i = 0; i < 6; i++) codes.push(await asPerson(strict, one));
        assert.deepEqual(codes, [200, 200, 200, 200, 200, 429]);
        assert.equal(await asPerson(strict, two), 200, 'a colleague’s tabs spent this person’s budget');
      } finally { await strict.close(); }
    });

    test('the buckets are named for what they count', () => {
      assert.equal(rateLimitKey({ kind: 'tenant', orgId: 'o1', keyId: 'k1', scope: 'full' }, '10.0.0.1'), 'org:o1');
      assert.equal(rateLimitKey({ kind: 'user', userId: 'u1', orgId: 'o1', role: 'admin', sessionId: 's', csrf: 'c', operator: false }, '10.0.0.1'), 'person:o1:u1');
      assert.equal(rateLimitKey({ kind: 'worker', hostId: 'h1', region: 'r', fleet: true }, '10.0.0.1'), 'host:h1');
      assert.equal(rateLimitKey(undefined, '10.0.0.1'), 'ip:10.0.0.1');
    });
  });

  test('a 429 stays in the error shape clients already parse', async () => {
    const strict = await strictServer(1);
    await strict.inject({ method: 'GET', url: '/v1/devices', headers: auth(keyA) });
    const limited = await strict.inject({ method: 'GET', url: '/v1/devices', headers: auth(keyA) });
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.json().error.code, 'rate_limited');
    await strict.close();
  });
});

describe('the running release', () => {
  test('reports the build it was compiled from and the schema it is talking to', async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/version', headers: auth(keyA) });
    assert.equal(r.statusCode, 200);
    const v = r.json();
    // `unknown`/`dev` in a test run is the honest answer — this process was started from a working
    // tree, not built from a commit — and asserting it keeps the fallback from rotting into
    // something that invents a SHA.
    assert.equal(typeof v.sha, 'string');
    assert.equal(v.short, v.sha === 'unknown' ? 'dev' : v.sha.slice(0, 7));
    assert.ok(v.startedAt, 'a redeploy that lands the same commit is only visible through this');
    assert.match(v.migration, /^\d{3}_.*\.sql$/, 'the schema half, not just the code half');
  });

  test('an anonymous caller does not learn which commit is serving the internet', async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/version' });
    assert.equal(r.statusCode, 401);
  });
});

describe('worker events', () => {
  test('metering batches are idempotent across retries', async () => {
    await clearDevices();
    await seedDevices(1);
    const s = await app.inject({ method: 'POST', url: '/v1/sessions', headers: auth(keyA),
                                 payload: { region: REGION, platform: 'android' } });
    const { id: sessionId, deviceId } = s.json().session;
    const batch = {
      metering: [{
        eventId: randomUUID(), orgId: orgA, sessionId, deviceId,
        kind: 'device_seconds', quantity: 30, occurredAt: new Date().toISOString(),
      }],
    };
    const first = await app.inject({ method: 'POST', url: '/v1/workers/events', headers: auth(workerToken), payload: batch });
    const retry = await app.inject({ method: 'POST', url: '/v1/workers/events', headers: auth(workerToken), payload: batch });
    assert.equal(first.json().meteringRecorded, 1);
    assert.equal(retry.json().meteringRecorded, 0);
    assert.equal(retry.json().meteringDuplicates, 1);
    assert.equal(retry.json().meteringRejected, 0);
  });

  test('a worker cannot bill another org by naming it (migration 008)', async () => {
    await clearDevices();
    await seedDevices(1);
    const s = await app.inject({ method: 'POST', url: '/v1/sessions', headers: auth(keyA),
                                 payload: { region: REGION, platform: 'android' } });
    const { id: sessionId, deviceId } = s.json().session;

    // orgB is named in the payload; the session belongs to orgA. The claim is simply not consulted.
    const r = await app.inject({
      method: 'POST', url: '/v1/workers/events', headers: auth(workerToken),
      payload: { metering: [{
        eventId: randomUUID(), orgId: orgB, sessionId, deviceId,
        kind: 'device_seconds', quantity: 30, occurredAt: new Date().toISOString(),
      }] },
    });
    assert.equal(r.json().meteringRecorded, 1);
    assert.equal(r.json().meteringRejected, 0);

    const charged = await withSystem(async (c) =>
      (await c.query('SELECT org_id FROM metering_events WHERE session_id = $1', [sessionId])).rows[0].org_id);
    assert.equal(charged, orgA, 'the session decides who pays, not the request body');
  });

  test('a stale reset is reported, not fatal to the batch', async () => {
    await clearDevices();
    const [dev] = await seedDevices(1);
    const r = await app.inject({
      method: 'POST', url: '/v1/workers/events', headers: auth(workerToken),
      payload: { resets: [{ deviceId: dev, fence: 999 }] },
    });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().resets[0].accepted, false);
  });

  test('heartbeat tells a quarantined host it must drain', async () => {
    // Two arguments, so `p_source` defaults to 'operator' — a judgement a heartbeat cannot answer.
    await withSystem((c) => c.query(`SELECT quarantine_host($1,'test')`, [hostId]));
    const r = await app.inject({ method: 'POST', url: '/v1/workers/heartbeat', headers: auth(workerToken) });
    assert.equal(r.json().hostState, 'QUARANTINED');
    await withSystem((c) => c.query(
      `UPDATE hosts SET state='UP', quarantined_at=NULL, quarantine_source=NULL WHERE id=$1`, [hostId]));
  });

  /**
   * The farm-bricking bug this pair exists to prevent (migration 016).
   *
   * Reproduced on the lab box by rebooting the host: the API came up first, reaped against a
   * heartbeat from before the reboot, and the worker that arrived two minutes later beat into a
   * control plane reporting `available: 0` for an hour. Nothing in the agent could fix it — a
   * healthy worker never re-registers, which was the only path that cleared a quarantine.
   */
  test('a silence quarantine clears on the next heartbeat, restoring each device to what it was', async () => {
    await clearDevices();
    const [ready, cleaning] = await seedDevices(2);
    await withSystem((c) => c.query(`UPDATE devices SET state='CLEANING' WHERE id=$1`, [cleaning]));
    await withSystem((c) => c.query(`SELECT quarantine_host($1,'no heartbeat for 90s','reaper')`, [hostId]));

    const quarantined = await withSystem(async (c) =>
      (await c.query(`SELECT state FROM devices WHERE id = ANY($1)`, [[ready, cleaning]])).rows);
    assert.deepEqual(quarantined.map((d: { state: string }) => d.state), ['QUARANTINED', 'QUARANTINED']);

    const r = await app.inject({ method: 'POST', url: '/v1/workers/heartbeat', headers: auth(workerToken) });
    assert.equal(r.json().hostState, 'UP', 'the beat that disproves the quarantine also reports the result');

    const after = await withSystem(async (c) => ({
      host: (await c.query(`SELECT state, quarantined_at, quarantine_reason, quarantine_source
                              FROM hosts WHERE id=$1`, [hostId])).rows[0],
      ready: (await c.query(`SELECT state, quarantined_from FROM devices WHERE id=$1`, [ready])).rows[0],
      cleaning: (await c.query(`SELECT state, quarantined_from FROM devices WHERE id=$1`, [cleaning])).rows[0],
    }));
    assert.equal(after.host.state, 'UP');
    assert.equal(after.host.quarantined_at, null);
    assert.equal(after.host.quarantine_reason, null);
    assert.equal(after.host.quarantine_source, null);
    assert.equal(after.ready.state, 'READY');
    // The one that matters: a device whose session had ended goes back to CLEANING and waits for a
    // worker to confirm the restore. Promoting it to READY would hand the next tenant the last
    // one's data — the leak CLEANING exists to prevent.
    assert.equal(after.cleaning.state, 'CLEANING');
    assert.equal(after.ready.quarantined_from, null, 'the marker is consumed, not left to go stale');
    assert.equal(after.cleaning.quarantined_from, null);
  });

  /**
   * MIGRATION 058. A console Stop marks the host DOWN and, since 058, withdraws its devices — and the
   * beat that proves it came back has to give them back, or a started farm reads 0 ready forever.
   * The CLEANING device is the one that matters, for the same reason as the silence case above.
   */
  test('a stopped host takes its devices out of the pool, and its next beat gives them back', async () => {
    await clearDevices();
    const [ready, cleaning] = await seedDevices(2);
    await withSystem((c) => c.query(`UPDATE devices SET state='CLEANING' WHERE id=$1`, [cleaning]));
    await withSystem((c) => c.query(`SELECT mark_host_down($1, 'stopped from the console')`, [hostId]));

    const down = await app.inject({ method: 'GET', url: '/v1/devices', headers: auth(keyA) });
    const mine = down.json().devices.filter((d: { id: string }) => [ready, cleaning].includes(d.id));
    assert.deepEqual(mine.map((d: { state: string }) => d.state), ['QUARANTINED', 'QUARANTINED'],
      'a stopped host left its devices READY — the allocator would hand them out');
    assert.ok(mine.every((d: { quarantine?: { source: string; reason: string } }) =>
      d.quarantine?.source === 'host' && /^its host was stopped/.test(d.quarantine.reason)));

    const r = await app.inject({ method: 'POST', url: '/v1/workers/heartbeat', headers: auth(workerToken) });
    assert.equal(r.json().hostState, 'UP');

    const after = await withSystem(async (c) => ({
      host: (await c.query(`SELECT state::text AS state FROM hosts WHERE id=$1`, [hostId])).rows[0],
      ready: (await c.query(`SELECT state, quarantine_source FROM devices WHERE id=$1`, [ready])).rows[0],
      cleaning: (await c.query(`SELECT state FROM devices WHERE id=$1`, [cleaning])).rows[0],
    }));
    assert.equal(after.host.state, 'UP');
    assert.equal(after.ready.state, 'READY', 'a started farm kept every device quarantined');
    assert.equal(after.ready.quarantine_source, null);
    assert.equal(after.cleaning.state, 'CLEANING', 'the beat guessed READY and skipped the restore');
  });

  /**
   * MIGRATION 059, AND THE ROUTE'S HALF OF IT. The function refuses inside the window; this asserts
   * the HEARTBEAT passes a window at all. Wired with a zero here by mistake — or not passed, as the
   * registration path deliberately does — the farm is back to devices returning for ninety seconds
   * after every Stop, which is what the real lab did on 2026-09-15.
   */
  test('a beat while the machine is still being stopped does not give its devices back', async () => {
    await clearDevices();
    const [dev] = await seedDevices(1);
    await withSystem((c) => c.query(
      `INSERT INTO infra_operations (actor_email, action, target_kind, target_id, target_label, result)
       VALUES ('op@example.test', 'stop-host', 'host', $1, 'http-test-host', 'succeeded')`, [hostId]));
    await withSystem((c) => c.query(`SELECT mark_host_down($1, 'stopped from the console')`, [hostId]));

    const r = await app.inject({ method: 'POST', url: '/v1/workers/heartbeat', headers: auth(workerToken) });
    assert.equal(r.json().hostState, 'DOWN', 'a beat from a dying machine cancelled the stop');
    const during = await withSystem(async (c) =>
      (await c.query(`SELECT state FROM devices WHERE id=$1`, [dev])).rows[0]);
    assert.equal(during.state, 'QUARANTINED', 'the devices came back while the machine was going away');

    // Past the window the beat means what it always meant: the machine is there.
    process.env.INFRA_STOP_GRACE_MS = '0';
    try {
      const back = await app.inject({ method: 'POST', url: '/v1/workers/heartbeat', headers: auth(workerToken) });
      assert.equal(back.json().hostState, 'UP');
      const after = await withSystem(async (c) =>
        (await c.query(`SELECT state FROM devices WHERE id=$1`, [dev])).rows[0]);
      assert.equal(after.state, 'READY', 'a machine that really did come back stayed stranded');
    } finally {
      delete process.env.INFRA_STOP_GRACE_MS;
    }
  });

  test("stopping a host never lifts an operator's or a health check's quarantine on the way back", async () => {
    await clearDevices();
    const [dev] = await seedDevices(1);
    await withSystem((c) => c.query(
      `UPDATE devices SET state='QUARANTINED', quarantine_source='health', quarantine_reason='bad screen',
              quarantined_at=now() WHERE id=$1`, [dev]));
    await withSystem((c) => c.query(`SELECT mark_host_down($1, 'x')`, [hostId]));
    await app.inject({ method: 'POST', url: '/v1/workers/heartbeat', headers: auth(workerToken) });
    const row = await withSystem(async (c) =>
      (await c.query(`SELECT state, quarantine_source FROM devices WHERE id=$1`, [dev])).rows[0]);
    assert.equal(row.state, 'QUARANTINED');
    assert.equal(row.quarantine_source, 'health');
  });

  test('an operator quarantine survives every heartbeat the host can send', async () => {
    await clearDevices();
    const [dev] = await seedDevices(1);
    await withSystem((c) => c.query(`SELECT quarantine_host($1,'bad ram','operator')`, [hostId]));

    for (let i = 0; i < 3; i++) {
      const r = await app.inject({ method: 'POST', url: '/v1/workers/heartbeat', headers: auth(workerToken) });
      assert.equal(r.json().hostState, 'QUARANTINED', 'a worker cannot beat its way out of a human decision');
    }
    const after = await withSystem(async (c) => ({
      host: (await c.query(`SELECT state, quarantine_source FROM hosts WHERE id=$1`, [hostId])).rows[0],
      dev: (await c.query(`SELECT state FROM devices WHERE id=$1`, [dev])).rows[0],
    }));
    assert.equal(after.host.state, 'QUARANTINED');
    assert.equal(after.host.quarantine_source, 'operator');
    assert.equal(after.dev.state, 'QUARANTINED');

    // Belt and braces: the function refuses even when called directly, because the heartbeat
    // route's check is an optimisation and the authorisation lives in the function body.
    const n = await withSystem(async (c) =>
      Number((await c.query(`SELECT clear_silence_quarantine($1) AS n`, [hostId])).rows[0].n));
    assert.equal(n, -1);

    await withSystem((c) => c.query(
      `UPDATE hosts SET state='UP', quarantined_at=NULL, quarantine_source=NULL WHERE id=$1`, [hostId]));
  });

  test('a device quarantined before migration 016 stays put rather than being guessed at', async () => {
    await clearDevices();
    const [dev] = await seedDevices(1);
    // What an upgraded database looks like: the device was quarantined by the old two-argument
    // function, so nothing recorded what it had been doing.
    await withSystem((c) => c.query(
      `UPDATE devices SET state='QUARANTINED', quarantined_from=NULL WHERE id=$1`, [dev]));
    await withSystem((c) => c.query(`SELECT quarantine_host($1,'no heartbeat for 90s','reaper')`, [hostId]));

    await app.inject({ method: 'POST', url: '/v1/workers/heartbeat', headers: auth(workerToken) });

    const after = await withSystem(async (c) =>
      (await c.query(`SELECT state FROM devices WHERE id=$1`, [dev])).rows[0]);
    assert.equal(after.state, 'QUARANTINED', 'registration stays the recovery for a state nobody recorded');
    await withSystem((c) => c.query(
      `UPDATE hosts SET state='UP', quarantined_at=NULL, quarantine_source=NULL WHERE id=$1`, [hostId]));
  });
});

/**
 * The heartbeat reconciles what a host can do RIGHT NOW.
 *
 * Before 2026-09-01 this handler parsed the beat body and threw it away. The agent had always sent
 * `capabilities` and a per-device automation map on every beat; the only writer of
 * `devices.capabilities` was registration, and a healthy agent never re-registers — so an Appium
 * that died stayed advertised until somebody restarted the agent.
 *
 * Measured on hardware: with Appium at zero processes for 26s, `GET /v1/devices` still reported
 * `webdriver` on every device and `POST /session` ALLOCATED one before failing with
 * `automation_unreachable`. That is the sequence ADR-0003 exists to prevent — a lease spent on a
 * device that cannot serve it.
 */
describe('heartbeat: per-device automation is reconciled on every beat', () => {
  const ENDPOINT = 'http://10.0.0.9:8090/automation/hb-1';

  /** A device with a known local_id and `webdriver` already advertised, as registration leaves it. */
  async function automatedDevice(localId: string, host = hostId) {
    return withSystem(async (c) => {
      const { rows } = await c.query(
        `INSERT INTO devices (host_id, region, platform, tier, model, os_version, state,
                              capabilities, local_id, automation_endpoint)
         VALUES ($1,$2,'android','cuttlefish','cf_x86_64','15','READY',
                 '["screen-stream","input-datachannel","snapshot-reset","webdriver"]'::jsonb,$3,$4)
         RETURNING id`,
        [host, REGION, localId, ENDPOINT]);
      return rows[0].id as string;
    });
  }
  const readDevice = (id: string) => withSystem(async (c) =>
    (await c.query('SELECT state, capabilities, automation_endpoint FROM devices WHERE id=$1', [id])).rows[0]);
  // Two call sites rather than a conditional spread: `inject` is overloaded, and spreading an
  // optional `payload` collapses the return type to a union TypeScript cannot narrow. `node --test`
  // never notices — it strips types without checking them — which is why typecheck runs separately.
  //
  // `auth(workerToken)` is built INSIDE the function, not hoisted into a shared const. A const here
  // is evaluated when `describe` registers, which is before `before()` has assigned the token, so
  // every beat would carry `Bearer undefined`.
  const HB = () => ({ method: 'POST' as const, url: '/v1/workers/heartbeat', headers: auth(workerToken) });
  const beat = (payload?: Record<string, unknown>) =>
    payload === undefined ? app.inject(HB()) : app.inject({ ...HB(), payload });
  const hasWebdriver = (row: { capabilities: string[] }) => row.capabilities.includes('webdriver');

  test('a beat that stops naming a device withdraws webdriver and the endpoint', async () => {
    await clearDevices();
    const dev = await automatedDevice('hb-gone');

    const r = await beat({ capabilities: [], devices: {} });
    assert.equal(r.statusCode, 200);

    const after = await readDevice(dev);
    assert.equal(hasWebdriver(after), false, 'a dead Appium must stop being advertised');
    assert.equal(after.automation_endpoint, null, 'a stale url keeps the hub dialling a server that is gone');
    // The other capabilities are the device's own and have nothing to do with automation.
    assert.ok(after.capabilities.includes('screen-stream'));
  });

  test('a beat that names it again restores webdriver', async () => {
    await clearDevices();
    const dev = await automatedDevice('hb-back');
    await beat({ devices: {} });
    assert.equal(hasWebdriver(await readDevice(dev)), false);

    await beat({ devices: { 'hb-back': ENDPOINT } });
    const after = await readDevice(dev);
    assert.equal(hasWebdriver(after), true, 'recovery must not need a re-registration either');
    assert.equal(after.automation_endpoint, ENDPOINT);
  });

  test('a beat with NO devices field withdraws nothing', async () => {
    await clearDevices();
    const dev = await automatedDevice('hb-old-agent');

    // THE SAFETY CASE, and the reason this is a separate branch rather than a defaulted `?? {}`.
    // An absent field is an agent that predates this change, or a malformed body. `devices: {}` is
    // an agent SAYING it serves no automation. Collapsing the two would strip `webdriver` from an
    // entire fleet on one bad deploy — a far worse failure than the one being fixed.
    await beat();
    assert.equal(hasWebdriver(await readDevice(dev)), true, 'silence is not a withdrawal');

    await beat({ capabilities: ['screen-stream'] });
    assert.equal(hasWebdriver(await readDevice(dev)), true);
  });

  test('a beat never changes device state, even while a tenant holds it', async () => {
    await clearDevices();
    const dev = await automatedDevice('hb-busy');
    await withSystem((c) => c.query(`UPDATE devices SET state='SESSION_ACTIVE' WHERE id=$1`, [dev]));

    await beat({ devices: {} });

    const after = await readDevice(dev);
    // Withdrawing the capability is enough to stop NEW allocations — allocate_device filters on
    // capabilities — and a beat must never yank a device out from under the session on it.
    assert.equal(after.state, 'SESSION_ACTIVE', 'a liveness signal is not a scheduling decision');
    assert.equal(hasWebdriver(after), false);
  });

  test('a worker cannot withdraw another host\'s device with the same local_id', async () => {
    await clearDevices();
    const otherHost = await withSystem(async (c) => (await c.query(
      `INSERT INTO hosts (region, hostname, state, protocol_version, cores, memory_mb, last_heartbeat_at)
       VALUES ($1, $2, 'UP', 2, 4, 8192, now()) RETURNING id`,
      [REGION, `other-${randomUUID()}`])).rows[0].id as string);
    const mine = await automatedDevice('shared-name');
    const theirs = await automatedDevice('shared-name', otherHost);

    // Migration 008's rule: a worker learns about, and can act on, only its own hardware. The name
    // is the worker's to choose, so without the host scope one host could describe another's.
    await beat({ devices: {} });

    assert.equal(hasWebdriver(await readDevice(mine)), false, 'its own device is reconciled');
    assert.equal(hasWebdriver(await readDevice(theirs)), true, 'another host\'s is untouched');
    await withSystem((c) => c.query('DELETE FROM devices WHERE host_id=$1', [otherHost]));
    await withSystem((c) => c.query('DELETE FROM hosts WHERE id=$1', [otherHost]));
  });
});
