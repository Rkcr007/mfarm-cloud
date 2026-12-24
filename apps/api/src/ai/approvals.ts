/**
 * APPROVALS (ADR-0060 §8–§9, migration 074, MFarm Arc P1-3). An action the policy holds for a person
 * is a row with a deadline, and the run waits on it:
 *
 * - approved, `once` or for the rest of the `run`: the action is taken;
 * - rejected: it is not, and the agent is told why and goes another way;
 * - nobody answers by the deadline: the SAFE DEFAULT, which is no (`expired`);
 * - the run ends first: `withdrawn`, so nobody approves an action that can no longer happen.
 *
 * Only a signed-in person decides (§9): the route refuses every key, so nothing approves its own
 * request. A decided row is the audit and the database refuses to change it (migration 074).
 *
 * THE PHONE IS KEPT AWAKE WHILE IT WAITS. Appium ends a session after `newCommandTimeout` (300 s,
 * runner.ts) without a command, and the hub takes the device back after 10 minutes idle (allocator.ts),
 * both well inside the 15-minute deadline. So the wait reads the screen every `keepAliveMs`. Commands
 * do NOT extend the lease, which stays the backstop: the mission runner (P1-2) sizes it.
 */
import type { PoolClient } from 'pg';
import { withSystem, withTenant } from '../db.ts';
import { approvalOutcomes } from '../metrics.ts';
import type { ActionClass } from './policy.ts';
import { expireDueBugs } from './drafts.ts';

export type ApprovalState = 'pending' | 'approved' | 'rejected' | 'expired' | 'withdrawn';
export type ApprovalScope = 'once' | 'run';

export interface Approval {
  id: string;
  kind: 'action' | 'bug';
  runId: string | null;
  /** A bug's draft (migration 087); null for an action. */
  bugDraftId: string | null;
  step: number | null;
  actionClass: ActionClass | null;
  rule: string;
  request: Record<string, unknown>;
  state: ApprovalState;
  scope: ApprovalScope | null;
  askedAt: string;
  deadline: string;
  decidedBy: string | null;
  decidedByEmail: string | null;
  decidedAt: string | null;
  reason: string | null;
}

export interface ApprovalTiming {
  /** How long a person has. ADR-0060 §8: 15 minutes to start with. */
  timeoutMs: number;
  /** How often the run looks for a decision. */
  pollMs: number;
  /** How often the run reads the screen so the device session stays alive (see above). */
  keepAliveMs: number;
}

export const DEFAULT_APPROVAL_TIMING: Readonly<ApprovalTiming> = Object.freeze({
  timeoutMs: 15 * 60_000, pollMs: 2_000, keepAliveMs: 60_000,
});

/**
 * `MFARM_APPROVAL_TIMEOUT_MS` / `_POLL_MS` / `_KEEPALIVE_MS`. Production uses the defaults; tests wind
 * them down. The keep-alive is held under Appium's 300 s whatever is asked, or the wait loses the phone.
 */
export function approvalTiming(env: NodeJS.ProcessEnv = process.env): ApprovalTiming {
  const ms = (v: string | undefined, d: number) => (v && Number(v) > 0 ? Number(v) : d);
  return {
    timeoutMs: ms(env.MFARM_APPROVAL_TIMEOUT_MS, DEFAULT_APPROVAL_TIMING.timeoutMs),
    pollMs: ms(env.MFARM_APPROVAL_POLL_MS, DEFAULT_APPROVAL_TIMING.pollMs),
    keepAliveMs: Math.min(ms(env.MFARM_APPROVAL_KEEPALIVE_MS, DEFAULT_APPROVAL_TIMING.keepAliveMs), 240_000),
  };
}

const COLUMNS = `id, kind, run_id, bug_draft_id, step, action_class, rule, request, state, scope, asked_at, deadline,
  decided_by, decided_by_email, decided_at, reason`;

interface Row {
  id: string; kind: 'action' | 'bug'; run_id: string | null; bug_draft_id: string | null; step: number | null; action_class: ActionClass | null;
  rule: string; request: Record<string, unknown>; state: ApprovalState; scope: ApprovalScope | null;
  asked_at: Date; deadline: Date; decided_by: string | null; decided_by_email: string | null;
  decided_at: Date | null; reason: string | null;
}

const toApproval = (r: Row): Approval => ({
  id: r.id, kind: r.kind, runId: r.run_id, bugDraftId: r.bug_draft_id, step: r.step, actionClass: r.action_class, rule: r.rule,
  request: r.request, state: r.state, scope: r.scope, askedAt: r.asked_at.toISOString(),
  deadline: r.deadline.toISOString(), decidedBy: r.decided_by, decidedByEmail: r.decided_by_email,
  decidedAt: r.decided_at?.toISOString() ?? null, reason: r.reason,
});

/** Ask a person. The deadline is set by the database clock, which every reader of it shares. */
export async function askApproval(orgId: string, a: {
  runId: string; step: number; actionClass: ActionClass; rule: string; request: Record<string, unknown>; timeoutMs: number;
}): Promise<Approval> {
  return withTenant(orgId, async (c) => toApproval((await c.query<Row>(
    `INSERT INTO approvals (org_id, kind, run_id, step, action_class, rule, request, deadline)
     VALUES ($1, 'action', $2, $3, $4, $5, $6, now() + make_interval(secs => $7::double precision / 1000))
     RETURNING ${COLUMNS}`,
    [orgId, a.runId, a.step, a.actionClass, a.rule.slice(0, 200), JSON.stringify(a.request), a.timeoutMs])).rows[0]!));
}

