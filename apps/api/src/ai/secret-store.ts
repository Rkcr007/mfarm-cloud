import { withTenant } from '../db.ts';
import { badRequest } from '../http/errors.ts';
import { secretNamesIn, unseal, vaultKey, type RunSecrets } from './vault.ts';
import { heldAccountValues, poolCounts, poolsOf } from './accounts.ts';

/**
 * THE ORG'S SECRETS, AS THE DOORS AND THE RUNNER NEED THEM (ADR-0045). Always through `withTenant`:
 * the table is under row-level security like every tenant table, and the runner is no exception.
 */

/**
 * REFUSED AT THE DOOR: a task that names a secret the org does not have. Typed later, `{{PIN}}` would
 * go into the app as braces — the agent reporting the app broken for a secret nobody saved.
 */
export async function refuseUnknownSecrets(orgId: string, prompt: string): Promise<void> {
  const named = secretNamesIn(prompt);
  if (!named.length) return;
  const { saved, pools, counts } = await withTenant(orgId, async (c) => {
    const saved = new Set((await c.query<{ name: string }>(
      'SELECT name FROM ai_secrets WHERE org_id = $1 AND name = ANY($2)', [orgId, named])).rows.map((r) => r.name));
    // A name a test-account pool supplies is a secret too (ADR-0066): each run leases its own account.
    const pools = await poolsOf(c, orgId, named);
    return { saved, pools, counts: await poolCounts(c, orgId, [...new Set(pools.values())]) };
  });
  const missing = named.filter((n) => !saved.has(n) && !pools.has(n));
  if (missing.length) {
    const list = missing.map((n) => `{{${n}}}`).join(', ');
    throw badRequest(`The task names ${list}, which ${missing.length === 1 ? 'is not a saved secret' : 'are not saved secrets'} `
      + 'of this organisation. Save it in AI testing › Secrets, or write the task without it.');
  }
  const empty = [...counts].filter(([, n]) => !n.complete).map(([pool]) => pool).sort();
  if (empty.length) {
    throw badRequest(`The task names ${empty.length === 1 ? 'a test account of the pool' : 'test accounts of the pools'} `
      + `${empty.join(', ')}, which ${empty.length === 1 ? 'has' : 'have'} no account with a value for every name. `
      + 'Add one in AI testing › Secrets.');
  }
}

/**
 * The values a run's task names — opened here, for this run only, and never logged. A name a pool
 * supplies comes from the account the run leased (ADR-0066); with no `runId`, only the store's.
 */
export async function loadRunSecrets(orgId: string, prompt: string, signingKeyPem: string, runId?: string): Promise<RunSecrets> {
  const named = secretNamesIn(prompt);
  if (!named.length) return { values: {}, unreadable: [] };
  const held = runId ? await heldAccountValues(orgId, runId, named, signingKeyPem) : null;
  const rows = await withTenant(orgId, async (c) => (await c.query<{ name: string; sealed: Buffer }>(
    'SELECT name, sealed FROM ai_secrets WHERE org_id = $1 AND name = ANY($2)', [orgId, named])).rows);
  const key = vaultKey(signingKeyPem);
  const values: Record<string, string> = {};
  const unreadable: string[] = [];
  for (const r of rows) {
    const v = unseal(key, orgId, r.name, r.sealed);
    if (v === null) unreadable.push(r.name);
    else values[r.name] = v;
  }
  if (held) {
    Object.assign(values, held.values);
    // A pool's name with no account held cannot happen once the run leased before its first step; if
    // it did, the step that types it fails and types nothing.
    unreadable.push(...held.unreadable);
  }
  return { values, unreadable };
}
