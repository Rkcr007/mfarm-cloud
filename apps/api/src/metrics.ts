/**
 * Prometheus metrics: a tiny registry, and the fleet collectors that fill it at scrape time.
 *
 * WHY THERE IS NO CLIENT LIBRARY HERE. `prom-client` would be one more dependency on a control
 * plane whose entire runtime is fastify + pg, and it would buy default process metrics we do not
 * alert on. What we actually need is a text encoder and three SQL queries. The exposition format is
 * a stable, documented text protocol; implementing it is smaller than the code that would configure
 * a library to do the same thing.
 *
 * WHY THE OWNER POOL. Every gauge below is fleet-wide: devices across all orgs, sessions across all
 * orgs, hosts. `appPool` cannot produce them — `mfarm_app` is bound by RLS and with no `app.org_id`
 * set every policy matches zero rows, so the collectors would report a perfectly healthy fleet of
 * nothing. They must run on `systemPool`.
 *
 * WHICH IS EXACTLY WHY /metrics IS NOT ON THE TENANT LISTENER. This data crosses every tenant
 * boundary the rest of the codebase spends its effort defending. It is served from a second listener
 * bound to loopback (see `metrics-server.ts`), never from the port that carries the WebDriver hub.
 */
import { appPool, systemPool, withSystem } from './db.ts';
import { backupState } from './infra/storage.ts';
import { inFleet } from './forgotten.ts';

// ---------------------------------------------------------------- registry primitives

export type LabelValues = Record<string, string>;

/**
 * A cap on distinct label combinations per metric family.
 *
 * Not paranoia: a label whose value is caller-controlled — a raw URL instead of a route pattern, a
 * device id, an error message — turns a Map into an unbounded memory leak that only shows up weeks
 * later as an OOM in a process that is otherwise idle. Every label used here is bounded by design;
 * this exists so that a future one that is NOT bounded fails as a visible dropped-series counter
 * rather than as a restart loop nobody can explain.
 */
const MAX_SERIES_PER_METRIC = 2_000;

const NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;

/** Backslash, newline and double quote, in that order — escaping the quote first would then have
 *  its own backslash escaped by the next pass, producing `\\"` for what should be `\"`. */
function escapeLabelValue(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

/** `# HELP` is a single line: a newline in the text truncates the family and silently breaks the
 *  parser's view of everything after it. */
function escapeHelp(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/\n/g, ' ');
}

function renderLabels(labelNames: readonly string[], values: readonly string[]): string {
  if (labelNames.length === 0) return '';
  const parts: string[] = [];
  for (let i = 0; i < labelNames.length; i++) {
    parts.push(`${labelNames[i]}="${escapeLabelValue(values[i] ?? '')}"`);
  }
  return `{${parts.join(',')}}`;
}

/** A float rendered the way the exposition format wants it. `Infinity` is `+Inf`, and `1e21`
 *  stringifies as `1e+21` which the parser accepts; `NaN` is legal too and means "no value". */
function renderValue(v: number): string {
  if (Number.isNaN(v)) return 'NaN';
  if (v === Infinity) return '+Inf';
  if (v === -Infinity) return '-Inf';
  return String(v);
}

abstract class Metric {
  readonly name: string;
  readonly help: string;
  readonly labelNames: readonly string[];
  /** Keyed by the label values joined with a NUL — a separator no label value can contain, so
   *  `{a="x",b="y"}` and `{a="xy",b=""}` cannot collide. */
  protected readonly series = new Map<string, { values: string[]; state: SeriesState }>();
  protected dropped = 0;

  constructor(name: string, help: string, labelNames: readonly string[] = []) {
    if (!NAME_RE.test(name)) throw new Error(`"${name}" is not a valid Prometheus metric name.`);
    for (const l of labelNames) {
      if (!NAME_RE.test(l)) throw new Error(`"${l}" is not a valid Prometheus label name.`);
    }
    this.name = name;
    this.help = help;
    this.labelNames = labelNames;
  }

  abstract readonly type: 'counter' | 'gauge' | 'histogram';
  protected abstract newState(): SeriesState;
  protected abstract renderSeries(values: readonly string[], state: SeriesState): string[];

  /** Missing labels are the empty string rather than an error: a metric with a label the caller
   *  forgot is still worth having, and throwing from an instrumentation call site would let a
   *  counter take down the request it was counting. */
  protected slot(labels: LabelValues): SeriesState | null {
    const values = this.labelNames.map((n) => labels[n] ?? '');
    const key = values.join('\0');
    let entry = this.series.get(key);
    if (!entry) {
      if (this.series.size >= MAX_SERIES_PER_METRIC) {
        this.dropped++;
        return null;
      }
      entry = { values, state: this.newState() };
      this.series.set(key, entry);
    }
    return entry.state;
  }

  droppedSeries(): number {
    return this.dropped;
  }

  /** Gauges sampled from the database call this before re-setting: a device state that no longer
   *  exists must stop being reported, not linger at its last value forever. */
  reset(): void {
    this.series.clear();
  }

  render(): string {
    // An unlabelled metric that has never been touched still gets its zero.
    //
    // Without this, `mfarm_reaper_failures_total` and `mfarm_scrape_errors_total` are ABSENT until
    // the first failure — and an absent series is not a zero. `increase(...) > 0` cannot fire on
    // one, `absent()` alerts on it as if the whole target were gone, and a dashboard panel reads
    // "No data" for a farm that is working perfectly. The zero has to be published.
    //
    // Done lazily rather than in the constructor because `newState()` is implemented by the
    // subclass and would run before the subclass's own fields exist — Histogram's buckets are
    // assigned after `super()` returns.
    if (this.labelNames.length === 0 && this.series.size === 0) {
      this.series.set('', { values: [], state: this.newState() });
    }
    const lines = [`# HELP ${this.name} ${escapeHelp(this.help)}`, `# TYPE ${this.name} ${this.type}`];
    for (const { values, state } of this.series.values()) {
      lines.push(...this.renderSeries(values, state));
    }
    return lines.join('\n');
  }
}

type SeriesState = { v: number } | { buckets: number[]; sum: number; count: number };

export class Counter extends Metric {
  readonly type = 'counter' as const;
  protected newState(): SeriesState {
    return { v: 0 };
  }
  inc(labels: LabelValues = {}, n = 1): void {
    const s = this.slot(labels);
    if (s && 'v' in s) s.v += n;
  }
  protected renderSeries(values: readonly string[], state: SeriesState): string[] {
    if (!('v' in state)) return [];
    return [`${this.name}${renderLabels(this.labelNames, values)} ${renderValue(state.v)}`];
  }
}

export class Gauge extends Metric {
  readonly type = 'gauge' as const;
  protected newState(): SeriesState {
    return { v: 0 };
  }
  set(labels: LabelValues, v: number): void {
    const s = this.slot(labels);
    if (s && 'v' in s) s.v = v;
  }
  protected renderSeries(values: readonly string[], state: SeriesState): string[] {
    if (!('v' in state)) return [];
    return [`${this.name}${renderLabels(this.labelNames, values)} ${renderValue(state.v)}`];
  }
}

/** Seconds. Spread wide on purpose: the interesting half of an API latency distribution is under
 *  100ms and the interesting half of a reaper sweep is over a second. */
export const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const;

