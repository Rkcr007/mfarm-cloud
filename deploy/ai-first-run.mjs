// THE FIRST REAL-MODEL RUN, IN ONE COMMAND (#397, ADR-0071). Once the farm's model answers, this
// runs the three things every AI claim so far was tested without — against the lab's devices, through
// the public API, one after another — and prints what they found, what they cost and what failed:
//
//   1. an English-described test (C2): Settings search, the task `deploy/ai-eval.mjs` uses;
//   2. AI Explore (C14): each persona in PERSONAS explores a build of the planted-bug app (bench/android);
//   3. the benchmark (E0.3/E5.3): `GET /v1/ai/bench` on that build — recall, planted bugs found and
//      missed, and the findings that match nothing planted.
//
// Run it on the control plane, with the lab started (it stops by itself 60 minutes after the last run):
//
//   MFARM_API_KEY=$(cat ~/mfarm/deploy/.state/api_key) node deploy/ai-first-run.mjs
//   MFARM_API_KEY=… BENCH_APK=/tmp/pantry.apk PERSONAS=builtin:grace,builtin:layla BENCH_OUT=bench.json node deploy/ai-first-run.mjs
//
//   HUB        the API (default http://127.0.0.1:3000, the API on the control plane)
//   REGION     where the devices are (unset: any)
//   BENCH_APK  a Pantry build to upload first; unset, the newest dev.mfarm.bench build already uploaded
//   PERSONAS   comma-separated (default builtin:grace — 200% font, high contrast: the most planted bugs)
//   BENCH_OUT  where to write the bench answer, for `node deploy/bench-gate.mjs $BENCH_OUT --record`
//   SKIP       comma-separated steps to leave out: task, explore
//
// It refuses to start while readiness says no (no model, model refused, no device, no budget), so a
// misconfigured farm costs nothing. Each run costs model calls: about 10 for the task and up to 30 a
// persona; the run's own bill is printed. Exits 0 only when the task passed, every exploration ran,
// and the benchmark found at least one planted bug.

import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { summarise, table, TASKS } from './ai-eval.mjs';

export const BENCH_APP = 'dev.mfarm.bench';
const DONE = (s) => !['queued', 'running'].includes(s);

export function apiOf(hub, key, fetchImpl = fetch) {
  const base = hub.replace(/\/+$/, '');
  return async (method, path, body, contentType = 'application/json') => {
    const res = await fetchImpl(`${base}/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { 'content-type': contentType } : {}) },
      ...(body !== undefined ? { body: contentType === 'application/json' ? JSON.stringify(body) : body } : {}),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${JSON.stringify(json).slice(0, 400)}`);
    return json;
  };
}

/** Queue a run, wait for its end, and return it in ai-eval's numbers. */
async function runOne(api, label, body, { sleep, out, pollMs, deadlineMs }) {
  const started = await api('POST', '/ai/runs', body);
  const id = started.aiRun.id;
  out(`${label}: run ${id} queued`);
  const deadline = Date.now() + deadlineMs;
  let done;
  for (;;) {
    done = await api('GET', `/ai/runs/${id}`);
    if (DONE(done.aiRun.status)) break;
    if (Date.now() > deadline) throw new Error(`run ${id} (${label}) did not finish in ${Math.round(deadlineMs / 60000)} minutes`);
    await sleep(pollMs);
  }
  const row = summarise(label, done.aiRun, done.steps ?? []);
  out(`${label}: ${row.status}${row.stopReason ? ` (${row.stopReason})` : ''}, ${row.calls} calls, ₹${row.costInr}`
    + `${done.aiRun.summary ? ` — ${String(done.aiRun.summary).slice(0, 160)}` : ''}`);
  return { id, row, run: done.aiRun };
}

