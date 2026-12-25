/**
 * Cuttlefish backend tests.
 *
 * DATABASE-FREE and Linux-free, and the second one takes explaining. `CuttlefishDevice.available()`
 * is a hard platform check — Linux, /dev/kvm, cvd on PATH — so on a developer machine none of this
 * code could otherwise be executed at all, only read. Everything below therefore runs against:
 *
 *   - a `probe` seam that stands in for that environment check, and
 *   - real `cvd` and `adb` shell scripts on a temporary PATH, which record every argv they are
 *     handed and answer from a scripted fixture.
 *
 * The fakes are real child processes, so what is being asserted is the actual command line the real
 * binary would receive — flag order included, which matters here more than usual: cvd takes
 * selectors BEFORE the verb, and getting that wrong fails in a way that reads like a boot problem
 * (HANDOFF.md issue 11).
 *
 * What this CANNOT tell you: whether cvd agrees. The invocations were verified by hand on the lab
 * VM on 2026-08-18 (cvd 1.55.1, build 16102939) and these tests only keep them from drifting.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CuttlefishDevice, defaultGatewayFrom, findFleetInstance, profileFlags } from '../src/devices/cuttlefish.ts';
import { DEVICE_PROFILES } from '../src/devices/profiles.ts';

/**
 * Stands in for `cvd` and `adb`.
 *
 * Appends its own argv to $FAKE_LOG (one line per call), then answers from $FAKE_DIR/<verb>.out if
 * that file exists, or exits 1 with $FAKE_DIR/<verb>.fail if THAT exists. The verb is the first
 * argument that is neither a flag nor the value of `-s`, so `cvd --group_name=g start --daemon` is
 * keyed on "start" and `adb -s 0.0.0.0:6520 shell …` on "shell", exactly as a reader would expect.
 */
const FAKE = `#!/bin/sh
name=$(basename "$0")
printf '%s %s\\n' "$name" "$*" >> "$FAKE_LOG"
verb=""
skip=0
serial=""
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; serial="$a"; continue; fi
  case "$a" in
    -s) skip=1 ;;
    -*) ;;
    *) verb="$a"; break ;;
  esac
done
# D88. A real adb answers only for a serial it has connected, and says so. With adb.serial present
# the fake does the same, so a device addressed by the wrong serial fails here as it does on a host:
# cvd 1.57 connects instances as 127.0.0.1:<port>, and the agent asked for 0.0.0.0:<port>.
if [ "$name" = adb ] && [ -n "$serial" ] && [ -f "$FAKE_DIR/adb.serial" ] && [ "$serial" != "$(cat "$FAKE_DIR/adb.serial")" ]; then
  echo "adb: device '$serial' not found" >&2
  exit 1
fi
# A real create changes what fleet reports next. cvd.fleet.after-create, when present, becomes the
# fleet answer the moment create runs.
if [ "$name" = cvd ] && [ "$verb" = create ] && [ -f "$FAKE_DIR/cvd.fleet.after-create" ]; then
  cp "$FAKE_DIR/cvd.fleet.after-create" "$FAKE_DIR/cvd.fleet.out"
fi
# A getprop is keyed on the PROPERTY as well as the verb, because one device answers several and
# they are not interchangeable: sys.boot_completed must say 1 while ro.product.cpu.abilist says
# something else entirely. Without this every getprop shares one answer, and scripting either one
# breaks the other. (No backticks in this comment -- the whole script is a JS template literal.)
prop=""
seen_getprop=0
for a in "$@"; do
  if [ "$seen_getprop" = 1 ]; then prop="$a"; break; fi
  [ "$a" = "getprop" ] && seen_getprop=1
done
# A dumpsys is keyed on its SUBJECT, for the same reason getprop is keyed on the property: one
# device answers "dumpsys window" and "dumpsys package" with entirely different things, and a single
# shell answer cannot serve both.
subj=""
seen_dumpsys=0
for a in "$@"; do
  if [ "$seen_dumpsys" = 1 ]; then subj="$a"; break; fi
  [ "$a" = "dumpsys" ] && seen_dumpsys=1
done

# 'wm user-rotation lock N' MOVES THE FAKE DEVICE, so a rotate that reads its own result back sees
# what a real one would. Without this the fake is a constant and the read-back can only ever fail,
# which would make the test pass for the wrong reason. A device whose foreground app is
# orientation-locked is modelled by rotation.locked, and then the write is skipped -- which is
# exactly what the launcher does on real hardware.
seen_lock=0
for a in "$@"; do
  if [ "$seen_lock" = 1 ]; then
    if [ ! -f "$FAKE_DIR/rotation.locked" ]; then
      printf 'mRotation=ROTATION_%s' "$(( a * 90 ))" > "$FAKE_DIR/$name.dumpsys.window.out"
    fi
    break
  fi
  [ "$a" = "lock" ] && seen_lock=1
done

if [ -n "$subj" ]; then
  if [ -f "$FAKE_DIR/$name.dumpsys.$subj.out" ]; then
    cat "$FAKE_DIR/$name.dumpsys.$subj.out"
    exit 0
  fi
fi
if [ -n "$prop" ]; then
  if [ -f "$FAKE_DIR/$name.getprop.$prop.fail" ]; then
    cat "$FAKE_DIR/$name.getprop.$prop.fail" >&2
    exit 1
  fi
  if [ -f "$FAKE_DIR/$name.getprop.$prop.out" ]; then
    cat "$FAKE_DIR/$name.getprop.$prop.out"
    exit 0
  fi
fi
if [ -f "$FAKE_DIR/$name.$verb.fail" ]; then
  cat "$FAKE_DIR/$name.$verb.fail" >&2
  exit 1
fi
if [ -f "$FAKE_DIR/$name.$verb.out" ]; then
  cat "$FAKE_DIR/$name.$verb.out"
fi
exit 0
`;

let dir: string;
let bin: string;
let log: string;
let imageDir: string;
let snapshotDir: string;
let savedPath: string | undefined;

const ok = async () => ({ ok: true as const });

/** Scripted answer for `<tool> <verb>`. */
async function answer(tool: string, verb: string, stdout: string): Promise<void> {
  await writeFile(join(dir, `${tool}.${verb}.out`), stdout);
}
/** Scripted answer for `<tool> … dumpsys <subject>`, which beats the generic `shell` answer. */
async function answerDumpsys(tool: string, subject: string, stdout: string): Promise<void> {
  await writeFile(join(dir, `${tool}.dumpsys.${subject}.out`), stdout);
}
/** Model a foreground app that refuses to turn — the launcher, and most single-orientation apps. */
async function lockRotation(): Promise<void> {
  await writeFile(join(dir, 'rotation.locked'), '1');
}
/** Scripted answer for `<tool> … getprop <prop>`, which beats the generic `shell` answer. */
async function answerProp(tool: string, prop: string, stdout: string): Promise<void> {
  await writeFile(join(dir, `${tool}.getprop.${prop}.out`), stdout);
}
async function failsProp(tool: string, prop: string, stderr = 'nope'): Promise<void> {
  await writeFile(join(dir, `${tool}.getprop.${prop}.fail`), stderr);
}
async function fails(tool: string, verb: string, stderr = 'nope'): Promise<void> {
  await writeFile(join(dir, `${tool}.${verb}.fail`), stderr);
}
async function calls(): Promise<string[]> {
  return (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean);
}
/** The one recorded call whose tool and verb match, or a failed assertion naming what was seen. */
async function callTo(tool: string, verb: string): Promise<string> {
  const all = await calls();
  const hit = all.find((c) => c.startsWith(`${tool} `) && c.split(/\s+/).includes(verb));
  assert.ok(hit, `no ${tool} ${verb} in:\n${all.join('\n')}`);
  return hit;
}

function device(overrides: Record<string, unknown> = {}) {
  return new CuttlefishDevice({
    localId: 'cf-1',
    instanceNum: 1,
    imageDir,
    snapshotDir,
    probe: ok,
    // The real default is 5 minutes. Nothing here needs to wait for a device that is never coming.
    bootTimeoutMs: 2_000,
    // Never the machine's own sudo: a test host that can shape would declare it. The network tests
    // below pass a fake that models `tc`.
    sudoPath: '/usr/bin/false',
    ...overrides,
  } as ConstructorParameters<typeof CuttlefishDevice>[0]);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cf-test-'));
  bin = join(dir, 'bin');
  log = join(dir, 'calls.log');
  imageDir = join(dir, 'image');
  snapshotDir = join(dir, 'snapshots', 'cf-1');
  await mkdir(bin, { recursive: true });
  await mkdir(imageDir, { recursive: true });
  for (const tool of ['cvd', 'adb']) {
    await writeFile(join(bin, tool), FAKE);
    await chmod(join(bin, tool), 0o755);
  }
  savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  process.env.FAKE_LOG = log;
  process.env.FAKE_DIR = dir;
  // Booted, unless a test says otherwise.
  await answer('adb', 'shell', '1');
});

afterEach(async () => {
  if (savedPath !== undefined) process.env.PATH = savedPath;
  delete process.env.FAKE_LOG;
  delete process.env.FAKE_DIR;
  await rm(dir, { recursive: true, force: true });
});

describe('findFleetInstance', () => {
  test('finds an instance in the grouped shape, carrying the group name down', () => {
    const json = JSON.stringify({
      groups: [{
        group_name: 'cvd_1',
        instances: [
          { instance_name: 'cf-2', adb_serial: '0.0.0.0:6521', status: 'Running' },
          { instance_name: 'cf-1', adb_serial: '0.0.0.0:6520', status: 'Running' },
        ],
      }],
    });
    assert.deepEqual(findFleetInstance(json, { adbSerial: '0.0.0.0:6520', localId: 'cf-1', instanceNum: 1 }),
      { group: 'cvd_1', status: 'Running', adbSerial: '0.0.0.0:6520' });
  });

  test('finds an instance in the flat launch_cvd-era shape', () => {
    const json = JSON.stringify([
      { webrtc_device_id: 'cf-1', adb_serial: '0.0.0.0:6520', status: 'Starting' },
    ]);
    assert.deepEqual(findFleetInstance(json, { adbSerial: '0.0.0.0:6520', localId: 'cf-1', instanceNum: 1 }),
      { group: undefined, status: 'Starting', adbSerial: '0.0.0.0:6520' });
  });

  test('matches on the webrtc device id when the serial differs', () => {
    const json = JSON.stringify({ groups: [{ group_name: 'g', instances: [{ webrtc_device_id: 'cf-1' }] }] });
    assert.equal(findFleetInstance(json, { adbSerial: 'nope', localId: 'cf-1', instanceNum: 1 })?.group, 'g');
  });

  test('another device on the same host is not mistaken for this one', () => {
    const json = JSON.stringify({ groups: [{ group_name: 'g', instances: [{ adb_port: 6521, adb_serial: '0.0.0.0:6521', instance_name: '2' }] }] });
    assert.equal(findFleetInstance(json, { adbSerial: '0.0.0.0:6520', localId: 'cf-1', instanceNum: 1 }), undefined);
  });

  test('matches on the adb port after a restore has rewritten the webrtc device id', () => {
    // Exactly what a restored group looks like: the id it was created with is gone.
    const json = JSON.stringify({ groups: [{ group_name: 'cvd_1', instances: [
      { adb_port: 6520, instance_name: '1', status: 'Running', webrtc_device_id: 'cvd_1-1-1' },
    ] }] });
    assert.deepEqual(findFleetInstance(json, { adbSerial: '0.0.0.0:6520', localId: 'cf-1', instanceNum: 1 }),
      { group: 'cvd_1', status: 'Running' });
  });

  test('an unparseable or unrecognised document is undefined, never a throw', () => {
    // The caller cold boots on undefined, which is what it did before any of this existed — so a
    // shape change upstream costs 30 seconds, not a broken worker.
    assert.equal(findFleetInstance('not json at all', { adbSerial: 's', localId: 'l', instanceNum: 1 }), undefined);
    assert.equal(findFleetInstance('{"something":"else"}', { adbSerial: 's', localId: 'l', instanceNum: 1 }), undefined);
  });
});

