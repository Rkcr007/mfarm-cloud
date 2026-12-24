import { createHash } from 'node:crypto';
import type { ActionTarget } from './agent.ts';
import type { ExportRun, ExportStep } from './export.ts';
import { secretParts } from './vault.ts';

/**
 * AN AI RUN AS AN EXPLORE-COMPILE-REPLAY TRACE, AND AS A MAESTRO FLOW (ADR-0064 §5.5, AI Explore E4.6).
 *
 * A C9 export for a team that wants a file it owns: the run's route written as an ECR trace
 * (`ecr.trace/0`, the `mobile-maestro` adapter's vocabulary), and that trace compiled to a Maestro
 * flow the way ECR's own compiler does. Export only: Maestro drives a phone over `adb`, which MFARM's
 * devices do not give out.
 *
 * TYPED VALUES BY NAME ONLY. A trace carries no value anybody typed: a secret is its own name
 * (`{{PIN}}` → the secret parameter PIN), and every other value is a parameter named for its step,
 * supplied when the flow is run. A trace that held the e-mail address a run typed would be a leak with
 * a schema.
 *
 * The trace format and the Maestro compilation are adapted from Explore-Compile-Replay (Apache-2.0,
 * see NOTICE). The tests validate what this writes against ECR's own JSON schemas.
 */

export const ECR_TRACE_SCHEMA = 'ecr.trace/0';
export const ECR_ADAPTER = 'mobile-maestro';

type Text = string | { param: string };
type Selector = { id: string } | { text: Text } | { point: string };
export type EcrAction =
  | { kind: 'launchApp'; appId: string; clearState?: boolean }
  | { kind: 'tapOn'; target: Selector }
  | { kind: 'inputText'; text: Text }
  | { kind: 'pressKey'; key: 'Enter' | 'Back' | 'Home' }
  | { kind: 'swipe'; direction: 'UP' | 'DOWN' | 'LEFT' | 'RIGHT' };
export type EcrOracle = { kind: 'visible' | 'notVisible'; target: { id: string } | { text: Text } };
export interface EcrCheckpoint { id: string; check: EcrOracle; observed?: 'failed' }
export interface EcrStep {
  id: string; intent?: string; action: EcrAction; checkpoints: EcrCheckpoint[];
  evidence?: { screen?: string; point?: [number, number]; size?: [number, number]; bounds?: [number, number, number, number] };
}
export interface EcrParam { name: string; secret: boolean; description?: string }
export interface EcrTrace {
  schema: typeof ECR_TRACE_SCHEMA;
  id: string;
  adapter: { id: string };
  persona: { id: string; profile: string; goal: string; locale?: string; context?: Record<string, unknown> };
  params: EcrParam[];
  invariants: EcrCheckpoint[];
  steps: EcrStep[];
  provenance: { exploredAt: string; agent?: string; model?: string };
}

/** Who ran it, as ECR's persona: a persona's snapshot, or the task. */
export interface EcrWho {
  persona?: { id?: string; name?: string; about?: string; goal?: string; settings?: { locale?: string; fontScale?: number } } | null;
  /** The app's package, for the launch every mobile trace starts with. */
  appPackage: string;
  /** The task, masked as the run page shows it. */
  task: string;
  startedAt: Date | null;
  model: string | null;
}

const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const paramName = (n: string) => (PARAM_NAME.test(n) ? n : `S_${n.replace(/[^A-Za-z0-9_]/g, '_')}`);

/** The element a step landed on, as a selector: a unique id, a unique text, a unique label, else the point. */
function selectorFor(t: ActionTarget | null | undefined, screen: { width: number; height: number } | null): Selector | null {
  if (!t) return null;
  const usable = (k: 'id' | 'label' | 'text') => Boolean(t[k]) && (t.unique ? t.unique[k] : true);
  if (usable('id')) return { id: t.id! };
  if (usable('text')) return { text: t.text! };
  // Maestro's `text` matches the accessibility label too.
  if (usable('label')) return { text: t.label! };
  if (!screen) return null;
  const pct = (v: number, of: number) => Math.min(100, Math.max(0, Math.round((v / Math.max(of, 1)) * 100)));
  return { point: `${pct(t.x + t.width / 2, screen.width)}%,${pct(t.y + t.height / 2, screen.height)}%` };
}

const SWIPE: Record<string, 'UP' | 'DOWN' | 'LEFT' | 'RIGHT'> = { down: 'UP', up: 'DOWN', right: 'LEFT', left: 'RIGHT' };
const KEYS: Record<string, 'Enter' | 'Back' | 'Home'> = { enter: 'Enter', back: 'Back', home: 'Home' };

