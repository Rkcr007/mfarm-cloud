import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../db.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import { requireTenant } from '../server.ts';
import { aimWords, buildScreenMap, diffMaps, type MapRun, type MapStep } from '../../ai/screen-map.ts';
import { redact, secretsIn } from '../../ai/secrets.ts';

/**
 * THE SCREEN MAP (ADR-0064 §5.2, AI Explore E3.1): where every run on a build went, from their steps.
 *
 *   GET    /v1/ai/screen-map?build=<id>          the map of every AI run on that build
 *   POST   /v1/ai/screen-map/merges              { build, alias, into }: "this card is that card"
 *   DELETE /v1/ai/screen-map/merges/:id          split them again
 *   GET    /v1/ai/screen-map/diff?build=&base=   what a build added or changed since another (E3.2)
 *
 * A merge is kept per app (its package), so the next build's map keeps it (migration 081).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SIGNATURE = /^[0-9a-f]{12}$/;

/** Runs in one map at most: a build explored by ten personas a few times over. */
const MAP_RUNS = 100;

function uuid(v: string | undefined, what: string): string {
  if (!v || !UUID.test(v)) throw badRequest(`${what} must be an id.`);
  return v;
}

async function packageOf(orgId: string, build: string): Promise<string> {
  const pkg = await withTenant(orgId, async (c) => (await c.query<{ package_name: string }>(
    'SELECT package_name FROM app_builds WHERE org_id = $1 AND id = $2', [orgId, build])).rows[0]?.package_name);
  if (!pkg) throw notFound('App build');
  return pkg;
}

interface MergeRow { id: string; alias: string; into_screen: string }

async function mergesOf(orgId: string, pkg: string): Promise<MergeRow[]> {
  return withTenant(orgId, async (c) => (await c.query<MergeRow>(
    'SELECT id, alias, into_screen FROM ai_screen_merges WHERE org_id = $1 AND app_package = $2 ORDER BY created_at',
    [orgId, pkg])).rows);
}

/** One build's map: every AI run on it, through the app's merges. */
async function mapOfBuild(orgId: string, build: string) {
  const pkg = await packageOf(orgId, build);
  const merges = await mergesOf(orgId, pkg);
  const { runs, steps } = await withTenant(orgId, async (c) => {
    const runs = (await c.query<{ id: string; prompt: string; mode: string; persona: { name?: string } | null }>(
      `SELECT r.id, r.prompt, r.mode, r.persona FROM ai_runs r JOIN sessions s ON s.id = r.session_id
        WHERE r.org_id = $1 AND s.app_build_id = $2 ORDER BY r.created_at DESC LIMIT ${MAP_RUNS}`, [orgId, build])).rows;
    const steps = runs.length ? (await c.query<{
      ai_run_id: string; n: number; screen: string | null; tool: string | null; result: string | null;
      target: MapStep['target']; size: MapStep['size']; shot: boolean;
    }>(
      `SELECT ai_run_id, n, signals->>'screen' AS screen, action->>'tool' AS tool, result,
              action->'target' AS target, action->'screen' AS size, (screenshot_sha256 IS NOT NULL) AS shot
         FROM ai_steps WHERE org_id = $1 AND ai_run_id = ANY($2::uuid[]) ORDER BY ai_run_id, n`,
      [orgId, runs.map((r) => r.id)])).rows : [];
    return { runs, steps };
  });
  const byRun = new Map<string, MapStep[]>();
  for (const s of steps) {
    const list = byRun.get(s.ai_run_id) ?? [];
    list.push({ n: s.n, screen: s.screen, tool: s.tool, result: s.result, target: s.target, size: s.size,
      screenshotUrl: s.shot ? `/v1/ai/runs/${s.ai_run_id}/steps/${s.n}/screenshot` : null });
    byRun.set(s.ai_run_id, list);
  }
  // Oldest first, so a screen's picture is from the first run that saw it.
  const mapRuns: MapRun[] = [...runs].reverse().map((r) => {
    const secrets = secretsIn(r.prompt);
    // A crawl's lane is the robot's (E3.3): every crawl of a build is one "who", so a persona's
    // unreached list is what the crawler found and they did not.
    const who = r.mode === 'crawl' ? 'Crawler'
      : r.mode === 'explore' && r.persona?.name
      ? r.persona.name
      : `Task: ${(redact(r.prompt, secrets) ?? '').slice(0, 40)}`;
    const list = (byRun.get(r.id) ?? []).map((s) => (s.target
      ? { ...s, target: { ...s.target, text: redact(s.target.text, secrets), label: redact(s.target.label, secrets) } }
      : s));
    return { id: r.id, who, steps: list };
  });
  const map = buildScreenMap(mapRuns, new Map(merges.map((m) => [m.alias, m.into_screen])));
  return { pkg, map, merges, runs: mapRuns.length };
}