export class Histogram extends Metric {
  readonly type = 'histogram' as const;
  private readonly buckets: readonly number[];

  constructor(name: string, help: string, labelNames: readonly string[] = [], buckets: readonly number[] = DEFAULT_BUCKETS) {
    super(name, help, labelNames);
    this.buckets = [...buckets].sort((a, b) => a - b);
    if (labelNames.includes('le')) {
      throw new Error(`Histogram "${name}" cannot take a label called "le" — it is the bucket boundary.`);
    }
  }

  protected newState(): SeriesState {
    return { buckets: new Array(this.buckets.length).fill(0), sum: 0, count: 0 };
  }

  /** Publish this series at zero before anything is observed, as `Counter.inc(labels, 0)` does. */
  touch(labels: LabelValues): void {
    this.slot(labels);
  }

  observe(labels: LabelValues, seconds: number): void {
    const s = this.slot(labels);
    if (!s || !('buckets' in s)) return;
    s.sum += seconds;
    s.count++;
    // Cumulative: every bucket counts everything at or below its boundary, which is what `le` means.
    for (let i = 0; i < this.buckets.length; i++) {
      if (seconds <= this.buckets[i]!) s.buckets[i]!++;
    }
  }

  protected renderSeries(values: readonly string[], state: SeriesState): string[] {
    if (!('buckets' in state)) return [];
    const lines: string[] = [];
    const base = [...values];
    for (let i = 0; i < this.buckets.length; i++) {
      lines.push(
        `${this.name}_bucket${renderLabels([...this.labelNames, 'le'], [...base, String(this.buckets[i])])} ` +
          renderValue(state.buckets[i]!),
      );
    }
    // +Inf is mandatory and must equal _count, or the parser rejects the histogram outright.
    lines.push(`${this.name}_bucket${renderLabels([...this.labelNames, 'le'], [...base, '+Inf'])} ${renderValue(state.count)}`);
    lines.push(`${this.name}_sum${renderLabels(this.labelNames, base)} ${renderValue(state.sum)}`);
    lines.push(`${this.name}_count${renderLabels(this.labelNames, base)} ${renderValue(state.count)}`);
    return lines;
  }
}

export class Registry {
  private readonly metrics: Metric[] = [];

  register<T extends Metric>(m: T): T {
    if (this.metrics.some((x) => x.name === m.name)) {
      throw new Error(`Metric "${m.name}" is already registered.`);
    }
    this.metrics.push(m);
    return m;
  }

  /** The whole exposition, one family per block. A trailing newline is required by the format. */
  render(): string {
    return this.metrics.map((m) => m.render()).join('\n') + '\n';
  }

  totalDroppedSeries(): number {
    return this.metrics.reduce((n, m) => n + m.droppedSeries(), 0);
  }

  /** Tests only. The registry is process-wide state and a suite that shares it across cases reads
   *  another case's counters. */
  clear(): void {
    this.metrics.length = 0;
  }
}

export const registry = new Registry();

// ---------------------------------------------------------------- the metrics themselves

const g = (name: string, help: string, labels: readonly string[] = []) =>
  registry.register(new Gauge(name, help, labels));
const c = (name: string, help: string, labels: readonly string[] = []) =>
  registry.register(new Counter(name, help, labels));

/** Every value `device_state` can take. Enumerated here rather than derived from what happens to be
 *  in the table, because a gauge that DISAPPEARS when its count reaches zero is the specific failure
 *  this whole file exists to avoid: `mfarm_devices{state="READY"} == 0` never fires if the series is
 *  absent, so the alert for "no device is allocatable" would be silent at exactly the moment it
 *  matters. Emitting an explicit zero keeps the series alive. Same reasoning for sessions and hosts.
 *
 *  Kept in sync with `001_init.sql` by `metrics.test.ts`, which reads the enum out of the database. */
export const DEVICE_STATES = [
  'OFFLINE', 'BOOTING', 'READY', 'RESERVED', 'SESSION_ACTIVE', 'CLEANING', 'PREPARING',
  'QUARANTINED', 'EVICTED',
] as const;
export const SESSION_STATES = ['QUEUED', 'ALLOCATING', 'ACTIVE', 'ENDING', 'ENDED', 'FAILED'] as const;
export const HOST_STATES = ['UP', 'DRAINING', 'QUARANTINED', 'DOWN'] as const;

// --- fleet gauges, sampled from Postgres at scrape time -----------------------------------------

const devices = g('mfarm_devices', 'Devices by state and placement.', ['state', 'region', 'platform', 'tier']);

const cleaningAge = g(
  'mfarm_device_cleaning_age_seconds_max',
  'Age of the longest-running snapshot restore. A reset that fails leaves its device in CLEANING ' +
    'forever — by design, because a device must never return to READY unconfirmed — so this rising ' +
    'without bound IS the reset-failure signal.',
);

/**
 * The recovery equivalent of `cleaningAge`, and it needs its own series (migration 035).
 *
 * A device released from quarantine sits in PREPARING while its host resets it and reports a health
 * result. Folding that into `cleaning_age` would make one number mean two things — "a tenant's
 * device is not back in the pool" and "an operator's recovery is not finishing" — and the second is
 * the one with a person waiting on it. The reaper bounds this at `RECOVERY_TIMEOUT_MS`, so a value
 * climbing past that means the sweep itself has stopped, not that a device is slow.
 */
const preparingAge = g(
  'mfarm_device_preparing_age_seconds_max',
  'Age of the longest-running quarantine recovery. Bounded by RECOVERY_TIMEOUT_MS, so a value ' +
    'above it means the reaper is not sweeping rather than that a device is slow.',
);

const sessions = g('mfarm_sessions', 'Sessions by state.', ['state']);

const queueOldest = g(
  'mfarm_session_queue_oldest_seconds',
  'How long the oldest QUEUED session has been waiting. At two devices, contention is the dominant ' +
    'user-visible problem and this is its measure.',
);

const hosts = g('mfarm_hosts', 'Worker hosts by state.', ['state']);

/**
 * The HOST MACHINE, as opposed to the fleet running on it — S7.4, migration 044.
 *
 * Every other gauge in this file is a fact about devices and sessions, and every one of them is
 * green on a device host whose disk is 98% full — the state in which snapshot restores start
 * failing and the farm degrades in a way that reads as a device fault for as long as it takes
 * somebody to ssh in and run `df`.
 *
 * REPORTED ONLY WHEN THE HOST ACTUALLY SENT THEM. An agent that predates migration 044 stores NULL,
 * and a NULL emits no series at all rather than a zero. That is the opposite of the rule
 * DEVICE_STATES follows — and deliberately so. A zero disk gauge does not read as "unmeasured", it
 * reads as A FULL DISK, so the explicit-zero trick that keeps `mfarm_devices` alertable would here
 * manufacture a critical incident on every host too old to answer. The staleness of these series is
 * covered instead by `mfarm_host_stats_age_seconds`, which is the honest way to say "these numbers
 * may be old" without inventing a value for them.
 */
