/**
 * Worker protocol — versioned, capability-negotiated.
 *
 * v2 decision 7. Workers live on physical machines you cannot redeploy in lockstep with the control
 * plane, so from the second host onward you are permanently running mixed versions. The protocol
 * therefore versions explicitly and supports N-1 forever.
 *
 * v2 decision 4. Devices DECLARE capabilities rather than implementing one fat uniform interface.
 * A device that cannot record video says so; the platform degrades gracefully instead of every
 * adapter growing a `throw new NotSupported()`.
 */

/**
 * v2 (2026-08-17) — ADR-0004 / ADR-0003 B2. Two additions, both backward compatible:
 *
 *   1. `devices[].automationEndpoint`, so a host with more than one device can advertise a
 *      DIFFERENT automation address per device. v1 carried exactly one host-level string, which is
 *      why `index.ts` refused to run Appium at all on a multi-device host: two servers, one
 *      advertised address, and every device claiming `webdriver` regardless.
 *   2. `deviceIds` on the registration RESPONSE, mapping local id -> control-plane uuid. The worker
 *      previously had no way to learn its own devices' uuids and inferred them from whatever
 *      session token happened to arrive (`resolveDeviceIds` returned `{}`). The automation gateway
 *      cannot do that: it has to decide, BEFORE proxying, whether a grant naming device uuid X may
 *      drive the device at path `/automation/cf-2`. Guessing is not available to it.
 */
export const PROTOCOL_VERSION = 2;
/** Oldest version the control plane still accepts. Bump only when N-1 is genuinely retired. */
export const MIN_SUPPORTED_VERSION = 1;

import type { NativeTestParams, NativeTestResult } from './native-tests.ts';

export const CAPABILITIES = [
  'screen-stream',       // can produce a live media stream
  'input-datachannel',   // input over a persistent channel — NOT per-event adb shell (v2 lever L3)
  'snapshot-reset',      // reset by snapshot restore (v2 decision 5); without it the device
                         // cannot be offered to a second tenant
  'session-reset',       // reset by package-level cleanup, NOT by restoring an image (ADR-0008).
                         // Weaker than 'snapshot-reset' and named so the difference cannot be
                         // read as a synonym — see REQUIRED_FOR_TENANT_USE for what it does and
                         // does not promise.
  'install-reset',       // reset by uninstalling exactly what THIS SESSION installed, and nothing
                         // else (ADR-0012). Weaker again, and the default for a borrowed handset:
                         // a device whose owner is a person, not the fleet, cannot have its
                         // third-party packages swept — that is somebody's banking app. An app the
                         // owner already had, driven by a session, keeps whatever state that
                         // session left in it, and the console has to say so.
  'app-install',
  'recording',
  'logcat',
  'screenshot',       // a single frame on demand, out of band from the media stream
  'ui-hierarchy',        // the on-screen view tree on demand, for building selectors
  'network-capture',     // the worker can record the device's HTTP(S) traffic as a HAR through an
                         // on-host proxy and a capture CA it installs, AND remove both at reset
                         // (ADR-0079). Reserved since v2 decision 9; first declared by it.
  'network-proxy',       // this device's HTTP traffic can be pointed at a proxy on its own host,
                         // which is the first hop of ADR-0037's path to the customer's network.
                         // DECLARED, NOT ASSUMED: ADR-0037 reasoned that `mfarm:tunnel` narrows
                         // nothing because "every device can proxy", and that was true only while
                         // no device could — nothing applied the setting at all. An iOS simulator
                         // still cannot, so a session naming a tunnel requires this and gets "no
                         // capacity" rather than a device that silently reaches nothing.
  'gpu',                 // hardware rendering available; absent means software rendering only
  'webdriver',           // an automation (Appium) server fronts this device, so it can serve the
                         // WebDriver hub (v2 decision 10). Not required for interactive use.
  'device-settings',     // the worker can apply `mfarm:deviceSettings` (font, theme, contrast, the
                         // app's locale, the screen) AND its reset is proven to undo them (ADR-0064
                         // §5): declared only by a Cuttlefish device in powerwash mode, measured in
                         // E0.2. A phone's reset undoes only what a session installed, so a phone
                         // never declares it, and a session asking for settings never reaches one.
  'location',            // the worker can set where the device believes it is AND undo it at
                         // release (ADR-0077): a Cuttlefish device through its host's GNSS proxy, a
                         // phone through a test location provider it was seen to accept.
  'instrumentation',     // the worker can install a test APK and run `am instrument` on the device,
                         // reporting each test (ADR-0080): any device that can install apps.
  'maestro',             // the device's host has the Maestro CLI and can run a flow against it (ADR-0080).
  'network-shaping',     // the worker can shape the device's network on the host (ADR-0078) AND
                         // prove the shaping gone at reset: Cuttlefish with passwordless `tc`.
] as const;

export type Capability = (typeof CAPABILITIES)[number];

/**
 * What a device must be able to do before a tenant session may be scheduled on it.
 *
 * A LIST OF ALTERNATIVE GROUPS, not a flat list: a device must satisfy every group, and satisfies
 * one group by declaring ANY capability in it. It was a flat list until ADR-0008, and the shape is
 * the whole of the change.
 *
 * WHY IT HAD TO STOP BEING FLAT. The old list demanded `snapshot-reset` literally, which is a
 * mechanism, while what the gate actually means is "the next tenant will not inherit the last
 * one's state". Those coincided for exactly as long as every device was a Cuttlefish. A physical
 * handset cannot restore an image — so it would register, appear in the console, and never be
 * scheduled, with nothing anywhere saying why. Silence is the failure mode this shape removes:
 * a phone now fails the gate only if it declares NEITHER reset, which is a device that genuinely
 * cannot be handed on.
 *
 * WHAT `session-reset` DOES NOT PROMISE, and why it is a separate name rather than a second way of
 * spelling the same one. `resetToSnapshot`'s own doc comment rejects package-level cleanup as
 * insufficient between tenants, and it is right: uninstalling an app leaves accounts, keychain
 * items, clipboard contents, WebView caches and granted permissions behind. That argument is not
 * softened here. It is answered by tenancy instead — a `session-reset` device inherits
 * `hosts.org_id` at registration and never enters the shared pool (migration 023), so "the next
 * tenant" is the same org that used it last. Anything that puts a `session-reset` device in front
 * of a second org must re-open this decision, not route around it.
 *
 * WHAT `install-reset` DOES NOT PROMISE, which is less again, and is the DEFAULT for a handset
 * somebody lends from their own laptop (ADR-0012). It undoes exactly what the session installed.
 * An app the owner already had — their mail, their browser — keeps whatever state a session left
 * in it, and the next session in the same org can see that. That is not a weakness introduced by
 * the mechanism; it is the irreducible property of borrowing a personal phone, and the only
 * alternative is wiping the owner's apps, which is what `session-reset` does and why it stopped
 * being the default. It stays in this group because the tenancy answer above covers it identically:
 * the device is org-pinned and never enters the shared pool. What it additionally requires is that
 * the person sharing the device is TOLD, at the moment they share it, what colleagues will see.
 */
export const REQUIRED_FOR_TENANT_USE: readonly (readonly Capability[])[] = [
  ['snapshot-reset', 'session-reset', 'install-reset'],
  ['input-datachannel'],
];

/**
 * Does this capability set clear the gate above?
 *
 * Exported as a function because every caller wants the answer, not the rule, and a caller that
 * re-implements `.every(...)` over the groups is one refactor away from implementing it as a flat
 * `.every(...)` again — which is the bug this replaced, and which would come back as a device that
 * silently never schedules.
 */
export function canTakeTenantSession(capabilities: readonly string[]): boolean {
  return REQUIRED_FOR_TENANT_USE.every((group) => group.some((c) => capabilities.includes(c)));
}

