import type { PoolClient } from 'pg';
import { withSystem } from '../db.ts';
import { integrationCallDuration, integrationCalls, integrationDead } from '../metrics.ts';
import { integrationKey, openCredential } from './credentials.ts';

/**
 * EVERY WRITE TO A TOOL GOES THROUGH HERE (ADR-0059 §5).
 *
 * A mission that wants a Linear comment does not call Linear. It calls `enqueue` inside the
 * transaction that records why, so the comment exists exactly when the reason for it does: a rolled
 * back change leaves no message, and a committed one cannot lose its message to a crash a millisecond
 * later. A loop (`sendDue`, on the server's timer) then makes the call.
 *
 * NOTHING POSTS TWICE. A message is unique per connection and deduplication key, so enqueuing it again
 * is the same row. After a write succeeds, the tool's own id for what it made is stored. An attempt
 * that may have reached the tool without the farm hearing the answer (a timeout, a 5xx, a process
 * that died mid-call) marks the row `uncertain`, and before such a row is sent again its sender is
 * asked to look for the earlier write (`find`). Found means sent.
 *
 * A FAILURE HAS ONE CATEGORY, AND THE CATEGORY DECIDES WHAT HAPPENS:
 *   auth         the token is wrong, revoked or missing. A person must connect the tool again; dead now.
 *   bad_payload  the tool refused the request itself. Sending it again changes nothing; dead now.
 *   rate_limit   the tool said slow down. Retried when it says, up to RATE_LIMIT_MAX_ATTEMPTS.
 *   outage       5xx, timeouts, no answer. Retried with backoff, up to MAX_ATTEMPTS.
 *   unknown      anything else. Treated as an outage.
 * A dead message is counted (`mfarm_integration_outbox_dead_total`) and alerted on, and stays in the
 * table with its reason for 30 days.
 *
 * THE FARM KEEPS ITS OWN RATE PER PROVIDER, below what each tool allows, so a burst of messages
 * becomes a queue here rather than a 429 there.
 *
 * Senders, one per provider, are registered by the tasks that add each tool (P1-4 Slack, P1-5
 * Linear, P1-11 GitHub). Until one is, a message for that provider has nowhere to go, and is dead
 * with that reason rather than silently pending for ever.
 */

export type Provider = 'github' | 'linear' | 'slack';
export const PROVIDERS: readonly Provider[] = ['github', 'linear', 'slack'];
export type FailureCategory = 'auth' | 'rate_limit' | 'outage' | 'bad_payload' | 'unknown';

export class IntegrationError extends Error {
  readonly category: FailureCategory;
  readonly retryAfterMs: number | undefined;
  /** The call may have reached the tool and written. Decides whether the next attempt looks first. */
  readonly maybeWritten: boolean;
  constructor(category: FailureCategory, message: string, opts: { retryAfterMs?: number; maybeWritten?: boolean } = {}) {
    super(message);
    this.name = 'IntegrationError';
    this.category = category;
    this.retryAfterMs = opts.retryAfterMs;
    this.maybeWritten = opts.maybeWritten ?? (category === 'outage' || category === 'unknown');
  }
}

/** `Retry-After` is seconds or an HTTP date. */
export function retryAfterMs(header: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (!header) return undefined;
  const s = Number(header);
  if (Number.isFinite(s) && s >= 0) return s * 1000;
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : undefined;
}

/** What a tool's HTTP answer means for a write, for senders to throw. */
export function errorFromStatus(status: number, detail: string, retryAfter?: string | null): IntegrationError {
  const wait = retryAfterMs(retryAfter);
  const what = `${status}: ${detail}`.slice(0, 400);
  // GitHub answers its secondary rate limit with a 403 AND a Retry-After. Without the header a 403
  // is a permission the token does not have.
  if (status === 429 || (status === 403 && wait !== undefined)) {
    return new IntegrationError('rate_limit', what, { retryAfterMs: wait, maybeWritten: false });
  }
  if (status === 401 || status === 403) return new IntegrationError('auth', what, { maybeWritten: false });
  if (status === 408 || status >= 500) return new IntegrationError('outage', what, { maybeWritten: true });
  if (status >= 400) return new IntegrationError('bad_payload', what, { maybeWritten: false });
  return new IntegrationError('unknown', what, { maybeWritten: true });
}

export interface OutboxMessage {
  readonly id: string;
  readonly orgId: string;
  readonly connectionId: string;
  readonly provider: Provider;
  readonly operation: string;
  readonly dedupeKey: string;
  readonly payload: unknown;
  /** Including this one. */
  readonly attempts: number;
  readonly uncertain: boolean;
}

