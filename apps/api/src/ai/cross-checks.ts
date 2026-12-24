import type { LayoutText, ScreenLayout } from './signals.ts';

/**
 * CROSS-PERSONA CHECKS WITH NO MODEL (ADR-0064 §5.4, AI Explore E3.4). The same screen — the same
 * signature — seen on a phone set up as a persona (a locale, a large font) and on one left as it came
 * (the crawler's, a task's, an English persona's at normal size) is compared, text by text:
 *
 *   untranslated   text left in English under another language: the same words, by the same element,
 *                  as on the plain phone; or, under a language not written in Latin letters, Latin
 *                  words with none of that script around them, with or without a plain phone to compare
 *   truncated      under a large font, a text cut with an ellipsis the plain phone shows whole, or a
 *                  box that runs off the screen
 *   not_mirrored   under a right-to-left language, elements that stay where they are on the plain
 *                  phone instead of swapping sides
 *
 * Each is a `measured` finding: what code saw, never what a model thought it saw. Elements are matched
 * by their resource id, which must be unique on both screens; an app without ids is compared only by
 * the checks that need no partner.
 */

export type CrossKind = 'untranslated' | 'truncated' | 'not_mirrored';

export interface Profile { locale?: string | null; fontScale?: number | null }

export interface ProfiledScreen {
  runId: string;
  stepN: number;
  screen: string;
  layout: ScreenLayout;
  profile: Profile;
  /** Who saw it: a persona's name, "Crawler", a task. */
  who: string;
}

export interface CrossFinding {
  runId: string;
  stepN: number;
  screen: string;
  kind: CrossKind;
  title: string;
  expected: string;
  actual: string;
  /** What code measured, for the finding's evidence. */
  detail: string;
}

const RTL = new Set(['ar', 'fa', 'he', 'iw', 'ur', 'ps', 'yi']);
/** Languages not written in Latin letters, and what their script looks like. */
const SCRIPT: Record<string, RegExp> = {
  ar: /\p{Script=Arabic}/u, fa: /\p{Script=Arabic}/u, ur: /\p{Script=Arabic}/u, ps: /\p{Script=Arabic}/u,
  he: /\p{Script=Hebrew}/u, iw: /\p{Script=Hebrew}/u, yi: /\p{Script=Hebrew}/u,
  hi: /\p{Script=Devanagari}/u, mr: /\p{Script=Devanagari}/u, ne: /\p{Script=Devanagari}/u,
  bn: /\p{Script=Bengali}/u, ta: /\p{Script=Tamil}/u, te: /\p{Script=Telugu}/u, th: /\p{Script=Thai}/u,
  ja: /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u, zh: /\p{Script=Han}/u, ko: /\p{Script=Hangul}/u,
  ru: /\p{Script=Cyrillic}/u, uk: /\p{Script=Cyrillic}/u, bg: /\p{Script=Cyrillic}/u, el: /\p{Script=Greek}/u,
};

const lang = (p: Profile) => (p.locale ?? '').toLowerCase().split(/[-_]/)[0] ?? '';
/** A phone as it came: English (or no locale) at normal size. */
export const isPlain = (p: Profile) => (!p.locale || lang(p) === 'en') && !((p.fontScale ?? 1) > 1);

/** Latin words of three letters or more: what an untranslated label is made of. Not a URL, an address, a number. */
const LATIN_WORD = /\b[A-Za-z]{3,}\b/;
const NOT_WORDS = /https?:|www\.|@|^\s*[\d\s.,:%+-]+\s*$/;
const isWords = (t: string) => LATIN_WORD.test(t) && !NOT_WORDS.test(t);
const ELLIPSIS = /(…|\.\.\.)\s*$/;

const quote = (t: string) => `“${t.slice(0, 60)}”`;
const listed = (ts: string[]) => ts.slice(0, 3).map(quote).join(', ') + (ts.length > 3 ? ` and ${ts.length - 3} more` : '');

/** Elements by id, only those whose id is unique on the screen. */
function byId(texts: LayoutText[]): Map<string, LayoutText> {
  const seen = new Map<string, LayoutText | null>();
  for (const t of texts) if (t.id) seen.set(t.id, seen.has(t.id) ? null : t);
  return new Map([...seen].filter((e): e is [string, LayoutText] => e[1] !== null));
}

