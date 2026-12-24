/**
 * One deploy at a time on a machine (D126), executed rather than read.
 *
 * On 2026-12-24 a person's mfarm-deploy.sh and the auto-deployer's ran at the same moment and raced on
 * a migration. `deploy/lib/deploy-lock.sh` is what makes the second wait. The farm and CI are Linux,
 * with `flock`; a Mac has none, so there it runs only the "says so and goes on" half.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const lib = join(here, 'lib', 'deploy-lock.sh');
const hasFlock = spawnSync('bash', ['-c', 'command -v flock']).status === 0;

/** A shell that takes the lock, prints when it has it, holds it for `holdS`, and exits with take's status. */
const holder = (file, waitS, holdS) => spawn('bash', ['-c',
  `set -u; . "$1"; take_deploy_lock "$2" "$3" || exit 7; echo "HAVE $(date +%s%N)"; sleep "$4"`, 'bash', lib, file, String(waitS), String(holdS)],
{ stdio: ['ignore', 'pipe', 'pipe'] });
const run = (p) => new Promise((resolve) => {
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { out += d; });
  p.on('exit', (code) => resolve({ code, out }));
});

test('a second deploy waits for the first, and gives up after its wait', { skip: hasFlock ? false : 'no flock on this machine (the farm and CI have it)' }, async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'deploy-lock-')), 'deploy.lock');
  const first = holder(file, 5, 2);
  const firstDone = run(first);
  await new Promise((r) => setTimeout(r, 400));
  const started = Date.now();
  const second = await run(holder(file, 10, 0));
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, /another deploy is running on this machine; waiting up to 10s/);
  assert.ok(Date.now() - started >= 1200, 'it waited for the first to finish');
  await firstDone;

  const long = run(holder(file, 5, 3));
  await new Promise((r) => setTimeout(r, 400));
  const gaveUp = await run(holder(file, 1, 0));
  assert.equal(gaveUp.code, 7, 'take_deploy_lock returned 1 after its wait');
  await long;
});

test('a machine with no flock deploys without the lock, and says so', () => {
  const out = execFileSync('bash', ['-c', `PATH=/nonexistent; . "$1"; take_deploy_lock /tmp/x 1; echo "rc=$?"`, 'bash', lib], { encoding: 'utf8' });
  assert.match(out, /no flock on this machine: deploying without the one-deploy-at-a-time lock/);
  assert.match(out, /rc=0/);
});

test('mfarm-deploy.sh takes the lock before it migrates', () => {
  const s = readFileSync(join(here, 'mfarm-deploy.sh'), 'utf8');
  const take = s.indexOf('take_deploy_lock "$STATE_DIR/deploy.lock"');
  assert.ok(take > 0, 'the deploy takes the lock');
  assert.ok(take < s.indexOf('run --rm migrate'), 'before the migration, the step that raced');
  assert.ok(s.indexOf('STATE_DIR=') < take, 'with its directory known');
});
