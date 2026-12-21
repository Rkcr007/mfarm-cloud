-- 073 — an integration event is signed and stored once, and every write goes through an outbox
-- (ADR-0059, MFarm Arc P1-12, #298).
--
-- Four tables, every one a tenant table under the same row-level security as the rest (ADR-0055 §4):
--
--   integration_connections  one row per tool an org connects: GitHub, Linear or Slack. Its id is in
--                            the webhook URL the tool is given, so an inbound delivery names its
--                            connection before anything else is read.
--   integration_credentials  the connection's secrets, SEALED (ai/vault.ts, with a key and additional
--                            data of their own). The webhook signing secret is read by the inbound
--                            route; a token by the sender. No route returns either (ADR-0059 §6).
--                            NOT ai_secrets: a named secret is typed into a device and read by no
--                            one (ADR-0045), and a token has to be read by server code on every call.
--   integration_events       an inbound delivery, after its signature checked out, stored ONCE per
--                            (connection, delivery id). A provider's retry hits the unique key and
--                            changes nothing.
--   integration_outbox       a write to a tool, committed in the SAME transaction as the change that
--                            causes it, and sent later by a loop. external_id is the tool's own id for
--                            what it created; a row whose last attempt may have written is looked up
--                            by the sender before it is sent again (`uncertain`), so a retry never
--                            posts twice.
--
-- The connection's org travels with every child row through a composite foreign key, so a child row
-- cannot point at another org's connection whatever the caller wrote.

BEGIN;

CREATE TABLE integration_connections (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id               uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  provider             text NOT NULL CHECK (provider IN ('github', 'linear', 'slack')),
  label                text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 80),
  -- The tool's own id for the other end (an installation, a team, a workspace), once it is known.
  external_id          text CHECK (external_id IS NULL OR char_length(external_id) BETWEEN 1 AND 200),
  -- Which repositories, teams, states or channels the connection is for. Read by the task that adds
  -- each provider (P1-4, P1-5, P1-11); this migration stores it and does not interpret it.
  config               jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(config) = 'object'),
  status               text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  -- What a person setting a webhook up needs to see: did a delivery arrive, and if one was turned
  -- away, why. Written by the inbound route on the owner pool.
  last_delivery_at     timestamptz,
  last_rejected_at     timestamptz,
  last_rejected_reason text CHECK (last_rejected_reason IS NULL OR char_length(last_rejected_reason) <= 200),
  created_by           uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, org_id)
);
CREATE UNIQUE INDEX integration_connections_external
  ON integration_connections (provider, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX integration_connections_org ON integration_connections (org_id);

CREATE TABLE integration_credentials (
  connection_id  uuid NOT NULL,
  org_id         uuid NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('webhook_secret', 'token')),
  -- iv (12) ‖ tag (16) ‖ ciphertext; at most 4096 characters of value.
  sealed         bytea NOT NULL CHECK (octet_length(sealed) BETWEEN 29 AND 16412),
  set_by         uuid REFERENCES users(id) ON DELETE SET NULL,
  set_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, kind),
  FOREIGN KEY (connection_id, org_id) REFERENCES integration_connections (id, org_id) ON DELETE CASCADE
);

CREATE TABLE integration_events (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL,
  connection_id  uuid NOT NULL,
  provider       text NOT NULL CHECK (provider IN ('github', 'linear', 'slack')),
  -- The provider's own id for this delivery: X-GitHub-Delivery, Linear-Delivery, a Slack envelope id.
  delivery_id    text NOT NULL CHECK (char_length(delivery_id) BETWEEN 1 AND 200),
  -- `pull_request.opened`, `Issue.update`: what happened, for routing and for a person reading it.
  kind           text NOT NULL CHECK (char_length(kind) BETWEEN 1 AND 120),
  payload        jsonb NOT NULL,
  -- Nothing claims an event yet: the missions that consume them come with P1-2 and P1-5. A stored
  -- event is `received` until one does.
  state          text NOT NULL DEFAULT 'received' CHECK (state IN ('received', 'handled', 'ignored', 'failed')),
  outcome        text CHECK (outcome IS NULL OR char_length(outcome) <= 500),
  received_at    timestamptz NOT NULL DEFAULT now(),
  handled_at     timestamptz,
  UNIQUE (connection_id, delivery_id),
  FOREIGN KEY (connection_id, org_id) REFERENCES integration_connections (id, org_id) ON DELETE CASCADE
);
CREATE INDEX integration_events_recent ON integration_events (connection_id, received_at DESC);

