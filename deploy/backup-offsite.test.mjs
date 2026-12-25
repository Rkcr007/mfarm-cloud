// backup-offsite.sh, against a fake bucket.
//
// The script itself is twenty lines of logic wrapped around one external tool, and every one of its
// failure modes is a case where it must NOT write the receipt — because the receipt is what the
// alert reads, and a receipt written on a bad day is worse than no off-box backup at all. It would
// report the farm as recoverable while the bucket holds a truncated archive.
//
// `gcloud` is stubbed with a shell script on PATH that models a bucket as a directory. That is
// enough to exercise every branch: upload, existence, reported size. What it cannot cover is IAM
// and the real API, which is what `DRILL_BUCKET=... deploy/restore-drill.sh` is for.
//
//   node --test deploy/backup-offsite.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, chmodSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'backup-offsite.sh');

/**
 * A fake `gcloud storage` whose bucket is a directory.
 *
 * `truncateTo` makes `ls -l` report a size that disagrees with the object on disk, which is the
 * only way to simulate the failure the size check exists for — a transfer that left a plausible
 * name behind. Every invocation is logged so a test can assert what was NOT called.
 */
function fakeGcloud(root, { truncateTo = null, failUpload = false, hideFromLsTimes = 0, failRsync = false, failBucket = null } = {}) {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  // gs://<name>/<path> lives at buckets/<name>/<path>. `bucket` is gs://b, the one most tests use.
  const buckets = join(root, 'buckets');
  const bucket = join(buckets, 'b');
  mkdirSync(bucket, { recursive: true });
  const log = join(root, 'gcloud.log');

  writeFileSync(join(bin, 'gcloud'), `#!/bin/sh
echo "$@" >> ${log}
[ "$1" = storage ] || exit 1
shift
local_of() { echo "${buckets}/\${1#gs://}"; }
case "$1" in
  cp)
    shift
    ${failUpload ? 'echo "Copying file:///x to gs://y"; echo "AccessDeniedException: 403" >&2; exit 1' : ''}
    # everything but the last argument is a source
    LAST=""
    for a in "$@"; do LAST="$a"; done
    ${failBucket ? `case "$LAST" in ${failBucket}*) echo "AccessDeniedException: 403" >&2; exit 1 ;; esac` : ''}
    DIR="$(local_of "$LAST")"
    mkdir -p "$DIR"
    for a in "$@"; do
      [ "$a" = "$LAST" ] && continue
      [ "$a" = "-n" ] && continue
      DEST="$DIR/$(basename "$a")"
      if [ ! -f "$DEST" ]; then cp "$a" "$DEST"; echo "Copying $a"; fi
    done
    ;;
  rsync)
    shift
    [ "$1" = "--recursive" ] && shift
    ${failRsync ? 'echo "AccessDeniedException: 403" >&2; exit 1' : ''}
    DEST="$(local_of "$2")"
    mkdir -p "$DEST"
    # No clobber, no delete: what the real command does without --delete-unmatched-destination-objects
    # for files that have not changed.
    (cd "$1" && find . -type f | while read -r f; do
       [ -f "$DEST/$f" ] || { mkdir -p "$(dirname "$DEST/$f")"; cp "$f" "$DEST/$f"; }
     done)
    ;;
  ls)
    shift
    [ "$1" = "-l" ] && shift
    OBJ="$(local_of "$1")"
    HIDE=${hideFromLsTimes}
    N=$(cat ${root}/ls.count 2>/dev/null || echo 0)
    N=$((N + 1)); echo $N > ${root}/ls.count
    [ "$N" -le "$HIDE" ] && exit 1
    [ -f "$OBJ" ] || exit 1
    ${truncateTo === null ? 'echo "$(wc -c < "$OBJ" | tr -d " ") 2026-01-01T00:00:00Z $1"'
                          : `echo "${truncateTo} 2026-01-01T00:00:00Z $1"`}
    ;;
  *) exit 1 ;;
esac
`);
  chmodSync(join(bin, 'gcloud'), 0o755);
  return { bin, bucket, buckets, calls: () => (existsSync(log) ? readFileSync(log, 'utf8') : '') };
}

