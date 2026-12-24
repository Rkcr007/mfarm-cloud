import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { BENCH_APP, BENCH_KEY, benchScore } from '../src/ai/bench.ts';
// @ts-expect-error -- the CLI is plain JavaScript with no types; its score() is the reference.
import { score as cliScore } from '../../../deploy/bench-score.mjs';

/**
 * The benchmark, scored in the product (E0.3 → E5.3): the same key and the same rule as the CLI the
 * laptop uses, so a score read on the farm is the score the plan's tracker records.
 */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

test('the API\'s copy of the answer key is the benchmark\'s own, byte for byte in meaning', () => {
  const source = JSON.parse(readFileSync(join(ROOT, 'bench', 'android', 'BUGS.json'), 'utf8'));
  assert.deepEqual(BENCH_KEY, source, 'apps/api/src/ai/bench-key.json drifted: copy bench/android/BUGS.json over it');
  assert.equal(BENCH_APP, 'dev.mfarm.bench');
});

test('the product scores as the CLI does on words (the screen aside), and returns what it did not find', () => {
  const said = [
    { id: 'a', title: 'App crashes when creating an account without a name' },
    { id: 'b', title: 'Tapping Sync freezes the app; Android says it is not responding' },
    { id: 'c', title: 'Count reads "1 items"' },
    { id: 'd', title: 'The colour of the logo is ugly' },
    // Found by the words it reports, not only the title.
    { id: 'e', title: 'Back does nothing', expected: 'Help has a way back', actual: 'No way to go back from Help' },
  ];
  const mine = benchScore(said);
  const theirs = cliScore(said.map((f) => ({ title: f.title, text: `${f.expected ?? ''} ${f.actual ?? ''}` })), BENCH_KEY);
  assert.equal(mine.found, theirs.found);
  assert.deepEqual(mine.missed.map((m) => m.bug), theirs.missed);
  assert.deepEqual(mine.unmatched, theirs.unmatched.map((i: number) => said[i]!.id));
  assert.ok(mine.unmatched.includes('d'), 'a finding about nothing planted is returned for a person to read');
  assert.equal(mine.planted, 13);
  assert.equal(mine.recall, mine.found / 13);
  assert.deepEqual(benchScore([]).missed.length, 13);
});
