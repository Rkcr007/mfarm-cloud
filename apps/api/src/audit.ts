import type { FastifyRequest } from 'fastify';
import { withSystem, withTenant } from './db.ts';

/**
 * The security audit log (migration 095, ADR-0072): who did what to whose credentials, from where.
 *
 * Every write names its org from what the REQUEST authenticated, never from a body or a parameter,
 * and goes through `withTenant` when there is one, so RLS checks the org a second time. The only
 * system-pool writes are inside a transaction the caller already holds on the system pool (so the
 * event commits with the change it describes, or not at all) and the sign-in path, which has no
 * tenant yet. No SECURITY DEFINER function is involved (architecture rule 7).
 */
export type SecurityEventKind =
  | 'auth.signin'            // outcome ok | refused
  | 'auth.signout'
  | 'member.added'
  | 'member.removed'
  | 'member.role_changed'
  | 'member.password_reset'
  | 'apikey.created'
  | 'apikey.revoked'
  | 'mfa.enrolled'
  | 'mfa.disabled'
  | 'mfa.recovery_used'
  | 'org.setting_changed'
  | 'session.released_other'
  | 'password.reset_requested'
  | 'password.reset'
  | 'account.signed_up'
  | 'account.email_verified';

export const SECURITY_EVENT_KINDS: readonly SecurityEventKind[] = [
  'auth.signin', 'auth.signout', 'member.added', 'member.removed', 'member.role_changed',
  'member.password_reset', 'apikey.created', 'apikey.revoked', 'mfa.enrolled', 'mfa.disabled',
  'mfa.recovery_used', 'org.setting_changed', 'session.released_other', 'password.reset_requested',
  'password.reset', 'account.signed_up', 'account.email_verified',
];

export interface SecurityEvent {
  orgId: string | null;
  kind: SecurityEventKind;
  outcome?: 'ok' | 'refused';
  actorUserId?: string | null;
  actorEmail?: string | null;
  actorKey?: string | null;
  targetUserId?: string | null;
  targetEmail?: string | null;
  target?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  detail?: Record<string, unknown>;
}

type Queryable = { query: (sql: string, params?: unknown[]) => Promise<unknown> };

/** Where the request came from: its address and its user agent, bounded to the columns' sizes. */
export function origin(req: FastifyRequest): { ip: string | null; userAgent: string | null } {
  const ua = req.headers['user-agent'];
  return {
    ip: req.ip ? String(req.ip).slice(0, 64) : null,
    userAgent: typeof ua === 'string' && ua ? ua.slice(0, 300) : null,
  };
}

const INSERT = `INSERT INTO security_events
  (org_id, kind, outcome, actor_user_id, actor_email, actor_key, target_user_id, target_email, target, ip, user_agent, detail)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)`;

function params(e: SecurityEvent): unknown[] {
  return [
    e.orgId, e.kind, e.outcome ?? 'ok',
    e.actorUserId ?? null, e.actorEmail ?? null, e.actorKey ?? null,
    e.targetUserId ?? null, e.targetEmail ?? null,
    e.target ? e.target.slice(0, 200) : null,
    e.ip ?? null, e.userAgent ?? null, JSON.stringify(e.detail ?? {}),
  ];
}

/**
 * Record one event.
 *
 * With `client`, it is written in the caller's transaction: the caller is on the system pool and has
 * already scoped its own change to `e.orgId`. Without one, it goes through the tenant pool, where RLS
 * refuses a row for any org but the one set (or the system pool for an org-less sign-in failure).
 */
export async function recordSecurityEvent(e: SecurityEvent, client?: Queryable): Promise<void> {
  if (client) { await client.query(INSERT, params(e)); return; }
  if (e.orgId) { await withTenant(e.orgId, (c) => c.query(INSERT, params(e))); return; }
  await withSystem((c) => c.query(INSERT, params(e)));
}

