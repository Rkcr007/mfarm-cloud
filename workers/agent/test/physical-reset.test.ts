/**
 * What a release actually does to somebody's phone — ADR-0012.
 *
 * WHY THIS IS A SEPARATE FILE FROM physical.test.ts. That one is explicit that no adb is spawned by
 * any of it, which is what makes it fast and phone-free — and it is also why the entire behavioural
 * surface of this backend went unexecuted until a handset ran it. `resetToSnapshot` is the method
 * that, on a borrowed device, can log its owner out of their bank. It does not get to be the
 * untested one.
 *
 * A FAKE adb ON DISK, not a stubbed method. `physical.ts` reads `ADB_PATH` at module scope and
 * shells out, so the only honest seam is a real executable — which also means these tests exercise
 * the argument lists and the output parsing rather than a mock's idea of them.
 */
import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let dir: string;
let statePath: string;
let ledgerPath: string;
let PhysicalDevice: typeof import('../src/devices/physical.ts').PhysicalDevice;
let InstallBlockedError: typeof import('../src/devices/physical.ts').InstallBlockedError;

/** The device's installed third-party packages, as the fake adb sees them. */
// The trailing newline is load-bearing: `echo >>` in the fake adb would otherwise append onto the
// last line and invent a package called `com.owner.chatcom.acme.tests`.
const setPackages = (pkgs: string[]) =>
  writeFile(statePath, pkgs.length ? `${pkgs.join('\n')}\n` : '');
const getPackages = async (): Promise<string[]> =>
  (await readFile(statePath, 'utf8')).split('\n').map((l) => l.trim()).filter(Boolean);

/**
 * ONE directory for the whole file, not one per test.
 *
 * `physical.ts` resolves `ADB_PATH` at module scope, and a module is imported once — so a per-test
 * temp directory binds the fake adb to whichever directory happened to be first and every later
 * test shells out to a path that no longer exists. The state file is stable too and simply rewritten
 * between tests, which is also closer to the truth: a phone does not get replaced between sessions.
 */
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mfarm-reset-'));
  statePath = join(dir, 'packages.txt');
  ledgerPath = join(dir, 'ledger.json');

  // `install` maps an apk path to a package name via a sidecar file, so a test can say what an APK
  // contains without building one. `aapt2` reads the same sidecar.
  const adb = join(dir, 'adb');
  await writeFile(adb, `#!/bin/sh
# args: -s SERIAL <verb> ...
shift 2
verb="$1"; shift
state="${statePath}"
case "$verb" in
  install)
    apk=""
    for a in "$@"; do case "$a" in -*) ;; *) apk="$a";; esac; done
    if [ -f "$apk.blocked" ]; then
      echo "adb: failed to install $apk: Failure [INSTALL_FAILED_VERIFICATION_FAILURE: Install not allowed]" >&2
      exit 1
    fi
    pkg=$(cat "$apk.pkg")
    grep -qx "$pkg" "$state" || echo "$pkg" >> "$state"
    echo "Success"
    ;;
  uninstall)
    pkg="$1"
    grep -qx "$pkg" "$state" || { echo "Failure [DELETE_FAILED_INTERNAL_ERROR]"; exit 1; }
    grep -vx "$pkg" "$state" > "$state.tmp"; mv "$state.tmp" "$state"
    echo "Success"
    ;;
  shell)
    echo "$*" >> "${statePath}.shell"
    case "$*" in
      *"android:mock_location"*) [ -f "${statePath}.appopsfail" ] && { echo "Security exception: no mock" >&2; exit 1; } ;;
    esac
    case "$*" in
      *"list packages"*) sed 's/^/package:/' "$state" ;;
      *"settings get global verifier_verify_adb_installs"*) cat "${statePath}.verify" 2>/dev/null || echo null ;;
      *"settings put global verifier_verify_adb_installs"*) echo "$5" > "${statePath}.verify" ;;
      *"settings delete global verifier_verify_adb_installs"*) rm -f "${statePath}.verify" ;;
      *) : ;;
    esac
    ;;
esac
exit 0
`);
  await chmod(adb, 0o755);

  const aapt2 = join(dir, 'aapt2');
  await writeFile(aapt2, `#!/bin/sh\ncat "$3.pkg"\n`);
  await chmod(aapt2, 0o755);

  process.env.ADB_PATH = adb;
  // Imported AFTER ADB_PATH is set: physical.ts resolves it at module scope, so a static import at
  // the top of this file would bind the real adb and every test here would drive the phone on the
  // desk.
  ({ PhysicalDevice, InstallBlockedError } = await import('../src/devices/physical.ts'));
});

beforeEach(async () => {
  await setPackages(['com.owner.bank', 'com.owner.chat']);
  await rm(ledgerPath, { force: true });
  await rm(`${statePath}.shell`, { force: true });
  await rm(`${statePath}.appopsfail`, { force: true });
});

after(async () => {
  delete process.env.ADB_PATH;
  await rm(dir, { recursive: true, force: true });
});

const makeApk = async (pkg: string): Promise<string> => {
  const apk = join(dir, `${pkg}.apk`);
  await writeFile(apk, 'not really an apk');
  await writeFile(`${apk}.pkg`, pkg);
  return apk;
};