export async function readApproval(orgId: string, id: string): Promise<Approval | null> {
  const r = await withTenant(orgId, (c) => c.query<Row>(`SELECT ${COLUMNS} FROM approvals WHERE id = $1`, [id]));
  return r.rows[0] ? toApproval(r.rows[0]) : null;
}

export async function listApprovals(
  orgId: string, opts: { state?: ApprovalState | 'all'; runId?: string; limit?: number } = {},
): Promise<Approval[]> {
  const state = opts.state ?? 'pending';
  const r = await withTenant(orgId, async (c) => {
    // A drafted bug past its deadline waits on nobody: it is marked expired when the queue is read.
    await expireDueBugs(c);
    return c.query<Row>(
    `SELECT ${COLUMNS} FROM approvals
      WHERE ($1::text = 'all' OR state = $1) AND ($2::uuid IS NULL OR run_id = $2)
      ORDER BY asked_at DESC LIMIT $3`,
    [state, opts.runId ?? null, Math.min(Math.max(opts.limit ?? 50, 1), 200)]);
  });
  return r.rows.map(toApproval);
}

/** The safe default, once the deadline has passed. Null while it has not, or once someone decided. */
async function expireIfDue(orgId: string, id: string): Promise<Approval | null> {
  const r = await withTenant(orgId, (c) => c.query<Row>(
    `UPDATE approvals SET state = 'expired', decided_at = now()
      WHERE id = $1 AND state = 'pending' AND deadline <= now() RETURNING ${COLUMNS}`, [id]));
  if (!r.rows[0]) return null;
  const a = toApproval(r.rows[0]);
  approvalOutcomes.inc({ kind: a.kind, outcome: 'expired' });
  return a;
}

/** The run ended before anyone answered. What was asked can no longer happen, so it cannot be approved. */
export async function withdrawApproval(orgId: string, id: string): Promise<void> {
  const r = await withTenant(orgId, (c) => c.query<{ kind: string }>(
    `UPDATE approvals SET state = 'withdrawn', decided_at = now() WHERE id = $1 AND state = 'pending' RETURNING kind`, [id]));
  if (r.rows[0]) approvalOutcomes.inc({ kind: r.rows[0].kind, outcome: 'withdrawn' });
}

export type DecideResult =
  | { ok: true; approval: Approval }
  | { ok: false; error: 'not_found' | 'decided' | 'expired'; approval: Approval | null };

/**
 * A person's decision. Final: written only while the row is pending and its deadline has not passed,
 * in one statement, so a decision and the deadline cannot both win.
 */
export async function decideApproval(orgId: string, id: string, by: { userId: string }, d: {
  decision: 'approve' | 'reject'; scope?: ApprovalScope; reason?: string | null;
  /** Runs in the transaction that decides, only when this call decided: what the decision causes commits with it. */
  inTx?: (c: PoolClient, approval: Approval) => Promise<void>;
}): Promise<DecideResult> {
  // The name goes on the record as well as the id: the record must still say who after they leave.
  const email = (await withSystem((c) => c.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [by.userId]))).rows[0]?.email;
  if (!email) return { ok: false, error: 'not_found', approval: null };
  const state: ApprovalState = d.decision === 'approve' ? 'approved' : 'rejected';
  const r = await withTenant(orgId, async (c) => {
    const out = await c.query<Row>(
      `UPDATE approvals SET state = $2, scope = $3, decided_by = $4, decided_by_email = $5, decided_at = now(), reason = $6
        WHERE id = $1 AND state = 'pending' AND deadline > now() RETURNING ${COLUMNS}`,
      [id, state, d.decision === 'approve' ? (d.scope ?? 'once') : null, by.userId, email, d.reason?.slice(0, 2000) || null]);
    if (out.rows[0] && d.inTx) await d.inTx(c, toApproval(out.rows[0]));
    return out;
  });
  if (r.rows[0]) {
    const approval = toApproval(r.rows[0]);
    approvalOutcomes.inc({ kind: approval.kind, outcome: state });
    return { ok: true, approval };
  }
  const now = (await expireIfDue(orgId, id)) ?? await readApproval(orgId, id);
  if (!now) return { ok: false, error: 'not_found', approval: null };
  return { ok: false, error: now.state === 'expired' ? 'expired' : 'decided', approval: now };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Wait for a decision, the deadline, or the end of the run. `keepAlive` reads the screen; if it throws,
 * the device is gone, the request is withdrawn and the error goes on to the caller.
 */
export async function awaitDecision(orgId: string, id: string, o: {
  timing: Pick<ApprovalTiming, 'pollMs' | 'keepAliveMs'>;
  keepAlive?: () => Promise<void>;
  cancelled?: () => Promise<boolean>;
}): Promise<Approval> {
  let alive = Date.now();
  for (;;) {
    const expired = await expireIfDue(orgId, id);
    if (expired) return expired;
    const a = await readApproval(orgId, id);
    // Gone only with its run, which is the run ending.
    if (!a) throw new Error(`approval ${id} is gone: its run was deleted`);
    if (a.state !== 'pending') return a;
    if (o.cancelled && await o.cancelled()) {
      await withdrawApproval(orgId, id);
      return (await readApproval(orgId, id))!;
    }
    if (o.keepAlive && Date.now() - alive >= o.timing.keepAliveMs) {
      try {
        await o.keepAlive();
      } catch (err) {
        await withdrawApproval(orgId, id).catch(() => {});
        throw err;
      }
      alive = Date.now();
    }
    await sleep(o.timing.pollMs);
  }
}