const hostDiskFree = g('mfarm_host_disk_free_bytes', 'Bytes available to the agent on the volume holding its working files.', ['hostname', 'region']);
const hostDiskTotal = g('mfarm_host_disk_total_bytes', 'Size of that volume.', ['hostname', 'region']);
const hostLoad1 = g('mfarm_host_load1', 'One-minute load average. Normalise against mfarm_host_cores.', ['hostname', 'region']);
const hostCores = g('mfarm_host_cores', 'Cores as the host kernel reports them.', ['hostname', 'region']);
const hostMemAvailable = g(
  'mfarm_host_mem_available_mb',
  'Linux MemAvailable in MiB — the kernel\'s estimate of what a new allocation could get. NOT ' +
    'MemFree, which excludes the page cache and sits near zero on any healthy long-running box.',
  ['hostname', 'region'],
);
const hostMemTotal = g('mfarm_host_mem_total_mb', 'MemTotal in MiB.', ['hostname', 'region']);

/**
 * How old the five gauges above are, per host.
 *
 * NOT derivable from `mfarm_host_last_heartbeat_timestamp_seconds`, which is the whole reason it
 * exists: an agent too old to send stats beats perfectly happily, so a host can be seconds from its
 * last heartbeat and days from its last disk reading. Alerting on the disk without this would mean
 * alerting on a number nobody can date.
 */
const hostStatsAge = g(
  'mfarm_host_stats_age_seconds',
  'Seconds since this host last reported machine stats. Absent when it never has.',
  ['hostname', 'region'],
);

/**
 * Agent tunnels currently connected (ADR-0008).
 *
 * NOT DERIVABLE FROM ANY OF THE GAUGES ABOVE, which is the reason it exists. A host beats over
 * plain HTTPS and a device reports READY over the same beat, so `mfarm_hosts{state="UP"}` and
 * `mfarm_devices{state="READY"}` are both perfectly healthy on a farm where every live view is
 * dead — the tunnel is a SECOND connection, and nothing else observes it.
 *
 * Process-local, not a query: this counts sockets held by THIS instance. With more than one API
 * replica the fleet total is the sum across them, and a viewer can only be relayed by the replica
 * holding that host's tunnel — worth knowing before this farm grows a second one.
 */
const tunnelHosts = g(
  'mfarm_tunnel_hosts_connected',
  'The farm\'s own device hosts (fleet, not enrolled) with a live agent tunnel to THIS control-plane ' +
    'instance. A host with no tunnel can still register, beat, run automation and report devices READY; ' +
    'it just cannot serve a live view. An enrolled laptop is counted in ' +
    'mfarm_tunnel_enrolled_hosts_connected instead (D84).',
);
const tunnelEnrolled = g(
  'mfarm_tunnel_enrolled_hosts_connected',
  'Hosts an org enrolled (ADR-0050), such as a laptop, with a live agent tunnel to this instance.',
);
/**
 * THE CONDITION THE LIVE-VIEW ALERT IS ABOUT, per host (D84). "Devices READY and no tunnel" read
 * across the whole farm could not fire while any laptop was connected, and could not see one of two
 * hosts losing its tunnel while the other kept its own. This counts each fleet host that has a READY
 * device and no tunnel: every live view on it is dead.
 */
const fleetReadyNoTunnel = g(
  'mfarm_fleet_hosts_ready_without_tunnel',
  'Fleet device hosts with at least one READY device and no agent tunnel to this instance: hosts whose ' +
    'every live view is dead, however healthy they look.',
);

/** What the metrics read from the tunnel registry. `TunnelRegistry` is one. */
export interface TunnelView {
  readonly fleetSize: number;
  readonly enrolledSize: number;
  has(hostId: string): boolean;
}

/**
 * Where that count comes from, injected rather than imported.
 *
 * The registry is module-global and the tunnel registry is decorated per Fastify instance, so a
 * direct import would either force a second module-global or make two servers in one test process
 * share a fleet. `main.ts` points this at the running app.
 */
let tunnelSource: TunnelView | undefined;

/** Called once at startup. Passing `undefined` detaches it, which is what tests want between cases. */
export function setTunnelSource(src: TunnelView | undefined): void {
  tunnelSource = src;
}

const hostHeartbeat = g(
  'mfarm_host_last_heartbeat_timestamp_seconds',
  'Unix time of a host\'s last heartbeat; 0 if it has registered and never beaten. A timestamp ' +
    'rather than an age so that "never" is expressible — an age gauge has to invent a number for it, ' +
    'and every invented number is either a false alert or a silent one.',
  ['hostname', 'region'],
);

const devicesTotal = g('mfarm_devices_total', 'Devices in the fleet, all states.');

/**
 * DEVICES ON A HOST THIS CONTROL PLANE SWITCHED OFF (D122) — counted here, and nowhere else.
 *
 * A host stopped from the console, or by the idle auto-stop (ADR-0054), is `DOWN`, and
 * `mark_host_down` (058) quarantines its devices so nothing allocates them. Those devices used to
 * be counted in `mfarm_devices` like any other quarantine, and the host's heartbeat kept ageing in
 * `mfarm_host_last_heartbeat_timestamp_seconds`. So every night the farm was switched off on
 * purpose it raised MfarmHostSilent, MfarmHostStatsStale, MfarmDeviceQuarantined and
 * MfarmNoUsableDevice — two of them critical, repeating hourly — about a farm doing exactly what it
 * was told. Unseen until 2026-12-23 only because no Prometheus had run on the rebuilt farm (D119).
 *
 * A stopped host is not capacity (ADR-0042), so its devices leave the fleet gauges and are counted
 * here, where the dashboard can still show them. A host that goes silent WITHOUT being stopped is
 * `UP` or `QUARANTINED`, never `DOWN`, and every one of those alerts still fires for it.
 */
const devicesOnStoppedHosts = g(
  'mfarm_devices_on_stopped_hosts',
  'Devices on a host the control plane switched off (state DOWN). Not in mfarm_devices: a stopped ' +
    'host is not capacity, and its quarantine is the stop, not a fault.',
);

/**
 * WHAT A POWERED-ON HOST COSTS PER HOUR — the rate, as a series.
 *
 * A gauge rather than a dashboard annotation, so that an ALERT can say what an idle host is costing
 * rather than that one exists. `docs/STATUS.md` records the gap this closes: the console has shown
 * the burn since ADR-0035, nothing pages about it, and on 2026-09-12 that cost ₹230 — the header
 * read "host up 3h 1m · ~₹196" for three and a half hours and nobody was looking. The instrument
 * worked; the absence of a pager was the gap.
 *
 * ABSENT WHEN UNCONFIGURED, never zero. A farm with no `HOST_HOURLY_COST` has not told us what it
 * pays, and a zero here would make `mfarm_host_hourly_cost * hours` read as free.
 */
const hostRate = g('mfarm_host_hourly_cost', 'Configured cost of one powered-on host-hour.');

// --- process and pool ---------------------------------------------------------------------------

const buildInfo = g('mfarm_build_info', 'Always 1. Labels carry the versions.', ['version', 'node']);
const uptime = g('mfarm_process_uptime_seconds', 'Seconds since this process started.');
const rss = g('mfarm_process_resident_memory_bytes', 'Resident set size.');
const heapUsed = g('mfarm_process_heap_used_bytes', 'V8 heap in use.');

const poolConns = g(
  'mfarm_pg_pool_connections',
  'Connections per pool by state. `waiting` above zero means requests are queued for a connection, ' +
    'which is the shape of every pool-exhaustion incident before it becomes a timeout.',
  ['pool', 'state'],
);

// --- counters, accumulated in-process -----------------------------------------------------------

