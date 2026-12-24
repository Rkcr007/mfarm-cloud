-- 087: a finding becomes a bug draft, and a draft waits for a person (ADR-0060 §1, §8; AI Explore E5.2, #420;
-- MFarm Arc P1-6, #304).
--
-- A DRAFT IS ONE PROBLEM, NOT ONE FINDING. When an exploration ends, its findings are grouped with the
-- drafts its app already has (findings.ts groupFindings: one screen and a rare title word in common).
-- A repeat joins its draft and counts; it is never drafted again. A group becomes a NEW draft only when
-- one of its findings has evidence (`none` never becomes a draft on its own, ADR-0064 §5.4).
--
-- A draft is asked about in `approvals` (kind 'bug'), the queue an agent's risky actions wait in, so a
-- person reads one queue. Approving files nothing yet: no tracker is connected, and filing goes through
-- the outbox (ADR-0059) when one is. A rejection keeps its reason, which is the eval set (D-18).
--
-- ai_findings stays as it was written (080): which draft a finding belongs to is a row of its own.

BEGIN;

CREATE TABLE bug_drafts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  -- Drafts are per app: the same words on two apps are two problems.
  app_package     text NOT NULL CHECK (length(app_package) BETWEEN 1 AND 255),
  -- The finding the draft is written from. Its run may be deleted; the draft keeps its own words.
  lead_finding_id uuid REFERENCES ai_findings(id) ON DELETE SET NULL,
  -- A person may edit the title before deciding (ADR-0060 §8, "edit (a bug)").
  title           text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  severity        text NOT NULL CHECK (severity IN ('critical', 'major', 'minor', 'suggestion')),
  -- The best evidence among its findings, and never `none`.
  evidence        text NOT NULL CHECK (evidence IN ('crash', 'stuck', 'measured', 'text_found', 'screenshot')),
  occurrences     integer NOT NULL DEFAULT 1 CHECK (occurrences >= 1),
  first_seen_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (last_seen_at >= first_seen_at)
);

CREATE INDEX bug_drafts_by_app ON bug_drafts (org_id, app_package, last_seen_at DESC);

CREATE TABLE bug_draft_findings (
  draft_id   uuid NOT NULL REFERENCES bug_drafts(id) ON DELETE CASCADE,
  -- A finding is in one draft at most.
  finding_id uuid NOT NULL UNIQUE REFERENCES ai_findings(id) ON DELETE CASCADE,
  org_id     uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  added_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (draft_id, finding_id)
);

-- A bug's approval names its draft, and outlives the run it was found in. An action's names its run.
ALTER TABLE approvals ADD COLUMN bug_draft_id uuid REFERENCES bug_drafts(id) ON DELETE CASCADE;
ALTER TABLE approvals ADD CONSTRAINT approvals_bug_has_draft CHECK ((kind = 'bug') = (bug_draft_id IS NOT NULL));
CREATE INDEX approvals_by_draft ON approvals (bug_draft_id, asked_at DESC) WHERE bug_draft_id IS NOT NULL;

-- D124: a person who had decided an approval could never be deleted. `decided_by` is ON DELETE SET
-- NULL, which is an UPDATE of a decided row, and the trigger refused every one, so deleting the user
-- failed. That is the one change a decided row takes: the email stays on it, which says who. The
-- function is 074's, as live, with that exception and the new column among what is fixed when asked.
CREATE OR REPLACE FUNCTION approvals_decided_is_final() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state <> 'pending' THEN
    IF OLD.decided_by IS NOT NULL AND NEW.decided_by IS NULL
       AND (to_jsonb(NEW) - 'decided_by') = (to_jsonb(OLD) - 'decided_by') THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'approval % was % at %; a decided approval does not change', OLD.id, OLD.state, OLD.decided_at
      USING ERRCODE = 'check_violation';
  END IF;
  -- What was asked, and by which rule, is fixed when it is asked.
  IF NEW.kind <> OLD.kind OR NEW.run_id IS DISTINCT FROM OLD.run_id OR NEW.step IS DISTINCT FROM OLD.step
     OR NEW.action_class IS DISTINCT FROM OLD.action_class OR NEW.rule <> OLD.rule
     OR NEW.request <> OLD.request OR NEW.asked_at <> OLD.asked_at OR NEW.deadline <> OLD.deadline
     OR NEW.org_id <> OLD.org_id OR NEW.bug_draft_id IS DISTINCT FROM OLD.bug_draft_id THEN
    RAISE EXCEPTION 'approval %: only its decision can be written', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE bug_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE bug_drafts FORCE  ROW LEVEL SECURITY;
CREATE POLICY bug_drafts_own_org ON bug_drafts
  USING (org_id = current_org()) WITH CHECK (org_id = current_org());
GRANT SELECT, INSERT, UPDATE ON bug_drafts TO mfarm_app;

ALTER TABLE bug_draft_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE bug_draft_findings FORCE  ROW LEVEL SECURITY;
CREATE POLICY bug_draft_findings_own_org ON bug_draft_findings
  USING (org_id = current_org()) WITH CHECK (org_id = current_org());
GRANT SELECT, INSERT ON bug_draft_findings TO mfarm_app;

COMMIT;
