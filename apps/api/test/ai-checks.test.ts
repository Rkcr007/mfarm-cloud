/**
 * E4.1: checks on a route, and the verdicts `bug` / `fixed` (`ai/checks.ts`). Pure: no model, no device.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { UiElement } from '@mfarm/protocol';
import {
  carryChecks, checkFromFinding, guarded, holds, isChecks, judgeChecks, type CheckResult, type RouteCheck,
} from '../src/ai/checks.ts';

const el = (text: string): UiElement => ({
  index: 0, kind: 'TextView', text, label: null, id: null, x: 0, y: 0, width: 100, height: 40, clickable: false, focused: false,
});
const KNOWN: RouteCheck = { kind: 'not_visible', text: 'Pantry', observed: 'failed', finding: 'f-1' };
const GUARD: RouteCheck = { kind: 'visible', text: 'مخزن', observed: null, finding: null };
const res = (c: RouteCheck, held: boolean): CheckResult => ({ ...c, held });

test('a check holds by the words on the screen, case and spacing aside', () => {
  assert.equal(holds(KNOWN, [el('My  pantry')]), false, 'the English word is still there');
  assert.equal(holds(KNOWN, [el('مخزني')]), true);
  assert.equal(holds(GUARD, [el('مخزن')]), true);
  assert.equal(holds(GUARD, []), false);
});

test('the verdict: a broken guard is a regression; a known bug still there is `bug`; gone, `fixed`', () => {
  assert.equal(judgeChecks([res(GUARD, false), res(KNOWN, true)]).verdict, 'failed', 'a regression outranks a fix');
  const bug = judgeChecks([res(GUARD, true), res(KNOWN, false)]);
  assert.equal(bug.verdict, 'bug');
  assert.match(bug.summary, /The known bug is still there: “Pantry” is still on the screen/);
  const fixed = judgeChecks([res(GUARD, true), res(KNOWN, true)]);
  assert.equal(fixed.verdict, 'fixed');
  assert.match(fixed.summary, /Fixed: “Pantry” is not on the screen now holds; kept as a guard/);
  assert.equal(judgeChecks([res(GUARD, true)]).verdict, 'passed');
  assert.equal(judgeChecks([]).verdict, 'passed');
});

test('a fixed bug becomes a guard; a repair never drops a check or weakens a guard', () => {
  assert.deepEqual(guarded([KNOWN, GUARD], [res(KNOWN, true), res(GUARD, true)]), [{ ...KNOWN, observed: null }, GUARD]);
  assert.deepEqual(guarded([KNOWN], [res(KNOWN, false)]), [KNOWN], 'still a bug: unchanged');
  // The new version had no checks: the old ones are carried.
  assert.deepEqual(carryChecks([KNOWN, GUARD], []), [KNOWN, GUARD]);
  // A guard outranks a known bug for the same text, whichever version said which.
  assert.equal(carryChecks([{ ...KNOWN, observed: null }], [KNOWN])[0]!.observed, null);
  assert.equal(carryChecks([KNOWN], [{ ...KNOWN, text: ' pantry ', observed: null }])[0]!.observed, null);
  assert.equal(carryChecks([KNOWN], [{ ...KNOWN, kind: 'visible' }]).length, 2, 'another kind is another check');
});

test('a finding becomes a check only when it names text a screen can be searched for', () => {
  const crossEnglish = { id: 'f-2', evidence: 'measured', evidence_detail: 'cross:untranslated The same words…', actual: '“Pantry”, “Add item” are still in English.' };
  assert.deepEqual(checkFromFinding(crossEnglish), { kind: 'not_visible', text: 'Pantry', observed: 'failed', finding: 'f-2' });
  assert.equal(checkFromFinding(crossEnglish, [el('Add item')])!.text, 'Add item', 'the quote that was on the screen, when it is known');
  assert.ok(checkFromFinding({ id: 'f', evidence: 'text_found', evidence_detail: '“Totl” is on this screen.', actual: 'It says “Totl”' }));
  assert.equal(checkFromFinding({ id: 'f', evidence: 'measured', evidence_detail: 'cross:not_mirrored 3 of 4…', actual: '“Back” stays' }), null);
  assert.equal(checkFromFinding({ id: 'f', evidence: 'crash', evidence_detail: 'java.lang.X', actual: 'It crashed' }), null);
  assert.equal(checkFromFinding({ id: 'f', evidence: 'screenshot', evidence_detail: '', actual: 'It says “Totl”' }), null,
    'a quote nobody found on the screen is the model\'s word, not a check');
  assert.ok(isChecks([KNOWN, GUARD]));
  assert.equal(isChecks([{ kind: 'gone', text: 'x', observed: null }]), false);
});
