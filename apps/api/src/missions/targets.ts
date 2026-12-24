import type { PoolClient } from 'pg';
import { withTenant } from '../db.ts';
import { INR_PER_USD, providerPriceUsd } from '../ai/pricing.ts';

/**
 * SHADOW MODE'S TARGETS, WEEK BY WEEK (MFarm Arc P2-1, #310; the plan's §8).
 *
 * Every mission runs in shadow mode: it tests and reports, and gates nothing. Autonomy is added only
 * after four straight weeks of results against these targets. This reads them from what the farm
 * already keeps, with no model and nothing new recorded, except one answer only a person can give
 * (088, `bug_drafts.already_known`).
 *
 *   bug precision      at least 70% of drafted bugs approved. Approved over JUDGED (approved +
 *                      rejected), by the week the draft was first seen. An expired draft was never judged,
 *                      so it is counted beside the ratio, not in it.
 *   real value         at least 3 bugs in the org's first month of drafts that people missed: approved
 *                      and not marked as already known.
 *   replay stability   at least 90% of saved tests pass 3 of 3 without a model. A test counts in a
 *                      week it ran, once it has a route; its last three finished runs by the week's end
 *                      must pass (or meet their known bug) with no step taken by a model.
 *   mission time       a ticket mission finishes in under 30 minutes (p50 and p90). Every kind's times
 *                      are shown; only `ticket` has a target, and it has no missions until P0-7 (#296).
 *   cost               model cost per mission under an agreed budget: MFARM_MISSION_BUDGET_INR, unset
 *                      until someone agrees one. Device minutes per mission are shown beside it; what a
 *                      device minute costs is the farm's, not the org's (the host rate, ADR-0042).
 *   unattended         14 days without manual fixes: the soak (P2-6, #315), not measured here.
 */

export const TARGETS = Object.freeze({
  bugPrecision: 0.7,
  realValueBugs: 3,
  realValueDays: 30,
  replayStability: 0.9,
  replayRuns: 3,
  ticketMinutes: 30,
  /** How many complete weeks of results come before any autonomy is added. */
  weeksBeforeAutonomy: 4,
});

export const MAX_TARGET_WEEKS = 12;

export type TargetStatus = 'met' | 'missed' | 'no_data' | 'no_budget' | 'in_progress' | 'not_measured';

export interface WeekTargets {
  /** The Monday (UTC) the week starts on, as YYYY-MM-DD. */
  week: string;
  /** The week is still going: its numbers can change. */
  partial: boolean;
  bugs: { drafted: number; approved: number; rejected: number; expired: number; waiting: number; precision: number | null; status: TargetStatus };
  replays: { tests: number; stable: number; tooFewRuns: number; ratio: number | null; status: TargetStatus };
  missions: { kind: string; finished: number; p50Minutes: number; p90Minutes: number }[];
  ticketTime: { status: TargetStatus };
  cost: { missions: number; modelInr: number; modelInrPerMission: number | null; deviceMinutesPerMission: number | null; status: TargetStatus };
}

export interface TargetsReport {
  targets: typeof TARGETS & { missionBudgetInr: number | null };
  weeks: WeekTargets[];
  realValue: { since: string | null; until: string | null; approved: number; alreadyKnown: number; foundByMfarm: number; status: TargetStatus };
  unattended: { status: TargetStatus; words: string };
  /** Complete weeks in a row, ending last week, that had any result at all. */
  weeksOfResults: number;
}

/** The agreed budget per mission, in rupees; null until someone agrees one. */
export function missionBudgetInr(env: NodeJS.ProcessEnv = process.env): number | null {
  const v = Number(env.MFARM_MISSION_BUDGET_INR);
  return env.MFARM_MISSION_BUDGET_INR && Number.isFinite(v) && v > 0 ? v : null;
}

/** Nearest-rank percentile, in minutes to one decimal; 0 for nothing. */
export function percentileMinutes(secs: readonly number[], p: number): number {
  if (secs.length === 0) return 0;
  const sorted = [...secs].sort((a, b) => a - b);
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round((sorted[i]! / 60) * 10) / 10;
}

const ratioStatus = (ratio: number | null, target: number): TargetStatus =>
  ratio === null ? 'no_data' : ratio >= target ? 'met' : 'missed';

/** A test is stable when its last three runs all passed without a model. Pure, for the tests. */
export function replayCounts(lastRuns: readonly (readonly boolean[])[]): { tests: number; stable: number; tooFewRuns: number } {
  let stable = 0;
  let tooFewRuns = 0;
  for (const runs of lastRuns) {
    if (runs.length < TARGETS.replayRuns) tooFewRuns += 1;
    else if (runs.slice(0, TARGETS.replayRuns).every(Boolean)) stable += 1;
  }
  return { tests: lastRuns.length, stable, tooFewRuns };
}