CREATE TABLE integration_outbox (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL,
  connection_id    uuid NOT NULL,
  provider         text NOT NULL CHECK (provider IN ('github', 'linear', 'slack')),
  operation        text NOT NULL CHECK (operation ~ '^[a-z][a-z0-9_.]{0,79}$'),
  -- What makes two writes the same write: the mission, the stage and the target. Unique per
  -- connection, so enqueuing it twice is one message.
  dedupe_key       text NOT NULL CHECK (char_length(dedupe_key) BETWEEN 1 AND 300),
  payload          jsonb NOT NULL,
  state            text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sending', 'sent', 'dead')),
  attempts         integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  -- Held while one sender has it. A row still `sending` after this time belonged to a process that
  -- died mid-call, and is taken again as `uncertain`.
  lease_until      timestamptz,
  -- An earlier attempt may have reached the tool and written. The sender asks the tool before it
  -- writes again.
  uncertain        boolean NOT NULL DEFAULT false,
  external_id      text CHECK (external_id IS NULL OR char_length(external_id) BETWEEN 1 AND 300),
  last_category    text CHECK (last_category IS NULL
                               OR last_category IN ('auth', 'rate_limit', 'outage', 'bad_payload', 'unknown')),
  last_error       text CHECK (last_error IS NULL OR char_length(last_error) <= 500),
  created_at       timestamptz NOT NULL DEFAULT now(),
  sent_at          timestamptz,
  UNIQUE (connection_id, dedupe_key),
  FOREIGN KEY (connection_id, org_id) REFERENCES integration_connections (id, org_id) ON DELETE CASCADE,
  CHECK (state <> 'sent' OR sent_at IS NOT NULL)
);
-- The sender's claim reads only rows that can be due: a small partial index over a table that is
-- nearly all `sent`.
CREATE INDEX integration_outbox_due ON integration_outbox (next_attempt_at)
  WHERE state IN ('pending', 'sending');
CREATE INDEX integration_outbox_recent ON integration_outbox (connection_id, created_at DESC);

ALTER TABLE integration_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_connections FORCE  ROW LEVEL SECURITY;
CREATE POLICY integration_connections_own_org ON integration_connections
  USING (org_id = current_org()) WITH CHECK (org_id = current_org());

ALTER TABLE integration_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_credentials FORCE  ROW LEVEL SECURITY;
CREATE POLICY integration_credentials_own_org ON integration_credentials
  USING (org_id = current_org()) WITH CHECK (org_id = current_org());

ALTER TABLE integration_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_events FORCE  ROW LEVEL SECURITY;
CREATE POLICY integration_events_own_org ON integration_events
  USING (org_id = current_org()) WITH CHECK (org_id = current_org());

ALTER TABLE integration_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_outbox FORCE  ROW LEVEL SECURITY;
CREATE POLICY integration_outbox_own_org ON integration_outbox
  USING (org_id = current_org()) WITH CHECK (org_id = current_org());

-- The app role manages connections and credentials for its own org, reads its events, and writes
-- outbox rows inside its own transactions. The inbound route and the sender run on the owner pool
-- (`withSystem`): a webhook has no org until its connection is read, and the sender serves every org.
GRANT SELECT, INSERT, UPDATE, DELETE ON integration_connections TO mfarm_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON integration_credentials TO mfarm_app;
GRANT SELECT ON integration_events TO mfarm_app;
GRANT SELECT, INSERT ON integration_outbox TO mfarm_app;

COMMIT;
