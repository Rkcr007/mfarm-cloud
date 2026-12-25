import { randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { sha256 } from './auth.ts';
import { withSystem } from './db.ts';
import { hashPassword } from './users.ts';
import { recordSecurityEvent, type SecurityEvent } from './audit.ts';
import type { Mailer } from './mailer.ts';

/**
 * SELF-SERVE ACCOUNTS (ADR-0076): sign-up, the address check, invitations, and password reset.
 *
 * Every token is 32 random bytes handed out once, in a mail; the database keeps only its SHA-256.
 * Each is single-use and short-lived. All of it runs on the system pool, against `account_tokens`,
 * which the tenant pool cannot touch.
 *
 * NOTHING HERE TELLS A STRANGER WHETHER AN ADDRESS HAS AN ACCOUNT. "Forgot password" and sign-up
 * answer the same thing either way; whatever differs goes to the address's own inbox, and the mail
 * is sent after the answer, so the answer's timing does not differ by a mail server's round trip.
 */

export const RESET_TTL_MS = 30 * 60_000;
export const VERIFY_TTL_MS = 24 * 3600_000;
export const INVITE_TTL_MS = 7 * 24 * 3600_000;
/** Mails to one address in an hour, of every kind together. A fourth is not sent. */
export const MAILS_PER_ADDRESS_PER_HOUR = 3;
/** A self-serve org starts small: one device at a time, and no AI spend until an operator raises it. */
export const STARTER_MAX_CONCURRENT = 1;
export const STARTER_AI_BUDGET_INR = 0;
export const MIN_PASSWORD_LENGTH = 12;

type Purpose = 'reset' | 'verify' | 'invite' | 'notice';
type Q = PoolClient;

/** Rolls the transaction back and answers with `value`. */
class Abort {
  readonly value: SignupResult;
  constructor(value: SignupResult) { this.value = value; }
}

export interface SelfServe {
  mailer: Mailer | null;
  publicUrl: string | null;
  signup: 'off' | 'invite' | 'open';
  log: { warn: (o: object, msg: string) => void };
}

export function normaliseEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const e = raw.trim().toLowerCase();
  if (e.length > 254 || !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(e)) return null;
  return e;
}

/** Whether another mail may go to this address this hour. Counts every kind, all accounts. */
async function underAddressLimit(c: Q, email: string): Promise<boolean> {
  const n = (await c.query(
    `SELECT count(*)::int AS n FROM account_tokens
      WHERE lower(email) = $1 AND created_at > now() - interval '1 hour'`, [email])).rows[0].n as number;
  return n < MAILS_PER_ADDRESS_PER_HOUR;
}

async function mint(
  c: Q, purpose: Purpose, email: string, ttlMs: number, userId: string | null, createdBy: string | null = null,
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + ttlMs);
  await c.query(
    `INSERT INTO account_tokens (purpose, token_hash, email, user_id, created_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)`, [purpose, sha256(token), email, userId, createdBy, expiresAt]);
  return { token, expiresAt };
}

/**
 * Take a token back: the row if it is this purpose, unused and unexpired, marked used in the same
 * statement, so two requests with one token cannot both get it.
 */
async function spend(c: Q, purpose: Purpose, token: unknown): Promise<{ email: string; user_id: string | null; created_by: string | null } | null> {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  return (await c.query(
    `UPDATE account_tokens SET used_at = now()
      WHERE token_hash = $1 AND purpose = $2 AND used_at IS NULL AND expires_at > now()
      RETURNING email, user_id, created_by`, [sha256(token), purpose])).rows[0] ?? null;
}

/** Sent after the answer, never awaited by it; a failure is logged and nobody is told. */
function deliver(s: SelfServe, to: string, subject: string, text: string): void {
  if (!s.mailer) return;
  s.mailer.send({ to, subject, text }).catch((err) => {
    s.log.warn({ err: (err as Error).message, purpose: subject }, 'mail not sent');
  });
}

const link = (s: SelfServe, kind: 'reset' | 'verify' | 'invite', token: string) =>
  // In the FRAGMENT: a browser never sends it to a server, so it stays out of access logs, proxies and
  // the Referer of whatever the page loads next. The console reads it and removes it from history.
  `${s.publicUrl ?? ''}/#${kind}=${token}`;

/** Events about a person, filed in each of their orgs (at most twenty), like a failed sign-in. */
async function recordForPerson(c: Q, userId: string, e: Omit<SecurityEvent, 'orgId'>): Promise<void> {
  const orgs = (await c.query('SELECT org_id FROM memberships WHERE user_id = $1 LIMIT 20', [userId])).rows;
  for (const o of orgs) await recordSecurityEvent({ ...e, orgId: o.org_id }, c);
}

type From = { ip: string | null; userAgent: string | null };

// ------------------------------------------------------------------ password reset

