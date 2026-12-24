import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { hashTrace, toEcrTrace, toMaestroFlow, type EcrTrace } from '../src/ai/ecr.ts';
import type { ExportRun, ExportStep } from '../src/ai/export.ts';

/**
 * AN AI RUN AS AN EXPLORE-COMPILE-REPLAY TRACE AND A MAESTRO FLOW (AI Explore E4.6), checked against
 * ECR's own JSON schemas (test/fixtures/ecr, Apache-2.0, see NOTICE) and against the flow ECR's
 * compiler wrote for its own example trace.
 */

const fixture = (f: string) => readFileSync(new URL(`./fixtures/ecr/${f}`, import.meta.url), 'utf8');
const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
const traceSchema = ajv.compile(JSON.parse(fixture('trace.schema.json')));
const vocabulary = JSON.parse(fixture('mobile-maestro.vocabulary.schema.json'));
const actionSchema = ajv.compile({ $schema: vocabulary.$schema, ...vocabulary.properties.action });
const oracleSchema = ajv.compile({ $schema: vocabulary.$schema, ...vocabulary.properties.oracle });

/** Every problem ECR's schemas find in a trace, in words; empty when it is one ECR would accept. */
function problems(t: EcrTrace): string[] {
  const out: string[] = [];
  if (!traceSchema(t)) out.push(...traceSchema.errors!.map((e) => `trace${e.instancePath}: ${e.message}`));
  for (const s of t.steps) {
    if (!actionSchema(s.action)) out.push(`step ${s.id}: ${ajv.errorsText(actionSchema.errors)}`);
    for (const c of s.checkpoints) if (!oracleSchema(c.check)) out.push(`oracle ${c.id}: ${ajv.errorsText(oracleSchema.errors)}`);
  }
  return out;
}

const W = { width: 1080, height: 2400 };
const target = (o: Partial<{ id: string; text: string; label: string }>, unique = { id: true, label: true, text: true }) => ({
  kind: 'Button', id: o.id ?? null, text: o.text ?? null, label: o.label ?? null, x: 40, y: 400, width: 1000, height: 120, unique,
});
const step = (n: number, tool: string, input: Record<string, unknown>, t: ReturnType<typeof target> | null = null, result = 'ok'): ExportStep =>
  ({ n, phase: 'act', action: { tool, input, target: t, screen: W } as ExportStep['action'], result });

const RUN: ExportRun = {
  id: '0c0ffee0-1111-4222-8333-444455556666', prompt: 'Sign in with {{PIN}} and check the welcome', platform: 'android',
  region: 'lab', appRef: 'dev.mfarm.bench@latest', status: 'passed', summary: 'Signed in', evidence: 'Welcome back',
};
const STEPS: ExportStep[] = [
  step(1, 'tap_element', { index: 3 }, target({ id: 'dev.mfarm.bench:id/sign_in', text: 'Sign in' })),
  step(2, 'type_text', { index: 1, text: 'asha@example.test' }, target({ text: 'E-mail', id: 'dev.mfarm.bench:id/row' }, { id: false, label: false, text: true })),
  step(3, 'type_text', { text: '{{PIN}}', submit: true }),
  step(4, 'tap_point', { x: 540, y: 1210 }, target({}, { id: false, label: false, text: false })),
  step(5, 'scroll', { direction: 'down' }),
  step(6, 'press_key', { key: 'app_switch' }),
  step(7, 'tap_element', { index: 9 }, target({ text: 'Nowhere' }), 'failed: there is no element [9] on this screen'),
  step(8, 'press_key', { key: 'back' }),
  step(9, 'finish', { passed: true, summary: 'Signed in', expect: 'Welcome back (1)' }),
];
const WHO = { appPackage: 'dev.mfarm.bench', task: 'Sign in with {{PIN}} and check the welcome', startedAt: new Date('2026-12-24T09:00:00Z'), model: 'test-model', persona: null };