export interface WorkerRegistration {
  protocolVersion: number;
  /**
   * Devices this agent cannot see right now, by local id, with a short reason — "it is not on USB",
   * "it is not answering" (067, D62). The same map rides every heartbeat. An away device registers
   * OFFLINE and is given back when the agent stops naming it. Absent from an older agent, which
   * changes nothing; `{}` means all of its devices are here.
   */
  away?: Record<string, string>;
  hostId?: string;
  hostname: string;
  region: string;
  /** Public data-plane address the browser connects to directly. Without it the host cannot take
   *  sessions at all, because there is nowhere to point the client (v2 decision 2). */
  endpoint?: string;
  /**
   * HOST-LEVEL automation base url. **Legacy since v2** — prefer `devices[].automationEndpoint`.
   *
   * Retained because N-1 workers still send it and because a v1 control plane reads nothing else.
   * A v2 worker sends it only when exactly ONE of its devices has an endpoint, so an older control
   * plane sees precisely what it saw before and a multi-device host degrades to "no webdriver"
   * rather than advertising one server for two devices.
   */
  automationEndpoint?: string;
  cores: number;
  memoryMb: number;
  capabilities: Capability[];
  devices: Array<{
    localId: string;
    platform: 'android' | 'ios';
    tier: 'cuttlefish' | 'avd' | 'container' | 'simulator' | 'physical';
    model: string;
    osVersion: string;
    capabilities: Capability[];
    /**
     * v2. Which device profile this one was configured from — `mfarm-x1-pro` (ADR-0017).
     *
     * A stable key, never a display name: the console keys its device chrome off it, and matching
     * that on `model` would break the first time a marketing name is retyped. Absent on physical
     * handsets, which ARE the real device, and on any virtual device nobody profiled.
     *
     * Its presence is also the console's only way to know that `model` names a CONFIGURED device
     * rather than one read off hardware. Since ADR-0017 that is a smaller distinction than it was —
     * an MFARM X1 Pro is a device this farm genuinely provides, not a handset it is imitating — but
     * it is still what the VIRTUAL DEVICE tag is drawn from.
     */
    profile?: string;
    /**
     * v2. The device's own panel, as the worker observes it.
     *
     * Sent so a device CARD can show geometry and draw a correctly-shaped phone. Before this, screen
     * only ever reached a browser over the live data-plane socket, so anything outside an open
     * session fell back to 16:9 — which is not the shape of any phone made in the last decade.
     */
    screen?: { width: number; height: number; density: number };
    /**
     * v2. ABIs the device can execute, most-preferred first.
     *
     * The install preflight refuses an APK whose native libraries none of these can run, rather than
     * letting `adb install` fail with something that reads like a broken device. Optional: a worker
     * that does not report them keeps the old behaviour (install and find out) instead of having
     * every install blocked by an empty list.
     */
    abis?: string[];
    /**
     * v2. The subset of `abis` the CPU executes WITHOUT translation (D128, ADR-0070). `abis` is what
     * PackageManager accepts, and on the farm's x86_64 Cuttlefish image it includes arm64-v8a with
     * nothing behind it to run it. Optional: absent, the preflight judges by `abis` alone.
     */
    nativeAbis?: string[];
    /** v2. The native bridge that runs the other accepted ABIs (`ro.dalvik.vm.native.bridge`), or null. */
    abiBridge?: string | null;
    /**
     * v2. Base url the hub should dial for THIS device — the worker's automation gateway
     * (`https://<host>:<port>/automation/<localId>`), not Appium itself. Appium stays on loopback;
     * see ADR-0004.
     *
     * The hub appends `/session` exactly as before, so this is a change of what the url points at,
     * not of how the hub uses it.
     */
    automationEndpoint?: string;
    /**
     * v2. The serial the driver matches on — `0.0.0.0:6520`, `emulator-5560`, a hardware serial.
     *
     * NOT `localId`. The hub sends this as `appium:udid`; sending the local id instead was blocker
     * B3, and it fails on any real driver because UiAutomator2 has never heard of `cf-1`.
     */
    adbSerial?: string;
    /**
     * v2. Port reserved on THIS host for the driver's device-side helper (`appium:systemPort`).
     *
     * UiAutomator2 defaults every session to 8200, so two concurrent sessions on one host fight over
     * it and the second fails to start. Harmless while a host could only ever run one WebDriver
     * device; a live defect now that per-device endpoints make two the point.
     *
     * The WORKER supplies it because the worker owns its own port space — the same reason it, and
     * not the control plane, derives the Appium port.
     */
    systemPort?: number;
    /** v2. Same defect, same fix, different default: UiAutomator2's MJPEG server sits on 7810. */
    mjpegServerPort?: number;
  }>;
}

/** What `POST /v1/workers/register` answers. */
export interface RegistrationResponse {
  hostId: string;
  protocolVersion: number;
  degradedCapabilities: string[];
  schedulableDevices: string[];
  workerToken: string;
  sessionPublicKey: string;
  /**
   * v2. localId -> control-plane device uuid, for every device in the registration.
   *
   * The gateway authorizes on `claims.did`, which is a uuid, against a path segment, which is a
   * local id. Without this map that comparison cannot be made and the only safe answer is to refuse
   * every request.
   */
  deviceIds?: Record<string, string>;
}

/**
 * What the host machine itself is doing, carried on the beat — S7.4, migration 044.
 *
 * WHY THE BEAT AND NOT A ROUTE. It happens every ten seconds, it already carries the worker
 * credential, and a missed one costs nothing because the next is ten seconds away. That is the same
 * argument `resets` and the capability payload were built on, and it is why this needs no new
 * endpoint, no new auth and no new failure mode.
 *
 * EVERY FIELD IS OPTIONAL AND NULLABLE, AND THOSE MEAN DIFFERENT THINGS. Absent means an agent that
 * predates this and never measured; explicit `null` means an agent that tried and could not — no
 * `/proc/meminfo`, a `statfs` that failed, a working directory that does not exist yet. Both are
 * stored as NULL and both report as unmeasured, because the alternative is publishing a zero that
 * reads as a full disk or a large number that reads as an empty one.
 */
export interface WorkerHostStats {
  /** Bytes available to an ORDINARY user — `bavail`, not `bfree`. The root reserve is not usable. */
  diskFreeBytes?: number | null;
  diskTotalBytes?: number | null;
  /** One-minute load average. Normalise against `cores`, not against a guess. */
  load1?: number | null;
  cores?: number | null;
  /**
   * Linux `MemAvailable` in MiB, never `os.freemem()`.
   *
   * `freemem()` is `MemFree`, which excludes the page cache and therefore sits near zero on any
   * healthy long-running Linux box. A metric like that pages constantly and then gets turned off.
   */
  memAvailableMb?: number | null;
  memTotalMb?: number | null;
}

/**
 * What a heartbeat answers with.
 *
 * `resets` is the missing half of the reset story, added 2026-08-18 after B8. A released device is
 * parked in CLEANING and `allocate_device` will not hand it out again until a worker confirms the
 * restore — but until this field existed, **nothing ever told the worker to perform one**.
 * `Agent.resetAndRelease()` was fully implemented and had no caller, so a farm served exactly one
 * session per device and then reported `no_capacity` forever (HANDOFF.md issue 16).
 *
 * It rides the heartbeat rather than getting a route of its own because the beat is already the
 * control plane's one regular chance to correct a worker's picture of the world, it already carries
 * the worker credential, and a reset that is missed is retried on the next beat for free. There is
 * no acknowledgement here: the confirmation is `POST /workers/events` with `resets`, which is
 * fenced and idempotent, so re-sending the same request is harmless.
 */
export interface WorkerHeartbeatResponse {
  ok: boolean;
  hostState: string;
  /**
   * An operator retired this machine (056). A beat does not bring a retired host back and a
   * registration does, so an agent that has just STARTED registers when it reads this — starting
   * the agent is the deliberate act 056 says only registration can stand for. Absent from an older
   * control plane, which reads as not retired.
   */
  retired?: boolean;
  /** Devices of THIS host sitting in CLEANING or PREPARING, with the fence to confirm against. */
  resets?: Array<{
    deviceId: string;
    fence: number;
    /**
     * The session that held this device at this fence, when there is one.
     *
     * v2.1. Optional so an older control plane — which sends no such field — still produces a valid
     * reset, and so a device reset by an operator rather than by a session release does not have to
     * invent one. A worker with no session id skips artifact capture and resets exactly as before.
     */
    sessionId?: string;
    /**
     * This reset is a QUARANTINE RECOVERY, and finishing it takes more than finishing the reset
     * (migration 035, ADR-0024).
     *
     * An operator released this device from quarantine, which authorises an attempt and nothing
     * more. The worker performs the same restore it performs for a released session, and then
     * probes the device's health and reports BOTH — through `recoveries` on `POST /v1/workers/events`
     * rather than through `resets`. A device that restores cleanly and still cannot be driven must
     * not reach READY, and a bare "the reset finished" cannot say which of the two happened.
     *
     * Absent rather than `false` on the ordinary path, so an agent that predates this reads exactly
     * the payload it always read. Such an agent confirms the reset the only way it knows, and the
     * control plane fails the recovery closed with a reason naming the agent version — see
     * `routes/workers.ts`. It never promotes an unverified device.
     */
    recovery?: boolean;
    /**
     * Keep this session's recording rather than deleting it (migration 045).
     *
     * RECORD EVERYTHING, KEEP ALMOST NOTHING. A recording cannot be made retroactively, so every
     * session is recorded and the choice is which recordings survive — made here, from
     * `session_should_keep_video`, at the moment the reset is offered. The farm may not claim a test
     * failed (ADR-0018), so the rule is exactly "the suite reported at least one failure".
     *
     * Absent rather than `false` so an older control plane's payload is byte for byte what it was.
     * The worker reads absent as "do not keep", which is the safe direction: the failure mode of
     * keeping too much is a full disk that takes the database with it.
     */
    keepVideo?: boolean;
  }>;
  /**
   * App actions requested for THIS host's devices and not yet performed.
   *
   * Rides the beat for exactly the reasons `resets` does, and the reasoning is worth restating
   * because it is the second feature to reach for it and will not be the last. Traffic between a
   * worker and the control plane only ever flows one way — the worker dials out, and nothing on the
   * host listens for the control plane — so a job the control plane wants done has to be *offered*
   * rather than pushed. The beat already runs every 10s, already carries the worker credential, and
   * re-sends anything still pending, which makes a missed install self-healing at no cost.
   *
   * Like resets, there is no acknowledgement here: the confirmation is `POST /v1/workers/events`
   * with `actions`, which is scoped to the calling host and idempotent, so re-sending is harmless.
   */
  actions?: AppActionRequest[];
  /**
   * Devices of THIS host that should have their HTTP traffic pointed at the agent's proxy right
   * now, because the session holding each one named a tunnel (ADR-0037, migration 052).
   *
   * A CONVERGING SWEEP, NOT AN EVENT. The full desired set is re-sent on every beat and the worker
   * makes the device match it — the same shape as `resets`, and for the same reason: the control
   * plane cannot push, so anything delivered once can be missed once. An agent that restarted
   * mid-session, or missed a beat while the proxy was being turned on, converges on the next beat
   * instead of leaving a device that silently reaches nothing for the rest of its lease.
   *
   * A DEVICE, AND NOTHING ELSE. The tunnel's NAME is deliberately absent: architecture rule 4 says
   * a worker names only its own devices, and `proxy-router.ts` resolves the org and the tunnel from
   * rows when the device actually asks to fetch something. A worker that knew the tunnel name would
   * be a worker that could ask for a different one.
   *
   * Absent rather than `[]` on a control plane that predates this, which an agent reads as "no
   * device on this host wants a proxy" — and that is the safe direction, because it turns proxies
   * OFF rather than leaving one on for a device that has changed tenants.
   */
  proxies?: Array<{ deviceId: string; localId: string }>;
}