/**
 * D88. The worker DERIVED each device's adb serial as 0.0.0.0:<port>, and every adb call, the boot
 * wait and the udid Appium is handed all used it. cvd 1.57 (what Artifact Registry ships today)
 * connects instances as 127.0.0.1:<port> and says so in cvd fleet. Found on mfarm-cloud on
 * 2026-12-04: the device booted in 43 s and adb answered, under a serial nobody asked for. A host
 * on that cvd would boot every device and register none.
 */
describe('the adb serial is the one cvd reports (D88)', () => {
  const fleet = (serial: string | undefined, status: string) => JSON.stringify({
    groups: [{ group_name: 'cvd_1', instances: [{
      adb_port: 6520, instance_name: '1', status, ...(serial ? { adb_serial: serial } : {}),
    }] }],
  });

  test('a running device cvd reports as 127.0.0.1:6520 is adopted under that serial', async () => {
    await writeFile(join(dir, 'adb.serial'), '127.0.0.1:6520');
    await answer('cvd', 'fleet', fleet('127.0.0.1:6520', 'Running'));
    const d = device();
    await d.start();

    const all = await calls();
    assert.equal(all.some((c) => / create /.test(` ${c} `) || /^cvd .*\bstart\b/.test(c)), false,
      `a running device was rebuilt because adb was asked about the wrong serial:\n${all.join('\n')}`);
    assert.equal(d.info.adbSerial, '127.0.0.1:6520', 'Appium is handed this as its udid');
    const adb = all.filter((c) => c.startsWith('adb -s '));
    assert.ok(adb.length > 0);
    assert.deepEqual(adb.filter((c) => !c.startsWith('adb -s 127.0.0.1:6520 ')), []);
  });

  test('a cold boot on a fresh host waits on the serial cvd reports after create', async () => {
    await writeFile(join(dir, 'adb.serial'), '127.0.0.1:6520');
    await answer('cvd', 'fleet', '[]');
    await writeFile(join(dir, 'cvd.fleet.after-create'), fleet('127.0.0.1:6520', 'Running'));
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    const d = device();
    await d.start();
    assert.equal(d.info.adbSerial, '127.0.0.1:6520');
  });

  test('an older cvd that reports no serial keeps the derived one', async () => {
    await answer('cvd', 'fleet', fleet(undefined, 'Running'));
    const d = device();
    await d.start();
    assert.equal(d.info.adbSerial, '0.0.0.0:6520');
  });
});

describe('start() picks the cheapest correct route', () => {
  test('cold boots with the verified flags when cvd knows nothing', async () => {
    await answer('cvd', 'fleet', '[]');
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    const d = device();
    await d.start();

    const create = await callTo('cvd', 'create');
    assert.match(create, /--host_path=/);
    assert.match(create, /--product_path=/);
    assert.match(create, /--gpu_mode=guest_swiftshader/);
    assert.match(create, /--enable_virtiofs=false/);
    assert.match(create, /--daemon/);
    // start is the verb for an existing group only; a fresh host has none.
    assert.equal((await calls()).some((c) => /^cvd (?!fleet).*\bstart\b/.test(c)), false);
  });

  test('adopts a running group instead of creating a second one', async () => {
    await answer('cvd', 'fleet', JSON.stringify({
      groups: [{ group_name: 'cvd_1', instances: [{ adb_serial: '0.0.0.0:6520', status: 'Running' }] }],
    }));
    const d = device();
    await d.start();

    const all = await calls();
    assert.equal(all.some((c) => c.includes('create')), false, `should not create:\n${all.join('\n')}`);
    assert.equal(all.some((c) => c.startsWith('cvd ') && / start /.test(` ${c} `)), false);
  });

  test('restores a stopped group from its snapshot, selector before the verb', async () => {
    await answer('cvd', 'fleet', JSON.stringify({
      groups: [{ group_name: 'cvd_1', instances: [{ adb_serial: '0.0.0.0:6520', status: 'Stopped' }] }],
    }));
    await mkdir(snapshotDir, { recursive: true });
    await writeFile(join(snapshotDir, 'snapshot.pb'), 'x');
    const d = device();
    await d.start();

    const start = await callTo('cvd', 'start');
    assert.equal(start, `cvd --group_name=cvd_1 start --snapshot_path=${snapshotDir} --daemon`);
    // The device configuration comes back out of the snapshot; passing these again is a documented
    // way to get a confusing failure.
    assert.doesNotMatch(start, /--gpu_mode/);
    assert.doesNotMatch(start, /--enable_virtiofs/);
    assert.equal((await calls()).some((c) => c.includes('create')), false);
  });

  test('restarts a stopped group with no snapshot rather than building a second one', async () => {
    await answer('cvd', 'fleet', JSON.stringify({
      groups: [{ group_name: 'cvd_1', instances: [{ adb_serial: '0.0.0.0:6520', status: 'Stopped' }] }],
    }));
    const d = device();
    await d.start();

    const start = await callTo('cvd', 'start');
    assert.equal(start, 'cvd --group_name=cvd_1 start --daemon');
    assert.equal((await calls()).some((c) => c.includes('create')), false);
  });

  test('a group that claims Running but does not answer adb is restarted, not adopted', async () => {
    await answer('cvd', 'fleet', JSON.stringify({
      groups: [{ group_name: 'cvd_1', instances: [{ adb_serial: '0.0.0.0:6520', status: 'Running' }] }],
    }));
    // cvd reported "Running" for a device crosvm never actually built — the exact shape of issue 12.
    await fails('adb', 'shell', 'device offline');
    const d = device();
    await assert.rejects(d.start(), /did not boot/);
    await callTo('cvd', 'start');
  });

  test('falls back to cvd fleet when create does not name the group', async () => {
    // cf-1 worked all day with an unparsed group name, because with one group cvd falls back to the
    // only one there is. cf-2 then failed its snapshot with "Multiple groups found". So a scrape
    // that comes back empty must be repaired before any later command needs a selector.
    await answer('cvd', 'fleet', JSON.stringify({
      groups: [
        { group_name: 'cvd_1', instances: [{ adb_serial: '0.0.0.0:6520' }] },
        { group_name: 'cvd_2', instances: [{ adb_serial: '0.0.0.0:6521', webrtc_device_id: 'cf-2' }] },
      ],
    }));
    await answer('cvd', 'create', 'nothing here matches the expected format');
    await mkdir(snapshotDir.replace('cf-1', 'cf-2'), { recursive: true });

    const d = new CuttlefishDevice({
      localId: 'cf-2', instanceNum: 2, imageDir,
      snapshotDir: snapshotDir.replace('cf-1', 'cf-2'),
      probe: ok, bootTimeoutMs: 2_000,
    });
    await d.start();
    await d.takeSnapshot();

    // Without the fallback this is a bare `cvd snapshot_take`, which cvd refuses outright on a host
    // running two groups.
    assert.match(await callTo('cvd', 'snapshot_take'), /^cvd --group_name=cvd_2 snapshot_take/);
  });

  test('refuses to start when the environment probe says no', async () => {
    const d = device({ probe: async () => ({ ok: false, reason: 'no /dev/kvm' }) });
    await assert.rejects(d.start(), /no \/dev\/kvm/);
    assert.deepEqual(await calls(), []);
  });
});

describe('snapshot-reset is claimed only when it is true', () => {
  test('a fresh device is not schedulable until its snapshot exists', async () => {
    const d = device({ snapshotDir: undefined });
    assert.equal(d.info.capabilities.includes('snapshot-reset'), false,
      'a device with nowhere to snapshot must not advertise reset — it would throw on release and ' +
      'strand itself in CLEANING');
  });

  test('the first boot takes a snapshot and only then advertises reset', async () => {
    await answer('cvd', 'fleet', '[]');
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    // The fake cvd cannot write a snapshot, so stand one up as the take would have.
    await mkdir(snapshotDir, { recursive: true });
    await writeFile(join(snapshotDir, 'snapshot.pb'), 'x');

    const d = device();
    assert.equal(d.info.capabilities.includes('snapshot-reset'), false);
    await d.start();
    assert.equal(d.info.capabilities.includes('snapshot-reset'), true);
  });

  test('a failed snapshot leaves the device up and unschedulable, not the worker dead', async () => {
    await answer('cvd', 'fleet', '[]');
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    await fails('cvd', 'suspend', 'cannot suspend');

    const d = device();
    await d.start();  // must not throw
    assert.equal(d.info.capabilities.includes('snapshot-reset'), false,
      'no snapshot means the control plane must not schedule tenants here');
  });

  test('an empty snapshot directory does not count as a snapshot', async () => {
    // snapshot_take creates the directory before it fills it, so an empty one is the signature of a
    // take that failed. Restoring from it would fail during a tenant release instead of here.
    await answer('cvd', 'fleet', '[]');
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    await mkdir(snapshotDir, { recursive: true });
    await fails('cvd', 'suspend', 'cannot suspend');

    const d = device();
    await d.start();
    assert.equal(d.info.capabilities.includes('snapshot-reset'), false);
  });
});

