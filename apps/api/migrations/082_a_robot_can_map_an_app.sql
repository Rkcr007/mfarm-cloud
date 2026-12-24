-- 082: a robot can map an app (ADR-0064 §5.2, AI Explore E3.3).
--
-- A CRAWL run is no persona and no task: a robot walks the app depth-first (`ai/crawl.ts`), fills
-- each field with a made-up value, taps each control the action policy allows, and records its steps
-- like any run's, as `model = 'robot'`, never billed. It ends `explored`, as an exploration does.
--
--   stall_calls  how many forms the robot may hand to the model when it cannot get past them
--                (0: the robot alone, which needs no model on the farm at all). Crawls only.
--
-- The mode CHECK is rewritten from the LIVE constraint (pg_get_constraintdef, 2026-12-24), only
-- widened by `crawl`.

BEGIN;

ALTER TABLE ai_runs DROP CONSTRAINT ai_runs_mode_check;
ALTER TABLE ai_runs ADD CONSTRAINT ai_runs_mode_check CHECK (mode IN ('task', 'explore', 'crawl'));
ALTER TABLE ai_runs ADD COLUMN stall_calls smallint CHECK (stall_calls BETWEEN 0 AND 10);
ALTER TABLE ai_runs ADD CONSTRAINT ai_runs_crawl_has_stall_calls CHECK ((mode = 'crawl') = (stall_calls IS NOT NULL));

COMMIT;
