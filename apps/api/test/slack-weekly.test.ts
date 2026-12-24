// The weekly shadow-mode report, posted in Slack through the outbox (MFarm Arc P2-1, #310).
// Slack here is a fake Web API on loopback: MFARM_SLACK_API_URL is allowed only that, or Slack.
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
import { METADATA_EVENT, slackEndpoint } from '../src/integrations/slack.ts';
import { mondayOf, queueWeeklyReports, reportHourUtc, WEEKLY_KEY, weekDue, weeklyText } from '../src/missions/weekly.ts';
import { missionTargets, TARGETS, type TargetsReport } from '../src/missions/targets.ts';

describe('which week is due, and its words', () => {
  test('a week is due once it has ended and the hour has come', () => {
    assert.equal(mondayOf(new Date('2027-01-06T12:00:00Z')).toISOString(), '2027-01-04T00:00:00.000Z', 'a Wednesday');
    assert.equal(mondayOf(new Date('2027-01-10T23:59:00Z')).toISOString(), '2027-01-04T00:00:00.000Z', 'a Sunday');
    assert.equal(mondayOf(new Date('2027-01-04T00:00:00Z')).toISOString(), '2027-01-04T00:00:00.000Z', 'a Monday');
    assert.equal(weekDue(new Date('2027-01-04T02:59:00Z'), 3), null, 'before the hour on Monday');
    assert.equal(weekDue(new Date('2027-01-04T03:00:00Z'), 3), '2026-12-28');
    assert.equal(weekDue(new Date('2027-01-08T10:00:00Z'), 3), '2026-12-28', 'later that week, still last week');
    assert.equal(reportHourUtc({}), 3);
    assert.equal(reportHourUtc({ MFARM_WEEKLY_REPORT_HOUR_UTC: '0' }), 0);
    assert.equal(reportHourUtc({ MFARM_WEEKLY_REPORT_HOUR_UTC: '24' }), 3);
    assert.equal(reportHourUtc({ MFARM_WEEKLY_REPORT_HOUR_UTC: 'nine' }), 3);
  });

  test('the message says each target, its value and whether it was met', () => {
    const report = {
      targets: { ...TARGETS, missionBudgetInr: null },
      weeks: [{
        week: '2026-12-28', partial: false,
        bugs: { drafted: 4, approved: 2, rejected: 1, expired: 1, waiting: 0, precision: 0.667, status: 'missed' },
        replays: { tests: 3, stable: 2, tooFewRuns: 1, ratio: 1, status: 'met' },
        missions: [{ kind: 'build_smoke', finished: 5, p50Minutes: 12, p90Minutes: 20 }],
        ticketTime: { status: 'no_data' },
        cost: { missions: 5, modelInr: 50, modelInrPerMission: 10, deviceMinutesPerMission: 4.2, status: 'no_budget' },
      }],
      realValue: { since: '2026-12-20T00:00:00Z', until: '2027-01-19T00:00:00Z', approved: 2, alreadyKnown: 1, foundByMfarm: 1, status: 'in_progress' },
      unattended: { status: 'not_measured', words: '' },
      weeksOfResults: 1,
    } as TargetsReport;
    const text = weeklyText(report, '2026-12-28');
    assert.match(text, /^\*MFARM shadow mode, week of 28 Dec 2026\.\*/);
    assert.match(text, /❌ Drafted bugs approved \(target 70%\): 67%, 2 of 3; 1 expired unjudged, missed/);
    assert.match(text, /✅ Saved tests passing 3 of 3 with no model \(target 90%\): 2 of 2, met/);
    assert.match(text, /• Ticket missions under 30 minutes: nothing to measure/);
    assert.match(text, /• Model cost per mission: ₹10\.00 over 5, 4\.2 device min each, no budget agreed/);
    assert.match(text, /• Other missions: 5 build smoke \(p50 12 min\)/);
    assert.match(text, /• Bugs people missed in the first 30 days \(target 3\): 1 of 2 approved \(1 already known\), month not over/);
    assert.match(text, /Complete weeks of results in a row: 1 of the 4 before any autonomy\./);
    assert.doesNotMatch(text, /undefined|null|NaN/);
  });
});

const PASSWORD = 'correct horse battery staple';
// A made-up value of a bot token's shape.
const TOKEN = 'xoxb-made-up-for-tests-0000000000';
const CHANNEL = 'C0TESTREPORTS';
let app: FastifyInstance;
let pem: string;
let fake: http.Server;
const A = { id: '', cookie: '', csrf: '' };
const as = (who: { cookie: string; csrf: string }) => ({ cookie: who.cookie, 'x-mfarm-csrf': who.csrf });

