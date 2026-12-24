import type { PoolClient } from 'pg';
import { withSystem, withTenant } from '../db.ts';
import { seal, unseal, vaultKey } from './vault.ts';

/**
 * TEST ACCOUNTS, LEASED TO ONE RUN AT A TIME (ADR-0066, Arc P1-7 #305).
 *
 * A pool is a set of secret names (`BUYER` supplies LOGIN_EMAIL and LOGIN_PASSWORD) with several
 * accounts behind it. A task names `{{LOGIN_EMAIL}}` exactly as it would a secret of the org's store;
 * the run leases one account of the pool before it opens a session, types that account's values, and
 * gives it back however it ends. Values are named secrets in every other way (ADR-0045): sealed, never
 * read back, never shown to the model.
 */

/** Its own key: a test account's value cannot be opened as a secret of the store, or the other way. */
export const ACCOUNT_INFO = 'mfarm test accounts v1';
export const accountKey = (signingKeyPem: string) => vaultKey(signingKeyPem, ACCOUNT_INFO);
/** The account is in the additional data, so a value copied onto another account does not open. */
const sealedName = (accountId: string, name: string) => `${accountId}\u0000${name}`;
export const sealAccountValue = (key: Buffer, orgId: string, accountId: string, name: string, value: string) =>
  seal(key, orgId, sealedName(accountId, name), value);
export const unsealAccountValue = (key: Buffer, orgId: string, accountId: string, name: string, sealed: Buffer) =>
  unseal(key, orgId, sealedName(accountId, name), sealed);

/** How long a run waits for an account of a full pool, and how often it looks again. */
export function accountWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env.MFARM_ACCOUNT_WAIT_MS);
  return Number.isFinite(v) && v >= 0 ? Math.min(v, 3_600_000) : 600_000;
}
export function accountPollMs(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env.MFARM_ACCOUNT_POLL_MS);
  return Number.isFinite(v) && v >= 10 ? Math.min(v, 60_000) : 2_000;
}
/** The last net: a lease ends on its own after this long, whatever happened to its run. */
export function accountLeaseMaxMs(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env.MFARM_ACCOUNT_LEASE_MAX_MS);
  return Number.isFinite(v) && v >= 60_000 ? Math.min(v, 86_400_000) : 7_200_000;
}

/** For each of `names` that a pool supplies, that pool. Names of the org's store are not in it. */
export async function poolsOf(c: PoolClient, orgId: string, names: readonly string[]): Promise<Map<string, string>> {
  if (!names.length) return new Map();
  const rows = (await c.query<{ name: string; pool: string }>(
    `SELECT n AS name, p.name AS pool FROM test_account_pools p, unnest(p.names) AS n
      WHERE p.org_id = $1 AND n = ANY($2::text[])`, [orgId, names])).rows;
  return new Map(rows.map((r) => [r.name, r.pool]));
}

/** The pool that supplies `name`, or null: a name is in the store or in one pool, never both. */
export async function poolOfName(c: PoolClient, orgId: string, name: string): Promise<string | null> {
  return (await poolsOf(c, orgId, [name])).get(name) ?? null;
}

/** Accounts that have a value for every name their pool supplies: the only ones a run can lease. */
const COMPLETE = `
  (SELECT count(*) FROM test_account_values v WHERE v.account_id = a.id AND v.name = ANY(p.names)) = cardinality(p.names)`;

/** Per pool: its accounts, how many are complete, how many are held now. */
export async function poolCounts(c: PoolClient, orgId: string, pools: readonly string[]): Promise<Map<string, { accounts: number; complete: number }>> {
  if (!pools.length) return new Map();
  const rows = (await c.query<{ pool: string; accounts: number; complete: number }>(
    `SELECT p.name AS pool, count(a.id)::int AS accounts, count(a.id) FILTER (WHERE ${COMPLETE})::int AS complete
       FROM test_account_pools p LEFT JOIN test_accounts a ON a.org_id = p.org_id AND a.pool = p.name
      WHERE p.org_id = $1 AND p.name = ANY($2::text[]) GROUP BY p.name`, [orgId, pools])).rows;
  return new Map(rows.map((r) => [r.pool, { accounts: r.accounts, complete: r.complete }]));
}

/**
 * Leases a run holds that its run has outlived, released: run ended or gone, or past its time. Done
 * inside each lease attempt, so a pool frees itself the moment somebody needs it, whatever the sweep.
 */
