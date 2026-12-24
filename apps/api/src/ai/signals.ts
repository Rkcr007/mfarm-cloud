import { createHash } from 'node:crypto';
import type { UiElement } from '@mfarm/protocol';

/**
 * WHAT A STEP SHOWS WITHOUT ASKING A MODEL (ADR-0064 §4, AI Explore E1.1–E1.3).
 *
 * Every observation an AI run makes is read here, for task runs as well as explore runs:
 *
 * - **screen**: which screen this is, without its text. A text changes with the locale and the data
 *   (a German persona's "Einstellungen" is the same screen as "Settings"); a screen does not. Used to
 *   group findings, draw the map, and tell a stuck run from a busy one.
 * - **fresh**: whether this exact content (kinds and texts) is new in this run. Scrolling a list
 *   that shows new rows is fresh on the same screen; a run going round in circles is not.
 * - **a11y**: controls a screen reader cannot name, and touch targets below the platform minimum —
 *   the deterministic half of an accessibility finding.
 * - **crash**: the system's crash or not-responding dialog, or the app under test gone from the
 *   foreground when nothing the run did explains it.
 *
 * Pure, and cheap: a few hundred elements, no I/O. The device's density and the app's state are read
 * by the caller and passed in.
 */

export interface Box { x: number; y: number; width: number; height: number }

export interface A11yIssue extends Box {
  /** What the element says, when anything — for a person to find it on the screenshot. */
  name: string | null;
  /** Its size in dp (Android) or points (iOS); null for an unnamed control's entry. */
  size?: { w: number; h: number };
}

export interface StepSignals {
  /** The screen's signature: 12 hex characters, stable across texts. */
  screen: string;
  /** Whether this content had not been seen earlier in the run. */
  fresh: boolean;
  /** Present only when something was found. */
  a11y?: { unnamed: A11yIssue[]; small: A11yIssue[]; unit: 'dp' | 'pt'; min: number };
  /**
   * `crash`: the system's "has stopped" dialog. `anr`: its "isn't responding" dialog. `gone`: the app
   * under test is not running after an action that does not explain it. `background`: it is running,
   * but not in front — left, not crashed.
   */
  crash?: 'crash' | 'anr' | 'gone';
  /**
   * What the system log said about it: the exception's class (or the signal, for a native crash) and
   * the app's own first stack frame. Never the exception's message: that is the app's text, and may be
   * the customer's data. On the farm a crashed app is restarted SILENTLY (no dialog, and the app is
   * running again a second later), so the log is the only witness (E0.3).
   */
  fault?: Fault;
  app?: 'background';
  /**
   * The screen took this many ms to read after an action, at least `FROZEN_MS`: the app's main thread
   * was blocked. Driven by Appium this never becomes an ANR (UiAutomator2 waits for the app to go idle
   * before its next touch), so the wait itself is the measurement (E0.3: 8087 ms against ~400).
   */
  frozen?: number;
  /**
   * The texts of a screen the run had not seen before, with their boxes (E3.4), for the cross-persona
   * checks that need no model (`cross-checks.ts`): the same screen under a locale, a font size or a
   * direction, compared with how it looks on a phone left as it came. Explorations and crawls only.
   */
  layout?: ScreenLayout;
}

export interface LayoutText { id: string | null; text: string; x: number; y: number; w: number; h: number }
export interface ScreenLayout { size: { width: number; height: number }; texts: LayoutText[] }

/** Texts kept in one screen's layout, and characters of each. */
export const LAYOUT_MAX_TEXTS = 40;
export const LAYOUT_MAX_CHARS = 120;

/** The app's texts on a screen, top to bottom, with their boxes. */
export function layoutOf(elements: UiElement[], size: { width: number; height: number }): ScreenLayout {
  const texts = elements.filter((e) => !isSystem(e) && e.text && e.text.trim())
    .slice(0, LAYOUT_MAX_TEXTS)
    .map((e) => ({ id: e.id, text: e.text!.slice(0, LAYOUT_MAX_CHARS), x: e.x, y: e.y, w: e.width, h: e.height }));
  return { size, texts };
}

export interface Fault {
  exception: string;
  at?: string;
}

/** Android's own input-dispatch ANR timeout: a screen this slow to read is a frozen app. */
export const FROZEN_MS = 5000;

/**
 * THE APP'S FAULT IN THE SYSTEM LOG, if any: lines since the last read (Appium's `logcat` log type),
 * each a logcat line. A Java crash is `FATAL EXCEPTION` followed by `Process: <appId>, PID: n`, the
 * exception, and its frames; an ANR is the ActivityManager's `ANR in <appId>`; a native crash is
 * `Fatal signal n (SIGX) ... pid n (<appId>)`. Another app's fault is not this app's.
 */
