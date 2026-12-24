import { withTenant } from '../db.ts';
import { crossCheck, type Profile, type ProfiledScreen } from './cross-checks.ts';
import type { ScreenLayout } from './signals.ts';

/**
 * THE CROSS-PERSONA CHECKS, RUN OVER A BUILD (E3.4), after any exploration or crawl on it ends: the
 * steps of its finished runs that kept a screen's layout, each with the phone it was seen on, compared
 * by `crossCheck`. A finding not already kept is written as a step of its run — a `report_issue` by
 * rule, on the screenshot of the step that saw the screen — and a finding row with `measured` evidence,
 * exactly as a persona's own would be. Run again, it adds nothing it has already added.
 */

/** Steps read at most: a hundred runs of new screens. */
const MAX_STEPS = 4000;

interface Row {
  ai_run_id: string; n: number; screen: string; layout: ScreenLayout; shot: string | null;
  mode: string; persona: { name?: string; settings?: Profile } | null;
}

/** `ending`: a run whose steps are all recorded but which is not marked ended yet; it is compared too. */
export async function crossCheckBuild(orgId: string, buildId: string, ending: string | null = null): Promise<number> {
  return withTenant(orgId, async (c) => {
    // One build at a time: two runs ending together would both number the same step.
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`cross:${buildId}`]);
    const rows = (await c.query<Row>(
      `SELECT st.ai_run_id, st.n, st.signals->>'screen' AS screen, st.signals->'layout' AS layout,
              st.screenshot_sha256 AS shot, r.mode, r.persona
         FROM ai_steps st JOIN ai_runs r ON r.id = st.ai_run_id JOIN sessions s ON s.id = r.session_id
        WHERE r.org_id = $1 AND s.app_build_id = $2 AND (r.status IN ('explored', 'passed', 'failed') OR r.id = $3)
          AND st.signals ? 'layout' AND st.signals ? 'screen'
        ORDER BY r.created_at, st.n LIMIT ${MAX_STEPS}`, [orgId, buildId, ending])).rows;
    const screens: ProfiledScreen[] = rows.map((r) => ({
      runId: r.ai_run_id, stepN: r.n, screen: r.screen, layout: r.layout,
      profile: r.mode === 'explore' ? (r.persona?.settings ?? {}) : {},
      who: r.mode === 'crawl' ? 'the crawler' : r.persona?.name ?? 'a task',
    }));
    const found = crossCheck(screens);
    if (!found.length) return 0;
    const kept = new Set((await c.query<{ ai_run_id: string; screen: string; evidence_detail: string }>(
      `SELECT ai_run_id, screen, evidence_detail FROM ai_findings
        WHERE org_id = $1 AND app_build_id = $2 AND evidence = 'measured' AND evidence_detail LIKE 'cross:%'`,
      [orgId, buildId])).rows.map((f) => `${f.ai_run_id}|${f.screen}|${f.evidence_detail.split(' ')[0]}`));
    const shotOf = new Map(rows.map((r) => [`${r.ai_run_id}|${r.n}`, r.shot]));
    const personaOf = new Map(rows.map((r) => [r.ai_run_id, r.mode === 'explore' ? r.persona?.name ?? null : null]));
    let added = 0;
    for (const f of found) {
      const tag = `cross:${f.kind}`;
      if (kept.has(`${f.runId}|${f.screen}|${tag}`)) continue;
      const n = (await c.query<{ n: number }>(
        'SELECT coalesce(max(n), 0) + 1 AS n FROM ai_steps WHERE org_id = $1 AND ai_run_id = $2', [orgId, f.runId])).rows[0]!.n;
      const detail = `${tag} ${f.detail}`.slice(0, 300);
      const input = { title: f.title.slice(0, 200), severity: 'major', expected: f.expected.slice(0, 1000), actual: f.actual.slice(0, 1000) };
      await c.query(
        `INSERT INTO ai_steps (org_id, ai_run_id, n, phase, thought, action, result, screenshot_sha256, element_count,
                               model, price_inr, started_at, duration_ms, signals)
         VALUES ($1, $2, $3, 'verify', $4, $5, 'reported', $6, NULL, 'rule', 0, now(), 0, $7)`,
        [orgId, f.runId, n, `Compared with the same screen on a phone left as it came (step ${f.stepN}).`,
         JSON.stringify({ tool: 'report_issue', input, evidence: { evidence: 'measured', detail } }),
         shotOf.get(`${f.runId}|${f.stepN}`) ?? null, JSON.stringify({ screen: f.screen, fresh: false })],
      );
      await c.query('UPDATE ai_runs SET steps = GREATEST(steps, $3) WHERE org_id = $1 AND id = $2', [orgId, f.runId, n]);
      await c.query(
        `INSERT INTO ai_findings (org_id, ai_run_id, step_n, title, severity, expected, actual, evidence,
                                  evidence_detail, screen, app_build_id, persona_name)
         VALUES ($1,$2,$3,$4,'major',$5,$6,'measured',$7,$8,$9,$10)`,
        [orgId, f.runId, n, input.title, input.expected, input.actual, detail, f.screen, buildId, personaOf.get(f.runId) ?? null],
      );
      kept.add(`${f.runId}|${f.screen}|${tag}`);
      added += 1;
    }
    return added;
  });
}
