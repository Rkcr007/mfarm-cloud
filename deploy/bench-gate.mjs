#!/usr/bin/env node
/**
 * THE BENCHMARK GATE (AI Explore E5.3, Arc P2-3 #312): a prompt or model change may not find fewer of
 * the planted bugs than the one before it.
 *
 *   curl -s -H "authorization: Bearer $K" "$U/v1/ai/bench?build=$BUILD" > bench.json
 *   node deploy/bench-gate.mjs bench.json            say whether this score may be recorded
 *   node deploy/bench-gate.mjs bench.json --record   and record it in bench/baseline.json
 *
 * `bench.json` is what the farm scored (`GET /v1/ai/bench`): it says which prompt the farm ran
 * (`promptFingerprint`) and on which model. It is refused when that prompt is not this checkout's
 * (deploy first, or check out what is deployed), and when recall dropped or unmatched findings grew
 * beyond `--allow-drop N` / `--allow-noise N` (defaults 0 and 2). Exit 0 when it may be recorded.
 *
 * The farm measures the prompt it runs, so the gate is after a deploy, not before a merge: a refused
 * score means revert the change. CI's part is `bench-gate.test.ts`: a prompt change cannot merge
 * without being recorded, which marks the old score stale.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const BASELINE = join(ROOT, 'bench', 'baseline.json');

/** Whether `next` may replace `prev`. A first score always may. */
export function gateVerdict(prev, next, { allowDrop = 0, allowNoise = 2 } = {}) {
  if (prev.found === null || prev.planted === null) {
    return { ok: true, words: `First score: ${next.found} of ${next.planted} planted bugs found.` };
  }
  if (prev.planted !== next.planted) {
    return { ok: false, words: `The answer key changed (${prev.planted} planted bugs, now ${next.planted}): measure the old prompt on it first.` };
  }
  if (next.found < prev.found - allowDrop) {
    return { ok: false, words: `Recall dropped: ${next.found} of ${next.planted} found, was ${prev.found}. Revert the prompt or model change.` };
  }
  if (prev.unmatched !== null && next.unmatched > prev.unmatched + allowNoise) {
    return { ok: false, words: `Unmatched findings grew from ${prev.unmatched} to ${next.unmatched}: read them before accepting this change.` };
  }
  return { ok: true, words: `${next.found} of ${next.planted} found (was ${prev.found}); ${next.unmatched} unmatched (was ${prev.unmatched ?? 'not counted'}).` };
}

/** The farm's answer as the gate reads it; throws on one that is not a bench score. */
export function readScore(bench) {
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const found = n(bench?.found);
  const planted = n(bench?.planted);
  if (found === null || planted === null || !Array.isArray(bench?.unmatched)) throw new Error('Not a bench score: save GET /v1/ai/bench?build=… and pass that.');
  if (typeof bench.promptFingerprint !== 'string') throw new Error('The farm did not say which prompt it ran: it is older than the gate, deploy it first.');
  return { found, planted, unmatched: bench.unmatched.length, recall: planted ? found / planted : 0,
    fingerprint: bench.promptFingerprint, model: typeof bench.model === 'string' ? bench.model : null, build: bench.build ?? null };
}

/** The whole check: { ok, words, next? } where `next` is the baseline to write. */
export function gate(baseline, bench, opts = {}, now = new Date()) {
  const score = readScore(bench);
  if (score.fingerprint !== baseline.fingerprint) {
    return { ok: false, words: `The farm ran prompt ${score.fingerprint}; this checkout's is ${baseline.fingerprint}. Measure the deployed commit.` };
  }
  if (!score.found && !score.unmatched) return { ok: false, words: 'Nothing was found at all: the runs did not explore (read them) — not a score to record.' };
  const v = gateVerdict(baseline, score, opts);
  if (!v.ok) return v;
  const model = baseline.model && score.model && baseline.model !== score.model ? ` Model ${baseline.model} → ${score.model}.` : '';
  return { ...v, words: v.words + model, next: {
    fingerprint: score.fingerprint, model: score.model, recall: Math.round(score.recall * 1000) / 1000, found: score.found,
    planted: score.planted, unmatched: score.unmatched, measuredAt: now.toISOString(), build: score.build, stale: false,
  } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--') && !/^\d+$/.test(a));
  const num = (flag, d) => { const i = args.indexOf(flag); return i >= 0 ? Number(args[i + 1]) : d; };
  if (!file) {
    console.error('usage: node deploy/bench-gate.mjs bench.json [--record] [--allow-drop N] [--allow-noise N]');
    process.exit(2);
  }
  const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
  let r;
  try {
    r = gate(baseline, JSON.parse(readFileSync(file, 'utf8')), { allowDrop: num('--allow-drop', 0), allowNoise: num('--allow-noise', 2) });
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  console.log(`${r.ok ? 'PASS' : 'REFUSED'}: ${r.words}`);
  if (r.ok && args.includes('--record')) {
    writeFileSync(BASELINE, `${JSON.stringify(r.next, null, 2)}\n`);
    console.log('Recorded in bench/baseline.json: commit it.');
  }
  process.exit(r.ok ? 0 : 1);
}
