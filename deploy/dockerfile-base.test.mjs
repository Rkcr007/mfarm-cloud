// The API image's base must not float (D116).
//
// WHY THIS EXISTS. `apps/api/Dockerfile` said `FROM node:22-alpine`. On 2026-12-04 that tag moved to
// Alpine 3.25, which no longer packages `postgresql16-client`, so the runtime stage's `apk add` failed
// and every Release from then on was red. CI stayed green (it never builds the image) and the control
// plane kept deploying (it builds on the box, from a base it had cached), so nothing reported it for
// a day and twenty merges. The next cold build anywhere would have failed the same way.
//
// Three rules, each read out of the files rather than restated here:
//   1. every `FROM node:` names an Alpine release (`-alpine3.22`), never a floating `-alpine`;
//   2. every stage names the SAME node tag, because the runtime stage runs native modules the deps
//      stage compiled against its own musl;
//   3. the Postgres client the image installs has the server's major, read from the compose file:
//      a newer pg_dump writes settings (`transaction_timeout`) that an older server rejects.
//
//   node --test deploy/dockerfile-base.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dockerfile = readFileSync(join(ROOT, 'apps/api/Dockerfile'), 'utf8');
const compose = readFileSync(join(ROOT, 'deploy/docker-compose.prod.yml'), 'utf8');

const nodeFroms = [...dockerfile.matchAll(/^FROM\s+(node:\S+)/gm)].map((m) => m[1]);

test('the Dockerfile has node stages to check', () => {
  assert.ok(nodeFroms.length >= 2, `expected the deps and runtime stages, found ${nodeFroms.join(', ') || 'none'}`);
});

test('every node stage names its Alpine release, so the base cannot move under a build', () => {
  for (const image of nodeFroms) {
    assert.match(image, /^node:\d+-alpine\d+\.\d+$/, `${image} floats; name the Alpine release, e.g. node:22-alpine3.22`);
  }
});

test('every node stage names the same tag', () => {
  assert.equal(new Set(nodeFroms).size, 1, `stages disagree: ${nodeFroms.join(' vs ')}`);
});

test("the image's Postgres client has the server's major", () => {
  const client = dockerfile.match(/\bpostgresql(\d+)-client\b/);
  assert.ok(client, 'the runtime stage no longer installs a versioned postgresqlNN-client');
  const servers = new Set([...compose.matchAll(/^\s*image:\s*postgres:(\d+)/gm)].map((m) => m[1]));
  assert.equal(servers.size, 1, `compose names more than one Postgres major: ${[...servers].join(', ')}`);
  assert.equal(client[1], [...servers][0], `client postgresql${client[1]} but the server is postgres:${[...servers][0]}`);
});
