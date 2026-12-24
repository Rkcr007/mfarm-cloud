import type { FastifyInstance, FastifyRequest } from 'fastify';
import { withTenant } from '../../db.ts';
import { badRequest, forbidden, notFound } from '../errors.ts';
import { requireTenant } from '../server.ts';
import {
  CREDENTIAL_KINDS, type CredentialKind, integrationKey, MAX_CREDENTIAL_LENGTH, openCredential, sealCredential,
} from '../../integrations/credentials.ts';
import { receiveDelivery } from '../../integrations/inbound.ts';
import { PROVIDERS } from '../../integrations/outbox.ts';

/**
 * AN ORG'S CONNECTIONS TO ITS TOOLS (ADR-0059, migration 073).
 *
 * A connection is created here and gets a webhook path with its id in it. The tool is given that
 * URL and a signing secret, which is set here too and never read back: the list says THAT a secret
 * and a token are set, when, by whom, and whether they still open. Nothing returns a value.
 *
 * WHO: reading is any principal of the org. Changing a connection, which decides what the farm
 * accepts and what it may write to another company's tool, takes an owner or admin who is signed in,
 * or a `full` key. An `automation` key, the kind a CI job or an AI run holds, cannot.
 *
 * THE WEBHOOK ITSELF is the one anonymous route here, and it carries its own credential: the
 * signature over its body, checked against the connection's secret (`integrations/inbound.ts`).
 */