/**
 * What a worker may be asked to do to an app on one of its devices.
 *
 * One pipeline for four verbs, because each is a job the control plane cannot push and therefore
 * needs the same delivery, the same host scoping, the same fence check and the same sweep. Only
 * `install` moves bytes, and that is the single place they diverge.
 *
 * `screenshot` is the odd one and the reason the pipeline was generalised: it names no app. It
 * exists because the release-time screenshot is taken after Appium has force-stopped the app, so
 * the artifact a person opens to see why a test failed shows the launcher instead.
 *
 * `video-start` is the only verb here with NO MATCHING STOP, and that asymmetry is deliberate
 * (migration 045). Starting a recording is a request that may reasonably be dropped — a device with
 * no recorder, a session that ended first. Stopping one is not: it has to happen on every path a
 * session can end, including a timeout, a crashed test process and a reaper sweep, and the worker
 * already has a hook that runs on all of them. A stop verb would be a second mechanism that works
 * in the common case and fails in precisely the cases video exists to explain.
 */
export type AppActionKind =
  'install' | 'launch' | 'uninstall' | 'screenshot' | 'logcat' | 'video-start' | 'settings'
  // ADR-0080: a native test run. `instrument` names the TEST APK as its app; `maestro` names none.
  | 'instrument' | 'maestro';

/**
 * The verbs that produce EVIDENCE rather than acting on an app.
 *
 * Named as a set because three places have to agree on it — the control plane's `request_capture`,
 * the migration's CHECK, and the agent's handler — and because "the kinds that name no app" is a
 * rule, not a coincidence of two strings.
 *
 * `video-start` is a member because it names no app and is requested the same way. It is NOT a
 * member of the set that uploads an artifact on completion: it starts something whose artifact
 * arrives at the end of the session, down the release path, hours of test time later.
 */
export const CAPTURE_KINDS = ['screenshot', 'logcat', 'video-start'] as const;
export type CaptureKind = (typeof CAPTURE_KINDS)[number];

/**
 * One app action for one device, as offered to the worker.
 *
 * Carries `sha256` because the worker VERIFIES the blob it downloads before handing it to adb. A
 * truncated download otherwise reaches `adb install` as a corrupt archive, and the failure it
 * produces names the app rather than the transfer — so the person reading it goes looking at their
 * build. The digest is also the cache key: a suite that installs the same build on both devices
 * downloads it once.
 */
export interface AppActionRequest {
  actionId: string;
  kind: AppActionKind;
  /** Control-plane uuid, not a local id. The worker maps it through its registration response. */
  deviceId: string;
  /**
   * Which session this action belongs to. Needed because a `screenshot` uploads an artifact, and an
   * artifact is filed against a session — the control plane knows which one, and a worker that
   * guessed from the device it holds would attach evidence to the wrong tenant the moment a device
   * changed hands mid-beat.
   */
  sessionId: string;
  /**
   * Absent for the capture verbs, which name no app: a `screenshot` is a picture of the screen and
   * a `logcat` is a dump of what the device has been saying.
   */
  appId?: string;
  /**
   * Present for every APP kind, and the ONLY thing `launch` and `uninstall` need — neither moves
   * bytes, so neither downloads anything and neither is authorised to. Absent for `screenshot`.
   */
  packageName?: string;
  /** Install only: the digest the worker verifies before handing the file to adb. */
  sha256?: string;
  sizeBytes?: number;
  /**
   * The device fence this install was requested under.
   *
   * The control plane already refuses to offer an install whose fence has moved on, so this is the
   * second lock rather than the first — and it is the one that still holds if a worker acts on a
   * beat it received before a reallocation it has not heard about yet.
   */
  fence: number;
  /**
   * WHY this action was requested, copied verbatim onto the artifact it produces.
   *
   * A session that fails six tests produces six captures, and without this they are six unlabelled
   * files with adjacent timestamps. A failure capture carries
   * `{"source": "test-failure", "testResultId": ..., "test": ...}`; one a person asked for from the
   * console carries `{"source": "console"}`.
   *
   * OPAQUE TO THE WORKER. It is read, never interpreted — the agent's only job is to hand it back
   * with the bytes, so a new `source` needs no agent release. Absent on an action requested before
   * migration 040, which uploads with an empty context exactly as it did.
   */
  context?: Record<string, unknown>;
  /**
   * `settings` only: what to apply (ADR-0064 §5). The worker applies each setting, reads it back,
   * and reports `ok` only when every one reads back as asked; otherwise `error` names the setting
   * and what the device said. `packageName` is the app the locale is for.
   */
  settings?: DeviceSettings;
  /** `instrument` and `maestro` only (ADR-0080): what to run. */
  params?: NativeTestParams;
}

/** What the worker reports back. `ok: false` carries adb's own words in `error`. */
export interface AppActionResult {
  actionId: string;
  ok: boolean;
  error?: string;
  /**
   * `instrument` and `maestro` only (ADR-0080): every test the run reported, parsed on the worker.
   * `ok` says the RUNNER ran; a run with failing tests is `ok: true` and its failures are here.
   */
  tests?: NativeTestResult[];
}

/**
 * A syntactically valid Android package name.
 *
 * Applied where a package name is READ OUT OF AN APK, which is a file a stranger uploaded. Nothing
 * downstream builds a shell command — every adb call passes argv, so there is no injection to
 * perform — but a package name is a well-defined thing and something that is not one has no
 * business reaching a device command, a database column or a UI. Rejecting it at the door is
 * cheaper than reasoning about every place it later travels to.
 */
export const PACKAGE_NAME = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;

export function isValidPackageName(value: string): boolean {
  return value.length <= 255 && PACKAGE_NAME.test(value);
}

/**
 * The automation base url for one device, honouring the v1 fallback.
 *
 * Single reader for the precedence so the control plane and the worker cannot disagree about it:
 * a device-level endpoint wins, and the host-level string is what a v1 worker meant.
 */
export function deviceAutomationEndpoint(
  reg: Pick<WorkerRegistration, 'automationEndpoint'>,
  device: { automationEndpoint?: string },
): string | undefined {
  return device.automationEndpoint ?? reg.automationEndpoint ?? undefined;
}

/**
 * Path the automation gateway serves for a device, and the hub's advertised suffix.
 *
 * Shared so the two halves cannot drift: the worker parses what this builds. `localId` is encoded
 * because it comes from operator configuration and reaches a url — nothing else validates it.
 */
export const AUTOMATION_PREFIX = '/automation';

export function automationPath(localId: string): string {
  return `${AUTOMATION_PREFIX}/${encodeURIComponent(localId)}`;
}

/**
 * Inverse of `automationPath`, for the gateway's request handler.
 *
 * Returns the device's local id and the REMAINDER of the path, which is proxied verbatim. A request
 * for exactly `/automation/cf-1` has a remainder of `''`, not `'/'` — Appium distinguishes them.
 */
export function parseAutomationPath(
  pathname: string,
): { localId: string; rest: string } | undefined {
  if (!pathname.startsWith(`${AUTOMATION_PREFIX}/`)) return undefined;
  const tail = pathname.slice(AUTOMATION_PREFIX.length + 1);
  if (tail === '') return undefined;
  const slash = tail.indexOf('/');
  const rawId = slash === -1 ? tail : tail.slice(0, slash);
  const rest = slash === -1 ? '' : tail.slice(slash);
  if (rawId === '') return undefined;
  let localId: string;
  try {
    localId = decodeURIComponent(rawId);
  } catch {
    return undefined; // malformed percent-encoding is a bad request, never a lookup
  }
  return { localId, rest };
}

export type NegotiationResult =
  | { ok: true; version: number; degraded: Capability[]; schedulable: string[] }
  | { ok: false; reason: string };

/**
 * Decide whether to accept a worker, at which protocol version, and which of its devices may
 * actually take tenant traffic.
 *
 * Deliberately strict about REQUIRED_FOR_TENANT_USE: a device that can reset by NEITHER mechanism
 * is not a cheap device, it is a device that leaks the previous tenant's state. It registers fine —
 * you want it visible and monitorable — but it is not schedulable.
 */
export function negotiate(reg: WorkerRegistration): NegotiationResult {
  if (!Number.isInteger(reg.protocolVersion)) {
    return { ok: false, reason: 'protocolVersion must be an integer' };
  }
  // A registration is JSON from a machine we do not control, so the arrays may simply not be there.
  // Reading through a missing one throws, and a TypeError inside negotiation surfaces to the worker
  // as a 500 — "the control plane is broken" — for what is a malformed request it could fix itself.
  if (!Array.isArray(reg.capabilities)) {
    return { ok: false, reason: 'capabilities must be an array' };
  }
  if (!Array.isArray(reg.devices)) {
    return { ok: false, reason: 'devices must be an array' };
  }
  const badDevice = reg.devices.find((d) => !d || !Array.isArray(d.capabilities));
  if (badDevice) {
    return { ok: false, reason: `device ${badDevice?.localId ?? '<unnamed>'} must declare a capabilities array` };
  }
  if (reg.protocolVersion < MIN_SUPPORTED_VERSION) {
    return {
      ok: false,
      reason: `protocol v${reg.protocolVersion} is retired; minimum is v${MIN_SUPPORTED_VERSION}`,
    };
  }

  // A newer worker than the control plane is normal during a rollout: workers upgrade first because
  // they are the thing that is hard to redeploy. Speak our version and let it downgrade.
  const version = Math.min(reg.protocolVersion, PROTOCOL_VERSION);

  const known = new Set<string>(CAPABILITIES);
  // Unknown capabilities from a newer worker are ignored, not rejected — that is what makes rolling
  // a new capability out worker-first safe.
  const degraded = CAPABILITIES.filter((c) => !reg.capabilities.includes(c));
  const unknown = reg.capabilities.filter((c) => !known.has(c));

  const schedulable = reg.devices
    .filter((d) => canTakeTenantSession(d.capabilities))
    .map((d) => d.localId);

  if (unknown.length > 0) {
    // observable, not fatal
    console.warn(`worker ${reg.hostname} advertises unknown capabilities: ${unknown.join(', ')}`);
  }

  return { ok: true, version, degraded, schedulable };
}

