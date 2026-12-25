/**
 * The app library: parsing an APK, storing it once, and getting it onto a device.
 *
 * Two halves, and they fail in different ways. The parser half is pure and exact — it either reads
 * the bytes Android writes or it does not — so it is tested against a generated APK that varies the
 * things real builds vary (pool encoding, compression, resource-id-only attributes).
 *
 * The install half is a THREE-PARTY protocol — tenant, control plane, worker — and every
 * interesting failure in it is an authorization one that returns a perfectly ordinary-looking
 * success to the wrong party. So those tests are mostly about who is refused: a worker reading a
 * build it holds no install for, a worker finishing another host's install, a tenant installing
 * onto a device it does not hold, and a tenant editing the outcome of its own install.
 */
process.env.RATE_LIMIT_MAX = '10000';
process.env.WORKER_REGISTRATION_TOKEN = 'apps-test-registration-secret';
// The host sweep is throttled in production so a fleet-wide write does not ride every reaper tick.
// This suite calls `reap()` directly and asserts on the sweep, so it opts out of the throttle
// rather than sleeping fifteen seconds to observe it.
process.env.HOST_SWEEP_MIN_INTERVAL_MS = '0';

import { parseDeviceSettings, settingsCapabilities, describeDeviceSettings } from '@mfarm/protocol';
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Set before the server — and therefore `loadConfig()` — is imported, because configuration is
// parsed once per process and cached.
const storeDir = join(tmpdir(), `mfarm-apps-test-${randomUUID()}`);
process.env.APP_STORE_DIR = storeDir;

import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/http/server.ts';
import { withSystem, withTenant, closePools } from '../src/db.ts';
import { createApiKey, generateWorkerToken } from '../src/auth.ts';
import { reap } from '../src/allocator.ts';
import { abiMismatchReason, abiVerdict, fleetAbiCheck, ApkParseError, parseManifest, readApkMetadata } from '../src/apk.ts';
import { AppStore } from '../src/appstore.ts';
import { buildApk, buildArsc, buildManifest, buildNonApkZip, buildZip } from './fixtures/apk.ts';

const REGION = 'apps-test';
const APK_TYPE = 'application/vnd.android.package-archive';

let app: FastifyInstance;
let orgA: string, orgB: string;
let keyA: string, keyB: string;
let hostA: string, hostB: string;
let workerA: string, workerB: string;
let deviceA: string, deviceB: string;
let tmpFiles: string;

const auth = (k: string) => ({ authorization: `Bearer ${k}` });
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** A device that can take a session AND declares it can install apps. */
async function seedDevice(hostId: string, caps: string[]): Promise<string> {
  return withSystem(async (c) => {
    const { rows } = await c.query(
      `INSERT INTO devices (host_id, region, platform, tier, model, os_version, state, capabilities, local_id)
       VALUES ($1,$2,'android','cuttlefish','cf_x86_64','17','READY',$3::jsonb,$4)
       RETURNING id`,
      [hostId, REGION, JSON.stringify(caps), `apps-${randomUUID()}`],
    );
    return rows[0].id;
  });
}

async function seedHost(hostname: string): Promise<{ hostId: string; token: string }> {
  const token = generateWorkerToken();
  const hostId = await withSystem(async (c) => {
    const { rows } = await c.query(
      `INSERT INTO hosts (region, hostname, state, protocol_version, cores, memory_mb, endpoint,
                          token_prefix, token_hash, last_heartbeat_at)
       VALUES ($1,$2,'UP',2,16,65536,'wss://apps-test.example:8443',$3,$4, now()) RETURNING id`,
      [REGION, hostname, token.prefix, token.hash],
    );
    return rows[0].id;
  });
  return { hostId, token: token.plaintext };
}

/** Allocate a live session on a specific device by taking every other device out of the pool. */
async function liveSession(key: string, deviceId: string): Promise<{ sessionId: string }> {
  await withSystem((c) =>
    c.query(`UPDATE devices SET state = 'OFFLINE' WHERE region = $1 AND id <> $2 AND state = 'READY'`,
      [REGION, deviceId]));
  const res = await app.inject({
    method: 'POST', url: '/v1/sessions', headers: auth(key),
    payload: { region: REGION, platform: 'android' },
  });
  assert.equal(res.statusCode, 201, res.body);
  const sessionId = res.json().session.id as string;
  assert.equal(res.json().session.deviceId, deviceId);
  return { sessionId };
}

async function uploadApk(key: string, apk: Buffer, filename = 'app.apk') {
  return app.inject({
    method: 'POST', url: `/v1/apps?filename=${encodeURIComponent(filename)}`,
    headers: { ...auth(key), 'content-type': APK_TYPE },
    payload: apk,
  });
}

const clearFleet = () => withSystem(async (c) => {
  await c.query('DELETE FROM app_actions');
  await c.query('DELETE FROM idempotency_keys');
  await c.query('DELETE FROM metering_events');
  await c.query('DELETE FROM sessions');
  await c.query(`UPDATE devices SET state = 'READY' WHERE region = $1`, [REGION]);
});

before(async () => {
  tmpFiles = await mkdtemp(join(tmpdir(), 'mfarm-apk-'));
  await withSystem(async (c) => {
    await c.query(`INSERT INTO regions (code,name) VALUES ($1,'Apps Test') ON CONFLICT DO NOTHING`, [REGION]);
    orgA = (await c.query(`INSERT INTO orgs (slug,name,max_concurrent) VALUES ('apps-a','A',50) RETURNING id`)).rows[0].id;
    orgB = (await c.query(`INSERT INTO orgs (slug,name,max_concurrent) VALUES ('apps-b','B',50) RETURNING id`)).rows[0].id;
  });
  keyA = (await createApiKey(orgA, 'test fixture — apps', { scope: 'full' })).plaintext;
  keyB = (await createApiKey(orgB, 'test fixture — apps', { scope: 'full' })).plaintext;
  ({ hostId: hostA, token: workerA } = await seedHost('apps-test-host-a'));
  ({ hostId: hostB, token: workerB } = await seedHost('apps-test-host-b'));
  deviceA = await seedDevice(hostA, ['screen-stream', 'input-datachannel', 'snapshot-reset', 'app-install']);
  deviceB = await seedDevice(hostB, ['screen-stream', 'input-datachannel', 'snapshot-reset', 'app-install']);
  app = await buildServer({ logger: false });
});