export async function firstRun({ api, env = {}, out = console.log, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = 3000 }) {
  const region = env.REGION || undefined;
  const skip = new Set((env.SKIP ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  const personas = (env.PERSONAS ?? 'builtin:grace').split(',').map((s) => s.trim()).filter(Boolean);
  const failures = [];
  const report = { at: null, model: null, ready: false, task: null, explore: [], bench: null, costInr: 0, failures };

  const ready = await api('GET', `/ai/readiness?platform=android${region ? `&region=${encodeURIComponent(region)}` : ''}`);
  for (const [name, c] of Object.entries(ready.checks ?? {})) out(`readiness ${name}: ${c.ok ? 'ok' : 'NO'} — ${c.message}${c.detail ? ` (${String(c.detail).slice(0, 200)})` : ''}`);
  if (!ready.ready) {
    failures.push(`not ready: ${ready.blocking} — ${ready.message}`);
    out(`\nNot started: ${ready.message}`);
    return report;
  }
  report.ready = true;
  const pricing = await api('GET', '/ai/pricing');
  report.model = pricing.model ?? null;
  out(`model ${pricing.model} · billing ${pricing.billing} · about ₹${pricing.profiles?.flash?.estimateInr} a call\n`);

  const opts = { sleep, out, pollMs };
  const rows = [];
  if (!skip.has('task')) {
    const t = TASKS.find((x) => x.id === 'settings-search');
    try {
      const r = await runOne(api, 'task: settings search', { prompt: t.prompt, profile: 'flash', ...(region ? { region } : {}) }, { ...opts, deadlineMs: 15 * 60_000 });
      report.task = r.row;
      rows.push(r.row);
      if (r.row.status !== 'passed') failures.push(`task ended ${r.row.status}${r.row.stopReason ? ` (${r.row.stopReason})` : ''}: ${r.run.summary ?? ''}`.trim());
    } catch (err) {
      failures.push(`task: ${err.message}`);
    }
  }

  if (!skip.has('explore')) {
    let build = null;
    try {
      if (env.BENCH_APK) {
        const up = await api('POST', `/apps?filename=pantry.apk`, readFileSync(env.BENCH_APK), 'application/vnd.android.package-archive');
        build = up.app ?? up;
        out(`uploaded ${env.BENCH_APK}: build ${build.id}`);
      } else {
        build = (await api('GET', `/apps?package=${BENCH_APP}&limit=1`)).apps?.[0] ?? null;
      }
    } catch (err) {
      failures.push(`bench build: ${err.message}`);
    }
    if (!build?.id) {
      if (!failures.some((f) => f.startsWith('bench build'))) {
        failures.push(`no ${BENCH_APP} build on this farm: build it (bench/android/build.sh) and pass BENCH_APK`);
      }
    } else {
      for (const persona of personas) {
        try {
          const r = await runOne(api, `explore: ${persona}`, { mode: 'explore', persona, appId: build.id, ...(region ? { region } : {}) },
            { ...opts, deadlineMs: 30 * 60_000 });
          report.explore.push({ persona, ...r.row, findings: r.run.findings ?? null });
          rows.push(r.row);
          if (r.row.status !== 'explored') failures.push(`explore ${persona} ended ${r.row.status}${r.row.stopReason ? ` (${r.row.stopReason})` : ''}`);
        } catch (err) {
          failures.push(`explore ${persona}: ${err.message}`);
        }
      }
      try {
        const bench = await api('GET', `/ai/bench?build=${build.id}`);
        report.bench = { build: build.id, recall: bench.recall, found: bench.found, planted: bench.planted,
          missed: (bench.missed ?? []).map((m) => m.bug), unmatched: (bench.unmatched ?? []).length, promptFingerprint: bench.promptFingerprint };
        if (env.BENCH_OUT) writeFileSync(env.BENCH_OUT, JSON.stringify(bench, null, 2));
        out(`\nbenchmark: recall ${(bench.recall * 100).toFixed(0)}% — ${bench.found} of ${bench.planted} planted bugs found`
          + `; missed ${report.bench.missed.join(', ') || 'none'}; ${report.bench.unmatched} findings matched nothing planted`
          + `${env.BENCH_OUT ? ` (written to ${env.BENCH_OUT}: node deploy/bench-gate.mjs ${env.BENCH_OUT} --record)` : ''}`);
        if (!bench.found) failures.push('the benchmark found no planted bug');
      } catch (err) {
        failures.push(`bench: ${err.message}`);
      }
    }
  }

  report.costInr = Math.round(rows.reduce((n, r) => n + (Number(r.costInr) || 0), 0) * 100) / 100;
  if (rows.length) out(`\n${table(rows)}`);
  out(`\ncost ₹${report.costInr} · ${failures.length ? `${failures.length} failure(s):\n  - ${failures.join('\n  - ')}` : 'no failures'}`);
  report.at = new Date().toISOString();
  return report;
}

export const passed = (report) => report.ready && report.failures.length === 0;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const key = process.env.MFARM_API_KEY;
  if (!key) {
    console.error('MFARM_API_KEY is required (deploy/.state/api_key on the control plane)');
    process.exit(2);
  }
  const report = await firstRun({ api: apiOf(process.env.HUB ?? 'http://127.0.0.1:3000', key), env: process.env })
    .catch((err) => { console.error(err.message); process.exit(2); });
  console.log(JSON.stringify(report));
  process.exit(passed(report) ? 0 : 1);
}
