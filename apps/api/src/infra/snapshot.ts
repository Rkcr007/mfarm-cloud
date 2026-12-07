import { withSystem } from '../db.ts';
import { loadConfig } from '../config.ts';
import { backupState, volumeState } from './storage.ts';
import { giveUpMs } from './reconcile.ts';
import { stopGraceMs } from './stopGrace.ts';
import { hostHourlyRate, hostKind, type HostKind } from './rates.ts';
import { inFleet } from '../forgotten.ts';
import { autoStopByHost, type AutoStop } from './idleness.ts';

/**
 * Everything the Infrastructure page reads, assembled once.
 *
 * ---------------------------------------------------------------- the rule that shapes this file
 *
 * **NOTHING HERE IS ALLOWED TO SAY "HEALTHY" WHEN IT MEANS "WE HAVE NOT HEARD".**
 *
 * That is not a slogan, it is the specific defect this module exists downstream of. Migration 044
 * put five gauges on a host and `routes/hosts.ts` had to write a paragraph explaining that all five
 * are green on a machine whose disk filled an hour after it stopped reporting. The same trap is
 * everywhere in an operations dashboard: a stale number and a current number look identical, and the
 * stale one is more dangerous because it is reassuring.
 *
 * So every measurement in here travels with its own age, and every status is one of FOUR values,
 * never two:
 *
 *   live        -- measured recently enough to act on
 *   stale       -- real, and old. The number is shown, greyed, with how old it is
 *   unavailable -- we tried and could not reach it. NOT a reading of zero
 *   unknown     -- it has never reported this at all
 *
 * A caller that collapses those four into a boolean has thrown away the only thing that makes the
 * page trustworthy.
 *
 * ---------------------------------------------------------------- where the numbers come from
 *
 * Nothing new is invented. Every fact below already existed somewhere and was unreachable from the
 * product:
 *
 *   `hosts`                  -- state, up_since, heartbeat, cores/memory, quarantine (001, 016, 050)
 *   `hosts` machine columns  -- disk, load, memory and the age of the reading (044, ADR-0031)
 *   `host_power_intervals`   -- what was on, when, and therefore what it cost (054)
 *   `devices` / `sessions`   -- capacity and demand (001)
 *   `metering_events`        -- device-seconds actually consumed, for utilisation (001)
 *   the agent tunnel         -- whether a host is reachable RIGHT NOW (ADR-0011/0037)
 *   `infra/storage.ts`       -- the control plane's own disk and its backups
 *
 * The one thing the control plane still cannot see is a host that is powered off, because a stopped
 * machine has no agent. That is reported as `unavailable` with a reason, never as DOWN-but-fine.
 */

/* ------------------------------------------------------------------------------ freshness */

export type Freshness = 'live' | 'stale' | 'unavailable' | 'unknown';

/**
 * The beat interval the agent uses (`startHeartbeat`'s default), restated here as the unit the
 * thresholds below are expressed in rather than as a coincidence.
 */
const BEAT_MS = 10_000;

/** Three beats. One missed beat is a packet; three is a pattern. */
const LIVE_MS = 3 * BEAT_MS;

/**
 * Nine beats — `HOST_SILENCE_TIMEOUT_MS`, the reaper's own threshold, read from the same place so
 * the page and the reaper cannot disagree about when a host stopped being trustworthy. A host the
 * console calls `stale` while the reaper has already withdrawn its devices would be the console
 * arguing with the system it is supposed to be a window onto.
 */
function silenceMs(): number {
  return Number(process.env.HOST_SILENCE_TIMEOUT_MS ?? 90_000);
}

/**
 * How fresh a heartbeat-derived fact is.
 *
 * `reachable` is the agent tunnel, and it OVERRIDES an aging heartbeat in one direction only: a
 * live socket proves the machine is there right now, which a beat from 40 seconds ago does not. It
 * deliberately does NOT rescue a host past the silence threshold — at that point the reaper has
 * already acted on the fleet, and a page that disagreed would be telling an operator their devices
 * are fine while the allocator refuses to hand them out.
 */
export function freshness(lastBeat: Date | null, reachable: boolean): Freshness {
  if (!lastBeat) return 'unknown';
  const age = Date.now() - lastBeat.getTime();
  if (age >= silenceMs()) return 'unavailable';
  if (reachable || age <= LIVE_MS) return 'live';
  return 'stale';
}

/* ------------------------------------------------------------------------------ shapes */

export interface Measurement<T> {
  value: T | null;
  /** Seconds since this was measured. Null when it has never been measured. */
  ageSeconds: number | null;
  status: Freshness;
}

export interface HostSnapshot {
  id: string;
  hostname: string;
  /**
   * The farm's own machine, or one an org enrolled (D73, ADR-0050).
   *
   * An enrolled host is somebody's laptop sharing their phones. It is not capacity the farm rents,
   * so it has no rate, its silence is not an incident, and nothing below counts it in a rollup.
   */
  kind: HostKind;
  /** The org that enrolled it. Null for a fleet host. */
  owner: { orgId: string; name: string | null } | null;
  region: string;
  /** The control plane's own state machine: UP, DOWN, QUARANTINED. */
  state: string;
  /**
   * What an operator means by "is it running" — derived, and deliberately not the same field as
   * `state`. A drained host is RUNNING and QUARANTINED at the same time, and an operations page
   * that showed only one of those would be hiding the expensive half.
   */
  /**
   * `away` is an enrolled host that is not connected. It is not `unknown`: a laptop that is closed
   * is doing exactly what laptops do, and nobody is going to start it from here.
   */
  power: 'running' | 'starting' | 'stopping' | 'stopped' | 'unknown' | 'away';
  reachability: Freshness;
  /** True only while the agent's tunnel socket is open. The live-view path depends on this. */
  tunnelConnected: boolean;
  upSince: string | null;
  uptimeSeconds: number | null;
  lastHeartbeatAt: string | null;
  heartbeatAgeSeconds: number | null;
  protocolVersion: number;
  specs: { cores: number | null; memoryMb: number | null };
  machine: {
    at: string | null;
    ageSeconds: number | null;
    status: Freshness;
    diskUsedPct: number | null;
    diskFreeBytes: number | null;
    diskTotalBytes: number | null;
    load1: number | null;
    loadPerCore: number | null;
    memUsedPct: number | null;
    memAvailableMb: number | null;
    memTotalMb: number | null;
  };
  devices: { total: number; ready: number; allocated: number; quarantined: number; offline: number };
  /**
   * Tenants on this machine RIGHT NOW.
   *
   * On the snapshot rather than derived in the browser, because it is the number a confirmation
   * dialog has to put in front of somebody before they drain or stop a host — "3 sessions are
   * running on this host" — and a count the page computed from a list it happened to have would be
   * a different number from the one the server acts on.
   */
  sessions: { active: number };
  maintenance: { drained: boolean; since: string | null; reason: string | null; source: string | null };
  /**
   * When this host will switch itself off if nothing uses it, or what is keeping it on (ADR-0054).
   * Null for a host the idle stop never touches: enrolled, not on the power allow-list, or a farm
   * with the idle stop off. The same function the sweep acts on, so the card cannot promise a time
   * the farm would not keep.
   */
  autoStop: AutoStop | null;
  cost: {
    perHour: number | null;
    sinceUp: number | null;
    today: number | null;
    monthToDate: number | null;
  };
  utilisationPct: number | null;
  /** WHY it is what it is — "no session ran" and "ran and wasted it" have different fixes. */
  utilisationBasis: string;
  alerts: Alert[];
}

export interface Alert {
  severity: 'warning' | 'critical';
  /** Stable identifier, so the console can style and de-duplicate without matching on prose. */
  code: string;
  message: string;
}

