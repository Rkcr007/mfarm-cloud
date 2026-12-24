-- 084: an exploration can start set up (AI Explore E4.5, plan §5.5).
--
-- A persona should start on the screen that matters, signed in, with nothing of the sign-in in its
-- context. Before its first step the run applies a SETUP, in this order:
--
--   permissions  runtime permissions granted to the app (Appium's `mobile: changePermissions`)
--   files        small files pushed to the phone's Download folder (`push_file`); their bytes are
--                kept here only until they are on the phone, then dropped (only name and size stay)
--   test         a saved test with a route, replayed with NO model: the sign-in, with its named
--                secrets (ADR-0045). Stuck, it stops the run early with the screen it stopped on.
--   deepLink     a URL the app opens, to start the persona on one screen (`mobile: deepLink`)
--
-- None of it needs a shell: each is an ordinary driver command (Appium runs without
-- `--allow-insecure`, ADR-0057 §A2).

BEGIN;

ALTER TABLE ai_runs ADD COLUMN setup jsonb
  CHECK (setup IS NULL OR (jsonb_typeof(setup) = 'object' AND pg_column_size(setup) <= 400000));
ALTER TABLE ai_runs ADD CONSTRAINT ai_runs_setup_is_explore CHECK (setup IS NULL OR mode = 'explore');

COMMIT;
