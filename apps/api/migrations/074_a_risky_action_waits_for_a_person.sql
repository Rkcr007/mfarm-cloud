-- ADR-0060 §8–§9, MFarm Arc P1-3 (#301): an approval is a row with a deadline and a safe default.
--
-- An agent action the policy (src/ai/policy.ts) holds for a person is asked for here and waited on.
-- A person approves it once, approves it for the rest of the run, or rejects it. Nobody answering
-- by the deadline means no: the action is not taken and the agent goes another way. P1-6 (#304)
-- asks for its drafted bugs in the same table, so a bug and an action wait in one queue.
--
-- A DECIDED ROW IS THE AUDIT. Who decided, when, what was asked and the rule that asked are on
-- the row, and once it leaves `pending` a trigger refuses every change to it.

CREATE TABLE approvals (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('action', 'bug')),
  -- The run that asked. A mission (P1-2) adds its own column; an approval never outlives its run.
  run_id        uuid REFERENCES ai_runs(id) ON DELETE CASCADE,
  -- The run's step number the action would have been.
  step          integer CHECK (step >= 0),
  -- The class (policy.ts ACTION_CLASSES) and the rule that held it, e.g. `words:destructive`.
  action_class  text CHECK (action_class IN ('read', 'navigate', 'input', 'input_secret',
                  'permissions', 'external_comms', 'destructive', 'financial',
                  'external_deep_link', 'install', 'network_change')),
  rule          text NOT NULL CHECK (length(rule) BETWEEN 1 AND 200),
  -- What was asked, as the person deciding sees it: the tool, its input with every secret's value
  -- replaced by its placeholder, the words the rule read, and what the agent said it was for.
  request       jsonb NOT NULL CHECK (jsonb_typeof(request) = 'object' AND pg_column_size(request) <= 16384),
  -- pending until a person or the deadline decides. `expired`: nobody answered in time.
  -- `withdrawn`: the run ended first (cancelled, or the device was lost).
  state         text NOT NULL DEFAULT 'pending'
                  CHECK (state IN ('pending', 'approved', 'rejected', 'expired', 'withdrawn')),
  -- An approval of an action counts `once`, or for the same class for the rest of the `run`.
  scope         text CHECK (scope IN ('once', 'run')),
  asked_at      timestamptz NOT NULL DEFAULT now(),
  deadline      timestamptz NOT NULL,
  -- Only a person decides (§9). NULL for `expired` and `withdrawn`, and for a person since removed:
  -- their name is copied into `decided_by_email` so the record still says who.
  decided_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_by_email text CHECK (length(decided_by_email) <= 320),
  decided_at    timestamptz,
  reason        text CHECK (length(reason) <= 2000),

  CHECK (deadline > asked_at),
  CHECK ((state = 'pending') = (decided_at IS NULL)),
  CHECK (state NOT IN ('approved', 'rejected') OR decided_by_email IS NOT NULL),
  CHECK (state <> 'approved' OR scope IS NOT NULL),
  CHECK (kind <> 'action' OR (action_class IS NOT NULL AND run_id IS NOT NULL))
);

-- The queue a person reads: what is waiting, newest first.
CREATE INDEX approvals_pending ON approvals (org_id, asked_at DESC) WHERE state = 'pending';
CREATE INDEX approvals_by_run ON approvals (run_id) WHERE run_id IS NOT NULL;

-- A decided approval is the record of who decided what. It does not change.
CREATE OR REPLACE FUNCTION approvals_decided_is_final() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state <> 'pending' THEN
    RAISE EXCEPTION 'approval % was % at %; a decided approval does not change', OLD.id, OLD.state, OLD.decided_at
      USING ERRCODE = 'check_violation';
  END IF;
  -- What was asked, and by which rule, is fixed when it is asked.
  IF NEW.kind <> OLD.kind OR NEW.run_id IS DISTINCT FROM OLD.run_id OR NEW.step IS DISTINCT FROM OLD.step
     OR NEW.action_class IS DISTINCT FROM OLD.action_class OR NEW.rule <> OLD.rule
     OR NEW.request <> OLD.request OR NEW.asked_at <> OLD.asked_at OR NEW.deadline <> OLD.deadline
     OR NEW.org_id <> OLD.org_id THEN
    RAISE EXCEPTION 'approval %: only its decision can be written', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER approvals_decided_is_final BEFORE UPDATE ON approvals
  FOR EACH ROW EXECUTE FUNCTION approvals_decided_is_final();

ALTER TABLE approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE approvals FORCE  ROW LEVEL SECURITY;
CREATE POLICY approvals_own_org ON approvals
  USING (org_id = current_org()) WITH CHECK (org_id = current_org());

-- The app role asks, reads and decides for its own org. It never deletes: a decided row is the
-- audit, and a pending one is withdrawn, not removed.
GRANT SELECT, INSERT, UPDATE ON approvals TO mfarm_app;
