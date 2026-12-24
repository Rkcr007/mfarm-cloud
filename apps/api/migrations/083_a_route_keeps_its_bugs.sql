-- 083: a route keeps its bugs (AI Explore E4.1, plan §5.5).
--
-- A saved route (065) ends in one `expect`. It can now also carry CHECKS: text that must, or must not,
-- be on the screen at its end. A check written from a finding records what the finding saw
-- (`observed: failed`) — the known bug — so a run of the route ends:
--
--   passed  every check holds, none was a known bug
--   failed  a guard (a check that held before) does not: a regression
--   bug     every guard holds, and the known bug is still there, as observed
--   fixed   every guard holds, and the known bug is gone; the next version keeps it as a guard
--
--   ai_test_plans.checks   [{kind: visible|not_visible, text, observed: failed|null, finding}]
--   ai_test_plans.expect   may be empty when the route has checks: a finding's route ends on the
--                          screen it was seen on, and its check is the verdict
--   ai_tests.device_settings  the phone a test runs on, as a persona set it (E2.1): a test kept from a
--                          finding under ar-EG reproduces it under ar-EG. Copied to each run.
--   ai_runs.device_settings   that copy, as the run was queued
--   ai_runs.checks         each check's result: [{kind, text, observed, finding, held}]
--
-- Both CHECKs are rewritten from the LIVE constraint (pg_get_constraintdef, 2026-12-24), only widened.

BEGIN;

ALTER TABLE ai_test_plans ADD COLUMN checks jsonb NOT NULL DEFAULT '[]'
  CHECK (jsonb_typeof(checks) = 'array' AND jsonb_array_length(checks) <= 20);
ALTER TABLE ai_test_plans DROP CONSTRAINT ai_test_plans_expect_check;
ALTER TABLE ai_test_plans ADD CONSTRAINT ai_test_plans_expect_check
  CHECK (length(btrim(expect)) <= 500 AND (length(btrim(expect)) >= 1 OR jsonb_array_length(checks) >= 1));

ALTER TABLE ai_tests ADD COLUMN device_settings jsonb
  CHECK (device_settings IS NULL OR jsonb_typeof(device_settings) = 'object');
ALTER TABLE ai_runs ADD COLUMN device_settings jsonb
  CHECK (device_settings IS NULL OR jsonb_typeof(device_settings) = 'object');
ALTER TABLE ai_runs ADD COLUMN checks jsonb
  CHECK (checks IS NULL OR jsonb_typeof(checks) = 'array');

ALTER TABLE ai_runs DROP CONSTRAINT ai_runs_status_check;
ALTER TABLE ai_runs ADD CONSTRAINT ai_runs_status_check
  CHECK (status IN ('queued', 'running', 'passed', 'failed', 'error', 'cancelled', 'explored', 'bug', 'fixed'));

COMMIT;