/**
 * "Forgot password". Always the same answer to the caller. A link goes to the address only if it
 * has an account, the account is not a fleet operator's (theirs is reset on the box, with
 * `create-user`), and the address has had fewer than three mails this hour.
 */
export async function requestReset(s: SelfServe, email: string, from: From): Promise<void> {
  const out = await withSystem(async (c) => {
    const u = (await c.query<{ id: string; email: string; operator: boolean }>(
      'SELECT id, email, operator FROM users WHERE lower(email) = $1', [email])).rows[0];
    if (!u || u.operator) return null;
    if (!(await underAddressLimit(c, email))) return null;
    const t = await mint(c, 'reset', u.email, RESET_TTL_MS, u.id);
    await recordForPerson(c, u.id, { kind: 'password.reset_requested', targetUserId: u.id, targetEmail: u.email, ...from });
    return { to: u.email, token: t.token };
  });
  if (out) {
    deliver(s, out.to, 'Reset your MFARM password',
      `Somebody asked to reset the password for ${out.to} on MFARM.\n\n`
      + `To choose a new one, open this link within 30 minutes:\n\n${link(s, 'reset', out.token)}\n\n`
      + 'It works once. If you did not ask, ignore this mail: your password has not changed.\n');
  }
}

/**
 * Set a new password with a reset link. Every session the person had ends (`credential_epoch`), every
 * other reset link they were sent stops working, and their address counts as confirmed: the link
 * reached it. Two-step sign-in, if on, is untouched and still asked for at the next sign-in.
 */
export async function completeReset(token: unknown, password: string, from: From): Promise<boolean> {
  const digest = await hashPassword(password);
  return withSystem(async (c) => {
    const t = await spend(c, 'reset', token);
    if (!t?.user_id) return false;
    const u = (await c.query<{ email: string }>(
      `UPDATE users SET password_hash = $2, credential_epoch = credential_epoch + 1,
              email_verified_at = coalesce(email_verified_at, now())
        WHERE id = $1 RETURNING email`, [t.user_id, digest])).rows[0];
    if (!u) return false;
    await c.query(
      `UPDATE account_tokens SET used_at = now() WHERE user_id = $1 AND purpose = 'reset' AND used_at IS NULL`, [t.user_id]);
    await recordForPerson(c, t.user_id, { kind: 'password.reset', actorUserId: t.user_id, actorEmail: u.email, ...from, detail: { by: 'email' } });
    return true;
  });
}

// ------------------------------------------------------------------ sign-up

export type SignupResult =
  | { status: 'created'; verified: boolean; orgSlug: string }
  /** Open mode, and the address already has an account: the same answer as `created`, a mail to the inbox. */
  | { status: 'exists_quiet' }
  | { status: 'invalid_invite' }
  | { status: 'exists' };

function slugFor(name: string): string {
  const base = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'team';
  return `${base}-${randomBytes(3).toString('hex')}`;
}

/**
 * Create a person and an org they own, with the starter quota.
 *
 * `open`: the address is unconfirmed until the link mailed to it comes back, and the account cannot
 * sign in until then. `invite`: the invitation was mailed to (or handed to) that address, so it is
 * confirmed at once; the invitation must be for this exact address and is spent.
 */
