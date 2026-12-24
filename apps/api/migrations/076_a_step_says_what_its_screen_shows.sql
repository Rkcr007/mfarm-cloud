-- ADR-0064 §4, AI Explore E1.1-E1.3 (#401, #402, #403): every AI step records what its screen shows
-- without a model call.
--
--   screen   the screen's signature, without its text (ids, else layout), 12 hex characters
--   fresh    whether this content was new in the run; 12 turns in a row of nothing new stop a run
--            as `looped`
--   a11y     controls with no name, and touch targets under 48 dp (Android) / 44 pt (iOS)
--   crash    the system's crash or ANR dialog, or the app gone after an action that does not
--            explain it
--
-- One jsonb column, not four: the signals are read together, with the step, and are expected to
-- grow (translation and truncation checks across personas, E3.4) without a migration each.
-- NULL on every step recorded before this migration.
--
-- `ai_steps` stays append-only: the column is written with the row and never updated.

ALTER TABLE ai_steps ADD COLUMN signals jsonb
  CHECK (signals IS NULL OR jsonb_typeof(signals) = 'object');
