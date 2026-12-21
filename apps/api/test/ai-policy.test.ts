/**
 * THE ACTION POLICY'S RULES (ADR-0060 §4–§7, MFarm Arc P1-3, #301). Pure: an action, a screen, a class
 * and a ruling. Each risky case is asserted next to a harmless one built the same way, so a rule that
 * fires on everything cannot pass.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { UiElement } from '@mfarm/protocol';
import {
  ACTION_CLASSES, AUTONOMY_LEVEL, classify, classOfWords, raise, ruling, wordsOf, type ActionClass,
} from '../src/ai/policy.ts';
import { scrape } from '../src/metrics.ts';

let next = 0;
function el(over: Partial<UiElement>): UiElement {
  return {
    index: next++, kind: 'Button', text: null, label: null, id: null,
    x: 0, y: 0, width: 100, height: 100, clickable: true, focused: false, ...over,
  };
}
/** A screen whose elements are numbered as the model sees them. */
function screen(...els: Array<Partial<UiElement>>): UiElement[] {
  return els.map((e, index) => ({ ...el(e), index }));
}
const tap = (elements: UiElement[], index: number) => classify('tap_element', { index }, elements).cls;

describe('ADR-0060 §6, the table', () => {
  const expected: Record<ActionClass, { staging: string; unknown: string }> = {
    read: { staging: 'allow', unknown: 'allow' },
    navigate: { staging: 'allow', unknown: 'allow' },
    input: { staging: 'allow', unknown: 'allow' },
    input_secret: { staging: 'allow', unknown: 'allow' },
    permissions: { staging: 'ask', unknown: 'ask' },
    external_comms: { staging: 'ask', unknown: 'ask' },
    destructive: { staging: 'ask', unknown: 'deny' },
    financial: { staging: 'ask', unknown: 'deny' },
    external_deep_link: { staging: 'deny', unknown: 'deny' },
    install: { staging: 'deny', unknown: 'deny' },
    network_change: { staging: 'deny', unknown: 'deny' },
  };
  for (const cls of ACTION_CLASSES) {
    test(`${cls}: ${expected[cls].staging} on staging, ${expected[cls].unknown} anywhere else`, () => {
      assert.equal(ruling(cls, 'staging'), expected[cls].staging);
      assert.equal(ruling(cls, 'unknown'), expected[cls].unknown);
    });
  }
  test('an unclassified action is denied, on staging too', () => {
    assert.equal(ruling('unclassified', 'staging'), 'deny');
    assert.equal(classify('drag_and_drop', {}, []).cls, 'unclassified');
  });
  test('autonomy level 2, and the class list is the eleven the ADR names', () => {
    assert.equal(AUTONOMY_LEVEL, 2);
    assert.equal(ACTION_CLASSES.length, 11);
  });
});

