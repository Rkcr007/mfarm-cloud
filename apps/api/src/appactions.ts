import type { PoolClient } from 'pg';
import type { AppActionKind, DeviceSettings, NativeTestParams } from '@mfarm/protocol';
import { withTenant } from './db.ts';
import { abiVerdict, fleetAbiCheck, type AbiVerdict, type DeviceAbiFacts, type FleetAbiCheck } from './apk.ts';

/**
 * Requesting an app action, and waiting for one.
 *
 * The INSERT below is the security-critical statement in the app library and it now has two callers
 * — `POST /v1/sessions/:id/app-actions` and the WebDriver hub's `mfarm:appId` — so it lives in one
 * place. What makes it safe is entirely in its SELECT, and every clause is load-bearing:
 *
 *   the org comes from the SESSION row, not the caller's claim about it;
 *   the DEVICE comes from the session too, so there is no field a caller can set to aim an action
 *     at hardware it does not hold;
 *   the FENCE is copied at request time and re-checked at delivery, so an action requested moments
 *     before a device was reclaimed is never performed for the next tenant;
 *   and it all runs under the tenant's own RLS, which is what makes `app_builds` unnameable across
 *     orgs rather than merely unauthorised.
 *
 * Two copies of that would drift, and the way it would drift is silent.
 */

/**
 * Can this build's native code run on this device? (D128, ADR-0070.)
 *
 * The ONE preflight both install doors use — the console/CLI `POST /sessions/:id/app-actions` and
 * the hub's `mfarm:appId`. Until D128 only the first had any ABI check, so a suite naming an
 * arm64-only build got a session whose app crashed on launch. Runs under the caller's RLS: another
 * org's build is simply not found, and the caller answers that as it always has.
 */
export async function installAbiVerdict(c: PoolClient, appId: string, deviceId: string): Promise<AbiVerdict> {
  const { rows } = await c.query<{ abis: string[] | null; device_abis: string[] | null;
    native_abis: string[] | null; abi_bridge: string | null; model: string | null }>(
    `SELECT a.abis, d.abis AS device_abis, d.native_abis, d.abi_bridge, d.model
       FROM app_builds a, devices d WHERE a.id = $1 AND d.id = $2`,
    [appId, deviceId],
  );
  const r = rows[0];
  if (!r) return { verdict: 'ok' };
  return abiVerdict({ abis: r.abis ?? [] },
    { abis: r.device_abis, nativeAbis: r.native_abis, abiBridge: r.abi_bridge, model: r.model });
}

/**
 * How many of the devices this org can be given would run a build (ADR-0070): the upload's answer.
 * Every device the org can see and nobody has forgotten, whatever its state, since a stopped host's
 * devices are still the farm's.
 */
export async function fleetAbiCheckFor(c: PoolClient, abis: string[] | null): Promise<FleetAbiCheck | null> {
  if (!abis?.length) return null;
  const { rows } = await c.query<{ abis: string[] | null; native_abis: string[] | null;
    abi_bridge: string | null; model: string | null }>(
    `SELECT abis, native_abis, abi_bridge, model FROM devices
      WHERE retired_at IS NULL AND platform = 'android' AND abis IS NOT NULL`,
  );
  const devices: DeviceAbiFacts[] = rows.map((r) =>
    ({ abis: r.abis, nativeAbis: r.native_abis, abiBridge: r.abi_bridge, model: r.model }));
  return fleetAbiCheck({ abis }, devices);
}

/** Sessions that still hold a device. An action against anything else has nowhere to land. */
export const LIVE_SESSION_STATES = ['ALLOCATING', 'ACTIVE'];

export interface AppActionRow {
  id: string;
  kind: string;
  app_id: string | null;
  session_id: string;
  device_id: string;
  state: string;
  error: string | null;
  requested_at: Date;
  finished_at: Date | null;
  /** ADR-0080: what a native test run reported, `{passed, failed, skipped}`; null for every other kind. */
  result?: { passed: number; failed: number; skipped: number } | null;
}

/**
 * Queue one action, or return null when nothing matched.
 *
 * Null covers "no live session", "not this org's session" and "no such build" without saying which,
 * because this function cannot tell them apart — the SELECT either finds a row or does not. Callers
 * that want to name the failure check the preconditions first and separately, which both of them do:
 * a single INSERT ... SELECT returning zero rows is correct and useless to whoever reads the error.
 */
