import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../db.ts';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import { requireTenant } from '../server.ts';
import { clientGone } from '../clientGone.ts';
import { cancelMission, missionModelCostOn, startMission } from '../../missions/engine.ts';
import { missionEvents, subscribeMission, type MissionEvent } from '../../missions/events.ts';
import { firstNight } from '../../missions/schedule.ts';
import { MAX_TARGET_WEEKS, missionTargets, TARGETS } from '../../missions/targets.ts';
import { resolvePersona } from './ai-personas.ts';

/**
 * MISSIONS (ADR-0056, ADR-0058, migration 075, MFarm Arc P1-2 #300).
 *
 * A build smoke test, a regression (every saved test of the app, P1-8), or an exploration by personas
 * (E5.1, `missions/explore.ts`) — by hand here, or every night by a schedule (`/v1/ai/explore-schedules`,
 * `/v1/ai/regression-schedules`). Ticket missions wait for P0-7 (#296).
 *
 * WHO STARTS ONE: a person signed in to the console, or a `full` key. An `automation` key is what a CI
 * job and an AI run hold; CI gets its own door with OIDC (P1-1, #299), and a run must not start
 * missions. Reading is any principal of the org.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface MissionDbRow {
  id: string; kind: string; trigger: string; app_package: string; build_id: string | null; platform: string;
  region: string | null; environment: string; state: string; summary: Record<string, unknown> | null;
  created_at: Date; finished_at: Date | null; created_by_email: string | null;
  spec: { personas: string[]; brief: string; scheduleId?: string | null } | null;
}
interface StageDbRow {
  stage: string; ord: number; state: string; decided_by: string | null; attempts: number; failure_category: string | null;
  reason: string | null; output: Record<string, unknown> | null; started_at: Date | null; finished_at: Date | null;
  next_attempt_at: Date;
}

const missionJson = (m: MissionDbRow) => ({
  id: m.id, kind: m.kind, trigger: m.trigger, appPackage: m.app_package, buildId: m.build_id, platform: m.platform,
  region: m.region, environment: m.environment, state: m.state, summary: m.summary,
  createdAt: m.created_at.toISOString(), finishedAt: m.finished_at?.toISOString() ?? null, createdBy: m.created_by_email,
  /** An exploration's personas (as asked) and brief, and the schedule that started it; null for the rest. */
  explore: m.spec ? { personas: m.spec.personas, brief: m.spec.brief, scheduleId: m.spec.scheduleId ?? null } : null,
});
const stageJson = (s: StageDbRow) => ({
  stage: s.stage, ord: s.ord, state: s.state, decidedBy: s.decided_by, attempts: s.attempts, failureCategory: s.failure_category,
  reason: s.reason, output: s.output, startedAt: s.started_at?.toISOString() ?? null, finishedAt: s.finished_at?.toISOString() ?? null,
  nextAttemptAt: s.state === 'pending' || s.state === 'waiting' ? s.next_attempt_at.toISOString() : null,
});

const MISSION_SQL = `SELECT m.id, m.kind, m.trigger, m.app_package, m.build_id, m.platform, m.region, m.environment, m.state,
  m.summary, m.created_at, m.finished_at, u.email AS created_by_email, m.spec
  FROM missions m LEFT JOIN users u ON u.id = m.created_by`;

async function readMission(orgId: string, id: string) {
  return withTenant(orgId, async (c) => {
    const m = (await c.query<MissionDbRow>(`${MISSION_SQL} WHERE m.id = $1`, [id])).rows[0];
    if (!m) return null;
    const stages = (await c.query<StageDbRow>(
      `SELECT stage, ord, state, decided_by, attempts, failure_category, reason, output, started_at, finished_at, next_attempt_at
         FROM mission_stages WHERE mission_id = $1 ORDER BY ord`, [id])).rows;
    // At the provider's price, and said to be (ADR-0061 §6): never the AI line's marked-up one.
    const cost = await missionModelCostOn(c, id);
    return { ...missionJson(m), stages: stages.map(stageJson), modelCost: { ...cost, priced: 'provider' as const } };
  });
}