/**
 * `off` (2026-09-26): switched off ON PURPOSE — every host behind this component is stopped, by this
 * console or by its cloud provider. It is the farm's normal state between sessions (the device host
 * is ~95% of the cost), and it used to be reported as `down`: a red "Infrastructure down" and a
 * CRITICAL "No heartbeat for 75 minutes" for a machine somebody had just switched off to save money.
 */
/**
 * `maintenance` (#345): out of service because an operator drained it. Draining the only host used
 * to read "Infrastructure down", in red, for maintenance somebody chose to do.
 */
/**
 * `starting` (#345): a host somebody just started, before its agent reports in. Pressing Start on the
 * only host used to turn the page red, "Hosts and Device farm are down", for the few minutes the
 * machine takes to boot. Ends when the agent beats, or at the give-up horizon, after which an
 * unanswered start is an ordinary silence and reads `down`.
 */
export type ComponentStatus = 'healthy' | 'degraded' | 'down' | 'unknown' | 'off' | 'maintenance' | 'starting';

export interface HealthComponent {
  id: string;
  label: string;
  status: ComponentStatus;
  /** Why, in one sentence, ALWAYS — including when it is healthy. A green light with no evidence
   *  behind it is the thing this page exists to stop being. */
  detail: string;
}

/* ------------------------------------------------------------------------------ hosts */

interface HostRow {
  id: string; hostname: string; region: string; state: string;
  org_id: string | null; org_name: string | null;
  up_since: Date | null; last_heartbeat_at: Date | null; protocol_version: number;
  cores: number | null; memory_mb: number | null;
  quarantined_at: Date | null; quarantine_reason: string | null; quarantine_source: string | null;
  disk_free_bytes: string | null; disk_total_bytes: string | null; load1: string | null;
  mem_available_mb: number | null; mem_total_mb: number | null; stats_at: Date | null;
  device_count: string; ready_count: string; allocated_count: string;
  quarantined_count: string; offline_count: string; active_sessions: string;
  powered_today_seconds: string | null; powered_month_seconds: string | null;
  device_seconds_today: string | null;
  power_op_action: string | null; power_op_result: string | null; power_op_at: Date | null;
}

/**
 * A silence, in words a person can read at a glance.
 *
 * `Math.round(seconds / 60)` was fine for the case it was written for — a host that missed a few
 * beats — and on the real farm it produced **"No heartbeat for 21310 minutes"** for a laptop that
 * had been switched off for a fortnight. A number that large is not a duration, it is a puzzle, and
 * the alert it is in is one somebody reads while deciding whether to worry.
 */
function silenceFor(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds)} seconds`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes} minutes`;
  const hours = Math.round(seconds / 3600);
  if (hours < 48) return `${hours} hours`;
  return `${Math.round(seconds / 86400)} days`;
}

const pct = (used: number, total: number): number | null =>
  total > 0 ? Math.round((used / total) * 1000) / 10 : null;

const money = (seconds: number | null, hourly: number | null): number | null =>
  seconds === null || hourly === null ? null : Number(((seconds / 3600) * hourly).toFixed(2));

/**
 * Disk that should worry somebody. 85% is where a Cuttlefish reset starts failing on this farm —
 * four instances, a 4 GB snapshot each, plus an app cache `fetchApk` never prunes — and the failure
 * presents as a device problem, so the warning has to arrive before it.
 */
const DISK_WARN_PCT = 85;
const DISK_CRIT_PCT = 93;
/** Load per core. Above 1 the machine is oversubscribed; above 2 it is the binding constraint —
 *  which `docs/RENDER_BASELINE.md` measured this host's CPU to be. */
const LOAD_WARN_PER_CORE = 1.5;
const LOAD_CRIT_PER_CORE = 2.5;
const MEM_WARN_PCT = 88;

/**
 * `providerStopped`: hosts whose machine the CLOUD PROVIDER reports stopped (infra/inventory.ts), for
 * a stop made anywhere but this console — the cloud console, `gcloud`, a laptop script. Without it such
 * a host was indistinguishable from one that crashed.
 */
