-- 072 — "keep until deleted" is bounded by the farm's ceiling, like every other choice (#342).
--
-- Found in the console's exploratory test (#328): Settings → Evidence retention → "keep until
-- deleted" saved with the toast "Evidence is kept until you delete it", while the card under it
-- went on saying "This farm keeps evidence for at most 14 days". Only one could be true, and the
-- server did the first: `artifact_record` (046) wrote `expires_at = NULL` whenever an org had
-- turned the sweep off, so nothing it captured from then on would ever expire.
--
-- That undid the one rule 046 wrote down for the ceiling. The caller's `p_ttl` is the operator's
-- limit for that kind of evidence (`ARTIFACT_RETENTION_HOURS`, `VIDEO_RETENTION_HOURS`), and 046
-- says why it bounds every org: "without that, one tenant's setting could fill a shared disk on
-- everybody else's behalf". `LEAST` applied it to the number of days and nothing applied it to
-- the switch, so any org admin could lift the ceiling for their org with one press.
--
-- NOW: with the sweep off, the org's own number is ignored and the evidence is kept for the
-- farm's limit, `now() + p_ttl`. A recording still goes after its own, shorter, limit. An explicit
-- delete still removes anything sooner. The console names the choice "the farm's limit".
--
-- NOT BACKFILLED. Rows written with no expiry while the old behaviour stood keep it: the ceiling
-- lives in the API's environment, not in this database, so a migration cannot know what it was.
-- They can be deleted from a session's Evidence tab.
--
-- REWRITTEN FROM THE LIVE DEFINITION (invariant 8), read with `pg_get_functiondef` from a database
-- at 071: the ten-argument `artifact_record`, last defined by 046. Only the CASE changes. Ownership
-- and grants are restated as 040 set them, so this file says on its own who may call it. The
-- nine-argument forwarder is untouched.

BEGIN;

CREATE OR REPLACE FUNCTION artifact_record(
  p_host uuid, p_device uuid, p_session uuid, p_kind text, p_sha256 text, p_size_bytes bigint,
  p_content_type text, p_filename text, p_ttl interval, p_context jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_org    uuid;
  v_id     uuid;
  v_days   integer;
  v_auto   boolean;
  v_expiry timestamptz;
BEGIN
  SELECT s.org_id, o.evidence_retention_days, o.evidence_auto_delete
    INTO v_org, v_days, v_auto
    FROM sessions s
    JOIN devices d ON d.id = s.device_id
    JOIN orgs    o ON o.id = s.org_id
   WHERE s.id = p_session
     AND s.device_id = p_device
     AND d.host_id = p_host;

  -- Unchanged from 019: no row means not yours, and which of the three reasons it was is not a
  -- worker's business — telling it would let one probe the rest of the fleet.
  IF v_org IS NULL THEN
    RETURN NULL;
  END IF;

  -- The operator's ceiling bounds BOTH choices. With the sweep on, the org's days, capped by it
  -- (LEAST). With the sweep off, the ceiling itself: never NULL, which is what let one org's
  -- switch keep evidence on a shared disk for ever (#342).
  v_expiry := CASE
                WHEN NOT v_auto THEN now() + p_ttl
                ELSE now() + LEAST(p_ttl, make_interval(days => v_days))
              END;

  INSERT INTO artifacts (org_id, session_id, device_id, kind, sha256, size_bytes,
                         content_type, filename, expires_at, context)
  VALUES (v_org, p_session, p_device, p_kind, p_sha256, p_size_bytes,
          p_content_type, p_filename, v_expiry, COALESCE(p_context, '{}'::jsonb))
  RETURNING id INTO v_id;

  RETURN v_id;
END $function$;

REVOKE ALL   ON FUNCTION artifact_record(uuid,uuid,uuid,text,text,bigint,text,text,interval,jsonb)
  FROM PUBLIC;
ALTER FUNCTION artifact_record(uuid,uuid,uuid,text,text,bigint,text,text,interval,jsonb)
  OWNER TO mfarm_definer;
GRANT EXECUTE ON FUNCTION artifact_record(uuid,uuid,uuid,text,text,bigint,text,text,interval,jsonb)
  TO mfarm_app;

COMMENT ON COLUMN orgs.evidence_auto_delete IS
  'When false, the org''s own days are not applied: artifacts are kept for the farm''s limit for their kind (the p_ttl ceiling artifact_record is given), and an explicit delete removes them sooner. Never no expiry (072).';

COMMIT;
