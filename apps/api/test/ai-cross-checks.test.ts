import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseUiTree } from '@mfarm/protocol';
import { crossCheck, isPlain, type ProfiledScreen } from '../src/ai/cross-checks.ts';
import { SignalTracker, layoutOf, type LayoutText } from '../src/ai/signals.ts';
import { buildScreenMap, unreachedPaths, type MapRun } from '../src/ai/screen-map.ts';
import { exploreSystemPrompt } from '../src/ai/explore.ts';

/**
 * CROSS-PERSONA CHECKS AND COVERAGE STEERING (AI Explore E3.4), with no model and no database: the
 * same screen under a persona's phone compared with a plain one, and a persona told where nobody has
 * been yet.
 */

const W = { width: 1080, height: 2400 };
const t = (id: string | null, text: string, x: number, w = 300, y = 100): LayoutText => ({ id, text, x, y, w, h: 80 });
const seen = (runId: string, who: string, profile: ProfiledScreen['profile'], texts: LayoutText[], screen = 'aaaaaaaaaaaa'): ProfiledScreen =>
  ({ runId, stepN: 4, screen, who, profile, layout: { size: W, texts } });

const PLAIN = seen('crawl', 'the crawler', {}, [
  t('app:id/title', 'Pantry items', 60), t('app:id/add', 'Add item', 700), t('app:id/note', 'Keep track of what you have', 60, 900, 300),
]);

test('a plain phone is English (or no locale) at normal size', () => {
  assert.deepEqual([{}, { locale: 'en-GB' }, { locale: 'en-US', fontScale: 1 }, { locale: 'ar-EG' }, { fontScale: 2 }].map(isPlain),
    [true, true, true, false, false]);
});

test('text left in English is found by the same element saying the same words, and, under a script of its own, by Latin letters alone', () => {
  // Spanish: one label translated, one left alone. Only a partner can tell.
  const es = seen('ana', 'Ana', { locale: 'es-ES' }, [
    t('app:id/title', 'Artículos', 60), t('app:id/add', 'Add item', 700), t('app:id/note', 'Lleva la cuenta', 60, 900, 300),
  ]);
  const [f] = crossCheck([PLAIN, es]);
  assert.equal(f!.kind, 'untranslated');
  assert.equal(f!.runId, 'ana');
  assert.equal(f!.stepN, 4, 'anchored to the step that saw the screen');
  assert.match(f!.actual, /“Add item” is still in English/);
  assert.match(f!.detail, /same words by the same element .*the crawler/);
  // Without a plain phone, Spanish cannot be told from English: nothing is said.
  assert.deepEqual(crossCheck([es]), []);
  // Arabic: Latin words with no Arabic in them are enough, partner or not; numbers and addresses are not words.
  const ar = seen('layla', 'Layla', { locale: 'ar-EG' }, [
    t('app:id/title', 'المؤن', 700), t('app:id/add', 'Add item', 60), t(null, '2 kg', 60, 200, 500),
    t(null, 'https://example.test', 60, 600, 700), t(null, 'أضف Pantry', 60, 600, 900),
  ]);
  const alone = crossCheck([ar]);
  assert.equal(alone.length, 1);
  assert.match(alone[0]!.actual, /^“Add item” is still in English/);
  assert.match(alone[0]!.detail, /none of the ar-EG script/);
});

test('text cut at a large font is an ellipsis the plain phone has not got, or a box off the screen', () => {
  const big = seen('grace', 'Grace', { locale: 'en-US', fontScale: 2 }, [
    t('app:id/title', 'Pantry it…', 60), t('app:id/add', 'Add item', 900, 400), t('app:id/note', 'Keep track of what you have', 60, 900, 300),
  ]);
  const [f] = crossCheck([PLAIN, big]);
  assert.equal(f!.kind, 'truncated');
  assert.match(f!.title, /font size 2×/);
  assert.match(f!.actual, /“Pantry it…”, “Add item” are cut off or run off the screen/);
  // An ellipsis the plain phone shows too is the app's design, not the font's doing.
  const both = seen('grace', 'Grace', { fontScale: 2 }, [t('app:id/note', 'Keep track…', 60)]);
  const plainCut = seen('crawl', 'the crawler', {}, [t('app:id/note', 'Keep track…', 60)]);
  assert.deepEqual(crossCheck([plainCut, both]), []);
  // At normal size nothing is checked for cuts.
  assert.deepEqual(crossCheck([PLAIN, seen('x', 'X', { locale: 'en-GB' }, [t('app:id/title', 'Pantry it…', 60)])]), []);
});