describe('snapshot take and restore', () => {
  test('take is suspend -> snapshot_take -> resume, in that order', async () => {
    // A take on a running device is refused outright: "The device is not suspended".
    const d = device();
    await mkdir(snapshotDir, { recursive: true });
    await writeFile(join(snapshotDir, 'snapshot.pb'), 'x');
    await d.takeSnapshot();

    const verbs = (await calls()).filter((c) => c.startsWith('cvd ')).map((c) => c.split(/\s+/).find((a) => !a.startsWith('--') && a !== 'cvd'));
    assert.deepEqual(verbs, ['suspend', 'snapshot_take', 'resume']);
  });

  test('a failed take still resumes the device', async () => {
    await fails('cvd', 'snapshot_take', 'out of disk');
    const d = device();
    await assert.rejects(d.takeSnapshot(), /out of disk/);
    // Otherwise the device is left suspended and every later health probe times out with nothing
    // explaining why.
    await callTo('cvd', 'resume');
  });

  test('reset stops then starts from the snapshot', async () => {
    const d = device();
    await mkdir(snapshotDir, { recursive: true });
    await writeFile(join(snapshotDir, 'snapshot.pb'), 'x');
    await d.resetToSnapshot();

    const start = await callTo('cvd', 'start');
    assert.match(start, new RegExp(`start --snapshot_path=${snapshotDir} --daemon$`));
    await callTo('cvd', 'stop');
  });

  test('reset without a configured snapshot directory says so plainly', async () => {
    const d = device({ snapshotDir: undefined });
    await assert.rejects(d.resetToSnapshot(), /snapshot reset is unavailable/);
  });
});

/**
 * Powerwash mode (ADR-0007).
 *
 * The reason this mode exists is a measurement, not a preference: a snapshot-restored Cuttlefish
 * publishes no display, so a farm that recycles by restore has no live view at all. These tests
 * pin the two things that would silently undo that — resetting the wrong way, and dropping the
 * capability that keeps a device schedulable.
 */
describe('powerwash is a reset, and keeps the device schedulable', () => {
  test('reset powerwashes instead of restoring, and never touches the snapshot', async () => {
    const d = device({ resetMode: 'powerwash' });
    await d.resetToSnapshot();

    await callTo('cvd', 'powerwash');
    const verbs = (await calls()).filter((c) => c.startsWith('cvd ')).map((c) => c.split(/\s+/).find((a) => !a.startsWith('--') && a !== 'cvd'));
    assert.ok(!verbs.includes('start'), 'a powerwash is not a stop-and-start from a snapshot');
    assert.ok(!verbs.includes('snapshot_take'), 'nothing is snapshotted in this mode');
  });

  test('a device with NO snapshot on disk still declares snapshot-reset', async () => {
    // The capability's name says snapshot; what reads it (REQUIRED_FOR_TENANT_USE) means "can be
    // handed to a second tenant". Powerwash satisfies that, and withholding the capability would
    // make every device in this mode unschedulable for the sake of a word.
    const d = device({ resetMode: 'powerwash', snapshotDir: undefined });
    await d.start();
    assert.ok(d.info.capabilities.includes('snapshot-reset'));
  });

  test('device settings are offered only where a reset was measured to undo them: powerwash, not snapshot (ADR-0064 §5)', async () => {
    const wash = device({ resetMode: 'powerwash', snapshotDir: undefined });
    await wash.start();
    assert.ok(wash.info.capabilities.includes('device-settings'));
    assert.equal(typeof wash.applySettings, 'function');
    assert.equal(typeof wash.settingsLeft, 'function');
    await mkdir(snapshotDir, { recursive: true });
    await writeFile(join(snapshotDir, 'snapshot.pb'), 'x');
    const snap = device({ resetMode: 'snapshot' });
    await snap.start();
    assert.ok(snap.info.capabilities.includes('snapshot-reset'), 'a snapshot device still resets');
    assert.ok(!snap.info.capabilities.includes('device-settings'), 'but a snapshot restore was never measured undoing settings');
  });

  test('a snapshot left on disk is IGNORED — the device cold boots instead of restoring', async () => {
    // The bug this pins: powerwash mode changed how a device is RESET and not how it BOOTS, so a
    // snapshot from before the mode was set was still restored on startup. The farm came up
    // restored, published no display, and the live view was gone — which is the one thing this
    // mode exists to prevent.
    await mkdir(snapshotDir, { recursive: true });
    await writeFile(join(snapshotDir, 'snapshot.pb'), 'x');

    const d = device({ resetMode: 'powerwash' });
    await d.start();

    const started = (await calls()).filter((c) => c.startsWith('cvd ') && c.includes(' start'));
    for (const c of started) {
      assert.ok(!c.includes('--snapshot_path'), `booted from a snapshot in powerwash mode: ${c}`);
    }
  });

  test('start does no snapshot work at all in powerwash mode', async () => {
    const d = device({ resetMode: 'powerwash' });
    await d.start();
    const verbs = (await calls()).filter((c) => c.startsWith('cvd ')).map((c) => c.split(/\s+/).find((a) => !a.startsWith('--') && a !== 'cvd'));
    assert.ok(!verbs.includes('snapshot_take'), 'no 4 GB snapshot is taken for a path that never restores');
    assert.ok(!verbs.includes('suspend'), 'and the device is never suspended to take one');
  });
});

/**
 * cvd's instance database outlives the host, and a group that exists is not a group that works.
 * Both shapes were found on the lab VM on 2026-08-18, and both left the farm permanently
 * unschedulable with no human-visible cause beyond "no devices".
 */
describe('a group that exists but does not work is rebuilt, once', () => {
  const countOf = (all: string[], verb: string) =>
    all.filter((c) => c.startsWith('cvd ') && c.split(/\s+/).includes(verb)).length;

  test('a ghost group left by a host reboot is removed and cold booted', async () => {
    // What `cvd fleet` actually reports after the host reboots under a running farm: the group is
    // still recorded, with the start_time from before the reboot, and every process behind it gone.
    await answer('cvd', 'fleet', JSON.stringify({
      groups: [{ group_name: 'cvd_1', instances: [{ adb_port: 6520, instance_name: '1', status: 'Unreachable' }] }],
    }));
    // …and cvd refuses the restore path outright, which is what bricked the farm.
    await fails('cvd', 'start', 'Selected instance group is already started, use `cvd create` to create a new one.');
    await answer('cvd', 'create', 'group:cvd_9|instance(s):1');

    const d = device();
    await d.start();

    const all = await calls();
    assert.equal(countOf(all, 'rm'), 1, `should discard the ghost exactly once:\n${all.join('\n')}`);
    assert.match(await callTo('cvd', 'rm'), /--group_name=cvd_1 rm/);
    assert.equal(countOf(all, 'create'), 1, 'and cold boot exactly one replacement');
  });

  const fleetRunningAt = (instanceDir: string) => JSON.stringify({
    groups: [{
      group_name: 'cvd_1',
      instances: [{ adb_port: 6520, instance_name: '1', status: 'Running', instance_dir: instanceDir }],
    }],
  });

  test('an adopted group whose snapshot names a different HOME retakes it', async () => {
    // The drift this catches: the group was rebuilt while this agent was not running — by an
    // operator, a `cvd reset`, or an older build — so the adopt path finds a healthy device sitting
    // beside a snapshot that can no longer restore into it.
    await answer('cvd', 'fleet', fleetRunningAt('/var/tmp/cvd/1001/NEW/home/cuttlefish/instances/cvd-1'));
    await mkdir(snapshotDir, { recursive: true });
    await writeFile(join(snapshotDir, 'snapshot.pb'), 'x');
    await writeFile(
      join(snapshotDir, 'snapshot_meta_info.json'),
      JSON.stringify({ HOME: '/var/tmp/cvd/1001/OLD/home' }),
    );

    const d = device();
    await d.start();

    const { readdir } = await import('node:fs/promises');
    assert.equal((await readdir(snapshotDir).catch(() => [] as string[])).includes('snapshot.pb'), false);
    await callTo('cvd', 'snapshot_take');
  });

  test('an adopted group whose snapshot matches is left alone', async () => {
    // The expensive false positive: a snapshot is ~4 GB and a needless retake suspends a device a
    // tenant could be using.
    await answer('cvd', 'fleet', fleetRunningAt('/var/tmp/cvd/1001/SAME/home/cuttlefish/instances/cvd-1'));
    await mkdir(snapshotDir, { recursive: true });
    await writeFile(join(snapshotDir, 'snapshot.pb'), 'x');
    await writeFile(
      join(snapshotDir, 'snapshot_meta_info.json'),
      JSON.stringify({ HOME: '/var/tmp/cvd/1001/SAME/home' }),
    );

    const d = device();
    await d.start();

    const all = await calls();
    assert.equal(all.some((c) => c.includes('snapshot_take')), false, `must not retake:\n${all.join('\n')}`);
    assert.equal(d.info.capabilities.includes('snapshot-reset'), true);
  });

  test('metadata it cannot read is never treated as stale', async () => {
    // A snapshot is expensive and the shapes have changed across cvd versions; guessing destroys a
    // good one. Only a HOME actually read and compared may condemn a snapshot.
    await answer('cvd', 'fleet', fleetRunningAt('/var/tmp/cvd/1001/NEW/home/cuttlefish/instances/cvd-1'));
    await mkdir(snapshotDir, { recursive: true });
    await writeFile(join(snapshotDir, 'snapshot.pb'), 'x');
    await writeFile(join(snapshotDir, 'snapshot_meta_info.json'), 'not json at all');

    const d = device();
    await d.start();

    const { readdir } = await import('node:fs/promises');
    assert.equal((await readdir(snapshotDir)).includes('snapshot.pb'), true);
  });

  test('a ghost group takes its stale snapshot down with it', async () => {
    // The trap this closes: bring-up succeeds, the device registers READY advertising
    // `snapshot-reset`, the first session runs green, and then EVERY reset fails, because the
    // snapshot pins the absolute HOME of the group that no longer exists. Seen on the lab VM.
    await answer('cvd', 'fleet', JSON.stringify({
      groups: [{ group_name: 'cvd_1', instances: [{ adb_port: 6520, instance_name: '1', status: 'Unreachable' }] }],
    }));
    await fails('cvd', 'start', 'Selected instance group is already started');
    await answer('cvd', 'create', 'group:cvd_9|instance(s):1');
    await mkdir(snapshotDir, { recursive: true });
    await writeFile(join(snapshotDir, 'snapshot.pb'), 'taken under the group we are about to destroy');

    const d = device();
    await d.start();

    const { readdir } = await import('node:fs/promises');
    const left = await readdir(snapshotDir).catch(() => [] as string[]);
    assert.equal(left.includes('snapshot.pb'), false, 'the stale snapshot must not survive the rebuild');
    // …and a fresh one is taken against the group that now exists.
    await callTo('cvd', 'snapshot_take');
  });

  test('a restarted group that cannot snapshot is discarded and rebuilt', async () => {
    // Snapshot support is a boot-time property, so a group booted without it restarts, boots, and
    // answers adb while being permanently unable to suspend.
    await answer('cvd', 'fleet', JSON.stringify({
      groups: [{ group_name: 'cvd_1', instances: [{ adb_port: 6520, instance_name: '1', status: 'Stopped' }] }],
    }));
    await fails('cvd', 'suspend', 'LauncherResponse::kError');
    await answer('cvd', 'create', 'group:cvd_9|instance(s):1');

    const d = device();
    await d.start();

    const all = await calls();
    assert.equal(countOf(all, 'rm'), 1, `the unusable group must be discarded:\n${all.join('\n')}`);
    assert.equal(countOf(all, 'create'), 1, 'and replaced by a cold boot');
    // Bounded: the rebuild is attempted once, not until the host falls over.
    assert.equal(countOf(all, 'suspend'), 2, 'one snapshot attempt per group, and no more');
  });

  test('a freshly created group that cannot snapshot is NOT rebuilt', async () => {
    // The distinction the retry turns on: a group this agent just built and which still cannot
    // snapshot is a host problem — kernel, apparmor, disk — and rebuilding it is a boot loop that
    // hides the real cause.
    await answer('cvd', 'fleet', '[]');
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    await fails('cvd', 'suspend', 'LauncherResponse::kError');

    const d = device();
    await d.start();

    const all = await calls();
    assert.equal(countOf(all, 'rm'), 0, `nothing to discard on a fresh group:\n${all.join('\n')}`);
    assert.equal(countOf(all, 'create'), 1, 'and no second cold boot');
    assert.equal(d.info.capabilities.includes('snapshot-reset'), false, 'and it stays unschedulable');
  });

  test('a failed take leaves no directory behind to be mistaken for a snapshot', async () => {
    await answer('cvd', 'fleet', '[]');
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    await fails('cvd', 'snapshot_take', 'out of disk');

    const d = device();
    await d.start();

    // `snapshotOnDisk` reads any content as a usable snapshot, so a partial take advertised as
    // `snapshot-reset` would fail on a tenant's session rather than here.
    const { readdir } = await import('node:fs/promises');
    assert.deepEqual(await readdir(snapshotDir).catch(() => []), []);
    assert.equal(d.info.capabilities.includes('snapshot-reset'), false);
  });
});

