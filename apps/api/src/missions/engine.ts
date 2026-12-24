/**
 * THE MISSION ENGINE (ADR-0058, migration 075, MFarm Arc P1-2 #300). Rows and a loop, no workflow
 * engine:
 *
 * - a stage runs when every stage before it is done or skipped, its timer (`next_attempt_at`) has come,
 *   and nothing else holds it. It is claimed with FOR UPDATE SKIP LOCKED under a lease, as the AI
 *   runner claims a run, so a second API process would be correct too;
 * - a stage whose lease ran out (its process died) is claimed again, and the attempt is counted;
 * - a stage's result and its new state commit in ONE transaction, fenced by the attempt it was claimed
 *   as, so a stage is either finished with its result or not finished, and a stale claim writes nothing;
 * - a wait is state `waiting` plus the timer: a stage waiting on runs is re-checked, not held open;
 * - a failure has one category and the category decides the retry (§5).
 *
 * The stages themselves are in `smoke.ts`. A stage never decides pass or fail on anything a rule can
 * check, nor a retry: this module does (ADR-0056 §3).
 */
import type { PoolClient, QueryResult } from 'pg';
import { withSystem, withTenant } from '../db.ts';
import type { ModelSlot } from '../ai/provider.ts';
import { INR_PER_USD, modelPrice, providerPriceUsd } from '../ai/pricing.ts';
import {
  missionDuration, missionModelCost, missionsFinished, missionStageDuration, missionStageFailures, missionStages,
} from '../metrics.ts';
import { publish, recordMissionEvent, type MissionEvent } from './events.ts';

export const STAGES = ['intake', 'understand', 'plan', 'prepare', 'author', 'execute', 'verify', 'report'] as const;
export type StageName = typeof STAGES[number];

export const FAILURE_CATEGORIES = [
  'infrastructure', 'driver', 'network', 'app_crash', 'assertion', 'script', 'environment', 'policy_block',
  'model_error', 'budget', 'timeout', 'stale_fence',
] as const;
export type FailureCategory = typeof FAILURE_CATEGORIES[number];

/**
 * ADR-0058 §5: each of these is a finding, not bad luck, and is never retried. `script` is added: a
 * stage's own code that throws the same way on the same input fails the same way the second time.
 */
export const NEVER_RETRIED: ReadonlySet<FailureCategory> = new Set<FailureCategory>([
  'app_crash', 'assertion', 'policy_block', 'budget', 'stale_fence', 'script',
]);
export const MAX_ATTEMPTS = 5;
/** 30 s, doubling, at most 10 minutes. */
export const backoffMs = (attempt: number): number => Math.min(30_000 * 2 ** Math.max(attempt - 1, 0), 10 * 60_000);
/** A stage's own work is short: a long wait is `waiting`, not a held claim. */
const LEASE_SECONDS = 120;

export interface MissionRow {
  id: string; org_id: string; kind: 'build_smoke' | 'ticket' | 'explore' | 'regression'; trigger: string; app_package: string;
  build_id: string | null; platform: 'android' | 'ios'; region: string | null; environment: 'staging' | 'unknown';
  state: string; created_by: string | null;
  /** An explore mission's who and what (E5.1, migration 086); null for every other kind. */
  spec: ExploreMissionSpec | null;
}

/** Who explores and on what brief: persona ids as asked, resolved to snapshots at `plan`. */
export interface ExploreMissionSpec { personas: string[]; brief: 'explore' | 'improve' | 'map'; scheduleId?: string | null }

export interface ClaimedStage {
  mission_id: string; org_id: string; stage: StageName; ord: number; attempts: number;
  output: Record<string, unknown> | null;
  /** The state it was claimed from: `waiting` is a re-check, `running` a lease that ran out. */
  was: 'pending' | 'waiting' | 'running';
}

export type StageResult =
  | { state: 'done'; decidedBy: 'rule' | 'model' | 'person'; reason?: string; output?: Record<string, unknown> }
  | { state: 'skipped'; reason: string }
  /** Look again after `afterMs`, keeping `output` (e.g. the runs it queued). Not a new attempt. */
  | { state: 'waiting'; afterMs: number; reason: string; output?: Record<string, unknown> }
  | { state: 'failed'; category: FailureCategory; reason: string };

export interface EngineDeps {
  /** What a door hands readiness (ADR-0044): the farm's model slots, or a test's injected model. */
  gate: () => { slots: ModelSlot[]; injected: boolean };
  /** How long `execute` waits between looks at its runs. */
  recheckMs?: number;
  log?: { warn: (o: unknown, m: string) => void; info?: (o: unknown, m: string) => void };
}