export function appFault(lines: string[], appId: string): { kind: 'crash' | 'anr'; fault: Fault } | null {
  const body = (l: string) => l.replace(/^.*?[VDIWEF] [^:]+: ?/, '');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.includes('FATAL EXCEPTION') && body(lines[i + 1] ?? '').startsWith(`Process: ${appId},`)) {
      const ex = body(lines[i + 2] ?? '').split(':')[0].trim();
      const frames = lines.slice(i + 3, i + 60).map(body).filter((f) => f.trim().startsWith('at '));
      const own = frames.find((f) => f.includes(`at ${appId}.`)) ?? frames[0];
      const at = own?.match(/\(([^()]+:\d+)\)\s*$/)?.[1];
      return { kind: 'crash', fault: at ? { exception: ex || 'unknown', at } : { exception: ex || 'unknown' } };
    }
    const anr = l.match(/ANR in (\S+)/);
    if (anr && anr[1] === appId) return { kind: 'anr', fault: { exception: 'ANR' } };
    const sig = l.match(/Fatal signal \d+ \((\w+)\).*\bpid \d+ \(([^)]+)\)/);
    if (sig && sig[2] === appId) return { kind: 'crash', fault: { exception: sig[1] } };
  }
  return null;
}

/** Elements listed per a11y kind, at most: enough to find them, not a dump of a broken screen. */
export const A11Y_MAX_LISTED = 8;
/** Android's minimum touch target (Material, Android accessibility) and iOS's (HIG). */
export const MIN_TARGET_DP = 48;
export const MIN_TARGET_PT = 44;

/** System UI and keyboards are not the app's to fix, and not part of its screens. */
const NOT_THE_APP = /^(com\.android\.systemui|com\.google\.android\.inputmethod|com\.android\.inputmethod|com\.google\.android\.apps\.inputmethod|com\.samsung\.android\.honeyboard):/;

const isSystem = (e: UiElement) => e.id !== null && NOT_THE_APP.test(e.id);
/** Whether an element is the system's or a keyboard's, not the app's: the crawler never taps one (E3.3). */
export const isSystemElement = isSystem;

/** Ids a screen needs before its signature is built from them rather than from its layout. */
const MIN_IDS = 3;

const hash12 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 12);

/**
 * WHICH SCREEN THIS IS, without its text. By its element ids when it has enough of them (as a set:
 * every Settings row shares `android:id/title`, and a list scrolled further is the same screen);
 * otherwise by its layout — each element's kind at a coarse place on the screen. An app drawn in one
 * view (Flutter, Compose without test tags) has no ids, and its layout is all there is.
 */
export function screenSignature(elements: UiElement[], screen: { width: number; height: number }): string {
  const app = elements.filter((e) => !isSystem(e));
  const ids = new Set(app.filter((e) => e.id).map((e) => `${e.kind}#${e.id}`));
  if (ids.size >= MIN_IDS) return hash12(`ids|${[...ids].sort().join('|')}`);
  const w = Math.max(screen.width, 1);
  const h = Math.max(screen.height, 1);
  const cells = new Set(app.map((e) => `${e.kind}@${Math.floor((e.x / w) * 6)},${Math.floor((e.y / h) * 12)}`));
  return hash12(`layout|${[...cells].sort().join('|')}`);
}

/** The content of a screen, as novelty reads it: kinds and texts, in order, without coordinates. */
export function contentKey(elements: UiElement[]): string {
  return hash12(elements.filter((e) => !isSystem(e)).map((e) => `${e.kind}|${e.text ?? ''}|${e.label ?? ''}|${e.id ?? ''}`).join('\n'));
}

const inside = (inner: UiElement, outer: UiElement) => inner !== outer
  && inner.x >= outer.x && inner.y >= outer.y
  && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;

/** Touching the screen's edge: a list row cut by the fold, the status bar's neighbours. Not judged. */
function cutOff(e: UiElement, screen: { width: number; height: number }): boolean {
  return e.x <= 0 || e.y <= 0 || e.x + e.width >= screen.width || e.y + e.height >= screen.height;
}

/**
 * THE ACCESSIBILITY CHECK OF ONE SCREEN. Two rules, both ones a person can confirm on the screenshot
 * in seconds:
 *
 * - **No name**: a control that can be tapped, with no text and no label of its own and no named
 *   element inside it. TalkBack and VoiceOver have nothing to read. An id is not a name: no screen
 *   reader speaks it.
 * - **Too small**: a control under 48 dp a side on Android (pixels × 160 ÷ density) or 44 pt on iOS
 *   (the element list is already in points). Without a density, Android's sizes are not judged.
 *
 * Skipped: anything touching the screen's edge (cut by a scroll or the fold), containers over a third
 * of the screen (a whole list is tappable on some apps), system UI and keyboards.
 */
