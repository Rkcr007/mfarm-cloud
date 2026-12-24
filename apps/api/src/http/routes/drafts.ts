import type { FastifyInstance } from 'fastify';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import { requireTenant } from '../server.ts';
import { draftFromDiagnosis, listDrafts, markKnown, readDraft, retitleDraft } from '../../ai/drafts.ts';

/**
 * BUG DRAFTS (AI Explore E5.2, migration 087, `ai/drafts.ts`). What an exploration found, one draft per
 * problem, each waiting in the approval queue (`/v1/approvals`, kind `bug`), where it is decided.
 *
 * Any principal of the org reads them. Only a person edits a title, as only a person decides, and only a
 * person says whether the bug was already known (088, Arc P2-1): a title until it is decided, that at any time.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const VERDICT_WORDS: Record<string, string> = {
  test_bug: 'a problem with the test', environment: 'a problem with the device or the farm', unknown: 'not known',
};

export async function draftRoutes(app: FastifyInstance): Promise<void> {
  // A diagnosed failure becomes a draft when a person asks (ADR-0065): only from an `app_bug` verdict.
  app.post<{ Params: { id: string } }>('/ai/diagnoses/:id/draft', async (req, reply) => {
    const { orgId } = requireTenant(req);
    if (req.principal!.kind !== 'user') {
      throw forbidden('Only a person signed in to the console drafts a bug from a diagnosis: a person is the one who read it.');
    }
    if (!UUID.test(req.params.id)) throw notFound('Diagnosis');
    const r = await draftFromDiagnosis(orgId, req.params.id);
    if (r.outcome === 'not_found') throw notFound('Diagnosis');
    if (r.outcome === 'not_app_bug') {
      throw conflict('not_app_bug', `The diagnosis says this is ${VERDICT_WORDS[r.verdict] ?? r.verdict}, not the app's bug. Only an app bug is drafted.`);
    }
    if (r.outcome === 'no_app') throw conflict('no_app', 'This session has no app build recorded, and a drafted bug belongs to one app.');
    return reply.code(r.outcome === 'created' ? 201 : 200).send({ outcome: r.outcome, bugDraft: await readDraft(orgId, r.draftId) });
  });

  app.get<{ Querystring: { app?: string; limit?: string } }>('/ai/bug-drafts', async (req) => {
    const { orgId } = requireTenant(req);
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw badRequest('limit is between 1 and 200.');
    if (req.query.app !== undefined && (req.query.app.length < 1 || req.query.app.length > 255)) throw badRequest('app is a package name.');
    return { bugDrafts: await listDrafts(orgId, { app: req.query.app, limit }) };
  });

  app.get<{ Params: { id: string } }>('/ai/bug-drafts/:id', async (req) => {
    const { orgId } = requireTenant(req);
    if (!UUID.test(req.params.id)) throw notFound('Bug draft');
    const bugDraft = await readDraft(orgId, req.params.id);
    if (!bugDraft) throw notFound('Bug draft');
    return { bugDraft };
  });

  app.patch<{ Params: { id: string }; Body: { title?: string; alreadyKnown?: boolean | null } }>('/ai/bug-drafts/:id', {
    schema: {
      body: {
        type: 'object', minProperties: 1, additionalProperties: false,
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 200 },
          alreadyKnown: { type: ['boolean', 'null'] },
        },
      },
    },
  }, async (req) => {
    const { orgId } = requireTenant(req);
    if (req.principal!.kind !== 'user') {
      throw forbidden('Only a person signed in to the console edits a drafted bug, as only a person decides it.');
    }
    if (!UUID.test(req.params.id)) throw notFound('Bug draft');
    if (req.body.title !== undefined) {
      const title = req.body.title.trim();
      if (!title) throw badRequest('A title has words in it.');
      const r = await retitleDraft(orgId, req.params.id, title);
      if (r === 'not_found') throw notFound('Bug draft');
      if (r === 'decided') throw conflict('draft_decided', 'This draft has been decided; its title is what was decided on.');
    }
    if (req.body.alreadyKnown !== undefined) {
      if (await markKnown(orgId, req.params.id, req.body.alreadyKnown) === 'not_found') throw notFound('Bug draft');
    }
    return { bugDraft: await readDraft(orgId, req.params.id) };
  });
}
