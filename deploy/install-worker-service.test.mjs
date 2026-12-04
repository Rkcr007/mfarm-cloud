/**
 * WHAT THE WORKER INSTALLER WRITES, read from a run of it rather than from its source.
 *
 * #335: the rebuilt farm had no live view on either device. A Cuttlefish restored from a snapshot
 * publishes no display (ADR-0007), `CF_RESET_MODE=powerwash` is the cure, and this script, the one
 * every device host runs, never wrote it. The first farm had the line because somebody typed it on
 * the box. So the installer is RUN here, in a copy of the repo's layout with the machine-changing
 * commands stubbed on PATH, and the file it leaves behind is what is checked.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

/** Run the installer in a scratch repo and return what it wrote, or how it failed. */
function install(env = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mfarm-worker-install-'));
  const deploy = join(root, 'deploy');
  mkdirSync(join(deploy, 'secrets'), { recursive: true });
  copyFileSync(join(here, 'install-worker-service.sh'), join(deploy, 'install-worker-service.sh'));
  copyFileSync(join(here, 'mfarm-worker.service'), join(deploy, 'mfarm-worker.service'));
  writeFileSync(join(deploy, 'secrets', 'worker_registration_token'), 'made-up-registration-token');

  // Everything that would change the machine answers "done" and does nothing. `tmux has-session`
  // fails, which is a box with no tmux worker to replace.
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const stub = (name, body) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub('sudo', 'exit 0');
  stub('systemctl', 'exit 0');
  stub('tmux', 'exit 1');
  stub('sleep', 'exit 0');

  const run = spawnSync('bash', [join(deploy, 'install-worker-service.sh')], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: root,
      CONTROL_PLANE_URL: 'https://farm.example.test',
      BIND_HOST: '10.0.0.2',
      ANDROID_HOME: '/opt/android-sdk',
      ...env,
    },
  });
  const file = join(deploy, '.state', 'worker.env');
  const written = existsSync(file) ? readFileSync(file, 'utf8') : null;
  const values = Object.fromEntries((written ?? '').split('\n')
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  return { status: run.status, stderr: run.stderr, values };
}

describe('the worker installer', () => {
  test('a host installed with no choice made gets a live view: powerwash', () => {
    const { status, stderr, values } = install();
    assert.equal(status, 0, stderr);
    assert.equal(values.CF_RESET_MODE, 'powerwash',
      'a snapshot-restored Cuttlefish publishes no display; this is the line the rebuilt farm lacked');
  });

  test('an Appium-only host can still choose the fast recycle', () => {
    const { status, stderr, values } = install({ CF_RESET_MODE: 'snapshot' });
    assert.equal(status, 0, stderr);
    assert.equal(values.CF_RESET_MODE, 'snapshot');
  });

  test('a misspelt mode stops the install instead of quietly meaning snapshot', () => {
    // The agent reads anything but `powerwash` as `snapshot`, so `powerwsh` would install a farm
    // with no live view and say nothing.
    const { status, stderr, values } = install({ CF_RESET_MODE: 'powerwsh' });
    assert.notEqual(status, 0);
    assert.match(stderr, /powerwash or snapshot/);
    assert.equal(values.CF_RESET_MODE, undefined, 'it wrote a worker.env anyway');
  });

  test('it still writes the rest of what the worker needs', () => {
    const { values } = install();
    assert.equal(values.CONTROL_PLANE_URL, 'https://farm.example.test');
    assert.equal(values.WORKER_REGISTRATION_TOKEN, 'made-up-registration-token');
    assert.equal(values.REGION, 'lab');
    assert.equal(values.DATA_PLANE_BIND_HOST, '10.0.0.2');
  });
});
