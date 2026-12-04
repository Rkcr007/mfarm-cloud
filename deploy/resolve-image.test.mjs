// deploy/lib/resolve-image.sh against a fake docker and a real git checkout.
//
// WHY THIS EXISTS (D86). `farm-up.sh` asked compose to build an image the compose file no longer
// knew how to build, and then read a uid out of `mfarm-api:latest`. Both steps succeeded quietly on
// the first farm, because that machine still had images from before the move to ghcr, and failed on
// the first fresh one. So the cases that matter are the fresh machine's: nothing local, a registry
// that refuses (the package is private and a new box has no login), and an env file that compose
// will read next.
//
//   node --test deploy/resolve-image.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const LIB = join(dirname(fileURLToPath(import.meta.url)), 'lib', 'resolve-image.sh');

/**
 * A checkout with one commit, and a docker that records every call. `pull` says whether the
 * registry hands an image over; `haveLocal(image)` puts one on the machine first.
 */
function box({ pull = false, env = '' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'resolve-image-'));
  const repo = join(root, 'repo');
  const bin = join(root, 'bin');
  mkdirSync(repo); mkdirSync(bin);
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
  git('init', '-q');
  writeFileSync(join(repo, 'README'), 'x');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'one');
  const sha = git('rev-parse', 'HEAD');

  writeFileSync(join(bin, 'docker'), `#!/bin/sh
echo "$*" >> "${root}/calls"
case "$1 $2" in
  "image inspect") [ -f "${root}/local/$(printf '%s' "$3" | tr '/:' '__')" ] && exit 0; exit 1 ;;
esac
case "$1" in
  pull) ${pull ? 'exit 0' : 'echo "denied" >&2; exit 1'} ;;
  build) exit 0 ;;
esac
exit 1
`);
  chmodSync(join(bin, 'docker'), 0o755);
  mkdirSync(join(root, 'local'));
  const haveLocal = (image) => writeFileSync(join(root, 'local', image.replace(/[/:]/g, '_')), '');
  const envFile = join(root, '.env');
  writeFileSync(envFile, env);

  const run = () => execFileSync('bash', ['-c',
    `. "${LIB}"; mfarm_resolve_image "${repo}" "${envFile}"; echo "RESOLVED=$MFARM_RESOLVED_IMAGE"`],
    { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, MFARM_IMAGE_REPO: '' } });
  const calls = () => { try { return readFileSync(join(root, 'calls'), 'utf8').trim().split('\n'); } catch { return []; } };
  return { sha, run, calls, haveLocal, envText: () => readFileSync(envFile, 'utf8'),
           cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const IMAGE = (sha) => `ghcr.io/rkcr007/mfarm-api:${sha}`;

test('a fresh machine with no registry login builds the checked-out commit under the registry name', () => {
  const b = box({ pull: false });
  try {
    const out = b.run();
    assert.match(out, new RegExp(`RESOLVED=${IMAGE(b.sha)}$`, 'm'));
    assert.match(out, /NOT the image CI tested/, 'a local build must say it is not the CI artifact');
    const build = b.calls().find((c) => c.startsWith('build '));
    assert.ok(build, `nothing was built: ${b.calls()}`);
    assert.ok(build.includes(`-t ${IMAGE(b.sha)}`), build);
    assert.ok(build.includes(`GIT_SHA=${b.sha}`), 'the header badge reads GIT_SHA');
  } finally { b.cleanup(); }
});

test('the registry image is used when it can be pulled, and nothing is built', () => {
  const b = box({ pull: true });
  try {
    b.run();
    assert.ok(b.calls().some((c) => c === `pull ${IMAGE(b.sha)}`));
    assert.ok(!b.calls().some((c) => c.startsWith('build ')), 'built although the pull worked');
  } finally { b.cleanup(); }
});

test('an image already on the machine is neither pulled nor rebuilt', () => {
  const b = box({ pull: true });
  try {
    b.haveLocal(IMAGE(b.sha));
    b.run();
    assert.deepEqual(b.calls(), [`image inspect ${IMAGE(b.sha)}`]);
  } finally { b.cleanup(); }
});

test('MFARM_IMAGE is written for compose, replacing an old line rather than adding a second', () => {
  const b = box({ env: 'POSTGRES_PASSWORD=x\nMFARM_IMAGE=ghcr.io/rkcr007/mfarm-api:latest\n' });
  try {
    b.run();
    const lines = b.envText().split('\n').filter((l) => l.startsWith('MFARM_IMAGE='));
    assert.deepEqual(lines, [`MFARM_IMAGE=${IMAGE(b.sha)}`]);
    assert.match(b.envText(), /^POSTGRES_PASSWORD=x$/m, 'the rest of the file must survive');
  } finally { b.cleanup(); }
});

test('an env file with no MFARM_IMAGE gets one, and never the :latest fallback', () => {
  const b = box({ env: 'POSTGRES_PASSWORD=x\n' });
  try {
    b.run();
    assert.match(b.envText(), new RegExp(`^MFARM_IMAGE=${IMAGE(b.sha)}$`, 'm'));
    assert.doesNotMatch(b.envText(), /^MFARM_IMAGE=.*:latest$/m);
  } finally { b.cleanup(); }
});
