import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ApiError, badRequest } from '../errors.ts';
import { requireUser } from '../server.ts';
import {
  clearedCookie, login, logout, mintSessionAfterMfa, sessionCookie, SESSION_COOKIE, type UserSession,
} from '../../users.ts';
import {
  checkSecondFactor, failChallenge, mfaKey, mfaStatus, readChallenge, spendChallenge, CHALLENGE_MAX_ATTEMPTS,
} from '../../mfa.ts';
import { withSystem } from '../../db.ts';
import { origin, recordSecurityEvent } from '../../audit.ts';
import { resendVerification } from '../../accounts.ts';

/**
 * Sign-in for people.
 *
 * Everything else in this API is a machine talking to a machine, and the difference shows up in
 * three places here: the credential is low-entropy so the failure path must not be a guessing oracle,
 * the caller is a browser so the credential comes back as a cookie rather than in a body, and the
 * response has to carry a CSRF token because the cookie alone is not sufficient authority for an
 * unsafe request.
 */
/**
 * Login attempts per minute from one address.
 *
 * Much tighter than the general limit, because this is the one endpoint where the credential is
 * short enough to guess and the general limit is sized for machines. Ten a minute is far more than a
 * person mistyping a password and far less than useful for a guessing run.
 *
 * Per IP rather than per account on purpose. Keying on the submitted email would let anyone lock a
 * named colleague out of their own account by spending the budget for them, which turns a defence
 * into a denial of service against the one user it is supposed to protect.
 *
 * This depends on `TRUST_PROXY` being right. With a proxy in front and that flag off, `req.ip` is the
 * proxy for every caller, this budget becomes one global budget, and the lockout it causes is the
 * one the paragraph above is trying to avoid — for everybody at once.
 */
export const DEFAULT_LOGIN_RATE_LIMIT_MAX = 10;

export interface AuthRoutesOptions {
  /**
   * Overrides the default above. Exists for tests, which sign in far more often in a few seconds
   * than a person ever would and would otherwise spend the budget on themselves — the same reason
   * `readyRateLimitMax` exists. A deployment should leave it alone.
   */
  loginRateLimitMax?: number;
}

