import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentTiming, Device, Sink, StepRecord } from '../src/ai/agent.ts';
import {
  CONTROLS_PER_SCREEN, ROBOT, controlKey, controlsOf, crawl, testValue,
} from '../src/ai/crawl.ts';
import type { AppState } from '../src/ai/signals.ts';
import { parseUiTree } from '@mfarm/protocol';

/**
 * THE CRAWLER (AI Explore E3.3): a robot that maps an app depth-first with no model, never taps what
 * the action policy would refuse, and hands the model only a form it could not get past. A phone of
 * five screens with a back stack, as a person's app would have; no database.
 */

const FAST: AgentTiming = { pollMs: 1, maxMs: 10, afterActionMs: 0, expectMs: 10, focusMs: 0 };
const APP = 'dev.mfarm.crawl.bench';

const node = (a: Record<string, string>) =>
  `<node ${Object.entries({ displayed: 'true', ...a }).map(([k, v]) => `${k}="${v}"`).join(' ')}/>`;
const id = (s: string) => `${APP}:id/${s}`;
const button = (rid: string, text: string, y: number) =>
  node({ class: 'android.widget.Button', 'resource-id': id(rid), text, clickable: 'true', bounds: `[40,${y}][1040,${y + 100}]` });
const label = (rid: string, text: string, y: number) =>
  node({ class: 'android.widget.TextView', 'resource-id': id(rid), text, bounds: `[40,${y}][1040,${y + 100}]` });
const field = (rid: string, text: string, y: number) =>
  node({ class: 'android.widget.EditText', 'resource-id': id(rid), text, clickable: 'true', focusable: 'true', bounds: `[40,${y}][1040,${y + 100}]` });
const xml = (...nodes: string[]) => `<hierarchy>${nodes.join('')}</hierarchy>`;

const SCREENS: Record<string, string> = {
  home: xml(label('home_title', 'Pantry', 100), button('open_settings', 'Settings', 300),
    button('open_login', 'Sign in', 500), button('delete', 'Delete account', 700)),
  settings: xml(label('settings_title', 'Settings', 100), button('dark', 'Dark theme', 300),
    button('about', 'About', 500), button('crash', 'Export backup', 700)),
  about: xml(label('about_title', 'About', 100), label('about_version', 'Version 1.0', 300), label('about_legal', 'Made up', 500)),
  login: xml(label('login_title', 'Sign in', 100), field('email', 'E-mail', 300), field('password', 'Password', 500),
    button('submit', 'Log in', 700)),
  welcome: xml(label('welcome_title', 'Welcome', 100), button('start', 'Start', 300), label('welcome_note', 'Hello', 500)),
};

/** Which control leads where; a control not listed leaves the screen as it was. */
const LINKS: Record<string, Record<string, string>> = {
  home: { Settings: 'settings', 'Sign in': 'login', 'Delete account': 'about' },
  settings: { About: 'about' },
  welcome: {},
};

interface Bench extends Device {
  stack: string[]; state: AppState; typed: Array<[string, string]>; tapped: string[]; keys: string[]; launches: number;
}

/** `crashOn`: the control that kills the app (it is restarted, as the farm does, only by launch_app). */
function bench(crashOn: string | null = null): Bench {
  const at = () => b.stack.at(-1)!;
  const elementsHere = () => parseUiTree(SCREENS[at()]!);
  let focused: string | null = null;
  const b: Bench = {
    platform: 'android', stack: ['home'], state: 4, typed: [], tapped: [], keys: [], launches: 0,
    async screenshot() { return Buffer.from(`shot-${at()}`).toString('base64'); },
    async source() { return b.state === 4 ? SCREENS[at()]! : xml(label('launcher', 'Launcher', 100)); },
    async size() { return { width: 1080, height: 2400 }; },
    async tap(x, y) {
      const el = elementsHere().find((e) => x >= e.x && x <= e.x + e.width && y >= e.y && y <= e.y + e.height);
      if (!el) return;
      const name = el.text ?? '';
      b.tapped.push(name);
      if (el.kind.includes('EditText')) { focused = name; return; }
      if (name === crashOn) { b.state = 1; return; }
      const to = LINKS[at()]?.[name];
      if (to) b.stack.push(to);
    },
    async typeText(t) { b.typed.push([focused ?? '?', t]); },
    async swipe() {},
    async pressKey(k) {
      b.keys.push(k);
      if (k !== 'back') return;
      if (b.stack.length > 1) b.stack.pop();
      else b.state = 3;
    },
    async launchApp() { b.launches += 1; b.state = 4; b.stack = ['home']; },
    async appState() { return b.state; },
  };
  return b;
}

function sink(stopAt: number | null = null): Sink & { steps: StepRecord[] } {
  const steps: StepRecord[] = [];
  return {
    steps,
    async beforeStep(n) { return stopAt !== null && n >= stopAt ? 'cancelled' : null; },
    async record(s) { steps.push(s); },
  };
}

