// outside-watch.sh, against a fake gcloud (#391). The real project is the owner's to change; this
// proves the script finds before it creates, so a second run changes nothing; that the check is the
// public /health matched on its body; that the policy points at the check and the channel it made;
// that --check writes nothing; and that the address is taken from the environment and never printed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'outside-watch.sh');
const EMAIL = 'watcher@example.test';

function setup({ have = [], refuse = '' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'watch-'));
  test.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const state = join(root, 'state');
  mkdirSync(bin);
  mkdirSync(state);
  const log = join(root, 'argv.log');
  for (const h of have) writeFileSync(join(state, h), '');
  // Each kind of object exists once its state file does; a create of it writes the file.
  writeFileSync(join(bin, 'gcloud'), `#!/bin/sh
echo "$@" >> ${log}
k="$1 $2 $3 $4"
case "$k" in
  "config get-value project"*) echo proj-1 ;;
  "beta monitoring channels list") [ -f ${state}/channel ] && echo projects/proj-1/notificationChannels/111 ;;
  "beta monitoring channels create") [ "${refuse}" = channel ] && exit 1; touch ${state}/channel; echo projects/proj-1/notificationChannels/111 ;;
  "monitoring uptime list-configs"*) [ -f ${state}/check ] && echo projects/proj-1/uptimeCheckConfigs/mfarm-public-health-abc ;;
  "monitoring uptime create"*) [ "${refuse}" = check ] && exit 1; touch ${state}/check; echo projects/proj-1/uptimeCheckConfigs/mfarm-public-health-abc ;;
  "monitoring policies list"*) [ -f ${state}/policy ] && echo projects/proj-1/alertPolicies/222 ;;
  "monitoring policies create"*)
    for a in "$@"; do case "$a" in --policy-from-file=*) cp "\${a#--policy-from-file=}" ${state}/policy.json ;; esac; done
    touch ${state}/policy ;;
  *) exit 1 ;;
esac
exit 0
`);
  chmodSync(join(bin, 'gcloud'), 0o755);
  const run = (args = [], env = {}) => {
    const base = { ...process.env, PATH: `${bin}:${process.env.PATH}`, ALERT_EMAIL: EMAIL };
    delete base.PROJECT;
    delete base.WATCH_HOST;
    try {
      return { code: 0, out: execFileSync('bash', [SCRIPT, ...args], { env: { ...base, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
    } catch (e) { return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }; }
  };
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');
  const policy = () => JSON.parse(readFileSync(join(state, 'policy.json'), 'utf8'));
  return { run, calls, policy };
}

const creates = (calls) => calls.split('\n').filter((l) => / create/.test(l));

test('a fresh project gets an e-mail channel, an uptime check on the public /health, and a policy joining them', () => {
  const s = setup();
  const r = s.run();
  assert.equal(r.code, 0, r.out);
  const c = s.calls();
  assert.match(c, /beta monitoring channels create --project=proj-1 --display-name=MFARM outside watch e-mail --type=email --channel-labels=email_address=watcher@example\.test/);
  const up = c.split('\n').find((l) => l.startsWith('monitoring uptime create'));
  assert.ok(up, 'the uptime check was created');
  assert.match(up, /host=farm\.mfarm\.app,project_id=proj-1/, 'the host comes from farm.env');
  assert.match(up, /--protocol=https /);
  assert.match(up, /--path=\/health /);
  assert.match(up, /--matcher-content="status":"ok"/, 'a 200 that is not our body still fails');
  const p = s.policy();
  assert.deepEqual(p.notificationChannels, ['projects/proj-1/notificationChannels/111']);
  const f = p.conditions[0].conditionThreshold.filter;
  assert.match(f, /uptime_check\/check_passed/);
  assert.match(f, /check_id="mfarm-public-health-abc"/, 'the policy watches the check that was just made');
  assert.equal(p.conditions[0].conditionThreshold.thresholdValue, 1, 'more than one region must fail');
});

test('the address is used and never printed', () => {
  const s = setup();
  const r = s.run();
  assert.equal(r.code, 0, r.out);
  assert.ok(!r.out.includes(EMAIL), r.out);
  assert.ok(!readFileSync(SCRIPT, 'utf8').includes('@gmail'), 'no real address in the script');
});

test('a second run creates nothing', () => {
  const s = setup({ have: ['channel', 'check', 'policy'] });
  const r = s.run([], { ALERT_EMAIL: '' });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(creates(s.calls()), []);
  assert.match(r.out, /channel exists/);
  assert.match(r.out, /uptime check exists/);
  assert.match(r.out, /alert policy exists/);
});

test('without ALERT_EMAIL a missing channel is refused before anything is made', () => {
  const s = setup();
  const r = s.run([], { ALERT_EMAIL: '' });
  assert.notEqual(r.code, 0);
  assert.match(r.out, /set ALERT_EMAIL/);
  assert.deepEqual(creates(s.calls()), []);
});

test('--check writes nothing and fails while any piece is missing', () => {
  for (const have of [[], ['channel'], ['channel', 'check']]) {
    const s = setup({ have });
    const r = s.run(['--check']);
    assert.notEqual(r.code, 0, `have ${have.join(',')}: ${r.out}`);
    assert.deepEqual(creates(s.calls()), []);
  }
  const ok = setup({ have: ['channel', 'check', 'policy'] }).run(['--check']);
  assert.equal(ok.code, 0, ok.out);
});

test('a refused uptime check stops before a policy is made', () => {
  const s = setup({ refuse: 'check' });
  const r = s.run();
  assert.notEqual(r.code, 0);
  assert.match(r.out, /could not create the uptime check/);
  assert.doesNotMatch(s.calls(), /policies create/);
});

test('PROJECT and WATCH_HOST override the defaults', () => {
  const s = setup();
  const r = s.run([], { PROJECT: 'other-9', WATCH_HOST: 'farm.example.test' });
  assert.equal(r.code, 0, r.out);
  for (const l of s.calls().split('\n').filter((l) => l.includes('monitoring'))) assert.match(l, /--project=other-9/, l);
  assert.match(s.calls(), /host=farm\.example\.test,project_id=other-9/);
});