export const httpRequests = c(
  'mfarm_http_requests_total',
  'HTTP responses served. `route` is the ROUTE PATTERN, never the URL — labelling by URL puts a ' +
    'session uuid in a label and makes the series count unbounded.',
  ['method', 'route', 'status'],
);

export const httpDuration = registry.register(
  new Histogram('mfarm_http_request_duration_seconds', 'Request latency.', ['method', 'route']),
);

export const reaperRuns = c('mfarm_reaper_runs_total', 'Reaper sweeps that completed.');
export const reaperFailures = c(
  'mfarm_reaper_failures_total',
  'Reaper sweeps that threw. The reaper is what expires abandoned sessions and promotes queued ' +
    'ones; it failing is invisible in every other signal, because nothing it does has a caller.',
);
export const reaperExpired = c('mfarm_reaper_sessions_expired_total', 'Sessions expired by the reaper.');
export const reaperPromoted = c('mfarm_reaper_sessions_promoted_total', 'Queued sessions promoted by the reaper.');

/** ADR-0069: Vibium clients on `/bidi/session`. Set in-process by `http/bidi.ts`, never from the DB. */
export const bidiSockets = g('mfarm_bidi_sockets', 'WebDriver BiDi (Vibium) connections open on this instance.');
export const bidiCommands = c(
  'mfarm_bidi_commands_total',
  'WebDriver BiDi commands answered. `method` is one this endpoint serves or `other`, never the name a ' +
    'client sent, so a client cannot mint series; `outcome` is ok, error or unknown_command.',
  ['method', 'outcome'],
);
export const reaperDuration = registry.register(
  new Histogram('mfarm_reaper_duration_seconds', 'Reaper sweep duration.', [], [0.01, 0.05, 0.1, 0.5, 1, 5, 15]),
);

/**
 * Hosts that came back from a silence quarantine on their own (migration 016).
 *
 * Worth a counter rather than a log line alone: a steady trickle means hosts keep going silent long
 * enough to be reaped and then returning, which is a network or a supervisor problem that recovery
 * now hides. Zero after a deploy that includes 016 would mean the clear is not firing.
 */
export const hostsRecovered = c(
  'mfarm_hosts_recovered_total',
  'Hosts whose silence quarantine was cleared by a heartbeat.',
);

/**
 * How quarantine recoveries end (migration 035, ADR-0024).
 *
 * The rate of `failed` against `recovered` is the question a fleet operator actually has: a device
 * that fails every release is one somebody has to physically go and look at, and it is otherwise
 * indistinguishable — from a dashboard — from one nobody has released yet.
 *
 * `unverified` is its own outcome rather than folded into `failed`, because it is not about the
 * device at all: it means a worker confirmed a reset with no health result, which only an agent
 * older than the gate does. Counting it as a device failure would send somebody to the lab.
 * `ignored` is a stale fence or another host's device.
 */
export const deviceRecoveries = c(
  'mfarm_device_recoveries_total',
  'Quarantine recovery attempts by outcome: recovered, failed, unverified, ignored.',
  ['outcome'],
);

export const workerResets = c(
  'mfarm_worker_resets_total',
  'Reset completions reported by workers. `accepted="false"` means a stale fence or another host\'s ' +
    'device — expected occasionally after a partition, alarming as a rate.',
  ['accepted'],
);

export const appActions = c(
  'mfarm_app_actions_total',
  'App installs, launches and uninstalls reported by workers, by outcome. `failed` is the app or the ' +
    'device — the person who asked for it sees the reason. `ignored` means the action was not this ' +
    "host's, or had already been recorded, and a sustained rate of it is a worker re-sending " +
    'confirmations it never gets credit for.',
  ['outcome'],
);

export const meteringEvents = c(
  'mfarm_metering_events_total',
  'Metering events by outcome. `rejected` means a host reported usage for a session that is not on ' +
    'it, which is either an agent bug or a host reaching past its own hardware.',
  ['outcome'],
);

/**
 * INTEGRATIONS (ADR-0059, migration 073). `provider` is one of a fixed few, never taken from a path
 * a caller invented; an unknown one is counted as `unknown`.
 */
export const integrationInbound = c(
  'mfarm_integration_inbound_total',
  'Webhook deliveries, by what became of them: `stored`, `duplicate` (a retry, ignored), `bad_signature`, ' +
    '`stale` (outside the provider\'s time window), `unknown_hook` and `bad_request`.',
  ['provider', 'outcome'],
);
export const integrationCalls = c(
  'mfarm_integration_calls_total',
  'Writes the outbox sender attempted against a tool. `outcome` is `sent`, `found` (an earlier attempt had ' +
    'written it), `failed` or `deferred` (held back by the farm\'s own rate limit); `category` says why a ' +
    'call failed: auth, rate_limit, outage, bad_payload or unknown. The operation is in the log line and ' +
    'the outbox row, not here, so every series below can be published at zero.',
  ['provider', 'outcome', 'category'],
);
export const integrationDead = c(
  'mfarm_integration_outbox_dead_total',
  'Outbox messages given up on, by the category of their last failure. Each one is a write a person ' +
    'expected in a tool that will not appear without someone acting.',
  ['provider', 'category'],
);
/**
 * MODEL CALLS (ADR-0061 §4, Arc P0-6 #295), by the model that answered: a fallback's model shows as its
 * own series. Model ids are the farm's configured models and what their providers answer with, so
 * the label is bounded by configuration; an id is cut at 60 characters. Counted where the runner
 * records a billed step, so these and the ledger (`ai_steps`) cannot disagree on what was called.
 */
export const modelCalls = c(
  'mfarm_ai_model_calls_total',
  'Model calls by AI runs, by the model that answered, and whether the call answered (`ok`) or failed (`failed`: the run stopped on `model_error`).',
  ['model', 'outcome'],
);
export const modelCallDuration = registry.register(
  new Histogram('mfarm_ai_model_call_seconds', 'Time one model call took, waiting on the provider alone (not the action that followed).', ['model'],
    [0.5, 1, 2, 4, 8, 15, 30, 60, 120]),
);
export const modelTokens = c(
  'mfarm_ai_model_tokens_total',
  'Tokens model calls read and wrote, by model and kind (input, output, cache_read, cache_write).',
  ['model', 'kind'],
);
/**
 * A MODEL REQUEST SENT AGAIN INSIDE ONE CALL (#295): `provider` is the wire protocol (`openai`,
 * `vertex`), `reason` one of a fixed few — `rate_limited`, `server_error`, `no_answer`, `resized` (an
 * output cap learnt from a refusal), `no_thinking`, `malformed_call`, `token_refresh`. A call's
 * `model_ms` includes these waits; this says when a slow call was the provider's queue, not the model.
 */
export const modelRetries = c(
  'mfarm_ai_model_retries_total',
  'Model requests sent again inside one call, by wire protocol and why (rate_limited, server_error, no_answer, resized, no_thinking, malformed_call, token_refresh).',
  ['provider', 'reason'],
);
export const modelLabel = (model: string) => String(model || 'unknown').slice(0, 60);

export const integrationCallDuration = registry.register(
  new Histogram('mfarm_integration_call_duration_seconds', 'Time one call to a tool took.', ['provider'],
    [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30]),
);