export async function aiScreenMapRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: { build?: string } }>('/ai/screen-map', async (req) => {
    const { orgId } = requireTenant(req);
    const build = uuid(req.query.build, 'build');
    const { pkg, map, merges, runs } = await mapOfBuild(orgId, build);
    return {
      build, appPackage: pkg, runs, ...map,
      merges: merges.map((m) => ({ id: m.id, alias: m.alias, into: m.into_screen })),
    };
  });

  /**
   * WHAT `build` ADDED OR CHANGED SINCE `base` (E3.2), from the two maps and no model; and `aim`, the
   * words that point an exploration at it (`aimWords`), or null when nothing changed.
   */
  app.get<{ Querystring: { build?: string; base?: string } }>('/ai/screen-map/diff', async (req) => {
    const { orgId } = requireTenant(req);
    const build = uuid(req.query.build, 'build');
    const base = uuid(req.query.base, 'base');
    if (build === base) throw badRequest('Compare a build with another one.');
    const [head, before] = [await mapOfBuild(orgId, build), await mapOfBuild(orgId, base)];
    if (head.pkg !== before.pkg) throw badRequest(`Those are two apps (${before.pkg}, ${head.pkg}): compare two builds of one.`);
    const diff = diffMaps(before.map, head.map);
    return {
      build, base, appPackage: head.pkg, runs: { build: head.runs, base: before.runs }, ...diff, aim: aimWords(diff),
      // A screen the base reached and this build did not may be gone, or only not visited yet.
      note: diff.notReached.length && head.runs < before.runs
        ? 'This build has had fewer runs than the one it is compared with, so some screens may only not be visited yet.' : null,
    };
  });

  app.post<{ Body: { build?: string; alias?: string; into?: string } }>('/ai/screen-map/merges', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['build', 'alias', 'into'], properties: {
      build: { type: 'string' }, alias: { type: 'string' }, into: { type: 'string' },
    } } },
  }, async (req, reply) => {
    const { orgId } = requireTenant(req);
    const build = uuid(req.body.build, 'build');
    const { alias, into } = req.body;
    if (!SIGNATURE.test(alias ?? '') || !SIGNATURE.test(into ?? '')) throw badRequest('alias and into are screen signatures: 12 hex characters.');
    if (alias === into) throw badRequest('A screen is already itself.');
    const pkg = await packageOf(orgId, build);
    const merges = new Map((await mergesOf(orgId, pkg)).map((m) => [m.alias, m.into_screen]));
    if (merges.has(alias!)) throw conflict('screen_already_merged', 'That screen is already merged into another. Split it first.');
    // Into what `into` is now, so a merge never points at a card that no longer exists; and never
    // into itself by a longer way round.
    let end = into!;
    for (let hops = 0; hops < 8 && merges.has(end); hops++) end = merges.get(end)!;
    if (end === alias) throw badRequest('That would merge the screen into itself.');
    const userId = req.principal?.kind === 'user' ? req.principal.userId : null;
    const row = await withTenant(orgId, async (c) => (await c.query<MergeRow>(
      `INSERT INTO ai_screen_merges (org_id, app_package, alias, into_screen, created_by) VALUES ($1,$2,$3,$4,$5)
       RETURNING id, alias, into_screen`, [orgId, pkg, alias, end, userId])).rows[0]!);
    // Whatever was merged into the alias now goes to where the alias went.
    await withTenant(orgId, (c) => c.query(
      'UPDATE ai_screen_merges SET into_screen = $4 WHERE org_id = $1 AND app_package = $2 AND into_screen = $3',
      [orgId, pkg, alias, end]));
    return reply.code(201).send({ merge: { id: row.id, alias: row.alias, into: row.into_screen } });
  });

  app.delete<{ Params: { id: string } }>('/ai/screen-map/merges/:id', async (req, reply) => {
    const { orgId } = requireTenant(req);
    const id = uuid(req.params.id, 'The merge');
    const gone = await withTenant(orgId, async (c) => (await c.query(
      'DELETE FROM ai_screen_merges WHERE org_id = $1 AND id = $2 RETURNING id', [orgId, id])).rowCount);
    if (!gone) throw notFound('Merge');
    return reply.code(204).send();
  });
}
