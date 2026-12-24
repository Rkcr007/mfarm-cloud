-- 081: a person can say two screens are one (ADR-0064 §5.2, AI Explore E3.1).
--
-- The screen map is computed from ai_steps: a screen is a signature (signals.ts), and nothing about
-- the map is stored. A signature is a guess, though. A list empty and full, or a dialog open over a
-- screen, can read as two screens when a person sees one. This is the one thing a person adds: "this
-- card is that card". It is kept per APP (package), not per build, because a signature is stable
-- across builds, and the next build's map (E3.2) should not ask again.
--
-- Undone by deleting the row (a "split"); nothing else refers to it.

BEGIN;

CREATE TABLE ai_screen_merges (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  app_package  text NOT NULL CHECK (length(app_package) BETWEEN 1 AND 255),
  alias        text NOT NULL CHECK (alias ~ '^[0-9a-f]{12}$'),
  into_screen  text NOT NULL CHECK (into_screen ~ '^[0-9a-f]{12}$'),
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (alias <> into_screen),
  -- A screen is merged into one other at most; a chain is followed when the map is read.
  UNIQUE (org_id, app_package, alias)
);

ALTER TABLE ai_screen_merges ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_screen_merges FORCE  ROW LEVEL SECURITY;
CREATE POLICY ai_screen_merges_own_org ON ai_screen_merges
  USING (org_id = current_org())
  WITH CHECK (org_id = current_org());

-- UPDATE: merging a screen re-points whatever had been merged into it.
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_screen_merges TO mfarm_app;

COMMIT;
