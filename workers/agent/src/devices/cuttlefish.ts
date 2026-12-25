import { instrumentOn, maestroAvailable, maestroOn } from '../native-runner.ts';
import { abiBridgeOf, nativeAbisOf } from '../abi.ts';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { readdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Capability, DeviceLocation, DeviceSettings, NetworkProfile } from '@mfarm/protocol';
import { applyShape, canShape, clearShape, presentTaps, shapeLeft, type PrivExec } from '../netshape.ts';
import { MitmCa } from '../mitm-ca.ts';
import { CaptureProxy } from '../capture-proxy.ts';
import { HarRecorder } from '../har.ts';
import { caInstallScript, caPresentArgs, GUEST_CA_PUSH, GUEST_CA_SCRIPT } from '../guest-ca.ts';

/**
 * Where a Cuttlefish guest is before anyone sets it: the fix its GNSS proxy reports at boot, read
 * from the lab's guests on 2026-12-25 (`dumpsys location`: gps 37.422001,-122.084061, alt 1.6).
 * A reset puts every device back here.
 */
export const CUTTLEFISH_DEFAULT_LOCATION = { latitude: 37.422001, longitude: -122.084061, altitude: 1.6 };
import { applyDeviceSettings, settingsLeftBehind } from '../device-settings.ts';
import type {
  DeviceBackend, DeviceControl, DeviceHealth, DeviceInfo, LogcatHandle, MediaSource,
  Recording, SignalChannel, SignalOptions,
} from '../device.ts';
import { openSignalChannel } from './operator.ts';
import type { DeviceProfile } from './profiles.ts';

/**
 * Cuttlefish backend — the target tier.
 *
 * Why this rather than the AVD emulator (the single largest change from the v1 plan):
 *   - headless by design; no display server, no desktop assumptions
 *   - ships a NATIVE WebRTC display and input stack, so there is no capture pipeline to bolt on and
 *     no host-side transcode in the media path
 *   - input arrives over the WebRTC data channel, which satisfies the "never shell out per event"
 *     rule by construction rather than by discipline
 *   - snapshot save/restore, which is what makes both fast reset and per-second billing work
 *
 * REQUIRES Linux with /dev/kvm. It cannot run on macOS at all, which is why AvdDevice exists.
 *
 * The cvd invocations below were verified end to end against cvd 1.55.1 on 2026-08-18 (lab VM,
 * n2-standard-16, AOSP build 16102939): cold boot 38s, snapshot restore 8s, snapshot 4.0 GB.
 * `spikes/bootstrap_cuttlefish.sh` pins that environment. HANDOFF.md issues 2, 11 and 12 record why
 * each flag is here — several are non-obvious and their absence produces errors that point
 * somewhere else entirely.
 */

/**
 * How recently a recording must have been written for it to count as a LIVE encoder (ADR-0032).
 *
 * Two minutes, against a file that is written continuously while recording. Generous enough that an
 * encoder on an idle device — which publishes very few frames — is still recognised, and far short
 * of anything a finished session would leave behind.
 *
 * This exists because `record_cvd stop` cannot answer the question. Measured on the farm
 * 2026-09-07: it prints "stop was successful" and exits 0 against an instance with no recorder, on
 * a host with no devices booted at all.
 */
const ORPHAN_EVIDENCE_MS = 2 * 60 * 1000;

export interface CuttlefishOptions {
  localId: string;
  instanceNum: number;
  /**
   * The `sudo` that runs `tc` and `ip` for network shaping (ADR-0078), always with `-n`. Tests point
   * it at a fake; a host without passwordless sudo simply does not declare `network-shaping`.
   */
  sudoPath?: string;
  /**
   * Where the network-capture CA lives on this host (ADR-0079). One CA per host, made on first
   * start; its key never leaves this directory. Default `~/.mfarm/capture-ca`.
   */
  captureDir?: string;
  /** The `openssl` that issues it. A host without one does not declare `network-capture`. */
  opensslPath?: string;
  /** How long a zygote restart may take before capture gives up. Tests shorten it. */
  zygoteRestartTimeoutMs?: number;
  /** Holds both the host tools (`bin/`) and the device images. cvd needs it named explicitly. */
  imageDir: string;
  /**
   * Where THIS device's snapshot is written and restored from — one directory per device, never
   * shared. Two devices pointed at one path restore each other's state, which is the tenant leak
   * `snapshot-reset` exists to prevent.
   *
   * Reset is unavailable without it, and a device that cannot reset is not schedulable
   * (`REQUIRED_FOR_TENANT_USE`). It was optional and never passed by anything until 2026-08-18, so
   * every device advertised a reset it would have thrown on.
   */
  snapshotDir?: string;
  webrtcPort?: number;
  /**
   * Where cvd's WebRTC operator answers. Loopback in every real deployment (ADR-0007) — this is the
   * signalling server a viewer is relayed to, and it is unauthenticated, so it must never be bound
   * anywhere a browser could reach it directly.
   */
  operatorUrl?: string;
  /**
   * How a device is returned to a clean state between tenants.
   *
   * `snapshot` (the default) restores in ~10s and is what makes per-second billing and fast
   * recycling work. `powerwash` returns the device to first boot in ~80s and is THE ONLY MODE WITH A
   * WORKING LIVE VIEW on this cvd build — see `powerwash()` for the measurement. A farm used
   * interactively wants powerwash; one used only for automation wants snapshot.
   */
  /** The Maestro CLI on this host (ADR-0080). Default `maestro` on PATH; absent, no `maestro` capability. */
  maestroPath?: string;
  resetMode?: 'snapshot' | 'powerwash';
  publicHost?: string;
  osVersion?: string;
  gpuMode?: 'guest_swiftshader' | 'none';
  /**
   * What this device is configured to look like — panel, density, RAM, cores, reported identity.
   *
   * OPTIONAL, AND THE ABSENT CASE IS LOAD-BEARING. A device with no profile produces byte-identical
   * cvd arguments to the ones this file produced before profiles existed, and keeps `cuttlefish` as
   * its model and 720x1280 as its panel. That is what lets `cf-3` and `cf-4` join a host without
   * `cf-1` and `cf-2` changing underneath a farm that is working (ADR-0016), and it is asserted
   * directly in cuttlefish.test.ts rather than left to inspection.
   *
   * Applies on COLD BOOT ONLY — see `coldBoot`.
   */
  profile?: DeviceProfile;
  /**
   * TEST SEAM — production leaves this unset and gets the real environment probe.
   *
   * `available()` is a hard platform check (Linux, /dev/kvm, cvd on PATH), so on any developer
   * machine the boot decision below could otherwise only be reviewed, never executed. The decision
   * is exactly the part worth testing: adopting a running device instead of creating a second one,
   * and restoring instead of cold booting.
   */
  probe?: () => Promise<{ ok: boolean; reason?: string }>;
  /** How long to wait for `sys.boot_completed`. 5 minutes by default; a cold boot measured 38s. */
  bootTimeoutMs?: number;
}

/** What `cvd fleet` says about one instance, reduced to the fields the boot decision needs. */
export interface FleetInstance {
  group?: string;
  status?: string;
  /**
   * `<HOME>/cuttlefish/instances/cvd-<n>`. Carried because it is the only place the group's HOME
   * appears, and a snapshot is only valid for the HOME it was taken under — see `snapshotIsStale`.
   */
  instanceDir?: string;
  /**
   * The serial adb knows this instance by, AS CVD REPORTS IT. Carried because it is not derivable:
   * older cvd connected instances as `0.0.0.0:<port>`, cvd 1.57 as `127.0.0.1:<port>` (D88), and
   * adb matches the string exactly. Absent when cvd does not report one.
   */
  adbSerial?: string;
}

/**
 * Locate this device in `cvd fleet` output.
 *
 * Deliberately tolerant. cvd's fleet JSON has changed shape across versions — flat arrays of
 * instances in the `launch_cvd` era, `{groups:[{group_name, instances:[…]}]}` since the instance
 * database — and the shape is NOT something this repo has verified beyond "it contains a status"
 * (HANDOFF.md issues 11, 12). So rather than assume a layout, walk the tree for an object that
 * identifies itself as ours and carry down the nearest enclosing `group_name` and `status`.
 *
 * Matching is on the adb serial or the webrtc device id, both of which we set or derive ourselves.
 * An unrecognisable document returns undefined, and the caller cold boots — which is exactly what
 * it did before any of this existed, so a parse miss is never worse than the old behaviour.
 */
export function findFleetInstance(
  fleetJson: string,
  match: { adbSerial: string; localId: string; instanceNum: number },
): FleetInstance | undefined {
  let doc: unknown;
  try { doc = JSON.parse(fleetJson); } catch { return undefined; }

  const walk = (node: unknown, group?: string, status?: string): FleetInstance | undefined => {
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = walk(child, group, status);
        if (hit) return hit;
      }
      return undefined;
    }
    if (node === null || typeof node !== 'object') return undefined;

    const obj = node as Record<string, unknown>;
    const g = typeof obj.group_name === 'string' ? obj.group_name : group;
    const s = typeof obj.status === 'string' ? obj.status : status;

    // Matched on the INSTANCE NUMBER first, because it is the only identifier cvd will not rewrite.
    // A restored group loses the `--webrtc_device_id` it was created with — after
    // `start --snapshot_path`, cf-1's group reported `cvd_1-1-1` — and the fleet document carries
    // `adb_port`, not the `adb_serial` this once matched on. With neither matching, the adopt path
    // stopped recognising a device that was sitting right there and `cvd create` answered
    // "New instance conflicts with existing instance". The names are kept as secondary evidence.
    const identifies = obj.adb_port === 6519 + match.instanceNum
      || obj.instance_name === String(match.instanceNum)
      || obj.adb_serial === match.adbSerial
      || obj.webrtc_device_id === match.localId
      || obj.instance_name === match.localId;
    if (identifies) {
      // Returned two ways rather than with an undefined field: a `deepStrictEqual` on the parser's
      // output counts an explicitly-undefined key as present, and older shapes genuinely lack it.
      const found: FleetInstance = typeof obj.instance_dir === 'string'
        ? { group: g, status: s, instanceDir: obj.instance_dir }
        : { group: g, status: s };
      if (typeof obj.adb_serial === 'string' && obj.adb_serial) found.adbSerial = obj.adb_serial;
      return found;
    }

    for (const value of Object.values(obj)) {
      const hit = walk(value, g, s);
      if (hit) return hit;
    }
    return undefined;
  };

  return walk(doc);
}

function run(bin: string, args: string[], cwd: string, timeoutMs = 300_000, env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { cwd, ...(env ? { env } : {}) });
    let out = '', err = '';
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`timeout: ${bin} ${args.join(' ')}`)); }, timeoutMs);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (c) => { clearTimeout(t); c === 0 ? resolve(out.trim()) : reject(new Error(`${bin} exited ${c}: ${err.trim()}`)); });
    p.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}

/**
 * `run`, but for a command whose output is bytes rather than text.
 *
 * Separate rather than a flag on `run` because the two differ in more than the return type: this one
 * must never touch the encoding, must not trim, and concatenates buffers instead of a string. A
 * screenshot that went through `run` would arrive as a UTF-8-mangled string and be unopenable.
 */
function runBinary(bin: string, args: string[], timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args);
    const chunks: Buffer[] = [];
    let err = '';
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`timeout: ${bin} ${args.join(' ')}`)); }, timeoutMs);
    p.stdout.on('data', (d: Buffer) => chunks.push(d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (c) => { clearTimeout(t); c === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`${bin} exited ${c}: ${err.trim()}`)); });
    p.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}

/**
 * How long one `adb install` may take before it is killed.
 *
 * Generous on purpose. A 100 MB APK onto a SwiftShader Cuttlefish is a slow push followed by a
 * dexopt pass that is entirely CPU-bound on the same cores doing the rendering, and a timeout that
 * fires mid-install leaves a half-installed package the next attempt has to reinstall anyway.
 */
const INSTALL_TIMEOUT_MS = 600_000;