async function releaseStale(c: PoolClient, orgId: string | null): Promise<number> {
  const scope = orgId ? 'AND l.org_id = $1' : '';
  const args = orgId ? [orgId] : [];
  const gone = (await c.query(
    `UPDATE test_account_leases l SET released_at = now(), release_reason = 'run_gone'
      WHERE l.released_at IS NULL ${scope}
        AND NOT EXISTS (SELECT 1 FROM ai_runs r WHERE r.id = l.ai_run_id AND r.status IN ('queued', 'running'))`, args)).rowCount ?? 0;
  const expired = (await c.query(
    `UPDATE test_account_leases l SET released_at = now(), release_reason = 'expired'
      WHERE l.released_at IS NULL ${scope} AND l.expires_at <= now()`, args)).rowCount ?? 0;
  return gone + expired;
}

export interface HeldAccount { pool: string; accountId: string; label: string }

/** One attempt at one pool: the account this run already holds there, a fresh one, or null when all are in use. */
async function leaseOne(orgId: string, runId: string, pool: string, maxMs: number): Promise<HeldAccount | null> {
  try {
    return await withTenant(orgId, async (c) => {
      await releaseStale(c, orgId);
      const held = (await c.query<{ account_id: string; label: string }>(
        `SELECT l.account_id, a.label FROM test_account_leases l JOIN test_accounts a ON a.id = l.account_id
          WHERE l.org_id = $1 AND l.ai_run_id = $2 AND l.pool = $3 AND l.released_at IS NULL`, [orgId, runId, pool])).rows[0];
      if (held) return { pool, accountId: held.account_id, label: held.label };
      // The account used least recently first, so a pool's accounts take turns and a broken one shows.
      const free = (await c.query<{ id: string; label: string }>(
        `SELECT a.id, a.label FROM test_accounts a JOIN test_account_pools p ON p.org_id = a.org_id AND p.name = a.pool
          WHERE a.org_id = $1 AND a.pool = $2 AND ${COMPLETE}
            AND NOT EXISTS (SELECT 1 FROM test_account_leases l WHERE l.account_id = a.id AND l.released_at IS NULL)
          ORDER BY (SELECT max(l.leased_at) FROM test_account_leases l WHERE l.account_id = a.id) ASC NULLS FIRST, a.label
          LIMIT 1 FOR UPDATE OF a SKIP LOCKED`, [orgId, pool])).rows[0];
      if (!free) return null;
      // A run that already returned this pool's account, then asks again, takes a new row.
      await c.query(`DELETE FROM test_account_leases WHERE org_id = $1 AND ai_run_id = $2 AND pool = $3 AND released_at IS NOT NULL`,
        [orgId, runId, pool]);
      await c.query(
        `INSERT INTO test_account_leases (org_id, account_id, pool, ai_run_id, expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5::double precision / 1000))`, [orgId, free.id, pool, runId, maxMs]);
      return { pool, accountId: free.id, label: free.label };
    });
  } catch (err) {
    // Another process took the same account between the look and the insert: the index refused it.
    if ((err as { code?: string }).code === '23505') return null;
    throw err;
  }
}

export type LeaseResult =
  | { ok: true; held: HeldAccount[] }
  | { ok: false; reason: 'full'; pool: string; accounts: number; complete: number; waitedMs: number }
  | { ok: false; reason: 'stopped' };

/**
 * THE RUN'S ACCOUNTS, before its first step: one of each pool its names come from, taken in pool-name
 * order so two runs needing the same two pools never each hold one and wait for the other. A full pool
 * is waited for, re-tried every `pollMs`, up to `waitMs`; `shouldStop` (a cancel, a deploy) ends the
 * wait. On any failure the accounts already taken are given back.
 */
