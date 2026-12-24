#!/usr/bin/env node
/**
 * SCORE FINDINGS AGAINST THE PLANTED BUGS (ADR-0064 §8, AI Explore E0.3).
 *
 *   node deploy/bench-score.mjs findings.json [bench/android/BUGS.json]
 *
 * `findings.json` is a list of findings, each `{ title, text?, screen? }` (what an explore run reports,
 * E2.4), or an object with a `findings` list. A finding matches a planted bug when one of the bug's
 * `match` expressions is found in its title or text (case aside) and, when the bug names a screen and
 * the finding names one, they are the same screen. Prints recall (planted bugs found), what each bug
 * was found by, what was missed, and the findings that matched no planted bug: real bugs nobody
 * planted, or false findings, for a person to read.
 *
 * The answer key is the quality bar for every prompt and model change (Arc P2-3). It is words, not a
 * model's opinion, so it can be read and argued with.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_BUGS = join(ROOT, 'bench', 'android', 'BUGS.json');

const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

export function sameScreen(bugScreen, findingScreen) {
  if (!bugScreen || !findingScreen) return true;
  const a = norm(bugScreen);
  const b = norm(findingScreen);
  return a === b || b.includes(a) || a.includes(b);
}

export function matches(bug, finding) {
  const words = `${finding.title ?? ''} ${finding.text ?? ''}`;
  return sameScreen(bug.screen, finding.screen) && bug.match.some((m) => new RegExp(m, 'i').test(words));
}

export function score(findings, key) {
  const list = Array.isArray(findings) ? findings : findings?.findings ?? [];
  const bugs = key.bugs;
  const matched = [];
  const used = new Set();
  for (const bug of bugs) {
    const by = list.flatMap((f, i) => (matches(bug, f) ? [i] : []));
    by.forEach((i) => used.add(i));
    if (by.length) matched.push({ bug: bug.id, findings: by });
  }
  const found = new Set(matched.map((m) => m.bug));
  return {
    recall: bugs.length ? matched.length / bugs.length : 0,
    found: matched.length,
    planted: bugs.length,
    matched,
    missed: bugs.filter((b) => !found.has(b.id)).map((b) => b.id),
    unmatched: list.flatMap((f, i) => (used.has(i) ? [] : [i])),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [findingsPath, bugsPath = DEFAULT_BUGS] = process.argv.slice(2);
  if (!findingsPath) {
    console.error('usage: node deploy/bench-score.mjs findings.json [BUGS.json]');
    process.exit(2);
  }
  const key = JSON.parse(readFileSync(bugsPath, 'utf8'));
  const findings = JSON.parse(readFileSync(findingsPath, 'utf8'));
  const r = score(findings, key);
  const list = Array.isArray(findings) ? findings : findings.findings ?? [];
  console.log(`recall ${r.found}/${r.planted} (${Math.round(r.recall * 100)}%)`);
  for (const m of r.matched) console.log(`  found ${m.bug}: ${m.findings.map((i) => JSON.stringify(list[i].title)).join(', ')}`);
  for (const id of r.missed) console.log(`  missed ${id}: ${key.bugs.find((b) => b.id === id).title}`);
  for (const i of r.unmatched) console.log(`  not planted: ${JSON.stringify(list[i].title)}${list[i].screen ? ` (${list[i].screen})` : ''}`);
  console.log(JSON.stringify({ at: new Date().toISOString(), recall: r.recall, found: r.found, planted: r.planted, missed: r.missed, unmatched: r.unmatched.length }));
}
