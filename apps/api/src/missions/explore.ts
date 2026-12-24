/**
 * AN EXPLORATION, AS A MISSION (AI Explore E5.1, ADR-0056 §2, migration 086): the eight stages around
 * one exploration per persona, so a nightly needs nobody to press Run. Every stage is a rule; the only
 * model work is inside the explorations it queues, under the action policy (ADR-0060), as a smoke
 * mission's runs are.
 *
 *   intake      the build, the personas and the brief, as asked (`missions.spec`)
 *   understand  skipped: an exploration has no ticket to understand
 *   plan        each persona resolved to a snapshot NOW (an archived one is dropped, with why)
 *   prepare     the readiness check every other door asks (ADR-0044); an exploration needs the model
 *   author      skipped: a persona explores, so there is nothing to write
 *   execute     one exploration per persona against THIS build, re-checked until each has ended
 *   verify      what they found, counted: explorations, findings, scores; nothing judged
 *   report      the findings and the scores, and the build before it, for the compare card (E4.3)
 *
 * An exploration has no pass or fail (ADR-0064), so neither has its mission: `passed` says every
 * exploration RAN, `error` that one did not. Whether the app is any good is in the findings.
 */
import { withSystem, withTenant } from '../db.ts';
import { ApiError } from '../http/errors.ts';
import { aiReadiness } from '../ai/readiness.ts';
import { defaultExplorePrompt } from '../ai/explore.ts';
import { personaJson } from '../ai/personas.ts';
import { queueAiRun } from '../ai/queue.ts';
import { resolvePersona } from '../http/routes/ai-personas.ts';
import type { ExploreMissionSpec, FailureCategory, StageHandler, StageName } from './engine.ts';

interface Pick { persona: Record<string, unknown>; id: string; name: string }
interface RunRef { personaId: string; persona: string; aiRunId: string }
interface RunResult extends RunRef { status: string; score: number | null; findings: number }

const NOBODY = 'nobody to explore: none of the personas asked for is live';
const picksOf = (outputs: Partial<Record<StageName, Record<string, unknown> | null>>): Pick[] =>
  (outputs.plan?.picks as Pick[] | undefined) ?? [];

function categoryOf(blocking: string | null | undefined): FailureCategory {
  switch (blocking) {
    case 'model': return 'model_error';
    case 'devices': return 'infrastructure';
    case 'budget': return 'budget';
    default: return 'environment';
  }
}

const specOf = (spec: ExploreMissionSpec | null): ExploreMissionSpec => spec ?? { personas: [], brief: 'explore' };

const intake: StageHandler = async ({ mission }) => {
  const spec = specOf(mission.spec);
  return {
    state: 'done', decidedBy: 'rule',
    reason: `${mission.trigger === 'schedule' ? 'the nightly schedule' : `a ${mission.trigger}`} asked for ${spec.personas.length} `
      + `persona${spec.personas.length === 1 ? '' : 's'} to explore ${mission.app_package} (brief “${spec.brief}”)`,
    output: { trigger: mission.trigger, appPackage: mission.app_package, buildId: mission.build_id, ...spec },
  };
};

const understand: StageHandler = async () => ({ state: 'skipped', reason: 'an exploration has no ticket to understand' });

const plan: StageHandler = async ({ mission }) => {
  const spec = specOf(mission.spec);
  const picks: Pick[] = [];
  const dropped: string[] = [];
  for (const id of spec.personas) {
    const p = await resolvePersona(mission.org_id, id);
    if (p) picks.push({ persona: { ...personaJson(p) }, id: p.id, name: p.name });
    else dropped.push(id);
  }
  return {
    state: 'done', decidedBy: 'rule',
    reason: picks.length
      ? `${picks.map((p) => p.name).join(', ')}${dropped.length ? `; ${dropped.length} no longer live, dropped` : ''}`
      : NOBODY,
    output: { picks, dropped },
  };
};

const prepare: StageHandler = async ({ mission, outputs, deps }) => {
  if (!picksOf(outputs).length) return { state: 'skipped', reason: NOBODY };
  const gate = deps.gate();
  const r = await aiReadiness(mission.org_id, { platform: mission.platform, region: mission.region, slots: gate.slots, injected: gate.injected });
  // No route to replay: a persona decides every step, so an exploration needs the model.
  if (r.blocking) return { state: 'failed', category: categoryOf(r.blocking), reason: r.checks[r.blocking].message };
  return {
    state: 'done', decidedBy: 'rule', reason: 'the model, the devices and the budget are ready',
    output: { devices: { usable: r.checks.devices.usable, ready: r.checks.devices.ready } },
  };
};

const author: StageHandler = async ({ outputs }) => ({
  state: 'skipped', reason: picksOf(outputs).length ? 'a persona explores, so there is nothing to write' : NOBODY,
});

