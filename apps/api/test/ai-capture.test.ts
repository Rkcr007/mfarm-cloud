// The release check's verdict on one screen (ADR-0068, Arc P1-9 #307), from a picture and an element
// tree. Pure; the run that calls it is in ai-runs.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { UiElement } from '@mfarm/protocol';
import { parseUiTree } from '@mfarm/protocol';
import { captureOutcome, judgeCapture, ownTree } from '../src/ai/capture-check.ts';
import { encodePng } from '../src/ai/png-cover.ts';

const el = (text: string | null, x: number, y: number, w: number, h: number, label: string | null = null): UiElement => ({
  index: 0, kind: 'TextView', text, label, id: null, x, y, width: w, height: h, clickable: false, focused: false,
});
/** A 100×200 picture of a 1000×2000 window, all `fill`, with `dots` drawn in. */
const png = (fill: number, dots: Array<[number, number]> = []) => {
  const pixels = Buffer.alloc(100 * 200 * 3, fill);
  for (const [x, y] of dots) { const o = (y * 100 + x) * 3; pixels[o] = 255 - fill; }
  return encodePng({ width: 100, height: 200, channels: 3, pixels });
};
const screen = { width: 1000, height: 2000 };
const card = [el('Saved card', 100, 100, 800, 100), el('4242 4242 4242 4242', 100, 300, 800, 100)];

test('text the tree says is drawn, and a picture blank there, is refused; one pixel of it in the picture is captured', () => {
  assert.equal(judgeCapture({ elements: card, png: png(0), error: null, screen, shows: null }).verdict, 'refused');
  // The status bar is drawn above the window; it is not where any text is, so it is not looked at.
  assert.equal(judgeCapture({ elements: card, png: png(0, [[50, 2], [60, 3]]), error: null, screen, shows: null }).verdict, 'refused');
  const leak = judgeCapture({ elements: card, png: png(0, [[50, 35]]), error: null, screen, shows: null });
  assert.equal(leak.verdict, 'captured');
  assert.doesNotMatch(leak.why, /4242/, 'the step names the field, never its digits');
  // Scaled by the window, not the picture: the same dot outside every box is not a leak.
  assert.equal(judgeCapture({ elements: card, png: png(0, [[50, 25]]), error: null, screen, shows: null }).verdict, 'refused');
});

test('a device that refuses the picture refuses capture, but only on a screen that drew something', () => {
  assert.equal(judgeCapture({ elements: card, png: null, error: 'Failed to take screenshot', screen, shows: null }).verdict, 'refused');
  // An app that crashed on its deep link shows nothing, and refuses nothing.
  assert.equal(judgeCapture({ elements: [], png: null, error: 'Failed to take screenshot', screen, shows: null }).verdict, 'not_reached');
});

test('words the screen should show prove the deep link reached it; a picture that cannot be read is said, not passed', () => {
  assert.equal(judgeCapture({ elements: card, png: png(0), error: null, screen, shows: 'Enter the code' }).verdict, 'not_reached');
  const labelled = [el(null, 0, 0, 10, 10, 'Saved card details'), ...card.slice(1)];
  assert.equal(judgeCapture({ elements: labelled, png: png(0), error: null, screen, shows: 'saved card' }).verdict, 'refused');
  assert.equal(judgeCapture({ elements: card, png: Buffer.from('not a png'), error: null, screen, shows: null }).verdict, 'unreadable');
});

test('the run fails on any capture, cannot pass with a screen unjudged, and passes only when every screen refused', () => {
  const r = (name: string, verdict: 'refused' | 'captured' | 'not_reached' | 'unreadable') => ({ name, verdict, why: '' });
  assert.equal(captureOutcome(2, [r('A', 'refused'), r('B', 'refused')]).status, 'passed');
  assert.equal(captureOutcome(2, [r('A', 'captured'), r('B', 'not_reached')]).status, 'failed');
  assert.equal(captureOutcome(2, [r('A', 'refused'), r('B', 'unreadable')]).status, 'error');
  assert.equal(captureOutcome(0, []).status, 'error', 'a list emptied after the check was queued checks nothing, and passes nothing');
  const cut = captureOutcome(3, [r('A', 'refused')]);
  assert.equal(cut.status, 'error', 'a run stopped part-way judged too little to pass');
  assert.match(cut.summary, /2 screens it never reached/);
});

test('the status bar is another app: its clock is drawn over a blanked secure window and is not a leak', () => {
  const xml = `<hierarchy>
    <android.widget.TextView text="12:30" package="com.android.systemui" bounds="[20,0][200,40]"/>
    <android.widget.TextView text="Saved card" package="dev.mfarm.bench" bounds="[100,100][900,200]"/>
  </hierarchy>`;
  // The clock is drawn (the picture's top rows); the app's window is blank.
  const shot = png(0, [[5, 1], [10, 2], [15, 3]]);
  const everything = parseUiTree(xml);
  assert.equal(everything.length, 2);
  assert.equal(judgeCapture({ elements: everything, png: shot, error: null, screen, shows: null }).verdict, 'captured',
    'read with the status bar, the secure screen would be called a leak');
  const own = parseUiTree(ownTree(xml, 'dev.mfarm.bench'));
  assert.deepEqual(own.map((e) => e.text), ['Saved card']);
  assert.equal(judgeCapture({ elements: own, png: shot, error: null, screen, shows: null }).verdict, 'refused');
  // A tree with no package names (iOS, an older server) is left whole.
  assert.equal(parseUiTree(ownTree('<a text="x" bounds="[0,0][10,10]"/>', 'dev.mfarm.bench')).length, 1);
});