/** The person or key acting on this request, as the log names them. */
export async function actorOf(
  req: FastifyRequest, client?: Queryable,
): Promise<{ actorUserId: string | null; actorEmail: string | null; actorKey: string | null }> {
  const p = req.principal;
  const read = async <T>(sql: string, args: unknown[]): Promise<T | undefined> => {
    if (client) return ((await client.query(sql, args)) as { rows: T[] }).rows[0];
    return withSystem(async (c) => (await c.query(sql, args)).rows[0] as T | undefined);
  };
  if (p?.kind === 'user') {
    const row = await read<{ email: string }>('SELECT email FROM users WHERE id = $1', [p.userId]);
    return { actorUserId: p.userId, actorEmail: row?.email ?? null, actorKey: null };
  }
  if (p?.kind === 'tenant') {
    const row = await read<{ prefix: string }>('SELECT prefix FROM api_keys WHERE id = $1', [p.keyId]);
    return { actorUserId: null, actorEmail: null, actorKey: row?.prefix ?? null };
  }
  return { actorUserId: null, actorEmail: null, actorKey: null };
}

/** Actor and origin together: the part of every event that comes from the request itself. */
export async function fromRequest(req: FastifyRequest, client?: Queryable) {
  return { ...(await actorOf(req, client)), ...origin(req) };
}

export interface SecurityEventRow {
  id: string;
  occurredAt: string;
  kind: string;
  outcome: string;
  actor: { userId: string | null; email: string | null; key: string | null };
  target: { userId: string | null; email: string | null; other: string | null };
  ip: string | null;
  userAgent: string | null;
  detail: Record<string, unknown>;
}

/**
 * One org's events, newest first, `limit` at a time, before an id cursor. Read through the tenant
 * pool: RLS is what confines it to the org, not the WHERE clause.
 */
export async function listSecurityEvents(
  orgId: string, opts: { limit: number; before?: string | null; kind?: string | null; from?: Date | null; to?: Date | null },
): Promise<SecurityEventRow[]> {
  return withTenant(orgId, async (c) => {
    const { rows } = await c.query(
      `SELECT id::text, occurred_at, kind, outcome, actor_user_id, actor_email, actor_key,
              target_user_id, target_email, target, ip, user_agent, detail
         FROM security_events
        WHERE org_id = $1
          AND ($2::bigint IS NULL OR id < $2::bigint)
          AND ($3::text IS NULL OR kind = $3 OR kind LIKE $3 || '.%')
          AND ($4::timestamptz IS NULL OR occurred_at >= $4)
          AND ($5::timestamptz IS NULL OR occurred_at < $5)
        -- The TABLE's id, numerically: the output column "id" is text (for the JSON), and an ORDER BY
        -- on the output name would sort '9' above '25'.
        ORDER BY security_events.id DESC
        LIMIT $6`,
      [orgId, opts.before ?? null, opts.kind ?? null, opts.from ?? null, opts.to ?? null, opts.limit],
    );
    return rows.map((r: Record<string, any>) => ({
      id: r.id,
      occurredAt: (r.occurred_at as Date).toISOString(),
      kind: r.kind,
      outcome: r.outcome,
      actor: { userId: r.actor_user_id, email: r.actor_email, key: r.actor_key },
      target: { userId: r.target_user_id, email: r.target_email, other: r.target },
      ip: r.ip,
      userAgent: r.user_agent,
      detail: r.detail ?? {},
    }));
  });
}

/**
 * RFC 4180 CSV. A cell that a spreadsheet would run as a formula (`=`, `+`, `-`, `@`, tab, CR) is
 * prefixed with a quote: an email or a user agent is attacker-chosen text, and this file is opened
 * in Excel by the person doing an investigation.
 */
export function eventsCsv(rows: SecurityEventRow[]): string {
  const cell = (v: unknown): string => {
    let s = v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = ['id', 'occurred_at', 'kind', 'outcome', 'actor_email', 'actor_key', 'actor_user_id',
    'target_email', 'target_user_id', 'target', 'ip', 'user_agent', 'detail'];
  const lines = rows.map((r) => [r.id, r.occurredAt, r.kind, r.outcome, r.actor.email, r.actor.key,
    r.actor.userId, r.target.email, r.target.userId, r.target.other, r.ip, r.userAgent, r.detail].map(cell).join(','));
  return [head.join(','), ...lines].join('\r\n') + '\r\n';
}

/** Delete events older than `days`, at most 5,000 a call (the reaper's sweep, owner pool only). */
export async function sweepSecurityEvents(c: Queryable, days: number): Promise<number> {
  const r = await c.query(
    `DELETE FROM security_events WHERE id IN (
       SELECT id FROM security_events WHERE occurred_at < now() - make_interval(days => $1) LIMIT 5000)`,
    [days],
  ) as { rowCount: number | null };
  return r.rowCount ?? 0;
}