const device = (extra: Record<string, unknown> = {}) => new PhysicalDevice({
  serial: 'FAKESERIAL', localId: 'phone-FAKESERIAL', ledgerPath,
  aapt2Path: join(dir, 'aapt2'), ...extra,
} as ConstructorParameters<typeof PhysicalDevice>[0]);

describe('an install-scoped release (the default)', () => {
  test('removes what the session installed and leaves the owner\'s apps alone', async () => {
    const d = device();
    await d.installApp(await makeApk('com.acme.tests'));
    assert.deepEqual((await getPackages()).sort(), ['com.acme.tests', 'com.owner.bank', 'com.owner.chat']);

    await d.resetToSnapshot();

    // The run that, before ADR-0012, would have cleared the data of every app on this list.
    assert.deepEqual((await getPackages()).sort(), ['com.owner.bank', 'com.owner.chat']);
  });

  test('a session that installed nothing clears nothing', async () => {
    // THE UNHAPPY PATH, and the one that mattered on hardware: a session that fails at creation is
    // still allocated and still released, so it still resets. Two of those fired before the product
    // had ever worked once.
    await device().resetToSnapshot();
    assert.deepEqual((await getPackages()).sort(), ['com.owner.bank', 'com.owner.chat']);
  });

  test('refuses to install over an app the owner already has', async () => {
    const d = device();
    const apk = await makeApk('com.owner.bank');
    await assert.rejects(() => d.installApp(apk), /refusing to install com\.owner\.bank/);
    // And it really did not touch it: the package list is untouched and nothing was ledgered.
    assert.deepEqual((await getPackages()).sort(), ['com.owner.bank', 'com.owner.chat']);
  });

  test('re-installing what THIS session installed is allowed', async () => {
    // A suite that installs its APK twice is ordinary, and the ledger already owns that package —
    // so the refusal above must not fire on it.
    const d = device();
    const apk = await makeApk('com.acme.tests');
    await d.installApp(apk);
    await d.installApp(apk);
    await d.resetToSnapshot();
    assert.deepEqual((await getPackages()).sort(), ['com.owner.bank', 'com.owner.chat']);
  });

  test('the ledger survives the agent forgetting everything', async () => {
    // A replug re-registers the agent, and an in-memory ledger would leave the tester's APK on a
    // personal phone with nothing that would ever remove it.
    await device().installApp(await makeApk('com.acme.tests'));
    const afterRestart = device();               // a fresh object, as a restart would build
    await afterRestart.resetToSnapshot();
    assert.deepEqual((await getPackages()).sort(), ['com.owner.bank', 'com.owner.chat']);
  });

  test('a failed uninstall keeps the ledger and fails the reset', async () => {
    // The pool-safety property: a reset that did not finish must reject, so the device leaves the
    // pool rather than being handed on with the last session's app still installed.
    const d = device();
    await d.installApp(await makeApk('com.acme.tests'));
    await setPackages(['com.owner.bank']);       // the app vanished from under us
    await assert.rejects(() => d.resetToSnapshot(), /could not uninstall 1 package/);
    assert.deepEqual(JSON.parse(await readFile(ledgerPath, 'utf8')), ['com.acme.tests']);
  });

  test('never uninstalls the automation helpers, even if they reach the ledger', async () => {
    const d = device({ ledgerPath });
    await writeFile(ledgerPath, JSON.stringify(['io.appium.settings', 'com.acme.tests']));
    await setPackages(['com.owner.bank', 'io.appium.settings', 'com.acme.tests']);
    await d.resetToSnapshot();
    assert.deepEqual((await getPackages()).sort(), ['com.owner.bank', 'io.appium.settings'],
      'uninstalling the helper leaves a phone that fails every session it is given');
  });
});

describe('a full-sweep release (opt-in)', () => {
  test('clears every third-party package except the keep list', async () => {
    const d = device({ resetMode: 'full-sweep', keepPackages: ['com.owner.bank'] });
    await d.installApp(await makeApk('com.acme.tests'));
    await d.resetToSnapshot();
    // `pm clear` leaves packages installed, so the list is unchanged — what this asserts is that
    // the sweep path ran at all rather than the uninstall one, which would have removed the app.
    assert.ok((await getPackages()).includes('com.acme.tests'),
      'the sweep clears data and leaves the package; uninstalling it means the wrong path ran');
  });

});

/**
 * An install the phone REFUSED, which is M1's whole subject.
 *
 * Play Protect declining an APK looks like any other non-zero adb exit, so it surfaced as
 * `upstream_rejected` after a 60-second timeout — several hops from a cause with a one-line fix.
 * It refuses Appium's own debug-signed helpers too, so a stock handset cannot run a session at all.
 */
