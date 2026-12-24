-- 079: an AI run can explore (ADR-0064 §1-§3, AI Explore E2.3).
--
-- A TASK run is told what to do and ends in a verdict: passed or failed. An EXPLORE run is told who
-- it is (a persona, E2.2) and what kind of looking to do (its brief), reports what it finds as it
-- finds it (`report_issue` steps, anchored to the step that saw them), and ends `explored`: a
-- summary in the persona's words and a score out of 10. It never passes or fails anything, so it
-- never reports a result on the session (ADR-0018: the farm does not judge a test it did not run).
--
--   mode     task | explore
--   brief    explore | feature | reproduce | improve | map  (explore only)
--   persona  who explored, as they were when the run started: a snapshot, so an edited or archived
--            persona does not rewrite a run that already happened
--   score    1-10, the persona's, when it ended the run itself
--
-- The status CHECK is rewritten from the LIVE constraint (pg_get_constraintdef, 2026-12-24), only
-- widened by `explored`.

BEGIN;

ALTER TABLE ai_runs ADD COLUMN mode text NOT NULL DEFAULT 'task' CHECK (mode IN ('task', 'explore'));
ALTER TABLE ai_runs ADD COLUMN brief text CHECK (brief IN ('explore', 'feature', 'reproduce', 'improve', 'map'));
ALTER TABLE ai_runs ADD COLUMN persona jsonb CHECK (persona IS NULL OR jsonb_typeof(persona) = 'object');
ALTER TABLE ai_runs ADD COLUMN score smallint CHECK (score BETWEEN 1 AND 10);
ALTER TABLE ai_runs ADD CONSTRAINT ai_runs_explore_has_persona
  CHECK ((mode = 'explore') = (persona IS NOT NULL AND brief IS NOT NULL));

ALTER TABLE ai_runs DROP CONSTRAINT ai_runs_status_check;
ALTER TABLE ai_runs ADD CONSTRAINT ai_runs_status_check
  CHECK (status IN ('queued', 'running', 'passed', 'failed', 'error', 'cancelled', 'explored'));

COMMIT;