export interface SendContext {
  /** The connection's token, opened for this call and nowhere else. `null` when none is set. */
  readonly token: string | null;
  readonly connection: { readonly id: string; readonly externalId: string | null; readonly config: Record<string, unknown> };
  /** Aborted at SEND_TIMEOUT_MS. A sender passes it to fetch. */
  readonly signal: AbortSignal;
}

export interface Sender {
  /** Make the write. Throw an IntegrationError (`errorFromStatus`) when the tool refuses. */
  send(m: OutboxMessage, ctx: SendContext): Promise<{ externalId: string }>;
  /**
   * The tool's id for this message's write if an earlier attempt made it, or null. Asked only for an
   * `uncertain` message, before it is sent again. A sender looks it up by something the write carries,
   * such as the deduplication key in a comment's hidden marker or a check run's `external_id`.
   */
  find(m: OutboxMessage, ctx: SendContext): Promise<string | null>;
}

const senders = new Map<Provider, Sender>();

/** Registered by the module for each tool. Returns the undo, for tests. */
export function registerSender(provider: Provider, sender: Sender): () => void {
  senders.set(provider, sender);
  return () => { if (senders.get(provider) === sender) senders.delete(provider); };
}

export const MAX_ATTEMPTS = 8;
export const RATE_LIMIT_MAX_ATTEMPTS = 20;
export const SEND_TIMEOUT_MS = 30_000;
const LEASE = '2 minutes';
export const RETENTION_DAYS = 30;

/** 30 s, 1, 2, 4, 8, 16 and then 30 minutes: about an hour of trying before a message is dead. */
export function backoffMs(attempt: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempt - 1), 30 * 60_000);
}

/**
 * Below what each tool allows: GitHub's secondary limit is about 80 writes a minute, Slack's
 * chat.postMessage about one a second per channel, and Linear 1,500 requests an hour per app.
 */
export const DEFAULT_SEND_RATES: Readonly<Record<Provider, { perSecond: number; burst: number }>> = {
  github: { perSecond: 1, burst: 5 },
  linear: { perSecond: 0.4, burst: 5 },
  slack: { perSecond: 1, burst: 5 },
};

class Bucket {
  private readonly perSecond: number;
  private readonly burst: number;
  private tokens: number;
  private at: number;
  constructor(perSecond: number, burst: number, now: number) {
    this.perSecond = perSecond;
    this.burst = burst;
    this.tokens = burst;
    this.at = now;
  }
  /** 0 when a token was taken, else how many ms until one will be there. */
  take(now: number): number {
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.perSecond);
    this.at = now;
    if (this.tokens >= 1) { this.tokens -= 1; return 0; }
    return Math.ceil(((1 - this.tokens) / this.perSecond) * 1000);
  }
}

let rates: Record<Provider, { perSecond: number; burst: number }> = { ...DEFAULT_SEND_RATES };
let sendTimeoutMs = SEND_TIMEOUT_MS;
const buckets = new Map<Provider, Bucket>();
let lastPrune = 0;

/** Tests only: a different rate for one provider, and fresh buckets. */
export function setSendRate(provider: Provider, perSecond: number, burst: number): void {
  rates = { ...rates, [provider]: { perSecond, burst } };
  buckets.delete(provider);
}

/** Tests only: how long a call may take before it counts as an outage. */
export function setSendTimeout(ms: number): void {
  sendTimeoutMs = ms;
}

/** Tests only: the defaults, fresh buckets, and the next sweep prunes. */
export function resetOutbox(): void {
  rates = { ...DEFAULT_SEND_RATES };
  sendTimeoutMs = SEND_TIMEOUT_MS;
  buckets.clear();
  lastPrune = 0;
}

function bucketFor(p: Provider, now: number): Bucket {
  let b = buckets.get(p);
  if (!b) { b = new Bucket(rates[p].perSecond, rates[p].burst, now); buckets.set(p, b); }
  return b;
}

/**
 * Record a write, INSIDE THE CALLER'S TRANSACTION (a `withTenant` client). The provider is the
 * connection's, never the caller's. Enqueuing the same deduplication key again returns the first row.
 */
export async function enqueue(c: PoolClient, m: {
  orgId: string; connectionId: string; operation: string; dedupeKey: string; payload: unknown;
}): Promise<{ id: string; created: boolean }> {
  const ins = await c.query<{ id: string }>(
    `INSERT INTO integration_outbox (org_id, connection_id, provider, operation, dedupe_key, payload)
     SELECT k.org_id, k.id, k.provider, $3, $4, $5::jsonb
       FROM integration_connections k WHERE k.id = $2 AND k.org_id = $1
     ON CONFLICT (connection_id, dedupe_key) DO NOTHING
     RETURNING id`,
    [m.orgId, m.connectionId, m.operation, m.dedupeKey, JSON.stringify(m.payload ?? null)],
  );
  if (ins.rows[0]) return { id: ins.rows[0].id, created: true };
  const existing = await c.query<{ id: string }>(
    'SELECT id FROM integration_outbox WHERE org_id = $1 AND connection_id = $2 AND dedupe_key = $3',
    [m.orgId, m.connectionId, m.dedupeKey],
  );
  if (!existing.rows[0]) throw new Error(`No integration ${m.connectionId} in this organisation.`);
  return { id: existing.rows[0].id, created: false };
}