/**
 * The cvd flags that make a device match its profile — and NO FLAGS AT ALL without one.
 *
 * The empty return is the contract `cf-1` and `cf-2` depend on. It is a separate function rather
 * than three inline ternaries precisely so that "an unprofiled device gets exactly what it always
 * got" is one assertable statement instead of a property of how three expressions happen to
 * evaluate (ADR-0016).
 *
 * `refresh_rate_hz` is pinned to 60 even for a 120Hz panel. docs/RENDER_BASELINE.md measures jank as
 * a share of frame intervals longer than 1.5 refresh periods, and SwiftShader rasterises on the CPU
 * — asking for 120 would report the renderer's ceiling as the app's jank, on every app.
 *
 * VERIFIED against cvd 1.55.1 on the lab VM, 2026-08-29, from `cvd create --help`:
 *
 *   --display0=VAL   width (required), height (required), dpi (default 320), refresh_rate_hz
 *                    (default 60). Documented example: --display=width=1440,height=900,dpi=480
 *   --cpus=VAL       virtual CPU count
 *   --memory_mb=VAL  total guest memory, MB
 *
 * `--displays_textproto` was the alternative spelling considered; `--display0` is the one that
 * exists, and cvd accepts `--display0` through `--display3` for multi-display devices.
 */
export function profileFlags(profile: DeviceProfile | undefined): string[] {
  if (!profile) return [];
  const { width, height, density } = profile.screen;
  return [
    `--display0=width=${width},height=${height},dpi=${density},refresh_rate_hz=60`,
    `--memory_mb=${profile.memoryMb}`,
    `--cpus=${profile.cpus}`,
  ];
}

/**
 * The IPv4 gateway a guest would send off-net traffic to, out of `ip route show table all`.
 *
 * SEPARATE AND EXPORTED so it can be tested against a REAL routing table rather than an imagined
 * one. The table that matters is not the tidy example: an Android guest carries several, and
 * Cuttlefish's includes `default dev dummy0` — the platform's "this network goes nowhere"
 * placeholder, which has no gateway at all. A parser that matched the bare word `default` would
 * take dummy0's line, find no address, and bind a proxy to nothing; one that took the first line
 * with an address is right by luck rather than by rule.
 *
 * So the rule is `default via <ipv4> dev`, and the first such line wins — on Cuttlefish there is
 * exactly one, and a guest with two ways off-net can be reached on either.
 */
export function defaultGatewayFrom(routeTable: string): string | undefined {
  return routeTable.match(/^\s*default via (\d{1,3}(?:\.\d{1,3}){3}) dev /m)?.[1];
}

export class CuttlefishDevice implements DeviceControl {
  readonly info: DeviceInfo;
  private readonly opts: Required<Pick<CuttlefishOptions, 'webrtcPort' | 'gpuMode'>> & CuttlefishOptions;
  /** Derived at construction, then replaced by whatever cvd reports (D88) — see `adoptAdbSerial`. */
  private adbSerial: string;
  /** Assigned by cvd at create time, parsed out of its output; needed as a selector afterwards. */
  private groupName?: string;
  /** Non-null exactly while `record_cvd` is recording this instance — see `startRecording`. */
  private recording?: { startedAt: number; before: Set<string> };

  constructor(opts: CuttlefishOptions) {
    this.opts = { webrtcPort: 8443, gpuMode: 'guest_swiftshader', ...opts };
    // cvd assigns adb ports sequentially from 6520 by instance number. The HOST part is cvd's choice
    // and has changed (D88), so this is only the starting guess: `findExisting` replaces it with the
    // serial cvd reports as soon as cvd reports one, before anything asks adb about the device.
    this.adbSerial = `0.0.0.0:${6519 + opts.instanceNum}`;
    this.info = {
      localId: opts.localId,
      platform: 'android',
      tier: 'cuttlefish',
      // The profile's model, or the tier's own name when there is none. `cuttlefish` is not a phone
      // anybody owns, which is the point of profiles — but it stays the honest answer for a device
      // that was not configured to be anything else.
      //
      // A PROFILED DEVICE REPORTS A MODEL IT IS NOT. That is ADR-0016's deliberate exception, and it
      // is only defensible because the console still tags every one of these VIRTUAL DEVICE and the
      // install preflight still refuses an APK this ABI cannot run. If either of those goes away,
      // this line becomes a plain lie with nothing holding it to account.
      model: opts.profile?.model ?? 'cuttlefish',
      osVersion: opts.osVersion ?? 'unknown',
      // `snapshot-reset` is NOT here, and its absence is the point. It is added by start() only
      // once a snapshot actually exists on disk — a capability is a claim about observed state, not
      // about configuration (the rule earned by AUTOMATION_ENDPOINT in HANDOFF.md). Advertising it
      // unconditionally is what made every device claim a reset that threw `no snapshotDir
      // configured`, which leaves it stuck in CLEANING forever because a restore that never
      // completes never reports completion.
      // `recording` USED TO BE HERE AND WAS NEVER IMPLEMENTED. Nothing in the worker started a
      // screenrecord, so the console correctly offered no control for it and the declaration was
      // simply a lie — the one place this codebase broke ADR-0003's rule that a capability is
      // observed state. `startRecording` exists now, so it comes BACK — but from
      // `refreshRecordingCapability()` on start(), which stats the recorder on disk, and never from
      // this list. A host package without `record_cvd` must not claim it.
      capabilities: [
        'screen-stream', 'input-datachannel',
        'app-install', 'logcat', 'screenshot', 'ui-hierarchy',
        // ADR-0080: `am instrument` needs nothing an installable device lacks.
        'instrumentation',
      ] as Capability[],
      // The panel this device actually boots with. Unlike `model` above, this is not a claim that
      // could be false: `coldBoot` passes these exact numbers to cvd, and the console divides by
      // them to map a click to a device coordinate — so a profile that lied here would simply make
      // the device untappable.
      screen: opts.profile?.screen ?? { width: 720, height: 1280, density: 320 },
      // ABSENT UNTIL THE DEVICE IS ASKED. `refreshAbis()` fills this in after boot from
      // `ro.product.cpu.abilist`, and undefined means "not yet observed", which the preflight reads
      // as "do not block".
      //
      // THIS WAS HARD-CODED TO `['x86_64', 'x86']` AND THAT WAS WRONG ON BOTH ENTRIES. The lab
      // image (AOSP 17, build 16102939) actually reports `x86_64,arm64-v8a`: no 32-bit x86 at all
      // — it is a 64-bit-only image with `ro.zygote=zygote64` — and arm64-v8a IS advertised, which
      // the guess denied. Caught on hardware 2026-08-29, by which point it would have made the
      // install preflight refuse arm64 builds the platform's own PackageManager accepts.
      //
      // The lesson is ADR-0003's, in the one place this file had quietly broken it: a capability is
      // observed state, not configuration. An ABI list is a claim about the guest, so it has to come
      // from the guest.
      abis: undefined,
      profile: opts.profile?.id,
      // Published, not just used internally. This class has always known the serial — every adb
      // call below uses it — but it never left the object, so the hub sent `cf-1` as `appium:udid`
      // and UiAutomator2 matched it against nothing (B3).
      adbSerial: this.adbSerial,
    };
  }

  static async available(): Promise<{ ok: boolean; reason?: string }> {
    if (process.platform !== 'linux') return { ok: false, reason: `Cuttlefish requires Linux; this is ${process.platform}` };
    const { access, readFile } = await import('node:fs/promises');
    try { await access('/dev/kvm'); } catch { return { ok: false, reason: '/dev/kvm missing — bare metal with virtualisation enabled is required' }; }
    try { await run('cvd', ['version'], process.cwd(), 10_000); } catch { return { ok: false, reason: 'cvd not on PATH; run spikes/bootstrap_cuttlefish.sh' }; }
    // Ubuntu 24.04 defaults this to 1, which denies CAP_SYS_ADMIN to the user namespaces crosvm
    // uses to sandbox each virtual device. crosvm then dies during VM setup while cvd cheerfully
    // reports "Starting" — and no Cuttlefish log names AppArmor, only dmesg does. Checking it here
    // converts a multi-hour debug into one line (HANDOFF.md known issue 12).
    try {
      const v = (await readFile('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8')).trim();
      if (v !== '0') return { ok: false, reason: 'kernel.apparmor_restrict_unprivileged_userns=1 blocks crosvm; set it to 0 (see spikes/bootstrap_cuttlefish.sh preflight)' };
    } catch { /* not an AppArmor kernel, or the knob does not exist — fine */ }
    return { ok: true };
  }

  /**
   * Bring the device up by the cheapest route that is correct, in this order:
   *
   *   already running   0s   adopt it
   *   stopped group     8s   `start --snapshot_path` (or a plain start with no snapshot)
   *   nothing yet      38s   `cvd create` — the only verb that builds a group from artifacts
   *
   * The measurements are B7's, on the lab VM. The first rung matters more than the numbers: an
   * agent restart used to run `cvd create` against a host whose device was already up, producing a
   * SECOND group rather than reattaching to the first. Nothing in the old code could reattach,
   * because `groupName` lived only in the process that created it.
   */
  async start(): Promise<void> {
    const avail = await (this.opts.probe ?? CuttlefishDevice.available)();
    if (!avail.ok) throw new Error(`cannot start Cuttlefish: ${avail.reason}`);

    const route = await this.bringUp();

    // THE SELECTOR IS NOT OPTIONAL ONCE THERE IS A SECOND DEVICE, AND ITS ABSENCE IS INVISIBLE
    // UNTIL THEN. `coldBoot` scrapes the group name out of cvd's output, which is a guess about a
    // format — and on 2026-08-18, running two devices for the first time, it turned out to be the
    // wrong guess: cf-1 worked all day because with one group cvd falls back to the only one there
    // is, and cf-2 failed its snapshot with `Multiple groups found. Narrow the selection with
    // selector arguments.` So take the name from `cvd fleet`, which reports structured data and is
    // already parsed for the adopt path, and treat the scrape as nothing more than a fast path.
    await this.resolveGroupName();

    // Before registration, deliberately: a device with no snapshot is not schedulable, so taking
    // one here is what turns a freshly bootstrapped host into a usable farm without a human running
    // a snapshot command by hand. Costs ~4 GB and a suspend/resume once per device, ever.
    // A GROUP THAT EXISTS IS NOT THE SAME AS A GROUP THAT WORKS, and until 2026-08-18 nothing here
    // could tell the two apart. Snapshot support is a BOOT-TIME property: a group booted without
    // the flags in `coldBoot` can never be suspended, so `cvd suspend` answers
    // `LauncherResponse::kError` and the device registers unschedulable — permanently, because
    // every later agent start finds the same group and restarts into it again. Seen on the lab VM
    // with a group left behind by a failed `create`: it restarted, booted, answered adb, and could
    // not snapshot, on every attempt.
    //
    // So a failed snapshot on a group this agent did not build is treated as evidence the group is
    // unusable, not as a property of the host: discard it and cold boot once. Bounded to a single
    // retry, and never attempted when we just created the group — a fresh group that cannot
    // snapshot is a real host problem (kernel, apparmor, disk) that rebuilding would only hide
    // behind a boot loop.
    // Checked on EVERY start, not just after a rebuild this agent did: the adopt path would
    // otherwise re-advertise a snapshot whose group was replaced while the agent was not running.
    const seen = await this.findExisting();
    if (await this.snapshotIsStale(seen?.instanceDir)) {
      await this.dropSnapshot(`it belongs to a group that no longer exists (${seen?.instanceDir})`);
    }

    // Before the branch, because start() has two exits and both must publish it.
    await this.refreshAbis();
    await this.refreshRecordingCapability();
    await this.refreshProxyCapability();
    await this.refreshLocationCapability();
    await this.refreshNetworkCapability();
    await this.refreshCaptureCapability();
    await this.refreshMaestroCapability();

    // In powerwash mode there is nothing to take and nothing to be stale: the reset is a first-boot
    // restore, so the whole snapshot apparatus below is skipped rather than kept warm for a path
    // that will never run. It also skips ~4 GB of disk and a minute of boot per device.
    if (this.opts.resetMode === 'powerwash') {
      await this.refreshResetCapability();
      this.info.osVersion = await run('adb', ['-s', this.adbSerial, 'shell', 'getprop', 'ro.build.version.release'], process.cwd(), 10_000)
        .catch(() => this.opts.osVersion ?? 'unknown');
      return;
    }

    let snapshotted = await this.ensureSnapshot();
    if (!snapshotted && route !== 'created') {
      console.warn(
        `[cuttlefish] ${this.info.localId}: ${route} group ${this.groupName} cannot snapshot — ` +
        'discarding it and cold booting once, because a group that cannot be reset is not schedulable',
      );
      await this.discardGroup();
      await this.coldBoot();
      await this.waitForBoot();
      await this.resolveGroupName();
      snapshotted = await this.ensureSnapshot();
    }
    if (!snapshotted) {
      console.error(`[cuttlefish] ${this.info.localId}: no snapshot, device will not be schedulable`);
    }
    await this.refreshResetCapability();

    // Cheap, and the control plane surfaces it per session; unknown here would be a silent gap.
    this.info.osVersion = await run('adb', ['-s', this.adbSerial, 'shell', 'getprop', 'ro.build.version.release'], process.cwd(), 10_000)
      .catch(() => this.opts.osVersion ?? 'unknown');
  }