export interface StageContext {
  mission: MissionRow;
  stage: ClaimedStage;
  /** Every earlier stage's output, by name. */
  outputs: Partial<Record<StageName, Record<string, unknown> | null>>;
  deps: EngineDeps;
}

export type StageHandler = (ctx: StageContext) => Promise<StageResult>;

// ---------------------------------------------------------------- start and cancel

export interface StartInput {
  kind: 'build_smoke' | 'explore' | 'regression';
  trigger: 'person' | 'build' | 'schedule';
  appPackage: string;
  buildId: string;
  platform: 'android' | 'ios';
  region: string | null;
  environment: 'staging' | 'unknown';
  createdBy: string | null;
  /** Required for `explore`, refused for the rest (the database's missions_spec_is_explore). */
  spec?: ExploreMissionSpec | null;
}

/** The mission, its eight stages and its first event, in one transaction. */
export async function startMission(orgId: string, input: StartInput): Promise<string> {
  const { id, event } = await withTenant(orgId, async (c) => {
    const missionId = (await c.query<{ id: string }>(
      `INSERT INTO missions (org_id, kind, trigger, app_package, build_id, platform, region, environment, created_by, spec)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb) RETURNING id`,
      [orgId, input.kind, input.trigger, input.appPackage, input.buildId, input.platform, input.region,
        input.environment, input.createdBy, input.spec ? JSON.stringify(input.spec) : null])).rows[0]!.id;
    await c.query(
      `INSERT INTO mission_stages (mission_id, org_id, stage, ord)
       SELECT $1, $2, s.stage, s.ord FROM unnest($3::text[]) WITH ORDINALITY AS s(stage, ord)`,
      [missionId, orgId, [...STAGES]]);
    const e = await recordMissionEvent(c, {
      orgId, missionId, kind: 'mission_started',
      detail: { kind: input.kind, trigger: input.trigger, appPackage: input.appPackage, buildId: input.buildId, environment: input.environment },
    });
    return { id: missionId, event: e };
  });
  publish([event]);
  return id;
}

/**
 * Stop a mission: its unfinished stages are cancelled and its AI runs asked to stop, the way the
 * console's Cancel asks (a queued run ends at once; a running one at its next step).
 */
export async function cancelMission(orgId: string, id: string): Promise<'cancelled' | 'finished' | 'not_found'> {
  const r = await withTenant(orgId, async (c) => {
    const m = await c.query<{ id: string; kind: string; secs: number }>(
      `UPDATE missions SET state = 'cancelled', finished_at = now() WHERE id = $1 AND state = 'running'
        RETURNING id, kind, extract(epoch FROM finished_at - created_at)::float8 AS secs`, [id]);
    if (!m.rows[0]) {
      const exists = await c.query('SELECT 1 FROM missions WHERE id = $1', [id]);
      return { outcome: exists.rows[0] ? 'finished' as const : 'not_found' as const, events: [], ended: null };
    }
    await c.query(
      `UPDATE mission_stages SET state = 'cancelled', lease_until = NULL, finished_at = now()
        WHERE mission_id = $1 AND state IN ('pending', 'running', 'waiting')`, [id]);
    await c.query(
      `UPDATE ai_runs SET
          status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE status END,
          ended_at = CASE WHEN status = 'queued' THEN now() ELSE ended_at END,
          stop_reason = CASE WHEN status = 'queued' THEN 'cancelled' ELSE stop_reason END,
          cancel_requested_at = COALESCE(cancel_requested_at, now())
        WHERE org_id = $1 AND mission_id = $2 AND status IN ('queued', 'running')`, [orgId, id]);
    const e = await recordMissionEvent(c, { orgId, missionId: id, kind: 'mission_cancelled' });
    // Its runs may take a step more before they stop; this is what they had cost when it ended.
    const cost = await missionModelCostOn(c, id);
    return { outcome: 'cancelled' as const, events: [e], ended: { kind: m.rows[0].kind, outcome: 'cancelled', secs: m.rows[0].secs, costInr: cost.inr } };
  });
  publish(r.events);
  if (r.ended) countMission(r.ended);
  return r.outcome;
}

// ---------------------------------------------------------------- the loop

