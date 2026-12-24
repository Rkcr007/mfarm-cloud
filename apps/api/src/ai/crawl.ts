import { parseUiTree, type UiElement } from '@mfarm/protocol';
import {
  act, actionTarget, observe, DEFAULT_TIMING,
  type AgentOutcome, type AgentTiming, type Device, type Sink, type StepRecord, type StopReason,
} from './agent.ts';
import { classify, ruling } from './policy.ts';
import { SignalTracker, appFault, isSystemElement, leavingExplained, type AppState, type StepSignals } from './signals.ts';

/**
 * THE CRAWLER (ADR-0064 §5.2, AI Explore E3.3): most of an app mapped for nothing, the LLMDroid way.
 *
 * A robot walks the app depth-first through the same `Device` the agent drives: it types a made-up
 * value into each field of a screen once, taps each control it has not tapped there yet, goes Back
 * when a screen has nothing left, and relaunches the app when it has lost it. Each step is recorded
 * like the agent's (`model: 'robot'`, never billed), so the screen map (E3.1) draws its screens with
 * everyone else's, and a map diff (E3.2) has a crawl of each build to compare.
 *
 * It never taps what the ACTION POLICY would not let a model tap (`policy.ts`, ADR-0060): the class
 * comes from the same rules, read on the same screen, and anything not plainly allowed is left alone
 * and named in the summary. There is no word list here to drift from the policy's.
 *
 * The model is called only where the robot STALLS: a form whose every control leaves the screen
 * where it was, once each field has had a value — a value the app refuses. Then the form is handed to
 * the model (`help`, injected by the runner), for a few steps, at most `stallCalls` times a run, and
 * the calls it made are counted apart from the robot's steps. Without a model a crawl still runs: the
 * forms nobody got past are listed.
 *
 * A crash the robot causes is a finding (E2.4) with code's evidence, as a persona's would be.
 */

/** A crawl's default steps. Robot steps cost nothing but device time, about two seconds each. */
export const CRAWL_BUDGET = 120;
/** The most steps a crawl may be given. */
export const CRAWL_MAX_STEPS = 200;
/** Forms a crawl may hand to the model, by default and at most. */
export const CRAWL_STALL_CALLS = 3;
export const CRAWL_MAX_STALL_CALLS = 10;
/** The steps the model is given to get past one form. */
export const STALL_STEPS = 6;
/** Controls tried on one screen: a long list is the same row a hundred times. */
export const CONTROLS_PER_SCREEN = 12;
/** Fields filled on one screen. */
export const FIELDS_PER_SCREEN = 8;
/** Times the crawl brings the app back before it stops. */
export const MAX_RELAUNCHES = 6;
/** Steps in a row that tapped nothing new (Back, relaunch) before the crawl stops as `looped`. */
export const IDLE_STOP = 8;
/** What a robot step records as its model. */
export const ROBOT = 'robot';

/** What a crawl run says it is, where a task says what to do. */
export const CRAWL_PROMPT = 'Map the app: tap every control the action policy allows, and go back when a screen is done.';

/** The task a stalled form is handed to the model with. */
export const STALL_TASK = 'Fill in the form on this screen with values it accepts, submit it, and finish as passed '
  + 'as soon as the app has moved on to another screen. Do nothing else; if it cannot be got past, finish as failed and say why.';

const FIELD = /EditText|TextField|SearchField|AutoComplete/;
const isField = (e: UiElement) => FIELD.test(e.kind) && !isSystemElement(e);

/**
 * A made-up value for a field, by what the field says it is. Never a real person's: the address is
 * on a reserved domain, the phone number is one no exchange gives out.
 */
export function testValue(field: Pick<UiElement, 'id' | 'label' | 'text'>): string {
  const w = [field.id, field.label, field.text].filter(Boolean).join(' ').toLowerCase();
  if (/e-?mail/.test(w)) return 'explorer@example.test';
  if (/\b(pin|otp|code)\b/.test(w)) return '424242';
  if (/pass(word|code)?|secret/.test(w)) return 'Mfarm-test-42';
  if (/phone|mobile|\btel\b/.test(w)) return '5550100';
  if (/\b(url|website|link)\b/.test(w)) return 'https://example.test';
  if (/amount|price|qty|quantity|number|count|\bage\b/.test(w)) return '3';
  if (/name/.test(w)) return 'Asha Tester';
  return 'test';
}

