-- 088: a person says whether an approved bug was already known (MFarm Arc P2-1, #310).
--
-- Shadow mode's second target is "at least 3 real bugs in the first month that people missed". The farm
-- knows which drafts a person approved; it cannot know whether the team already had the bug written
-- down somewhere. Only a person can say, so the draft carries their answer:
--
--   NULL   nobody has said (the default, and what every existing draft reads as)
--   true   people already knew this one
--   false  new to us: MFARM found it first
--
-- The targets report (missions/targets.ts) counts an approved draft as found by MFARM unless a person
-- marked it known. It may be set and changed at any time, before or after the decision: a team often
-- learns it had a ticket only after filing.

BEGIN;

ALTER TABLE bug_drafts ADD COLUMN already_known boolean;

COMMIT;