/** Claim up to `batch` stages whose turn has come. Each claimed stage gets a `stage_started` event. */
export async function claimStages(batch: number): Promise<ClaimedStage[]> {
  const { stages, events } = await withSystem(async (c) => {
    const r = await c.query<ClaimedStage>(
      `WITH due AS (
         SELECT s.mission_id, s.stage, s.state AS was
           FROM mission_stages s JOIN missions m ON m.id = s.mission_id
          WHERE m.state = 'running'
            AND ((s.state IN ('pending', 'waiting') AND s.next_attempt_at <= now())
              OR (s.state = 'running' AND s.lease_until < now()))
            AND NOT EXISTS (SELECT 1 FROM mission_stages p
                             WHERE p.mission_id = s.mission_id AND p.ord < s.ord AND p.state NOT IN ('done', 'skipped'))
          ORDER BY s.next_attempt_at
          LIMIT $1
          FOR UPDATE OF s SKIP LOCKED)
       UPDATE mission_stages s
          SET state = 'running', lease_until = now() + make_interval(secs => $2),
              attempts = s.attempts + CASE WHEN due.was = 'waiting' THEN 0 ELSE 1 END,
              started_at = COALESCE(s.started_at, now())
         FROM due
        WHERE s.mission_id = due.mission_id AND s.stage = due.stage
        RETURNING s.mission_id, s.org_id, s.stage, s.ord, s.attempts, s.output, due.was`,
      [batch, LEASE_SECONDS]);
    const out: MissionEvent[] = [];
    for (const s of r.rows) {
      if (s.was === 'waiting') continue; // a re-check, not a start
      out.push(await recordMissionEvent(c, {
        orgId: s.org_id, missionId: s.mission_id, stage: s.stage, kind: 'stage_started',
        detail: { attempt: s.attempts, ...(s.was === 'running' ? { reclaimed: true } : {}) },
      }));
    }
    return { stages: r.rows, events: out };
  });
  publish(events);
  return stages;
}

const small = (o: Record<string, unknown> | undefined): Record<string, unknown> | undefined =>
  o && JSON.stringify(o).length <= 8_000 ? o : undefined;

// ---------------------------------------------------------------- what it is measured by (P1-10)

interface StageTally { stage: StageName; outcome: 'done' | 'skipped' | 'retry' | 'failed'; category?: FailureCategory; secs?: number }
interface MissionTally { kind: string; outcome: string; secs: number; costInr: number }

function countStage(t: StageTally): void {
  missionStages.inc({ stage: t.stage, outcome: t.outcome });
  if (t.category) missionStageFailures.inc({ category: t.category, outcome: t.outcome === 'retry' ? 'retried' : 'failed' });
  if (t.secs !== undefined && (t.outcome === 'done' || t.outcome === 'failed')) missionStageDuration.observe({ stage: t.stage }, t.secs);
}

function countMission(t: MissionTally): void {
  missionsFinished.inc({ kind: t.kind, outcome: t.outcome });
  missionDuration.observe({ kind: t.kind, outcome: t.outcome }, t.secs);
  missionModelCost.observe({ kind: t.kind }, t.costInr);
}

export interface MissionModelCost {
  /** Rupees at the provider's price: the tokens its runs used, at list price, no margin (ADR-0061 §6). */
  inr: number;
  /** Model calls its runs made. A step taken by rule, or a second action from one call, is not a call. */
  calls: number;
  /** True when a model the price table does not know was priced as its stand-in. */
  estimated: boolean;
}

/** On whichever client the caller holds: the settlement's own transaction, or a tenant's read. */
export async function missionModelCostOn(c: PoolClient, missionId: string): Promise<MissionModelCost> {
  const rows = (await c.query<{ model: string; input: string; output: string; cache_read: string; cache_write: string; calls: string }>(
    `SELECT s.model, sum(s.input_tokens)::text AS input, sum(s.output_tokens)::text AS output,
            sum(s.cache_read_tokens)::text AS cache_read, sum(s.cache_write_tokens)::text AS cache_write,
            count(*) FILTER (WHERE s.input_tokens + s.output_tokens > 0)::text AS calls
       FROM ai_steps s JOIN ai_runs r ON r.id = s.ai_run_id
      WHERE r.mission_id = $1 AND s.model <> 'rule'
      GROUP BY s.model`, [missionId])).rows;
  let usd = 0;
  let calls = 0;
  let estimated = false;
  for (const r of rows) {
    usd += providerPriceUsd(r.model, { input: Number(r.input), output: Number(r.output), cacheRead: Number(r.cache_read), cacheWrite: Number(r.cache_write) });
    calls += Number(r.calls);
    if (!modelPrice(r.model).known) estimated = true;
  }
  return { inr: Math.round(usd * INR_PER_USD * 100) / 100, calls, estimated };
}

