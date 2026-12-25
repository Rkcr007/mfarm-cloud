-- Self-serve sign-up and password reset (ADR-0076).
--
-- 1. users.email_verified_at. Every account that exists today was made by an admin or an operator,
--    who typed the address, so the backfill (the DEFAULT, applied to existing rows) calls them
--    confirmed, and so does every account made the same way from now on. Only sign-up inserts NULL:
--    that person has only claimed the address, and cannot sign in until a link sent to it comes back.
ALTER TABLE users ADD COLUMN email_verified_at timestamptz DEFAULT now();
COMMENT ON COLUMN users.email_verified_at IS
  'ADR-0076: NULL only for a self-serve account whose address has not been confirmed; it cannot sign in.';

-- 2. One-time links: a password reset (30 minutes), an address check (24 hours), an invitation
--    (7 days), and a notice row that carries no usable token and exists so a mail to an address can
--    be counted. Only the SHA-256 of a token is stored; the token itself is in the mail and nowhere
--    else. `email` is always set: the per-address limit counts by it.
CREATE TABLE account_tokens (
  id          bigserial PRIMARY KEY,
  purpose     text NOT NULL CHECK (purpose IN ('reset', 'verify', 'invite', 'notice')),
  token_hash  text NOT NULL UNIQUE,
  email       text NOT NULL,
  user_id     uuid REFERENCES users(id) ON DELETE CASCADE,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz
);
CREATE INDEX account_tokens_email_recent ON account_tokens (lower(email), created_at DESC);
CREATE INDEX account_tokens_expires ON account_tokens (expires_at);

-- Deny-all to the tenant pool: a token is nobody's tenant data, and is read and written only on the
-- system pool by the routes that hand them out and take them back.
ALTER TABLE account_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_tokens FORCE ROW LEVEL SECURITY;
REVOKE ALL ON account_tokens FROM mfarm_app;
REVOKE ALL ON SEQUENCE account_tokens_id_seq FROM mfarm_app;