/**
 * PUBLISHED AT ZERO, every combination an alert reads. A counter series that first appears at 1 is
 * never seen to INCREASE by Prometheus, so without this the first write given up on, the first
 * failure and the first forged delivery of each kind would pass every alert below unnoticed.
 */
{
  const providers = ['github', 'linear', 'slack'];
  const categories = ['auth', 'rate_limit', 'outage', 'bad_payload', 'unknown'];
  for (const provider of providers) {
    for (const category of categories) {
      integrationDead.inc({ provider, category }, 0);
      integrationCalls.inc({ provider, outcome: 'failed', category }, 0);
    }
    for (const outcome of ['sent', 'found', 'deferred']) integrationCalls.inc({ provider, outcome, category: '' }, 0);
  }
  for (const provider of ['github', 'linear']) {
    for (const outcome of ['stored', 'duplicate', 'bad_signature', 'stale', 'unknown_hook', 'bad_request']) {
      integrationInbound.inc({ provider, outcome }, 0);
    }
  }
}

/**
 * THE ACTION POLICY AND APPROVALS (ADR-0060, migration 074). `class` is one of policy.ts's fixed
 * classes and `ruling` one of three, so every series is known in advance and published at zero.
 */
export const policyRulings = c(
  'mfarm_policy_rulings_total',
  'Agent actions the action policy ruled on, by class and ruling: `allow`, `ask` (held for a person) or ' +
    '`deny` (refused, and the agent went another way).',
  ['class', 'ruling'],
);
export const approvalOutcomes = c(
  'mfarm_approvals_total',
  'Approvals settled, by kind and outcome: `approved`, `rejected`, `expired` (nobody answered by the ' +
    'deadline, so the safe default was taken) and `withdrawn` (the run ended first).',
  ['kind', 'outcome'],
);
{
  const classes = ['read', 'navigate', 'input', 'input_secret', 'permissions', 'external_comms', 'destructive',
    'financial', 'external_deep_link', 'install', 'network_change', 'unclassified'];
  for (const cls of classes) for (const ruling of ['allow', 'ask', 'deny']) policyRulings.inc({ class: cls, ruling }, 0);
  for (const kind of ['action', 'bug']) {
    for (const outcome of ['approved', 'rejected', 'expired', 'withdrawn']) approvalOutcomes.inc({ kind, outcome }, 0);
  }
}

/**
 * MISSIONS (MFarm Arc, ADR-0058, migration 075; P1-10). Counted from the events a settlement writes,
 * after it commits, so a stage is counted once however many processes run the loop. Every label is
 * one of a fixed few, so every series is published at zero.
 */
export const MISSION_KINDS = ['build_smoke', 'ticket', 'explore', 'regression'] as const;
export const MISSION_OUTCOMES = ['passed', 'failed', 'error', 'cancelled'] as const;
export const MISSION_STAGE_NAMES = ['intake', 'understand', 'plan', 'prepare', 'author', 'execute', 'verify', 'report'] as const;
export const MISSION_STAGE_OUTCOMES = ['done', 'skipped', 'retry', 'failed'] as const;
export const MISSION_FAILURE_CATEGORIES = ['infrastructure', 'driver', 'network', 'app_crash', 'assertion', 'script',
  'environment', 'policy_block', 'model_error', 'budget', 'timeout', 'stale_fence'] as const;
export const missionsFinished = c(
  'mfarm_missions_finished_total',
  'Missions that ended, by kind and outcome: `passed`, `failed` (a test\'s own verdict), `error` (no verdict: a ' +
    'stage failed, a run ended without one, or nothing was tested) and `cancelled`.',
  ['kind', 'outcome'],
);
export const missionDuration = registry.register(new Histogram(
  'mfarm_mission_duration_seconds', 'From a mission\'s start to its end, by kind and outcome.', ['kind', 'outcome'],
  [60, 300, 600, 1200, 1800, 3600, 7200, 14400]));
export const missionStages = c(
  'mfarm_mission_stages_total',
  'Mission stages settled, by stage and outcome: `done`, `skipped` (with a reason), `retry` (failed, and will ' +
    'try again) and `failed` (given up on, or never retried). A stage skipped because an earlier one failed ' +
    'is not counted: it never had a turn.',
  ['stage', 'outcome'],
);
export const missionStageDuration = registry.register(new Histogram(
  'mfarm_mission_stage_duration_seconds',
  'From a stage\'s first claim to its end, done or failed. Execute includes waiting for its runs.', ['stage'],
  [0.1, 1, 5, 30, 60, 300, 900, 1800, 3600]));
export const missionStageFailures = c(
  'mfarm_mission_stage_failures_total',
  'Stage failures by category and outcome: `retried` or `failed`. app_crash, assertion, policy_block, budget, ' +
    'stale_fence and script are findings and never retried; the rest are bad luck until the fifth attempt.',
  ['category', 'outcome'],
);
export const missionModelCost = registry.register(new Histogram(
  'mfarm_mission_model_cost_inr',
  'What a finished mission\'s model calls cost at the PROVIDER\'s price (ADR-0061 §6), in rupees: its runs\' ' +
    'tokens at list price, no margin. Device time is not in it.', ['kind'],
  [0, 1, 5, 10, 25, 50, 100, 250, 500]));
{
  for (const kind of MISSION_KINDS) {
    missionModelCost.touch({ kind });
    for (const outcome of MISSION_OUTCOMES) { missionsFinished.inc({ kind, outcome }, 0); missionDuration.touch({ kind, outcome }); }
  }
  for (const stage of MISSION_STAGE_NAMES) {
    missionStageDuration.touch({ stage });
    for (const outcome of MISSION_STAGE_OUTCOMES) missionStages.inc({ stage, outcome }, 0);
  }
  for (const category of MISSION_FAILURE_CATEGORIES) {
    for (const outcome of ['retried', 'failed']) missionStageFailures.inc({ category, outcome }, 0);
  }
}
/** Sampled from the tables at scrape time: what is running, and what is late. */
const missionsRunning = g('mfarm_missions_running', 'Missions running now, by kind.', ['kind']);
const missionOverdue = g(
  'mfarm_mission_overdue_seconds_max',
  'How long the longest-overdue mission stage has been due without the loop taking it: a pending or waiting ' +
    'stage whose time has come, or a running one whose lease ran out. The loop looks every 2 seconds, so ' +
    'anything past a minute means no process is running it. 0 when nothing is due.');
const missionOldest = g('mfarm_mission_running_seconds_max', 'Age of the oldest running mission. 0 when none runs.');
const aiQueuedOldest = g(
  'mfarm_ai_runs_queued_oldest_seconds',
  'Age of the oldest AI run still queued, a mission\'s or anyone\'s. Runs wait for the runner and the model; ' +
    'a mission waits on them. 0 when none waits. A mission queues all its runs at once, so on a small farm ' +
    'this is long on a healthy day: read it with `mfarm_ai_runs_running`.');
const aiRunning = g('mfarm_ai_runs_running', 'AI runs running now. Queued runs and none running is a queue that is not draining.');

/** Fleet hosts with a READY device, each checked against the tunnels this instance holds (D84). */
export async function collectTunnelGaps(): Promise<void> {
  const hosts = await withSystem(async (client) => (await client.query<{ id: string }>(
    `SELECT DISTINCT h.id FROM hosts h JOIN devices d ON d.host_id = h.id
      WHERE h.org_id IS NULL AND h.retired_at IS NULL AND d.state = 'READY' AND ${inFleet('d')}`,
  )).rows);
  // With no registry wired (a test, or a process that holds no tunnels) there is nothing to compare.
  fleetReadyNoTunnel.set({}, tunnelSource ? hosts.filter((h) => !tunnelSource!.has(h.id)).length : 0);
}

