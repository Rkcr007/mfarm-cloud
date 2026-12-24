/**
 * The AI testing screens' LOADERS, not their renderers.
 *
 * WHY THIS FILE EXISTS. Every AI test in `console-screens.test.ts` seeds `state.ai` and renders it,
 * which cannot see the bug found on the farm on 2026-09-26: "Recent AI runs" said "Loading…" for
 * good, so a person who started a run could not find it again. The three loaders run together on
 * arrival, and `loadAiPricing` wrote back a copy of `state.ai` it had taken BEFORE its request —
 * so when the prices answered after the run list, the list was erased and `loading: true` restored,
 * and `loadAiRuns` never runs while that flag is set. Only responses that resolve out of order can
 * produce that, which is why this needed a `fetch` whose answers the test hands out one at a time —
 * the shape `console-runs-loader.test.ts` uses for the same family of defect.
 */
process.env.RATE_LIMIT_MAX = '10000';
process.env.WORKER_REGISTRATION_TOKEN = 'test-registration-secret';

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, writeFile, rm, mkdtemp } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { installDom, textOf, findByText, findByClass, findAllByText } from './dom-shim.ts';

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mod: any;
let dir = '';

/** Every request the console has made and nobody has answered yet. */
interface Pending { url: string; method: string; body: unknown; answer(body: unknown): void }
let pending: Pending[] = [];

function stubFetch() {
  pending = [];
  (globalThis as unknown as { fetch: unknown }).fetch = (url: string, init: { method?: string; body?: string } = {}) => new Promise((res) => {
    pending.push({
      url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null,
      answer: (body) => res({ ok: true, status: 200, text: async () => JSON.stringify(body) }),
    });
  });
}

/** The request for exactly this URL, taken off the queue so the test decides when it answers. */
function take(url: string): Pending {
  const i = pending.findIndex((p) => p.url === url);
  assert.ok(i >= 0, `nothing asked for ${url}; waiting: ${pending.map((p) => p.url).join(', ') || 'nothing'}`);
  return pending.splice(i, 1)[0]!;
}

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

const RUN = {
  id: 'air-5', prompt: 'Open Settings and check Display', profile: 'flash', platform: 'android',
  region: 'lab', appRef: null, stepCap: 40, status: 'passed', stopReason: null, summary: 'Display opened',
  evidence: 'Display', model: 'm', sessionId: 'sess-5', runId: 'run-5', steps: 2, costInr: 8,
  createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
  cancelRequested: false, createdBy: 'someone@mfarm.local', trigger: 'manual', test: null,
};
const PRICING = {
  configured: true, currency: '₹', diagnoseEstimateInr: 12,
  profiles: { flash: { estimateInr: 4, stepCap: 40 }, pro: { estimateInr: 9, stepCap: 80 } },
  budget: { spentInr: 8, budgetInr: 2000 },
};

/** Arrive as a person does: nothing loaded, nothing in flight. */
function fresh(route: { name: string; id?: string }) {
  mod.state.route = { name: route.name, id: route.id ?? null };
  mod.state.ai = {
    ...mod.state.ai,
    runs: [], loaded: false, loading: false, pricing: null, pricingLoading: false,
    detail: null, detailLoading: false, tests: [], testsLoaded: false, testsLoading: false,
  };
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mfarm-console-ai-loader-'));
  const modules = (await readdir(PUBLIC)).filter((f) => f.endsWith('.js'));
  const rewrite = (src: string) => src.replace(
    /from '\/([\w.-]+\.js)'/g, (_m, f) => `from '${pathToFileURL(join(dir, f)).href}'`);
  for (const name of modules) {
    await writeFile(join(dir, name), rewrite(await readFile(join(PUBLIC, name), 'utf8')));
  }

  installDom();
  stubFetch();
  mod = await import(pathToFileURL(join(dir, 'console.js')).href);
  clearInterval(mod.state.poll);
  clearInterval(mod.state.tick);
  await settle();
});