/** Every persona named is a built-in or one of the org's live ones, or the request says which is not. */
async function refuseUnknownPersonas(orgId: string, ids: string[]): Promise<void> {
  for (const id of ids) {
    if (!(await resolvePersona(orgId, id))) {
      throw badRequest(`No persona "${id}": use a built-in's id (builtin:anna …) or one of your live personas' (GET /v1/ai/personas).`);
    }
  }
}

/** Starting or scheduling a mission: a person, or a `full` key — never what a CI job or a run holds. */
function requireStarter(req: Parameters<typeof requireTenant>[0]): { orgId: string; userId: string | null } {
  const { orgId } = requireTenant(req);
  const p = req.principal!;
  if (p.kind === 'tenant' && p.scope !== 'full') {
    throw forbidden('An `automation`-scope key cannot start a mission. Use a `full` key, or start it from the console.');
  }
  return { orgId, userId: p.kind === 'user' ? p.userId : null };
}

interface ScheduleRow {
  id: string; app_package: string; personas: string[]; brief: string; hour_utc: number; enabled: boolean; only_new_builds: boolean;
  last_started_on: Date | string | null; last_mission_id: string | null; last_note: string | null; updated_at: Date;
}
const SCHEDULE_COLUMNS = 'id, app_package, personas, brief, hour_utc, enabled, only_new_builds, last_started_on::text, last_mission_id, last_note, updated_at';
const scheduleJson = (r: ScheduleRow) => ({
  id: r.id, appPackage: r.app_package, personas: r.personas, brief: r.brief, hourUtc: r.hour_utc, enabled: r.enabled,
  onlyNewBuilds: r.only_new_builds, lastStartedOn: r.last_started_on ? String(r.last_started_on) : null,
  lastMissionId: r.last_mission_id, lastNote: r.last_note, updatedAt: r.updated_at.toISOString(),
});

/**
 * NIGHTLY EXPLORATIONS (E5.1, migration 086): one schedule per app, which starts an explore mission
 * once a day at its hour (UTC) on the newest build (`missions/schedule.ts`).
 *
 *   GET    /v1/ai/explore-schedules       this org's, by app
 *   PUT    /v1/ai/explore-schedules       save the app's (one per app: a second PUT replaces it)
 *   DELETE /v1/ai/explore-schedules/:id   stop it; its missions stay
 */