describe('an install the device refuses', () => {
  test('is a refusal, not a generic adb failure', async () => {
    const d = device();
    const apk = await makeApk('com.acme.tests');
    await writeFile(`${apk}.blocked`, '');
    await assert.rejects(() => d.installApp(apk), (e: Error) => {
      assert.ok(e instanceof InstallBlockedError, 'the caller classifies on the type, not on adb\'s wording');
      assert.match(e.message, /package verifier blocked it/);
      return true;
    });
  });

  test('carries a remedy a person can act on, naming the device', async () => {
    const d = device();
    const apk = await makeApk('com.acme.tests');
    await writeFile(`${apk}.blocked`, '');
    // `installApp` resolves to void, so the catch value is a union until it is narrowed — and the
    // narrowing is the assertion worth making anyway: the caller classifies on the type.
    const err = await d.installApp(apk).then(() => undefined, (e: unknown) => e);
    assert.ok(err instanceof InstallBlockedError, 'a refusal must arrive as InstallBlockedError');
    assert.match(err.remedy, /Harmful app blocked/);
    assert.match(err.remedy, /FAKESERIAL/, 'a remedy you cannot copy-paste is half a remedy');
    assert.match(err.remedy, /PHYSICAL_ALLOW_INSTALL_VERIFICATION_OFF/);
  });

  test('a refused install ledgers nothing', async () => {
    // Otherwise a release would try to uninstall something that was never installed, which fails,
    // which takes a healthy device out of the pool.
    const d = device();
    const apk = await makeApk('com.acme.tests');
    await writeFile(`${apk}.blocked`, '');
    await d.installApp(apk).catch(() => {});
    await d.resetToSnapshot();
    assert.deepEqual((await getPackages()).sort(), ['com.owner.bank', 'com.owner.chat']);
  });
});

describe('the install-verification setting', () => {
  test('unset reads as ON, which is Android\'s default', async () => {
    await rm(`${statePath}.verify`, { force: true });
    assert.equal(await device().installVerificationOn(), true);
  });

  test('turning it off and restoring puts back exactly what was there', async () => {
    // Restoring must not silently ENABLE a setting the owner had turned off themselves, so the
    // prior value is captured rather than assumed.
    await writeFile(`${statePath}.verify`, '1\n');
    const d = device();
    await d.disableInstallVerification();
    assert.equal(await d.installVerificationOn(), false);
    await d.restoreInstallVerification();
    assert.equal((await readFile(`${statePath}.verify`, 'utf8')).trim(), '1');
  });

  test('restoring an unset setting deletes it rather than writing "null"', async () => {
    await rm(`${statePath}.verify`, { force: true });
    const d = device();
    await d.disableInstallVerification();
    await d.restoreInstallVerification();
    await assert.rejects(() => readFile(`${statePath}.verify`, 'utf8'), 'the row should be gone, not the string "null"');
  });

  test('restoring when nothing was changed is a no-op', async () => {
    await writeFile(`${statePath}.verify`, '1\n');
    await device().restoreInstallVerification();
    assert.equal((await readFile(`${statePath}.verify`, 'utf8')).trim(), '1');
  });
});

/**
 * ADR-0077: a mock location is a per-session mutation of somebody's phone, so the release takes it
 * away — and a phone whose release could not take it away says so, which keeps it out of the pool.
 */
describe('a mock location does not outlive the session', () => {
  const shellCalls = async (): Promise<string[]> =>
    (await readFile(`${statePath}.shell`, 'utf8').catch(() => '')).split('\n').filter(Boolean);
  const withLocation = () => {
    const d = device();
    d.info.capabilities = [...d.info.capabilities, 'location'];
    return d;
  };

  test('setting one installs a gps test provider at exactly that point', async () => {
    const d = withLocation();
    await d.setLocation({ latitude: 12.9716, longitude: 77.5946 });
    const calls = await shellCalls();
    assert.ok(calls.includes('appops set com.android.shell android:mock_location allow'));
    assert.ok(calls.some((c) => /add-test-provider gps/.test(c)));
    assert.ok(calls.includes('cmd location providers set-test-provider-location gps --location 12.9716,77.5946 --accuracy 5'));
    assert.match((await d.locationLeft())!, /could not be removed/, 'a location in force is not a clean phone');
  });

  test('the release removes the provider and hands mock_location back to the default', async () => {
    const d = withLocation();
    await d.setLocation({ latitude: 48.8566, longitude: 2.3522 });
    await d.resetToSnapshot();
    const calls = await shellCalls();
    const removed = calls.lastIndexOf('cmd location providers remove-test-provider gps');
    const restored = calls.lastIndexOf('appops set com.android.shell android:mock_location default');
    assert.ok(removed > -1 && restored > removed, 'remove the provider, then take the permission back');
    assert.equal(await d.locationLeft(), null);
  });

  test('a release that could not take it back says so and still finishes', async () => {
    const d = withLocation();
    await d.setLocation({ latitude: 48.8566, longitude: 2.3522 });
    await writeFile(`${statePath}.appopsfail`, '');
    await d.resetToSnapshot();
    assert.match((await d.locationLeft())!, /could not be removed/,
      'the agent reads this after the reset and withholds the phone (settingsAfterReset)');
  });

  test('a phone with no location capability is never touched', async () => {
    await device().resetToSnapshot();
    assert.ok(!(await shellCalls()).some((c) => /mock_location|test-provider/.test(c)));
  });
});
