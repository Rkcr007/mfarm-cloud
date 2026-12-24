/**
 * THE PLANTED-BUG BENCHMARK, SCORED IN THE PRODUCT (AI Explore E0.3 → E5.3, ADR-0064 §8).
 *
 * `deploy/bench-score.mjs` scores a findings file against `bench/android/BUGS.json` from a laptop.
 * This scores what the farm already holds: every finding on a build of the benchmark app, against the
 * same answer key, with the same rule (a bug is found when one of its `match` expressions is in a
 * finding's words). So the baseline (E0.3) and every prompt or model change after it (E5.3) are one
 * read of a build, not an export.
 *
 * THE KEY IS A COPY (`bench-key.json`), because the API image holds `apps/api` only. A test keeps it
 * equal to `bench/android/BUGS.json`, and another keeps this scorer equal to the CLI's.
 *
 * ONE DIFFERENCE, said where the score is shown: a finding knows its screen by signature, not by the
 * title the key names ("Sign up"), so the screen is not checked. The key's words are specific enough
 * that this is rarely what decides a match, but it can only ever make recall look better, never worse.
 */
import { readFileSync } from 'node:fs';

export interface BenchBug { id: string; kind: string; screen: string | null; title: string; match: string[]; signal?: string | null }
export interface BenchFinding { id: string; title: string; expected?: string | null; actual?: string | null; run?: string; persona?: string | null }

export const BENCH_KEY = JSON.parse(readFileSync(new URL('./bench-key.json', import.meta.url), 'utf8')) as { app: string; bugs: BenchBug[] };
export const BENCH_APP = BENCH_KEY.app;

const words = (f: BenchFinding) => `${f.title ?? ''} ${f.expected ?? ''} ${f.actual ?? ''}`;

export function benchMatches(bug: BenchBug, f: BenchFinding): boolean {
  const w = words(f);
  return bug.match.some((m) => new RegExp(m, 'i').test(w));
}

export interface BenchScore {
  recall: number; found: number; planted: number;
  /** Each planted bug found, and the findings that found it. */
  matched: Array<{ bug: string; title: string; kind: string; findings: string[] }>;
  /** Each planted bug no finding matched. */
  missed: Array<{ bug: string; title: string; kind: string }>;
  /** Findings that matched no planted bug: a real bug nobody planted, or a false finding — read them. */
  unmatched: string[];
}

export function benchScore(findings: readonly BenchFinding[], bugs: readonly BenchBug[] = BENCH_KEY.bugs): BenchScore {
  const used = new Set<string>();
  const matched: BenchScore['matched'] = [];
  const missed: BenchScore['missed'] = [];
  for (const bug of bugs) {
    const by = findings.filter((f) => benchMatches(bug, f)).map((f) => f.id);
    by.forEach((id) => used.add(id));
    if (by.length) matched.push({ bug: bug.id, title: bug.title, kind: bug.kind, findings: by });
    else missed.push({ bug: bug.id, title: bug.title, kind: bug.kind });
  }
  return {
    recall: bugs.length ? matched.length / bugs.length : 0, found: matched.length, planted: bugs.length,
    matched, missed, unmatched: findings.filter((f) => !used.has(f.id)).map((f) => f.id),
  };
}