export async function hostSnapshots(
  reachable: (hostId: string) => boolean,
  providerStopped: ReadonlySet<string> = new Set(),
  providerStopping: ReadonlySet<string> = new Set(),
): Promise<HostSnapshot[]> {
  const rows = await withSystem(async (c) => {
    const { rows } = await c.query<HostRow>(
      `SELECT h.id, h.hostname, h.region, h.state, h.up_since, h.last_heartbeat_at,
              h.org_id, o.name AS org_name,
              h.protocol_version, h.cores, h.memory_mb,
              h.quarantined_at, h.quarantine_reason, h.quarantine_source,
              h.disk_free_bytes, h.disk_total_bytes, h.load1,
              h.mem_available_mb, h.mem_total_mb, h.stats_at,
              d.device_count, d.ready_count, d.allocated_count,
              d.quarantined_count, d.offline_count, d.active_sessions,
              p.today_seconds  AS powered_today_seconds,
              p.month_seconds  AS powered_month_seconds,
              m.device_seconds AS device_seconds_today,
              op.action AS power_op_action, op.result AS power_op_result,
              op.requested_at AS power_op_at
         FROM hosts h
         -- Whose machine it is. The name is for the operator's page, which is fleet-wide by
         -- definition; no tenant route reads this.
         LEFT JOIN orgs o ON o.id = h.org_id
         LEFT JOIN LATERAL (
           SELECT count(*)                                              AS device_count,
                  count(*) FILTER (WHERE dv.state = 'READY')            AS ready_count,
                  count(*) FILTER (WHERE dv.state IN ('RESERVED','SESSION_ACTIVE'))
                                                                        AS allocated_count,
                  count(*) FILTER (WHERE dv.state = 'QUARANTINED')      AS quarantined_count,
                  count(*) FILTER (WHERE dv.state = 'OFFLINE')          AS offline_count,
                  -- The SESSION rows, not the device states. A device in RESERVED is allocated and
                  -- may have no live session behind it yet; what a confirmation dialog has to name
                  -- is the number of tenants who would notice.
                  (SELECT count(*) FROM sessions s
                     JOIN devices d2 ON d2.id = s.device_id
                    WHERE d2.host_id = h.id AND s.state IN ('ACTIVE', 'ALLOCATING'))
                                                                        AS active_sessions
             -- Devices somebody forgot are not this host's devices any more (069).
             FROM devices dv WHERE dv.host_id = h.id AND ${inFleet('dv')}
         ) d ON true
         -- POWERED TIME, clipped to each window rather than summed whole (054). An interval that
         -- started yesterday and is still open contributes only the part that falls inside today,
         -- which is the difference between a daily cost and a running total wearing its label.
         LEFT JOIN LATERAL (
           SELECT
             COALESCE(SUM(EXTRACT(EPOCH FROM (
               LEAST(COALESCE(i.ended_at, now()), now())
               - GREATEST(i.started_at, date_trunc('day', now()))
             ))) FILTER (WHERE COALESCE(i.ended_at, now()) > date_trunc('day', now())), 0) AS today_seconds,
             COALESCE(SUM(EXTRACT(EPOCH FROM (
               LEAST(COALESCE(i.ended_at, now()), now())
               - GREATEST(i.started_at, date_trunc('month', now()))
             ))) FILTER (WHERE COALESCE(i.ended_at, now()) > date_trunc('month', now())), 0) AS month_seconds
           FROM host_power_intervals i WHERE i.host_id = h.id
         ) p ON true
         -- What tenants actually CONSUMED on this host today, for the utilisation figure. Joined
         -- through devices because a metering row names a device, never a host — a worker that could
         -- name the host would be a worker that could bill another one (migration 008's rule, one
         -- level up).
         LEFT JOIN LATERAL (
           SELECT COALESCE(SUM(me.quantity), 0) AS device_seconds
             FROM metering_events me
             JOIN devices dv2 ON dv2.id = me.device_id
            WHERE dv2.host_id = h.id
              AND me.kind = 'device_seconds'
              AND me.occurred_at >= date_trunc('day', now())
         ) m ON true
         -- The most recent POWER operation against this host, for the starting state. Only the
         -- latest one: a Stop pressed after a Start is the answer, not the Start before it. One
         -- probe on infra_operations_target_idx.
         LEFT JOIN LATERAL (
           SELECT o.action, o.result::text AS result, o.requested_at
             FROM infra_operations o
            WHERE o.target_kind = 'host' AND o.target_id = h.id::text
              AND o.action IN ('start-host', 'stop-host', 'restart-host')
            ORDER BY o.requested_at DESC
            LIMIT 1
         ) op ON true
        -- THE CURRENT FLEET, and nothing else (056). A machine somebody retired is not a host that
        -- is down; it is a host that is gone, and counting it kept this page's health rollup amber
        -- forever over a laptop switched off a fortnight ago.
        WHERE h.retired_at IS NULL
        ORDER BY h.hostname`,
    );
    return rows;
  });

  const autoStops = await autoStopByHost();
  const now = Date.now();
  return rows.map((h) => {
    const kind = hostKind(h.org_id);
    const fleet = kind === 'fleet';
    // Per host, not one figure for the page: see `rates.ts`. Null for an enrolled host.
    const hourly = hostHourlyRate({ hostname: h.hostname, orgId: h.org_id });
    const tunnelConnected = reachable(h.id);
    const reach = freshness(h.last_heartbeat_at, tunnelConnected);
    const beatAge = h.last_heartbeat_at
      ? Math.round((now - h.last_heartbeat_at.getTime()) / 1000)
      : null;

    /**
     * RUNNING, and only where there is evidence. `state = 'UP'` alone is not evidence: the reaper
     * writes QUARANTINED, nothing writes DOWN on a graceful stop today, and a row can sit at UP for
     * as long as nobody sweeps it. A host is reported as running when it has been heard from inside
     * the silence window, stopped when the control plane put it DOWN, and `unknown` otherwise —
     * which is the honest answer for a machine somebody switched off in the cloud console.
     */
    /**
     * `DOWN` OUTRANKS A RECENT HEARTBEAT, and the other order was a real defect.
     *
     * Nothing writes `DOWN` except the column default — a host row before its first registration —
     * and a STOP this control plane performed and watched the provider confirm. Both mean the
     * machine is not running. A heartbeat cannot argue with either: a never-registered host has no
     * heartbeat, and a stopped one's last beat is from BEFORE we stopped it.
     *
     * With reachability first, a host stopped from the console read `running` for the thirty seconds
     * its last beat stayed fresh — so the card offered Stop on a machine that was already off, and
     * then offered no way back. Found by stopping the real lab.
     *
     * A beat LIFTS the DOWN rather than overriding it here — see the heartbeat route, which does it
     * the same way it lifts a silence quarantine. That is what keeps this from being sticky.
     */
    /**
     * STARTING — asked to start, and not heard from since.
     *
     * A GCE start answers inside the settle window, but the agent's first beat is a boot later, and
     * until it arrives the host is still DOWN. Reading that as `stopped` put the Start button back on
     * the card the moment the first press returned, so a second press looked necessary and was
     * possible. This is the fact the card needs: a start was accepted (or confirmed) and no beat has
     * come since. The beat ends it by being newer than the request; a failed or `unknown` settle
     * ends it by no longer matching; and the give-up horizon ends it for a start that never lands,
     * so the card cannot say "starting" forever.
     */
    const startPending = (h.power_op_action === 'start-host' || h.power_op_action === 'restart-host')
      && (h.power_op_result === 'accepted' || h.power_op_result === 'succeeded')
      && h.power_op_at !== null
      && now - h.power_op_at.getTime() < giveUpMs()
      && (h.last_heartbeat_at === null || h.last_heartbeat_at < h.power_op_at);

    /**
     * STOPPING — asked to stop, and still audible.
     *
     * The mirror of `startPending`, and it was found the same way: by pressing the button on the real
     * farm. A GCE stop takes about ninety seconds to silence the agent, and while those beats keep
     * arriving the host is reachable, so the card said RUNNING and offered Stop again on a machine
     * already on its way off. Once the beats stop, `DOWN` answers and this no longer applies.
     */
    const stopPending = h.power_op_action === 'stop-host'
      && (h.power_op_result === 'accepted' || h.power_op_result === 'succeeded')
      && h.power_op_at !== null
      && now - h.power_op_at.getTime() < stopGraceMs();

    /**
     * AN ENROLLED HOST IS CONNECTED OR AWAY, and none of the four states below describe it. Nobody
     * starts or stops a customer's laptop from this console, the provider has never heard of it,
     * and "we cannot tell whether it is running" is not a question anybody is asking about it.
     */
    const power: HostSnapshot['power'] = !fleet
      ? (reach === 'live' || reach === 'stale' ? 'running' : 'away')
      : startPending ? 'starting'
        : stopPending && (reach === 'live' || reach === 'stale') ? 'stopping'
          /**
           * THE PROVIDER IS STILL SHUTTING IT DOWN (#345). The agent goes quiet before the machine
           * is off, and `DOWN` below then read it as stopped while the provider still said
           * STOPPING, so the page announced "Nothing is powered on" over a machine still powering
           * off. Read from the same cached inventory as `providerStopped`.
           */
          : providerStopping.has(h.id) ? 'stopping'
          : h.state === 'DOWN' ? 'stopped'
        : reach === 'live' || reach === 'stale' ? 'running'
          // Beats win over the provider: a machine that is talking is running, whatever a cached
          // inventory says. Silence plus a provider that says STOPPED is a machine switched off.
          : providerStopped.has(h.id) ? 'stopped'
          : 'unknown';

    /**
     * Uptime is only meaningful while the host is ACTUALLY UP — ADR-0035's point, kept. A stopped
     * machine's `up_since` is the last time it came up, and subtracting it from now would report a
     * VM switched off since Tuesday as having run for four days.
     */
    const uptimeSeconds = power === 'running' && h.up_since
      ? Math.max(0, Math.round((now - h.up_since.getTime()) / 1000))
      : null;

    const statsAgeSeconds = h.stats_at ? Math.round((now - h.stats_at.getTime()) / 1000) : null;
    /**
     * The gauges age SEPARATELY from the heartbeat, and this is the trap migration 044 wrote itself
     * a paragraph about. A host can be beating perfectly while its stats collector has been wedged
     * for an hour; reusing the heartbeat's freshness here would paint an hour-old disk reading green
     * because a different subsystem is healthy.
     */
    const machineStatus: Freshness = h.stats_at === null ? 'unknown'
      : statsAgeSeconds! >= silenceMs() / 1000 ? 'unavailable'
        : statsAgeSeconds! <= (LIVE_MS / 1000) * 6 ? 'live'
          : 'stale';

    const diskFree = h.disk_free_bytes === null ? null : Number(h.disk_free_bytes);
    const diskTotal = h.disk_total_bytes === null ? null : Number(h.disk_total_bytes);
    const diskUsedPct = diskFree !== null && diskTotal !== null && diskTotal > 0
      ? pct(diskTotal - diskFree, diskTotal) : null;
    const load1 = h.load1 === null ? null : Number(h.load1);
    const loadPerCore = load1 !== null && h.cores ? Math.round((load1 / h.cores) * 100) / 100 : null;
    const memUsedPct = h.mem_available_mb !== null && h.mem_total_mb
      ? pct(h.mem_total_mb - h.mem_available_mb, h.mem_total_mb) : null;

    const poweredToday = h.powered_today_seconds === null ? null : Number(h.powered_today_seconds);
    const poweredMonth = h.powered_month_seconds === null ? null : Number(h.powered_month_seconds);
    const deviceSecondsToday = h.device_seconds_today === null
      ? null : Number(h.device_seconds_today);

    /**
     * UTILISATION — device-seconds sold, over device-seconds the farm paid for.
     *
     * The denominator is powered time MULTIPLIED BY the device count, because that is what was
     * bought: a four-device host powered for an hour offered four device-hours whether or not
     * anybody took them. Dividing by powered time alone would report a host with one busy device
     * out of four as fully utilised, which is exactly backwards for a page whose job is finding
     * machines that are on and idle.
     *
     * Null rather than zero when the host has not been on today. "Nothing ran because the machine
     * was off" is not underutilisation, and colouring it as such would put a permanent red number
     * next to the hosts that are costing nothing.
     */
    const capacitySeconds = fleet && poweredToday !== null && Number(h.device_count) > 0
      ? poweredToday * Number(h.device_count) : null;
    const utilisationPct = capacitySeconds && capacitySeconds > 0 && deviceSecondsToday !== null
      ? Math.min(100, Math.round((deviceSecondsToday / capacitySeconds) * 1000) / 10)
      : null;
    /**
     * WHY IT IS 0%, which is a different fact from the number and the one an operator acts on.
     *
     * `0% used` reads as an accusation, and on a farm where no suite ran today it is not one — the
     * machine did exactly what was asked of it, which was nothing. The figure was correct and the
     * page was silently conflating "nobody ran anything" with "somebody ran something and wasted
     * the host". Those have different fixes: one is "stop the machine", the other is "look at the
     * suite".
     */
    const utilisationBasis = !fleet
      // Not underuse: the farm bought none of this machine's time, so there is nothing to waste.
      ? 'it belongs to the org that enrolled it, so the farm pays for none of its time'
      : capacitySeconds === null || capacitySeconds === 0
      ? 'the machine was not powered on today'
      : deviceSecondsToday === 0
        ? 'no session ran on it today'
        : 'device-seconds used over device-seconds paid for';

    const alerts: Alert[] = [];
    /**
     * AN ENROLLED HOST RAISES NO ALARM FOR BEING AWAY OR FOR ITS OWN DISK (D73).
     *
     * A closed laptop produced a CRITICAL "No heartbeat for 3 hours" every time its owner went to
     * lunch, and its sleeping wake-ups produced the same alert eighty-five times a day. Its devices
     * do leave the pool while it is away — the reaper still does that, correctly — but nothing is
     * wrong and nobody here can fix it. Its load and its disk are its owner's business. What it
     * keeps are the two alerts further down that concern the product itself: a drain somebody
     * applied, and a tunnel that is down while the agent is up.
     */
    if (!fleet) {
      // Nothing from this chain. See above.
    } else if (power === 'stopping') {
      // Its devices are already out of the pool (058) and the bill stops when the machine is off.
      // Said here because the Overview is where an operator watches a stop they just asked for.
      alerts.push({
        severity: 'warning', code: 'host-stopping',
        message: 'Stopping. Its devices have left the pool; it stops costing the moment it is off.',
      });
    } else if (power === 'starting') {
      // Not the silence alert. The silence is expected — somebody just started it — and a CRITICAL
      // "no heartbeat for 9 hours" beside a spinner reads as the start having failed.
      alerts.push({
        severity: 'warning', code: 'host-starting',
        message: 'Starting. Its devices return to the pool when its agent reports in, a few minutes after boot.',
      });
    } else if (power === 'stopped') {
      // Switched off on purpose, here or at the provider. Not an alert: nothing is wrong, and it is
      // costing nothing. The Hosts card says "stopped" and carries Start.
    } else if (reach === 'unavailable') {
      alerts.push({
        severity: 'critical', code: 'host-silent',
        message: beatAge === null
          ? 'This host has never sent a heartbeat.'
          : `No heartbeat for ${silenceFor(beatAge)}. Its devices have left the pool.`,
      });
    } else if (reach === 'stale') {
      alerts.push({
        severity: 'warning', code: 'host-slow',
        message: `Last heartbeat ${beatAge}s ago. Expected every ${BEAT_MS / 1000}s.`,
        // Seconds, spelled out, because this alert only ever fires inside the silence window — the
        // one place where the difference between 12 and 53 seconds is the whole message.
      });
    }
    // A stopped machine's figures are old because it is off — expected, not a warning. A starting one's
    // are old for the same reason: they are from before it was switched off (#345).
    if (fleet && power !== 'stopped' && power !== 'stopping' && power !== 'starting' && (machineStatus === 'unavailable' || machineStatus === 'unknown')) {
      alerts.push({
        severity: 'warning', code: 'machine-stats-stale',
        message: machineStatus === 'unknown'
          ? 'This host has never reported disk, load or memory.'
          : `Disk, load and memory were last measured ${silenceFor(statsAgeSeconds ?? 0)} ago, `
            + 'so the figures below are not current.',
      });
    }
    // Gauges are only worth an alert while the reading is current — see `machineStatus`. A full disk
    // reported an hour ago may have been cleared fifty minutes ago.
    if (fleet && (machineStatus === 'live' || machineStatus === 'stale')) {
      if (diskUsedPct !== null && diskUsedPct >= DISK_CRIT_PCT) {
        alerts.push({ severity: 'critical', code: 'disk-full',
          message: `Disk is ${diskUsedPct}% full. Device resets fail before it reaches 100%.` });
      } else if (diskUsedPct !== null && diskUsedPct >= DISK_WARN_PCT) {
        alerts.push({ severity: 'warning', code: 'disk-high',
          message: `Disk is ${diskUsedPct}% full.` });
      }
      if (loadPerCore !== null && loadPerCore >= LOAD_CRIT_PER_CORE) {
        alerts.push({ severity: 'critical', code: 'load-high',
          message: `Load is ${loadPerCore} per core. Sessions on this host will be slow.` });
      } else if (loadPerCore !== null && loadPerCore >= LOAD_WARN_PER_CORE) {
        alerts.push({ severity: 'warning', code: 'load-elevated',
          message: `Load is ${loadPerCore} per core.` });
      }
      if (memUsedPct !== null && memUsedPct >= MEM_WARN_PCT) {
        alerts.push({ severity: 'warning', code: 'memory-high',
          message: `Memory is ${memUsedPct}% used.` });
      }
    }
    if (h.quarantine_source === 'operator') {
      alerts.push({ severity: 'warning', code: 'drained',
        message: fleet
          ? 'This host is drained: it is powered on and costing money, and the allocator will '
            + 'not put new sessions on it.'
          : 'This host is drained: the allocator will not put new sessions on its devices.' });
    }
    if (power === 'running' && !tunnelConnected && reach !== 'unavailable') {
      /**
       * THE FAILURE `mfarm_tunnel_hosts_connected` WAS ADDED FOR, finally on a screen. A host can
       * beat over plain HTTPS while its tunnel is down, so the fleet reads perfectly healthy on a
       * farm where every live view and every automation command fails.
       */
      alerts.push({ severity: 'warning', code: 'tunnel-down',
        message: 'The agent is beating but its tunnel is not connected. Live view and automation '
          + 'cannot reach this host.' });
    }

    return {
      id: h.id,
      hostname: h.hostname,
      kind,
      owner: h.org_id === null ? null : { orgId: h.org_id, name: h.org_name },
      region: h.region,
      state: h.state,
      power,
      reachability: reach,
      tunnelConnected,
      upSince: h.up_since ? h.up_since.toISOString() : null,
      uptimeSeconds,
      lastHeartbeatAt: h.last_heartbeat_at ? h.last_heartbeat_at.toISOString() : null,
      heartbeatAgeSeconds: beatAge,
      protocolVersion: h.protocol_version,
      specs: { cores: h.cores, memoryMb: h.memory_mb },
      machine: {
        at: h.stats_at ? h.stats_at.toISOString() : null,
        ageSeconds: statsAgeSeconds,
        status: machineStatus,
        diskUsedPct, diskFreeBytes: diskFree, diskTotalBytes: diskTotal,
        load1, loadPerCore,
        memUsedPct, memAvailableMb: h.mem_available_mb, memTotalMb: h.mem_total_mb,
      },
      devices: {
        total: Number(h.device_count ?? 0),
        ready: Number(h.ready_count ?? 0),
        allocated: Number(h.allocated_count ?? 0),
        quarantined: Number(h.quarantined_count ?? 0),
        offline: Number(h.offline_count ?? 0),
      },
      sessions: { active: Number(h.active_sessions ?? 0) },
      maintenance: {
        drained: h.quarantine_source === 'operator',
        since: h.quarantined_at ? h.quarantined_at.toISOString() : null,
        reason: h.quarantine_reason,
        source: h.quarantine_source,
      },
      autoStop: autoStops.get(h.id) ?? null,
      cost: {
        perHour: hourly,
        sinceUp: money(uptimeSeconds, hourly),
        today: money(poweredToday, hourly),
        monthToDate: money(poweredMonth, hourly),
      },
      utilisationPct,
      utilisationBasis,
      alerts,
    };
  });
}

