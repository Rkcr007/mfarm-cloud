/**
 * E4.3: two builds, the same personas, one table (`ai/compare.ts`). Pure: no model, no database.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareBuilds, type CompareFinding, type CompareRun } from '../src/ai/compare.ts';

const run = (id: string, build: string, persona: string, score: number | null, createdAt: string, findings = 0): CompareRun =>
  ({ id, build, persona, status: 'explored', score, findings, screens: 3, createdAt });
const f = (id: string, run: string, build: string, title: string, screen: string | null, persona: string | null, check: string | null = null): CompareFinding =>
  ({ id, run, build, title, screen, persona, check });

test('each persona\'s newest run on each build, side by side, with the score\'s move', () => {
  const c = compareBuilds('old', 'new', [
    run('l1', 'old', 'Layla', 4, '2026-12-01'), run('l2', 'old', 'Layla', 5, '2026-12-02'),
    run('l3', 'new', 'Layla', 8, '2026-12-03'), run('r1', 'new', 'Ravi', 6, '2026-12-03'),
  ], []);
  assert.deepEqual(c.personas.map((p) => [p.persona, p.base?.id ?? null, p.build?.id ?? null, p.scoreChange]),
    [['Layla', 'l2', 'l3', 3], ['Ravi', null, 'r1', null]]);
});

test('a problem is new, gone or on both; code\'s own check is one problem on both builds even on a renamed screen', () => {
  const runs = [run('a', 'old', 'Layla', 4, '1'), run('b', 'new', 'Layla', 6, '2'), run('old-older', 'old', 'Layla', 3, '0')];
  const c = compareBuilds('old', 'new', runs, [
    // The models' words: the same screen and a rare word ("checkout") on both builds.
    f('m1', 'a', 'old', 'Checkout button hidden', 's1', 'Layla'),
    f('m2', 'b', 'new', 'Checkout totals overlap', 's1', 'Layla'),
    // Fixed by the new build.
    f('g1', 'a', 'old', 'Pantry title untranslated', 's2', 'Layla'),
    // Brought by it.
    f('n1', 'b', 'new', 'Crash opening settings', 's3', 'Layla'),
    // Code's check, on a screen whose signature the change itself altered.
    f('c1', 'a', 'old', 'Text left in English under ar-EG', 's4', 'Layla', 'untranslated'),
    f('c2', 'b', 'new', 'Text left in English under ar-EG', 's9', 'Layla', 'untranslated'),
    // An older run's finding is not this table's.
    f('x1', 'old-older', 'old', 'Something long gone', 's5', 'Layla'),
  ]);
  const of = (id: string) => c.groups.find((g) => [...g.base, ...g.build].includes(id));
  assert.equal(of('n1')!.change, 'new');
  assert.equal(of('g1')!.change, 'gone');
  assert.equal(of('m1')!.change, 'both');
  assert.equal(of('m1'), of('m2'));
  assert.equal(of('c1'), of('c2'), 'the same check by the same persona');
  assert.equal(of('c1')!.change, 'both');
  assert.equal(of('x1'), undefined);
  assert.deepEqual(c.counts, { new: 1, gone: 1, both: 2 });
  assert.equal(c.groups[0]!.change, 'new', 'what the change did comes first');
});
