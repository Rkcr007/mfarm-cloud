import type { FastifyInstance, FastifyRequest } from 'fastify';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import { requireTenant, requireUser } from '../server.ts';
import { withSystem, withTenant } from '../../db.ts';
import { loadConfig } from '../../config.ts';
import { createApiKey, revokeApiKey } from '../../auth.ts';
import { createEnrollment, listEnrollments, revokeEnrollment } from '../../enrollment.ts';
import { hashPassword } from '../../users.ts';
import { usage, usageByDay } from '../../metering.ts';
import { counts, deviceReliability } from '../../attempts.ts';
import { eventsCsv, fromRequest, listSecurityEvents, recordSecurityEvent, type SecurityEvent } from '../../audit.ts';
import {
  checkSecondFactor, confirmEnrollment, disableMfa, mfaEnabledFor, mfaKey, mfaStatus, regenerateRecoveryCodes,
  startEnrollment,
} from '../../mfa.ts';

/**
 * An ISO date from a query string, or null when absent.
 *
 * Refuses garbage rather than silently substituting a default: a caller who asked for a window and
 * got the last thirty days instead would read the answer as being about the window they named.
 */
function parseWhen(raw: string | undefined): Date | null {
  if (raw === undefined || raw === '') return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw badRequest(`"${raw}" is not a date this API understands. Use an ISO 8601 timestamp.`);
  return d;
}

/**
 * The ORGANISATION surface: who is on this farm, and what credentials they hold.
 *
 * `index.html` carried a comment where this nav group belongs — Team and Settings were in the
 * design with no endpoint behind them, and the file says plainly that a nav item opening an invented
 * page is the same lie as a button for a capability the device lacks. This is that backend.
 *
 * WHY IT IS THE BLOCKER IT IS. `createApiKey` and `revokeApiKey` have existed in `auth.ts` since the
 * beginning with no route and no caller, so the only way to get a CI credential was for someone to
 * SSH to the box and run a script. That makes "a teammate uses this farm" impossible in the literal
 * sense, whatever else works.
 *
 * ---
 *
 * TWO RULES GOVERN EVERY QUERY BELOW, and both are architecture rules this repo learned the hard way:
 *
 *   Reads go through `withTenant`, so RLS is the thing enforcing the org boundary rather than a
 *   WHERE clause someone might forget. Migration 018 exists so that `users` is safe to read this
 *   way at all.
 *
 *   Writes go through `withSystem` — the tenant pool has no write policy on `users` on purpose, so
 *   that a bug cannot rewrite a colleague's password hash — and therefore every mutation names its
 *   org explicitly. `withSystem` bypasses RLS entirely; the scope in the SQL IS the authorization.
 */

/**
 * Only an owner or an admin may change who has access.
 *
 * THE FIRST ROLE CHECK IN THIS CODEBASE. `memberships.role` has existed since 001 with a CHECK
 * constraint and has never been read for an authorization decision anywhere — every tenant-facing
 * endpoint treats any member of an org as equivalent, which is right for allocating a device and
 * wrong for handing out credentials. Reads below stay open to any member: seeing who your
 * colleagues are is not a privilege, and hiding it would only push people back to SSH.
 */
