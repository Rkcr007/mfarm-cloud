import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildScreenMap, type MapRun, type MapStep } from '../src/ai/screen-map.ts';

/**
 * THE SCREEN MAP (AI Explore E3.1): computed from the steps runs recorded, nothing stored but a
 * person's merges. Pure; no database.
 */

const HOME = 'aaaaaaaaaaaa', ADD = 'bbbbbbbbbbbb', SETTINGS = 'cccccccccccc', DIALOG = 'dddddddddddd';
const SIZE = { width: 1080, height: 2400 };
const tgt = (text: string, x = 40, y = 400) => ({ text, label: null, id: null, x, y, width: 1000, height: 100 });
let n = 0;
const step = (screen: string | null, tool: string | null, target: MapStep['target'] = null, result = 'ok'): MapStep =>
  ({ n: ++n, screen, tool, result, target, size: SIZE, screenshotUrl: screen ? `/shot/${screen}/${n}` : null });

function runs(): MapRun[] {
  n = 0;
  const layla: MapRun = { id: 'r1', who: 'Layla', steps: [
    step(HOME, 'tap_element', tgt('Add item')),
    step(ADD, 'report_issue'), // describes ADD; not a move
    step(ADD, 'press_key'),
    step(HOME, 'tap_element', tgt('Add item')),
    step(ADD, 'end_exploration'),
  ] };
  const ravi: MapRun = { id: 'r2', who: 'Ravi', steps: [
    step(HOME, 'tap_element', tgt('Settings', 900, 100)),
    step(SETTINGS, 'tap_element', tgt('Language'), 'failed: no such element'),
    step(SETTINGS, 'tap_point', null),
    step(DIALOG, 'press_key'),
    step(SETTINGS, 'end_exploration'),
  ] };
  return [layla, ravi];
}

test('screens are the signatures the runs acted on; a move is an action followed by another screen', () => {
  const m = buildScreenMap(runs());
  assert.deepEqual(m.screens.map((s) => s.screen).sort(), [HOME, ADD, SETTINGS, DIALOG].sort());
  const home = m.screens.find((s) => s.screen === HOME)!;
  assert.equal(home.visits, 3, 'Layla twice, Ravi once');
  assert.deepEqual(home.who, ['Layla', 'Ravi']);
  assert.equal(home.first.screenshotUrl, '/shot/aaaaaaaaaaaa/1');
  assert.equal(m.screens.find((s) => s.screen === ADD)!.reachedBy, 'Add item');
  assert.equal(m.screens.find((s) => s.screen === SETTINGS)!.reachedBy, 'Settings');
  assert.deepEqual(m.moves.find((x) => x.from === HOME && x.to === ADD), { from: HOME, to: ADD, label: 'Add item', count: 2 });
  assert.deepEqual(m.moves.find((x) => x.from === ADD && x.to === HOME), { from: ADD, to: HOME, label: 'back', count: 1 });
});

test('the heat map counts the taps that worked, where they landed; a failed tap is not one', () => {
  const m = buildScreenMap(runs());
  assert.deepEqual(m.screens.find((s) => s.screen === HOME)!.taps.map((t) => [t.label, t.count]).sort(), [['Add item', 2], ['Settings', 1]]);
  assert.deepEqual(m.screens.find((s) => s.screen === SETTINGS)!.taps, [], 'the Language tap failed; tap_point has no element');
});

test('each persona’s lane, and the screens somebody else reached and they did not', () => {
  const m = buildScreenMap(runs());
  assert.deepEqual(m.lanes.find((l) => l.who === 'Layla')!.path, [HOME, ADD, HOME, ADD]);
  assert.deepEqual(m.lanes.find((l) => l.who === 'Ravi')!.path, [HOME, SETTINGS, DIALOG, SETTINGS]);
  assert.deepEqual(m.unreached.Layla!.sort(), [SETTINGS, DIALOG].sort());
  assert.deepEqual(m.unreached.Ravi, [ADD]);
});

test('a person’s merge makes two cards one, and follows a chain; the merged signature is listed on the card', () => {
  const m = buildScreenMap(runs(), new Map([[DIALOG, SETTINGS]]));
  assert.ok(!m.screens.some((s) => s.screen === DIALOG));
  const settings = m.screens.find((s) => s.screen === SETTINGS)!;
  assert.deepEqual(settings.merged, [DIALOG]);
  assert.deepEqual(m.lanes.find((l) => l.who === 'Ravi')!.path, [HOME, SETTINGS], 'a dialog open and shut is one screen');
  // A chain of merges lands on its end; a cycle cannot hang it.
  const chain = buildScreenMap(runs(), new Map([[DIALOG, SETTINGS], [SETTINGS, HOME]]));
  assert.ok(!chain.screens.some((s) => s.screen === DIALOG || s.screen === SETTINGS));
  assert.doesNotThrow(() => buildScreenMap(runs(), new Map([[DIALOG, SETTINGS], [SETTINGS, DIALOG]])));
});

test('steps from before signals have no screen and are left out, not counted as one', () => {
  n = 0;
  const m = buildScreenMap([{ id: 'old', who: 'Task', steps: [step(null, 'tap_element', tgt('x')), step(HOME, 'tap_element')] }]);
  assert.deepEqual(m.screens.map((s) => s.screen), [HOME]);
});

// ---------------------------------------------------------------- E3.2

import { aimWords, diffMaps } from '../src/ai/screen-map.ts';

test('between two builds: the same move leading somewhere new is changed; a screen only the new build reached is new', () => {
  const NEW_SETTINGS = 'eeeeeeeeeeee', ABOUT = 'ffffffffffff';
  const base = buildScreenMap(runs());
  n = 0;
  const head = buildScreenMap([{ id: 'r3', who: 'Layla', steps: [
    step(HOME, 'tap_element', tgt('Settings', 900, 100)),
    step(NEW_SETTINGS, 'tap_element', tgt('About')), // Settings now opens a redesigned screen
    step(ABOUT, 'press_key'),
    step(NEW_SETTINGS, 'press_key'),
    step(HOME, 'end_exploration'),
  ] }]);
  const d = diffMaps(base, head);
  assert.deepEqual(d.same, [HOME]);
  assert.deepEqual(d.changed, [{ screen: NEW_SETTINGS, was: SETTINGS, via: { from: HOME, label: 'Settings' } }]);
  assert.deepEqual(d.added, [{ screen: ABOUT, via: { from: NEW_SETTINGS, label: 'About' } }]);
  assert.deepEqual(d.notReached.sort(), [ADD, DIALOG].sort(), 'Settings was replaced, not lost');
  assert.equal(aimWords(d),
    'Spend your turns on what this build changed, and report what is wrong there: the screen you reach by tapping “Settings” '
    + '(changed in this build); the screen you reach by tapping “About” (new in this build).');
  assert.equal(aimWords(diffMaps(base, base)), null, 'nothing changed: nothing to aim at');
});