export async function authRoutes(
  app: FastifyInstance,
  routeOptions: AuthRoutesOptions = {},
): Promise<void> {
  const loginOpts = {
    config: {
      rateLimit: {
        max: routeOptions.loginRateLimitMax ?? DEFAULT_LOGIN_RATE_LIMIT_MAX,
        timeWindow: '1 minute',
        // Distinct prefix so the budget is this route's alone: sharing a key with the global bucket
        // would let ordinary console traffic spend the login allowance and vice versa.
        keyGenerator: (req: FastifyRequest) => `login:${req.ip}`,
        // Must be an Error. The plugin `throw`s this, so a plain object reaches the error handler as
        // an unrecognised throwable and comes back 500 — on the path that exists to return 429.
        errorResponseBuilder: (_req: FastifyRequest, ctx: { ttl: number; statusCode: number }) =>
          new ApiError(
            ctx.statusCode,
            'rate_limited',
            `Too many sign-in attempts. Retry after ${Math.ceil(ctx.ttl / 1000)}s.`,
          ),
      },
    },
  };

  // The second step's guesses share nothing with the password's, so it has its own per-IP budget of
  // the same size (ADR-0073).
  const mfaOpts = {
    config: {
      rateLimit: {
        ...loginOpts.config.rateLimit,
        keyGenerator: (req: FastifyRequest) => `mfa:${req.ip}`,
      },
    },
  };

  /**
   * POST /v1/auth/login
   *
   * One failure message for every reason, and the same status. Unknown email, wrong password, no
   * password set, removed from the org: distinguishing them tells an attacker which half of the
   * guess was right. `login()` also spends the same scrypt cost on an unknown account so the timing
   * does not answer the question the message refuses to.
   */
  app.post('/auth/login', loginOpts, async (req, reply) => {
    const body = (req.body ?? {}) as { email?: unknown; password?: unknown; org?: unknown };
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const org = typeof body.org === 'string' ? body.org.trim() : undefined;
    if (!email || !password) throw badRequest('email and password are required.');

    const session = await login(email, password, org);
    if (!session) {
      await recordFailedSignIn(email, org, origin(req));
      return reply.code(401).send({
        error: { code: 'invalid_credentials', message: 'That email and password do not match an account.' },
      });
    }

    /**
     * A SELF-SERVE ACCOUNT WHOSE ADDRESS IS NOT CONFIRMED (ADR-0076). The password was right, so this
     * tells the person nothing they did not know; the link goes out again (within the hourly limit).
     */
    if ('unverified' in session) {
      await resendVerification(app.selfServe, session.userId);
      return reply.code(403).send({ error: { code: 'email_unverified',
        message: `Confirm your address first: we have sent a link to ${session.email}. Open it, then sign in.` } });
    }

    /**
     * TWO-STEP SIGN-IN IS ON for this person (ADR-0073): the password bought a challenge, not a
     * session. 200 rather than 401, because nothing was wrong; no cookie, because nothing is signed
     * in yet. The second step is `POST /v1/auth/mfa`.
     */
    if ('mfa' in session) {
      return {
        mfaRequired: true,
        challenge: session.challenge,
        expiresAt: session.expiresAt.toISOString(),
      };
    }

    await recordSecurityEvent({
      orgId: session.orgId, kind: 'auth.signin', actorUserId: session.userId, actorEmail: email.toLowerCase(),
      ...origin(req),
    });
    return signedIn(reply, session, email);
  });

  /**
   * The answer to a sign-in, with its cookie.
   *
   * `secure` follows the deployment rather than a guess about the request: behind a reverse proxy
   * the connection to this process is plain HTTP even when the browser is on TLS, so trusting
   * req.protocol here would drop the flag on exactly the deployments that need it.
   */
  function signedIn(reply: FastifyReply, session: UserSession, email: string) {
    reply.header('set-cookie', sessionCookie(session.token, session.expiresAt, app.secureCookies));
    return {
      user: { id: session.userId, email },
      orgId: session.orgId,
      // Returned in the body, NOT in a cookie — the whole point of the double-submit is that this
      // value travels somewhere the browser will not attach automatically.
      csrfToken: session.csrf,
      expiresAt: session.expiresAt.toISOString(),
    };
  }

  /**
   * POST /v1/auth/mfa — the second step: the challenge from `/auth/login`, and a code from the
   * person's authenticator app or one of their recovery codes. PUBLIC, like `/auth/login`: the
   * challenge is the credential, and it is worth nothing without the password that minted it.
   *
   * Guessing is bounded twice: a challenge dies after five wrong codes (so one password buys five
   * guesses at a million-to-one code), and the route shares the sign-in's per-IP limit.
   */
  app.post('/auth/mfa', mfaOpts, async (req, reply) => {
    const body = (req.body ?? {}) as { challenge?: unknown; code?: unknown; recoveryCode?: unknown };
    const token = typeof body.challenge === 'string' ? body.challenge : '';
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    const recoveryCode = typeof body.recoveryCode === 'string' ? body.recoveryCode.trim() : '';
    if (!token || (!code && !recoveryCode)) throw badRequest('challenge and a code (or recoveryCode) are required.');

    const ch = await readChallenge(token);
    if (!ch) {
      return reply.code(401).send({ error: { code: 'challenge_expired',
        message: 'This sign-in has expired or had too many wrong codes. Enter your password again.' } });
    }
    const who = await withSystem(async (c) => (await c.query<{ email: string }>(
      'SELECT email FROM users WHERE id = $1', [ch.userId])).rows[0]?.email ?? null);
    const res = await checkSecondFactor(mfaKey(app.signingKey.privateKeyPem), ch.userId,
      recoveryCode ? { recoveryCode } : { code });
    if (!res.ok) {
      const attempts = await failChallenge(ch.id);
      await recordSecurityEvent({
        orgId: ch.orgId, kind: 'auth.signin', outcome: 'refused', targetUserId: ch.userId, targetEmail: who,
        ...origin(req), detail: { reason: recoveryCode ? 'recovery_code' : 'mfa_code', step: 2 },
      });
      return reply.code(401).send({ error: { code: 'invalid_code',
        message: attempts >= CHALLENGE_MAX_ATTEMPTS
          ? 'That code is not right, and this sign-in has had too many. Enter your password again.'
          : 'That code is not right. Codes change every 30 seconds; use the one showing now.' } });
    }
    if (!(await spendChallenge(ch.id))) {
      return reply.code(401).send({ error: { code: 'challenge_expired', message: 'This sign-in was already used. Enter your password again.' } });
    }
    const session = await mintSessionAfterMfa(ch.userId, ch.orgId);
    if (!session) {
      return reply.code(401).send({ error: { code: 'invalid_credentials', message: 'That email and password do not match an account.' } });
    }
    await recordSecurityEvent({
      orgId: ch.orgId, kind: 'auth.signin', actorUserId: ch.userId, actorEmail: who, ...origin(req),
      detail: { secondStep: res.method },
    });
    if (res.method === 'recovery') {
      await recordSecurityEvent({
        orgId: ch.orgId, kind: 'mfa.recovery_used', actorUserId: ch.userId, actorEmail: who, ...origin(req),
        detail: { recoveryCodesLeft: res.recoveryCodesLeft },
      });
    }
    return { ...signedIn(reply, session, who ?? ''), recoveryCodesLeft: res.recoveryCodesLeft };
  });

  /** Who am I, and what may I do. The UI's first call, and its check that a cookie is still good. */
  app.get('/auth/me', async (req) => {
    const { userId, orgId, role } = requireUser(req);
    // Handed back so the console can recover it after a page reload — the cookie survives, an
    // in-memory token does not. Safe to return: a cross-origin page cannot read this response.
    const csrf = req.principal?.kind === 'user' ? req.principal.csrf : undefined;
    const { rows } = await withSystem((c) =>
      c.query(
        `SELECT u.email, o.name AS org_name, o.slug AS org_slug, o.max_concurrent
           FROM users u JOIN orgs o ON o.id = $2 WHERE u.id = $1`,
        [userId, orgId],
      ),
    );
    const row = rows[0] ?? {};

    /**
     * EVERY ORG THIS PERSON BELONGS TO, so the console can say which one they are in.
     *
     * A user with two memberships gets whichever one `login` ordered first, and until now nothing
     * told them: the org name lived in the avatar's `title` attribute and nowhere else. Their
     * sessions, keys and builds silently belong to a tenant they did not choose, and the symptom is
     * that their work "disappears". It cost an hour of exploring the wrong tenant during the
     * exploratory pass on 2026-09-05, and a real user would not have known to check.
     *
     * Sent always, not only when there are several. A caller that has to ask "is this list longer
     * than one" is a caller that will forget to.
     */
    const orgs = await withSystem((c) =>
      c.query<{ id: string; name: string; slug: string; role: string }>(
        `SELECT o.id, o.name, o.slug, m.role
           FROM memberships m JOIN orgs o ON o.id = m.org_id
          WHERE m.user_id = $1
          ORDER BY o.name`,
        [userId],
      ).then((r) => r.rows),
    );

    return {
      user: { id: userId, email: row.email },
      org: { id: orgId, name: row.org_name, slug: row.org_slug, maxConcurrent: row.max_concurrent },
      orgs,
      role,
      /**
       * THE FLEET GRANT (migration 053, ADR-0038), beside the org role and never folded into it.
       *
       * Sent so the console can decide whether to draw an Infrastructure nav item at all. That is a
       * rendering decision and NOT an authorization one — `requireOperator` is the gate, on every
       * `/v1/infra` route — but a nav item that leads to a 403 is a control offered on a false
       * premise, which is the shape this repo has shipped seven times.
       *
       * Read from the PRINCIPAL rather than re-queried: `authenticateSession` resolved it moments
       * ago on this same request, and a second read could disagree with the one that will actually
       * gate the next call.
       */
      operator: req.principal?.kind === 'user' ? req.principal.operator : false,
      // Two-step sign-in (ADR-0073): whether it is on for this person, and whether this org requires
      // it. `enrollmentRequired` is the console's cue to show nothing but the setup.
      mfa: {
        ...(await mfaStatus(userId)),
        enrollmentRequired: req.principal?.kind === 'user' ? req.principal.mfaEnrollmentRequired === true : false,
      },
      csrfToken: csrf,
    };
  });

  /**
   * Revoked server-side, not merely un-set in the browser. A logout that only clears a cookie
   * leaves a working credential anywhere the cookie was already copied to.
   */
  app.post('/auth/logout', async (req, reply) => {
    const { sessionId, userId, orgId } = requireUser(req);
    await logout(sessionId);
    const who = await withSystem(async (c) => (await c.query<{ email: string }>(
      'SELECT email FROM users WHERE id = $1', [userId])).rows[0]?.email ?? null);
    await recordSecurityEvent({ orgId, kind: 'auth.signout', actorUserId: userId, actorEmail: who, ...origin(req) });
    reply.header('set-cookie', clearedCookie(app.secureCookies));
    return { ok: true };
  });
}