const execute: StageHandler = async ({ mission, stage, outputs, deps }) => {
  const recheck = deps.recheckMs ?? 15_000;
  const queued = stage.output?.runs as RunRef[] | undefined;
  const spec = specOf(mission.spec);

  if (!queued) {
    const picks = picksOf(outputs);
    if (!picks.length) return { state: 'skipped', reason: NOBODY };
    if (!mission.build_id) return { state: 'failed', category: 'environment', reason: 'the build was deleted before the mission explored it' };
    const runs: RunRef[] = [];
    try {
      for (const p of picks) {
        const aiRunId = await queueAiRun(mission.org_id, {
          prompt: defaultExplorePrompt(p.name, spec.brief), platform: mission.platform, region: mission.region,
          appRef: mission.build_id, trigger: 'mission', missionId: mission.id, createdBy: mission.created_by,
          explore: { persona: p.persona, brief: spec.brief },
        });
        runs.push({ personaId: p.id, persona: p.name, aiRunId });
      }
    } catch (err) {
      // All or nothing, as a smoke mission: half the personas is not the exploration that was asked for.
      await withTenant(mission.org_id, (c) => c.query(
        `UPDATE ai_runs SET status = 'cancelled', ended_at = now(), stop_reason = 'cancelled'
          WHERE org_id = $1 AND id = ANY($2::uuid[]) AND status = 'queued'`, [mission.org_id, runs.map((r) => r.aiRunId)]));
      const e = err as ApiError & { details?: { blocking?: string } };
      const category: FailureCategory = e.code === 'ai_budget_exhausted' ? 'budget'
        : e.code === 'ai_not_ready' ? categoryOf(e.details?.blocking)
          : e instanceof ApiError ? 'environment' : 'infrastructure';
      return { state: 'failed', category, reason: `could not queue the explorations: ${e.message}`.slice(0, 2000) };
    }
    return { state: 'waiting', afterMs: recheck, reason: `${runs.length} exploration${runs.length === 1 ? '' : 's'} queued`, output: { runs } };
  }

  const rows = await withSystem(async (c) => (await c.query<{ id: string; status: string; score: number | null; findings: number }>(
    `SELECT r.id, r.status, r.score, (SELECT count(*)::int FROM ai_findings f WHERE f.ai_run_id = r.id) AS findings
       FROM ai_runs r WHERE r.id = ANY($1::uuid[])`, [queued.map((r) => r.aiRunId)])).rows);
  const by = new Map(rows.map((r) => [r.id, r]));
  const open = queued.filter((r) => ['queued', 'running'].includes(by.get(r.aiRunId)?.status ?? ''));
  if (open.length) return { state: 'waiting', afterMs: recheck, reason: `${queued.length - open.length} of ${queued.length} explorations have ended` };
  const results: RunResult[] = queued.map((r) => {
    const row = by.get(r.aiRunId);
    return { ...r, status: row?.status ?? 'error', score: row?.score ?? null, findings: row?.findings ?? 0 };
  });
  return { state: 'done', decidedBy: 'rule', reason: `all ${queued.length} explorations have ended`, output: { runs: results } };
};

const verify: StageHandler = async ({ outputs }) => {
  const runs = (outputs.execute?.runs as RunResult[] | undefined) ?? [];
  if (!runs.length) return { state: 'skipped', reason: 'nothing ran' };
  const explored = runs.filter((r) => r.status === 'explored').length;
  const scores = runs.map((r) => r.score).filter((s): s is number => Number.isInteger(s));
  return {
    state: 'done', decidedBy: 'rule',
    reason: 'what each persona found, counted; an exploration has no verdict to check',
    output: {
      explored, notExplored: runs.length - explored, findings: runs.reduce((n, r) => n + r.findings, 0),
      meanScore: scores.length ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10 : null,
    },
  };
};

const report: StageHandler = async ({ mission, outputs }) => {
  const runs = (outputs.execute?.runs as RunResult[] | undefined) ?? [];
  const v = outputs.verify as { explored: number; notExplored: number; findings: number; meanScore: number | null } | null | undefined;
  // The build before this one, for the console's side by side (E4.3): the same app, uploaded earlier.
  const before = mission.build_id ? await withTenant(mission.org_id, async (c) => (await c.query<{ id: string }>(
    `SELECT b.id FROM app_builds b, app_builds me
      WHERE me.id = $1 AND b.org_id = me.org_id AND b.package_name = me.package_name AND b.platform = me.platform
        AND b.created_at < me.created_at
      ORDER BY b.created_at DESC LIMIT 1`, [mission.build_id])).rows[0]?.id ?? null) : null;
  const verdict = !runs.length || (v && v.notExplored > 0) ? 'error' : 'passed';
  const headline = !runs.length ? `Nothing was explored: ${NOBODY}.`
    : v!.notExplored > 0 ? `${v!.notExplored} of ${runs.length} explorations did not finish; ${v!.findings} finding${v!.findings === 1 ? '' : 's'} so far.`
      : `${runs.length} persona${runs.length === 1 ? '' : 's'} explored this build: ${v!.findings} finding${v!.findings === 1 ? '' : 's'}`
        + `${v!.meanScore !== null ? `, a mean score of ${v!.meanScore}/10` : ''}.`;
  return {
    state: 'done', decidedBy: 'rule', reason: headline,
    output: {
      verdict, headline, explored: v?.explored ?? 0, findings: v?.findings ?? 0, meanScore: v?.meanScore ?? null, previousBuild: before,
      // Each claim cites its run (ADR-0056 §5).
      runs: runs.map((r) => ({ persona: r.persona, aiRunId: r.aiRunId, status: r.status, score: r.score, findings: r.findings })),
    },
  };
};

export const EXPLORE_STAGES: Record<StageName, StageHandler> = {
  intake, understand, plan, prepare, author, execute, verify, report,
};