interface ClaimedRow {
  id: string; org_id: string; connection_id: string; provider: Provider; operation: string;
  dedupe_key: string; payload: unknown; attempts: number; uncertain: boolean; next_attempt_at: Date;
}
interface ConnectionRow { id: string; external_id: string | null; config: Record<string, unknown>; sealed: Buffer | null }

export interface SweepResult { claimed: number; sent: number; found: number; failed: number; dead: number; deferred: number }
export interface OutboxLog { info(o: object, m: string): void; warn(o: object, m: string): void }

let sweeping = false;

/**
 * One turn of the sender: claim what is due, send it, settle each row. Rows whose sender died
 * mid-call (`sending` past their lease) are claimed again as uncertain. One turn at a time per
 * process; `SKIP LOCKED` keeps two processes from taking the same row.
 */
export async function sendDue(opts: { signingKeyPem: string; batch?: number; log?: OutboxLog }): Promise<SweepResult> {
  const result: SweepResult = { claimed: 0, sent: 0, found: 0, failed: 0, dead: 0, deferred: 0 };
  if (sweeping) return result;
  sweeping = true;
  try {
    await pruneIntegrations();
    const rows = await withSystem(async (c) => (await c.query<ClaimedRow>(
      `UPDATE integration_outbox o
          SET state = 'sending', lease_until = now() + interval '${LEASE}', attempts = o.attempts + 1,
              -- Taken back from a sender whose lease ran out: it may have written before it died.
              uncertain = o.uncertain OR o.state = 'sending'
        WHERE o.id IN (
              SELECT x.id FROM integration_outbox x
                JOIN integration_connections k ON k.id = x.connection_id
               -- A disabled connection's messages wait for it rather than going anywhere.
               WHERE k.status = 'active'
                 AND ((x.state = 'pending' AND x.next_attempt_at <= now())
                   OR (x.state = 'sending' AND x.lease_until < now()))
               ORDER BY x.next_attempt_at
               FOR UPDATE OF x SKIP LOCKED
               LIMIT $1)
        RETURNING o.id, o.org_id, o.connection_id, o.provider, o.operation, o.dedupe_key, o.payload,
                  o.attempts, o.uncertain, o.next_attempt_at`,
      [opts.batch ?? 20],
    )).rows
      // RETURNING keeps no order. Oldest due first, so a burst is sent in the order it was caused.
      .sort((a, b) => a.next_attempt_at.getTime() - b.next_attempt_at.getTime()));
    result.claimed = rows.length;
    if (rows.length === 0) return result;

    const connections = await withSystem(async (c) => new Map((await c.query<ConnectionRow>(
      `SELECT k.id, k.external_id, k.config, cr.sealed
         FROM integration_connections k
         LEFT JOIN integration_credentials cr ON cr.connection_id = k.id AND cr.kind = 'token'
        WHERE k.id = ANY($1::uuid[])`,
      [[...new Set(rows.map((r) => r.connection_id))]],
    )).rows.map((r) => [r.id, r])));
    const key = integrationKey(opts.signingKeyPem);

    for (const r of rows) {
      const m: OutboxMessage = {
        id: r.id, orgId: r.org_id, connectionId: r.connection_id, provider: r.provider, operation: r.operation,
        dedupeKey: r.dedupe_key, payload: r.payload, attempts: r.attempts, uncertain: r.uncertain,
      };
      const labels = { provider: m.provider };
      const sender = senders.get(m.provider);
      if (!sender) {
        await settleFailure(m, new IntegrationError('bad_payload',
          `Nothing on this farm sends ${m.provider} writes yet, so "${m.operation}" cannot be delivered.`), result, opts.log);
        continue;
      }
      const wait = bucketFor(m.provider, Date.now()).take(Date.now());
      if (wait > 0) {
        await withSystem((c) => c.query(
          `UPDATE integration_outbox SET state = 'pending', lease_until = NULL, attempts = attempts - 1,
                  next_attempt_at = now() + make_interval(secs => $2::double precision / 1000)
            WHERE id = $1 AND state = 'sending'`, [m.id, wait]));
        integrationCalls.inc({ ...labels, outcome: 'deferred', category: '' });
        result.deferred++;
        continue;
      }
      const conn = connections.get(m.connectionId);
      const token = conn?.sealed ? openCredential(key, m.orgId, m.connectionId, 'token', conn.sealed) : null;
      if (conn?.sealed && token === null) {
        await settleFailure(m, new IntegrationError('auth',
          'The connection\'s token no longer opens: the farm\'s signing key changed. Set the token again.'), result, opts.log);
        continue;
      }
      const ctx: SendContext = {
        token,
        connection: { id: m.connectionId, externalId: conn?.external_id ?? null, config: conn?.config ?? {} },
        signal: AbortSignal.timeout(sendTimeoutMs),
      };
      const t0 = process.hrtime.bigint();
      try {
        const earlier = m.uncertain ? await bounded(sender.find(m, ctx), ctx.signal) : null;
        if (earlier) {
          await markSent(m, earlier);
          integrationCalls.inc({ ...labels, outcome: 'found', category: '' });
          result.found++;
          opts.log?.info({ ...logFields(m), externalId: earlier }, 'integration write was already made; not sent again');
          continue;
        }
        const { externalId } = await bounded(sender.send(m, ctx), ctx.signal);
        await markSent(m, externalId);
        integrationCalls.inc({ ...labels, outcome: 'sent', category: '' });
        result.sent++;
        opts.log?.info({ ...logFields(m), externalId }, 'integration write sent');
      } catch (err) {
        await settleFailure(m, asIntegrationError(err), result, opts.log);
      } finally {
        integrationCallDuration.observe({ provider: m.provider }, Number(process.hrtime.bigint() - t0) / 1e9);
      }
    }
    return result;
  } finally {
    sweeping = false;
  }
}