/**
 * Write a stage's result, and what it means for the mission, in one transaction. Fenced: only the
 * claim that is still current (same attempt, still running) writes. Returns false when it was not.
 */
export async function settleStage(s: ClaimedStage, result: StageResult): Promise<boolean> {
  const written = await withSystem(async (c) => {
    const events: MissionEvent[] = [];
    const ev = async (kind: MissionEvent['kind'], detail: Record<string, unknown>, stage: string | null = s.stage) =>
      events.push(await recordMissionEvent(c, { orgId: s.org_id, missionId: s.mission_id, stage, kind, detail }));
    const fence = 'mission_id = $1 AND stage = $2 AND state = \'running\' AND attempts = $3';
    const key = [s.mission_id, s.stage, s.attempts];

    let finishMission: { state: 'passed' | 'failed' | 'error'; summary: Record<string, unknown> | null; reason: string } | null = null;
    let updated = 0;
    // What the metrics count once this commits (P1-10). A waiting re-check counts nothing.
    let counted: StageTally | null = null;
    let ended: MissionTally | null = null;
    const secsOf = (q: QueryResult<{ secs: number | null }>) => q.rows[0]?.secs ?? undefined;

    if (result.state === 'done' || result.state === 'skipped') {
      const q = await c.query<{ secs: number | null }>(
        `UPDATE mission_stages SET state = $4, decided_by = $5, reason = $6, output = $7, failure_category = NULL,
                lease_until = NULL, finished_at = now() WHERE ${fence}
          RETURNING extract(epoch FROM finished_at - started_at)::float8 AS secs`,
        [...key, result.state, result.state === 'done' ? result.decidedBy : 'rule', result.reason ?? null,
          result.state === 'done' && result.output ? JSON.stringify(result.output) : null]);
      updated = q.rowCount ?? 0;
      if (updated) {
        counted = { stage: s.stage, outcome: result.state, secs: result.state === 'done' ? secsOf(q) : undefined };
        await ev(result.state === 'done' ? 'stage_done' : 'stage_skipped', result.state === 'done'
          ? { decidedBy: result.decidedBy, reason: result.reason ?? null, output: small(result.output) ?? null }
          : { reason: result.reason });
        if (s.stage === 'report' && result.state === 'done') {
          const verdict = result.output?.verdict;
          finishMission = {
            state: verdict === 'passed' || verdict === 'failed' ? verdict : 'error',
            summary: result.output ?? null, reason: result.reason ?? '',
          };
        }
      }
    } else if (result.state === 'waiting') {
      updated = (await c.query(
        `UPDATE mission_stages SET state = 'waiting', reason = $4, output = COALESCE($5, output), lease_until = NULL,
                next_attempt_at = now() + make_interval(secs => $6::double precision / 1000) WHERE ${fence}`,
        [...key, result.reason, result.output ? JSON.stringify(result.output) : null, result.afterMs])).rowCount ?? 0;
      if (updated && s.was !== 'waiting') await ev('stage_waiting', { reason: result.reason });
    } else {
      const retry = !NEVER_RETRIED.has(result.category) && s.attempts < MAX_ATTEMPTS;
      if (retry) {
        const wait = backoffMs(s.attempts);
        updated = (await c.query(
          `UPDATE mission_stages SET state = 'pending', failure_category = $4, reason = $5, lease_until = NULL,
                  next_attempt_at = now() + make_interval(secs => $6::double precision / 1000) WHERE ${fence}`,
          [...key, result.category, result.reason.slice(0, 2000), wait])).rowCount ?? 0;
        if (updated) {
          counted = { stage: s.stage, outcome: 'retry', category: result.category };
          await ev('stage_retry', { category: result.category, reason: result.reason, attempt: s.attempts, retryInMs: wait });
        }
      } else {
        const q = await c.query<{ secs: number | null }>(
          `UPDATE mission_stages SET state = 'failed', failure_category = $4, reason = $5, lease_until = NULL,
                  finished_at = now() WHERE ${fence}
            RETURNING extract(epoch FROM finished_at - started_at)::float8 AS secs`,
          [...key, result.category, result.reason.slice(0, 2000)]);
        updated = q.rowCount ?? 0;
        if (updated) {
          counted = { stage: s.stage, outcome: 'failed', category: result.category, secs: secsOf(q) };
          await ev('stage_failed', {
            category: result.category, reason: result.reason, attempt: s.attempts,
            retried: !NEVER_RETRIED.has(result.category) ? `gave up after ${s.attempts} attempts` : 'never retried: a finding, not bad luck',
          });
          // What comes after a failed stage has nothing to stand on.
          await c.query(
            `UPDATE mission_stages SET state = 'skipped', reason = $3, decided_by = 'rule', finished_at = now()
              WHERE mission_id = $1 AND ord > $2 AND state = 'pending'`,
            [s.mission_id, s.ord, `the ${s.stage} stage failed`]);
          finishMission = { state: 'error', summary: { verdict: 'error', failedStage: s.stage, category: result.category, reason: result.reason }, reason: result.reason };
        }
      }
    }

    if (finishMission) {
      const m = await c.query<{ kind: string; secs: number }>(
        `UPDATE missions SET state = $2, summary = $3, finished_at = now() WHERE id = $1 AND state = 'running'
          RETURNING kind, extract(epoch FROM finished_at - created_at)::float8 AS secs`,
        [s.mission_id, finishMission.state, JSON.stringify(finishMission.summary)]);
      if (m.rows[0]) {
        await ev('mission_finished', { state: finishMission.state, reason: finishMission.reason }, null);
        const cost = await missionModelCostOn(c, s.mission_id);
        ended = { kind: m.rows[0].kind, outcome: finishMission.state, secs: m.rows[0].secs, costInr: cost.inr };
      }
    }
    return { updated, events, counted, ended };
  });
  publish(written.events);
  if (written.counted) countStage(written.counted);
  if (written.ended) countMission(written.ended);
  return written.updated > 0;
}

