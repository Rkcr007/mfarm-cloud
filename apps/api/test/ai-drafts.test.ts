// Bug drafts (AI Explore E5.2, src/ai/drafts.ts): which findings become drafts, with no database.
// The drafting end to end, the queue and the decisions are in ai-runs.test.ts (E5.2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { draftMarkdown, planDrafts, stepLine, type FreshFinding } from '../src/ai/drafts.ts';

const SCREEN = 'aaaaaaaaaaaa';
const f = (id: string, title: string, evidence = 'text_found', o: Partial<FreshFinding> = {}): FreshFinding =>
  ({ id, title, screen: SCREEN, evidence, severity: 'major', ...o });

test('a problem with evidence becomes a draft; one with none never does on its own, but joins one that has it', () => {
  const plan = planDrafts([], [
    f('1', 'Checkout total is wrong', 'measured'),
    f('2', 'Feels slow somehow', 'none', { screen: 'bbbbbbbbbbbb' }),
    f('3', 'Checkout total ignores the coupon', 'none'),
  ]);
  assert.deepEqual(plan.attach, []);
  assert.deepEqual(plan.create, [{ lead: '1', members: ['1', '3'] }], JSON.stringify(plan));
});

test('the draft is written from its best evidence, whatever order the findings came in', () => {
  const plan = planDrafts([], [
    f('1', 'Profile photo upload hangs', 'screenshot', { severity: 'critical' }),
    f('2', 'Upload of the profile photo never ends', 'stuck', { severity: 'minor' }),
  ]);
  assert.equal(plan.create.length, 1);
  assert.equal(plan.create[0]!.lead, '2', 'stuck outranks a screenshot, whatever the severity');
});

test('a repeat joins its draft, every time: one finding stands for each draft, so a problem\'s own words stay rare', () => {
  // Four drafts the app has; the new run finds the first again.
  const existing = [
    { findingId: 'a', draftId: 'D1', title: 'Login button untranslated', screen: SCREEN },
    { findingId: 'b', draftId: 'D2', title: 'Cart badge overlaps the icon', screen: SCREEN },
    { findingId: 'c', draftId: 'D3', title: 'Settings toggle unlabeled', screen: 'cccccccccccc' },
    { findingId: 'd', draftId: 'D4', title: 'Search returns stale results', screen: 'dddddddddddd' },
  ];
  const plan = planDrafts(existing, [f('n', 'Login button untranslated')]);
  assert.deepEqual(plan, { attach: [{ findingId: 'n', draftId: 'D1' }], create: [] });
  // Why one per draft (drafts.ts reads them so): comparing every occurrence, the title's words are
  // in four of seven findings, no longer rare, and the third repeat would be drafted again.
  const everyOccurrence = [...existing, { findingId: 'a2', draftId: 'D1', title: 'Login button untranslated', screen: SCREEN },
    { findingId: 'a3', draftId: 'D1', title: 'Login button untranslated', screen: SCREEN }];
  assert.deepEqual(planDrafts(everyOccurrence, [f('n', 'Login button untranslated')]).attach, []);
});

test('the same words on another screen are not the same problem', () => {
  const plan = planDrafts([{ findingId: 'a', draftId: 'D1', title: 'Login button untranslated', screen: SCREEN }],
    [f('n', 'Login button untranslated', 'text_found', { screen: 'eeeeeeeeeeee' })]);
  assert.deepEqual(plan.attach, []);
  assert.deepEqual(plan.create, [{ lead: 'n', members: ['n'] }]);
});

test('a step in a reader\'s words; a report or a note is not a step to reproduce', () => {
  assert.equal(stepLine({ tool: 'tap_element', input: { index: 2 }, target: { text: 'Save', label: null, id: null } }), 'Tap “Save”');
  assert.equal(stepLine({ tool: 'type_text', input: { index: 1, text: '{{PIN}}' }, target: { text: null, label: 'PIN', id: null } }), 'Type “{{PIN}}” into “PIN”');
  assert.equal(stepLine({ tool: 'press_key', input: { key: 'back' } }), 'Press back');
  assert.equal(stepLine({ tool: 'scroll', input: { direction: 'down' } }), 'Scroll down');
  assert.equal(stepLine({ tool: 'report_issue', input: {} }), null);
  assert.equal(stepLine({ tool: 'record_try', input: {} }), null);
  assert.equal(stepLine(null), null);
});

