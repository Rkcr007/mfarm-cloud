import { withSystem } from '../db.ts';
import { instanceFor, powerConfigured } from './cloud.ts';

/**
 * What "idle" means for a device host, and when an idle one will stop itself (ADR-0054).
 *
 * Read-only, and kept apart from `idleStop.ts`, which acts on it: the host snapshot imports this,
 * and the snapshot cannot import the power operations without a cycle through the HTTP server.
 * The full rationale is at the top of `idleStop.ts`.
 */

const DEFAULT_MINUTES = 60;

/**
 * How long a host may sit idle before it is stopped, in ms; `null` when the idle stop is off.
 *
 * `MFARM_IDLE_STOP_MINUTES`: unset is sixty, `0` is off, anything else must be a whole number of
 * minutes up to a week. A value that is not falls back to sixty, loudly, rather than switching the
 * feature off: a typo should not quietly reopen the bill this exists to close.
 *
 * Read inside the function rather than at module scope, for the reason every timing in `infra/`
 * gives: `import` is hoisted, so a test could not set it first.
 */
export function idleStopMs(): number | null {
  const raw = process.env.MFARM_IDLE_STOP_MINUTES;
  if (raw === undefined || raw.trim() === '') return DEFAULT_MINUTES * 60_000;
  const n = Number(raw);
  if (n === 0) return null;
  if (!Number.isInteger(n) || n < 1 || n > 7 * 24 * 60) {
    warnOnce(`MFARM_IDLE_STOP_MINUTES=${JSON.stringify(raw)} is not a whole number of minutes from 1 `
      + `to 10080 (or 0 for off); using ${DEFAULT_MINUTES}.`);
    return DEFAULT_MINUTES * 60_000;
  }
  return n * 60_000;
}

let warned = false;
function warnOnce(message: string): void {
  if (warned) return;
  warned = true;
  console.warn(`[idle-stop] ${message}`);
}

/** One fleet host, as the idle stop sees it. */
export interface Idleness {
  hostId: string;
  hostname: string;
  state: string;
  /** The latest activity, as defined in the header. Null when nothing at all is recorded. */
  idleSince: Date | null;
  /** Why it must stay on, in words for the console; null when nothing holds it. */
  heldBy: string | null;
}

/**
 * Every fleet host's idleness, from the database alone.
 *
 * The one definition of "idle": the sweep acts on it and the console's host card shows it, so the
 * card cannot promise a time the sweep would not keep.
 */
export async function readIdleness(): Promise<Idleness[]> {
  const rows = await withSystem(async (c) => (await c.query<{
    id: string; hostname: string; state: string; idle_since: Date | null; held_by: string | null;
  }>(
    `SELECT h.id, h.hostname, h.state::text AS state,
            GREATEST(
              (SELECT max(p.started_at) FROM host_power_intervals p WHERE p.host_id = h.id),
              (SELECT max(GREATEST(s.created_at, s.started_at, s.ended_at))
                 FROM sessions s JOIN devices d ON d.id = s.device_id
                WHERE d.host_id = h.id),
              (SELECT max(o.requested_at) FROM infra_operations o
                WHERE o.target_kind = 'host' AND o.target_id = h.id::text)
            ) AS idle_since,
            CASE
              WHEN EXISTS (SELECT 1 FROM sessions s JOIN devices d ON d.id = s.device_id
                            WHERE d.host_id = h.id AND s.state IN ('ALLOCATING', 'ACTIVE', 'ENDING'))
                THEN 'a session is running on it'
              WHEN EXISTS (SELECT 1 FROM devices d
                            WHERE d.host_id = h.id
                              AND d.state IN ('RESERVED', 'SESSION_ACTIVE', 'CLEANING', 'PREPARING'))
                THEN 'one of its devices is in use or being reset'
              WHEN EXISTS (SELECT 1 FROM sessions q WHERE q.state = 'QUEUED' AND q.region = h.region)
                THEN 'a session is queued for its region'
              WHEN EXISTS (SELECT 1 FROM ai_runs r
                            WHERE r.status IN ('queued', 'running')
                              AND (r.region IS NULL OR r.region = h.region))
                THEN 'an AI run is queued or running'
            END AS held_by
       FROM hosts h
      WHERE h.retired_at IS NULL
        AND h.org_id IS NULL`,
  )).rows);
  return rows.map((r) => ({
    hostId: r.id,
    hostname: r.hostname,
    state: r.state,
    idleSince: r.idle_since,
    heldBy: r.held_by,
  }));
}

/** What the console's host card shows: when this host will stop itself, or why it will not. */
export interface AutoStop {
  afterMinutes: number;
  /** When it stops if nothing uses it; null while something holds it. */
  at: string | null;
  heldBy: string | null;
}

/**
 * The card's line for each host the idle stop could act on, keyed by host id.
 *
 * Empty when the feature is off or this farm cannot power anything; a host missing from the map is
 * one the idle stop will never touch (enrolled, retired, or not on the allow-list).
 */
export async function autoStopByHost(): Promise<Map<string, AutoStop>> {
  const limit = idleStopMs();
  const out = new Map<string, AutoStop>();
  if (limit === null || !powerConfigured()) return out;
  for (const r of await readIdleness()) {
    if (!instanceFor(r.hostname)) continue;
    out.set(r.hostId, {
      afterMinutes: limit / 60_000,
      at: r.heldBy || !r.idleSince ? null : new Date(r.idleSince.getTime() + limit).toISOString(),
      heldBy: r.heldBy,
    });
  }
  return out;
}