function requireIntegrationAdmin(req: FastifyRequest): { orgId: string; userId: string | null } {
  const { orgId } = requireTenant(req);
  const p = req.principal!;
  if (p.kind === 'tenant' && p.scope !== 'full') {
    throw forbidden('An `automation`-scope key cannot change the organisation\'s integrations. Use a `full` key, '
      + 'or an owner or admin signed in to the console.');
  }
  if (p.kind === 'user' && p.role !== 'owner' && p.role !== 'admin') {
    throw forbidden('Only an owner or admin can change the organisation\'s integrations.');
  }
  return { orgId, userId: p.kind === 'user' ? p.userId : null };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const idParam = (raw: string) => { if (!UUID.test(raw)) throw notFound('Integration'); return raw; };
const kindParam = (raw: string): CredentialKind => {
  if (!(CREDENTIAL_KINDS as readonly string[]).includes(raw)) {
    throw badRequest(`A credential is one of: ${CREDENTIAL_KINDS.join(', ')}.`);
  }
  return raw as CredentialKind;
};

/** Slack has no webhook: it is reached over Socket Mode, a connection the farm makes (ADR-0059 §4). */
export const webhookPathOf = (provider: string, id: string) =>
  provider === 'slack' ? null : `/v1/integrations/hooks/${provider}/${id}`;

/** Big enough for any GitHub or Linear delivery worth reading; GitHub's own cap is 25 MB. */
export const HOOK_BODY_LIMIT = 5 * 1024 * 1024;

interface ConnectionRow {
  id: string; provider: string; label: string; status: string; external_id: string | null; config: Record<string, unknown> | null;
  last_delivery_at: Date | null; last_rejected_at: Date | null; last_rejected_reason: string | null;
  created_at: Date; created_by_email: string | null;
  events_24h: string; pending: string; dead: string;
}
interface CredentialRow { connection_id: string; kind: CredentialKind; sealed: Buffer; set_at: Date; set_by_email: string | null }

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export async function integrationRoutes(app: FastifyInstance): Promise<void> {
  const key = () => integrationKey(app.signingKey.privateKeyPem);

  async function list(orgId: string, only?: string) {
    return withTenant(orgId, async (c) => {
      const conns = (await c.query<ConnectionRow>(
        `SELECT k.id, k.provider, k.label, k.status, k.external_id, k.config, k.last_delivery_at, k.last_rejected_at,
                k.last_rejected_reason, k.created_at, u.email AS created_by_email,
                (SELECT count(*) FROM integration_events e
                  WHERE e.connection_id = k.id AND e.received_at > now() - interval '24 hours')::text AS events_24h,
                (SELECT count(*) FROM integration_outbox o
                  WHERE o.connection_id = k.id AND o.state IN ('pending', 'sending'))::text AS pending,
                (SELECT count(*) FROM integration_outbox o WHERE o.connection_id = k.id AND o.state = 'dead')::text AS dead
           FROM integration_connections k LEFT JOIN users u ON u.id = k.created_by
          WHERE k.org_id = $1 AND ($2::uuid IS NULL OR k.id = $2::uuid)
          ORDER BY k.created_at`, [orgId, only ?? null])).rows;
      const creds = (await c.query<CredentialRow>(
        `SELECT cr.connection_id, cr.kind, cr.sealed, cr.set_at, u.email AS set_by_email
           FROM integration_credentials cr LEFT JOIN users u ON u.id = cr.set_by
          WHERE cr.org_id = $1`, [orgId])).rows;
      const k = key();
      return conns.map((r) => ({
        id: r.id, provider: r.provider, label: r.label, status: r.status, externalId: r.external_id,
        webhookPath: webhookPathOf(r.provider, r.id),
        // Where an approved bug is filed through this connection, if anywhere (Linear only).
        bugs: r.provider === 'linear' && typeof r.config?.bugTeamId === 'string'
          ? { teamId: r.config.bugTeamId, labelIds: Array.isArray(r.config.bugLabelIds) ? r.config.bugLabelIds : [] } : null,
        // Where the weekly shadow-mode report is posted, if anywhere (Slack only, Arc P2-1).
        reports: r.provider === 'slack' && typeof r.config?.reportsChannel === 'string' ? { channel: r.config.reportsChannel } : null,
        credentials: creds.filter((cr) => cr.connection_id === r.id).map((cr) => ({
          kind: cr.kind, setAt: cr.set_at.toISOString(), setBy: cr.set_by_email,
          readable: openCredential(k, orgId, r.id, cr.kind, cr.sealed) !== null,
        })),
        lastDeliveryAt: iso(r.last_delivery_at),
        lastRejected: r.last_rejected_at ? { at: r.last_rejected_at.toISOString(), reason: r.last_rejected_reason } : null,
        deliveriesLast24h: Number(r.events_24h),
        outbox: { waiting: Number(r.pending), dead: Number(r.dead) },
        createdAt: r.created_at.toISOString(), createdBy: r.created_by_email,
      }));
    });
  }

  app.get('/integrations', async (req) => {
    const { orgId } = requireTenant(req);
    return { integrations: await list(orgId) };
  });

  app.post<{ Body: { provider: string; label: string } }>('/integrations', {
    schema: {
      body: {
        type: 'object', required: ['provider', 'label'], additionalProperties: false,
        properties: {
          provider: { type: 'string', enum: [...PROVIDERS] },
          label: { type: 'string', minLength: 1, maxLength: 80 },
        },
      },
    },
  }, async (req, reply) => {
    const { orgId, userId } = requireIntegrationAdmin(req);
    const label = req.body.label.trim();
    if (!label) throw badRequest('A connection needs a label a person will recognise, such as the repository or team.');
    const id = await withTenant(orgId, async (c) => (await c.query<{ id: string }>(
      `INSERT INTO integration_connections (org_id, provider, label, created_by) VALUES ($1, $2, $3, $4) RETURNING id`,
      [orgId, req.body.provider, label, userId])).rows[0]!.id);
    const [integration] = await list(orgId, id);
    return reply.code(201).send({ integration });
  });

  app.patch<{ Params: { id: string }; Body: { label?: string; status?: 'active' | 'disabled'; bugs?: { teamId: string | null; labelIds?: string[] }; reports?: { channel: string | null } } }>('/integrations/:id', {
    schema: {
      body: {
        type: 'object', additionalProperties: false, minProperties: 1,
        properties: {
          label: { type: 'string', minLength: 1, maxLength: 80 },
          status: { type: 'string', enum: ['active', 'disabled'] },
          // Where an approved bug draft is filed (E5.2, #304): a Linear team, and labels it carries.
          // `teamId: null` stops filing through this connection.
          bugs: {
            type: 'object', additionalProperties: false, required: ['teamId'],
            properties: {
              teamId: { type: ['string', 'null'], minLength: 1, maxLength: 100 },
              labelIds: { type: 'array', maxItems: 10, items: { type: 'string', minLength: 1, maxLength: 100 } },
            },
          },
          // Where the weekly shadow-mode report goes (Arc P2-1, #310): a Slack channel id. `null` stops it.
          reports: {
            type: 'object', additionalProperties: false, required: ['channel'],
            properties: { channel: { type: ['string', 'null'], pattern: '^[A-Z0-9]{2,40}$' } },
          },
        },
      },
    },
  }, async (req) => {
    const { orgId } = requireIntegrationAdmin(req);
    const id = idParam(req.params.id);
    const label = req.body.label?.trim();
    if (req.body.label !== undefined && !label) throw badRequest('A label cannot be blank.');
    const bugs = req.body.bugs;
    const reports = req.body.reports;
    const n = await withTenant(orgId, async (c) => {
      if (bugs || reports) {
        const provider = (await c.query<{ provider: string }>('SELECT provider FROM integration_connections WHERE org_id = $1 AND id = $2', [orgId, id])).rows[0]?.provider;
        if (!provider) return 0;
        if (bugs && provider !== 'linear') throw badRequest('Bugs are filed in Linear only: this connection is ' + provider + '.');
        if (reports && provider !== 'slack') throw badRequest('The weekly report is posted in Slack only: this connection is ' + provider + '.');
      }
      return (await c.query(
        `UPDATE integration_connections SET label = COALESCE($3, label), status = COALESCE($4, status),
                config = (CASE WHEN $5::boolean THEN
                            (config - 'bugTeamId' - 'bugLabelIds')
                            || CASE WHEN $6::text IS NULL THEN '{}'::jsonb
                                    ELSE jsonb_build_object('bugTeamId', $6::text, 'bugLabelIds', $7::jsonb) END
                          ELSE config END)
                         -- Then the report's channel on top of that, when asked.
                         - CASE WHEN $8::boolean THEN 'reportsChannel' ELSE '' END
                         || CASE WHEN $8::boolean AND $9::text IS NOT NULL THEN jsonb_build_object('reportsChannel', $9::text)
                                 ELSE '{}'::jsonb END
          WHERE org_id = $1 AND id = $2`,
        [orgId, id, label ?? null, req.body.status ?? null, !!bugs, bugs?.teamId ?? null, JSON.stringify(bugs?.labelIds ?? []), !!reports, reports?.channel ?? null])).rowCount;
    });
    if (!n) throw notFound('Integration');
    const [integration] = await list(orgId, id);
    return { integration };
  });

  /** Disconnecting removes its events and any write still waiting to be sent. */
  app.delete<{ Params: { id: string } }>('/integrations/:id', async (req, reply) => {
    const { orgId } = requireIntegrationAdmin(req);
    const id = idParam(req.params.id);
    const n = await withTenant(orgId, async (c) => (await c.query(
      'DELETE FROM integration_connections WHERE org_id = $1 AND id = $2', [orgId, id])).rowCount);
    if (!n) throw notFound('Integration');
    return reply.code(204).send();
  });

  app.put<{ Params: { id: string; kind: string }; Body: { value: string } }>('/integrations/:id/credentials/:kind', {
    schema: {
      body: {
        type: 'object', required: ['value'], additionalProperties: false,
        properties: { value: { type: 'string', minLength: 1, maxLength: MAX_CREDENTIAL_LENGTH } },
      },
    },
  }, async (req) => {
    const { orgId, userId } = requireIntegrationAdmin(req);
    const id = idParam(req.params.id);
    const kind = kindParam(req.params.kind);
    const sealed = sealCredential(key(), orgId, id, kind, req.body.value);
    const row = await withTenant(orgId, async (c) => {
      const exists = (await c.query('SELECT 1 FROM integration_connections WHERE org_id = $1 AND id = $2', [orgId, id])).rowCount;
      if (!exists) return null;
      return (await c.query<{ set_at: Date }>(
        `INSERT INTO integration_credentials (connection_id, org_id, kind, sealed, set_by) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (connection_id, kind) DO UPDATE SET sealed = EXCLUDED.sealed, set_by = EXCLUDED.set_by, set_at = now()
         RETURNING set_at`, [id, orgId, kind, sealed, userId])).rows[0]!;
    });
    if (!row) throw notFound('Integration');
    // The value is not echoed, not even to the caller who just sent it.
    return { credential: { kind, setAt: row.set_at.toISOString(), readable: true } };
  });

  app.delete<{ Params: { id: string; kind: string } }>('/integrations/:id/credentials/:kind', async (req, reply) => {
    const { orgId } = requireIntegrationAdmin(req);
    const id = idParam(req.params.id);
    const kind = kindParam(req.params.kind);
    const n = await withTenant(orgId, async (c) => (await c.query(
      'DELETE FROM integration_credentials WHERE org_id = $1 AND connection_id = $2 AND kind = $3', [orgId, id, kind])).rowCount);
    if (!n) throw notFound('Credential');
    return reply.code(204).send();
  });

  /** The newest deliveries: what arrived and when. Not the bodies, which are the other tool's data. */
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>('/integrations/:id/events', async (req) => {
    const { orgId } = requireTenant(req);
    const id = idParam(req.params.id);
    const limit = Math.min(Math.max(Number(req.query.limit ?? 20) || 20, 1), 100);
    const rows = await withTenant(orgId, async (c) => {
      const exists = (await c.query('SELECT 1 FROM integration_connections WHERE org_id = $1 AND id = $2', [orgId, id])).rowCount;
      if (!exists) return null;
      return (await c.query<{ id: string; delivery_id: string; kind: string; state: string; outcome: string | null; received_at: Date }>(
        `SELECT id, delivery_id, kind, state, outcome, received_at FROM integration_events
          WHERE org_id = $1 AND connection_id = $2 ORDER BY received_at DESC LIMIT $3`, [orgId, id, limit])).rows;
    });
    if (!rows) throw notFound('Integration');
    return {
      events: rows.map((r) => ({
        id: r.id, deliveryId: r.delivery_id, kind: r.kind, state: r.state, outcome: r.outcome,
        receivedAt: r.received_at.toISOString(),
      })),
    };
  });

  /** The newest writes to the tool, with why any failed. Not the payloads. */
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>('/integrations/:id/outbox', async (req) => {
    const { orgId } = requireTenant(req);
    const id = idParam(req.params.id);
    const limit = Math.min(Math.max(Number(req.query.limit ?? 20) || 20, 1), 100);
    const rows = await withTenant(orgId, async (c) => {
      const exists = (await c.query('SELECT 1 FROM integration_connections WHERE org_id = $1 AND id = $2', [orgId, id])).rowCount;
      if (!exists) return null;
      return (await c.query<{
        id: string; operation: string; state: string; attempts: number; external_id: string | null;
        last_category: string | null; last_error: string | null; created_at: Date; sent_at: Date | null; next_attempt_at: Date;
      }>(
        `SELECT id, operation, state, attempts, external_id, last_category, last_error, created_at, sent_at, next_attempt_at
           FROM integration_outbox WHERE org_id = $1 AND connection_id = $2 ORDER BY created_at DESC LIMIT $3`,
        [orgId, id, limit])).rows;
    });
    if (!rows) throw notFound('Integration');
    return {
      messages: rows.map((r) => ({
        id: r.id, operation: r.operation, state: r.state, attempts: r.attempts, externalId: r.external_id,
        lastFailure: r.last_category ? { category: r.last_category, error: r.last_error } : null,
        createdAt: r.created_at.toISOString(), sentAt: iso(r.sent_at),
        nextAttemptAt: r.state === 'pending' ? r.next_attempt_at.toISOString() : null,
      })),
    };
  });

  /**
   * THE WEBHOOK. Its own scope, so its body arrives as the raw bytes the signature is over, whatever
   * the content type; every other route keeps the JSON parser. Rate limited per address, above what a
   * provider retrying a burst would send.
   */
  await app.register(async (hooks) => {
    hooks.removeAllContentTypeParsers();
    hooks.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: HOOK_BODY_LIMIT }, (_req, body, done) => done(null, body));
    hooks.post<{ Params: { provider: string; connectionId: string } }>('/integrations/hooks/:provider/:connectionId', {
      bodyLimit: HOOK_BODY_LIMIT,
      config: { rateLimit: { max: 600, timeWindow: '1 minute', keyGenerator: (r: FastifyRequest) => `hook:${r.ip}` } },
    }, async (req, reply) => {
      const r = await receiveDelivery({
        provider: req.params.provider,
        connectionId: req.params.connectionId,
        body: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
        headers: req.headers,
        key: key(),
      });
      return reply.code(r.status).send(r.status === 200
        ? { received: true, duplicate: r.outcome === 'duplicate' }
        : { error: { code: r.outcome, message: r.message, requestId: req.id } });
    });
  });
}