export function crossCheck(screens: ProfiledScreen[]): CrossFinding[] {
  const plain = new Map<string, ProfiledScreen>();
  for (const s of screens) if (isPlain(s.profile) && !plain.has(s.screen)) plain.set(s.screen, s);
  const out: CrossFinding[] = [];
  const once = new Set<string>();
  const add = (s: ProfiledScreen, f: Omit<CrossFinding, 'runId' | 'stepN' | 'screen'>) => {
    const key = `${s.runId}|${s.screen}|${f.kind}`;
    if (once.has(key)) return;
    once.add(key);
    out.push({ runId: s.runId, stepN: s.stepN, screen: s.screen, ...f });
  };

  for (const s of screens) {
    if (isPlain(s.profile)) continue;
    const base = plain.get(s.screen) ?? null;
    const mine = byId(s.layout.texts);
    const theirs = base ? byId(base.layout.texts) : new Map<string, LayoutText>();
    const pairs = [...mine].filter(([id]) => theirs.has(id)).map(([id, t]) => [t, theirs.get(id)!] as const);
    const l = lang(s.profile);

    // Left in English. With a plain phone to compare: the same words by the same element. Without one,
    // only where the language has a script of its own, and the text has none of it.
    if (l && l !== 'en') {
      const same = pairs.filter(([a, b]) => a.text === b.text && isWords(a.text)).map(([a]) => a.text);
      const script = SCRIPT[l];
      const foreign = script ? s.layout.texts.filter((t) => isWords(t.text) && !script.test(t.text)).map((t) => t.text) : [];
      const left = [...new Set([...same, ...foreign])];
      if (left.length) {
        add(s, {
          kind: 'untranslated', title: `Text left in English under ${s.profile.locale}`,
          expected: `Every label in the app’s ${s.profile.locale} text.`,
          actual: `${listed(left)} ${left.length === 1 ? 'is' : 'are'} still in English.`,
          detail: same.length && base
            ? `The same words by the same element as on the phone left as it came (${base.who}).`
            : `Latin words with none of the ${s.profile.locale} script in them.`,
        });
      }
    }

    // Cut at a large font: an ellipsis the plain phone has not got, or a box off the screen's edge.
    if ((s.profile.fontScale ?? 1) > 1) {
      const cut = s.layout.texts.filter((t) => ELLIPSIS.test(t.text)
        && !(t.id && theirs.has(t.id) && ELLIPSIS.test(theirs.get(t.id)!.text))).map((t) => t.text);
      const off = s.layout.texts.filter((t) => t.x + t.w > s.layout.size.width + 2 || t.x < -2).map((t) => t.text);
      const both = [...new Set([...cut, ...off])];
      if (both.length) {
        add(s, {
          kind: 'truncated', title: `Text cut off at font size ${s.profile.fontScale}×`,
          expected: 'Every label readable whole at a large font.',
          actual: `${listed(both)} ${both.length === 1 ? 'is' : 'are'} cut off${off.length ? ' or run off the screen' : ''}.`,
          detail: cut.length && base ? `An ellipsis the phone left as it came (${base.who}) does not show.`
            : cut.length ? 'The text ends in an ellipsis.' : 'Its box runs past the edge of the screen.',
        });
      }
    }

    // Not mirrored right to left: elements off the centre that stay on the same side.
    if (RTL.has(l) && base) {
      const W = s.layout.size.width || base.layout.size.width;
      const sided = pairs.filter(([, b]) => b.w < 0.7 * W && Math.abs(b.x + b.w / 2 - W / 2) > 0.1 * W);
      const stayed = sided.filter(([a, b]) => Math.abs((a.x + a.w / 2) - (W - (b.x + b.w / 2))) > 0.1 * W
        && Math.abs((a.x + a.w / 2) - (b.x + b.w / 2)) < 0.1 * W);
      if (sided.length >= 2 && stayed.length * 3 > sided.length * 2) {
        add(s, {
          kind: 'not_mirrored', title: `Layout not mirrored under ${s.profile.locale}`,
          expected: 'A right-to-left layout: what is on the left on an English phone is on the right.',
          actual: `${listed(stayed.map(([a]) => a.text))} ${stayed.length === 1 ? 'stays' : 'stay'} on the same side as on the English phone.`,
          detail: `${stayed.length} of ${sided.length} elements off the centre did not swap sides (compared with ${base.who}).`,
        });
      }
    }
  }
  return out;
}
