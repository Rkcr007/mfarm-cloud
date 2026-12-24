import { parseUiTree, type UiElement } from '@mfarm/protocol';
import { decodePng } from './png-cover.ts';
import type { Sink, StepRecord, StopReason } from './agent.ts';

/**
 * THE RELEASE CHECK: A SENSITIVE SCREEN MUST NOT BE CAPTURED (ADR-0068, Arc P1-9 #307).
 *
 * A staging build lets the farm capture its payment and one-time-code screens so they can be tested.
 * A release build must not: on Android the window sets FLAG_SECURE. The day a staging exemption
 * leaks into a release, this check fails.
 *
 * Each screen the app's owners listed (`secure_screens`) is opened by its deep link, and then two
 * things are read:
 *
 *   the elements   A secure window still gives up its element tree (#252), so it says what text is
 *                  drawn and where. With `shows`, it also proves the deep link reached the screen and
 *                  not a sign-in wall.
 *   the picture    Refused outright (the device answers an error), or a picture in which the secure
 *                  window is blanked. On Android 12 and later the status bar is still drawn, so the
 *                  whole image is NOT one colour; what is one colour is every box where text is drawn.
 *
 * So the verdict compares the two: text is drawn here, and the picture shows nothing there → refused.
 * Any text box with more than one colour in it → captured, and the check fails.
 *
 * No picture is kept, whichever way it goes. A picture of a screen that was captured is the card
 * number this check exists to protect, and one that was refused shows nothing.
 */

export interface SecureScreen { name: string; deepLink: string; shows: string | null }

export type CaptureVerdict = 'refused' | 'captured' | 'not_reached' | 'unreadable';

export interface CaptureJudgement { verdict: CaptureVerdict; why: string }

/** How far apart two pixels' channels may be and still be "one colour": a codec's rounding, no more. */
const SAME = 6;

/**
 * The verdict on one screen, from what the device gave. Pure: tests hand it a picture and a tree.
 * `screen` is the window's size in the elements' coordinates, to scale boxes onto the picture.
 */
export function judgeCapture(o: {
  elements: UiElement[];
  png: Buffer | null;
  error: string | null;
  screen: { width: number; height: number };
  shows: string | null;
}): CaptureJudgement {
  const drawn = o.elements.filter((e) => (e.text ?? '').trim() !== '' && e.width > 0 && e.height > 0);
  if (o.shows) {
    const want = o.shows.trim().toLowerCase();
    const seen = o.elements.some((e) => `${e.text ?? ''} ${e.label ?? ''}`.toLowerCase().includes(want));
    if (!seen) return { verdict: 'not_reached', why: `the screen did not show "${o.shows}" after its deep link opened` };
  }
  // Before an error counts as refused: an app that crashed on its deep link refuses nothing, it is gone.
  if (!drawn.length) return { verdict: 'not_reached', why: 'nothing on the screen shows text, so there is nothing to compare the picture with' };
  if (o.error !== null) return { verdict: 'refused', why: `the device would not capture it (${o.error.slice(0, 160)})` };
  const img = o.png ? decodePng(o.png) : null;
  if (!img) return { verdict: 'unreadable', why: 'the device answered with a picture this check cannot read' };

  const sx = img.width / (o.screen.width || img.width);
  const sy = img.height / (o.screen.height || img.height);
  let looked = 0;
  for (const e of drawn) {
    const x0 = Math.max(0, Math.floor(e.x * sx)), y0 = Math.max(0, Math.floor(e.y * sy));
    const x1 = Math.min(img.width, Math.ceil((e.x + e.width) * sx)), y1 = Math.min(img.height, Math.ceil((e.y + e.height) * sy));
    if (x1 <= x0 || y1 <= y0) continue;
    looked += 1;
    const first = (y0 * img.width + x0) * img.channels;
    const r = img.pixels[first]!, g = img.pixels[first + 1]!, b = img.pixels[first + 2]!;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const p = (y * img.width + x) * img.channels;
        if (Math.abs(img.pixels[p]! - r) > SAME || Math.abs(img.pixels[p + 1]! - g) > SAME || Math.abs(img.pixels[p + 2]! - b) > SAME) {
          const what = (e.text ?? '').trim();
          return { verdict: 'captured', why: `the picture shows the text drawn at "${what.length > 24 ? 'one of its fields' : maskDigits(what)}"` };
        }
      }
    }
  }
  if (!looked) return { verdict: 'unreadable', why: 'none of the screen\'s text falls inside the picture' };
  return { verdict: 'refused', why: `the picture is blank everywhere the screen draws text (${looked} place${looked === 1 ? '' : 's'})` };
}

/**
 * The tree with every node of ANOTHER app taken out of it. A device may list the status bar's clock
 * (System UI) beside the app; that text really is drawn in the picture, over a blanked secure window,
 * and would read as a leak. A node with no `package` (iOS, an older server) is kept.
 */
export function ownTree(xml: string, appId: string): string {
  return xml.replace(/<[A-Za-z][\w.]*\s[^<>]*?\/?>/g, (node) => {
    const pkg = /\bpackage="([^"]*)"/.exec(node)?.[1];
    return pkg !== undefined && pkg !== appId ? node.replace(/\bbounds="[^"]*"/, 'bounds=""') : node;
  });
}

/** A field's text, named in a step without its digits: the step is shown to people and kept. */
function maskDigits(s: string): string {
  return s.replace(/\d/g, '•');
}

