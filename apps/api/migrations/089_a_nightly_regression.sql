-- 089: a nightly regression (MFarm Arc P1-8, #306).
--
-- A REGRESSION MISSION runs every live saved test of an app, not only the smoke floor (the tests set to
-- run on every new build), against one build. It is the smoke mission's eight stages with a wider plan
-- (missions/smoke.ts). Its runs report into the test catalog the way every AI run does, and when it
-- ends its summary goes to the Slack channel the org names for reports (integrations/slack.ts).
--
-- A SCHEDULE starts one every night at its hour (UTC) on the app's newest build, as an exploration's
-- schedule does (086). A separate table, not a kind on explore_schedules: that one's personas are NOT
-- NULL and it is one per app, and an app may want both, at different hours.
--
-- Hub suites from CI are not in it: a build arrives with its suite only once P1-1 (#299) brings CI's
-- builds in. Starting a stopped device host for the night is not in it either (ADR-0054 stops one
-- that is idle; starting one is a cost decision, #306).
--
-- missions_kind_check is rewritten from the LIVE constraint (086's), adding 'regression'.

BEGIN;

ALTER TABLE missions DROP CONSTRAINT missions_kind_check;
ALTER TABLE missions ADD CONSTRAINT missions_kind_check
  CHECK (kind = ANY (ARRAY['build_smoke'::text, 'ticket'::text, 'explore'::text, 'regression'::text]));

CREATE TABLE regression_schedules (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  app_package      text NOT NULL CHECK (length(app_package) BETWEEN 1 AND 255),
  hour_utc         smallint NOT NULL CHECK (hour_utc BETWEEN 0 AND 23),
  enabled          boolean NOT NULL DEFAULT true,
  -- A night with no new build since the last regression starts nothing, unless this is off.
  only_new_builds  boolean NOT NULL DEFAULT false,
  last_started_on  date,
  last_mission_id  uuid REFERENCES missions(id) ON DELETE SET NULL,
  last_note        text CHECK (length(last_note) <= 500),
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, app_package)
);

ALTER TABLE regression_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE regression_schedules FORCE  ROW LEVEL SECURITY;
CREATE POLICY regression_schedules_own_org ON regression_schedules
  USING (org_id = current_org()) WITH CHECK (org_id = current_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON regression_schedules TO mfarm_app;

COMMIT;