after(async () => {
  await app.close();
  await withSystem(async (c) => {
    await c.query('DELETE FROM app_actions');
    await c.query('DELETE FROM app_builds WHERE org_id = ANY($1)', [[orgA, orgB]]);
    await c.query('DELETE FROM metering_events');
    await c.query('DELETE FROM sessions');
    await c.query('DELETE FROM devices WHERE region = $1', [REGION]);
    await c.query('DELETE FROM api_keys WHERE org_id = ANY($1)', [[orgA, orgB]]);
    await c.query('DELETE FROM hosts WHERE region = $1', [REGION]);
    await c.query('DELETE FROM orgs WHERE id = ANY($1)', [[orgA, orgB]]);
    await c.query('DELETE FROM regions WHERE code = $1', [REGION]);
  });
  await closePools();
  await rm(tmpFiles, { recursive: true, force: true });
  await rm(storeDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- the parser

describe('APK metadata', () => {
  const write = async (apk: Buffer): Promise<string> => {
    const path = join(tmpFiles, `${randomUUID()}.apk`);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path, apk);
    return path;
  };

  test('reads package, version and label from a deflated UTF-16 manifest', async () => {
    const meta = await readApkMetadata(await write(buildApk({
      packageName: 'dev.mfarm.sample', versionCode: 71, versionName: '2.0.1', minSdk: 29, label: 'Sample',
    })));
    assert.deepEqual(meta, {
      packageName: 'dev.mfarm.sample', versionCode: 71, versionName: '2.0.1', minSdk: 29, label: 'Sample',
      // No `lib/` entries in the fixture, so: pure bytecode. Empty means "runs anywhere" — the
      // install preflight reads it that way, and reading it as "runs nowhere" would block every
      // ordinary app in the library (ADR-0016).
      abis: [],
    });
  });

  test('reads a UTF-8 string pool', async () => {
    // aapt2 emits either encoding depending on version and content, and the two length prefixes are
    // completely different shapes — a parser that handles one silently mangles the other.
    const meta = await readApkMetadata(await write(buildApk({ utf8: true, packageName: 'dev.mfarm.utf8' })));
    assert.equal(meta.packageName, 'dev.mfarm.utf8');
    assert.equal(meta.versionName, '1.4.2');
  });

  test('reads a STORED (uncompressed) manifest', async () => {
    const meta = await readApkMetadata(await write(buildApk({ stored: true, packageName: 'dev.mfarm.stored' })));
    assert.equal(meta.packageName, 'dev.mfarm.stored');
  });

  test('falls back to resource ids when attribute names are absent', async () => {
    // The case a name-only parser fails on: an obfuscated manifest identifies android:versionCode
    // by 0x0101021b and leaves the name string empty.
    const meta = await readApkMetadata(await write(buildApk({
      anonymousAttributes: true, versionCode: 900, minSdk: 31, label: 'Anon',
    })));
    assert.equal(meta.versionCode, 900);
    assert.equal(meta.minSdk, 31);
    assert.equal(meta.label, 'Anon');
  });

  test('a versionName that is a resource reference is null, not a hex id', async () => {
    // `@string/version` cannot be resolved without resources.arsc. Reporting `@0x7f0e0042` would put
    // a number nobody can use into the library and into the database column.
    const meta = await readApkMetadata(await write(buildApk({ versionNameAsReference: true })));
    assert.equal(meta.versionName, null);
    assert.equal(meta.versionCode, 42);
  });

  test('the local header extra field is used, not the central one', async () => {
    // Every zipaligned APK pads the LOCAL extra field and leaves the central one at zero. A reader
    // that computes the data offset from the central value lands three bytes into the deflate
    // stream — which is why the fixture pads by default and this test names it explicitly.
    const apk = buildZip([
      { name: 'AndroidManifest.xml', content: buildManifest({ packageName: 'dev.mfarm.aligned' }), localExtra: 7 },
    ]);
    assert.equal((await readApkMetadata(await write(apk))).packageName, 'dev.mfarm.aligned');
  });

  test('a zip with no manifest is refused as not an APK', async () => {
    await assert.rejects(readApkMetadata(await write(buildNonApkZip())), ApkParseError);
  });

  test('random bytes are refused', async () => {
    await assert.rejects(readApkMetadata(await write(Buffer.alloc(4096, 0x41))), ApkParseError);
  });

  test('a plain-text manifest is refused with a message that says why', () => {
    assert.throws(
      () => parseManifest(Buffer.from('<manifest package="com.example"/>')),
      (e: Error) => e instanceof ApkParseError && /binary XML/.test(e.message),
    );
  });

  test('native libraries are read out of the lib/<abi>/ layout, directory entries ignored', async () => {
    const meta = await readApkMetadata(await write(buildApk({ abis: ['arm64-v8a', 'armeabi-v7a'] })));
    assert.deepEqual(meta.abis, ['arm64-v8a', 'armeabi-v7a']);
  });

  test('an APK with no native code reports an empty list, which means "runs anywhere"', async () => {
    assert.deepEqual((await readApkMetadata(await write(buildApk()))).abis, []);
  });
});

/**
 * The install preflight (ADR-0016).
 *
 * This is the check that makes it defensible for a virtual x86_64 device to report `Build.MODEL` as
 * an MFARM X1 Pro. Its DEFAULT MUST BE TO ALLOW: it exists to turn one specific known-impossible
 * install into a clear sentence, not to be an authority on what can run. Every "unknown" case below
 * therefore asserts that nothing is blocked.
 */
describe('ABI preflight', () => {
  const CF = { abis: ['x86_64', 'x86'], model: 'MFARM X1 Pro' };

  test('an arm64-only build on an x86_64 device is refused, naming both sides', () => {
    const reason = abiMismatchReason({ abis: ['arm64-v8a'] }, CF);
    assert.ok(reason, 'this is the exact case the preflight exists for');
    assert.match(reason, /arm64-v8a/);
    assert.match(reason, /x86_64/);
    // The model is in the message because the model is what made the reader expect this to work.
    assert.match(reason, /MFARM X1 Pro/);
  });

  test('a build that includes a matching ABI is allowed', () => {
    assert.equal(abiMismatchReason({ abis: ['arm64-v8a', 'x86_64'] }, CF), null);
  });

  test('a build with no native code is allowed — empty is not "runs nowhere"', () => {
    // The common case. Reading [] as a mismatch would block every ordinary app in the library.
    assert.equal(abiMismatchReason({ abis: [] }, CF), null);
  });

  test('a device that never reported its ABIs blocks nothing', () => {
    // An N-1 worker, or a tier not taught to report them. Falls back to the behaviour that existed
    // before this check: try it and find out.
    assert.equal(abiMismatchReason({ abis: ['arm64-v8a'] }, { abis: null, model: 'old' }), null);
    assert.equal(abiMismatchReason({ abis: ['arm64-v8a'] }, { abis: [], model: 'old' }), null);
  });

  test('a real arm64 handset takes an arm64 build', () => {
    assert.equal(
      abiMismatchReason({ abis: ['arm64-v8a'] }, { abis: ['arm64-v8a', 'armeabi-v7a'], model: 'Pixel 8' }),
      null,
    );
  });
});

/**
 * D128 (ADR-0070): ACCEPTED is not EXECUTED. The farm's x86_64 Cuttlefish lists arm64-v8a, has no
 * native bridge, and an arm64-only APK installed there and crashed at System.loadLibrary.
 */
describe('ABI preflight judges what a device executes', () => {
  const FARM = { abis: ['x86_64', 'arm64-v8a'], nativeAbis: ['x86_64'], abiBridge: null, model: 'MFARM X1' };

  test('an arm64-only build on the farm image is refused as not executable, not as uninstallable', () => {
    const v = abiVerdict({ abis: ['arm64-v8a'] }, FARM);
    assert.equal(v.verdict, 'refuse');
    assert.ok(v.verdict === 'refuse');
    assert.equal(v.code, 'abi_not_executable');
    assert.match(v.reason, /would install it/);
    assert.match(v.reason, /UnsatisfiedLinkError/);
    assert.match(v.reason, /x86_64/);
    // The old function, which only knew the accepted list, waved this through. It must not now.
    assert.ok(abiMismatchReason({ abis: ['arm64-v8a'] }, FARM));
  });

  test('a universal build runs natively', () => {
    assert.deepEqual(abiVerdict({ abis: ['arm64-v8a', 'x86_64'] }, FARM), { verdict: 'ok' });
  });

  test('with a translator it is allowed, and the warning names it', () => {
    const v = abiVerdict({ abis: ['arm64-v8a'] }, { ...FARM, abiBridge: 'libndk_translation.so' });
    assert.equal(v.verdict, 'translated');
    assert.ok(v.verdict === 'translated');
    assert.match(v.reason, /libndk_translation\.so/);
  });

  test('a worker that does not report the native list keeps the old answer', () => {
    assert.deepEqual(abiVerdict({ abis: ['arm64-v8a'] }, { abis: FARM.abis, model: 'old' }), { verdict: 'ok' });
  });

  test('a build the device does not even accept is still abi_mismatch', () => {
    const v = abiVerdict({ abis: ['riscv64'] }, FARM);
    assert.ok(v.verdict === 'refuse');
    assert.equal(v.code, 'abi_mismatch');
  });

  test('the upload says how much of the farm can run a build', () => {
    const PHONE = { abis: ['arm64-v8a', 'armeabi-v7a'], nativeAbis: ['arm64-v8a', 'armeabi-v7a'], abiBridge: null, model: 'OnePlus' };
    const none = fleetAbiCheck({ abis: ['arm64-v8a'] }, [FARM, FARM]);
    assert.deepEqual({ ...none, message: undefined }, { runnable: 0, translated: 0, refused: 2, message: undefined });
    assert.match(none!.message!, /None of the farm's 2 devices/);
    const some = fleetAbiCheck({ abis: ['arm64-v8a'] }, [FARM, PHONE]);
    assert.equal(some!.runnable, 1);
    assert.match(some!.message!, /Only 1 of the farm's 2 devices/);
    assert.equal(fleetAbiCheck({ abis: ['arm64-v8a', 'x86_64'] }, [FARM])!.message, null);
    assert.equal(fleetAbiCheck({ abis: [] }, [FARM]), null, 'no native code, nothing to say');
    assert.equal(fleetAbiCheck({ abis: ['arm64-v8a'] }, [{ abis: null }]), null, 'nobody reported, nothing to say');
  });
});

// ---------------------------------------------------------------- the store

describe('blob store', () => {
  test('the same bytes are stored once and reported as not created the second time', async () => {
    const store = new AppStore(join(tmpFiles, 'store'));
    const bytes = buildApk({ packageName: 'dev.mfarm.dedupe' });
    const { Readable } = await import('node:stream');

    const first = await store.put(Readable.from(bytes), 10_000_000);
    const second = await store.put(Readable.from(bytes), 10_000_000);
    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(first.sha256, sha(bytes));
    assert.equal(second.path, first.path);
  });

  test('an oversized stream is refused without writing it out', async () => {
    const store = new AppStore(join(tmpFiles, 'store-limit'));
    const { Readable } = await import('node:stream');
    await assert.rejects(
      store.put(Readable.from(Buffer.alloc(5_000)), 1_000),
      /exceeds the 1000 byte limit/,
    );
    // The temp file is cleaned up rather than left behind: this path is reachable by anyone with a
    // key, so a leak here is a disk-fill primitive.
    const { readdir } = await import('node:fs/promises');
    assert.deepEqual(await readdir(join(tmpFiles, 'store-limit', 'tmp')), []);
  });

  test('a hundred oversized uploads leave a hundred nothing behind', async () => {
    /**
     * THE SAME ASSERTION, MADE DETERMINISTIC — and it is a different test rather than a bigger one
     * because the bug it catches is a RACE, and a race asserted once is asserted by luck.
     *
     * `createWriteStream` opens the file asynchronously. An oversized upload throws on the first
     * chunk, BEFORE the open completes, so the cleanup `unlink` found nothing and the open then
     * created the `.part` file that had just been "cleaned up". Nothing ever removed it.
     *
     * The single-upload test above passed for weeks and only went red under full-suite load, on a
     * machine slow enough for the open to lose. A hundred in parallel loses reliably.
     *
     * Not a hypothetical leak: this path is reachable by anyone with an API key, and a loop of
     * oversized uploads is then a way to fill the control plane's disk from outside.
     */
    const store = new AppStore(join(tmpFiles, 'store-limit-many'));
    const { Readable } = await import('node:stream');

    const attempts = await Promise.allSettled(Array.from({ length: 100 }, () =>
      store.put(Readable.from(Buffer.alloc(5_000)), 1_000)));
    assert.equal(attempts.filter((a) => a.status === 'rejected').length, 100,
      'every one of them must be refused');

    const { readdir } = await import('node:fs/promises');
    const left = await readdir(join(tmpFiles, 'store-limit-many', 'tmp'));
    assert.deepEqual(left, [],
      `${left.length} .part file(s) survived a refused upload — that is a disk-fill primitive`);
  });
});

// ---------------------------------------------------------------- upload

describe('upload', () => {
  test('an upload returns parsed metadata and is deduplicated on the second try', async () => {
    const apk = buildApk({ packageName: 'dev.mfarm.upload', versionCode: 5, versionName: '0.5.0' });

    const first = await uploadApk(keyA, apk, 'release-v5.apk');
    assert.equal(first.statusCode, 201, first.body);
    const created = first.json().app;
    assert.equal(created.packageName, 'dev.mfarm.upload');
    assert.equal(created.versionCode, 5);
    assert.equal(created.sha256, sha(apk));
    assert.equal(created.sizeBytes, apk.length);
    assert.equal(created.filename, 'release-v5.apk');

    // 200, not 201, and the SAME id: a CI job that uploads on every run must not fill the library
    // with copies, and must not have to check first.
    const again = await uploadApk(keyA, apk, 'release-v5.apk');
    assert.equal(again.statusCode, 200);
    assert.equal(again.json().deduplicated, true);
    assert.equal(again.json().app.id, created.id);
  });

  test('different bytes are a different build', async () => {
    const a = await uploadApk(keyA, buildApk({ packageName: 'dev.mfarm.two', padBytes: 32 }));
    const b = await uploadApk(keyA, buildApk({ packageName: 'dev.mfarm.two', padBytes: 64 }));
    assert.notEqual(a.json().app.id, b.json().app.id);
    assert.notEqual(a.json().app.sha256, b.json().app.sha256);
  });

  test('two orgs uploading identical bytes get their own rows', async () => {
    // One blob on disk, two rows. Deleting one org's build must never remove the other's, which is
    // why the uniqueness is (org_id, sha256) rather than sha256 alone.
    const apk = buildApk({ packageName: 'dev.mfarm.shared' });
    const a = await uploadApk(keyA, apk);
    const b = await uploadApk(keyB, apk);
    assert.equal(a.statusCode, 201);
    assert.equal(b.statusCode, 201);
    assert.notEqual(a.json().app.id, b.json().app.id);
    assert.equal(a.json().app.sha256, b.json().app.sha256);
  });

  test('a JSON body is refused with the content-type it should have used', async () => {
    // The mistake every first attempt makes. Failing inside the stream pipeline would answer 500,
    // which tells the caller to report a bug rather than to change one header.
    const res = await app.inject({
      method: 'POST', url: '/v1/apps',
      headers: { ...auth(keyA), 'content-type': 'application/json' },
      payload: { packageName: 'dev.mfarm.wrong' },
    });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error.message, /vnd\.android\.package-archive/);
  });

  test('a non-APK upload is a 400 that says what was wrong', async () => {
    const res = await uploadApk(keyA, buildNonApkZip());
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error.message, /AndroidManifest/);
  });

  test('an org cannot see another org\'s builds', async () => {
    const mine = (await uploadApk(keyA, buildApk({ packageName: 'dev.mfarm.private' }))).json().app;

    const list = await app.inject({ method: 'GET', url: '/v1/apps', headers: auth(keyB) });
    assert.equal(list.statusCode, 200);
    assert.ok(!list.json().apps.some((a: { id: string }) => a.id === mine.id));

    // 404 rather than 403: confirming the id exists is itself a disclosure.
    const direct = await app.inject({ method: 'GET', url: `/v1/apps/${mine.id}`, headers: auth(keyB) });
    assert.equal(direct.statusCode, 404);
  });

  test('a worker token cannot upload or list', async () => {
    const upload = await uploadApk(workerA, buildApk());
    assert.equal(upload.statusCode, 403);
    const list = await app.inject({ method: 'GET', url: '/v1/apps', headers: auth(workerA) });
    assert.equal(list.statusCode, 403);
  });
});

// ---------------------------------------------------------------- install

describe('install', () => {
  let appId: string;
  let apk: Buffer;

  before(async () => {
    apk = buildApk({ packageName: 'dev.mfarm.installable', versionCode: 9 });
    appId = (await uploadApk(keyA, apk)).json().app.id;
  });

  test('a request against a live session queues a job and reaches only that host', async () => {
    await clearFleet();
    const { sessionId } = await liveSession(keyA, deviceA);

    const res = await app.inject({
      method: 'POST', url: `/v1/sessions/${sessionId}/app-actions`,
      headers: auth(keyA), payload: { appId },
    });
    // 202, not 201: nothing has touched the device yet, and saying "created" would imply it had.
    assert.equal(res.statusCode, 202, res.body);
    const action = res.json().action;
    assert.equal(action.state, 'PENDING');
    assert.equal(action.kind, 'install');
    assert.equal(action.deviceId, deviceA);

    const beatA = await app.inject({ method: 'POST', url: '/v1/workers/heartbeat', headers: auth(workerA) });
    const offered = beatA.json().actions;
    assert.equal(offered.length, 1);
    assert.equal(offered[0].actionId, action.id);
    assert.equal(offered[0].kind, 'install');
    assert.equal(offered[0].sha256, sha(apk));
    assert.equal(offered[0].packageName, 'dev.mfarm.installable');

    // The other host is told nothing at all. A worker must never learn about, let alone act on,
    // another host's devices.
    const beatB = await app.inject({ method: 'POST', url: '/v1/workers/heartbeat', headers: auth(workerB) });
    assert.deepEqual(beatB.json().actions, []);
  });

  test('a worker downloads the blob only for an install it holds', async () => {
    await clearFleet();
    const { sessionId } = await liveSession(keyA, deviceA);
    const actionId = (await app.inject({
      method: 'POST', url: `/v1/sessions/${sessionId}/app-actions`, headers: auth(keyA), payload: { appId },
    })).json().action.id;

    const ok = await app.inject({
      method: 'GET', url: `/v1/apps/${appId}/blob?actionId=${actionId}`, headers: auth(workerA),
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.headers['content-type'], APK_TYPE);
    assert.equal(sha(ok.rawPayload), sha(apk));

    // No install id: the id IS the authorization, so without it the only question left would be
    // "is this a valid worker", which any host in the fleet can answer.
    const bare = await app.inject({ method: 'GET', url: `/v1/apps/${appId}/blob`, headers: auth(workerA) });
    assert.equal(bare.statusCode, 400);

    // A different host holding a valid worker token: the install is not for its hardware.
    const wrongHost = await app.inject({
      method: 'GET', url: `/v1/apps/${appId}/blob?actionId=${actionId}`, headers: auth(workerB),
    });
    assert.equal(wrongHost.statusCode, 404);

    // And a tenant key, which is the credential most likely to be tried here by mistake.
    const tenant = await app.inject({
      method: 'GET', url: `/v1/apps/${appId}/blob?actionId=${actionId}`, headers: auth(keyA),
    });
    assert.equal(tenant.statusCode, 403);
  });

  test('the worker reports the outcome, and only the owning host can', async () => {
    await clearFleet();
    const { sessionId } = await liveSession(keyA, deviceA);
    const actionId = (await app.inject({
      method: 'POST', url: `/v1/sessions/${sessionId}/app-actions`, headers: auth(keyA), payload: { appId },
    })).json().action.id;

    // Another host claiming this install is refused, and told nothing about why.
    const impostor = await app.inject({
      method: 'POST', url: '/v1/workers/events', headers: auth(workerB),
      payload: { actions: [{ actionId, ok: true }] },
    });
    assert.deepEqual(impostor.json().actions, [{ actionId, accepted: false }]);
    const stillPending = await app.inject({ method: 'GET', url: `/v1/app-actions/${actionId}`, headers: auth(keyA) });
    assert.equal(stillPending.json().action.state, 'PENDING');

    const real = await app.inject({
      method: 'POST', url: '/v1/workers/events', headers: auth(workerA),
      payload: { actions: [{ actionId, ok: true }] },
    });
    assert.deepEqual(real.json().actions, [{ actionId, accepted: true }]);
    const done = await app.inject({ method: 'GET', url: `/v1/app-actions/${actionId}`, headers: auth(keyA) });
    assert.equal(done.json().action.state, 'DONE');
    assert.equal(done.json().action.error, null);

    // A re-sent confirmation — the shape a worker produces when its flush response was lost — is
    // absorbed rather than applied twice.
    const replay = await app.inject({
      method: 'POST', url: '/v1/workers/events', headers: auth(workerA),
      payload: { actions: [{ actionId, ok: false, error: 'nonsense' }] },
    });
    assert.deepEqual(replay.json().actions, [{ actionId, accepted: false }]);
    const unchanged = await app.inject({ method: 'GET', url: `/v1/app-actions/${actionId}`, headers: auth(keyA) });
    assert.equal(unchanged.json().action.state, 'DONE');

    // Finished, so the blob is no longer readable by the host that just installed it.
    const after = await app.inject({
      method: 'GET', url: `/v1/apps/${appId}/blob?actionId=${actionId}`, headers: auth(workerA),
    });
    assert.equal(after.statusCode, 404);
  });

  test('a failure is recorded with the reason the tenant needs to read', async () => {
    await clearFleet();
    const { sessionId } = await liveSession(keyA, deviceA);
    const actionId = (await app.inject({
      method: 'POST', url: `/v1/sessions/${sessionId}/app-actions`, headers: auth(keyA), payload: { appId },
    })).json().action.id;

    await app.inject({
      method: 'POST', url: '/v1/workers/events', headers: auth(workerA),
      payload: { actions: [{ actionId, ok: false, error: 'adb: Failure [INSTALL_FAILED_NO_MATCHING_ABIS]' }] },
    });
    const res = await app.inject({ method: 'GET', url: `/v1/app-actions/${actionId}`, headers: auth(keyA) });
    assert.equal(res.json().action.state, 'FAILED');
    assert.match(res.json().action.error, /INSTALL_FAILED_NO_MATCHING_ABIS/);
  });

  test('installing another org\'s build is a 404', async () => {
    await clearFleet();
    const { sessionId } = await liveSession(keyA, deviceA);
    const theirs = (await uploadApk(keyB, buildApk({ packageName: 'dev.mfarm.theirs' }))).json().app.id;
    const res = await app.inject({
      method: 'POST', url: `/v1/sessions/${sessionId}/app-actions`, headers: auth(keyA), payload: { appId: theirs },
    });
    assert.equal(res.statusCode, 404);
  });

  test('installing onto another org\'s session is a 404', async () => {
    await clearFleet();
    const { sessionId } = await liveSession(keyA, deviceA);
    // orgB holds no session at all; RLS makes orgA's look like it does not exist.
    const res = await app.inject({
      method: 'POST', url: `/v1/sessions/${sessionId}/app-actions`, headers: auth(keyB), payload: { appId },
    });
    assert.equal(res.statusCode, 404);
  });

  test('a session that holds no device is refused, not queued', async () => {
    await clearFleet();
    const { sessionId } = await liveSession(keyA, deviceA);
    await app.inject({ method: 'DELETE', url: `/v1/sessions/${sessionId}`, headers: auth(keyA) });

    const res = await app.inject({
      method: 'POST', url: `/v1/sessions/${sessionId}/app-actions`, headers: auth(keyA), payload: { appId },
    });
    assert.equal(res.statusCode, 409);
    assert.match(res.json().error.message, /holds no device/);
  });

  test('a device that does not declare app-install is refused', async () => {
    await clearFleet();
    // Same required capabilities, minus the one this feature needs. Queueing a job for it would
    // leave a PENDING install no worker can ever complete.
    const dumb = await seedDevice(hostA, ['screen-stream', 'input-datachannel', 'snapshot-reset']);
    try {
      const { sessionId } = await liveSession(keyA, dumb);
      const res = await app.inject({
        method: 'POST', url: `/v1/sessions/${sessionId}/app-actions`, headers: auth(keyA), payload: { appId },
      });
      assert.equal(res.statusCode, 409);
      assert.match(res.json().error.message, /app-install/);
    } finally {
      await withSystem((c) => c.query('DELETE FROM sessions WHERE device_id = $1', [dumb]));
      await withSystem((c) => c.query('DELETE FROM devices WHERE id = $1', [dumb]));
    }
  });

  test('D128: an arm64-only build is refused on a device that cannot execute it, and the upload said so', async () => {
    await clearFleet();
    await withSystem((c) => c.query(
      `UPDATE devices SET abis = '["x86_64","arm64-v8a"]', native_abis = '["x86_64"]', abi_bridge = NULL
        WHERE region = $1`, [REGION]));
    try {
      const up = await uploadApk(keyA, buildApk({ packageName: 'dev.mfarm.armonly', abis: ['arm64-v8a'] }));
      assert.ok(up.statusCode === 201 || up.statusCode === 200, up.body);
      const check = up.json().abiCheck;
      assert.ok(check, 'the upload answers whether the farm can run it');
      // At least this file's two devices refuse it. Counted with room, not exactly: the farm-wide
      // device list is shared with every other fixture in the database (an equality on a shared
      // total is the flake DEFECTS.md's suite-health section records).
      assert.ok(check.refused >= 2, JSON.stringify(check));
      assert.match(check.message, /can run this build/);
      const armId = up.json().app.id as string;
      assert.ok((await app.inject({ method: 'GET', url: `/v1/apps/${armId}`, headers: auth(keyA) }))
        .json().abiCheck.refused >= 2, 'and so does the build\'s own page');

      const { sessionId } = await liveSession(keyA, deviceA);
      const res = await app.inject({
        method: 'POST', url: `/v1/sessions/${sessionId}/app-actions`, headers: auth(keyA), payload: { appId: armId },
      });
      assert.equal(res.statusCode, 409, res.body);
      assert.equal(res.json().error.code, 'abi_not_executable');
      assert.match(res.json().error.message, /UnsatisfiedLinkError/);
      const beat = await app.inject({ method: 'POST', url: '/v1/workers/heartbeat', headers: auth(workerA) });
      assert.deepEqual(beat.json().actions, [], 'nothing reaches the worker');

      // With a translator behind the list, the same install is queued and carries the warning.
      await withSystem((c) => c.query(`UPDATE devices SET abi_bridge = 'libndk_translation.so' WHERE id = $1`, [deviceA]));
      const ok = await app.inject({
        method: 'POST', url: `/v1/sessions/${sessionId}/app-actions`, headers: auth(keyA), payload: { appId: armId },
      });
      assert.equal(ok.statusCode, 202, ok.body);
      assert.match(ok.json().warning, /ARM translation/);
    } finally {
      await withSystem((c) => c.query(
        'UPDATE devices SET abis = NULL, native_abis = NULL, abi_bridge = NULL WHERE region = $1', [REGION]));
    }
  });

  test('an install for a reallocated device is never offered', async () => {
    await clearFleet();
    const { sessionId } = await liveSession(keyA, deviceA);
    const actionId = (await app.inject({
      method: 'POST', url: `/v1/sessions/${sessionId}/app-actions`, headers: auth(keyA), payload: { appId },
    })).json().action.id;

    // The fence moves when the device is handed to someone else. The session row may still read
    // ACTIVE for as long as it takes the reaper to notice, so the fence is the check that holds.
    await withSystem((c) => c.query('UPDATE devices SET fence = fence + 1 WHERE id = $1', [deviceA]));

    const beat = await app.inject({ method: 'POST', url: '/v1/workers/heartbeat', headers: auth(workerA) });
    assert.deepEqual(beat.json().actions.map((i: { actionId: string }) => i.actionId).filter((i: string) => i === actionId), []);
  });

  test('the reaper fails installs the session left behind', async () => {
    await clearFleet();
    const { sessionId } = await liveSession(keyA, deviceA);
    const actionId = (await app.inject({
      method: 'POST', url: `/v1/sessions/${sessionId}/app-actions`, headers: auth(keyA), payload: { appId },
    })).json().action.id;
    await app.inject({ method: 'DELETE', url: `/v1/sessions/${sessionId}`, headers: auth(keyA) });

    // Without this sweep the row sits PENDING forever: the heartbeat will not offer an install for
    // a dead session, so nothing finishes it and a caller polling it waits on a job no worker will
    // ever hear about.
    const { installsOrphaned } = await reap();
    assert.ok(installsOrphaned >= 1);
    const res = await app.inject({ method: 'GET', url: `/v1/app-actions/${actionId}`, headers: auth(keyA) });
    assert.equal(res.json().action.state, 'FAILED');
    assert.match(res.json().action.error, /session ended/i);
  });

  test('a silent host is quarantined, and re-registering brings its devices back', async () => {
    await clearFleet();
    // The failure this closes: `quarantine_host` has existed since migration 003 with no caller, so
    // a worker that died left its devices READY and the allocator kept handing them out. On a farm
    // of two that is half the capacity turned into a trap.
    await withSystem((c) =>
      c.query(`UPDATE hosts SET last_heartbeat_at = now() - interval '10 minutes' WHERE id = $1`, [hostA]));

    const { hostsQuarantined } = await reap();
    assert.ok(hostsQuarantined >= 1);

    const after = await withSystem(async (c) => (await c.query(
      `SELECT h.state AS host, d.state AS device, h.quarantine_source AS source
         FROM hosts h JOIN devices d ON d.host_id = h.id WHERE h.id = $1`,
      [hostA],
    )).rows[0]);
    assert.equal(after.host, 'QUARANTINED');
    assert.equal(after.device, 'QUARANTINED');
    assert.equal(after.source, 'reaper', 'stamped so the host can beat its way back (migration 016)');

    // And the recovery, which is the half that makes the sweep safe rather than a one-way door: the
    // worker comes back and re-registers, and its devices must be schedulable again.
    const reg = await app.inject({
      method: 'POST', url: '/v1/workers/register',
      headers: { 'x-worker-registration-token': 'apps-test-registration-secret' },
      payload: {
        protocolVersion: 2, hostname: 'apps-test-host-a', region: REGION,
        endpoint: 'wss://apps-test.example:8443', cores: 16, memoryMb: 65536,
        capabilities: ['screen-stream', 'input-datachannel', 'snapshot-reset', 'app-install'],
        devices: [{
          localId: (await withSystem(async (c) => (await c.query(
            'SELECT local_id FROM devices WHERE host_id = $1 LIMIT 1', [hostA])).rows[0].local_id)),
          platform: 'android', tier: 'cuttlefish', model: 'cf_x86_64', osVersion: '17',
          capabilities: ['screen-stream', 'input-datachannel', 'snapshot-reset', 'app-install'],
          adbSerial: '0.0.0.0:6520',
        }],
      },
    });
    assert.equal(reg.statusCode, 201, reg.body);
    const recovered = await withSystem(async (c) => (await c.query(
      'SELECT state FROM devices WHERE host_id = $1 LIMIT 1', [hostA])).rows[0].state);
    assert.equal(recovered, 'READY');

    // Registration ISSUES A NEW CREDENTIAL, so the fixture's token is now stale. Adopted here
    // rather than left for a later test to fail on with a puzzling 401.
    workerA = reg.json().workerToken;
    await withSystem((c) => c.query(
      `UPDATE hosts SET last_heartbeat_at = now() WHERE region = $1`, [REGION]));
  });

  test('a host that goes silent and comes back recovers on its own heartbeat', async () => {
    await clearFleet();
    // The whole path, through the real reaper rather than a hand-written quarantine: this is the
    // sequence a host reboot produces, and before migration 016 it ended with a farm reporting
    // `available: 0` until a human deleted the agent's state file. The worker never re-registers
    // here, deliberately — that is exactly what a healthy agent does not do.
    await withSystem((c) =>
      c.query(`UPDATE hosts SET last_heartbeat_at = now() - interval '10 minutes' WHERE id = $1`, [hostA]));
    const { hostsQuarantined } = await reap();
    assert.ok(hostsQuarantined >= 1);

    const beat = await app.inject({
      method: 'POST', url: '/v1/workers/heartbeat', headers: auth(workerA),
    });
    assert.equal(beat.statusCode, 200, beat.body);
    assert.equal(beat.json().hostState, 'UP');

    const back = await withSystem(async (c) => (await c.query(
      `SELECT h.state AS host, h.quarantine_source AS source, d.state AS device
         FROM hosts h JOIN devices d ON d.host_id = h.id WHERE h.id = $1`,
      [hostA],
    )).rows[0]);
    assert.equal(back.host, 'UP');
    assert.equal(back.source, null);
    assert.equal(back.device, 'READY', 'and the farm has its capacity back without anyone logging in');
  });

  test('a tenant cannot mark its own action DONE', async () => {
    await clearFleet();
    const { sessionId } = await liveSession(keyA, deviceA);
    const actionId = (await app.inject({
      method: 'POST', url: `/v1/sessions/${sessionId}/app-actions`, headers: auth(keyA), payload: { appId },
    })).json().action.id;

    // There is no route that does this, so the test goes at the grant directly. 001 grants
    // UPDATE on every future table by default, which would have made "the install succeeded" a
    // thing any API key could assert about its own device.
    await assert.rejects(
      withTenant(orgA, (c) => c.query(`UPDATE app_actions SET state = 'DONE' WHERE id = $1`, [actionId])),
      /permission denied/i,
    );
  });
});

describe('the screenshot action', () => {
  /**
   * WHY THIS VERB EXISTS. The release-time screenshot is captured when the device is handed back,
   * and by then Appium's `deleteSession()` has force-stopped the app — so the artifact a person
   * opens to see why a test failed shows the launcher. This one is taken while the suite still
   * holds the device.
   */
  test('needs no appId, and reaches the worker with the session to file the artifact against', async () => {
    await clearFleet();
    // Its OWN device, rather than the shared fixture. An earlier test re-registers hostA's device
    // without `screenshot`, and registration is the source of truth for capabilities — so relying
    // on the fixture made this pass alone and fail in file order, which is the worst way to find out.
    const shooter = await seedDevice(hostA, ['screen-stream', 'snapshot-reset', 'app-install', 'screenshot']);
    const { sessionId } = await liveSession(keyA, shooter);

    const res = await app.inject({
      method: 'POST', url: `/v1/sessions/${sessionId}/app-actions`,
      headers: auth(keyA), payload: { kind: 'screenshot' },
    });
    assert.equal(res.statusCode, 202, res.body);
    assert.equal(res.json().action.kind, 'screenshot');
    assert.equal(res.json().action.appId, null, 'a screenshot names no build');

    // THE REGRESSION THIS PINS. The heartbeat used to INNER JOIN app_builds, so an action with no
    // app matched nothing: the row stayed PENDING, was re-offered every beat, and was swept as an
    // orphan when the session ended — with no error anywhere. A worker that is never offered the
    // job is indistinguishable from a farm that is simply slow.
    const beat = await app.inject({
      method: 'POST', url: '/v1/workers/heartbeat', headers: auth(workerA),
    });
    const offered = beat.json().actions as Array<Record<string, unknown>>;
    assert.equal(offered.length, 1, 'the screenshot must actually be offered to the worker');
    assert.equal(offered[0].kind, 'screenshot');
    assert.equal(offered[0].sessionId, sessionId,
      'the worker cannot file the artifact without being told which session it belongs to');
    assert.ok(!('appId' in offered[0]), 'omitted rather than sent as null');
    assert.ok(!('sha256' in offered[0]), 'a screenshot moves no bytes and is not authorised to');

    await withSystem((c) => c.query('DELETE FROM app_actions WHERE device_id = $1', [shooter]));
    await withSystem((c) => c.query('DELETE FROM sessions WHERE device_id = $1', [shooter]));
    await withSystem((c) => c.query('DELETE FROM devices WHERE id = $1', [shooter]));
  });

  test('an app verb still requires an appId, and says which verb needs it', async () => {
    await clearFleet();
    const { sessionId } = await liveSession(keyA, deviceA);

    const res = await app.inject({
      method: 'POST', url: `/v1/sessions/${sessionId}/app-actions`,
      headers: auth(keyA), payload: { kind: 'launch' },
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(res.json().error.message, /`launch` needs an `appId`/);
  });

  test('a device that cannot capture is refused by the capability it actually lacks', async () => {
    await clearFleet();
    // Installs fine, cannot screenshot. Demanding `app-install` for a screenshot would have let
    // this through and demanded the wrong thing of every other tier.
    const blind = await seedDevice(hostA, ['screen-stream', 'snapshot-reset', 'app-install']);
    const { sessionId } = await liveSession(keyA, blind);

    const res = await app.inject({
      method: 'POST', url: `/v1/sessions/${sessionId}/app-actions`,
      headers: auth(keyA), payload: { kind: 'screenshot' },
    });
    assert.equal(res.statusCode, 409, res.body);
    assert.match(res.json().error.message, /`screenshot` capability/);

    await withSystem((c) => c.query('DELETE FROM sessions WHERE device_id = $1', [blind]));
    await withSystem((c) => c.query('DELETE FROM devices WHERE id = $1', [blind]));
  });

  test('an unknown verb is refused rather than queued for a worker to puzzle over', async () => {
    await clearFleet();
    const { sessionId } = await liveSession(keyA, deviceA);
    const res = await app.inject({
      method: 'POST', url: `/v1/sessions/${sessionId}/app-actions`,
      headers: auth(keyA), payload: { kind: 'reboot' },
    });
    assert.equal(res.statusCode, 400);
  });
});

/**
 * ADR-0077: a location set during a live session rides the same `settings` action a persona's
 * settings do, so the worker's apply and its undo-at-release are the ones already proven.
 */
describe('a location set mid-session', () => {
  const set = (sessionId: string, payload: unknown, key = keyA) => app.inject({
    method: 'POST', url: `/v1/sessions/${sessionId}/device-settings`, headers: auth(key), payload: payload as object,
  });
  const dropDevice = async (id: string) => withSystem(async (c) => {
    await c.query('DELETE FROM app_actions WHERE device_id = $1', [id]);
    await c.query('DELETE FROM sessions WHERE device_id = $1', [id]);
    await c.query('DELETE FROM devices WHERE id = $1', [id]);
  });

  test('the parser keeps a point on the globe, rounds it, and names what it needs', () => {
    assert.deepEqual(parseDeviceSettings({ location: { latitude: 12.97161234567, longitude: 77.5946, altitude: 920 } }),
      { settings: { location: { latitude: 12.971612, longitude: 77.5946, altitude: 920 } } });
    assert.match(String((parseDeviceSettings({ location: { latitude: 12 } }) as { error: string }).error), /longitude/);
    assert.match(String((parseDeviceSettings({ location: { latitude: 0, longitude: 181 } }) as { error: string }).error), /longitude/);
    assert.deepEqual(settingsCapabilities({ location: { latitude: 0, longitude: 0 } }), ['location']);
    assert.deepEqual(settingsCapabilities({ fontScale: 2, location: { latitude: 0, longitude: 0 } }).sort(), ['device-settings', 'location']);
    assert.equal(describeDeviceSettings({ location: { latitude: 1.5, longitude: -2.25 } }), 'location 1.5, -2.25');
  });

  test('reaches the worker as a settings action carrying exactly that point', async () => {
    await clearFleet();
    const gps = await seedDevice(hostA, ['screen-stream', 'snapshot-reset', 'app-install', 'location']);
    const { sessionId } = await liveSession(keyA, gps);
    const res = await set(sessionId, { location: { latitude: 12.9716, longitude: 77.5946 } });
    assert.equal(res.statusCode, 202, res.body);
    assert.equal(res.json().action.kind, 'settings');
    assert.match(res.json().message, /location 12\.9716, 77\.5946.*undone when the session ends/);

    const beat = await app.inject({ method: 'POST', url: '/v1/workers/heartbeat', headers: auth(workerA) });
    const offered = (beat.json().actions as Array<Record<string, unknown>>).filter((a) => a.kind === 'settings');
    assert.equal(offered.length, 1);
    assert.deepEqual(offered[0].settings, { location: { latitude: 12.9716, longitude: 77.5946 } });
    await dropDevice(gps);
  });

  test('a device that does not declare `location` is refused here, not at the worker', async () => {
    await clearFleet();
    const { sessionId } = await liveSession(keyA, deviceA);
    const res = await set(sessionId, { location: { latitude: 1, longitude: 2 } });
    assert.equal(res.statusCode, 409, res.body);
    assert.match(res.json().error.message, /cannot take a location/);
  });

  test('a point off the globe, or a language with no app, is a 400', async () => {
    await clearFleet();
    const gps = await seedDevice(hostA, ['screen-stream', 'snapshot-reset', 'app-install', 'location']);
    const { sessionId } = await liveSession(keyA, gps);
    assert.equal((await set(sessionId, { location: { latitude: 91, longitude: 0 } })).statusCode, 400);
    const lang = await set(sessionId, { locale: 'ar-EG' });
    assert.equal(lang.statusCode, 400);
    assert.match(lang.json().error.message, /per app/);
    await dropDevice(gps);
  });

  test("another org's session is not found", async () => {
    await clearFleet();
    const gps = await seedDevice(hostA, ['screen-stream', 'snapshot-reset', 'app-install', 'location']);
    const { sessionId } = await liveSession(keyA, gps);
    assert.equal((await set(sessionId, { location: { latitude: 1, longitude: 2 } }, keyB)).statusCode, 404);
    await dropDevice(gps);
  });
});

/** ADR-0078: a network shape set mid-session, through the same route and the same action. */
describe('a network shape set mid-session', () => {
  const set = (sessionId: string, payload: unknown) => app.inject({
    method: 'POST', url: `/v1/sessions/${sessionId}/device-settings`, headers: auth(keyA), payload: payload as object,
  });

  test('a preset reaches the worker as the numbers it stands for', async () => {
    await clearFleet();
    const shaper = await seedDevice(hostA, ['screen-stream', 'snapshot-reset', 'app-install', 'network-shaping']);
    const { sessionId } = await liveSession(keyA, shaper);
    const res = await set(sessionId, { network: '3g' });
    assert.equal(res.statusCode, 202, res.body);
    assert.match(res.json().message, /network 3G \(1\.6 Mbps down, 750 kbps up, 150 ms\).*undone when the session ends/);
    const beat = await app.inject({ method: 'POST', url: '/v1/workers/heartbeat', headers: auth(workerA) });
    const offered = (beat.json().actions as Array<Record<string, unknown>>).filter((a) => a.kind === 'settings');
    assert.deepEqual(offered[0]!.settings, {
      network: { name: '3g', downKbps: 1600, upKbps: 750, latencyMs: 150, jitterMs: 20, lossPercent: 0 },
    });
    await withSystem(async (c) => {
      await c.query('DELETE FROM app_actions WHERE device_id = $1', [shaper]);
      await c.query('DELETE FROM sessions WHERE device_id = $1', [shaper]);
      await c.query('DELETE FROM devices WHERE id = $1', [shaper]);
    });
  });

  test('a device whose host cannot shape it is refused by that name', async () => {
    await clearFleet();
    const { sessionId } = await liveSession(keyA, deviceA);
    const res = await set(sessionId, { network: 'offline' });
    assert.equal(res.statusCode, 409, res.body);
    assert.match(res.json().error.message, /cannot have its network shaped: it does not declare `network-shaping`/);
  });

  test('an unknown preset is a 400 that lists the real ones', async () => {
    await clearFleet();
    const { sessionId } = await liveSession(keyA, deviceA);
    const res = await set(sessionId, { network: '5g' });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error.message, /none, offline, 2g, 3g, 4g, lossy/);
  });
});

/** ADR-0079: a network log started mid-session, through the same route and the same action. */
describe('a network log started mid-session', () => {
  const set = (sessionId: string, payload: unknown) => app.inject({
    method: 'POST', url: `/v1/sessions/${sessionId}/device-settings`, headers: auth(keyA), payload: payload as object,
  });

  test('it reaches the worker, and the answer warns that the apps restart', async () => {
    await clearFleet();
    const recorder = await seedDevice(hostA, ['screen-stream', 'snapshot-reset', 'app-install', 'network-capture']);
    const { sessionId } = await liveSession(keyA, recorder);
    const res = await set(sessionId, { captureNetwork: true });
    assert.equal(res.statusCode, 202, res.body);
    assert.match(res.json().message, /network log \(HAR\)/);
    assert.match(res.json().message, /restarts the device's apps/);
    const beat = await app.inject({ method: 'POST', url: '/v1/workers/heartbeat', headers: auth(workerA) });
    const offered = (beat.json().actions as Array<Record<string, unknown>>).filter((a) => a.kind === 'settings');
    assert.deepEqual(offered[0]!.settings, { captureNetwork: true });
    await withSystem(async (c) => {
      await c.query('DELETE FROM app_actions WHERE device_id = $1', [recorder]);
      await c.query('DELETE FROM sessions WHERE device_id = $1', [recorder]);
      await c.query('DELETE FROM devices WHERE id = $1', [recorder]);
    });
  });

  test('a device that cannot record is refused by that name; false is not a way to stop one', async () => {
    await clearFleet();
    const { sessionId } = await liveSession(keyA, deviceA);
    const res = await set(sessionId, { captureNetwork: true });
    assert.equal(res.statusCode, 409, res.body);
    assert.match(res.json().error.message, /cannot record its network: it does not declare `network-capture`/);
    const off = await set(sessionId, { captureNetwork: false });
    assert.equal(off.statusCode, 400);
    assert.match(off.json().error.message, /captureNetwork/);
  });
});

/**
 * AN APP HAS A NAME, NOT A PACKAGE ID.
 *
 * `android:label` in a normally-built app is `@string/app_name` — a TYPE_REFERENCE into
 * `resources.arsc`, not a literal. The parser used to answer null for a reference and say why:
 * rendering `@0x7f130023` would put a number nobody can use into the library.
 *
 * That reasoning was right and the CONSEQUENCE was not: essentially every real app displayed as
 * `com.example.thing`. Found by exploratory testing on 2026-08-31 — a real 272 MB customer build
 * uploaded as `com.alaanpay.spender.staging` when the APK plainly contains "Alaan staging".
 *
 * These use a REAL resource table from `buildArsc`, walked exactly as the production parser walks
 * Play Store output. A stub shaped to what the parser happens to read would pass while the real
 * reader found nothing.
 */
describe('an app is named from its resource table', () => {
  let dir: string;
  before(async () => { dir = await mkdtemp(join(tmpdir(), 'apk-label-')); });
  after(async () => { await rm(dir, { recursive: true, force: true }); });

  const write = async (name: string, buf: Buffer) => {
    const path = join(dir, name);
    await writeFile(path, buf);
    return path;
  };

  test('a referenced label resolves to the string it names', async () => {
    const path = await write('ref.apk', buildApk({
      labelAsReference: 0x7f130023,
      labelResourceValue: 'Alaan staging',
    }));
    assert.equal((await readApkMetadata(path)).label, 'Alaan staging');
  });

  test('a literal label is still read, and needs no resource table', async () => {
    const path = await write('literal.apk', buildApk({ label: 'Written In The Manifest' }));
    assert.equal((await readApkMetadata(path)).label, 'Written In The Manifest');
  });

  test('a reference with no resource table is null, not an error', async () => {
    // The upload must survive. A name is a nicety; a build the tester cannot install is not.
    const path = await write('noarsc.apk', buildApk({ labelAsReference: 0x7f130023, omitArsc: true }));
    const meta = await readApkMetadata(path);
    assert.equal(meta.label, null);
    assert.equal(meta.packageName, 'com.example.mfarm', 'the rest of the metadata still parses');
  });

  test('a corrupt resource table costs the name and nothing else', async () => {
    const path = await write('corrupt.apk', buildZip([
      { name: 'AndroidManifest.xml', content: buildManifest({ labelAsReference: 0x7f130023 }), localExtra: 3 },
      { name: 'resources.arsc', content: Buffer.from('not a resource table at all') },
    ]));
    const meta = await readApkMetadata(path);
    assert.equal(meta.label, null);
    assert.equal(meta.packageName, 'com.example.mfarm');
  });

  /** Round-trips one resource table through a real APK, which is the only public way in. */
  const resolveViaApk = async (arsc: Buffer): Promise<string | null> => {
    const path = await write(`rt-${randomUUID()}.apk`, buildZip([
      { name: 'AndroidManifest.xml', content: buildManifest({ labelAsReference: 0x7f130023 }), localExtra: 3 },
      { name: 'resources.arsc', content: arsc },
    ]));
    return (await readApkMetadata(path)).label;
  };

  test('a lone translation is used — better than a package name', async () => {
    const arsc = buildArsc({ resourceId: 0x7f130023, value: 'Nom Français', locale: 'fr' });
    assert.equal(await resolveViaApk(arsc), 'Nom Français');
  });

  test('the DEFAULT configuration is what a default table resolves to', async () => {
    /**
     * The bug the default-preference exists to prevent, and it would look like a typo in somebody's
     * product name. A type appears once per configuration an app ships — `values/`, `values-fr/`,
     * `values-ar/` — so the same entry index exists many times with different strings. Taking the
     * first match hands back whichever locale was laid out first, which on a heavily localised app
     * is effectively random.
     *
     * The real proof of the preference is the 272 MB Alaan build, which ships ~40 locales and
     * resolves to its English name. This asserts the default path in isolation.
     */
    const arsc = buildArsc({ resourceId: 0x7f130023, value: 'The Real Name' });
    assert.equal(await resolveViaApk(arsc), 'The Real Name');
  });
});

/** ADR-0080: a native test run is an action, and the tests it reports become the session's results. */
describe('native tests on a session', () => {
  const run = (sessionId: string, payload: unknown, key = keyA) => app.inject({
    method: 'POST', url: `/v1/sessions/${sessionId}/native-tests`, headers: auth(key), payload: payload as object,
  });

  test('Espresso: queued with its shard, offered with the test APK, and every test becomes a result', async () => {
    await clearFleet();
    const runner = await seedDevice(hostA, ['screen-stream', 'snapshot-reset', 'app-install', 'instrumentation']);
    const { sessionId } = await liveSession(keyA, runner);
    const testAppId = (await uploadApk(keyA, buildApk({ packageName: 'com.acme.shop.test' }))).json().app.id;
    const res = await run(sessionId, { framework: 'espresso', testAppId, numShards: 2, shardIndex: 1, classes: ['com.acme.LoginTest'] });
    assert.equal(res.statusCode, 202, res.body);
    assert.match(res.json().message, /Espresso shard 2 of 2/);
    const actionId = res.json().action.id as string;

    const beat = await app.inject({ method: 'POST', url: '/v1/workers/heartbeat', headers: auth(workerA) });
    const offered = (beat.json().actions as Array<Record<string, unknown>>).find((a) => a.actionId === actionId)!;
    assert.equal(offered.kind, 'instrument');
    assert.equal(offered.packageName, 'com.acme.shop.test');
    assert.deepEqual(offered.params, { framework: 'espresso', timeoutSeconds: 1800, numShards: 2, shardIndex: 1, classes: ['com.acme.LoginTest'] });
    // The worker may read the test APK for this action, as it may for an install.
    const blob = await app.inject({ method: 'GET', url: `/v1/apps/${testAppId}/blob?actionId=${actionId}`, headers: auth(workerA) });
    assert.equal(blob.statusCode, 200);

    const done = await app.inject({
      method: 'POST', url: '/v1/workers/events', headers: auth(workerA),
      payload: { actions: [{ actionId, ok: true, tests: [
        { name: 'com.acme.LoginTest#signsIn', status: 'passed', durationMs: 900 },
        { name: 'com.acme.LoginTest#rejectsBadPin', status: 'failed', failure: 'expected:<Wrong PIN>' },
        { name: '', status: 'passed' },
        { name: 'com.acme.LoginTest#odd', status: 'exploded' },
      ] }] },
    });
    assert.deepEqual(done.json().actions, [{ actionId, accepted: true }]);
    const action = (await app.inject({ method: 'GET', url: `/v1/app-actions/${actionId}`, headers: auth(keyA) })).json().action;
    assert.equal(action.state, 'DONE');
    assert.deepEqual(action.result, { passed: 1, failed: 1, skipped: 0 }, 'malformed entries are dropped, not counted');
    const results = (await app.inject({ method: 'GET', url: `/v1/sessions/${sessionId}/results`, headers: auth(keyA) })).json().results;
    assert.deepEqual(results.map((r: { name: string; status: string }) => [r.name, r.status]), [
      ['com.acme.LoginTest#signsIn', 'passed'], ['com.acme.LoginTest#rejectsBadPin', 'failed'],
    ]);
    assert.match(results[1].failure, /Wrong PIN/);

    // A re-sent outcome writes nothing twice.
    await app.inject({ method: 'POST', url: '/v1/workers/events', headers: auth(workerA),
      payload: { actions: [{ actionId, ok: true, tests: [{ name: 'com.acme.LoginTest#signsIn', status: 'passed' }] }] } });
    assert.equal((await app.inject({ method: 'GET', url: `/v1/sessions/${sessionId}/results`, headers: auth(keyA) })).json().results.length, 2);
    await withSystem(async (c) => {
      await c.query('DELETE FROM app_actions WHERE device_id = $1', [runner]);
      await c.query('DELETE FROM sessions WHERE device_id = $1', [runner]);
      await c.query('DELETE FROM devices WHERE id = $1', [runner]);
    });
  });

  test('refused by name: no capability, no Maestro on the host, a bad request, another org\'s test APK', async () => {
    await clearFleet();
    const { sessionId } = await liveSession(keyA, deviceA);
    const mine = (await uploadApk(keyA, buildApk({ packageName: 'com.acme.mine.test' }))).json().app.id;
    const no = await run(sessionId, { framework: 'espresso', testAppId: mine });
    assert.equal(no.statusCode, 409);
    assert.match(no.json().error.message, /does not declare `instrumentation`/);
    const flow = await run(sessionId, { framework: 'maestro', flow: 'appId: com.acme\n---\n- launchApp\n' });
    assert.equal(flow.statusCode, 409);
    assert.match(flow.json().error.message, /Maestro CLI is not installed there/);
    const bad = await run(sessionId, { framework: 'espresso', testAppId: mine, classes: ['x;rm'] });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().error.message, /classes must be a list of class names/);

    await withSystem((c) => c.query(`UPDATE devices SET capabilities = capabilities || '["instrumentation"]'::jsonb WHERE id = $1`, [deviceA]));
    try {
      const theirs = (await uploadApk(keyB, buildApk({ packageName: 'com.other.test' }))).json().app.id;
      const res = await run(sessionId, { framework: 'espresso', testAppId: theirs });
      assert.equal(res.statusCode, 404);
    } finally {
      await withSystem((c) => c.query(`UPDATE devices SET capabilities = capabilities - 'instrumentation' WHERE id = $1`, [deviceA]));
    }
  });
});
