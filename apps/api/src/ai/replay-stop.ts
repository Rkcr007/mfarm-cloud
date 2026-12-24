/**
 * WHY A SAVED ROUTE'S REPLAY STOPPED (E4.4, plan §5.5). A replay (ADR-0046 phase 2) that cannot go on
 * hands the run to the model; until now it said only "step 3: “Sign in” is not on the screen". This
 * reads, from what the hub already has, the reason a person would look for first: the app crashed or
 * froze, it is not running, another app is in front, the keyboard is up, or the element is there under
 * another name — a reworded button, the most common reason a route goes stale.
 *
 * MAT's `device_state.py` idea (foreground window, app alive, ANR, keyboard), without adb: the page
 * source carries every node's package, Appium's `queryAppState` says whether the app runs, and the
 * system's own dialogs are known by resource id (`signals.ts`).
 *
 * The names in a `renamed` stop are the APP'S TEXT. They stay on the run for its owner; a share page
 * shows the kind and the step, never them (`publicReplayStop`).
 */
import type { UiElement } from '@mfarm/protocol';
import type { ActionTarget } from './agent.ts';
import type { AppState } from './signals.ts';
import { isSystemElement, systemDialog } from './signals.ts';

export type ReplayStopKind =
  | 'crash' | 'anr' | 'app_gone' | 'other_app' | 'keyboard' | 'renamed' | 'missing' | 'failed' | 'refused' | 'not_expected';

export interface ReplayStop {
  kind: ReplayStopKind;
  /** The route step it stopped at, from 1; null when every step ran and the `expect` was not there. */
  step: number | null;
  /** The package in front, read from the page source; null when the source named none. */
  foreground: string | null;
  /** Appium's app state, in words; `unknown` when the device could not say. */
  app: 'foreground' | 'background' | 'not_running' | 'not_installed' | 'unknown';
  /** Whether the on-screen keyboard was up; null when the device could not say. */
  keyboard: boolean | null;
  /** For `renamed`: how the element was found again, what it was called, and what it is called now. */
  renamed?: { by: 'id' | 'place'; was: string; now: string };
}

/** What a replay knows at the point it stopped. */
export interface StopContext {
  step: number | null;
  /** Why it stopped: the element was not found, the step's action did not work, or the `expect` is missing. */
  why: 'missing' | 'failed' | 'refused' | 'not_expected';
  target: ActionTarget | null;
  elements: UiElement[];
  /** The raw page source, for the package in front. */
  xml: string;
  appId: string | null;
  appState: AppState | null;
  keyboard: boolean | null;
}

const PACKAGE = /\bpackage="([^"]+)"/g;
/** System UI and keyboards draw over every app; they are never "the app in front". */
const OVERLAY = /^(com\.android\.systemui|com\.google\.android\.inputmethod|com\.android\.inputmethod|com\.google\.android\.apps\.inputmethod|com\.samsung\.android\.honeyboard)(\.[\w.]+)?$/;

