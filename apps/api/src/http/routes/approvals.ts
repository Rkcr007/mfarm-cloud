import type { FastifyInstance } from 'fastify';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import { requireTenant } from '../server.ts';
import { decideApproval, listApprovals, readApproval, type ApprovalState } from '../../ai/approvals.ts';
import { fileApproved } from '../../ai/drafts.ts';

/**
 * THE APPROVAL QUEUE (ADR-0060 §8–§9, migration 074, MFarm Arc P1-3).
 *
 * WHO READS: any principal of the org, a key included; what is waiting is the org's own business.
 *
 * WHO DECIDES: only a person signed in to the console. An API key, an automation key and the run
 * itself are refused, so nothing approves its own request: the agent runs on a key, and a key that
 * could approve would let it. Which people may decide, by role, comes with sign-in with GitHub (D-12);
 * until then any member of the org can, as ADR-0060 §9 records.
 *
 * A decision is final, and a decision after the deadline is refused: the run took the safe default
 * and has already gone another way.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STATES: ReadonlyArray<ApprovalState | 'all'> = ['pending', 'approved', 'rejected', 'expired', 'withdrawn', 'all'];

export async function approvalRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: { state?: string; run?: string; limit?: string } }>('/approvals', async (req) => {
    const { orgId } = requireTenant(req);
    const state = (req.query.state ?? 'pending') as ApprovalState | 'all';
    if (!STATES.includes(state)) throw badRequest(`state is one of: ${STATES.join(', ')}.`);
    if (req.query.run !== undefined && !UUID.test(req.query.run)) throw badRequest('run is a run id.');
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw badRequest('limit is between 1 and 200.');
    return { approvals: await listApprovals(orgId, { state, runId: req.query.run, limit }) };
  });

  app.get<{ Params: { id: string } }>('/approvals/:id', async (req) => {
    const { orgId } = requireTenant(req);
    if (!UUID.test(req.params.id)) throw notFound('Approval');
    const approval = await readApproval(orgId, req.params.id);
    if (!approval) throw notFound('Approval');
    return { approval };
  });

  app.post<{ Params: { id: string }; Body: { decision: 'approve' | 'reject'; scope?: 'once' | 'run'; reason?: string } }>(
    '/approvals/:id/decision', {
      schema: {
        body: {
          type: 'object', required: ['decision'], additionalProperties: false,
          properties: {
            decision: { type: 'string', enum: ['approve', 'reject'] },
            scope: { type: 'string', enum: ['once', 'run'] },
            reason: { type: 'string', maxLength: 2000 },
          },
        },
      },
    }, async (req) => {
      const { orgId } = requireTenant(req);
      const p = req.principal!;
      if (p.kind !== 'user') {
        throw forbidden('Only a person signed in to the console can decide an approval. An API key cannot, so that '
          + 'nothing approves its own request.');
      }
      if (!UUID.test(req.params.id)) throw notFound('Approval');
      if (req.body.decision === 'reject' && req.body.scope) {
        throw badRequest('scope is for an approval: a rejection covers the one action asked about.');
      }
      const asked = await readApproval(orgId, req.params.id);
      if (!asked) throw notFound('Approval');
      // A drafted bug (E5.2) is one bug: there is no "rest of the run" to approve, and a rejection says
      // why, because the reasons are what the drafting is measured against (ADR-0060 §1, D-18).
      if (asked.kind === 'bug' && req.body.scope === 'run') {
        throw badRequest('A drafted bug is approved once: scope "run" is for an agent\'s actions.');
      }
      if (asked.kind === 'bug' && req.body.decision === 'reject' && !req.body.reason?.trim()) {
        throw badRequest('Say why this is not a bug: the reasons are how the drafting is measured.');
      }
      // An approved bug is filed in the same transaction (ADR-0059 §5), when a tracker takes bugs.
      let filing: 'queued' | 'no_tracker' | null = null;
      const r = await decideApproval(orgId, req.params.id, { userId: p.userId }, {
        decision: req.body.decision, scope: req.body.scope, reason: req.body.reason ?? null,
        inTx: asked.kind === 'bug' && req.body.decision === 'approve' && asked.bugDraftId
          ? async (c) => { filing = await fileApproved(c, orgId, asked.bugDraftId!); } : undefined,
      });
      if (r.ok) return filing ? { approval: r.approval, filing } : { approval: r.approval };
      if (r.error === 'not_found') throw notFound('Approval');
      if (r.error === 'expired') {
        throw conflict('approval_expired', asked.kind === 'bug'
          ? 'Nobody decided before the deadline, so the bug was not filed. If it is found again, it is asked about again.'
          : 'Nobody decided before the deadline, so the action was not taken and the run went another way.');
      }
      throw conflict('approval_decided', `This was already ${r.approval?.state ?? 'decided'}`
        + `${r.approval?.decidedByEmail ? ` by ${r.approval.decidedByEmail}` : ''}; a decision is final.`);
    });
}