test('a layout that stays put under a right-to-left language is not mirrored; one that swaps sides is', () => {
  const ar = (titleX: number, addX: number) => seen('layla', 'Layla', { locale: 'ar-EG' }, [
    t('app:id/title', 'المؤن', titleX), t('app:id/add', 'أضف', addX), t('app:id/note', 'تتبع', 60, 900, 300),
  ]);
  const stayed = crossCheck([PLAIN, ar(60, 700)]);
  assert.deepEqual(stayed.map((f) => f.kind), ['not_mirrored']);
  assert.match(stayed[0]!.detail, /2 of 2 elements off the centre did not swap sides/);
  // Mirrored: the title moved to the right, Add to the left. A full-width note is not counted either way.
  assert.deepEqual(crossCheck([PLAIN, ar(720, 80)]), []);
  // No plain phone, nothing to compare: nothing said.
  assert.deepEqual(crossCheck([ar(60, 700)]).filter((f) => f.kind === 'not_mirrored'), []);
});

test('each kind is said once for a run’s screen, and plain phones and other screens are never findings', () => {
  const es = (n: number) => ({ ...seen('ana', 'Ana', { locale: 'es-ES' }, [t('app:id/add', 'Add item', 700)]), stepN: n });
  const other = seen('ana', 'Ana', { locale: 'es-ES' }, [t('app:id/add', 'Add item', 700)], 'bbbbbbbbbbbb');
  const found = crossCheck([PLAIN, es(4), es(9), other]);
  assert.deepEqual(found.map((f) => [f.screen, f.stepN]), [['aaaaaaaaaaaa', 4]], 'the other screen has no plain partner');
  assert.deepEqual(crossCheck([PLAIN, seen('crawl2', 'the crawler', {}, PLAIN.layout.texts)]), []);
});

test('a screen’s layout is kept only for a new screen, and only when asked; system texts are left out', () => {
  const xml = `<hierarchy>
    <node class="android.widget.TextView" text="Pantry" resource-id="app:id/title" bounds="[40,100][1040,200]" displayed="true"/>
    <node class="android.widget.TextView" text="12:30" resource-id="com.android.systemui:id/clock" bounds="[0,0][100,40]" displayed="true"/>
    <node class="android.widget.Button" text="" resource-id="app:id/icon" clickable="true" bounds="[40,300][140,400]" displayed="true"/>
  </hierarchy>`;
  const els = parseUiTree(xml);
  assert.deepEqual(layoutOf(els, W).texts, [{ id: 'app:id/title', text: 'Pantry', x: 40, y: 100, w: 1000, h: 100 }]);
  const kept = new SignalTracker('android', W, 420, { layout: true });
  assert.ok(kept.read(els).layout, 'a new screen keeps its layout');
  assert.equal(kept.read(els).layout, undefined, 'the same screen again does not');
  assert.equal(new SignalTracker('android', W, 420).read(els).layout, undefined, 'a task run keeps none');
});

test('coverage steering: a persona is told the way to the screens only the crawler reached, in the controls’ words', () => {
  const step = (n: number, screen: string, label: string | null) => ({
    n, screen, tool: label ? 'tap_element' : null, result: 'ok', size: W, screenshotUrl: null,
    target: label ? { text: label, label: null, id: null, x: 0, y: 0, width: 10, height: 10 } : null,
  });
  const runs: MapRun[] = [
    { id: 'c', who: 'Crawler', steps: [step(1, 'home00000000', 'Settings'), step(2, 'sett00000000', 'About'), step(3, 'abou00000000', null)] },
    { id: 'c2', who: 'Crawler', steps: [step(1, 'home00000000', 'Sign in'), step(2, 'sign00000000', null)] },
    { id: 'l', who: 'Layla', steps: [step(1, 'home00000000', 'Sign in'), step(2, 'sign00000000', null)] },
  ];
  const map = buildScreenMap(runs);
  const persona = (who: string) => who !== 'Crawler';
  assert.deepEqual(unreachedPaths(map, persona), ['tap “Settings”', 'tap “Settings”, then “About”']);
  // Nobody but personas: nothing to steer to.
  assert.deepEqual(unreachedPaths(buildScreenMap([runs[2]!]), persona), []);
  const prompt = exploreSystemPrompt('android', {
    persona: { name: 'Layla', about: 'Pharmacist', goal: 'Add an item' }, brief: 'explore', focus: null,
    unreached: unreachedPaths(map, persona),
  }, [], true, true);
  assert.match(prompt, /NOBODY HAS BEEN HERE YET[^]*- tap “Settings”, then “About”/);
  assert.doesNotMatch(exploreSystemPrompt('android', { persona: { name: 'L', about: '', goal: '' }, brief: 'explore', focus: null }, [], true, true),
    /NOBODY HAS BEEN HERE/);
});