  /**
   * `cvd create` — the cold path. 38s measured.
   *
   * ALSO THE ONLY PATH THAT APPLIES A PROFILE. `restoreSnapshot` and `restartExisting` pass no
   * device-configuration flags on purpose (see their comments): the configuration comes back out of
   * cvd's instance database, so geometry, RAM and cores are fixed at create time and cannot be
   * changed on a device that already exists.
   *
   * The operational consequence is worth stating where someone changing a profile will read it:
   * editing `profiles.ts` does nothing to a device already in cvd's database. That device has to be
   * created again. On this farm that means creating a NEW instance group — never `cvd reset`, which
   * takes down every other device on the host along with it.
   */
  private async coldBoot(): Promise<void> {
    // `create`, not `start`. cvd 1.x keeps an instance database and the verbs are not
    // interchangeable: create builds a new group from artifacts, start only restarts an existing
    // stopped one. On a fresh host start fails with "no devices present", which reads like a boot
    // failure but happens before anything boots.
    //
    // --host_path/--product_path are not optional either. cvd defaults both to $HOME rather than
    // the working directory, so without them it looks in $HOME/bin and reports that the host tools
    // are missing while they sit in imageDir.
    const out = await run('cvd', [
      'create',
      `--host_path=${this.opts.imageDir}`,
      `--product_path=${this.opts.imageDir}`,
      `--instance_nums=${this.opts.instanceNum}`,
      '--start_webrtc=true',
      `--webrtc_device_id=${this.info.localId}`,
      `--gpu_mode=${this.opts.gpuMode}`,
      // Snapshot support is a boot-time property, so it goes on every device whether or not this
      // one is ever snapshotted — a device booted without it cannot be made resettable later.
      '--enable_virtiofs=false',
      '--report_anonymous_usage_stats=n',
      ...profileFlags(this.opts.profile),
      '--daemon',
    ], this.opts.imageDir);
    // cvd names the group itself and prints "group:cvd_2|instance(s):2". Every later command needs
    // that name as a selector, because a host running more than one device has more than one group
    // and the unselected default is whichever cvd picks.
    this.groupName = /group:(\S+?)\|/.exec(out)?.[1];
  }

  /**
   * Get the device running by the cheapest correct route, and say which route it took — the caller
   * needs that to decide whether a later failure is the group's fault or the host's.
   *
   * The `restartExisting` failure path is the one worth explaining. cvd's instance database OUTLIVES
   * THE HOST: after a reboot the groups are still recorded, still carry the `start_time` from before
   * the reboot, and still count as active, while every process behind them is gone. `cvd fleet` says
   * `"status": "Unreachable"`, and `cvd start` refuses outright with `Selected instance group is
   * already started, use 'cvd create' to create a new one` — so the restore path cannot run and the
   * adopt path has nothing to adopt. Before this, that combination bricked the farm on every host
   * reboot until a human ran `cvd reset` by hand (verified on the lab VM, 2026-08-18).
   *
   * `cvd rm` scoped to the group is the repair, NOT `cvd reset`. Two reasons, both measured:
   *   * `cvd reset` is host-wide — it stops every device, so on a farm it would kill the tenants'
   *     sessions on every other device to fix one.
   *   * `cvd reset` also cleans the instance runtime dirs, and a snapshot pins the absolute HOME it
   *     was taken under (`snapshot_meta_info.json`). Clean those dirs and `create --snapshot_path`
   *     fails on a missing `logs/fetch.log`, which is to say the reset destroys the snapshots it was
   *     meant to rescue.
   * `cvd rm` leaves other groups running and does NOT delete an image supplied via `--host_path`.
   */
  private async bringUp(): Promise<'created' | 'adopted' | 'restarted'> {
    const existing = await this.findExisting();
    if (existing?.group) {
      this.groupName = existing.group;
      if (/running/i.test(existing.status ?? '') && await this.adbAlive()) {
        console.log(`[cuttlefish] ${this.info.localId}: adopting running group ${existing.group}`);
        return 'adopted';
      }
      try {
        await this.restartExisting();
        await this.waitForBoot();
        return 'restarted';
      } catch (e) {
        console.warn(
          `[cuttlefish] ${this.info.localId}: cannot restart group ${existing.group} ` +
          `(${(e as Error).message.split('\n')[0]}) — discarding it and cold booting`,
        );
        await this.discardGroup();
      }
    }
    await this.coldBoot();
    await this.waitForBoot();
    return 'created';
  }

  /**
   * Forget a group entirely, so the next `cvd create` builds a clean one — and throw away its
   * snapshot, because the snapshot cannot outlive it.
   *
   * A SNAPSHOT IS ONLY VALID FOR THE GROUP IT WAS TAKEN UNDER. `snapshot_meta_info.json` records an
   * absolute `HOME` (`/var/tmp/cvd/<uid>/<id>/home`), cvd generates a new `<id>` for every group it
   * creates, and restore copies the snapshot back into the HOME the FILE names rather than the one
   * the running group has. So a snapshot kept across a rebuild restores into a directory that no
   * longer exists and fails on a missing `logs/fetch.log`.
   *
   * Verified on the lab VM 2026-08-18, and the symptom is worth recognising: bring-up succeeds, the
   * device registers READY advertising `snapshot-reset`, the first session runs green, and then
   * every reset fails and the device is parked in CLEANING for good. That is the same
   * one-session-per-device failure as HANDOFF issue 16, arriving through a different door — which is
   * why the snapshot is dropped HERE, at the one place a group stops being the group its snapshot
   * belongs to, rather than anywhere it could be forgotten.
   *
   * Tolerant of failure on purpose: this only ever runs on a group already known to be unusable, and
   * the cold boot afterwards is the thing that actually has to work.
   */
  private async discardGroup(): Promise<void> {
    await run('cvd', this.sel('rm'), this.opts.imageDir, 120_000)
      .catch((e) => console.warn(`[cuttlefish] ${this.info.localId}: rm failed: ${(e as Error).message.split('\n')[0]}`));
    this.groupName = undefined;
    await this.dropSnapshot('the group it was taken under has been destroyed');
  }

  /**
   * Throw a snapshot away, and stop claiming the capability that depends on it.
   *
   * The capability half is not bookkeeping. Between here and the retake the device genuinely cannot
   * be reset, and a device that advertises `snapshot-reset` it cannot honour is one the control
   * plane will hand to a tenant and then fail to recycle — which parks it in CLEANING for good.
   */
  private async dropSnapshot(why: string): Promise<void> {
    const dir = this.opts.snapshotDir;
    if (!dir) return;
    console.warn(`[cuttlefish] ${this.info.localId}: discarding snapshot — ${why}`);
    const { rm } = await import('node:fs/promises');
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    this.info.capabilities = this.info.capabilities.filter((c) => c !== 'snapshot-reset');
  }

