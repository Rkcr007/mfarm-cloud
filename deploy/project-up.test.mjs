// deploy/project-up.sh against a fake gcloud that remembers what it was asked to create.
//
// WHY THIS EXISTS. The script builds a project's whole cloud side, and the parts that matter most are
// the ones that fail silently: a device host given the broad `cloud-platform` scope or the Compute
// default account works perfectly and can read the backups (ADR-0049); a power role bound at the
// project lets the control plane stop itself; a second run that re-creates things either errors
// halfway or, worse, "updates" a DNS record to the same value and hides a real drift. None of that
// shows up until the day it matters, and the real cloud is too slow and too expensive to test it in.
//
// The fake keeps state in a JSON file, so `describe` answers truthfully after a `create` — which is
// what lets the idempotency test mean anything.
//
//   node --test deploy/project-up.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'project-up.sh');
const IP = '34.1.2.3';

const FAKE_GCLOUD = `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const root = process.env.FAKE_GCLOUD_ROOT;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(root, 'calls'), JSON.stringify(args) + '\\n');
const VERBS = ['describe', 'create', 'delete', 'update', 'list', 'enable', 'add-iam-policy-binding'];
const vi = args.findIndex((a) => VERBS.includes(a));
const group = args.slice(0, vi).join(' ');
const verb = args[vi];
const name = (args.slice(vi + 1).find((a) => !a.startsWith('-')) || '').replace(/@.*/, '');
// Both spellings, --format=value(x) and --format value(x), reach gcloud differently.
const flag = (f) => {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === f) return args[i + 1];
    if (args[i].startsWith(f + '=')) return args[i].slice(f.length + 1);
  }
};
const file = path.join(root, 'state.json');
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const key = group + '|' + name;
const save = () => fs.writeFileSync(file, JSON.stringify(state));

if (group === 'projects' && verb === 'describe') { console.log('41789725220'); process.exit(0); }
if (group === 'dns managed-zones' && verb === 'list') {
  if ((flag('--filter') || '').includes('mfarm.app.')) console.log('mfarm-app');
  process.exit(0);
}
switch (verb) {
  case 'describe': {
    const r = state[key];
    if (!r) process.exit(1);
    const fmt = flag('--format') || '';
    if (fmt.includes('sourceRanges')) console.log(r.sourceRanges || '');
    else if (fmt.includes('address')) console.log(r.address || '');
    else if (fmt.includes('rrdatas')) console.log(r.rrdatas || '');
    else if (fmt.includes('deletionProtection')) console.log(r.deletionProtection || 'False');
    else console.log('name: ' + name);
    process.exit(0);
  }
  case 'create':
    state[key] = { address: group === 'compute addresses' ? '${IP}' : undefined, rrdatas: flag('--rrdatas') };
    save(); process.exit(0);
  case 'update':
    state[key] = { ...state[key], sourceRanges: flag('--source-ranges') ?? state[key]?.sourceRanges,
                   rrdatas: flag('--rrdatas') ?? state[key]?.rrdatas,
                   deletionProtection: args.includes('--deletion-protection') ? 'True' : state[key]?.deletionProtection };
    save(); process.exit(0);
  case 'delete':
    delete state[key]; save(); process.exit(0);
  default:
    process.exit(0);
}
`;

