import { randomBytes } from 'node:crypto';
import { sha256 } from './auth.ts';
import { withSystem } from './db.ts';
import { seal, unseal, vaultKey } from './ai/vault.ts';
import {
  newRecoveryCodes, newTotpSecret, normaliseRecoveryCode, otpauthUri, verifyTotp,
} from './totp.ts';

/**
 * TWO-STEP SIGN-IN (ADR-0073, migration 096): the server half.
 *
 * Everything here runs on the system pool and is keyed by the id of the person the request is about,
 * never by anything the caller names: the three tables are deny-all to the tenant pool, and a person's
 * second factor is theirs across every org they belong to, like their password.
 *
 * THE SHARED SECRET IS SEALED, under a key derived from the farm's session signing key (the vault of
 * ADR-0045, its own `info` so a sealed secret of one kind never opens as another). The cost is the
 * vault's: rotating the signing key makes every enrolled authenticator unreadable. Recovery codes are
 * digests and survive it, and an admin can turn two-step sign-in off for a member of their own org.
 */

const MFA_INFO = 'mfarm two-step sign-in v1';
export const mfaKey = (signingKeyPem: string): Buffer => vaultKey(signingKeyPem, MFA_INFO);
/** The vault binds a value to (org, name); a person's secret is bound to them instead. */
const bind = (userId: string) => [userId, 'totp'] as const;

/** A sign-in that is waiting for its second step lives this long. */
export const CHALLENGE_TTL_MS = 5 * 60_000;
/** Wrong codes one challenge takes before it is dead and the password must be given again. */
export const CHALLENGE_MAX_ATTEMPTS = 5;

type Queryable = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> };

export interface MfaStatus {
  enabled: boolean;
  enabledAt: string | null;
  /** A setup was started and not yet confirmed with a code. */
  pending: boolean;
  recoveryCodesLeft: number;
}

export async function mfaStatus(userId: string): Promise<MfaStatus> {
  return withSystem(async (c) => {
    const r = (await c.query(
      `SELECT enabled_at, pending IS NOT NULL AS pending,
              (SELECT count(*)::int FROM user_recovery_codes WHERE user_id = $1 AND used_at IS NULL) AS left
         FROM user_mfa WHERE user_id = $1`, [userId])).rows[0];
    return {
      enabled: Boolean(r?.enabled_at),
      enabledAt: r?.enabled_at ? (r.enabled_at as Date).toISOString() : null,
      pending: Boolean(r?.pending),
      recoveryCodesLeft: r?.left ?? 0,
    };
  });
}

/** Which of these people have two-step sign-in on. For the Team page, read on the system pool. */
export async function mfaEnabledFor(userIds: string[]): Promise<Set<string>> {
  if (!userIds.length) return new Set();
  return withSystem(async (c) => new Set((await c.query(
    'SELECT user_id FROM user_mfa WHERE user_id = ANY($1::uuid[]) AND enabled_at IS NOT NULL', [userIds],
  )).rows.map((r: { user_id: string }) => r.user_id)));
}

/**
 * Begin setting it up: a new secret, held as `pending` until a code proves the person's app has it.
 * Null when it is already on: turning it on twice would silently replace a working authenticator.
 */
export async function startEnrollment(
  key: Buffer, userId: string, email: string,
): Promise<{ secret: string; otpauthUri: string } | null> {
  const secret = newTotpSecret();
  const sealed = seal(key, ...bind(userId), secret);
  const ok = await withSystem(async (c) => (await c.query(
    `INSERT INTO user_mfa (user_id, pending, pending_at) VALUES ($1, $2, now())
     ON CONFLICT (user_id) DO UPDATE SET pending = EXCLUDED.pending, pending_at = now()
       WHERE user_mfa.enabled_at IS NULL
     RETURNING user_id`, [userId, sealed])).rowCount);
  if (!ok) return null;
  return { secret, otpauthUri: otpauthUri(secret, email) };
}

/** Hash a recovery code the way it is stored. */
const codeHash = (code: string) => sha256(`mfarm-recovery:${normaliseRecoveryCode(code)}`);

async function replaceRecoveryCodes(c: Queryable, userId: string): Promise<string[]> {
  const codes = newRecoveryCodes(10);
  await c.query('DELETE FROM user_recovery_codes WHERE user_id = $1', [userId]);
  for (const code of codes) {
    await c.query('INSERT INTO user_recovery_codes (user_id, code_hash) VALUES ($1, $2)', [userId, codeHash(code)]);
  }
  return codes;
}

/**
 * Finish setting it up with a code from the app. Returns the ten recovery codes, the only time they
 * are ever readable, or why not.
 */
export async function confirmEnrollment(
  key: Buffer, userId: string, code: string,
): Promise<{ recoveryCodes: string[] } | { error: 'not_started' | 'already_on' | 'bad_code' | 'unreadable' }> {
  return withSystem(async (c) => {
    const row = (await c.query(
      'SELECT pending, enabled_at FROM user_mfa WHERE user_id = $1 FOR UPDATE', [userId])).rows[0];
    if (row?.enabled_at) return { error: 'already_on' as const };
    if (!row?.pending) return { error: 'not_started' as const };
    const secret = unseal(key, ...bind(userId), row.pending);
    if (!secret) return { error: 'unreadable' as const };
    const step = verifyTotp(secret, code);
    if (step === null) return { error: 'bad_code' as const };
    await c.query(
      `UPDATE user_mfa SET secret = pending, pending = NULL, pending_at = NULL, enabled_at = now(), last_step = $2
        WHERE user_id = $1`, [userId, step]);
    return { recoveryCodes: await replaceRecoveryCodes(c, userId) };
  });
}