/**
 * Device profiles (ADR-0016).
 *
 * The first test is the important one, and it is a REGRESSION TEST FOR DEVICES THAT ARE NOT BEING
 * CHANGED. `cf-3` and `cf-4` join a host that is already serving `cf-1` and `cf-2`, and the whole
 * safety argument for doing that rests on one claim: a device with no profile is handed exactly the
 * command line it was handed before profiles existed. So that claim is asserted as a whole string
 * equality rather than a set of `assert.match` calls — a subset assertion cannot catch a flag ADDED
 * to the shared path, which is precisely the mistake that would re-boot the working pair into a
 * configuration nobody chose.
 */
describe('device profiles', () => {
  const UNPROFILED_CREATE = (image: string) => 'cvd create'
    + ` --host_path=${image}`
    + ` --product_path=${image}`
    + ' --instance_nums=1'
    + ' --start_webrtc=true'
    + ' --webrtc_device_id=cf-1'
    + ' --gpu_mode=guest_swiftshader'
    + ' --enable_virtiofs=false'
    + ' --report_anonymous_usage_stats=n'
    + ' --daemon';

  test('a device with NO profile cold boots exactly as it did before profiles existed', async () => {
    await answer('cvd', 'fleet', '[]');
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');

    const d = device();
    await d.start();

    // Whole-line equality on purpose. If this fails because a flag was added deliberately, the fix
    // is to update this string AND to understand that every unprofiled device on every existing
    // farm changes its boot configuration the next time it is created.
    assert.equal(await callTo('cvd', 'create'), UNPROFILED_CREATE(imageDir));
    assert.equal(d.info.model, 'cuttlefish');
    assert.deepEqual(d.info.screen, { width: 720, height: 1280, density: 320 });
    assert.equal(d.info.profile, undefined);
  });

  test('a profiled device carries its panel, memory and cores to cvd', async () => {
    await answer('cvd', 'fleet', '[]');
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');

    const d = device({ profile: DEVICE_PROFILES['mfarm-x1-pro'] });
    await d.start();

    const create = await callTo('cvd', 'create');
    assert.match(create, /--display0=width=1080,height=2340,dpi=450,refresh_rate_hz=60/);
    assert.match(create, /--memory_mb=8192/);
    assert.match(create, /--cpus=4/);
    // The flags it shares with every other device are still there — a profile ADDS, it never
    // replaces, and a profiled device that lost --enable_virtiofs=false could never be snapshotted.
    assert.match(create, /--enable_virtiofs=false/);
    assert.match(create, /--daemon/);
  });

  test('a profiled device reports the profile it was built from', () => {
    const d = device({ profile: DEVICE_PROFILES['mfarm-x1'] });
    assert.equal(d.info.model, 'MFARM X1');
    assert.deepEqual(d.info.screen, { width: 1080, height: 2340, density: 480 });
    assert.equal(d.info.profile, 'mfarm-x1');
  });

  test('ABIs are READ FROM THE GUEST, never assumed', async () => {
    // This was hard-coded to ['x86_64','x86'] and both entries were wrong — the real image reports
    // `x86_64,arm64-v8a`. The install preflight acts on this list, so a guess here refuses builds
    // the platform would have accepted. Asserted against a scripted getprop for that reason.
    await answer('cvd', 'fleet', '[]');
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    await answerProp('adb', 'ro.product.cpu.abilist', 'x86_64,arm64-v8a');

    const d = device();
    assert.equal(d.info.abis, undefined, 'nothing is claimed before the device has been asked');
    await d.start();
    assert.deepEqual(d.info.abis, ['x86_64', 'arm64-v8a']);
  });

  test('D128: the farm image ACCEPTS arm64-v8a and EXECUTES only x86_64, and says so', async () => {
    // The lab's real answers, 2026-12-25 (AOSP 17, build 17087704): abilist lists arm64-v8a, the
    // primary ABI is x86_64, and the native bridge is `0`. An arm64-only probe APK installed and
    // died with `UnsatisfiedLinkError … EM_AARCH64 (183) instead of EM_X86_64 (62)`.
    await answer('cvd', 'fleet', '[]');
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    await answerProp('adb', 'ro.product.cpu.abilist', 'x86_64,arm64-v8a');
    await answerProp('adb', 'ro.product.cpu.abi', 'x86_64');
    await answerProp('adb', 'ro.dalvik.vm.native.bridge', '0');

    const d = device();
    await d.start();
    assert.deepEqual(d.info.abis, ['x86_64', 'arm64-v8a'], 'the accepted list is unchanged');
    assert.deepEqual(d.info.nativeAbis, ['x86_64']);
    assert.equal(d.info.abiBridge, null, '`0` is Android\'s own spelling of "no bridge"');
  });

  test('an image with an ARM translator names it', async () => {
    await answer('cvd', 'fleet', '[]');
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    await answerProp('adb', 'ro.product.cpu.abilist', 'x86_64,x86,arm64-v8a,armeabi-v7a');
    await answerProp('adb', 'ro.product.cpu.abi', 'x86_64');
    await answerProp('adb', 'ro.dalvik.vm.native.bridge', 'libndk_translation.so');

    const d = device();
    await d.start();
    assert.deepEqual(d.info.nativeAbis, ['x86_64', 'x86']);
    assert.equal(d.info.abiBridge, 'libndk_translation.so');
  });

  test('an unread bridge publishes no native list, since "no translation" refuses installs', async () => {
    await answer('cvd', 'fleet', '[]');
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    await answerProp('adb', 'ro.product.cpu.abilist', 'x86_64,arm64-v8a');
    await answerProp('adb', 'ro.product.cpu.abi', 'x86_64');
    await failsProp('adb', 'ro.dalvik.vm.native.bridge', 'device offline');

    const d = device();
    await d.start();
    assert.deepEqual(d.info.abis, ['x86_64', 'arm64-v8a']);
    assert.equal(d.info.nativeAbis, undefined);
    assert.equal(d.info.abiBridge, undefined);
  });

  test('a device that cannot answer getprop claims no ABIs rather than none', async () => {
    // undefined and [] are read differently downstream: "nobody looked" blocks no install, while
    // "executes nothing" would block every one of them.
    await answer('cvd', 'fleet', '[]');
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    await failsProp('adb', 'ro.product.cpu.abilist', 'device offline');

    const d = device();
    await d.start().catch(() => {});
    assert.equal(d.info.abis, undefined);
  });

  test('profileFlags is empty without a profile', () => {
    // Stated on its own because it is the single fact cf-1 and cf-2 depend on.
    assert.deepEqual(profileFlags(undefined), []);
  });
});

/**
 * A RESET WRITES NOTHING INTO THE GUEST — ADR-0017, and this suite is the guard on that.
 *
 * Until 2026-08-29 a profiled device rewrote its build properties after every powerwash, so that it
 * came back reporting `ro.product.model = SM-S938B`. Measured, not assumed: `cvd powerwash` wipes
 * the overlayfs those properties live in, so they had to be re-applied on every single reset, at the
 * cost of two extra reboots — ~100s against ~40s.
 *
 * That went away with the spoofing. The device is an MFARM X1 Pro, which is a true statement needing
 * no guest edit at all, and geometry comes back on its own because it is a boot flag in cvd's
 * instance database rather than guest state.
 *
 * These tests assert the ABSENCE of that machinery, which is the only way an absence stays absent.
 * They would all pass trivially if `resetToSnapshot` stopped running — so each one first proves the
 * reset actually happened.
 */
