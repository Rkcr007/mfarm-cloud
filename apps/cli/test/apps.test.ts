/**
 * `mfarm app` — upload a build, list the library, install onto a device you hold.
 *
 * Same harness as the rest of the CLI suite: a real control plane on a real port and the real
 * binary as a real child process. What these tests are actually about is the EXIT CODE, because
 * that is the whole interface a CI step has. An install that failed on the device and an install
 * this command simply stopped waiting for are different outcomes, and folding them together is what
 * makes a pipeline green while the app is not on the phone.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli, startControlPlane, APP_ID, INSTALL_ID, SESSION_ID } from './harness.ts';

/** Not a real APK: the CLI never parses one, so a byte pattern proves the transfer just as well. */
const APK = Buffer.alloc(5_000, 0x50);

async function withApk<T>(fn: (path: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'mfarm-cli-apk-'));
  const path = join(dir, 'example.apk');
  await writeFile(path, APK);
  try {
    return await fn(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('mfarm app upload', () => {
  test('streams the file and prints the build id', async () => {
    const cp = await startControlPlane();
    try {
      const res = await withApk((path) => runCli(['app', 'upload', path, '--api', cp.url]));
      assert.equal(res.code, 0, res.stderr);
      assert.equal(res.stdout.trim(), APP_ID);

      const [upload] = cp.of('POST', '/v1/apps');
      assert.ok(upload);
      // The content type is what selects the streaming parser on the server. Sending JSON here
      // would be a 415 no amount of retrying fixes.
      assert.equal(upload.headers['content-type'], 'application/vnd.android.package-archive');
      assert.equal(upload.bodyBytes, APK.length);
      // The name travels as a query parameter, so the library can show something a human recognises.
      assert.match(upload.path, /filename=example\.apk/);
    } finally {
      await cp.close();
    }
  });

  test('says plainly when the build was already in the library', async () => {
    // A 200 rather than a 201 is the server saying "same digest, same build". Silence here reads as
    // "my upload did nothing", which is the one interpretation that would send someone debugging.
    const cp = await startControlPlane({ uploadStatus: 200 });
    try {
      const res = await withApk((path) => runCli(['app', 'upload', path, '--api', cp.url]));
      assert.equal(res.code, 0, res.stderr);
      assert.match(res.stderr, /already in the library/);
    } finally {
      await cp.close();
    }
  });

  test('says when the upload started saved AI tests, and when the budget stopped them', async () => {
    // It spends money, so it is said out loud — on stderr, with the test's name.
    let cp = await startControlPlane({ uploadExtra: { aiRuns: [{ aiRunId: 'air-1', testId: 't', testName: 'Every build' }] } });
    try {
      const res = await withApk((path) => runCli(['app', 'upload', path, '--api', cp.url]));
      assert.equal(res.code, 0, res.stderr);
      assert.match(res.stderr, /started AI test "Every build" on this build \(air-1\)/);
    } finally {
      await cp.close();
    }
    cp = await startControlPlane({ uploadExtra: { aiRuns: [], aiRunsSkipped: 'budget' } });
    try {
      const res = await withApk((path) => runCli(['app', 'upload', path, '--api', cp.url]));
      assert.equal(res.code, 0, 'the upload itself succeeded');
      assert.match(res.stderr, /NOT started — the monthly AI budget is spent/);
    } finally {
      await cp.close();
    }
  });

  test('ADR-0070: a build the farm cannot run is uploaded, and the CLI says why on stderr', async () => {
    const message = "None of the farm's 2 devices can run this build. This build ships native code for arm64-v8a only.";
    const cp = await startControlPlane({ uploadExtra: { aiRuns: [], abiCheck: { runnable: 0, translated: 0, refused: 2, message } } });
    try {
      const res = await withApk((path) => runCli(['app', 'upload', path, '--api', cp.url]));
      assert.equal(res.code, 0, 'an upload is still an upload: the build may be meant for a phone');
      assert.equal(res.stdout.trim(), APP_ID, 'stdout stays the id alone, so $(mfarm app upload) still works');
      assert.match(res.stderr, /warning: None of the farm's 2 devices can run this build/);
      const json = await withApk((path) => runCli(['app', 'upload', path, '--api', cp.url, '--json']));
      assert.equal(JSON.parse(json.stdout).abiCheck.refused, 2);
    } finally {
      await cp.close();
    }
  });

  test('an older control plane that sends no aiRuns field is not an error', async () => {
    const cp = await startControlPlane();
    try {
      const res = await withApk((path) => runCli(['app', 'upload', path, '--api', cp.url, '--json']));
      assert.equal(res.code, 0, res.stderr);
      assert.deepEqual(JSON.parse(res.stdout).aiRuns, []);
    } finally {
      await cp.close();
    }
  });

  test('a missing file fails without touching the control plane', async () => {
    const cp = await startControlPlane();
    try {
      const res = await runCli(['app', 'upload', '/nope/missing.apk', '--api', cp.url]);
      assert.equal(res.code, 1);
      assert.equal(cp.of('POST', '/v1/apps').length, 0);
    } finally {
      await cp.close();
    }
  });
});

describe('mfarm app install', () => {
  test('waits out the queue and exits 0 when the device has it', async () => {
    // PENDING first, because that is always the first answer: the worker collects the job on its
    // next heartbeat, so an install that is instantly INSTALLED would not exercise the wait at all.
    const cp = await startControlPlane({ actionStates: ['PENDING', 'DONE'] });
    try {
      const res = await runCli([
        'app', 'install', APP_ID, '--session', SESSION_ID, '--wait', '10', '--api', cp.url,
      ]);
      assert.equal(res.code, 0, res.stderr);
      assert.equal(res.stdout.trim(), 'DONE');
      assert.equal(cp.of('POST', `/v1/sessions/${SESSION_ID}/app-actions`).length, 1);
      assert.ok(cp.of('GET', `/v1/app-actions/${INSTALL_ID}`).length >= 2);
    } finally {
      await cp.close();
    }
  });

  test('a failed install exits non-zero with the reason the worker reported', async () => {
    const cp = await startControlPlane({
      actionStates: ['FAILED'],
      actionError: 'adb: Failure [INSTALL_FAILED_NO_MATCHING_ABIS]',
    });
    try {
      const res = await runCli([
        'app', 'install', APP_ID, '--session', SESSION_ID, '--wait', '10', '--api', cp.url,
      ]);
      assert.equal(res.code, 1);
      assert.match(res.stderr, /INSTALL_FAILED_NO_MATCHING_ABIS/);
    } finally {
      await cp.close();
    }
  });

  test('--wait 0 queues and returns success without polling', async () => {
    // For a script that wants to fire off an install and check it later. Not waiting is a choice
    // the caller made, so it is not a failure.
    const cp = await startControlPlane({ actionStates: ['PENDING'] });
    try {
      const res = await runCli([
        'app', 'install', APP_ID, '--session', SESSION_ID, '--wait', '0', '--api', cp.url,
      ]);
      assert.equal(res.code, 0, res.stderr);
      assert.equal(res.stdout.trim(), 'PENDING');
      assert.equal(cp.of('GET', `/v1/app-actions/${INSTALL_ID}`).length, 0);
    } finally {
      await cp.close();
    }
  });

  test('giving up waiting is a failure, and says so as itself', async () => {
    // Still PENDING when the clock runs out. Exiting 0 here would tell CI the app is installed.
    const cp = await startControlPlane({ actionStates: ['PENDING'] });
    try {
      const res = await runCli([
        'app', 'install', APP_ID, '--session', SESSION_ID, '--wait', '2', '--api', cp.url,
      ]);
      assert.equal(res.code, 1);
      assert.match(res.stderr, /still pending/);
    } finally {
      await cp.close();
    }
  });

  test('without a session there is nothing to install onto', async () => {
    const cp = await startControlPlane();
    try {
      const res = await runCli(['app', 'install', APP_ID, '--api', cp.url], {
        env: { MFARM_SESSION_ID: '' },
      });
      assert.equal(res.code, 1);
      assert.match(res.stderr, /--session/);
      assert.equal(cp.requests.length, 0, 'a usage error must not reach the control plane');
    } finally {
      await cp.close();
    }
  });

  test('MFARM_SESSION_ID is enough, which is what makes it usable inside `mfarm run`', async () => {
    // `mfarm run` puts the session id in the child's environment, so a script it launches can
    // install onto the device the run already holds without being told which one that is.
    const cp = await startControlPlane({ actionStates: ['DONE'] });
    try {
      const res = await runCli(['app', 'install', APP_ID, '--api', cp.url], {
        env: { MFARM_SESSION_ID: SESSION_ID },
      });
      assert.equal(res.code, 0, res.stderr);
      assert.equal(cp.of('POST', `/v1/sessions/${SESSION_ID}/app-actions`).length, 1);
    } finally {
      await cp.close();
    }
  });
});

describe('mfarm app launch / uninstall', () => {
  test('the verb is sent as the action kind, not inferred by the server', async () => {
    const cp = await startControlPlane({ actionStates: ['DONE'] });
    try {
      for (const verb of ['launch', 'uninstall']) {
        const res = await runCli([
          'app', verb, APP_ID, '--session', SESSION_ID, '--wait', '10', '--api', cp.url,
        ]);
        assert.equal(res.code, 0, res.stderr);
      }
      const sent = cp.of('POST', `/v1/sessions/${SESSION_ID}/app-actions`);
      assert.deepEqual(sent.map((r) => (r.body as { kind: string }).kind), ['launch', 'uninstall']);
    } finally {
      await cp.close();
    }
  });

  test('a failed launch names the verb that failed, not "install"', async () => {
    // The message a service-only APK produces. Reporting it as an install failure would send
    // someone to look at a build that installed perfectly well.
    const cp = await startControlPlane({
      actionStates: ['FAILED'],
      actionError: '** No activities found to run, monkey aborted.',
    });
    try {
      const res = await runCli([
        'app', 'launch', APP_ID, '--session', SESSION_ID, '--wait', '10', '--api', cp.url,
      ]);
      assert.equal(res.code, 1);
      assert.match(res.stderr, /launch failed/);
      assert.match(res.stderr, /No activities found/);
    } finally {
      await cp.close();
    }
  });
});

describe('mfarm app list', () => {
  test('--json emits one object on one line', async () => {
    const cp = await startControlPlane();
    try {
      const res = await runCli(['app', 'list', '--json', '--api', cp.url]);
      assert.equal(res.code, 0, res.stderr);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.apps.length, 1);
      assert.equal(parsed.apps[0].packageName, 'dev.mfarm.example');
      assert.equal(res.stdout.trimEnd().split('\n').length, 1);
    } finally {
      await cp.close();
    }
  });

  test('--package is passed through as a filter', async () => {
    const cp = await startControlPlane();
    try {
      await runCli(['app', 'list', '--package', 'dev.mfarm.example', '--api', cp.url]);
      assert.match(cp.of('GET', '/v1/apps')[0]!.path, /package=dev\.mfarm\.example/);
    } finally {
      await cp.close();
    }
  });
});

describe('mfarm session location', () => {
  test('one comma-separated argument, so a western longitude is not read as an option', async () => {
    const cp = await startControlPlane();
    try {
      const res = await runCli(['session', 'location', SESSION_ID, '51.5072,-0.1276,11', '--api', cp.url]);
      assert.equal(res.code, 0, res.stderr);
      assert.equal(res.stdout.trim(), INSTALL_ID);
      assert.match(res.stderr, /undone when the session ends/);
      const [sent] = cp.of('POST', `/v1/sessions/${SESSION_ID}/device-settings`);
      assert.deepEqual(sent!.body, { location: { latitude: 51.5072, longitude: -0.1276, altitude: 11 } });
    } finally {
      await cp.close();
    }
  });

  test('a malformed point is a usage error and reaches no server', async () => {
    const cp = await startControlPlane();
    try {
      const res = await runCli(['session', 'location', SESSION_ID, '51.5', '--api', cp.url]);
      assert.equal(res.code, 1, res.stderr);
      assert.match(res.stderr, /<lat>,<lng>/);
      assert.equal(cp.of('POST', `/v1/sessions/${SESSION_ID}/device-settings`).length, 0);
    } finally {
      await cp.close();
    }
  });
});

describe('mfarm session network', () => {
  test('a preset goes as its name; numbers go as the API\'s fields', async () => {
    const cp = await startControlPlane();
    try {
      assert.equal((await runCli(['session', 'network', SESSION_ID, '3g', '--api', cp.url])).code, 0);
      const custom = await runCli(['session', 'network', SESSION_ID, 'down=500,up=100,latency=300,loss=2', '--api', cp.url]);
      assert.equal(custom.code, 0, custom.stderr);
      const sent = cp.of('POST', `/v1/sessions/${SESSION_ID}/device-settings`).map((r) => r.body);
      assert.deepEqual(sent, [
        { network: '3g' },
        { network: { downKbps: 500, upKbps: 100, latencyMs: 300, lossPercent: 2 } },
      ]);
    } finally {
      await cp.close();
    }
  });

  test('a key it does not know is a usage error, and nothing is sent', async () => {
    const cp = await startControlPlane();
    try {
      const res = await runCli(['session', 'network', SESSION_ID, 'down=500,speed=9', '--api', cp.url]);
      assert.equal(res.code, 1);
      assert.match(res.stderr, /"speed=9" is not one of/);
      assert.equal(cp.of('POST', `/v1/sessions/${SESSION_ID}/device-settings`).length, 0);
    } finally {
      await cp.close();
    }
  });
});

describe('mfarm session capture', () => {
  test('asks the session to record its network, and prints the action', async () => {
    const cp = await startControlPlane();
    try {
      const res = await runCli(['session', 'capture', SESSION_ID, '--api', cp.url]);
      assert.equal(res.code, 0, res.stderr);
      assert.deepEqual(cp.of('POST', `/v1/sessions/${SESSION_ID}/device-settings`).map((r) => r.body), [{ captureNetwork: true }]);
    } finally {
      await cp.close();
    }
  });
});

describe('mfarm espresso / mfarm maestro (ADR-0080)', () => {
  const env = { MFARM_POLL_MS: '10', MFARM_REGION: 'us-east' };

  test('two shards: two devices, one shard each, results merged into one JUnit file; a failure exits 1', async () => {
    const cp = await startControlPlane({ nativeResults: [
      { name: 'com.acme.LoginTest#signsIn', status: 'passed', durationMs: 900 },
      { name: 'com.acme.LoginTest#rejectsBadPin', status: 'failed', failure: 'expected:<Wrong PIN>' },
    ] });
    const dir = await mkdtemp(join(tmpdir(), 'mfarm-native-'));
    try {
      const appApk = join(dir, 'app.apk');
      const testApk = join(dir, 'app-test.apk');
      await writeFile(appApk, 'apk');
      await writeFile(testApk, 'apk');
      const junit = join(dir, 'out.xml');
      const res = await runCli(['espresso', '--app', appApk, '--test', testApk, '--shards', '2', '--junit', junit, '--api', cp.url], { env });
      assert.equal(res.code, 1, res.stderr);
      const asked = cp.of('POST', '/v1/sessions/').filter((r) => r.path.endsWith('/native-tests')).map((r) => r.body as Record<string, unknown>);
      assert.deepEqual(asked.map((b) => b.shardIndex).sort(), [0, 1]);
      assert.ok(asked.every((b) => b.numShards === 2 && b.framework === 'espresso' && b.testAppId === APP_ID));
      assert.equal(cp.of('POST', '/v1/sessions').filter((r) => r.path === '/v1/sessions').length, 2, 'one device per shard');
      assert.deepEqual(cp.of('POST', '/v1/sessions').filter((r) => r.path === '/v1/sessions').map((r) => (r.body as { requireCapabilities: string[] }).requireCapabilities)[0],
        ['instrumentation', 'app-install']);
      assert.equal(cp.of('DELETE', '/v1/sessions/').length, 2, 'every device is released, once each');
      const xml = await readFile(junit, 'utf8');
      assert.match(xml, /tests="4" failures="2"/);
      assert.match(xml, /<testcase classname="com\.acme\.LoginTest" name="rejectsBadPin"><failure message="expected:&lt;Wrong PIN&gt;">/);
      assert.match(res.stdout, /^failed  com\.acme\.LoginTest#rejectsBadPin$/m);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await cp.close();
    }
  });

  test('maestro runs one flow file and exits 0 when it passed; espresso-only flags are refused', async () => {
    const cp = await startControlPlane({ nativeResults: [{ name: 'login', status: 'passed' }] });
    const dir = await mkdtemp(join(tmpdir(), 'mfarm-native-'));
    try {
      const flow = join(dir, 'login.yaml');
      await writeFile(flow, 'appId: com.acme\n---\n- launchApp\n');
      const res = await runCli(['maestro', flow, '--api', cp.url], { env });
      assert.equal(res.code, 0, res.stderr);
      const body = cp.of('POST', '/v1/sessions/').find((r) => r.path.endsWith('/native-tests'))!.body as Record<string, unknown>;
      assert.equal(body.framework, 'maestro');
      assert.match(String(body.flow), /launchApp/);
      const bad = await runCli(['maestro', flow, '--shards', '2', '--api', cp.url], { env });
      assert.equal(bad.code, 1);
      assert.match(bad.stderr, /--shards is for mfarm espresso/);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await cp.close();
    }
  });
});