/* ------------------------------------------------------------------------------ retired hosts */

/** A machine somebody took out of the fleet (056), as the page lists it. */
export interface RetiredHost {
  id: string;
  hostname: string;
  kind: HostKind;
  owner: { orgId: string; name: string | null } | null;
  retiredAt: string;
  /** Who retired it. Null when that account has since been deleted. */
  retiredBy: string | null;
  reason: string | null;
  lastHeartbeatAt: string | null;
  /** Devices that went with it. They stay quarantined, for the record, and are counted nowhere. */
  devices: number;
}

/**
 * Every retired host, newest first.
 *
 * WHY THIS EXISTS. Retiring removed a machine from every answer the product gives about what the
 * fleet is — which is the point — and from every place a person could see that it had been retired.
 * The only trace was a line in the operations log. So a host retired by mistake could not be found,
 * let alone brought back, without running its agent again; and nobody could answer "what happened to
 * that laptop" without knowing to filter a log by an action name.
 *
 * FIFTY, newest first. This is a list a person scans, and a farm that has retired more than fifty
 * machines has the operations log for the rest.
 */
export async function retiredHosts(): Promise<RetiredHost[]> {
  const rows = await withSystem(async (c) => (await c.query<{
    id: string; hostname: string; org_id: string | null; org_name: string | null;
    retired_at: Date; retired_reason: string | null; retired_by: string | null;
    last_heartbeat_at: Date | null; devices: string;
  }>(
    `SELECT h.id, h.hostname, h.org_id, o.name AS org_name, h.retired_at, h.retired_reason,
            u.email AS retired_by, h.last_heartbeat_at,
            (SELECT count(*) FROM devices d WHERE d.host_id = h.id) AS devices
       FROM hosts h
       LEFT JOIN orgs o ON o.id = h.org_id
       LEFT JOIN users u ON u.id = h.retired_by
      WHERE h.retired_at IS NOT NULL
      ORDER BY h.retired_at DESC
      LIMIT 50`)).rows);
  return rows.map((h) => ({
    id: h.id,
    hostname: h.hostname,
    kind: hostKind(h.org_id),
    owner: h.org_id === null ? null : { orgId: h.org_id, name: h.org_name },
    retiredAt: h.retired_at.toISOString(),
    retiredBy: h.retired_by,
    reason: h.retired_reason,
    lastHeartbeatAt: h.last_heartbeat_at ? h.last_heartbeat_at.toISOString() : null,
    devices: Number(h.devices ?? 0),
  }));
}

