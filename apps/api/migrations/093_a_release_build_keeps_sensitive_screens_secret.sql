-- ADR-0068 (Arc P1-9, #307): a release build keeps its sensitive screens from being captured.
--
-- A staging build is allowed to let the farm capture a payment or one-time-code screen, so it can be
-- tested; a release build must not (FLAG_SECURE on Android). The release check opens each screen an
-- app's owners have listed and asks the device for a picture of it. No model takes part.
--
--   secure_screens   the screens of one app that a release build must not let anything capture, each
--                    reached by a deep link. Configuration, per app, so adding a screen is not a deploy.
--   ai_runs.mode     'capture': a run that checks those screens, one step each, and keeps no picture.
--
-- The mode CHECK is rewritten from the LIVE constraint (task, explore, crawl), not from 082.
BEGIN;

CREATE TABLE secure_screens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  platform    text NOT NULL DEFAULT 'android' CHECK (platform = 'android'),
  app_package text NOT NULL CHECK (app_package ~ '^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)+$' AND char_length(app_package) <= 255),
  -- What a person calls it: "Saved card". Shown on the run's step.
  name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  -- How the check reaches it. The same rule as a run's setup deep link (ai/setup.ts).
  deep_link   text NOT NULL CHECK (char_length(deep_link) BETWEEN 4 AND 512),
  -- Words the screen shows once it is open, read from its elements (which a secure window still
  -- gives up). Without them a deep link that lands on a sign-in wall would be judged as the screen.
  shows       text CHECK (shows IS NULL OR char_length(shows) BETWEEN 1 AND 120),
  position    smallint NOT NULL CHECK (position BETWEEN 0 AND 29),
  updated_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, platform, app_package, name),
  UNIQUE (org_id, platform, app_package, position)
);

ALTER TABLE secure_screens ENABLE ROW LEVEL SECURITY;
ALTER TABLE secure_screens FORCE  ROW LEVEL SECURITY;
CREATE POLICY secure_screens_own_org ON secure_screens
  USING (org_id = current_org()) WITH CHECK (org_id = current_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON secure_screens TO mfarm_app;

ALTER TABLE ai_runs DROP CONSTRAINT ai_runs_mode_check;
ALTER TABLE ai_runs ADD CONSTRAINT ai_runs_mode_check CHECK (mode = ANY (ARRAY['task', 'explore', 'crawl', 'capture']));

COMMIT;