async function scheduleRoutes(app: FastifyInstance): Promise<void> {
  app.get('/ai/explore-schedules', async (req) => {
    const { orgId } = requireTenant(req);
    const rows = await withTenant(orgId, async (c) => (await c.query<ScheduleRow>(
      `SELECT ${SCHEDULE_COLUMNS} FROM explore_schedules WHERE org_id = $1 ORDER BY app_package`, [orgId])).rows);
    return { schedules: rows.map(scheduleJson) };
  });

  app.put<{ Body: { appPackage: string; personas: string[]; brief?: 'explore' | 'improve' | 'map'; hourUtc: number; enabled?: boolean; onlyNewBuilds?: boolean } }>(
    '/ai/explore-schedules', {
      schema: { body: {
        type: 'object', required: ['appPackage', 'personas', 'hourUtc'], additionalProperties: false,
        properties: {
          appPackage: { type: 'string', minLength: 1, maxLength: 255 },
          personas: { type: 'array', minItems: 1, maxItems: 6, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 64 } },
          brief: { type: 'string', enum: ['explore', 'improve', 'map'] },
          hourUtc: { type: 'integer', minimum: 0, maximum: 23 },
          enabled: { type: 'boolean' },
          onlyNewBuilds: { type: 'boolean' },
        },
      } },
    }, async (req) => {
      const { orgId, userId } = requireStarter(req);
      const b = req.body;
      await refuseUnknownPersonas(orgId, b.personas);
      const row = await withTenant(orgId, async (c) => (await c.query<ScheduleRow>(
        // A new schedule whose hour has gone today starts tomorrow; a changed one keeps its last night.
        `INSERT INTO explore_schedules (org_id, app_package, personas, brief, hour_utc, enabled, only_new_builds, last_started_on, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9)
         ON CONFLICT (org_id, app_package) DO UPDATE SET personas = EXCLUDED.personas, brief = EXCLUDED.brief,
           hour_utc = EXCLUDED.hour_utc, enabled = EXCLUDED.enabled, only_new_builds = EXCLUDED.only_new_builds, updated_at = now()
         RETURNING ${SCHEDULE_COLUMNS}`,
        [orgId, b.appPackage, b.personas, b.brief ?? 'explore', b.hourUtc, b.enabled ?? true, b.onlyNewBuilds ?? true,
          firstNight(b.hourUtc, new Date()), userId])).rows[0]!);
      return { schedule: scheduleJson(row) };
    });

  app.delete<{ Params: { id: string } }>('/ai/explore-schedules/:id', async (req, reply) => {
    const { orgId } = requireStarter(req);
    if (!UUID.test(req.params.id)) throw notFound('Schedule');
    const n = await withTenant(orgId, async (c) => (await c.query('DELETE FROM explore_schedules WHERE org_id = $1 AND id = $2', [orgId, req.params.id])).rowCount);
    if (!n) throw notFound('Schedule');
    return reply.code(204).send();
  });
}

interface RegressionScheduleRow {
  id: string; app_package: string; hour_utc: number; enabled: boolean; only_new_builds: boolean;
  last_started_on: Date | string | null; last_mission_id: string | null; last_note: string | null; updated_at: Date;
}
const REGRESSION_COLUMNS = 'id, app_package, hour_utc, enabled, only_new_builds, last_started_on::text, last_mission_id, last_note, updated_at';
const regressionJson = (r: RegressionScheduleRow) => ({
  id: r.id, appPackage: r.app_package, hourUtc: r.hour_utc, enabled: r.enabled, onlyNewBuilds: r.only_new_builds,
  lastStartedOn: r.last_started_on ? String(r.last_started_on) : null, lastMissionId: r.last_mission_id,
  lastNote: r.last_note, updatedAt: r.updated_at.toISOString(),
});

/**
 * NIGHTLY REGRESSIONS (MFarm Arc P1-8 #306, migration 089): one schedule per app, which starts a
 * regression mission (every saved test of the app) once a day at its hour (UTC) on the newest build.
 *
 *   GET    /v1/ai/regression-schedules       this org's, by app
 *   PUT    /v1/ai/regression-schedules       save the app's (a second PUT replaces it)
 *   DELETE /v1/ai/regression-schedules/:id   stop it; its missions stay
 */