/* ------------------------------------------------------------------------------ the fleet */

export interface FleetSnapshot {
  /** The farm's own capacity: devices on current fleet hosts. See `fleetSnapshot`. */
  devices: {
    total: number; ready: number; allocated: number; quarantined: number;
    offline: number; preparing: number; cleaning: number;
  };
  /** Devices on hosts orgs enrolled themselves. Theirs alone, so never counted as capacity. */
  enrolledDevices: { total: number; ready: number; allocated: number };
  sessions: { active: number; queued: number; oldestQueuedSeconds: number | null };
  /** Allocated devices over devices that could be allocated. The farm's instantaneous load. */
  loadPct: number | null;
}

export async function fleetSnapshot(): Promise<FleetSnapshot> {
  return withSystem(async (c) => {
    /**
     * THE FARM'S DEVICES ARE THE ONES ON ITS OWN, CURRENT HOSTS — two predicates this query lacked.
     *
     * It counted every row in `devices`. So two phones on a sleeping laptop were "offline devices"
     * in the farm's capacity, and with the lab switched off they were the reason "Device farm" read
     * DOWN rather than off (D73). And a RETIRED host's devices, which `retireHost` quarantines and
     * leaves in place for the record, were counted as quarantined for ever: the host list filtered
     * on `retired_at` (056) and this did not, so retiring a machine removed its card and kept its
     * amber light — the exact state 056 was written to end.
     */
    const d = await c.query<{ state: string; enrolled: boolean; n: string }>(
      `SELECT d.state::text AS state, (h.org_id IS NOT NULL) AS enrolled, count(*)::text AS n
         FROM devices d JOIN hosts h ON h.id = d.host_id
        WHERE h.retired_at IS NULL
          -- ...and a third: a device somebody forgot is gone, and is not capacity (069).
          AND ${inFleet('d')}
        GROUP BY 1, 2`);
    const s = await c.query<{ state: string; n: string }>(
      `SELECT state::text AS state, count(*)::text AS n FROM sessions GROUP BY 1`);
    const q = await c.query<{ oldest: string | null }>(
      `SELECT EXTRACT(EPOCH FROM (now() - min(created_at)))::text AS oldest
         FROM sessions WHERE state = 'QUEUED'`);

    const byState = new Map(d.rows.filter((r) => !r.enrolled).map((r) => [r.state, Number(r.n)]));
    const at = (k: string) => byState.get(k) ?? 0;
    const theirs = new Map(d.rows.filter((r) => r.enrolled).map((r) => [r.state, Number(r.n)]));
    const theirsAt = (k: string) => theirs.get(k) ?? 0;
    const total = [...byState.values()].reduce((a, b) => a + b, 0);
    const allocated = at('RESERVED') + at('SESSION_ACTIVE');
    const ready = at('READY');
    // The denominator is capacity that COULD serve somebody: ready plus already-allocated. A
    // quarantined device is not idle capacity being wasted, it is capacity that is gone, and
    // including it would make a farm with one broken device look permanently underloaded.
    const usable = ready + allocated;

    const sess = new Map(s.rows.map((r) => [r.state, Number(r.n)]));
    return {
      devices: {
        total, ready, allocated,
        quarantined: at('QUARANTINED'),
        offline: at('OFFLINE'),
        preparing: at('PREPARING'),
        cleaning: at('CLEANING'),
      },
      enrolledDevices: {
        total: [...theirs.values()].reduce((a, b) => a + b, 0),
        ready: theirsAt('READY'),
        allocated: theirsAt('RESERVED') + theirsAt('SESSION_ACTIVE'),
      },
      sessions: {
        active: (sess.get('ACTIVE') ?? 0) + (sess.get('ALLOCATING') ?? 0),
        queued: sess.get('QUEUED') ?? 0,
        oldestQueuedSeconds: q.rows[0]?.oldest === null || q.rows[0]?.oldest === undefined
          ? null : Math.round(Number(q.rows[0].oldest)),
      },
      loadPct: usable > 0 ? Math.round((allocated / usable) * 1000) / 10 : null,
    };
  });
}