describe('a reset touches guest state and nothing else', () => {
  async function poweredWash(overrides: Record<string, unknown> = {}) {
    await answer('cvd', 'fleet', '[]');
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    const d = device({ resetMode: 'powerwash', ...overrides });
    await d.start();
    await d.resetToSnapshot();
    return d;
  }

  test('a PROFILED device writes no build properties and needs no extra reboot', async () => {
    await poweredWash({ profile: DEVICE_PROFILES['mfarm-x1-pro'] });
    const all = await calls();
    const log = all.join('\n');

    // The reset really ran — otherwise every assertion below is vacuous.
    assert.ok(all.some((c) => /\bpowerwash\b/.test(c)), `no powerwash happened:\n${log}`);

    assert.equal(all.some((c) => c.includes('build.prop')), false, `wrote guest properties:\n${log}`);
    assert.equal(all.some((c) => c.includes('remount')), false, 'no partition is remounted');
    assert.equal(all.some((c) => /\bdisable-verity\b/.test(c)), false, 'verity is left alone');
    // The two reboots were the whole ~60s cost. A powerwash reboots the device itself; the reset
    // path must add none of its own.
    assert.equal(all.filter((c) => /\badb\b.*\breboot\b/.test(c)).length, 0, 'no adb-driven reboots');
  });

  test('an UNPROFILED device resets exactly as it always did', async () => {
    // cf-1 and cf-2 reset by powerwash several times a day, and this path never changed.
    await poweredWash();
    const all = await calls();
    assert.ok(all.some((c) => /\bpowerwash\b/.test(c)));
    assert.equal(all.some((c) => c.includes('build.prop')), false, `nothing written:\n${all.join('\n')}`);
    assert.equal(all.some((c) => c.includes('remount')), false, 'and no remount');
  });

  test('a profiled and an unprofiled reset issue the SAME adb calls', async () => {
    // The strongest form of the claim: after ADR-0017 a profile changes what a device is CREATED
    // with and nothing about how it is reset. Asserted as an equality so a new adb step added to
    // one path and not the other fails here rather than as a timing difference in production.
    await poweredWash({ profile: DEVICE_PROFILES['mfarm-x1-pro'] });
    const profiled = (await calls()).filter((c) => c.startsWith('adb'));

    // Truncate the recorded calls rather than rebuild the fake environment: `beforeEach` runs
    // between TESTS, and both halves of this comparison have to happen inside one.
    await writeFile(log, '');
    await poweredWash();
    const plain = (await calls()).filter((c) => c.startsWith('adb'));

    assert.ok(profiled.length > 0, 'the profiled reset issued no adb calls at all — check the fake');
    assert.deepEqual(profiled, plain, 'a profile still changes the reset path');
  });
});

/**
 * A RESTART MUST NOT SILENTLY RESIZE A PROFILED DEVICE.
 *
 * Measured on hardware: `cvd start --daemon` brought cf-3 back at the image default 720x1280
 * instead of its profile's own panel, so the console drew a device shape the guest was not using.
 * A device that lies about its size is worse than one that never claimed a size, and this is the
 * path a host reboot takes.
 */
describe('a restart preserves the profile geometry', () => {
  async function restarted(overrides: Record<string, unknown> = {}) {
    // A group cvd knows about but that is not running: the restart path, not adopt and not create.
    await answer('cvd', 'fleet', JSON.stringify({
      groups: [{ group_name: 'cvd_1', instances: [{ adb_port: 6520, instance_name: '1', status: 'Stopped' }] }],
    }));
    const d = device({ resetMode: 'powerwash', ...overrides });
    await d.start();
    return d;
  }

  test('a profiled device restarts WITH its display, memory and cores', async () => {
    await restarted({ profile: DEVICE_PROFILES['mfarm-x1-pro'] });
    const start = (await calls()).find((c) => /^cvd .*\bstart\b/.test(c) && !c.includes('fleet'));
    assert.ok(start, 'expected a restart');
    assert.match(start, /--display0=width=1080,height=2340,dpi=450/);
    assert.match(start, /--memory_mb=8192/);
    assert.match(start, /--cpus=4/);
  });

  test('an unprofiled device restarts exactly as it always did', async () => {
    await restarted();
    const start = (await calls()).find((c) => /^cvd .*\bstart\b/.test(c) && !c.includes('fleet'));
    assert.ok(start);
    assert.doesNotMatch(start, /--display0|--memory_mb|--cpus/, 'cf-1 and cf-2 gain no flags');
  });
});

/**
 * ROTATION, which shipped broken and had no test at all.
 *
 * `rotate` shelled out to `/vendor/bin/cuttlefish_sensor_injection`. On this farm's Android 17
 * image that binary ABORTS on every invocation — the sensors HAL does not implement
 * `DATA_INJECTION` and the tool answers that with a CHECK:
 *
 *     F cuttlefish_sensor_injection: Check failed: result.isOk()
 *       Unable to set ISensors operation mode to DATA_INJECTION: Status(-7, EX_UNSUPPORTED_OPERATION)
 *     F libc: Fatal signal 6 (SIGABRT)
 *
 * The old guard sniffed stdout for "not found", never matched, and the exit code surfaced to the
 * person pressing the button as `adb exited 134:`. Rotation is a P0 control and had ZERO coverage,
 * which is the whole reason a crash could ship.
 *
 * The fake models a device that honours rotation, so these assert the read-back rather than just
 * the argv — a rotate that issues a perfect command and changes nothing is the failure that was
 * actually shipped.
 */
describe('rotate turns the device, or says who refused', () => {
  async function booted(overrides: Record<string, unknown> = {}) {
    await answer('cvd', 'fleet', '[]');
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    await answerDumpsys('adb', 'window', 'mRotation=ROTATION_0');
    const d = device(overrides);
    await d.start();
    return d;
  }

  test('rotating right advances one quarter turn, and is read back', async () => {
    const d = await booted();
    await d.rotate('right');
    const cmd = (await calls()).find((c) => c.includes('user-rotation'));
    assert.ok(cmd, `no rotation command was issued:\n${(await calls()).join('\n')}`);
    assert.match(cmd, /wm user-rotation lock 1/);
  });

  test('rotating left goes the other way without a negative modulo', async () => {
    // `(0 - 1) % 4` is -1 in JavaScript, and `wm user-rotation lock -1` is not a rotation. The
    // implementation adds 3 instead; this is the test that keeps it that way.
    const d = await booted();
    await d.rotate('left');
    const cmd = (await calls()).find((c) => c.includes('user-rotation'));
    assert.match(cmd!, /wm user-rotation lock 3/);
  });

  test('it turns from wherever the device already is, not from zero', async () => {
    await answer('cvd', 'fleet', '[]');
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    await answerDumpsys('adb', 'window', 'mRotation=ROTATION_270');
    const d = device();
    await d.start();
    await d.rotate('right');
    const cmd = (await calls()).find((c) => c.includes('user-rotation'));
    assert.match(cmd!, /wm user-rotation lock 0/, '270 + 90 wraps to 0, not to 4');
  });

  test('NEVER the sensor binary — it aborts on this image', async () => {
    const d = await booted();
    await d.rotate('right');
    const all = (await calls()).join('\n');
    assert.doesNotMatch(all, /cuttlefish_sensor_injection/,
      'the sensor path SIGABRTs; reaching for it again is the regression this guards');
  });

  test('an app that will not turn is explained, not reported as a device fault', async () => {
    // AOSP's launcher is portrait-locked, so rotating on the home screen correctly does nothing —
    // a real phone behaves identically. Verified on hardware: the launcher stays at ROTATION_0
    // while Settings, same device and same command, reaches ROTATION_90.
    const d = await booted();
    await lockRotation();
    await assert.rejects(d.rotate('right'), (e: Error) => {
      assert.match(e.message, /locked to its current orientation/);
      assert.match(e.message, /a real phone does the same thing/,
        'the message has to say this is not the farm failing');
      assert.doesNotMatch(e.message, /exited \d+/, 'never a raw exit code');
      return true;
    });
  });
});

/**
 * Host-side recording (S5, docs/VIDEO_EVIDENCE.md).
 *
 * WHAT THESE CANNOT TELL YOU, stated here because the temptation to trust them is strongest on the
 * one feature whose whole justification is a measurement: they do not show that recording is cheap,
 * that the file plays, or that cvd agrees with the command line. Those were established on the farm
 * on 2026-09-07 — `deploy/measure-video-cost.mjs`, 6/6 rounds at 29.9fps recorded against 29.9fps
 * not, ~300 KB of real VP8 per round. These keep the plumbing from drifting away from that.
 */