/**
 * Check a second factor: a code from the app, or a recovery code. A code's step is remembered so it
 * cannot be used twice; a recovery code is spent. Runs in its own transaction with the row locked, so
 * two requests racing with the same code cannot both pass.
 */
export async function checkSecondFactor(
  key: Buffer, userId: string, given: { code?: string; recoveryCode?: string },
): Promise<{ ok: true; method: 'totp' | 'recovery'; recoveryCodesLeft: number } | { ok: false; why: 'off' | 'wrong' | 'unreadable' }> {
  return withSystem(async (c) => {
    const row = (await c.query(
      'SELECT secret, enabled_at, last_step FROM user_mfa WHERE user_id = $1 FOR UPDATE', [userId])).rows[0];
    if (!row?.enabled_at) return { ok: false as const, why: 'off' as const };

    if (given.recoveryCode) {
      const spent = await c.query(
        `UPDATE user_recovery_codes SET used_at = now()
          WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING 1`,
        [userId, codeHash(given.recoveryCode)]);
      if (!spent.rowCount) return { ok: false as const, why: 'wrong' as const };
      const left = (await c.query(
        'SELECT count(*)::int AS n FROM user_recovery_codes WHERE user_id = $1 AND used_at IS NULL', [userId])).rows[0].n;
      return { ok: true as const, method: 'recovery' as const, recoveryCodesLeft: left };
    }

    const secret = row.secret ? unseal(key, ...bind(userId), row.secret) : null;
    if (!secret) return { ok: false as const, why: 'unreadable' as const };
    const step = verifyTotp(secret, given.code ?? '', { afterStep: row.last_step === null ? null : Number(row.last_step) });
    if (step === null) return { ok: false as const, why: 'wrong' as const };
    await c.query('UPDATE user_mfa SET last_step = $2 WHERE user_id = $1', [userId, step]);
    const left = (await c.query(
      'SELECT count(*)::int AS n FROM user_recovery_codes WHERE user_id = $1 AND used_at IS NULL', [userId])).rows[0].n;
    return { ok: true as const, method: 'totp' as const, recoveryCodesLeft: left };
  });
}

/** Turn it off: the secret, anything pending and every recovery code go. */
export async function disableMfa(userId: string): Promise<boolean> {
  return withSystem(async (c) => {
    await c.query('DELETE FROM user_recovery_codes WHERE user_id = $1', [userId]);
    const r = await c.query('DELETE FROM user_mfa WHERE user_id = $1 RETURNING enabled_at', [userId]);
    return Boolean(r.rows[0]?.enabled_at);
  });
}

/** Ten new recovery codes, the old ones void. */
export async function regenerateRecoveryCodes(userId: string): Promise<string[]> {
  return withSystem((c) => replaceRecoveryCodes(c, userId));
}

/** A sign-in that has passed the password and waits for its second step. */
export async function createChallenge(
  c: Queryable, userId: string, orgId: string,
): Promise<{ challenge: string; expiresAt: Date }> {
  const challenge = `mfc_${randomBytes(32).toString('base64url')}`;
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS);
  await c.query('DELETE FROM login_challenges WHERE expires_at < now()');
  await c.query(
    'INSERT INTO login_challenges (token_hash, user_id, org_id, expires_at) VALUES ($1, $2, $3, $4)',
    [sha256(challenge), userId, orgId, expiresAt]);
  return { challenge, expiresAt };
}

/**
 * The challenge a token names, if it is still good. `fail` counts a wrong code against it; `spend`
 * marks it used. A challenge with five wrong codes behind it is dead.
 */
export async function readChallenge(
  token: string,
): Promise<{ id: string; userId: string; orgId: string } | null> {
  if (!token.startsWith('mfc_')) return null;
  return withSystem(async (c) => {
    const r = (await c.query(
      `SELECT id, user_id, org_id FROM login_challenges
        WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() AND attempts < $2`,
      [sha256(token), CHALLENGE_MAX_ATTEMPTS])).rows[0];
    return r ? { id: r.id, userId: r.user_id, orgId: r.org_id } : null;
  });
}

export async function failChallenge(id: string): Promise<number> {
  return withSystem(async (c) => (await c.query(
    'UPDATE login_challenges SET attempts = attempts + 1 WHERE id = $1 RETURNING attempts', [id])).rows[0]?.attempts ?? 0);
}

/** Spend it, once: false when another request already did. */
export async function spendChallenge(id: string): Promise<boolean> {
  return withSystem(async (c) => ((await c.query(
    'UPDATE login_challenges SET used_at = now() WHERE id = $1 AND used_at IS NULL RETURNING 1', [id])).rowCount ?? 0) > 0);
}
