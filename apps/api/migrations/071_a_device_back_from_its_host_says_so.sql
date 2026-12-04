-- 071 — a device back from its host's outage says so in its history (#330).
--
-- A device's Quarantine history read "Quarantined — its host was quarantined: no heartbeat for 90s"
-- as its LAST entry while the page above it said AVAILABLE. Seen on mfarm-cloud 2026-12-05, after
-- the lab had been stopped and started. Only the way in was logged: 035's `quarantine_host` and
-- 058's `mark_host_down` write a `quarantined` row for every device they collapse, and the three
-- functions that give those devices back wrote nothing:
--
--   * `clear_silence_quarantine` (035): the host beat, or registered, again after a silence.
--   * `lift_host_down` (058, 059): a stopped host came back.
--   * `release_host_quarantine` (053, 068): an operator pressed Resume (and, since D59, a retired
--     host registered).
--
-- Each now writes one `recovered` row per device it restores: source `host`, a reason naming the
-- path, and the reason the device was out under as `from_reason`. The old reason is read through
-- a self-join (`FROM devices o`), which sees each row as it was before this UPDATE, because the
-- UPDATE clears the column it would otherwise be read from.
--
-- `recovered` was until now written only by `complete_recovery`, for a health check that passed.
-- The console tells the two apart by source: `host` reads "back in service", not "health check
-- passed", which this path never ran.
--
-- NOT BACKFILLED. A return that already happened left no row and no time, so there is nothing to
-- reconstruct it from honestly. Histories are complete from this migration on.
--
-- REWRITTEN FROM THE LIVE DEFINITIONS (invariant 8), read with `pg_get_functiondef` from a database
-- at 070: 035's `clear_silence_quarantine`, 059's `lift_host_down` and 068's
-- `release_host_quarantine`. Nothing else in them changes. Ownership and grants survive CREATE OR
-- REPLACE; they are restated so this file says on its own who may call each. `mfarm_definer`
-- already inserts into `device_quarantine_log` (035, 058), so no grant is needed for that.

BEGIN;

