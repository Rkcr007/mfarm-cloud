/**
 * A BUILD SMOKE TEST, AS EIGHT STAGES (ADR-0056 §2, MFarm Arc P1-2 #300). The one mission that needs no
 * ticket, and so the one that can run before P0-7 proves the understand and plan stages on real
 * tickets (#296). No model decides anything here: every stage below is a rule, and the only model work
 * is inside the AI runs it queues, under the action policy (ADR-0060).
 *
 *   intake      the build and the app, as recorded
 *   understand  skipped: a build has no ticket to understand
 *   plan        the saved tests that listen for every new build of this package (the smoke floor)
 *   prepare     the readiness check every other door asks (ADR-0044)
 *   author      skipped: every pick is a saved test, so there is nothing to write
 *   execute     one AI run per pick, against THIS build, then re-checked until each has ended
 *   verify      the runs' own verdicts, counted; nothing judged
 *   report      the summary, from the structured results only
 *
 * A ticket mission refuses at `understand` until P0-7, so a row that says `ticket` cannot run half-built.
 */
import { withSystem, withTenant } from '../db.ts';
import { ApiError } from '../http/errors.ts';
import { aiReadiness } from '../ai/readiness.ts';
import { latestPlan } from '../ai/plan-store.ts';
import { queueAiRun } from '../ai/queue.ts';
import type { FailureCategory, StageContext, StageHandler, StageName, StageResult } from './engine.ts';

interface Pick { testId: string; name: string; prompt: string; profile: string; source: 'smoke_floor'; reason: string }
interface RunRef { testId: string; name: string; aiRunId: string }
interface RunResult extends RunRef { status: string; summary: string | null }

const NOTHING = 'nothing to run: no saved test listens for every new build of this app';
const picksOf = (ctx: StageContext): Pick[] => (ctx.outputs.plan?.picks as Pick[] | undefined) ?? [];

/** What a door's refusal (queue.ts, readiness.ts) means for a stage, as one category. */
function categoryOf(blocking: string | null | undefined): FailureCategory {
  switch (blocking) {
    case 'model': return 'model_error';
    case 'devices': return 'infrastructure';
    case 'budget': return 'budget';
    default: return 'environment';
  }
}

const intake: StageHandler = async ({ mission }) => ({
  state: 'done', decidedBy: 'rule',
  reason: `a ${mission.trigger === 'person' ? 'person' : mission.trigger} asked for a smoke test of ${mission.app_package}`,
  output: { trigger: mission.trigger, appPackage: mission.app_package, buildId: mission.build_id, environment: mission.environment },
});

const understand: StageHandler = async ({ mission }) => (mission.kind === 'build_smoke'
  ? { state: 'skipped', reason: 'a build smoke test has no ticket to understand' }
  : { state: 'failed', category: 'script', reason: 'ticket missions wait for P0-7 (#296) to prove this stage on real tickets' });

const plan: StageHandler = async ({ mission }) => {
  const tests = await withTenant(mission.org_id, async (c) => (await c.query<{ id: string; name: string; prompt: string; profile: string }>(
    `SELECT id, name, prompt, profile FROM ai_tests
      WHERE org_id = $1 AND app_package = $2 AND platform = $3 AND run_on_upload AND archived_at IS NULL
      ORDER BY created_at`, [mission.org_id, mission.app_package, mission.platform])).rows);
  const picks: Pick[] = tests.map((t) => ({
    testId: t.id, name: t.name, prompt: t.prompt, profile: t.profile, source: 'smoke_floor',
    reason: 'it is set to run on every new build of this app',
  }));
  return {
    state: 'done', decidedBy: 'rule',
    reason: picks.length ? `${picks.length} saved test${picks.length === 1 ? '' : 's'} run on every new build of ${mission.app_package}` : NOTHING,
    output: { picks },
  };
};

const prepare: StageHandler = async (ctx) => {
  const picks = picksOf(ctx);
  if (!picks.length) return { state: 'skipped', reason: NOTHING };
  const { mission, deps } = ctx;
  const gate = deps.gate();
  const r = await aiReadiness(mission.org_id, { platform: mission.platform, region: mission.region, slots: gate.slots, injected: gate.injected });
  let blocking = r.blocking;
  // A saved test with a route replays it without a model (ADR-0046 phase 2), as queue.ts allows.
  if (blocking === 'model') {
    const routes = await Promise.all(picks.map((p) => latestPlan(mission.org_id, p.testId, p.prompt, mission.platform)));
    if (routes.every(Boolean)) blocking = r.checks.devices.ok ? null : 'devices';
  }
  if (blocking) {
    return { state: 'failed', category: categoryOf(blocking), reason: r.checks[blocking].message };
  }
  return {
    state: 'done', decidedBy: 'rule', reason: 'the model, the devices and the budget are ready',
    output: { devices: { usable: r.checks.devices.usable, ready: r.checks.devices.ready } },
  };
};

const author: StageHandler = async (ctx) => ({
  state: 'skipped',
  reason: picksOf(ctx).length ? 'every pick is a saved test, so there is nothing to write' : NOTHING,
});

