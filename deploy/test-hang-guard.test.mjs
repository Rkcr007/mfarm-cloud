// scripts/test-hang-guard.mjs, executed: a test file that outlives its last test fails, fast, and
// says what held it (#374). Run against throwaway test files in a temp directory, the way every
// workspace's `test` script loads it.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const GUARD = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'test-hang-guard.mjs');
let dir;
// The outer runner marks its children with NODE_TEST_CONTEXT; a nested `node --test` that inherits
// it reports to the outer runner instead of running its files as a runner would.
const { NODE_TEST_CONTEXT: _ctx, ...BASE_ENV } = process.env;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'hang-guard-'));
  writeFileSync(join(dir, 'leak.test.mjs'),
    "import { test } from 'node:test';\nimport net from 'node:net';\n"
    + "test('passes, and leaves a server listening', () => { net.createServer().listen(0, '127.0.0.1'); });\n");
  writeFileSync(join(dir, 'clean.test.mjs'),
    "import { test } from 'node:test';\ntest('passes and holds nothing', () => {});\n");
});
after(() => rmSync(dir, { recursive: true, force: true }));

const run = (file, env = {}) => spawnSync(process.execPath, ['--test', '--import', GUARD, file], {
  cwd: dir, encoding: 'utf8', timeout: 30_000,
  env: { ...BASE_ENV, MFARM_TEST_HANG_GUARD_MS: '500', ...env },
});

describe('the test hang guard', () => {
  test('a file whose process outlives its tests fails within the grace, and names the handle', () => {
    const started = Date.now();
    const r = run('leak.test.mjs');
    assert.equal(r.error, undefined, 'the run must end by itself, not by our 30 s timeout');
    assert.notEqual(r.status, 0, 'a passing test that leaves a server up is a failed file');
    assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`);
    assert.match(r.stdout + r.stderr, /hang-guard \\?#374\].*TCPServerWrap/, "the TAP reporter escapes the # outside a terminal");
  });

  test('a file that holds nothing passes, and is not held by the guard\'s own timer', () => {
    // The grace is long here on purpose: if the guard's timer were not unref'd, this would wait it out.
    const started = Date.now();
    const r = run('clean.test.mjs', { MFARM_TEST_HANG_GUARD_MS: '20000' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
  });

  test('0 turns it off, for a local run that leaves a server up on purpose', () => {
    const r = spawnSync(process.execPath, ['--test', '--test-force-exit', '--import', GUARD, 'leak.test.mjs'], {
      cwd: dir, encoding: 'utf8', timeout: 30_000, env: { ...BASE_ENV, MFARM_TEST_HANG_GUARD_MS: '0' },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, /hang-guard/);
  });
});