export async function collectMissions(): Promise<void> {
  const row = await withSystem(async (client) => (await client.query<{
    running: Record<string, number>; oldest: number; overdue: number; queued: number; ai_running: number;
  }>(
    `SELECT
       (SELECT coalesce(json_object_agg(kind, n), '{}'::json)
          FROM (SELECT kind, count(*)::int AS n FROM missions WHERE state = 'running' GROUP BY kind) k) AS running,
       (SELECT coalesce(max(extract(epoch FROM now() - created_at)), 0)::float8 FROM missions WHERE state = 'running') AS oldest,
       -- The claim's own predicate (missions/engine.ts claimStages), so a stage counts as overdue
       -- exactly when the loop would take it and has not.
       (SELECT coalesce(max(extract(epoch FROM now() - CASE WHEN s.state = 'running' THEN s.lease_until ELSE s.next_attempt_at END)), 0)::float8
          FROM mission_stages s JOIN missions m ON m.id = s.mission_id
         WHERE m.state = 'running'
           AND ((s.state IN ('pending', 'waiting') AND s.next_attempt_at <= now())
             OR (s.state = 'running' AND s.lease_until < now()))
           AND NOT EXISTS (SELECT 1 FROM mission_stages p
                            WHERE p.mission_id = s.mission_id AND p.ord < s.ord AND p.state NOT IN ('done', 'skipped'))) AS overdue,
       (SELECT coalesce(max(extract(epoch FROM now() - created_at)), 0)::float8 FROM ai_runs WHERE status = 'queued') AS queued,
       (SELECT count(*)::int FROM ai_runs WHERE status = 'running') AS ai_running`,
  )).rows[0]!);
  for (const kind of MISSION_KINDS) missionsRunning.set({ kind }, Number(row.running[kind] ?? 0));
  missionOldest.set({}, row.oldest);
  missionOverdue.set({}, row.overdue);
  aiQueuedOldest.set({}, row.queued);
  aiRunning.set({}, row.ai_running);
}

export const scrapes = c('mfarm_scrape_total', 'Metrics scrapes served.');
export const scrapeErrors = c(
  'mfarm_scrape_errors_total',
  'Scrapes where the fleet query failed. Non-zero means the gauges above are stale, which otherwise ' +
    'looks exactly like a fleet that has stopped changing.',
);
const scrapeDuration = registry.register(
  new Histogram('mfarm_scrape_duration_seconds', 'Time to collect one scrape.', [], [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 2]),
);

/**
 * Age of the newest backup on disk, in seconds. `-1` when the directory cannot be read at all.
 *
 * THE GAP THIS CLOSES was listed in HANDOFF as a known one: the backup sidecar logs its failures and
 * NOTHING SCRAPES IT, so backups could stop for six weeks and the dashboard would look exactly the
 * same. A backup you are not measuring is a backup you are assuming.
 *
 * Measured from the FILE, not from the sidecar reporting success, and the difference is the whole
 * point: a sidecar that has crashed reports nothing at all, which is indistinguishable from a
 * sidecar that was never asked. A file's mtime is evidence that a backup was actually written.
 *
 * `-1` rather than a large number when the directory is unreadable, so "we cannot see the backups"
 * and "the backups are old" are different alerts. Serving a big age for a missing mount would be
 * serving a guess as a measurement.
 */
const backupAge = g(
  'mfarm_backup_age_seconds',
  'Seconds since the newest backup file was written. -1 when BACKUP_DIR cannot be read.',
);

const backupCount = g('mfarm_backup_files', 'Number of backup files currently retained.');

/**
 * Seconds since the newest local backup was last CONFIRMED present off this machine.
 *
 * A separate measurement from `mfarm_backup_age_seconds`, because they fail independently and mean
 * different things. Fresh local backups with a stale offsite age is the dangerous combination and
 * the one that looks healthiest: dumps are being written, verified and retained, and every one of
 * them is on the same disk as the database.
 *
 * Read from `.offsite-receipt`, which `deploy/backup-offsite.sh` rewrites only after asking the
 * bucket how big the newest object is and getting the local size back. So this is not "the uploader
 * is running" — a process that logs failures every fifteen minutes would keep that fresh. It is
 * "the newest backup is known to exist somewhere else", which is the only claim worth alerting on.
 *
 * -1 means there is no such evidence. That covers an uploader that has never succeeded and an
 * operator who set BACKUP_BUCKET=none, and it reports them identically ON PURPOSE — accepting
 * single-disk backups is a real choice, and the honest way to express it is to silence an alert
 * that is telling the truth, not to have the farm report a copy that does not exist.
 */
const backupOffsiteAge = g(
  'mfarm_backup_offsite_age_seconds',
  'Seconds since the newest backup was confirmed present in off-box storage. -1 when there is no such confirmation.',
);

/**
 * Seconds since the app store's uploads and the sessions' evidence were last confirmed off this
 * machine (#393). `deploy/backup-offsite.sh` writes `.files-receipt` only after every `BACKUP_FILES`
 * directory reached every target and a recent file in each was found there at its size. -1 when
 * there is no such evidence, including `BACKUP_FILES=none`, for the reason given above.
 */
const backupFilesOffsiteAge = g(
  'mfarm_backup_files_offsite_age_seconds',
  'Seconds since the uploaded builds and session evidence were confirmed in off-box storage. -1 when there is no such confirmation.',
);

/**
 * The auto-deployer's evidence, read from disk — S7, ADR-0030.
 *
 * WHY THE API MEASURES THIS AT ALL. `deploy/auto-deploy.sh` is a systemd timer on the same box, and
 * a timer that has silently stopped looks exactly like a farm with nothing to deploy. That is the
 * shape of the defect it was built to fix (D18: a released commit sat undeployed for ninety minutes
 * with nothing anywhere reporting the gap), so shipping the fix without a measurement would be
 * replacing a human who forgets with a machine that forgets more quietly.
 *
 * Read from FILES the deployer writes, exactly as `collectBackups` reads the dump directory, and
 * for the same reason: a mechanism reporting its own success cannot report having died. An mtime is
 * evidence that something ran.
 *
 * The directory is mounted READ-ONLY. The API measures the deployer; it has no business being able
 * to clear a `blocked` state or lift a pause.
 *
 * `-1` EVERYWHERE FOR "CANNOT SEE", never a large number and never a zero. "The deployer is fine"
 * and "we cannot tell" are different alerts, and a gauge that guesses turns the second into the
 * first.
 */
const autodeployCheckAge = g(
  'mfarm_autodeploy_check_age_seconds',
  'Seconds since the auto-deploy timer last ran. -1 when DEPLOY_STATE_DIR cannot be read. Rising ' +
    'without bound means the timer is dead, which otherwise looks like a farm with nothing to deploy.',
);

/**
 * How long the farm has been behind `main` — D18 as a number.
 *
 * 0 is the healthy state and is emitted explicitly rather than by absence, for DEVICE_STATES'
 * reason: an alert on a series that disappears is silent exactly when it matters.
 *
 * This counts from the first tick that FOUND the farm behind, not from the merge, and the
 * difference is worth stating: a commit merged while the box was off starts its clock when the box
 * comes back. The question being answered is "how long has this farm knowingly been out of date",
 * which is the one an operator can act on.
 */
