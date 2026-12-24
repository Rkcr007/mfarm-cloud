import { test } from 'node:test';
import assert from 'node:assert/strict';
import type Anthropic from '@anthropic-ai/sdk';
import { parseUiTree } from '@mfarm/protocol';
import {
  screenSignature, contentKey, a11yIssues, systemDialog, leavingExplained, SignalTracker, appFault, FROZEN_MS,
} from '../src/ai/signals.ts';
import {
  runAgent, LOOP_NOTICE, LOOP_STOP, type Device, type Model, type Sink, type StepRecord, type AgentTiming,
} from '../src/ai/agent.ts';

/**
 * WHAT A STEP SHOWS WITHOUT A MODEL (ADR-0064 §4, AI Explore E1.1–E1.3): the screen's signature,
 * novelty, the accessibility check and the crash signal — and the loop rule built on novelty.
 */

const SCREEN = { width: 1080, height: 2400 };
const node = (a: Record<string, string>) =>
  `<node ${Object.entries({ displayed: 'true', ...a }).map(([k, v]) => `${k}="${v}"`).join(' ')}/>`;
const xml = (...nodes: string[]) => `<hierarchy>${nodes.join('')}</hierarchy>`;
const tree = (...nodes: string[]) => parseUiTree(xml(...nodes));

const settings = (title: string, row1: string, row2: string) => tree(
  node({ class: 'android.widget.TextView', text: title, 'resource-id': 'com.acme:id/title', bounds: '[40,100][1040,200]' }),
  node({ class: 'android.widget.LinearLayout', 'resource-id': 'com.acme:id/row', clickable: 'true', bounds: '[40,300][1040,450]' }),
  node({ class: 'android.widget.TextView', text: row1, 'resource-id': 'android:id/title', bounds: '[60,320][1000,430]' }),
  node({ class: 'android.widget.LinearLayout', 'resource-id': 'com.acme:id/row', clickable: 'true', bounds: '[40,460][1040,610]' }),
  node({ class: 'android.widget.TextView', text: row2, 'resource-id': 'android:id/title', bounds: '[60,480][1000,590]' }),
  node({ class: 'android.widget.TextView', text: '12:04', 'resource-id': 'com.android.systemui:id/clock', bounds: '[20,10][120,60]' }),
);

// ---------------------------------------------------------------- the screen's signature

test('a screen keeps its signature in another language, with other data, and at another time', () => {
  const en = screenSignature(settings('Settings', 'Network', 'Display'), SCREEN);
  const de = screenSignature(settings('Einstellungen', 'Netzwerk', 'Anzeige'), SCREEN);
  assert.equal(en, de, 'the texts are not the screen');
  assert.match(en, /^[0-9a-f]{12}$/);
  const other = screenSignature(tree(
    node({ class: 'android.widget.EditText', 'resource-id': 'com.acme:id/email', clickable: 'true', bounds: '[40,400][1040,520]' }),
    node({ class: 'android.widget.EditText', 'resource-id': 'com.acme:id/password', clickable: 'true', bounds: '[40,560][1040,680]' }),
    node({ class: 'android.widget.Button', text: 'Log in', 'resource-id': 'com.acme:id/login', clickable: 'true', bounds: '[390,1160][690,1260]' }),
  ), SCREEN);
  assert.notEqual(en, other, 'a login is another screen');
});

test('a screen with no ids is known by its layout, not by its words', () => {
  const flutter = (a: string, b: string) => tree(
    node({ class: 'android.view.View', 'content-desc': a, clickable: 'true', bounds: '[40,300][1040,450]' }),
    node({ class: 'android.view.View', 'content-desc': b, clickable: 'true', bounds: '[40,1500][1040,1650]' }),
  );
  assert.equal(screenSignature(flutter('Send', 'Receive'), SCREEN), screenSignature(flutter('Senden', 'Empfangen'), SCREEN));
  const moved = tree(
    node({ class: 'android.view.View', 'content-desc': 'Send', clickable: 'true', bounds: '[40,300][1040,450]' }),
    node({ class: 'android.view.View', 'content-desc': 'Receive', clickable: 'true', bounds: '[40,300][1040,460]' }),
    node({ class: 'android.widget.EditText', 'content-desc': 'Name', clickable: 'true', bounds: '[40,900][1040,1000]' }),
  );
  assert.notEqual(screenSignature(flutter('Send', 'Receive'), SCREEN), screenSignature(moved, SCREEN));
});

