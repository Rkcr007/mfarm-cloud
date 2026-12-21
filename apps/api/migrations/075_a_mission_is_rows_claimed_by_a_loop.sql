-- ADR-0056 and ADR-0058, MFarm Arc P1-2 (#300), its first slice: the mission engine, proven on a
-- build smoke test, which needs no ticket (understand and author are skipped, ADR-0056 §2).
--
-- A MISSION IS ROWS. A `missions` row and eight `mission_stages` rows, created together. A loop in
-- the API claims a stage whose turn has come with FOR UPDATE SKIP LOCKED, runs it under a lease, and
-- writes its result and its new state in one transaction. A timer is `next_attempt_at`; a wait is
-- state `waiting` with that timer. Every change of a stage's state writes a `mission_events` row,
-- which the console reads over SSE with the backlog first.

CREATE TABLE missions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  -- `ticket` missions need P0-7's proof of the understand and plan stages (#296); the API refuses
  -- them until then. Listed here so that adding them is not a CHECK rewrite.
  kind          text NOT NULL CHECK (kind IN ('build_smoke', 'ticket')),
  trigger       text NOT NULL CHECK (trigger IN ('person', 'build', 'ticket', 'schedule')),
  -- The app, by its package: this farm has no "project" (ARC_REPO_MAP §5).
  app_package   text NOT NULL CHECK (length(app_package) BETWEEN 1 AND 255),
  build_id      uuid REFERENCES app_builds(id) ON DELETE SET NULL,
  platform      text NOT NULL DEFAULT 'android' CHECK (platform IN ('android', 'ios')),
  region        text CHECK (length(region) <= 64),
  -- `staging` only when whoever started it says the build is a staging build (ADR-0055 §7). It
  -- lets a destructive or financial action ASK; it never lets one run without a person (ADR-0060).
  environment   text NOT NULL DEFAULT 'unknown' CHECK (environment IN ('staging', 'unknown')),
  -- passed, failed: the tests' verdicts. error: no verdict could be reached (ADR-0018's split).
  state         text NOT NULL DEFAULT 'running'
                  CHECK (state IN ('running', 'passed', 'failed', 'error', 'cancelled')),
  summary       jsonb,
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  CHECK ((state = 'running') = (finished_at IS NULL)),
  UNIQUE (id, org_id)
);
CREATE INDEX missions_by_org ON missions (org_id, created_at DESC);

CREATE TABLE mission_stages (
  mission_id       uuid NOT NULL,
  org_id           uuid NOT NULL,
  -- ADR-0056 §2, always in this order. `report` is "report and learn".
  stage            text NOT NULL CHECK (stage IN ('intake', 'understand', 'plan', 'prepare', 'author',
                     'execute', 'verify', 'report')),
  ord              smallint NOT NULL CHECK (ord BETWEEN 1 AND 8),
  state            text NOT NULL DEFAULT 'pending'
                     CHECK (state IN ('pending', 'running', 'waiting', 'done', 'skipped', 'failed', 'cancelled')),
  -- Who decided the outcome (ADR-0056 §7). A build smoke test is decided by rules throughout.
  decided_by       text CHECK (decided_by IN ('rule', 'model', 'person')),
  -- Claims of this stage that started work. A re-check of a waiting stage is not a new attempt.
  attempts         integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  lease_until      timestamptz,
  -- ADR-0058 §5: one category per failure, and the category decides the retry.
  failure_category text CHECK (failure_category IN ('infrastructure', 'driver', 'network', 'app_crash',
                     'assertion', 'script', 'environment', 'policy_block', 'model_error', 'budget',
                     'timeout', 'stale_fence')),
  reason           text CHECK (length(reason) <= 2000),
  output           jsonb CHECK (output IS NULL OR pg_column_size(output) <= 65536),
  started_at       timestamptz,
  finished_at      timestamptz,
  PRIMARY KEY (mission_id, stage),
  UNIQUE (mission_id, ord),
  FOREIGN KEY (mission_id, org_id) REFERENCES missions (id, org_id) ON DELETE CASCADE,
  CHECK (state <> 'running' OR lease_until IS NOT NULL)
);
-- What the loop looks for: stages that may be due.
CREATE INDEX mission_stages_due ON mission_stages (next_attempt_at) WHERE state IN ('pending', 'running', 'waiting');

CREATE TABLE mission_events (
  id           bigserial PRIMARY KEY,
  mission_id   uuid NOT NULL,
  org_id       uuid NOT NULL,
  stage        text CHECK (stage IN ('intake', 'understand', 'plan', 'prepare', 'author', 'execute',
                 'verify', 'report')),
  kind         text NOT NULL CHECK (kind IN ('mission_started', 'stage_started', 'stage_waiting',
                 'stage_done', 'stage_skipped', 'stage_retry', 'stage_failed', 'mission_finished',
                 'mission_cancelled')),
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (pg_column_size(detail) <= 16384),
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (mission_id, org_id) REFERENCES missions (id, org_id) ON DELETE CASCADE
);
CREATE INDEX mission_events_by_mission ON mission_events (mission_id, id);

-- The AI runs a mission's execute stage queued, so the runner can put them under the action policy
-- (ADR-0060) and the stage can read their verdicts.
ALTER TABLE ai_runs ADD COLUMN mission_id uuid REFERENCES missions(id) ON DELETE SET NULL;
CREATE INDEX ai_runs_by_mission ON ai_runs (mission_id) WHERE mission_id IS NOT NULL;

-- Rewritten from the LIVE constraint (read 2026-12-22: manual, test, upload), with `mission` added.
ALTER TABLE ai_runs DROP CONSTRAINT ai_runs_trigger_check;
ALTER TABLE ai_runs ADD CONSTRAINT ai_runs_trigger_check
  CHECK (trigger IN ('manual', 'test', 'upload', 'mission'));

ALTER TABLE missions ENABLE ROW LEVEL SECURITY;
ALTER TABLE missions FORCE  ROW LEVEL SECURITY;
CREATE POLICY missions_own_org ON missions
  USING (org_id = current_org()) WITH CHECK (org_id = current_org());

ALTER TABLE mission_stages ENABLE ROW LEVEL SECURITY;
ALTER TABLE mission_stages FORCE  ROW LEVEL SECURITY;
CREATE POLICY mission_stages_own_org ON mission_stages
  USING (org_id = current_org()) WITH CHECK (org_id = current_org());

ALTER TABLE mission_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE mission_events FORCE  ROW LEVEL SECURITY;
CREATE POLICY mission_events_own_org ON mission_events
  USING (org_id = current_org()) WITH CHECK (org_id = current_org());

-- The app role starts a mission (its row, its stages and its first event, in one transaction) and
-- cancels one. The loop that runs stages serves every org, so it runs on the owner pool, as the
-- outbox sender does.
GRANT SELECT, INSERT, UPDATE ON missions TO mfarm_app;
GRANT SELECT, INSERT, UPDATE ON mission_stages TO mfarm_app;
GRANT SELECT, INSERT ON mission_events TO mfarm_app;
GRANT USAGE ON SEQUENCE mission_events_id_seq TO mfarm_app;