const autodeployPending = g(
  'mfarm_autodeploy_pending_seconds',
  'Seconds the farm has been behind origin/main, as measured by the deployer. 0 when up to date, ' +
    '-1 when it cannot be read.',
);

/**
 * A commit that deployed, failed its health gate, was rolled back, and will not be retried.
 *
 * THIS IS THE ONE THAT PAGES. Every other state here is the deployer working: `waiting` is a farm
 * three minutes from a Release, `paused` is an operator holding it. `blocked` is the farm running
 * older code than `main` with no mechanism that will fix it — the deployer has correctly stopped,
 * and stopping is only safe if somebody is told.
 */
const autodeployBlocked = g(
  'mfarm_autodeploy_blocked',
  '1 when a commit failed its health gate and the deployer has stopped retrying it. -1 unreadable.',
);

const autodeployPaused = g(
  'mfarm_autodeploy_paused',
  '1 when the auto-deploy kill switch is set. -1 unreadable. Not a fault — but a pause nobody ' +
    'remembers taking is how a farm stays a fortnight behind.',
);

const droppedSeries = g(
  'mfarm_metric_series_dropped_total',
  `Series refused because a metric exceeded ${MAX_SERIES_PER_METRIC} label combinations. Any value ` +
    'above zero means a label is unbounded and some metric is now lying.',
);

// ---------------------------------------------------------------- collectors

const started = Date.now();

/** No I/O. Safe to call on every scrape and safe to call when the database is down. */
export function collectRuntime(): void {
  buildInfo.set({ version: process.env.MFARM_VERSION ?? 'dev', node: process.versions.node }, 1);
  uptime.set({}, (Date.now() - started) / 1000);
  const mem = process.memoryUsage();
  rss.set({}, mem.rss);
  heapUsed.set({}, mem.heapUsed);

  // Zero when nothing is connected, never absent: `mfarm_tunnel_hosts_connected == 0` is the
  // interesting condition, and an alert on a series that disappears is silent exactly when it
  // matters. Same reasoning as DEVICE_STATES.
  tunnelHosts.set({}, tunnelSource?.fleetSize ?? 0);
  tunnelEnrolled.set({}, tunnelSource?.enrolledSize ?? 0);

  for (const [name, pool] of [['app', appPool], ['system', systemPool]] as const) {
    poolConns.set({ pool: name, state: 'total' }, pool.totalCount);
    poolConns.set({ pool: name, state: 'idle' }, pool.idleCount);
    poolConns.set({ pool: name, state: 'waiting' }, pool.waitingCount);
  }

  droppedSeries.set({}, registry.totalDroppedSeries());
}

/**
 * Report how fresh the backups are.
 *
 * THE MEASUREMENT ITSELF LIVES IN `infra/storage.ts` and is shared with the Infrastructure page,
 * which needs exactly these numbers. Two readers of one directory drift — one gets the
 * `.dump.partial` filter right and the other counts a half-written file as a backup — and then the
 * dashboard and the alert disagree during the incident where it matters.
 *
 * Called from `scrape` rather than on a timer: a scrape is already the moment someone asks, and a
 * timer would keep a directory listing running on a farm nobody is watching.
 *
 * The `-1` convention is the storage module's and is preserved exactly, because `alerts.yml` is
 * written against it: an unset BACKUP_DIR, an unmounted directory and a permission error all mean
 * the measurement is unavailable, which is neither "fine" nor "old".
 */
export async function collectBackups(): Promise<void> {
  const b = await backupState();
  backupAge.set({}, b.ageSeconds);
  backupCount.set({}, b.count);
  backupOffsiteAge.set({}, b.offsiteAgeSeconds);
  backupFilesOffsiteAge.set({}, b.filesOffsiteAgeSeconds);
}

/**
 * Read what the auto-deployer left behind on its last tick.
 *
 * Every failure lands on `-1`. An unset DEPLOY_STATE_DIR, an unmounted directory, a deployer that
 * has never run — none of them mean the deployer is healthy and none of them mean it is broken.
 * They mean the measurement is unavailable, and `alerts.yml` reads it that way.
 *
 * `blocked` is derived from the STATUS FILE rather than from the presence of `failed-sha`, and the
 * distinction is load-bearing. `failed-sha` is the deployer's memory and it survives on purpose —
 * it is what stops the timer redeploying a bad commit every five minutes. If this alerted on the
 * file's existence, a farm that was fixed by hand and is now perfectly healthy would keep paging
 * until somebody deleted a file nobody documented.
 */