describe('recording runs on the host, and the file is kept only when asked', () => {
  /** `<imageDir>/bin/record_cvd`, which is where the cvd host package puts it. */
  async function installRecordCvd(opts: { recordingDir: string; failStop?: boolean }): Promise<void> {
    const binDir = join(imageDir, 'bin');
    await mkdir(binDir, { recursive: true });
    await mkdir(opts.recordingDir, { recursive: true });
    // Writes the .webm on `stop`, the way mkvmuxer finalizes a segment there. `start` only logs.
    await writeFile(join(binDir, 'record_cvd'), `#!/bin/sh
printf 'record_cvd %s\\n' "$*" >> "$FAKE_LOG"
if [ "$1" = stop ]; then
  ${opts.failStop ? 'echo "streamer is not answering" >&2; exit 1' : ''}
  printf 'fake-vp8-bytes' > "${opts.recordingDir}/recording_cvd-1_display_0_999.webm"
fi
exit 0
`);
    await chmod(join(binDir, 'record_cvd'), 0o755);
  }

  /** A running group whose instance dir is inside the temp tree, so `recordingDirs` can find it. */
  async function fleetWithInstanceDir(instanceDir: string): Promise<void> {
    await answer('cvd', 'fleet', JSON.stringify({
      groups: [{
        group_name: 'cvd_1',
        instances: [{ adb_serial: '0.0.0.0:6520', status: 'Running', instance_dir: instanceDir }],
      }],
    }));
  }

  test('start invokes record_cvd for THIS instance and anchors the clock', async () => {
    const instanceDir = join(dir, 'cvd-1');
    await fleetWithInstanceDir(instanceDir);
    await installRecordCvd({ recordingDir: join(instanceDir, 'recording') });

    const d = device({ instanceNum: 3 });
    const before = Date.now();
    const { startedAt } = await d.startRecording();

    const call = await callTo('record_cvd', 'start');
    assert.match(call, /--instance_num=3/, 'must name the instance, or it records another tenant');
    // The anchor is taken AFTER the call returns — see startRecording. Asserting the ordering
    // rather than a value, because a value would only assert that Date.now() works.
    assert.ok(startedAt >= before, 'the anchor cannot predate the request');
  });

  test('refuses a second start rather than silently recording twice', async () => {
    const instanceDir = join(dir, 'cvd-1');
    await fleetWithInstanceDir(instanceDir);
    await installRecordCvd({ recordingDir: join(instanceDir, 'recording') });

    const d = device();
    await d.startRecording();
    await assert.rejects(() => d.startRecording(), /already recording/);
  });

  test('stop hands back the NEW file, never one that was already there', async () => {
    const instanceDir = join(dir, 'cvd-1');
    const recordingDir = join(instanceDir, 'recording');
    await fleetWithInstanceDir(instanceDir);
    await installRecordCvd({ recordingDir });
    // A previous session's recording, still on disk. Picking this one would attach the WRONG
    // TENANT'S VIDEO to this session, which is the failure this test exists for.
    await writeFile(join(recordingDir, 'recording_cvd-1_display_0_111.webm'), 'older session');

    const d = device();
    await d.startRecording();
    const rec = await d.stopRecording({ keep: true });

    assert.ok(rec, 'a recording was made and kept');
    assert.match(rec.path, /_999\.webm$/, `picked ${rec.path}`);
    assert.equal(rec.bytes, 'fake-vp8-bytes'.length);
    assert.equal(rec.partial, false);
    assert.ok(rec.stoppedAt >= rec.startedAt);
    assert.match(await callTo('record_cvd', 'stop'), /--instance_num=1/);
  });

  test('keep:false deletes the file and returns nothing', async () => {
    const instanceDir = join(dir, 'cvd-1');
    const recordingDir = join(instanceDir, 'recording');
    await fleetWithInstanceDir(instanceDir);
    await installRecordCvd({ recordingDir });

    const d = device();
    await d.startRecording();
    assert.equal(await d.stopRecording({ keep: false }), null);

    // THE POINT OF THE WHOLE keep FLAG. A farm that keeps every recording fills the control
    // plane's disk in about a day; the deletion has to be the default path through the code.
    const left = (await readFile(join(recordingDir, 'recording_cvd-1_display_0_999.webm'), 'utf8')
      .then(() => 'still there').catch(() => 'gone'));
    assert.equal(left, 'gone');
  });

  test('a stop that fails still yields the file, flagged partial', async () => {
    const instanceDir = join(dir, 'cvd-1');
    const recordingDir = join(instanceDir, 'recording');
    await fleetWithInstanceDir(instanceDir);
    await installRecordCvd({ recordingDir, failStop: true });
    // What a crashed device leaves behind: bytes on disk that no `stop` ever finalized.
    await writeFile(join(recordingDir, 'recording_cvd-1_display_0_777.webm'), 'half a segment');

    const d = device();
    // The pre-existing file must not be mistaken for this session's, so start AFTER writing it and
    // then write the "crash" file while recording.
    await d.startRecording();
    await writeFile(join(recordingDir, 'recording_cvd-1_display_0_888.webm'), 'crash residue');

    const rec = await d.stopRecording({ keep: true });
    assert.ok(rec, 'a partial recording is still evidence');
    assert.match(rec.path, /_888\.webm$/);
    assert.equal(rec.partial, true, 'a recording that did not stop cleanly must say so');
  });

  test('stopping when nothing was started is not an error', async () => {
    const d = device();
    assert.equal(await d.stopRecording({ keep: true }), null);
  });

  test('the recording capability is declared only when record_cvd is on disk', async () => {
    await answer('cvd', 'fleet', JSON.stringify({
      groups: [{ group_name: 'cvd_1', instances: [{ adb_serial: '0.0.0.0:6520', status: 'Running' }] }],
    }));

    // ADR-0003: a capability is observed state. A host package built before `RecordingManager`
    // replaced the old --record_screen flag genuinely does not ship this tool, and this device may
    // not claim a verb it cannot perform.
    const without = device({ resetMode: 'powerwash' });
    await without.start();
    assert.equal(without.info.capabilities.includes('recording'), false);

    await installRecordCvd({ recordingDir: join(dir, 'cvd-1', 'recording') });
    const withIt = device({ resetMode: 'powerwash' });
    await withIt.start();
    assert.equal(withIt.info.capabilities.includes('recording'), true);
  });
});

/**
 * A recorder must not outlive its stop path (ADR-0032, the P1 family found 2026-09-07).
 *
 * `stopRecording` has exactly one caller — the teardown that runs when a device is released — and
 * there are three ways to miss it: the agent restarts mid-session, a quarantine recovery resets the
 * device down another branch, or the upload fails and leaves a file nothing references. ADR-0032
 * claims the teardown "runs on every path a session can end"; that is true of the paths a SESSION
 * takes and false of the paths an AGENT takes, and this is the reconciliation that closes the gap.
 */
describe('reconciling recordings a teardown never reached', () => {
  async function installRecordCvd(recordingDir: string): Promise<void> {
    const binDir = join(imageDir, 'bin');
    await mkdir(binDir, { recursive: true });
    await mkdir(recordingDir, { recursive: true });
    await writeFile(join(binDir, 'record_cvd'), `#!/bin/sh
printf 'record_cvd %s\\n' "$*" >> "$FAKE_LOG"
exit 0
`);
    await chmod(join(binDir, 'record_cvd'), 0o755);
  }

  async function fleetWithInstanceDir(instanceDir: string): Promise<void> {
    await answer('cvd', 'fleet', JSON.stringify({
      groups: [{
        group_name: 'cvd_1',
        instances: [{ adb_serial: '0.0.0.0:6520', status: 'Running', instance_dir: instanceDir }],
      }],
    }));
  }

  /** Write a `.webm` and backdate it, so an age-based sweep can be tested in milliseconds. */
  async function aged(dir: string, name: string, ageMs: number): Promise<string> {
    const path = join(dir, name);
    await writeFile(path, 'bytes');
    const when = new Date(Date.now() - ageMs);
    await utimes(path, when, when);
    return path;
  }

  const exists = (p: string) => stat(p).then(() => true).catch(() => false);

  test('a stop is issued at startup, and only reported when there is evidence', async () => {
    const instanceDir = join(dir, 'cvd-1');
    await fleetWithInstanceDir(instanceDir);
    await installRecordCvd(join(instanceDir, 'recording'));

    /**
     * THE STOP IS ISSUED EVEN WITH NOTHING TO STOP — it is a safety net, and it is cheap.
     *
     * But `stopped` stays FALSE, and that is the whole point of this case. Measured on the farm:
     * `record_cvd stop` prints "stop was successful" and exits 0 against an instance with no
     * recorder, on a host with no devices booted at all. A first draft reported an abandoned
     * recorder from that exit code, which would have logged a warning on every clean boot of every
     * device. A control that cries wolf every morning is not a control.
     */
    const d = device();
    const quiet = await d.reconcileRecordings(60_000, { stopOrphans: true });
    assert.match(await callTo('record_cvd', 'stop'), /--instance_num=1/);
    assert.equal(quiet.stopped, false, 'an exit code that is always 0 is not evidence');

    // A recording written seconds ago, at a moment when this agent has started none, IS evidence.
    await writeFile(join(instanceDir, 'recording', 'recording_cvd-1_display_0_999.webm'), 'live');
    const d2 = device();
    const found = await d2.reconcileRecordings(60_000, { stopOrphans: true });
    assert.equal(found.stopped, true, 'a file written seconds ago is a live encoder');
  });

  test('no stop is issued without the flag, whatever is on disk', async () => {
    const instanceDir = join(dir, 'cvd-1');
    await fleetWithInstanceDir(instanceDir);
    await installRecordCvd(join(instanceDir, 'recording'));
    await writeFile(join(instanceDir, 'recording', 'recording_cvd-1_display_0_888.webm'), 'live');

    // The guard that keeps housekeeping from killing a recording in progress: on a reset the
    // recorder COULD be ours, and a sweep that can stop a live one is worse than the leak.
    const d = device();
    const r = await d.reconcileRecordings(60_000);
    assert.equal(r.stopped, false);
    assert.equal((await calls()).some((c) => c.startsWith('record_cvd ')), false,
      'a reset-time sweep must never issue a stop');
  });

  test('a recording this agent started is never stopped by reconciliation', async () => {
    const instanceDir = join(dir, 'cvd-1');
    await fleetWithInstanceDir(instanceDir);
    await installRecordCvd(join(instanceDir, 'recording'));

    const d = device();
    await d.startRecording();
    const r = await d.reconcileRecordings(60_000, { stopOrphans: true });
    // THE ONE FAILURE THIS MUST NOT HAVE. Stopping the session that is running right now would
    // destroy the evidence of the very run somebody is watching.
    assert.equal(r.stopped, false, 'a live recording must survive reconciliation');
  });

  test('a stale recording is swept and a fresh one is left alone', async () => {
    const instanceDir = join(dir, 'cvd-1');
    const recordingDir = join(instanceDir, 'recording');
    await fleetWithInstanceDir(instanceDir);
    await installRecordCvd(recordingDir);

    // What a failed upload or a restarted agent leaves behind: a file nothing references, so no
    // other cleanup in the system can see it.
    const old = await aged(recordingDir, 'recording_cvd-1_display_0_111.webm', 10 * 60_000);
    // And one that could still be being written. Age is measured on mtime, which on a file being
    // written moves continuously, so a recording in progress can never be old enough to sweep.
    const fresh = await aged(recordingDir, 'recording_cvd-1_display_0_222.webm', 5_000);
    // Not a recording at all. A sweep that took this would delete cvd's own files.
    const other = join(recordingDir, 'notes.txt');
    await writeFile(other, 'not a recording');

    const d = device();
    const r = await d.reconcileRecordings(60_000);

    assert.equal(r.deleted, 1);
    assert.equal(await exists(old), false, 'the stale recording is swept');
    assert.equal(await exists(fresh), true, 'a recording that could still be writing is left alone');
    assert.equal(await exists(other), true, 'only .webm files are swept');
  });
});

/**
 * The address a guest reaches its host on — ADR-0037's first hop, parsed from the guest's own
 * routing table.
 *
 * THE FIXTURE IS REAL. Every line below was read off `cf-1` on the lab host (AOSP 17, cvd, four
 * instances) on 2026-09-12 with `adb shell ip route show table all`, trimmed only of the IPv6 rows
 * that carry no IPv4 gateway. That matters because the trap here is specific to what Cuttlefish
 * actually emits, and an invented fixture would not contain it.
 */