/** What was left out of the trace, and why: said in the trace's provenance and in the flow's header. */
export interface EcrExport { trace: EcrTrace; dropped: string[] }

export function toEcrTrace(run: ExportRun, steps: Array<ExportStep & { screen?: { width: number; height: number } | null }>, who: EcrWho): EcrExport {
  const params: EcrParam[] = [];
  const dropped: string[] = [];
  const out: EcrStep[] = [{ id: 's0', intent: 'Open the app, as the run did.', action: { kind: 'launchApp', appId: who.appPackage, clearState: true }, checkpoints: [] }];
  const declare = (p: EcrParam) => { if (!params.some((x) => x.name === p.name)) params.push(p); return { param: p.name }; };
  let expect: string | null = null;

  for (const s of steps) {
    const a = s.action;
    if (!a || s.phase === 'plan') continue;
    if (a.tool === 'finish') { if (typeof a.input.expect === 'string' && a.input.expect.trim()) expect = a.input.expect.trim(); continue; }
    if (['report_issue', 'end_exploration', 'wait', 'replay_stopped', 'setup', 'record_try'].includes(a.tool)) continue;
    if (s.result !== 'ok') continue;
    const id = `s${s.n}`;
    const screen = (s.action as { screen?: { width: number; height: number } }).screen ?? null;
    const target = a.target ?? null;
    const evidence = target && screen ? {
      point: [Math.round(target.x + target.width / 2), Math.round(target.y + target.height / 2)] as [number, number],
      size: [screen.width, screen.height] as [number, number],
      bounds: [target.x, target.y, target.x + target.width, target.y + target.height] as [number, number, number, number],
    } : undefined;
    const push = (sid: string, action: EcrAction, intent?: string) =>
      out.push({ id: sid, ...(intent ? { intent } : {}), action, checkpoints: [], ...(evidence ? { evidence } : {}) });
    switch (a.tool) {
      case 'tap_element': case 'tap_point': {
        const sel = selectorFor(target, screen);
        if (!sel) { dropped.push(`step ${s.n}: a tap with no element and no screen size to place it`); break; }
        push(id, { kind: 'tapOn', target: sel });
        break;
      }
      case 'type_text': {
        // Into a named field: tap it first, as MFARM did.
        const field = selectorFor(target, screen);
        if (field && Number(a.input.index ?? -1) >= 0) push(`${id}a`, { kind: 'tapOn', target: field });
        const typed = String(a.input.text ?? '');
        const parts = secretParts(typed);
        const where = target?.text || target?.label || target?.id || 'the focused field';
        const text = parts.length === 1 && 'secret' in parts[0]!
          ? declare({ name: paramName(parts[0].secret), secret: true, description: `The saved secret {{${parts[0].secret}}}` })
          : declare({ name: `TYPED_${s.n}`, secret: parts.some((p) => 'secret' in p),
              description: `What step ${s.n} typed into ${where}`.slice(0, 200) });
        push(field && Number(a.input.index ?? -1) >= 0 ? `${id}b` : id, { kind: 'inputText', text });
        if (a.input.submit === true) push(`${id}c`, { kind: 'pressKey', key: 'Enter' });
        break;
      }
      case 'scroll': push(id, { kind: 'swipe', direction: SWIPE[String(a.input.direction)] ?? 'UP' }); break;
      case 'press_key': {
        const key = KEYS[String(a.input.key)];
        if (key) push(id, { kind: 'pressKey', key }); else dropped.push(`step ${s.n}: the ${String(a.input.key)} key, which Maestro has not got`);
        break;
      }
      case 'launch_app':
        if (String(a.input.app_id ?? '') === who.appPackage) push(id, { kind: 'launchApp', appId: who.appPackage });
        else dropped.push(`step ${s.n}: opening another app`);
        break;
      default: dropped.push(`step ${s.n}: ${a.tool}`);
    }
  }
  // What proved the pass is the route's check on its last step.
  if (run.status === 'passed' && expect && out.length) {
    out.at(-1)!.checkpoints.push({ id: 'verdict', check: { kind: 'visible', target: { text: expect } } });
  }
  const p = who.persona;
  const settings = p?.settings ?? {};
  const trace: EcrTrace = {
    schema: ECR_TRACE_SCHEMA,
    id: `mfarm-${run.id.slice(0, 8)}`,
    adapter: { id: ECR_ADAPTER },
    persona: p?.name
      ? { id: (p.id ?? p.name).replace(/^builtin:/, ''), profile: p.about || p.name, goal: p.goal || who.task,
          ...(settings.locale ? { locale: settings.locale } : {}),
          context: { platform: run.platform, ...(settings.fontScale ? { fontScale: settings.fontScale } : {}) } }
      : { id: 'mfarm-task', profile: 'An MFARM AI run, told what to do in words.', goal: who.task.slice(0, 500), context: { platform: run.platform } },
    params,
    // No crash-dialog invariant: Maestro matches a text whole, and the dialog's title starts with the app's name.
    invariants: [],
    steps: out,
    provenance: {
      exploredAt: (who.startedAt ?? new Date(0)).toISOString(),
      agent: `MFARM AI run ${run.id}${dropped.length ? `; left out: ${dropped.join('; ')}` : ''}`.slice(0, 1000),
      ...(who.model ? { model: who.model } : {}),
    },
  };
  return { trace, dropped };
}

