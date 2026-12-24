/**
 * TWO BUILDS, THE SAME PERSONAS, ONE TABLE (E4.3, plan §5.5). What a new build made better or worse
 * for each person: their score and findings on each build side by side, and every problem marked
 * `new` (only the new build has it), `gone` (only the old one did) or `both`.
 *
 * Problems are grouped across the two builds as one build's are (`groupFindings`: one screen and a
 * rare shared word), and one more way: a check of code's own (E3.4, "Text left in English under
 * ar-EG") is the same problem on both builds when the same persona hit the same check — its title is
 * code's, not a model's, and the screen it was on may have been renamed by the very change compared.
 *
 * Pure, and no model: the explorations already ran.
 */
import { groupFindings } from './findings.ts';

export interface CompareRun {
  id: string; build: string; persona: string; status: string; score: number | null; findings: number;
  /** Screens the run reached, from the build's map (its lane). */
  screens: number;
  createdAt: string;
}

export interface CompareFinding {
  id: string; run: string; build: string; title: string; screen: string | null; persona: string | null; check: string | null;
}

export interface ComparedPersona {
  persona: string;
  base: Omit<CompareRun, 'build' | 'persona'> | null;
  build: Omit<CompareRun, 'build' | 'persona'> | null;
  /** The score's move, when both have one: + better, − worse. */
  scoreChange: number | null;
}

export interface ComparedGroup {
  /** The group's first finding: the lead. */
  id: string;
  change: 'new' | 'gone' | 'both';
  base: string[];
  build: string[];
}

export interface Comparison {
  personas: ComparedPersona[];
  groups: ComparedGroup[];
  counts: { new: number; gone: number; both: number };
}

const strip = ({ build: _b, persona: _p, ...rest }: CompareRun) => rest;

/** The newest run per persona on each build: the one the table compares. */
export function compareBuilds(baseId: string, buildId: string, runs: CompareRun[], findings: CompareFinding[]): Comparison {
  const latest = new Map<string, CompareRun>();
  for (const r of runs) {
    const k = `${r.build}|${r.persona}`;
    const had = latest.get(k);
    if (!had || r.createdAt > had.createdAt) latest.set(k, r);
  }
  const names = [...new Set(runs.map((r) => r.persona))].sort((a, b) => a.localeCompare(b));
  const personas = names.map((persona) => {
    const b = latest.get(`${baseId}|${persona}`);
    const h = latest.get(`${buildId}|${persona}`);
    return {
      persona,
      base: b ? strip(b) : null,
      build: h ? strip(h) : null,
      scoreChange: b?.score != null && h?.score != null ? h.score - b.score : null,
    };
  });

  // Only the compared runs' findings: an older run of the same persona is not this table's.
  const kept = new Set([...latest.values()].map((r) => r.id));
  const fs = findings.filter((f) => kept.has(f.run));
  const groups = groupFindings(fs.map((f) => ({ id: f.id, title: f.title, screen: f.screen })));
  // Code's own checks: the same check, by the same persona, is one problem on both builds.
  const groupOf = new Map<string, number>();
  groups.forEach((g, i) => g.members.forEach((m) => groupOf.set(m, i)));
  const byCheck = new Map<string, number>();
  const parent = groups.map((_, i) => i);
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i]!)));
  for (const f of fs) {
    if (!f.check || !f.persona) continue;
    const k = `${f.check}|${f.persona}`;
    const i = groupOf.get(f.id)!;
    const j = byCheck.get(k);
    if (j === undefined) byCheck.set(k, i);
    else { const [a, b] = [root(i), root(j)]; if (a !== b) parent[Math.max(a, b)] = Math.min(a, b); }
  }
  const merged = new Map<number, string[]>();
  groups.forEach((g, i) => merged.set(root(i), [...(merged.get(root(i)) ?? []), ...g.members]));
  const buildOf = new Map(fs.map((f) => [f.id, f.build]));
  const out: ComparedGroup[] = [...merged.values()].map((members) => {
    const base = members.filter((m) => buildOf.get(m) === baseId);
    const build = members.filter((m) => buildOf.get(m) === buildId);
    return { id: members[0]!, change: base.length && build.length ? 'both' : build.length ? 'new' : 'gone', base, build };
  });
  // New first — what the change did — then what it fixed, then what stayed.
  const order = { new: 0, gone: 1, both: 2 } as const;
  out.sort((a, b) => order[a.change] - order[b.change]);
  return {
    personas,
    groups: out,
    counts: { new: out.filter((g) => g.change === 'new').length, gone: out.filter((g) => g.change === 'gone').length, both: out.filter((g) => g.change === 'both').length },
  };
}