describe('the guest gateway a device proxy binds', () => {
  const REAL_CF1_TABLE = `224.0.0.0/24 dev buried_eth0 table 1000000015 proto static scope link 
default dev dummy0 table 1002 proto static scope link 
default via 192.168.97.1 dev buried_eth0 table 1015 proto static mtu 1500 
192.168.97.0/30 dev buried_eth0 table 1015 proto static scope link 
192.168.97.0/30 dev buried_eth0 proto kernel scope link src 192.168.97.2 
local 127.0.0.0/8 dev lo table local proto kernel scope host src 127.0.0.1 
local 192.168.97.2 dev buried_eth0 table local proto kernel scope host src 192.168.97.2 
broadcast 192.168.97.3 dev buried_eth0 table local proto kernel scope link src 192.168.97.2 `;

  test('reads the host side of the /30 cvd gave this instance', () => {
    assert.equal(defaultGatewayFrom(REAL_CF1_TABLE), '192.168.97.1');
  });

  test('does not take dummy0, which is the default with nowhere to go', () => {
    // `default dev dummy0` comes FIRST in the real table. A parser that matched the bare word
    // would take that line, find no address in it, and bind the proxy to nothing — and the guest
    // would then time out against a listener that was never started, with nothing in any log.
    const dummyOnly = 'default dev dummy0 table 1002 proto static scope link \n';
    assert.equal(defaultGatewayFrom(dummyOnly), undefined);
  });

  test('a guest with no route off its own subnet answers nothing', () => {
    // Which is what `refreshProxyCapability` reads as "this device cannot be proxied", so the
    // device does not declare `network-proxy` and is never allocated to a tunnelled session.
    assert.equal(defaultGatewayFrom('192.168.97.0/30 dev buried_eth0 proto kernel scope link\n'), undefined);
  });

  test('the second instance gets its own gateway, not the first one', () => {
    // Measured on the lab: cf-1 sits on .2 with the host at .1, cf-2 on .6 with the host at .5.
    // One shared address would make "which device sent this" a guess about which tenant's network
    // to open — see the one-listener-per-device note in `device-proxy.ts`.
    const cf2 = 'default via 192.168.97.5 dev buried_eth0 table 1015 proto static mtu 1500 \n';
    assert.equal(defaultGatewayFrom(cf2), '192.168.97.5');
  });
});

/**
 * ADR-0077: a location goes to the device's GNSS proxy on the HOST, so a guest powerwash does not
 * undo it. These hold the reset to putting it back, and the device to admitting when it could not.
 */
describe('location is set on the host and put back by every reset', () => {
  async function installUpdateLocation(opts: { fail?: boolean } = {}): Promise<void> {
    const binDir = join(imageDir, 'bin');
    await mkdir(binDir, { recursive: true });
    await writeFile(join(binDir, 'cvd_update_location'), `#!/bin/sh
printf 'cvd_update_location HOME=%s %s\\n' "$HOME" "$*" >> "$FAKE_LOG"
${opts.fail ? 'echo "Failed to send gps location data" >&2; exit 1' : 'exit 0'}
`);
    await chmod(join(binDir, 'cvd_update_location'), 0o755);
  }
  async function fleetAt(instanceDir: string, adbSerial = '0.0.0.0:6520'): Promise<void> {
    await answer('cvd', 'fleet', JSON.stringify({
      groups: [{ group_name: 'cvd_1', instances: [{ adb_serial: adbSerial, status: 'Running', instance_dir: instanceDir }] }],
    }));
  }
  const locationCalls = async () => (await calls()).filter((c) => c.startsWith('cvd_update_location'));

  test('declared only when the host tool is there; setting one names THIS instance and the group HOME', async () => {
    const home = join(dir, 'group-home');
    await fleetAt(join(home, 'cuttlefish', 'instances', 'cvd-2'), '0.0.0.0:6521');
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    const without = device();
    await without.start();
    assert.ok(!without.info.capabilities.includes('location'), 'no tool, no claim');

    await installUpdateLocation();
    const d = device({ instanceNum: 2 });
    await d.start();
    assert.ok(d.info.capabilities.includes('location'));
    await d.setLocation({ latitude: 12.9716, longitude: 77.5946, altitude: 920 });
    const last = (await locationCalls()).at(-1)!;
    assert.match(last, /--instance_num=2/);
    assert.match(last, /--latitude=12\.9716 --longitude=77\.5946 --elevation=920/);
    assert.match(last, new RegExp(`HOME=${home} `), 'the group HOME, or it reads a stale config and fails');
    assert.equal(await d.locationLeft(), 'its location could not be put back to the default, so the last session\'s may still be in force',
      'a location in force is not a clean device');
  });

  test('a reset puts the default back, and only then is the device clean', async () => {
    await fleetAt(join(dir, 'h', 'cuttlefish', 'instances', 'cvd-1'));
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    await installUpdateLocation();
    const d = device({ resetMode: 'powerwash' });
    await d.start();
    await d.setLocation({ latitude: 48.8566, longitude: 2.3522 });
    await d.resetToSnapshot();
    const last = (await locationCalls()).at(-1)!;
    assert.match(last, /--latitude=37\.422001 --longitude=-122\.084061/, 'back to the boot default');
    assert.equal(await d.locationLeft(), null);
  });

  test('a reset that could not put it back says so, and does not fail the reset itself', async () => {
    await fleetAt(join(dir, 'h', 'cuttlefish', 'instances', 'cvd-1'));
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    await installUpdateLocation();
    const d = device({ resetMode: 'powerwash' });
    await d.start();
    await d.setLocation({ latitude: 48.8566, longitude: 2.3522 });
    await installUpdateLocation({ fail: true });
    await d.resetToSnapshot();
    assert.match((await d.locationLeft())!, /could not be put back/,
      'the agent reads this after the reset and withholds the device (settingsAfterReset)');
  });
});

/**
 * ADR-0078: a network shape lives on the HOST's taps, so no guest reset removes it. These hold the
 * reset to taking it off, and the device to reading the kernel back rather than trusting itself.
 *
 * The fake `sudo` is a small model of `tc` and `ip`: each tap's qdiscs are a file, `replace … root`
 * writes a netem line, `add … ingress` an ingress line, `del` removes them, `show` prints the file.
 */
describe('a network shape is put on the host and taken off by every reset', () => {
  const FAKE_SUDO = `#!/bin/sh
printf 'sudo %s\\n' "$*" >> "$FAKE_LOG"
[ "$1" = "-n" ] && shift
st="$FAKE_DIR/net"
mkdir -p "$st"
[ -f "$FAKE_DIR/sudo.refuse" ] && { echo "sudo: a password is required" >&2; exit 1; }
case "$1 $2" in
  "ip link")
    case "$3" in
      show) [ -f "$FAKE_DIR/taps" ] && grep -qx "$5" "$FAKE_DIR/taps" && exit 0; echo "Device \"$5\" does not exist." >&2; exit 1 ;;
      add) [ -f "$st/link.$4" ] && { echo "RTNETLINK answers: File exists" >&2; exit 2; }; : > "$st/link.$4" ;;
      del) [ -f "$st/link.$4" ] || { echo "Cannot find device \"$4\"" >&2; exit 1; }; rm -f "$st/link.$4" ;;
      set) : ;;
    esac ;;
  "tc qdisc")
    dev="$5"; f="$st/q.$dev"; touch "$f"
    [ -f "$FAKE_DIR/tc.stuck" ] && [ "$2 $3" = "qdisc del" ] && { echo "RTNETLINK answers: Operation not permitted" >&2; exit 2; }
    case "$3" in
      show) if [ -s "$f" ]; then cat "$f"; else echo "qdisc fq_codel 0: root refcnt 2 limit 10240p"; fi ;;
      replace) grep -v " root" "$f" > "$f.t"; mv "$f.t" "$f"; shift 7; echo "qdisc netem 8001: root refcnt 2 $*" >> "$f" ;;
      add) echo "qdisc ingress ffff: parent ffff:fff1" >> "$f" ;;
      del) case "$6" in
             root) grep -q " root" "$f" || { echo "Error: Cannot delete qdisc with handle of zero." >&2; exit 2; }; grep -v " root" "$f" > "$f.t"; mv "$f.t" "$f" ;;
             ingress) grep -q "ingress" "$f" || { echo "Error: Invalid handle." >&2; exit 2; }; grep -v "ingress" "$f" > "$f.t"; mv "$f.t" "$f" ;;
           esac ;;
    esac ;;
  "tc filter") : ;;
esac
exit 0
`;
  let sudo: string;
  const shapeDevice = async (overrides: Record<string, unknown> = {}) => {
    sudo = join(dir, 'fake-sudo');
    await writeFile(sudo, FAKE_SUDO);
    await chmod(sudo, 0o755);
    await writeFile(join(dir, 'taps'), 'cvd-mtap-01\ncvd-etap-01\ncvd-wifiap-01\n');
    await answer('cvd', 'fleet', JSON.stringify({
      groups: [{ group_name: 'cvd_1', instances: [{ adb_serial: '0.0.0.0:6520', status: 'Running', instance_dir: join(dir, 'h', 'cuttlefish', 'instances', 'cvd-1') }] }],
    }));
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    return device({ sudoPath: sudo, resetMode: 'powerwash', ...overrides });
  };
  const sudoCalls = async () => (await calls()).filter((c) => c.startsWith('sudo '));
  const qdiscs = (tap: string) => readFile(join(dir, 'net', `q.${tap}`), 'utf8').catch(() => '');

  test('declared only where passwordless tc works, and a leftover shape is taken off at start', async () => {
    const refused = await shapeDevice();
    await writeFile(join(dir, 'sudo.refuse'), '');
    await refused.start();
    assert.ok(!refused.info.capabilities.includes('network-shaping'), 'no sudo, no claim');
    await rm(join(dir, 'sudo.refuse'));

    // A crashed agent left 3G on the mobile tap.
    await mkdir(join(dir, 'net'), { recursive: true });
    await writeFile(join(dir, 'net', 'q.cvd-mtap-01'), 'qdisc netem 8001: root refcnt 2 delay 75ms rate 1600kbit\n');
    const d = await shapeDevice();
    await d.start();
    assert.ok(d.info.capabilities.includes('network-shaping'));
    assert.equal(await d.networkLeft(), null, 'the leftover is gone before anyone is offered the device');
    assert.ok((await sudoCalls()).every((c) => /^sudo -n /.test(c)), 'never a sudo that could prompt');
  });

  test('3G shapes download on every tap and upload on its ifb, at half the round trip each way', async () => {
    const d = await shapeDevice();
    await d.start();
    await d.setNetwork({ name: '3g', downKbps: 1600, upKbps: 750, latencyMs: 150, jitterMs: 20, lossPercent: 0 });
    const all = await sudoCalls();
    for (const tap of ['cvd-mtap-01', 'cvd-etap-01', 'cvd-wifiap-01']) {
      const ifb = tap.replace('cvd-', 'ifb-');
      assert.ok(all.includes(`sudo -n tc qdisc replace dev ${tap} root netem delay 75ms 10ms rate 1600kbit`), `download on ${tap}`);
      assert.ok(all.includes(`sudo -n tc filter add dev ${tap} parent ffff: protocol all matchall action mirred egress redirect dev ${ifb}`));
      assert.ok(all.includes(`sudo -n tc qdisc replace dev ${ifb} root netem delay 75ms 10ms rate 750kbit`), `upload via ${ifb}`);
    }
    assert.match((await d.networkLeft())!, /still shaped on cvd-mtap-01, cvd-etap-01, cvd-wifiap-01/,
      'a shape in force is not a clean device');
  });

  test('offline drops everything both ways; none takes the shape off mid-session', async () => {
    const d = await shapeDevice();
    await d.start();
    await d.setNetwork({ name: 'offline', downKbps: 0, upKbps: 0, latencyMs: 0, jitterMs: 0, lossPercent: 100 });
    assert.match(await qdiscs('cvd-mtap-01'), /netem 8001: root refcnt 2 loss 100%/);
    await d.setNetwork(null);
    assert.equal(await d.networkLeft(), null);
  });

  test('a reset takes it off, and the device is clean only when the kernel says so', async () => {
    const d = await shapeDevice();
    await d.start();
    await d.setNetwork({ name: 'lossy', downKbps: 4000, upKbps: 1000, latencyMs: 100, jitterMs: 40, lossPercent: 5 });
    await d.resetToSnapshot();
    assert.equal(await d.networkLeft(), null);
    for (const tap of ['cvd-mtap-01', 'cvd-etap-01', 'cvd-wifiap-01']) {
      assert.doesNotMatch(await qdiscs(tap), /netem|ingress/, `${tap} still shaped after the reset`);
    }
  });

  test('a reset that could not take it off says so, and does not fail the reset itself', async () => {
    const d = await shapeDevice();
    await d.start();
    await d.setNetwork({ name: '2g', downKbps: 250, upKbps: 50, latencyMs: 300, jitterMs: 50, lossPercent: 0 });
    await writeFile(join(dir, 'tc.stuck'), '');
    await d.resetToSnapshot();
    assert.match((await d.networkLeft())!, /still shaped on cvd-mtap-01/,
      'the agent reads this after the reset and withholds the device (settingsAfterReset)');
  });
});