export { SESSION_COOKIE };

/**
 * A refused sign-in, filed where an admin will look for it (ADR-0072).
 *
 * In EACH org the address belongs to (or only the one it named, if it named one of them): an attempt
 * on a person's password is that org's business, and with one password across orgs, every org they
 * are in. An address nobody has is filed with no org, where no tenant can read it, so the log cannot
 * be used to learn which addresses exist. Bounded by the route's per-IP rate limit, and to twenty orgs per attempt.
 */
async function recordFailedSignIn(
  email: string, orgSlug: string | undefined, from: { ip: string | null; userAgent: string | null },
): Promise<void> {
  const rows = await withSystem(async (c) => (await c.query<{ user_id: string; org_id: string; slug: string }>(
    `SELECT u.id AS user_id, m.org_id, o.slug
       FROM users u JOIN memberships m ON m.user_id = u.id JOIN orgs o ON o.id = m.org_id
      WHERE lower(u.email) = lower($1)`, [email])).rows);
  const named = orgSlug ? rows.filter((r) => r.slug === orgSlug) : [];
  const orgs = named.length ? named : rows;
  const base = {
    kind: 'auth.signin' as const, outcome: 'refused' as const, targetEmail: email.toLowerCase().slice(0, 254), ...from,
  };
  if (orgs.length === 0) {
    await recordSecurityEvent({ ...base, orgId: null, detail: { reason: 'invalid_credentials' } });
    return;
  }
  for (const r of orgs.slice(0, 20)) {
    await recordSecurityEvent({ ...base, orgId: r.org_id, targetUserId: r.user_id, detail: { reason: 'invalid_credentials' } });
  }
}
