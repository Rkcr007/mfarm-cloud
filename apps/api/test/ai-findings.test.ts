import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { UiElement } from '@mfarm/protocol';
import { byEvidence, gradeFinding, groupFindings, quotedIn, titleWords, type Anchor, type FindingWords } from '../src/ai/findings.ts';
import type { StepSignals } from '../src/ai/signals.ts';

/**
 * EVIDENCE IS GRADED BY CODE (AI Explore E2.4): one planted case per grade, each the weakest thing
 * that earns it, and the duplicate groups across personas. Pure functions; no database.
 */

const el = (over: Partial<UiElement>): UiElement => ({
  index: 0, kind: 'TextView', text: null, label: null, id: null, x: 0, y: 0, width: 100, height: 40, clickable: false, focused: false, ...over,
});
const SCREEN = [el({ text: 'Pantry' }), el({ index: 1, kind: 'Button', text: 'Add item', clickable: true })];
const sig = (over: Partial<StepSignals> = {}): StepSignals => ({ screen: 'aaaaaaaaaaaa', fresh: false, ...over });
const anchor = (over: Partial<Anchor> = {}): Anchor => ({ elements: SCREEN, signals: sig(), screenshot: true, fruitless: 0, ...over });
const words = (over: Partial<FindingWords> = {}): FindingWords =>
  ({ title: 'Something is off', severity: 'minor', expected: 'It works', actual: 'It does not', ...over });

test('crash: the log named the exception at that screen — whatever the model called it', () => {
  const g = gradeFinding(words({ severity: 'suggestion' }), anchor({
    signals: sig({ fault: { exception: 'java.lang.NullPointerException', at: 'PantryActivity.java:42' } }),
  }));
  assert.deepEqual(g, { evidence: 'crash', detail: 'The system log shows java.lang.NullPointerException at PantryActivity.java:42.' });
  assert.equal(gradeFinding(words(), anchor({ signals: sig({ crash: 'gone' }) })).evidence, 'crash');
  assert.match(gradeFinding(words(), anchor({ signals: sig({ crash: 'anr' }) })).detail, /isn’t responding/);
});

test('stuck: three turns of actions in a row changed nothing on the screen; two is not stuck', () => {
  assert.deepEqual(gradeFinding(words(), anchor({ fruitless: 3 })),
    { evidence: 'stuck', detail: 'The last 3 turns of actions changed nothing on this screen.' });
  assert.equal(gradeFinding(words(), anchor({ fruitless: 2 })).evidence, 'screenshot');
});

test('measured: the a11y check agrees only with a finding ABOUT accessibility; a freeze only with one about slowness', () => {
  const a11y = sig({ a11y: { unnamed: [{ x: 1, y: 1, width: 10, height: 10, name: null }], small: [], unit: 'dp', min: 48 } });
  const g = gradeFinding(words({ title: 'Settings icon has no label' }), anchor({ signals: a11y }));
  assert.deepEqual(g, { evidence: 'measured', detail: 'The accessibility check found 1 control with no name a screen reader can read on this screen.' });
  assert.equal(gradeFinding(words({ title: 'Title is in English' }), anchor({ signals: a11y })).evidence, 'screenshot',
    'an a11y flag on the screen does not back a finding about something else');
  const frozen = sig({ frozen: 8087 });
  assert.deepEqual(gradeFinding(words({ title: 'Sync freezes the app' }), anchor({ signals: frozen })),
    { evidence: 'measured', detail: 'The screen took 8.1 s to read after the action before it.' });
  assert.equal(gradeFinding(words({ title: 'Sync label is clipped' }), anchor({ signals: frozen })).evidence, 'screenshot');
});

test('text_found: what the finding quotes is on that screen; a quote that is not there earns nothing', () => {
  assert.deepEqual(gradeFinding(words({ actual: 'The button says “Add item” in English' }), anchor()),
    { evidence: 'text_found', detail: '“Add item” is on this screen.' });
  assert.equal(gradeFinding(words({ actual: 'It says "Ajouter"' }), anchor()).evidence, 'screenshot');
  assert.deepEqual(quotedIn('“a” then "Add item" and ‘Pantry’'), ['Add item', 'Pantry']);
});

test('screenshot, then none: a step with only a picture, and a step with nothing at all', () => {
  assert.equal(gradeFinding(words(), anchor()).evidence, 'screenshot');
  assert.deepEqual(gradeFinding(words(), anchor({ screenshot: false, signals: null })),
    { evidence: 'none', detail: 'Nothing on this step backs it.' });
});

test('the order is evidence first, severity second: a "minor" crash leads a "critical" nobody can point at', () => {
  const list = [
    { id: 'a', evidence: 'none', severity: 'critical' },
    { id: 'b', evidence: 'crash', severity: 'minor' },
    { id: 'c', evidence: 'text_found', severity: 'suggestion' },
    { id: 'd', evidence: 'text_found', severity: 'major' },
  ].sort(byEvidence);
  assert.deepEqual(list.map((x) => x.id), ['b', 'd', 'c', 'a']);
});

// ---------------------------------------------------------------- groups

test('one screen and a rare shared word is one problem, whoever found it; a common word joins nothing', () => {
  const g = groupFindings([
    { id: 'layla-1', title: 'Checkout total untranslated', screen: 'cart00000000' },
    { id: 'ravi-1', title: 'Total label untranslated in Hindi', screen: 'cart00000000' },
    { id: 'olga-1', title: 'Button text cut off', screen: 'cart00000000' },
    { id: 'anna-1', title: 'Button text cut off', screen: 'home00000000' },
    { id: 'kenji-1', title: 'Save button hidden behind keyboard', screen: 'form00000000' },
    { id: 'grace-1', title: 'Settings icon has no name', screen: 'home00000000' },
    { id: 'malik-1', title: 'Search results load slowly', screen: 'srch00000000' },
    { id: 'mehmet-1', title: 'Turkish İ breaks the name field', screen: 'form00000000' },
  ]);
  const of = (id: string) => g.find((x) => x.members.includes(id))!;
  assert.deepEqual(of('layla-1').members, ['layla-1', 'ravi-1'], 'same screen, rare word "untranslated"');
  assert.notEqual(of('olga-1'), of('anna-1'), 'the same words on different screens are not merged');
  assert.ok(of('olga-1').maybe.includes(of('anna-1').id), '…but are shown as maybe the same');
  assert.notEqual(of('kenji-1'), of('mehmet-1'), 'one screen, no rare word in common: two problems');
  assert.deepEqual(of('kenji-1').maybe, []);
  assert.equal(g.length, 7);
});

test('a word most findings use is not rare, so it groups nothing even on one screen', () => {
  const g = groupFindings([
    { id: '1', title: 'Arabic label overlaps', screen: 's' },
    { id: '2', title: 'Arabic heading clipped', screen: 's' },
    { id: '3', title: 'Arabic menu not mirrored', screen: 's' },
    { id: '4', title: 'Arabic date unformatted', screen: 's' },
  ]);
  assert.equal(g.length, 4, '"arabic" is in every title');
  assert.deepEqual([...titleWords('The İstanbul screen’s Text — 2nd')], ['i̇stanbul', '2nd']);
});
