import type { UiElement } from '@mfarm/protocol';
import type { StepSignals } from './signals.ts';
import { SEVERITIES, type Severity } from './explore.ts';

/**
 * FINDINGS A PERSON CAN TRUST OR DISMISS IN A MINUTE (ADR-0064 §5.4, AI Explore E2.4).
 *
 * The model says what it saw and how bad it is; its severity is kept as it said it and never changed.
 * How far the step BACKS it is code's to say, from what that step recorded with no model:
 *
 *   crash       the system logged a crash or an ANR for the app, or it was gone, at that screen
 *   stuck       the last three turns' actions changed nothing on the screen: the same elements, the same text
 *   measured    a check with no model agrees: the a11y check, or a screen that froze after an action
 *   text_found  text the finding quotes is on that screen's element list
 *   screenshot  the step has a screenshot, and nothing more
 *   none        nothing to point at
 *
 * Ordered by evidence first and severity second, so the crash a model called "minor" still leads, and
 * a "critical" nobody can point at comes last. A finding graded `none` never becomes a draft bug on
 * its own (ADR-0060).
 */
export const EVIDENCE = ['crash', 'stuck', 'measured', 'text_found', 'screenshot', 'none'] as const;
export type Evidence = (typeof EVIDENCE)[number];

export interface FindingWords {
  title: string;
  severity: Severity;
  expected: string;
  actual: string;
}

export interface Anchor {
  elements: UiElement[];
  signals: StepSignals | null;
  screenshot: boolean;
  /**
   * Turns in a row, up to this finding, whose actions left the element list exactly as it was. Not
   * the screen's signature: that ignores text, and three fields typed into one form are one screen.
   */
  fruitless: number;
}

export interface Graded { evidence: Evidence; detail: string }

/** Turns in a row that changed nothing, and make a finding `stuck`. */
export const STUCK_TURNS = 3;

const ABOUT_A11Y = /\b(label|unlabel|name|screen ?reader|talk ?back|small|tiny|tap target|touch target|target size|hard to (tap|hit|press|reach)|accessib)/i;
const ABOUT_SLOW = /\b(slow|freez|froze|frozen|hang|hung|stuck|unresponsive|lag|wait|took .* seconds?|not respond)/i;

/** Text a finding quotes: “…”, "…", ‘…’ or '…', 2 to 120 characters. */
export function quotedIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/[“"‘']([^“”"‘’']{2,120})[”"’']/g)) out.push(m[1]!.trim());
  return out.filter(Boolean);
}

const normal = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

export function gradeFinding(f: FindingWords, a: Anchor): Graded {
  const s = a.signals;
  const words = `${f.title} ${f.actual}`;
  if (s?.fault) {
    return { evidence: 'crash', detail: `The system log shows ${s.fault.exception}${s.fault.at ? ` at ${s.fault.at}` : ''}.` };
  }
  if (s?.crash) {
    return {
      evidence: 'crash',
      detail: s.crash === 'anr' ? 'Android showed its “isn’t responding” dialog.'
        : s.crash === 'crash' ? 'Android showed its “has stopped” dialog.'
        : 'The app was not running after an action that does not explain it.',
    };
  }
  if (a.fruitless >= STUCK_TURNS) {
    return { evidence: 'stuck', detail: `The last ${a.fruitless} turns of actions changed nothing on this screen.` };
  }
  const a11y = s?.a11y;
  if (a11y && (a11y.unnamed.length || a11y.small.length) && ABOUT_A11Y.test(words)) {
    const parts = [
      a11y.unnamed.length ? `${a11y.unnamed.length} control${a11y.unnamed.length === 1 ? '' : 's'} with no name a screen reader can read` : null,
      a11y.small.length ? `${a11y.small.length} below ${a11y.min} ${a11y.unit}` : null,
    ].filter(Boolean);
    return { evidence: 'measured', detail: `The accessibility check found ${parts.join(' and ')} on this screen.` };
  }
  if (s?.frozen && ABOUT_SLOW.test(words)) {
    return { evidence: 'measured', detail: `The screen took ${(s.frozen / 1000).toFixed(1)} s to read after the action before it.` };
  }
  const texts = a.elements.flatMap((e) => [e.text, e.label].filter((v): v is string => !!v).map(normal));
  const found = quotedIn(f.actual).find((q) => texts.some((t) => t.includes(normal(q))));
  if (found) return { evidence: 'text_found', detail: `“${found.slice(0, 80)}” is on this screen.` };
  if (a.screenshot) return { evidence: 'screenshot', detail: 'A screenshot of this screen, and nothing more.' };
  return { evidence: 'none', detail: 'Nothing on this step backs it.' };
}

