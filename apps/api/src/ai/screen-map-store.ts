import { withTenant } from '../db.ts';
import { buildScreenMap, type MapRun, type MapStep } from './screen-map.ts';
import { redact, secretsIn } from './secrets.ts';

/**
 * A BUILD'S SCREEN MAP, READ FROM THE DATABASE (E3.1): every AI run on it, through its app's merges.
 * Shared by the screen map routes and the runner, which steers an exploration with it (E3.4).
 */

/** Runs in one map at most: a build explored by ten personas a few times over. */
const MAP_RUNS = 100;

/** The package a build is of, or null when the org has no such build. */
export async function packageOf(orgId: string, build: string): Promise<string | null> {
  return withTenant(orgId, async (c) => (await c.query<{ package_name: string }>(
    'SELECT package_name FROM app_builds WHERE org_id = $1 AND id = $2', [orgId, build])).rows[0]?.package_name ?? null);
}

export interface MergeRow { id: string; alias: string; into_screen: string }

export async function mergesOf(orgId: string, pkg: string): Promise<MergeRow[]> {
  return withTenant(orgId, async (c) => (await c.query<MergeRow>(
    'SELECT id, alias, into_screen FROM ai_screen_merges WHERE org_id = $1 AND app_package = $2 ORDER BY created_at',
    [orgId, pkg])).rows);
}

/** One build's map: every AI run on it, through the app's merges. Null when the org has no such build. */
export async function mapOfBuild(orgId: string, build: string) {
  const pkg = await packageOf(orgId, build);
  if (!pkg) return null;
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