/* ------------------------------------------------------------------------------ cost */

export interface CostSnapshot {
  /**
   * The DEFAULT rate, and the currency. A host can have its own (`rates.ts`), so this is not what
   * every figure below was multiplied by — `hosts[].cost.perHour` is.
   */
  rate: { hourly: number; currency: string } | null;
  /** What the farm is burning per hour RIGHT NOW, across everything powered on. */
  runningPerHour: number | null;
  today: number | null;
  monthToDate: number | null;
  /**
   * The month's projection, and the assumption it rests on, stated. An estimate that does not say
   * what it assumes is a number people quote back at you.
   */
  estimatedMonth: { value: number | null; basis: string };
  /** The same month, projected from the trailing fortnight rather than from the current state. */
  estimatedMonthAtRecentRate: { value: number | null; basis: string };
  /** Cost per day over the trailing fortnight, oldest first, for the trend. */
  trend: Array<{ date: string; cost: number | null; poweredHours: number }>;
  /** Hosts that were on and barely used. The page's one cost-saving recommendation. */
  idle: Array<{
    hostId: string; hostname: string; poweredHours: number;
    utilisationPct: number | null; wastedCost: number | null;
  }>;
}

/** A host under this much utilisation over the trailing day is worth a look. */
const IDLE_UTILISATION_PCT = 5;
/** ...but only if it was on long enough for the number to mean anything. */
const IDLE_MIN_HOURS = 2;

export async function costSnapshot(allHosts: HostSnapshot[]): Promise<CostSnapshot> {
  const cfg = loadConfig();
  /**
   * ONLY THE FARM'S OWN MACHINES COST THE FARM ANYTHING (D73). Filtered here as well as by the
   * caller, so that no future caller can put a customer's laptop on the bill by passing the wrong
   * list.
   */
  const hosts = allHosts.filter((h) => h.kind === 'fleet');
  const rate = cfg.hostHourlyCost === null
    ? null : { hourly: cfg.hostHourlyCost, currency: cfg.costCurrency };

  const { trend, totals } = await withSystem(async (c) => {
    /**
     * POWERED HOURS PER DAY over the trailing fortnight, PER HOST.
     *
     * `generate_series` on the LEFT so a day on which nothing was powered appears as a zero instead
     * of vanishing. A trend line that silently skips its cheapest days is a trend line that slopes
     * the wrong way.
     *
     * AND THE SUM IS FILTERED TO REAL INTERVALS, because GREATEST and LEAST IGNORE NULLS (#343). The
     * LEFT JOIN gives an idle day one row of NULLs, and `LEAST(now(), day + 1 day) - GREATEST(NULL,
     * day)` is the whole day. Unfiltered, a week the farm was off read 24 powered hours a day at no
     * cost, because the NULL hostname has no rate.
     *
     * Per host because each host is priced at its own rate, and fleet hosts only because the ledger
     * records every machine that beats — it is a record of powered TIME, and an enrolled laptop's
     * time is not the farm's money. Retired fleet hosts stay in: what a machine cost last week is
     * still what it cost.
     */
    const t = await c.query<{ day: Date; hostname: string | null; seconds: string }>(
      `WITH days AS (
         SELECT generate_series(date_trunc('day', now()) - interval '13 days',
                                date_trunc('day', now()), interval '1 day') AS day
       )
       SELECT d.day, i.hostname,
              COALESCE(SUM(EXTRACT(EPOCH FROM (
                LEAST(COALESCE(i.ended_at, now()), d.day + interval '1 day')
                - GREATEST(i.started_at, d.day)
              ))) FILTER (WHERE i.started_at IS NOT NULL), 0)::text AS seconds
         FROM days d
         LEFT JOIN (
           SELECT p.started_at, p.ended_at, h.hostname
             FROM host_power_intervals p JOIN hosts h ON h.id = p.host_id
            WHERE h.org_id IS NULL
         ) i ON i.started_at < d.day + interval '1 day'
            AND COALESCE(i.ended_at, now()) > d.day
        GROUP BY d.day, i.hostname ORDER BY d.day`);

    const tot = await c.query<{ hostname: string; today: string; month: string }>(
      `SELECT h.hostname,
         COALESCE(SUM(EXTRACT(EPOCH FROM (
           LEAST(COALESCE(i.ended_at, now()), now()) - GREATEST(i.started_at, date_trunc('day', now()))
         ))) FILTER (WHERE COALESCE(i.ended_at, now()) > date_trunc('day', now())), 0)::text AS today,
         COALESCE(SUM(EXTRACT(EPOCH FROM (
           LEAST(COALESCE(i.ended_at, now()), now()) - GREATEST(i.started_at, date_trunc('month', now()))
         ))), 0)::text AS month
       FROM host_power_intervals i JOIN hosts h ON h.id = i.host_id
      WHERE h.org_id IS NULL
        AND COALESCE(i.ended_at, now()) > date_trunc('month', now())
      GROUP BY h.hostname`);

    return { trend: t.rows, totals: tot.rows };
  });

  /** What a fleet host's hour costs, by the name it registered under. */
  const rateOf = (hostname: string): number | null => hostHourlyRate({ hostname, orgId: null });

  /**
   * Seconds on several hosts, as money. NULL WHEN NONE OF THEM IS PRICED, never zero — an unpriced
   * farm shows hours and no currency (`config.ts`). A host with no rate adds its time and no money.
   */
  const priced = (parts: Array<{ hostname: string | null; seconds: number }>): number | null => {
    let sum = 0;
    let any = false;
    for (const part of parts) {
      const r = part.hostname === null ? null : rateOf(part.hostname);
      if (r === null) continue;
      any = true;
      sum += (part.seconds / 3600) * r;
    }
    return any ? Number(sum.toFixed(2)) : (rate === null ? null : 0);
  };

  const running = hosts.filter((h) => h.power === 'running');
  const runningRates = running.map((h) => h.cost.perHour).filter((r): r is number => r !== null);
  const anyRate = rate !== null || hosts.some((h) => h.cost.perHour !== null);
  const runningPerHour = !anyRate ? null
    : Number(runningRates.reduce((a, b) => a + b, 0).toFixed(2));

  const today = priced(totals.map((r) => ({ hostname: r.hostname, seconds: Number(r.today) })));
  const monthToDate = priced(totals.map((r) => ({ hostname: r.hostname, seconds: Number(r.month) })));

  // The trend, folded back to one row a day.
  const days = new Map<string, { seconds: number; parts: Array<{ hostname: string | null; seconds: number }> }>();
  for (const r of trend) {
    const key = r.day.toISOString().slice(0, 10);
    const day = days.get(key) ?? { seconds: 0, parts: [] };
    day.seconds += Number(r.seconds);
    day.parts.push({ hostname: r.hostname, seconds: Number(r.seconds) });
    days.set(key, day);
  }
  const trendOut = [...days.entries()].map(([date, day]) => ({
    date,
    poweredHours: Math.round((day.seconds / 3600) * 10) / 10,
    cost: priced(day.parts),
  }));

  /**
   * THE PROJECTION, and it is deliberately the conservative one: what the month costs if the farm
   * carries on exactly as it is. The alternative — extrapolating the month-to-date average across
   * the remaining days — reads lower on the day somebody leaves a host on overnight, which is the
   * one day the number needs to be alarming.
   */
  const now = new Date();
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const hoursLeft = (daysInMonth - now.getDate()) * 24 + (24 - now.getHours());

  return {
    rate,
    runningPerHour,
    today,
    monthToDate,
    estimatedMonth: {
      value: monthToDate === null || runningPerHour === null ? null
        : Number((monthToDate + hoursLeft * runningPerHour).toFixed(2)),
      basis: running.length === 0
        ? 'Nothing is powered on, so this is the month to date and nothing further.'
        : `Assumes the ${running.length} host${running.length === 1 ? '' : 's'} that ${running.length === 1 ? 'is' : 'are'} `
          + 'powered on now stay on for the rest of the month.',
    },
    /**
     * THE SECOND PROJECTION, and the page needs both.
     *
     * The one above assumes the current state persists, which is deliberately the alarming reading —
     * it is what makes leaving a host on overnight look like what it costs. But on a farm that is
     * switched off most of the time it is ALWAYS wrong in the same direction, and a figure that is
     * always wrong in the same direction is one people learn to discount.
     *
     * This is the other half: what the month costs if the next three weeks look like the last two.
     * Neither is the truth; between them they bracket it, and an operator can see which they are
     * being asked to worry about.
     */
    estimatedMonthAtRecentRate: (() => {
      if (monthToDate === null) return { value: null, basis: 'No rate is configured.' };
      const n = trendOut.length || 1;
      const recentCost = trendOut.reduce((sum, r) => sum + (r.cost ?? 0), 0);
      const recentHours = trendOut.reduce((sum, r) => sum + r.poweredHours, 0);
      const daysLeft = daysInMonth - now.getDate();
      return {
        value: Number((monthToDate + (recentCost / n) * daysLeft).toFixed(2)),
        basis: `Assumes the rest of the month looks like the last ${n} days, which averaged `
          + `${Math.round((recentHours / n) * 10) / 10} powered hours a day.`,
      };
    })(),
    trend: trendOut,
    idle: hosts
      .filter((h) => {
        const poweredHours = h.cost.today !== null && h.cost.perHour
          ? h.cost.today / h.cost.perHour
          : null;
        return poweredHours !== null && poweredHours >= IDLE_MIN_HOURS
          && h.utilisationPct !== null && h.utilisationPct < IDLE_UTILISATION_PCT;
      })
      .map((h) => {
        const perHour = h.cost.perHour;
        const poweredHours = perHour ? (h.cost.today ?? 0) / perHour : 0;
        return {
          hostId: h.id,
          hostname: h.hostname,
          poweredHours: Math.round(poweredHours * 10) / 10,
          utilisationPct: h.utilisationPct,
          // What was spent on the part of the day nothing was using. Not a promise of a saving —
          // a device has to be ready before somebody can ask for it — but it is the number that
          // makes "stop it when you are done" concrete.
          wastedCost: perHour === null ? null
            : Number((poweredHours * perHour * (1 - (h.utilisationPct ?? 0) / 100)).toFixed(2)),
        };
      }),
  };
}