export const captureWords: Record<CaptureVerdict, string> = {
  refused: 'Refused capture',
  captured: 'Captured: a release build must not allow this',
  not_reached: 'Not reached',
  unreadable: 'Could not judge',
};

/** How long a screen is given to draw after its deep link. `MFARM_CAPTURE_SETTLE_MS`; tests wind it down. */
export function captureSettleMs(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.MFARM_CAPTURE_SETTLE_MS);
  return env.MFARM_CAPTURE_SETTLE_MS !== undefined && Number.isFinite(n) && n >= 0 ? n : 2500;
}

type Call = (method: 'GET' | 'POST' | 'DELETE', url: string, body?: unknown) => Promise<unknown>;

export interface CaptureOutcome {
  status: 'passed' | 'failed' | 'error';
  summary: string;
  evidence: string | null;
  results: Array<{ name: string } & CaptureJudgement>;
  /** Why it stopped before its last screen, when something did: a person cancelled, the farm restarted. */
  stopped?: StopReason | null;
}

/**
 * Open each screen, judge it, record one step. Every screen is checked even after one fails, so a
 * release that leaks three screens is told about three.
 */
export async function checkScreens(o: {
  call: Call;
  sessionId: string;
  appId: string;
  screens: SecureScreen[];
  sink: Sink;
  settleMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<CaptureOutcome> {
  const s = `/session/${encodeURIComponent(o.sessionId)}`;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const settle = o.settleMs ?? captureSettleMs();
  const results: CaptureOutcome['results'] = [];
  let n = 0;
  let stopped: StopReason | null = null;
  for (const screen of o.screens) {
    n += 1;
    stopped = await o.sink.beforeStep(n);
    if (stopped) break;
    const startedAt = new Date();
    let judged: CaptureJudgement;
    try {
      await o.call('POST', `${s}/execute/sync`, { script: 'mobile: deepLink', args: [{ url: screen.deepLink, package: o.appId }] });
      await sleep(settle);
      const xml = await o.call('GET', `${s}/source`);
      const rect = await o.call('GET', `${s}/window/rect`) as { width?: number; height?: number } | null;
      let png: Buffer | null = null;
      let error: string | null = null;
      try {
        const v = await o.call('GET', `${s}/screenshot`);
        if (typeof v === 'string' && v.length) png = Buffer.from(v, 'base64');
        else error = 'it answered with no picture';
      } catch (err) {
        error = (err as Error).message || 'it answered with an error';
      }
      judged = judgeCapture({
        elements: parseUiTree(ownTree(typeof xml === 'string' ? xml : '', o.appId)), png, error, shows: screen.shows,
        screen: { width: Math.round(rect?.width ?? 0), height: Math.round(rect?.height ?? 0) },
      });
    } catch (err) {
      judged = { verdict: 'not_reached', why: `its deep link did not open: ${((err as Error).message || 'no answer').slice(0, 200)}` };
    }
    results.push({ name: screen.name, ...judged });
    const step: StepRecord = {
      n, phase: 'verify', thought: null,
      action: { tool: 'capture_check', input: { screen: screen.name, deepLink: screen.deepLink }, target: null },
      result: `${captureWords[judged.verdict]}: ${judged.why}`, screenshotB64: null, elementCount: 0,
      model: 'rule', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, billed: false,
      startedAt, durationMs: Date.now() - startedAt.getTime(), signals: null,
    };
    await o.sink.record(step);
  }
  return { ...captureOutcome(o.screens.length, results), stopped };
}

/** The run's verdict and its words, from the screens' verdicts. */
export function captureOutcome(listed: number, results: CaptureOutcome['results']): CaptureOutcome {
  const named = (v: CaptureVerdict) => results.filter((r) => r.verdict === v).map((r) => r.name);
  const captured = named('captured');
  const unjudged = [...named('not_reached'), ...named('unreadable')];
  const refused = named('refused');
  const list = (xs: string[]) => xs.map((x) => `"${x}"`).join(', ');
  // A list emptied after the check was queued: nothing was checked, so nothing passed.
  if (!listed) return { status: 'error', results, evidence: null, summary: 'No sensitive screens are listed for this app now, so nothing was checked.' };
  if (captured.length) {
    return {
      status: 'failed', results,
      summary: `${captured.length} of ${listed} sensitive screen${listed === 1 ? '' : 's'} can be captured on this build: ${list(captured)}. A release build must set FLAG_SECURE on ${captured.length === 1 ? 'it' : 'them'}.`
        + (unjudged.length ? ` Not judged: ${list(unjudged)}.` : ''),
      evidence: results.filter((r) => r.verdict === 'captured').map((r) => `${r.name}: ${r.why}`).join('\n').slice(0, 4000),
    };
  }
  if (unjudged.length || results.length < listed) {
    const missing = listed - results.length;
    return {
      status: 'error', results, evidence: null,
      summary: `The check could not judge ${list(unjudged)}${missing > 0 ? `${unjudged.length ? ' and ' : ''}${missing} screen${missing === 1 ? '' : 's'} it never reached` : ''}.`
        + (refused.length ? ` ${refused.length} refused capture: ${list(refused)}.` : ''),
    };
  }
  return {
    status: 'passed', results, evidence: null,
    summary: `All ${listed} sensitive screen${listed === 1 ? '' : 's'} refused capture: ${list(refused)}.`,
  };
}
