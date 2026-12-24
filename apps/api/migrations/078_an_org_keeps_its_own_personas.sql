-- 078: an org keeps its own personas (ADR-0064 §6, AI Explore E2.2).
--
-- A persona is who explores an app: words for the model (`about`, `goal`) and the phone's settings
-- for the worker (`settings`, the shape of `mfarm:deviceSettings`, E2.1). The library's own ten live
-- in code (`ai/personas.ts`) and are not rows: they are the same for every org and change with a
-- release, not with an edit.
--
-- ARCHIVED, never deleted: an exploration names the personas it ran, and a finding says who found it
-- (E2.4). A deleted persona would leave those pointing at nothing.

BEGIN;

CREATE TABLE ai_personas (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  about         text NOT NULL CHECK (length(about) BETWEEN 1 AND 400),
  goal          text NOT NULL CHECK (length(goal) BETWEEN 1 AND 400),
  -- Validated by the API with the hub's own parser, so a persona that saves is one a session accepts.
  settings      jsonb NOT NULL CHECK (jsonb_typeof(settings) = 'object'),
  -- Applied to the screenshot before the model sees it, not on the device (ADR-0064 §5).
  colour_filter text CHECK (colour_filter IN ('deuteranopia', 'protanopia', 'tritanopia')),
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  archived_at   timestamptz
);

-- Two live personas of one org cannot share a name: "run Anna" has to mean one of them.
CREATE UNIQUE INDEX ai_personas_live_name ON ai_personas (org_id, lower(name)) WHERE archived_at IS NULL;

ALTER TABLE ai_personas ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_personas FORCE  ROW LEVEL SECURITY;
CREATE POLICY ai_personas_own_org ON ai_personas
  USING (org_id = current_org())
  WITH CHECK (org_id = current_org());

-- No DELETE: archived, never deleted (above).
GRANT SELECT, INSERT, UPDATE ON ai_personas TO mfarm_app;

COMMIT;