/* ------------------------------------------------------------------------------ health */

/**
 * The six lights, and the sentence under each.
 *
 * WHY EVERY COMPONENT CARRIES A DETAIL EVEN WHEN GREEN. An operations page whose healthy state is
 * a word with nothing behind it teaches its reader that the word is decoration, and then the word
 * does not work on the day it turns amber. Each line below says what was measured and when.
 */
/**
 * A few names, and then a count.
 *
 * A COMPONENT DETAIL IS A SENTENCE, NOT A LIST. The first version of this joined every matching
 * hostname, which reads fine with two hosts and turned the Hosts panel into a four-hundred-line
 * wall of identifiers the first time it met a database with a lot of them in it. The panel's job is
 * to say what is wrong in one glance; WHICH hosts is the Hosts section, one click away.
 */
function someOf(names: string[], limit = 3): string {
  if (names.length <= limit) return names.join(', ');
  return `${names.slice(0, limit).join(', ')} and ${names.length - limit} more`;
}

export async function healthComponents(
  allHosts: HostSnapshot[],
  fleet: FleetSnapshot,
  dbLatencyMs: number | null,
): Promise<HealthComponent[]> {
  const cfg = loadConfig();
  const out: HealthComponent[] = [];
  /**
   * THE FARM'S HEALTH IS ABOUT THE FARM'S MACHINES (D73). An enrolled laptop that is asleep is not
   * a host that is down, and one that is awake does not make a switched-off farm "on". Filtered
   * here rather than trusted to the caller: every light below reads this list.
   */
  const hosts = allHosts.filter((h) => h.kind === 'fleet');

  /* -------- hosts */
  const running = hosts.filter((h) => h.power === 'running');
  const off = hosts.filter((h) => h.power === 'stopped');
  /**
   * ON ITS WAY OFF (#345). A host that is stopping has already given its devices up and is about to
   * stop beating, on purpose. Counted with the switched-off ones for "is the farm put away", and
   * never as a silence: it went quiet because somebody stopped it.
   */
  const going = hosts.filter((h) => h.power === 'stopping');
  /**
   * ON ITS WAY ON (#345). Started on purpose and booting: silent because its agent has not started
   * yet, not because anything failed. The per-host alert already said so ("Not the silence alert");
   * the components below did not, and turned the page red for every deliberate start.
   */
  const coming = hosts.filter((h) => h.power === 'starting');
  const quiet = (h: HostSnapshot) => h.power === 'stopped' || h.power === 'stopping' || h.power === 'starting';
  // Silent and NOT switched off, stopping or starting: the only silence worth a red light.
  const silent = hosts.filter((h) => h.reachability === 'unavailable' && !quiet(h));
  const drained = hosts.filter((h) => h.maintenance.drained);
  const allOff = hosts.length > 0 && off.length + going.length === hosts.length;
  // Powered on and not on its way off or on: the machines whose devices should be serving.
  const serving = hosts.filter((h) => !quiet(h));
  // Nothing is serving yet, and something is on its way: the farm is starting.
  const allComing = coming.length > 0 && serving.length === 0;
  const startingNames = someOf(coming.map((h) => h.hostname));
  out.push({
    id: 'hosts', label: 'Hosts',
    status: hosts.length === 0 ? 'unknown'
      : allOff ? 'off'
        : silent.length && silent.length === serving.length ? 'down'
          : silent.length > 0 ? 'degraded'
            // Drained is a choice, not a fault: amber "degraded" said otherwise (#345).
            : drained.length > 0 ? 'maintenance'
              : allComing ? 'starting' : 'healthy',
    detail: hosts.length === 0
      ? 'No host has ever registered with this control plane.'
      : [
          `${running.length} of ${hosts.length} powered on`,
          coming.length ? `${startingNames} starting` : null,
          going.length ? `${someOf(going.map((h) => h.hostname))} being powered off` : null,
          off.length ? `${someOf(off.map((h) => h.hostname))} switched off, costing nothing` : null,
          silent.length ? `${someOf(silent.map((h) => h.hostname))} not answering` : null,
          drained.length ? `${someOf(drained.map((h) => h.hostname))} drained for maintenance` : null,
        ].filter(Boolean).join(' · '),
  });

  /* -------- the agents, which are NOT the hosts */
  const beating = hosts.filter((h) => h.reachability === 'live');
  const tunnelless = running.filter((h) => !h.tunnelConnected);
  out.push({
    id: 'agents', label: 'Worker agents',
    status: allOff ? 'off' : running.length === 0 ? (allComing ? 'starting' : 'unknown')
      : beating.length === 0 ? 'down'
        : tunnelless.length > 0 || beating.length < running.length ? 'degraded' : 'healthy',
    detail: running.length === 0
      ? (allComing
        ? `${startingNames} ${coming.length === 1 ? 'is' : 'are'} starting. An agent reports in a few minutes after its machine boots.`
        : 'Nothing is powered on, so no agent is expected to be reporting.')
      : tunnelless.length
        // Named separately from the beat because they fail independently, and this combination is
        // the one that reads healthiest while being broken — see `mfarm_tunnel_hosts_connected`.
        ? `${beating.length} of ${running.length} beating; ${tunnelless.length} with no tunnel, `
          + 'so live view and automation cannot reach them'
        : `${beating.length} of ${running.length} beating within the last 30 seconds`,
  });

  /* -------- the database */
  out.push({
    id: 'database', label: 'Database',
    status: dbLatencyMs === null ? 'down' : dbLatencyMs > 1000 ? 'degraded' : 'healthy',
    detail: dbLatencyMs === null
      ? 'The control plane could not complete a query. Everything on this page is stale.'
      : `Answering in ${Math.round(dbLatencyMs)}ms.`,
  });

  /* -------- the device farm */
  const usable = fleet.devices.ready + fleet.devices.allocated;
  // Every host that is on has been drained by an operator: nothing to allocate, on purpose (#345).
  const allDrained = serving.length > 0 && serving.every((h) => h.maintenance.drained);
  out.push({
    id: 'devices', label: 'Device farm',
    status: fleet.devices.total === 0 ? 'unknown'
      // Every device is out because every host is off: that is the farm put away, not broken.
      : usable === 0 && allOff ? 'off'
        : usable === 0 && allDrained ? 'maintenance'
        // Every device is out because the only hosts with any are still booting (#345).
        : usable === 0 && allComing ? 'starting'
        : usable === 0 ? 'down'
        : fleet.devices.quarantined > 0 || fleet.sessions.queued > 0 ? 'degraded' : 'healthy',
    detail: fleet.devices.total === 0
      ? 'No devices are registered.'
      : usable === 0 && allOff
        ? `${fleet.devices.total} devices, all on switched-off hosts. They return when a host is started.`
      : usable === 0 && allDrained
        ? `${fleet.devices.total} devices, all on ${serving.length === 1 ? 'a host' : 'hosts'} drained for `
          + `maintenance (${someOf(serving.map((h) => h.hostname))}). They return when ${serving.length === 1 ? 'it is' : 'they are'} resumed.`
      : usable === 0 && allComing
        ? `${fleet.devices.total} devices, waiting for ${startingNames} to finish starting. They return `
          + `when ${coming.length === 1 ? 'its agent reports' : 'their agents report'} in, a few minutes after boot.`
      : [
          `${fleet.devices.ready} ready, ${fleet.devices.allocated} in use of ${fleet.devices.total}`,
          fleet.devices.quarantined ? `${fleet.devices.quarantined} quarantined` : null,
          fleet.sessions.queued
            ? `${fleet.sessions.queued} waiting${fleet.sessions.oldestQueuedSeconds
                ? ` (longest ${Math.round(fleet.sessions.oldestQueuedSeconds / 60)}m)` : ''}`
            : null,
        ].filter(Boolean).join(' · '),
  });

  /* -------- the network between here and the hosts */
  out.push({
    id: 'network', label: 'Network',
    status: allOff ? 'off' : running.length === 0 ? (allComing ? 'starting' : 'unknown')
      : tunnelless.length === running.length ? 'down'
        : tunnelless.length > 0 ? 'degraded' : 'healthy',
    detail: running.length === 0
      ? (allComing
        ? `${startingNames} ${coming.length === 1 ? 'is' : 'are'} starting. A tunnel connects when its agent does.`
        : 'No host is powered on, so there is nothing to be connected to.')
      : `${running.length - tunnelless.length} of ${running.length} agent tunnels connected.`,
  });

  /* -------- storage, on BOTH sides */
  const backups = await backupState();
  const vol = await volumeState(cfg.artifactDir);
  const worstHostDisk = hosts
    .filter((h) => h.machine.status === 'live' && h.machine.diskUsedPct !== null)
    .reduce<{ pct: number; name: string } | null>(
      (w, h) => (!w || h.machine.diskUsedPct! > w.pct
        ? { pct: h.machine.diskUsedPct!, name: h.hostname } : w), null);
  const cpDiskPct = vol.freeBytes !== null && vol.totalBytes !== null && vol.totalBytes > 0
    ? pct(vol.totalBytes - vol.freeBytes, vol.totalBytes) : null;
  /**
   * `-1` IS NOT AN AGE, it is "we cannot see the backups" — `infra/storage.ts` preserves that
   * convention from the metrics it shares, and collapsing it into a large number here would turn a
   * missing mount into a reassuring "backups are old" and hide it behind the same amber light.
   */
  const backupsUnseen = backups.ageSeconds < 0;
  const backupsOld = !backupsUnseen && backups.ageSeconds > 24 * 3600;
  out.push({
    id: 'storage', label: 'Storage',
    status: (cpDiskPct !== null && cpDiskPct >= DISK_CRIT_PCT)
      || (worstHostDisk && worstHostDisk.pct >= DISK_CRIT_PCT) ? 'down'
      : backupsUnseen ? 'unknown'
        : (cpDiskPct !== null && cpDiskPct >= DISK_WARN_PCT)
          || (worstHostDisk && worstHostDisk.pct >= DISK_WARN_PCT) || backupsOld ? 'degraded'
          : 'healthy',
    detail: [
      cpDiskPct === null ? 'control plane disk unmeasurable' : `control plane disk ${cpDiskPct}% used`,
      worstHostDisk ? `${worstHostDisk.name} ${worstHostDisk.pct}% used` : null,
      backupsUnseen
        ? 'backups cannot be read'
        : `newest backup ${Math.round(backups.ageSeconds / 3600)}h old`,
      backups.offsiteAgeSeconds < 0 ? 'none confirmed off-box' : null,
    ].filter(Boolean).join(' · '),
  });

  return out;
}

