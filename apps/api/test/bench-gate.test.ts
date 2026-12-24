import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { explorerFingerprint, explorerPromptParts } from '../src/ai/prompt-fingerprint.ts';
import { exploreSystemPrompt } from '../src/ai/explore.ts';
// @ts-expect-error -- the gate is plain JavaScript with no types, run as a CLI on a person's machine.
import { gate } from '../../../deploy/bench-gate.mjs';

/**
 * THE BENCHMARK GATE'S CI HALF (AI Explore E5.3): the explorer's prompt cannot change without the
 * change being recorded next to the last measured score, which marks that score stale.
 */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const baseline = JSON.parse(readFileSync(join(ROOT, 'bench', 'baseline.json'), 'utf8'));

test('the explorer prompt in the code is the one recorded with the benchmark score', () => {
  assert.equal(explorerFingerprint(), baseline.fingerprint,
    'The explorer\'s prompt changed. Run `npm run -s bench:fingerprint -w apps/api`, commit bench/baseline.json, '
      + 'and after the deploy measure it on the farm (deploy/bench-gate.mjs, RUNBOOK "The benchmark gate").');
});

test('the fingerprint covers the prompt, the briefs, the tools and the limits, and nothing from the environment', () => {
  const parts = explorerPromptParts();
  for (const k of ['task', 'taskGuarded', 'explore', 'exploreColour', 'briefs', 'tools', 'crawl', 'screenIsData', 'limits']) assert.ok(k in parts, k);
  assert.deepEqual(Object.keys(parts.explore as object).sort(), ['explore', 'feature', 'improve', 'map', 'reproduce']);
  // Placeholders, not a real persona: what is hashed is MFARM's words.
  assert.match(String((parts.explore as Record<string, string>).explore), /WHO YOU ARE: <name>\. <about>/);
  const before = explorerFingerprint();
  const env = { ...process.env };
  try {
    process.env.MFARM_AI_MODEL = 'some-other-model';
    process.env.TZ = 'Pacific/Kiritimati';
    assert.equal(explorerFingerprint(), before, 'the model and the clock are kept beside the hash, not in it');
  } finally {
    process.env = env;
  }
  assert.notEqual(exploreSystemPrompt('android', { persona: { name: 'a', about: 'b', goal: 'c' }, brief: 'explore', focus: null }),
    exploreSystemPrompt('android', { persona: { name: 'a', about: 'b', goal: 'c' }, brief: 'map', focus: null }));
});

const bench = (o: Record<string, unknown> = {}) => ({
  build: '00000000-0000-4000-8000-000000000001', found: 6, planted: 13, recall: 6 / 13, unmatched: ['f1', 'f2'],
  promptFingerprint: 'aaaaaaaaaaaaaaaa', model: 'model-a', ...o,
});
const empty = { fingerprint: 'aaaaaaaaaaaaaaaa', model: null, recall: null, found: null, planted: null, unmatched: null, measuredAt: null, build: null, stale: false };
const at = new Date('2026-12-24T03:00:00Z');

test('a first score is recorded with the prompt and model it was measured on', () => {
  const r = gate(empty, bench(), {}, at);
  assert.equal(r.ok, true, r.words);
  assert.deepEqual(r.next, { fingerprint: 'aaaaaaaaaaaaaaaa', model: 'model-a', recall: 0.462, found: 6, planted: 13, unmatched: 2,
    measuredAt: '2026-12-24T03:00:00.000Z', build: '00000000-0000-4000-8000-000000000001', stale: false });
});

test('a lower recall is refused, an equal or higher one is recorded, and noise is bounded', () => {
  const prev = { ...gate(empty, bench(), {}, at).next, stale: true };
  assert.match(gate(prev, bench({ found: 5 })).words, /^Recall dropped: 5 of 13 found, was 6/);
  assert.equal(gate(prev, bench({ found: 5 })).ok, false);
  assert.equal(gate(prev, bench({ found: 5 }), { allowDrop: 1 }).ok, true, 'a person may allow a drop of one');
  const same = gate(prev, bench({ model: 'model-b' }));
  assert.equal(same.ok, true);
  assert.match(same.words, /Model model-a → model-b/);
  assert.equal(same.next.stale, false, 'a new score is of the prompt it was measured on');
  assert.equal(gate(prev, bench({ unmatched: ['1', '2', '3', '4', '5'] })).ok, false, 'three more unmatched findings: read them first');
  assert.equal(gate(prev, bench({ unmatched: ['1', '2', '3', '4'] })).ok, true);
  assert.match(gate(prev, bench({ planted: 14 })).words, /answer key changed/);
});

test('a score of another prompt, of an old farm or of no exploration is refused', () => {
  assert.match(gate(empty, bench({ promptFingerprint: 'bbbbbbbbbbbbbbbb' })).words, /farm ran prompt bbbbbbbbbbbbbbbb; this checkout's is aaaaaaaaaaaaaaaa/);
  assert.throws(() => gate(empty, bench({ promptFingerprint: undefined })), /older than the gate/);
  assert.throws(() => gate(empty, { error: 'x' }), /Not a bench score/);
  assert.equal(gate(empty, bench({ found: 0, unmatched: [] })).ok, false);
});