describe('a network log is recorded through the host, and every reset takes the proxy and the CA away', () => {
  // The guest side of capture, modelled with state: the proxy setting, and whether the CA mount
  // exists. A powerwash clears both, exactly as it does on the lab (a tmpfs mount does not survive
  // a reboot). Everything this does not model falls through to the ordinary fake.
  const GUEST = `#!/bin/sh
printf '%s %s\\n' "adb" "$*" >> "$FAKE_LOG"
st="$FAKE_DIR/guest"; mkdir -p "$st"
args="$*"
case "$args" in
  *" shell su 0 id") echo "uid=0(root) gid=0(root)"; exit 0 ;;
  *" shell ip route show table all") echo "default via 127.0.0.1 dev buried_eth0 table 1003 proto static"; exit 0 ;;
  *" shell settings get global http_proxy") cat "$st/proxy" 2>/dev/null || echo null; exit 0 ;;
  *" shell settings put global http_proxy "*) [ -f "$FAKE_DIR/proxy.stuck" ] && exit 1; printf '%s' "\${args##* }" > "$st/proxy"; exit 0 ;;
  *" shell su 0 sh "*) [ -f "$FAKE_DIR/ca.refuse" ] && { echo "mount: Permission denied" >&2; exit 1; }; : > "$st/ca"; exit 0 ;;
  *" shell su 0 ls "*) if [ -f "$st/ca" ]; then echo "/apex/com.android.conscrypt/cacerts/x.0"; else echo "ls: No such file or directory"; echo ABSENT; fi; exit 0 ;;
  *" shell pm path android") echo "package:/system/framework/framework-res.apk"; exit 0 ;;
esac
FAKE_LOG=/dev/null exec "$FAKE_DIR/orig/adb" "$@"
`;
  const POWERWASH_CVD = `#!/bin/sh
case "$*" in *powerwash*) rm -rf "$FAKE_DIR/guest" ;; esac
exec "$FAKE_DIR/orig/cvd" "$@"
`;
  const capDevice = async () => {
    await mkdir(join(dir, 'orig'), { recursive: true });
    for (const tool of ['adb', 'cvd']) {
      await writeFile(join(dir, 'orig', tool), FAKE);
      await chmod(join(dir, 'orig', tool), 0o755);
    }
    await writeFile(join(bin, 'adb'), GUEST);
    await writeFile(join(bin, 'cvd'), POWERWASH_CVD);
    await answer('cvd', 'fleet', JSON.stringify({
      groups: [{ group_name: 'cvd_1', instances: [{ adb_serial: '0.0.0.0:6520', status: 'Running', instance_dir: join(dir, 'h', 'cuttlefish', 'instances', 'cvd-1') }] }],
    }));
    await answer('cvd', 'create', 'group:cvd_1|instance(s):1');
    return device({ resetMode: 'powerwash', captureDir: join(dir, 'ca'), zygoteRestartTimeoutMs: 5_000 });
  };
  const guest = (f: string) => readFile(join(dir, 'guest', f), 'utf8').catch(() => null);

  test('declared where the guest gives root and the host can issue a CA; not on a phone-like guest', async () => {
    const d = await capDevice();
    await d.start();
    assert.ok(d.info.capabilities.includes('network-capture'));
    assert.equal(await d.captureLeft(), null, 'a fresh device is clean');
  });

  test('start points the guest at a listening proxy after the CA and the zygote restart; the HAR comes back', async () => {
    const d = await capDevice();
    await d.start();
    await d.startCapture();
    const proxy = await guest('proxy');
    assert.match(proxy ?? '', /^127\.0\.0\.1:\d+$/);
    const all = await calls();
    const i = (s: string) => all.findIndex((c) => c.includes(s));
    assert.ok(i('su 0 sh /data/local/tmp/mfarm-capture-ca.sh') >= 0, 'the CA script ran as root');
    assert.ok(i('setprop ctl.restart zygote') > i('su 0 sh /data/local/tmp/mfarm-capture-ca.sh'), 'zygote after the CA');
    assert.ok(i('settings put global http_proxy 127.0.0.1') > i('setprop ctl.restart zygote'), 'the proxy last');
    // The proxy is a real listener: a plain request through it lands in the HAR.
    const [host, port] = proxy!.split(':');
    const { request } = await import('node:http');
    await new Promise<void>((resolve) => {
      const r = request({ host, port: Number(port), method: 'GET', path: 'http://127.0.0.1:9/nowhere' }, (res) => { res.resume(); res.on('end', resolve); });
      r.on('error', () => resolve());
      r.end();
    });
    const har = JSON.parse((await d.takeHar())!.toString('utf8'));
    assert.equal(har.log.version, '1.2');
    assert.ok(har.log.entries.some((e: { request: { url: string } }) => e.request.url === 'http://127.0.0.1:9/nowhere'));
    assert.match((await d.captureLeft())!, /capture proxy is still running.*CA is still trusted/,
      'a capture in force is not a clean device');
    // A reset closes the listener, which would otherwise hold the test process open (hang guard #374).
    await d.resetToSnapshot();
  });

  test('a reset takes the proxy setting, the listener and the CA away, and says so when it could not', async () => {
    const d = await capDevice();
    await d.start();
    await d.startCapture();
    await d.resetToSnapshot();
    assert.equal(await d.captureLeft(), null);
    assert.ok(!(await guest('proxy'))?.includes('127.0.0.1'), 'the guest is not pointed at the proxy any more');
    assert.equal(await d.takeHar(), null, 'the next tenant cannot read the last one\'s log');

    // A guest the reset did not wipe (the mount survived): the read-back is what catches it.
    await d.startCapture();
    await writeFile(join(bin, 'cvd'), `#!/bin/sh\nexec "$FAKE_DIR/orig/cvd" "$@"\n`);
    await d.resetToSnapshot();
    assert.match((await d.captureLeft())!, /the MFARM capture CA is still trusted/,
      'the agent reads this after the reset and withholds the device (settingsAfterReset)');
  });

  test('refused when the device is already on a proxy (a staging tunnel), and a failed install leaves nothing on', async () => {
    const d = await capDevice();
    await d.start();
    await mkdir(join(dir, 'guest'), { recursive: true });
    await writeFile(join(dir, 'guest', 'proxy'), '192.168.97.1:40001');
    await assert.rejects(d.startCapture(), /already pointed at a proxy \(192\.168\.97\.1:40001\)/);
    await writeFile(join(dir, 'guest', 'proxy'), ':0');
    await writeFile(join(dir, 'ca.refuse'), '');
    await assert.rejects(d.startCapture(), /Permission denied/);
    assert.equal(await guest('proxy'), ':0', 'never pointed at a proxy that is not recording');
    assert.equal(await d.takeHar(), null);
  });
});

describe('native test runners on a Cuttlefish device (ADR-0080)', () => {
  const FAKE_MAESTRO = `#!/bin/sh
printf 'maestro %s\\n' "$*" >> "$FAKE_LOG"
[ "$1" = "--version" ] && { echo "1.39.13"; exit 0; }
out=""; prev=""
for a in "$@"; do [ "$prev" = "--output" ] && out="$a"; prev="$a"; done
printf '<testsuite><testcase name="login" classname="login" time="2.0"><failure>Element not found</failure></testcase></testsuite>' > "$out"
exit 1
`;
  const withMaestro = async () => {
    const m = join(dir, 'maestro');
    await writeFile(m, FAKE_MAESTRO);
    await chmod(m, 0o755);
    return m;
  };

  test('instrumentation is declared; Maestro only where the host has the CLI', async () => {
    const plain = device();
    await plain.start();
    assert.ok(plain.info.capabilities.includes('instrumentation'));
    assert.ok(!plain.info.capabilities.includes('maestro'), 'no Maestro CLI, no claim');
    const m = device({ maestroPath: await withMaestro() });
    await m.start();
    assert.ok(m.info.capabilities.includes('maestro'));
  });

  test('am instrument gets the argv it was given, on this device, and its output comes back as it is', async () => {
    const d = device();
    await d.start();
    await answer('adb', 'shell', 'INSTRUMENTATION_CODE: -1');
    const out = await d.instrument('com.acme.test', 'androidx.test.runner.AndroidJUnitRunner',
      (r) => ['-w', '-r', '-e', 'numShards', '2', '-e', 'shardIndex', '0', `com.acme.test/${r}`], 5_000);
    assert.equal(out.trim(), 'INSTRUMENTATION_CODE: -1');
    assert.ok((await calls()).some((c) => c.endsWith('shell am instrument -w -r -e numShards 2 -e shardIndex 0 com.acme.test/androidx.test.runner.AndroidJUnitRunner')));
  });

  test('a failing Maestro flow still returns its report: the exit code decides nothing', async () => {
    const d = device({ maestroPath: await withMaestro() });
    await d.start();
    const xml = await d.runMaestroFlow('appId: com.acme\n---\n- tapOn: Pay\n', 5_000);
    assert.match(xml, /<failure>Element not found<\/failure>/);
    assert.ok((await calls()).some((c) => /^maestro --device \S+ test \S+flow\.yaml --format junit --output \S+report\.xml$/.test(c)));
  });
});
