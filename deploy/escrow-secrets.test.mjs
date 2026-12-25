// escrow-secrets.sh, against a fake Secret Manager (#393).
//
// What matters: every non-empty secret ends up escrowed and reads back; a re-run adds nothing; a
// changed file adds one version; `--check` changes nothing and fails on any difference; and NO VALUE
// is ever printed or put on a command line. The fake logs every argv, so the last one is checked
// against the values themselves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'escrow-secrets.sh');

/** `gcloud secrets ...` over a directory: <store>/<id>/<n> is version n; `latest` is the highest. */
function fakeGcloud(root, { refuseCreate = false } = {}) {
  const bin = join(root, 'bin');
  const store = join(root, 'store');
  mkdirSync(bin, { recursive: true });
  mkdirSync(store, { recursive: true });
  const log = join(root, 'argv.log');
  writeFileSync(join(bin, 'gcloud'), `#!/bin/sh
echo "$@" >> ${log}
[ "$1" = secrets ] || exit 1
shift
id_of() { for a in "$@"; do case "$a" in --secret=*) echo "\${a#--secret=}"; return ;; esac; done; }
case "$1" in
  describe) [ -d "${store}/$2" ] || exit 1 ;;
  create) ${refuseCreate ? 'echo "PERMISSION_DENIED" >&2; exit 1' : ''}
          [ -d "${store}/$2" ] && exit 1; mkdir -p "${store}/$2" ;;
  versions)
    case "$2" in
      access) ID="$(id_of "$@")"; [ -d "${store}/$ID" ] || exit 1
              N="$(ls "${store}/$ID" | sort -n | tail -1)"; [ -n "$N" ] || exit 1
              cat "${store}/$ID/$N" ;;
      add) ID="$3"; [ -d "${store}/$ID" ] || exit 1
           for a in "$@"; do case "$a" in --data-file=*) SRC="\${a#--data-file=}" ;; esac; done
           N="$(ls "${store}/$ID" | sort -n | tail -1)"; N=$(( \${N:-0} + 1 ))
           cp "$SRC" "${store}/$ID/$N" ;;
      *) exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac
`);
  chmodSync(join(bin, 'gcloud'), 0o755);
  return {
    bin, store,
    argv: () => (existsSync(log) ? readFileSync(log, 'utf8') : ''),
    versions: (id) => (existsSync(join(store, id)) ? readdirSync(join(store, id)).length : 0),
    latest: (id) => { const v = readdirSync(join(store, id)).sort((a, b) => a - b).at(-1); return readFileSync(join(store, id, v), 'utf8'); },
  };
}

const SIGNING = '-----BEGIN PRIVATE KEY-----\nNOT-A-REAL-KEY-0123456789abcdef\n-----END PRIVATE KEY-----\n';
const TOKEN = 'wrt_fake_registration_token_value';

function setup(opts) {
  const root = mkdtempSync(join(tmpdir(), 'escrow-'));
  test.after(() => rmSync(root, { recursive: true, force: true }));
  const secrets = join(root, 'secrets');
  mkdirSync(secrets);
  writeFileSync(join(secrets, 'session_signing_key.pem'), SIGNING);
  writeFileSync(join(secrets, 'worker_registration_token'), TOKEN);
  writeFileSync(join(secrets, 'turn_secret'), '');   // "no relay": supported, and not escrowable
  const g = fakeGcloud(root, opts);
  const run = (args = [], env = {}) => {
    try {
      const out = execFileSync('sh', [SCRIPT, ...args], {
        env: { ...process.env, PATH: `${g.bin}:${process.env.PATH}`, SECRETS_DIR: secrets, ...env },
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { code: 0, out };
    } catch (e) { return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }; }
  };
  return { root, secrets, g, run };
}

const KEY_ID = 'mfarm-escrow-session_signing_key-pem';
const TOKEN_ID = 'mfarm-escrow-worker_registration_token';

test('every non-empty secret is escrowed and reads back as the file', () => {
  const { g, run } = setup();
  const r = run();
  assert.equal(r.code, 0, r.out);
  assert.equal(g.latest(KEY_ID), SIGNING);
  assert.equal(g.latest(TOKEN_ID), TOKEN);
  assert.equal(g.versions('mfarm-escrow-turn_secret'), 0, 'an empty file is a state, not a secret');
  assert.match(r.out, /2 secret\(s\) escrowed and read back/);
});

test('no value ever reaches stdout or a command line', () => {
  const { g, run } = setup();
  const out = run().out + run(['--check']).out;
  for (const v of [SIGNING.trim(), 'NOT-A-REAL-KEY', TOKEN]) {
    assert.ok(!out.includes(v), `the output names a secret value (${v.slice(0, 12)}…)`);
    assert.ok(!g.argv().includes(v), `a gcloud argv carried a secret value (${v.slice(0, 12)}…)`);
  }
  assert.match(g.argv(), /--data-file=/, 'values go by file');
});

test('a re-run adds nothing; a changed file adds exactly one version', () => {
  const { g, run, secrets } = setup();
  run();
  run();
  assert.equal(g.versions(KEY_ID), 1, 'an unchanged key must not grow the version history');
  writeFileSync(join(secrets, 'session_signing_key.pem'), `${SIGNING}rotated\n`);
  const r = run();
  assert.equal(r.code, 0, r.out);
  assert.equal(g.versions(KEY_ID), 2);
  assert.equal(g.versions(TOKEN_ID), 1);
  assert.match(r.out, /session_signing_key\.pem: escrowed/);
  assert.match(r.out, /worker_registration_token: current/);
});

test('--check changes nothing, and fails until the escrow matches the disk', () => {
  const { g, run, secrets } = setup();
  let r = run(['--check']);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /NOT ESCROWED/);
  assert.equal(g.versions(KEY_ID), 0, '--check must not write');
  run();
  r = run(['--check']);
  assert.equal(r.code, 0, r.out);
  writeFileSync(join(secrets, 'worker_registration_token'), 'rotated-locally');
  r = run(['--check']);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /worker_registration_token: DIFFERS/);
});

test('a refused create fails loudly and names the permission', () => {
  const { run } = setup({ refuseCreate: true });
  const r = run();
  assert.notEqual(r.code, 0);
  assert.match(r.out, /secretmanager\.admin/);
});

test('ESCROW_PROJECT reaches every gcloud call', () => {
  const { g, run } = setup();
  run([], { ESCROW_PROJECT: 'mfarm-escrow-elsewhere' });
  const calls = g.argv().trim().split('\n');
  assert.ok(calls.length > 0);
  for (const c of calls) assert.match(c, /--project=mfarm-escrow-elsewhere/, `a call without the project: ${c}`);
});

test('--restore brings every escrowed secret back into a 0600 directory, byte for byte', async () => {
  const { run, root } = setup();
  run();
  const into = join(root, 'restored');
  const r = run(['--restore', into]);
  assert.equal(r.code, 0, r.out);
  assert.equal(readFileSync(join(into, 'session_signing_key.pem'), 'utf8'), SIGNING);
  assert.equal(readFileSync(join(into, 'worker_registration_token'), 'utf8'), TOKEN);
  const { statSync } = await import('node:fs');
  assert.equal(statSync(join(into, 'session_signing_key.pem')).mode & 0o077, 0, 'nobody else may read a restored key');
  assert.ok(!r.out.includes('NOT-A-REAL-KEY'));
});

test('--restore without the signing key in escrow fails: the vault cannot open without it', () => {
  const { run, root } = setup();
  const r = run(['--restore', join(root, 'restored')]);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /signing key did not come back/);
});
