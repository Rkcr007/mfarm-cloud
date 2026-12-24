-- ADR-0066 (Arc P1-7, #305): a test account is leased to one run at a time.
--
-- A POOL is a set of secret names (`BUYER` supplies LOGIN_EMAIL, LOGIN_PASSWORD) with several accounts
-- behind it. A task names {{LOGIN_EMAIL}} as before; the run leases one of the pool's accounts and
-- types that account's values. One account, one run: the partial unique index below makes a second
-- holder impossible in the database, not only in the code.
BEGIN;

CREATE TABLE test_account_pools (
  org_id      uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name        text NOT NULL CHECK (name ~ '^[A-Z][A-Z0-9_]{0,39}$'),
  -- The secret names each account supplies, as a task writes them between the braces.
  names       text[] NOT NULL CHECK (cardinality(names) BETWEEN 1 AND 12),
  updated_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, name)
);

CREATE TABLE test_accounts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL,
  pool        text NOT NULL,
  -- What a person calls it: "Buyer 2". Never a value; it is shown on the run that held it.
  label       text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 60),
  updated_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, pool) REFERENCES test_account_pools (org_id, name) ON DELETE CASCADE ON UPDATE CASCADE,
  UNIQUE (org_id, pool, label)
);

CREATE TABLE test_account_values (
  org_id      uuid NOT NULL,
  account_id  uuid NOT NULL REFERENCES test_accounts(id) ON DELETE CASCADE,
  name        text NOT NULL CHECK (name ~ '^[A-Z][A-Z0-9_]{0,39}$'),
  -- iv (12) ‖ tag (16) ‖ ciphertext, sealed with the org, the name and the account as additional data.
  sealed      bytea NOT NULL CHECK (octet_length(sealed) BETWEEN 29 AND 2100),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, name)
);

CREATE TABLE test_account_leases (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL,
  account_id     uuid NOT NULL REFERENCES test_accounts(id) ON DELETE CASCADE,
  pool           text NOT NULL,
  ai_run_id      uuid NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE,
  leased_at      timestamptz NOT NULL DEFAULT now(),
  -- A lease ends on its own: the last net under a run that never reached its own release.
  expires_at     timestamptz NOT NULL,
  released_at    timestamptz,
  release_reason text CHECK (release_reason IN ('run_ended', 'run_gone', 'interrupted', 'expired')),
  UNIQUE (ai_run_id, pool)
);
CREATE UNIQUE INDEX test_account_leases_one_holder ON test_account_leases (account_id) WHERE released_at IS NULL;
CREATE INDEX test_account_leases_held ON test_account_leases (org_id, pool) WHERE released_at IS NULL;

ALTER TABLE test_account_pools  ENABLE ROW LEVEL SECURITY;
ALTER TABLE test_account_pools  FORCE  ROW LEVEL SECURITY;
CREATE POLICY test_account_pools_own_org ON test_account_pools
  USING (org_id = current_org()) WITH CHECK (org_id = current_org());
ALTER TABLE test_accounts       ENABLE ROW LEVEL SECURITY;
ALTER TABLE test_accounts       FORCE  ROW LEVEL SECURITY;
CREATE POLICY test_accounts_own_org ON test_accounts
  USING (org_id = current_org()) WITH CHECK (org_id = current_org());
ALTER TABLE test_account_values ENABLE ROW LEVEL SECURITY;
ALTER TABLE test_account_values FORCE  ROW LEVEL SECURITY;
CREATE POLICY test_account_values_own_org ON test_account_values
  USING (org_id = current_org()) WITH CHECK (org_id = current_org());
ALTER TABLE test_account_leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE test_account_leases FORCE  ROW LEVEL SECURITY;
CREATE POLICY test_account_leases_own_org ON test_account_leases
  USING (org_id = current_org()) WITH CHECK (org_id = current_org());

GRANT SELECT, INSERT, UPDATE, DELETE ON test_account_pools, test_accounts, test_account_values TO mfarm_app;
GRANT SELECT, INSERT, UPDATE ON test_account_leases TO mfarm_app;

COMMIT;
