// snapshot-schedule.sh, against a fake gcloud (#393). The real API is the owner's to touch; this
// proves the script reads before it writes, creates the schedule once, attaches it once, keeps it
// in another region by default, and that --check changes nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'snapshot-schedule.sh');

function setup({ policyExists = false, attached = '', refuseCreate = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'snap-'));
  test.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const log = join(root, 'argv.log');
  const state = join(root, 'state');
  mkdirSync(state);
  if (policyExists) writeFileSync(join(state, 'policy'), '');
  writeFileSync(join(state, 'attached'), attached);
  writeFileSync(join(bin, 'gcloud'), `#!/bin/sh
echo "$@" >> ${log}
case "$1 $2 $3" in
  "compute instances describe") echo "mfarm-cp" ;;
  "compute resource-policies describe") [ -f ${state}/policy ] || exit 1; printf '14\\tasia\\n' ;;
  "compute resource-policies create") ${refuseCreate ? 'exit 1' : `touch ${state}/policy`} ;;
  "compute disks describe") cat ${state}/attached ;;
  "compute disks add-resource-policies") echo "https://www.googleapis.com/compute/v1/projects/p/regions/asia-south1/resourcePolicies/mfarm-cp-daily" > ${state}/attached ;;
  *) exit 1 ;;
esac
`);
  chmodSync(join(bin, 'gcloud'), 0o755);
  const run = (args = [], env = {}) => {
    try {
      return { code: 0, out: execFileSync('bash', [SCRIPT, ...args], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
    } catch (e) { return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }; }
  };
  return { run, calls: () => (existsSync(log) ? readFileSync(log, 'utf8') : '') };
}

test('a fresh project gets a daily schedule, kept 14 days in another region, attached to the boot disk', () => {
  const s = setup();
  const r = s.run();
  assert.equal(r.code, 0, r.out);
  const create = s.calls().split('\n').find((l) => l.startsWith('compute resource-policies create'));
  assert.ok(create, 'the schedule was created');
  assert.match(create, /snapshot-schedule mfarm-cp-daily /);
  assert.match(create, /--daily-schedule/);
  assert.match(create, /--max-retention-days=14/);
  assert.match(create, /--storage-location=asia(\s|$)/, 'multi-region asia: outside asia-south1');
  assert.match(create, /--on-source-disk-delete=keep-auto-snapshots/, 'deleting the disk must not delete its snapshots');
  assert.match(s.calls(), /compute disks add-resource-policies mfarm-cp --zone=asia-south1-c --resource-policies=mfarm-cp-daily/);
});

test('a second run changes nothing', () => {
  const s = setup({ policyExists: true, attached: 'https://x/regions/asia-south1/resourcePolicies/mfarm-cp-daily' });
  const r = s.run();
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(s.calls(), /resource-policies create|add-resource-policies/);
  assert.match(r.out, /already carries mfarm-cp-daily/);
});

test('a policy whose name only starts the same is not mistaken for this one', () => {
  const s = setup({ policyExists: true, attached: 'https://x/regions/asia-south1/resourcePolicies/mfarm-cp-daily-old' });
  const r = s.run();
  assert.equal(r.code, 0, r.out);
  assert.match(s.calls(), /add-resource-policies/);
});

test('--check writes nothing and fails while the schedule is missing', () => {
  const s = setup();
  const r = s.run(['--check']);
  assert.notEqual(r.code, 0);
  assert.doesNotMatch(s.calls(), /resource-policies create|add-resource-policies/);
  const ok = setup({ policyExists: true, attached: 'https://x/resourcePolicies/mfarm-cp-daily' }).run(['--check']);
  assert.equal(ok.code, 0, ok.out);
});

test('a refused create stops before anything is attached', () => {
  const s = setup({ refuseCreate: true });
  const r = s.run();
  assert.notEqual(r.code, 0);
  assert.match(r.out, /could not create/);
  assert.doesNotMatch(s.calls(), /add-resource-policies/);
});

test('PROJECT reaches every call', () => {
  const s = setup();
  s.run([], { PROJECT: 'mfarm-cloud' });
  for (const c of s.calls().trim().split('\n')) assert.match(c, /--project=mfarm-cloud/, c);
});