export async function leaseRunAccounts(orgId: string, runId: string, names: readonly string[], opts: {
  waitMs?: number; pollMs?: number; maxMs?: number; shouldStop?: () => Promise<boolean> | boolean;
} = {}): Promise<LeaseResult> {
  const pools = [...new Set((await withTenant(orgId, (c) => poolsOf(c, orgId, names))).values())].sort();
  if (!pools.length) return { ok: true, held: [] };
  const waitMs = opts.waitMs ?? accountWaitMs();
  const pollMs = opts.pollMs ?? accountPollMs();
  const maxMs = opts.maxMs ?? accountLeaseMaxMs();
  const started = Date.now();
  // A pool with no usable account will not get one by waiting: said at once, not in ten minutes.
  const counts = await withTenant(orgId, (c) => poolCounts(c, orgId, pools));
  const empty = pools.find((p) => !counts.get(p)?.complete);
  if (empty) return { ok: false, reason: 'full', pool: empty, accounts: counts.get(empty)?.accounts ?? 0, complete: 0, waitedMs: 0 };
  const held: HeldAccount[] = [];
  for (const pool of pools) {
    for (;;) {
      const got = await leaseOne(orgId, runId, pool, maxMs);
      if (got) { held.push(got); break; }
      const waited = Date.now() - started;
      if (waited >= waitMs) {
        await releaseRunAccounts(orgId, runId, 'run_ended');
        const n = (await withTenant(orgId, (c) => poolCounts(c, orgId, [pool]))).get(pool) ?? { accounts: 0, complete: 0 };
        return { ok: false, reason: 'full', pool, ...n, waitedMs: waited };
      }
      if (await opts.shouldStop?.()) {
        await releaseRunAccounts(orgId, runId, 'run_ended');
        return { ok: false, reason: 'stopped' };
      }
      await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(waitMs - waited, 1))));
    }
  }
  return { ok: true, held };
}

/** Gives back what a run holds. Called where a run revokes its keys, on every way it ends. */
export async function releaseRunAccounts(orgId: string, runId: string, reason: 'run_ended' | 'interrupted' = 'run_ended'): Promise<number> {
  return withTenant(orgId, async (c) => (await c.query(
    `UPDATE test_account_leases SET released_at = now(), release_reason = $3
      WHERE org_id = $1 AND ai_run_id = $2 AND released_at IS NULL`, [orgId, runId, reason])).rowCount ?? 0);
}

/** Once a minute, across the farm: leases whose run ended without giving them back, or past their time. */
export async function sweepAccountLeases(): Promise<number> {
  return withSystem((c) => releaseStale(c, null));
}

/** The values the run's held accounts supply for `names`, opened for this run only and never logged. */
export async function heldAccountValues(orgId: string, runId: string, names: readonly string[], signingKeyPem: string):
  Promise<{ values: Record<string, string>; unreadable: string[]; notHeld: string[] }> {
  const out = { values: {} as Record<string, string>, unreadable: [] as string[], notHeld: [] as string[] };
  if (!names.length) return out;
  const { pools, rows } = await withTenant(orgId, async (c) => {
    const pools = await poolsOf(c, orgId, names);
    const rows = pools.size ? (await c.query<{ name: string; account_id: string; sealed: Buffer }>(
      `SELECT v.name, v.account_id, v.sealed FROM test_account_leases l JOIN test_account_values v ON v.account_id = l.account_id
        WHERE l.org_id = $1 AND l.ai_run_id = $2 AND l.released_at IS NULL AND v.name = ANY($3::text[])`,
      [orgId, runId, [...pools.keys()]])).rows : [];
    return { pools, rows };
  });
  const key = accountKey(signingKeyPem);
  for (const r of rows) {
    const v = unsealAccountValue(key, orgId, r.account_id, r.name, r.sealed);
    if (v === null) out.unreadable.push(r.name);
    else out.values[r.name] = v;
  }
  for (const n of pools.keys()) if (!(n in out.values) && !out.unreadable.includes(n)) out.notHeld.push(n);
  return out;
}

/** What a run held, by label, for its detail: which account a failure happened in, never what is in it. */
export async function runAccounts(orgId: string, runId: string, client?: PoolClient): Promise<Array<{ pool: string; label: string | null; leasedAt: string; releasedAt: string | null }>> {
  const read = async (c: PoolClient) => (await c.query<{ pool: string; label: string | null; leased_at: Date; released_at: Date | null }>(
    `SELECT l.pool, a.label, l.leased_at, l.released_at FROM test_account_leases l LEFT JOIN test_accounts a ON a.id = l.account_id
      WHERE l.org_id = $1 AND l.ai_run_id = $2 ORDER BY l.pool`, [orgId, runId])).rows
    .map((r) => ({ pool: r.pool, label: r.label, leasedAt: r.leased_at.toISOString(), releasedAt: r.released_at?.toISOString() ?? null }));
  return client ? read(client) : withTenant(orgId, read);
}