test('the robot alone maps the app depth-first, fills each form once, and leaves alone what the policy would refuse', async () => {
  const phone = bench();
  const s = sink();
  const out = await crawl({ device: phone, sink: s, appId: APP, timing: FAST });

  assert.equal(out.status, 'explored');
  assert.equal(out.reason, null, out.summary);
  // home, settings, about and login.
  assert.equal(out.stats.screens, 4);
  assert.ok(!phone.tapped.includes('Delete account'), 'a destructive control is never tapped');
  assert.deepEqual(out.stats.skipped, [{ words: 'Delete account', cls: 'destructive' }]);
  // Depth first: Settings is opened and its About visited before Sign in on the first screen.
  assert.ok(phone.tapped.indexOf('About') < phone.tapped.indexOf('Sign in'), phone.tapped.join(' > '));
  // Each field once, with a value of its kind and never a real one.
  assert.deepEqual(phone.typed, [['E-mail', 'explorer@example.test'], ['Password', 'Mfarm-test-42']]);
  // The login form went nowhere and nobody could help: it is said, not hidden.
  assert.deepEqual(out.stats.stalled, ['Sign in · E-mail']);
  assert.match(out.summary, /reached 4 screens/);
  assert.match(out.summary, /Not got past: “Sign in · E-mail”/);
  assert.match(out.summary, /Not tapped, by the action policy: “Delete account” \(destructive\)/);
  assert.match(out.summary, /Every control it found was tried/);
  // Every step the robot's, none billed; the last one says where it ended, for the screen map.
  assert.ok(s.steps.every((x) => x.model === ROBOT && !x.billed && x.usage.input === 0));
  assert.deepEqual(s.steps.map((x) => x.n), s.steps.map((_, i) => i + 1));
  assert.equal(s.steps.at(-1)!.action, null);
  assert.ok(s.steps.every((x) => x.signals?.screen), 'each step carries the screen it was on');
  const tap = s.steps.find((x) => x.action?.tool === 'tap_element')!;
  assert.equal(tap.action!.policy!.class, 'navigate');
  assert.equal(tap.action!.target!.text, 'Settings', 'a tap names what it landed on, as the map reads it');
  assert.equal(out.steps, s.steps.length);
});

test('a form the robot cannot get past is handed to the model, whose calls are counted apart, and the crawl goes on from where it got to', async () => {
  const phone = bench();
  const s = sink();
  const offsets: number[] = [];
  const out = await crawl({
    device: phone, sink: s, appId: APP, timing: FAST,
    async help(offset) {
      offsets.push(offset);
      assert.equal(phone.stack.at(-1), 'login', 'the model is handed the stalled form');
      // As the runner's would: steps numbered after the crawl's own, one billed call.
      await s.record({ ...s.steps.at(-1)!, n: offset + 1, model: 'test-model', billed: true, action: { tool: 'type_text', input: { text: 'x' } } });
      await s.record({ ...s.steps.at(-1)!, n: offset + 2, model: 'test-model', billed: false, action: { tool: 'tap_element', input: { index: 3 } } });
      phone.stack.push('welcome');
      return { steps: 2, calls: 1 };
    },
  });
  assert.equal(offsets.length, 1);
  assert.deepEqual([out.stats.handed, out.stats.passed, out.stats.modelCalls, out.stats.modelSteps], [1, 1, 1, 2]);
  assert.deepEqual(out.stats.stalled, []);
  assert.ok(phone.tapped.includes('Start'), 'the screen past the form is crawled too');
  assert.equal(out.stats.screens, 5);
  assert.deepEqual(s.steps.map((x) => x.n), s.steps.map((_, i) => i + 1), 'one numbering for robot and model steps');
  assert.match(out.summary, /handed 1 form it could not get past to the model \(1 call, 1 got past\)/);
});

test('a crash the robot causes is a finding with code’s evidence, and the app is brought back', async () => {
  const phone = bench('Export backup');
  const s = sink();
  const out = await crawl({ device: phone, sink: s, appId: APP, timing: FAST });
  assert.equal(out.findings, 1);
  const f = s.steps.find((x) => x.action?.tool === 'report_issue')!;
  assert.equal(f.result, 'reported');
  assert.equal(f.action!.evidence!.evidence, 'crash');
  assert.match(String(f.action!.input.title), /stopped after tapping “Export backup”/);
  assert.equal(f.action!.input.severity, 'critical');
  const settings = s.steps.find((x) => x.action?.tool === 'tap_element' && x.action.target?.text === 'Export backup')!;
  assert.equal(f.signals!.screen, settings.signals!.screen, 'the finding is anchored to the screen the tap was made on');
  assert.ok(phone.launches >= 1);
  assert.match(out.summary, /crashed the app 1 time/);
});

test('the crawl stops at its step limit, and when the sink says so', async () => {
  const capped = await crawl({ device: bench(), sink: sink(), appId: APP, timing: FAST, stepCap: 4 });
  assert.equal(capped.reason, 'step_cap');
  assert.equal(capped.stats.robotSteps, 4);
  assert.match(capped.summary, /step limit/);
  const stopped = await crawl({ device: bench(), sink: sink(3), appId: APP, timing: FAST });
  assert.equal(stopped.reason, 'cancelled');
  assert.equal(stopped.stats.robotSteps, 2);
});

test('the robot’s values, and what it counts as a control', () => {
  const v = (text: string) => testValue({ id: null, label: null, text });
  assert.deepEqual(['Email address', 'PIN', 'Password', 'Mobile number', 'Website', 'Quantity', 'Full name', 'Notes'].map(v),
    ['explorer@example.test', '424242', 'Mfarm-test-42', '5550100', 'https://example.test', '3', 'Asha Tester', 'test']);
  const many = parseUiTree(xml(...Array.from({ length: 30 }, (_, i) => button(`row${i}`, `Row ${i}`, 100 + i * 70))));
  assert.equal(controlsOf(many, { width: 1080, height: 2400 }).length, CONTROLS_PER_SCREEN);
  const login = parseUiTree(SCREENS.login!);
  assert.deepEqual(controlsOf(login, { width: 1080, height: 2400 }), [`Button|${id('submit')}||Log in`], 'a field is filled, not tapped');
  const bare = { index: 0, kind: 'ImageView', text: null, label: null, id: null, x: 0, y: 0, width: 108, height: 100, clickable: true, focused: false };
  assert.equal(controlKey(bare, { width: 1080, height: 2400 }), 'ImageView@0,0');
});
