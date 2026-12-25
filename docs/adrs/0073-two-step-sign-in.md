# ADR-0073 — two-step sign-in (TOTP), and an org that requires it

**Status:** Accepted · 2026-12-25 · migration 096 · follows ADR-0072 (the audit log records it)

## Context

A console account was one password. A team buyer asks for a second factor before anything else, and
D127 showed what one leaked or reset password could reach. The farm has no mail or SMS sender, and
adding a dependency for a second factor is not needed: an authenticator app (RFC 6238, TOTP) needs only
HMAC-SHA1 and a clock, which `node:crypto` has.

## Decision

**1. TOTP, RFC 6238: six digits, 30 seconds, SHA-1, one step either side.** That is what every
authenticator app reads from an `otpauth://` URI. The code is in `src/totp.ts`, checked against the
RFC 4226 and RFC 6238 test vectors. No new dependency.

**2. A person's, not an org's.** One password covers every org a person belongs to, so one second
factor does too. Three tables, all deny-all to the tenant pool (RLS forced, no policy, every privilege
revoked), read and written on the system pool, always keyed by the id of the person the session
belongs to:
- `user_mfa`: the secret, a pending secret during setup, when it was turned on, and the last time step
  accepted;
- `user_recovery_codes`: ten one-time codes per person, stored as SHA-256 digests;
- `login_challenges`: a sign-in that has passed the password and waits for its second step.

**3. The secret is sealed.** It uses the vault of ADR-0045, under its own `info`
(`mfarm two-step sign-in v1`) and bound to the person, not to an org. Rotating the session signing key
therefore makes every enrolled authenticator unreadable. Recovery codes are digests and survive it, and
an admin can turn the second step off for a member of their own org (point 7).

**4. Setup.** `POST /v1/account/mfa/enroll` returns a new secret and its `otpauth://` URI. The console
draws the URI as a QR code itself, as an SVG data image, so the secret is never sent to a third-party QR
service. Nothing is on until `POST /v1/account/mfa/confirm` gets a right code. Confirming returns the ten
recovery codes once; the console shows them once, with Copy.

**5. Sign-in.** A right password for a person with the second step on returns
`{ mfaRequired, challenge, expiresAt }` and no cookie. `POST /v1/auth/mfa` with the challenge and a code
(or a recovery code) mints the session.
- A challenge lives five minutes and dies after five wrong codes; the password must then be given again.
- A code's time step is remembered, so the same code cannot be used twice.
- `/v1/auth/mfa` has its own per-IP budget, the same size as the password's.
- A spent recovery code is recorded (`mfa.recovery_used`).

**6. Turning it off, and new recovery codes, need a code.** A stolen session cookie alone must not be
able to remove the second factor. These routes, and confirm, allow each person ten code attempts a
minute.

**7. An admin can turn it off for a member who lost their phone and their codes.** This is the same rule
as a password reset after D127:
- only for a person whose only org is this one;
- never for a fleet operator;
- never by an admin on an owner;
- never for yourself (use Settings, with a code).

Anyone else gets 409 `mfa_not_yours`.

**8. An org can require it.** `orgs.require_mfa` is set by an owner or admin on Settings
(`PATCH /v1/account/security`). Turning it on is refused (409 `enroll_first`) to a caller who has not
turned it on for themselves. A member of such an org without the second step can still sign in, but
every request except `/v1/auth/me`, sign-out, `/v1/version` and `/v1/account/mfa*` gets 403
`mfa_enrollment_required`. The console shows them only the setup screen. API keys are not affected:
they are CI credentials, not people.

**9. Audited (ADR-0072).** The log records:
- `mfa.enrolled` and `mfa.disabled` (by self or by admin);
- `mfa.recovery_used`;
- a refused second step (`auth.signin`, `refused`, with the reason);
- a successful one (`auth.signin` with `secondStep`);
- the org setting (`org.setting_changed`, `require_mfa`).

A person's own events are filed in each of their orgs, as a failed sign-in is.

## Consequences

- A person who loses their phone and their recovery codes, and belongs to more than one org, has no
  self-serve way back. An owner of their only org, or a fleet operator acting on the database, is the
  way back. Self-serve recovery by email waits for the mailer.
- Rotating `SESSION_SIGNING_KEY` turns every authenticator off in effect: people sign in with a recovery
  code and set it up again.
- Existing sessions are not revoked when the second step is turned on; it applies from the next sign-in.

## Rejected

- **SMS or email codes.** There is no sender. SMS is also the weaker factor.
- **WebAuthn / passkeys first.** It is the stronger factor and the larger build (attestation, a
  credential per device, browser ceremonies). TOTP works with what people already have. Passkeys can be
  added beside it.
- **An npm TOTP or QR library.** Both are small and fully specified; owning them costs less than one
  more supply-chain dependency on the sign-in path.
- **A per-org second factor.** It would give one person several authenticators for one password.
- **Storing the secret in plain text.** A database dump would then be every authenticator.
