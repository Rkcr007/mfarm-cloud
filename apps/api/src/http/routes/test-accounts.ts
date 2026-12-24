import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { withTenant } from '../../db.ts';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import { requireTenant } from '../server.ts';
import { SECRET_NAME } from '../../ai/vault.ts';
import { accountKey, sealAccountValue, unsealAccountValue } from '../../ai/accounts.ts';

/**
 * TEST-ACCOUNT POOLS (ADR-0066) — like the org's secrets, values go in and never come out.
 *
 *   GET    /v1/ai/account-pools                       pools, their names, each account by label and whether a run holds it
 *   PUT    /v1/ai/account-pools/:pool                 { names: [...] } — make a pool, or change the names it supplies
 *   DELETE /v1/ai/account-pools/:pool                 409 while a run holds one of its accounts
 *   POST   /v1/ai/account-pools/:pool/accounts        { label, values: { NAME: value } } → 201
 *   PATCH  /v1/ai/account-pools/:pool/accounts/:id    { label?, values? } — set values again
 *   DELETE /v1/ai/account-pools/:pool/accounts/:id    409 while a run holds it
 *
 * Changing them changes what every test of the org types: a person or a full key, as for secrets.
 */

function requireKeeper(req: FastifyRequest): { orgId: string; userId: string | null } {
  const { orgId } = requireTenant(req);
  const p = req.principal!;
  if (p.kind === 'tenant' && p.scope !== 'full') {
    throw forbidden('An `automation`-scope key cannot change the organisation\'s test accounts. Use a `full` key, '
      + 'or set them from the console.');
  }
  return { orgId, userId: p.kind === 'user' ? p.userId : null };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function uuidParam(v: string, what: string): string {
  if (!UUID.test(v)) throw notFound(what);
  return v;
}

const NAME_WORDS = 'capital letters, digits and _, starting with a letter, at most 40';

function poolParam(raw: string): string {
  if (!SECRET_NAME.test(raw)) throw badRequest(`A pool's name is ${NAME_WORDS}: BUYER, ADMIN.`);
  return raw;
}

const VALUES_SCHEMA = {
  type: 'object', minProperties: 1, maxProperties: 12,
  propertyNames: { pattern: '^[A-Z][A-Z0-9_]{0,39}$' },
  additionalProperties: { type: 'string', minLength: 1, maxLength: 500 },
} as const;
const LABEL_SCHEMA = { type: 'string', minLength: 1, maxLength: 60, pattern: '\\S' } as const;

interface PoolRow { name: string; names: string[]; updated_at: Date }
interface AccountRow { id: string; pool: string; label: string; updated_at: Date; filled: string[]; sealed: Array<{ name: string; sealed: string }>; held_by: string | null; held_since: Date | null }

async function poolRow(c: PoolClient, orgId: string, pool: string): Promise<PoolRow | null> {
  return (await c.query<PoolRow>('SELECT name, names, updated_at FROM test_account_pools WHERE org_id = $1 AND name = $2', [orgId, pool])).rows[0] ?? null;
}

async function heldNow(c: PoolClient, orgId: string, where: string, arg: string): Promise<number> {
  return (await c.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM test_account_leases l
      WHERE l.org_id = $1 AND l.released_at IS NULL AND l.expires_at > now() AND ${where}
        AND EXISTS (SELECT 1 FROM ai_runs r WHERE r.id = l.ai_run_id AND r.status IN ('queued', 'running'))`, [orgId, arg])).rows[0]!.n;
}

export async function testAccountRoutes(app: FastifyInstance): Promise<void> {
  const key = () => accountKey(app.signingKey.privateKeyPem);

  app.get('/ai/account-pools', async (req) => {
    const { orgId } = requireTenant(req);
    const { pools, accounts } = await withTenant(orgId, async (c) => ({
      pools: (await c.query<PoolRow>('SELECT name, names, updated_at FROM test_account_pools WHERE org_id = $1 ORDER BY name', [orgId])).rows,
      accounts: (await c.query<AccountRow>(
        `SELECT a.id, a.pool, a.label, a.updated_at,
                COALESCE((SELECT array_agg(v.name ORDER BY v.name) FROM test_account_values v WHERE v.account_id = a.id), '{}') AS filled,
                COALESCE((SELECT json_agg(json_build_object('name', v.name, 'sealed', encode(v.sealed, 'base64')))
                            FROM test_account_values v WHERE v.account_id = a.id), '[]') AS sealed,
                l.ai_run_id AS held_by, l.leased_at AS held_since
           FROM test_accounts a
           LEFT JOIN test_account_leases l ON l.account_id = a.id AND l.released_at IS NULL AND l.expires_at > now()
                AND EXISTS (SELECT 1 FROM ai_runs r WHERE r.id = l.ai_run_id AND r.status IN ('queued', 'running'))
          WHERE a.org_id = $1 ORDER BY a.pool, a.label`, [orgId])).rows,
    }));
    const k = key();
    return {
      accountPools: pools.map((p) => ({
        name: p.name, names: p.names, placeholders: p.names.map((n) => `{{${n}}}`), updatedAt: p.updated_at.toISOString(),
        accounts: accounts.filter((a) => a.pool === p.name).map((a) => {
          const missing = p.names.filter((n) => !a.filled.includes(n));
          // Whether each value still opens, so a rotated signing key is said, not discovered mid-run.
          const unreadable = a.sealed.filter((v) => p.names.includes(v.name)
            && unsealAccountValue(k, orgId, a.id, v.name, Buffer.from(v.sealed, 'base64')) === null).map((v) => v.name);
          return {
            id: a.id, label: a.label, updatedAt: a.updated_at.toISOString(), missing, unreadable,
            usable: !missing.length && !unreadable.length,
            heldBy: a.held_by ? { aiRunId: a.held_by, since: a.held_since!.toISOString() } : null,
          };
        }),
      })),
    };
  });

  app.put<{ Params: { pool: string }; Body: { names: string[] } }>('/ai/account-pools/:pool', {
    schema: { body: { type: 'object', required: ['names'], additionalProperties: false, properties: {
      names: { type: 'array', minItems: 1, maxItems: 12, uniqueItems: true, items: { type: 'string', pattern: '^[A-Z][A-Z0-9_]{0,39}$' } },
    } } },
  }, async (req, reply) => {
    const { orgId, userId } = requireKeeper(req);
    const pool = poolParam(req.params.pool);
    const names = [...req.body.names].sort();
    const out = await withTenant(orgId, async (c) => {
      // A name is in the store or in one pool, never both: which value a task would type must be certain.
      const inStore = (await c.query<{ name: string }>('SELECT name FROM ai_secrets WHERE org_id = $1 AND name = ANY($2)', [orgId, names])).rows.map((r) => r.name);
      if (inStore.length) {
        throw conflict('name_in_store', `${inStore.map((n) => `{{${n}}}`).join(', ')} ${inStore.length === 1 ? 'is a secret' : 'are secrets'} of the organisation. `
          + 'Delete it there first; then every test that names it leases an account of this pool instead.');
      }
      const elsewhere = (await c.query<{ name: string; pool: string }>(
        `SELECT n AS name, p.name AS pool FROM test_account_pools p, unnest(p.names) n WHERE p.org_id = $1 AND p.name <> $2 AND n = ANY($3)`,
        [orgId, pool, names])).rows;
      if (elsewhere.length) {
        throw conflict('name_in_pool', `${elsewhere.map((r) => `{{${r.name}}} is supplied by the pool ${r.pool}`).join('; ')}. A name belongs to one pool.`);
      }
      const was = await poolRow(c, orgId, pool);
      const row = (await c.query<PoolRow>(
        `INSERT INTO test_account_pools (org_id, name, names, updated_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, name) DO UPDATE SET names = EXCLUDED.names, updated_by = EXCLUDED.updated_by, updated_at = now()
         RETURNING name, names, updated_at`, [orgId, pool, names, userId])).rows[0]!;
      return { created: !was, row };
    });
    return reply.code(out.created ? 201 : 200).send({
      accountPool: { name: out.row.name, names: out.row.names, placeholders: out.row.names.map((n) => `{{${n}}}`), updatedAt: out.row.updated_at.toISOString() },
    });
  });

  app.delete<{ Params: { pool: string } }>('/ai/account-pools/:pool', async (req, reply) => {
    const { orgId } = requireKeeper(req);
    const pool = poolParam(req.params.pool);
    await withTenant(orgId, async (c) => {
      if (!(await poolRow(c, orgId, pool))) throw notFound('Account pool');
      if (await heldNow(c, orgId, 'l.pool = $2', pool)) throw conflict('account_in_use', 'A run is using an account of this pool. Delete it once the run has ended.');
      await c.query('DELETE FROM test_account_pools WHERE org_id = $1 AND name = $2', [orgId, pool]);
    });
    return reply.code(204).send();
  });

  /** The values, checked against the pool's names and sealed for this account. */
  async function putValues(c: PoolClient, orgId: string, p: PoolRow, accountId: string, values: Record<string, string>): Promise<void> {
    const strange = Object.keys(values).filter((n) => !p.names.includes(n));
    if (strange.length) {
      throw badRequest(`The pool ${p.name} supplies ${p.names.map((n) => `{{${n}}}`).join(', ')}; not ${strange.map((n) => `{{${n}}}`).join(', ')}.`);
    }
    const k = key();
    for (const [name, value] of Object.entries(values)) {
      await c.query(
        `INSERT INTO test_account_values (org_id, account_id, name, sealed) VALUES ($1, $2, $3, $4)
         ON CONFLICT (account_id, name) DO UPDATE SET sealed = EXCLUDED.sealed, updated_at = now()`,
        [orgId, accountId, name, sealAccountValue(k, orgId, accountId, name, value)]);
    }
  }

  app.post<{ Params: { pool: string }; Body: { label: string; values: Record<string, string> } }>('/ai/account-pools/:pool/accounts', {
    schema: { body: { type: 'object', required: ['label', 'values'], additionalProperties: false, properties: { label: LABEL_SCHEMA, values: VALUES_SCHEMA } } },
  }, async (req, reply) => {
    const { orgId, userId } = requireKeeper(req);
    const pool = poolParam(req.params.pool);
    const label = req.body.label.trim();
    const account = await withTenant(orgId, async (c) => {
      const p = await poolRow(c, orgId, pool);
      if (!p) throw notFound('Account pool');
      const row = (await c.query<{ id: string; updated_at: Date }>(
        `INSERT INTO test_accounts (org_id, pool, label, updated_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, pool, label) DO NOTHING RETURNING id, updated_at`, [orgId, pool, label, userId])).rows[0];
      if (!row) throw conflict('label_taken', `The pool ${pool} already has an account called "${label}".`);
      await putValues(c, orgId, p, row.id, req.body.values);
      return { id: row.id, label, missing: p.names.filter((n) => !(n in req.body.values)), updatedAt: row.updated_at.toISOString() };
    });
    // The values are not echoed — not even to the caller who just sent them.
    return reply.code(201).send({ account: { ...account, pool, usable: !account.missing.length } });
  });

  app.patch<{ Params: { pool: string; id: string }; Body: { label?: string; values?: Record<string, string> } }>('/ai/account-pools/:pool/accounts/:id', {
    schema: { body: { type: 'object', minProperties: 1, additionalProperties: false, properties: { label: LABEL_SCHEMA, values: VALUES_SCHEMA } } },
  }, async (req) => {
    const { orgId, userId } = requireKeeper(req);
    const pool = poolParam(req.params.pool);
    const id = uuidParam(req.params.id, 'Test account');
    const account = await withTenant(orgId, async (c) => {
      const p = await poolRow(c, orgId, pool);
      const row = p ? (await c.query<{ id: string; label: string }>('SELECT id, label FROM test_accounts WHERE org_id = $1 AND pool = $2 AND id = $3', [orgId, pool, id])).rows[0] : null;
      if (!p || !row) throw notFound('Test account');
      let label = row.label;
      if (req.body.label !== undefined && req.body.label.trim() !== row.label) {
        label = req.body.label.trim();
        const taken = (await c.query('SELECT 1 FROM test_accounts WHERE org_id = $1 AND pool = $2 AND label = $3', [orgId, pool, label])).rowCount;
        if (taken) throw conflict('label_taken', `The pool ${pool} already has an account called "${label}".`);
      }
      if (req.body.values) await putValues(c, orgId, p, id, req.body.values);
      const r = (await c.query<{ updated_at: Date }>('UPDATE test_accounts SET label = $3, updated_by = $4, updated_at = now() WHERE org_id = $1 AND id = $2 RETURNING updated_at',
        [orgId, id, label, userId])).rows[0]!;
      const filled = (await c.query<{ name: string }>('SELECT name FROM test_account_values WHERE account_id = $1', [id])).rows.map((x) => x.name);
      return { id, label, missing: p.names.filter((n) => !filled.includes(n)), updatedAt: r.updated_at.toISOString() };
    });
    return { account: { ...account, pool, usable: !account.missing.length } };
  });

  app.delete<{ Params: { pool: string; id: string } }>('/ai/account-pools/:pool/accounts/:id', async (req, reply) => {
    const { orgId } = requireKeeper(req);
    const pool = poolParam(req.params.pool);
    const id = uuidParam(req.params.id, 'Test account');
    await withTenant(orgId, async (c) => {
      const row = (await c.query('SELECT 1 FROM test_accounts WHERE org_id = $1 AND pool = $2 AND id = $3', [orgId, pool, id])).rowCount;
      if (!row) throw notFound('Test account');
      if (await heldNow(c, orgId, 'l.account_id = $2', id)) throw conflict('account_in_use', 'A run is using this account. Delete it once the run has ended.');
      await c.query('DELETE FROM test_accounts WHERE org_id = $1 AND id = $2', [orgId, id]);
    });
    return reply.code(204).send();
  });
}
