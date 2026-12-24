import { errorFromStatus, IntegrationError, registerSender, type OutboxMessage, type SendContext, type Sender } from './outbox.ts';

/**
 * SLACK, AS FAR AS A MESSAGE IN A CHANNEL (ADR-0059 §5–§7, MFarm Arc P2-1 #310).
 *
 * One operation: `post_message`, text in the channel a connection names (`config.reportsChannel`).
 * Its first user is the weekly shadow-mode report (`missions/weekly.ts`). The Slack app with buttons
 * (Socket Mode, P1-4 #302) is a different thing and waits for the owner's channel layout (#284).
 *
 * A BOT TOKEN (`xoxb-…`), sent as a bearer. Scopes: `chat:write` to post, `channels:history` (or
 * `groups:history` for a private channel) so a retry can look before it posts again. The bot must be
 * in the channel.
 *
 * NOTHING POSTS TWICE. The message carries Slack's own message metadata with the outbox row's
 * deduplication key. An attempt that may have reached Slack (`uncertain`) first reads the channel's
 * recent history for that key; found means posted.
 *
 * ONE HOST. `MFARM_SLACK_API_URL` exists for tests and is refused unless it is Slack's own or loopback.
 * The external id kept is `<channel>/<ts>`, which is how Slack names a message.
 */

export const SLACK_API = 'https://slack.com/api';
export const POST_MESSAGE = 'post_message';
export const METADATA_EVENT = 'mfarm_message';
/** How far back a retry looks for its own message: longer than the outbox keeps trying. */
const FIND_WINDOW_S = 2 * 86_400;

export interface PostMessagePayload {
  channel: string;
  text: string;
}

export function slackEndpoint(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.MFARM_SLACK_API_URL;
  if (!raw) return SLACK_API;
  const u = new URL(raw);
  if (u.hostname === 'slack.com' || u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]') return u.toString().replace(/\/$/, '');
  throw new Error(`MFARM_SLACK_API_URL may name only Slack's API or a loopback address, not ${u.hostname}`);
}

// Slack answers a refusal with a 200 and `ok: false`. What each error means for the write:
const AUTH = new Set(['not_authed', 'invalid_auth', 'account_inactive', 'token_revoked', 'token_expired', 'no_permission',
  'missing_scope', 'not_allowed_token_type', 'ekm_access_denied', 'team_access_not_granted']);
const OUTAGE = new Set(['internal_error', 'fatal_error', 'service_unavailable', 'request_timeout']);

interface SlackAnswer { ok: boolean; error?: string; ts?: string; channel?: string; messages?: Array<{ ts: string; metadata?: { event_type?: string; event_payload?: { key?: unknown } } }> }

async function call(ctx: SendContext, method: string, init: { body?: unknown; query?: Record<string, string> }, writes: boolean): Promise<SlackAnswer> {
  if (!ctx.token) throw new IntegrationError('auth', 'No Slack token is set on this connection.', { maybeWritten: false });
  const url = new URL(`${slackEndpoint()}/${method}`);
  for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v);
  let res: Response;
  try {
    res = await fetch(url, {
      method: init.body === undefined ? 'GET' : 'POST', signal: ctx.signal,
      headers: { authorization: `Bearer ${ctx.token}`, ...(init.body === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch (err) {
    throw new IntegrationError('outage', `Slack did not answer: ${(err as Error).message}`.slice(0, 400), { maybeWritten: writes });
  }
  const text = await res.text();
  if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 300), res.headers.get('retry-after'));
  let body: SlackAnswer;
  try { body = JSON.parse(text); } catch { throw new IntegrationError('unknown', `Slack answered with something that is not JSON (${res.status}).`, { maybeWritten: writes }); }
  if (!body.ok) {
    const e = String(body.error ?? 'error').slice(0, 200);
    if (AUTH.has(e)) throw new IntegrationError('auth', `Slack refused the token: ${e}`, { maybeWritten: false });
    if (e === 'ratelimited') throw new IntegrationError('rate_limit', 'Slack: ratelimited', { maybeWritten: false });
    if (OUTAGE.has(e)) throw new IntegrationError('outage', `Slack: ${e}`, { maybeWritten: writes });
    throw new IntegrationError('bad_payload', `Slack refused the message: ${e}`, { maybeWritten: false });
  }
  return body;
}

export const slackSender: Sender = {
  async send(m: OutboxMessage, ctx: SendContext) {
    if (m.operation !== POST_MESSAGE) {
      throw new IntegrationError('bad_payload', `This farm sends Slack only "${POST_MESSAGE}", not "${m.operation}".`, { maybeWritten: false });
    }
    const p = m.payload as PostMessagePayload;
    const out = await call(ctx, 'chat.postMessage', {
      body: {
        channel: p.channel, text: p.text, unfurl_links: false, unfurl_media: false,
        metadata: { event_type: METADATA_EVENT, event_payload: { key: m.dedupeKey } },
      },
    }, true);
    if (!out.ts) throw new IntegrationError('unknown', 'Slack did not say the message was posted.');
    return { externalId: `${out.channel ?? p.channel}/${out.ts}` };
  },
  async find(m: OutboxMessage, ctx: SendContext) {
    const p = m.payload as PostMessagePayload;
    const out = await call(ctx, 'conversations.history', {
      query: { channel: p.channel, include_all_metadata: 'true', limit: '200', oldest: String(Math.floor(Date.now() / 1000) - FIND_WINDOW_S) },
    }, false);
    const hit = (out.messages ?? []).find((x) => x.metadata?.event_type === METADATA_EVENT && x.metadata.event_payload?.key === m.dedupeKey);
    return hit ? `${p.channel}/${hit.ts}` : null;
  },
};

/** Registered once by the server. Returns the undo, for tests. */
export function registerSlack(): () => void {
  return registerSender('slack', slackSender);
}