/** A brand-new project: Google's default network with its two wide-open rules, nothing else. */
function project(extraState = {}) {
  const root = mkdtempSync(join(tmpdir(), 'project-up-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gcloud'), FAKE_GCLOUD);
  chmodSync(join(bin, 'gcloud'), 0o755);
  writeFileSync(join(root, 'state.json'), JSON.stringify({
    'compute firewall-rules|default-allow-ssh': { sourceRanges: '0.0.0.0/0' },
    'compute firewall-rules|default-allow-rdp': {},
    ...extraState,
  }));
  writeFileSync(join(root, 'calls'), '');

  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_GCLOUD_ROOT: root };
  // A developer's shell may carry the farm's overrides; the test is about the defaults.
  for (const k of Object.keys(env)) if (k.startsWith('MFARM_')) delete env[k];

  return {
    run: (...args) => execFileSync('bash', [SCRIPT, ...args], { encoding: 'utf8', env }),
    calls: () => readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const find = (calls, ...words) => calls.filter((c) => words.every((w) => c.includes(w)));
const flagOf = (call, f) => call[call.indexOf(f) + 1];

test('an empty project gets the control plane, the firewall and DNS, but no device host without --lab', () => {
  const p = project();
  try {
    p.run();
    const calls = p.calls();

    const [cp] = find(calls, 'instances', 'create', 'mfarm-cp');
    assert.ok(cp, 'the control plane was never created');
    assert.equal(flagOf(cp, '--service-account'), 'mfarm-cp@mfarm-cloud.iam.gserviceaccount.com');
    assert.equal(flagOf(cp, '--scopes'), 'cloud-platform');
    assert.equal(flagOf(cp, '--tags'), 'mfarm-web,mfarm-turn');
    assert.equal(flagOf(cp, '--address'), 'mfarm-cp-ip');
    assert.equal(flagOf(cp, '--private-network-ip'), '10.160.0.3');

    assert.equal(find(calls, 'instances', 'update', 'mfarm-cp', '--deletion-protection').length, 1,
      'the machine holding the database must not be deletable by one click (ADR-0049)');

    assert.equal(find(calls, 'instances', 'create', 'mfarm-lab').length, 0,
      'the device host bills by the hour and must only be created when asked for');

    assert.equal(find(calls, 'firewall-rules', 'delete', 'default-allow-rdp').length, 1);
    const [ssh] = find(calls, 'firewall-rules', 'update', 'default-allow-ssh');
    assert.equal(flagOf(ssh, '--source-ranges'), '35.235.240.0/20', 'SSH must be IAP-only (ADR-0049)');

    for (const host of ['farm.mfarm.app.', 'turn.mfarm.app.']) {
      const [rec] = find(calls, 'record-sets', 'create', host);
      assert.ok(rec, `${host} was never created`);
      assert.equal(flagOf(rec, '--rrdatas'), IP);
      assert.equal(flagOf(rec, '--zone'), 'mfarm-app');
    }
  } finally { p.cleanup(); }
});

test('--lab creates the device host with nested virtualisation, its own narrow account, and nothing public', () => {
  const p = project();
  try {
    p.run('--lab');
    const calls = p.calls();
    const [lab] = find(calls, 'instances', 'create', 'mfarm-lab');
    assert.ok(lab, 'the device host was never created');
    assert.ok(lab.includes('--enable-nested-virtualization'), 'Cuttlefish needs /dev/kvm');
    assert.equal(flagOf(lab, '--service-account'), 'mfarm-lab@mfarm-cloud.iam.gserviceaccount.com',
      'the Compute default account is the project Editor and can read the backups (ADR-0049)');
    assert.equal(flagOf(lab, '--scopes'), 'logging-write,monitoring-write');
    assert.ok(!lab.includes('--tags'), 'no tag: no firewall rule may open the device host');
    assert.ok(!lab.includes('--address'), 'the device host has no reserved public address');
    assert.equal(flagOf(lab, '--private-network-ip'), '10.160.0.2',
      'must be the first of MFARM_RELAY_PEERS in farm.env, or the relay refuses to forward to it');
    assert.equal(flagOf(lab, '--machine-type'), 'n2-standard-8', 'a trial caps all regions at 12 CPUs');
  } finally { p.cleanup(); }
});

test('the power role is bound to the device host only, never to the project', () => {
  const p = project();
  try {
    p.run('--lab');
    const calls = p.calls();
    const power = calls.filter((c) => c.some((a) => a.endsWith('/roles/mfarmHostPower')));
    assert.equal(power.length, 1);
    assert.deepEqual(power[0].slice(0, 4), ['compute', 'instances', 'add-iam-policy-binding', 'mfarm-lab'],
      'bound at the project, the control plane could stop itself');
  } finally { p.cleanup(); }
});

test('the backup bucket is never given objectAdmin', () => {
  const p = project();
  try {
    p.run();
    const roles = find(p.calls(), 'buckets', 'add-iam-policy-binding').map((c) => flagOf(c, '--role')).sort();
    assert.deepEqual(roles, ['roles/storage.objectCreator', 'roles/storage.objectViewer'],
      'objectAdmin can delete: a compromised control plane could destroy its own backups');
  } finally { p.cleanup(); }
});

test('a second run on a finished project creates, deletes and updates nothing', () => {
  const p = project();
  try {
    p.run('--lab');
    const first = p.calls().length;
    p.run('--lab');
    const second = p.calls().slice(first);
    const writes = second.filter((c) => c.some((a) => ['create', 'delete', 'update'].includes(a)));
    assert.deepEqual(writes, [], 'a re-run must change nothing on a finished project');
  } finally { p.cleanup(); }
});

test('a DNS record pointing somewhere else is corrected in place, not created twice', () => {
  const p = project({ 'dns record-sets|farm.mfarm.app.': { rrdatas: '9.9.9.9' } });
  try {
    p.run();
    const calls = p.calls();
    assert.equal(find(calls, 'record-sets', 'create', 'farm.mfarm.app.').length, 0);
    const [upd] = find(calls, 'record-sets', 'update', 'farm.mfarm.app.');
    assert.ok(upd, 'the stale record was left in place');
    assert.equal(flagOf(upd, '--rrdatas'), IP);
  } finally { p.cleanup(); }
});