CREATE OR REPLACE FUNCTION clear_silence_quarantine(p_host uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_count integer;
BEGIN
  UPDATE hosts
     SET state = 'UP', quarantined_at = NULL, quarantine_reason = NULL, quarantine_source = NULL
   WHERE id = p_host AND state = 'QUARANTINED' AND quarantine_source = 'reaper';
  IF NOT FOUND THEN RETURN -1; END IF;

  WITH restored AS (
    UPDATE devices d
       SET state = d.quarantined_from, quarantined_from = NULL,
           quarantined_at = NULL, quarantine_reason = NULL, quarantine_source = NULL,
           recovery_started_at = CASE WHEN d.quarantined_from = 'PREPARING'
                                      THEN now() ELSE d.recovery_started_at END,
           updated_at = now()
      FROM devices o
     WHERE o.id = d.id
       AND d.host_id = p_host AND d.state = 'QUARANTINED' AND d.quarantined_from IS NOT NULL
       -- Only the cascade's own rows. A handset an operator took out of service while its host was
       -- also silent keeps its quarantine when the host comes back, which is 016's rule about who
       -- may overrule whom, one level down.
       --
       -- NULL is included because rows collapsed by the PRE-035 `quarantine_host` carry a
       -- `quarantined_from` and no source at all.
       AND (d.quarantine_source = 'host' OR d.quarantine_source IS NULL)
    RETURNING d.id, d.fence, o.quarantine_reason AS was
  ), logged AS (
    INSERT INTO device_quarantine_log (device_id, event, source, reason, from_reason, fence)
    SELECT r.id, 'recovered', 'host', 'its host is answering again', r.was, r.fence
      FROM restored r
    RETURNING 1
  )
  SELECT count(*) INTO v_count FROM restored;
  RETURN v_count;
END $$;
ALTER FUNCTION clear_silence_quarantine(uuid) OWNER TO mfarm_definer;
REVOKE EXECUTE ON FUNCTION clear_silence_quarantine(uuid) FROM PUBLIC, mfarm_app;

CREATE OR REPLACE FUNCTION lift_host_down(p_host uuid, p_stop_grace interval DEFAULT interval '3 minutes')
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_count integer;
BEGIN
  -- A STOP THIS CONTROL PLANE ASKED FOR, RECENTLY ENOUGH THAT THE MACHINE MAY STILL BE DYING.
  -- Read from the audit log rather than a new column: `infra_operations` already records who asked
  -- for what and when, and a second copy of that fact is one more thing that can disagree.
  IF EXISTS (
    SELECT 1 FROM infra_operations
     WHERE target_kind = 'host' AND target_id = p_host::text
       AND action = 'stop-host' AND result IN ('accepted', 'succeeded')
       AND requested_at > now() - p_stop_grace
  ) THEN
    RETURN -1;
  END IF;

  UPDATE hosts SET state = 'UP' WHERE id = p_host AND state = 'DOWN';
  IF NOT FOUND THEN RETURN -1; END IF;

  WITH restored AS (
    UPDATE devices d
       SET state = d.quarantined_from, quarantined_from = NULL,
           quarantined_at = NULL, quarantine_reason = NULL, quarantine_source = NULL,
           recovery_started_at = CASE WHEN d.quarantined_from = 'PREPARING'
                                      THEN now() ELSE d.recovery_started_at END,
           updated_at = now()
      FROM devices o
     WHERE o.id = d.id
       AND d.host_id = p_host AND d.state = 'QUARANTINED' AND d.quarantined_from IS NOT NULL
       AND d.quarantine_source = 'host'
    RETURNING d.id, d.fence, o.quarantine_reason AS was
  ), logged AS (
    INSERT INTO device_quarantine_log (device_id, event, source, reason, from_reason, fence)
    SELECT r.id, 'recovered', 'host', 'its host was started again', r.was, r.fence
      FROM restored r
    RETURNING 1
  )
  SELECT count(*) INTO v_count FROM restored;
  RETURN v_count;
END $$;
ALTER FUNCTION lift_host_down(uuid, interval) OWNER TO mfarm_definer;
REVOKE EXECUTE ON FUNCTION lift_host_down(uuid, interval) FROM PUBLIC, mfarm_app;

CREATE OR REPLACE FUNCTION release_host_quarantine(p_host uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_count integer;
BEGIN
  UPDATE hosts
     SET state = 'UP', quarantined_at = NULL, quarantine_reason = NULL, quarantine_source = NULL
   WHERE id = p_host AND state = 'QUARANTINED' AND quarantine_source = 'operator';
  IF NOT FOUND THEN RETURN -1; END IF;

  WITH restored AS (
    UPDATE devices d
       SET state = d.quarantined_from, quarantined_from = NULL,
           quarantined_at = NULL, quarantine_reason = NULL, quarantine_source = NULL,
           recovery_started_at = CASE WHEN d.quarantined_from = 'PREPARING'
                                      THEN now() ELSE d.recovery_started_at END,
           updated_at = now()
      FROM devices o
     WHERE o.id = d.id
       AND d.host_id = p_host AND d.state = 'QUARANTINED' AND d.quarantined_from IS NOT NULL
       AND (d.quarantine_source = 'host' OR d.quarantine_source IS NULL)
    RETURNING d.id, d.fence, o.quarantine_reason AS was
  ), logged AS (
    INSERT INTO device_quarantine_log (device_id, event, source, reason, from_reason, fence)
    SELECT r.id, 'recovered', 'host', 'its host was put back in service', r.was, r.fence
      FROM restored r
    RETURNING 1
  )
  SELECT count(*) INTO v_count FROM restored;
  RETURN v_count;
END $$;
ALTER FUNCTION release_host_quarantine(uuid) OWNER TO mfarm_definer;
REVOKE EXECUTE ON FUNCTION release_host_quarantine(uuid) FROM PUBLIC, mfarm_app;

COMMIT;
