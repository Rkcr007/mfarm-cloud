// Tests for deploy/ai-first-run.mjs against a FAKE farm API: the first real-model run must refuse a
// farm that is not ready (costing nothing), run task → explorations → benchmark in that order, and
// report score, cost and every failure — without a model, a device or a network.
//
//   node --test deploy/ai-first-run.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { apiOf, firstRun, passed, BENCH_APP } from './ai-first-run.mjs';

const READY = { ready: true, blocking: null, message: null, checks: {
  configured: { ok: true, message: 'AI runs are switched on for this farm.' },
  model: { ok: true, message: 'Ready.' },
  devices: { ok: true, message: '2 of 2 Android devices free.' },
  budget: { ok: true, message: '₹2000 of ₹2000 left this month.' },
} };

const step = (input, output) => ({ tokens: { input, output }, action: { tool: 'tap_element', input: {} } });

/** A farm whose runs end as told: `ends[mode]` is the final status. Records every request. */
function fakeFarm({ ready = READY, ends = { task: 'passed', explore: 'explored' }, builds = [{ id: 'b-1', packageName: BENCH_APP }], bench } = {}) {
  const calls = [];
  const runs = new Map();
  let n = 0;
  const api = async (method, path, body) => {
    calls.push(`${method} ${path}`);
    if (path.startsWith('/ai/readiness')) return ready;
    if (path === '/ai/pricing') return { model: 'gemini-3.8-flash', billing: 'measured', profiles: { flash: { estimateInr: 1.2 } } };
    if (method === 'POST' && path === '/ai/runs') {
      const id = `r-${++n}`;
      const mode = body.mode ?? 'task';
      runs.set(id, { mode, polls: 0, body });
      return { aiRun: { id, status: 'queued' } };
    }
    const m = /^\/ai\/runs\/(r-\d+)$/.exec(path);
    if (m) {
      const r = runs.get(m[1]);
      r.polls++;
      if (r.polls < 2) return { aiRun: { id: m[1], status: 'running' }, steps: [] };
      const status = ends[r.mode];
      return {
        aiRun: { id: m[1], status, stopReason: status === 'error' ? 'model_error' : null, costInr: r.mode === 'task' ? 4.5 : 20.25,
          summary: status === 'error' ? 'The model could not be reached: 403 from aiplatform.googleapis.com' : 'done', findings: r.mode === 'explore' ? 3 : null,
          startedAt: '2026-12-25T10:00:00Z', endedAt: '2026-12-25T10:01:00Z' },
        steps: [step(3000, 100), step(2800, 120)],
      };
    }
    if (path.startsWith('/apps?package=')) return { apps: builds };
    if (path.startsWith('/ai/bench?build=')) {
      return bench ?? { recall: 3 / 13, found: 3, planted: 13, missed: [{ bug: 'B01' }, { bug: 'B02' }], unmatched: ['f-9'], promptFingerprint: 'abc' };
    }
    throw new Error(`${method} ${path} → 404`);
  };
  return { api, calls, runs };
}

const quiet = () => {};
const noSleep = async () => {};

test('a ready farm runs the task, each persona, then scores the benchmark, and sums the cost', async () => {
  const farm = fakeFarm();
  const lines = [];
  const report = await firstRun({ api: farm.api, env: { PERSONAS: 'builtin:grace,builtin:layla', REGION: 'lab' }, out: (l) => lines.push(l), sleep: noSleep });
  assert.equal(passed(report), true, report.failures.join('; '));
  const posts = farm.calls.filter((c) => c === 'POST /ai/runs').length;
  assert.equal(posts, 3);
  const bodies = [...farm.runs.values()].map((r) => r.body);
  assert.equal(bodies[0].region, 'lab');
  assert.deepEqual(bodies.slice(1).map((b) => [b.mode, b.persona, b.appId]), [['explore', 'builtin:grace', 'b-1'], ['explore', 'builtin:layla', 'b-1']]);
  assert.equal(report.model, 'gemini-3.8-flash');
  assert.equal(report.task.calls, 2);
  assert.equal(report.costInr, 45);
  assert.deepEqual(report.bench, { build: 'b-1', recall: 3 / 13, found: 3, planted: 13, missed: ['B01', 'B02'], unmatched: 1, promptFingerprint: 'abc' });
  assert.ok(lines.some((l) => /recall 23% — 3 of 13 planted bugs found; missed B01, B02/.test(l)), lines.join('\n'));
  // The bench is read after every exploration ended, not before.
  assert.ok(farm.calls.lastIndexOf('GET /ai/bench?build=b-1') > farm.calls.lastIndexOf('POST /ai/runs'));
});