/** One control's identity on its screen: its words, or, with none, its kind and where it is. */
export function controlKey(e: UiElement, screen: { width: number; height: number }): string {
  if (e.id || e.label || e.text) return `${e.kind}|${e.id ?? ''}|${e.label ?? ''}|${e.text ?? ''}`;
  const cx = Math.floor(((e.x + e.width / 2) / Math.max(screen.width, 1)) * 12);
  const cy = Math.floor(((e.y + e.height / 2) / Math.max(screen.height, 1)) * 24);
  return `${e.kind}@${cx},${cy}`;
}

/** The controls the crawl will try on a screen, top to bottom, each once. */
export function controlsOf(elements: UiElement[], screen: { width: number; height: number }): string[] {
  const keys: string[] = [];
  const sorted = elements.filter((e) => e.clickable && !isField(e) && !isSystemElement(e))
    .sort((a, b) => a.y - b.y || a.x - b.x);
  for (const e of sorted) {
    const k = controlKey(e, screen);
    if (!keys.includes(k)) keys.push(k);
    if (keys.length >= CONTROLS_PER_SCREEN) break;
  }
  return keys;
}

const nameOf = (e: UiElement) => e.text || e.label || e.id || e.kind;

/** The model, for one stalled form. Resolves with the steps it recorded and the calls it made. */
export type StallHelp = (offset: number) => Promise<{ steps: number; calls: number }>;

export interface CrawlOptions {
  device: Device;
  sink: Sink;
  /** The app under test: relaunched when lost, and what leaving the app is measured against. */
  appId: string;
  stepCap?: number;
  timing?: Partial<AgentTiming>;
  density?: number | null;
  /** The model for a stalled form; absent, the robot crawls alone. */
  help?: StallHelp;
  /** Forms that may be handed to `help` in this crawl. */
  stallCalls?: number;
}

export interface CrawlStats {
  screens: number;
  robotSteps: number;
  modelSteps: number;
  modelCalls: number;
  /** Forms handed to the model, and of those the ones it got past. */
  handed: number;
  passed: number;
  /** Forms nobody got past. */
  stalled: string[];
  /** Controls the action policy would not let the crawl tap: what each says, and its class. */
  skipped: Array<{ words: string; cls: string }>;
  relaunches: number;
}

interface Node {
  controls: string[];
  tried: Set<string>;
  fields: number;
  filled: boolean;
  /** Taps on this screen that led to another one. */
  exits: number;
  handed: boolean;
  /** What the screen is called in the summary: its first words. */
  name: string;
}

interface Seen { screenshotB64: string; elements: UiElement[]; signals: StepSignals }

/** A crawl ends as an exploration does: what it found, never a verdict. */
export type CrawlOutcome = Extract<AgentOutcome, { status: 'explored' }> & { stats: CrawlStats };