/** The weeks asked about, oldest first, as `[start, end)` in UTC, the last one still going. */
const WEEKS_SQL = `
  SELECT start, start + interval '1 week' AS stop
    FROM generate_series(date_trunc('week', $3::timestamptz, 'UTC') - ($2::int - 1) * interval '1 week',
                         date_trunc('week', $3::timestamptz, 'UTC'), interval '1 week') AS start`;

/** A run of a saved test passed "without a model": it passed (or met its known bug), and no step was the model's. */
const PASSED_WITHOUT_MODEL = `(r.status IN ('passed', 'bug', 'fixed')
  AND NOT EXISTS (SELECT 1 FROM ai_steps s WHERE s.ai_run_id = r.id AND s.model NOT IN ('replay', 'rule')))`;

async function readTargets(c: PoolClient, orgId: string, weeks: number, now: Date, env: NodeJS.ProcessEnv): Promise<TargetsReport> {
  const budget = missionBudgetInr(env);

  const bugs = (await c.query<{ start: Date; drafted: string; approved: string; rejected: string; expired: string; waiting: string }>(
    `WITH w AS (${WEEKS_SQL})
     SELECT w.start, count(d.id)::text AS drafted,
            count(*) FILTER (WHERE a.state = 'approved')::text AS approved,
            count(*) FILTER (WHERE a.state = 'rejected')::text AS rejected,
            count(*) FILTER (WHERE a.state = 'expired')::text AS expired,
            count(*) FILTER (WHERE a.state = 'pending')::text AS waiting
       FROM w
       LEFT JOIN bug_drafts d ON d.org_id = $1 AND d.first_seen_at >= w.start AND d.first_seen_at < w.stop
       LEFT JOIN LATERAL (SELECT state FROM approvals
                           WHERE bug_draft_id = d.id ORDER BY asked_at DESC, id DESC LIMIT 1) a ON true
      GROUP BY w.start ORDER BY w.start`, [orgId, weeks, now])).rows;

  // Each saved test that ran in the week and had a route by then, with its last three finished runs.
  const replays = (await c.query<{ start: Date; last: boolean[] }>(
    `WITH w AS (${WEEKS_SQL})
     SELECT w.start, t.id,
            ARRAY(SELECT ${PASSED_WITHOUT_MODEL}
                    FROM ai_runs r
                   WHERE r.org_id = $1 AND r.ai_test_id = t.id AND r.ended_at IS NOT NULL AND r.ended_at < w.stop
                     AND r.status <> 'cancelled'
                   ORDER BY r.ended_at DESC LIMIT ${TARGETS.replayRuns}) AS last
       FROM w JOIN ai_tests t ON t.org_id = $1 AND t.replay
      WHERE EXISTS (SELECT 1 FROM ai_runs r WHERE r.org_id = $1 AND r.ai_test_id = t.id AND r.status <> 'cancelled'
                       AND r.ended_at >= w.start AND r.ended_at < w.stop)
        AND EXISTS (SELECT 1 FROM ai_test_plans p WHERE p.org_id = $1 AND p.ai_test_id = t.id AND p.created_at < w.stop)`,
    [orgId, weeks, now])).rows;

  // Every mission that finished in the window: its kind, how long it took, and its runs' device time.
  const missions = (await c.query<{ id: string; start: Date; kind: string; secs: number; device_secs: number }>(
    `WITH w AS (${WEEKS_SQL})
     SELECT m.id, w.start, m.kind, extract(epoch FROM m.finished_at - m.created_at)::float8 AS secs,
            COALESCE((SELECT sum(extract(epoch FROM r.ended_at - r.started_at))
                        FROM ai_runs r WHERE r.org_id = $1 AND r.mission_id = m.id
                         AND r.started_at IS NOT NULL AND r.ended_at IS NOT NULL), 0)::float8 AS device_secs
       FROM w JOIN missions m ON m.org_id = $1 AND m.finished_at >= w.start AND m.finished_at < w.stop`,
    [orgId, weeks, now])).rows;

  // Model cost per mission, priced the way a mission's own settlement prices it (engine.ts).
  const ids = missions.map((m) => m.id);
  const usage = ids.length === 0 ? [] : (await c.query<{ mission_id: string; model: string; input: string; output: string; cache_read: string; cache_write: string }>(
    `SELECT r.mission_id, s.model, sum(s.input_tokens)::text AS input, sum(s.output_tokens)::text AS output,
            sum(s.cache_read_tokens)::text AS cache_read, sum(s.cache_write_tokens)::text AS cache_write
       FROM ai_steps s JOIN ai_runs r ON r.id = s.ai_run_id
      WHERE r.org_id = $1 AND r.mission_id = ANY($2::uuid[]) AND s.model <> 'rule'
      GROUP BY r.mission_id, s.model`, [orgId, ids])).rows;
  const usdOf = new Map<string, number>();
  for (const u of usage) {
    const usd = providerPriceUsd(u.model, { input: Number(u.input), output: Number(u.output), cacheRead: Number(u.cache_read), cacheWrite: Number(u.cache_write) }, env);
    usdOf.set(u.mission_id, (usdOf.get(u.mission_id) ?? 0) + usd);
  }

  const first = (await c.query<{ first: Date | null }>('SELECT min(first_seen_at) AS first FROM bug_drafts WHERE org_id = $1', [orgId])).rows[0]?.first ?? null;
  const until = first ? new Date(first.getTime() + TARGETS.realValueDays * 86_400_000) : null;
  const value = first ? (await c.query<{ approved: string; known: string }>(
    `SELECT count(*)::text AS approved, count(*) FILTER (WHERE d.already_known)::text AS known
       FROM bug_drafts d
      WHERE d.org_id = $1 AND d.first_seen_at < $2
        AND (SELECT state FROM approvals WHERE bug_draft_id = d.id ORDER BY asked_at DESC, id DESC LIMIT 1) = 'approved'`,
    [orgId, until])).rows[0]! : { approved: '0', known: '0' };
  const approved = Number(value.approved);
  const alreadyKnown = Number(value.known);
  const foundByMfarm = approved - alreadyKnown;

  const key = (d: Date) => d.toISOString().slice(0, 10);
  const thisWeek = bugs.length ? key(bugs[bugs.length - 1]!.start) : '';
  const out: WeekTargets[] = bugs.map((b) => {
    const week = key(b.start);
    const judged = Number(b.approved) + Number(b.rejected);
    const precision = judged === 0 ? null : Math.round((Number(b.approved) / judged) * 1000) / 1000;
    const rc = replayCounts(replays.filter((r) => key(r.start) === week).map((r) => r.last));
    const measured = rc.tests - rc.tooFewRuns;
    const ratio = measured === 0 ? null : Math.round((rc.stable / measured) * 1000) / 1000;
    const inWeek = missions.filter((m) => key(m.start) === week);
    const kinds = [...new Set(inWeek.map((m) => m.kind))].sort();
    const byKind = kinds.map((kind) => {
      const secs = inWeek.filter((m) => m.kind === kind).map((m) => m.secs);
      return { kind, finished: secs.length, p50Minutes: percentileMinutes(secs, 50), p90Minutes: percentileMinutes(secs, 90) };
    });
    const ticket = byKind.find((k) => k.kind === 'ticket');
    const modelInr = Math.round(inWeek.reduce((n, m) => n + (usdOf.get(m.id) ?? 0), 0) * INR_PER_USD * 100) / 100;
    const per = inWeek.length ? Math.round((modelInr / inWeek.length) * 100) / 100 : null;
    const deviceMin = inWeek.length ? Math.round((inWeek.reduce((n, m) => n + m.device_secs, 0) / inWeek.length / 60) * 10) / 10 : null;
    return {
      week,
      partial: week === thisWeek,
      bugs: {
        drafted: Number(b.drafted), approved: Number(b.approved), rejected: Number(b.rejected),
        expired: Number(b.expired), waiting: Number(b.waiting), precision, status: ratioStatus(precision, TARGETS.bugPrecision),
      },
      replays: { ...rc, ratio, status: ratioStatus(ratio, TARGETS.replayStability) },
      missions: byKind,
      ticketTime: {
        status: !ticket ? 'no_data' : ticket.p90Minutes < TARGETS.ticketMinutes && ticket.p50Minutes < TARGETS.ticketMinutes ? 'met' : 'missed',
      },
      cost: {
        missions: inWeek.length, modelInr, modelInrPerMission: per, deviceMinutesPerMission: deviceMin,
        status: per === null ? 'no_data' : budget === null ? 'no_budget' : per <= budget ? 'met' : 'missed',
      },
    };
  });

  // Weeks of results: complete weeks in a row, ending last week, in which anything was measured.
  let weeksOfResults = 0;
  for (const w of [...out].reverse()) {
    if (w.partial) continue;
    if (w.bugs.drafted + w.replays.tests + w.cost.missions === 0) break;
    weeksOfResults += 1;
  }

  return {
    targets: { ...TARGETS, missionBudgetInr: budget },
    weeks: out,
    realValue: {
      since: first?.toISOString() ?? null, until: until?.toISOString() ?? null, approved, alreadyKnown, foundByMfarm,
      status: !first ? 'no_data' : foundByMfarm >= TARGETS.realValueBugs ? 'met' : now < until! ? 'in_progress' : 'missed',
    },
    unattended: { status: 'not_measured', words: 'Fourteen days with no manual fix to the farm is the soak (P2-6, #315), not measured here.' },
    weeksOfResults,
  };
}

/** The report as of `now`: its weeks are the ones `now` falls in and before it. */
export async function missionTargets(orgId: string, weeks: number, env: NodeJS.ProcessEnv = process.env, now = new Date()): Promise<TargetsReport> {
  return withTenant(orgId, (c) => readTargets(c, orgId, weeks, now, env));
}
