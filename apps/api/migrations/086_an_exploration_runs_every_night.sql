-- 086: an exploration runs every night on the newest build (AI Explore E5.1, plan §7 Phase 5).
--
-- An EXPLORE MISSION is the eight stages (ADR-0056) around one exploration per persona: no ticket to
-- understand, nothing to author, and a report of findings and scores, not a verdict. Its `spec` says
-- who explores and on what brief, as asked; each run keeps its persona's snapshot (migration 079).
--
-- An EXPLORE SCHEDULE starts one, once a day at its hour (UTC), on the newest build of its app. It is
-- claimed by setting `last_started_on` to today in one UPDATE, so two API processes start it once.
-- `only_new_builds` (the default) skips a night whose newest build was already explored by the
-- schedule's last mission: the same build twice is the same money for much the same findings.
--
-- The kind CHECK is rewritten from the LIVE constraint (missions_kind_check), not from 075.

BEGIN;

ALTER TABLE missions DROP CONSTRAINT missions_kind_check;
ALTER TABLE missions ADD CONSTRAINT missions_kind_check CHECK (kind IN ('build_smoke', 'ticket', 'explore'));
ALTER TABLE missions ADD COLUMN spec jsonb
  CHECK (spec IS NULL OR (jsonb_typeof(spec) = 'object' AND pg_column_size(spec) <= 8192));
ALTER TABLE missions ADD CONSTRAINT missions_spec_is_explore CHECK ((kind = 'explore') = (spec IS NOT NULL));

CREATE TABLE explore_schedules (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  app_package      text NOT NULL CHECK (length(app_package) BETWEEN 1 AND 255),
  personas         text[] NOT NULL CHECK (cardinality(personas) BETWEEN 1 AND 6),
  -- A brief with nothing to focus on: a nightly has no report to reproduce, no feature named.
  brief            text NOT NULL DEFAULT 'explore' CHECK (brief IN ('explore', 'improve', 'map')),
  hour_utc         smallint NOT NULL CHECK (hour_utc BETWEEN 0 AND 23),
  enabled          boolean NOT NULL DEFAULT true,
  only_new_builds  boolean NOT NULL DEFAULT true,
  last_started_on  date,
  last_mission_id  uuid REFERENCES missions(id) ON DELETE SET NULL,
  -- Why the last night started nothing, in words (no build yet, the same build, refused).
  last_note        text CHECK (length(last_note) <= 500),
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, app_package)
);

ALTER TABLE explore_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE explore_schedules FORCE  ROW LEVEL SECURITY;
CREATE POLICY explore_schedules_own_org ON explore_schedules
  USING (org_id = current_org()) WITH CHECK (org_id = current_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON explore_schedules TO mfarm_app;

COMMIT;