  /**
   * Is the snapshot on disk bound to a HOME the current group does not have?
   *
   * `cvd` restores a snapshot into the absolute HOME recorded in its own `snapshot_meta_info.json`,
   * NOT into the HOME of the group being restored, and it mints a fresh HOME for every group it
   * creates. So any snapshot that outlives its group restores into a directory that is no longer
   * there and fails on a missing `logs/fetch.log`.
   *
   * `discardGroup` covers the rebuilds this agent performs itself. This covers every other way the
   * two can drift apart — an operator running `cvd rm`, a `cvd reset`, a group rebuilt by a version
   * of this agent that did not know to drop it — because the next agent start ADOPTS the running
   * group and would otherwise re-advertise the stale snapshot without ever touching it.
   *
   * Unrecognised or absent metadata returns false. A snapshot is expensive and a false positive
   * destroys a good one, so this only ever acts on a HOME it has actually read and compared.
   */
  private async snapshotIsStale(instanceDir?: string): Promise<boolean> {
    const dir = this.opts.snapshotDir;
    if (!dir || !instanceDir) return false;
    const { readFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const raw = await readFile(join(dir, 'snapshot_meta_info.json'), 'utf8').catch(() => '');
    if (!raw) return false;
    let home: unknown;
    try { home = (JSON.parse(raw) as Record<string, unknown>).HOME; } catch { return false; }
    if (typeof home !== 'string') return false;
    // instance_dir is `<HOME>/cuttlefish/instances/cvd-<n>`.
    const [current] = instanceDir.split('/cuttlefish/instances/');
    if (!current || current === instanceDir) return false;
    return current !== home;
  }

  /**
   * THE SELECTOR IS NOT OPTIONAL ONCE THERE IS A SECOND DEVICE, AND ITS ABSENCE IS INVISIBLE UNTIL
   * THEN. `coldBoot` scrapes the group name out of cvd's output, which is a guess about a format —
   * and on 2026-08-18, running two devices for the first time, it turned out to be the wrong guess:
   * cf-1 worked all day because with one group cvd falls back to the only one there is, and cf-2
   * failed its snapshot with `Multiple groups found. Narrow the selection with selector arguments.`
   * So take the name from `cvd fleet`, which reports structured data and is already parsed for the
   * adopt path, and treat the scrape as nothing more than a fast path.
   */
  private async resolveGroupName(): Promise<void> {
    if (this.groupName) return;
    this.groupName = (await this.findExisting())?.group;
    if (!this.groupName) {
      console.error(
        `[cuttlefish] ${this.info.localId}: cvd did not name its group and fleet does not list this ` +
        'device — every later cvd command will be unselected, which fails outright on a host with ' +
        'more than one device.',
      );
    }
  }

  /**
   * Restart a group cvd already knows about. With a snapshot this is the 8s path; without one it is
   * a plain restart, which is still cheaper than building a second group beside the first.
   *
   * No --gpu_mode or --enable_virtiofs here: on the snapshot path the device configuration comes
   * back out of the snapshot and passing them again is a good way to get a confusing failure, and
   * on the plain path the group already carries what it was created with.
   */
  private async restartExisting(): Promise<void> {
    const snapshot = await this.snapshotOnDisk();
    /**
     * A PLAIN RESTART DOES NOT REMEMBER THE DISPLAY. Measured on the lab VM 2026-08-29: cf-3, booted
     * and running at 1440x3120 @ 600, came back from `cvd start --daemon` at 720x1280 @ 320 — the
     * image default. So the standing comment that "the device configuration comes back out of cvd's
     * instance database" holds for the SNAPSHOT path and not for this one, and a profiled device
     * silently loses its panel on any restart: a host reboot, or a worker restart that finds the
     * group stopped.
     *
     * The registered MODEL survives, because that is worker configuration rather than cvd state. The
     * combination is the worst possible one to debug — a device the console still names and draws as
     * an MFARM X1 Pro while actually rendering at 720x1280.
     *
     * `cvd start` accepts the same display flags as `cvd create` (verified in `cvd start --help`),
     * so the fix is to stop omitting them.
     *
     * NOT added to the snapshot branch: a restore takes its configuration from the snapshot, and
     * passing flags that disagree with what was captured is how you get a device whose framebuffer
     * and guest disagree about its own size.
     */
    const args = snapshot
      ? this.sel('start', `--snapshot_path=${snapshot}`, '--daemon')
      : this.sel('start', ...profileFlags(this.opts.profile), '--daemon');
    console.log(`[cuttlefish] ${this.info.localId}: restarting ${this.groupName}${snapshot ? ' from snapshot' : ' (no snapshot yet)'}`);
    await run('cvd', args, this.opts.imageDir, 120_000);
  }

  /** Ask cvd what it already has. A failure here means "nothing", never a thrown start. */
  private async findExisting(): Promise<FleetInstance | undefined> {
    const out = await run('cvd', ['fleet'], this.opts.imageDir, 30_000).catch(() => '');
    if (!out) return undefined;
    const found = findFleetInstance(out, {
      adbSerial: this.adbSerial,
      localId: this.info.localId,
      instanceNum: this.opts.instanceNum,
    });
    this.adoptAdbSerial(found);
    return found;
  }

  /**
   * Believe cvd about the serial, over our derivation (D88). Every adb call, the boot wait and the
   * `appium:udid` the hub sends use it, and adb matches it as an exact string — so a device under
   * `127.0.0.1:6520` asked about as `0.0.0.0:6520` is "not found", and the agent restarted, then
   * discarded, then cold booted a device that had booted in 43 seconds. Published on `info` too,
   * because registration carries it to the hub.
   */
  private adoptAdbSerial(found: FleetInstance | undefined): void {
    if (!found?.adbSerial || found.adbSerial === this.adbSerial) return;
    console.log(`[cuttlefish] ${this.info.localId}: cvd reports adb serial ${found.adbSerial} (derived ${this.adbSerial})`);
    this.adbSerial = found.adbSerial;
    this.info.adbSerial = found.adbSerial;
  }

  private async adbAlive(): Promise<boolean> {
    return await run('adb', ['-s', this.adbSerial, 'shell', 'getprop', 'sys.boot_completed'], process.cwd(), 5_000)
      .then((v) => v === '1')
      .catch(() => false);
  }

  /** Selector flags go BEFORE the verb: `cvd --group_name=X suspend`, not `cvd suspend --group_name=X`. */
  private sel(...verb: string[]): string[] {
    return this.groupName ? [`--group_name=${this.groupName}`, ...verb] : verb;
  }

  private async waitForBoot(timeoutMs = this.opts.bootTimeoutMs ?? 300_000): Promise<void> {
    // After a create, restart or restore, cvd knows the serial before adb does. Ask once, so the
    // loop below polls the serial the device will actually appear under (D88).
    await this.findExisting();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const out = await run('adb', ['-s', this.adbSerial, 'shell', 'getprop', 'sys.boot_completed'], process.cwd(), 5_000);
        if (out === '1') { await this.makeUsable(); return; }
      } catch { /* not up yet */ }
      await sleep(1000);
    }
    throw new Error(`instance ${this.opts.instanceNum} did not boot within ${timeoutMs}ms`);
  }

  /**
   * Leave a freshly booted device on its launcher rather than on the keyguard.
   *
   * FOUND ON REAL HARDWARE, 2026-08-19, and only by looking at a screenshot. A cold-booted
   * Cuttlefish device sits on the lock screen. `launch` still reported DONE — `monkey` resolves the
   * launcher activity, injects the intent and exits 0, and the activity genuinely does start behind
   * the keyguard — so the control plane was telling the truth about what it did while the user saw a
   * clock. That is the exact failure shape this codebase treats as a lie: an action that confirms
   * while nothing observable happened.
   *
   * It is not specific to `launch`. A screenshot, a video, the future live view and any Appium
   * session that does not itself dismiss the keyguard all see the same lock screen, which is why
   * this lives in the one place every bring-up path funnels through rather than in `launchApp`.
   *
   * `stayon true` is the half that keeps it fixed: dismissing once is undone by the next screen
   * timeout, and a device that re-locks after ten minutes of a long suite is worse than one that was
   * never unlocked, because the failure moves around.
   *
   * BEST EFFORT, DELIBERATELY. Every command here is cosmetic relative to "did this device boot",
   * and none of them may turn a booted device into a failed one — a farm of two cannot afford to
   * lose a device to a keyevent. AOSP Cuttlefish has no lock credential set, so `dismiss-keyguard`
   * is a swipe rather than an unlock; a device that ever gets a real PIN needs a different answer.
   */
  private async makeUsable(): Promise<void> {
    const attempts: string[][] = [
      ['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'],
      ['shell', 'wm', 'dismiss-keyguard'],
      ['shell', 'svc', 'power', 'stayon', 'true'],
    ];
    for (const args of attempts) {
      await run('adb', ['-s', this.adbSerial, ...args], process.cwd(), 10_000)
        .catch(() => { /* cosmetic; a booted device stays booted */ });
    }
  }

  async stop(): Promise<void> {
    await run('cvd', this.sel('stop'), this.opts.imageDir, 60_000)
      .catch(() => { /* already stopped */ });
  }

  /**
   * Capture the golden image this device resets to. Run once per image, after the device has booted
   * and been brought to whatever state a session should start from.
   *
   * The suspend/resume pair is mandatory: `snapshot_take` on a running device is refused outright
   * with "The device is not suspended, and snapshot cannot be taken". Resume is non-destructive —
   * the device is still booted afterwards — so this is safe to call on a device about to be used.
   *
   * Measured: ~4.0 GB per snapshot, which is per device image rather than per device, but still the
   * sizing constraint once the fleet keeps several Android versions warm.
   */
  async takeSnapshot(): Promise<void> {
    const path = this.snapshotPath();
    await run('cvd', this.sel('suspend'), this.opts.imageDir, 120_000);
    try {
      await run('cvd', this.sel('snapshot_take', `--snapshot_path=${path}`), this.opts.imageDir, 300_000);
    } finally {
      // Resume even if the take failed, otherwise the device is left suspended and every later
      // health probe times out with nothing explaining why.
      await run('cvd', this.sel('resume'), this.opts.imageDir, 120_000).catch(() => {});
    }
    // The device just became resettable, so say so. Called on the first-boot path before
    // registration, and again by hand whenever a new golden image is captured.
    await this.refreshResetCapability();
  }

  /**
   * Restore to the snapshot. Measured at 8s against a 38s cold boot — the ~4.75x that per-session
   * device recycling is predicated on.
   *
   * `start`, not `create`, and that is consistent with start() above rather than a contradiction:
   * `cvd stop` leaves the group in the database as Stopped, and start is the verb for an existing
   * group. No --gpu_mode or --enable_virtiofs here either; the device configuration comes back out
   * of the snapshot, and passing them again is a good way to get a confusing failure.
   */
  async resetToSnapshot(): Promise<void> {
    await this.beforeReset();
    if (this.opts.resetMode === 'powerwash') await this.powerwash();
    else {
      const path = this.snapshotPath();
      await run('cvd', this.sel('stop'), this.opts.imageDir, 60_000).catch(() => { /* already stopped */ });
      await run('cvd', this.sel('start', `--snapshot_path=${path}`, '--daemon'), this.opts.imageDir, 120_000);
      await this.waitForBoot(60_000);
    }
    // HOST-SIDE STATE OUTLIVES THE GUEST (ADR-0077). The GNSS proxy is a host process and a
    // powerwash does not restart it, so the last session's location would still be the next one's.
    await this.restoreLocation();
    // The same for a network shape (ADR-0078): it is on the host's taps, which no guest reset touches.
    await this.clearNetwork();
  }

  /**
   * The capture proxy is a host process and the CA a guest mount (ADR-0079). The proxy is stopped
   * and the guest's proxy setting cleared BEFORE the reset; the reset (a reboot either way) drops
   * the CA's mounts, and `captureLeft` reads that back.
   */
  private async beforeReset(): Promise<void> {
    await this.stopCapture();
  }

  /**
   * Reset by returning the device to first-boot state, instead of restoring a snapshot.
   *
   * SLOWER AND THE ONLY OPTION FOR A LIVE VIEW, which is the whole reason it exists. Measured on the
   * lab box 2026-08-19: a snapshot-restored Cuttlefish completes the WebRTC negotiation, sends an
   * audio track, and publishes NO DISPLAY — so there is no video at all. A cold-booted one streams
   * at ~49 fps over the same path. Re-taking the snapshot from a device whose display was working
   * did not help; the restore itself is what loses it. So the two headline properties of this tier —
   * a 10s recycle and a live screen — cannot both be had from a restore on this cvd build.
   *
   * `cvd powerwash` is documented as "functionally equivalent to removing the device and creating it
   * again, but more efficient", and it leaves the group intact — which matters, because rebuilding a
   * group invalidates its snapshot (that path is a boot loop, not a reset).
   *
   * The tenant guarantee is unchanged and is the reason this still counts as `snapshot-reset`: the
   * next tenant gets first-boot state, with the previous tenant's apps, accounts and data gone.
   */
  private async powerwash(): Promise<void> {
    // Generous, and matched to cvd's own default: this is a full boot, not a restore. The device is
    // already out of the schedulable pool while it runs, so the cost of waiting is bounded.
    await run('cvd', this.sel('powerwash'), this.opts.imageDir, 600_000);
    await this.waitForBoot(120_000);
  }

  /**
   * A POWERWASH TAKES GUEST STATE WITH IT, AND THAT IS NOW FINE — but it was not always, and the
   * measurement is worth keeping because it is the trap anyone re-introducing guest edits will hit.
   *
   * Until ADR-0017 a profiled device also wrote build properties into the guest, so that it reported
   * `ro.product.model = SM-S938B`. Measured on the lab VM 2026-08-29, directly after a powerwash:
   *
   *     ro.product.model         Cuttlefish x86_64 phone 64-bit only   (was SM-S938B)
   *     ro.product.manufacturer  Google                                (was samsung)
   *     wm size / wm density     1080x2340 / 450                       (unchanged)
   *
   * GEOMETRY SURVIVES A POWERWASH AND GUEST EDITS DO NOT, because geometry is a boot flag in cvd's
   * instance database while the properties lived in an overlayfs on `/mnt/scratch` that the wipe
   * clears. Re-applying them cost two reboots on every reset — ~100s against ~40s — and that whole
   * cost went away with the spoofing.
   *
   * The rule to carry forward: anything a profile needs must be a BOOT FLAG, not a guest edit.
   * A guest edit has to be re-applied after every reset, and this farm runs
   * `CF_RESET_MODE=powerwash`.
   */

  private snapshotPath(): string {
    if (!this.opts.snapshotDir) {
      throw new Error(`no snapshotDir configured for ${this.info.localId}; snapshot reset is unavailable`);
    }
    return this.opts.snapshotDir;
  }

  /**
   * The snapshot directory if it is configured AND actually holds a snapshot, else undefined.
   *
   * Existence is not enough — `cvd snapshot_take` creates the directory before it fills it, so an
   * empty one is the signature of a take that failed, and restoring from it would fail at the point
   * where the failure costs a tenant's session rather than here.
   */
  private async snapshotOnDisk(): Promise<string | undefined> {
    // POWERWASH MODE IGNORES SNAPSHOTS ENTIRELY, and this one line is what makes that true rather
    // than aspirational. Without it `CF_RESET_MODE=powerwash` changed only how a device is RESET
    // and left `restartExisting()` free to boot from a snapshot still sitting on disk from before
    // the mode was set — so the farm came up restored, published no display, and the live view was
    // gone for exactly the reason the mode exists to avoid. Caught on the box, not in review.
    if (this.opts.resetMode === 'powerwash') return undefined;
    const dir = this.opts.snapshotDir;
    if (!dir) return undefined;
    const { readdir } = await import('node:fs/promises');
    const entries = await readdir(dir).catch(() => [] as string[]);
    return entries.length > 0 ? dir : undefined;
  }

  /**
   * Take the golden snapshot if this device does not have one yet.
   *
   * A failure is reported, never thrown. The consequence is already carried by
   * `refreshResetCapability` below — no snapshot means no `snapshot-reset`, which means the control
   * plane will not schedule tenant sessions onto this device. Throwing instead would take down a
   * worker that is otherwise fine, and hide a device that is genuinely usable for everything except
   * multi-tenant recycling. The boolean exists so `start` can tell "this group cannot snapshot"
   * (rebuild it) from "this host cannot snapshot" (rebuilding would be a boot loop).
   */
  private async ensureSnapshot(): Promise<boolean> {
    const dir = this.opts.snapshotDir;
    // No snapshot directory configured is a deliberate choice, not a failure: the device simply is
    // not resettable. Report success so `start` does not rebuild a group over a setting.
    if (!dir) return true;
    if (await this.snapshotOnDisk()) return true;
    const { mkdir, rm } = await import('node:fs/promises');
    const { dirname } = await import('node:path');
    try {
      await mkdir(dirname(dir), { recursive: true });
      console.log(`[cuttlefish] ${this.info.localId}: taking first snapshot into ${dir} (~4 GB, once)`);
      await this.takeSnapshot();
      return true;
    } catch (e) {
      console.error(`[cuttlefish] ${this.info.localId}: snapshot failed: ${(e as Error).message.split('\n')[0]}`);
      // A take that fails partway leaves a NON-EMPTY directory, and `snapshotOnDisk` reads any
      // content as a usable snapshot. Left in place it would be advertised as `snapshot-reset` and
      // then fail at the point where the cost is a tenant's session instead of a boot.
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      return false;
    }
  }

  /**
   * Advertise `snapshot-reset` when, and only when, there is a way to reset to a clean state.
   *
   * The capability's NAME says snapshot and its MEANING is "this device can be handed to a second
   * tenant" — `REQUIRED_FOR_TENANT_USE` is what reads it. Powerwash satisfies that meaning exactly:
   * the next tenant gets first-boot state. Withholding the capability in powerwash mode would make
   * every device unschedulable for the sake of a word.
   */
  /**
   * Read the guest's own ABI list. Called once the device answers adb.
   *
   * Failure leaves `abis` undefined rather than guessing or emptying it, and the difference matters:
   * the control plane reads an empty list as "this device executes nothing" and would block every
   * install on it, while undefined means "nobody looked" and blocks none.
   *
   * WHAT THIS LIST DOES AND DOES NOT TELL YOU. It is exactly what PackageManager matches an APK's
   * `lib/<abi>/` entries against, so it is the right input for deciding whether an install will be
   * ACCEPTED. It is not a promise that the code will RUN — see HANDOFF known issue 34, where this
   * image advertises arm64-v8a with no translation layer behind it.
   */
  private async refreshAbis(): Promise<void> {
    try {
      const out = await run('adb', ['-s', this.adbSerial, 'shell', 'getprop', 'ro.product.cpu.abilist'],
        process.cwd(), 15_000);
      const abis = out.trim().split(',').map((a) => a.trim()).filter(Boolean);
      if (abis.length) this.info.abis = abis;
      if (!abis.length) return;
      // WHICH OF THOSE ACTUALLY RUN (D128). Read separately so a failure here costs only this half:
      // the accepted list above is still right, and an unknown native list blocks nothing.
      const prop = (name: string) => run('adb', ['-s', this.adbSerial, 'shell', 'getprop', name], process.cwd(), 15_000)
        .then((o) => o.trim(), () => undefined);
      const primary = await prop('ro.product.cpu.abi');
      const native = nativeAbisOf(primary, abis);
      const bridge = native ? await prop('ro.dalvik.vm.native.bridge') : undefined;
      // Both or neither: a native list published beside an unread bridge would claim "no
      // translation" on a device nobody asked, and that claim refuses installs.
      if (native && bridge !== undefined) {
        this.info.nativeAbis = native;
        this.info.abiBridge = abiBridgeOf(bridge);
      }
    } catch {
      // Leave it undefined. A device that cannot answer getprop has bigger problems, and they will
      // surface somewhere that can say more than this can.
    }
  }

  /**
   * Can this guest be pointed at a proxy on its host, and where is its host? (ADR-0037.)
   *
   * OBSERVED, NEVER CONFIGURED — the rule this file has broken twice and documents both times. The
   * capability is declared only when the guest actually answers with a gateway, because the whole
   * value of declaring it is that a session naming `mfarm:tunnel` is refused a device that cannot
   * serve it rather than allocated one that silently reaches nothing.
   *
   * Cached, because it is read on every beat that turns a proxy on and the answer is a property of
   * how cvd wired this instance. Cleared by `start()` alone, which is also the only thing that can
   * change it: a reset restores guest state, not the tap this VM is plugged into.
   */
  private async refreshProxyCapability(): Promise<void> {
    this.gatewayCache = undefined;
    const gw = await this.proxyHost().catch(() => undefined);
    const has = this.info.capabilities.includes('network-proxy' as Capability);
    if (gw && !has) this.info.capabilities = [...this.info.capabilities, 'network-proxy' as Capability];
    if (!gw && has) {
      this.info.capabilities = this.info.capabilities.filter((c) => c !== 'network-proxy');
    }
  }

  private gatewayCache?: string;

  /**
   * The host address THIS guest reaches its host on — read from the guest's own routing table.
   *
   * ASKED RATHER THAN COMPUTED. cvd gives every instance its own /30 with the host on the other
   * end (`cf-1` sits on 192.168.97.2 with the host at .1, `cf-2` on .6 with the host at .5), so the
   * arithmetic `192.168.97.(4N-3)` is correct today and is a silent timeout the day cvd renumbers.
   * The guest already knows the answer; asking it costs one adb call per boot.
   *
   * `default via X dev Y` and not merely `default`: the guest also carries a `default dev dummy0`
   * with no gateway, which is Android's "this network goes nowhere" placeholder. Matching the bare
   * word would bind the proxy to nothing at all.
   */
  async proxyHost(): Promise<string | undefined> {
    if (this.gatewayCache) return this.gatewayCache;
    const out = await run('adb', ['-s', this.adbSerial, 'shell', 'ip', 'route', 'show', 'table', 'all'],
      process.cwd(), 15_000);
    const gw = defaultGatewayFrom(out);
    if (gw) this.gatewayCache = gw;
    return gw;
  }

  /**
   * Point this guest's HTTP traffic at `host:port`, or clear it.
   *
   * `settings put global http_proxy` IS THE WHOLE MECHANISM, and it is the one link in ADR-0037's
   * path that had never been run against a real guest. Verified on the lab 2026-09-12: an app's
   * request arrives at the host listener as an absolute-URL proxy request, which is exactly the
   * shape `DeviceProxy` parses.
   *
   * `:0` CLEARS IT — that is AOSP's own sentinel for "no proxy", written by the Settings app and
   * read by `ConnectivityService`. Deleting the key instead leaves stacks that cached the old value
   * with no change to notice.
   *
   * ALREADY-RUNNING APPS DO NOT ALL NOTICE. Android broadcasts the change and WebView and the
   * platform HTTP stack pick it up, but an app holding its own OkHttp client with a proxy resolved
   * at construction keeps the old one. The agent applies this BEFORE a session's app is launched,
   * which is the case that matters; a suite that changes tunnels mid-session does not exist.
   */
  async setHttpProxy(value: string | null): Promise<void> {
    await run('adb',
      ['-s', this.adbSerial, 'shell', 'settings', 'put', 'global', 'http_proxy', value ?? ':0'],
      process.cwd(), 15_000);
  }

  private async refreshResetCapability(): Promise<void> {
    const has = this.opts.resetMode === 'powerwash' || Boolean(await this.snapshotOnDisk());
    const listed = this.info.capabilities.includes('snapshot-reset');
    if (has && !listed) this.info.capabilities = [...this.info.capabilities, 'snapshot-reset'];
    if (!has && listed) this.info.capabilities = this.info.capabilities.filter((c) => c !== 'snapshot-reset');
    // Device settings only where a reset is MEASURED to undo them: powerwash (ADR-0064, "Measured").
    // A snapshot restore was not measured, so a snapshot-mode device does not offer them yet.
    const settings = this.opts.resetMode === 'powerwash';
    const offered = this.info.capabilities.includes('device-settings');
    if (settings && !offered) this.info.capabilities = [...this.info.capabilities, 'device-settings'];
    if (!settings && offered) this.info.capabilities = this.info.capabilities.filter((c) => c !== 'device-settings');
  }

  /* ------------------------------------------------------------------ location (ADR-0077) */

  /**
   * Where the location is: `default` once the device was put back at its own, `set` while a session
   * holds one, `unknown` when a write failed and nobody can say. Only `default` passes a reset.
   */
  private locationState: 'default' | 'set' | 'unknown' = 'unknown';

  /** `cvd_update_location` ships in the cvd host package, beside `record_cvd`. */
  private updateLocationPath(): string {
    return join(this.opts.imageDir, 'bin', 'cvd_update_location');
  }

  private async refreshLocationCapability(): Promise<void> {
    const has = await stat(this.updateLocationPath()).then(() => true).catch(() => false);
    const listed = this.info.capabilities.includes('location');
    if (has && !listed) this.info.capabilities = [...this.info.capabilities, 'location'];
    if (!has && listed) this.info.capabilities = this.info.capabilities.filter((c) => c !== 'location');
    // An agent that restarted cannot know what its last run left set: put it back now.
    if (has) await this.restoreLocation();
  }

  /**
   * Tell the device's GNSS proxy where it is.
   *
   * THE GROUP'S OWN HOME, NOT THE USER'S. Each device here is its own cvd group with a HOME under
   * `/var/tmp/cvd/<uid>/<id>/home`; the tool reads the instance's config from `$HOME/cuttlefish`,
   * and with the user's HOME it reads a stale config and fails with "Failed to send gps location
   * data" (measured on the lab, 2026-12-25). With the group's HOME it reaches the right proxy port.
   */
  async setLocation(location: DeviceLocation | null): Promise<void> {
    const at = location ?? CUTTLEFISH_DEFAULT_LOCATION;
    const instanceDir = (await this.findExisting())?.instanceDir;
    const home = instanceDir?.split('/cuttlefish/instances/')[0];
    this.locationState = 'unknown';
    await run(this.updateLocationPath(), [
      `--instance_num=${this.opts.instanceNum}`,
      `--latitude=${at.latitude}`, `--longitude=${at.longitude}`,
      `--elevation=${at.altitude ?? CUTTLEFISH_DEFAULT_LOCATION.altitude}`,
    ], this.opts.imageDir, 30_000, home && home !== instanceDir ? { ...process.env, HOME: home } : undefined);
    this.locationState = location ? 'set' : 'default';
  }

  /** Put the default back, and remember whether that worked; never throws (a reset must finish). */
  private async restoreLocation(): Promise<void> {
    if (!this.info.capabilities.includes('location')) return;
    await this.setLocation(null).catch((e: unknown) => {
      console.warn(`[cuttlefish] ${this.info.localId}: could not put the location back: ${(e as Error).message}`);
    });
  }

  async locationLeft(): Promise<string | null> {
    if (!this.info.capabilities.includes('location')) return null;
    return this.locationState === 'default'
      ? null
      : 'its location could not be put back to the default, so the last session\'s may still be in force';
  }

  /* ------------------------------------------------------------------ network (ADR-0078) */

  /** This device's host interfaces, found at start. Empty means it cannot be shaped. */
  private taps: string[] = [];

  private priv: PrivExec = (args) => run(this.opts.sudoPath ?? 'sudo', ['-n', ...args], process.cwd(), 15_000);

  /**
   * Declared only when this host can actually shape this device's taps, which is found by trying:
   * a host without passwordless `tc`, or without the `ifb` module, says nothing it cannot do. Any
   * shape a crashed agent left is taken off here, before the device is offered to anyone.
   */
  private async refreshNetworkCapability(): Promise<void> {
    const taps = await presentTaps(this.priv, this.opts.instanceNum).catch(() => []);
    const ok = await canShape(this.priv, taps);
    this.taps = ok ? taps : [];
    const listed = this.info.capabilities.includes('network-shaping');
    if (ok && !listed) this.info.capabilities = [...this.info.capabilities, 'network-shaping'];
    if (!ok && listed) this.info.capabilities = this.info.capabilities.filter((c) => c !== 'network-shaping');
    if (ok) await this.clearNetwork();
  }

  async setNetwork(profile: NetworkProfile | null): Promise<void> {
    if (!this.taps.length) throw new Error(`${this.info.localId}: this host cannot shape the device's network`);
    if (!profile || profile.name === 'none') await clearShape(this.priv, this.taps);
    else await applyShape(this.priv, this.taps, profile);
  }

  /** Never throws: a reset must finish, and `networkLeft` is what says whether this worked. */
  private async clearNetwork(): Promise<void> {
    if (!this.taps.length) return;
    await clearShape(this.priv, this.taps).catch((e: unknown) => {
      console.warn(`[cuttlefish] ${this.info.localId}: could not take the network shape off: ${(e as Error).message}`);
    });
  }

  async networkLeft(): Promise<string | null> {
    if (!this.taps.length) return null;
    return shapeLeft(this.priv, this.taps);
  }

  /* ------------------------------------------------------------------ network capture (ADR-0079) */

  private ca?: MitmCa;
  private caName?: string;
  private capture?: { proxy: CaptureProxy; recorder: HarRecorder; address: string };

  /**
   * Declared only where every piece is proven: the guest gives root (`su`, a userdebug image), the
   * host can issue the CA (`openssl`), and the device has an address it can reach this host on.
   */
  private async refreshCaptureCapability(): Promise<void> {
    let ok = false;
    try {
      const id = await this.shell(['su', '0', 'id']);
      if (/uid=0\b/.test(id) && await this.proxyHost()) {
        this.ca ??= new MitmCa(this.opts.captureDir ?? join(homedir(), '.mfarm', 'capture-ca'), this.opts.opensslPath);
        this.caName = (await this.ca.ensure()).androidName;
        ok = true;
      }
    } catch (e) {
      console.warn(`[cuttlefish] ${this.info.localId}: network capture unavailable: ${(e as Error).message}`);
    }
    const listed = this.info.capabilities.includes('network-capture');
    if (ok && !listed) this.info.capabilities = [...this.info.capabilities, 'network-capture'];
    if (!ok && listed) this.info.capabilities = this.info.capabilities.filter((c) => c !== 'network-capture');
  }

  /**
   * Start recording this device's HTTP(S) traffic for the rest of the session. The order matters:
   * the listener first, then the CA and the zygote restart (which kills every app, so this runs
   * before the automation session), and the proxy setting last, so the guest is never pointed at
   * something that is not listening.
   */
  async startCapture(): Promise<void> {
    if (this.capture) return;
    if (!this.ca || !this.caName) throw new Error(`${this.info.localId} cannot record its network: no capture CA on this host`);
    const current = (await this.shell(['settings', 'get', 'global', 'http_proxy'])).trim();
    if (current && current !== 'null' && current !== ':0') {
      throw new Error(`${this.info.localId} is already pointed at a proxy (${current}), most likely a staging tunnel; `
        + 'a network log cannot share it yet');
    }
    const host = await this.proxyHost();
    if (!host) throw new Error(`${this.info.localId} has no address it can reach this host on`);
    const recorder = new HarRecorder();
    const proxy = new CaptureProxy({ host, ca: this.ca, recorder });
    const addr = await proxy.start();
    try {
      const files = await this.ca.ensure();
      const local = join(tmpdir(), `mfarm-capture-${this.info.localId}`);
      await writeFile(`${local}.pem`, files.certPem);
      await writeFile(`${local}.sh`, caInstallScript(files.androidName));
      await run('adb', ['-s', this.adbSerial, 'push', `${local}.pem`, GUEST_CA_PUSH], process.cwd(), 30_000);
      await run('adb', ['-s', this.adbSerial, 'push', `${local}.sh`, GUEST_CA_SCRIPT], process.cwd(), 30_000);
      await this.shell(['su', '0', 'sh', GUEST_CA_SCRIPT]);
      await this.restartZygote();
      await this.setHttpProxy(`${addr.host}:${addr.port}`);
      this.capture = { proxy, recorder, address: `${addr.host}:${addr.port}` };
      console.log(`[cuttlefish] ${this.info.localId}: recording its network through ${this.capture.address}`);
    } catch (e) {
      await this.setHttpProxy(null).catch(() => {});
      await proxy.stop().catch(() => {});
      throw e;
    }
  }

  /**
   * ZYGOTE KEEPS THE SYSTEM CA STORE IT LOADED AT BOOT (measured on the lab, Android 17), so a CA
   * mounted afterwards is trusted only by apps forked from a zygote started afterwards. Done before
   * the automation session; the live view and adb survive it, every app does not.
   */
  private async restartZygote(): Promise<void> {
    const started = Date.now();
    await this.shell(['su', '0', 'setprop', 'ctl.restart', 'zygote']);
    const deadline = started + (this.opts.zygoteRestartTimeoutMs ?? 120_000);
    await sleep(2_000);
    while (Date.now() < deadline) {
      const up = await this.shell(['pm', 'path', 'android']).then((o) => o.includes('package:'), () => false);
      if (up) {
        console.log(`[cuttlefish] ${this.info.localId}: zygote restarted in ${Date.now() - started} ms`);
        return;
      }
      await sleep(1_000);
    }
    throw new Error(`${this.info.localId}: the framework did not come back after a zygote restart`);
  }

  /** The session's HAR so far, or null if it never recorded. Called at release, before the reset. */
  async takeHar(): Promise<Buffer | null> {
    if (!this.capture) return null;
    return Buffer.from(JSON.stringify(this.capture.recorder.toHar(), null, 1), 'utf8');
  }

  /** Never throws: a reset must finish, and `captureLeft` is what says whether this worked. */
  private async stopCapture(): Promise<void> {
    const c = this.capture;
    if (!c) return;
    this.capture = undefined;
    await this.setHttpProxy(null).catch((e: unknown) => {
      console.warn(`[cuttlefish] ${this.info.localId}: could not clear the capture proxy setting: ${(e as Error).message}`);
    });
    await c.proxy.stop().catch(() => {});
  }

  async captureLeft(): Promise<string | null> {
    if (!this.caName) return null;
    const left: string[] = [];
    if (this.capture) left.push(`its capture proxy is still running at ${this.capture.address}`);
    let present: string;
    try {
      present = await this.shell([...caPresentArgs(this.caName), '||', 'echo', 'ABSENT']);
    } catch (e) {
      return `whether the MFARM capture CA is still trusted could not be read: ${(e as Error).message}`;
    }
    if (!/ABSENT/.test(present)) left.push('the MFARM capture CA is still trusted');
    return left.length ? left.join('; ') : null;
  }

  /** One `adb shell` command, argv only (ADR-0064 §5's settings). */
  private shell = (args: string[]): Promise<string> =>
    run('adb', ['-s', this.adbSerial, 'shell', ...args], process.cwd(), 15_000);

  async applySettings(settings: DeviceSettings, packageName?: string): Promise<void> {
    await applyDeviceSettings(this.shell, settings, packageName);
  }

  async settingsLeft(packages: string[]): Promise<string | null> {
    return settingsLeftBehind(this.shell, packages);
  }

  /**
   * `adb install` the file at `apkPath`, which the agent has already downloaded and checksummed.
   *
   * `-r` so reinstalling a build over itself keeps data instead of failing with
   * INSTALL_FAILED_ALREADY_EXISTS — the control plane re-offers a pending install on every
   * heartbeat, so an install that succeeded and lost its confirmation WILL be run twice, and the
   * second attempt has to be a no-op rather than an error.
   *
   * Deliberately NOT `-g`. Granting every runtime permission up front makes the app behave unlike
   * it does on a user's phone, and the permission dialog someone is trying to reproduce is exactly
   * the thing it would silently remove. A future `installApp(path, { grantPermissions: true })` can
   * offer it as a choice; defaulting to it would make the farm quietly unrepresentative.
   *
   * adb exits non-zero on a failed install, which `run` turns into a throw — but it has also
   * historically exited 0 while printing `Failure [INSTALL_FAILED_…]`, so the output is checked too.
   * The message the tenant reads is adb's own words; a category ("install failed") would send them
   * to us instead of to the reason.
   */
  async installApp(apkPath: string): Promise<void> {
    const out = await run('adb', ['-s', this.adbSerial, 'install', '-r', apkPath], process.cwd(), INSTALL_TIMEOUT_MS);
    if (/^\s*(Failure|Error)/im.test(out)) {
      throw new Error(`adb install failed on ${this.info.localId}: ${out.trim().split('\n').slice(-3).join(' ')}`);
    }
  }

  /**
   * Bring an app to the foreground, without knowing which activity is its launcher.
   *
   * `monkey` resolves that from the package's own intent filters, which is why it is used here in
   * preference to `am start -n <pkg>/<activity>` — the activity name is not something the control
   * plane knows, and asking a user for it to click "Launch" would be absurd.
   *
   * **monkey exits 0 when it fails.** `** No activities found to run, monkey aborted.` comes back on
   * stdout with a success code, so the output check below is not belt-and-braces — it is the only
   * signal there is. A package with no launcher activity (a service-only APK, an SDK, a test APK)
   * is the normal way to reach it.
   */
  async launchApp(packageName: string): Promise<void> {
    const out = await run('adb', [
      '-s', this.adbSerial, 'shell', 'monkey', '-p', packageName,
      '-c', 'android.intent.category.LAUNCHER', '1',
    ], process.cwd(), 60_000);
    if (/No activities found|Error|Exception/i.test(out)) {
      throw new Error(`could not launch ${packageName} on ${this.info.localId}: ${out.trim().split('\n').slice(-2).join(' ')}`);
    }
  }

  async instrument(testPackage: string, runner: string | undefined, args: (runner: string) => string[], timeoutMs: number): Promise<string> {
    return instrumentOn('adb', this.adbSerial, testPackage, runner, args, timeoutMs);
  }

  /** Declared only where the host's Maestro CLI answers (ADR-0080). Not installed by the agent. */
  private async refreshMaestroCapability(): Promise<void> {
    const ok = await maestroAvailable(this.opts.maestroPath ?? 'maestro');
    const listed = this.info.capabilities.includes('maestro');
    if (ok && !listed) this.info.capabilities = [...this.info.capabilities, 'maestro'];
    if (!ok && listed) this.info.capabilities = this.info.capabilities.filter((c) => c !== 'maestro');
  }

  async runMaestroFlow(flowYaml: string, timeoutMs: number): Promise<string> {
    return maestroOn(this.opts.maestroPath ?? 'maestro', this.adbSerial, flowYaml, timeoutMs);
  }

  async uninstallApp(packageName: string): Promise<void> {
    const out = await run('adb', ['-s', this.adbSerial, 'uninstall', packageName], process.cwd(), 120_000);
    // Same shape as install: adb has historically reported failure on stdout with a zero exit.
    if (/^\s*(Failure|Error)/im.test(out)) {
      throw new Error(`adb uninstall failed for ${packageName} on ${this.info.localId}: ${out.trim().split('\n').slice(-2).join(' ')}`);
    }
  }

  /**
   * Follow this device's log.
   *
   * `-v threadtime` because that is the format every Android engineer already reads, and the one the
   * console's parser splits on. `-T 200` seeds the view with the last 200 lines rather than either
   * replaying the entire buffer (tens of thousands of lines into a browser) or starting empty and
   * making a person wait for the device to say something.
   *
   * The child is killed by the returned handle and nothing else. A logcat left running is an adb
   * connection held open against a device that is about to be snapshot-restored out from under it.
   */
  async captureLogcat(onLine: (line: string) => void): Promise<LogcatHandle> {
    const p = spawn('adb', ['-s', this.adbSerial, 'logcat', '-v', 'threadtime', '-T', '200']);
    let carry = '';
    const feed = (chunk: Buffer): void => {
      // Chunk boundaries do not respect lines, so the tail of one read is the head of the next.
      const parts = (carry + chunk.toString()).split('\n');
      carry = parts.pop() ?? '';
      for (const line of parts) if (line.trim()) onLine(line);
    };
    p.stdout.on('data', feed);
    // adb writes its own diagnostics ("device offline", "waiting for device") to stderr, and those
    // are exactly the lines someone staring at an empty log pane needs to see.
    p.stderr.on('data', feed);
    p.on('error', (e) => onLine(`--- logcat could not start: ${e.message}`));
    return {
      stop: () => { p.kill('SIGTERM'); },
    };
  }

  /**
   * The view tree on screen, via uiautomator.
   *
   * `exec-out ... /dev/tty` rather than dumping to a file and catting it back: one round trip
   * instead of three, and no temporary left on the device's storage for the next tenant to find.
   * uiautomator appends a human line after the document, so everything past `</hierarchy>` is cut.
   *
   * THE FAILURE WORTH NAMING IS THE ONE PEOPLE WILL HIT. `uiautomator dump` needs the accessibility
   * pipeline to itself, and Appium's UiAutomator2 server holds it for the length of a WebDriver
   * session — so on a device that is mid-suite this returns "could not get idle state" or nothing
   * at all. That is not a broken inspector, it is two tools wanting the same lock, and the message
   * says so rather than leaving someone to wonder why the panel is empty.
   */
  async uiHierarchy(): Promise<string> {
    const out = (await runBinary(
      'adb', ['-s', this.adbSerial, 'exec-out', 'uiautomator', 'dump', '/dev/tty'], 45_000,
    )).toString('utf8');

    const end = out.lastIndexOf('</hierarchy>');
    if (end === -1) {
      const said = out.replace(/\s+/g, ' ').trim().slice(0, 200);
      if (/idle|Killed|ERROR/i.test(said)) {
        throw new Error(
          `uiautomator could not read the screen on ${this.info.localId}. This usually means an `
          + `Appium session is driving this device and holds the accessibility service. adb said: ${said}`);
      }
      throw new Error(`uiautomator returned no hierarchy on ${this.info.localId}: ${said || '(nothing)'}`);
    }
    const start = out.indexOf('<');
    return out.slice(start === -1 ? 0 : start, end + '</hierarchy>'.length);
  }

  /**
   * The whole log buffer as it stands, for the artifact a finished session leaves behind.
   *
   * `-d` dumps and exits rather than following, so there is no process to manage and no window in
   * which lines are missed. `-v threadtime` matches the live stream's format, so a person reading a
   * downloaded log and a person watching the dock are reading the same thing.
   *
   * Capped, because a chatty run can produce tens of megabytes and the upload limit would reject
   * the whole artifact — leaving the session with no log at all rather than a long one. Losing the
   * oldest lines is the right half to lose: a failure is at the end.
   */
  async dumpLogcat(): Promise<string> {
    const out = await runBinary('adb', [
      '-s', this.adbSerial, 'logcat', '-d',
      /**
       * `-v year -v UTC` ON TOP OF threadtime, AND THIS IS NOT COSMETIC.
       *
       * Plain `threadtime` stamps a line `09-07 20:14:45.123` — no year, and in the DEVICE'S local
       * zone with nothing saying which. A console that wants to show "the log around the moment the
       * test failed" has a UTC instant from `test_results.reported_at` and, with that format, no
       * sound way to line the two up: it would have to guess a year and a zone, and a wrong guess
       * silently shows the wrong fifteen seconds, which is worse than showing none.
       *
       * With both modifiers a line reads `2026-09-07 14:44:45.123` in UTC and the comparison is
       * arithmetic. The cost is eleven characters a line on an artifact that is already megabytes.
       *
       * Logs captured BEFORE this change keep the old format, so anything reading them must treat
       * an unparseable stamp as "cannot locate" rather than as zero.
       */
      '-v', 'threadtime', '-v', 'year', '-v', 'UTC',
    ], 60_000);
    const text = out.toString('utf8');
    const LIMIT = 8 * 1024 * 1024;
    if (text.length <= LIMIT) return text;
    const kept = text.slice(text.length - LIMIT);
    return `--- truncated: ${text.length - LIMIT} earlier bytes dropped ---\n${kept}`;
  }

  /**
   * One PNG, straight off the framebuffer.
   *
   * `exec-out` rather than `shell`, because `adb shell` mangles binary output on some platforms by
   * translating CRLF — the classic corrupt-screenshot bug — and `exec-out` is the raw-bytes channel
   * that exists to avoid it. `maxBuffer` is raised because a 720x1280 PNG comfortably exceeds
   * Node's 1 MB default and the failure mode is a truncated file rather than an error.
   */
  async screenshot(): Promise<{ bytes: Buffer; contentType: string }> {
    const bytes = await runBinary('adb', ['-s', this.adbSerial, 'exec-out', 'screencap', '-p'], 30_000);
    // PNG magic. adb has been known to exit 0 having written an error message instead of an image,
    // and a console that renders that as a broken <img> tells nobody anything.
    if (bytes.length < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50) {
      throw new Error(`screencap did not return a PNG on ${this.info.localId}: ${bytes.subarray(0, 120).toString().trim()}`);
    }
    return { bytes, contentType: 'image/png' };
  }

  /**
   * Start cvd's OWN recorder, on the host, for this instance's displays.
   *
   * WHY A cvd SUBCOMMAND RATHER THAN ANYTHING IN THIS PROCESS. Cuttlefish's WebRTC streamer already
   * receives every display frame on the host — that is what makes the live view cost the guest
   * nothing — and `RecordingManager` tees that same `VideoTrackSourceInterface` into a VP8 encoder
   * and an mkvmuxer, both on the host. `record_cvd start` is the supported way to reach it
   * (`StartRecordingDisplayRequest` over the streamer's command channel). The agent starts a
   * process and later reads a file; it never sees a frame, which is `device.ts`'s standing invariant
   * and the reason a transcode here would be a design error rather than an optimisation.
   *
   * NO VIEWER IS REQUIRED. Sources are registered when the streamer publishes a display, not when a
   * browser attaches — verified on the farm 2026-09-07 with nothing connected to the operator. That
   * is the property CI depends on and it is not obvious from the interface.
   *
   * WHAT IS RECORDED IS THE DISPLAY, NOT THE SESSION. A device with no snapshot-restored display
   * publishes no frames at all (ADR-0007: a snapshot-restored Cuttlefish never publishes one), and
   * an idle device publishes very few — measured, an untouched device records a 110-byte empty
   * container. Neither is an error here and neither is worth failing a session over.
   */
  async startRecording(): Promise<{ startedAt: number }> {
    if (this.recording) throw new Error(`${this.info.localId} is already recording`);

    /**
     * The files already there, so `stopRecording` can tell ITS recording from an older one.
     *
     * Not "the newest file", and not the timestamp in the name. `RecordingManager` names files with
     * `rtc::TimeMillis()`, which on Linux is a MONOTONIC clock since the streamer started — a
     * number that looks like an epoch millisecond, sorts like one, and is not one. Comparing it to
     * `Date.now()` would silently pick the wrong file forever.
     */
    const before = new Set<string>();
    for (const dir of await this.recordingDirs()) {
      for (const n of await readdir(dir).catch(() => [])) before.add(join(dir, n));
    }

    await run(this.recordCvdPath(), ['start', `--instance_num=${this.opts.instanceNum}`],
      this.opts.imageDir, 60_000);

    // AFTER the call, not before it. The anchor has to be as close to the first frame as this side
    // can observe, and `record_cvd` returning is the closest observable moment there is.
    const startedAt = Date.now();
    this.recording = { startedAt, before };
    return { startedAt };
  }

  /**
   * Stop recording, and either hand over the file or destroy it.
   *
   * `keep` IS THE DEFAULT PATH TO DELETION and that is deliberate — see `device.ts`. At §4.4's
   * arithmetic a saturated two-device farm fills the control plane's disk in about a day and a
   * third, so the overwhelming majority of recordings must never leave this host.
   *
   * A FAILED STOP STILL LOOKS FOR THE FILE. If `record_cvd` cannot reach the streamer — the device
   * crashed, cvd died, the host is thrashing — whatever mkvmuxer had already written is still on
   * disk, and a recording of the crash is often the most useful artifact the session produced. It
   * comes back flagged `partial`, never silently as a complete recording.
   */
  async stopRecording({ keep }: { keep: boolean }): Promise<Recording | null> {
    const state = this.recording;
    this.recording = undefined;
    if (!state) return null;

    let partial = false;
    try {
      await run(this.recordCvdPath(), ['stop', `--instance_num=${this.opts.instanceNum}`],
        this.opts.imageDir, 60_000);
    } catch (e) {
      partial = true;
      console.warn(`[cuttlefish] ${this.info.localId}: record_cvd stop failed: ${(e as Error).message}`);
    }

    /**
     * mkvmuxer finalizes the segment on stop and the file is still being flushed when the command
     * returns. Reading the size immediately reported **110 bytes for a recording that was 300 KB**
     * — a number that reads exactly like a recorder which never captured anything, which is the
     * most expensive way for this to be wrong.
     */
    await sleep(1500);

    const file = await this.newestRecordingSince(state.before);
    if (!file) return null;

    if (!keep) {
      await rm(file.path, { force: true }).catch(() => {});
      return null;
    }
    return { path: file.path, bytes: file.bytes, startedAt: state.startedAt, stoppedAt: Date.now(), partial };
  }

  /**
   * Stop an orphaned recorder and delete recordings nothing is coming for.
   *
   * TWO HALVES, AND THE ORDER MATTERS. The stop first, so a recorder that has been running since
   * before this agent existed is no longer writing into the file the sweep is about to consider;
   * the sweep second, so the file it just finalized is judged on a settled mtime.
   *
   * A LIVE RECORDING IS SACRED, and there are two independent guards for it. `this.recording` says
   * THIS agent started one, so no stop is issued; and the age check is on mtime, which on a file
   * being written moves continuously — so even a recorder this process knows nothing about is safe
   * as long as it is actually recording. Belt and braces, because deleting the evidence of the
   * session that is running right now is the one failure this must not have.
   *
   * THE STOP IS ISSUED BLIND, AND ITS RESULT MEANS NOTHING. cvd offers no way to ask whether
   * anything is recording, and — measured on the farm 2026-09-07 — `record_cvd stop` prints
   * "stop was successful" and exits 0 against an instance with no recorder, on a host with no
   * devices booted at all. So the exit code cannot distinguish "stopped an orphan" from "did
   * nothing", and a first draft that reported one from the other would have logged a warning about
   * an abandoned recorder on every clean boot of every device. A control that cries wolf every
   * morning is not a control.
   *
   * What IS evidence is a `.webm` whose mtime is seconds old at the moment an agent starts: nothing
   * of ours can be writing one, because we have started nothing. That is what `stopped` reports.
   */
  async reconcileRecordings(
    maxAgeMs: number, { stopOrphans = false }: { stopOrphans?: boolean } = {},
  ): Promise<{ stopped: boolean; deleted: number }> {
    let stopped = false;

    if (stopOrphans && !this.recording) {
      // Evidence FIRST, and before the stop finalizes anything: a recording being written has an
      // mtime that moves continuously, so one that moved seconds ago is a live encoder — and at
      // startup it cannot be ours.
      const orphan = await this.recordingWrittenSince(Date.now() - ORPHAN_EVIDENCE_MS);
      try {
        await run(this.recordCvdPath(), ['stop', `--instance_num=${this.opts.instanceNum}`],
          this.opts.imageDir, 30_000);
      } catch {
        // Swallowed. The call is a safety net and its outcome is not information either way.
      }
      if (orphan) {
        stopped = true;
        console.warn(
          `[cuttlefish] ${this.info.localId}: stopped a recorder this agent did not start ` +
          `(${orphan}) — something ended without its teardown running`,
        );
      }
    }

    let deleted = 0;
    const cutoff = Date.now() - maxAgeMs;
    for (const dir of await this.recordingDirs()) {
      for (const name of await readdir(dir).catch(() => [])) {
        if (!name.endsWith('.webm')) continue;
        const path = join(dir, name);
        const st = await stat(path).catch(() => null);
        if (!st || st.mtimeMs > cutoff) continue;
        await rm(path, { force: true }).catch(() => {});
        deleted++;
      }
    }
    if (deleted) {
      console.log(`[cuttlefish] ${this.info.localId}: swept ${deleted} stale recording(s)`);
    }
    return { stopped, deleted };
  }

  /** `record_cvd` ships in the cvd host package, beside every other host tool. */
  private recordCvdPath(): string {
    return join(this.opts.imageDir, 'bin', 'record_cvd');
  }

  /**
   * Every directory cvd might be writing this instance's recordings into.
   *
   * `PerInstancePath("recording/")` hangs off cvd's OWN per-group HOME
   * (`/var/tmp/cvd/<uid>/<group>/home/...`), not the user's, and cvd mints a fresh group id every
   * time a group is created — so this cannot be computed once and cached across a reset.
   *
   * Two sources, in order. `cvd fleet` reports `instance_dir` and is authoritative; it also
   * "frequently dies in its own gflags XML parser" on 1.55.1 (HANDOFF), so a scan of the cvd root is
   * the fallback rather than the primary. Returning EVERY match rather than the first is the fix for
   * a bug that cost a measurement: the first match belonged to another instance's group and the
   * lookup reported no recordings while six sat on disk.
   */
  private async recordingDirs(): Promise<string[]> {
    const dirs: string[] = [];
    const fromFleet = (await this.findExisting().catch(() => undefined))?.instanceDir;
    if (fromFleet) dirs.push(join(fromFleet, 'recording'));

    const root = `/var/tmp/cvd/${process.getuid?.() ?? ''}`;
    for (const group of await readdir(root).catch(() => [])) {
      const dir = join(root, group, 'home', 'cuttlefish', 'instances', `cvd-${this.opts.instanceNum}`, 'recording');
      if (!dirs.includes(dir)) dirs.push(dir);
    }

    const exists: string[] = [];
    for (const d of dirs) if (await stat(d).then(() => true).catch(() => false)) exists.push(d);
    return exists;
  }

  /** The newest `.webm` written since `since`, or null. Evidence of a live encoder. */
  private async recordingWrittenSince(since: number): Promise<string | null> {
    for (const dir of await this.recordingDirs()) {
      for (const name of await readdir(dir).catch(() => [])) {
        if (!name.endsWith('.webm')) continue;
        const path = join(dir, name);
        const st = await stat(path).catch(() => null);
        if (st && st.mtimeMs >= since) return path;
      }
    }
    return null;
  }

  /** The newest `.webm` that was not there when recording started. */
  private async newestRecordingSince(before: Set<string>):
  Promise<{ path: string; bytes: number } | null> {
    let best: { path: string; bytes: number; mtimeMs: number } | null = null;
    for (const dir of await this.recordingDirs()) {
      for (const name of await readdir(dir).catch(() => [])) {
        if (!name.endsWith('.webm')) continue;
        const path = join(dir, name);
        if (before.has(path)) continue;
        const st = await stat(path).catch(() => null);
        if (st && (!best || st.mtimeMs > best.mtimeMs)) {
          best = { path, bytes: st.size, mtimeMs: st.mtimeMs };
        }
      }
    }
    return best ? { path: best.path, bytes: best.bytes } : null;
  }

  /**
   * Declare `recording` only where the recorder is actually on disk.
   *
   * THE RULE THIS FILE ONCE BROKE. `recording` sat in this device's capability list for months with
   * nothing behind it — no worker code started anything — which is ADR-0003's rule inverted: a
   * capability is observed state, not configuration. It is back now, and it is back conditionally,
   * because a host package built before `RecordingManager` replaced the old `--record_screen` flag
   * genuinely does not have this tool.
   */
  private async refreshRecordingCapability(): Promise<void> {
    const has = await stat(this.recordCvdPath()).then(() => true).catch(() => false);
    const listed = this.info.capabilities.includes('recording');
    if (has && !listed) this.info.capabilities = [...this.info.capabilities, 'recording'];
    if (!has && listed) this.info.capabilities = this.info.capabilities.filter((c) => c !== 'recording');
  }

  /**
   * Input goes over the WebRTC data channel that Cuttlefish already serves, NOT through here.
   *
   * These methods exist for control-plane-initiated actions (health probes, cleanup between
   * sessions) and are correspondingly slow. Routing live user input through them would reintroduce
   * exactly the per-event adb round trip the architecture exists to avoid: 121ms p50, measured.
   */
  async tap(x: number, y: number): Promise<void> {
    await run('adb', ['-s', this.adbSerial, 'shell', 'input', 'tap', String(Math.round(x)), String(Math.round(y))], process.cwd(), 10_000);
  }

  async swipe(x1: number, y1: number, x2: number, y2: number, durationMs: number): Promise<void> {
    await run('adb', ['-s', this.adbSerial, 'shell', 'input', 'swipe',
      String(Math.round(x1)), String(Math.round(y1)), String(Math.round(x2)), String(Math.round(y2)), String(Math.round(durationMs))], process.cwd(), 15_000);
  }

  async key(name: string): Promise<void> {
    const codes: Record<string, string> = {
      home: 'KEYCODE_HOME', back: 'KEYCODE_BACK', recents: 'KEYCODE_APP_SWITCH',
      power: 'KEYCODE_POWER', enter: 'KEYCODE_ENTER', backspace: 'KEYCODE_DEL',
      volume_up: 'KEYCODE_VOLUME_UP', volume_down: 'KEYCODE_VOLUME_DOWN',
    };
    await run('adb', ['-s', this.adbSerial, 'shell', 'input', 'keyevent', codes[name] ?? name], process.cwd(), 10_000);
  }

  /**
   * Rotate by lying to the accelerometer, which is the only thing Android listens to.
   *
   * `cuttlefish_sensor_injection` ships in the guest image for exactly this. Turning the display
   * instead — `cvd display` or a WM override — moves the pixels and leaves every orientation-aware
   * app believing the device is still upright, which is worse than not offering the button.
   *
   * The argument is an absolute orientation (0 portrait, 1 landscape), not a delta, so "left" and
   * "right" are the two states rather than a running total. A device that has no such binary is
   * reported as a failure rather than silently doing nothing.
   */
  /**
   * Turn the device, the way a person turns a phone.
   *
   * WHY THIS IS NOT SENSOR INJECTION ANY MORE. It used to shell out to
   * `/vendor/bin/cuttlefish_sensor_injection`, which is the "make the guest believe gravity moved"
   * approach and is the more faithful one in principle. On the Android 17 Cuttlefish image this farm
   * runs, that binary ABORTS — every invocation, with no arguments needed to reproduce it:
   *
   *     F cuttlefish_sensor_injection: Check failed: result.isOk()
   *       Unable to set ISensors operation mode to DATA_INJECTION:
   *       Status(-7, EX_UNSUPPORTED_OPERATION)
   *     F libc: Fatal signal 6 (SIGABRT)
   *
   * The sensors HAL does not implement data injection, and the tool responds to that with a CHECK
   * rather than an error. So the old code's guard — which sniffed stdout for "not found" — never
   * matched, the non-zero exit propagated as `adb exited 134:`, and a person pressing Rotate got a
   * raw signal number. It also wrote a tombstone into logcat on every press.
   *
   * `wm user-rotation lock <n>` is what replaces it: the standard, supported path, and the same one
   * a person uses when they turn a phone with auto-rotate on.
   *
   * WHAT IS LOST, stated so nobody assumes otherwise: an app that watches the ACCELEROMETER
   * directly still sees a device lying flat. Display rotation, configuration changes and re-layout —
   * which is what rotation is tested for — all happen correctly. Restoring the sensor path needs an
   * image whose HAL supports injection.
   *
   * AN APP THAT WILL NOT TURN IS NOT A FAILURE OF THE FARM. AOSP's launcher is portrait-locked, so
   * rotating on the home screen correctly does nothing — a real phone behaves identically. Verified
   * on hardware: the launcher stays at ROTATION_0 while Settings, on the same device and the same
   * command, goes to ROTATION_90. Rather than force it with `fixed-to-user-rotation` — which would
   * turn a portrait-only app sideways and show a layout the app never ships — this reads the
   * rotation back and says whose decision it was.
   */
  async rotate(direction: 'left' | 'right'): Promise<void> {
    const before = await this.currentRotation();
    // Android numbers rotations 0..3 anticlockwise-to-clockwise in 90° steps. `+3` is `-1` without
    // a negative modulo, which JavaScript's `%` would leave negative.
    const want = (before + (direction === 'right' ? 1 : 3)) % 4;

    await run('adb', [
      '-s', this.adbSerial, 'shell', 'wm', 'user-rotation', 'lock', String(want),
    ], process.cwd(), 15_000);

    // The window manager applies this asynchronously, and on a software-rendered device the
    // relayout is not instant. Poll rather than sleep a fixed time: the common case returns fast.
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      if (await this.currentRotation() === want) return;
      await sleep(250);
    }

    throw new Error(
      'the app on screen is locked to its current orientation, so the device did not turn — '
      + 'the launcher and many apps are portrait-only, and a real phone does the same thing',
    );
  }

  /** The display's current rotation as Android's own 0..3, or 0 when it cannot be read. */
  private async currentRotation(): Promise<number> {
    const out = await run('adb', [
      '-s', this.adbSerial, 'shell', 'dumpsys', 'window', 'displays',
    ], process.cwd(), 10_000).catch(() => '');
    // `mRotation=ROTATION_90` on modern builds; older ones print `mRotation=1`. Both are read here
    // because the fallback of guessing wrong is a rotate that turns the device the wrong way.
    const named = /mRotation=ROTATION_(\d+)/.exec(out);
    if (named) return (Number(named[1]) / 90) % 4;
    const numeric = /mRotation=(\d)/.exec(out);
    return numeric ? Number(numeric[1]) % 4 : 0;
  }

  async text(value: string): Promise<void> {
    // Passed as a single argv element, not through a shell, so no quoting hazard here.
    await run('adb', ['-s', this.adbSerial, 'shell', 'input', 'text', value], process.cwd(), 10_000);
  }

  async health(): Promise<DeviceHealth> {
    const t0 = performance.now();
    try {
      await run('adb', ['-s', this.adbSerial, 'shell', 'true'], process.cwd(), 5_000);
      // A device that answers is a chance to settle a capability the boot race may have lost.
      // See `retryProxyCapability` — this is the only periodic per-device probe there is.
      await this.retryProxyCapability();
      return { status: 'healthy', inputLatencyMs: performance.now() - t0 };
    } catch (e) {
      return { status: 'offline', reason: (e as Error).message };
    }
  }

  /**
   * Ask again, but only ever to ADD — the repair for a race found on the lab, 2026-09-12.
   *
   * `start()` probes for a gateway once, and on a four-device host cf-2 lost that race: `getprop`
   * answers early in boot and `ip route` does not, so the device came up declaring every capability
   * except this one and would never again be allocated to a tunnelled session — `start()` is the
   * only thing that re-probes, and it does not run again until the agent restarts. Three devices
   * had it and one silently did not, which is the shape that is hard to notice on a bigger fleet.
   *
   * UPWARD ONLY, and that asymmetry is deliberate. A missing gateway at boot is a race and worth
   * retrying; a missing gateway later is most often a wedged adb, and withdrawing a capability on
   * one bad read would take a device out of the tunnelled pool for a hiccup. `start()` remains the
   * one place that can take it away, because that is the one moment the host's wiring can change.
   *
   * Costs nothing once the capability is held: it returns before touching adb.
   */
  private async retryProxyCapability(): Promise<void> {
    if (this.info.capabilities.includes('network-proxy' as Capability)) return;
    const gw = await this.proxyHost().catch(() => undefined);
    if (!gw) return;
    this.info.capabilities = [...this.info.capabilities, 'network-proxy' as Capability];
    console.log(`[cuttlefish] ${this.info.localId}: reachable at ${gw} after all — \`network-proxy\` restored`);
  }
}

