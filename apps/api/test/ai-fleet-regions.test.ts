/**
 * D118: an AI run's region, and its readiness, come from the devices the Fleet shows.
 *
 * A host that was retired (056) keeps its devices, QUARANTINED, for the record, and a forgotten phone
 * (069) keeps its row. The console's Fleet leaves both out, so on a farm with one live region it shows
 * no region picker and a saved test is sent with none. The AI doors counted both, saw two regions,
 * and refused the run with "Choose a region", which nobody could answer from the console.
 *
 * Every device here is DEDICATED to this file's org, so no other test file can see it: shared
 * fixtures are how this defect showed itself in the first place (ai-runs failing on a local database
 * that other files had left a retired host in).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withSystem, closePools } from '../src/db.ts';
import { fleetDevices, fleetRegions } from '../src/ai/fleet.ts';
import { resolveRegion } from '../src/ai/queue.ts';
import { devicesCheck } from '../src/ai/readiness.ts';

const TAG = randomUUID().slice(0, 6);
const LIVE = `d118-live-${TAG}`;
const RETIRED = `d118-retired-${TAG}`;
const FORGOTTEN = `d118-forgot-${TAG}`;
let orgId = '';
const hostIds: string[] = [];
const deviceIds: Record<string, string> = {};

before(async () => {
  await withSystem(async (c) => {
    orgId = (await c.query<{ id: string }>(
      `INSERT INTO orgs (slug, name, max_concurrent) VALUES ($1, 'D118', 5) RETURNING id`, [`d118-${TAG}`])).rows[0]!.id;
    for (const code of [LIVE, RETIRED, FORGOTTEN]) {
      await c.query(`INSERT INTO regions (code, name) VALUES ($1, 'D118') ON CONFLICT (code) DO NOTHING`, [code]);
    }
    const host = async (region: string, retired: boolean) => {
      const id = (await c.query<{ id: string }>(
        `INSERT INTO hosts (region, hostname, state, protocol_version, org_id, last_heartbeat_at, cores, memory_mb, retired_at)
         VALUES ($1, $2, 'UP', 2, $3, now(), 8, 16384, CASE WHEN $4 THEN now() END) RETURNING id`,
        [region, `d118-${region}`, orgId, retired])).rows[0]!.id;
      hostIds.push(id);
      return id;
    };
    const device = async (name: string, hostId: string, region: string, state: string, forgotten: boolean) => {
      deviceIds[name] = (await c.query<{ id: string }>(
        `INSERT INTO devices (host_id, region, platform, tier, model, os_version, state, capabilities, local_id, org_id,
                              quarantine_source, quarantine_reason, quarantined_at, retired_at)
         VALUES ($1, $2, 'android', 'physical', 'D118 Phone', '14', $3::device_state, '[]'::jsonb, $4, $5,
                 CASE WHEN $3::text = 'QUARANTINED' THEN 'host' END,
                 CASE WHEN $3::text = 'QUARANTINED' THEN 'retired: the machine was taken out of the fleet' END,
                 CASE WHEN $3::text = 'QUARANTINED' THEN now() END,
                 CASE WHEN $6 THEN now() END)
         RETURNING id`,
        [hostId, region, state, `${name}-${TAG}`, orgId, forgotten])).rows[0]!.id;
    };
    const live = await host(LIVE, false);
    const gone = await host(RETIRED, true);
    await device('live', live, LIVE, 'READY', false);
    await device('onRetiredHost', gone, RETIRED, 'QUARANTINED', false);
    await device('forgotten', live, FORGOTTEN, 'OFFLINE', true);
  });
});

after(async () => {
  // Out of every fleet for good, as a retired host's are. Dedicated to this org, so invisible anyway.
  await withSystem((c) => c.query('UPDATE hosts SET retired_at = COALESCE(retired_at, now()) WHERE id = ANY($1::uuid[])', [hostIds]));
  await closePools();
});

test('the regions are the Fleet\'s: a retired host\'s and a forgotten phone\'s are not among them', async () => {
  const regions = await fleetRegions(orgId, 'android');
  assert.ok(regions.includes(LIVE), `the live region is offered: ${regions.join(', ')}`);
  assert.ok(!regions.includes(RETIRED), 'a retired host\'s region is not');
  assert.ok(!regions.includes(FORGOTTEN), 'a forgotten phone\'s region is not');
  const ids = (await fleetDevices(orgId, 'android')).map((d) => d.id);
  assert.ok(ids.includes(deviceIds.live!));
  assert.ok(!ids.includes(deviceIds.onRetiredHost!));
  assert.ok(!ids.includes(deviceIds.forgotten!));
});

test('a run that names no region is never refused over a region the console does not show', async () => {
  delete process.env.MFARM_DEFAULT_REGION;
  try {
    // On a fresh database this org sees one region and the run goes there. Where other files left
    // shared devices it may still be asked to choose, but never between regions that are not there.
    const region = await resolveRegion(orgId, 'android', null);
    assert.equal(typeof region, 'string');
  } catch (err) {
    const message = (err as Error).message;
    assert.doesNotMatch(message, new RegExp(RETIRED), 'a retired host\'s region was offered as a choice');
    assert.doesNotMatch(message, new RegExp(FORGOTTEN), 'a forgotten phone\'s region was offered as a choice');
  }
});

test('readiness counts the Fleet too: a retired host\'s region has no devices, the live one has one', async () => {
  const retired = await devicesCheck(orgId, 'android', RETIRED);
  assert.equal(retired.total, 0);
  assert.equal(retired.ok, false);
  assert.match(retired.message, /no Android devices in/);
  const live = await devicesCheck(orgId, 'android', LIVE);
  assert.equal(live.total, 1);
  assert.equal(live.ready, 1);
  assert.equal(live.ok, true);
});
