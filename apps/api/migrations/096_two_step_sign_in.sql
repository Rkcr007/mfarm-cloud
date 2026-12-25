-- 096: two-step sign-in (TOTP, RFC 6238), recovery codes, and an org setting that requires it
-- (ADR-0073).
--
-- ALL THREE NEW TABLES ARE DENY-ALL TO THE TENANT POOL: RLS enabled and forced with no policy, and
-- every privilege revoked. Like `user_sessions` (018) they hold what authenticates a person, and no
-- tenant-facing query has any reason to read them; the API reads them on the system pool, always by
-- the id of the person the request is about.
--
--   user_mfa            -- one row per person who has two-step sign-in on, or is setting it up. The
--                          shared secret is SEALED (AES-256-GCM under a key derived from the farm's
--                          session signing key, the same vault as ADR-0045), so a database dump or a
--                          backup does not hold a working second factor. `last_step` is the last
--                          30-second step a code was accepted for: a code is never accepted twice.
--   user_recovery_codes -- ten one-time codes per person, stored as sha256 digests. Each is 50 bits
--                          of randomness, used at most once, and only after the password.
--   login_challenges    -- the half-finished sign-in between a right password and a right code. The
--                          token is stored as a digest, lives five minutes, and dies after five wrong
--                          codes: the per-IP limit on the route bounds guessing across challenges.
--
-- `orgs.require_mfa`: when on, a member without two-step sign-in can sign in but can do nothing until
-- they turn it on (the API refuses every other route with `mfa_enrollment_required`).

CREATE TABLE user_mfa (
  user_id      uuid        PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret       bytea,                      -- sealed; NULL until confirmed
  pending      bytea,                      -- sealed; the secret being set up, until a code confirms it
  pending_at   timestamptz,
  enabled_at   timestamptz,
  last_step    bigint
);

CREATE TABLE user_recovery_codes (
  user_id    uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash  text        NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  used_at    timestamptz,
  PRIMARY KEY (user_id, code_hash)
);

CREATE TABLE login_challenges (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash  text        NOT NULL UNIQUE,
  user_id     uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id      uuid        NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  attempts    int         NOT NULL DEFAULT 0,
  used_at     timestamptz
);
CREATE INDEX login_challenges_expiry_idx ON login_challenges (expires_at);

ALTER TABLE user_mfa            ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_mfa            FORCE  ROW LEVEL SECURITY;
ALTER TABLE user_recovery_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_recovery_codes FORCE  ROW LEVEL SECURITY;
ALTER TABLE login_challenges    ENABLE ROW LEVEL SECURITY;
ALTER TABLE login_challenges    FORCE  ROW LEVEL SECURITY;
REVOKE ALL ON user_mfa, user_recovery_codes, login_challenges FROM mfarm_app;

ALTER TABLE orgs ADD COLUMN require_mfa boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN orgs.require_mfa IS
  'ADR-0073: every member must have two-step sign-in on. A member without it can sign in and do nothing else until they turn it on.';