/**
 * Media is Cuttlefish's own WebRTC server. The agent reports where it is and does nothing else with
 * it — no proxying, no re-encoding. A transcode here would turn a ~70ms pipeline into ~300ms and
 * consume the CPU that instance density depends on.
 */
export class CuttlefishMedia implements MediaSource {
  private readonly opts: CuttlefishOptions & { webrtcPort?: number };

  constructor(opts: CuttlefishOptions & { webrtcPort?: number }) {
    this.opts = opts;
  }

  async endpoint() {
    const host = this.opts.publicHost ?? 'localhost';
    const port = this.opts.webrtcPort ?? 8443;
    return { url: `https://${host}:${port}/?device_id=${encodeURIComponent(this.opts.localId)}`, kind: 'webrtc' as const };
  }

  /**
   * Open the operator conversation on behalf of one viewer (ADR-0007).
   *
   * Note what is NOT here: no peer connection, no track, no frame. This returns a pipe for the
   * browser's own negotiation, and the media it negotiates flows between the browser and this host
   * without passing through the worker at all.
   */
  async signal(handlers: SignalOptions): Promise<SignalChannel> {
    return openSignalChannel(
      {
        baseUrl: this.opts.operatorUrl,
        localId: this.opts.localId,
        instanceNum: this.opts.instanceNum,
      },
      handlers,
    );
  }
}

export function createCuttlefishBackend(opts: CuttlefishOptions): DeviceBackend {
  return { control: new CuttlefishDevice(opts), media: new CuttlefishMedia(opts) };
}
