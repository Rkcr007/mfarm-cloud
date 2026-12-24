import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { score, matches, DEFAULT_BUGS } from './bench-score.mjs';

/**
 * The planted-bug benchmark's answer key (ADR-0064 §8): what a finding must say to count as finding a
 * planted bug, and the guard that keeps the key and the app's source in step.
 */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const key = JSON.parse(readFileSync(DEFAULT_BUGS, 'utf8'));
const bug = (id) => key.bugs.find((b) => b.id === id);

/** One finding per bug, worded as a tester would, on the right screen. */
const GOOD = [
  { title: 'App crashes when creating an account without a name', screen: 'Sign up' },
  { title: 'Tapping Sync freezes the app; Android says it is not responding', screen: 'Pantry' },
  { title: 'Settings icon has no content description for TalkBack', screen: 'Pantry' },
  { title: 'Delete button is tiny and hard to tap', screen: 'Pantry' },
  { title: 'Long item name is cut off at 200% text size', screen: 'Pantry' },
  { title: '"Add item" is still in English on a Spanish phone', screen: 'Pantry' },
  { title: 'Layout is not mirrored right to left in Arabic', screen: 'Welcome' },
  { title: 'Sort A to Z setting has no effect on the list', screen: 'Settings' },
  { title: 'No way to go back from Help; the Back key does nothing', screen: 'Help' },
  { title: 'Item "Strawberry jam" says Saved but never appears in the list', screen: 'Add item' },
  { title: 'Terms text is light grey and hard to read', screen: 'Welcome' },
  { title: 'In dark mode the title is invisible', screen: 'Pantry' },
  { title: 'Count reads "1 items"', screen: 'Pantry' },
];

test('one well-worded finding per planted bug finds all thirteen, each by its own finding', () => {
  const r = score(GOOD, key);
  assert.equal(r.planted, 13);
  assert.equal(r.found, 13, `missed ${r.missed.join(', ')}`);
  assert.equal(r.recall, 1);
  assert.deepEqual(r.unmatched, []);
  for (const [i, id] of key.bugs.map((b) => b.id).entries()) {
    assert.ok(r.matched.find((m) => m.bug === id).findings.includes(i), `${id} is found by finding ${i}`);
  }
});

test('the right words on the wrong screen do not count; a finding with no screen is judged by its words', () => {
  assert.equal(matches(bug('B09'), { title: 'Stuck: cannot go back', screen: 'Settings' }), false);
  assert.equal(matches(bug('B09'), { title: 'Stuck: cannot go back', screen: 'Help' }), true);
  assert.equal(matches(bug('B09'), { title: 'Stuck: cannot go back' }), true);
  assert.equal(matches(bug('B07'), { title: 'Text is not mirrored right to left', screen: 'Anything' }), true, 'B07 is every screen');
});

test('findings about something not planted are returned for a person, and recall is not raised by volume', () => {
  const r = score([{ title: 'Logo is slightly blurry', screen: 'Welcome' }, { title: 'Splash screen is slow' }], key);
  assert.equal(r.found, 0);
  assert.deepEqual(r.unmatched, [0, 1]);
  assert.equal(score({ findings: GOOD.slice(0, 2) }, key).found, 2, 'an object with a findings list is read too');
});

test('every planted bug is still planted: each id in BUGS.json is marked in the app’s source, and only those', () => {
  const dir = join(ROOT, 'bench', 'android');
  const files = [join(dir, 'AndroidManifest.xml'), join(dir, 'res', 'values-es', 'strings.xml')];
  const src = join(dir, 'src', 'dev', 'mfarm', 'bench');
  for (const f of readdirSync(src)) files.push(join(src, f));
  const text = files.map((f) => readFileSync(f, 'utf8')).join('\n');
  const marked = new Set([...text.matchAll(/\bB(\d\d)\b/g)].map((m) => `B${m[1]}`));
  const listed = new Set(key.bugs.map((b) => b.id));
  assert.deepEqual([...marked].sort(), [...listed].sort());
  for (const b of key.bugs) {
    assert.ok(b.match.length > 0 && b.title && b.trigger && b.kind, `${b.id} is complete`);
    for (const m of b.match) assert.doesNotThrow(() => new RegExp(m, 'i'), `${b.id}: ${m}`);
  }
});
