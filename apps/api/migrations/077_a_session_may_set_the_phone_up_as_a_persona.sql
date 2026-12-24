-- A SESSION MAY SET THE PHONE UP AS A PERSONA (ADR-0064 §5, AI Explore E2.1).
--
-- `mfarm:deviceSettings` asks the worker to set the font, the theme, contrast, the app's language or
-- the screen before the session opens. It is one more app action, `settings`, carried on the beat
-- like an install, because the control plane cannot push to a worker. The settings themselves ride
-- on the action, and are what the session asked for, also kept in `sessions.requested`.
--
-- Both CHECKs are rewritten from the LIVE constraints (pg_get_constraintdef on 2026-12-24), not from
-- 045, which last wrote them: a CHECK rewritten from an old migration drops whatever came since.
--
-- `settings` names no app of necessity. Only the language needs one, and a session that asks for a
-- language without an app is refused at the hub, before this table is reached.

ALTER TABLE app_actions DROP CONSTRAINT app_actions_kind_check;
ALTER TABLE app_actions ADD CONSTRAINT app_actions_kind_check
  CHECK (kind IN ('install', 'launch', 'uninstall', 'screenshot', 'logcat', 'video-start', 'settings'));

ALTER TABLE app_actions DROP CONSTRAINT app_actions_app_required;
ALTER TABLE app_actions ADD CONSTRAINT app_actions_app_required
  CHECK (kind IN ('screenshot', 'logcat', 'video-start', 'settings') OR app_id IS NOT NULL);

ALTER TABLE app_actions ADD COLUMN settings jsonb;
ALTER TABLE app_actions ADD CONSTRAINT app_actions_settings_with_kind
  CHECK ((kind = 'settings') = (settings IS NOT NULL AND jsonb_typeof(settings) = 'object'));