/** Every worker-bound command carries the fence. The worker rejects anything below its high-water mark. */
export interface FencedCommand<T = unknown> {
  sessionId: string;
  deviceId: string;
  fence: number;
  seq: number;
  op: string;
  payload: T;
}

/**
 * Worker-side fence check. Rejects commands from a client that was partitioned and is now acting on
 * a stale allocation — the failure this prevents is a disconnected tenant still driving a device
 * that has since been reset and handed to someone else.
 */
export function acceptFence(highWater: number, incoming: number): boolean {
  return incoming >= highWater;
}

/* ------------------------------------------------------------------------ the agent tunnel (v3)
 *
 * WHY THIS EXISTS. Until now the browser reached a device by dialling the worker: the console's
 * TLS ingress proxied `/dp/<hostId>` to one statically-configured address, and the worker ran a
 * WebSocket SERVER for it. That works for a device host you own and have a route to. It does not
 * work for the case physical devices actually arrive in — a phone on a teammate's laptop, behind
 * NAT, with nothing listening and no address to put in a config file.
 *
 * So the direction inverts. The AGENT dials out and holds one socket open; the control plane
 * multiplexes browser connections onto it as channels. Registration, the heartbeat and artifact
 * upload already worked this way, and for the same reason — this extends the rule rather than
 * adding an exception to it.
 *
 * WHAT IT IS NOT. It is not the private network ADR-0004 rejected. That ADR refused a VPN because
 * "a VPN authenticates the network, not the request", and nothing here authenticates a request.
 * The tunnel authenticates the AGENT and carries opaque bytes; every frame inside it still contains
 * the browser's own 120-second Ed25519 grant, and the AGENT still verifies it offline — signature,
 * audience, then fence — exactly as it does on a directly-dialled socket. The control plane relays
 * and does not get to decide. It is also not a widening of the trust boundary: the control-plane
 * host already sat in this path, because it is where the ingress that proxied `/dp/*` runs.
 */

/** Where the agent dials. One socket per host, re-dialled with backoff. */
export const TUNNEL_PATH = '/v1/workers/tunnel';

/**
 * One frame on the tunnel.
 *
 * `ch` WAS allocated by the control plane alone, which made the id space single-writer and left no
 * collision rule to get wrong. `proxy` (the customer tunnel, below) breaks that: a DEVICE decides
 * when it wants to fetch something, so the agent is the side that opens the channel, and two
 * allocators on one socket is exactly the race the original note was avoiding.
 *
 * **SO THE SPACE IS SPLIT BY PARITY.** The control plane allocates EVEN ids; the agent allocates
 * ODD ones. That is the same trick HTTP/2 uses for stream ids and for the same reason — it keeps
 * both sides single-writer over a disjoint range, with no handshake, no negotiation, and nothing to
 * lose on a reconnect. See `TUNNEL_CH_CONTROL_PLANE_BASE` below.
 *
 * The ids are opaque to both ends, so an agent built before this reads a control plane's even ids
 * exactly as it read its odd ones. What an OLD agent must never do is allocate — and it never did,
 * because before `proxy` it had nothing to allocate for.
 *
 * `d` is the data-plane message verbatim: the JSON the browser sent, or the JSON the worker is
 * answering with. Deliberately a string rather than a parsed object, so that relaying cannot
 * become inspecting by accident — a control plane that re-serialised these would be one refactor
 * away from editing them.
 */
export type TunnelFrame =
  | {
      ch: number;
      t: 'open';
      kind?: TunnelChannelKind;
      /**
       * WHO IS ASKING, on an AGENT-OPENED channel only — the device's `local_id`.
       *
       * A `proxy` channel exists because a device wants to reach the customer's network, and the
       * control plane has to answer "whose device, and which tunnel". It resolves that from the
       * DEVICE: `local_id` + the host holding this socket identifies a row, the row's live session
       * names the org, and the session's capabilities name the tunnel.
       *
       * **THE AGENT NAMES A DEVICE, NEVER AN ORG OR A TUNNEL.** Architecture rule 4, on the path
       * where breaking it would be worst: a worker that could name the org would be a worker that
       * could route one tenant's device into another tenant's private network. It names the only
       * thing it legitimately knows — which of its own devices this came from — and every other
       * fact is looked up from rows the control plane owns.
       */
      ref?: string;
    }
  | { ch: number; t: 'data'; d: string }
  | { ch: number; t: 'close'; reason?: string };

/**
 * What a channel carries.
 *
 * ABSENT MEANS `dp`, and that is a compatibility rule rather than a default worth having: an agent
 * built before ADR-0011 hands every channel it is opened to the data plane, so a control plane that
 * omits the field keeps working against it unchanged. A new agent reads it, and the only reason a
 * new control plane ever sends `automation` is that the device advertised a `mfarm+tunnel:`
 * endpoint — which only a new agent does. The skew resolves itself without a version check.
 */
export type TunnelChannelKind = 'dp' | 'automation' | 'proxy';

/**
 * A frame is small: data-plane messages are input events, signalling payloads and batched log
 * lines. A screenshot is the one exception and is already base64 in a JSON field on the existing
 * path, which is why this is generous rather than tight. Anything larger is a bug or an attack,
 * and dropping the tunnel is the honest response to both.
 */
export const TUNNEL_MAX_FRAME_BYTES = 8 * 1024 * 1024;

/**
 * The two halves of the channel id space — see the note on `TunnelFrame`.
 *
 * Both sides step by two from their own base, so neither can ever mint the other's id. Stated as
 * constants rather than as `+= 2` at two call sites in two repositories' worth of files, because
 * the one way this goes wrong is somebody "tidying" one of them back to `++`.
 */
export const TUNNEL_CH_CONTROL_PLANE_BASE = 2;
export const TUNNEL_CH_AGENT_BASE = 1;
export const TUNNEL_CH_STEP = 2;

/** Which side minted a channel id. Used only in assertions and diagnostics — the relay itself does
 *  not care, and must not start caring. */
export const channelOwner = (ch: number): 'control-plane' | 'agent' =>
  (ch % 2 === 0 ? 'control-plane' : 'agent');

export function isTunnelFrame(v: unknown): v is TunnelFrame {
  if (!v || typeof v !== 'object') return false;
  const f = v as Record<string, unknown>;
  if (typeof f.ch !== 'number' || !Number.isInteger(f.ch) || f.ch < 0) return false;
  if (f.t === 'open') {
    // An unrecognised kind is REFUSED rather than read as `dp`. Falling back would hand a future
    // channel type to the data plane, which answers it with a five-second hello timeout instead of
    // an error anybody can read.
    //
    // `proxy` is the one kind an AGENT opens rather than receives — a device asking to reach the
    // customer's network. The validator does not distinguish direction, deliberately: both ends
    // parse frames with this function, and a check that depended on which end was reading would be
    // two checks that can disagree.
    if (f.ref !== undefined && typeof f.ref !== 'string') return false;
    return f.kind === undefined || f.kind === 'dp' || f.kind === 'automation' || f.kind === 'proxy';
  }
  if (f.t === 'close') return true;
  return f.t === 'data' && typeof f.d === 'string';
}

/* ------------------------------------------------------- automation over the tunnel (ADR-0011)
 *
 * WHY. ADR-0004 put the automation gateway on the worker's own public listener, and ADR-0008 then
 * inverted the data plane because a phone arrives on a laptop behind NAT with no address to dial.
 * Automation was left on the old path, so `gatewayBase()` still demanded a publicly reachable
 * hostname — which a laptop cannot supply, and which contradicts ADR-0009 §3's claim that nothing
 * listens on the network. This carries automation on the socket the agent already holds open.
 *
 * WHAT IS UNCHANGED, and it is the whole point: the gateway. The agent replays a tunnelled request
 * against its OWN gateway on loopback, Authorization header included, so the signature check, the
 * audience check, the device check and the fence check all still run in `gateway.ts` and nowhere
 * else. An authorization check that exists twice is a check that will eventually disagree with
 * itself — ADR-0008 said that about the data plane, and it is why this is a transport change only.
 */

/**
 * Scheme for an automation endpoint that is only reachable through the host's tunnel.
 *
 * A scheme rather than a flag column because `automation_endpoint` is ALREADY the one string that
 * says how to reach a device's automation, and the hub already concatenates onto it. Anything that
 * left it looking like an ordinary url would be a url the hub could try to `fetch` — this cannot be
 * dialled by accident, because nothing in Node knows what to do with it.
 */
export const AUTOMATION_TUNNEL_SCHEME = 'mfarm+tunnel:';

/**
 * What a tunnel-only agent advertises for a device.
 *
 * Carries NO authority component, and that is deliberate: the agent composes this before it has
 * registered, so it does not yet know its own host id. It does not need to — the hub reads the host
 * from `devices.host_id`, which it has already joined for the grant's `aud`.
 */