/** The package most of the screen's nodes belong to, overlays aside (UiAutomator2 puts one on every node). */
export function foregroundOf(xml: string): string | null {
  const counts = new Map<string, number>();
  for (const m of xml.matchAll(PACKAGE)) {
    const p = m[1]!;
    if (!OVERLAY.test(p)) counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  let best: string | null = null;
  let most = 0;
  for (const [p, c] of counts) if (c > most) { best = p; most = c; }
  return best;
}

const APP_WORDS: Record<number, ReplayStop['app']> = { 0: 'not_installed', 1: 'not_running', 2: 'background', 3: 'background', 4: 'foreground' };

const nameOf = (e: { text: string | null; label: string | null; id: string | null }) => e.text ?? e.label ?? null;

/**
 * The element a route step meant, under another name: the same resource id, alone on the screen, now
 * saying something else — or, an app drawn without ids, an element of the same kind whose centre lies
 * where the old one was, saying something else. Only ever a candidate the replay did NOT act on: a
 * guess at the cause, shown to a person, never a locator.
 */
export function renamedElement(t: ActionTarget, elements: UiElement[]): ReplayStop['renamed'] | undefined {
  const was = nameOf(t);
  if (!was) return undefined;
  const app = elements.filter((e) => !isSystemElement(e));
  if (t.id) {
    const same = app.filter((e) => e.kind === t.kind && e.id === t.id);
    const now = same.length === 1 ? nameOf(same[0]!) : null;
    if (now && now !== was) return { by: 'id', was, now };
  }
  // By place: the element's centre inside the old box, the same kind, and the box about the same size.
  const near = app.filter((e) => {
    if (e.kind !== t.kind) return false;
    const cx = e.x + e.width / 2;
    const cy = e.y + e.height / 2;
    return cx >= t.x && cx <= t.x + t.width && cy >= t.y && cy <= t.y + t.height
      && e.width >= t.width / 2 && e.width <= t.width * 2 && e.height >= t.height / 2 && e.height <= t.height * 2;
  });
  const now = near.length === 1 ? nameOf(near[0]!) : null;
  if (now && now !== was) return { by: 'place', was, now };
  return undefined;
}

/**
 * The reason, most fundamental first: a dead or frozen app explains a missing button; a missing button
 * does not explain a dead app. A rename is looked for only on the app's own screen.
 */
export function explainReplayStop(c: StopContext): ReplayStop {
  const foreground = foregroundOf(c.xml);
  const app = c.appState === null ? 'unknown' : APP_WORDS[c.appState] ?? 'unknown';
  const base = { step: c.step, foreground, app, keyboard: c.keyboard };
  const dialog = systemDialog(c.elements);
  if (dialog) return { kind: dialog, ...base };
  if (app === 'not_running' || app === 'not_installed') return { kind: 'app_gone', ...base };
  const elsewhere = app === 'background' || (c.appId !== null && foreground !== null && foreground !== c.appId);
  if (elsewhere) return { kind: 'other_app', ...base };
  if (c.why === 'missing' && c.target) {
    const renamed = renamedElement(c.target, c.elements);
    if (renamed) return { kind: 'renamed', ...base, renamed };
    if (c.keyboard) return { kind: 'keyboard', ...base };
  }
  return { kind: c.why, ...base };
}

/** A stop in words for the run's owner: may quote the app's text. */
export function stopWords(s: ReplayStop): string {
  const at = s.step === null ? 'At the end of the route' : `At step ${s.step}`;
  switch (s.kind) {
    case 'crash': return `${at} the app had crashed: the system's "has stopped" dialog was on the screen.`;
    case 'anr': return `${at} the app was not responding: the system's "isn't responding" dialog was on the screen.`;
    case 'app_gone': return `${at} the app was not running any more.`;
    case 'other_app': return `${at} another app was in front${s.foreground ? ` (${s.foreground})` : ''}, not the app under test.`;
    case 'keyboard': return `${at} the keyboard was up, and the element may be under it.`;
    case 'renamed': return `${at} the element is there under another name: “${s.renamed!.was}” is now “${s.renamed!.now}”`
      + (s.renamed!.by === 'id' ? ' (same id).' : ' (same place).');
    case 'missing': return `${at} the element was not on the screen, under its name or any other the replay could match.`;
    case 'failed': return `${at} the step's action did not work.`;
    case 'refused': return `${at} the step was refused by the policy.`;
    case 'not_expected': return `${at} the expected text was not on the screen.`;
  }
}

/** The same stop for a stranger holding a share link: the kind and where, never the app's own words. */
export function publicReplayStop(s: ReplayStop): Omit<ReplayStop, 'renamed' | 'foreground'> & { renamedBy?: 'id' | 'place' } {
  const { renamed, foreground: _f, ...rest } = s;
  return renamed ? { ...rest, renamedBy: renamed.by } : rest;
}

/** A public stop in words: the reason's kind, never a name from the app or the package in front. */
export function publicStopWords(s: ReturnType<typeof publicReplayStop>): string {
  const at = s.step === null ? 'At the end of the route' : `At step ${s.step}`;
  switch (s.kind) {
    case 'other_app': return `${at} another app was in front, not the app under test.`;
    case 'renamed': return `${at} the element is there under another name.`;
    default: return stopWords({ ...s, foreground: null });
  }
}