export function a11yIssues(
  elements: UiElement[],
  screen: { width: number; height: number },
  platform: 'android' | 'ios',
  density: number | null,
): StepSignals['a11y'] | undefined {
  const named = elements.filter((e) => e.text || e.label);
  const third = (screen.width * screen.height) / 3;
  const judged = elements.filter((e) => e.clickable && !isSystem(e) && !cutOff(e, screen) && e.width * e.height <= third);

  const unnamed = judged.filter((e) => !e.text && !e.label && !named.some((n) => inside(n, e)));

  const unit = platform === 'ios' ? 'pt' : 'dp';
  const min = platform === 'ios' ? MIN_TARGET_PT : MIN_TARGET_DP;
  const scale = platform === 'ios' ? 1 : density && density > 0 ? 160 / density : null;
  const small = scale === null ? [] : judged.flatMap((e) => {
    const w = Math.round(e.width * scale);
    const h = Math.round(e.height * scale);
    return w < min || h < min ? [{ e, w, h }] : [];
  });

  if (!unnamed.length && !small.length) return undefined;
  const box = (e: UiElement) => ({ x: e.x, y: e.y, width: e.width, height: e.height });
  return {
    unnamed: unnamed.slice(0, A11Y_MAX_LISTED).map((e) => ({ ...box(e), name: e.id })),
    small: small.slice(0, A11Y_MAX_LISTED).map(({ e, w, h }) => ({ ...box(e), name: e.text ?? e.label ?? e.id, size: { w, h } })),
    unit,
    min,
  };
}

/** The system's own dialogs, by resource id — never by words, which an app could show. */
const CRASH_IDS = ['android:id/aerr_close', 'android:id/aerr_restart', 'android:id/aerr_app_info'];
const ANR_IDS = ['android:id/aerr_wait'];

export function systemDialog(elements: UiElement[]): 'crash' | 'anr' | null {
  if (elements.some((e) => e.id !== null && ANR_IDS.includes(e.id))) return 'anr';
  if (elements.some((e) => e.id !== null && CRASH_IDS.includes(e.id))) return 'crash';
  return null;
}

/**
 * Appium's `mobile: queryAppState`: 0 not installed, 1 not running, 2 suspended in the background,
 * 3 running in the background, 4 in the foreground. Null when it could not be read.
 */
export type AppState = 0 | 1 | 2 | 3 | 4;

/**
 * Whether the last actions EXPLAIN the app leaving the front: Home, the app switcher, Back (which
 * leaves from the first screen), or opening another app. A tap that is followed by the app being gone
 * is not explained, and is the shape of a crash with no dialog — Android shows none for a first crash.
 */
export function leavingExplained(actions: Array<{ tool: string; input: Record<string, unknown> }>): boolean {
  return actions.some((a) => (a.tool === 'press_key' && ['home', 'app_switch', 'back'].includes(String(a.input.key)))
    || a.tool === 'launch_app');
}

/** Run-level memory the signals need: what content was seen, and how long ago anything new was. */
export class SignalTracker {
  private seen = new Set<string>();
  private readonly platform: 'android' | 'ios';
  private readonly screen: { width: number; height: number };
  private readonly density: number | null;
  private readonly layout: boolean;

  /** `layout`: keep each new screen's texts and boxes (`StepSignals.layout`, E3.4). */
  constructor(platform: 'android' | 'ios', screen: { width: number; height: number }, density: number | null, opts: { layout?: boolean } = {}) {
    this.platform = platform;
    this.screen = screen;
    this.density = density;
    this.layout = opts.layout ?? false;
  }

  /**
   * The signals of one observation. `app` is the app under test's state read for it (or null), and
   * `explained` whether the actions since the last observation explain the app leaving the front.
   */
  read(
    elements: UiElement[], app: AppState | null = null, explained = false,
    more: { log?: ReturnType<typeof appFault>; readMs?: number } = {},
  ): StepSignals {
    const key = contentKey(elements);
    const fresh = !this.seen.has(key);
    this.seen.add(key);
    const s: StepSignals = { screen: screenSignature(elements, this.screen), fresh };
    const a11y = a11yIssues(elements, this.screen, this.platform, this.density);
    if (a11y) s.a11y = a11y;
    const dialog = this.platform === 'android' ? systemDialog(elements) : null;
    if (more.log) {
      s.crash = more.log.kind;
      s.fault = more.log.fault;
    } else if (dialog) s.crash = dialog;
    else if (app !== null && app <= 1 && !explained) s.crash = 'gone';
    if (more.readMs !== undefined && more.readMs >= FROZEN_MS) s.frozen = Math.round(more.readMs);
    if (app !== null && (app === 2 || app === 3) && !explained) s.app = 'background';
    if (fresh && this.layout) s.layout = layoutOf(elements, this.screen);
    return s;
  }
}
