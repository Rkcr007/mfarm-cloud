import type { FastifyInstance } from 'fastify';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import { requireTenant } from '../server.ts';
import { listDrafts, readDraft, retitleDraft } from '../../ai/drafts.ts';

/**
 * BUG DRAFTS (AI Explore E5.2, migration 087, `ai/drafts.ts`). What an exploration found, one draft per
 * problem, each waiting in the approval queue (`/v1/approvals`, kind `bug`), where it is decided.
 *
 * Any principal of the org reads them. Only a person edits a title, as only a person decides.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function draftRoutes(app: FastifyInstance): Promise<void> {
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

  app.patch<{ Params: { id: string }; Body: { title: string } }>('/ai/bug-drafts/:id', {
    schema: {
      body: {
        type: 'object', required: ['title'], additionalProperties: false,
        properties: { title: { type: 'string', minLength: 1, maxLength: 200 } },
      },
    },
  }, async (req) => {
    const { orgId } = requireTenant(req);
    if (req.principal!.kind !== 'user') {
      throw forbidden('Only a person signed in to the console edits a drafted bug, as only a person decides it.');
    }
    if (!UUID.test(req.params.id)) throw notFound('Bug draft');
    const title = req.body.title.trim();
    if (!title) throw badRequest('A title has words in it.');
    const r = await retitleDraft(orgId, req.params.id, title);
    if (r === 'not_found') throw notFound('Bug draft');
    if (r === 'decided') throw conflict('draft_decided', 'This draft has been decided; its title is what was decided on.');
    return { bugDraft: await readDraft(orgId, req.params.id) };
  });
}
