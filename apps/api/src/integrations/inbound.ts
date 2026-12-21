import { withSystem } from '../db.ts';
import { integrationInbound } from '../metrics.ts';
import { openCredential } from './credentials.ts';
import {
  deliveryIdOf, HOOK_PROVIDERS, type HookProvider, kindOf, linearFresh, signatureOk,
} from './signatures.ts';

/**
 * ONE WEBHOOK DELIVERY, FROM THE RAW REQUEST TO A STORED ROW (ADR-0059 §1–§3).
 *
 * The URL names the connection: `/v1/integrations/hooks/<provider>/<connection id>`. The connection
 * says which org the delivery is for and holds the signing secret, so nothing in the body is trusted,
 * or even parsed, before the signature over its bytes checks out.
 *
 * Every refusal says as little as possible to the caller (an unknown, disabled or unconfigured
 * connection is one 404) and as much as is useful to the org that owns the connection, on its row:
 * `last_rejected_reason` is what a person setting a webhook up needs when nothing arrives.
 *
 * A stored delivery is answered at once. Deciding what it starts happens later, from the row: nothing
 * slow, and nothing that can fail for reasons of its own, runs inside a provider's request.
 */

export type InboundOutcome = 'stored' | 'duplicate' | 'bad_signature' | 'stale' | 'unknown_hook' | 'bad_request';

export interface InboundResult {
  readonly outcome: InboundOutcome;
  readonly status: 200 | 400 | 401 | 404;
  readonly message: string;
  readonly eventId?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface HookRow { id: string; org_id: string; provider: string; status: string; sealed: Buffer | null }

export async function receiveDelivery(args: {
  provider: string;
  connectionId: string;
  body: Buffer;
  headers: Record<string, string | string[] | undefined>;
  key: Buffer;
  nowMs?: number;
}): Promise<InboundResult> {
  const provider = (HOOK_PROVIDERS as readonly string[]).includes(args.provider) ? args.provider as HookProvider : null;
  const done = (r: InboundResult): InboundResult => {
    integrationInbound.inc({ provider: provider ?? 'unknown', outcome: r.outcome });
    return r;
  };
  const unknown = done.bind(null, { outcome: 'unknown_hook', status: 404, message: 'No such webhook.' });
  if (!provider || !UUID.test(args.connectionId)) return unknown();

  const hook = await withSystem(async (c) => (await c.query<HookRow>(
    `SELECT k.id, k.org_id, k.provider, k.status, cr.sealed
       FROM integration_connections k
       LEFT JOIN integration_credentials cr ON cr.connection_id = k.id AND cr.kind = 'webhook_secret'
      WHERE k.id = $1`, [args.connectionId])).rows[0]);
  if (!hook || hook.provider !== provider) return unknown();

  const reject = async (r: InboundResult, reason: string): Promise<InboundResult> => {
    await withSystem((c) => c.query(
      `UPDATE integration_connections SET last_rejected_at = now(), last_rejected_reason = left($2, 200) WHERE id = $1`,
      [hook.id, reason]));
    return done(r);
  };
  if (hook.status !== 'active') {
    return reject({ outcome: 'unknown_hook', status: 404, message: 'No such webhook.' },
      'A delivery arrived while the connection was disabled.');
  }
  const secret = hook.sealed ? openCredential(args.key, hook.org_id, hook.id, 'webhook_secret', hook.sealed) : null;
  if (secret === null) {
    return reject({ outcome: 'unknown_hook', status: 404, message: 'No such webhook.' },
      hook.sealed
        ? 'The webhook secret no longer opens (the farm\'s signing key changed). Set it again.'
        : 'A delivery arrived, but no webhook secret is set for this connection.');
  }

  if (!signatureOk(provider, secret, args.body, args.headers)) {
    return reject({ outcome: 'bad_signature', status: 401, message: 'The signature does not match.' },
      'A delivery\'s signature did not match the webhook secret set here.');
  }
  const deliveryId = deliveryIdOf(provider, args.headers);
  if (!deliveryId) {
    return reject({ outcome: 'bad_request', status: 400, message: 'The delivery has no delivery id.' },
      `A signed delivery arrived without its ${provider === 'github' ? 'X-GitHub-Delivery' : 'Linear-Delivery'} header.`);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(args.body.toString('utf8'));
  } catch {
    return reject({ outcome: 'bad_request', status: 400, message: 'The body is not JSON.' },
      'A signed delivery arrived whose body is not JSON (is the webhook set to send application/json?).');
  }
  if (provider === 'linear' && !linearFresh(payload, args.nowMs ?? Date.now())) {
    return reject({ outcome: 'stale', status: 401, message: 'The delivery is too old.' },
      'A delivery was more than a minute away from the farm\'s clock (Linear\'s webhookTimestamp).');
  }

  const kind = kindOf(provider, args.headers, payload);
  const stored = await withSystem(async (c) => {
    const ins = await c.query<{ id: string }>(
      `INSERT INTO integration_events (org_id, connection_id, provider, delivery_id, kind, payload)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       ON CONFLICT (connection_id, delivery_id) DO NOTHING
       RETURNING id`,
      [hook.org_id, hook.id, provider, deliveryId, kind, JSON.stringify(payload)]);
    await c.query('UPDATE integration_connections SET last_delivery_at = now() WHERE id = $1', [hook.id]);
    return ins.rows[0]?.id ?? null;
  });
  return stored
    ? done({ outcome: 'stored', status: 200, message: 'Received.', eventId: stored })
    : done({ outcome: 'duplicate', status: 200, message: 'Already received.' });
}
