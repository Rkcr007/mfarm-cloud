import type { FastifyInstance } from 'fastify';
import type { DeviceSettings } from '@mfarm/protocol';
import { withTenant } from '../../db.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import { requireTenant } from '../server.ts';
import { BUILT_IN_PERSONAS, parsePersona, personaJson, type ColourFilter, type Persona } from '../../ai/personas.ts';

/**
 * PERSONAS (ADR-0064 §6, AI Explore E2.2): the library's ten, and an org's own (migration 078).
 *
 *   GET  /v1/ai/personas                 the library's, then the org's live ones (`?archived=1`: and archived)
 *   POST /v1/ai/personas                 { name, about, goal, settings, colourFilter? }
 *   PATCH /v1/ai/personas/:id            any of those; a built-in cannot be edited
 *   POST /v1/ai/personas/:id/archive     and `/restore`; never deleted, because findings name who found them
 */

interface PersonaRow {
  id: string; name: string; about: string; goal: string; settings: DeviceSettings;
  colour_filter: ColourFilter | null; archived_at: Date | null; created_at: Date; updated_at: Date;
}

const COLUMNS = 'id, name, about, goal, settings, colour_filter, archived_at, created_at, updated_at';

const rowJson = (r: PersonaRow) => personaJson({
  id: r.id, name: r.name, about: r.about, goal: r.goal, settings: r.settings,
  ...(r.colour_filter ? { colourFilter: r.colour_filter } : {}), builtIn: false,
  archivedAt: r.archived_at ? r.archived_at.toISOString() : null,
  createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A built-in's id is refused for a write by name; anything else that is not a uuid is not found. */
function orgPersonaId(id: string): string {
  if (id.startsWith('builtin:')) {
    throw badRequest('A built-in persona cannot be changed. Make your own from it: POST /v1/ai/personas with its fields.');
  }
  if (!UUID.test(id)) throw notFound('Persona');
  return id;
}

/** Unique among an org's live personas, case aside (migration 078's index), said in words. */
async function named<T>(write: () => Promise<T>, name: string | undefined): Promise<T> {
  try {
    return await write();
  } catch (e) {
    if ((e as { code?: string }).code === '23505') {
      throw conflict('persona_name_taken', `A live persona already has ${name ? `the name "${name}"` : 'this one\u2019s name'}. Choose another name, or archive that one.`);
    }
    throw e;
  }
}

/** The library's persona by its id, for an exploration naming one (E2.3). */
export function builtInPersona(id: string): Persona | undefined {
  return BUILT_IN_PERSONAS.find((p) => p.id === id);
}

/**
 * The persona an exploration names, as it is NOW (E2.3): the library's by `builtin:<key>`, else one of
 * the org's LIVE ones by id. An archived persona finds nothing new; its old runs keep their snapshot.
 */
export async function resolvePersona(orgId: string, id: string): Promise<Persona | undefined> {
  if (id.startsWith('builtin:')) return builtInPersona(id);
  if (!UUID.test(id)) return undefined;
  const row = await withTenant(orgId, async (c) => (await c.query<PersonaRow>(
    `SELECT ${COLUMNS} FROM ai_personas WHERE org_id = $1 AND id = $2 AND archived_at IS NULL`, [orgId, id])).rows[0]);
  if (!row) return undefined;
  return {
    id: row.id, name: row.name, about: row.about, goal: row.goal, settings: row.settings,
    ...(row.colour_filter ? { colourFilter: row.colour_filter } : {}), builtIn: false,
  };
}

export async function aiPersonaRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: { archived?: string } }>('/ai/personas', async (req) => {
    const { orgId } = requireTenant(req);
    const withArchived = req.query.archived === '1' || req.query.archived === 'true';
    const rows = await withTenant(orgId, async (c) => (await c.query<PersonaRow>(
      `SELECT ${COLUMNS} FROM ai_personas
        WHERE org_id = $1 ${withArchived ? '' : 'AND archived_at IS NULL'}
        ORDER BY archived_at IS NOT NULL, lower(name)`, [orgId])).rows);
    return { aiPersonas: [...BUILT_IN_PERSONAS.map((p) => personaJson(p)), ...rows.map(rowJson)] };
  });

  app.post('/ai/personas', async (req, reply) => {
    const { orgId } = requireTenant(req);
    const parsed = parsePersona(req.body);
    if ('error' in parsed) throw badRequest(`A persona's ${parsed.error}.`);
    const p = parsed.persona;
    const userId = req.principal?.kind === 'user' ? req.principal.userId : null;
    const row = await named(() => withTenant(orgId, async (c) => (await c.query<PersonaRow>(
      `INSERT INTO ai_personas (org_id, name, about, goal, settings, colour_filter, created_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7) RETURNING ${COLUMNS}`,
      [orgId, p.name, p.about, p.goal, JSON.stringify(p.settings), p.colourFilter ?? null, userId])).rows[0]!), p.name);
    return reply.code(201).send({ aiPersona: rowJson(row) });
  });

  app.patch<{ Params: { id: string } }>('/ai/personas/:id', async (req) => {
    const { orgId } = requireTenant(req);
    const id = orgPersonaId(req.params.id);
    const parsed = parsePersona(req.body, true);
    if ('error' in parsed) throw badRequest(`A persona's ${parsed.error}.`);
    const p = parsed.persona;
    if (!Object.keys(p).length) throw badRequest('Nothing to change: send any of name, about, goal, settings, colourFilter.');
    const row = await named(() => withTenant(orgId, async (c) => (await c.query<PersonaRow>(
      `UPDATE ai_personas SET
          name = COALESCE($3, name), about = COALESCE($4, about), goal = COALESCE($5, goal),
          settings = COALESCE($6::jsonb, settings),
          colour_filter = CASE WHEN $7::boolean THEN $8 ELSE colour_filter END,
          updated_at = now()
        WHERE org_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
      [orgId, id, p.name ?? null, p.about ?? null, p.goal ?? null, p.settings ? JSON.stringify(p.settings) : null,
        'colourFilter' in p, p.colourFilter ?? null])).rows[0]), p.name);
    if (!row) throw notFound('Persona');
    return { aiPersona: rowJson(row) };
  });

  for (const [verb, set] of [['archive', 'now()'], ['restore', 'NULL']] as const) {
    app.post<{ Params: { id: string } }>(`/ai/personas/:id/${verb}`, async (req) => {
      const { orgId } = requireTenant(req);
      const id = orgPersonaId(req.params.id);
      const row = await named(() => withTenant(orgId, async (c) => (await c.query<PersonaRow>(
        `UPDATE ai_personas SET archived_at = ${set}, updated_at = now() WHERE org_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
        [orgId, id])).rows[0]), undefined);
      if (!row) throw notFound('Persona');
      return { aiPersona: rowJson(row) };
    });
  }
}