test('content changes with the rows a scroll reveals; the status bar clock is not content', () => {
  assert.notEqual(contentKey(settings('Settings', 'Network', 'Display')), contentKey(settings('Settings', 'Sound', 'Storage')));
  const at = (clock: string) => contentKey(tree(
    node({ class: 'android.widget.TextView', text: 'Settings', bounds: '[40,100][1040,200]' }),
    node({ class: 'android.widget.TextView', text: clock, 'resource-id': 'com.android.systemui:id/clock', bounds: '[20,10][120,60]' }),
  ));
  assert.equal(at('12:04'), at('12:05'));
});

// ---------------------------------------------------------------- the accessibility check

const icon = (a: Record<string, string>) => node({ class: 'android.widget.ImageButton', clickable: 'true', ...a });

test('an icon with no name is flagged; an id is not a name; a row named by its text inside is fine', () => {
  const a = a11yIssues(tree(
    icon({ 'resource-id': 'com.acme:id/share', bounds: '[900,300][1032,432]' }),
    node({ class: 'android.widget.LinearLayout', clickable: 'true', bounds: '[40,600][1040,760]' }),
    node({ class: 'android.widget.TextView', text: 'Display', bounds: '[80,640][900,720]' }),
    icon({ 'content-desc': 'Search', bounds: '[700,300][832,432]' }),
  ), SCREEN, 'android', 420);
  assert.ok(a);
  assert.equal(a.unnamed.length, 1, JSON.stringify(a.unnamed));
  assert.equal(a.unnamed[0]!.name, 'com.acme:id/share', 'listed by its id so a person can find it');
  assert.equal(a.small.length, 0, '132 px at 420 dpi is 50 dp: big enough');
});

test('touch targets are measured in dp from the density: 100 px is 38 dp at 420 dpi, and 57 dp at 280', () => {
  const screen = tree(icon({ 'content-desc': 'Close', bounds: '[500,500][600,600]' }));
  const small = a11yIssues(screen, SCREEN, 'android', 420);
  assert.equal(small?.small.length, 1);
  assert.deepEqual(small?.small[0]!.size, { w: 38, h: 38 });
  assert.equal(small?.small[0]!.name, 'Close');
  assert.equal(small?.unit, 'dp');
  assert.equal(small?.min, 48);
  assert.equal(a11yIssues(screen, SCREEN, 'android', 280), undefined, 'the same pixels on a lower-density screen are big enough');
  assert.equal(a11yIssues(screen, SCREEN, 'android', null), undefined, 'with no density, Android sizes are not judged');
});

test('iOS is judged in points against 44', () => {
  const a = a11yIssues(parseUiTree('<XCUIElementTypeApplication><XCUIElementTypeButton type="XCUIElementTypeButton" '
    + 'label="Close" x="300" y="300" width="30" height="30" visible="true"/></XCUIElementTypeApplication>'), { width: 390, height: 844 }, 'ios', null);
  assert.equal(a?.unit, 'pt');
  assert.deepEqual(a?.small[0]!.size, { w: 30, h: 30 });
});

test('what is not the app’s to fix is not judged: the screen’s edge, system UI, a whole-screen container', () => {
  assert.equal(a11yIssues(tree(
    icon({ bounds: '[0,500][40,540]' }),
    icon({ 'resource-id': 'com.android.systemui:id/back', bounds: '[300,2250][400,2350]' }),
    node({ class: 'android.widget.FrameLayout', clickable: 'true', bounds: '[10,10][1070,2390]' }),
  ), SCREEN, 'android', 420), undefined);
});

// ---------------------------------------------------------------- crash and ANR

