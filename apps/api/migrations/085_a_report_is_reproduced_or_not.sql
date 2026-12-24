-- 085: a report is reproduced, or not, on each persona's phone (AI Explore E4.2, plan §5.5).
--
-- A reproduce brief asks "does this happen on these phones?". Each persona answers by its tries
-- (`record_try`), and CODE turns the tries into the answer (`reproduce.ts`):
--
--   reproduced       yes      a try saw the problem happen
--                    no       the report as written and 3 variations, and none saw it
--                    unclear  anything else (a try could not tell; the run ended first)
--   reproduced_step  the step whose screen decided it: the try that saw it, or the last try
--
-- Only a reproduce brief has an answer; a run that ended before its first try has `unclear`.

BEGIN;

ALTER TABLE ai_runs ADD COLUMN reproduced text CHECK (reproduced IN ('yes', 'no', 'unclear'));
ALTER TABLE ai_runs ADD COLUMN reproduced_step integer CHECK (reproduced_step > 0);
ALTER TABLE ai_runs ADD CONSTRAINT ai_runs_reproduced_is_reproduce
  CHECK (reproduced IS NULL OR brief = 'reproduce');
ALTER TABLE ai_runs ADD CONSTRAINT ai_runs_reproduced_step_has_answer
  CHECK (reproduced_step IS NULL OR reproduced IS NOT NULL);

COMMIT;