export const evidenceRank = (e: string) => {
  const i = (EVIDENCE as readonly string[]).indexOf(e);
  return i < 0 ? EVIDENCE.length : i;
};
export const severityRank = (s: string) => {
  const i = (SEVERITIES as readonly string[]).indexOf(s);
  return i < 0 ? SEVERITIES.length : i;
};

/** Evidence first, then severity, then the order they were found in. */
export function byEvidence<T extends { evidence: string; severity: string; createdAt?: string; stepN?: number }>(a: T, b: T): number {
  return evidenceRank(a.evidence) - evidenceRank(b.evidence)
    || severityRank(a.severity) - severityRank(b.severity)
    || String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''))
    || (a.stepN ?? 0) - (b.stepN ?? 0);
}

// ---------------------------------------------------------------- duplicate groups

/**
 * DUPLICATES ACROSS PERSONAS. Ten personas meet the same broken screen ten times; a person should read
 * it once. Two findings are the SAME when they were seen on the same screen (its signature) and their
 * titles share a RARE word: one that few of these findings use, so "button" or "text" joins nothing.
 * MAT measured rare shared title words at 97% precise and 31–43% recall, and chose precision; so do
 * we. A pair that shares a rare word on DIFFERENT screens is only "maybe the same": shown beside each
 * other, never merged. One screen and no rare word in common is two problems on one screen.
 */
export interface Groupable { id: string; title: string; screen: string | null }

export interface FindingGroup {
  /** The id of the group's first finding (in the order given). */
  id: string;
  members: string[];
  /** Other groups this one may be the same as. */
  maybe: string[];
}

const STOP = new Set([
  'the', 'and', 'for', 'not', 'are', 'but', 'with', 'this', 'that', 'there', 'when', 'from', 'into', 'onto', 'its',
  'has', 'have', 'was', 'were', 'can', 'cannot', 'does', 'did', 'doesn', 'isn', 'aren', 'wasn', 'don', 'after', 'before',
  'screen', 'page', 'app', 'button', 'text', 'shows', 'shown', 'show', 'missing', 'wrong', 'broken', 'error', 'issue',
  'problem', 'too', 'very', 'all', 'any', 'some', 'one', 'two', 'out', 'off', 'still', 'only', 'then', 'than',
]);

/**
 * A title's words, as compared: lower case, letters and digits of any script, three or more long.
 * Combining marks belong to their word: "İstanbul" lower-cases to "i" + U+0307, and a letters-only
 * match cut it to "stanbul". So do Hindi's vowel signs.
 */
export function titleWords(title: string): Set<string> {
  const words = title.toLowerCase().normalize('NFKC').match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return new Set(words.filter((w) => w.length >= 3 && !STOP.has(w)));
}

export function groupFindings(fs: Groupable[]): FindingGroup[] {
  const words = fs.map((f) => titleWords(f.title));
  const df = new Map<string, number>();
  for (const ws of words) for (const w of ws) df.set(w, (df.get(w) ?? 0) + 1);
  // Rare: shared, and used by at most a quarter of these findings (never fewer than two may share it).
  const ceiling = Math.max(2, Math.floor(fs.length / 4));
  const rareShared = (i: number, j: number) => [...words[i]!].some((w) => words[j]!.has(w) && df.get(w)! <= ceiling);

  const parent = fs.map((_, i) => i);
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i]!)));
  const maybePairs: Array<[number, number]> = [];
  for (let i = 0; i < fs.length; i++) {
    for (let j = i + 1; j < fs.length; j++) {
      const sameScreen = !!fs[i]!.screen && fs[i]!.screen === fs[j]!.screen;
      const shared = rareShared(i, j);
      if (sameScreen && shared) {
        const [a, b] = [root(i), root(j)];
        if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
      } else if (shared) {
        maybePairs.push([i, j]);
      }
    }
  }
  const groups = new Map<number, FindingGroup>();
  fs.forEach((f, i) => {
    const r = root(i);
    const g = groups.get(r) ?? { id: fs[r]!.id, members: [], maybe: [] };
    g.members.push(f.id);
    groups.set(r, g);
  });
  for (const [i, j] of maybePairs) {
    const [a, b] = [groups.get(root(i))!, groups.get(root(j))!];
    if (a === b) continue;
    if (!a.maybe.includes(b.id)) a.maybe.push(b.id);
    if (!b.maybe.includes(a.id)) b.maybe.push(a.id);
  }
  return [...groups.values()];
}