/** What the fake Slack was asked, and how it answers the next post. */
const slack = {
  calls: [] as Array<{ method: string; auth: string | undefined; body: any; query: URLSearchParams }>,
  posted: [] as Array<{ ts: string; channel: string; text: string; metadata: any }>,
  next: 'ok' as 'ok' | 'write-then-502' | 'invalid_auth',
};

function startFake(): Promise<string> {
  fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x');
      const method = url.pathname.split('/').pop()!;
      const body = raw ? JSON.parse(raw) : null;
      slack.calls.push({ method, auth: req.headers.authorization, body, query: url.searchParams });
      const send = (status: number, json: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
      if (method === 'chat.postMessage') {
        if (slack.next === 'invalid_auth') return send(200, { ok: false, error: 'invalid_auth' });
        const ts = `1767000000.${String(slack.posted.length + 1).padStart(6, '0')}`;
        slack.posted.push({ ts, channel: body.channel, text: body.text, metadata: body.metadata });
        if (slack.next === 'write-then-502') { slack.next = 'ok'; return send(502, { error: 'bad gateway' }); }
        return send(200, { ok: true, channel: body.channel, ts });
      }
      if (method === 'conversations.history') {
        return send(200, { ok: true, messages: slack.posted.filter((p) => p.channel === url.searchParams.get('channel'))
          .map((p) => ({ ts: p.ts, text: p.text, metadata: p.metadata })) });
      }
      send(200, { ok: false, error: 'unknown_method' });
    });
  });
  return new Promise((r) => fake.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(fake.address() as AddressInfo).port}/api`)));
}

async function signIn(email: string) {
  const res = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email, password: PASSWORD } });
  assert.equal(res.statusCode, 200, res.body);
  const raw = String([res.headers['set-cookie']].flat()[0]);
  return { cookie: `mfarm_session=${cookieValue(raw, 'mfarm_session')}`, csrf: res.json().csrfToken as string };
}

async function slackConnection(channel: string | null = CHANNEL, token = true) {
  const made = await app.inject({ method: 'POST', url: '/v1/integrations', headers: as(A), payload: { provider: 'slack', label: 'Reports' } });
  assert.equal(made.statusCode, 201, made.body);
  const id = made.json().integration.id as string;
  if (token) assert.equal((await app.inject({ method: 'PUT', url: `/v1/integrations/${id}/credentials/token`, headers: as(A), payload: { value: TOKEN } })).statusCode, 200);
  if (channel) {
    const p = await app.inject({ method: 'PATCH', url: `/v1/integrations/${id}`, headers: as(A), payload: { reports: { channel } } });
    assert.equal(p.statusCode, 200, p.body);
    assert.deepEqual(p.json().integration.reports, { channel });
  }
  return id;
}

const rowsOf = (connectionId: string) => withSystem(async (c) => (await c.query<{ dedupe_key: string; state: string; external_id: string | null; last_category: string | null; payload: any }>(
  'SELECT dedupe_key, state, external_id, last_category, payload FROM integration_outbox WHERE connection_id = $1 ORDER BY created_at', [connectionId])).rows);

/** Send until the connection's rows settle; the server's own timer may get there first. */
async function settled(connectionId: string) {
  for (let i = 0; i < 100; i++) {
    await sendDue({ signingKeyPem: pem });
    const rows = await rowsOf(connectionId);
    if (rows.length && rows.every((r) => r.state === 'sent' || r.state === 'dead' || r.last_category)) return rows;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('the report never settled');
}

/** Only this test's org: other files' Slack connections must not be touched. */
async function others(): Promise<void> {
  await withSystem((c) => c.query(
    `UPDATE integration_connections SET status = 'disabled' WHERE provider = 'slack' AND org_id <> $1 AND status = 'active'`, [A.id]));
}

// A Monday after the hour: last week is due.
const NOW = (() => { const m = mondayOf(new Date()); return new Date(m.getTime() + 7 * 86_400_000 + 4 * 3_600_000); })();
const WEEK = weekDue(NOW, 3)!;

before(async () => {
  process.env.MFARM_SLACK_API_URL = await startFake();
  app = await buildServer({ logger: false, loginRateLimitMax: 10_000 });
  pem = app.signingKey.privateKeyPem;
  A.id = (await withSystem((c) => c.query<{ id: string }>(
    `INSERT INTO orgs (slug, name, max_concurrent) VALUES ($1, 'Weekly', 5) RETURNING id`, [`weekly-${randomUUID()}`]))).rows[0]!.id;
  const email = `weekly-${randomUUID()}@example.test`;
  await upsertUser(email, PASSWORD, A.id, 'admin');
  Object.assign(A, await signIn(email));
  await others();
});

after(async () => {
  delete process.env.MFARM_SLACK_API_URL;
  resetOutbox();
  await withSystem((c) => c.query('DELETE FROM orgs WHERE id = $1', [A.id]));
  await app?.close();
  await new Promise<void>((r) => fake.close(() => r()));
  await closePools();
});

describe('the weekly report in Slack', () => {
  test('only Slack names a channel for reports, and null stops it', async () => {
    const lin = await app.inject({ method: 'POST', url: '/v1/integrations', headers: as(A), payload: { provider: 'linear', label: 'Not Slack' } });
    const res = await app.inject({ method: 'PATCH', url: `/v1/integrations/${lin.json().integration.id}`, headers: as(A), payload: { reports: { channel: CHANNEL } } });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error.message, /Slack only/);
    const id = await slackConnection();
    const bad = await app.inject({ method: 'PATCH', url: `/v1/integrations/${id}`, headers: as(A), payload: { reports: { channel: '#general' } } });
    assert.equal(bad.statusCode, 400, 'a channel id, not a name');
    const off = await app.inject({ method: 'PATCH', url: `/v1/integrations/${id}`, headers: as(A), payload: { reports: { channel: null } } });
    assert.equal(off.json().integration.reports, null);
    await app.inject({ method: 'DELETE', url: `/v1/integrations/${id}`, headers: as(A) });
    assert.throws(() => slackEndpoint({ MFARM_SLACK_API_URL: 'https://example.com/api' }), /only Slack's API or a loopback/);
  });

  test('a week is posted once, with its key in the message metadata', async () => {
    const id = await slackConnection();
    const noChannel = await slackConnection(null);
    const noToken = await slackConnection(CHANNEL, false);
    assert.equal(await queueWeeklyReports(new Date(mondayOf(NOW).getTime() + 3_600_000)), 0, 'before the hour, nothing');
    assert.equal(await queueWeeklyReports(NOW), 1, 'one connection takes reports and has a token');
    assert.equal(await queueWeeklyReports(NOW), 0, 'a second tick queues nothing');
    assert.equal(await queueWeeklyReports(new Date(NOW.getTime() + 2 * 86_400_000)), 0, 'nor does one later that week');
    assert.equal((await rowsOf(noChannel)).length + (await rowsOf(noToken)).length, 0);

    const [row] = await settled(id);
    assert.equal(row!.state, 'sent');
    assert.equal(row!.dedupe_key, `${WEEKLY_KEY}${WEEK}`);
    const post = slack.calls.filter((c) => c.method === 'chat.postMessage').at(-1)!;
    assert.equal(post.auth, `Bearer ${TOKEN}`);
    assert.equal(post.body.channel, CHANNEL);
    assert.deepEqual(post.body.metadata, { event_type: METADATA_EVENT, event_payload: { key: `${WEEKLY_KEY}${WEEK}` } });
    const expected = weeklyText(await missionTargets(A.id, TARGETS.weeksBeforeAutonomy + 1, process.env, NOW), WEEK);
    assert.equal(post.body.text, expected, 'the same numbers the console shows');
    assert.equal(row!.external_id, `${CHANNEL}/${slack.posted.at(-1)!.ts}`);
    for (const k of [id, noChannel, noToken]) await app.inject({ method: 'DELETE', url: `/v1/integrations/${k}`, headers: as(A) });
  });

  test('a lost answer is found in the channel, not posted again', async () => {
    const id = await slackConnection();
    slack.next = 'write-then-502';
    const before = slack.posted.length;
    assert.equal(await queueWeeklyReports(NOW), 1);
    const [row] = await settled(id);
    if (row!.state !== 'sent') {
      // The first attempt failed as an outage; the retry is due later. Bring it forward and send.
      await withSystem((c) => c.query(`UPDATE integration_outbox SET next_attempt_at = now() WHERE connection_id = $1`, [id]));
      for (let i = 0; i < 50 && (await rowsOf(id))[0]!.state !== 'sent'; i++) await sendDue({ signingKeyPem: pem });
    }
    assert.equal((await rowsOf(id))[0]!.state, 'sent');
    assert.equal(slack.posted.length, before + 1, 'one message, though the farm asked twice');
    assert.ok(slack.calls.some((c) => c.method === 'conversations.history' && c.query.get('channel') === CHANNEL && c.query.get('include_all_metadata') === 'true'));
    await app.inject({ method: 'DELETE', url: `/v1/integrations/${id}`, headers: as(A) });
  });

  test('a refused token stops at once', async () => {
    const id = await slackConnection();
    slack.next = 'invalid_auth';
    assert.equal(await queueWeeklyReports(NOW), 1);
    const [row] = await settled(id);
    assert.equal(row!.last_category, 'auth');
    slack.next = 'ok';
    await app.inject({ method: 'DELETE', url: `/v1/integrations/${id}`, headers: as(A) });
  });
});
