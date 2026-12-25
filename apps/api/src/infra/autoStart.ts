import type { SystemActor } from './audit.ts';
import { instanceFor, powerConfigured } from './cloud.ts';
import { withSystem } from '../db.ts';
import { startHost } from './operations.ts';

/**
 * A QUEUED SESSION STARTS A STOPPED FARM (ADR-0081): the other half of the idle stop (ADR-0054).
 *
 * The idle stop switches a device host off after an hour nobody used it. Until this, the next person
 * found every device offline and their session queued behind a machine nobody would start: the queue
 * said "no device is free right now" and meant "forever, until an operator opens the console". The
 * farm now starts one host for them, through the console's own Start, with the farm as the actor.
 *
 * ---------------------------------------------------------------- when, exactly
 *
 * A region has demand when a session is QUEUED for it. It is cold when none of its fleet hosts is UP
 * (or DRAINING: a draining host still serves). For a region with demand that is cold, ONE host is
 * started: the most recently powered fleet host on MFARM_POWER_INSTANCES. One, because the first
 * host up serves the queue, and a second machine is a decision for a person or the queue's next turn.
 *
 * ---------------------------------------------------------------- what bounds it
 *
 * - **Cool-down.** No second auto-start in a region within `MFARM_AUTO_START_COOLDOWN_MINUTES`
 *   (default 15) of the last one, whatever its outcome. A machine that is starting reads as cold for
 *   minutes, and a start that failed must not become one every reaper tick.
 * - **Cap.** At most `MFARM_AUTO_START_MAX_PER_DAY` (default 8) auto-starts in 24 hours, farm-wide.
 *   A loop that starts machines and a bug that stops them would otherwise cost a day of VMs.
 * - **Off switch.** `MFARM_AUTO_START=off`. A farm that cannot power anything never tries.
 * - It never starts an enrolled host (somebody's laptop) or a retired one, and `startHost` refuses
 *   anything off the allow-list, as it does for a person.
 *
 * The idle stop leaves the started host alone while the session waits, because a queue for its
 * region already holds every host there (ADR-0054). So the two cannot fight.
 */

export const AUTO_START_ACTOR: SystemActor = { system: 'the farm (auto start)' };

function minutesEnv(name: string, fallback: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= max ? n : fallback;
}

const cooldownMs = () => minutesEnv('MFARM_AUTO_START_COOLDOWN_MINUTES', 15, 24 * 60) * 60_000;
const maxPerDay = () => minutesEnv('MFARM_AUTO_START_MAX_PER_DAY', 8, 1000);
/**
 * What a caller is told to expect: the machine boots, the worker registers, and each device cold
 * boots and re-snapshots. docs/RUNBOOK.md budgets "5–8 minutes" for a host start, so this says the
 * long end of it.
 */
export const autoStartEtaMinutes = () => minutesEnv('MFARM_AUTO_START_ETA_MINUTES', 8, 120);

/** What the farm will do, or is doing, about a region's queue. */
export type AutoStartPlan =
  | { kind: 'none' }                                              // a host is up, or the farm powers nothing: an ordinary queue
  | { kind: 'start'; hostId: string; hostname: string }           // cold, and one host may be started
  | { kind: 'starting'; hostname: string; since: Date }           // started recently, on its way
  | { kind: 'refused'; why: string };                             // cold, and the farm will not start one

