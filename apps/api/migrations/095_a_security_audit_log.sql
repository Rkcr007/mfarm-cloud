-- 095: the security audit log (ADR-0072).
--
-- WHAT IT IS. One row per security-relevant event in an org: a sign-in that worked or did not, a
-- sign-out, a member added, removed, re-roled or reset, an API key made or revoked, MFA turned on or
-- off, an org setting changed, a session somebody released that was not theirs. Who did it, to whom,
-- from where (IP and user agent) and when. Read by an org's owners and admins on the console's Audit
-- log page and from GET /v1/account/audit, with a CSV export.
--
-- APPEND-ONLY, in three layers:
--   1. The tenant pool may INSERT and SELECT, never UPDATE, DELETE or TRUNCATE. 001's ALTER DEFAULT
--      PRIVILEGES hands mfarm_app the full set on every new table, so the REVOKE below is not
--      decoration (the trap migration 014 and 023 each closed for their own tables).
--   2. A trigger refuses UPDATE for everybody, the owner included. A row is a statement about the
--      past and there is no correct edit to one.
--   3. DELETE stays possible for the OWNER only: the retention sweep (the reaper, on the system
--      pool) and an org's own deletion (ON DELETE CASCADE). Nothing tenant-facing reaches it.
--
-- NO FOREIGN KEY TO users, on purpose. A person's id and email are copied in. `ON DELETE SET NULL`
-- would be an UPDATE, which the trigger refuses, and a person who has been deleted is exactly the
-- person an audit trail must still name (D124 is that collision, on approvals).
--
-- TENANT SCOPE IS RLS, FORCED, like every other tenant table: a row is visible to, and insertable
-- by, only the org in `app.org_id`. A failed sign-in for an address nobody has is written with a
-- NULL org from the system pool, and no tenant can read it.
--
-- NO SECURITY DEFINER FUNCTION WRITES HERE. mfarm_definer has BYPASSRLS (012), so a definer that took
-- an org from its caller could file one org's event under another (architecture rule 7). Writes come
-- from the API: through `withTenant` where there is a tenant, otherwise on the system pool with the
-- org the request itself authenticated.

CREATE TABLE security_events (
  id              bigserial   PRIMARY KEY,
  org_id          uuid        REFERENCES orgs(id) ON DELETE CASCADE,
  occurred_at     timestamptz NOT NULL DEFAULT now(),
  -- `area.verb`, open text with a shape rather than a list: the set grows with every feature that
  -- touches a credential, and a CHECK list would make each addition a rewrite from the live
  -- constraint (architecture rule 8). The API holds the list (`SecurityEventKind`).
  kind            text        NOT NULL CHECK (kind ~ '^[a-z_]+\.[a-z_]+$' AND length(kind) <= 64),
  outcome         text        NOT NULL DEFAULT 'ok' CHECK (outcome IN ('ok', 'refused')),
  actor_user_id   uuid,
  actor_email     text,
  -- An API key that acted: its prefix, which is safe to show (the column comment on api_keys says so).
  actor_key       text        CHECK (actor_key IS NULL OR length(actor_key) <= 32),
  target_user_id  uuid,
  target_email    text,
  -- What else was acted on, when it is not a person: a key prefix, a session id, a setting name.
  target          text        CHECK (target IS NULL OR length(target) <= 200),
  ip              text        CHECK (ip IS NULL OR length(ip) <= 64),
  user_agent      text        CHECK (user_agent IS NULL OR length(user_agent) <= 300),
  -- Small structured facts (old and new role, which setting, why it was refused). Never a secret.
  detail          jsonb       NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX security_events_org_idx ON security_events (org_id, id DESC);
CREATE INDEX security_events_age_idx ON security_events (occurred_at);

CREATE FUNCTION security_events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'security_events is append-only: an audit row is not edited'
    USING ERRCODE = 'insufficient_privilege';
END $$;

CREATE TRIGGER security_events_no_update BEFORE UPDATE ON security_events
  FOR EACH ROW EXECUTE FUNCTION security_events_append_only();

ALTER TABLE security_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE security_events FORCE  ROW LEVEL SECURITY;
CREATE POLICY security_events_own_org ON security_events
  USING (org_id = current_org()) WITH CHECK (org_id = current_org());

REVOKE ALL ON security_events FROM mfarm_app;
GRANT SELECT, INSERT ON security_events TO mfarm_app;
GRANT USAGE ON SEQUENCE security_events_id_seq TO mfarm_app;

COMMENT ON TABLE security_events IS
  'Security audit log (ADR-0072). Append-only: the app may INSERT and SELECT its own org; a trigger refuses UPDATE; only the owner deletes (retention, org deletion).';