// ---------------------------------------------------------------- Maestro (ECR's compiler, ported)

/** JSON with its object keys sorted: equal traces, equal bytes (ECR `canonicalJson`). */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  return v;
}
export const hashTrace = (t: unknown) => createHash('sha256').update(JSON.stringify(canonical(t))).digest('hex');

const quoted = (v: string) => JSON.stringify(v);
const oneLine = (t: string) => t.replace(/\s+/g, ' ').trim();
const isParam = (t: Text): t is { param: string } => typeof t === 'object';
function literal(v: string, where: string): string {
  if (v.includes('${')) throw new Error(`${where}: a literal text cannot contain "\${". Use a parameter.`);
  return v;
}
const plainText = (t: Text, where: string) => quoted(isParam(t) ? `\${${t.param}}` : literal(t, where));
/** Maestro matches regular expressions: a literal is escaped now, a parameter's value when it runs. */
const matchedText = (t: Text, where: string) => (isParam(t)
  ? quoted('${' + t.param + String.raw`.replace(/[\\^\x24.|?*+()[\]{}]/g, '\\\x24&')}`)
  : quoted(literal(t, where).replace(/[\\^$.|?*+()[\]{}]/g, '\\$&')));

function selectorLines(s: Selector, where: string): string[] {
  if ('point' in s) return [`    point: ${quoted(s.point)}`];
  return ['id' in s ? `    id: ${quoted(literal(s.id, where))}` : `    text: ${matchedText(s.text, where)}`];
}

function actionLines(a: EcrAction, where: string): string[] {
  switch (a.kind) {
    case 'launchApp': return a.clearState === undefined ? ['- launchApp'] : ['- launchApp:', `    clearState: ${a.clearState}`];
    case 'tapOn': return ['- tapOn:', ...selectorLines(a.target, where)];
    case 'inputText': return [`- inputText: ${plainText(a.text, where)}`];
    case 'pressKey': return [a.key === 'Back' ? '- back' : `- pressKey: ${a.key}`];
    case 'swipe': return ['- swipe:', `    direction: ${a.direction}`];
  }
}

/** The trace as a Maestro flow, as ECR's `compileToMaestro` writes one. Pure: the same trace, the same bytes. */
export function toMaestroFlow(trace: EcrTrace, dropped: string[] = []): string {
  const first = trace.steps[0]?.action;
  if (first?.kind !== 'launchApp') throw new Error('The first step of a mobile trace must be launchApp: it names the app');
  const names = trace.params.map((p) => p.name);
  const lines = [
    '# Compiled by MFARM from an AI run, the way Explore-Compile-Replay compiles a trace:',
    '#   https://github.com/pierridotite/explore-compile-replay',
    `# Trace: ${oneLine(trace.id)}`,
    `# Trace hash: sha256:${hashTrace(trace)}`,
    ...(dropped.length ? [`# Left out (no Maestro command for it): ${oneLine(dropped.join('; '))}`] : []),
    names.length ? `# Run: maestro test ${names.map((n) => `-e ${n}=<value>`).join(' ')} <this file>` : '# Run: maestro test <this file>',
    `appId: ${first.appId}`,
    `name: ${quoted(oneLine(`${trace.persona.id}: ${trace.persona.goal}`))}`,
    '---',
  ];
  for (const step of trace.steps) {
    lines.push(`# Step ${oneLine(step.id)}${step.intent ? `: ${oneLine(step.intent)}` : ''}`);
    lines.push(...actionLines(step.action, `step ${step.id}`));
    for (const o of [...step.checkpoints, ...trace.invariants]) {
      lines.push(`# Oracle ${oneLine(o.id)}`);
      if (o.observed === 'failed') lines.push('# Known bug: this check was false when the trace was recorded. It fails until the bug is fixed.');
      lines.push(`- ${o.check.kind === 'visible' ? 'assertVisible' : 'assertNotVisible'}:`, ...selectorLines(o.check.target, `oracle ${o.id}`));
    }
  }
  lines.push('');
  return lines.join('\n');
}
