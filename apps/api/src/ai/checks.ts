/**
 * CHECKS ON A ROUTE, AND A BUG KEPT AS A TEST (E4.1, plan §5.5). A saved route (ADR-0046 phase 2) ends
 * in one `expect`; it can also carry checks — text that must, or must not, be on the screen at its end.
 * A check written from a finding records what the finding SAW (`observed: 'failed'`): the known bug.
 *
 * The verdicts, as Explore-Compile-Replay has them:
 *   passed  every check holds, none was a known bug
 *   failed  a check that held before (a guard) does not: a regression
 *   bug     every guard holds, and a known bug is still there, as observed
 *   fixed   every guard holds, and a known bug is gone: the next version keeps the check as a guard
 *
 * A repair (the model taking over where the route went stale) writes the next version of the route; it
 * never drops a check, and never turns a guard back into a known bug (`carryChecks`).
 *
 * Pure: the agent judges, the store keeps. No model is involved in any of it.
 */
import type { UiElement } from '@mfarm/protocol';
import { quotedIn } from './findings.ts';

export interface RouteCheck {
  kind: 'visible' | 'not_visible';
  /** The text, as the screen shows it: matched case- and space-insensitively, as `expect` is. */
  text: string;
  /** `failed`: the check failed when it was written — a known bug. Null: a guard. */
  observed: 'failed' | null;
  /** The finding it was written from, when it was. */
  finding: string | null;
}

export interface CheckResult extends RouteCheck {
  /** Whether it holds now. */
  held: boolean;
}

export type CheckVerdict = 'passed' | 'failed' | 'bug' | 'fixed';

export const MAX_CHECKS = 20;
export const MAX_CHECK_TEXT = 200;

const normal = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

/** Whether `text` is on the screen: in an element's text, label or id, as `expect` is looked for. */
export function onScreen(elements: UiElement[], text: string): boolean {
  const want = normal(text);
  if (!want) return false;
  return elements.some((e) => [e.text, e.label, e.id].some((v) => v !== null && normal(v).includes(want)));
}

export function holds(c: RouteCheck, elements: UiElement[]): boolean {
  const seen = onScreen(elements, c.text);
  return c.kind === 'visible' ? seen : !seen;
}

/** The run's verdict from its checks, and a line saying so. `expectHeld` is the route's own `expect`. */
export function judgeChecks(results: CheckResult[]): { verdict: CheckVerdict; summary: string } {
  const broken = results.filter((r) => r.observed === null && !r.held);
  const known = results.filter((r) => r.observed === 'failed');
  const still = known.filter((r) => !r.held);
  if (broken.length) {
    return { verdict: 'failed', summary: `A check that held before does not: ${checkWords(broken[0]!)}${broken.length > 1 ? ` (and ${broken.length - 1} more)` : ''}.` };
  }
  if (still.length) {
    return { verdict: 'bug', summary: `The known bug is still there: ${checkWords(still[0]!, true)}${still.length > 1 ? ` (and ${still.length - 1} more)` : ''}.` };
  }
  if (known.length) {
    return { verdict: 'fixed', summary: `Fixed: ${checkWords(known[0]!)} now holds${known.length > 1 ? ` (and ${known.length - 1} more)` : ''}; kept as a guard.` };
  }
  return { verdict: 'passed', summary: `Every check holds (${results.length}).` };
}

/** A check in words: "“Pantry” is not on the screen". `failing` words it as what is wrong now. */
export function checkWords(c: RouteCheck, failing = false): string {
  const q = `“${c.text}”`;
  if (failing) return c.kind === 'visible' ? `${q} is not on the screen` : `${q} is still on the screen`;
  return c.kind === 'visible' ? `${q} is on the screen` : `${q} is not on the screen`;
}

/** After a `fixed` run: each known bug that now holds becomes a guard. Nothing else changes. */
export function guarded(checks: RouteCheck[], results: CheckResult[]): RouteCheck[] {
  return checks.map((c) => {
    const r = results.find((x) => x.kind === c.kind && normal(x.text) === normal(c.text));
    return c.observed === 'failed' && r?.held ? { ...c, observed: null } : c;
  });
}

/**
 * A repaired route's checks: every check the old version had, and any new one — never fewer, and a
 * guard never back to a known bug. Two checks are one when they look for the same text the same way.
 */
export function carryChecks(before: RouteCheck[], after: RouteCheck[]): RouteCheck[] {
  const key = (c: RouteCheck) => `${c.kind}|${normal(c.text)}`;
  const out = new Map<string, RouteCheck>();
  for (const c of [...before, ...after]) {
    const had = out.get(key(c));
    if (!had) { out.set(key(c), c); continue; }
    // The stronger of the two: a guard outranks a known bug.
    if (had.observed === 'failed' && c.observed === null) out.set(key(c), { ...had, observed: null });
  }
  return [...out.values()].slice(0, MAX_CHECKS);
}

/** What a finding gives a check from: its evidence, what it says it saw, and the screen it saw it on. */
export interface FindingForCheck {
  id: string;
  evidence: string;
  evidence_detail: string;
  actual: string;
}

/**
 * The check a finding becomes, or null when it names nothing a screen can be searched for. A finding
 * whose quoted text was ON its screen (`text_found`), or the text-measuring cross checks (left in
 * English, cut off — E3.4), becomes "this text is not on the screen", observed failed: while it shows,
 * the bug is there. A layout that did not mirror, a crash, a stuck screen: no text to look for.
 */
export function checkFromFinding(f: FindingForCheck, elements: UiElement[] | null = null): RouteCheck | null {
  const measured = f.evidence === 'measured' && /^cross:(untranslated|truncated) /.test(f.evidence_detail);
  if (f.evidence !== 'text_found' && !measured) return null;
  const quotes = quotedIn(f.actual).map((q) => q.trim()).filter((q) => q.length > 0 && q.length <= MAX_CHECK_TEXT);
  // The quote that was on the screen, when the screen is known; otherwise the first.
  const text = (elements ? quotes.find((q) => onScreen(elements, q)) : undefined) ?? quotes[0];
  return text ? { kind: 'not_visible', text, observed: 'failed', finding: f.id } : null;
}

/** Whether a stored value is a list of checks (the column is jsonb; the API validates what it writes). */
export function isChecks(v: unknown): v is RouteCheck[] {
  return Array.isArray(v) && v.every((c) => c && typeof c === 'object'
    && (c.kind === 'visible' || c.kind === 'not_visible') && typeof c.text === 'string'
    && (c.observed === 'failed' || c.observed === null));
}
