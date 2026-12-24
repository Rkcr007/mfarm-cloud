/**
 * E4.4: why a saved route's replay stopped, from what the hub already has (`ai/replay-stop.ts`).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { UiElement } from '@mfarm/protocol';
import {
  explainReplayStop, foregroundOf, publicReplayStop, publicStopWords, renamedElement, stopWords, type StopContext,
} from '../src/ai/replay-stop.ts';
import type { ActionTarget } from '../src/ai/agent.ts';
import { publicAiStep } from '../src/http/routes/shares.ts';

const el = (o: Partial<UiElement>): UiElement => ({
  index: 0, kind: 'Button', text: null, label: null, id: null, x: 390, y: 1160, width: 300, height: 100,
  clickable: true, focused: false, ...o,
});
const LOGIN_BUTTON: ActionTarget = {
  kind: 'Button', text: 'Log in', label: null, id: 'com.acme:id/login', x: 390, y: 1160, width: 300, height: 100,
  unique: { id: true, label: false, text: true },
};
const APP_XML = '<hierarchy><node package="com.acme" /><node package="com.acme" /><node package="com.android.systemui" /></hierarchy>';
const ctx = (o: Partial<StopContext>): StopContext => ({
  step: 3, why: 'missing', target: LOGIN_BUTTON, elements: [], xml: APP_XML, appId: 'com.acme', appState: 4, keyboard: false, ...o,
});

test('the package in front is the one most nodes belong to, system UI and keyboards aside', () => {
  assert.equal(foregroundOf(APP_XML), 'com.acme');
  const keyboard = '<n package="com.google.android.inputmethod.latin"/>'.repeat(9) + '<n package="com.acme"/>';
  assert.equal(foregroundOf(keyboard), 'com.acme', 'a keyboard has many nodes and is never "the app"');
  assert.equal(foregroundOf('<hierarchy/>'), null);
});

test('a reworded button is found again: by its id, or where it was when it has none', () => {
  assert.deepEqual(renamedElement(LOGIN_BUTTON, [el({ text: 'Sign in', id: 'com.acme:id/login' })]),
    { by: 'id', was: 'Log in', now: 'Sign in' });
  // New id and new words: the same kind of control in the same place.
  assert.deepEqual(renamedElement(LOGIN_BUTTON, [el({ text: 'Sign in', id: 'com.acme:id/sign_in', x: 400, width: 280 })]),
    { by: 'place', was: 'Log in', now: 'Sign in' });
  // Not a guess: a text field there, two buttons with the id, or a box far bigger are no rename.
  assert.equal(renamedElement(LOGIN_BUTTON, [el({ kind: 'EditText', text: 'Sign in' })]), undefined);
  assert.equal(renamedElement(LOGIN_BUTTON, [el({ text: 'A', id: 'com.acme:id/login' }), el({ text: 'B', id: 'com.acme:id/login', y: 1170 })]), undefined);
  assert.equal(renamedElement(LOGIN_BUTTON, [el({ text: 'Sign in', x: 0, y: 0, width: 1080, height: 2400 })]), undefined);
  assert.equal(renamedElement(LOGIN_BUTTON, [el({ text: 'Log in', id: 'com.acme:id/login' })]), undefined, 'the same name is not a rename');
});

test('the reason, most fundamental first: a dialog, a dead app, another app, then the screen itself', () => {
  const renamedScreen = [el({ text: 'Sign in', id: 'com.acme:id/login' })];
  assert.equal(explainReplayStop(ctx({ elements: [...renamedScreen, el({ id: 'android:id/aerr_close', text: 'Close app' })] })).kind, 'crash');
  assert.equal(explainReplayStop(ctx({ elements: [el({ id: 'android:id/aerr_wait', text: 'Wait' })] })).kind, 'anr');
  assert.equal(explainReplayStop(ctx({ elements: renamedScreen, appState: 1 })).kind, 'app_gone');
  assert.equal(explainReplayStop(ctx({ appState: 3 })).kind, 'other_app');
  const other = explainReplayStop(ctx({ xml: '<n package="com.android.chrome"/>', appState: null }));
  assert.equal(other.kind, 'other_app');
  assert.equal(other.foreground, 'com.android.chrome');
  assert.equal(other.app, 'unknown', 'a device that cannot say is "unknown", never a crash');
  const renamed = explainReplayStop(ctx({ elements: renamedScreen, keyboard: true }));
  assert.equal(renamed.kind, 'renamed', 'a rename explains more than the keyboard');
  assert.equal(explainReplayStop(ctx({ keyboard: true })).kind, 'keyboard');
  assert.equal(explainReplayStop(ctx({})).kind, 'missing');
  assert.equal(explainReplayStop(ctx({ why: 'failed' })).kind, 'failed');
  assert.equal(explainReplayStop(ctx({ why: 'not_expected', step: null, target: null })).kind, 'not_expected');
});

test('the owner reads the app\'s words; a share link reads only the kind and the step', () => {
  const stop = explainReplayStop(ctx({ elements: [el({ text: 'Sign in', id: 'com.acme:id/login' })] }));
  assert.match(stopWords(stop), /At step 3 the element is there under another name: “Log in” is now “Sign in” \(same id\)/);
  const pub = publicReplayStop(stop);
  assert.deepEqual(pub, { kind: 'renamed', step: 3, app: 'foreground', keyboard: false, renamedBy: 'id' });
  assert.doesNotMatch(JSON.stringify(pub) + publicStopWords(pub), /Log in|Sign in|com\.acme/);
  const away = explainReplayStop(ctx({ xml: '<n package="com.example.mail"/>' }));
  assert.match(stopWords(away), /another app was in front \(com\.example\.mail\)/);
  assert.doesNotMatch(publicStopWords(publicReplayStop(away)), /com\.example/);
  assert.match(stopWords(explainReplayStop(ctx({ why: 'not_expected', step: null, target: null }))), /^At the end of the route/);
});

test('a share link\'s step says why the route stopped, with none of the app\'s words or its package', () => {
  const stop = explainReplayStop(ctx({ elements: [el({ text: 'Sign in', id: 'com.acme:id/login' })] }));
  const step = publicAiStep({
    n: 4, phase: 'verify', thought: stopWords(stop), result: 'stopped', screenshot_sha256: null,
    action: { tool: 'replay_stopped', input: stop as unknown as Record<string, unknown> },
  }, false);
  assert.equal(step.tool, 'replay_stopped');
  assert.equal(step.input.kind, 'renamed');
  assert.match(step.thought ?? '', /At step 3 the element is there under another name\.$/);
  assert.doesNotMatch(JSON.stringify(step), /Log in|Sign in|com\.acme/);
});