async function regressionScheduleRoutes(app: FastifyInstance): Promise<void> {
  app.get('/ai/regression-schedules', async (req) => {
    const { orgId } = requireTenant(req);
    const rows = await withTenant(orgId, async (c) => (await c.query<RegressionScheduleRow>(
      `SELECT ${REGRESSION_COLUMNS} FROM regression_schedules WHERE org_id = $1 ORDER BY app_package`, [orgId])).rows);
    return { schedules: rows.map(regressionJson) };
  });

  app.put<{ Body: { appPackage: string; hourUtc: number; enabled?: boolean; onlyNewBuilds?: boolean } }>('/ai/regression-schedules', {
    schema: { body: {
      type: 'object', required: ['appPackage', 'hourUtc'], additionalProperties: false,
      properties: {
        appPackage: { type: 'string', minLength: 1, maxLength: 255 },
        hourUtc: { type: 'integer', minimum: 0, maximum: 23 },
        enabled: { type: 'boolean' },
        onlyNewBuilds: { type: 'boolean' },
      },
    } },
  }, async (req) => {
    const { orgId, userId } = requireStarter(req);
    const b = req.body;
    const row = await withTenant(orgId, async (c) => (await c.query<RegressionScheduleRow>(
      `INSERT INTO regression_schedules (org_id, app_package, hour_utc, enabled, only_new_builds, last_started_on, created_by)
       VALUES ($1, $2, $3, $4, $5, $6::date, $7)
       ON CONFLICT (org_id, app_package) DO UPDATE SET hour_utc = EXCLUDED.hour_utc, enabled = EXCLUDED.enabled,
         only_new_builds = EXCLUDED.only_new_builds, updated_at = now()
       RETURNING ${REGRESSION_COLUMNS}`,
      [orgId, b.appPackage, b.hourUtc, b.enabled ?? true, b.onlyNewBuilds ?? false, firstNight(b.hourUtc, new Date()), userId])).rows[0]!);
    return { schedule: regressionJson(row) };
  });

  app.delete<{ Params: { id: string } }>('/ai/regression-schedules/:id', async (req, reply) => {
    const { orgId } = requireStarter(req);
    if (!UUID.test(req.params.id)) throw notFound('Schedule');
    const n = await withTenant(orgId, async (c) => (await c.query('DELETE FROM regression_schedules WHERE org_id = $1 AND id = $2', [orgId, req.params.id])).rowCount);
    if (!n) throw notFound('Schedule');
    return reply.code(204).send();
  });
}