after(async () => {
  clearInterval(mod?.state?.poll);
  clearInterval(mod?.state?.tick);
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('the AI testing loaders', () => {
  test('the Personas lens asks for the personas, and shows the library and the org\u2019s own in the server\u2019s words (E2.2)', async () => {
    stubFetch();
    fresh({ name: 'ai' });
    mod.state.route = { name: 'ai', id: null, lens: 'personas' };
    mod.state.ai.personas = { items: [], loaded: false, loading: false };
    assert.match(textOf(mod.SCREENS.ai()), /Loading…/);
    take('/v1/ai/personas').answer({ aiPersonas: [
      { id: 'builtin:layla', name: 'Layla', about: 'Pharmacist, 39. Reads Arabic.', goal: 'Do the main task end to end.',
        settings: { locale: 'ar-EG' }, settingsText: 'app language ar-EG', builtIn: true },
      { id: 'b1e2', name: 'Priya', about: 'Accountant, 52.', goal: 'Pay a bill.', settings: { fontScale: 1.3 },
        settingsText: 'font 130%', colourFilter: 'tritanopia', builtIn: false },
    ] });
    await settle();
    const text = textOf(mod.SCREENS.ai());
    assert.match(text, /Layla/);
    assert.match(text, /Phone: app language ar-EG/);
    assert.match(text, /Your own/);
    assert.match(text, /Priya/);
    assert.match(text, /Phone: font 130%; sees as blue-yellow colour blind \(tritanopia\)/);
    assert.doesNotMatch(text, /Loading…/);
  });

  test('the run list survives the prices answering after it — it said "Loading…" for good', async () => {
    stubFetch();
    fresh({ name: 'ai' });
    mod.SCREENS.ai(); // arrival: the screen asks for everything it has not got, all at once
    // The most recent 100: the list's search and filters work over those, in the browser (2026-09-27).
    const runs = take('/v1/ai/runs?limit=100');
    const pricing = take('/v1/ai/pricing');

    runs.answer({ aiRuns: [RUN] });
    await settle();
    pricing.answer(PRICING); // AFTER the list — the order the farm produced
    await settle();

    assert.equal(mod.state.ai.runs.length, 1, 'the list that landed first is still there');
    assert.equal(mod.state.ai.loaded, true);
    assert.equal(mod.state.ai.loading, false, '"loading" left set means the list is never asked for again');
    assert.ok(mod.state.ai.pricing?.configured, 'and the prices landed too');
    const text = textOf(mod.SCREENS.ai());
    assert.match(text, /Open Settings and check Display/);
    assert.doesNotMatch(text, /Loading…/);
  });

  test('an open run survives the prices answering after it — the same write could erase it', async () => {
    stubFetch();
    fresh({ name: 'airun', id: 'air-5' });
    mod.SCREENS.airun();
    const run = take('/v1/ai/runs/air-5');
    const pricing = take('/v1/ai/pricing');

    run.answer({ aiRun: RUN, steps: [] });
    await settle();
    pricing.answer(PRICING);
    await settle();

    assert.equal(mod.state.ai.detail?.aiRun?.id, 'air-5', 'the run is still the one on screen');
    assert.equal(mod.state.ai.detailLoading, false);
    assert.match(textOf(mod.SCREENS.airun()), /Open Settings and check Display/);
  });
});

describe('AI Explore (E2.5): the lens LOADS what it shows', () => {
  const EXPLORED = {
    ...RUN, id: 'air-l', mode: 'explore', brief: 'explore', appRef: 'b1', status: 'explored', score: 5, findings: 2,
    summary: 'Most screens were in English.', persona: { id: 'builtin:layla', name: 'Layla', settingsText: 'app language ar-EG' },
  };
  const RUNNING = {
    ...RUN, id: 'air-r', mode: 'explore', brief: 'explore', appRef: 'b1', status: 'running', score: null, findings: 1, steps: 4, stepCap: 30,
    summary: null, persona: { id: 'builtin:ravi', name: 'Ravi', settingsText: 'font 115%, app language hi-IN' },
  };
  const OTHER = { ...RUN, id: 'air-x', mode: 'explore', appRef: 'b2', status: 'explored', persona: { name: 'Olga' } };
  const finding = (over: Record<string, unknown>) => ({
    id: 'f', aiRunId: 'air-l', stepN: 3, title: 'T', severity: 'minor', expected: 'e', actual: 'a', evidence: 'screenshot',
    evidenceDetail: 'A screenshot of this screen, and nothing more.', screen: 'aaaaaaaaaaaa', buildId: 'b1', persona: 'Layla',
    screenshotUrl: null, createdAt: new Date().toISOString(), ...over,
  });
  const FINDINGS = {
    findings: [
      finding({ id: 'f1', title: 'Saving crashes the app', severity: 'minor', evidence: 'crash', evidenceDetail: 'The system log shows java.lang.NullPointerException at AddActivity.java:42.', stepN: 7 }),
      finding({ id: 'f2', aiRunId: 'air-r', persona: 'Ravi', title: 'Saving crashes on Hindi names', evidence: 'crash', stepN: 4 }),
      finding({ id: 'f3', title: 'Feels unfriendly', severity: 'critical', evidence: 'none', evidenceDetail: 'Nothing on this step backs it.' }),
    ],
    groups: [
      { id: 'f1', lead: 'f1', members: ['f1', 'f2'], personas: ['Layla', 'Ravi'], maybe: [], evidence: 'crash', severity: 'minor' },
      { id: 'f3', lead: 'f3', members: ['f3'], personas: ['Layla'], maybe: [], evidence: 'none', severity: 'critical' },
    ],
  };

  function arrive(build: string | null) {
    stubFetch();
    fresh({ name: 'ai' });
    mod.state.route = { name: 'ai', id: null, lens: 'explore', intent: build ? { build } : {} };
    mod.state.ai.personas = { items: [], loaded: false, loading: false };
    mod.state.ai.explore = { form: { build: '', personas: [], brief: 'explore', focus: '', busy: false },
      findings: { build: null, items: [], groups: [], loaded: false, loading: false, failed: false },
      map: { build: null, data: null, loaded: false, loading: false, failed: false }, pick: [],
      diff: { build: null, base: null, data: null, loading: false, failed: false } };
  }

  test('arriving at a build asks for its findings, the runs and the personas, and shows each persona and each problem once', async () => {
    arrive('b1');
    assert.match(textOf(mod.SCREENS.ai()), /Loading…/);
    take('/v1/ai/findings?build=b1').answer(FINDINGS);
    take('/v1/ai/runs?limit=100').answer({ aiRuns: [EXPLORED, RUNNING, OTHER] });
    take('/v1/ai/personas').answer({ aiPersonas: [] });
    await settle();
    const text = textOf(mod.SCREENS.ai());
    // The matrix: this build's personas only, with their progress, report and score.
    assert.match(text, /Layla/);
    assert.match(text, /explored · 5\/10/);
    assert.match(text, /Most screens were in English\./);
    assert.match(text, /Ravi/);
    assert.match(text, /step 4 of up to 30/);
    assert.doesNotMatch(text, /Olga/, 'another build’s exploration is not this one’s');
    // The findings: two problems, the crash first, found by both, each opening its step.
    assert.match(text, /Findings · 2 problems/);
    assert.ok(text.indexOf('Saving crashes the app') < text.indexOf('Feels unfriendly'), 'a "minor" crash leads a "critical" with no evidence');
    assert.match(text, /crash in the log/);
    assert.match(text, /found by Layla, Ravi/);
    assert.match(text, /no evidence/);
    assert.doesNotMatch(text, /Saving crashes on Hindi names/, 'the duplicate is in its group, not listed again');
    const now = mod.SCREENS.ai();
    assert.equal(findByText(now, 'Layla, step 7', 'a').getAttribute('href'), '#/ai/air-l?step=7');
    assert.equal(findByText(now, 'Ravi, step 4', 'a').getAttribute('href'), '#/ai/air-r?step=4');
  });

  test('a report tried by several personas reads as one table, each answer with the step that decided it (E4.2)', async () => {
    arrive('b1');
    const report = 'The list empties after rotating the phone.';
    const repro = (id: string, name: string, reproduced: unknown, over: Record<string, unknown> = {}) => ({
      ...RUN, id, mode: 'explore', brief: 'reproduce', appRef: 'b1', status: 'explored', prompt: report, reproduced,
      persona: { id: `builtin:${name.toLowerCase()}`, name, settingsText: 'font 115%' }, ...over,
    });
    mod.SCREENS.ai();
    take('/v1/ai/findings?build=b1').answer({ findings: [], groups: [] });
    take('/v1/ai/runs?limit=100').answer({ aiRuns: [
      repro('air-1', 'Layla', { answer: 'yes', step: 6 }), repro('air-2', 'Ravi', { answer: 'no', step: 9 }),
      repro('air-3', 'Olga', null, { status: 'running' }), EXPLORED,
    ] });
    take('/v1/ai/personas').answer({ aiPersonas: [] });
    await settle();
    const tree = mod.SCREENS.ai();
    const text = textOf(tree);
    assert.match(text, /Does it happen\?/);
    assert.match(text, /“The list empties after rotating the phone\.”/);
    assert.match(text, /Happens on 1 of 2 phones\./, 'a run still trying is not an answer');
    assert.match(text, /Layla.*it happens/s);
    assert.match(text, /Ravi.*did not happen/s);
    assert.match(text, /trying…/);
    assert.equal(findByText(tree, 'step 6', 'a').getAttribute('href'), '#/ai/air-1?step=6');
    assert.equal(findByText(tree, 'step 9', 'a').getAttribute('href'), '#/ai/air-2?step=9');
  });

  test('a build of the benchmark shows its score: found of planted, by run, and what was missed (E0.3)', async () => {
    arrive('b1');
    mod.state.ai.schedules = { items: [], loaded: true, loading: false };
    mod.state.ai.bench = null;
    mod.state.apps = [{ id: 'b1', packageName: 'dev.mfarm.bench', versionName: '1.0', platform: 'android' }];
    mod.SCREENS.ai();
    take('/v1/ai/bench?build=b1').answer({ build: 'b1', app: 'dev.mfarm.bench', recall: 2 / 13, found: 2, planted: 13, screenChecked: false,
      matched: [], missed: [{ bug: 'B03', title: 'Settings icon has no name', kind: 'a11y' }], unmatched: ['f9'],
      runs: [{ aiRunId: 'air-l', persona: 'Layla', mode: 'explore', status: 'explored', recall: 2 / 13, found: 2, findings: 3 }] });
    await settle();
    const tree = mod.SCREENS.ai();
    const text = textOf(tree);
    assert.match(text, /Benchmark/);
    assert.match(text, /2 of 13 planted bugs found\./);
    assert.match(text, /15%/);
    assert.match(text, /The screen is not checked/);
    assert.match(text, /B03 Settings icon has no name/);
    assert.match(text, /1 finding matched nothing planted/);
    assert.equal(findByText(tree, 'Layla', 'a').getAttribute('href'), '#/ai/air-l');
    // Any other app: no card, and nothing asked.
    mod.state.apps = [{ id: 'b1', packageName: 'com.example.other', versionName: '1.0', platform: 'android' }];
    assert.doesNotMatch(textOf(mod.SCREENS.ai()), /planted bugs/);
  });

  test('the Explore tab reads the app\'s nightly schedule, and saves one from the form\'s personas and brief (E5.1)', async () => {
    arrive('b1');
    // An earlier test's schedules request was never answered: this one starts from none.
    mod.state.ai.schedules = { items: [], loaded: false, loading: false };
    mod.state.apps = [{ id: 'b1', packageName: 'dev.mfarm.bench', versionName: '1.0', platform: 'android' }];
    mod.SCREENS.ai();
    take('/v1/ai/findings?build=b1').answer({ findings: [], groups: [] });
    take('/v1/ai/runs?limit=100').answer({ aiRuns: [] });
    take('/v1/ai/personas').answer({ aiPersonas: [{ id: 'builtin:layla', name: 'Layla', about: 'a', settingsText: 's' }] });
    take('/v1/ai/explore-schedules').answer({ schedules: [{ id: 's1', appPackage: 'dev.mfarm.bench', personas: ['builtin:layla'], brief: 'explore',
      hourUtc: 2, enabled: true, onlyNewBuilds: true, lastStartedOn: '2027-01-06', lastMissionId: 'm1', lastNote: null }] });
    await settle();
    let tree = mod.SCREENS.ai();
    assert.match(textOf(tree), /Every night/);
    assert.match(textOf(tree), /02:00 UTC · Layla · brief “explore”/);
    assert.equal(findByText(tree, '2027-01-06', 'a').getAttribute('href'), '#/ai/missions?m=m1');
    assert.equal(findByText(tree, 'Save with the personas above').disabled, true, 'no persona picked in the form');
    // A reproduce brief has nothing to do at night.
    mod.state.ai.explore.form = { ...mod.state.ai.explore.form, personas: ['builtin:layla'], brief: 'reproduce' };
    assert.equal(findByText(mod.SCREENS.ai(), 'Save with the personas above').disabled, true);
    mod.state.ai.explore.form = { ...mod.state.ai.explore.form, brief: 'map' };
    findByText(mod.SCREENS.ai(), 'Save with the personas above').click();
    const put = take('/v1/ai/explore-schedules');
    assert.equal(put.method, 'PUT');
    assert.deepEqual(put.body, { appPackage: 'dev.mfarm.bench', personas: ['builtin:layla'], brief: 'map', hourUtc: 2, enabled: true });
    put.answer({ schedule: {} });
    await settle();
    take('/v1/ai/explore-schedules').answer({ schedules: [] });
    await settle();
    tree = mod.SCREENS.ai();
    assert.ok(findByText(tree, 'Explore every night'), 'none saved: offered');
  });

  test('Start explores with each persona chosen: one run each, as an exploration, then the build’s page', async () => {
    arrive(null);
    mod.state.apps = [{ id: 'b1', packageName: 'dev.mfarm.bench', versionName: '1.0', platform: 'android' }];
    const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
    (globalThis as unknown as { fetch: unknown }).fetch = (url: string, init: { method?: string; body?: string } = {}) => {
      if (init.method === 'POST') posts.push({ url: String(url), body: JSON.parse(init.body!) });
      const body = String(url).startsWith('/v1/ai/personas')
        ? { aiPersonas: [{ id: 'builtin:layla', name: 'Layla', about: 'a', goal: 'g', settingsText: 's', builtIn: true },
          { id: 'builtin:ravi', name: 'Ravi', about: 'a', goal: 'g', settingsText: 's', builtIn: true }] }
        : init.method === 'POST' ? { aiRun: { ...RUNNING, id: `air-${posts.length}` } } : {};
      return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    };
    mod.SCREENS.ai();
    await settle();
    let tree = mod.SCREENS.ai();
    assert.equal(findByText(tree, 'Start exploring').disabled, true, 'nothing chosen');
    const pick = findByText(tree, 'dev.mfarm.bench', 'select');
    pick.value = 'b1';
    pick.dispatch('change');
    findByText(mod.SCREENS.ai(), 'Layla').click();
    findByText(mod.SCREENS.ai(), 'Ravi').click();
    tree = mod.SCREENS.ai();
    assert.match(textOf(tree), /2 runs, up to 30 AI turns each/);
    const brief = findByText(tree, 'Explore', 'select');
    brief.value = 'reproduce';
    brief.dispatch('change');
    assert.equal(findByText(mod.SCREENS.ai(), 'Start exploring').disabled, true, 'a reproduce brief needs the report');
    const box = findByClass(mod.SCREENS.ai(), 'ai-explore-focus');
    box.value = 'The list empties after rotating.';
    box.dispatch('input');
    findByText(mod.SCREENS.ai(), 'Start exploring').click();
    await settle();
    assert.deepEqual(posts.map((p) => [p.url, p.body.mode, p.body.persona, p.body.brief, p.body.appId, p.body.prompt]), [
      ['/v1/ai/runs', 'explore', 'builtin:layla', 'reproduce', 'b1', 'The list empties after rotating.'],
      ['/v1/ai/runs', 'explore', 'builtin:ravi', 'reproduce', 'b1', 'The list empties after rotating.'],
    ]);
    assert.equal((globalThis as any).location.hash, '#/ai/explore?build=b1');
  });

  test('a finding’s link opens its run ON its step', async () => {
    stubFetch();
    mod.state.route = { name: 'airun', id: 'air-l', intent: { step: '7' } };
    void mod.loadForRoute();
    assert.equal(mod.state.ai.stepN, 7);
    mod.state.route = { name: 'airun', id: 'air-l', intent: {} };
    void mod.loadForRoute();
    assert.equal(mod.state.ai.stepN, null);
    pending = [];
  });
});

describe('the screen map (E3.1) LOADS the build’s map and sends a person’s merges', () => {
  const MAP = {
    build: 'b1', appPackage: 'dev.mfarm.bench', runs: 2,
    screens: [
      { screen: 'aaaaaaaaaaaa', first: { runId: 'air-l', n: 1, screenshotUrl: '/v1/ai/runs/air-l/steps/1/screenshot' }, visits: 3, who: ['Layla', 'Ravi'],
        reachedBy: null, taps: [{ x: 40, y: 400, width: 1000, height: 100, label: 'Add item', count: 2 }], size: { width: 1080, height: 2400 }, merged: ['eeeeeeeeeeee'] },
      { screen: 'bbbbbbbbbbbb', first: { runId: 'air-l', n: 2, screenshotUrl: null }, visits: 1, who: ['Layla'],
        reachedBy: 'Add item', taps: [], size: null, merged: [] },
    ],
    moves: [{ from: 'aaaaaaaaaaaa', to: 'bbbbbbbbbbbb', label: 'Add item', count: 1 }],
    lanes: [{ runId: 'air-l', who: 'Layla', path: ['aaaaaaaaaaaa', 'bbbbbbbbbbbb'] }, { runId: 'air-r', who: 'Ravi', path: ['aaaaaaaaaaaa'] }],
    unreached: { Layla: [], Ravi: ['bbbbbbbbbbbb'] },
    merges: [{ id: 'm1', alias: 'eeeeeeeeeeee', into: 'aaaaaaaaaaaa' }],
  };

  test('each screen with its picture, its taps and who missed it; each lane; and Merge and Split reach the API', async () => {
    const sent: Array<{ url: string; method: string; body: unknown }> = [];
    (globalThis as unknown as { fetch: unknown }).fetch = (url: string, init: { method?: string; body?: string } = {}) => {
      sent.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
      const u = String(url);
      const body = u.startsWith('/v1/ai/screen-map?') ? MAP : u.startsWith('/v1/ai/findings') ? { findings: [], groups: [] }
        : u.startsWith('/v1/ai/runs') ? { aiRuns: [] } : u.startsWith('/v1/ai/personas') ? { aiPersonas: [] } : {};
      return Promise.resolve({ ok: true, status: init.method === 'DELETE' ? 204 : 200, text: async () => (init.method === 'DELETE' ? '' : JSON.stringify(body)) });
    };
    fresh({ name: 'ai' });
    mod.state.route = { name: 'ai', id: null, lens: 'explore', intent: { build: 'b1' } };
    mod.state.ai.personas = { items: [], loaded: false, loading: false };
    mod.state.ai.explore = { form: { build: '', personas: [], brief: 'explore', focus: '', busy: false },
      findings: { build: null, items: [], groups: [], loaded: false, loading: false, failed: false },
      map: { build: null, data: null, loaded: false, loading: false, failed: false }, pick: [],
      diff: { build: null, base: null, data: null, loading: false, failed: false } };
    mod.SCREENS.ai();
    await settle();
    assert.ok(sent.some((x) => x.url === '/v1/ai/screen-map?build=b1'), 'the map was asked for');
    let tree = mod.SCREENS.ai();
    const text = textOf(tree);
    assert.match(text, /Screen map · 2 screens/);
    assert.match(text, /From 2 runs on this build/);
    assert.match(text, /via “Add item”/);
    assert.match(text, /3 visits · Layla, Ravi/);
    assert.match(text, /Not reached by Ravi/);
    assert.match(text, /Layla: aaaaaa → bbbbbb/);
    const dot = findByClass(tree, 'ai-map-tap');
    assert.deepEqual([dot.style.left, dot.style.top], ['50.0%', '18.8%'], 'the dot is where the tap landed');

    findAllByText(tree, 'Pick', 'button')[0].click();
    findAllByText(mod.SCREENS.ai(), 'Pick', 'button')[0].click();
    tree = mod.SCREENS.ai();
    findByText(tree, 'Merge Screen bbbbbb into Screen aaaaaa').click();
    await settle();
    assert.deepEqual(sent.find((x) => x.method === 'POST')!.body, { build: 'b1', alias: 'bbbbbbbbbbbb', into: 'aaaaaaaaaaaa' });

    findByText(mod.SCREENS.ai(), 'Split Screen eeeeee').click();
    await settle();
    assert.ok(sent.some((x) => x.method === 'DELETE' && x.url === '/v1/ai/screen-map/merges/m1'));
  });
});

describe('the map diff (E3.2) compares two builds of one app and aims an exploration at what changed', () => {
  test('choosing a build to compare with asks for the diff, says what changed, and fills the Explore form with its words', async () => {
    const sent: string[] = [];
    const AIM = 'Spend your turns on what this build changed, and report what is wrong there: the screen you reach by tapping “Settings” (changed in this build).';
    (globalThis as unknown as { fetch: unknown }).fetch = (url: string) => {
      sent.push(String(url));
      const u = String(url);
      const body = u.startsWith('/v1/ai/screen-map/diff') ? {
        build: 'b2', base: 'b1', appPackage: 'dev.mfarm.bench', runs: { build: 1, base: 2 },
        same: ['aaaaaaaaaaaa'], changed: [{ screen: 'eeeeeeeeeeee', was: 'cccccccccccc', via: { from: 'aaaaaaaaaaaa', label: 'Settings' } }],
        added: [], notReached: ['bbbbbbbbbbbb'], aim: AIM, note: 'This build has had fewer runs than the one it is compared with, so some screens may only not be visited yet.',
      } : u.startsWith('/v1/ai/screen-map?') ? {
        build: 'b2', appPackage: 'dev.mfarm.bench', runs: 1, moves: [], lanes: [], unreached: {}, merges: [],
        screens: [{ screen: 'eeeeeeeeeeee', first: { runId: 'r', n: 1, screenshotUrl: null }, visits: 1, who: ['Layla'], reachedBy: 'Settings', taps: [], size: null, merged: [] }],
      } : u.startsWith('/v1/ai/findings') ? { findings: [], groups: [] } : u.startsWith('/v1/ai/runs') ? { aiRuns: [] } : { aiPersonas: [] };
      return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    };
    fresh({ name: 'ai' });
    mod.state.apps = [
      { id: 'b1', packageName: 'dev.mfarm.bench', versionName: '1.0', platform: 'android' },
      { id: 'b2', packageName: 'dev.mfarm.bench', versionName: '1.1', platform: 'android' },
      { id: 'x9', packageName: 'com.other', versionName: '3.0', platform: 'android' },
    ];
    mod.state.route = { name: 'ai', id: null, lens: 'explore', intent: { build: 'b2' } };
    mod.state.ai.personas = { items: [], loaded: false, loading: false };
    mod.state.ai.explore = { form: { build: '', personas: [], brief: 'explore', focus: '', busy: false },
      findings: { build: null, items: [], groups: [], loaded: false, loading: false, failed: false },
      map: { build: null, data: null, loaded: false, loading: false, failed: false }, pick: [],
      diff: { build: null, base: null, data: null, loading: false, failed: false } };
    mod.SCREENS.ai();
    await settle();
    let tree = mod.SCREENS.ai();
    const pick = findByText(tree, 'Choose a build of this app', 'select');
    assert.doesNotMatch(textOf(pick), /com\.other/, 'only builds of this app are offered');
    pick.value = 'b1';
    pick.dispatch('change');
    await settle();
    assert.ok(sent.includes('/v1/ai/screen-map/diff?build=b2&base=b1'));
    tree = mod.SCREENS.ai();
    const text = textOf(tree);
    assert.match(text, /1 changed, 0 new, 1 not reached, 1 the same\./);
    assert.match(text, /Changed:\s+Screen eeeeee \(was Screen cccccc\) via “Settings”/);
    assert.match(text, /fewer runs than the one it is compared with/);
    assert.match(text, /\bchanged\b/);
    findByText(tree, 'Explore what changed').click();
    assert.deepEqual([mod.state.ai.explore.form.build, mod.state.ai.explore.form.focus], ['b2', AIM]);
  });
});

describe('the crawler (E3.3) is started from the screen map, and its run reads as a map, not a verdict', () => {
  test('Map with the crawler sends a crawl of this build; the finished run is “mapped”, with the crawler’s report', async () => {
    const posted: unknown[] = [];
    (globalThis as unknown as { fetch: unknown }).fetch = (url: string, init?: { method?: string; body?: string }) => {
      const u = String(url);
      if (init?.method === 'POST' && u === '/v1/ai/runs') {
        posted.push(JSON.parse(String(init.body)));
        return Promise.resolve({ ok: true, status: 201, text: async () => JSON.stringify({ aiRun: { id: 'c1', mode: 'crawl', crawl: { stallCalls: 0, modelCalls: 0 } } }) });
      }
      const body = u.startsWith('/v1/ai/screen-map?') ? { build: 'b2', appPackage: 'dev.mfarm.bench', runs: 0, screens: [], moves: [], lanes: [], unreached: {}, merges: [] }
        : u.startsWith('/v1/ai/findings') ? { findings: [], groups: [] } : u.startsWith('/v1/ai/runs') ? { aiRuns: [] } : { aiPersonas: [] };
      return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    };
    fresh({ name: 'ai' });
    mod.state.apps = [{ id: 'b2', packageName: 'dev.mfarm.bench', versionName: '1.1', platform: 'android' }];
    mod.state.route = { name: 'ai', id: null, lens: 'explore', intent: { build: 'b2' } };
    mod.state.ai.personas = { items: [], loaded: false, loading: false };
    mod.state.ai.explore = { form: { build: '', personas: [], brief: 'explore', focus: '', busy: false },
      findings: { build: null, items: [], groups: [], loaded: false, loading: false, failed: false },
      map: { build: null, data: null, loaded: false, loading: false, failed: false }, pick: [],
      diff: { build: null, base: null, data: null, loading: false, failed: false } };
    mod.SCREENS.ai();
    await settle();
    const tree = mod.SCREENS.ai();
    assert.match(textOf(tree), /The crawler can draw one with no model/);
    findByText(tree, 'Map with the crawler').click();
    await settle();
    assert.deepEqual(posted, [{ mode: 'crawl', appId: 'b2', platform: 'android' }]);

    // A crawling run of this build: the button says so, and cannot start a second one.
    mod.state.ai.runs = [{ id: 'c1', mode: 'crawl', appRef: 'b2', status: 'running', steps: 3, stepCap: 120, persona: null }];
    const busy = findByText(mod.SCREENS.ai(), 'Crawling…');
    assert.equal(busy.disabled, true);
  });
});

describe('a finding kept as a test (E4.1)', () => {
  test('a finding that names text on its screen offers Keep as a test; pressing it makes the test', async () => {
    const posted: string[] = [];
    (globalThis as unknown as { fetch: unknown }).fetch = (url: string, init?: { method?: string }) => {
      const u = String(url);
      if (init?.method === 'POST' && u.startsWith('/v1/ai/findings/')) {
        posted.push(u);
        return Promise.resolve({ ok: true, status: 201, text: async () => JSON.stringify({ aiTest: { id: 't1', name: 'Bug: Login left in English' } }) });
      }
      const body = u.startsWith('/v1/ai/screen-map?') ? { build: 'b2', appPackage: 'dev.mfarm.bench', runs: 0, screens: [], moves: [], lanes: [], unreached: {}, merges: [] }
        : u.startsWith('/v1/ai/findings') ? {
          findings: [
            { id: 'f1', aiRunId: 'r1', stepN: 2, title: 'Login left in English', severity: 'major', expected: 'Arabic', actual: 'It reads “Log in”', evidence: 'text_found', evidenceDetail: '“Log in” is on this screen.', persona: 'Layla', check: null },
            { id: 'f2', aiRunId: 'r1', stepN: 3, title: 'Feels cold', severity: 'suggestion', expected: 'warmth', actual: 'cold colours', evidence: 'screenshot', evidenceDetail: '', persona: 'Layla', check: null },
          ],
          groups: [{ lead: 'f1', members: ['f1'], personas: ['Layla'], maybe: [] }, { lead: 'f2', members: ['f2'], personas: ['Layla'], maybe: [] }],
        } : u.startsWith('/v1/ai/runs') ? { aiRuns: [] } : u.startsWith('/v1/ai/tests') ? { aiTests: [] } : { aiPersonas: [] };
      return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    };
    fresh({ name: 'ai' });
    mod.state.apps = [{ id: 'b2', packageName: 'dev.mfarm.bench', versionName: '1.1', platform: 'android' }];
    mod.state.route = { name: 'ai', id: null, lens: 'explore', intent: { build: 'b2' } };
    mod.state.ai.personas = { items: [], loaded: false, loading: false };
    mod.state.ai.explore = { form: { build: '', personas: [], brief: 'explore', focus: '', busy: false },
      findings: { build: null, items: [], groups: [], loaded: false, loading: false, failed: false },
      map: { build: null, data: null, loaded: false, loading: false, failed: false }, pick: [],
      diff: { build: null, base: null, data: null, loading: false, failed: false } };
    mod.SCREENS.ai();
    await settle();
    const tree = mod.SCREENS.ai();
    assert.equal(findAllByText(tree, 'Keep as a test').length, 1, 'only the finding with text on its screen');
    findByText(tree, 'Keep as a test').click();
    await settle();
    assert.deepEqual(posted, ['/v1/ai/findings/f1/test']);
    assert.equal((globalThis as any).location.hash, '#/ai/tests');
  });
});

describe('an exploration that starts set up (E4.5)', () => {
  test('the form sends a setup only when asked, permissions by their short names, and offers only tests with a route to sign in', async () => {
    assert.equal(mod.aiSetupBody({}), null);
    assert.deepEqual(mod.aiSetupBody({ setupTest: 't1', deepLink: ' pantry://item/4 ', permissions: 'camera, android.permission.READ_CONTACTS' }),
      { test: 't1', deepLink: 'pantry://item/4', permissions: ['android.permission.CAMERA', 'android.permission.READ_CONTACTS'] });
    (globalThis as unknown as { fetch: unknown }).fetch = (url: string) => {
      const u = String(url);
      const body = u.startsWith('/v1/ai/tests') ? { aiTests: [
        { id: 't1', name: 'Sign in', prompt: 'Sign in', routeVersion: 2, replay: true, platform: 'android', recent: [] },
        { id: 't2', name: 'Never passed', prompt: 'x', routeVersion: null, replay: true, platform: 'android', recent: [] },
      ] } : u.startsWith('/v1/ai/screen-map?') ? { build: 'b2', appPackage: 'p', runs: 0, screens: [], moves: [], lanes: [], unreached: {}, merges: [] }
        : u.startsWith('/v1/ai/findings') ? { findings: [], groups: [] } : u.startsWith('/v1/ai/runs') ? { aiRuns: [] } : { aiPersonas: [] };
      return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    };
    fresh({ name: 'ai' });
    mod.state.apps = [{ id: 'b2', packageName: 'p', versionName: '1', platform: 'android' }];
    mod.state.route = { name: 'ai', id: null, lens: 'explore', intent: { build: 'b2' } };
    mod.state.ai.personas = { items: [], loaded: false, loading: false };
    mod.state.ai.explore = { form: { build: '', personas: [], brief: 'explore', focus: '', busy: false },
      findings: { build: null, items: [], groups: [], loaded: false, loading: false, failed: false },
      map: { build: null, data: null, loaded: false, loading: false, failed: false }, pick: [],
      diff: { build: null, base: null, data: null, loading: false, failed: false } };
    mod.SCREENS.ai();
    await settle();
    const page = textOf(mod.SCREENS.ai());
    assert.match(page, /Start set up \(optional\)/);
    assert.match(page, /Sign in/);
    assert.doesNotMatch(page, /Never passed/, 'a test with no route cannot sign in: a setup never calls the AI');
  });
});

describe('two builds compared (E4.3)', () => {
  test('choosing a build to compare with loads both the map diff and the explorations side by side, each problem marked', async () => {
    const asked: string[] = [];
    (globalThis as unknown as { fetch: unknown }).fetch = (url: string) => {
      const u = String(url);
      asked.push(u.split('?')[0]!);
      const body = u.startsWith('/v1/ai/screen-map/diff') ? { changed: [], added: [], notReached: [], same: [], aim: null, note: null }
        : u.startsWith('/v1/ai/compare') ? {
          base: 'b1', build: 'b2', counts: { new: 1, gone: 1, both: 0 },
          personas: [{ persona: 'Layla', base: { id: 'r1', status: 'explored', score: 4, findings: 1, screens: 3 }, build: { id: 'r2', status: 'explored', score: 7, findings: 1, screens: 4 }, scoreChange: 3 }],
          groups: [{ id: 'f2', change: 'new', base: [], build: ['f2'] }, { id: 'f1', change: 'gone', base: ['f1'], build: [] }],
          findings: [{ id: 'f1', title: 'Totals cut off', persona: 'Layla', aiRunId: 'r1', stepN: 1, screenshotUrl: '/x' },
            { id: 'f2', title: 'Crash opening the basket', persona: 'Layla', aiRunId: 'r2', stepN: 1, screenshotUrl: '/y' }],
        } : u.startsWith('/v1/ai/screen-map?') ? { build: 'b2', appPackage: 'p', runs: 0, screens: [], moves: [], lanes: [], unreached: {}, merges: [] }
        : u.startsWith('/v1/ai/findings') ? { findings: [], groups: [] } : u.startsWith('/v1/ai/runs') ? { aiRuns: [] } : u.startsWith('/v1/ai/tests') ? { aiTests: [] } : { aiPersonas: [] };
      return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    };
    fresh({ name: 'ai' });
    mod.state.apps = [{ id: 'b1', packageName: 'p', versionName: '1.0', platform: 'android' }, { id: 'b2', packageName: 'p', versionName: '1.1', platform: 'android' }];
    mod.state.route = { name: 'ai', id: null, lens: 'explore', intent: { build: 'b2' } };
    mod.state.ai.personas = { items: [], loaded: false, loading: false };
    mod.state.ai.explore = { form: { build: '', personas: [], brief: 'explore', focus: '', busy: false },
      findings: { build: null, items: [], groups: [], loaded: false, loading: false, failed: false },
      map: { build: null, data: null, loaded: false, loading: false, failed: false }, pick: [],
      diff: { build: null, base: null, data: null, loading: false, failed: false } };
    await mod.loadAiMapDiff('b2', 'b1');
    assert.ok(asked.includes('/v1/ai/compare') && asked.includes('/v1/ai/screen-map/diff'));
    const page = textOf(mod.SCREENS.ai());
    assert.match(page, /Compared with 1\.0/);
    assert.match(page, /1 new · 1 gone · 0 on both/);
    assert.match(page, /4\/10 · 1 finding · 3 screens/);
    assert.match(page, /\+3/);
    assert.match(page, /new\s*Crash opening the basket/);
    assert.match(page, /gone\s*Totals cut off/);
  });
});
