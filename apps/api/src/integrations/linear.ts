import { errorFromStatus, IntegrationError, registerSender, type OutboxMessage, type SendContext, type Sender } from './outbox.ts';

/**
 * LINEAR, AS FAR AS AN APPROVED BUG (ADR-0059 §5–§7, AI Explore E5.2, MFarm Arc P1-6 #304).
 *
 * One operation: `create_issue`, an approved bug draft filed in the team the connection names
 * (`config.bugTeamId`, with `config.bugLabelIds` when set). Missions that start from a Linear ticket,
 * and verdicts posted back on it, are P1-5 (#303) and need the owner's teams and states (#283).
 *
 * ONE ENDPOINT. Linear's API is GraphQL at one URL; nothing an event, a ticket or a screen carries is
 * ever fetched (§7). `MFARM_LINEAR_API_URL` exists for tests and is refused unless it is Linear's own
 * host or a loopback address.
 *
 * NOTHING FILES TWICE. The issue's description carries a hidden marker with the outbox row's
 * deduplication key. An attempt that may have reached Linear (`uncertain`) is preceded by a search
 * for that marker; found means filed.
 *
 * The external id kept is the issue's URL: what a person opens, and unique.
 */

export const LINEAR_API = 'https://api.linear.app/graphql';
export const CREATE_ISSUE = 'create_issue';

export interface CreateIssuePayload {
  teamId: string;
  labelIds?: string[];
  title: string;
  description: string;
}

/** The marker a filed issue carries, so a retry can find it. Not shown by Linear's Markdown. */
export const markerOf = (dedupeKey: string) => `<!-- mfarm:${dedupeKey} -->`;

export function linearEndpoint(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.MFARM_LINEAR_API_URL;
  if (!raw) return LINEAR_API;
  const u = new URL(raw);
  if (u.hostname === 'api.linear.app' || u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]') return u.toString();
  throw new Error(`MFARM_LINEAR_API_URL may name only Linear's API or a loopback address, not ${u.hostname}`);
}

async function graphql<T>(ctx: SendContext, query: string, variables: Record<string, unknown>): Promise<T> {
  if (!ctx.token) throw new IntegrationError('auth', 'No Linear token is set on this connection.', { maybeWritten: false });
  let res: Response;
  try {
    res = await fetch(linearEndpoint(), {
      method: 'POST', signal: ctx.signal,
      // An OAuth token is sent as a bearer; a personal API key is sent bare. Both are accepted this way.
      headers: { 'content-type': 'application/json', authorization: ctx.token.startsWith('lin_api_') ? ctx.token : `Bearer ${ctx.token}` },
      body: JSON.stringify({ query, variables }),
    });
  } catch (err) {
    throw new IntegrationError('outage', `Linear did not answer: ${(err as Error).message}`.slice(0, 400));
  }
  const text = await res.text();
  if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 300), res.headers.get('retry-after'));
  let body: { data?: T; errors?: Array<{ message?: string; extensions?: { code?: string } }> };
  try { body = JSON.parse(text); } catch { throw new IntegrationError('unknown', `Linear answered with something that is not JSON (${res.status}).`); }
  if (body.errors?.length) {
    const e = body.errors[0]!;
    const code = e.extensions?.code ?? '';
    const what = `${code ? `${code}: ` : ''}${e.message ?? 'error'}`.slice(0, 400);
    // Linear reports a refusal in the body of a 200: an expired token, a rate limit, a bad input.
    if (/AUTHENTICATION|FORBIDDEN/i.test(code)) throw new IntegrationError('auth', what, { maybeWritten: false });
    if (/RATELIMITED/i.test(code)) throw new IntegrationError('rate_limit', what, { maybeWritten: false });
    throw new IntegrationError('bad_payload', what, { maybeWritten: false });
  }
  return body.data as T;
}

const CREATE = `mutation MfarmFileBug($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { id url } }
}`;
const FIND = `query MfarmFindBug($marker: String!) {
  issues(first: 1, filter: { description: { contains: $marker } }) { nodes { url } }
}`;

export const linearSender: Sender = {
  async send(m: OutboxMessage, ctx: SendContext) {
    if (m.operation !== CREATE_ISSUE) {
      throw new IntegrationError('bad_payload', `This farm sends Linear only "${CREATE_ISSUE}", not "${m.operation}".`, { maybeWritten: false });
    }
    const p = m.payload as CreateIssuePayload;
    const input: Record<string, unknown> = {
      teamId: p.teamId, title: p.title,
      description: `${p.description}\n\n${markerOf(m.dedupeKey)}`,
    };
    if (p.labelIds?.length) input.labelIds = p.labelIds;
    const out = await graphql<{ issueCreate: { success: boolean; issue: { id: string; url: string } | null } }>(ctx, CREATE, { input });
    if (!out?.issueCreate?.success || !out.issueCreate.issue?.url) {
      throw new IntegrationError('unknown', 'Linear did not say the issue was created.');
    }
    return { externalId: out.issueCreate.issue.url };
  },
  async find(m: OutboxMessage, ctx: SendContext) {
    const out = await graphql<{ issues: { nodes: Array<{ url: string }> } }>(ctx, FIND, { marker: markerOf(m.dedupeKey) });
    return out?.issues?.nodes?.[0]?.url ?? null;
  },
};

/** Registered once by the server. Returns the undo, for tests. */
export function registerLinear(): () => void {
  return registerSender('linear', linearSender);
}