test('a passing run becomes a trace ECR’s own schemas accept: its taps by element, its keys, its check on the last step', () => {
  const { trace, dropped } = toEcrTrace(RUN, STEPS, WHO);
  assert.deepEqual(problems(trace), []);
  // The schemas do refuse: a wrong format, a point off the screen, a persona with no goal.
  assert.ok(problems({ ...trace, schema: 'ecr.trace/1' as never }).length);
  assert.ok(problems({ ...trace, steps: [{ id: 'x', action: { kind: 'tapOn', target: { point: '150%,19%' } }, checkpoints: [] }] }).length);
  assert.ok(problems({ ...trace, persona: { id: 'p', profile: 'x' } as never }).length);
  assert.equal(trace.schema, 'ecr.trace/0');
  assert.equal(trace.adapter.id, 'mobile-maestro');
  assert.deepEqual(trace.steps.map((s) => [s.id, s.action.kind]), [
    ['s0', 'launchApp'], ['s1', 'tapOn'], ['s2a', 'tapOn'], ['s2b', 'inputText'], ['s3', 'inputText'], ['s3c', 'pressKey'],
    ['s4', 'tapOn'], ['s5', 'swipe'], ['s8', 'pressKey'],
  ]);
  const at = (id: string) => trace.steps.find((s) => s.id === id)!.action as unknown as Record<string, unknown>;
  assert.deepEqual(at('s1').target, { id: 'dev.mfarm.bench:id/sign_in' }, 'a unique id first');
  assert.deepEqual(at('s2a').target, { text: 'E-mail' }, 'the row id is shared, so its text');
  assert.deepEqual(at('s4').target, { point: '50%,19%' }, 'nothing names it: the point, in percent');
  assert.equal(at('s5').direction, 'UP', 'to see what is below, the finger goes up');
  assert.equal(at('s8').key, 'Back');
  assert.deepEqual(trace.steps.at(-1)!.checkpoints, [{ id: 'verdict', check: { kind: 'visible', target: { text: 'Welcome back (1)' } } }]);
  assert.deepEqual(dropped, ['step 6: the app_switch key, which Maestro has not got']);
  assert.match(trace.provenance.agent!, /left out: step 6/);
  assert.equal(trace.provenance.model, 'test-model');
  assert.equal(trace.persona.id, 'mfarm-task');
});

test('typed values are written by name only: a secret is its own name, anything else a parameter of its step', () => {
  const { trace } = toEcrTrace(RUN, STEPS, WHO);
  assert.deepEqual(trace.params, [
    { name: 'TYPED_2', secret: false, description: 'What step 2 typed into E-mail' },
    { name: 'PIN', secret: true, description: 'The saved secret {{PIN}}' },
  ]);
  const both = JSON.stringify(trace) + toMaestroFlow(trace);
  assert.doesNotMatch(both, /asha@example\.test/, 'no typed value leaves the run');
  const flow = toMaestroFlow(trace);
  assert.match(flow, /# Run: maestro test -e TYPED_2=<value> -e PIN=<value> <this file>/);
  assert.match(flow, /- inputText: "\$\{PIN\}"\n- pressKey: Enter|- inputText: "\$\{PIN\}"/);
});

test('the Maestro flow: the app first, each step under its comment, a literal check escaped as Maestro’s regex needs, and the same bytes every time', () => {
  const { trace, dropped } = toEcrTrace(RUN, STEPS, WHO);
  const flow = toMaestroFlow(trace, dropped);
  assert.equal(flow, toMaestroFlow(structuredClone(trace), dropped), 'pure');
  assert.match(flow, /^# Compiled by MFARM from an AI run/);
  assert.match(flow, new RegExp(`# Trace hash: sha256:${hashTrace(trace)}`));
  assert.match(flow, /# Left out \(no Maestro command for it\): step 6/);
  assert.match(flow, /appId: dev\.mfarm\.bench\n/);
  assert.match(flow, /# Step s0: Open the app, as the run did\.\n- launchApp:\n {4}clearState: true/);
  assert.match(flow, /- tapOn:\n {4}id: "dev\.mfarm\.bench:id\/sign_in"/);
  assert.match(flow, /- tapOn:\n {4}point: "50%,19%"/);
  assert.match(flow, /- swipe:\n {4}direction: UP/);
  assert.match(flow, /# Step s8\n- back\n# Oracle verdict\n- assertVisible:\n {4}text: "Welcome back \\\\\(1\\\\\)"/);
});

test('given ECR’s own example trace, the flow body is the one ECR’s compiler wrote, line for line', () => {
  const ecrTrace = JSON.parse(fixture('anna-first-item-mobile.trace.json')) as EcrTrace;
  const ecrFlow = fixture('anna-first-item-mobile.flow.yaml');
  // MFARM records no hideKeyboard, so its compiler has no words for one: compare without that step.
  const trace = { ...ecrTrace, steps: ecrTrace.steps.filter((s) => s.id !== 's7') };
  const body = (f: string) => f.slice(f.indexOf('appId:'));
  const withoutS7 = body(ecrFlow).replace(/# Step s7:[^]*?(?=# Step s8)/, '');
  assert.equal(body(toMaestroFlow(trace)), withoutS7);
});

test('an exploration’s trace carries its persona as ECR does: who, their goal, their language and font', () => {
  const { trace } = toEcrTrace({ ...RUN, status: 'explored' }, STEPS, {
    ...WHO, persona: { id: 'builtin:layla', name: 'Layla', about: 'Pharmacist, 39. Reads Arabic.', goal: 'Add an item end to end.', settings: { locale: 'ar-EG', fontScale: 1.15 } },
  });
  assert.deepEqual(problems(trace), []);
  assert.deepEqual(trace.persona, {
    id: 'layla', profile: 'Pharmacist, 39. Reads Arabic.', goal: 'Add an item end to end.', locale: 'ar-EG',
    context: { platform: 'android', fontScale: 1.15 },
  });
  assert.deepEqual(trace.steps.at(-1)!.checkpoints, [], 'an exploration has no verdict to check');
});
