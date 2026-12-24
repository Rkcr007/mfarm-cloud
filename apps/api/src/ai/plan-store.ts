import { createHash } from 'node:crypto';
import { withTenant } from '../db.ts';
import { compilePlan, type PlanStep, type RecordedStep, type RunPlan } from './plan.ts';
import { carryChecks, guarded, isChecks, type CheckResult, type CheckVerdict, type RouteCheck } from './checks.ts';
import type { PoolClient } from 'pg';

/**
 * Where saved routes are kept (migration 065) — apart from `plan.ts`, which is pure, so the agent loop
 * that replays a route never imports the database.
 */

/**
 * SQL: whether a route exists for the run or test row aliased `alias` (its `ai_test_id` or `id`,
 * `prompt` and `platform`). Tasks are stored trimmed (queue.ts, the tests route), so hashing the stored
 * text in SQL gives what `promptSha` gives in JS — one definition of "this task's route" on both sides.
 */
export function hasRouteSql(alias: string, testIdColumn = 'ai_test_id'): string {
  return `EXISTS (SELECT 1 FROM ai_test_plans p JOIN ai_tests rt ON rt.id = p.ai_test_id
           WHERE p.ai_test_id = ${alias}.${testIdColumn} AND rt.replay
             AND p.platform = ${alias}.platform
             AND p.prompt_sha256 = encode(sha256(convert_to(${alias}.prompt, 'UTF8')), 'hex'))`;
}

/** A plan belongs to the words it was written for: an edited test's old route is not replayed. */
export function promptSha(prompt: string): string {
  return createHash('sha256').update(prompt.trim()).digest('hex');
}

/**
 * The newest route for this test, task and platform — or null, and the model drives from step one. A
 * test set never to replay (`ai_tests.replay`, 066) has none to replay, whatever it has kept.
 */
export async function latestPlan(
  orgId: string, testId: string, prompt: string, platform: 'android' | 'ios',
): Promise<RunPlan | null> {
  return withTenant(orgId, async (c) => {
    const { rows } = await c.query<{ id: string; version: number; steps: PlanStep[]; expect: string; checks: RouteCheck[] }>(
      `SELECT p.id, p.version, p.steps, p.expect, p.checks FROM ai_test_plans p JOIN ai_tests t ON t.id = p.ai_test_id
        WHERE p.org_id = $1 AND p.ai_test_id = $2 AND p.platform = $3 AND p.prompt_sha256 = $4 AND t.replay
        ORDER BY p.version DESC LIMIT 1`,
      [orgId, testId, platform, promptSha(prompt)],
    );
    return rows[0] ?? null;
  });
}

/**
 * After a run of a saved test passes (or ends `bug` / `fixed`, E4.1): keep its route as the next
 * version — unless it replayed an existing one without the model (nothing new was learned), or it
 * cannot be replayed for certain. Every check of the version it ran is carried (`carryChecks`: never
 * dropped, never weakened); a `fixed` run turns its known bugs into guards, and is written as a new
 * version even when it only replayed — the route did not change, what it guards did.
 * Returns the version written, or null.
 */
export async function keepRoute(
  orgId: string,
  run: { id: string; ai_test_id: string; prompt: string; platform: 'android' | 'ios' },
  judged: { verdict: CheckVerdict; results: CheckResult[] } | null = null,
): Promise<number | null> {
  return withTenant(orgId, async (c) => {
    const prev = (await c.query<{ steps: PlanStep[]; expect: string; checks: unknown }>(
      `SELECT steps, expect, checks FROM ai_test_plans
        WHERE org_id = $1 AND ai_test_id = $2 AND platform = $3 AND prompt_sha256 = $4
        ORDER BY version DESC LIMIT 1`,
      [orgId, run.ai_test_id, run.platform, promptSha(run.prompt)],
    )).rows[0];
    const had = prev && isChecks(prev.checks) ? prev.checks : [];
    const checks = judged?.verdict === 'fixed' ? guarded(had, judged.results) : had;
    const steps = (await c.query<RecordedStep>(
      'SELECT action, result, model FROM ai_steps WHERE org_id = $1 AND ai_run_id = $2 ORDER BY n',
      [orgId, run.id],
    )).rows;
    const replayedOnly = steps.length > 0 && steps.every((s) => s.model === 'replay' || s.model === 'rule');
    if (replayedOnly) {
      if (judged?.verdict !== 'fixed' || !prev) return null;
      return writePlan(c, orgId, run, { steps: prev.steps, expect: prev.expect, checks });
    }
    const plan = compilePlan(steps, { checked: had.length > 0 });
    if (!plan) return null;
    return writePlan(c, orgId, run, { ...plan, checks: carryChecks(checks, []) });
  });
}

/** The next version of a test's route. */
export async function writePlan(
  c: PoolClient, orgId: string,
  run: { id: string | null; ai_test_id: string; prompt: string; platform: 'android' | 'ios' },
  plan: { steps: PlanStep[]; expect: string; checks: RouteCheck[] },
): Promise<number | null> {
  const { rows } = await c.query<{ version: number }>(
    `INSERT INTO ai_test_plans (org_id, ai_test_id, version, prompt_sha256, platform, source_run_id, steps, expect, checks)
     VALUES ($1, $2, (SELECT COALESCE(max(version), 0) + 1 FROM ai_test_plans WHERE ai_test_id = $2),
             $3, $4, $5, $6, $7, $8)
     RETURNING version`,
    [orgId, run.ai_test_id, promptSha(run.prompt), run.platform, run.id, JSON.stringify(plan.steps),
      plan.expect.slice(0, 500), JSON.stringify(plan.checks)],
  );
  return rows[0]?.version ?? null;
}