test('what would be filed reads as an issue: title, evidence, steps, expected, actual', () => {
  const md = draftMarkdown({
    title: 'Total ignores the coupon', severity: 'major', evidence: 'measured', occurrences: 3, app: 'dev.example.shop',
    lead: { findingId: 'x', runId: 'r', step: 4, persona: 'Layla', expected: '₹90', actual: 'It reads “₹100”', evidenceDetail: 'Measured.', build: '2.1', device: 'Pixel 8', screenshotUrl: null },
    steps: [{ n: 1, words: 'Tap “Cart”' }, { n: 2, words: 'Type “SAVE10” into “Coupon”' }],
    seen: [{ findingId: 'x', runId: 'r', persona: 'Layla', build: '2.1', at: '' }, { findingId: 'y', runId: 's', persona: 'Ravi', build: '2.2', at: '' }],
  });
  assert.equal(md, [
    '## Total ignores the coupon', '',
    '**Severity:** major · **Evidence:** measured on the screen · **Seen:** 3 times',
    '**App:** dev.example.shop 2.1 · **Device:** Pixel 8 · **Persona:** Layla',
    '**Builds:** 2.1, 2.2', '',
    '### Steps', '1. Tap “Cart”', '2. Type “SAVE10” into “Coupon”', '',
    '### Expected', '₹90', '', '### Actual', 'It reads “₹100”', '', '_Evidence: Measured._', '',
    '_Drafted by an MFARM exploration and approved by a person._',
  ].join('\n'));
});

test('a nightly mission says what it drafted, and says nothing when it drafted nothing', async () => {
  const { draftWords } = await import('../src/missions/explore.ts');
  assert.equal(draftWords({ new: 0, repeats: 0, waiting: 0 }), '');
  assert.equal(draftWords(undefined), '', 'a mission from before E5.2 has no count');
  assert.equal(draftWords({ new: 1, repeats: 0, waiting: 1 }), ' 1 new bug draft; 1 waits for a person in Approvals.');
  assert.equal(draftWords({ new: 2, repeats: 3, waiting: 2 }), ' 2 new bug drafts, 3 found again; 2 wait for a person in Approvals.');
  assert.equal(draftWords({ new: 0, repeats: 2, waiting: 0 }), ' 2 found again; none waits for a person.');
});

test('what code measured, and what the farm kept, go on the draft as written; nothing measured adds nothing', () => {
  const base = {
    title: 'Settings icon has no name', severity: 'major', evidence: 'measured', occurrences: 1, app: 'dev.example.shop',
    lead: null, steps: [], seen: [],
  };
  const md = draftMarkdown({ ...base, kept: {
    sessionId: 's', recording: { id: 'v', url: '/v1/artifacts/v/blob', sizeBytes: 9 }, log: { id: 'l', url: '/v1/artifacts/l/blob', sizeBytes: 9 },
    crash: 'crash', fault: { exception: 'java.lang.NullPointerException', at: 'dev.example.shop.Cart.total' }, frozenMs: 8087,
    a11y: { unit: 'dp', min: 48, unnamed: [null, 'gear'], small: [{ name: 'Delete', w: 24, h: 24 }] },
  } });
  assert.match(md, /### Measured\n- Android: the app stopped\n- System log: `java\.lang\.NullPointerException` at `dev\.example\.shop\.Cart\.total`\n- The screen took 8\.1 s to respond\n- No name a screen reader can read: an unlabelled control, “gear”\n- Below 48 dp: “Delete” \(24×24\)/);
  assert.match(md, /_A recording and the system log of the session are kept in MFARM\._/);
  const none = draftMarkdown({ ...base, kept: { sessionId: null, recording: null, log: null, crash: null, fault: null, frozenMs: null, a11y: null } });
  assert.doesNotMatch(none, /Measured|kept in MFARM/);
});
