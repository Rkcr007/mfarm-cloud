-- 098: a session can keep its network log (ADR-0079).
--
-- A session that asked for `captureNetwork` leaves a HAR beside its logcat: the worker records the
-- device's HTTP(S) traffic through an on-host proxy, redacts credentials on the host, and uploads
-- it at release as an artifact of kind 'har'.
--
-- Rewritten from the LIVE constraint (architecture rule 8), which is migration 045's: nothing
-- has changed it since. Widened only: every row the previous release writes still passes.
ALTER TABLE artifacts DROP CONSTRAINT artifacts_kind_check;
ALTER TABLE artifacts ADD  CONSTRAINT artifacts_kind_check
  CHECK (kind IN ('logcat', 'screenshot', 'video', 'har'));