export function tunnelAutomationEndpoint(localId: string): string {
  return `${AUTOMATION_TUNNEL_SCHEME}${automationPath(localId)}`;
}

/**
 * The origin-form request target for a tunnelled automation url, or undefined if it is an ordinary
 * one that should be fetched directly.
 *
 * A prefix strip rather than `new URL`: for a non-special scheme the WHATWG parser has opinions
 * about path normalisation that would silently rewrite an element id, and the hub's whole contract
 * with a driver is that what it sent is what Appium sees.
 */
export function parseTunnelAutomationUrl(url: string): string | undefined {
  if (!url.startsWith(AUTOMATION_TUNNEL_SCHEME)) return undefined;
  const target = url.slice(AUTOMATION_TUNNEL_SCHEME.length);
  return target.startsWith(`${AUTOMATION_PREFIX}/`) ? target : undefined;
}

/**
 * What a tunnel-only agent advertises for its DATA plane — the sibling of the automation form above.
 *
 * `hosts.endpoint` is "where a program on the network dials this worker", and a laptop behind NAT
 * has no answer to that. ADR-0008 had already inverted the data plane for exactly this case: the
 * browser reaches the host at `/dp/<hostId>` through the control plane's ingress, over the socket
 * the agent dialled out. The endpoint column simply never caught up, so `PUBLIC_ENDPOINT` stayed a
 * hard requirement and the agent refused to start without a routable address it cannot have.
 *
 * Like the automation form, this carries NO authority and NO host id. The agent composes it before
 * it has registered; the control plane already knows which host is asking, because it is the one
 * holding the tunnel.
 */
export const DATA_PLANE_PREFIX = '/dp';
export const DATA_PLANE_TUNNEL_ENDPOINT = `${AUTOMATION_TUNNEL_SCHEME}${DATA_PLANE_PREFIX}`;

/** Whether a host's `endpoint` means "through my tunnel" rather than a dialable address. */
export function isTunnelledDataPlane(endpoint: string | null | undefined): boolean {
  return endpoint === DATA_PLANE_TUNNEL_ENDPOINT;
}

/**
 * One message on an `automation` channel.
 *
 * Request and response are both streamed as a head frame, then zero or more body chunks, then an
 * end. Chunked because a tunnel frame is capped at 8 MB while the hub's body limit is 16 MB — a
 * `pushFile` of a large APK is a real request that a single-frame encoding would drop, and it would
 * drop it as a mysterious closed channel rather than as a 413.
 *
 * Bodies are base64, so the codec never has to care whether a payload is text. `err` exists so an
 * agent-side failure arrives as a message the hub can put in a WebDriver error, rather than as a
 * channel that closed for no stated reason.
 */
export type AutomationFrame =
  | { k: 'req'; method: string; path: string; headers: Record<string, string> }
  | { k: 'res'; status: number; headers: Record<string, string> }
  | { k: 'd'; b: string }
  | { k: 'end' }
  | { k: 'err'; message: string };

/**
 * Raw bytes per body chunk before base64.
 *
 * 512 KB inflates to ~683 KB encoded, an order of magnitude under `TUNNEL_MAX_FRAME_BYTES`. The
 * headroom is the point: the frame also carries JSON overhead, and a limit that is only just met is
 * one refactor away from not being met.
 */
export const AUTOMATION_CHUNK_BYTES = 512 * 1024;

export function isAutomationFrame(v: unknown): v is AutomationFrame {
  if (!v || typeof v !== 'object') return false;
  const f = v as Record<string, unknown>;
  switch (f.k) {
    case 'req':
      return typeof f.method === 'string' && typeof f.path === 'string'
        && typeof f.headers === 'object' && f.headers !== null;
    case 'res':
      return typeof f.status === 'number' && Number.isInteger(f.status)
        && typeof f.headers === 'object' && f.headers !== null;
    case 'd':
      return typeof f.b === 'string';
    case 'end':
      return true;
    case 'err':
      return typeof f.message === 'string';
    default:
      return false;
  }
}

/* --------------------------------------------------- the CUSTOMER tunnel (a private staging host)
 *
 * WHY THIS EXISTS. An app under test almost never talks to production. It talks to
 * `staging.acme.internal`, which is on the customer's own network and has no route from a device
 * farm — so the single most common thing a team wants to test is the one thing a farm cannot reach.
 * LambdaTest sells this as "Local Connection"; `docs/ltcomp/mfarm-ci-session-console-analysis.md`
 * lists it as the P1 gap, and it is the biggest one left.
 *
 * THE DIRECTION IS THE SAME AS EVERY OTHER TUNNEL IN THIS REPO, and for the same reason: the side
 * with the private network DIALS OUT. A customer cannot open a port for us any more than a laptop
 * behind NAT can, and asking them to is asking them to do the one thing their security team exists
 * to prevent. So `npx @mfarm/cli tunnel` holds a socket open and the control plane multiplexes
 * requests onto it — structurally identical to the agent tunnel above, pointed the other way.
 *
 * WHAT IS ON EACH SIDE, because the asymmetry matters:
 *
 *   The AGENT tunnel carries requests FROM the control plane TO a machine holding devices.
 *   The CUSTOMER tunnel carries requests FROM a device TO a machine on the customer's network.
 *
 * A device's HTTP traffic reaches the control plane through the agent tunnel it already has, and
 * leaves through the customer tunnel. The control plane is a switch between two sockets it dialled
 * neither of; it copies bytes and routes by ORG, and it is not an authorization boundary — the
 * customer's client decides what it is willing to fetch, which is the only place that decision can
 * honestly live.
 *
 * WHAT THE CUSTOMER'S CLIENT REFUSES is therefore part of the protocol's purpose rather than a
 * detail of one implementation: a tunnel is a hole in a network, and the thing holding it open must
 * be the thing that bounds it. See `TunnelAllowRule`.
 */

/* --- VENDORED REGION START: apps/cli/src/wire.ts ---------------------------------------------
 *
 * EVERYTHING BETWEEN THESE MARKERS IS COPIED INTO THE CLI at build time by
 * `apps/cli/scripts/vendor-wire.mjs`, and `apps/cli/test/wire.test.ts` fails when the copy drifts.
 *
 * WHY A COPY EXISTS AT ALL, given that this file says an allow-list implemented twice is one that
 * will eventually disagree with itself. `@mfarm/cli` is PUBLISHED and this package is not: it is
 * `private: true` and exports raw TypeScript, so a tarball that imported it would fail to resolve on
 * a customer's machine — which is exactly what CI caught. The CLI also ships ZERO runtime
 * dependencies on purpose, because it is a program a customer runs inside their own network and
 * every dependency is one their security review has to read.
 *
 * So the choice was a published dependency, a build-time bundler, or a generated-and-committed copy
 * with a drift test. The third is what `public/icons.js` already does in this repo and it is the
 * only one that costs nothing at install time. There is still ONE source — this one — and the test
 * is what makes "copied" mean "checked" rather than "diverging".
 *
 * Keep this region free of imports. The generator copies text, and a copy that reached for
 * something outside the markers would resolve here and not there.
 */

/** Where a customer's tunnel client dials. One socket per tunnel, re-dialled with backoff. */
export const CUSTOMER_TUNNEL_PATH = '/v1/tunnel';

/**
 * What a tunnel is called, and the rules are tighter than they look because this is a ROUTING KEY.
 *
 * A suite names it in a capability (`mfarm:tunnel`), a person reads it in the console, and two
 * tunnels in one org must never be ambiguous. Lowercase with dashes is the same shape as an org
 * slug and a region code, which is what the rest of this system already uses for a name a human
 * types into a config file.
 */
export const TUNNEL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/;

export function isValidTunnelName(v: unknown): v is string {
  return typeof v === 'string' && TUNNEL_NAME_RE.test(v);
}

/**
 * What the client will fetch on the customer's behalf.
 *
 * DEFAULT-DENY, AND THE CLIENT ENFORCES IT — not the control plane. The control plane is a switch;
 * it cannot know that `10.0.0.7` is a database and `staging.acme.internal` is the thing under test,
 * and a rule it enforced would be a rule the customer had to trust us about. The client runs inside
 * their network, was started by them, and is the only party that can refuse from a position of
 * knowledge.
 *
 * A host pattern, optionally a port. `*.acme.internal` matches one label or many, because a staging
 * environment that spreads across `api.`, `web.` and `cdn.` subdomains is the ordinary case and a
 * customer forced to list them will pass `*` instead — a rule people route around is worse than a
 * rule that fits.
 */
export interface TunnelAllowRule {
  /** `staging.acme.internal`, `*.acme.internal`, `localhost`, or `*` for everything. */
  host: string;
  /** Absent means any port. */
  port?: number;
}

/**
 * Whether a rule set permits one host:port.
 *
 * EXPORTED FROM THE PROTOCOL so the client, the console's explanation of what a tunnel can reach,
 * and the tests all agree by construction. An allow-list that is implemented twice is an allow-list
 * that will eventually disagree with itself, and the half that is wrong is the half that lets
 * something through.
 */
export function tunnelAllows(rules: TunnelAllowRule[], host: string, port: number): boolean {
  const h = host.toLowerCase();
  return rules.some((r) => {
    if (r.port !== undefined && r.port !== port) return false;
    const pattern = r.host.toLowerCase();
    if (pattern === '*') return true;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1); // ".acme.internal"
      /**
       * `*.acme.internal` matches `api.acme.internal` AND `acme.internal` itself. A customer who
       * writes the wildcard means "this environment"; making them write the bare domain as a second
       * rule is the kind of papercut that ends with somebody writing `*`.
       */
      return h.endsWith(suffix) || h === suffix.slice(1);
    }
    return h === pattern;
  });
}

