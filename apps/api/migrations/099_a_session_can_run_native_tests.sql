-- 099: a session can run native tests (ADR-0080).
--
-- An Espresso run (`am instrument`) or a Maestro flow is one more app action, carried on the beat
-- like an install, because the control plane cannot push to a worker. `instrument` names the TEST
-- APK as its app; `maestro` names none (its flow names the app, which must already be installed).
-- What to run rides on the action as `params`; what the run reported comes back on the worker's
-- outcome and is written as ordinary `test_results`, with a count kept here in `result`.
--
-- Both CHECKs are rewritten from the LIVE constraints, which are migration 077's: nothing has
-- changed them since (architecture rule 8). Both only widen.

ALTER TABLE app_actions DROP CONSTRAINT app_actions_kind_check;
ALTER TABLE app_actions ADD CONSTRAINT app_actions_kind_check
  CHECK (kind IN ('install', 'launch', 'uninstall', 'screenshot', 'logcat', 'video-start', 'settings',
                  'instrument', 'maestro'));

ALTER TABLE app_actions DROP CONSTRAINT app_actions_app_required;
ALTER TABLE app_actions ADD CONSTRAINT app_actions_app_required
  CHECK (kind IN ('screenshot', 'logcat', 'video-start', 'settings', 'maestro') OR app_id IS NOT NULL);

ALTER TABLE app_actions ADD COLUMN params jsonb;
ALTER TABLE app_actions ADD CONSTRAINT app_actions_params_with_kind
  CHECK ((kind IN ('instrument', 'maestro')) = (params IS NOT NULL AND jsonb_typeof(params) = 'object'));

-- {"passed": n, "failed": n, "skipped": n}, written when the worker reports. NULL for every other kind.
ALTER TABLE app_actions ADD COLUMN result jsonb;