test('a farm that is not ready is refused before anything is queued — the first run costs nothing', async () => {
  const farm = fakeFarm({ ready: { ready: false, blocking: 'model', message: 'The AI model provider refused this farm\'s key access.',
    checks: { ...READY.checks, model: { ok: false, message: 'refused', detail: 'PERMISSION_DENIED: Vertex AI API has not been used in project mfarm-cloud' } } } });
  const lines = [];
  const report = await firstRun({ api: farm.api, out: (l) => lines.push(l), sleep: noSleep });
  assert.equal(passed(report), false);
  assert.equal(farm.calls.filter((c) => c.startsWith('POST')).length, 0);
  assert.match(report.failures[0], /^not ready: model/);
  assert.ok(lines.some((l) => /readiness model: NO — refused \(PERMISSION_DENIED/.test(l)));
});

test('every failure is reported, and one failing step does not stop the others', async () => {
  const farm = fakeFarm({ ends: { task: 'failed', explore: 'error' }, bench: { recall: 0, found: 0, planted: 13, missed: [], unmatched: [] } });
  const report = await firstRun({ api: farm.api, out: quiet, sleep: noSleep });
  assert.equal(passed(report), false);
  assert.equal(report.failures.length, 3, report.failures.join('\n'));
  assert.match(report.failures[0], /^task ended failed/);
  assert.match(report.failures[1], /^explore builtin:grace ended error \(model_error\)/);
  assert.equal(report.failures[2], 'the benchmark found no planted bug');
});

test('no benchmark build on the farm says how to make one; SKIP leaves steps out', async () => {
  const farm = fakeFarm({ builds: [] });
  const report = await firstRun({ api: farm.api, env: { SKIP: 'task' }, out: quiet, sleep: noSleep });
  assert.equal(report.task, null);
  assert.match(report.failures[0], /no dev\.mfarm\.bench build on this farm: build it \(bench\/android\/build\.sh\) and pass BENCH_APK/);
  const none = fakeFarm();
  const r2 = await firstRun({ api: none.api, env: { SKIP: 'task,explore' }, out: quiet, sleep: noSleep });
  assert.equal(none.calls.filter((c) => c.startsWith('POST')).length, 0);
  assert.equal(passed(r2), true);
});

test('the API client sends the key and JSON, an APK as raw bytes, and says the status of a refusal', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    if (url.endsWith('/v1/ai/pricing')) return new Response(JSON.stringify({ error: 'nope' }), { status: 503 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const api = apiOf('https://farm.example/', 'k-123', fetchImpl);
  await api('POST', '/ai/runs', { prompt: 'x' });
  await api('POST', '/apps?filename=pantry.apk', Buffer.from('PK'), 'application/vnd.android.package-archive');
  await assert.rejects(api('GET', '/ai/pricing'), /GET \/ai\/pricing → 503/);
  assert.equal(seen[0].url, 'https://farm.example/v1/ai/runs');
  assert.equal(seen[0].init.headers.authorization, 'Bearer k-123');
  assert.equal(seen[0].init.body, '{"prompt":"x"}');
  assert.equal(seen[1].init.headers['content-type'], 'application/vnd.android.package-archive');
  assert.ok(Buffer.isBuffer(seen[1].init.body));
  assert.equal(seen[2].init.headers['content-type'], undefined);
});
