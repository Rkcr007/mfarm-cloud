// The API image's build context must not carry the control plane's secrets (D95).
//
// WHY THIS EXISTS. `.dockerignore` listed `deploy/.env` and `deploy/backups` and not the two
// directories `farm-up.sh` fills: `deploy/secrets` (signing key, relay secret, registration token)
// and `deploy/.state` (the minted API key, the console password). The Dockerfile COPYs neither, so no
// image ever held them; but a Docker without buildx reads the whole context first, the secrets are
// owned by the containers' uids, and every local build on mfarm-cloud's control plane after the first
// failed with "no permission to read from deploy/secrets/metrics_token".
//
// The directories are read out of farm-up.sh rather than written here, so moving one without
// moving its ignore line fails this test. What it checks is the ignore LIST, not Docker's matcher:
// each path must appear as its own line, which is the form Docker matches without surprises.
//
//   node --test deploy/dockerignore.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ignored = new Set(
  readFileSync(join(ROOT, '.dockerignore'), 'utf8')
    .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    .map((l) => l.replace(/^\.?\//, '').replace(/\/$/, '')),
);

/** `NAME="$DEPLOY_DIR/<x>"` in farm-up.sh, as a path from the repo root. */
function farmUpDir(name) {
  const src = readFileSync(join(ROOT, 'deploy', 'farm-up.sh'), 'utf8');
  const m = src.match(new RegExp(`^${name}="\\$DEPLOY_DIR/([^"]+)"`, 'm'));
  assert.ok(m, `farm-up.sh no longer defines ${name} under $DEPLOY_DIR — update this test`);
  return `deploy/${m[1]}`;
}

for (const name of ['SECRETS_DIR', 'STATE_DIR']) {
  test(`farm-up.sh's ${name} is outside the image's build context`, () => {
    const dir = farmUpDir(name);
    assert.ok(ignored.has(dir), `${dir} is not in .dockerignore`);
  });
}

test('the env file and the local backups are outside it too', () => {
  for (const p of ['deploy/.env', 'deploy/backups']) assert.ok(ignored.has(p), `${p} is not in .dockerignore`);
});
