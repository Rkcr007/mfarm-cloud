import { withSystem, withTenant } from '../db.ts';
import { inFleet } from '../forgotten.ts';

/**
 * THE DEVICES AN AI RUN CAN BE SENT TO: the ones the console's Fleet shows (D118).
 *
 * Visible to the org under row-level security, not forgotten (069, `inFleet`), and not on a host
 * that was retired (056). `GET /v1/devices` has applied all three since 056; the AI doors read
 * `devices` directly and applied none, so a farm that had retired a host in another region (or
 * forgotten a phone) still had that region as far as an AI run was concerned. The console, reading
 * the Fleet, saw one region and sent none; the server saw two and refused every saved test with
 * "Choose a region", the failure `resolveRegion` was written to end.
 *
 * Two reads, as the device list does it: the tenant cannot join `hosts` (002 keeps hosts from
 * tenants entirely), so which devices sit on a retired host is read on the system pool, for exactly
 * the ids the tenant was already allowed to see.
 */

export interface FleetDevice {
  readonly id: string;
  readonly region: string;
  readonly state: string;
  readonly source: string | null;
  readonly reason: string | null;
}

export async function fleetDevices(orgId: string, platform: 'android' | 'ios', region: string | null = null): Promise<FleetDevice[]> {
  const visible = await withTenant(orgId, async (c) => (await c.query<FleetDevice>(
    `SELECT d.id, d.region, d.state::text AS state, d.quarantine_source AS source, d.quarantine_reason AS reason
       FROM devices d
      WHERE d.platform = $1 AND ($2::text IS NULL OR d.region = $2) AND ${inFleet('d')}`,
    [platform, region],
  )).rows);
  if (visible.length === 0) return visible;
  const onRetiredHost = await withSystem(async (c) => new Set((await c.query<{ id: string }>(
    `SELECT d.id FROM devices d JOIN hosts h ON h.id = d.host_id
      WHERE d.id = ANY($1::uuid[]) AND h.retired_at IS NOT NULL`,
    [visible.map((d) => d.id)],
  )).rows.map((r) => r.id)));
  return visible.filter((d) => !onRetiredHost.has(d.id));
}

/** The regions those devices are in, each once, sorted. */
export async function fleetRegions(orgId: string, platform: 'android' | 'ios'): Promise<string[]> {
  return [...new Set((await fleetDevices(orgId, platform)).map((d) => d.region))].sort();
}