function requireOrgAdmin(req: FastifyRequest): { userId: string; orgId: string; role: 'owner' | 'admin' } {
  const { userId, orgId, role } = requireUser(req);
  if (role !== 'owner' && role !== 'admin') {
    throw forbidden('Only an owner or admin can change team members or API keys.');
  }
  return { userId, orgId, role };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Long enough that the scrypt cost is not the only thing standing between an address and an account.
 * Not a complexity rule: those produce `Passw0rd!` and a sticky note.
 */
const MIN_PASSWORD_LENGTH = 12;

interface MemberRow {
  user_id: string;
  email: string;
  role: string;
  created_at: Date;
}

interface KeyRow {
  prefix: string;
  label: string;
  scope: string;
  created_at: Date;
  revoked_at: Date | null;
  expires_at: Date | null;
  last_used_at: Date | null;
  created_by_email: string | null;
}

/**
 * How long a key may be asked to live.
 *
 * A ceiling rather than a policy: a key that outlives the project is the same as no expiry, and a
 * caller asking for 20 years has almost certainly typed days where they meant something else. Two
 * years is longer than any CI credential should survive and short enough to be a real bound.
 */
const MAX_KEY_DAYS = 730;

export async function accountRoutes(app: FastifyInstance): Promise<void> {
  /**
   * What this org consumed, and what the FARM had to do to serve it (migration 033, plan §2/§35).
   *
   * TWO KINDS OF NUMBER, kept apart on purpose:
   *
   *   `usage`    — metered consumption, unchanged since Phase 1. `device_seconds` is the time this
   *                org actually held a device. This is the number that would price a bill.
   *   `attempts` — how many times somebody ASKED, and how many times MFARM had to try again to
   *                serve one of those asks. Not a price and not a credit.
   *
   * THE INVARIANT THE SECOND BLOCK EXISTS TO MAKE VISIBLE: `userAttempts` counts one per session,
   * always, however many `infraRetries` sat underneath it. When a device goes unhealthy mid-session
   * and the agent recovers it, `infraRetries` moves and `userAttempts` does not — the farm absorbs
   * its own recovery. `deviceReliability` says which hardware is causing that.
   *
   * `requireTenant`, not `requireUser`: a CI job reading its own consumption with an API key is the
   * ordinary caller, and the members endpoints below need a person only because they change who has
   * access. RLS scopes every row to this org.
   *
   * The window defaults to the last 30 days and is clamped rather than validated into an error —
   * the same choice `GET /sessions` makes about `limit`, for the same reason.
   *
   * ------------------------------------------------------- WHY THE UPPER BOUND IS OPEN BY DEFAULT
   *
   * `to` used to default to `new Date()` — THE API SERVER'S CLOCK — while every timestamp it is
   * compared against is written by POSTGRES's `now()`. Those are two different clocks, and the
   * database's is routinely a few milliseconds ahead: measured at +1 to +2ms against a container on
   * the same laptop, and free to be far worse across two machines.
   *
   * The consequence is a silent under-report. A row written 2ms ago has `started_at > to`, falls
   * outside `started_at < $2`, and is simply not counted — so somebody who starts a session and
   * immediately opens their usage page can be told it did not happen. It is not a rounding error in
   * a total; it is a row missing from a count that is used to bill.
   *
   * Found as a 1-in-4 test flake that had been blamed on suite ordering for weeks: the test asks
   * for usage microseconds after creating the session, which is the exact window this bug lives in.
   * A real caller hits it rarely and would never report it — they would refresh, and it would be
   * right the second time.
   *
   * So: absent an explicit `to`, there is NO UPPER BOUND. "Up to now" means "everything so far",
   * and the honest way to express that is to not compare against a clock at all. An explicit `to`
   * from the caller is still honoured exactly — that one is their clock and their intent.
   */
  app.get<{ Querystring: { from?: string; to?: string } }>('/account/usage', async (req) => {
    const { orgId } = requireTenant(req);

    const to = parseWhen(req.query.to);
    const from = parseWhen(req.query.from)
      ?? new Date((to ?? new Date()).getTime() - 30 * 24 * 3600_000);
    if (to && from >= to) throw badRequest('`from` must be earlier than `to`.');

    const [consumed, byDay, counted, devices] = await Promise.all([
      usage(orgId, from, to),
      usageByDay(orgId, from, to),
      counts(orgId, from, to),
      deviceReliability(orgId, from, to),
    ]);

    return {
      // `to: null` is the honest report of an open upper bound — a timestamp here would be this
      // server's clock again, presented as though it had bounded the query.
      window: { from, to: to ?? null },
      usage: consumed,
      // The same totals, split by UTC day -- see `usageByDay`. A sum cannot tell a steady drip from
      // one runaway suite on Tuesday, and that is the only question a usage page is asked.
      byDay,
      attempts: counted,
      // "How often does a particular device fail" — the §2 question, per device, over this window.
      deviceReliability: devices,
    };
  });

  // ------------------------------------------------------------------ evidence retention

  /**
   * GET /v1/account/retention — how long this org's evidence lives, and whether it is swept at all.
   *
   * WHY THIS IS A TENANT SETTING AND NOT AN OPERATOR ONE. It used to be `ARTIFACT_RETENTION_HOURS`
   * on the box: one number for everybody, invisible from the console, and unchangeable by the
   * people whose data it governs. A person could neither see when the recording of their checkout
   * flow would go, nor take it off a shared disk sooner. Both of those are the tenant's call.
   *
   * `maxDays` is the operator's ceiling, reported so the form can say why it refuses 90 rather than
   * simply refusing. The disk is shared; one org's preference must not fill it for everybody.
   */
  app.get('/account/retention', async (req) => {
    const { orgId } = requireUser(req);
    const cfg = loadConfig();
    const row = await withTenant(orgId, async (c) => (await c.query<{
      evidence_retention_days: number; evidence_auto_delete: boolean;
    }>('SELECT evidence_retention_days, evidence_auto_delete FROM orgs WHERE id = $1', [orgId])).rows[0]);
    return {
      retentionDays: row?.evidence_retention_days ?? 3,
      autoDelete: row?.evidence_auto_delete ?? true,
      maxDays: Math.floor(cfg.artifactRetentionHours / 24),
    };
  });

  /**
   * PATCH /v1/account/retention — change it. ADMIN ONLY.
   *
   * Deleting everyone's evidence three days sooner is a data-loss decision on behalf of a whole
   * team, which is the same bar `DELETE /account/members` holds.
   *
   * **The change applies to evidence captured AFTER it.** `artifact_record` stamps `expires_at` at
   * INSERT, so lowering the number does not retroactively shorten what is already stored, and
   * raising it does not resurrect what has gone. Said plainly in the response rather than left for
   * somebody to discover: a setting that silently fails to do the thing its name implies is worse
   * than one that is not offered.
   */
  app.patch<{ Body: { retentionDays?: unknown; autoDelete?: unknown } }>(
    '/account/retention',
    async (req) => {
      const { orgId } = requireOrgAdmin(req);
      const cfg = loadConfig();
      const maxDays = Math.max(1, Math.floor(cfg.artifactRetentionHours / 24));

      const days = req.body?.retentionDays;
      const auto = req.body?.autoDelete;
      if (days === undefined && auto === undefined) {
        throw badRequest('Send `retentionDays`, `autoDelete`, or both.');
      }
      if (days !== undefined && (typeof days !== 'number' || !Number.isInteger(days) || days < 1)) {
        throw badRequest('`retentionDays` must be a whole number of days, at least 1.');
      }
      if (typeof days === 'number' && days > maxDays) {
        throw badRequest(
          `This farm keeps evidence for at most ${maxDays} day${maxDays === 1 ? '' : 's'}. `
          + 'The disk is shared, so the operator\'s ceiling bounds every org.');
      }
      if (auto !== undefined && typeof auto !== 'boolean') {
        throw badRequest('`autoDelete` must be true or false.');
      }

      const before = await withTenant(orgId, async (c) => (await c.query<{
        evidence_retention_days: number; evidence_auto_delete: boolean;
      }>('SELECT evidence_retention_days, evidence_auto_delete FROM orgs WHERE id = $1', [orgId])).rows[0]);
      const row = await withTenant(orgId, async (c) => (await c.query<{
        evidence_retention_days: number; evidence_auto_delete: boolean;
      }>(
        `UPDATE orgs
            SET evidence_retention_days = COALESCE($2, evidence_retention_days),
                evidence_auto_delete    = COALESCE($3, evidence_auto_delete)
          WHERE id = $1
      RETURNING evidence_retention_days, evidence_auto_delete`,
        [orgId, days ?? null, auto ?? null],
      )).rows[0]);

      await recordSecurityEvent({
        orgId, kind: 'org.setting_changed', target: 'evidence_retention', ...(await fromRequest(req)),
        detail: {
          from: { retentionDays: before?.evidence_retention_days, autoDelete: before?.evidence_auto_delete },
          to: { retentionDays: row.evidence_retention_days, autoDelete: row.evidence_auto_delete },
        },
      });

      return {
        retentionDays: row.evidence_retention_days,
        autoDelete: row.evidence_auto_delete,
        maxDays,
        // The one thing about this setting that surprises people.
        appliesTo: 'evidence captured from now on; what is already stored keeps the expiry it was given',
      };
    },
  );

  // ------------------------------------------------------------------ team

  /** GET /v1/account/members — who is in this org. Any member may look. */
  app.get('/account/members', async (req) => {
    const { orgId } = requireUser(req);

    // The roster comes through the tenant pool, so RLS is what confines it to this org rather than
    // the WHERE clause below. Migration 018 is what makes reading `users` this way safe at all.
    const rows = await withTenant(orgId, async (c) => {
      const r = await c.query<MemberRow>(
        `SELECT u.id AS user_id, u.email, m.role, u.created_at
           FROM memberships m
           JOIN users u ON u.id = m.user_id
          WHERE m.org_id = $1
          ORDER BY (m.role = 'owner') DESC, u.email`,
        [orgId],
      );
      return r.rows;
    });

    /**
     * Last sign-in, fetched SEPARATELY and on the system pool.
     *
     * `user_sessions` is deny-all to the tenant pool by design (018): it holds the CSRF value in
     * clear beside a session hash, and a policy wide enough to answer "when did they last sign in"
     * is also wide enough to hand a tenant query the rest of the row.
     *
     * The first version of this route asked for it as a subquery inside the tenant read above, and
     * RLS answered it with NULL rather than an error — so the Team screen told a signed-in owner
     * they had "never signed in". That is the failure mode 018's own comment warns about: the
     * denial is silent, and a silent denial renders as a confident falsehood.
     *
     * Scoped to the ids the tenant read already returned, so this cannot widen what the caller sees.
     */
    const ids = rows.map((m) => m.user_id);
    const lastSeen = new Map<string, Date>();
    if (ids.length) {
      await withSystem(async (c) => {
        const r = await c.query<{ user_id: string; seen: Date }>(
          `SELECT user_id, max(created_at) AS seen FROM user_sessions
            WHERE org_id = $1 AND user_id = ANY($2::uuid[]) GROUP BY user_id`,
          [orgId, ids],
        );
        for (const row of r.rows) lastSeen.set(row.user_id, row.seen);
      });
    }

    const mfaOn = await mfaEnabledFor(ids);

    return {
      members: rows.map((m) => ({
        userId: m.user_id,
        email: m.email,
        role: m.role,
        createdAt: m.created_at.toISOString(),
        lastSeenAt: lastSeen.get(m.user_id)?.toISOString() ?? null,
        // Whether they have two-step sign-in on (ADR-0073). Read on the system pool, scoped to the
        // ids the tenant read returned, the same way as the last sign-in above.
        mfa: mfaOn.has(m.user_id),
      })),
    };
  });

  /**
   * POST /v1/account/members — add a person, change a member's role, or reset a password.
   *
   * NOT an invite: there is no mail transport on this farm and inventing one to send a link would be
   * a second system to keep alive for a two-device box. The password is generated or supplied here
   * and shown to the admin ONCE, which is the same shape `farm-up.sh` already uses for the seeded
   * console account. Say so in the UI rather than implying an email is on its way.
   *
   * ------------------------------------------------ A PASSWORD IS THE PERSON'S, NOT THE ORG'S (D127)
   *
   * `users.password_hash` is ONE value per person across the whole farm; a membership is per org.
   * This route used to be a single `INSERT ... ON CONFLICT (lower(email)) DO UPDATE SET
   * password_hash = ...`, so an admin of one org who typed the address of somebody in ANOTHER org
   * replaced that person's farm-wide password. The org scope on the membership insert below was real,
   * and it was the wrong half: the write that mattered was to `users`, which has no org at all.
   *
   * So the rules, decided inside one transaction with the person's row locked:
   *
   *   a new address            -- a password is required; the person and the membership are made.
   *   an existing person       -- added (or their role changed) WITHOUT a password, and they keep
   *                               their own. The password is optional for exactly this case.
   *   a password for an existing person is a RESET, and it is only this org's to make when this org
   *                               is the ONLY org they belong to, they are not a fleet operator (a
   *                               farm-wide authority no org grants), and the caller outranks or
   *                               equals them (an admin does not reset an owner). Otherwise 409.
   *
   * And the role rules the old upsert never had: only an owner grants or takes away `owner`, and
   * the last owner cannot be demoted, for the same reason the DELETE below refuses to remove them.
   */
  app.post('/account/members', async (req, reply) => {
    const { orgId, role: callerRole } = requireOrgAdmin(req);
    const body = (req.body ?? {}) as { email?: unknown; password?: unknown; role?: unknown };

    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!EMAIL_RE.test(email)) throw badRequest('A valid email address is required.');

    const roleGiven = typeof body.role === 'string';
    const role = roleGiven ? body.role as string : 'member';
    if (role !== 'owner' && role !== 'admin' && role !== 'member') {
      throw badRequest("role must be one of 'owner', 'admin' or 'member'.");
    }

    // Absent, null and "" all mean "no password": the console sends an empty field for "keep theirs".
    const password = typeof body.password === 'string' ? body.password : '';
    if (password !== '' && password.length < MIN_PASSWORD_LENGTH) {
      throw badRequest(`password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
    }
    // Hashed before the transaction: scrypt is ~100 ms and the row lock below should not wait on it.
    const digest = password ? await hashPassword(password) : null;

    if (role === 'owner' && callerRole !== 'owner') {
      throw forbidden('Only an owner can make someone an owner.');
    }

    // `withSystem`, so the scope in every statement below is the whole of the authorization.
    const result = await withSystem(async (c) => {
      const found = await c.query<{ id: string; operator: boolean }>(
        'SELECT id, operator FROM users WHERE lower(email) = lower($1) FOR UPDATE', [email]);

      if (found.rows.length === 0) {
        if (!digest) {
          throw badRequest(`Nobody on this farm has that address yet, so they need a password (at least ${MIN_PASSWORD_LENGTH} characters).`);
        }
        // ON CONFLICT DO NOTHING covers the race where the same address is created between the
        // SELECT and here; that case reads as "exists" and is retried by the person, not overwritten.
        const made = await c.query<{ id: string }>(
          `INSERT INTO users (email, password_hash) VALUES (lower($1), $2)
           ON CONFLICT (lower(email)) DO NOTHING RETURNING id`, [email, digest]);
        if (made.rows.length === 0) {
          throw conflict('member_changed', 'That address was created a moment ago by someone else. Try again.');
        }
        const userId = made.rows[0].id;
        await c.query('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, userId, role]);
        // In this transaction: the event commits with the change it describes, or neither does.
        await recordSecurityEvent({
          orgId, kind: 'member.added', ...(await fromRequest(req, c)),
          targetUserId: userId, targetEmail: email, detail: { role, newAccount: true },
        }, c);
        return { userId, created: true, role, passwordSet: true, added: true };
      }

      const user = found.rows[0];
      const ms = await c.query<{ org_id: string; role: string }>(
        'SELECT org_id, role FROM memberships WHERE user_id = $1', [user.id]);
      const here = ms.rows.find((m) => m.org_id === orgId) ?? null;
      const elsewhere = ms.rows.some((m) => m.org_id !== orgId);

      if (digest) {
        if (elsewhere || user.operator) {
          throw conflict('password_not_yours',
            'This person has an account that is not only this organisation\'s, so their password is theirs to change. '
            + 'Leave the password empty to add them with the one they already have.');
        }
        if (here?.role === 'owner' && callerRole !== 'owner') {
          throw forbidden('Only an owner can reset an owner\'s password.');
        }
      }

      // Role changes on an existing member. An admin may not touch an owner, and the last owner stays.
      let newRole = role;
      if (here) {
        if (!roleGiven) newRole = here.role;
        if (here.role === 'owner' && newRole !== 'owner') {
          if (callerRole !== 'owner') throw forbidden('Only an owner can change an owner\'s role.');
          const owners = await c.query<{ n: string }>(
            "SELECT count(*) AS n FROM memberships WHERE org_id = $1 AND role = 'owner'", [orgId]);
          if (Number(owners.rows[0].n) <= 1) {
            throw conflict('last_owner', 'This is the only owner. Promote someone else first.');
          }
        }
      }

      if (digest) {
        // The epoch bump is what makes a reset a real revocation: every session minted under the old
        // password stops authenticating at its next request. Safe to apply farm-wide only because
        // the checks above proved this org is the only one the person belongs to.
        await c.query(
          'UPDATE users SET password_hash = $2, credential_epoch = credential_epoch + 1 WHERE id = $1',
          [user.id, digest]);
      }
      const m = await c.query<{ role: string }>(
        `INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)
         ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role
         RETURNING role`,
        [orgId, user.id, newRole],
      );

      const who = { ...(await fromRequest(req, c)), targetUserId: user.id, targetEmail: email };
      if (!here) {
        await recordSecurityEvent({ orgId, kind: 'member.added', ...who, detail: { role: newRole, newAccount: false } }, c);
      } else if (here.role !== newRole) {
        await recordSecurityEvent({ orgId, kind: 'member.role_changed', ...who, detail: { from: here.role, to: newRole } }, c);
      }
      if (digest) {
        await recordSecurityEvent({ orgId, kind: 'member.password_reset', ...who }, c);
      }
      return { userId: user.id, created: false, role: m.rows[0].role, passwordSet: Boolean(digest), added: !here };
    });

    return reply.code(result.created ? 201 : 200).send({
      member: { userId: result.userId, email, role: result.role },
      created: result.created,
      // Said separately because "200, not created" used to mean "password reset" and no longer does:
      // an existing person added from another org keeps their own password.
      passwordSet: result.passwordSet,
      added: result.added,
    });
  });

  /**
   * DELETE /v1/account/members/:userId — revoke someone's access to THIS org.
   *
   * Removes the membership; it does not delete the person, because a user can belong to more than
   * one org and deleting the row would take their access to all of them. The epoch bump is what
   * makes the removal immediate — without it their existing browser session keeps working until it
   * expires, which for a seven-day cookie is not a revocation anyone should rely on.
   */
  app.delete<{ Params: { userId: string } }>('/account/members/:userId', async (req) => {
    const { userId: actorId, orgId, role: callerRole } = requireOrgAdmin(req);
    const target = req.params.userId;

    // Refusing self-removal is not paternalism: an admin who removes their own last admin
    // membership locks the org out of its own team screen, and the only cure is SSH to the box —
    // which is the thing this endpoint exists to stop being necessary.
    if (target === actorId) {
      throw badRequest('You cannot remove your own access. Ask another owner or admin to do it.');
    }

    return withSystem(async (c) => {
      const existing = await c.query<{ role: string }>(
        'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2', [orgId, target],
      );
      if (existing.rows.length === 0) throw notFound('Member');
      if (existing.rows[0].role === 'owner' && callerRole !== 'owner') {
        throw forbidden('Only an owner can remove an owner.');
      }

      // An org with no owner cannot promote anyone, so this is a one-way door worth refusing at.
      if (existing.rows[0].role === 'owner') {
        const owners = await c.query<{ n: string }>(
          "SELECT count(*) AS n FROM memberships WHERE org_id = $1 AND role = 'owner'", [orgId],
        );
        if (Number(owners.rows[0].n) <= 1) {
          throw conflict('last_owner', 'This is the only owner. Promote someone else first.');
        }
      }

      const gone = await c.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [target]);
      await c.query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [orgId, target]);
      await recordSecurityEvent({
        orgId, kind: 'member.removed', ...(await fromRequest(req, c)),
        targetUserId: target, targetEmail: gone.rows[0]?.email ?? null, detail: { role: existing.rows[0].role },
      }, c);
      // This org's sessions end here: deleted, and `authenticateSession` joins the membership, so
      // one that slipped through would fail anyway.
      //
      // The farm-wide epoch bump is ONLY for a person with no other org left (D127). It used to run
      // unconditionally, which let an admin who had added somebody from another org remove them
      // again and sign them out of that other org too -- a revocation one org may make about itself,
      // applied to an account it does not own.
      await c.query('DELETE FROM user_sessions WHERE user_id = $1 AND org_id = $2', [target, orgId]);
      const rest = await c.query('SELECT 1 FROM memberships WHERE user_id = $1 LIMIT 1', [target]);
      if (rest.rows.length === 0) {
        await c.query('UPDATE users SET credential_epoch = credential_epoch + 1 WHERE id = $1', [target]);
      }
      return { removed: true };
    });
  });

  // -------------------------------------------------------------- api keys

  /**
   * GET /v1/account/api-keys — prefixes only.
   *
   * The secret is unrecoverable by construction: `api_keys` stores a sha256 and the plaintext is
   * returned exactly once, at creation. The prefix is what a person matches against the key in
   * their CI settings, and it is safe to log, which is why the column comment says so.
   */
  app.get('/account/api-keys', async (req) => {
    const { orgId } = requireUser(req);
    const rows = await withTenant(orgId, async (c) => {
      const r = await c.query<KeyRow>(
        // `created_by` joined to an email here rather than returned as a uuid, because the question
        // this list answers is "whose key is this and can I revoke it", and a uuid answers neither.
        // LEFT JOIN: 049 sets the column NULL when its creator leaves the org, and a key outliving
        // the person who minted it is precisely a key somebody should be looking at.
        `SELECT k.prefix, k.label, k.scope, k.created_at, k.revoked_at, k.expires_at, k.last_used_at,
                u.email AS created_by_email
           FROM api_keys k
           LEFT JOIN users u ON u.id = k.created_by
          -- A key an AI run minted for itself (ADR-0043 §5) is not one anybody can use or revoke.
          WHERE k.org_id = $1 AND k.ai_run_id IS NULL
          ORDER BY k.revoked_at IS NOT NULL, k.created_at DESC`,
        [orgId],
      );
      return r.rows;
    });
    const now = Date.now();
    return {
      keys: rows.map((k) => ({
        prefix: k.prefix,
        label: k.label,
        scope: k.scope,
        createdAt: k.created_at.toISOString(),
        createdBy: k.created_by_email,
        revokedAt: k.revoked_at ? k.revoked_at.toISOString() : null,
        expiresAt: k.expires_at ? k.expires_at.toISOString() : null,
        // Computed here rather than left to the console, because "is this key still working" is
        // one question with one answer and two clients would eventually disagree about it.
        expired: Boolean(k.expires_at && k.expires_at.getTime() <= now),
        // Approximate by construction -- see migration 049. Null means "not since this column
        // existed", which is NOT the same as "never used" and is why the console says so.
        lastUsedAt: k.last_used_at ? k.last_used_at.toISOString() : null,
      })),
    };
  });

  /**
   * POST /v1/account/api-keys — mint one. The plaintext in this response is the only copy.
   *
   * A LABEL IS REQUIRED, and that is the whole point of ADR-0034. This endpoint used to take no
   * body at all, so the console's button minted an anonymous org-wide credential on one click and
   * an audit produced a live key by accident. A credential you cannot identify is a credential you
   * cannot safely revoke, which is why nobody rotates.
   *
   * The scope DEFAULTS TO `automation` — the narrow one. A caller who needs evidence deletion says
   * so; the common case, a CI key, gets the smaller authority without having to know it exists.
   */
  app.post<{ Body: { label?: unknown; scope?: unknown; expiresInDays?: unknown } }>(
    '/account/api-keys',
    async (req, reply) => {
      const { orgId, userId } = requireOrgAdmin(req);

      const label = typeof req.body?.label === 'string' ? req.body.label.trim() : '';
      if (!label) {
        throw badRequest(
          'A key needs a label saying what it is for — "gha-qa", "nightly-regression". '
          + 'It is what makes the key identifiable later, and revoking one you cannot identify is a guess.',
        );
      }
      if (label.length > 120) throw badRequest('A label is at most 120 characters.');

      const rawScope = req.body?.scope ?? 'automation';
      if (rawScope !== 'automation' && rawScope !== 'full') {
        throw badRequest(`\`scope\` must be "automation" or "full" — got ${JSON.stringify(rawScope)}.`);
      }

      let expiresAt: Date | null = null;
      if (req.body?.expiresInDays !== undefined && req.body?.expiresInDays !== null) {
        const days = Number(req.body.expiresInDays);
        if (!Number.isFinite(days) || days <= 0 || days > MAX_KEY_DAYS) {
          throw badRequest(`\`expiresInDays\` must be a number between 1 and ${MAX_KEY_DAYS}, or omitted for a key that never expires.`);
        }
        expiresAt = new Date(Date.now() + days * 86_400_000);
      }

      const created = await createApiKey(orgId, label, { scope: rawScope, expiresAt, createdBy: userId });
      await recordSecurityEvent({
        orgId, kind: 'apikey.created', ...(await fromRequest(req)), target: created.prefix,
        detail: { label, scope: created.scope, expiresAt: created.expiresAt ? created.expiresAt.toISOString() : null },
      });
      return reply.code(201).send({
        key: {
          prefix: created.prefix,
          label,
          scope: created.scope,
          expiresAt: created.expiresAt ? created.expiresAt.toISOString() : null,
          // Named so a client cannot mistake it for something retrievable later.
          plaintextShownOnce: created.plaintext,
        },
      });
    },
  );

  /** DELETE /v1/account/api-keys/:prefix — revoke. Idempotent from the caller's side. */
  app.delete<{ Params: { prefix: string } }>('/account/api-keys/:prefix', async (req) => {
    const { orgId } = requireOrgAdmin(req);
    const ok = await revokeApiKey(orgId, req.params.prefix);
    if (!ok) throw notFound('API key');
    await recordSecurityEvent({
      orgId, kind: 'apikey.revoked', ...(await fromRequest(req)), target: req.params.prefix,
    });
    return { revoked: true };
  });

  // ------------------------------------------------------------------ two-step sign-in (ADR-0073)

  /**
   * MFA is a PERSON's, like their password: one authenticator for every org they are in. So its
   * events are filed in each of their orgs (at most twenty), the way a failed sign-in is.
   */
  async function recordForPerson(userId: string, e: Omit<SecurityEvent, 'orgId'>): Promise<void> {
    const orgs = await withSystem(async (c) => (await c.query<{ org_id: string }>(
      'SELECT org_id FROM memberships WHERE user_id = $1 LIMIT 20', [userId])).rows.map((r) => r.org_id));
    for (const orgId of orgs) await recordSecurityEvent({ ...e, orgId });
  }

  /**
   * Codes typed at these routes are guesses at a six-digit number, so each PERSON has ten a minute,
   * on top of the global limit. Keyed by the user rather than the address: the attacker this stops
   * already holds the session, and may hold many addresses.
   */
  const codeLimit = {
    config: {
      rateLimit: {
        max: 10,
        timeWindow: '1 minute',
        keyGenerator: (req: FastifyRequest) => `mfa-code:${req.principal?.kind === 'user' ? req.principal.userId : req.ip}`,
      },
    },
  };

  const key = () => mfaKey(app.signingKey.privateKeyPem);

  /** GET /v1/account/mfa — is two-step sign-in on for me, and does my org require it. */
  app.get('/account/mfa', async (req) => {
    const { userId, orgId } = requireUser(req);
    const required = await withTenant(orgId, async (c) => (await c.query<{ require_mfa: boolean }>(
      'SELECT require_mfa FROM orgs WHERE id = $1', [orgId])).rows[0]?.require_mfa ?? false);
    return { ...(await mfaStatus(userId)), required };
  });

  /**
   * POST /v1/account/mfa/enroll — start: a new secret and the otpauth URI an authenticator reads
   * (the console draws it as a QR code). Nothing is on until `confirm` gets a right code. Calling it
   * again replaces the pending secret; it refuses while two-step sign-in is already on.
   */
  app.post('/account/mfa/enroll', async (req) => {
    const { userId } = requireUser(req);
    const email = await withSystem(async (c) => (await c.query<{ email: string }>(
      'SELECT email FROM users WHERE id = $1', [userId])).rows[0]!.email);
    const out = await startEnrollment(key(), userId, email);
    if (!out) throw conflict('mfa_already_on', 'Two-step sign-in is already on. Turn it off first to move it to another app.');
    return out;
  });

  /** POST /v1/account/mfa/confirm { code } — finish, and get the ten recovery codes, once. */
  app.post<{ Body: { code?: unknown } }>('/account/mfa/confirm', codeLimit, async (req) => {
    const { userId } = requireUser(req);
    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    const out = await confirmEnrollment(key(), userId, code);
    if ('error' in out) {
      if (out.error === 'bad_code') throw badRequest('That code is not right. Check the app is showing MFARM, and use the code showing now.');
      if (out.error === 'already_on') throw conflict('mfa_already_on', 'Two-step sign-in is already on.');
      throw conflict('mfa_not_started', 'Start the setup again: there is no secret waiting to be confirmed.');
    }
    await recordForPerson(userId, { kind: 'mfa.enrolled', ...(await fromRequest(req)) });
    return { enabled: true, recoveryCodes: out.recoveryCodes };
  });

  /**
   * POST /v1/account/mfa/disable { code | recoveryCode } — turn it off, proving the second factor
   * first: a stolen session cookie alone must not be able to remove it.
   */
  app.post<{ Body: { code?: unknown; recoveryCode?: unknown } }>('/account/mfa/disable', codeLimit, async (req) => {
    const { userId } = requireUser(req);
    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    const recoveryCode = typeof req.body?.recoveryCode === 'string' ? req.body.recoveryCode : '';
    const check = await checkSecondFactor(key(), userId, recoveryCode ? { recoveryCode } : { code });
    if (!check.ok) {
      if (check.why === 'off') throw conflict('mfa_off', 'Two-step sign-in is not on.');
      throw badRequest('That code is not right.');
    }
    await disableMfa(userId);
    await recordForPerson(userId, { kind: 'mfa.disabled', ...(await fromRequest(req)), detail: { by: 'self' } });
    return { enabled: false };
  });

  /** POST /v1/account/mfa/recovery-codes { code } — ten new codes; the old ones stop working. */
  app.post<{ Body: { code?: unknown } }>('/account/mfa/recovery-codes', codeLimit, async (req) => {
    const { userId } = requireUser(req);
    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    const check = await checkSecondFactor(key(), userId, { code });
    if (!check.ok) {
      if (check.why === 'off') throw conflict('mfa_off', 'Two-step sign-in is not on.');
      throw badRequest('That code is not right.');
    }
    return { recoveryCodes: await regenerateRecoveryCodes(userId) };
  });

  /**
   * DELETE /v1/account/members/:userId/mfa — an admin turns it off for somebody who lost their
   * phone and their recovery codes. The SAME rule as a password reset (D127): only for a person
   * whose only org is this one, who is not a fleet operator, and never by an admin on an owner.
   */
  app.delete<{ Params: { userId: string } }>('/account/members/:userId/mfa', async (req) => {
    const { userId: actorId, orgId, role: callerRole } = requireOrgAdmin(req);
    const target = req.params.userId;
    if (target === actorId) throw badRequest('Turn your own off under Settings, with a code.');
    const t = await withSystem(async (c) => {
      const ms = (await c.query<{ org_id: string; role: string }>(
        'SELECT org_id, role FROM memberships WHERE user_id = $1', [target])).rows;
      const u = (await c.query<{ email: string; operator: boolean }>(
        'SELECT email, operator FROM users WHERE id = $1', [target])).rows[0];
      return { ms, u };
    });
    const here = t.ms.find((m) => m.org_id === orgId);
    if (!here || !t.u) throw notFound('Member');
    if (t.ms.some((m) => m.org_id !== orgId) || t.u.operator) {
      throw conflict('mfa_not_yours', 'This person has an account that is not only this organisation\'s, so their two-step sign-in is theirs to change.');
    }
    if (here.role === 'owner' && callerRole !== 'owner') throw forbidden('Only an owner can turn off an owner\'s two-step sign-in.');
    const was = await disableMfa(target);
    if (!was) throw conflict('mfa_off', 'Two-step sign-in is not on for this person.');
    await recordSecurityEvent({
      orgId, kind: 'mfa.disabled', ...(await fromRequest(req)), targetUserId: target, targetEmail: t.u.email,
      detail: { by: 'admin' },
    });
    return { enabled: false };
  });

  /** GET /v1/account/security — the org's sign-in policy. Any member may read it. */
  app.get('/account/security', async (req) => {
    const { orgId } = requireUser(req);
    const row = await withTenant(orgId, async (c) => (await c.query<{ require_mfa: boolean }>(
      'SELECT require_mfa FROM orgs WHERE id = $1', [orgId])).rows[0]);
    return { requireMfa: row?.require_mfa ?? false };
  });

  /**
   * PATCH /v1/account/security { requireMfa } — OWNER OR ADMIN. Turning it on is refused to a person
   * who has not turned it on for themselves: they would lock themselves into the setup screen with
   * the switch they just pressed on the other side of it.
   */
  app.patch<{ Body: { requireMfa?: unknown } }>('/account/security', async (req) => {
    const { orgId, userId } = requireOrgAdmin(req);
    const want = req.body?.requireMfa;
    if (typeof want !== 'boolean') throw badRequest('`requireMfa` must be true or false.');
    if (want && !(await mfaStatus(userId)).enabled) {
      throw conflict('enroll_first', 'Turn on two-step sign-in for yourself first, then require it for everyone.');
    }
    const before = await withTenant(orgId, async (c) => (await c.query<{ require_mfa: boolean }>(
      'SELECT require_mfa FROM orgs WHERE id = $1', [orgId])).rows[0]?.require_mfa ?? false);
    await withTenant(orgId, (c) => c.query('UPDATE orgs SET require_mfa = $2 WHERE id = $1', [orgId, want]));
    if (before !== want) {
      await recordSecurityEvent({
        orgId, kind: 'org.setting_changed', target: 'require_mfa', ...(await fromRequest(req)),
        detail: { from: before, to: want },
      });
    }
    return { requireMfa: want };
  });

  // ------------------------------------------------------------------ security audit log

  /**
   * GET /v1/account/audit — this org's security events, newest first (ADR-0072). OWNER OR ADMIN.
   *
   * Paged by an id cursor: `nextBefore` is passed back as `before`, so a page never shifts under the
   * reader as new events arrive at the top. `kind` filters by a whole kind (`member.removed`) or an
   * area (`member`). `format=csv` returns the same rows as a CSV file, up to 10,000 of them, which is
   * the export; `from` and `to` bound it in time.
   *
   * A signed-in person only, as every other admin page: an API key is a CI credential, and the log
   * of who changed whose credentials is not something CI needs to read.
   */
  app.get<{ Querystring: { limit?: string; before?: string; kind?: string; from?: string; to?: string; format?: string } }>(
    '/account/audit',
    async (req, reply) => {
      const { orgId } = requireOrgAdmin(req);
      const q = req.query;
      const csv = q.format === 'csv';
      if (q.format !== undefined && q.format !== 'csv' && q.format !== 'json') {
        throw badRequest('`format` is `json` (the default) or `csv`.');
      }
      if (q.before !== undefined && !/^[0-9]{1,18}$/.test(q.before)) throw badRequest('`before` is the `nextBefore` of the previous page.');
      if (q.kind !== undefined && !/^[a-z_]{1,32}(\.[a-z_]{1,32})?$/.test(q.kind)) {
        throw badRequest('`kind` is an event kind like `member.removed`, or an area like `member`.');
      }
      const from = parseWhen(q.from);
      const to = parseWhen(q.to);
      const limit = csv ? 10_000 : Math.min(Math.max(Number(q.limit) || 50, 1), 200);

      const events = await listSecurityEvents(orgId, { limit, before: q.before ?? null, kind: q.kind ?? null, from, to });
      if (csv) {
        const day = new Date().toISOString().slice(0, 10);
        return reply
          .header('content-type', 'text/csv; charset=utf-8')
          .header('content-disposition', `attachment; filename="mfarm-audit-${day}.csv"`)
          .send(eventsCsv(events));
      }
      return {
        events,
        // Null on the last page: fewer rows than asked for means there is nothing older.
        nextBefore: events.length === limit ? events[events.length - 1]!.id : null,
      };
    },
  );

  /**
   * ------------------------------------------------------------------- agent enrollment tokens
   *
   * The credential a person pastes into a laptop that has a phone plugged into it. Deliberately
   * NOT the same thing as an API key, and the difference is the reason for a second table rather
   * than a flag on the first: an API key is a standing credential that acts on an org's data, and
   * this is a one-shot bootstrap that turns into a HOST — a different principal type entirely,
   * which is why it expires, is used once, and records what it became.
   *
   * Admin-only, like API keys and for a stronger reason: enrolling a host puts a machine into the
   * fleet, and its devices then take real sessions.
   */
  app.get('/account/agent-enrollments', async (req) => {
    const { orgId } = requireUser(req);
    return { enrollments: await listEnrollments(orgId) };
  });

  /**
   * POST /v1/account/agent-enrollments — mint one. The plaintext in this response is the only copy.
   *
   * The TTL is short by default because the failure this table exists to prevent is a bootstrap
   * secret outliving the afternoon someone set a laptop up. A person who lets one lapse mints
   * another in one click; a person whose token still works six months later has a fleet-wide
   * secret again, just with extra steps.
   */
  app.post<{ Body: { label?: string; ttlHours?: number } }>(
    '/account/agent-enrollments',
    { schema: { body: { type: 'object', properties: {
      label: { type: 'string', maxLength: 120 },
      ttlHours: { type: 'integer', minimum: 1, maximum: 168 },
    } } } },
    async (req, reply) => {
      const { orgId, userId } = requireOrgAdmin(req);
      const { plaintext, prefix, expiresAt } = await createEnrollment(
        orgId, userId, req.body?.label?.trim() || null, req.body?.ttlHours ?? 24,
      );
      return reply.code(201).send({
        enrollment: {
          prefix,
          expiresAt,
          // Named so a client cannot mistake it for something retrievable later.
          plaintextShownOnce: plaintext,
        },
      });
    },
  );

  /** DELETE /v1/account/agent-enrollments/:prefix — revoke one before it is used. */
  app.delete<{ Params: { prefix: string } }>('/account/agent-enrollments/:prefix', async (req) => {
    const { orgId } = requireOrgAdmin(req);
    const ok = await revokeEnrollment(orgId, req.params.prefix);
    if (!ok) throw notFound('Agent enrollment');
    return { revoked: true };
  });
}