/** The single word at the top. The worst component wins; `unknown` never masquerades as healthy. */
export function overallHealth(components: HealthComponent[]): ComponentStatus {
  if (components.some((c) => c.status === 'down')) return 'down';
  if (components.some((c) => c.status === 'degraded')) return 'degraded';
  // Drained on purpose, and nothing actually wrong (#345).
  if (components.some((c) => c.status === 'maintenance')) return 'maintenance';
  // On its way up, and nothing actually wrong (#345). A component says `starting` only while no host
  // is serving yet, so this cannot paint a working farm as booting; down and degraded still outrank it.
  if (components.some((c) => c.status === 'starting')) return 'starting';
  // Put away: the hosts are off on purpose and everything that IS on is fine.
  if (components.some((c) => c.status === 'off')
    && components.every((c) => c.status === 'off' || c.status === 'healthy')) return 'off';
  // Every light unknown means the page has measured nothing, which is not a healthy farm — it is a
  // farm nobody can see. Reported as such rather than rounded up.
  if (components.every((c) => c.status === 'unknown')) return 'unknown';
  return components.some((c) => c.status === 'unknown') ? 'degraded' : 'healthy';
}

/** How long the database took to answer one trivial query, or null if it did not. */
export async function probeDatabase(): Promise<number | null> {
  const started = Date.now();
  try {
    await withSystem((c) => c.query('SELECT 1'));
    return Date.now() - started;
  } catch {
    return null;
  }
}
