-- 092: every model call is traced (Arc P0-6, #295; ADR-0067).
--
-- A step already records which model answered, its tokens and its price (061). Two things a trace
-- needs were missing:
--   ai_steps.model_ms         the model call's own latency. `duration_ms` of an acting step includes the
--                             action; this is the wait on the model alone, on the step that carried
--                             the call's cost (null on the others of a parallel turn, and on rule and
--                             replay steps, which call no model).
--   ai_runs.prompt_fingerprint which prompt the model was given: `explorerFingerprint()`, the hash
--                             `bench/baseline.json` keeps beside the benchmark score (E5.3). Null for a
--                             run that called no model (a crawl's robot, a replayed route).
BEGIN;

ALTER TABLE ai_steps ADD COLUMN model_ms integer CHECK (model_ms >= 0);
ALTER TABLE ai_runs ADD COLUMN prompt_fingerprint text CHECK (prompt_fingerprint ~ '^[0-9a-f]{16}$');

COMMIT;
