import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * IS THIS DELIVERY FROM THE TOOL? (ADR-0059 §2)
 *
 * Checked over the RAW BODY, before anything is parsed: a signature is over bytes, and JSON that was
 * parsed and serialised again is not the same bytes. Compared in constant time, and only after the
 * lengths agree, so neither the time a comparison takes nor an exception says how much of a guess was
 * right.
 *
 * Pure functions, no I/O: the route reads the secret, these decide.
 */

export type HookProvider = 'github' | 'linear';
export const HOOK_PROVIDERS: readonly HookProvider[] = ['github', 'linear'];

const hmacHex = (secret: string, body: Buffer) => createHmac('sha256', secret).update(body).digest('hex');

function sameHex(expected: string, presented: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(presented)) return false;
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(presented.toLowerCase(), 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** GitHub: `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the body>`. */
export function githubSignatureOk(secret: string, body: Buffer, header: string | undefined): boolean {
  if (!header || !header.startsWith('sha256=')) return false;
  return sameHex(hmacHex(secret, body), header.slice('sha256='.length));
}

/** Linear: `Linear-Signature: <hex HMAC-SHA256 of the body>`. */
export function linearSignatureOk(secret: string, body: Buffer, header: string | undefined): boolean {
  if (!header) return false;
  return sameHex(hmacHex(secret, body), header.trim());
}

/**
 * Linear puts the time it sent the delivery in the body (`webhookTimestamp`, milliseconds), and asks
 * receivers to refuse one more than a minute away, so a delivery captured once cannot be replayed
 * later. GitHub sends no time; a replay of a GitHub delivery carries its old delivery id and is
 * stopped by the unique key instead.
 */
export const LINEAR_MAX_SKEW_MS = 60_000;

export function linearFresh(payload: unknown, nowMs: number): boolean {
  const ts = (payload as { webhookTimestamp?: unknown } | null)?.webhookTimestamp;
  return typeof ts === 'number' && Number.isFinite(ts) && Math.abs(nowMs - ts) <= LINEAR_MAX_SKEW_MS;
}

export function signatureOk(
  provider: HookProvider, secret: string, body: Buffer, headers: Record<string, string | string[] | undefined>,
): boolean {
  const one = (h: string | string[] | undefined) => (Array.isArray(h) ? h[0] : h);
  return provider === 'github'
    ? githubSignatureOk(secret, body, one(headers['x-hub-signature-256']))
    : linearSignatureOk(secret, body, one(headers['linear-signature']));
}

/** The provider's id for this delivery, which a retry repeats. */
export function deliveryIdOf(provider: HookProvider, headers: Record<string, string | string[] | undefined>): string | null {
  const raw = headers[provider === 'github' ? 'x-github-delivery' : 'linear-delivery'];
  const v = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  return v && v.length <= 200 ? v : null;
}

/** `pull_request.opened`, `ping`, `Issue.update`: what happened, from the header and the body. */
export function kindOf(provider: HookProvider, headers: Record<string, string | string[] | undefined>, payload: unknown): string {
  const p = (payload ?? {}) as { action?: unknown; type?: unknown };
  const action = typeof p.action === 'string' ? p.action : null;
  const one = (h: string | string[] | undefined) => (Array.isArray(h) ? h[0] : h)?.trim() || null;
  const base = provider === 'github'
    ? one(headers['x-github-event'])
    : (typeof p.type === 'string' ? p.type : one(headers['linear-event']));
  return `${base ?? 'unknown'}${action ? `.${action}` : ''}`.slice(0, 120);
}
