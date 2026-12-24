/**
 * THE POLICY GUARD (ADR-0060, MFarm Arc P1-3): `policy.ts`'s rules and `approvals.ts`'s wait, as the
 * `ActionGuard` an agent run is given. Each action is classified, the model's own `risk` may raise it,
 * and the class's ruling is carried out: run it, refuse it in words, or ask a person and wait.
 *
 * WHO TURNS IT ON. A mission (P1-2, #300) passes one to `runAgent`, and so does an exploration (AI
 * Explore E2.3), which decides its own actions on an app nobody scripted. A task run started from the
 * console or the API passes none and acts as it always has: changing what a customer's saved tests do
 * is a decision of its own.
 *
 * "APPROVE FOR THE REST OF THIS RUN" (§8) covers the same CLASS for this guard's run, and nothing
 * else: approving one external message does not approve a payment.
 */
import type { ActionGuard, GuardedAction, GuardVerdict } from './agent.ts';
import { askApproval, awaitDecision, DEFAULT_APPROVAL_TIMING, type ApprovalTiming } from './approvals.ts';
import { classify, denialWords, raise, ruling, type ActionClass, type Environment } from './policy.ts';
import { policyRulings } from '../metrics.ts';

export interface PolicyGuardOptions {
  orgId: string;
  /** The run the approvals belong to. */
  runId: string;
  /** `staging` only when the mission knows the build is a staging build (ADR-0055 §7). */
  environment: Environment;
  /** The app under test: launching anything else leaves it. */
  appId?: string | null;
  timing?: Partial<ApprovalTiming>;
  /** True once the run has been cancelled: a pending approval is then withdrawn. */
  cancelled?: () => Promise<boolean>;
}

export function policyGuard(o: PolicyGuardOptions): ActionGuard {
  const timing: ApprovalTiming = { ...DEFAULT_APPROVAL_TIMING, ...o.timing };
  /** Classes a person approved for the rest of this run. */
  const granted = new Set<ActionClass>();

  return {
    async check(a: GuardedAction): Promise<GuardVerdict> {
      const c = raise(classify(a.tool, a.input, a.elements, { appId: o.appId ?? null }), a.input.risk);
      const r = ruling(c.cls, o.environment);
      policyRulings.inc({ class: c.cls, ruling: r });
      if (r === 'allow') return { allowed: true, cls: c.cls, rule: c.rule };
      if (r === 'deny' || c.cls === 'unclassified') {
        return {
          allowed: false, cls: c.cls, rule: c.rule,
          result: `refused: ${denialWords(c.cls, o.environment)} (${c.rule}); nothing was done. Go back and find `
            + 'another way, or finish with passed=false if the task cannot be done without it',
        };
      }
      const cls = c.cls;
      if (granted.has(cls)) return { allowed: true, cls, rule: `${c.rule}+approved_for_run` };

      const asked = await askApproval(o.orgId, {
        runId: o.runId, step: a.step, actionClass: cls, rule: c.rule, timeoutMs: timing.timeoutMs,
        request: {
          tool: a.tool, input: a.input, by: a.by, words: c.words,
          why: typeof a.input.why === 'string' ? a.input.why : null,
        },
      });
      const d = await awaitDecision(o.orgId, asked.id, { timing, keepAlive: a.keepAlive, cancelled: o.cancelled });
      const minutes = Math.max(1, Math.round(timing.timeoutMs / 60_000));
      switch (d.state) {
        case 'approved':
          if (d.scope === 'run') granted.add(cls);
          return { allowed: true, cls, rule: c.rule, approval: d.id };
        case 'rejected':
          return {
            allowed: false, cls, rule: c.rule, approval: d.id,
            result: `refused: a person declined this ${cls.replace('_', ' ')} action${d.reason ? ` (“${d.reason.slice(0, 200)}”)` : ''}; `
              + 'nothing was done. Go back and find another way, or finish with passed=false if there is none',
          };
        case 'expired':
          return {
            allowed: false, cls, rule: c.rule, approval: d.id,
            result: `refused: nobody approved this ${cls.replace('_', ' ')} action within ${minutes} minute${minutes === 1 ? '' : 's'}; `
              + 'nothing was done. Go back and find another way, or finish with passed=false if there is none',
          };
        default:
          return { allowed: false, cls, rule: c.rule, approval: d.id, result: 'refused: the run ended before anyone answered' };
      }
    },
  };
}