/**
 * A backup directory holding `pairs` complete backups, newest last.
 *
 * MTIMES ARE SET EXPLICITLY, one minute apart, and that is not decoration. The script picks the
 * newest with `ls -1t`, which orders by mtime and breaks ties in a way that is not specified — so
 * files written in the same filesystem timestamp tick can come back in any order. Writing them in
 * a loop is fast enough to land in one tick on a fast disk: this test passed locally and failed on
 * CI, naming the OLDEST backup. The fixture was wrong, not the script, and a fixture that depends
 * on how long a write takes will lie again.
 */
function seedBackups(root, pairs, { orphanDump = false } = {}) {
  const dir = join(root, 'backups');
  mkdirSync(dir, { recursive: true });
  const names = [];
  const base = Date.now() - 86_400_000;
  const age = (i) => new Date(base + i * 60_000);
  for (let i = 0; i < pairs; i++) {
    const stamp = `2026010${i + 1}T000000Z`;
    const dump = join(dir, `mfarm-${stamp}.dump`);
    const globals = join(dir, `mfarm-${stamp}.globals.sql`);
    writeFileSync(dump, `dump-${i}`.repeat(100));
    writeFileSync(globals, 'CREATE ROLE mfarm_app;');
    utimesSync(dump, age(i), age(i));
    utimesSync(globals, age(i), age(i));
    names.push(`mfarm-${stamp}.dump`);
  }
  if (orphanDump) {
    // Newest by mtime, but with no companion roles file. Restoring it into a fresh cluster would
    // die on the first GRANT, so it is not a backup and must not be what the receipt names.
    const orphan = join(dir, 'mfarm-29991231T000000Z.dump');
    writeFileSync(orphan, 'orphan');
    utimesSync(orphan, age(pairs + 10), age(pairs + 10));
    names.push('mfarm-29991231T000000Z.dump');
  }
  return { dir, names };
}