/** The plan for one region. Read-only: `sweepQueuedDemand` and the session routes act on it. */
export async function planAutoStart(region: string, now: number = Date.now()): Promise<AutoStartPlan> {
  // A farm with no power configured (a developer's, or one run by hand) has nothing to say here, and
  // its queued callers keep the sentence they always had.
  if (!powerConfigured()) return { kind: 'none' };
  const hosts = await withSystem(async (c) => (await c.query<{
    id: string; hostname: string; state: string; powered_at: Date | null;
  }>(
    `SELECT h.id, h.hostname, h.state::text AS state,
            (SELECT max(p.started_at) FROM host_power_intervals p WHERE p.host_id = h.id) AS powered_at
       FROM hosts h
      WHERE h.region = $1 AND h.retired_at IS NULL AND h.org_id IS NULL
      ORDER BY powered_at DESC NULLS LAST, h.hostname`,
    [region],
  )).rows);
  if (hosts.some((h) => h.state === 'UP' || h.state === 'DRAINING')) return { kind: 'none' };

  const recent = await withSystem(async (c) => (await c.query<{
    target_label: string; requested_at: Date; result: string; detail: string | null; actor_email: string;
  }>(
    `SELECT o.target_label, o.requested_at, o.result, o.detail, o.actor_email
       FROM infra_operations o
      WHERE o.action = 'start-host' AND o.target_kind = 'host'
        AND o.target_id = ANY($1::text[])
        AND o.requested_at > to_timestamp($2::float8 / 1000)
      ORDER BY o.requested_at DESC LIMIT 1`,
    [hosts.map((h) => h.id), now - cooldownMs()],
  )).rows[0]);
  if (recent) {
    // A start by anybody, a person or the farm, counts: the machine is on its way either way.
    if (recent.result !== 'failed') return { kind: 'starting', hostname: recent.target_label, since: recent.requested_at };
    // A failed one is not retried until the cool-down is over, and the caller is told why.
    return { kind: 'refused', why: `starting ${recent.target_label} failed at `
      + `${recent.requested_at.toISOString().slice(11, 16)} UTC (${(recent.detail ?? 'no detail').slice(0, 200)}); `
      + 'the farm tries again after a cool-down, or an operator can start it from the console' };
  }

  const candidate = hosts.find((h) => instanceFor(h.hostname));
  if (!candidate) {
    return { kind: 'refused', why: hosts.length
      ? 'every device host in this region is stopped, and none of them is one the farm can switch on'
      : 'this region has no device host' };
  }
  if ((process.env.MFARM_AUTO_START ?? 'on').trim().toLowerCase() === 'off') {
    return { kind: 'refused', why: 'every device host in this region is stopped, and the farm does not start one by itself here (MFARM_AUTO_START=off); an operator can start one from the console' };
  }
  const [{ n }] = await withSystem(async (c) => (await c.query<{ n: string }>(
    `SELECT count(*) AS n FROM infra_operations
      WHERE action = 'start-host' AND actor_email = $1 AND requested_at > to_timestamp($2::float8 / 1000)`,
    [AUTO_START_ACTOR.system, now - 24 * 3600_000],
  )).rows);
  if (Number(n) >= maxPerDay()) {
    return { kind: 'refused', why: `every device host in this region is stopped, and the farm has already started ${n} today, its limit (MFARM_AUTO_START_MAX_PER_DAY); an operator can start one from the console` };
  }
  return { kind: 'start', hostId: candidate.id, hostname: candidate.hostname };
}

/** The sentence a queued caller is shown, or null when the queue is an ordinary one. */
export function autoStartSentence(plan: AutoStartPlan, now: number = Date.now()): string | null {
  const eta = autoStartEtaMinutes();
  if (plan.kind === 'start') return `No device host is running, so the farm is starting one (${plan.hostname}): about ${eta} minutes. The session starts by itself when it is up.`;
  if (plan.kind === 'starting') {
    const left = Math.max(1, eta - Math.floor((now - plan.since.getTime()) / 60_000));
    return `A device host (${plan.hostname}) is starting: about ${left} minute${left === 1 ? '' : 's'} more. The session starts by itself when it is up.`;
  }
  if (plan.kind === 'refused') return `No device host is running: ${plan.why}.`;
  return null;
}

/** One region at a time, so a request and the sweep cannot start two machines for one queue. */
const inFlight = new Set<string>();

/** Start the host `plan` names, if it still says start. Never throws: the queue is real either way. */
export async function actOnPlan(region: string, plan: AutoStartPlan, why: string): Promise<void> {
  if (plan.kind !== 'start' || inFlight.has(region)) return;
  inFlight.add(region);
  try {
    const out = await startHost(AUTO_START_ACTOR, plan.hostId, why);
    console.log(`[auto-start] ${plan.hostname} for ${region}: ${out.result}`);
  } catch (e) {
    console.warn(`[auto-start] could not start ${plan.hostname} for ${region}: ${(e as Error).message}`);
  } finally {
    inFlight.delete(region);
  }
}

/** For tests. */
export function resetAutoStart(): void {
  inFlight.clear();
}

/**
 * Every region with a queued session and no host up gets one host started. Runs on the reaper's
 * timer, so a session queued by any door (REST, the hub, an AI run's allocation) is covered.
 */
export async function sweepQueuedDemand(now: number = Date.now()): Promise<Array<{ region: string; plan: AutoStartPlan['kind'] }>> {
  if (!powerConfigured()) return [];
  const regions = await withSystem(async (c) => (await c.query<{ region: string; oldest: Date }>(
    `SELECT region, min(created_at) AS oldest FROM sessions WHERE state = 'QUEUED' GROUP BY region`,
  )).rows);
  const out: Array<{ region: string; plan: AutoStartPlan['kind'] }> = [];
  for (const r of regions) {
    const plan = await planAutoStart(r.region, now);
    out.push({ region: r.region, plan: plan.kind });
    await actOnPlan(r.region, plan,
      `a session has been queued for ${r.region} since ${r.oldest.toISOString().slice(0, 16).replace('T', ' ')} UTC and no device host there was running`);
  }
  return out;
}