/**
 * One message on a `proxy` channel.
 *
 * DELIBERATELY THE SAME SHAPE AS `AutomationFrame` — head, chunks, end — because it is the same
 * problem: an HTTP exchange streamed over a frame-capped socket. Reusing the shape means one
 * chunking bug to find rather than two, and a reader who understands one understands the other.
 *
 * `req` carries an ABSOLUTE url rather than a path, which is the one real difference. An automation
 * request is replayed against a gateway the agent already knows the address of; a proxy request has
 * no such default — the destination IS the message, and it is what the client checks against its
 * allow rules before it dials anything.
 */
export type ProxyFrame =
  | { k: 'req'; method: string; url: string; headers: Record<string, string> }
  /**
   * A CONNECT: open a raw byte stream to `host:port` (ADR-0037, amended 2026-12-25). This is how an https:// target
   * crosses an HTTP proxy. The client checks its allow rules, dials, and answers `res` 200 once the
   * socket is open (or `err`); from then on `d` frames carry the stream's bytes in both directions
   * and `end` is a half-close. TLS is end to end between the device and the customer's host: no hop
   * in between sees plaintext or holds a certificate.
   */
  | { k: 'connect'; host: string; port: number }
  | { k: 'res'; status: number; headers: Record<string, string> }
  | { k: 'd'; b: string }
  | { k: 'end' }
  | { k: 'err'; message: string; code?: ProxyErrorCode };

/**
 * Why a proxied request did not happen, as a value rather than as prose.
 *
 * The device gets an HTTP status and a short body, and a person reading "502" learns nothing. These
 * separate the four cases that need different actions: fix your allow rules, start your tunnel,
 * check the host is up, or look at the size of what you sent.
 */
export type ProxyErrorCode = 'not_allowed' | 'no_tunnel' | 'unreachable' | 'too_large';

export function isProxyFrame(v: unknown): v is ProxyFrame {
  if (!v || typeof v !== 'object') return false;
  const f = v as Record<string, unknown>;
  switch (f.k) {
    case 'req':
      return typeof f.method === 'string' && typeof f.url === 'string'
        && typeof f.headers === 'object' && f.headers !== null;
    case 'connect':
      return typeof f.host === 'string' && f.host.length > 0 && f.host.length <= 255
        && typeof f.port === 'number' && Number.isInteger(f.port) && f.port >= 1 && f.port <= 65535;
    case 'res':
      return typeof f.status === 'number' && Number.isInteger(f.status)
        && typeof f.headers === 'object' && f.headers !== null;
    case 'd':
      return typeof f.b === 'string';
    case 'end':
      return true;
    case 'err':
      return typeof f.message === 'string';
    default:
      return false;
  }
}

/**
 * What the client says when it arrives, and what it is told back.
 *
 * The client names the tunnel and declares what it will reach; the control plane answers with what
 * it recorded. It ECHOES THE RULES rather than acknowledging silently, so the console and the
 * person who started the client are looking at the same list — a tunnel whose owner believes it is
 * narrower than it is, is the failure this exists to prevent.
 */
export interface TunnelHello {
  t: 'hello';
  /**
   * THE CREDENTIAL IS IN THE HELLO, not in an `Authorization` header, and that is forced rather
   * than chosen: Node's built-in `WebSocket` cannot set request headers, and the client is a
   * zero-dependency program a customer runs on their own machine. Putting it in the query string
   * was the other option and is worse — a URL is logged by every proxy between here and there.
   *
   * It is also the idiom this repo already uses. `/dp/*` authenticates in its `hello` frame for the
   * same reason (ADR-0008), so a socket that has connected but not yet said who it is, is an
   * existing state with an existing bound: a five-second timeout and nothing allocated until it
   * speaks.
   *
   * A tenant API key (`mfk_`). The org it belongs to is the org whose devices may route here, and
   * the client never names an org itself — architecture rule 4, on the path where getting it wrong
   * would let one tenant reach another's network.
   */
  key: string;
  name: string;
  allow: TunnelAllowRule[];
  /** For the console, so a person can tell two machines apart. Free text, never a credential. */
  client?: string;
}

export interface TunnelReady {
  t: 'ready';
  name: string;
  allow: TunnelAllowRule[];
}

/** The client's keepalive is the socket's own ping; this is the one message it may send unbidden. */
export interface TunnelBye {
  t: 'bye';
  reason?: string;
}

export type TunnelControlFrame = TunnelHello | TunnelReady | TunnelBye;

/* --- VENDORED REGION END ---------------------------------------------------------------------
 *
 * Everything BELOW is control-plane only. `TUNNEL_CAPABILITY` and `PROXY_CHUNK_BYTES` are read by
 * the API and the agent and never by the customer's client, so copying them would put definitions
 * in a published package that nothing there uses.
 */

/**
 * The capability a suite sets to route its device's traffic through a tunnel.
 *
 * A NAME, not a boolean. An org can hold several tunnels — one per developer laptop, one on a CI
 * runner — and "use the tunnel" is ambiguous the moment there are two. Naming it also means a suite
 * that asks for a tunnel nobody started gets an error saying which one, instead of a session that
 * silently cannot reach anything.
 */
export const TUNNEL_CAPABILITY = 'mfarm:tunnel';

/**
 * DEVICE SETTINGS FOR A SESSION (ADR-0064 §5, AI Explore E2.1): what a persona's phone is set to.
 *
 * Not called a "profile": that word already means a device CLASS here (`mfarm:deviceClass`, the
 * allocator's `profile`). Each setting was applied, read back and undone by a powerwash on the farm
 * before this was written (ADR-0064, "Measured").
 *
 * - `fontScale`: Settings' font size, 0.85 to 2.0.
 * - `theme`: the system's dark or light mode.
 * - `highContrast`: high-contrast text.
 * - `locale`: the APP's locale (Android 13+ per-app language), so it needs the session's app. The
 *   system locale cannot be set live on the farm's build.
 * - `screen`: another screen size and density, for a tablet-shaped device.
 */
export const DEVICE_SETTINGS_CAPABILITY = 'mfarm:deviceSettings';

export interface DeviceSettings {
  fontScale?: number;
  theme?: 'light' | 'dark';
  highContrast?: boolean;
  locale?: string;
  screen?: { width: number; height: number; density: number };
  /**
   * Where the device believes it is (ADR-0077). A Cuttlefish device takes it through its GNSS
   * proxy on the host; a phone through a test location provider. Undone at release on both.
   */
  location?: DeviceLocation;
  /**
   * The network the device is on (ADR-0078): a preset or numbers, shaped on the HOST side of the
   * device's own interfaces, so the guest cannot tell it from a slow network. Cleared at release.
   */
  network?: NetworkProfile;
  /**
   * Record the session's HTTP(S) traffic as a HAR (ADR-0079): the device is pointed at an on-host
   * proxy and trusts an MFARM capture CA until the session ends. Only `true`: capture stays on until
   * release, which is when the HAR is uploaded beside the logcat.
   */
  captureNetwork?: true;
}

/**
 * A network as the worker applies it. Always fully specified: a preset is expanded here, at the
 * edge, so the worker, the session record and the console all read the same numbers.
 *
 * `latencyMs` is ROUND TRIP added (half each way), the way Chrome DevTools and every competitor
 * state it. `none` removes shaping mid-session; a release removes it whatever was set.
 */
export interface NetworkProfile {
  name: NetworkPresetName | 'custom';
  downKbps: number;
  upKbps: number;
  latencyMs: number;
  jitterMs: number;
  lossPercent: number;
}

export type NetworkPresetName = 'none' | 'offline' | '2g' | '3g' | '4g' | 'lossy';

/**
 * The presets. 2G and 3G are Chrome DevTools' "2G" and "Fast 3G"; 4G is a typical LTE cell, not a
 * good one; `lossy` is usable bandwidth on a bad link — the case retries and timeouts are written for.
 */
export const NETWORK_PRESETS: Record<NetworkPresetName, NetworkProfile> = {
  none:    { name: 'none',    downKbps: 0,     upKbps: 0,    latencyMs: 0,   jitterMs: 0,  lossPercent: 0 },
  offline: { name: 'offline', downKbps: 0,     upKbps: 0,    latencyMs: 0,   jitterMs: 0,  lossPercent: 100 },
  '2g':    { name: '2g',      downKbps: 250,   upKbps: 50,   latencyMs: 300, jitterMs: 50, lossPercent: 0 },
  '3g':    { name: '3g',      downKbps: 1600,  upKbps: 750,  latencyMs: 150, jitterMs: 20, lossPercent: 0 },
  '4g':    { name: '4g',      downKbps: 12000, upKbps: 4000, latencyMs: 60,  jitterMs: 10, lossPercent: 0 },
  lossy:   { name: 'lossy',   downKbps: 4000,  upKbps: 1000, latencyMs: 100, jitterMs: 40, lossPercent: 5 },
};

/**
 * `"3g"`, `{ preset: "3g" }`, or numbers: `{ downKbps, upKbps, latencyMs?, jitterMs?, lossPercent? }`.
 * A 0 rate on a custom profile means unshaped in that direction, not stopped: "stopped" is `offline`.
 */