test('the system’s own dialogs are known by their ids, never by their words', () => {
  assert.equal(systemDialog(tree(node({ class: 'android.widget.Button', text: 'Close app', 'resource-id': 'android:id/aerr_close', clickable: 'true', bounds: '[40,900][1040,1000]' }))), 'crash');
  assert.equal(systemDialog(tree(node({ class: 'android.widget.Button', text: 'Wait', 'resource-id': 'android:id/aerr_wait', clickable: 'true', bounds: '[40,900][1040,1000]' }))), 'anr');
  assert.equal(systemDialog(tree(node({ class: 'android.widget.TextView', text: 'Acme has stopped', bounds: '[40,900][1040,1000]' }))), null,
    'an app can print those words itself');
});

test('the app gone after a tap is a crash; after Home or Back it is not, and in the background it is only left', () => {
  const t = new SignalTracker('android', SCREEN, 420);
  const screen = settings('Settings', 'Network', 'Display');
  assert.equal(t.read(screen, 1, false).crash, 'gone');
  assert.equal(t.read(screen, 1, leavingExplained([{ tool: 'press_key', input: { key: 'home' } }])).crash, undefined);
  assert.equal(t.read(screen, 1, leavingExplained([{ tool: 'press_key', input: { key: 'back' } }])).crash, undefined);
  assert.equal(t.read(screen, 1, leavingExplained([{ tool: 'launch_app', input: { app_id: 'x' } }])).crash, undefined);
  const left = t.read(screen, 3, false);
  assert.equal(left.crash, undefined);
  assert.equal(left.app, 'background');
  assert.equal(t.read(screen, 4, false).crash, undefined);
  assert.equal(t.read(screen, null, false).crash, undefined, 'a state that could not be read is not a crash');
});

test('novelty is per run: the same content twice is not fresh', () => {
  const t = new SignalTracker('android', SCREEN, 420);
  assert.equal(t.read(settings('Settings', 'Network', 'Display')).fresh, true);
  assert.equal(t.read(settings('Settings', 'Network', 'Display')).fresh, false);
  assert.equal(t.read(settings('Settings', 'Sound', 'Storage')).fresh, true);
});

// ---------------------------------------------------------------- in the loop

const FAST: AgentTiming = { pollMs: 1, maxMs: 5, afterActionMs: 0, expectMs: 5, focusMs: 0 };

const LIST = xml(
  node({ class: 'android.widget.TextView', text: 'Inbox', 'resource-id': 'com.acme:id/title', bounds: '[40,100][1040,200]' }),
  node({ class: 'android.widget.Button', text: 'Refresh', 'resource-id': 'com.acme:id/refresh', clickable: 'true', bounds: '[40,300][1040,450]' }),
  node({ class: 'android.widget.Button', text: 'Compose', 'resource-id': 'com.acme:id/compose', clickable: 'true', bounds: '[40,500][1040,650]' }),
  node({ class: 'android.widget.ImageButton', 'resource-id': 'com.acme:id/more', clickable: 'true', bounds: '[900,1000][980,1080]' }),
);

function phone(screen: string, state: () => 0 | 1 | 2 | 3 | 4 | null = () => 4): Device & { taps: number } {
  const p = {
    platform: 'android' as const,
    taps: 0,
    async screenshot() { return 'iVBORw0KGgo='; },
    async source() { return screen; },
    async size() { return SCREEN; },
    async tap() { p.taps++; },
    async typeText() {},
    async swipe() {},
    async pressKey() {},
    async launchApp() {},
    async appState() { return state(); },
  };
  return p;
}