const execute: StageHandler = async (ctx) => {
  const { mission, stage, deps } = ctx;
  const recheck = deps.recheckMs ?? 15_000;
  const queued = stage.output?.runs as RunRef[] | undefined;

  if (!queued) {
    const picks = picksOf(ctx);
    if (!picks.length) return { state: 'skipped', reason: NOTHING };
    if (!mission.build_id) return { state: 'failed', category: 'environment', reason: 'the build was deleted before the mission ran it' };
    const runs: RunRef[] = [];
    try {
      for (const p of picks) {
        const aiRunId = await queueAiRun(mission.org_id, {
          prompt: p.prompt, profile: p.profile, platform: mission.platform, region: mission.region,
          appRef: mission.build_id, aiTestId: p.testId, trigger: 'mission', missionId: mission.id,
          createdBy: mission.created_by,
        });
        runs.push({ testId: p.testId, name: p.name, aiRunId });
      }
    } catch (err) {
      // All or nothing: a half-queued smoke test would report on half the app.
      await withTenant(mission.org_id, (c) => c.query(
        `UPDATE ai_runs SET status = 'cancelled', ended_at = now(), stop_reason = 'cancelled'
          WHERE org_id = $1 AND id = ANY($2::uuid[]) AND status = 'queued'`, [mission.org_id, runs.map((r) => r.aiRunId)]));
      const e = err as ApiError & { details?: { blocking?: string } };
      const category: FailureCategory = e.code === 'ai_budget_exhausted' ? 'budget'
        : e.code === 'ai_not_ready' ? categoryOf(e.details?.blocking)
          : e instanceof ApiError ? 'environment' : 'infrastructure';
      return { state: 'failed', category, reason: `could not queue the runs: ${e.message}`.slice(0, 2000) };
    }
    return { state: 'waiting', afterMs: recheck, reason: `${runs.length} run${runs.length === 1 ? '' : 's'} queued`, output: { runs } };
  }

  const rows = await withSystem(async (c) => (await c.query<{ id: string; status: string; summary: string | null }>(
    'SELECT id, status, summary FROM ai_runs WHERE id = ANY($1::uuid[])', [queued.map((r) => r.aiRunId)])).rows);
  const by = new Map(rows.map((r) => [r.id, r]));
  const open = queued.filter((r) => ['queued', 'running'].includes(by.get(r.aiRunId)?.status ?? ''));
  if (open.length) {
    return { state: 'waiting', afterMs: recheck, reason: `${queued.length - open.length} of ${queued.length} runs have ended` };
  }
  const results: RunResult[] = queued.map((r) => ({
    ...r, status: by.get(r.aiRunId)?.status ?? 'error', summary: by.get(r.aiRunId)?.summary ?? null,
  }));
  return { state: 'done', decidedBy: 'rule', reason: `all ${queued.length} runs have ended`, output: { runs: results } };
};

const verify: StageHandler = async (ctx) => {
  const runs = (ctx.outputs.execute?.runs as RunResult[] | undefined) ?? [];
  if (!runs.length) return { state: 'skipped', reason: 'nothing ran' };
  // A bug kept as a test (E4.1) that is still there, or now fixed, is no regression on this build.
  const passed = runs.filter((r) => r.status === 'passed' || r.status === 'bug' || r.status === 'fixed').length;
  const failed = runs.filter((r) => r.status === 'failed').length;
  return {
    state: 'done', decidedBy: 'rule',
    reason: 'each run\'s own verdict, which MFARM checked on the screen; nothing here is judged',
    output: { passed, failed, noVerdict: runs.length - passed - failed },
  };
};

const report: StageHandler = async (ctx) => {
  const runs = (ctx.outputs.execute?.runs as RunResult[] | undefined) ?? [];
  const v = ctx.outputs.verify as { passed: number; failed: number; noVerdict: number } | null | undefined;
  const verdict = !runs.length ? 'error' : v && v.failed > 0 ? 'failed' : v && v.noVerdict > 0 ? 'error' : 'passed';
  const headline = !runs.length ? `Nothing was tested: ${NOTHING}.`
    : verdict === 'passed' ? `All ${runs.length} smoke test${runs.length === 1 ? '' : 's'} passed on this build.`
      : verdict === 'failed' ? `${v!.failed} of ${runs.length} smoke tests failed on this build.`
        : `${v!.noVerdict} of ${runs.length} smoke tests reached no verdict.`;
  return {
    state: 'done', decidedBy: 'rule', reason: headline,
    output: {
      verdict, headline, passed: v?.passed ?? 0, failed: v?.failed ?? 0, noVerdict: v?.noVerdict ?? 0,
      // Each claim cites its run (ADR-0056 §5): the id is the evidence.
      runs: runs.map((r) => ({ test: r.name, testId: r.testId, aiRunId: r.aiRunId, status: r.status })),
    },
  };
};

export const SMOKE_STAGES: Record<StageName, StageHandler> = {
  intake, understand, plan, prepare, author, execute, verify, report,
};

export type { StageResult };
