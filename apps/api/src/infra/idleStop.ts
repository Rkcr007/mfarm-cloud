import type { SystemActor } from './audit.ts';
import { instanceFor, instanceStatus, powerConfigured } from './cloud.ts';
import { idleStopMs, readIdleness } from './idleness.ts';
import { stopHost } from './operations.ts';

/**
 * A device host nobody has used for an hour switches itself off (ADR-0054).
 *
 * ---------------------------------------------------------------- why, after ADR-0035 refused it
 *
 * The device host is nearly the whole bill, and the farm's operating rule was "stop it when you are
 * done". People forget. The lab ran for 21 hours after a two-hour job on 2026-09-11, and for 54 hours
 * after an audit on 2026-12-05. ADR-0035 answered the first with a cost display and refused this,
 * because "the farm cannot tell idle from between two suites in a CI pipeline". The display did not
 * stop the second. So the owner made the trade: a pipeline that pauses for more than an hour finds the
 * host stopped, and a forgotten host costs an hour, not two days.
 *
 * ---------------------------------------------------------------- what "idle" means here
 *
 * Nothing that is happening, and nothing that happened recently. A host is held, whatever the clock
 * says, while any of these is true:
 *   - a session on one of its devices is allocating, active or ending;
 *   - one of its devices is reserved, in use, or being reset or recovered;
 *   - a session is queued for its region (it is waiting for exactly this capacity);
 *   - an AI run is queued or running for its region, or for no region in particular.
 * Otherwise it is idle since the LATEST of: its last power-on, the last time a session on it was
 * created, started or ended, and the last operation anybody ran on it from the console (a Start,
 * a Resume, a Drain: a person working on the machine, even without a session). Before it acts, it
 * also reads when the PROVIDER last started the machine, so one switched on outside the console is
 * not judged by a database that has not heard from it yet.
 *
 * ---------------------------------------------------------------- what it will never touch
 *
 * - A host an org enrolled (ADR-0050): somebody's laptop, not the farm's to switch off.
 * - A machine not on MFARM_POWER_INSTANCES, and the control plane's own machine (`stopHost` refuses
 *   both, and this never asks for them).
 * - A machine that is not RUNNING. Stopped, starting and stopping machines are left alone, and a
 *   machine whose state cannot be read is left alone: a read that failed is not evidence of idleness.
 *
 * ---------------------------------------------------------------- how it acts
 *
 * Through `stopHost`, the console's own Stop, with the farm as the actor. The operations log gets
 * an ordinary `stop-host` row that says "the farm (idle stop)" in the actor column and why in its
 * reason, the host is marked DOWN exactly as a console stop marks it, and the power ledger closes.
 * That row is also activity, so a stop that failed is not retried for another hour, which is the
 * difference between one red row in the log and one every thirty seconds.
 */

/** The actor on every row this writes. */
export const IDLE_STOP_ACTOR: SystemActor = { system: 'the farm (idle stop)' };

/**
 * How often a candidate's machine is read from the provider, at most.
 *
 * A host at rest (stopped, and idle since it was stopped) is a candidate on every sweep, because the
 * database cannot tell a stopped machine from one somebody started outside the console with a worker
 * that never came up, which is the expensive case. Five minutes keeps that to a few hundred reads a
 * day. Overridable so a test can read on every sweep.
 */
function cloudReadEveryMs(): number {
  return Number(process.env.MFARM_IDLE_STOP_READ_EVERY_MS ?? 5 * 60_000);
}

export interface SweepResult {
  /** Hostnames a stop was issued for, with the operation's outcome. */
  stopped: Array<{ hostname: string; result: string; operationId: string }>;
}

/** When each host's machine was last read from the provider, so a resting farm is not read every tick. */
const lastRead = new Map<string, number>();
let sweeping = false;

/** For tests: forget the read throttle. */
export function resetIdleStop(): void {
  lastRead.clear();
}

/**
 * Stop every fleet host that has been idle for longer than the limit. Runs on the reaper's timer.
 *
 * ONE SWEEP AT A TIME. A stop watches the machine for up to twenty-five seconds and the timer fires
 * every thirty, so two sweeps could otherwise overlap on a slow provider and stop the same machine
 * twice.
 */
export async function sweepIdleHosts(now: number = Date.now()): Promise<SweepResult> {
  const result: SweepResult = { stopped: [] };
  const limit = idleStopMs();
  if (limit === null || !powerConfigured() || sweeping) return result;
  sweeping = true;
  try {
    for (const host of await readIdleness()) {
      if (!instanceFor(host.hostname)) continue;
      if (host.heldBy) continue;
      // Nothing recorded at all: a host this control plane knows nothing about is not idle, it is
      // unknown, and switching off an unknown machine is the availability problem ADR-0035 feared.
      if (!host.idleSince || now - host.idleSince.getTime() < limit) continue;

      const target = instanceFor(host.hostname)!;
      if (now - (lastRead.get(host.hostId) ?? 0) < cloudReadEveryMs()) continue;
      lastRead.set(host.hostId, now);
      let status;
      try {
        status = await instanceStatus(target);
      } catch {
        continue;
      }
      if (status.state !== 'running') continue;
      const since = Math.max(host.idleSince.getTime(), status.lastStartedAt ?? 0);
      if (now - since < limit) continue;

      const minutes = Math.floor((now - since) / 60_000);
      try {
        const out = await stopHost(IDLE_STOP_ACTOR, host.hostId,
          `idle for ${minutes} minutes: no session, queue or AI run since `
          + `${new Date(since).toISOString().slice(0, 16).replace('T', ' ')} UTC`);
        console.log(`[idle-stop] ${host.hostname} was idle for ${minutes} minutes; stop ${out.result}`);
        result.stopped.push({ hostname: host.hostname, result: out.result, operationId: out.operationId });
      } catch (e) {
        // Already in the operations log as `failed` when it got that far; one host must not end
        // the sweep for the rest.
        console.warn(`[idle-stop] could not stop ${host.hostname}: ${(e as Error).message}`);
      }
    }
  } finally {
    sweeping = false;
  }
  return result;
}
