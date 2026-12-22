import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../db.ts';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import { requireTenant } from '../server.ts';
import { clientGone } from '../clientGone.ts';
import { cancelMission, missionModelCostOn, startMission } from '../../missions/engine.ts';
import { missionEvents, subscribeMission, type MissionEvent } from '../../missions/events.ts';

/**
 * MISSIONS (ADR-0056, ADR-0058, migration 075, MFarm Arc P1-2 #300).
 *
 * Only a build smoke test can be started for now: ticket missions wait for P0-7 (#296).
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
});
const stageJson = (s: StageDbRow) => ({
  stage: s.stage, ord: s.ord, state: s.state, decidedBy: s.decided_by, attempts: s.attempts, failureCategory: s.failure_category,
  reason: s.reason, output: s.output, startedAt: s.started_at?.toISOString() ?? null, finishedAt: s.finished_at?.toISOString() ?? null,
  nextAttemptAt: s.state === 'pending' || s.state === 'waiting' ? s.next_attempt_at.toISOString() : null,
});

const MISSION_SQL = `SELECT m.id, m.kind, m.trigger, m.app_package, m.build_id, m.platform, m.region, m.environment, m.state,
  m.summary, m.created_at, m.finished_at, u.email AS created_by_email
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

export async function missionRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: { kind: 'build_smoke'; build: string; environment?: 'staging' | 'unknown'; region?: string } }>('/missions', {
    schema: {
      body: {
        type: 'object', required: ['kind', 'build'], additionalProperties: false,
        properties: {
          kind: { type: 'string', enum: ['build_smoke'] },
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
    const id = await startMission(orgId, {
      kind: 'build_smoke', trigger: 'person', appPackage: build.package_name, buildId: build.id, platform: build.platform,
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