/** A model that taps Refresh, which changes nothing, for as long as it is asked. */
function tapsForever(): Model & { prompts: string[] } {
  const prompts: string[] = [];
  const m = (async (params: Anthropic.Beta.MessageCreateParamsNonStreaming) => {
    const content = params.messages[0]!.content as Array<{ type: string; text?: string }>;
    prompts.push(content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'));
    return {
      id: `m${prompts.length}`, type: 'message', role: 'assistant', model: params.model,
      content: [{ type: 'tool_use', id: `t${prompts.length}`, name: 'tap_element', input: { index: 1, why: 'refresh' } }],
      stop_reason: 'tool_use', stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    } as unknown as Anthropic.Beta.BetaMessage;
  }) as Model & { prompts: string[] };
  m.prompts = prompts;
  return m;
}

function sink(): Sink & { steps: StepRecord[] } {
  const steps: StepRecord[] = [];
  return { steps, async beforeStep() { return null; }, async record(s) { steps.push(s); } };
}

test('a run that sees nothing new is told so, then stopped as looped — without paying for another call', async () => {
  const model = tapsForever();
  const s = sink();
  const out = await runAgent({ task: 'Find the archive', profile: 'flash', device: phone(LIST), sink: s, model, modelId: 'm', timing: FAST, stepCap: 40 });
  assert.equal(out.status, 'error');
  assert.equal('reason' in out && out.reason, 'looped', JSON.stringify(out));
  // The first screen is new; each turn after it shows the same screen again.
  assert.equal(model.prompts.length, LOOP_STOP, 'the call that would have been the 13th was never made');
  const told = model.prompts.findIndex((p) => /going round in circles/.test(p));
  assert.equal(told, LOOP_NOTICE, `told on the turn after ${LOOP_NOTICE} stale ones`);
  assert.doesNotMatch(model.prompts[LOOP_NOTICE - 1]!, /going round in circles/, 'not before');
});

test('every recorded step carries its screen’s signals: signature, novelty and the a11y check', async () => {
  const s = sink();
  await runAgent({ task: 'x', profile: 'flash', device: phone(LIST), sink: s, model: tapsForever(), modelId: 'm', timing: FAST, stepCap: 2, density: 420 });
  assert.ok(s.steps.length >= 2);
  const [first, second] = s.steps;
  assert.match(first!.signals!.screen, /^[0-9a-f]{12}$/);
  assert.equal(first!.signals!.fresh, true);
  assert.equal(second!.signals!.fresh, false);
  assert.equal(first!.signals!.screen, second!.signals!.screen);
  assert.equal(first!.signals!.a11y?.unnamed.length, 1, 'the unnamed "more" icon');
  assert.equal(first!.signals!.a11y?.small[0]!.name, 'com.acme:id/more', '80 px at 420 dpi is 30 dp');
});

test('the app gone after a tap marks the step that saw it; with no app named nothing is asked', async () => {
  let taps = 0;
  const device = phone(LIST, () => (taps > 0 ? 1 : 4));
  const tap = device.tap.bind(device);
  device.tap = async (x, y) => { taps++; await tap(x, y); };
  const s = sink();
  await runAgent({ task: 'x', profile: 'flash', device, sink: s, model: tapsForever(), modelId: 'm', timing: FAST, stepCap: 2, appId: 'com.acme' });
  assert.equal(s.steps[0]!.signals!.crash, undefined, 'the first screen, before any tap');
  assert.equal(s.steps[1]!.signals!.crash, 'gone');

  let asked = 0;
  const quiet = phone(LIST, () => { asked++; return 1; });
  await runAgent({ task: 'x', profile: 'flash', device: quiet, sink: sink(), model: tapsForever(), modelId: 'm', timing: FAST, stepCap: 2 });
  assert.equal(asked, 0, 'no app under test, no state read');
});

/**
 * The shape logcat had on the farm when the benchmark's sign-up crashed (E0.3), with a made-up app: on
 * Android 17 Cuttlefish there was no dialog, and the app was running again a second later.
 */
const CRASH_LOG = [
  '12-24 00:25:47.101  886  1833 I ActivityManager: Process android.process.media (pid 1805) has died: cch CEM',
  '12-24 00:25:47.248  3194  3194 E AndroidRuntime: FATAL EXCEPTION: main',
  '12-24 00:25:47.248  3194  3194 E AndroidRuntime: Process: com.acme, PID: 3194',
  '12-24 00:25:47.248  3194  3194 E AndroidRuntime: java.lang.StringIndexOutOfBoundsException: length=0; index=0 for jane@example.com',
  '12-24 00:25:47.248  3194  3194 E AndroidRuntime: \tat java.lang.String.charAt(Native Method)',
  '12-24 00:25:47.248  3194  3194 E AndroidRuntime: \tat com.acme.SignUpActivity.lambda$onCreate$0(SignUpActivity.java:30)',
  '12-24 00:25:47.248  3194  3194 E AndroidRuntime: \tat android.view.View.performClick(View.java:8077)',
  '12-24 00:25:47.283   886  1833 I ActivityManager: Process com.acme (pid 3194) has died: fg  TOP',
];

test('a crash is read from the system log: the exception and the app’s own frame, never its message', () => {
  const f = appFault(CRASH_LOG, 'com.acme');
  assert.deepEqual(f, { kind: 'crash', fault: { exception: 'java.lang.StringIndexOutOfBoundsException', at: 'SignUpActivity.java:30' } });
  assert.doesNotMatch(JSON.stringify(f), /example\.com|length=0/, 'the message may be the customer’s data');
  assert.equal(appFault(CRASH_LOG, 'com.other'), null, 'another app’s crash is not this app’s');
  assert.equal(appFault(CRASH_LOG.slice(0, 1).concat(CRASH_LOG.slice(7)), 'com.acme'), null, 'a process that died is not a crash');
  assert.deepEqual(
    appFault(['12-24 00:30:01.000   886   900 E ActivityManager: ANR in com.acme (com.acme/.MainActivity)'], 'com.acme'),
    { kind: 'anr', fault: { exception: 'ANR' } },
  );
  assert.deepEqual(
    appFault(['12-24 00:30:01.000  4100  4130 F libc    : Fatal signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x0 in tid 4130 (RenderThread), pid 4100 (com.acme)'], 'com.acme'),
    { kind: 'crash', fault: { exception: 'SIGSEGV' } },
  );
  assert.equal(appFault(['E AndroidRuntime: ANR in com.acme.beta (x)'], 'com.acme'), null, 'a package with the same prefix is another app');
});

test('the log’s crash outranks the app reading as running; a screen slow to read after an action is frozen', () => {
  const t = new SignalTracker('android', SCREEN, 420);
  const s = t.read(tree(), 4, false, { log: appFault(CRASH_LOG, 'com.acme'), readMs: 300 });
  assert.equal(s.crash, 'crash');
  assert.equal(s.fault?.exception, 'java.lang.StringIndexOutOfBoundsException');
  assert.equal(s.frozen, undefined);
  assert.equal(t.read(tree(), 4, false, { readMs: FROZEN_MS - 1 }).frozen, undefined);
  assert.equal(t.read(tree(), 4, false, { readMs: 8087.4 }).frozen, 8087);
});

test('in a run: a crash the log shows marks the step after the tap, and what the log held before the run is dropped', async () => {
  const device = phone(LIST);
  let reads = 0;
  const logs = [CRASH_LOG, [], CRASH_LOG.slice(1, 6)];
  (device as Device).logs = async () => logs[reads++] ?? [];
  const s = sink();
  await runAgent({ task: 'x', profile: 'flash', device, sink: s, model: tapsForever(), modelId: 'm', timing: FAST, stepCap: 2, appId: 'com.acme' });
  assert.equal(s.steps[0]!.signals!.crash, undefined, 'the crash before the run began is not this run’s');
  assert.equal(s.steps[1]!.signals!.crash, 'crash');
  assert.deepEqual(s.steps[1]!.signals!.fault, { exception: 'java.lang.StringIndexOutOfBoundsException', at: 'SignUpActivity.java:30' });
});

test('in a run: a screen that takes five seconds to read after a tap is recorded as frozen, with the wait', async () => {
  const device = phone(LIST);
  let slow = false;
  const source = device.source.bind(device);
  device.source = async () => {
    if (slow) { slow = false; await new Promise((r) => setTimeout(r, 5)); }
    return source();
  };
  const tap = device.tap.bind(device);
  device.tap = async (x, y) => { slow = true; await tap(x, y); };
  const realNow = performance.now.bind(performance);
  let skew = 0;
  // The clock jumps 6 s across the slow read: the test does not wait six real seconds.
  performance.now = () => realNow() + skew;
  const source2 = device.source;
  device.source = async () => { const was = slow; const x = await source2(); if (was) skew += 6000; return x; };
  try {
    const s = sink();
    await runAgent({ task: 'x', profile: 'flash', device, sink: s, model: tapsForever(), modelId: 'm', timing: FAST, stepCap: 2 });
    assert.equal(s.steps[0]!.signals!.frozen, undefined, 'the first screen follows no action');
    assert.ok((s.steps[1]!.signals!.frozen ?? 0) >= 6000, JSON.stringify(s.steps[1]!.signals));
  } finally {
    performance.now = realNow;
  }
});
