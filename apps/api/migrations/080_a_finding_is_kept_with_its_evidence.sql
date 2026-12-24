-- 080: a finding is kept with its evidence (ADR-0064 §5.4, AI Explore E2.4).
--
-- An exploration reports a finding with `report_issue` at the step that saw it (E2.3). That step
-- stays in ai_steps as the record of what happened; this is the finding as a person triages it, one
-- row each, so findings can be listed across runs and personas without reading every step.
--
--   severity        the model's, as it said it: never changed by MFARM
--   evidence        graded by code from what the step recorded (findings.ts), never by the model:
--                   crash > stuck > measured > text_found > screenshot > none
--   screen          the step's screen signature: with rare shared title words, how duplicates
--                   across personas are found (groups are computed when read, so nothing goes stale)
--   app_build_id    the build it was found on: findings are compared within one build
--   persona_name    who found it, as the run's snapshot named them
--
-- Deleted with its run (an AI run is the unit of retention); never edited after it is written.

BEGIN;

CREATE TABLE ai_findings (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  ai_run_id       uuid NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE,
  step_n          integer NOT NULL CHECK (step_n >= 1),
  title           text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  severity        text NOT NULL CHECK (severity IN ('critical', 'major', 'minor', 'suggestion')),
  expected        text NOT NULL CHECK (length(expected) <= 1000),
  actual          text NOT NULL CHECK (length(actual) BETWEEN 1 AND 1000),
  evidence        text NOT NULL CHECK (evidence IN ('crash', 'stuck', 'measured', 'text_found', 'screenshot', 'none')),
  evidence_detail text NOT NULL CHECK (length(evidence_detail) <= 300),
  screen          text CHECK (screen IS NULL OR screen ~ '^[0-9a-f]{12}$'),
  app_build_id    uuid REFERENCES app_builds(id) ON DELETE SET NULL,
  persona_name    text CHECK (persona_name IS NULL OR length(persona_name) BETWEEN 1 AND 40),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (ai_run_id, step_n)
);

CREATE INDEX ai_findings_by_build ON ai_findings (org_id, app_build_id, created_at);

ALTER TABLE ai_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_findings FORCE  ROW LEVEL SECURITY;
CREATE POLICY ai_findings_own_org ON ai_findings
  USING (org_id = current_org())
  WITH CHECK (org_id = current_org());

-- Written once by the runner, read by the API; never edited. Deleted only with its run.
GRANT SELECT, INSERT ON ai_findings TO mfarm_app;

COMMIT;
