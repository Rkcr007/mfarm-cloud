-- 090: a diagnosed failure becomes a bug draft when a person asks (ADR-0065; MFarm Arc P1-6, #304).
--
-- A person who reads a diagnosis that says `app_bug` presses "Draft a bug". The draft joins the queue an
-- exploration's drafts wait in (087): same approval, same filing. Nothing drafts on its own.
--
--   lead_diagnosis_id  the diagnosis it was drafted from (a draft from findings has none)
--   failure_key        which failing test it is: `ai-test:<id>`, `test:<name>` or `session:<id>`. A second
--                      diagnosis of the same failing test joins the draft while it still waits.
--   evidence           gains `test_failed`: a test's own assertion failed, which is code's word.
--
-- bug_draft_diagnoses is to diagnoses what bug_draft_findings is to findings: which draft each joined,
-- once. bug_drafts_evidence_check is rewritten from the LIVE constraint (087's).

BEGIN;

ALTER TABLE bug_drafts ADD COLUMN lead_diagnosis_id uuid REFERENCES ai_diagnoses(id) ON DELETE SET NULL;
ALTER TABLE bug_drafts ADD COLUMN failure_key text CHECK (failure_key IS NULL OR length(failure_key) BETWEEN 1 AND 300);

ALTER TABLE bug_drafts DROP CONSTRAINT bug_drafts_evidence_check;
ALTER TABLE bug_drafts ADD CONSTRAINT bug_drafts_evidence_check
  CHECK (evidence = ANY (ARRAY['crash'::text, 'stuck'::text, 'measured'::text, 'text_found'::text, 'screenshot'::text, 'test_failed'::text]));

-- Finding the waiting draft of a failing test.
CREATE INDEX bug_drafts_by_failure ON bug_drafts (org_id, app_package, failure_key) WHERE failure_key IS NOT NULL;

CREATE TABLE bug_draft_diagnoses (
  draft_id      uuid NOT NULL REFERENCES bug_drafts(id) ON DELETE CASCADE,
  diagnosis_id  uuid NOT NULL UNIQUE REFERENCES ai_diagnoses(id) ON DELETE CASCADE,
  org_id        uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (draft_id, diagnosis_id)
);

ALTER TABLE bug_draft_diagnoses ENABLE ROW LEVEL SECURITY;
ALTER TABLE bug_draft_diagnoses FORCE  ROW LEVEL SECURITY;
CREATE POLICY bug_draft_diagnoses_own_org ON bug_draft_diagnoses
  USING (org_id = current_org()) WITH CHECK (org_id = current_org());
GRANT SELECT, INSERT ON bug_draft_diagnoses TO mfarm_app;

COMMIT;