export async function collectAutodeploy(): Promise<void> {
  const unknown = () => {
    autodeployCheckAge.set({}, -1);
    autodeployPending.set({}, -1);
    autodeployBlocked.set({}, -1);
    autodeployPaused.set({}, -1);
  };
  const dir = process.env.DEPLOY_STATE_DIR?.trim();
  if (!dir) return unknown();
  try {
    const { stat, readFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const age = async (n: string) => {
      const st = await stat(join(dir, n)).catch(() => null);
      return st ? (Date.now() - st.mtimeMs) / 1000 : null;
    };

    const check = await age('last-check');
    // A directory with no `last-check` in it is not a healthy deployer that happens to be quiet: it
    // is one that has never completed a tick. -1, not 0.
    if (check === null) return unknown();
    autodeployCheckAge.set({}, check);

    const pending = await age('pending-since');
    autodeployPending.set({}, pending ?? 0);

    const status = (await readFile(join(dir, 'status'), 'utf8').catch(() => '')).trim();
    autodeployBlocked.set({}, status === 'blocked' ? 1 : 0);
    autodeployPaused.set({}, status === 'paused' ? 1 : 0);
  } catch {
    unknown();
  }
}

interface DeviceRow { state: string; region: string; platform: string; tier: string; stopped: boolean; n: string }
interface SessionRow { state: string; n: string }
interface HostRow {
  hostname: string; region: string; state: string; beat: string | null;
  disk_free_bytes: string | null; disk_total_bytes: string | null;
  load1: string | null; cores: string | null;
  mem_available_mb: string | null; mem_total_mb: string | null;
  stats_age: string | null;
}
interface AgeRow { cleaning_age: string; preparing_age: string; queue_age: string }

/**
 * One transaction, four queries, on the owner pool.
 *
 * A transaction rather than four loose queries so the scrape holds one connection for a bounded
 * moment instead of contending four times with the reaper for a pool of five. It is read-only; the
 * counts are cheap at any fleet size this design targets, and every one of them is an index scan or
 * a sequential scan over tens of rows.
 */
export async function collectFleet(): Promise<void> {
  const { deviceRows, sessionRows, hostRows, ages } = await withSystem(async (client) => {
    const d = await client.query<DeviceRow>(
      // Devices on CURRENT hosts. A retired host's devices are left quarantined for the record
      // (056), and counting them kept mfarm_devices{state="QUARANTINED"} above zero for ever on a
      // farm that had retired one machine — an alert that could never clear.
      `SELECT d.state::text AS state, d.region, d.platform, d.tier,
              -- On a host this control plane switched off (D122): counted apart, below.
              (h.state = 'DOWN') AS stopped,
              count(*)::text AS n
         FROM devices d JOIN hosts h ON h.id = d.host_id
        WHERE h.retired_at IS NULL
          -- A forgotten device is gone (069). The same predicate every other count uses.
          AND ${inFleet('d')}
        GROUP BY 1,2,3,4,5`,
    );
    const s = await client.query<SessionRow>(
      `SELECT state::text AS state, count(*)::text AS n FROM sessions GROUP BY 1`,
    );
    const h = await client.query<HostRow>(
      `SELECT hostname, region, state::text AS state,
              EXTRACT(EPOCH FROM last_heartbeat_at)::text AS beat,
              disk_free_bytes::text, disk_total_bytes::text, load1::text, cores::text,
              mem_available_mb::text, mem_total_mb::text,
              EXTRACT(EPOCH FROM (now() - stats_at))::text AS stats_age
         -- The CURRENT fleet (056). A retired machine has no gauges worth alerting on, and leaving
         -- it here would keep mfarm_host_last_heartbeat_timestamp_seconds ageing forever on a
         -- laptop somebody unplugged — an alert that can only ever fire.
         --
         -- AND THE FARM'S OWN MACHINES ONLY (D73). An enrolled laptop is not infrastructure: with it
         -- in here MfarmHostSilent fired every time its owner closed the lid, and
         -- MfarmHostIdleAndBilling called an idle laptop "a device host powered on and unused".
         FROM hosts WHERE retired_at IS NULL AND org_id IS NULL`,
    );
    const a = await client.query<AgeRow>(
      `SELECT
         COALESCE((SELECT max(EXTRACT(EPOCH FROM now() - updated_at))
                     FROM devices WHERE state = 'CLEANING'), 0)::text AS cleaning_age,
         -- From recovery_started_at, not updated_at: a recovering device's row is touched by the
         -- heartbeat's automation reconciliation, which would keep resetting a clock that is meant
         -- to measure how long the operator has been waiting.
         COALESCE((SELECT max(EXTRACT(EPOCH FROM now() - recovery_started_at))
                     FROM devices WHERE state = 'PREPARING'), 0)::text AS preparing_age,
         COALESCE((SELECT max(EXTRACT(EPOCH FROM now() - created_at))
                     FROM sessions WHERE state = 'QUEUED'), 0)::text AS queue_age`,
    );
    return { deviceRows: d.rows, sessionRows: s.rows, hostRows: h.rows, ages: a.rows[0]! };
  });

  // Reset before re-setting: a placement that no longer has any devices must stop being reported,
  // and a host that was deleted must stop appearing to be silent rather than gone.
  devices.reset();
  sessions.reset();
  hosts.reset();
  hostHeartbeat.reset();
  // Reset with the rest, so a host that is DELETED stops reporting a disk. Without this its last
  // reading would sit on the dashboard forever, indistinguishable from a machine that is still
  // there and still full.
  for (const m of [hostDiskFree, hostDiskTotal, hostLoad1, hostCores,
                   hostMemAvailable, hostMemTotal, hostStatsAge]) m.reset();

  // Every placement gets all eight states, zeros included — see DEVICE_STATES. A placement whose
  // only host is switched off keeps its zeros too: "no READY device" must still be a series.
  const placements = new Map<string, { region: string; platform: string; tier: string }>();
  for (const r of deviceRows) {
    placements.set(`${r.region}\0${r.platform}\0${r.tier}`, { region: r.region, platform: r.platform, tier: r.tier });
  }
  for (const p of placements.values()) {
    for (const state of DEVICE_STATES) devices.set({ state, ...p }, 0);
  }
  let total = 0;
  let onStopped = 0;
  for (const r of deviceRows) {
    const n = Number(r.n);
    // D122: a switched-off host's devices are not the fleet's — see `devicesOnStoppedHosts`.
    if (r.stopped) { onStopped += n; continue; }
    total += n;
    devices.set({ state: r.state, region: r.region, platform: r.platform, tier: r.tier }, n);
  }
  devicesTotal.set({}, total);
  devicesOnStoppedHosts.set({}, onStopped);

  for (const state of SESSION_STATES) sessions.set({ state }, 0);
  for (const r of sessionRows) sessions.set({ state: r.state }, Number(r.n));

  const hostCounts = new Map<string, number>(HOST_STATES.map((s) => [s, 0]));
  for (const r of hostRows) {
    hostCounts.set(r.state, (hostCounts.get(r.state) ?? 0) + 1);
    // SWITCHED OFF IS NOT SILENT (D122). A DOWN host is counted in mfarm_hosts{state="DOWN"} and
    // publishes nothing else: its heartbeat ages because it was stopped, and its last disk and load
    // readings describe a machine that is not running. Only `mark_host_down` writes DOWN, so a host
    // that dies on its own is never here and still pages.
    if (r.state === 'DOWN') continue;
    const at = { hostname: r.hostname, region: r.region };
    hostHeartbeat.set(at, r.beat === null ? 0 : Number(r.beat));

    // NULL EMITS NOTHING. See the comment on these gauges: a zero here does not read as
    // "unmeasured", it reads as a full disk, so a host that has never reported must produce no
    // series rather than a manufactured incident.
    const set = (gauge: Gauge, v: string | null) => { if (v !== null) gauge.set(at, Number(v)); };
    set(hostDiskFree, r.disk_free_bytes);
    set(hostDiskTotal, r.disk_total_bytes);
    set(hostLoad1, r.load1);
    set(hostCores, r.cores);
    set(hostMemAvailable, r.mem_available_mb);
    set(hostMemTotal, r.mem_total_mb);
    set(hostStatsAge, r.stats_age);
  }
  for (const [state, n] of hostCounts) hosts.set({ state }, n);

  // Read here rather than at module scope, so a farm that sets the rate and restarts starts
  // exporting it — the trap every route file in this codebase documents about hoisted imports.
  hostRate.reset();
  const rate = Number(process.env.HOST_HOURLY_COST ?? '');
  if (Number.isFinite(rate) && rate >= 0) hostRate.set({}, rate);

  cleaningAge.set({}, Number(ages.cleaning_age));
  preparingAge.set({}, Number(ages.preparing_age));
  queueOldest.set({}, Number(ages.queue_age));
}

/**
 * The scrape body.
 *
 * A failed fleet query does NOT fail the scrape. Prometheus treats a non-200 as "target down", which
 * hides the process metrics and the counters that would say *why* — including `mfarm_scrape_errors_total`
 * itself. So the error is counted, the stale gauges are served with it, and the alert rule watches
 * the counter. The one thing this must never do is serve zeros as if they were measurements.
 */
export async function scrape(): Promise<string> {
  const t0 = process.hrtime.bigint();
  scrapes.inc();
  try {
    await collectFleet();
  } catch {
    scrapeErrors.inc();
  }
  collectRuntime();
  // Its own try: a directory that cannot be read must not cost the scrape its fleet numbers.
  try { await collectBackups(); } catch { scrapeErrors.inc(); }
  try { await collectAutodeploy(); } catch { scrapeErrors.inc(); }
  try { await collectMissions(); } catch { scrapeErrors.inc(); }
  try { await collectTunnelGaps(); } catch { scrapeErrors.inc(); }
  scrapeDuration.observe({}, Number(process.hrtime.bigint() - t0) / 1e9);
  return registry.render();
}