export async function requestAppAction(
  c: PoolClient,
  opts: { sessionId: string; appId?: string | null; kind: AppActionKind; settings?: DeviceSettings; params?: NativeTestParams },
): Promise<AppActionRow | null> {
  const { rows } = await c.query<AppActionRow>(
    // LEFT JOIN plus an explicit guard, rather than the comma join this used to be. `screenshot`
    // names no build, so the build has to be optional — but "no appId was asked for" and "the
    // appId asked for does not exist (or belongs to another org, which RLS makes the same thing)"
    // must stay distinguishable. The guard is what keeps the second one returning zero rows
    // instead of quietly inserting a NULL app_id that the CHECK would then reject with a
    // constraint error nobody can act on.
    `INSERT INTO app_actions (org_id, app_id, session_id, device_id, fence, kind, settings, params)
     SELECT s.org_id, a.id, s.id, s.device_id, s.fence, $4, $5::jsonb, $6::jsonb
       FROM sessions s
       LEFT JOIN app_builds a ON a.id = $2::uuid
      WHERE s.id = $1
        AND ($2::uuid IS NULL OR a.id IS NOT NULL)
        AND s.state = ANY($3::session_state[])
        AND s.device_id IS NOT NULL AND s.fence IS NOT NULL
     RETURNING *`,
    [opts.sessionId, opts.appId ?? null, LIVE_SESSION_STATES, opts.kind,
      opts.settings ? JSON.stringify(opts.settings) : null, opts.params ? JSON.stringify(opts.params) : null],
  );
  return rows[0] ?? null;
}

export type AppActionOutcome =
  | { state: 'DONE' }
  | { state: 'FAILED'; error: string | null }
  /**
   * Still PENDING when we stopped looking, which is TWO different facts and they must not be
   * conflated:
   *
   *   deadline   the worker never picked it up, or is still working. A real timeout.
   *   abandoned  the caller went away, so we stopped watching. Says NOTHING about the install,
   *              which may well be about to succeed.
   *
   * They used to be one value, and the cost of that is on the record: when the abandon predicate
   * was wrong, every session reported a 240-second install timeout after waiting a millisecond,
   * and it read as a slow device for as long as it took someone to check the timestamps. A caller
   * that cannot tell "I gave up" from "it is late" will eventually tell somebody the wrong story.
   *
   * `waitedMs` is MEASURED, not the configured budget, for the same reason.
   */
  | { state: 'PENDING'; waitedMs: number; gaveUp: 'deadline' | 'abandoned' }
  /** The row is gone: its session or its build was deleted underneath us. */
  | { state: 'GONE' };

/**
 * Block until an action finishes.
 *
 * There is no push channel to wait on — the control plane cannot dial a worker, so an action is
 * delivered on the next heartbeat and confirmed by `POST /v1/workers/events` (migration 014's
 * design note). Polling the row is therefore not a shortcut around a better mechanism; it is the
 * only observation point that exists.
 *
 * The floor on latency is one heartbeat interval (10 s), before the install itself has started.
 * Anything that waits on this has to be willing to spend that.
 */
export async function awaitAppAction(
  orgId: string,
  actionId: string,
  opts: { timeoutMs: number; pollIntervalMs: number; abandoned?: () => boolean },
): Promise<AppActionOutcome> {
  const startedAt = Date.now();
  const deadline = startedAt + opts.timeoutMs;
  for (;;) {
    const row = await withTenant(orgId, async (c) => {
      const { rows } = await c.query<{ state: string; error: string | null }>(
        'SELECT state::text AS state, error FROM app_actions WHERE id = $1',
        [actionId],
      );
      return rows[0];
    });
    if (!row) return { state: 'GONE' };
    if (row.state === 'DONE') return { state: 'DONE' };
    if (row.state === 'FAILED') return { state: 'FAILED', error: row.error };

    // Checked in this order because they are not equally informative. The caller leaving is a fact
    // about the caller; the deadline passing is a fact about the install. If both are true the
    // caller left first, and saying so is more use than reporting a timeout to nobody.
    if (opts.abandoned?.()) {
      return { state: 'PENDING', waitedMs: Date.now() - startedAt, gaveUp: 'abandoned' };
    }
    if (Date.now() >= deadline) {
      return { state: 'PENDING', waitedMs: Date.now() - startedAt, gaveUp: 'deadline' };
    }
    await new Promise((r) => setTimeout(r, opts.pollIntervalMs));
  }
}