const logFields = (m: OutboxMessage) => ({
  org_id: m.orgId, connection_id: m.connectionId, outbox_id: m.id, provider: m.provider,
  operation: m.operation, attempt: m.attempts,
});

function asIntegrationError(err: unknown): IntegrationError {
  if (err instanceof IntegrationError) return err;
  const e = err as Error;
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
    return new IntegrationError('outage', `No answer within ${sendTimeoutMs / 1000} s.`, { maybeWritten: true });
  }
  return new IntegrationError('unknown', String(e?.message ?? err).slice(0, 400), { maybeWritten: true });
}

/** A sender that ignores its signal still cannot hold a sweep past the timeout. */
function bounded<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

async function markSent(m: OutboxMessage, externalId: string): Promise<void> {
  await withSystem((c) => c.query(
    `UPDATE integration_outbox
        SET state = 'sent', sent_at = now(), lease_until = NULL, external_id = left($2, 300),
            last_category = NULL, last_error = NULL
      WHERE id = $1 AND state = 'sending'`,
    [m.id, String(externalId)],
  ));
}

async function settleFailure(m: OutboxMessage, e: IntegrationError, result: SweepResult, log?: OutboxLog): Promise<void> {
  const dead = e.category === 'auth' || e.category === 'bad_payload'
    || m.attempts >= (e.category === 'rate_limit' ? RATE_LIMIT_MAX_ATTEMPTS : MAX_ATTEMPTS);
  const delay = e.category === 'rate_limit' && e.retryAfterMs !== undefined
    ? Math.min(Math.max(e.retryAfterMs, 1000), 3_600_000)
    : backoffMs(m.attempts);
  await withSystem((c) => c.query(
    `UPDATE integration_outbox
        SET state = $2, lease_until = NULL, uncertain = uncertain OR $3,
            next_attempt_at = now() + make_interval(secs => $4::double precision / 1000),
            last_category = $5, last_error = left($6, 500)
      WHERE id = $1 AND state = 'sending'`,
    [m.id, dead ? 'dead' : 'pending', e.maybeWritten, delay, e.category, e.message],
  ));
  integrationCalls.inc({ provider: m.provider, outcome: 'failed', category: e.category });
  result.failed++;
  if (dead) {
    integrationDead.inc({ provider: m.provider, category: e.category });
    result.dead++;
  }
  log?.warn({ ...logFields(m), category: e.category, dead, error: e.message },
    dead ? 'integration write given up' : 'integration write failed; will retry');
}

/** Events and settled messages older than RETENTION_DAYS go, at most once an hour. */
export async function pruneIntegrations(now = Date.now()): Promise<void> {
  if (now - lastPrune < 3_600_000) return;
  lastPrune = now;
  await withSystem(async (c) => {
    await c.query(`DELETE FROM integration_events WHERE received_at < now() - make_interval(days => $1)`, [RETENTION_DAYS]);
    await c.query(
      `DELETE FROM integration_outbox WHERE state IN ('sent', 'dead') AND created_at < now() - make_interval(days => $1)`,
      [RETENTION_DAYS]);
  });
}