export async function missionRoutes(app: FastifyInstance): Promise<void> {
  await scheduleRoutes(app);
  await regressionScheduleRoutes(app);

  app.post<{ Body: {
    kind: 'build_smoke' | 'explore' | 'regression'; build: string; environment?: 'staging' | 'unknown'; region?: string;
    personas?: string[]; brief?: 'explore' | 'improve' | 'map';
  } }>('/missions', {
    schema: {
      body: {
        type: 'object', required: ['kind', 'build'], additionalProperties: false,
        properties: {
          kind: { type: 'string', enum: ['build_smoke', 'explore', 'regression'] },
          personas: { type: 'array', minItems: 1, maxItems: 6, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 64 } },
          brief: { type: 'string', enum: ['explore', 'improve', 'map'] },
          build: { type: 'string', pattern: UUID.source },
          environment: { type: 'string', enum: ['staging', 'unknown'] },
          region: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  }, async (req, reply) => {
    const { orgId } = requireTenant(req);
    const p = req.principal!;
    if (p.kind === 'tenant' && p.scope !== 'full') {
      throw forbidden('An `automation`-scope key cannot start a mission. Use a `full` key, or start it from the console.');
    }
    const build = await withTenant(orgId, async (c) => (await c.query<{ id: string; package_name: string; platform: 'android' | 'ios' }>(
      'SELECT id, package_name, platform FROM app_builds WHERE id = $1', [req.body.build])).rows[0]);
    if (!build) throw notFound('Build');
    if (build.platform !== 'android') throw badRequest('MFarm Arc tests Android builds (ADR-0055).');
    const explore = req.body.kind === 'explore';
    if (explore !== Boolean(req.body.personas)) {
      throw badRequest(explore ? 'An explore mission needs its personas: send personas, e.g. ["builtin:layla"].'
        : 'personas and brief belong to an explore mission: send kind "explore" with them.');
    }
    if (!explore && req.body.brief) throw badRequest('personas and brief belong to an explore mission: send kind "explore" with them.');
    if (explore) await refuseUnknownPersonas(orgId, req.body.personas!);
    const id = await startMission(orgId, {
      kind: req.body.kind, trigger: 'person',
      ...(explore ? { spec: { personas: req.body.personas!, brief: req.body.brief ?? 'explore' } } : {}),
      appPackage: build.package_name, buildId: build.id, platform: build.platform,
      region: req.body.region ?? null, environment: req.body.environment ?? 'unknown',
      createdBy: p.kind === 'user' ? p.userId : null,
    });
    return reply.code(201).send({ mission: await readMission(orgId, id) });
  });

  app.get<{ Querystring: { limit?: string } }>('/missions', async (req) => {
    const { orgId } = requireTenant(req);
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw badRequest('limit is between 1 and 200.');
    const rows = await withTenant(orgId, async (c) => (await c.query<MissionDbRow>(
      `${MISSION_SQL} ORDER BY m.created_at DESC LIMIT $1`, [limit])).rows);
    return { missions: rows.map(missionJson) };
  });

  // Shadow mode's targets, week by week (Arc P2-1, #310): read-only, from what the farm already keeps.
  app.get<{ Querystring: { weeks?: string } }>('/missions/targets', async (req) => {
    const { orgId } = requireTenant(req);
    const weeks = req.query.weeks === undefined ? TARGETS.weeksBeforeAutonomy + 1 : Number(req.query.weeks);
    if (!Number.isInteger(weeks) || weeks < 1 || weeks > MAX_TARGET_WEEKS) throw badRequest(`weeks is between 1 and ${MAX_TARGET_WEEKS}.`);
    return { targets: await missionTargets(orgId, weeks) };
  });

  app.get<{ Params: { id: string } }>('/missions/:id', async (req) => {
    const { orgId } = requireTenant(req);
    if (!UUID.test(req.params.id)) throw notFound('Mission');
    const mission = await readMission(orgId, req.params.id);
    if (!mission) throw notFound('Mission');
    return { mission };
  });

  app.post<{ Params: { id: string } }>('/missions/:id/cancel', async (req) => {
    const { orgId } = requireTenant(req);
    const p = req.principal!;
    if (p.kind === 'tenant' && p.scope !== 'full') throw forbidden('An `automation`-scope key cannot cancel a mission.');
    if (!UUID.test(req.params.id)) throw notFound('Mission');
    const r = await cancelMission(orgId, req.params.id);
    if (r === 'not_found') throw notFound('Mission');
    if (r === 'finished') throw conflict('mission_finished', 'This mission has already finished.');
    return { mission: await readMission(orgId, req.params.id) };
  });

  /**
   * The mission's events, live, with the backlog first (ADR-0058 §7). Read BEFORE subscribing, so an
   * event can be sent twice (visible, harmless) but never lost. `clientGone`, never
   * `req.raw.destroyed`, which is true at the first await of a healthy request (runs.ts).
   */
  app.get<{ Params: { id: string } }>('/missions/:id/events', async (req, reply) => {
    const { orgId } = requireTenant(req);
    if (!UUID.test(req.params.id)) throw notFound('Mission');
    const exists = await withTenant(orgId, (c) => c.query('SELECT 1 FROM missions WHERE id = $1', [req.params.id]));
    if (!exists.rows[0]) throw notFound('Mission');
    const gone = clientGone(reply);
    const backlog = await missionEvents(orgId, req.params.id);

    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no',
    });
    let last = 0;
    const send = (e: MissionEvent) => {
      if (gone() || e.id <= last) return; // the overlap between the backlog and the live stream
      last = e.id;
      reply.raw.write(`id: ${e.id}\nevent: ${e.kind}\ndata: ${JSON.stringify(e)}\n\n`);
    };
    for (const e of backlog) send(e);
    const unsubscribe = subscribeMission(req.params.id, send);
    if (!unsubscribe) {
      reply.raw.write('event: error\ndata: {"message":"too many watchers for this mission"}\n\n');
      reply.raw.end();
      return reply;
    }
    const ping = setInterval(() => { if (!gone()) reply.raw.write(': ping\n\n'); }, 25_000);
    ping.unref?.();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearInterval(ping);
      unsubscribe();
    };
    reply.raw.on('close', release);
    return reply;
  });
}