export async function crawl(opts: CrawlOptions): Promise<CrawlOutcome> {
  const { device, sink, appId } = opts;
  const cap = Math.min(opts.stepCap ?? CRAWL_BUDGET, CRAWL_MAX_STEPS);
  const timing: AgentTiming = { ...DEFAULT_TIMING, ...opts.timing };
  const stallCalls = Math.min(opts.stallCalls ?? (opts.help ? CRAWL_STALL_CALLS : 0), CRAWL_MAX_STALL_CALLS);
  const screen = await device.size();
  const tracker = new SignalTracker(device.platform, screen, opts.density ?? null, { layout: true });
  const stats: CrawlStats = {
    screens: 0, robotSteps: 0, modelSteps: 0, modelCalls: 0, handed: 0, passed: 0, stalled: [], skipped: [], relaunches: 0,
  };
  const nodes = new Map<string, Node>();
  let n = 0;
  let findings = 0;
  let idle = 0;
  let sinceSeen: Array<{ tool: string; input: Record<string, unknown> }> = [];

  const appState = async (): Promise<AppState | null> => {
    if (!device.appState) return null;
    try { return await device.appState(appId); } catch { return null; }
  };
  const readLog = async (): Promise<string[] | null> => {
    if (!device.logs || device.platform !== 'android') return null;
    try { return await device.logs(); } catch { return null; }
  };
  await readLog();
  /** The app's state as the last observation read it (a holder: it is written inside `see`). */
  const app: { state: AppState | null } = { state: null };
  const see = async (afterAction: boolean): Promise<Seen> => {
    const o = await observe(device, timing, afterAction);
    const elements = parseUiTree(o.xml);
    const log = await readLog();
    app.state = await appState();
    const signals = tracker.read(elements, app.state, leavingExplained(sinceSeen), {
      log: log ? appFault(log, appId) : null, ...(afterAction ? { readMs: o.readMs } : {}),
    });
    sinceSeen = [];
    return { screenshotB64: o.screenshotB64, elements, signals };
  };

  const record = async (step: Omit<StepRecord, 'n' | 'usage' | 'model' | 'billed'>) => {
    n += 1;
    stats.robotSteps += 1;
    await sink.record({ ...step, n, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, model: ROBOT, billed: false });
  };
  /** One robot action, recorded against the screen it was decided on. */
  const step = async (tool: string, input: Record<string, unknown>, on: Seen, thought: string, cls?: { cls: string; rule: string }) => {
    const startedAt = new Date();
    const result = await act(device, tool, input, on.elements, screen, undefined, timing);
    sinceSeen.push({ tool, input });
    await record({
      phase: 'act', thought,
      action: { tool, input, target: actionTarget(tool, input, on.elements), screen, ...(cls ? { policy: { class: cls.cls, rule: cls.rule, approval: null } } : {}) },
      result, screenshotB64: on.screenshotB64, elementCount: on.elements.length, startedAt,
      durationMs: Date.now() - startedAt.getTime(), signals: on.signals,
    });
  };
  /** Whether the policy lets this action run with nobody asked (ADR-0060), and its class either way. */
  const allowed = (tool: string, input: Record<string, unknown>, on: Seen) => {
    const c = classify(tool, input, on.elements, { appId });
    return { ok: ruling(c.cls, 'unknown') === 'allow', cls: c.cls, rule: c.rule };
  };

  let obs = await see(false);
  let lastTap: { name: string; screen: string } | null = null;
  let reason: StopReason | null = null;

  for (;;) {
    if (n >= cap) { reason = 'step_cap'; break; }
    const stop = await sink.beforeStep(n + 1);
    if (stop) { reason = stop; break; }

    // A crash the robot caused is a finding; the app is then brought back, as it is when lost.
    const lost = app.state !== null && app.state !== 4;
    if (obs.signals.crash || lost) {
      if (obs.signals.crash && lastTap) {
        const what = obs.signals.fault ? obs.signals.fault.exception : obs.signals.crash;
        findings += 1;
        await record({
          phase: 'verify', thought: null,
          action: {
            tool: 'report_issue',
            input: {
              title: `The app stopped after tapping “${lastTap.name}”`.slice(0, 200), severity: 'critical',
              expected: `Tapping “${lastTap.name}” keeps the app open.`,
              actual: `The app ${obs.signals.crash === 'anr' ? 'stopped responding' : 'closed'} (${what}).`,
            },
            evidence: { evidence: 'crash', detail: `${obs.signals.crash}${obs.signals.fault ? `: ${what}` : ''}`.slice(0, 300) },
          },
          result: 'reported', screenshotB64: obs.screenshotB64, elementCount: obs.elements.length,
          startedAt: new Date(), durationMs: 0, signals: { ...obs.signals, screen: lastTap.screen },
        });
      }
      lastTap = null;
      if (stats.relaunches >= MAX_RELAUNCHES) { reason = 'looped'; break; }
      stats.relaunches += 1;
      idle += 1;
      await step('launch_app', { app_id: appId }, obs, 'The app is not in front: bring it back.');
      obs = await see(true);
      continue;
    }

    const sig = obs.signals.screen;
    let node = nodes.get(sig);
    if (!node) {
      const words = obs.elements.filter((e) => !isSystemElement(e) && (e.text || e.label)).slice(0, 2).map(nameOf);
      node = {
        controls: controlsOf(obs.elements, screen), tried: new Set(), fields: obs.elements.filter(isField).length,
        filled: false, exits: 0, handed: false, name: words.join(' · ').slice(0, 60) || `Screen ${sig.slice(0, 6)}`,
      };
      nodes.set(sig, node);
      stats.screens = nodes.size;
    }

    // Each field once, with a value that looks like what it asks for.
    if (!node.filled) {
      node.filled = true;
      const fields = obs.elements.filter(isField).slice(0, FIELDS_PER_SCREEN);
      let typed = 0;
      for (const f of fields) {
        if (n >= cap) break;
        const input = { index: f.index, text: testValue(f) };
        const a = allowed('type_text', input, obs);
        if (!a.ok) { stats.skipped.push({ words: nameOf(f), cls: a.cls }); continue; }
        if (typed > 0 && await sink.beforeStep(n + 1)) break;
        await step('type_text', input, obs, `Fill “${nameOf(f)}” with a made-up value.`, a);
        typed += 1;
      }
      if (typed) { idle = 0; obs = await see(true); continue; }
    }

    // The next control not yet tried here, top to bottom, unless the policy would not let it be tapped.
    const key = node.controls.find((k) => !node!.tried.has(k));
    if (key) {
      node.tried.add(key);
      const el = obs.elements.find((e) => !isField(e) && e.clickable && controlKey(e, screen) === key);
      if (!el) continue;
      const input = { index: el.index };
      const a = allowed('tap_element', input, obs);
      if (!a.ok) {
        if (!stats.skipped.some((s) => s.words === nameOf(el))) stats.skipped.push({ words: nameOf(el), cls: a.cls });
        continue;
      }
      await step('tap_element', input, obs, `Tap “${nameOf(el)}”, not yet tried on this screen.`, a);
      lastTap = { name: nameOf(el), screen: sig };
      idle = 0;
      obs = await see(true);
      if (obs.signals.screen !== sig) node.exits += 1;
      continue;
    }

    // Nothing left to tap here. A form that went nowhere is a stall: the model may have a turn at it.
    if (node.fields > 0 && node.exits === 0 && !node.handed) {
      node.handed = true;
      if (opts.help && stats.handed < stallCalls) {
        stats.handed += 1;
        const r = await opts.help(n);
        n += r.steps;
        stats.modelSteps += r.steps;
        stats.modelCalls += r.calls;
        obs = await see(true);
        if (obs.signals.screen !== sig) { stats.passed += 1; node.exits += 1; }
        else stats.stalled.push(node.name);
        idle = 0;
        continue;
      }
      stats.stalled.push(node.name);
    }

    if ([...nodes.values()].every((x) => x.controls.every((k) => x.tried.has(k)))) break;
    if (++idle > IDLE_STOP) { reason = 'looped'; break; }
    lastTap = null;
    await step('press_key', { key: 'back' }, obs, 'Every control here has been tried: go back.');
    obs = await see(true);
  }

  // Where the crawl ended, so the map draws the last screen it reached (E3.1 reads a trailing step).
  n += 1;
  await sink.record({
    n, phase: 'verify', thought: null, action: null, result: null, screenshotB64: obs.screenshotB64,
    elementCount: obs.elements.length, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, model: ROBOT,
    billed: false, startedAt: new Date(), durationMs: 0, signals: obs.signals,
  });
  stats.screens = Math.max(stats.screens, nodes.size);
  return { status: 'explored', summary: crawlSummary(stats, findings, reason), score: null, reason, findings, steps: n, stats };
}