export function parseNetworkProfile(v: unknown): { network: NetworkProfile } | { error: string } {
  const names = Object.keys(NETWORK_PRESETS).join(', ');
  const preset = typeof v === 'string' ? v
    : v && typeof v === 'object' && !Array.isArray(v) && 'preset' in v ? (v as { preset: unknown }).preset : undefined;
  if (preset !== undefined) {
    if (typeof v === 'object' && Object.keys(v as object).length !== 1) return { error: 'network.preset takes no other fields' };
    if (typeof preset !== 'string' || !(preset.toLowerCase() in NETWORK_PRESETS)) return { error: `network preset must be one of ${names}` };
    return { network: { ...NETWORK_PRESETS[preset.toLowerCase() as NetworkPresetName] } };
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { error: `network must be a preset (${names}) or { downKbps, upKbps, latencyMs?, jitterMs?, lossPercent? }` };
  const o = v as Record<string, unknown>;
  const fields = ['downKbps', 'upKbps', 'latencyMs', 'jitterMs', 'lossPercent'];
  const extra = Object.keys(o).filter((k) => !fields.includes(k));
  if (extra.length) return { error: `network has unknown field ${extra.map((k) => JSON.stringify(k)).join(', ')}` };
  const num = (x: unknown, lo: number, hi: number) => typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi;
  if (!num(o.downKbps, 0, 1_000_000)) return { error: 'network.downKbps must be kilobits a second from 0 to 1000000' };
  if (!num(o.upKbps, 0, 1_000_000)) return { error: 'network.upKbps must be kilobits a second from 0 to 1000000' };
  if (o.latencyMs !== undefined && !num(o.latencyMs, 0, 10_000)) return { error: 'network.latencyMs must be milliseconds from 0 to 10000' };
  if (o.jitterMs !== undefined && !num(o.jitterMs, 0, 5_000)) return { error: 'network.jitterMs must be milliseconds from 0 to 5000' };
  if (o.lossPercent !== undefined && !num(o.lossPercent, 0, 100)) return { error: 'network.lossPercent must be a percentage from 0 to 100' };
  return { network: {
    name: 'custom',
    downKbps: Math.round(o.downKbps as number), upKbps: Math.round(o.upKbps as number),
    latencyMs: Math.round((o.latencyMs as number | undefined) ?? 0), jitterMs: Math.round((o.jitterMs as number | undefined) ?? 0),
    lossPercent: Math.round(((o.lossPercent as number | undefined) ?? 0) * 10) / 10,
  } };
}

/** A network in words. */
export function describeNetwork(n: NetworkProfile): string {
  if (n.name === 'none') return 'network unshaped';
  if (n.name === 'offline') return 'network offline';
  const rate = (k: number) => (k === 0 ? 'unlimited' : k >= 1000 ? `${Math.round(k / 100) / 10} Mbps` : `${k} kbps`);
  const bits = [`${rate(n.downKbps)} down`, `${rate(n.upKbps)} up`, `${n.latencyMs} ms`];
  if (n.lossPercent) bits.push(`${n.lossPercent}% loss`);
  return `network ${n.name === 'custom' ? '' : `${n.name.toUpperCase()} `}(${bits.join(', ')})`;
}

export interface DeviceLocation {
  /** Degrees, WGS 84. */
  latitude: number;
  longitude: number;
  /** Metres above sea level. Optional: absent keeps the device's default. */
  altitude?: number;
}

/** A location as asked for, or why it cannot be. Shared by `deviceSettings.location` and the location route. */
export function parseDeviceLocation(v: unknown): { location: DeviceLocation } | { error: string } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { error: 'location must be { latitude, longitude, altitude? }' };
  const o = v as Record<string, unknown>;
  const extra = Object.keys(o).filter((k) => !['latitude', 'longitude', 'altitude'].includes(k));
  if (extra.length) return { error: `location has unknown field ${extra.map((k) => JSON.stringify(k)).join(', ')}` };
  const num = (x: unknown, lo: number, hi: number) => typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi;
  if (!num(o.latitude, -90, 90)) return { error: 'location.latitude must be a number from -90 to 90' };
  if (!num(o.longitude, -180, 180)) return { error: 'location.longitude must be a number from -180 to 180' };
  if (o.altitude !== undefined && !num(o.altitude, -500, 9000)) return { error: 'location.altitude must be metres from -500 to 9000' };
  const round = (x: number) => Math.round(x * 1e6) / 1e6;
  return { location: {
    latitude: round(o.latitude as number), longitude: round(o.longitude as number),
    ...(o.altitude !== undefined ? { altitude: Math.round((o.altitude as number) * 10) / 10 } : {}),
  } };
}

const LOCALE_RE = /^[a-z]{2,3}(-[A-Z][a-z]{3})?(-(?:[A-Z]{2}|\d{3}))?$/;
const SETTING_KEYS = new Set(['fontScale', 'theme', 'highContrast', 'locale', 'screen', 'location', 'network', 'captureNetwork']);

/**
 * Settings as asked for, or why they cannot be. Strict, because a setting the worker silently
 * ignored would be a test of the wrong thing: an unknown key is an error, not a no-op.
 */
export function parseDeviceSettings(v: unknown): { settings: DeviceSettings } | { error: string } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { error: 'must be an object' };
  const o = v as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !SETTING_KEYS.has(k));
  if (unknown.length) return { error: `unknown setting ${unknown.map((k) => JSON.stringify(k)).join(', ')}; known: ${[...SETTING_KEYS].join(', ')}` };
  const out: DeviceSettings = {};
  if (o.fontScale !== undefined) {
    if (typeof o.fontScale !== 'number' || !(o.fontScale >= 0.85 && o.fontScale <= 2)) return { error: 'fontScale must be a number from 0.85 to 2.0' };
    out.fontScale = Math.round(o.fontScale * 100) / 100;
  }
  if (o.theme !== undefined) {
    if (o.theme !== 'light' && o.theme !== 'dark') return { error: 'theme must be "light" or "dark"' };
    out.theme = o.theme;
  }
  if (o.highContrast !== undefined) {
    if (typeof o.highContrast !== 'boolean') return { error: 'highContrast must be true or false' };
    out.highContrast = o.highContrast;
  }
  if (o.locale !== undefined) {
    if (typeof o.locale !== 'string' || !LOCALE_RE.test(o.locale)) return { error: 'locale must be a language tag such as "ar-EG" or "ja"' };
    out.locale = o.locale;
  }
  if (o.screen !== undefined) {
    const sc = o.screen as Record<string, unknown> | null;
    const int = (x: unknown, lo: number, hi: number) => Number.isInteger(x) && (x as number) >= lo && (x as number) <= hi;
    if (!sc || typeof sc !== 'object' || !int(sc.width, 320, 4096) || !int(sc.height, 320, 4096) || !int(sc.density, 120, 640)
      || Object.keys(sc).some((k) => !['width', 'height', 'density'].includes(k))) {
      return { error: 'screen must be { width, height, density }: whole pixels from 320 to 4096, and a density from 120 to 640' };
    }
    out.screen = { width: sc.width as number, height: sc.height as number, density: sc.density as number };
  }
  if (o.location !== undefined) {
    const loc = parseDeviceLocation(o.location);
    if ('error' in loc) return { error: loc.error };
    out.location = loc.location;
  }
  if (o.network !== undefined) {
    const net = parseNetworkProfile(o.network);
    if ('error' in net) return { error: net.error };
    out.network = net.network;
  }
  if (o.captureNetwork !== undefined) {
    if (o.captureNetwork !== true) return { error: 'captureNetwork can only be true: once on, it stays on until the session ends, when the HAR is kept' };
    out.captureNetwork = true;
  }
  if (!Object.keys(out).length) return { error: 'names no setting' };
  return { settings: out };
}

/**
 * The capabilities a device must declare to take these settings (ADR-0077). A location alone needs
 * only `location`, which a phone can have; a network needs `network-shaping` (ADR-0078); anything
 * else needs `device-settings`, which a phone cannot have.
 */
export function settingsCapabilities(s: DeviceSettings): Capability[] {
  const { location, network, captureNetwork, ...rest } = s;
  return [
    ...(Object.keys(rest).length ? ['device-settings' as const] : []),
    ...(location ? ['location' as const] : []),
    ...(network ? ['network-shaping' as const] : []),
    ...(captureNetwork ? ['network-capture' as const] : []),
  ];
}

/** Settings in words, for a session page, a share link and an error. */
export function describeDeviceSettings(s: DeviceSettings): string {
  const parts: string[] = [];
  if (s.fontScale !== undefined) parts.push(`font ${Math.round(s.fontScale * 100)}%`);
  if (s.theme) parts.push(`${s.theme} theme`);
  if (s.highContrast !== undefined) parts.push(s.highContrast ? 'high-contrast text' : 'normal-contrast text');
  if (s.locale) parts.push(`app language ${s.locale}`);
  if (s.screen) parts.push(`screen ${s.screen.width}\u00d7${s.screen.height} at ${s.screen.density} dpi`);
  if (s.location) parts.push(`location ${s.location.latitude}, ${s.location.longitude}`);
  if (s.network) parts.push(describeNetwork(s.network));
  if (s.captureNetwork) parts.push('network log (HAR)');
  return parts.join(', ');
}

/**
 * Raw bytes per proxied body chunk before base64 — the same number and the same reasoning as
 * `AUTOMATION_CHUNK_BYTES`, stated separately so changing one does not silently change the other.
 */
export const PROXY_CHUNK_BYTES = 512 * 1024;

