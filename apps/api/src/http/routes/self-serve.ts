import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ApiError, badRequest, conflict, notFound } from '../errors.ts';
import { requireOperator } from '../server.ts';
import { origin } from '../../audit.ts';
import {
  completeReset, createInvite, MIN_PASSWORD_LENGTH, normaliseEmail, requestReset, signUp, verifyEmail,
  type SelfServe,
} from '../../accounts.ts';

/**
 * SELF-SERVE ACCOUNTS (ADR-0076): sign-up, the address check, password reset, and the operator's
 * invitations. Every route here but the last is reachable without a session, so each has a per-IP
 * budget of its own, on top of the per-address mail limit in `accounts.ts`.
 *
 * OFF UNLESS TURNED ON. With `MFARM_SIGNUP=off` the sign-up routes answer 404, and with no mail the
 * reset routes do; `GET /v1/auth/options` is how the sign-in page knows which links to draw.
 */
export const DEFAULT_SELF_SERVE_RATE_LIMIT_MAX = 5;

export interface SelfServeRoutesOptions {
  selfServe: SelfServe;
  /** Per-IP requests per ten minutes, per route. Tests raise it; a deployment leaves it alone. */
  rateLimitMax?: number;
}

export async function selfServeRoutes(app: FastifyInstance, opts: SelfServeRoutesOptions): Promise<void> {
  const s = opts.selfServe;
  const limited = (name: string) => ({
    config: {
      rateLimit: {
        max: opts.rateLimitMax ?? DEFAULT_SELF_SERVE_RATE_LIMIT_MAX,
        timeWindow: '10 minutes',
        keyGenerator: (req: FastifyRequest) => `${name}:${req.ip}`,
        errorResponseBuilder: (_req: FastifyRequest, ctx: { ttl: number; statusCode: number }) =>
          new ApiError(ctx.statusCode, 'rate_limited', `Too many attempts from here. Retry after ${Math.ceil(ctx.ttl / 1000)}s.`),
      },
    },
  });
  const resetOn = () => Boolean(s.mailer && s.publicUrl);
  const password = (raw: unknown): string => {
    const p = typeof raw === 'string' ? raw : '';
    if (p.length < MIN_PASSWORD_LENGTH) throw badRequest(`The password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
    if (p.length > 1024) throw badRequest('That password is too long.');
    return p;
  };

  /** GET /v1/auth/options — what the sign-in page may offer. Public: it is asked before anyone signs in. */
  app.get('/auth/options', async () => ({ signup: s.signup, passwordReset: resetOn() }));

  /** POST /v1/auth/password/forgot { email } — always 202, whether or not the address has an account. */
  app.post<{ Body: { email?: unknown } }>('/auth/password/forgot', limited('forgot'), async (req, reply) => {
    if (!resetOn()) throw notFound('Password reset');
    const email = normaliseEmail(req.body?.email);
    if (!email) throw badRequest('Enter an email address.');
    await requestReset(s, email, origin(req));
    return reply.code(202).send({ ok: true, message: 'If that address has an account, a link to reset its password is on its way.' });
  });

  /** POST /v1/auth/password/reset { token, password } — set a new password with the link from the mail. */
  app.post<{ Body: { token?: unknown; password?: unknown } }>('/auth/password/reset', limited('reset'), async (req) => {
    if (!resetOn()) throw notFound('Password reset');
    const pw = password(req.body?.password);
    if (!(await completeReset(req.body?.token, pw, origin(req)))) {
      throw badRequest('This link has expired or was already used. Ask for a new one.');
    }
    return { ok: true };
  });

  /**
   * POST /v1/auth/signup { email, password, orgName, invite? } — a person and an org they own.
   * `open`: 202 and a link in the mail, the same answer for an address that already has an account.
   * `invite`: 201, signed-up and confirmed, or 400 for an invitation that is not for this address.
   */
  app.post<{ Body: { email?: unknown; password?: unknown; orgName?: unknown; invite?: unknown } }>(
    '/auth/signup', limited('signup'), async (req, reply) => {
      if (s.signup === 'off') throw notFound('Sign-up');
      const email = normaliseEmail(req.body?.email);
      if (!email) throw badRequest('Enter an email address.');
      const pw = password(req.body?.password);
      const orgName = typeof req.body?.orgName === 'string' ? req.body.orgName.trim().replace(/\s+/g, ' ') : '';
      if (!orgName || orgName.length > 80) throw badRequest('Name your organisation (up to 80 characters).');
      if (s.signup === 'invite' && typeof req.body?.invite !== 'string') {
        throw badRequest('Sign-up on this farm is by invitation. Open the link in your invitation.');
      }
      const out = await signUp(s, { email, password: pw, orgName, invite: req.body?.invite }, origin(req));
      if (out.status === 'invalid_invite') throw badRequest('This invitation has expired, was already used, or is for another address.');
      if (out.status === 'exists') throw conflict('account_exists', 'This address already has an account. Sign in instead.');
      if (out.status === 'created' && out.verified) {
        return reply.code(201).send({ ok: true, verified: true, message: 'Your account is ready. Sign in.' });
      }
      return reply.code(202).send({
        ok: true, verified: false,
        message: 'Check your email: a link to confirm your address is on its way. Sign in after you open it.',
      });
    });

  /** POST /v1/auth/verify { token } — confirm the address with the link from the sign-up mail. */
  app.post<{ Body: { token?: unknown } }>('/auth/verify', limited('verify'), async (req) => {
    if (s.signup === 'off') throw notFound('Sign-up');
    if (!(await verifyEmail(req.body?.token, origin(req)))) {
      throw badRequest('This link has expired or was already used. Sign in to get a new one.');
    }
    return { ok: true, message: 'Your address is confirmed. Sign in.' };
  });

  /**
   * POST /v1/infra/signup-invites { email } — FLEET OPERATOR. An invitation to create an account and
   * an org. The link comes back here, and is also mailed when mail is configured.
   */
  app.post<{ Body: { email?: unknown } }>('/infra/signup-invites', async (req, reply) => {
    const { userId } = requireOperator(req);
    if (s.signup === 'off') throw conflict('signup_off', 'Sign-up is off on this farm (MFARM_SIGNUP=off), so an invitation would lead nowhere.');
    const email = normaliseEmail(req.body?.email);
    if (!email) throw badRequest('Enter an email address.');
    return reply.code(201).send(await createInvite(s, userId, email));
  });
}