function run(env, { bin } = {}) {
  try {
    const out = execFileSync('sh', [SCRIPT], {
      env: { ...process.env, OFFSITE_RETRY_SECONDS: '0', PATH: bin ? `${bin}:${process.env.PATH}` : process.env.PATH, ...env },
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

const workspace = () => {
  const root = mkdtempSync(join(tmpdir(), 'offsite-'));
  test.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

test('a confirmed upload writes a receipt naming the newest backup', () => {
  const root = workspace();
  const { dir, names } = seedBackups(root, 3);
  const g = fakeGcloud(root);

  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b' }, g);
  assert.equal(r.code, 0, r.out);

  const receipt = JSON.parse(readFileSync(join(dir, '.offsite-receipt'), 'utf8'));
  assert.equal(receipt.newest, names.at(-1));
  assert.equal(receipt.bucket, 'gs://b');
  assert.ok(receipt.bytes > 0);
});

test('every backup goes up, not only the newest', () => {
  // The newest is what the receipt CONFIRMS, but a bucket holding only the last six hours is not a
  // backup story. `cp -n` makes the older ones free after the first run.
  const root = workspace();
  const { dir } = seedBackups(root, 3);
  const g = fakeGcloud(root);
  run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b' }, g);
  for (let i = 1; i <= 3; i++) {
    assert.ok(existsSync(join(g.bucket, `mfarm-2026010${i}T000000Z.dump`)), `pair ${i} is in the bucket`);
    assert.ok(existsSync(join(g.bucket, `mfarm-2026010${i}T000000Z.globals.sql`)), `roles ${i} are in the bucket`);
  }
});

test('a truncated remote copy is refused, and leaves no receipt', () => {
  const root = workspace();
  const { dir } = seedBackups(root, 1);
  const g = fakeGcloud(root, { truncateTo: 12 });

  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b' }, g);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /truncated/);
  assert.ok(!existsSync(join(dir, '.offsite-receipt')),
    'a receipt here would report the farm recoverable from an archive that is not');
});

test('a failed upload is refused, and leaves no receipt', () => {
  // THE FAKE PRINTS "Copying" AND THEN FAILS, which is what real gcloud does: that word means a
  // transfer STARTED. The first version of this script grepped stdout for it and so counted every
  // failure as a success — on the first real run it reported "uploaded 3 new backup(s)" against a
  // bucket that was empty. The exit code is the only signal that means anything.
  const root = workspace();
  const { dir } = seedBackups(root, 1);
  const g = fakeGcloud(root, { failUpload: true });

  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b' }, g);
  assert.notEqual(r.code, 0);
  assert.doesNotMatch(r.out, /uploaded 1 backup/,
    'a transfer that printed "Copying" and then died is not an upload');
  assert.ok(!existsSync(join(dir, '.offsite-receipt')));
});

test('an object that is not listable yet is retried, not declared missing', () => {
  // Object listing is not immediately consistent after a write. The first real run uploaded
  // correctly, checked in the same second, saw nothing, and refused — a false alarm. The fake
  // withholds the object from `ls` for the first two calls to reproduce it.
  const root = workspace();
  const { dir, names } = seedBackups(root, 1);
  const g = fakeGcloud(root, { hideFromLsTimes: 2 });

  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b' }, g);
  assert.equal(r.code, 0, r.out);
  const receipt = JSON.parse(readFileSync(join(dir, '.offsite-receipt'), 'utf8'));
  assert.equal(receipt.newest, names.at(-1));
});

test('an object that never appears still fails', () => {
  // The retry must not turn a real absence into a pass — it only buys time.
  const root = workspace();
  const { dir } = seedBackups(root, 1);
  const g = fakeGcloud(root, { hideFromLsTimes: 99 });

  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b' }, g);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /not listable/);
  assert.ok(!existsSync(join(dir, '.offsite-receipt')));
});

test('a stale receipt is not refreshed when the newest backup fails to land', () => {
  // The alert reads mtime, so refreshing the receipt on a run that could not confirm the newest
  // dump would convert a real outage into a permanently green dashboard.
  const root = workspace();
  const { dir } = seedBackups(root, 1);
  const ok = fakeGcloud(root);
  run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b' }, ok);
  const first = readFileSync(join(dir, '.offsite-receipt'), 'utf8');

  // A newer backup appears and the bucket starts refusing writes. Explicit mtimes for the same
  // reason as in seedBackups: `ls -1t` must see this as unambiguously the newest.
  const newer = new Date();
  for (const [f, body] of [['mfarm-20260202T000000Z.dump', 'newer'.repeat(100)],
                           ['mfarm-20260202T000000Z.globals.sql', 'CREATE ROLE mfarm_app;']]) {
    writeFileSync(join(dir, f), body);
    utimesSync(join(dir, f), newer, newer);
  }
  const broken = fakeGcloud(root, { failUpload: true });

  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b' }, broken);
  assert.notEqual(r.code, 0);
  assert.equal(readFileSync(join(dir, '.offsite-receipt'), 'utf8'), first,
    'the receipt must still name the OLD backup, so its mtime goes stale and pages');
});

test('a dump with no roles file is not treated as the newest backup', () => {
  const root = workspace();
  const { dir } = seedBackups(root, 1, { orphanDump: true });
  const g = fakeGcloud(root);

  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b' }, g);
  assert.equal(r.code, 0, r.out);
  const receipt = JSON.parse(readFileSync(join(dir, '.offsite-receipt'), 'utf8'));
  assert.equal(receipt.newest, 'mfarm-20260101T000000Z.dump',
    'a dump without its roles dies on the first GRANT; the pair is the unit, not the file');
});

test('nothing is ever deleted from the bucket', () => {
  // Local retention prunes at 28. Mirroring that upward would give the bucket the same seven-day
  // horizon and undo the reason it exists.
  const root = workspace();
  const { dir } = seedBackups(root, 2);
  const g = fakeGcloud(root);
  run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b' }, g);
  assert.doesNotMatch(g.calls(), /\brm\b/, 'backup-offsite.sh must never delete remotely');
});

test('an unset bucket fails loudly rather than doing nothing', () => {
  const root = workspace();
  const { dir } = seedBackups(root, 1);
  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: '' });
  assert.notEqual(r.code, 0);
  assert.match(r.out, /BACKUP_BUCKET is unset/);
});

test("'none' is an explicit opt-out: exits clean, and still writes no receipt", () => {
  const root = workspace();
  const { dir } = seedBackups(root, 1);
  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'none' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /explicit choice/);
  assert.ok(!existsSync(join(dir, '.offsite-receipt')),
    'opting out must not fabricate evidence of a copy — the alert should fire and be silenced deliberately');
});

test('a bucket that is not gs:// is refused before anything is uploaded', () => {
  const root = workspace();
  const { dir } = seedBackups(root, 1);
  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: 's3://b' });
  assert.notEqual(r.code, 0);
  assert.match(r.out, /must start with gs:\/\//);
});

test('an empty backup directory fails rather than reporting success', () => {
  const root = workspace();
  const dir = join(root, 'empty');
  mkdirSync(dir, { recursive: true });
  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b' }, fakeGcloud(root));
  assert.notEqual(r.code, 0);
  assert.match(r.out, /no complete backup pair/);
});

// ------------------------------------------------------------------ #393: more than one target

test('every target gets every backup, and the receipt names them all', () => {
  // The second bucket is the one in another project or account: the first farm's only copy died
  // with its project (#320), so a copy that shares the project shares its fate.
  const root = workspace();
  const { dir, names } = seedBackups(root, 2);
  const g = fakeGcloud(root);
  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b gs://elsewhere' }, g);
  assert.equal(r.code, 0, r.out);
  for (const b of ['b', 'elsewhere']) {
    for (const n of names) assert.ok(existsSync(join(g.buckets, b, n)), `${n} is in gs://${b}`);
  }
  assert.equal(JSON.parse(readFileSync(join(dir, '.offsite-receipt'), 'utf8')).bucket, 'gs://b gs://elsewhere');
});

test('one target refusing writes is no receipt, even when the other took everything', () => {
  const root = workspace();
  const { dir } = seedBackups(root, 1);
  const g = fakeGcloud(root, { failBucket: 'gs://elsewhere' });
  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b gs://elsewhere' }, g);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /to gs:\/\/elsewhere/);
  assert.ok(!existsSync(join(dir, '.offsite-receipt')), 'half the targets is not off the machine in the sense the alert means');
});

test('every target must be gs://', () => {
  const root = workspace();
  const { dir } = seedBackups(root, 1);
  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b /mnt/elsewhere' }, fakeGcloud(root));
  assert.notEqual(r.code, 0);
  assert.match(r.out, /must start with gs:\/\/ \(got: \/mnt\/elsewhere\)/);
});

// ------------------------------------------------------------------ #393: the files

/** An app store and an artifact store, content-addressed like the real ones: `<aa>/<sha256>`. */
function seedFiles(root) {
  const mk = (name, bodies) => {
    const d = join(root, name);
    bodies.forEach((body, i) => {
      const sha = `${String(i).padStart(2, '0')}${'e'.repeat(62)}`;
      mkdirSync(join(d, sha.slice(0, 2)), { recursive: true });
      writeFileSync(join(d, sha.slice(0, 2), sha), body);
      const t = new Date(Date.now() - 3_600_000 + i * 60_000);
      utimesSync(join(d, sha.slice(0, 2), sha), t, t);
    });
    return d;
  };
  return { apps: mk('apps', ['apk-1'.repeat(50), 'apk-2'.repeat(80)]), evidence: mk('evidence', ['logcat'.repeat(10)]) };
}

test('the files are copied to every target, and get their own receipt', () => {
  const root = workspace();
  const { dir } = seedBackups(root, 1);
  const { apps, evidence } = seedFiles(root);
  const g = fakeGcloud(root);
  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b gs://elsewhere', BACKUP_FILES: `appstore=${apps} artifacts=${evidence}` }, g);
  assert.equal(r.code, 0, r.out);
  for (const b of ['b', 'elsewhere']) {
    assert.ok(existsSync(join(g.buckets, b, 'files', 'appstore', '01', `01${'e'.repeat(62)}`)), `the newest upload is in gs://${b}`);
    assert.ok(existsSync(join(g.buckets, b, 'files', 'artifacts', '00', `00${'e'.repeat(62)}`)), `the evidence is in gs://${b}`);
  }
  const receipt = JSON.parse(readFileSync(join(dir, '.files-receipt'), 'utf8'));
  assert.deepEqual(receipt.files, ['appstore', 'artifacts']);
  assert.ok(existsSync(join(dir, '.offsite-receipt')));
  assert.doesNotMatch(g.calls(), /\brm\b|delete-unmatched/, 'the file copy never deletes remotely');
});

test('a failed file copy leaves the database receipt alone, writes no files receipt, and fails the run', () => {
  // Separate evidence, on purpose: a broken file copy must not make a healthy database backup look
  // stale, and the database's receipt must not vouch for the files.
  const root = workspace();
  const { dir } = seedBackups(root, 1);
  const { apps } = seedFiles(root);
  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b', BACKUP_FILES: `appstore=${apps}` }, fakeGcloud(root, { failRsync: true }));
  assert.notEqual(r.code, 0);
  assert.match(r.out, /copying appstore .* failed/);
  assert.ok(existsSync(join(dir, '.offsite-receipt')), 'the dump did land; its receipt says so');
  assert.ok(!existsSync(join(dir, '.files-receipt')));
});

test('a truncated file copy is refused', () => {
  const root = workspace();
  const { dir } = seedBackups(root, 1);
  const { apps } = seedFiles(root);
  // The fake reports one wrong size for everything, so the dump check fails first; the files never
  // get a receipt either way.
  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b', BACKUP_FILES: `appstore=${apps}` }, fakeGcloud(root, { truncateTo: 3 }));
  assert.notEqual(r.code, 0);
  assert.match(r.out, /truncated/);
  assert.ok(!existsSync(join(dir, '.files-receipt')));
});

test('a files directory that is not mounted is an error, not an empty copy', () => {
  const root = workspace();
  const { dir } = seedBackups(root, 1);
  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b', BACKUP_FILES: `appstore=${join(root, 'missing')}` }, fakeGcloud(root));
  assert.notEqual(r.code, 0);
  assert.match(r.out, /not a readable directory/);
  assert.ok(!existsSync(join(dir, '.files-receipt')));
});

test('an entry that is not name=/path is refused', () => {
  const root = workspace();
  const { dir } = seedBackups(root, 1);
  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b', BACKUP_FILES: '/var/lib/mfarm/apps' }, fakeGcloud(root));
  assert.notEqual(r.code, 0);
  assert.match(r.out, /is not name=\/path/);
});

test("BACKUP_FILES=none says so and writes no files receipt", () => {
  const root = workspace();
  const { dir } = seedBackups(root, 1);
  const r = run({ BACKUP_DIR: dir, BACKUP_BUCKET: 'gs://b', BACKUP_FILES: 'none' }, fakeGcloud(root));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /explicit choice/);
  assert.ok(!existsSync(join(dir, '.files-receipt')));
});