const plural = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;

/** What a crawl did, in words for the run page. */
export function crawlSummary(s: CrawlStats, findings: number, reason: StopReason | null): string {
  const parts = [`The crawler reached ${plural(s.screens, 'screen')} in ${plural(s.robotSteps, 'robot step')}`
    + (s.handed ? `, and handed ${plural(s.handed, 'form')} it could not get past to the model `
      + `(${plural(s.modelCalls, 'call')}, ${s.passed} got past).` : '.')];
  if (findings) parts.push(`It crashed the app ${plural(findings, 'time')}: see the findings.`);
  if (s.stalled.length) parts.push(`Not got past: ${s.stalled.slice(0, 5).map((x) => `“${x}”`).join(', ')}.`);
  if (s.skipped.length) {
    parts.push(`Not tapped, by the action policy: ${s.skipped.slice(0, 6).map((x) => `“${x.words.slice(0, 40)}” (${x.cls})`).join(', ')}`
      + `${s.skipped.length > 6 ? ` and ${s.skipped.length - 6} more` : ''}.`);
  }
  if (s.relaunches) parts.push(`The app was brought back ${plural(s.relaunches, 'time')}.`);
  if (reason === 'step_cap') parts.push('It stopped at its step limit with controls still untried.');
  else if (reason === 'looped') parts.push('It stopped going round in circles.');
  else if (!reason) parts.push('Every control it found was tried.');
  return parts.join(' ').slice(0, 2000);
}