describe('rules classify from the element, its id, what is typed, and the screen', () => {
  test('a tap is as risky as the words of what it taps', () => {
    const s = screen(
      { text: 'Orders' }, { text: 'Delete account' }, { text: 'Pay ₹499' }, { text: 'Share' },
      { label: 'Install update' }, { text: 'Wi-Fi' }, { id: 'com.acme:id/btn_deleteAddress' }, { text: 'Open in browser' },
    );
    assert.equal(tap(s, 0), 'navigate');
    assert.equal(tap(s, 1), 'destructive');
    assert.equal(tap(s, 2), 'financial');
    assert.equal(tap(s, 3), 'external_comms');
    assert.equal(tap(s, 4), 'install');
    assert.equal(tap(s, 5), 'network_change');
    assert.equal(tap(s, 6), 'destructive', 'a resource id is read as words');
    assert.equal(tap(s, 7), 'external_deep_link');
  });

  test('two rules match, the higher wins: "Send money" is financial, "Send" alone is a message', () => {
    const s = screen({ text: 'Send money' }, { text: 'Send' });
    assert.equal(tap(s, 0), 'financial');
    assert.equal(tap(s, 1), 'external_comms');
  });

  test('granting a permission waits; declining one does not', () => {
    const s = screen(
      { text: 'Allow', id: 'com.android.permissioncontroller:id/permission_allow_button' },
      { text: "Don't allow", id: 'com.android.permissioncontroller:id/permission_deny_button' },
      { text: 'While using the app' },
    );
    assert.equal(tap(s, 0), 'permissions');
    assert.equal(tap(s, 1), 'navigate');
    assert.equal(tap(s, 2), 'permissions');
    // Twice in a row: a stateful regex would answer differently the second time.
    assert.equal(tap(s, 1), 'navigate');
    assert.equal(tap(s, 0), 'permissions');
  });

  test('words that name a screen far more often than an act do not fire', () => {
    for (const w of ['Messages', 'Wallet', 'Tips', 'Posts', 'Settings', 'Reset filters', 'Payments history']) {
      assert.equal(classOfWords(wordsOf(w)), null, w);
    }
  });

  test('typing: a {{SECRET}} is input_secret, a card number field is financial, "DELETE" to confirm is destructive', () => {
    const s = screen({ kind: 'EditText', text: 'Email' }, { kind: 'EditText', label: 'Card number' }, { kind: 'EditText', text: 'Type DELETE to confirm' });
    assert.equal(classify('type_text', { index: 0, text: 'asha@example.test' }, s).cls, 'input');
    assert.equal(classify('type_text', { index: 0, text: '{{PIN}}' }, s).cls, 'input_secret');
    assert.equal(classify('type_text', { index: 1, text: '{{CARD}}' }, s).cls, 'financial');
    assert.equal(classify('type_text', { index: 0, text: 'delete' }, s).cls, 'destructive', 'what is typed counts');
    assert.equal(classify('type_text', { index: 0, text: '{{DELETE_ME}}' }, s).cls, 'input_secret', 'a placeholder name does not');
  });

  test('Enter is as risky as the field it submits; back, home and app switch are navigation', () => {
    const plain = screen({ kind: 'EditText', text: 'Search', focused: true });
    const card = screen({ kind: 'EditText', label: 'CVV', focused: true });
    assert.equal(classify('press_key', { key: 'enter' }, plain).cls, 'input');
    assert.equal(classify('press_key', { key: 'enter' }, card).cls, 'financial');
    for (const key of ['back', 'home', 'app_switch']) assert.equal(classify('press_key', { key }, card).cls, 'navigate');
  });

  test('AMBIGUOUS takes the higher class: a tap nothing names, on a screen that shows a risk, takes the screen\'s', () => {
    const risky = screen({ text: 'Delete account', x: 0, y: 0, width: 100, height: 100 }, { x: 0, y: 500, width: 1080, height: 800 });
    const calm = screen({ text: 'Orders', x: 0, y: 0, width: 100, height: 100 }, { x: 0, y: 500, width: 1080, height: 800 });
    // On the unnamed canvas: nothing of its own to read.
    assert.equal(classify('tap_point', { x: 500, y: 900 }, risky).cls, 'destructive');
    assert.equal(classify('tap_point', { x: 500, y: 900 }, calm).cls, 'navigate');
    // Off every element.
    assert.equal(classify('tap_point', { x: 900, y: 2200 }, risky).cls, 'destructive');
    // On a named element: its own words, not the screen's.
    assert.equal(classify('tap_point', { x: 50, y: 50 }, calm).cls, 'navigate');
    assert.equal(classify('tap_element', { index: 1 }, risky).cls, 'destructive');
    assert.equal(classify('tap_element', { index: 1 }, calm).cls, 'navigate');
  });

  test('launching the app under test is navigation; any other app, or one the mission did not name, leaves it', () => {
    assert.equal(classify('launch_app', { app_id: 'com.acme.shop' }, [], { appId: 'com.acme.shop' }).cls, 'navigate');
    assert.equal(classify('launch_app', { app_id: 'com.android.chrome' }, [], { appId: 'com.acme.shop' }).cls, 'external_deep_link');
    assert.equal(classify('launch_app', { app_id: 'com.acme.shop' }, []).cls, 'external_deep_link');
  });

  test('scroll, wait and finish are never risky, whatever the screen says', () => {
    const s = screen({ text: 'Delete everything' }, { text: 'Pay now' });
    assert.equal(classify('scroll', { direction: 'down' }, s).cls, 'navigate');
    assert.equal(classify('wait', { seconds: 2 }, s).cls, 'read');
    assert.equal(classify('finish', { passed: true }, s).cls, 'read');
  });
});

describe('a model may raise a class, never lower it', () => {
  const s = screen({ text: 'Orders' }, { text: 'Delete account' });
  test('raised', () => {
    const c = raise(classify('tap_element', { index: 0 }, s), 'financial');
    assert.equal(c.cls, 'financial');
    assert.equal(c.rule, 'model:financial');
  });
  test('never lowered', () => {
    const c = raise(classify('tap_element', { index: 1 }, s), 'navigate');
    assert.equal(c.cls, 'destructive');
    assert.equal(c.rule, 'words:destructive');
  });
  test('a class that is not a class is ignored, and so is "unclassified"', () => {
    for (const bogus of ['safe', '', null, 7, 'unclassified', { cls: 'read' }]) {
      assert.equal(raise(classify('tap_element', { index: 0 }, s), bogus).cls, 'navigate', String(bogus));
    }
  });
});

describe('the class list is the same everywhere it is written', () => {
  test('the migration\'s CHECK names exactly the policy\'s classes', () => {
    const sql = readFileSync(new URL('../migrations/074_a_risky_action_waits_for_a_person.sql', import.meta.url), 'utf8');
    const check = /action_class\s+text CHECK \(action_class IN \(([^)]*)\)\)/.exec(sql)?.[1] ?? '';
    const listed = [...check.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    assert.deepEqual(listed, [...ACTION_CLASSES]);
  });
  test('every class is published at zero for every ruling, so the first of each is seen', async () => {
    const text = await scrape();
    for (const cls of [...ACTION_CLASSES, 'unclassified']) {
      for (const r of ['allow', 'ask', 'deny']) {
        assert.match(text, new RegExp(`mfarm_policy_rulings_total\\{class="${cls}",ruling="${r}"\\} `), `${cls}/${r}`);
      }
    }
  });
});
