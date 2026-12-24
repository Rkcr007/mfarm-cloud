/**
 * Record a deliberate change to the explorer's prompt in `bench/baseline.json` (AI Explore E5.3):
 * the new fingerprint goes in, and a score measured on the old prompt is kept but marked stale, so the
 * next farm measurement (`deploy/bench-gate.mjs`) is compared with it.
 *
 *   npm run -s bench:fingerprint -w apps/api          write it
 *   npm run -s bench:fingerprint -w apps/api -- --check   print it, exit 1 when it is not recorded
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { explorerFingerprint } from '../src/ai/prompt-fingerprint.ts';

const FILE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'bench', 'baseline.json');
const base = JSON.parse(readFileSync(FILE, 'utf8'));
const now = explorerFingerprint();
if (process.argv.includes('--check')) {
  console.log(`code ${now}, recorded ${base.fingerprint}${base.stale ? ' (score stale)' : ''}`);
  process.exit(now === base.fingerprint ? 0 : 1);
}
if (now === base.fingerprint) {
  console.log(`The explorer's prompt is unchanged (${now}).`);
} else {
  const next = { ...base, fingerprint: now, stale: base.found !== null };
  writeFileSync(FILE, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`Recorded ${now} (was ${base.fingerprint}).${next.stale ? ' The score is now of the old prompt: measure this one on the farm.' : ''}`);
}