export async function signUp(
  s: SelfServe, input: { email: string; password: string; orgName: string; invite?: unknown }, from: From,
): Promise<SignupResult> {
  const digest = await hashPassword(input.password);
  let mail: { to: string; subject: string; text: string } | null = null;
  let result: SignupResult;
  try {
    result = await withSystem(async (c): Promise<SignupResult> => {
      let invitedBy: string | null = null;
      if (s.signup === 'invite') {
        const inv = await spend(c, 'invite', input.invite);
        // Thrown, not returned: the spend above must roll back, or a typo would burn the invitation.
        if (!inv || inv.email.toLowerCase() !== input.email) throw new Abort({ status: 'invalid_invite' });
        invitedBy = inv.created_by;
      }

      const existing = (await c.query<{ id: string; email: string; email_verified_at: Date | null }>(
        'SELECT id, email, email_verified_at FROM users WHERE lower(email) = $1 FOR UPDATE', [input.email])).rows[0];
      if (existing) {
        if (s.signup === 'invite') throw new Abort({ status: 'exists' });
        // The same answer as a new account. What differs goes to the inbox: a fresh link for an
        // account still waiting on one, a notice for one that is in use. The password is NOT changed:
        // whoever is signing up has not shown they hold the address.
        if (await underAddressLimit(c, input.email)) {
          if (!existing.email_verified_at) {
            const t = await mint(c, 'verify', existing.email, VERIFY_TTL_MS, existing.id);
            mail = verifyMail(s, existing.email, t.token);
          } else {
            await mint(c, 'notice', existing.email, VERIFY_TTL_MS, existing.id);
            mail = {
              to: existing.email,
              subject: 'Somebody tried to sign up with your address',
              text: `Somebody tried to create an MFARM account for ${existing.email}, which already has one.\n\n`
                + `If it was you, sign in at ${s.publicUrl ?? 'the farm'}, or use "Forgot password?" there.\n`
                + 'If it was not, nothing has changed and you can ignore this mail.\n',
            };
          }
        }
        return { status: 'exists_quiet' };
      }

      const verified = s.signup === 'invite';
      const user = (await c.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, email_verified_at) VALUES ($1, $2, $3) RETURNING id`,
        [input.email, digest, verified ? new Date() : null])).rows[0]!;
      const slug = slugFor(input.orgName);
      const org = (await c.query<{ id: string }>(
        `INSERT INTO orgs (slug, name, max_concurrent, ai_monthly_budget_inr) VALUES ($1, $2, $3, $4) RETURNING id`,
        [slug, input.orgName, STARTER_MAX_CONCURRENT, STARTER_AI_BUDGET_INR])).rows[0]!;
      await c.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')`, [org.id, user.id]);
      await recordSecurityEvent({
        orgId: org.id, kind: 'account.signed_up', actorUserId: user.id, actorEmail: input.email, ...from,
        detail: { mode: s.signup, ...(invitedBy ? { invitedBy } : {}) },
      }, c);
      if (!verified) {
        const t = await mint(c, 'verify', input.email, VERIFY_TTL_MS, user.id);
        mail = verifyMail(s, input.email, t.token);
      }
      return { status: 'created', verified, orgSlug: slug };
    });
  } catch (err) {
    if (err instanceof Abort) return err.value;
    // Two sign-ups for one new address at once: the second lost the unique index. It is the
    // "already has an account" case, and answers like it.
    if ((err as { code?: string }).code === '23505') return s.signup === 'open' ? { status: 'exists_quiet' } : { status: 'exists' };
    throw err;
  }
  const m = mail as { to: string; subject: string; text: string } | null;
  if (m) deliver(s, m.to, m.subject, m.text);
  return result;
}

function verifyMail(s: SelfServe, to: string, token: string) {
  return {
    to,
    subject: 'Confirm your address for MFARM',
    text: `Somebody created an MFARM account for ${to}.\n\n`
      + `To confirm this is your address, open this link within 24 hours:\n\n${link(s, 'verify', token)}\n\n`
      + 'Until then the account cannot sign in. If it was not you, ignore this mail.\n',
  };
}

/** Confirm an address with the link from the sign-up mail. */
export async function verifyEmail(token: unknown, from: From): Promise<boolean> {
  return withSystem(async (c) => {
    const t = await spend(c, 'verify', token);
    if (!t?.user_id) return false;
    const u = (await c.query<{ email: string }>(
      `UPDATE users SET email_verified_at = coalesce(email_verified_at, now()) WHERE id = $1 RETURNING email`,
      [t.user_id])).rows[0];
    if (!u) return false;
    await recordForPerson(c, t.user_id, { kind: 'account.email_verified', actorUserId: t.user_id, actorEmail: u.email, ...from });
    return true;
  });
}

/**
 * A right password for an unconfirmed account: send the link again (within the address's hourly
 * limit). The person has proved the password, so saying so to them leaks nothing new.
 */
export async function resendVerification(s: SelfServe, userId: string): Promise<void> {
  const out = await withSystem(async (c) => {
    const u = (await c.query<{ email: string }>(
      'SELECT email FROM users WHERE id = $1 AND email_verified_at IS NULL', [userId])).rows[0];
    if (!u || !(await underAddressLimit(c, u.email.toLowerCase()))) return null;
    const t = await mint(c, 'verify', u.email, VERIFY_TTL_MS, userId);
    return verifyMail(s, u.email, t.token);
  });
  if (out) deliver(s, out.to, out.subject, out.text);
}

// ------------------------------------------------------------------ invitations

/**
 * A fleet operator invites an address to sign up (`MFARM_SIGNUP=invite`). The link is returned to the
 * operator, and also mailed when mail is configured, so a farm with no mail can still invite.
 */
export async function createInvite(s: SelfServe, operatorId: string, email: string): Promise<{ link: string; expiresAt: string; mailed: boolean }> {
  const t = await withSystem((c) => mint(c, 'invite', email, INVITE_TTL_MS, null, operatorId));
  const url = link(s, 'invite', t.token);
  deliver(s, email, 'You are invited to MFARM',
    `You are invited to create an MFARM account for ${email}, with your own organisation.\n\n`
    + `Open this link within 7 days to choose a password:\n\n${url}\n\nIt works once.\n`);
  return { link: url, expiresAt: t.expiresAt.toISOString(), mailed: Boolean(s.mailer) };
}

/** The reaper: tokens a day past their expiry are of no use to anyone. */
export async function sweepAccountTokens(c: Q): Promise<number> {
  return (await c.query(
    `DELETE FROM account_tokens WHERE expires_at < now() - interval '1 day'`)).rowCount ?? 0;
}