/** Every earlier stage's output, and the mission, as a stage reads them. */
async function contextOf(s: ClaimedStage): Promise<{ mission: MissionRow; outputs: StageContext['outputs'] } | null> {
  return withSystem(async (c) => {
    const m = (await c.query<MissionRow>(
      `SELECT id, org_id, kind, trigger, app_package, build_id, platform, region, environment, state, created_by, spec
         FROM missions WHERE id = $1`, [s.mission_id])).rows[0];
    if (!m) return null;
    const rows = (await c.query<{ stage: StageName; output: Record<string, unknown> | null }>(
      'SELECT stage, output FROM mission_stages WHERE mission_id = $1 AND ord < $2', [s.mission_id, s.ord])).rows;
    return { mission: m, outputs: Object.fromEntries(rows.map((r) => [r.stage, r.output])) };
  });
}

/**
 * One turn of the loop: claim what is due, run each stage, settle it. A stage that throws is
 * `infrastructure` (a database blip, a hub that hiccupped), retried by the rules above, never lost.
 */
export async function tickMissions(handlers: Record<StageName, StageHandler>, deps: EngineDeps, batch = 10): Promise<number> {
  const claimed = await claimStages(batch);
  for (const s of claimed) {
    let result: StageResult;
    if (s.attempts > MAX_ATTEMPTS) {
      result = { state: 'failed', category: 'timeout', reason: `claimed ${s.attempts} times without finishing` };
    } else {
      try {
        const ctx = await contextOf(s);
        result = ctx
          ? await handlers[s.stage]({ mission: ctx.mission, stage: s, outputs: ctx.outputs, deps })
          : { state: 'failed', category: 'script', reason: 'the mission is gone' };
      } catch (err) {
        deps.log?.warn({ err, mission: s.mission_id, stage: s.stage }, 'a mission stage threw');
        result = { state: 'failed', category: 'infrastructure', reason: `the ${s.stage} stage could not run: ${(err as Error).message}`.slice(0, 2000) };
      }
    }
    await settleStage(s, result);
  }
  return claimed.length;
}

/** The loop's timer. Never two turns at once in one process; SKIP LOCKED covers two processes. */
export function startMissionLoop(
  handlers: Record<StageName, StageHandler>, deps: EngineDeps, intervalMs: number,
): () => void {
  let busy = false;
  const t = setInterval(() => {
    if (busy) return;
    busy = true;
    void tickMissions(handlers, deps)
      .catch((err: Error) => deps.log?.warn({ err }, 'could not run the mission loop'))
      .finally(() => { busy = false; });
  }, intervalMs);
  t.unref?.();
  return () => clearInterval(t);
}