/* --------------------------------------------------------------- why something failed (spec §18)
 *
 * WHY THIS EXISTS. A test that failed because the assertion was wrong and a test that "failed"
 * because somebody's foot caught the USB cable are the same row today: `status: 'failed'`, with
 * whatever WebDriver error the suite happened to catch in the text. So a run's failure count mixes
 * the product's problems with the farm's, and the number that is supposed to answer "is my app
 * broken" cannot be trusted to. §18 calls this essential, and it is right — a physical-device farm
 * that reports infrastructure as product defects teaches people to ignore red.
 *
 * TWO SOURCES, AND THEY KNOW DIFFERENT THINGS. That split is the whole design:
 *
 *   The SUITE knows whether an assertion failed or the app under test crashed. It is the only thing
 *   that knows, and it says so on `POST /sessions/:id/result`.
 *
 *   The FARM knows the adb connection dropped, Appium had to be restarted, the phone fell below a
 *   usable battery. The suite CANNOT know these — it sees a WebDriver call fail and nothing more —
 *   so the agent records them itself, as incidents against the session.
 *
 * NEITHER OVERWRITES THE OTHER, and that is deliberate. The tempting version reclassifies a failed
 * test as infrastructure when an incident overlaps it, and that is inference dressed as fact in
 * exactly the way migration 021 refuses to infer pass/fail: a test can genuinely fail an assertion
 * during a session that also had a cable glitch, and silently relabelling it hides a real defect.
 * So both are recorded and the console shows the correlation, which is a claim a person can weigh.
 */

/** The three buckets §18 asks for. `test` is the only one that is the product's fault. */
export const FAILURE_CLASSES = ['test', 'infrastructure', 'device-health'] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

/**
 * The specific reason, within its class.
 *
 * A closed list, because the point of this is aggregation — "how many runs did this farm lose to
 * USB last week" is unanswerable over free text. Unknown reasons from a newer agent are ignored
 * rather than rejected, the same rule as capabilities, so a new one can roll out worker-first.
 */
export const FAILURE_REASONS = {
  test: ['assertion-failure', 'application-crash'],
  infrastructure: [
    'adb-failure', 'appium-failure', 'device-disconnected', 'usb-failure',
    'agent-failure', 'network-failure',
    // The device REFUSED the install rather than failing at it — Play Protect's package verifier
    // rejecting an APK pushed over adb. It is infrastructure and not a test failure because the
    // suite never ran: nothing about the app was exercised, and reporting it as a test result
    // would blame the product for a setting on the phone. It has its own name rather than sharing
    // `adb-failure` because it is the one install failure with a specific, actionable remedy, and
    // it is common enough that "how many devices in this fleet cannot install anything" is a
    // question somebody will need answered.
    'install-blocked',
  ],
  'device-health': ['low-storage', 'low-battery', 'device-locked', 'device-unresponsive'],
} as const satisfies Record<FailureClass, readonly string[]>;

export type FailureReason = (typeof FAILURE_REASONS)[FailureClass][number];

/** Every reason, flattened — what a CHECK constraint and a body schema both need. */
export const ALL_FAILURE_REASONS: readonly string[] =
  Object.values(FAILURE_REASONS).flat();

/**
 * Which class a reason belongs to.
 *
 * Derived rather than stored alongside it, so the two cannot disagree. A caller that sends
 * `device-disconnected` with class `test` is not making a judgement call this system should
 * respect — it is sending a contradiction, and `classifyReason` is what the API checks it against.
 */
export function classifyReason(reason: string): FailureClass | undefined {
  for (const cls of FAILURE_CLASSES) {
    if ((FAILURE_REASONS[cls] as readonly string[]).includes(reason)) return cls;
  }
  return undefined;
}

/**
 * Is this failure the farm's fault rather than the product's?
 *
 * The question every report ultimately asks, in one place so the console, the run rollup and any
 * future alerting cannot each answer it slightly differently.
 */
export function isFarmFault(cls: FailureClass): boolean {
  return cls !== 'test';
}

/* --- VENDORED REGION START: apps/cli/src/wire.ts ---------------------------------------------
 *
 * THE SCREEN AS AN AGENT READS IT (ADR-0043). Copied into the CLI for `mfarm mcp`, and imported by
 * the API for the AI run engine — so an agent driving a device from a customer's IDE and the agent
 * MFARM runs itself see the same numbered list, and an index means the same element in both.
 *
 * WHY NOT HAND THE MODEL THE RAW `/source`. A UiAutomator2 hierarchy of an ordinary screen is
 * 30–80 KB of XML, almost all of it layout containers with no text, no id and no handler. Sent every
 * step it is most of the bill and it buries the twelve things on the screen a person could touch.
 * The compact list keeps an element only if it says something (text, label, id) or does something
 * (clickable, focusable), and gives each a stable index and a centre point to tap.
 *
 * TEXT, NOT AN XML LIBRARY, because the CLI ships zero dependencies. Both automation servers emit
 * one element per tag with double-quoted attributes and entity-escaped values, which a tag regex
 * reads correctly; the one trap is a `>` inside an attribute value, which is always escaped.
 */

/** One element an agent could read or touch. Coordinates are device pixels (Android) or points (iOS). */
export interface UiElement {
  /** Position in this list. Stable only for this snapshot of the screen. */
  index: number;
  /** Short class: `Button`, `EditText`, `StaticText`. */
  kind: string;
  text: string | null;
  /** Accessibility description (Android `content-desc`, iOS `label` when it differs from text). */
  label: string | null;
  /** Android `resource-id` or iOS `name`. */
  id: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  clickable: boolean;
  focused: boolean;
}

/** The element list is capped so a pathological screen (a 2,000-row list) cannot blow the budget. */
export const UI_TREE_MAX_ELEMENTS = 150;

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeXml(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, e: string) => {
    if (e.startsWith('#x')) return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith('#')) return String.fromCodePoint(parseInt(e.slice(1), 10));
    return XML_ENTITIES[e] ?? _m;
  });
}

/**
 * Parse a UiAutomator2 or XCUITest page source into the elements worth showing an agent.
 *
 * Android carries geometry as `bounds="[x1,y1][x2,y2]"`; iOS as separate `x`/`y`/`width`/`height`.
 * An element with no area, or one either server says is not displayed, is dropped — it cannot be
 * tapped, and listing it invites the model to try.
 */
export function parseUiTree(xml: string, max: number = UI_TREE_MAX_ELEMENTS): UiElement[] {
  const out: UiElement[] = [];
  const tag = /<([A-Za-z][\w.]*)\s([^<>]*?)\/?>/g;
  const attr = /([\w:-]+)="([^"]*)"/g;
  for (let m = tag.exec(xml); m && out.length < max; m = tag.exec(xml)) {
    const a: Record<string, string> = {};
    for (let am = attr.exec(m[2]!); am; am = attr.exec(m[2]!)) a[am[1]!] = decodeXml(am[2]!);
    attr.lastIndex = 0;

    let x: number, y: number, width: number, height: number;
    const b = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(a.bounds ?? '');
    if (b) {
      x = Number(b[1]); y = Number(b[2]);
      width = Number(b[3]) - x; height = Number(b[4]) - y;
    } else if (a.width !== undefined && a.height !== undefined) {
      x = Number(a.x ?? 0); y = Number(a.y ?? 0);
      width = Number(a.width); height = Number(a.height);
    } else {
      continue;
    }
    if (!(width > 0 && height > 0)) continue;
    if (a.displayed === 'false' || a.visible === 'false') continue;

    const ios = m[1]!.startsWith('XCUIElementType');
    const text = (ios ? a.value || a.label : a.text) || null;
    const labelRaw = (ios ? a.label : a['content-desc']) || null;
    const label = labelRaw && labelRaw !== text ? labelRaw : null;
    const id = (ios ? a.name : a['resource-id']) || null;
    const clickable = ios
      ? /Button|Cell|Link|TextField|SecureTextField|Switch|Tab|SearchField|Key$/.test(m[1]!)
      : a.clickable === 'true' || a['long-clickable'] === 'true';
    const focused = a.focused === 'true' || a.hasFocus === 'true';
    const focusable = a.focusable === 'true';
    // AN ID ALONE IS NOT ENOUGH. Found on the farm, 2026-09-24: the launcher's `content`, `launcher`,
    // `drag_layer` and `workspace` are full-screen containers that all carry resource ids, and the
    // first real tree led with five of them before the first thing a person could read or touch.
    // An element is kept for what it SAYS or DOES; the id is carried on the ones that qualify.
    if (!text && !label && !clickable && !focusable) continue;

    const cls = ios ? m[1]!.slice('XCUIElementType'.length) : (a.class ?? m[1]!);
    out.push({
      index: out.length,
      kind: cls.slice(cls.lastIndexOf('.') + 1),
      text, label, id, x, y, width, height, clickable, focused,
    });
  }
  return out;
}

/** The centre of an element — where a tap on it lands. */
export function uiElementCenter(e: UiElement): { x: number; y: number } {
  return { x: Math.round(e.x + e.width / 2), y: Math.round(e.y + e.height / 2) };
}

/**
 * One line per element, the form both agents are shown:
 * `[3] Button "Log in" id=login (540,1210 300x96) tap`
 */
export function formatUiTree(elements: UiElement[]): string {
  if (elements.length === 0) return '(no readable elements — the screen may be a canvas; use the screenshot)';
  return elements.map((e) => {
    const c = uiElementCenter(e);
    const parts = [`[${e.index}]`, e.kind];
    if (e.text) parts.push(JSON.stringify(e.text.length > 80 ? `${e.text.slice(0, 80)}…` : e.text));
    if (e.label) parts.push(`label=${JSON.stringify(e.label.slice(0, 80))}`);
    if (e.id) parts.push(`id=${e.id.slice(e.id.lastIndexOf('/') + 1)}`);
    parts.push(`(${c.x},${c.y} ${e.width}x${e.height})`);
    if (e.clickable) parts.push('tap');
    if (e.focused) parts.push('focused');
    return parts.join(' ');
  }).join('\n');
}

/* --- VENDORED REGION END ---------------------------------------------------------------------
 *
 * End of the UI tree region.
 */
