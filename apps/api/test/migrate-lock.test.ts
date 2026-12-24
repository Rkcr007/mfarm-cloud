import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import pg from 'pg';
import { parseDbConfig } from '../src/config.ts';

/**
 * ONE MIGRATOR AT A TIME (D126). On 2026-12-24 a person's deploy and the auto-deployer's ran their
 * migrations at the same moment: both read 090 as not applied, one applied it, and the other ran it
 * again and failed on the column the first had just added. Run here, not read: a second migrator
 * waits while the lock is held, then finds nothing left to do.
 */
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'migrate.mjs');
const url = parseDbConfig(process.env, []).databaseUrl;

function migrate(): { done: Promise<{ code: number | null; out: string }>; exited: () => boolean } {
  const child = spawn(process.execPath, [SCRIPT], { env: { ...process.env, DATABASE_URL: url }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let gone = false;
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const done = new Promise<{ code: number | null; out: string }>((resolve) => child.on('exit', (code) => { gone = true; resolve({ code, out }); }));
  return { done, exited: () => gone };
}

test('a migrator waits while another holds the lock, then skips what the other applied', async () => {
  const holder = new pg.Client({ connectionString: url });
  await holder.connect();
  try {
    await holder.query('SELECT pg_advisory_lock(hashtext($1))', ['mfarm migrate']);
    const second = migrate();
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(second.exited(), false, 'it must wait for the lock, not read what is applied under it');
    await holder.query('SELECT pg_advisory_unlock(hashtext($1))', ['mfarm migrate']);
    const { code, out } = await second.done;
    assert.equal(code, 0, out);
    assert.doesNotMatch(out, /FAIL/);
    assert.match(out, /skip {2}001_/);
  } finally {
    await holder.end();
  }
});

test('two migrators started together both succeed', async () => {
  const [a, b] = [migrate(), migrate()];
  const results = await Promise.all([a.done, b.done]);
  for (const r of results) assert.equal(r.code, 0, r.out);
});
