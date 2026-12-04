/**
 * A device back from its host's outage says so in its history — #330, migration 071.
 *
 * The Quarantine history ended on "Quarantined — its host was quarantined: no heartbeat for 90s"
 * while the device read AVAILABLE, because the three functions that give a host's devices back
 * logged nothing. Each path is driven here the way production drives it (a registration after a
 * silence, a registration after a stop, an operator's Resume), and the history is read back through
 * the route the console reads.
 */
process.env.RATE_LIMIT_MAX = '10000';
process.env.WORKER_REGISTRATION_TOKEN = 'host-return-log-test-secret';

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/http/server.ts';
import { withSystem, closePools } from '../src/db.ts';
import { upsertUser, cookieValue } from '../src/users.ts';
import { createApiKey } from '../src/auth.ts';

let app: FastifyInstance;
let cookie: string, csrf: string, key: string;
const REGION = `hostreturn-${randomUUID().slice(0, 8)}`;
const OPERATOR = `op-${randomUUID()}@example.test`;
const PASSWORD = 'correct horse battery staple';
const CAPS = ['input-datachannel', 'install-reset', 'app-install', 'logcat', 'screenshot'];

/** Register (or re-register) a host by name, as a worker does at every boot. */
const register = async (hostname: string) => {
  const res = await app.inject({
    method: 'POST', url: '/v1/workers/register',
    headers: { 'x-worker-registration-token': 'host-return-log-test-secret' },
    payload: {
      protocolVersion: 2, hostname, region: REGION,
      endpoint: 'mfarm+tunnel:/dp', cores: 8, memoryMb: 16384, capabilities: CAPS,
      devices: [{ localId: 'phone', platform: 'android', tier: 'physical', model: 'KB2001', osVersion: '14', capabilities: CAPS }],
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  const out = res.json() as { hostId: string; deviceIds: Record<string, string> };
  return { hostId: out.hostId, deviceId: out.deviceIds.phone };
};

const operator = (url: string, payload: Record<string, unknown> = {}) => app.inject({
  method: 'POST', url, payload, headers: { cookie, 'x-mfarm-csrf': csrf },
});

/** The device's history, newest first, as the console reads it. */
const history = async (deviceId: string) => {
  const res = await app.inject({
    method: 'GET', url: `/v1/devices/${deviceId}/quarantine-log`, headers: { authorization: `Bearer ${key}` },
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.json().events as Array<{ event: string; source: string | null; reason: string | null; fromReason: string | null }>;
};

const stateOf = (id: string) => withSystem(async (c) =>
  (await c.query<{ state: string }>('SELECT state::text AS state FROM devices WHERE id = $1', [id])).rows[0].state);

before(async () => {
  app = await buildServer({ logger: false, loginRateLimitMax: 10_000 });
  const orgId = await withSystem(async (c) => {
    await c.query(`INSERT INTO regions (code,name) VALUES ($1,'Host Return Test') ON CONFLICT (code) DO NOTHING`, [REGION]);
    return (await c.query(`INSERT INTO orgs (slug,name,max_concurrent) VALUES ($1,'Host Return',50) RETURNING id`,
      [`hostreturn-${randomUUID()}`])).rows[0].id as string;
  });
  await upsertUser(OPERATOR, PASSWORD, orgId, 'admin');
  await withSystem((c) => c.query('UPDATE users SET operator = true WHERE lower(email) = lower($1)', [OPERATOR]));
  const res = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: OPERATOR, password: PASSWORD } });
  cookie = `mfarm_session=${cookieValue(String(res.headers['set-cookie']), 'mfarm_session')}`;
  csrf = res.json().csrfToken;
  key = (await createApiKey(orgId, 'test fixture — host-return-log', { scope: 'full' })).plaintext;
});

after(async () => {
  await withSystem(async (c) => {
    await c.query('ALTER TABLE infra_operations DISABLE TRIGGER infra_operations_append_only');
    await c.query(`DELETE FROM infra_operations WHERE target_id IN (SELECT id::text FROM hosts WHERE region = $1)`, [REGION]);
    await c.query('ALTER TABLE infra_operations ENABLE TRIGGER infra_operations_append_only');
    await c.query('DELETE FROM device_quarantine_log WHERE device_id IN (SELECT id FROM devices WHERE region = $1)', [REGION]);
    await c.query('DELETE FROM devices WHERE region = $1', [REGION]);
    await c.query('DELETE FROM hosts WHERE region = $1', [REGION]);
    await c.query('DELETE FROM regions WHERE code = $1', [REGION]);
  });
  await app.close();
  await closePools();
});

describe('a device back from its host says so in its history', () => {
  test('after a silence: the host registering again is logged as the way back', async () => {
    const name = `silent-${randomUUID().slice(0, 8)}`;
    const { hostId, deviceId } = await register(name);
    await withSystem((c) => c.query("SELECT quarantine_host($1, 'no heartbeat for 90s', 'reaper')", [hostId]));
    assert.equal(await stateOf(deviceId), 'QUARANTINED', 'fixture: the silence took the device out');

    await register(name);
    assert.equal(await stateOf(deviceId), 'READY');
    const [last] = await history(deviceId);
    assert.deepEqual(last, { ...last, event: 'recovered', source: 'host', reason: 'its host is answering again',
      fromReason: 'its host was quarantined: no heartbeat for 90s' },
      'the history still ends on the quarantine while the device is back in the pool');
  });

  test('after a stop: the host starting again is logged as the way back', async () => {
    const name = `stopped-${randomUUID().slice(0, 8)}`;
    const { hostId, deviceId } = await register(name);
    await withSystem((c) => c.query("SELECT mark_host_down($1, 'stopped from the console')", [hostId]));
    assert.equal(await stateOf(deviceId), 'QUARANTINED', 'fixture: the stop took the device out');

    await register(name);
    assert.equal(await stateOf(deviceId), 'READY');
    const [last] = await history(deviceId);
    assert.equal(last.event, 'recovered');
    assert.equal(last.reason, 'its host was started again');
    assert.equal(last.fromReason, 'its host was stopped: stopped from the console');
  });

  test('after a drain: Resume is logged as the way back', async () => {
    const { hostId, deviceId } = await register(`drained-${randomUUID().slice(0, 8)}`);
    assert.equal((await operator(`/v1/infra/hosts/${hostId}/drain`, { reason: 'maintenance' })).json().result, 'succeeded');
    assert.equal((await operator(`/v1/infra/hosts/${hostId}/resume`)).json().result, 'succeeded');
    assert.equal(await stateOf(deviceId), 'READY');
    const events = await history(deviceId);
    assert.equal(events[0].event, 'recovered');
    assert.equal(events[0].reason, 'its host was put back in service');
    assert.equal(events[1].event, 'quarantined', 'the way in is still there, under the way back');
  });

  test('a device a person took out stays out, and gains no row saying it came back', async () => {
    const name = `held-${randomUUID().slice(0, 8)}`;
    const { hostId, deviceId } = await register(name);
    await withSystem((c) => c.query(
      `UPDATE devices SET state = 'QUARANTINED', quarantined_at = now(), quarantine_reason = 'screen is black',
              quarantine_source = 'operator', quarantined_from = NULL WHERE id = $1`, [deviceId]));
    await withSystem((c) => c.query("SELECT quarantine_host($1, 'no heartbeat for 90s', 'reaper')", [hostId]));
    await register(name);
    assert.equal(await stateOf(deviceId), 'QUARANTINED', 'the host coming back lifted a person\'s quarantine');
    assert.ok(!(await history(deviceId)).some((e) => e.event === 'recovered'),
      'a device still out of service was logged as back');
  });
});
