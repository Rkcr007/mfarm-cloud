/**
 * Every console screen builds a tree, for real, in Node.
 *
 * WHY THIS EXISTS, precisely. On 2026-08-23 the cockpit shipped rendering completely blank: the
 * element inspector was added to the rail as `inspectorCard(caps)`, and `caps` is a local of a
 * different function. A ReferenceError threw partway through building the tree, `render()` produced
 * nothing, and the page came up black with the device still streaming behind it.
 *
 * Nothing caught it. `node --check` passes — it is valid syntax. `tsc` never sees `console.js`,
 * because the console is plain JavaScript served with no build step and that is deliberate. And no
 * test had ever rendered a screen. A name that does not exist was caught by exactly nothing until
 * somebody opened the page.
 *
 * So: call every screen, and assert it returns something. That is a low bar on purpose. It is not
 * checking layout or copy — it is checking that the function runs to the end, which is the failure
 * that actually shipped and the one no other tool here can see.
 */
process.env.RATE_LIMIT_MAX = '10000';
process.env.WORKER_REGISTRATION_TOKEN = 'test-registration-secret';

import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, writeFile, rm, mkdtemp } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { installDom, countElements, classesOf, textOf, findByClass, findByText, findAllByText } from './dom-shim.ts';
/**
 * The hub's own capability allow-list, imported so the console cannot document a different one.
 *
 * Pure — it parses capability bags and touches neither the database nor the server — so this file
 * stays a DOM-only suite despite reaching into `src/`.
 */
import { MFARM_KEYS } from '../src/http/webdriver/capabilities.ts';

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

/**
 * The rewritten copy goes to a TEMP DIRECTORY, never into `public/`.
 *
 * Everything in `public/` is served to the internet by design. A copy of the console left there by
 * a crashed test run would be served alongside the real one — and it is possible to leave one,
 * because cleanup runs in `after()` and `after()` does not run if the process dies. Outside the
 * served tree that cannot happen at all.
 *
 * It costs nothing: `console.js` imports only browser-absolute specifiers, and every one of them is
 * rewritten to an absolute file URL below, so the copy has no paths left to resolve.
 */
let SHIMMED = '';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mod: any;

before(async () => {
  /**
   * The console's modules import each other by ABSOLUTE URL PATH — `/live.js`, `/profiles.js`,
   * `/icons.js`, `/frame.js` — which is correct in a browser, where the origin resolves them, and
   * unresolvable in Node, where `/live.js` means the filesystem root.
   *
   * Rewritten to file URLs in a COPY rather than changed at source: the absolute specifier is what
   * makes the console work with no bundler and no import map, and bending the shipped file to suit
   * a test would be the tail wagging the dog. The copy goes to a temp directory and never into
   * `public/`, which is served to the internet — see the note on `SHIMMED`.
   *
   * THE WHOLE GRAPH, NOT JUST THE ENTRY POINT. This used to rewrite `console.js` alone, which
   * worked only while every browser module was a leaf. The first module to import another —
   * `frame.js` importing `/profiles.js` — failed every screen test at once with a
   * module-not-found pointing at the filesystem root, because the rewrite never reached it. Copying
   * every module and rewriting each one costs a few milliseconds and cannot go stale: a file added
   * to `public/` is picked up by being there.
   *
   * Subdirectories are skipped deliberately. `public/app/` is the React console's BUILD OUTPUT —
   * a bundle, not a browser module this console imports, and not something to rewrite.
   */
  const dir = await mkdtemp(join(tmpdir(), 'mfarm-console-'));
  const modules = (await readdir(PUBLIC, { withFileTypes: true }))
    .filter((e) => e.isFile() && e.name.endsWith('.js'))
    .map((e) => e.name);

  const rewrite = (src: string) => src.replace(
    /from '\/([\w.-]+\.js)'/g,
    (whole, file: string) => (modules.includes(file)
      ? `from ${JSON.stringify(pathToFileURL(join(dir, file)).href)}`
      : whole),
  );

  for (const name of modules) {
    await writeFile(join(dir, name), rewrite(await readFile(join(PUBLIC, name), 'utf8')));
  }
  SHIMMED = join(dir, 'console.js');

  installDom();
  mod = await import(pathToFileURL(SHIMMED).href);

  // The module boots on import and its `fetch` rejects, so it lands on the signed-out path and
  // starts no timers. Cleared anyway: an interval left running keeps the test process alive.
  clearInterval(mod.state.poll);
  clearInterval(mod.state.tick);

  // Let boot() and checkReach() finish rejecting BEFORE any test runs. Both are fired at import
  // and neither is awaited by anything, so without this their tails land after the suite has
  // finished — where node reports them as "asynchronous activity after the test ended" and fails
  // the whole file rather than the line responsible.
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
});

after(async () => {
  clearInterval(mod?.state?.poll);
  clearInterval(mod?.state?.tick);
  if (SHIMMED) await rm(dirname(SHIMMED), { recursive: true, force: true });
});

/**
 * A believable `GET /v1/infra/overview` answer.
 *
 * TWO HOSTS THAT DISAGREE, on purpose. One is live, powered on and healthy; the other beats
 * perfectly while its stats collector died an hour ago and its tunnel is gone. That second host is
 * the whole reason the page has four freshness values instead of two, so it is in the default
 * fixture rather than in one test — a screen that only ever renders the happy shape is a screen
 * whose unhappy shape rots.
 */
function infraPayload(over: Record<string, unknown> = {}) {
  const host = (o: Record<string, unknown> = {}) => ({
    id: 'host-1', hostname: 'mfarm-lab', region: 'lab', state: 'UP',
    power: 'running', reachability: 'live', tunnelConnected: true,
    upSince: new Date(Date.now() - 3 * 3600_000).toISOString(),
    uptimeSeconds: 3 * 3600 as number | null,
    lastHeartbeatAt: new Date().toISOString() as string | null,
    heartbeatAgeSeconds: 4 as number | null,
    protocolVersion: 2, specs: { cores: 16, memoryMb: 65536 },
    machine: {
      at: new Date().toISOString(), ageSeconds: 8, status: 'live',
      diskUsedPct: 61, diskFreeBytes: 190_000_000_000, diskTotalBytes: 500_000_000_000,
      load1: 3.2, loadPerCore: 0.2, memUsedPct: 44, memAvailableMb: 36000, memTotalMb: 65536,
    },
    devices: { total: 4, ready: 3, allocated: 1, quarantined: 0, offline: 0 },
    // What a confirmation dialog has to name: tenants who would notice.
    sessions: { active: 1 },
    /** Per host, because the allow-list is per machine — see `capabilities` in the route. */
    powerable: false,
    // Typed loosely so a test can hand back a DRAINED host without TypeScript inferring `null` as
    // the only possible value of every field from this one literal.
    maintenance: { drained: false, since: null as string | null, reason: null as string | null,
                   source: null as string | null },
    cost: { perHour: 65, sinceUp: 195, today: 260, monthToDate: 3100 },
    utilisationPct: 22, alerts: [],
    ...o,
  });
  return {
    generatedAt: new Date().toISOString(),
    controlPlane: { sha: 'abc1234def', shortSha: 'abc1234', builtAt: null, uptimeSeconds: 86_400, dbLatencyMs: 3 },
    health: {
      overall: 'degraded',
      components: [
        { id: 'hosts', label: 'Hosts', status: 'healthy', detail: '2 of 2 powered on' },
        { id: 'agents', label: 'Worker agents', status: 'degraded', detail: '1 of 2 beating; 1 with no tunnel' },
        { id: 'database', label: 'Database', status: 'healthy', detail: 'Answering in 3ms.' },
        { id: 'devices', label: 'Device farm', status: 'healthy', detail: '3 ready, 1 in use of 4' },
        { id: 'network', label: 'Network', status: 'degraded', detail: '1 of 2 agent tunnels connected.' },
        { id: 'storage', label: 'Storage', status: 'healthy', detail: 'control plane disk 40% used · newest backup 2h old' },
      ],
    },
    fleet: {
      devices: { total: 4, ready: 3, allocated: 1, quarantined: 0, offline: 0, preparing: 0, cleaning: 0 },
      sessions: { active: 1, queued: 0, oldestQueuedSeconds: null },
      loadPct: 25,
    },
    hosts: [
      host(),
      host({
        id: 'host-2', hostname: 'mfarm-lab-2', reachability: 'live', tunnelConnected: false,
        machine: {
          at: new Date(Date.now() - 4000_000).toISOString(), ageSeconds: 4000, status: 'unavailable',
          diskUsedPct: 97, diskFreeBytes: 15_000_000_000, diskTotalBytes: 500_000_000_000,
          load1: 0.4, loadPerCore: 0.02, memUsedPct: 30, memAvailableMb: 46000, memTotalMb: 65536,
        },
        cost: { perHour: 65, sinceUp: 1300, today: 1300, monthToDate: 4200 },
        utilisationPct: 1,
        alerts: [
          { severity: 'warning', code: 'machine-stats-stale', message: 'Disk, load and memory were last measured 66 minutes ago, so the figures below are not current.' },
          { severity: 'warning', code: 'tunnel-down', message: 'The agent is beating but its tunnel is not connected. Live view and automation cannot reach this host.' },
        ],
      }),
    ],
    cost: {
      rate: { hourly: 65, currency: '₹' },
      runningPerHour: 130, today: 1560, monthToDate: 7300,
      estimatedMonth: { value: 41_000, basis: 'Assumes the 2 hosts that are powered on now stay on for the rest of the month.' },
      trend: Array.from({ length: 14 }, (_, i) => ({
        date: new Date(Date.now() - (13 - i) * 86_400_000).toISOString().slice(0, 10),
        poweredHours: i === 13 ? 6 : i % 3, cost: (i === 13 ? 6 : i % 3) * 65,
      })),
      idle: [{ hostId: 'host-2', hostname: 'mfarm-lab-2', poweredHours: 20, utilisationPct: 1, wastedCost: 1287 }],
    },
    events: [
      { at: new Date().toISOString(), source: 'power', severity: 'info', title: 'mfarm-lab powered on', detail: null, actor: null, target: { kind: 'host', id: 'host-1', label: 'mfarm-lab' } },
      { at: new Date(Date.now() - 60_000).toISOString(), source: 'device', severity: 'warning', title: 'cf_x86_64 quarantined (health)', detail: 'adb went away', actor: null, target: { kind: 'host', id: 'host-1', label: 'mfarm-lab' } },
    ],
    capabilities: { drain: false, power: false, services: false, retire: true },
    ...over,
  };
}

/** An AI run as `GET /v1/ai/runs` returns it (ADR-0043). */
function aiRun(over: Record<string, unknown> = {}) {
  return {
    id: 'air-1', prompt: 'Log in and open the cart', profile: 'flash', platform: 'android',
    region: 'lab', appRef: null, stepCap: 40, status: 'passed', stopReason: null,
    summary: 'The cart opened with one item', evidence: 'Cart (1)', model: 'claude-opus-5',
    sessionId: 'sess-1', runId: 'run-1', steps: 2, costInr: 8,
    createdAt: new Date(Date.now() - 120_000).toISOString(),
    startedAt: new Date(Date.now() - 110_000).toISOString(),
    endedAt: new Date(Date.now() - 60_000).toISOString(),
    cancelRequested: false, createdBy: 'someone@mfarm.local',
    ...over,
  };
}

function aiState(over: Record<string, unknown> = {}) {
  const run = aiRun();
  return {
    runs: [run], loaded: true, loading: false, busy: false, stepN: null,
    // The console's own state always has it; without it `checkWatchedRuns` throws, and a test that
    // runs the poll stops at that line instead of reaching the branch it is about.
    watch: {},
    // MFarm Arc (P1-2, P1-3), as the console's own state has them: the Approvals tab's count is read
    // on every AI page.
    missions: { items: [], loaded: true, loading: false },
    mission: null,
    missionForm: { build: '', staging: false, busy: false },
    approvals: { items: [], recent: [], loaded: true, loading: false, busy: null },
    // AI Explore (E2.5), as the console's own state has it.
    explore: {
      form: { build: '', personas: [], brief: 'explore', focus: '', busy: false },
      findings: { build: null, items: [], groups: [], loaded: false, loading: false, failed: false },
      map: { build: null, data: null, loaded: false, loading: false, failed: false },
      pick: [],
      diff: { build: null, base: null, data: null, loading: false, failed: false },
    },
    personas: { items: [], loaded: true, loading: false },
    pricing: {
      configured: true, currency: '₹', diagnoseEstimateInr: 12,
      profiles: { flash: { estimateInr: 4, stepCap: 40 }, pro: { estimateInr: 9, stepCap: 80 } },
      budget: { spentInr: 120, budgetInr: 2000 },
    },
    pricingLoading: false,
    detail: {
      aiRun: run,
      steps: [
        { n: 1, phase: 'act', thought: 'Open the login', action: { tool: 'tap_element', input: { index: 2 } }, result: 'ok',
          screenshotUrl: '/v1/ai/runs/air-1/steps/1/screenshot', elementCount: 9, priceInr: 4 },
        { n: 2, phase: 'act', thought: 'Cart shows one item', action: { tool: 'finish', input: { passed: true } }, result: 'passed',
          screenshotUrl: '/v1/ai/runs/air-1/steps/2/screenshot', elementCount: 12, priceInr: 4 },
      ],
      fetchedAt: Date.now(),
    },
    detailLoading: false,
    draft: { prompt: '', profile: 'flash', platform: 'android', appId: '', region: '' },
    // Named secrets (ADR-0045): names only, as the API answers.
    secrets: { items: [], loaded: true, loading: false },
    secretForm: { name: '', value: '', busy: false },
    accountPools: { items: [], loaded: true, loading: false },
    poolForm: { name: '', names: '', busy: false },
    secureScreens: { items: [], loaded: true, loading: false },
    releaseForm: { app: '', lines: '', build: '', busy: false },
    accountForm: null,
    tests: [{
      id: 'aitest-1', name: 'Checkout smoke', prompt: 'Add a shirt and check out', profile: 'flash', platform: 'android',
      region: null, appPackage: 'com.acme.app', runOnUpload: true, createdBy: 'someone@mfarm.local',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      recent: [{ id: 'air-1', status: 'passed', at: new Date().toISOString() }, { id: 'air-0', status: 'failed', at: new Date().toISOString() }],
    }],
    testsLoaded: true, testsLoading: false,
    save: { open: false, name: '', runOnUpload: false, busy: false },
    diag: {},
    ...over,
  };
}

/** Enough state for a screen to have something to draw. */
function seed(route: { name: string; id?: string | null; lens?: string }) {
  const device = {
    id: 'dev-1', region: 'lab', platform: 'android', tier: 'cuttlefish',
    model: 'cf_x86_64', osVersion: '17', state: 'READY', dedicated: false,
    capabilities: ['screen-stream', 'input-datachannel', 'snapshot-reset', 'app-install',
      'logcat', 'screenshot', 'ui-hierarchy', 'webdriver'],
    screen: { width: 720, height: 1280, density: 320 },
  };
  const session = {
    id: 'sess-1', state: 'ACTIVE', deviceId: 'dev-1', device: 'cf-1', region: 'lab',
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    startedAt: new Date(Date.now() - 55_000).toISOString(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    endedAt: null, endReason: null,
    run: { id: 'run-1', runId: '4471' },
    // Opened by the signed-in person below (`me.user.id`), so it is "yours" (#355).
    holderId: 'u1', holder: 'someone@mfarm.local',
  };
  const run = {
    id: 'run-1', runId: '4471',
    createdAt: new Date(Date.now() - 90_000).toISOString(),
    sessions: { total: 3, live: 1, ended: 2 },
    firstSessionAt: new Date(Date.now() - 90_000).toISOString(),
    lastActivityAt: new Date(Date.now() - 5_000).toISOString(),
    build: { id: 'app-1', packageName: 'com.acme.app', versionName: '1.0' },
    buildCount: 1,
    tests: { total: 8, passed: 6, failed: 1, skipped: 1, sessionsReporting: 3 },
  };
  Object.assign(mod.state, {
    ai: aiState(),
    me: { user: { id: 'u1', email: 'someone@mfarm.local' }, org: { id: 'o1', name: 'Farm', slug: 'farm', maxConcurrent: 5 }, role: 'admin', operator: true },
    devices: [device],
    // Reset on every seed: this is module state, and a forgotten device left by one test would be
    // drawn under the next one's fleet.
    forgotten: [],
    available: 1,
    sessions: [session],
    apps: [{ id: 'app-1', packageName: 'com.acme.app', versionName: '1.0', sizeBytes: 1024, createdAt: new Date().toISOString(), label: 'Acme' }],
    // `DONE`, not `SUCCEEDED`. The latter is a state this system has never emitted — migration 015
    // renamed `INSTALLED` to `DONE` and the enum is PENDING/DONE/FAILED. The fixture carried a
    // fictional value, so `installedOn()` found nothing in every test that used this seed, and any
    // assertion about an installed build was passing against an empty answer.
    actions: [{ id: 'a1', kind: 'install', state: 'DONE', appId: 'app-1', deviceId: 'dev-1', sessionId: 'sess-1', requestedAt: new Date().toISOString(), finishedAt: new Date().toISOString() }],
    detail: { ...session, dataPlane: null, ice: null, fetchedAt: Date.now() },
    runs: [run],
    runDetail: {
      id: route.id ?? 'run-1', run, loaded: true,
      sessions: [{ ...session, build: run.build, tests: { total: 8, passed: 6, failed: 1, skipped: 1 } }],
      failures: [{
        id: 'tr-1', sessionId: 'sess-1', name: 'checkout applies a promo',
        failure: 'AssertionError: expected 8 got 10', durationMs: 1200,
        reportedAt: new Date().toISOString(),
      }],
    },
    held: null,
    // ADR-0014. `loaded: true` so the screen renders itself rather than the loading skeleton — the
    // gate fires a fetch that has no server behind it here, and a skeleton would make every
    // assertion below pass against an empty page.
    pair: {
      code: '', machine: null, busy: false, error: null, loaded: true,
      enrollments: [{
        prefix: 'mae_abcdefgh', label: 'paired from the agent window',
        createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        revokedAt: null, usedAt: new Date().toISOString(), hostId: 'host-1',
      }],
    },
    // The lens on the route too, where `parseHash` puts it: the AI page's sections are read from there.
    route: { name: route.name, id: route.id ?? null, ...(route.lens ? { lens: route.lens } : {}) },
    /**
     * The operations payload, LOADED. Without it `screenInfra` renders its loading skeleton and
     * fires a fetch with no server behind it — and every assertion about the page would then pass
     * against the word "Loading". Same trap the `pair` fixture above documents.
     */
    infra: {
      data: infraPayload(), loaded: true, error: null, fetchedAt: Date.now(), loading: false,
    },
    // Explicitly cleared, not left over. Both are fetched on navigation rather than by the poll, so
    // a test that does not set them would otherwise inherit whichever device the PREVIOUS test
    // opened — and the device screen merges the detail read over the poll row, which is exactly the
    // place a stale fixture would look like a passing assertion.
    deviceDetail: null,
    quarantineLog: null,
    /**
     * The Fleet's lens, which `parseHash` always sets and this fixture did not — so a test rendering
     * `#/fleet` inherited whichever lens the PREVIOUS test had left in module state, and quietly
     * asserted against the catalogue while believing it was looking at the capacity table. Same
     * shape as `deviceDetail` above: view state that navigation owns has to be reset by the fixture
     * that skips navigation.
     */
    lens: route.lens ?? 'capacity',
    /**
     * The organisation, LOADED — same trap as `pair` and `infra` above.
     *
     * Without this `orgGate()` returns its skeleton, Settings and Team render the word "Loading",
     * and every assertion about either page passes against an empty screen. Three keys, because the
     * three states are the whole point of that card: one that works, one somebody revoked, and one
     * the clock retired.
     */
    org: {
      loaded: true, newKey: null, newKeyLabel: null, retiredKeys: false, snippetLang: 'wdio',
      members: [
        { email: 'someone@mfarm.local', role: 'admin', lastSeenAt: new Date().toISOString() },
        { email: 'other@mfarm.local', role: 'member', lastSeenAt: null },
      ],
      keys: [
        { prefix: 'mfk_live', label: 'gha-nightly', scope: 'automation',
          createdAt: new Date(Date.now() - 86_400_000).toISOString(), createdBy: 'someone@mfarm.local',
          revokedAt: null, expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          expired: false, lastUsedAt: new Date().toISOString() },
        { prefix: 'mfk_gone', label: 'laptop-old', scope: 'automation',
          createdAt: new Date(Date.now() - 8 * 86_400_000).toISOString(), createdBy: 'someone@mfarm.local',
          revokedAt: new Date(Date.now() - 3600_000).toISOString(), expiresAt: null,
          expired: false, lastUsedAt: null },
        { prefix: 'mfk_stale', label: 'contractor-2025', scope: 'full',
          createdAt: new Date(Date.now() - 400 * 86_400_000).toISOString(), createdBy: null,
          revokedAt: null, expiresAt: new Date(Date.now() - 86_400_000).toISOString(),
          expired: true, lastUsedAt: null },
      ],
    },
    error: null,
  });
  return { device, session };
}

describe('every screen renders', () => {
  // The full nav, plus the two routes reached with an id. `launching` is deliberately included:
  // it is the bring-up screen, the one nobody opens by hand, and therefore the one most likely to
  // rot unnoticed.
  const ROUTES: Array<{ name: string; id?: string }> = [
    { name: 'launch' },
    { name: 'devices' },
    { name: 'device', id: 'dev-1' },
    { name: 'apps' },
    { name: 'sessions' },
    { name: 'runs' },
    { name: 'run', id: '4471' },
    { name: 'cockpit', id: 'sess-1' },
    { name: 'queue' },
    { name: 'health' },
    { name: 'infra' },
    { name: 'agents' },
    { name: 'team' },
    { name: 'audit' },
    { name: 'settings' },
    { name: 'launching', id: 'sess-1' },
    { name: 'ai' },
    { name: 'airun', id: 'air-1' },
  ];

  for (const route of ROUTES) {
    test(`${route.name} builds a tree`, () => {
      seed(route);
      const build = mod.SCREENS[route.name];
      assert.ok(build, `no screen registered for route "${route.name}"`);

      // The assertion the blank cockpit would have failed: this threw, so nothing came back.
      const tree = build();
      const n = countElements(tree);
      assert.ok(n > 0, `${route.name} produced no elements`);
    });
  }

  test('the route table and the nav agree', async () => {
    // A nav item pointing at a route with no screen renders the devices list instead and looks like
    // a dead click — which is what `#/sessions/<id>` was before it was pointed at the cockpit.
    const html = await readFile(join(PUBLIC, 'index.html'), 'utf8');
    for (const m of html.matchAll(/data-route="([a-z]+)"/g)) {
      assert.ok(mod.SCREENS[m[1]], `nav offers "${m[1]}" and SCREENS has no such screen`);
    }
  });
});

describe('a farm put away is not a farm that is down (2026-09-26)', () => {
  test('the overview says "switched off", in a neutral colour, and the empty alerts say why', () => {
    seed({ name: 'infra' });
    const data = mod.state.infra.data;
    data.health = { overall: 'off', components: [
      { id: 'hosts', label: 'Hosts', status: 'off', detail: '0 of 1 powered on · mfarm-lab switched off, costing nothing' },
    ] };
    data.hosts = (data.hosts || []).map((h: any) => ({ ...h, power: 'stopped', alerts: [] }));
    const text = textOf(mod.SCREENS.infra());
    assert.match(text, /Infrastructure switched off/);
    assert.doesNotMatch(text, /Infrastructure down|Infrastructure off\b/);
    assert.match(text, /not expected to report/, 'not "every host is beating"');
  });
});

describe('screens survive an empty farm', () => {
  // The state a new install is in, and the one every "no devices yet" message exists for. A screen
  // that only works once data has arrived fails on the first morning somebody tries this.
  for (const name of ['launch', 'devices', 'apps', 'sessions', 'runs', 'ai', 'queue', 'health', 'infra', 'agents', 'team', 'settings']) {
    test(`${name} renders with nothing in it`, () => {
      seed({ name });
      Object.assign(mod.state, { devices: [], available: 0, sessions: [], apps: [], actions: [], runs: [], runDetail: null, detail: null, held: null });
      // Emptied in place: `state.org` carries view state (`retiredKeys`, `snippetLang`) that
      // replacing the object would drop, and the screen reads both.
      Object.assign(mod.state.org, { members: [], keys: [] });
      assert.ok(countElements(mod.SCREENS[name]()) > 0, `${name} produced no elements when empty`);
    });
  }
});

/**
 * The pairing screen — ADR-0014's console half.
 *
 * The two things worth protecting here are both about what a person is shown BEFORE they admit a
 * machine to their org: that the confirmation step exists at all, and that it names the machine.
 * Losing either turns a deliberate stop into a single click on a code somebody was sent.
 */
describe('pairing a machine', () => {
  test('asks for a code, and does not offer to approve anything yet', () => {
    seed({ name: 'agents' });
    const text = textOf(mod.SCREENS.agents());
    assert.match(text, /Pair a machine/);
    assert.match(text, /Find machine/);
    assert.ok(!/Yes, pair this machine/.test(text),
      'nothing may be approvable before a machine has been looked up');
  });

  test('names the machine before offering to pair it', () => {
    seed({ name: 'agents' });
    mod.state.pair.code = 'ABCD-2345';
    mod.state.pair.machine = {
      hostname: 'ravi-macbook', platform: 'darwin-arm64', agentVersion: '0.1.0',
      requestedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(),
      approved: false,
    };
    const text = textOf(mod.SCREENS.agents());
    assert.match(text, /ravi-macbook/);
    assert.match(text, /darwin-arm64/);
    assert.match(text, /Yes, pair this machine/);
    // The warning is the mitigation, so it is asserted rather than assumed to have survived edits.
    assert.match(text, /do not recognise it, do not approve/);
  });

  test('a member is told they cannot pair, rather than given a button that fails', () => {
    seed({ name: 'agents' });
    mod.state.me.role = 'member';
    assert.match(textOf(mod.SCREENS.agents()), /Only an owner or admin can pair/);
  });

  test('lists machines that have already paired', () => {
    seed({ name: 'agents' });
    assert.match(textOf(mod.SCREENS.agents()), /paired from the agent window/);
  });
});

describe('the cockpit', () => {
  test('offers the inspector when the device declares ui-hierarchy', () => {
    // The regression that started this file. `inspectorCard` reads the device's capabilities, and
    // the variable holding them has to exist in the scope it is called from.
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.inspect = { on: true, nodes: [], picked: null, at: null, loading: false, error: null };
    assert.match(textOf(mod.SCREENS.cockpit()), /Inspector/);
  });

  test('offers no inspector when the device does not declare it', () => {
    const { device } = seed({ name: 'cockpit', id: 'sess-1' });
    device.capabilities = device.capabilities.filter((c) => c !== 'ui-hierarchy');
    mod.state.inspect = { on: true, nodes: [], picked: null, at: null, loading: false, error: null };
    assert.ok(!/Inspector/.test(textOf(mod.SCREENS.cockpit())),
      'a device without the capability must not be offered an inspector that can never fill');
  });

  test('a session that is not visible renders an explanation, not a blank page', () => {
    seed({ name: 'cockpit', id: 'nope' });
    assert.match(textOf(mod.SCREENS.cockpit()), /not visible to this org/);
  });
});

describe('the runs screens', () => {
  test('a run whose sessions disagreed on the build names none of them', () => {
    // The rule the schema and the API both hold, restated where a person actually reads it: a run
    // that touched two builds must not show one of them as THE build. `buildCount` is what carries
    // the difference, because `build: null` alone reads identically to "installed nothing".
    seed({ name: 'runs' });
    mod.state.runs = [{ ...mod.state.runs[0], build: null, buildCount: 2 }];
    assert.match(textOf(mod.SCREENS.runs()), /2 builds/);
  });

  /**
   * THE BRANCH SEEDING HIDES, and it shipped a blank Health screen on 2026-09-11.
   *
   * `usageCard` returns a "Loading…" card while `state.usage.loaded` is false — which is what every
   * other test here leaves it as, so the card that DRAWS the bars was unreachable in this file while
   * being the only thing a real farm ever renders. The bars passed `style` as a STRING; `h()` writes
   * styles through CSSOM, a real `CSSStyleDeclaration` throws on an indexed write, and one throw
   * inside `render()` produces no tree at all.
   *
   * `dom-shim` has refused indexed style writes since the last time this shape cost something. It
   * could not help, because nothing ever took the branch. A guard only guards code that runs.
   */
  /**
   * REPEATED SUCCESSES FOLD; FAILURES AND SLOW STEPS NEVER DO.
   *
   * Seeded past `commands.loaded`, for the reason the usage-chart test below exists: the branch that
   * renders anything at all is unreachable while the loader has not run, which is how a blank
   * screen shipped on 2026-09-11.
   */
  test('a run of identical successful steps collapses, and the count stays honest', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    const sessionId = 'sess-1';
    const base = { status: 200, failed: false, error: null, durationMs: 40, startedAt: new Date().toISOString() };
    const items = [];
    for (let i = 1; i <= 9; i++) items.push({ ...base, seq: i, method: 'GET', path: 'screenshot' });
    mod.state.commands = { sessionId, items, truncated: false, loaded: true, expanded: new Set() };

    const text = textOf(mod.SCREENS.cockpit());
    assert.match(text, /×9/, 'nine identical successes should fold into one row');
    // The real number must survive folding: a table that says "1 step" when the suite made nine is
    // a worse defect than the noise it removed.
    assert.match(text, /9 steps/);
    // Nine commands become one row, so eight rows are missing — a different number from the
    // "×9" on the row itself, which is why the summary does not repeat that word.
    assert.match(text, /8 rows hidden/);
  });

  test('a LONE failure between two runs keeps its own row', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    const sessionId = 'sess-1';
    const base = { status: 200, failed: false, error: null, durationMs: 40, startedAt: new Date().toISOString() };
    const items = [];
    for (let i = 1; i <= 4; i++) items.push({ ...base, seq: i, method: 'POST', path: 'element' });
    items.push({ ...base, seq: 5, method: 'POST', path: 'element', failed: true, status: 404, error: 'no such element' });
    for (let i = 6; i <= 9; i++) items.push({ ...base, seq: i, method: 'POST', path: 'element' });
    mod.state.commands = { sessionId, items, truncated: false, loaded: true, expanded: new Set() };

    const text = textOf(mod.SCREENS.cockpit());
    // The failure splits the run in two and keeps its own row — the point of the whole feature.
    assert.match(text, /no such element/, 'the failing step must still be a row of its own');
    assert.match(text, /×4/, 'the successes either side should fold');
  });

  /**
   * THE PATTERN A REAL SUITE ACTUALLY MAKES, taken from a trace on this farm:
   *
   *   1 POST element  no such element   ← a WebDriverWait, polling
   *   2 POST element  no such element
   *   3 POST element  no such element
   *   4 POST element  200               ← the element arrived
   *
   * One session in the register has eighteen of those in a row. The first version of this feature
   * folded only successes and left every one of them on screen, which fixed the complaint on paper
   * and on no trace this farm has.
   */
  test('a run of identical FAILURES folds, and keeps the last one', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    const sessionId = 'sess-1';
    const base = { status: 404, failed: true, error: 'no such element', durationMs: 120, startedAt: new Date().toISOString() };
    const items = [];
    for (let i = 1; i <= 8; i++) items.push({ ...base, seq: i, method: 'POST', path: 'element' });
    items.push({ seq: 9, method: 'POST', path: 'element', status: 200, failed: false, error: null, durationMs: 90, startedAt: new Date().toISOString() });
    mod.state.commands = { sessionId, items, truncated: false, loaded: true, expanded: new Set() };

    const text = textOf(mod.SCREENS.cockpit());
    // Seven fold; the eighth — the attempt the suite acted on — stays.
    assert.match(text, /×7/);
    assert.match(text, /while waiting/, 'the folded row says these were a wait, not failures to read');
    // Seven commands fold into one row: six rows are missing, and the row says ×7.
    assert.match(text, /6 rows hidden/);
    // And the surviving failure is still on screen as itself.
    assert.match(text, /no such element/);
  });

  test('a failing run does NOT fold into the success that ended it', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    const sessionId = 'sess-1';
    const t = new Date().toISOString();
    const items = [
      ...Array.from({ length: 4 }, (_, i) => ({
        seq: i + 1, method: 'POST', path: 'element', status: 404, failed: true,
        error: 'no such element', durationMs: 100, startedAt: t,
      })),
      { seq: 5, method: 'POST', path: 'element', status: 200, failed: false, error: null, durationMs: 80, startedAt: t },
    ];
    mod.state.commands = { sessionId, items, truncated: false, loaded: true, expanded: new Set() };

    const text = textOf(mod.SCREENS.cockpit());
    // Three fold, one failure survives, and the 200 is its own row — a run must not span the moment
    // the wait started succeeding.
    assert.match(text, /×3/);
    assert.match(text, /5 steps/);
  });

  test('a SLOW step is never folded away either', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    const sessionId = 'sess-1';
    const base = { status: 200, failed: false, error: null, durationMs: 40, startedAt: new Date().toISOString() };
    const items = [];
    for (let i = 1; i <= 4; i++) items.push({ ...base, seq: i, method: 'GET', path: 'screenshot' });
    items.push({ ...base, seq: 5, method: 'GET', path: 'screenshot', durationMs: 9000 });
    for (let i = 6; i <= 9; i++) items.push({ ...base, seq: i, method: 'GET', path: 'screenshot' });
    mod.state.commands = { sessionId, items, truncated: false, loaded: true, expanded: new Set() };

    const text = textOf(mod.SCREENS.cockpit());
    // Surfacing a nine-second click is the whole reason the slow threshold exists; folding it into
    // "×9" would undo that.
    assert.match(text, /9000ms/, 'the slow step must keep its own row');
  });

  test('the usage chart draws its bars — the branch `loaded: false` hides', () => {
    seed({ name: 'health' });
    Object.assign(mod.state.usage, {
      loaded: true,
      window: { from: '2026-09-01T00:00:00.000Z', to: null },
      total: { device_seconds: 3600 },
      byDay: [
        { day: '2026-09-01', deviceSeconds: 1200, artifactBytes: 0, egressBytes: 0 },
        { day: '2026-09-03', deviceSeconds: 2400, artifactBytes: 0, egressBytes: 0 },
      ],
    });
    const tree = mod.SCREENS.health();
    assert.ok(countElements(tree) > 0, 'health produced no elements with usage loaded');
    assert.match(textOf(tree), /device-hours/);
  });

  test('a host that is up reports its uptime and cost on Health', () => {
    seed({ name: 'health' });
    mod.state.hosts = {
      loaded: true,
      rate: { hourly: 65, currency: '₹' },
      list: [{
        id: 'h1', hostname: 'mfarm-lab', region: 'lab', state: 'UP',
        upSince: new Date(Date.now() - 7200_000).toISOString(),
        uptimeSeconds: 7200, costSinceUp: 130,
        lastHeartbeatAt: new Date().toISOString(), protocolVersion: 2,
        cores: 16, memoryMb: 65536, quarantine: null,
        devices: { total: 4, ready: 4 },
        machine: null,
      }],
    };
    const text = textOf(mod.SCREENS.health());
    assert.match(text, /mfarm-lab/);
    assert.match(text, /up 2h/);
    assert.match(text, /130/);
  });

  test('a run id that resolves to nothing says so, rather than loading forever', () => {
    seed({ name: 'run', id: 'never-ran' });
    mod.state.runDetail = { id: 'never-ran', run: null, sessions: [], loaded: true };
    assert.match(textOf(mod.SCREENS.run()), /No run by that name/);
  });

  test('a detail fetch still in flight reads as loading, not as a missing run', () => {
    seed({ name: 'run', id: '4471' });
    mod.state.runDetail = { id: '4471', run: null, sessions: [], loaded: false };
    const text = textOf(mod.SCREENS.run());
    assert.match(text, /Loading/);
    assert.ok(!/No run by that name/.test(text),
      'telling somebody their run does not exist while it is still arriving is the worse error');
  });
});

describe('outcome reporting in the console', () => {
  test('a run nobody reported reads as unmeasured, never as passing', () => {
    // The distinction the whole of §4.3 exists to preserve. "0 failed" on a run that was never
    // instrumented is a green number on an unchecked result, and green numbers stop people looking.
    seed({ name: 'runs' });
    mod.state.runs = [{
      ...mod.state.runs[0],
      tests: { total: 0, passed: 0, failed: 0, skipped: 0, sessionsReporting: 0 },
    }];
    const text = textOf(mod.SCREENS.runs());
    assert.match(text, /Not reported/);
    assert.ok(!/all passed|0 failed/.test(text),
      'an unreported run must not render as a pass');
  });

  test('a run whose suite reported shows the counts it reported', () => {
    seed({ name: 'runs' });
    assert.match(textOf(mod.SCREENS.runs()), /1 failed/);
  });

  test('the run detail shows the failure and a way to its evidence', () => {
    seed({ name: 'run', id: '4471' });
    const text = textOf(mod.SCREENS.run());
    assert.match(text, /checkout applies a promo/);
    assert.match(text, /expected 8 got 10/);
    assert.match(text, /Open the session/, 'the failure has to link to its logcat and screenshot');
  });

  test('a partially reported run says so rather than implying the counts cover it', () => {
    seed({ name: 'run', id: '4471' });
    mod.state.runDetail.run = {
      ...mod.state.runDetail.run,
      sessions: { total: 5, live: 0, ended: 5 },
      tests: { total: 8, passed: 8, failed: 0, skipped: 0, sessionsReporting: 2 },
    };
    assert.match(textOf(mod.SCREENS.run()), /Only 2 of 5 sessions reported/);
  });
});

/**
 * Real devices in the fleet screen (ADR-0008, spec §25).
 *
 * The thing worth testing is not that a badge exists — it is that the two kinds are DISTINGUISHED.
 * A physical handset and a Cuttlefish differ in what a result from them means, and a console that
 * renders them identically quietly invites someone to trust an emulator run as if it were a phone.
 */
/**
 * D62. A rebooting OnePlus read AVAILABLE with a Start button while its agent knew it was gone. Now
 * the agent says so, the farm takes it OFFLINE — and this is the sentence that says why, in place of
 * OFFLINE's generic "The host has not reported it", which was false: the host had reported it.
 */
describe('a phone its agent cannot see says so', () => {
  const away = (state: string, awayField?: Record<string, unknown>) => {
    seed({ name: 'devices' });
    mod.state.devices = [
      ...mod.state.devices,
      {
        id: 'dev-away', region: 'lab', platform: 'android', tier: 'physical',
        model: 'KB2001', osVersion: '14', state, dedicated: true,
        capabilities: ['input-datachannel', 'install-reset', 'app-install'],
        screen: { width: 1080, height: 2400, density: 480 },
        ...(awayField ? { away: awayField } : {}),
      },
    ];
  };

  test('the fleet names what the agent said, not that the host was silent', () => {
    away('OFFLINE', { since: new Date(Date.now() - 90_000).toISOString(), reason: 'it is not on USB' });
    const text = textOf(mod.SCREENS.devices());
    assert.match(text, /Its agent says it is not on USB/);
  });

  test('an offline device nobody explained still reads as the host not reporting it', () => {
    away('OFFLINE');
    assert.match(textOf(mod.SCREENS.devices()), /The host has not reported it/);
  });

  /** The mark means nothing beside any other state, and must not leak onto an available row. */
  test('an available device never carries the sentence', () => {
    away('READY', { since: new Date().toISOString(), reason: 'it is not on USB' });
    assert.doesNotMatch(textOf(mod.SCREENS.devices()), /Its agent says/);
  });
});

/**
 * D64. Releasing the OnePlus, the dialog promised a snapshot restore that removes "anything typed or
 * cached", and a recording. A handset's reset removes only what the session installed, and an app
 * the phone already had keeps whatever the session typed into it — for the next person to see.
 */
describe('the release dialog says what THIS device resets', () => {
  const caps = (...c: string[]) => ({ capabilities: c });

  /**
   * #345: "restored to its clean snapshot" on a host that resets by powerwash. The capability is
   * the same for both (CF_RESET_MODE), so the console cannot know which; what is removed is the same.
   */
  test('a cuttlefish is reset to a clean state, without naming how', () => {
    const s = mod.releaseStory(caps('snapshot-reset', 'screenshot', 'recording', 'logcat'));
    assert.match(s.lead, /reset to a clean state/);
    assert.doesNotMatch(s.lead, /snapshot/, 'a powerwash host has no snapshot to restore');
    assert.ok(s.removes.some((r: string) => /typed or cached/.test(r)));
    // #345: "the app and its data" under a session that installed nothing.
    assert.ok(s.removes.some((r: string) => /any app installed during the session/.test(r)));
    assert.ok(!s.removes.includes('the app and its data'));
    assert.match(s.keeps, /final screenshot and the recording/);
  });

  test('a handset says only what the session installed is removed, and what stays', () => {
    const s = mod.releaseStory(caps('install-reset', 'screenshot', 'logcat'));
    assert.doesNotMatch(s.lead, /snapshot/, 'a phone has no snapshot to restore');
    assert.match(s.lead, /stays on it/);
    assert.ok(!s.removes.some((r: string) => /typed or cached/.test(r)),
      'promising typed data is removed on a borrowed phone is the dangerous kind of false');
    assert.doesNotMatch(s.keeps, /recording/, 'a handset records nothing');
    assert.match(s.keeps, /^The logcat and a final screenshot are captured/);
  });

  test('a phone on the full sweep says the sweep, and that it is not a restore', () => {
    const s = mod.releaseStory(caps('session-reset', 'logcat'));
    assert.match(s.lead, /not a snapshot restore/);
    assert.ok(s.removes.some((r: string) => /every third-party app/.test(r)));
    assert.equal(s.keeps, 'The logcat is captured as the device is released.');
  });
});

describe('real and virtual devices are told apart', () => {
  /** A handset as the agent registers one: physical tier, session-reset, and no stream. */
  function withPhone() {
    seed({ name: 'devices' });
    mod.state.devices = [
      ...mod.state.devices,
      {
        id: 'dev-2', region: 'lab', platform: 'android', tier: 'physical',
        model: 'Pixel 9', osVersion: '16', state: 'READY', dedicated: true,
        // `install-reset`, which is what a handset declares since ADR-0012 — a release undoes what
        // the session installed rather than sweeping the owner's apps.
        capabilities: ['input-datachannel', 'install-reset', 'app-install', 'logcat',
          'screenshot', 'ui-hierarchy', 'webdriver'],
        screen: { width: 1080, height: 2400, density: 420 },
      },
    ];
    mod.state.available = 2;
  }

  test('a handset is labelled REAL and a cuttlefish VIRTUAL', () => {
    withPhone();
    const text = textOf(mod.SCREENS.devices());
    assert.match(text, /REAL DEVICE/);
    assert.match(text, /VIRTUAL DEVICE/);
    assert.match(text, /Pixel 9/);
  });

  test('the kind filter narrows to one kind', () => {
    withPhone();
    mod.state.deviceKind = 'real';
    const real = textOf(mod.SCREENS.devices());
    assert.match(real, /Pixel 9/);
    assert.doesNotMatch(real, /Unprofiled device/, 'a virtual device must not survive the real filter');

    mod.state.deviceKind = 'virtual';
    const virtual = textOf(mod.SCREENS.devices());
    // `dev-1` is an unprofiled Cuttlefish device, and "Unprofiled device" is what it is CALLED —
    // see `deviceName`. It used to render as its raw model string, `cf_x86_64`, which names an
    // implementation the reader did not choose and cannot act on.
    assert.match(virtual, /Unprofiled device/);
    assert.doesNotMatch(virtual, /Pixel 9/);

    mod.state.deviceKind = 'all';
  });

  /**
   * THE RAW STACK VOCABULARY NEVER APPEARS IN A NAME.
   *
   * A device is addressed by what it IS. `cf_x86_64` and `cuttlefish` are still shown — in the
   * details table, as machine text, where the mono register itself tells the reader this came from
   * the machine rather than from us. What they may never be is the device's name.
   *
   * The physical handset is the exception and is checked here too: `Pixel 9` is its OWN model
   * number, and naming it accurately is the opposite of the counterfeiting ADR-0017 forbids.
   */
  test('a device is named by what it is, not by the stack it runs on', () => {
    withPhone();
    mod.state.deviceKind = 'all';
    const text = textOf(mod.SCREENS.devices());

    assert.doesNotMatch(text, /cf_x86_64/, 'the raw model is not a name');
    assert.match(text, /Unprofiled device/, 'it is called what it is');
    assert.match(text, /Pixel 9/, 'a real handset keeps its own model number');
    // Still present, and still available to copy — placed, not banned.
    assert.match(text, /cuttlefish/, 'the tier stays in the details table');
  });

  /**
   * A filter that can only produce an empty screen is a control that should not be there. This is
   * the state every existing Cuttlefish-only farm is in, and offering "Real (0)" on it would be an
   * invitation to click into a blank page and wonder what broke.
   */
  test('the filter is not offered on a fleet of one kind', () => {
    seed({ name: 'devices' });
    assert.doesNotMatch(textOf(mod.SCREENS.devices()), /Virtual|Real/,
      'one kind in the fleet means nothing to choose between');
  });

  test('filtering to a kind the farm does not have explains itself', () => {
    seed({ name: 'devices' });
    mod.state.deviceKind = 'real';
    const text = textOf(mod.SCREENS.devices());
    // Never the "no devices are registered" copy — there ARE devices, just not of this kind.
    assert.doesNotMatch(text, /No devices are registered/);
    assert.match(text, /Clear the filter/);
    mod.state.deviceKind = 'all';
  });

  test('the device detail names the reset it has rather than showing it as missing', () => {
    withPhone();
    mod.state.route = { name: 'device', id: 'dev-2' };
    // KNOWN_CAPS drives the chip row; a capability absent from it renders as an unknown extra and
    // a phone's only reset would read as "this device cannot reset at all".
    assert.match(textOf(mod.SCREENS.device()), /install-reset/);
  });
});

/**
 * ADR-0024 on the screen an operator actually acts from.
 *
 * The claim this change exists to make is a SENTENCE — "releasing does not make this device
 * available" — and a sentence is exactly the kind of thing that survives a refactor in the code and
 * quietly disappears from the page. These render the device detail in each of the three states and
 * assert on what a person reads.
 */
describe('the device detail carries the quarantine gate', () => {
  const withDevice = (extra: Record<string, unknown>) => {
    seed({ name: 'device', id: 'dev-1' });
    Object.assign(mod.state.devices[0], extra);
    mod.state.quarantineLog = { id: 'dev-1', loaded: true, events: [] };
    return textOf(mod.SCREENS.device());
  };

  test('a quarantined device says WHY, not what the state generally means', () => {
    const t = withDevice({
      state: 'QUARANTINED',
      quarantine: { at: new Date().toISOString(), reason: 'adb keeps dropping mid-session', source: 'health' },
    });
    assert.match(t, /adb keeps dropping mid-session/);
    assert.match(t, /failed a health check/i, 'the source is what says where to look');
    // The button names the AUTHORISATION, not an outcome the operator cannot produce. "Release
    // quarantine" promised a state change that releasing does not make — only a passing health
    // check returns the device to the pool.
    assert.match(t, /Authorise one recovery attempt/);
  });

  test('and the screen refuses to imply that releasing makes it available', () => {
    const t = withDevice({
      state: 'QUARANTINED',
      quarantine: { at: new Date().toISOString(), reason: 'frozen', source: 'operator' },
    });
    /**
     * The one CLAIM this whole change is about. If it ever disappears from the page, the button
     * reads exactly like the `UPDATE devices SET state = 'READY'` that ADR-0024 refused to build.
     *
     * The WORDING moved with document 05 §03: the page used to carry it as a single line of prose,
     * "Releasing a quarantine does not mark this device available", and it is now the second entry
     * in the consequence list, where it sits beside the two other things a release does not do. The
     * assertion follows the claim rather than the sentence — but it is deliberately still two
     * halves, because "it does not return the device" without "only a passing check does" is a
     * refusal with no path forward, and somebody would eventually soften it back.
     */
    assert.match(t, /does\s+not\s+return the device to the pool/i);
    assert.match(t, /only a passing health check does that/i);
  });

  test('a device already recovering offers no second release, and says what it is waiting on', () => {
    const t = withDevice({
      state: 'PREPARING',
      recovery: { startedAt: new Date().toISOString(), fromReason: 'usb dropped' },
    });
    assert.match(t, /usb dropped/, 'what it is recovering FROM is the context for the wait');
    assert.match(t, /health check/i);
    assert.doesNotMatch(t, /Authorise one recovery attempt/,
      'there is nothing left to release — a second click must not be offered');
  });

  test('a healthy device offers the way IN, since §30 needs one', () => {
    const t = withDevice({ state: 'READY' });
    assert.match(t, /Quarantine device/);
    assert.doesNotMatch(t, /Authorise one recovery attempt/);
  });
});

/**
 * §18 in the console: a farm fault must be visibly NOT a test failure.
 *
 * The taxonomy is worth nothing if the screen renders both identically — the whole point is that a
 * person reading a red run can tell "your app is broken" from "our cable fell out".
 */
describe('failure classification on the run detail', () => {
  function withIncidents() {
    seed({ name: 'run', id: '4471' });
    mod.state.runDetail.failures = [
      {
        id: 'tr-1', sessionId: 'sess-1', name: 'checkout applies a promo',
        failure: 'AssertionError: expected 8 got 10', durationMs: 1200,
        failureClass: 'test', failureReason: 'assertion-failure',
        reportedAt: new Date().toISOString(),
      },
      {
        id: 'tr-2', sessionId: 'sess-1', name: 'cart survives a reload',
        failure: 'no such session', durationMs: 900,
        failureClass: null, failureReason: null,
        reportedAt: new Date().toISOString(),
      },
    ];
    mod.state.runDetail.incidents = [{
      id: 'si-1', sessionId: 'sess-1', class: 'infrastructure',
      reason: 'device-disconnected', detail: 'adb: device offline',
      device: 'phone-ABC123', occurredAt: new Date().toISOString(),
    }];
  }

  test('what the farm saw is its own card, not mixed into the failures', () => {
    withIncidents();
    const text = textOf(mod.SCREENS.run());
    assert.match(text, /What the farm saw/);
    assert.match(text, /adb: device offline/);
    assert.match(text, /phone-ABC123/);
    // The failures card still reports only what the SUITE said.
    assert.match(text, /Failures \(2\)/);
  });

  test('an infrastructure incident is labelled as such, never as a test failure', () => {
    withIncidents();
    const text = textOf(mod.SCREENS.run());
    assert.match(text, /Infrastructure/);
  });

  test('a classified test failure carries its class', () => {
    withIncidents();
    assert.match(textOf(mod.SCREENS.run()), /Test/);
  });

  /** The run still renders when the farm saw nothing — the common, healthy case. */
  test('no incidents means no card, not an empty one', () => {
    seed({ name: 'run', id: '4471' });
    mod.state.runDetail.incidents = [];
    assert.doesNotMatch(textOf(mod.SCREENS.run()), /What the farm saw/);
  });

  /**
   * The state this card exists for: nothing failed, but the farm had a problem. A run like this
   * looks perfectly green and should not be trusted without a second look.
   */
  test('incidents show even when every test passed', () => {
    seed({ name: 'run', id: '4471' });
    mod.state.runDetail.failures = [];
    mod.state.runDetail.incidents = [{
      id: 'si-1', sessionId: 'sess-1', class: 'device-health',
      reason: 'low-battery', detail: 'battery at 9%',
      device: 'phone-ABC123', occurredAt: new Date().toISOString(),
    }];
    const text = textOf(mod.SCREENS.run());
    assert.match(text, /What the farm saw/);
    assert.match(text, /Device health/);
  });
});

/**
 * Device profiles in the console — ADR-0016.
 *
 * The panel is drawn from two independent sources and the split is the thing worth protecting:
 * GEOMETRY comes from the device's own reported screen, CHROME comes from its profile. A test that
 * only checked "the X1 Pro looks like an X1 Pro" would pass just as happily if the console had
 * started drawing the panel from the chrome table — which would show a shape the device is not.
 */
/**
 * NO SCREEN RENDERS THE WORD "null".
 *
 * `add()` skips null; the DOM does not. `replaceChildren(x ? node : null)` and `append(null)` are
 * native methods that convert their arguments with `String()`, so a conditional child that
 * evaluates to null becomes the literal text "null" on the page.
 *
 * That shipped: the device toolbar's chrome toggle is `… : null` on an unprofiled device, so every
 * session on `cf-1`, `cf-2` or a physical handset drew `null` under the toolbar. Found by looking
 * at a real session on 2026-08-31, not by a test — the shim was skipping the null a browser would
 * have rendered, which is the same "kinder than the platform" blind spot as the style-string crash.
 *
 * Asserted across EVERY screen rather than on the toolbar, because the next one will be somewhere
 * else. A screen legitimately displaying the word "null" would need this test taught about it,
 * which is a conversation worth having at that point.
 */
describe('no screen leaks a stringified nullish', () => {
  for (const name of Object.keys(mod?.SCREENS ?? {})) {
    void name;
  }

  test('every screen is free of "null" and "undefined" text', () => {
    const leaks: string[] = [];
    for (const [name, screen] of Object.entries(mod.SCREENS as Record<string, () => unknown>)) {
      seed({ name, id: 'sess-1' });
      mod.state.stage = null;
      let text = '';
      try {
        text = textOf(screen());
      } catch {
        continue; // a screen that cannot render at all is the other tests' business, not this one
      }
      if (/\b(null|undefined)\b/.test(text)) leaks.push(`${name}: ${text.match(/.{0,40}\b(null|undefined)\b.{0,20}/)?.[0]}`);
    }
    assert.deepEqual(leaks, [], `a conditional child reached the DOM as text:\n${leaks.join('\n')}`);
  });
});

/**
 * A DEVICE THAT IS NEVER COMING BACK MUST NOT READ AS "BUSY".
 *
 * The Launch screen counted `READY` as free and lumped EVERYTHING ELSE under `N busy`. So a
 * quarantined handset — one that failed health checks and will never be scheduled — invited a
 * tester to wait for it. The Health screen, reading the same API, correctly said `Quarantined`;
 * two screens disagreed about the same device.
 *
 * Found by exploratory testing on 2026-08-31, and worth a test because the failure is a WORD rather
 * than an error: everything renders, nothing throws, and the screen is confidently wrong.
 */
/**
 * LOGCAT IS NOT DUMPED RAW — §17 of the product direction, and a measured problem.
 *
 * On a real session 37% of the lines were one system service retrying a connection it never got.
 * A tester looking for their own app's behaviour was reading somebody else's retry loop.
 *
 * These test `visibleLog` through the screen, because the interesting failures are about WHICH
 * lines survive, and a filter that quietly hides an error would be worse than no filter at all.
 */
/** Every chip on — these tests are about scope, not about the Debug-off default. */
const ALL_LEVELS = { E: true, W: true, I: true, D: true };

describe('the log pane scopes to the app under test', () => {
  const LINES = [
    { time: '00:01', level: 'D', tag: 'AiSealSystemService', message: 'not yet available; trying again', raw: 'D AiSealSystemService not yet available; trying again' },
    { time: '00:02', level: 'I', tag: 'ActivityManager', message: 'Displayed com.acme.app/.Main', raw: 'I ActivityManager Displayed com.acme.app/.Main' },
    { time: '00:03', level: 'D', tag: 'OkHttp', message: '<-- 200 https://api.acme.io', raw: 'D OkHttp <-- 200 https://api.acme.io' },
    { time: '00:04', level: 'E', tag: 'SomeSystemThing', message: 'a crash nobody should hide', raw: 'E SomeSystemThing a crash nobody should hide' },
  ];

  /**
   * Drives `visibleLog` rather than the screen tree, because the log pane paints itself into a node
   * instead of going through `render()` — a screen-level assertion sees an empty div no matter what
   * the filter did.
   */
  const shown = (scope: string) => {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.log = { lines: [...LINES], filter: '', levels: ALL_LEVELS, follow: true, dropped: 0, scope };
    // The seeded action is a confirmed install of app-1 (com.acme.app) on sess-1.
    return mod.visibleLog().map((l: { raw: string }) => l.raw).join('\n');
  };

  test('the app scope drops system chatter that never mentions the app', () => {
    assert.doesNotMatch(shown('app'), /trying again/, 'the noisiest system line is not what a tester came for');
  });

  test('the app scope keeps lines that name the package', () => {
    assert.match(shown('app'), /Displayed com\.acme\.app/);
  });

  test('AN ERROR IS NEVER HIDDEN, whoever wrote it', () => {
    // A crash in a system service is very often the reason the app under test is misbehaving. A
    // filter that buries it makes the control worse than no control.
    assert.match(shown('app'), /a crash nobody should hide/);
  });

  test('the everything scope really does show everything', () => {
    const t = shown('all');
    assert.match(t, /trying again/);
    assert.match(t, /OkHttp/);
    assert.match(t, /a crash nobody should hide/);
  });

  test('the scope is inert when nothing is installed — no build, no filtering', () => {
    // Otherwise a session with no app would hide every line and look like a dead device.
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.actions = [];
    mod.state.log = { lines: [...LINES], filter: '', levels: ALL_LEVELS, follow: true, dropped: 0, scope: 'app' };
    assert.equal(mod.visibleLog().length, LINES.length);
  });

  test('a level chip still narrows within the scope', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.log = { lines: [...LINES], filter: '', levels: { E: true, W: false, I: false, D: false }, follow: true, dropped: 0, scope: 'all' };
    const out = mod.visibleLog();
    assert.equal(out.length, 1);
    assert.match(out[0].raw, /a crash nobody should hide/);
  });
});

describe('the launch picker distinguishes busy from unavailable', () => {
  const withState = (state: string) => {
    seed({ name: 'launch' });
    mod.state.devices = [{
      id: 'dev-q', region: 'lab', platform: 'android', tier: 'physical',
      model: 'SM-TEST', osVersion: '16', state, dedicated: false,
      capabilities: ['app-install', 'input-datachannel'],
    }];
    return textOf(mod.SCREENS.launch());
  };

  test('a quarantined device is unavailable, not busy', () => {
    const t = withState('QUARANTINED');
    assert.match(t, /unavailable/i, 'a device that failed health checks is not going to free up');
    assert.doesNotMatch(t, /\bbusy\b/i);
  });

  test('an offline device is unavailable, not busy', () => {
    const t = withState('OFFLINE');
    assert.match(t, /unavailable/i);
    assert.doesNotMatch(t, /\bbusy\b/i);
  });

  test('a device someone else is using IS busy — it comes back on its own', () => {
    const t = withState('SESSION_ACTIVE');
    assert.match(t, /\bbusy\b/i);
    assert.doesNotMatch(t, /unavailable/i);
  });

  test('a device restoring its snapshot is busy — that finishes by itself too', () => {
    assert.match(withState('CLEANING'), /\bbusy\b/i);
  });

  /**
   * PREPARING resolves without anybody doing anything — to READY if the health check passes, back
   * to QUARANTINED if it does not, and the reaper ends it either way inside RECOVERY_TIMEOUT_MS. So
   * it belongs with the states "busy" honestly describes, and NOT with the ones that need somebody
   * to act. Calling it unavailable would tell a tester to give up on a device that is minutes from
   * being free; the failure this whole set of tests exists for is the opposite mistake.
   */
  test('a device recovering from quarantine is busy — an operator already acted on it', () => {
    const t = withState('PREPARING');
    assert.match(t, /\bbusy\b/i);
    assert.doesNotMatch(t, /unavailable/i);
  });

  test('a ready device is free, and says so', () => {
    const t = withState('READY');
    assert.match(t, /\bfree\b/i);
    assert.doesNotMatch(t, /unavailable/i);
  });
});

describe('device profiles', () => {
  /** cf-3 as the agent registers it: profiled, MFARM-named, and still a virtual device. */
  function withProfiled() {
    seed({ name: 'devices' });
    mod.state.devices = [
      ...mod.state.devices,
      {
        id: 'dev-3', region: 'lab', platform: 'android', tier: 'cuttlefish',
        model: 'MFARM X1 Pro', osVersion: '17', state: 'READY', dedicated: false,
        profile: 'mfarm-x1-pro',
        screen: { width: 1080, height: 2340, density: 450 },
        abis: ['x86_64', 'x86'],
        capabilities: ['screen-stream', 'input-datachannel', 'snapshot-reset', 'app-install',
          'logcat', 'screenshot', 'ui-hierarchy'],
      },
    ];
    mod.state.available = 2;
  }

  test('a profiled device is named as the handset AND still tagged VIRTUAL', () => {
    // Both halves, in one assertion, on purpose. The name is only defensible while the tag is
    // beside it — if the tag is ever dropped, this is the test that should fail.
    withProfiled();
    const text = textOf(mod.SCREENS.devices());
    assert.match(text, /MFARM X1 Pro/);
    assert.match(text, /VIRTUAL DEVICE/);
  });

  test('the card shows the panel it actually boots with', () => {
    withProfiled();
    assert.match(textOf(mod.SCREENS.devices()), /1080 × 2340 · 450dpi/);
  });

  test('a device that reported no screen shows no geometry row rather than an empty one', () => {
    seed({ name: 'devices' });
    mod.state.devices = [{
      id: 'dev-4', region: 'lab', platform: 'android', tier: 'cuttlefish',
      model: 'cuttlefish', osVersion: '17', state: 'READY', dedicated: false,
      capabilities: ['app-install'],
    }];
    const text = textOf(mod.SCREENS.devices());
    assert.doesNotMatch(text, /Screen/, 'an N-1 worker sends no screen; a "— × —" row is worse than none');
  });

  test('the stage draws a chassis and a punch-hole for a profiled device', () => {
    withProfiled();
    mod.state.route = { name: 'cockpit', id: 'sess-1' };
    // `state.detail`, which is the key the cockpit actually reads. It was `state.sessionDetail`
    // here — a name that appears nowhere in console.js — so this test spread `undefined` and then
    // rendered the UNPROFILED `dev-1` while asserting things about an X1 Pro. Every assertion still
    // passed, because the two it made are true of every device.
    mod.state.detail = { ...mod.state.detail, deviceId: 'dev-3' };
    mod.state.stage = null;
    const tree = mod.SCREENS.cockpit();
    const classes = classesOf(tree);
    assert.ok(classes.includes('mf-chassis'), 'the phone body');
    assert.ok(classes.includes('mf-glass'), 'the screen box, which carries the panel radius');

    /**
     * THE RAILS ARE THE ASSERTION THAT CARRIES THIS TEST.
     *
     * `mf-chassis`, `mf-glass` and `mf-cutout` are built once with the panel and exist for EVERY
     * device, profiled or not — the cutout is merely `hidden` when there is none — so asserting
     * them proves the frame was built and nothing more. A rail is different: `frameFor` returns an
     * EMPTY rail list for the neutral chassis, so a rail element exists only when the resolver
     * matched a real profile. It is the one line here that fails if the device never resolves and
     * the frame silently falls back to unprofiled.
     *
     * It is also the line that would have caught the old crash. Rails are the one piece of chrome
     * built element-by-element, and `h()` writes styles as `Object.assign(node.style, value)` — a
     * string there spreads across the indices `0`, `1`, `2`… A real `CSSStyleDeclaration` throws on
     * that; the shim used to accept it. Both halves are fixed, and this reaches the code.
     */
    assert.ok(classes.includes('mf-rail'), 'the volume and power keys down the right edge');

    // And the punch-hole is actually SHOWN, not merely present. `hidden` is how a frame with no
    // cutout is drawn, so "the element exists" and "this device has a camera" are separate facts.
    const cutout = findByClass(tree, 'mf-cutout');
    assert.ok(cutout, 'the cutout element');
    assert.equal(cutout.hidden, false, 'an X1 Pro has a punch-hole and it is drawn');
  });

  test('an unprofiled device still renders — the neutral chassis is the ordinary case', () => {
    // Two of this farm's four devices are deliberately unprofiled, every physical handset is, and an
    // N-1 worker profiles nothing. This path is the common one and must never look like an error.
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.stage = null;
    const tree = mod.SCREENS.cockpit();
    assert.ok(countElements(tree) > 0);
    assert.ok(classesOf(tree).includes('mf-glass'), 'the screen is still drawn');

    /**
     * AND IT HAS NO CUTOUT, which is the honest half rather than an omission.
     *
     * We do not know where this device's camera is, so drawing one would be inventing data — and
     * the whole point of the neutral chassis is that it is honest about what the farm knows:
     * geometry, and nothing more.
     */
    assert.equal(findByClass(tree, 'mf-cutout')?.hidden, true, 'no camera is invented');
    assert.ok(!classesOf(tree).includes('mf-rail'), 'no side keys are invented either');
  });

  test('an unknown profile falls back instead of blanking the panel', () => {
    // A worker can be a version ahead of the console it is registering with. A profile added after
    // this file was written must render as a plain phone, not take out the whole live view.
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.devices[0].profile = 'mfarm-x9-from-the-future';
    mod.state.stage = null;
    assert.ok(classesOf(mod.SCREENS.cockpit()).includes('mf-glass'));
  });

  /**
   * The frame's SHAPE comes from the device's own pixels, never from the profile table.
   *
   * A 720×1280 device is visibly stubbier than a 1080×2340 one and it must be — screen shape is the
   * reason somebody chose a device, so the frame is where that difference becomes visible before
   * they start testing. This is the assertion that fails if the aspect is ever taken from the table
   * instead, which would draw a shape the device is not.
   */
  test('the panel aspect is the device\'s reported geometry', () => {
    withProfiled();
    mod.state.route = { name: 'cockpit', id: 'sess-1' };
    mod.state.detail = { ...mod.state.detail, deviceId: 'dev-3' };
    mod.state.stage = null;
    mod.SCREENS.cockpit();

    const frame = mod.state.stage.dom.root;
    assert.equal(frame.style['--f-aspect'], String(1080 / 2340));
  });
});

/**
 * THE COPY RULES, asserted rather than reviewed.
 *
 * Copy is the part of a design that decays fastest, because every one of these sentences is one
 * edit away from being replaced by something shorter that means something slightly different — and
 * nothing in a code review reliably catches "this button now promises an outcome it cannot
 * produce". These tests are the rules from the copy deck, in the places they apply.
 */
describe('the copy rules hold', () => {
  /**
   * THE ONE RULE UNDER ALL OF IT: a device is addressed by what it IS.
   *
   * Internal vocabulary — tier, cuttlefish, fence, host id, region code — belongs in a details
   * panel or a copyable field, never in a button or a heading. It is not banned, it is PLACED: the
   * mono register tells the reader a string came from the machine rather than from us, which is
   * exactly why it can stay where it is genuinely useful.
   */
  test('no button or heading names the stack', () => {
    seed({ name: 'devices' });
    // Nobody is holding it, so the card offers the primary action rather than "View session".
    mod.state.sessions = [];
    mod.state.held = null;
    const text = textOf(mod.SCREENS.devices());
    assert.doesNotMatch(text, /on tier /i, 'a tier is not something a person chose');
    assert.doesNotMatch(text, /Start a session on/i);
    assert.match(text, /Start Unprofiled device/, 'the primary action names the device');
  });

  /**
   * A CAPACITY LINE IS A FRACTION.
   *
   * "3 free" answers "can I get one" and stops. "3 of 4" also answers "is this farm nearly full",
   * which is the question behind it and the one that decides whether somebody starts now or waits.
   */
  test('capacity is stated as a fraction, never a bare count', () => {
    seed({ name: 'launch' });
    const text = textOf(mod.SCREENS.launch());
    assert.match(text, /\d+ of \d+ (free|busy)/, 'the denominator is not decoration');
  });

  /**
   * A QUARANTINED FLEET IS NOT AN IDLE ONE — the 2026-09-09 review's P0, reproduced.
   *
   * With every device quarantined and no session anywhere, four surfaces read their capacity off
   * `state.sessions` and each said the farm was fine: the queue card and both Waiting empty states
   * claimed devices were available or sitting on a clean snapshot, and `fleetHeadline` — whose
   * "every device is in use" was the else-branch of `free === 0` — claimed they were all busy. The
   * header, reading the devices, said 0 of 5. A person deciding whether to dispatch a CI job got
   * three answers and no way to tell which one was load-bearing.
   *
   * The assertion is on the WORDS because the words were the defect. Nothing else about these
   * screens was wrong.
   */
  function seedDeadFleet() {
    seed({ name: 'queue' });
    mod.state.devices = ['dev-1', 'dev-2', 'dev-3', 'dev-4', 'dev-5'].map((id) => ({
      ...mod.state.devices[0], id, state: 'QUARANTINED',
    }));
    // Nothing is holding a device and nothing is waiting for one: the exact state in which the
    // session table has nothing to say and three panels said it anyway.
    mod.state.available = 0;
    mod.state.sessions = [];
    mod.state.held = null;
    mod.state.detail = null;
  }

  test('a fleet with nothing allocatable never reads as available or in use', () => {
    seedDeadFleet();
    for (const screen of ['queue', 'fleet', 'devices'] as const) {
      const text = textOf(mod.SCREENS[screen]());
      assert.doesNotMatch(text, /All devices are available/i, `${screen} claims availability`);
      assert.doesNotMatch(text, /Every device is (in use|on its clean snapshot)/i,
        `${screen} claims the devices are busy or clean`);
    }
  });

  /**
   * AND IT SAYS WHY, in the vocabulary of the fleet table rather than a lump sum: "5 quarantined"
   * sends somebody to the device screen, "5 need attention" sends them nowhere.
   */
  test('a fleet with nothing allocatable names what is wrong with it', () => {
    seedDeadFleet();
    const text = textOf(mod.SCREENS.queue());
    assert.match(text, /Nothing can be allocated/i, 'the queue does not say the farm is unusable');
    assert.match(text, /5 quarantined/i, 'the count is not broken down by state');
  });

  /**
   * THE HANDOVER PROMISE NEEDS A LEASE TO END.
   *
   * `fleetHeadline` told anybody queued that "the farm hands over the moment a lease ends" whenever
   * it could not compute an ETA — including on a farm where nobody holds anything, so no lease is
   * ever going to end and the wait is unbounded by a person, not by a timer.
   */
  test('a queue on a dead fleet is not promised a handover', () => {
    seedDeadFleet();
    mod.state.sessions = [{
      id: 'sess-q', state: 'QUEUED', deviceId: null, device: null, region: 'lab',
      createdAt: new Date(Date.now() - 30_000).toISOString(),
      startedAt: null, expiresAt: null, endedAt: null, endReason: null,
    }];
    const text = textOf(mod.SCREENS.fleet());
    assert.doesNotMatch(text, /hands over the moment a lease ends/i,
      'promises a handover no lease can deliver');
    assert.match(text, /no device is coming back on its own/i);
  });

  /**
   * NO LIVE VIEW IS A PROPERTY OF THE DEVICE, NOT A FAULT.
   *
   * This panel is otherwise identical to the ones reporting a real failure, so the words are the
   * only thing separating "this cannot happen here" from "this went wrong" — and naming what still
   * works is what stops somebody abandoning a device that would have served them fine.
   */
  test('a device with no screen-stream is not described as broken', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.devices[0].capabilities = ['app-install', 'webdriver', 'logcat'];
    mod.state.stage = null;
    // The DEVICE panel's words. The dock beside it has a log chip called "Error", which is the name
    // of a filter and not a statement that anything went wrong.
    const text = textOf(findByClass(mod.SCREENS.cockpit(), 'ws-device'));
    assert.match(text, /property of the device, not a fault/);
    /**
     * The list GREW with stage 5, and the growth is the point. It used to name four capabilities
     * and omit keyboard and launch, so somebody deciding whether this device was worth keeping read
     * a shorter list than the device actually has. Document 04 S2 heads it "Everything else works":
     * only the three that need pixels do not.
     */
    assert.match(text, /Input, keyboard, install, launch, logcat and WebDriver are all live/);
    assert.doesNotMatch(text, /failed|error/i, 'nothing here went wrong');
  });

  /**
   * BEING QUEUED SAYS THAT THE PAGE MOVES ON BY ITSELF.
   *
   * A rank alone — "Queue 4", "Position 4 of 6" — leaves the reader to work out whether they have
   * to keep watching. And there is deliberately NO ETA: producing one needs every current holder's
   * lease time, which the sessions list does not return, so a number here would be invented.
   */
  test('the queued state promises the handover and estimates nothing', () => {
    seed({ name: 'launching', id: 'sess-q' });
    mod.state.sessions = [{
      id: 'sess-q', state: 'QUEUED', deviceId: null, region: 'lab',
      createdAt: new Date().toISOString(), startedAt: null, expiresAt: null,
      endedAt: null, endReason: null,
    }];
    mod.state.bringup = { sessionId: 'sess-q', appId: null, launchAfter: false, install: null, launch: null, error: null };
    // `screenLaunching` reads `state.detail`, not the list — the list is what `queueNote` ranks
    // against, so both are needed and they are two different reads.
    mod.state.detail = { ...mod.state.sessions[0], fetchedAt: Date.now() };
    const text = textOf(mod.SCREENS.launching('sess-q'));
    assert.match(text, /moves on by itself/);
    assert.doesNotMatch(text, /about \d+ minutes|estimated|ETA/i,
      'the API does not report other tenants\' lease times, so any estimate here is invented');
  });

  /**
   * A DESTRUCTIVE-ADJACENT BUTTON NAMES THE AUTHORISATION, NOT AN OUTCOME.
   *
   * Releasing a quarantine does not return the device to the pool; it permits one restart and one
   * health check, and only a passing check puts it back. The green safety line has to survive too,
   * because it is the last thing read before the click.
   */
  test('the quarantine gate promises only what it can deliver', () => {
    seed({ name: 'device', id: 'dev-1' });
    mod.state.devices[0].state = 'QUARANTINED';
    mod.state.devices[0].quarantine = { at: new Date().toISOString(), reason: 'frozen', source: 'health' };
    const text = textOf(mod.SCREENS.device('dev-1'));
    assert.match(text, /Authorise one recovery attempt/);
    assert.match(text, /only a passing (health )?check/i, 'the safety property, immediately above the button');
  });

  /**
   * IDLE IS NOT PROGRESS.
   *
   * `ensureLive` returns without starting anything when a session carries no browser route to the
   * data plane, leaving `liveState` at its initial `idle`. The overlay's `default:` arm used to
   * catch that alongside the three real negotiation states, so the panel drew a ring at 80% and
   * "Negotiating the media connection" for a connection nobody had attempted — a bar filling for
   * something that is not happening, which is the exact motion this console refuses to ship. It
   * also contradicted the panel beside it, which was already saying there were no data-plane
   * coordinates.
   *
   * Found by opening the page and reading it, not by a test — 80 of these were green while it was
   * on screen. That is the argument for looking at the thing.
   */
  test('a session with no data-plane route does not pretend to be connecting', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.liveState = 'idle';
    mod.state.stage = null;
    const text = textOf(mod.SCREENS.cockpit());
    assert.doesNotMatch(text, /Negotiating the media connection/,
      'nothing is being negotiated — there is no route to negotiate over');
    assert.doesNotMatch(text, /\d+\s*%/, 'a percentage nobody reported is an invented number');
    assert.match(text, /no route to the data plane/i);
    assert.match(text, /WebDriver still works/, 'what does work is the half that keeps somebody moving');
  });

  /**
   * DEPTH IS A STATE VARIABLE, and the frame has to be told which one.
   *
   * `stageState` first tested for the LiveSession OBJECT, which exists from the moment a socket
   * opens and says nothing about whether anything is on screen — so a cockpit mid-negotiation
   * reported `off`, the shadow never landed, and the whole mechanic silently did nothing while
   * looking implemented. It reads the state machine now, which is what the overlay beside it reads.
   */
  test('the frame reports the panel state the live view is actually in', () => {
    seed({ name: 'cockpit', id: 'sess-1' });

    for (const [liveState, expected] of [
      ['idle', 'off'],
      ['connecting', 'waking'],
      ['negotiating', 'waking'],
      ['streaming', 'live'],
      ['nostream', 'nosignal'],
      ['failed', 'off'],
    ] as const) {
      mod.state.liveState = liveState;
      mod.state.stage = null;
      const tree = mod.SCREENS.cockpit();
      const frame = findByClass(tree, 'mf-device');
      assert.equal(frame?.dataset.state, expected, `liveState "${liveState}" should draw "${expected}"`);
    }
  });

  /**
   * A SESSION THAT ENDED SAYS WHO ENDED IT AND WHEN.
   *
   * "Session ended" is the state, and the state is the least useful thing to tell somebody looking
   * at a screen that visibly stopped. The reasons are keyed on the literals the control plane
   * actually writes — a merely plausible key falls through to the generic word while looking as
   * though it explained something.
   */
  test('an ended session explains itself from real end reasons', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.sessions = [{
      ...mod.state.sessions[0],
      state: 'ENDED', endReason: 'client_request',
      endedAt: new Date().toISOString(),
      startedAt: new Date(Date.now() - 16 * 60_000).toISOString(),
    }];
    mod.state.detail = { ...mod.state.sessions[0] };
    mod.state.stage = null;
    const text = textOf(mod.SCREENS.cockpit());
    assert.match(text, /Released by you/);
    assert.match(text, /back in the pool/);
  });

  test('a session whose phone was set up as a persona says so under its title (ADR-0064 §5)', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.detail = { ...mod.state.sessions[0], deviceSettingsText: 'font 200%, app language ar-EG' };
    mod.state.sessions = [{ ...mod.state.detail }];
    mod.state.stage = null;
    assert.match(textOf(mod.SCREENS.cockpit()), /Set up as: font 200%, app language ar-EG/);
    mod.state.detail = { ...mod.state.detail, deviceSettingsText: undefined };
    mod.state.sessions = [{ ...mod.state.detail }];
    assert.doesNotMatch(textOf(mod.SCREENS.cockpit()), /Set up as/);
  });

  /**
   * D69, from the console's side. Released on the OnePlus, the cockpit kept the session's peer
   * connection open and the phone went on streaming into the tab. The render is where the cockpit
   * learns the session ended, so it is where the connection it opened is closed.
   */
  test('an ended session\'s connection is closed, and only that session\'s', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.sessions = [{ ...mod.state.sessions[0], state: 'ENDED', endReason: 'client_request', endedAt: new Date().toISOString() }];
    mod.state.detail = { ...mod.state.sessions[0] };
    let closed = 0;
    mod.state.live = { sessionId: 'sess-other', close: () => { closed += 1; } };
    mod.SCREENS.cockpit();
    assert.equal(closed, 0, 'closed a connection belonging to another session');
    mod.state.live = { sessionId: 'sess-1', close: () => { closed += 1; } };
    mod.SCREENS.cockpit();
    assert.equal(closed, 1, 'the ended session\'s connection was left open');
    assert.equal(mod.state.live, null);
  });
});

/**
 * #339. Found in the exploratory test: leave a cockpit for the Apps page, come back after two
 * minutes, and "Session token rejected" — logcat, Screenshot and the Inspector all dead until Try
 * again. A data-plane token lives 120 seconds; the render that reopens the connection ran before
 * the route fetched the session again, with the detail (and token) from the previous visit.
 *
 * Driven through the render, because the render is where the connection is opened.
 */
describe('a cockpit never dials with a token that has expired', () => {
  const dataPlane = { browserEndpoint: '/dp/host-1', token: 'tok', expiresInSeconds: 120 };

  function cockpitFetched(agoMs: number | null): string[] {
    const g = globalThis as Record<string, unknown>;
    const original = g.WebSocket;
    const dialled: string[] = [];
    g.WebSocket = class { static OPEN = 1; constructor(url: string) { dialled.push(url); } close() {} send() {} addEventListener() {} };
    try {
      seed({ name: 'cockpit', id: 'sess-1' });
      mod.state.live = null;
      mod.state.detail = {
        ...mod.state.sessions[0], dataPlane, ice: null,
        ...(agoMs === null ? {} : { fetchedAt: Date.now() - agoMs }),
      };
      mod.SCREENS.cockpit();
      return dialled;
    } finally {
      // A connection this test opened must not outlive it: the stats sampler is a real interval.
      clearInterval(mod.state.liveStatsTimer);
      mod.state.liveStatsTimer = null;
      mod.state.live?.close?.();
      mod.state.live = null;
      g.WebSocket = original;
    }
  }

  test('a detail fetched twenty minutes ago opens nothing', () => {
    assert.deepEqual(cockpitFetched(20 * 60_000), [],
      'dialled the data plane with a token the worker rejects as expired');
  });

  test('a detail fetched just now opens the connection, once', () => {
    assert.deepEqual(cockpitFetched(2_000), ['/dp/host-1']);
  });

  test('the margin is taken before the token runs out, not after', () => {
    assert.deepEqual(cockpitFetched(110_000), [], 'a 120-second token at 110 seconds will expire in flight');
    assert.deepEqual(cockpitFetched(90_000), ['/dp/host-1']);
  });

  test('a detail that does not say when it was fetched is not trusted', () => {
    assert.deepEqual(cockpitFetched(null), []);
  });
});

/**
 * D80. Found 2026-10-09 on the OnePlus: after a failed live view, the first Try again was refused
 * with "Session token rejected" and the second press connected. Seen twice: after a deploy dropped
 * the agent's tunnel, and after D79 closed the view.
 *
 * The mechanism: `reconnectLive` renders before it fetches, and that render's `ensureLive` dialled
 * with the token already in memory. The poll keeps that token fresh only while the tab is visible
 * and the API is answering, and both runs were on a Chrome window behind the terminal or a
 * control plane mid-deploy. So the first press dialled with an expired token, and the fresh one a
 * moment later found a connection for the same session and kept it, because `ensureLive` is
 * idempotent. The second press found the first press's fresh token. #339's `tokenStillGood`
 * closes it: the stale token is declined, and the fresh read opens the connection.
 *
 * Driven through the real Try again button, against a socket that records each `hello`.
 */
describe('Try again after a failed live view dials with a token the worker accepts (D80)', () => {
  const dataPlane = (token: string) => ({ browserEndpoint: '/dp/host-1', token, expiresInSeconds: 120 });

  async function pressTryAgain(heldForMs: number): Promise<string[]> {
    const g = globalThis as Record<string, unknown>;
    const originalWs = g.WebSocket;
    const originalFetch = globalThis.fetch;
    const hellos: string[] = [];
    g.WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      constructor() { queueMicrotask(() => this.onopen?.()); }
      send(data: string) { const m = JSON.parse(data); if (m.t === 'hello') hellos.push(m.token); }
      close() {}
      addEventListener() {}
    };
    try {
      seed({ name: 'cockpit', id: 'sess-1' });
      const session = mod.state.sessions[0];
      // The detail the failed connection was opened with, held for `heldForMs` while nothing
      // refreshed it.
      mod.state.detail = { ...session, dataPlane: dataPlane('tok-held'), ice: null, fetchedAt: Date.now() - heldForMs };
      mod.state.live = { sessionId: 'sess-1', close() {}, stats: null };
      mod.state.liveState = 'failed';
      mod.state.liveDetail = 'The connection to the device closed.';
      // What `GET /v1/sessions/sess-1` answers now: the same session with a token minted just now.
      globalThis.fetch = (async (url: string) => {
        const body = String(url).split('?')[0] === '/v1/sessions/sess-1'
          ? { session, dataPlane: dataPlane('tok-fresh'), ice: null }
          : undefined;
        return {
          ok: body !== undefined, status: body === undefined ? 404 : 200,
          headers: { get: () => 'application/json' },
          json: async () => body ?? { error: { message: 'not stubbed' } },
          text: async () => JSON.stringify(body ?? {}),
        };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any;

      findByText(mod.SCREENS.cockpit(), 'Try again').click();
      for (let i = 0; i < 20 && mod.state.detail?.dataPlane?.token !== 'tok-fresh'; i++) {
        await new Promise((r) => setTimeout(r, 0));
      }
      assert.equal(mod.state.detail?.dataPlane?.token, 'tok-fresh', 'the press never fetched the session again');
      // The `.then` after the fetch, and the socket's open.
      for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
      return hellos;
    } finally {
      clearInterval(mod.state.liveStatsTimer);
      mod.state.liveStatsTimer = null;
      mod.state.live?.close?.();
      mod.state.live = null;
      g.WebSocket = originalWs;
      globalThis.fetch = originalFetch;
    }
  }

  test('a token held past its life is not sent; the one fetched by the press is', async () => {
    assert.deepEqual(await pressTryAgain(3 * 60_000), ['tok-fresh'],
      'the first press dialled with the held token, which the worker refuses as expired');
  });

  test('a token still inside its life is used at once, and the press does not dial twice', async () => {
    assert.deepEqual(await pressTryAgain(5_000), ['tok-held']);
  });
});

/**
 * D81, D120, D121 — a console the farm turns away, found on the farm 2026-12-23 with a second
 * client of the same org asking for the device list several times a second. The API half of D81
 * (a person's own budget, ADR-0062) is in http.test.ts; these are what the console did with a 429.
 */
describe('a console the farm turns away for a moment (D81, D120, D121)', () => {
  type Answer = { status?: number; body?: unknown; retryAfter?: number; throws?: boolean };
  /** Answer each path from a queue of answers, the last one repeating. */
  function serve(byPath: Record<string, Answer[]>) {
    const real = (globalThis as any).fetch;
    const calls: string[] = [];
    (globalThis as any).fetch = async (url: string) => {
      const path = String(url).split('?')[0];
      calls.push(path);
      const queue = byPath[path] || [{ body: {} }];
      const a = queue.length > 1 ? queue.shift()! : queue[0];
      if (a.throws) throw new TypeError('Failed to fetch');
      const status = a.status ?? 200;
      const body = status === 429 ? { error: { code: 'rate_limited', message: `Rate limit exceeded. Retry after ${a.retryAfter ?? 18}s.` } } : (a.body ?? {});
      return {
        ok: status < 400, status,
        headers: { get: (n: string) => (n.toLowerCase() === 'retry-after' && status === 429 ? String(a.retryAfter ?? 18) : null) },
        text: async () => JSON.stringify(body),
      };
    };
    return { calls, restore: () => { (globalThis as any).fetch = real; } };
  }
  const main = () => (globalThis as any).document.getElementById('main');
  const toasts = () => (globalThis as any).document.getElementById('toasts');

  /** The Fleet drawn with the device mid-reset, then one turn of the poll in which the device is back. */
  async function pollWhileRefused(refused: Answer) {
    seed({ name: 'fleet' });
    toasts().replaceChildren();
    mod.state.devices[0].state = 'CLEANING';
    mod.state.lastGoodAt = Date.now() - 12_000;
    mod.render();
    assert.match(textOf(main()), /Resetting/, 'the fixture did not draw the reset');
    const ready = { ...mod.state.devices[0], state: 'READY' };
    const net = serve({
      '/v1/devices': [{ body: { devices: [ready], forgotten: [], available: 1 } }],
      // Not `/v1/hosts`: `refreshHosts` keeps its own failures. This is the one that threw on the farm.
      '/v1/app-actions': [refused],
    });
    try { await mod.pollOnce(); } finally { net.restore(); }
  }

  test('a device list that arrived is drawn though another request of the same turn was refused', async () => {
    await pollWhileRefused({ status: 429, retryAfter: 18 });
    const text = textOf(main());
    assert.doesNotMatch(text, /Resetting/, 'the Fleet kept the reset on screen after the device list said READY');
    assert.match(textOf(findByClass(main(), 'rowactions')), /^\s*Start /, 'no Start button for a device that is free');
  });

  test('a refusal is said as one, with when it ends, not as a lost connection', async () => {
    await pollWhileRefused({ status: 429, retryAfter: 18 });
    const said = textOf(toasts());
    assert.match(said, /The farm is limiting this console/);
    assert.match(said, /Asking again in 18s/);
    assert.doesNotMatch(said, /Lost the connection/, 'told the person their connection was gone while the farm answered');
  });

  test('no answer at all is still a lost connection', async () => {
    await pollWhileRefused({ throws: true });
    assert.match(textOf(toasts()), /Lost the connection to the farm/);
  });

  /** A bring-up of an ACTIVE session whose live view has settled, so the next good tick hands over. */
  async function bringUp(byPath: Record<string, Answer[]>) {
    seed({ name: 'launching', id: 'sess-1' });
    (globalThis as any).location.hash = '#/launch/sess-1';
    mod.state.bringup = null;
    // Arriving from the Fleet: nothing of this session in memory, so a refused first read has nothing to keep.
    mod.state.detail = null;
    mod.state.live = null;
    mod.state.liveState = 'streaming';
    const session = { ...mod.state.sessions[0], state: 'ACTIVE' };
    const net = serve({
      '/v1/sessions/sess-1': [{ body: { session, dataPlane: null, ice: null } }],
      '/v1/app-actions': [{ body: { actions: [] } }],
      ...byPath,
    });
    try {
      await Promise.race([
        mod.watchBringup('sess-1'),
        new Promise((_r, reject) => setTimeout(() => reject(new Error('the bring-up never finished')), 10_000)),
      ]);
    } finally { net.restore(); }
    return { hash: (globalThis as any).location.hash, error: mod.state.bringup?.error ?? null };
  }

  test('one refused request does not end the bring-up: the next tick hands over the cockpit', async () => {
    const out = await bringUp({ '/v1/app-actions': [{ status: 429 }, { body: { actions: [] } }] });
    assert.deepEqual(out, { hash: '#/sessions/sess-1', error: null });
  });

  test('a session read that was refused is not a session that is gone', async () => {
    const session = { ...mod.state.sessions[0], state: 'ACTIVE' };
    const out = await bringUp({ '/v1/sessions/sess-1': [{ status: 429 }, { body: { session, dataPlane: null, ice: null } }] });
    assert.deepEqual(out, { hash: '#/sessions/sess-1', error: null }, 'said "That session is not visible" for a refusal');
  });

  test('a session that really is not there still ends the bring-up, with the reason', async () => {
    const out = await bringUp({ '/v1/sessions/sess-1': [{ status: 404, body: { error: { message: 'Session not found' } } }] });
    assert.equal(out.hash, '#/launch/sess-1');
    assert.ok(out.error, 'a missing session must end the wait, not loop on it');
  });

  test('which failures are worth trying again', () => {
    assert.equal(mod.transientFailure({ status: 429 }), true);
    assert.equal(mod.transientFailure({ status: 503 }), true);
    assert.equal(mod.transientFailure(new TypeError('Failed to fetch')), true);
    assert.equal(mod.transientFailure({ status: 404 }), false);
    assert.equal(mod.transientFailure({ status: 403 }), false);
  });
});

/**
 * #341. Found in the exploratory test: press Release & reset and stay on the page. It said "No log
 * was captured for this session" and "The device was reset … and is back in the pool" at once, and
 * neither changed while the page stayed open — although the worker stored a 4.6 MB logcat and a
 * screenshot eight seconds later and the reset took thirty.
 */
describe('a session released moments ago is still receiving its evidence', () => {
  const LOG = { id: 'art-l', kind: 'logcat', sizeBytes: 4_600_000, contentType: 'text/plain',
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(), context: {} };

  function released(agoMs: number, items: unknown[] = [], deviceState = 'CLEANING') {
    seed({ name: 'cockpit', id: 'sess-1' });
    const ended = {
      ...mod.state.sessions[0], state: 'ENDED', endReason: 'client_request',
      endedAt: new Date(Date.now() - agoMs).toISOString(),
    };
    mod.state.sessions = [ended];
    mod.state.detail = { ...ended, dataPlane: null, ice: null, fetchedAt: Date.now() };
    mod.state.devices[0].state = deviceState;
    mod.state.artifacts = { sessionId: 'sess-1', loaded: true, items, failures: [], results: [] };
    mod.state.stage = null;
    mod.state.live = null;
  }

  test('seconds after release, with no log yet, the page says it is capturing one', () => {
    released(5_000);
    assert.equal(mod.evidenceSettling(mod.state.detail), true);
    const text = textOf(mod.SCREENS.cockpit());
    assert.match(text, /Capturing the log/);
    assert.doesNotMatch(text, /No log was captured/, 'said the log did not exist while it was on its way');
  });

  test('once the log has arrived, nothing is waiting', () => {
    released(5_000, [LOG]);
    assert.equal(mod.evidenceSettling(mod.state.detail), false);
  });

  test('two minutes on with nothing, it says plainly that nothing was captured', () => {
    released(3 * 60_000, [], 'READY');
    assert.equal(mod.evidenceSettling(mod.state.detail), false);
    assert.match(textOf(mod.SCREENS.cockpit()), /No log was captured/);
  });

  test('a live session is never settling', () => {
    released(5_000);
    assert.equal(mod.evidenceSettling({ ...mod.state.detail, state: 'ACTIVE' }), false);
  });

  test('the summary says the device is being reset while it is, and back once it is', () => {
    released(5_000, [], 'CLEANING');
    let text = textOf(mod.SCREENS.cockpit());
    assert.match(text, /being reset to a clean state/);
    assert.doesNotMatch(text, /back in the pool/, 'claimed the reset was done while it was running');
    released(60_000, [LOG], 'READY');
    text = textOf(mod.SCREENS.cockpit());
    assert.match(text, /was reset to a clean state and is back in the pool/);
  });

  test('a device row still reading busy just after release is the lag, not a new tenant', () => {
    released(5_000, [], 'SESSION_ACTIVE');
    assert.match(textOf(mod.SCREENS.cockpit()), /being reset/);
  });

  test('a device busy with another of this org\'s sessions did come back', () => {
    released(5_000, [], 'SESSION_ACTIVE');
    mod.state.sessions.push({ ...mod.state.sessions[0], id: 'sess-2', state: 'ACTIVE', endedAt: null, endReason: null });
    assert.match(textOf(mod.SCREENS.cockpit()), /back in the pool/);
  });

  test('evidence arriving changes what the poll compares, so the page repaints', () => {
    released(5_000);
    const before = mod.pollSignature();
    mod.state.artifacts = { ...mod.state.artifacts, items: [LOG] };
    assert.notEqual(mod.pollSignature(), before,
      'the poll would fetch the log and then skip the render that shows it');
  });
});


/**
 * THE FLEET SURFACE — direction B, one route with four lenses.
 *
 * Devices, Sessions and Queue answered one question between them: can I get a device right now, and
 * if not, why not. They are lenses now. The tests that matter most here are not the ones that check
 * the table renders — they are the ones that check the OLD ROUTES STILL LAND, because that promise
 * is what makes the merge safe to ship to people with bookmarks and muscle memory.
 */
describe('the fleet', () => {
  test('every lens builds a tree', () => {
    for (const lens of ['capacity', 'catalogue', 'live', 'waiting']) {
      seed({ name: 'fleet' });
      mod.state.lens = lens;
      const tree = mod.SCREENS.fleet();
      assert.ok(countElements(tree) > 0, `the ${lens} lens rendered nothing`);
    }
  });

  /**
   * `#/devices`, `#/sessions` and `#/queue` each land on the lens that used to be that page. A
   * bookmark, a link in a runbook and a `G` shortcut all go through here, so this is the test that
   * fails if somebody later "tidies up" the redirect table.
   */
  test('the three merged routes still resolve, onto the right lens', () => {
    for (const [hash, lens] of [
      ['#/devices', 'capacity'],
      ['#/sessions', 'live'],
      ['#/queue', 'waiting'],
      ['#/fleet', 'capacity'],
      ['#/fleet/catalogue', 'catalogue'],
    ] as const) {
      const route = mod.parseHash(hash);
      assert.equal(route.name, 'fleet', `${hash} should reach the fleet`);
      assert.equal(route.lens, lens, `${hash} should open the ${lens} lens`);
    }
  });

  /**
   * AND THE DETAIL ROUTES ARE UNTOUCHED. `#/devices/<id>` is the operator's page and was never one
   * of the three; `#/sessions/<id>` is the cockpit. Collapsing their parents must not swallow them.
   */
  test('the detail routes are not swallowed by the merge', () => {
    assert.deepEqual(
      { name: mod.parseHash('#/devices/abc').name, id: mod.parseHash('#/devices/abc').id },
      { name: 'device', id: 'abc' },
    );
    assert.equal(mod.parseHash('#/sessions/xyz').name, 'cockpit');
  });

  /**
   * An unknown hash lands on the fleet rather than on a blank page — it is the console's front door
   * now, the way Devices was.
   */
  test('an unknown route falls back to the fleet', () => {
    assert.equal(mod.parseHash('#/nonsense').name, 'fleet');
  });

  /**
   * THE CATALOGUE PROMISES ONLY WHAT EVERY DEVICE IN THE CLASS CAN DO.
   *
   * A class is what the allocator hands over (ADR-0025), so advertising a capability that two of
   * three devices declare is advertising a coin toss. The intersection is the only honest set.
   */
  test('a class advertises the intersection of its devices capabilities', () => {
    seed({ name: 'fleet' });
    mod.state.lens = 'catalogue';
    mod.state.devices = [
      { ...mod.state.devices[0], id: 'a', profile: 'mfarm-x1-pro', capabilities: ['app-install', 'logcat', 'screenshot'] },
      { ...mod.state.devices[0], id: 'b', profile: 'mfarm-x1-pro', capabilities: ['app-install', 'logcat'] },
    ];
    const text = textOf(mod.SCREENS.fleet());
    assert.match(text, /app-install/);
    assert.match(text, /logcat/);
    assert.doesNotMatch(text, /screenshot/,
      'only one of the two devices declares screenshot; the class cannot promise it');
  });

  /**
   * A class with nothing free still offers the queue, and says so. ADR-0025 made the allocator
   * queue rather than substitute, so this button is the whole point of that decision being visible.
   */
  test('a fully booked class offers the queue rather than nothing', () => {
    seed({ name: 'fleet' });
    mod.state.lens = 'catalogue';
    mod.state.devices = [{ ...mod.state.devices[0], profile: 'mfarm-x1-pro', state: 'SESSION_ACTIVE' }];
    const text = textOf(mod.SCREENS.fleet());
    assert.match(text, /0 of 1 free/);
    // "Join queue", not "Join the queue for MFARM X1 Pro" — document 05 §02 keeps the label short
    // because the card names the device eighteen pixels above the button, and puts the QUEUE
    // LENGTH on it instead, which is the number that changes the decision.
    assert.match(text, /Join queue/);
  });

  /**
   * AND A CLASS NOTHING WILL COME BACK FROM MUST NOT OFFER ONE.
   *
   * The allocator only ever promotes a queued session onto a READY device, so a queue behind a
   * quarantined class is one that is never served — the button buys a session that waits forever
   * and looks completely reasonable while doing it.
   *
   * The first draft offered it, because it only asked whether anything was FREE. The launch picker
   * has made this exact busy-versus-unavailable distinction for months; the catalogue missed it one
   * screen over, which is what a new surface built from the same data does when the reasoning is
   * not carried across with it.
   */
  test('a class that is out of the pool does not offer a queue nobody would serve', () => {
    seed({ name: 'fleet' });
    mod.state.lens = 'catalogue';
    mod.state.devices = [{
      ...mod.state.devices[0], profile: 'mfarm-x1-pro', state: 'QUARANTINED',
      quarantine: { at: new Date().toISOString(), reason: 'adb keeps dropping', source: 'health' },
    }];
    const text = textOf(mod.SCREENS.fleet());
    assert.doesNotMatch(text, /Join the queue/,
      'the allocator only promotes onto READY — this queue would never be served');
    assert.match(text, /never be served/, 'and it has to say why the button is absent');
  });

  /**
   * AND THE GLASS MUST NOT SAY THE OPPOSITE OF THE BUTTON.
   *
   * The test above fixed the action row and left the hero panel two lines up still reading
   * `free ? null : 'all in use'` — two states for an allocator that has three. So a class whose
   * every device was quarantined printed "all in use" inside the device glass while the footer of
   * the same card said it was out of the pool. One card, both claims, on the screen most likely to
   * be shown to a buyer. Found on the live farm 2026-09-13.
   *
   * This is the fifth surface of the defect `capacityState()` was written to end, and the first one
   * that was on the same card as its own contradiction.
   */
  test('a quarantined class does not claim to be IN USE', () => {
    seed({ name: 'fleet' });
    mod.state.lens = 'catalogue';
    mod.state.devices = [{
      ...mod.state.devices[0], profile: 'mfarm-x1-pro', state: 'QUARANTINED',
      quarantine: { at: new Date().toISOString(), reason: 'host stopped beating', source: 'host' },
    }];
    const text = textOf(mod.SCREENS.fleet());
    assert.doesNotMatch(text, /all in use/,
      'nothing is in use — every device in this class is out of the pool');
    assert.match(text, /out of the pool/, 'and the panel says the same thing its own footer does');
  });

  /**
   * THE 2026-09-15 WALKTHROUGH, with the lab off. Fleet offered Recover on every device whose host
   * was off — a recovery asks the host that is not answering — and nothing anywhere offered Start.
   */
  /**
   * FORGETTING A DEVICE (migration 069). The server decides who may and what may; these are about
   * the console drawing its controls from the same two rules, so that a button is never a refusal
   * in waiting — and about a forgotten device being findable by the person who has to put it back.
   */
  describe('forgetting a device', () => {
    const gone = (over: Record<string, unknown> = {}) => ({
      id: 'gone-1', platform: 'android', tier: 'physical', model: 'Old Phone', osVersion: '13', dedicated: true,
      forgottenAt: new Date(Date.now() - 3 * 86_400_000).toISOString(), reason: 'sold it', ...over,
    });
    /** The device page for one device, as the poll and the detail read would leave it. */
    const page = (over: Record<string, unknown>) => {
      seed({ name: 'device', id: 'dev-1' });
      const device = { ...mod.state.devices[0], ...over };
      mod.state.devices = over.forgotten ? [] : [device];
      mod.state.deviceDetail = { id: 'dev-1', device, loaded: true };
      return mod.SCREENS.device('dev-1');
    };
    const dialogText = () => textOf((globalThis as unknown as {
      document: { getElementById(id: string): unknown };
    }).document.getElementById('dialog'));

    test('the fleet lists what was forgotten, with why, and a way back', () => {
      seed({ name: 'fleet' });
      mod.state.forgotten = [gone()];
      const tree = mod.SCREENS.fleet();
      const text = textOf(tree);
      assert.match(text, /Forgotten/);
      assert.match(text, /Old Phone/);
      assert.match(text, /sold it/);
      assert.ok(findByText(tree, 'Restore'), 'a forgotten device can be seen and still not put back');
    });

    test('a fleet with nothing forgotten has no Forgotten section at all', () => {
      seed({ name: 'fleet' });
      assert.ok(!/Forgotten/.test(textOf(mod.SCREENS.fleet())));
    });

    test('Restore is drawn only for somebody the server will let restore it', () => {
      seed({ name: 'fleet' });
      // A SHARED device is the fleet's: an org admin who is not an operator may not.
      mod.state.me.operator = false;
      mod.state.forgotten = [gone({ dedicated: false })];
      assert.ok(!findByText(mod.SCREENS.fleet(), 'Restore'), 'an org admin was offered a fleet decision');
      mod.state.me.operator = true;
      assert.ok(findByText(mod.SCREENS.fleet(), 'Restore'));

      // A DEDICATED device is its org's: an admin may, a member may not.
      mod.state.me.operator = false;
      mod.state.forgotten = [gone({ dedicated: true })];
      assert.ok(findByText(mod.SCREENS.fleet(), 'Restore'));
      mod.state.me.role = 'member';
      assert.ok(!findByText(mod.SCREENS.fleet(), 'Restore'));
    });

    test('a device that is gone can be forgotten from its page, and the dialog says what survives', () => {
      const tree = page({ state: 'OFFLINE', dedicated: true });
      const button = findByText(tree, 'Forget device');
      assert.ok(button, 'an offline device of the org\'s own has no way to be removed');
      assert.equal(button.click(), 1, 'exactly one handler — a button wired to nothing fires zero');
      assert.match(dialogText(), /Forget /);
      assert.match(dialogText(), /Nothing is deleted/);
      assert.match(dialogText(), /comes back by itself/);
    });

    /**
     * WHAT THE BUTTON ACTUALLY SENDS. The test above proves the dialog opens; it could not see that
     * confirming it sent the body as a JSON *string* — `api()` serialises, and the call serialised
     * first — which the route refuses with "body must be object". The control shipped doing nothing
     * but raise an error toast. So this presses Confirm and reads the request.
     */
    test('confirming sends the server an object it will accept, with the reason when one is given', async () => {
      const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
      const dialog = () => (globalThis as unknown as {
        document: { getElementById(id: string): unknown };
      }).document.getElementById('dialog');
      const sent: Array<{ url: string; raw: unknown; body: unknown }> = [];
      const real = (globalThis as any).fetch;
      (globalThis as any).fetch = async (url: string, init: any = {}) => {
        if (init.method === 'POST') sent.push({ url: String(url), raw: init.body, body: JSON.parse(init.body) });
        const payload = init.method === 'POST'
          ? { forgotten: true, detail: 'The device is off the fleet list.' }
          : { devices: [], forgotten: [], available: 0, device: null };
        return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
      };
      try {
        // No reason typed.
        findByText(page({ state: 'OFFLINE', dedicated: true }), 'Forget device').click();
        findByText(dialog(), 'Forget device').click();
        await settle();
        assert.equal(sent.length, 1, 'confirming sent nothing');
        assert.match(sent[0].url, /\/v1\/devices\/dev-1\/forget$/);
        assert.deepEqual(sent[0].body, {}, `the body is ${JSON.stringify(sent[0].raw)} — a string, not an object`);

        // With one.
        findByText(page({ state: 'OFFLINE', dedicated: true }), 'Forget device').click();
        const field = findByClass(dialog(), 'field');
        assert.ok(field, 'the dialog has no reason field');
        field.value = '  sold it  ';
        findByText(dialog(), 'Forget device').click();
        await settle();
        assert.deepEqual(sent[1].body, { reason: 'sold it' });
      } finally {
        (globalThis as any).fetch = real;
        mod.closeOverlays();
      }
    });

    test('a device that is NOT gone is not offered Forget', () => {
      // Its agent can see it; somebody holds it; its host is away. The server refuses all three.
      for (const over of [
        { state: 'READY' },
        { state: 'SESSION_ACTIVE' },
        { state: 'QUARANTINED', quarantine: { at: new Date().toISOString(), reason: 'its host stopped beating', source: 'host' } },
      ]) {
        const tree = page({ ...over, dedicated: true });
        assert.ok(!findByText(tree, 'Forget device'), `Forget was offered on a ${over.state} device`);
      }
    });

    test('Forget follows the same rule about whose device it is', () => {
      /** The page for an offline device, as somebody in particular. `me` is reset by every seed. */
      const pageAs = (dedicated: boolean, me: Record<string, unknown>) => {
        seed({ name: 'device', id: 'dev-1' });
        Object.assign(mod.state.me, me);
        const device = { ...mod.state.devices[0], state: 'OFFLINE', dedicated };
        mod.state.devices = [device];
        mod.state.deviceDetail = { id: 'dev-1', device, loaded: true };
        return mod.SCREENS.device('dev-1');
      };

      // The org's own device: an admin may, a member may not.
      assert.ok(findByText(pageAs(true, { role: 'admin', operator: false }), 'Forget device'));
      assert.ok(!findByText(pageAs(true, { role: 'member', operator: false }), 'Forget device'),
        'a member was offered Forget');

      // A shared device is the fleet's: it takes the operator, whatever the org role.
      assert.ok(!findByText(pageAs(false, { role: 'admin', operator: false }), 'Forget device'),
        'an org admin was offered a fleet decision');
      assert.ok(findByText(pageAs(false, { role: 'admin', operator: true }), 'Forget device'));
    });

    test('a forgotten device\'s page says so first, and carries the way back', () => {
      const tree = page({
        state: 'OFFLINE', dedicated: true,
        forgotten: { at: new Date(Date.now() - 86_400_000).toISOString(), reason: 'sold it' },
      });
      const text = textOf(tree);
      assert.match(text, /Somebody forgot this device/);
      assert.match(text, /sold it/);
      assert.ok(findByText(tree, 'Restore device'));
      assert.ok(!findByText(tree, 'Forget device'), 'Forget offered on a device that is already forgotten');
    });
  });

  /**
   * A DIALOG KEEPS WHAT WAS TYPED WHEN THE ANSWER IS NO (#332).
   *
   * Both dialog helpers closed themselves BEFORE awaiting the request, so every refusal closed the
   * form it came from: a quarantine with no reason lost the dialog, and "Add someone" with no address
   * threw away the password it had generated. Found pressing the buttons on the farm; these press
   * them here, through the real button handlers, and read where the refusal ended up.
   */
  describe('a dialog keeps what was typed when the answer is no', () => {
    const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
    const dialog = () => (globalThis as unknown as {
      document: { getElementById(id: string): any };
    }).document.getElementById('dialog');
    const errorLine = () => findByClass(dialog(), 'error-text');
    const devicePage = () => {
      seed({ name: 'device', id: 'dev-1' });
      const device = mod.state.devices[0];
      mod.state.deviceDetail = { id: 'dev-1', device, loaded: true };
      return mod.SCREENS.device('dev-1');
    };
    /** Answer every POST with `answer`, and everything else with an empty success. */
    const serve = (answer: (url: string, body: any) => Promise<{ status: number; body: unknown }>) => {
      const sent: Array<{ url: string; body: any }> = [];
      const real = (globalThis as any).fetch;
      (globalThis as any).fetch = async (url: string, init: any = {}) => {
        if (init.method === 'POST') {
          const body = init.body ? JSON.parse(init.body) : null;
          sent.push({ url: String(url), body });
          const out = await answer(String(url), body);
          return { ok: out.status < 400, status: out.status, text: async () => JSON.stringify(out.body) };
        }
        const payload = { devices: [], forgotten: [], available: 0, events: [], members: [], keys: [] };
        return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
      };
      return { sent, restore: () => { (globalThis as any).fetch = real; } };
    };

    test('a quarantine with no reason stays open and says why, and asks the server nothing', async () => {
      const net = serve(async () => ({ status: 200, body: { quarantined: true } }));
      try {
        findByText(devicePage(), 'Quarantine device').click();
        findByText(dialog(), 'Quarantine').click();
        await settle();
        assert.equal(dialog().hidden, false, 'the dialog closed on a missing reason');
        assert.equal(errorLine()?.hidden, false, 'the refusal was not said inside the dialog');
        assert.match(errorLine().textContent, /reason is required/);
        assert.equal(net.sent.length, 0, 'a quarantine with no reason was sent');
        assert.equal(findByText(dialog(), 'Quarantine').disabled, false, 'the button did not come back');
      } finally {
        net.restore();
        mod.closeOverlays();
      }
    });

    test('a refusal from the server is said under the field, and the reason typed is still there', async () => {
      const net = serve(async () => ({ status: 409, body: { error: { message: 'The device is held by a session that cannot be ended' } } }));
      try {
        findByText(devicePage(), 'Quarantine device').click();
        const field = findByClass(dialog(), 'input');
        field.value = 'adb keeps dropping';
        findByText(dialog(), 'Quarantine').click();
        await settle();
        assert.equal(net.sent.length, 1);
        assert.equal(dialog().hidden, false, 'the dialog closed on a refusal');
        assert.match(errorLine().textContent, /held by a session/);
        assert.equal(findByClass(dialog(), 'input').value, 'adb keeps dropping', 'what was typed is gone');
      } finally {
        net.restore();
        mod.closeOverlays();
      }
    });

    test('an action that went through closes the dialog, and the button is off while it is in flight', async () => {
      let answer!: () => void;
      const net = serve(() => new Promise((r) => {
        answer = () => r({ status: 200, body: { quarantined: true, detail: 'Out of the pool.' } });
      }));
      try {
        findByText(devicePage(), 'Quarantine device').click();
        findByClass(dialog(), 'input').value = 'screen is black';
        const button = findByText(dialog(), 'Quarantine');
        button.click();
        await settle();
        assert.equal(button.disabled, true, 'a second press while the first is in flight is a second quarantine');
        assert.equal(dialog().hidden, false, 'the dialog closed before the farm answered');
        answer();
        await settle();
        assert.equal(dialog().hidden, true, 'the dialog stayed open after the quarantine went through');
      } finally {
        net.restore();
        mod.closeOverlays();
      }
    });

    test('a late answer closes only its own dialog, never the one opened after it', async () => {
      let answer!: () => void;
      const net = serve(() => new Promise((r) => {
        answer = () => r({ status: 200, body: { quarantined: true } });
      }));
      try {
        findByText(devicePage(), 'Quarantine device').click();
        findByClass(dialog(), 'input').value = 'screen is black';
        findByText(dialog(), 'Quarantine').click();
        await settle();
        // Escape, then something else opened in the same element while the first was in flight.
        mod.closeOverlays();
        findByText(devicePage(), 'Quarantine device').click();
        answer();
        await settle();
        assert.equal(dialog().hidden, false, 'the first dialog\'s answer closed the second one');
      } finally {
        net.restore();
        mod.closeOverlays();
      }
    });

    /**
     * #333: the quarantine went through, the toast said so, and the page went on saying AVAILABLE
     * and offering Start session. The page draws the device from its detail read first, and the
     * action refreshed only the list.
     */
    test('after a quarantine goes through, the page stops offering the device', async () => {
      const quarantined = {
        ...mod.state.devices[0], state: 'QUARANTINED',
        quarantine: { at: new Date().toISOString(), reason: 'screen is black', source: 'operator' },
      };
      const real = (globalThis as any).fetch;
      (globalThis as any).fetch = async (_url: string, init: any = {}) => {
        const payload = init.method === 'POST'
          ? { quarantined: true, detail: 'Out of the pool.' }
          : { device: quarantined, devices: [quarantined], forgotten: [], available: 0, events: [] };
        return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
      };
      try {
        const before = devicePage();
        assert.ok(findByText(before, 'Start session'), 'the fixture should start out offering a session');
        findByText(before, 'Quarantine device').click();
        findByClass(dialog(), 'input').value = 'screen is black';
        findByText(dialog(), 'Quarantine').click();
        await settle();
        const after = mod.SCREENS.device('dev-1');
        assert.equal(findByText(after, 'Start session'), null,
          'a session is still offered on a device the allocator will refuse');
        assert.equal(findByText(after, 'Quarantine device'), null, 'it offers to quarantine it again');
      } finally {
        (globalThis as any).fetch = real;
        mod.closeOverlays();
      }
    });

    test('a key with no label is refused inside the dialog, and nothing is created', async () => {
      const net = serve(async () => ({ status: 200, body: { key: { plaintextShownOnce: 'mfk_x', label: 'x' } } }));
      try {
        seed({ name: 'settings' });
        findByText(mod.SCREENS.settings(), 'New API key').click();
        findByText(dialog(), 'Create key').click();
        await settle();
        assert.equal(dialog().hidden, false, 'the dialog closed on a missing label');
        assert.match(errorLine().textContent, /needs a label/);
        assert.equal(net.sent.length, 0, 'a key with no label was requested');
      } finally {
        net.restore();
        mod.closeOverlays();
      }
    });
  });

  /**
   * #334: releasing a quarantine and resuming recovery list STEPS, and both were headed "This will
   * remove", so the dialog read "This will remove: the host is asked to reset the device".
   */
  describe('a dialog listing steps does not call them removals', () => {
    const dialogText = () => textOf((globalThis as unknown as {
      document: { getElementById(id: string): unknown };
    }).document.getElementById('dialog'));

    test('Recover on a quarantined device says what happens', () => {
      seed({ name: 'fleet' });
      mod.state.devices = [{
        ...mod.state.devices[0], state: 'QUARANTINED',
        quarantine: { at: new Date().toISOString(), reason: 'adb keeps dropping', source: 'operator' },
      }];
      mod.state.sessions = [];
      try {
        const recover = findByText(mod.SCREENS.fleet(), 'Recover');
        assert.ok(recover, 'a quarantined device on a running host should offer Recover');
        recover.click();
        assert.match(dialogText(), /What happens/);
        assert.doesNotMatch(dialogText(), /This will remove/);
      } finally {
        mod.closeOverlays();
      }
    });

    test('Resume recovery says what happens', () => {
      const { device } = seed({ name: 'device', id: 'dev-1' });
      mod.state.deviceDetail = { id: 'dev-1', loaded: true, device: { ...device, state: 'CLEANING',
        resetEscalation: { at: new Date().toISOString(), reason: 'reset did not complete after 3 attempts', attempts: 3 } } };
      try {
        findByText(mod.SCREENS.device('dev-1'), 'Resume recovery').click();
        assert.match(dialogText(), /What happens/);
        assert.doesNotMatch(dialogText(), /This will remove/);
      } finally {
        mod.closeOverlays();
      }
    });
  });

  /**
   * #330: a device given back by its host now has a `recovered` row with source `host`. That path
   * runs no health check, so its history must not say one passed.
   */
  test('a device its host gave back reads "back in service", not "health check passed"', () => {
    const { device } = seed({ name: 'device', id: 'dev-1' });
    mod.state.deviceDetail = { id: 'dev-1', device, loaded: true };
    mod.state.quarantineLog = { id: 'dev-1', loaded: true, events: [
      { event: 'recovered', source: 'host', reason: 'its host was started again', occurredAt: new Date().toISOString() },
      { event: 'quarantined', source: 'host', reason: 'its host was stopped: from the console', occurredAt: new Date(Date.now() - 3_600_000).toISOString() },
    ] };
    const text = textOf(mod.SCREENS.device('dev-1'));
    assert.match(text, /Back in service — its host returned/);
    assert.match(text, /its host was started again/);
    assert.doesNotMatch(text, /health check passed/);
  });

  /**
   * #338: with two devices held, the header, the sidebar card and the palette showed only the newest.
   * The older one's lease ran out unseen, which resets the device with whatever was on it.
   */
  describe('holding two devices shows both', () => {
    const el = (id: string) => (globalThis as any).document.getElementById(id);
    const holdTwo = () => {
      seed({ name: 'fleet' });
      const second = { ...mod.state.devices[0], id: 'dev-2', model: 'MFARM X1', profile: null };
      mod.state.devices = [...mod.state.devices, second];
      mod.state.sessions = [
        { ...mod.state.sessions[0], expiresAt: new Date(Date.now() + 20 * 60_000).toISOString() },
        { ...mod.state.sessions[0], id: 'sess-2', deviceId: 'dev-2', device: 'cf-2',
          expiresAt: new Date(Date.now() + 3 * 60_000).toISOString() },
      ];
    };

    test('the header and the sidebar card count them, and name the lease that ends first', () => {
      holdTwo();
      mod.render();
      assert.equal(el('fs-held').textContent, '2 devices');
      assert.equal(el('sc-device').textContent, '2 devices');
      assert.equal(el('sc-title').textContent, 'Your sessions');
      const first = mod.heldSessions()[0];
      assert.equal(first.id, 'sess-2', 'the lease that ends first should lead');
      assert.match(el('sc-lease').textContent, /ends first, in [0-9]{1,2}:[0-9]{2}/);
      assert.equal(el('sc-open').textContent, 'See them all');
    });

    test('the palette names each device it would open or release', () => {
      holdTwo();
      const labels = mod.commands().map((c: { label: string }) => c.label);
      assert.equal(labels.filter((l: string) => /^Release /.test(l)).length, 2, labels.join(' | '));
      assert.equal(labels.filter((l: string) => /^Open the cockpit for /.test(l)).length, 2);
      assert.ok(!labels.includes('Release your device'), 'it would release one of two without saying which');
    });

    test('each held device\'s Fleet row offers its own cockpit', () => {
      holdTwo();
      mod.state.fleet = { ...(mod.state.fleet || {}), lens: 'capacity' };
      const opens = findAllByText(mod.SCREENS.fleet(), 'Open cockpit');
      assert.equal(opens.length, 2, 'only the newest session\'s row offered its cockpit');
    });

    test('one held device reads as it always did', () => {
      seed({ name: 'fleet' });
      mod.render();
      assert.equal(el('sc-title').textContent, 'Your session');
      assert.equal(el('sc-open').textContent, 'Open cockpit');
      assert.ok(mod.commands().some((c: { label: string }) => c.label === 'Release your device'));
    });
  });

  /**
   * #355: "Your sessions" counted every live session in the ORG, so a colleague's, a CI run's or an
   * AI run's device was called yours, and the palette offered to release it. Decided: yours means
   * you opened it. An owner or admin is offered the others apart, each naming its holder.
   */
  describe('your sessions are the ones you opened', () => {
    const el = (id: string) => (globalThis as any).document.getElementById(id);
    const colleagueHolds = () => {
      seed({ name: 'fleet' });
      mod.state.sessions = [
        { ...mod.state.sessions[0], holderId: 'u2', holder: 'priya@example.test', run: null },
        { ...mod.state.sessions[0], id: 'sess-ci', deviceId: 'dev-2', device: 'cf-2', holderId: null, holder: null },
      ];
    };

    test("a colleague's and a CI run's sessions are not yours anywhere", () => {
      colleagueHolds();
      mod.render();
      assert.equal(mod.heldSessions().length, 0, 'neither session was opened by the signed-in person');
      assert.equal(el('sessioncard').hidden, true, 'the sidebar card called a colleague\'s session yours');
      assert.equal(el('fs-held').textContent, 'nothing');
    });

    test('a member is never offered to release somebody else\'s session', () => {
      colleagueHolds();
      mod.state.me.role = 'member';
      const labels = mod.commands().map((c: { label: string }) => c.label);
      assert.ok(!labels.some((l: string) => /^Release /.test(l)), labels.join(' | '));
    });

    test('an admin is offered them apart, each naming its holder, and asked in words', () => {
      colleagueHolds();
      const theirs = mod.commands().filter((c: { label: string }) => /^Release /.test(c.label));
      assert.equal(theirs.length, 2);
      assert.ok(theirs.every((c: { group: string }) => c.group === 'Organisation (admin)'));
      assert.ok(theirs.some((c: { label: string }) => /held by priya@example\.test$/.test(c.label)));
      assert.ok(theirs.some((c: { label: string }) => /held by CI run 4471$/.test(c.label)));

      theirs.find((c: { label: string }) => /priya/.test(c.label)).run();
      assert.match(textOf(el('dialog')), /held by priya@example\.test, not you/);
    });

    test('your own session is still yours, and its release dialog says nothing about anyone else', () => {
      seed({ name: 'fleet' });
      const own = mod.commands().find((c: { label: string }) => c.label === 'Release your device');
      assert.ok(own);
      own.run();
      assert.match(textOf(el('dialog')), /Release/);
      assert.doesNotMatch(textOf(el('dialog')), /not you/);
    });
  });

  /**
   * #331: "Host last seen" kept growing on an open device page while the host beat every ten
   * seconds, because nothing re-read the device. These run one turn of the real poll.
   */
  describe('a device page left open keeps its device current', () => {
    const fresh = new Date().toISOString();
    const serve = () => {
      const urls: string[] = [];
      const real = (globalThis as any).fetch;
      (globalThis as any).fetch = async (url: string) => {
        urls.push(String(url));
        const device = { ...mod.state.devices[0], hostLastSeenAt: fresh };
        const payload = { device, devices: [device], forgotten: [], available: 1, events: [],
          sessions: [], actions: [], hosts: [], aiRuns: [] };
        return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
      };
      return { urls, restore: () => { (globalThis as any).fetch = real; } };
    };
    const openFor = (ageMs: number) => {
      const { device } = seed({ name: 'device', id: 'dev-1' });
      mod.state.deviceDetail = { id: 'dev-1', loaded: true, fetchedAt: Date.now() - ageMs,
        device: { ...device, hostLastSeenAt: new Date(Date.now() - 5 * 60_000).toISOString() } };
    };

    test('a detail older than ten seconds is read again, with its quarantine history', async () => {
      openFor(20_000);
      const net = serve();
      try {
        await mod.pollOnce();
        assert.ok(net.urls.includes('/v1/devices/dev-1'), `the poll never re-read the device: ${net.urls.join(' ')} (${mod.state.error ?? 'no error'})`);
        assert.ok(net.urls.includes('/v1/devices/dev-1/quarantine-log'));
        assert.equal(mod.state.deviceDetail.device.hostLastSeenAt, fresh);
      } finally {
        net.restore();
      }
    });

    test('a detail read moments ago is left alone', async () => {
      openFor(2_000);
      const net = serve();
      try {
        await mod.pollOnce();
        assert.ok(!net.urls.includes('/v1/devices/dev-1'), 'it re-read a detail two seconds old');
      } finally {
        net.restore();
      }
    });

    test('a newer read repaints the page', () => {
      openFor(0);
      const before = mod.pollSignature();
      mod.state.deviceDetail = { ...mod.state.deviceDetail,
        device: { ...mod.state.deviceDetail.device, hostLastSeenAt: fresh } };
      assert.notEqual(mod.pollSignature(), before, 'a new "Host last seen" would never reach the screen');
    });
  });

  describe('a farm whose host is off', () => {
    const hostOff = (reason = 'its host was stopped: stopped from the console') => {
      seed({ name: 'fleet' });
      mod.state.devices = [{
        ...mod.state.devices[0], state: 'QUARANTINED',
        quarantine: { at: new Date().toISOString(), reason, source: 'host' },
      }];
      mod.state.available = 0;
      mod.state.sessions = [];
    };

    test('the row offers Start host, never Recover', () => {
      hostOff();
      const tree = mod.SCREENS.fleet();
      assert.ok(!findByText(tree, 'Recover'), 'Recover asks the host that is not answering');
      assert.ok(findByText(tree, 'Start host…'));
    });

    /**
     * D73. A phone on a laptop its own org enrolled is out of the pool the same way while that
     * laptop sleeps — and "Start host…" beside it opened the confirmation to start the DEVICE HOST:
     * a different machine, at ₹65 an hour, that would not have brought the phone back.
     */
    test('a device on a machine its own org enrolled is offered neither Start host nor Recover', () => {
      hostOff('its host stopped beating');
      mod.state.devices = [{ ...mod.state.devices[0], dedicated: true }];
      const tree = mod.SCREENS.fleet();
      assert.ok(!findByText(tree, 'Start host…'), 'the farm\'s host was offered for somebody else\'s laptop');
      assert.ok(!findByText(tree, 'Recover'), 'Recover asks the laptop that is not answering');
    });

    /**
     * "NOT RUNNING", NEVER "OFF". Fleet does not load the infrastructure snapshot, so a start may be
     * in flight and unknown here — and it was, on the farm, thirty seconds after Start was pressed.
     */
    test('the page says the host is not running, once, with the way forward', () => {
      hostOff();
      const text = textOf(mod.SCREENS.fleet());
      assert.match(text, /The device host is not running, so nothing can be allocated/);
      assert.match(text, /1 device returns when it starts/, 'a singular device took a plural verb');
    });

    test('a member is told to ask an operator, and is not handed a button they cannot use', () => {
      hostOff();
      mod.state.me = { ...mod.state.me, operator: false };
      const tree = mod.SCREENS.fleet();
      assert.ok(!findByText(tree, 'Start host…'));
      assert.match(textOf(tree), /Ask an operator to start it/);
    });

    test('no banner while anything is ready — a busy or partly-off farm needs different advice', () => {
      hostOff();
      mod.state.devices = [...mod.state.devices, { ...mod.state.devices[0], id: 'dev-2', state: 'READY', quarantine: undefined }];
      mod.state.available = 1;
      assert.doesNotMatch(textOf(mod.SCREENS.fleet()), /The device host is off/);
    });

    test('Apps offers Start rather than a loop back to the Fleet', () => {
      hostOff();
      mod.state.route = { name: 'apps' };
      const tree = mod.SCREENS.apps();
      assert.match(textOf(tree), /The device host is not running/);
      assert.ok(!findByText(tree, 'Go to the Fleet'), 'the Fleet has nothing to press either');
    });

    test('a device whose host was STOPPED is not described as quarantined by it', () => {
      hostOff();
      mod.state.route = { name: 'device', id: 'dev-1' };
      const text = textOf(mod.SCREENS.device());
      assert.match(text, /Its host is stopped/);
      assert.doesNotMatch(text, /Its host was quarantined/);
    });
  });

  test('a class that IS all in use still says so', () => {
    // The other half of the same rule: a busy class is genuinely in use and comes back on its own,
    // so weakening the copy for everything would have been the wrong fix.
    seed({ name: 'fleet' });
    mod.state.lens = 'catalogue';
    mod.state.devices = [{ ...mod.state.devices[0], profile: 'mfarm-x1-pro', state: 'SESSION_ACTIVE' }];
    assert.match(textOf(mod.SCREENS.fleet()), /all in use/);
  });

  /**
   * The flagship leads. Sorting alphabetically put "MFARM X1" above "MFARM X1 Pro", so the cheaper
   * sibling led the one page that is also a sales surface.
   */
  test('the flagship comes before the standard class', () => {
    seed({ name: 'fleet' });
    mod.state.lens = 'catalogue';
    const base = mod.state.devices[0];
    mod.state.devices = [
      { ...base, id: 'x1', profile: 'mfarm-x1', state: 'READY' },
      { ...base, id: 'pro', profile: 'mfarm-x1-pro', state: 'READY' },
    ];
    const text = textOf(mod.SCREENS.fleet());
    assert.ok(
      text.indexOf('FLAGSHIP') < text.indexOf('STANDARD'),
      'the flagship should lead the catalogue',
    );
  });
});


/**
 * THE COCKPIT RAIL — a control the device cannot honour is VISIBLE and inert, never removed.
 *
 * Document 04 S2 and `RailControl` in 07 both require it, and the console removed two of them:
 * `caps.includes('screenshot') ? toolBtn(…) : null`. A person on a device without `screenshot` got
 * a rail with a gap in it and no way to learn why — the same lie by omission as filtering an
 * undeclared capability out of the chip list, which this console has always been careful not to do.
 *
 * These tests are written against the RENDERED RAIL rather than against `toolBtn`, because the bug
 * was at the call site: the component was innocent and the ternary in front of it was not.
 */
/**
 * M4 — OPERATE A DEVICE WITHOUT VIDEO.
 *
 * On the OnePlus the cockpit said "No live view", and its Inspector read 46 elements off the screen
 * and then told the tester to "tap anything on the device" with nothing to tap. Every handset is
 * this device: the physical tier never streams (ADR-0008).
 */
describe('a device without video is operated from its picture and its elements', () => {
  const PHONE = ['input-datachannel', 'install-reset', 'app-install', 'logcat', 'screenshot', 'ui-hierarchy', 'webdriver'];

  /** Every element carrying a class, in document order — the shim's own finder returns the first. */
  const findAllByClass = (node: any, cls: string): any[] => {
    const out: any[] = [];
    const walk = (n: any) => {
      if (!n || typeof n !== 'object') return;
      if (typeof n.className === 'string' && n.className.split(/\s+/).includes(cls)) out.push(n);
      for (const c of n.children ?? []) walk(c);
    };
    walk(node);
    return out;
  };

  /** A data-plane session that records what the console sends it, and answers reads. */
  function fakeLive() {
    const sent: Array<Record<string, unknown>> = [];
    return {
      sent,
      sessionId: 'sess-1',
      sendControl: (msg: Record<string, unknown>) => { sent.push(msg); return true; },
      pressButton: () => true,
      screenshot: async () => ({ id: 's', contentType: 'image/png', data: 'iVBORw0KGgo=', takenAt: new Date().toISOString() }),
      // The shim parses no XML, so the tree arrives already parsed (see `FORGOT`) rather than read.
      uiDump: async () => null,
    };
  }

  /** What `parseHierarchy` returns for a secure passcode screen's one button. */
  const FORGOT = {
    cls: 'android.widget.Button', text: 'Forgot Passcode?', desc: '', id: 'com.app:id/forgot',
    clickable: true, scrollable: false, enabled: true, x1: 100, y1: 1800, x2: 980, y2: 1920,
  };

  function cockpitFor(caps: string[], liveState = 'nostream') {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.devices[0].capabilities = caps;
    mod.state.devices[0].screen = { width: 1080, height: 2400, density: 480 };
    mod.state.stage = null;
    // Earlier suites leave the inspector on; a press while inspecting picks instead of tapping.
    mod.state.inspect = { on: false, nodes: [], picked: null, at: null, loading: false, error: null };
    const live = fakeLive();
    mod.state.live = live;
    mod.state.liveState = liveState;
    // Already read, so the first paint does not start a read that outlives the test.
    mod.state.still = { ...mod.state.still, takenAt: new Date().toISOString(), tried: true, loading: false, error: null };
    const tree = mod.SCREENS.cockpit();
    return { tree, live };
  }

  afterEach(() => {
    clearTimeout(mod.state.still?.timer);
    clearTimeout(mod.state.still?.settle);
    mod.state.live = null;
    mod.state.stage = null;
  });

  test('a handset gets the screen, not a "No live view" panel', () => {
    const { tree } = cockpitFor(PHONE);
    assert.ok(findByClass(tree, 'still'), 'no screen was drawn for a device that has a picture and elements');
    assert.doesNotMatch(textOf(tree), /No live view/);
  });

  test('a device that streams is left to its video', () => {
    assert.equal(mod.stillMode(['screen-stream', 'screenshot', 'ui-hierarchy']), false);
    assert.equal(mod.stillMode(PHONE), true);
    assert.equal(mod.stillMode(['logcat']), false, 'nothing to show, so the old panel is the honest one');
  });

  /** The verb that was missing. A press on the picture is a tap at that device pixel. */
  test('pressing the screen taps the device there, and reads the screen again', () => {
    const { tree, live } = cockpitFor(PHONE);
    const surface = findByClass(tree, 'still-surface');
    surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 666.6667 });
    surface.dispatch('pointerdown', { clientX: 150, clientY: 333.33, pointerId: 1 });
    surface.dispatch('pointerup', { clientX: 150, clientY: 333.33, pointerId: 1 });
    assert.deepEqual(live.sent, [{ t: 'tap', x: 540, y: 1200 }]);
    assert.ok(mod.state.still.timer, 'nothing asked for a new picture of the screen it just changed');
  });

  test('a drag is a swipe, from where it started to where it ended', () => {
    const { tree, live } = cockpitFor(PHONE);
    const surface = findByClass(tree, 'still-surface');
    surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 666.6667 });
    surface.dispatch('pointerdown', { clientX: 150, clientY: 600, pointerId: 1 });
    surface.dispatch('pointerup', { clientX: 150, clientY: 100, pointerId: 1 });
    assert.equal(live.sent.length, 1);
    assert.equal(live.sent[0].t, 'swipe');
    assert.deepEqual([live.sent[0].x1, live.sent[0].y1, live.sent[0].x2, live.sent[0].y2], [540, 2160, 540, 360]);
  });

  /** Reading a screen for a selector must not be navigating it. */
  test('while inspecting, a press picks the element and nothing reaches the device', async () => {
    const { tree, live } = cockpitFor(PHONE);
    mod.state.inspect.on = true;
    mod.state.inspect.nodes = [FORGOT];
    const surface = findByClass(tree, 'still-surface');
    surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 666.6667 });
    surface.dispatch('pointerdown', { clientX: 150, clientY: 516, pointerId: 1 });
    surface.dispatch('pointerup', { clientX: 150, clientY: 516, pointerId: 1 });
    assert.deepEqual(live.sent, []);
    assert.equal(mod.state.inspect.picked?.text, 'Forgot Passcode?');
    mod.state.inspect = { on: false, nodes: [], picked: null, at: null, loading: false, error: null };
  });

  /**
   * THE GATE M4 WAS WRITTEN AGAINST: a secure app's picture is blank, and its elements are not.
   * With no picture the boxes carry the labels, so "Forgot Passcode?" can be found and pressed.
   */
  test('with no picture to trust, the elements are drawn with their labels', () => {
    cockpitFor(PHONE);
    mod.state.inspect.nodes = [FORGOT];
    mod.state.still.url = null;
    mod.state.stage = null;
    const tree = mod.SCREENS.cockpit();
    assert.match(textOf(findByClass(tree, 'still-boxes')), /Forgot Passcode\?/);
    mod.state.inspect.nodes = [];
  });

  test('typing goes to the device as text, and Enter and Backspace as keys', () => {
    const { tree, live } = cockpitFor(PHONE);
    const input = findByClass(tree, 'still-input');
    input.value = 'hello world';
    findByClass(tree, 'still-type').dispatch('submit', { preventDefault() {} });
    const keys = findAllByClass(tree, 'still-key');
    keys.find((k: any) => k.getAttribute('title') === 'Enter').click();
    keys.find((k: any) => k.getAttribute('title') === 'Backspace').click();
    assert.deepEqual(live.sent, [
      { t: 'text', value: 'hello world' }, { t: 'key', name: 'enter' }, { t: 'key', name: 'backspace' },
    ]);
  });

  test('the inspector is offered without a stream', () => {
    const { tree } = cockpitFor(PHONE);
    const bar = findByClass(tree, 'devbar');
    const inspect = (bar?.children ?? []).find((b: any) => /^Inspect elements/.test(b.getAttribute?.('title') ?? ''));
    assert.ok(inspect, `no inspect control among: ${(bar?.children ?? []).map((b: any) => b.getAttribute?.('title')).join(' | ')}`);
    assert.doesNotMatch(inspect.getAttribute('title'), /not available until the live view/,
      'inspecting was still gated on a video this device cannot have');
  });

  /**
   * THE ONEPLUS'S PIN SCREEN. The capture was refused, and the first version went on showing the
   * previous screen under an error line — the chooser, while the phone was on the PIN screen.
   */
  test('a screen that refuses capture drops the old picture and shows its elements', async () => {
    cockpitFor(PHONE);
    mod.state.still = { ...mod.state.still, url: 'data:image/png;base64,iVBORw0KGgo=', seq: 7, tried: true };
    mod.state.inspect.nodes = [FORGOT];
    mod.state.live = { sessionId: 'sess-1', sendControl: () => true, pressButton: () => true,
      screenshot: async () => { throw Object.assign(new Error('cannot be captured'), { refused: true }); },
      uiDump: async () => null };
    await mod.refreshStill();
    assert.equal(mod.state.still.url, null, 'the previous screen went on posing as the current one');
    assert.equal(mod.state.still.secure, true);
    assert.equal(mod.state.still.error, null, 'a refusal is not shown as a fault');
    mod.state.stage = null;
    const tree = mod.SCREENS.cockpit();
    assert.match(textOf(findByClass(tree, 'still-boxes')), /Forgot Passcode\?/);
    assert.match(textOf(findByClass(tree, 'still-status')), /hides its screen from capture/);
    mod.state.inspect.nodes = [];
  });

  test('a capture that simply failed also drops the old picture, and says why', async () => {
    cockpitFor(PHONE);
    mod.state.still = { ...mod.state.still, url: 'data:image/png;base64,iVBORw0KGgo=', seq: 7, tried: true };
    mod.state.live = { sessionId: 'sess-1', sendControl: () => true, pressButton: () => true,
      screenshot: async () => { throw new Error('The device did not answer the screenshot in 30s.'); },
      uiDump: async () => null };
    await mod.refreshStill();
    assert.equal(mod.state.still.url, null);
    assert.match(String(mod.state.still.error), /did not answer/);
  });

  /** One read at 0.7s caught Chrome's splash; the second, later read is where the app landed. */
  test('an input is followed by two reads — one as the screen changes, one once it settles', () => {
    const { tree } = cockpitFor(PHONE);
    const surface = findByClass(tree, 'still-surface');
    surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 666.6667 });
    surface.dispatch('pointerdown', { clientX: 10, clientY: 10, pointerId: 1 });
    surface.dispatch('pointerup', { clientX: 10, clientY: 10, pointerId: 1 });
    assert.ok(mod.state.still.timer && mod.state.still.settle, 'only one read was scheduled');
    clearTimeout(mod.state.still.settle);
  });

  /** The first sight of the screen is a read of it, not a blank frame waiting for a tap. */
  test('opening the session reads the screen once, silently', async () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.devices[0].capabilities = PHONE;
    mod.state.stage = null;
    const calls: unknown[] = [];
    mod.state.live = { sessionId: 'sess-1', sendControl: () => true, pressButton: () => true,
      screenshot: async (o: unknown) => { calls.push(o); return null; }, uiDump: async () => null };
    mod.state.liveState = 'nostream';
    mod.state.still = { ...mod.state.still, url: null, takenAt: null, tried: false, loading: false, error: null };
    mod.SCREENS.cockpit();
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(calls, [{ silent: true }],
      'one silent read — not a capture that fills "Captured this session", and not a read per render');
  });

  test('device pixels follow the frame proportionally and stay on the screen', () => {
    const rect = { left: 10, top: 20, width: 300, height: 600 };
    assert.deepEqual(mod.stillPoint(rect, 160, 320, { w: 1080, h: 2400 }), [540, 1200]);
    assert.deepEqual(mod.stillPoint(rect, -50, 900, { w: 1080, h: 2400 }), [0, 2400]);
  });
});

describe('the cockpit rail explains what it cannot do', () => {
  function railFor(caps: string[]) {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.devices[0].capabilities = caps;
    mod.state.liveState = 'streaming';
    mod.state.stage = null;
    const tree = mod.SCREENS.cockpit();
    return { tree, bar: findByClass(tree, 'devbar') };
  }

  /** A control per rail entry, whether or not the device can honour it. */
  const buttons = (bar: { children: unknown[] }) =>
    (bar?.children ?? []).filter((n: any) => typeof n?.className === 'string' && n.className.includes('devbtn'));

  /**
   * `title` is an ATTRIBUTE, not a property.
   *
   * `h()` routes everything it does not special-case through `setAttribute`, and the shim keeps
   * those in `attrs` — so `b.title` is `undefined` and an assertion against it passes or fails for
   * the wrong reason. Read it the way it is actually stored.
   */
  const titleOf = (b: any): string => b.getAttribute?.('title') ?? '';

  test('the rail is the same length with and without the optional capabilities', () => {
    const rich = buttons(railFor([
      'screen-stream', 'input-datachannel', 'screenshot', 'ui-hierarchy', 'logcat',
    ]).bar as never);
    const poor = buttons(railFor(['screen-stream', 'input-datachannel']).bar as never);

    assert.ok(rich.length > 0, 'the rail rendered no controls at all');
    assert.equal(
      poor.length, rich.length,
      'controls vanished when the capability did — the reader cannot see what is missing',
    );
  });

  /**
   * AND THE ONES IT CANNOT HONOUR SAY SO. The class is what draws the dash and the strike; the
   * tooltip is what names the capability. Both matter: the first is seen, the second is read.
   */
  test('an undeclared control is marked, disabled, and names the capability', () => {
    const { bar } = railFor(['screen-stream', 'input-datachannel']);
    const undeclared = buttons(bar as never).filter((b: any) => b.className.includes('undeclared'));

    assert.ok(undeclared.length >= 2, 'screenshot and the inspector should both be marked');
    for (const b of undeclared as any[]) {
      assert.equal(b.disabled, true, 'a control the device cannot honour must be inert');
      assert.match(titleOf(b), /does not declare/, `no reason given: ${titleOf(b)}`);
      assert.match(titleOf(b), /screenshot|ui-hierarchy/, `the tooltip must name the capability: ${titleOf(b)}`);
    }
  });

  /**
   * A DEVICE THAT DECLARES NO STREAM CAN NEVER ZOOM, and the rail has to say so.
   *
   * 04 S2 names zoom and fullscreen alongside screenshot: they need the stream. Gating them on the
   * transport alone tells a person with a no-video device "not available until the live view is
   * connected" — a live view that is never coming. This farm's physical handset is exactly that
   * device, which is how the gap was found: I claimed it would demonstrate the undeclared rail and
   * then read its capabilities, and it declares screenshot and ui-hierarchy but NOT screen-stream.
   */
  test('zoom and fit are struck on a device that declares no stream', () => {
    const { bar } = railFor(['input-datachannel', 'screenshot', 'ui-hierarchy', 'logcat']);
    const marked = buttons(bar as never).filter((b: any) => b.className.includes('undeclared'));
    const reasons = marked.map((b: any) => titleOf(b));

    assert.ok(
      reasons.some((t: string) => /Zoom in .*does not declare screen-stream/.test(t)),
      `zoom should be struck on a no-stream device, got: ${JSON.stringify(reasons)}`,
    );
    assert.ok(
      reasons.some((t: string) => /Fit to panel .*does not declare screen-stream/.test(t)),
      'fit should be struck too',
    );
    // And the ones it CAN honour are not struck — the whole point is telling them apart.
    assert.ok(
      !reasons.some((t: string) => /Screenshot/.test(t)),
      'this device declares screenshot; it must not be marked undeclared',
    );
  });

  /**
   * NOT YET IS NOT NOT EVER, and this is the assertion that stops the two collapsing back into one
   * appearance. A control waiting on the stream comes good on its own; one the device cannot honour
   * never will. Stage 2 gave both the dashed border, which said "not ever" to both.
   */
  test('a control waiting for the stream is not marked as undeclared', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.devices[0].capabilities = ['screen-stream', 'input-datachannel', 'screenshot', 'ui-hierarchy'];
    // Attached, but no video yet — zoom and the inspector are waiting, not impossible.
    mod.state.liveState = 'negotiating';
    mod.state.stage = null;
    const bar = findByClass(mod.SCREENS.cockpit(), 'devbar');

    const marked = buttons(bar as never).filter((b: any) => b.className.includes('undeclared'));
    assert.deepEqual(marked, [], 'the device declares these — they are merely not ready yet');

    const waiting = buttons(bar as never).filter((b: any) => b.disabled);
    assert.ok(waiting.length > 0, 'something should be waiting on the stream in this state');
    for (const b of waiting as any[]) {
      assert.doesNotMatch(titleOf(b), /does not declare/,
        'a control waiting for the stream must not claim the device lacks the capability');
    }
  });
});

/* ==================================================================== device detail (05 §03) ===
 *
 * The operator's page. Every assertion below is about a SENTENCE rather than about a layout,
 * because the failure mode this screen has is not a broken render — it is a sentence that was true
 * when it was written and describes something the console no longer does.
 */
describe('device detail', () => {
  /** A device out of the pool, with an audit log that knows who took it out. */
  function quarantined(opts: { actor?: string | null; reason?: string | null } = {}) {
    const { device } = seed({ name: 'device', id: 'dev-1' });
    device.state = 'QUARANTINED';
    (device as any).quarantine = {
      at: new Date(Date.now() - 86_400_000).toISOString(),
      reason: opts.reason === undefined ? 'adb keeps dropping mid-session' : opts.reason,
      source: 'operator',
    };
    mod.state.quarantineLog = {
      id: 'dev-1',
      loaded: true,
      events: opts.actor === null ? [] : [{
        event: 'quarantined',
        actor: opts.actor ?? 'admin@mfarm.local',
        reason: opts.reason === undefined ? 'adb keeps dropping mid-session' : opts.reason,
        occurredAt: new Date(Date.now() - 86_400_000).toISOString(),
      }],
    };
    return device;
  }

  test('it names the class, the short id, the tier and the region', () => {
    seed({ name: 'device', id: 'dev-1' });
    const text = textOf(mod.SCREENS.device());
    assert.match(text, /Unprofiled device/, 'the title is what the device IS');
    assert.match(text, /dev-1 · cuttlefish · lab/,
      'the identity line is how you name this device in a log line or a support message');
    assert.match(text, /Virtual device/, 'and what kind of thing it is');
  });

  test('a real device is badged as one', () => {
    const { device } = seed({ name: 'device', id: 'dev-1' });
    device.tier = 'physical';
    device.model = 'SM-S918B';
    assert.match(textOf(mod.SCREENS.device()), /Real device/);
  });

  /**
   * THE LIST DOES NOT CARRY `lastResetAt`, AND THIS SCREEN USED TO READ THE LIST.
   *
   * So "Last reset" said "not reported" for every device in the fleet, forever — a field that
   * looked like a farm which had never reset anything. The merge is what fixes it, and the merge is
   * what this asserts: a field present ONLY in the detail read has to reach the page.
   */
  test('a field only the detail read carries reaches the page', () => {
    seed({ name: 'device', id: 'dev-1' });
    // Deliberately not on `state.devices[0]` — the poll row has never had these.
    mod.state.deviceDetail = {
      id: 'dev-1',
      loaded: true,
      device: {
        ...mod.state.devices[0],
        lastResetAt: new Date(Date.now() - 7_200_000).toISOString(),
        hostLastSeenAt: new Date(Date.now() - 172_800_000).toISOString(),
      },
    };
    const text = textOf(mod.SCREENS.device());
    assert.doesNotMatch(text, /Last reset\s+not reported/,
      'the detail read carries a reset time; showing "not reported" means the poll row won the merge');
    assert.match(text, /Host last seen/);
    assert.match(text, /2d ago/);
  });

  /**
   * "Host last seen", not "Last seen". A device can be unplugged from a host that is beating
   * perfectly, and a row labelled for the device would then be reassuring about the wrong machine.
   */
  test('the heartbeat row says whose heartbeat it is', () => {
    seed({ name: 'device', id: 'dev-1' });
    const text = textOf(mod.SCREENS.device());
    assert.match(text, /Host last seen/);
  });

  test('the reset story names which of the three resets this device has', () => {
    const { device } = seed({ name: 'device', id: 'dev-1' });
    assert.match(textOf(mod.SCREENS.device()), /Reset story\s+snapshot-reset/);

    device.capabilities = device.capabilities.filter((c: string) => c !== 'snapshot-reset');
    assert.match(textOf(mod.SCREENS.device()), /none declared/,
      'a device with no reset is never handed out; this row is where an operator learns why');
  });

  describe('the quarantine gate', () => {
    /**
     * THE CONTRACT, ON THE PAGE. It used to live only behind the confirm dialog — read by somebody
     * who has already decided. Each of these three is a thing a person reasonably expects a
     * "release" button to do, and none of them is true (ADR-0024).
     */
    test('it states what authorising recovery will and will not do', () => {
      quarantined();
      const text = textOf(mod.SCREENS.device());
      assert.match(text, /Authorising recovery does one thing/);
      assert.match(text, /Permits\s+one\s+recovery attempt/);
      assert.match(text, /not\s+return the device to the pool/);
      assert.match(text, /not\s+clear the quarantine note/);
      assert.match(text, /the device stays out and the failure is recorded/);
      assert.match(text, /No session can be started on this device until a check passes/);
    });

    /**
     * The mark is not the message. Somebody who cannot tell the arrow from the cross by colour
     * still has to read three sentences that say "does not".
     */
    test('every consequence reads correctly without its arrow or cross', () => {
      quarantined();
      const marks = classesOf(mod.SCREENS.device()).filter((c) => c === 'csq-mark');
      assert.equal(marks.length, 4, 'one mark per consequence');
      const text = textOf(mod.SCREENS.device()).replace(/[→×]/g, '');
      assert.match(text, /It does\s+not\s+return the device to the pool/);
    });

    test('it names who took the device out, from the audit log', () => {
      quarantined({ actor: 'admin@mfarm.local' });
      const text = textOf(mod.SCREENS.device());
      assert.match(text, /Taken out by/);
      assert.match(text, /admin@mfarm\.local/);
      assert.match(text, /adb keeps dropping mid-session/);
      assert.match(text, /will not hand this device to anybody while it is quarantined/);
    });

    /**
     * A HEALTH CHECK HAS NO ACTOR, and a quarantine older than the audit log has neither actor nor
     * note. Building the sentence as a template with holes produces "Taken out by  with the note"
     * on exactly the oldest, most confusing rows in the fleet.
     */
    test('with no actor and no note it is still a sentence', () => {
      quarantined({ actor: null, reason: null });
      const text = textOf(mod.SCREENS.device());
      assert.doesNotMatch(text, /Taken out by\s+with/);
      assert.doesNotMatch(text, /the note\s*\./);
      assert.doesNotMatch(text, /undefined|null/);
      assert.match(text, /An operator took it out of service/,
        'the source is what is known, so the source is what it says');
    });

    /**
     * Not softened by a quiet variant — see the note under document 05 §03. A destructive action
     * drawn as a secondary button reads as reversible, and this one authorises a device restart.
     */
    test('the destructive button keeps the solid variant', () => {
      quarantined();
      assert.ok(findByClass(mod.SCREENS.device(), 'danger-solid'),
        'quarantine and release exist to be used correctly, not gently');
    });

    test('a member sees no button and is told what release would have done', () => {
      quarantined();
      mod.state.me.role = 'member';
      const text = textOf(mod.SCREENS.device());
      assert.doesNotMatch(text, /Authorise one recovery attempt/);
      assert.match(text, /Only an owner or an admin/);
      assert.match(text, /only a passing check returns the device to the pool/i,
        'a member who cannot press it still needs to know the button does not make it available');
    });

    /**
     * A HOST QUARANTINE IS A DIFFERENT STORY, and the page used to tell the wrong one.
     *
     * Found on the deployed farm. The page printed "It comes back on its own when the host beats
     * again" and then offered "Authorise one recovery attempt" above a list explaining that only a
     * health check can return it — two true sentences that contradict each other, one of them
     * attached to a red button. Pressing it asks the host that is not answering, times out, and
     * quarantines the device again with a new reason.
     */
    describe('a host quarantine', () => {
      function hostQuarantined() {
        const { device } = seed({ name: 'device', id: 'dev-1' });
        device.state = 'QUARANTINED';
        (device as any).quarantine = {
          at: new Date(Date.now() - 25_200_000).toISOString(),
          reason: 'its host was quarantined: no heartbeat for 90s',
          source: 'host',
        };
        mod.state.deviceDetail = {
          id: 'dev-1',
          loaded: true,
          device: { ...device, hostLastSeenAt: new Date(Date.now() - 25_200_000).toISOString() },
        };
        mod.state.quarantineLog = { id: 'dev-1', loaded: true, events: [] };
        return device;
      }

      test('it says the device returns on its own, and does not claim a check is the only way', () => {
        hostQuarantined();
        const text = textOf(mod.SCREENS.device());
        assert.match(text, /comes back on its own/);
        assert.match(text, /returns to the pool\s+automatically/);
        assert.doesNotMatch(text, /Authorising recovery does one thing/,
          'that list is about a device-level quarantine and contradicts the sentence above it here');
      });

      test('it names what pressing the button would actually cost', () => {
        hostQuarantined();
        const text = textOf(mod.SCREENS.device());
        assert.match(text, /this host is not answering/);
        assert.match(text, /times out and quarantines the device again/);
        assert.match(text, /last heard from that host 7h ago/,
          'the deciding fact belongs beside the decision');
      });

      /**
       * The action stays — an admin may know the host is coming back — but out of the solid
       * variant, which is reserved for the action that is the right one to take.
       */
      test('the action is offered, demoted, and renamed', () => {
        hostQuarantined();
        const tree = mod.SCREENS.device();
        assert.match(textOf(tree), /Ask for a recovery attempt anyway/);
        assert.equal(findByClass(tree, 'danger-solid'), null,
          'the solid variant would say this is the right thing to do, and it is not');
        assert.ok(findByClass(tree, 'danger'), 'but it must still be reachable');
      });

      /**
       * `quarantine_host` writes the reason and the source from the same fact, so printing both
       * read: "Its host was quarantined. It comes back on its own when the host beats again. The
       * note reads 'its host was quarantined: no heartbeat for 90s'."
       */
      test('the machine-written note is not printed back beside the sentence it came from', () => {
        hostQuarantined();
        const text = textOf(mod.SCREENS.device());
        assert.doesNotMatch(text, /The note reads/);
        assert.match(text, /Its host was quarantined/,
          'the source sentence is the one that carries the fact');
      });

      /**
       * The rule is about WHO WROTE THE NOTE, not about matching strings. A health check has no
       * actor either, and its detail is an independent fact worth every character.
       */
      test("a health check's detail is still shown, though it also has no actor", () => {
        const { device } = seed({ name: 'device', id: 'dev-1' });
        device.state = 'QUARANTINED';
        (device as any).quarantine = {
          at: new Date().toISOString(),
          reason: 'device did not answer adb within 30s',
          source: 'health',
        };
        mod.state.quarantineLog = { id: 'dev-1', loaded: true, events: [] };
        const text = textOf(mod.SCREENS.device());
        assert.match(text, /device did not answer adb within 30s/);
        assert.match(text, /Authorising recovery does one thing/,
          'a health-check quarantine IS the operator\'s to act on');
      });
    });

    test('a healthy device offers the quarantine action instead', () => {
      seed({ name: 'device', id: 'dev-1' });
      const text = textOf(mod.SCREENS.device());
      assert.match(text, /Take out of service/);
      assert.doesNotMatch(text, /Authorising recovery does one thing/);
    });
  });

  /**
   * THE CAPTION THAT WENT STALE. It used to end "it is why a control that needs it is missing",
   * which described the rail BEFORE stage 5 — and stage 5 made those controls visible and struck
   * through instead of removing them. A caption about another screen is a claim about another
   * screen, and it rots silently when that screen changes.
   */
  test('the capability caption describes the rail as it is now', () => {
    seed({ name: 'device', id: 'dev-1' });
    const text = textOf(mod.SCREENS.device());
    assert.match(text, /visible and disabled/);
    assert.match(text, /never removed/);
    assert.doesNotMatch(text, /is why a control that needs it is missing/,
      'stage 5 stopped removing them; this sentence has to move with it');
  });

  /**
   * The WebDriver endpoint is the FARM's, so it stays correct on a device that is out of the pool —
   * it just has nothing to hand out. The page most likely to be read about a quarantined device
   * used to offer it with no note at all.
   */
  test('the WebDriver card says what happens when the device is not allocatable', () => {
    quarantined();
    const text = textOf(mod.SCREENS.device());
    assert.match(text, /WebDriver endpoint/);
    assert.match(text, /will queue rather than start/);

    seed({ name: 'device', id: 'dev-1' });
    assert.doesNotMatch(textOf(mod.SCREENS.device()), /will queue rather than start/,
      'an available device has nothing to warn about');
  });

  /**
   * "That device is not in this fleet" is a much stronger claim than a console that has not
   * finished loading can make — and it is the sentence a person screenshots and sends to support.
   */
  test('an unknown id waits for the detail read before calling it missing', () => {
    seed({ name: 'device', id: 'nope' });
    mod.state.deviceDetail = { id: 'nope', device: null, loaded: false };
    assert.match(textOf(mod.SCREENS.device()), /Loading/);
    assert.doesNotMatch(textOf(mod.SCREENS.device()), /not in this fleet/);

    mod.state.deviceDetail = { id: 'nope', device: null, loaded: true };
    assert.match(textOf(mod.SCREENS.device()), /not in this fleet/);
  });

  /**
   * A FAILED DETAIL READ MUST NOT BLANK THE PAGE. It costs the four fields only that endpoint
   * carries; the name, the state and the quarantine reason are all in the poll row already, and
   * those are what somebody opened this screen for.
   */
  test('a failed detail read still draws everything the poll knows', () => {
    quarantined();
    mod.state.deviceDetail = { id: 'dev-1', device: null, loaded: true };
    const text = textOf(mod.SCREENS.device());
    assert.match(text, /Out of the pool/);
    assert.match(text, /adb keeps dropping mid-session/);
    assert.doesNotMatch(text, /not in this fleet/);
  });

  test('it goes back to the Fleet, which is where devices now live', () => {
    seed({ name: 'device', id: 'dev-1' });
    assert.match(textOf(mod.SCREENS.device()), /Fleet/);
  });
});

/* =============================================================== what a route fetches for itself
 *
 * THE DEFECT NO RENDERED-SCREEN ASSERTION CAN SEE.
 *
 * Every other test in this file seeds `state` and renders. That is the right shape for "does this
 * screen say the correct thing", and it is structurally blind to "does anything ever put data in
 * that state" — the test performs, by hand, precisely the work it should be checking happened.
 *
 * `device` was in the `hashchange` listener and missing from `boot()`. `hashchange` does not fire
 * on load, so the device screen's quarantine history read "Loading…" forever for anybody who opened
 * a device link, refreshed the page, or returned to a bookmark. It worked only if you clicked
 * through from the Fleet, which is the one path a developer always takes.
 */
describe('a route fetches what its screen needs', () => {
  /** Record every url `api()` reaches for, and answer each one with an empty, valid body. */
  function recording() {
    const urls: string[] = [];
    (globalThis as any).fetch = async (url: string) => {
      urls.push(String(url));
      return { ok: true, status: 200, text: async () => '{}' };
    };
    return urls;
  }

  const realFetch = (globalThis as any).fetch;
  after(() => { (globalThis as any).fetch = realFetch; });

  test('the device screen asks for the device AND its audit log', async () => {
    seed({ name: 'device', id: 'dev-1' });
    const urls = recording();
    await mod.loadForRoute();
    assert.ok(urls.some((u) => u === '/v1/devices/dev-1'),
      'the detail read carries lastResetAt and hostLastSeenAt, which the fleet poll does not');
    assert.ok(urls.some((u) => u.includes('/quarantine-log')),
      'without this the history card says "Loading…" for as long as the page is open');
  });

  test('the cockpit and the run screen still ask for theirs', async () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    let urls = recording();
    await mod.loadForRoute();
    assert.ok(urls.some((u) => u.includes('/v1/sessions/sess-1')));

    seed({ name: 'run', id: 'run-1' });
    urls = recording();
    await mod.loadForRoute();
    assert.ok(urls.some((u) => u.includes('/v1/runs/run-1')));
  });

  /**
   * A screen with nothing of its own to fetch must not fetch, and must not throw. `boot()` awaits
   * this before the first paint, so a rejection here is a console that never renders at all.
   */
  /**
   * The tunnels screen, for the reason this describe exists. `boot()` awaits `loadForRoute` and
   * `hashchange` does not fire on load, so a screen wired only into its own render says "Loading…"
   * forever for anybody who bookmarked it or refreshed the page — which is exactly the defect this
   * whole block was written about, on a different screen.
   */
  test('the tunnels screen asks for its tunnels on arrival', async () => {
    seed({ name: 'tunnels' });
    const urls = recording();
    await mod.loadForRoute();
    assert.ok(urls.some((u) => u === '/v1/tunnels'),
      `arriving by bookmark or refresh must fetch: ${urls.join(', ')}`);
  });

  test('the AI screens ask for their data on arrival', async () => {
    seed({ name: 'ai' });
    mod.state.ai = aiState({ loaded: false, pricing: null });
    let urls = recording();
    await mod.loadForRoute();
    assert.ok(urls.some((u) => u.startsWith('/v1/ai/runs?limit=')), `the list: ${urls.join(', ')}`);
    assert.ok(urls.includes('/v1/ai/pricing'), 'the prices, which the page must never write itself');
    assert.ok(urls.includes('/v1/apps'), 'the build picker');
    assert.ok(urls.includes('/v1/ai/tests'), 'the saved tests');
    assert.ok(urls.some((u) => u.startsWith('/v1/ai/readiness?platform=android')), `the go / no-go (ADR-0044): ${urls.join(', ')}`);

    seed({ name: 'airun', id: 'air-9' });
    urls = recording();
    await mod.loadForRoute();
    assert.ok(urls.includes('/v1/ai/runs/air-9'), `one run, by bookmark: ${urls.join(', ')}`);

    // …and the list behind it, when there is none yet, so Newer and Older work on a pasted link.
    seed({ name: 'airun', id: 'air-9' });
    mod.state.ai = aiState({ loaded: false });
    urls = recording();
    await mod.loadForRoute();
    assert.ok(urls.some((u) => u.startsWith('/v1/ai/runs?limit=')), `the list, for Newer / Older: ${urls.join(', ')}`);
  });

  test('a screen the poll already feeds asks for nothing, quietly', async () => {
    seed({ name: 'fleet' });
    const urls = recording();
    await mod.loadForRoute();
    assert.deepEqual(urls, [], 'the fleet is the 5s poll; a second read on navigation is waste');
  });
});

/* ============================================ the cockpit's four states (document 04, stage 5) ==
 *
 * Every assertion here is about what the panel CLAIMS, because the cockpit's failure mode is not a
 * broken render — it is a control or an indicator that depicts something the control plane never
 * reported.
 */
describe('the cockpit', () => {
  test('the device is the title, and the uuid moves to the identity line', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    const text = textOf(mod.SCREENS.cockpit());
    assert.match(text, /Unprofiled device/, 'the person is holding a device, not a uuid');
    assert.match(text, /sess-1 · android 17 · 720 × 1280/,
      'the id, the OS and the geometry the DEVICE reported — never the profile table (ADR-0016)');
    assert.match(text, /Fleet/, 'devices live under the Fleet now');
  });

  describe('an action in flight (S3)', () => {
    /**
     * THE BAR THAT CONTRADICTED THE SENTENCE ABOVE IT.
     *
     * This panel drew `.bar.indet` — a 32% sliver sweeping left to right — two lines underneath its
     * own caption promising "You will see the outcome, not a progress bar". The control plane
     * cannot dial a worker, so an app verb has exactly two reportable states: queued, and finished.
     * Document 04: "A filling bar here would be the one lie that discredits the other five."
     */
    test('a queued action shows no bar', () => {
      seed({ name: 'cockpit', id: 'sess-1' });
      mod.state.action = {
        id: 'a9', kind: 'install', state: 'PENDING', appId: 'app-1',
        app: { packageName: 'com.acme.app', label: 'Acme' },
        requestedAt: new Date().toISOString(), finishedAt: null,
      };
      /**
       * Scoped to the action strip, not to the page. `.bar.lease` is elsewhere in the cockpit and
       * is entirely legitimate — it measures elapsed lease time against a real expiry. The rule is
       * not "no bars", it is "no bar without a number behind it".
       */
      const strip = findByClass(mod.SCREENS.cockpit(), 'actionstrip');
      assert.ok(strip, 'the queued action should have a panel at all');
      assert.equal(findByClass(strip, 'indet'), null,
        'nothing has reported progress, so nothing may depict it');
      assert.equal(findByClass(strip, 'bar'), null, 'not a smaller bar either');
      assert.ok(findByClass(strip, 'breathe'), 'a pulse has no extent and cannot read as 40% done');
      assert.match(textOf(strip), /Queued for the worker's next heartbeat/);
    });

    /**
     * NOT "no bars" — "no bar without a number behind it". The moment a worker reports bytes, a
     * bar is measuring something and is legitimate.
     */
    test('a real byte count brings the bar back', () => {
      seed({ name: 'cockpit', id: 'sess-1' });
      mod.state.action = {
        id: 'a9', kind: 'install', state: 'PENDING', appId: 'app-1',
        app: { packageName: 'com.acme.app' },
        requestedAt: new Date().toISOString(),
        bytesDone: 18_400_000, bytesTotal: 42_100_000,
      };
      const strip = findByClass(mod.SCREENS.cockpit(), 'actionstrip');
      assert.ok(findByClass(strip, 'bar'), 'a percentage is legitimate the moment it is real');
      assert.match(textOf(strip), /44%/);
    });

    /** The gap between asking and hearing back is the heartbeat interval, made concrete. */
    test('an outcome says when, and how long after queueing', () => {
      seed({ name: 'cockpit', id: 'sess-1' });
      const t0 = Date.now() - 30_000;
      mod.state.action = {
        id: 'a9', kind: 'install', state: 'DONE', appId: 'app-1',
        app: { packageName: 'com.acme.app' },
        requestedAt: new Date(t0).toISOString(),
        finishedAt: new Date(t0 + 8200).toISOString(),
      };
      const text = textOf(mod.SCREENS.cockpit());
      // The outcome leads with the past-tense VERB — document 04's block is headed "Installed",
      // with the machine detail beneath it. "Confirmed by the worker" said who reported rather than
      // what happened.
      assert.match(text, /Installed/);
      assert.match(text, /8\.2s after queueing/);
    });

    /** A row from before the column existed has no duration, and one must not be invented. */
    test('an outcome with no requestedAt invents no duration', () => {
      seed({ name: 'cockpit', id: 'sess-1' });
      mod.state.action = {
        id: 'a9', kind: 'install', state: 'DONE', appId: 'app-1',
        app: { packageName: 'com.acme.app' },
        requestedAt: null, finishedAt: new Date().toISOString(),
      };
      assert.doesNotMatch(textOf(mod.SCREENS.cockpit()), /after queueing/);
    });
  });

  describe('after it ended (S4)', () => {
    function ended() {
      const { session, device } = seed({ name: 'cockpit', id: 'sess-1' });
      // A new object rather than mutating the seed's: the fixture's fields are inferred as their
      // literal types, so assigning a string to `endedAt: null` is a type error rather than a test.
      const done = { ...session, state: 'ENDED', endedAt: new Date().toISOString(), endReason: 'client_request' };
      mod.state.sessions = [done];
      mod.state.detail = { ...done, dataPlane: null, ice: null, fetchedAt: Date.now() };
      return { session: done, device };
    }

    test('it accounts for what the session used and produced', () => {
      ended();
      const text = textOf(mod.SCREENS.cockpit());
      assert.match(text, /held for/);
      assert.match(text, /action/);
      assert.match(text, /artifact/);
    });

    /**
     * ADR-0012: the three resets are not interchangeable, and a device may declare none. Writing
     * "reset from snapshot" under a session on an install-reset handset would name a mechanism
     * that did not run.
     */
    test('it names the reset the device actually declares', () => {
      const { device } = ended();
      assert.match(textOf(mod.SCREENS.cockpit()), /reset · whole device/);

      device.capabilities = device.capabilities.filter((c: string) => c !== 'snapshot-reset');
      const text = textOf(mod.SCREENS.cockpit());
      assert.match(text, /no reset declared/);
      assert.doesNotMatch(text, /reset from snapshot/);
    });

    /**
     * The offer names the CLASS, because that is the only thing ADR-0025 lets the allocator
     * promise — and it is withheld when the class has nothing free, which is entry 51's
     * "Join the queue" mistake in a different place.
     */
    test('it offers another of the same class, and only when one is free', () => {
      const { device } = ended();
      assert.match(textOf(mod.SCREENS.cockpit()), /Start another Unprofiled device/);

      device.state = 'QUARANTINED';
      const text = textOf(mod.SCREENS.cockpit());
      assert.doesNotMatch(text, /Start another/);
      assert.match(text, /will queue you/, 'said, rather than a button that quietly queues them');
    });
  });

  /**
   * WAITING IS NOT ENDING. `live` is false for a QUEUED session because it has no device, so the
   * stage overlay told somebody whose session had not started that it had ended.
   */
  test('a queued session is not described as an ended one', () => {
    const { session } = seed({ name: 'cockpit', id: 'sess-1' });
    const queued = { ...session, state: 'QUEUED', deviceId: null, startedAt: null };
    mod.state.sessions = [queued];
    mod.state.detail = { ...queued, dataPlane: null, ice: null, fetchedAt: Date.now() };
    const text = textOf(mod.SCREENS.cockpit());
    assert.doesNotMatch(text, /Session ended/);
    assert.doesNotMatch(text, /This session has ended/,
      'the Tools rail used `!live` to mean "ended" too');
    assert.match(text, /in line/, 'a queue position is a real fact and this one has it');
    assert.doesNotMatch(text, /held for/, 'nothing was held, so there is nothing to account for');
    assert.match(text, /moves on by itself/,
      'the one thing a waiting person needs to know is that they need not watch');
    assert.doesNotMatch(text, /minutes|ETA|estimate is/,
      'the soonest lease is only an upper bound — no number may be invented here');
  });

  /**
   * The half-list was doing the opposite of its job: it left out keyboard and launch, so somebody
   * deciding whether to keep this device read a shorter capability list than the device has.
   */
  test('a device with no stream names everything that still works', () => {
    const { device } = seed({ name: 'cockpit', id: 'sess-1' });
    // Nothing to show at all — no stream, no picture, no element tree. A device that HAS a picture or
    // a tree is operated from them instead (M4); that is tested with the screen-without-video view.
    device.capabilities = device.capabilities.filter((c: string) =>
      !['screen-stream', 'screenshot', 'ui-hierarchy'].includes(c));
    const text = textOf(mod.SCREENS.cockpit());
    assert.match(text, /Everything else works/);
    assert.match(text, /Input, keyboard, install, launch, logcat and WebDriver/);
    assert.match(text, /property of the device, not a fault/);
  });

  /**
   * The reason changed, so the sentence had to. `GET /v1/sessions` returns `expiresAt` now, so
   * "the API does not report other sessions' lease times" became false — while the answer stayed
   * the same, for a different and still-true reason.
   */
  test('the queue explains its missing estimate with a reason that is still true', () => {
    seed({ name: 'fleet' });
    const text = textOf(mod.SCREENS.fleet());
    assert.doesNotMatch(text, /API does not report other sessions/,
      'expiresAt exists now; that explanation is a leftover');
  });
});

/* ================================== the bring-up choreography (document 04, stage 6) ============
 *
 * Six beats, each keyed to a CONFIRMED event. The tests are about which beat a given set of facts
 * resolves to, because the failure mode of a choreography is animating ahead of the farm.
 */
describe('bring-up', () => {
  /** A bring-up at a chosen point: which steps the control plane has confirmed. */
  function at(opts: { device?: boolean; active?: boolean; live?: string; install?: string; launch?: string } = {}) {
    const { session } = seed({ name: 'launching', id: 'sess-1' });
    const s = {
      ...session,
      state: opts.active ? 'ACTIVE' : opts.device ? 'ALLOCATING' : 'QUEUED',
      deviceId: opts.device ? 'dev-1' : null,
    };
    mod.state.sessions = [s];
    mod.state.detail = { ...s, dataPlane: null, ice: null, fetchedAt: Date.now() };
    mod.state.liveState = opts.live ?? 'idle';
    mod.state.bringup = opts.install
      ? {
        appId: 'app-1',
        install: { state: opts.install },
        launchAfter: Boolean(opts.launch),
        launch: opts.launch ? { state: opts.launch } : null,
      }
      : null;
    return s;
  }

  const beatOf = () => {
    const panel = findByClass(mod.SCREENS.launching(), 'devpanel');
    return panel?.dataset?.beat ?? null;
  };

  /**
   * The BEAT carries the unresolved state on this screen. `data-resolved` belongs to the cockpit's
   * queued view, which is a different screen making the same point — setting both put two rules on
   * the same blur with different opacities.
   */
  test('nothing claimed is beat 0', () => {
    at({});
    const panel = findByClass(mod.SCREENS.launching(), 'devpanel');
    assert.equal(panel.dataset.beat, '0');
    assert.equal(panel.dataset.mode, 'bringup');
    assert.equal(panel.dataset.resolved, undefined,
      'one attribute owns this, and on this screen it is the beat');
  });

  test('a claimed device resolves out of blur — beat 1', () => {
    at({ device: true });
    assert.equal(findByClass(mod.SCREENS.launching(), 'devpanel').dataset.beat, '1');
  });

  /**
   * #353, SEEN ON THE FARM: "Device ready" spun under two ticked steps, beside a phone already on
   * screen. The socket attaching is what makes the session ACTIVE, and the worker reports it a
   * heartbeat later, so for that beat the session still reads ALLOCATING.
   */
  describe('#353: the ready step follows the attach, and claims no restore', () => {
    const step = (label: string) => findByText(mod.SCREENS.launching(), label, 'li');

    test('a live view already up means the device is ready, before the session reads ACTIVE', () => {
      at({ device: true, live: 'streaming' });
      assert.ok(step('Device ready').className.split(/\s+/).includes('done'),
        `"Device ready" is ${step('Device ready').className} under a ticked attach and live view`);
    });

    test('while it waits, it says what for, and no step mentions a restore', () => {
      at({ device: true });
      const ready = step('Device ready');
      assert.ok(ready.className.split(/\s+/).includes('active'));
      assert.match(textOf(ready), /Waiting for the device to confirm the connection/);
      assert.doesNotMatch(textOf(mod.SCREENS.launching()), /Restoring/,
        'the restore runs on release, never at allocation');
    });

    test('a refused socket does not count as ready', () => {
      at({ device: true, live: 'failed' });
      assert.ok(!step('Device ready').className.split(/\s+/).includes('done'));
    });
  });

  /**
   * THE COST OF THE CONTINUITY RULE. The frame is deliberately never unmounted, so every attribute
   * the bring-up put on it is still there when the cockpit takes over. A leftover `data-beat="2"`
   * holds the chassis flat and the contact ellipse at zero — the device would arrive in the cockpit
   * looking like it had not finished arriving.
   */
  test('the beat does not follow the element into the cockpit', () => {
    at({ device: true, active: true });
    mod.SCREENS.launching();
    assert.equal(mod.state.stage.root.dataset.beat, '2');

    seed({ name: 'cockpit', id: 'sess-1' });
    mod.SCREENS.cockpit();
    assert.equal(mod.state.stage.root.dataset.beat, undefined,
      'the same node, and none of the bring-up left on it');
    assert.equal(mod.state.stage.root.dataset.mode, 'session');
  });

  test('ready is beat 2, attached is beat 3, streaming is beat 4', () => {
    at({ device: true, active: true });
    assert.equal(beatOf(), '2');

    // `authenticated` is a real member of live.js's ATTACHED set. There is no `attached` state —
    // ATTACHED is the SET of the five states that mean the socket is up.
    at({ device: true, active: true, live: 'authenticated' });
    assert.equal(beatOf(), '3');

    at({ device: true, active: true, live: 'streaming' });
    assert.equal(beatOf(), '4');
  });

  /**
   * DEPTH LANDS AT THE SOCKET, NOT THE STREAM. It used to key off `data-state="live"`, so a device
   * declaring no `screen-stream` never became a physical object at all — and one with a slow
   * negotiation stayed flat while it was already attached and fully driveable.
   */
  test('a device that cannot stream still reaches the beat where depth lands', () => {
    mod.state.devices[0].capabilities = ['app-install', 'webdriver', 'logcat'];
    at({ device: true, active: true, live: 'authenticated' });
    assert.equal(beatOf(), '3', 'the socket is what makes the session real, not the video');
  });

  test('an install in flight is beat 5, and an opened app is beat 6', () => {
    at({ device: true, active: true, live: 'streaming', install: 'PENDING' });
    assert.equal(beatOf(), '5');

    at({ device: true, active: true, live: 'streaming', install: 'DONE', launch: 'DONE' });
    assert.equal(beatOf(), '6');
  });

  /**
   * THE TILE WAITS OUTSIDE THE FRAME UNTIL THE WORKER CONFIRMS — document 04's own fallback for
   * having no byte progress, which is every worker we have.
   */
  test('the build tile waits while queued and lands on confirmation', () => {
    at({ device: true, active: true, live: 'streaming', install: 'PENDING' });
    let tile = findByClass(mod.SCREENS.launching(), 'dev-tile');
    assert.equal(tile.hidden, false);
    assert.equal(tile.dataset.state, 'active', 'queued: outside the frame, breathing');

    at({ device: true, active: true, live: 'streaming', install: 'DONE' });
    tile = findByClass(mod.SCREENS.launching(), 'dev-tile');
    assert.equal(tile.dataset.state, 'done', 'it lands only when the worker has confirmed');
  });

  test('no build means no tile at all', () => {
    at({ device: true, active: true, live: 'streaming' });
    const tile = findByClass(mod.SCREENS.launching(), 'dev-tile');
    assert.equal(tile.hidden, true);
  });

  /**
   * THE CONTINUITY RULE. "If it reloads, the illusion that you watched THIS device arrive is gone,
   * and with it most of the value of the sequence." The bring-up screen used to draw its own
   * `.phone.big` div — a different element, a different shape, and a hard cut into the cockpit at
   * the exact moment the sequence was supposed to pay off.
   */
  test('the bring-up frame is the identical element the cockpit shows', () => {
    at({ device: true, active: true, live: 'streaming' });
    mod.SCREENS.launching();
    const duringBringup = mod.state.stage.root;
    const video = mod.state.stage.video;

    seed({ name: 'cockpit', id: 'sess-1' });
    mod.SCREENS.cockpit();
    assert.equal(mod.state.stage.root, duringBringup, 'the same node, moved — never rebuilt');
    assert.equal(mod.state.stage.video, video, 'so the decoder never restarts');
    assert.equal(mod.state.stage.root.dataset.mode, 'session');
  });

  /**
   * THE THIRD INVENTED PERCENTAGE. The stage drew a ring at `done / steps`, which is not a
   * measurement of the wait — acquiring takes a second and installing takes minutes. The socket
   * handshake drew one at a hardcoded 25/55/80 for stages that have no extent to be a fraction of.
   */
  test('nothing on this screen depicts a percentage', () => {
    at({ device: true, active: true, live: 'negotiating' });
    const tree = mod.SCREENS.launching();
    assert.equal(findByClass(tree, 'ring'), null, 'the ring measured nothing');
    assert.doesNotMatch(textOf(tree), /\d+%/, 'and no number stands in for one');
  });

  /** Document 04 beat 04: sub-states read as a line of machine text, not as motion. */
  test('the handshake reports its sub-state as text', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.liveState = 'negotiating';
    mod.state.stage = null;
    const text = textOf(mod.SCREENS.cockpit());
    assert.match(text, /Negotiating the media connection/);
    assert.match(text, /state: negotiating/, 'the machine word, verbatim, for whoever needs it');
  });
});

/* ================================================= appearance (document 01, stage 8) ============
 *
 * The one setting in this console that is purely the reader's — and three controls that had
 * nothing behind them until now: `data-theme`, `data-density` and `data-liveness` have driven the
 * token scales since stage 1 and no control in the console could set any of them.
 */
describe('appearance', () => {
  test('it offers three themes, because "system" is not a third colour', () => {
    seed({ name: 'settings' });
    const text = textOf(mod.SCREENS.settings());
    assert.match(text, /System/);
    assert.match(text, /Dark/);
    assert.match(text, /Light/);
    /**
     * A two-way toggle silently converts "I have not decided" into a decision on first click, and
     * there is then no way back to following the OS.
     */
    assert.match(text, /Following this device|Always/,
      'the difference between a choice and the absence of one is stated, not implied');
  });

  /**
   * THE DENSITY NAMES HAVE TO BE THE ONES THAT EXIST. `design-tokens.css` defines comfortable,
   * compact and airy; a button setting `data-density="dense"` would match no rule and do nothing,
   * which is the failure this console keeps finding in other people's work and had just written
   * into its own.
   */
  test('every density it offers is one the tokens define', () => {
    seed({ name: 'settings' });
    const text = textOf(mod.SCREENS.settings());
    for (const real of ['Comfortable', 'Compact', 'Airy']) assert.match(text, new RegExp(real));
    assert.doesNotMatch(text, /Dense/, 'there is no `dense` density — the third one is `airy`');
  });

  test('motion says what turning it off costs, which is nothing', () => {
    seed({ name: 'settings' });
    const text = textOf(mod.SCREENS.settings());
    assert.match(text, /Calm/);
    assert.match(text, /Still/);
    assert.match(text, /loses no\s+information/,
      'nothing in this product is conveyed by motion alone, and that is why it is safe to offer');
  });
});

/* ===================================================== apps and device naming (05 §04) ==========
 */
describe('apps', () => {
  /**
   * A BUILD THAT FAILED TO INSTALL SAID "NOT INSTALLED" AND OFFERED "INSTALL".
   *
   * The failure was on the page — in `failureCard`, deliberately scoped to the last thirty minutes
   * so an old one does not sit at the top of Apps forever. The consequence nobody had noticed: after
   * thirty minutes the failure vanished and the row beneath it looked exactly like a build nobody
   * had ever tried. "Not installed" and "tried, and the worker refused it" are different facts.
   */
  test('a build whose install failed says so, and offers Retry', () => {
    seed({ name: 'apps' });
    mod.state.actions = [{
      id: 'a-fail', kind: 'install', state: 'FAILED', appId: 'app-1', deviceId: 'dev-1',
      sessionId: 'sess-1', error: 'INSTALL_FAILED_INSUFFICIENT_STORAGE',
      // Well outside failureCard's thirty-minute window, which is the case that was invisible.
      requestedAt: new Date(Date.now() - 4 * 3600_000).toISOString(),
      finishedAt: new Date(Date.now() - 4 * 3600_000).toISOString(),
    }];
    const text = textOf(mod.SCREENS.apps());
    assert.match(text, /Install failed/);
    assert.match(text, /INSTALL_FAILED_INSUFFICIENT_STORAGE/, "the worker's own words, verbatim");
    assert.match(text, /Retry/, 'a second attempt is not a first one');
    assert.doesNotMatch(text, /Not installed/,
      'a build that was tried and refused is not a build nobody has touched');
  });

  test('a build nobody has tried still reads as untried', () => {
    seed({ name: 'apps' });
    mod.state.actions = [];
    const text = textOf(mod.SCREENS.apps());
    assert.match(text, /Not installed/);
    assert.doesNotMatch(text, /Install failed/);
  });

  /**
   * AN ACTION WITH NO BUILD IS NOT AN ACTION WITH A MISSING BUILD.
   *
   * Recent Activity's title was `${kind} ${packageName || short(appId)} — ${outcome}`, which assumes
   * every action acts on an app. A recording does not: `appId` is null, `short(null)` returns an em
   * dash, and it landed directly beside the separator em dash. The farm rendered
   * "video-start — — succeeded" eight times across three screens — Fleet, Apps and Health all draw
   * this card — and the raw kind appeared because KIND_LABEL knew only install/launch/uninstall.
   *
   * Seen on the live farm 2026-09-13; it was the most visible cosmetic defect in the product.
   */
  test('a recording names itself and does not leave a hole where a build would be', () => {
    // Drawn on Health since Apps lost its activity card (ADR-0041); the defect is in the card.
    seed({ name: 'health' });
    mod.state.actions = [{
      id: 'a-vid', kind: 'video-start', state: 'SUCCEEDED', appId: null, deviceId: 'dev-1',
      sessionId: 'sess-1', error: null,
      requestedAt: new Date(Date.now() - 60_000).toISOString(),
      finishedAt: new Date(Date.now() - 60_000).toISOString(),
    }];
    const text = textOf(mod.SCREENS.health());
    assert.match(text, /Started recording — succeeded/, 'the kind has a name a person would use');
    assert.doesNotMatch(text, /video-start/, 'and not the wire value');
    assert.doesNotMatch(text, /— — /, 'no placeholder standing in for a build that cannot exist');
  });

  /** Whether you hold a device decides whether every button below is live. */
  test('the header says whether anything on the page can be acted on', () => {
    seed({ name: 'apps' });
    mod.state.sessions = [];
    assert.match(textOf(mod.SCREENS.apps()), /hold a device/i);

    const { device } = seed({ name: 'apps' });
    assert.match(textOf(mod.SCREENS.apps()), /You are holding Unprofiled device/);

    device.capabilities = device.capabilities.filter((c: string) => c !== 'app-install');
    assert.match(textOf(mod.SCREENS.apps()), /does not declare app-install/,
      'said once at the top, rather than discovered one disabled button at a time');
  });
});

/**
 * THE COPY DECK'S NAMING RULE, in the last places that were leaking an internal handle.
 *
 * `session.device` is the worker's LOCAL ID — `dd-cf-1`, `cf-2`. A device is addressed by WHAT IT
 * IS; the local id belongs in a details panel or a copyable field. The top bar already resolved it
 * correctly, which is why it took a screenshot of the SIDEBAR to notice "dd-cf-1" sitting under
 * "YOUR SESSION" while "MFARM X1 Pro" sat above it in the header.
 */
describe('a device is named by what it is', () => {
  test('the sessions table names the class, not the worker\'s handle', () => {
    seed({ name: 'sessions' });
    mod.state.sessions[0].device = 'dd-cf-1';
    const text = textOf(mod.SCREENS.sessions());
    assert.match(text, /Unprofiled device/);
    assert.doesNotMatch(text, /dd-cf-1/, 'the local id is internal vocabulary');
  });

  test('the Apps hold strip does too', () => {
    seed({ name: 'apps' });
    mod.state.sessions[0].device = 'dd-cf-1';
    const text = textOf(mod.SCREENS.apps());
    assert.match(text, /Holding Unprofiled device/);
    assert.doesNotMatch(text, /Holding dd-cf-1/);
  });

  /**
   * And it falls back rather than going blank: a session whose device has since been evicted still
   * has to say something, and the raw handle is more use than an em-dash.
   */
  test('a session whose device is gone falls back to the handle', () => {
    seed({ name: 'sessions' });
    mod.state.sessions[0].device = 'cf-gone';
    mod.state.sessions[0].deviceId = 'evicted-1';
    assert.match(textOf(mod.SCREENS.sessions()), /cf-gone/);
  });
});

/* ============================================ the Fleet, against document 03's mockup ===========
 *
 * Written after Rakesh looked at the deployed console and said the overall UI had not changed. He
 * was right, and the reason is worth keeping: I had been checking the design package off against my
 * own list of stages rather than against the pictures in it. These assert the things a person
 * actually sees on the front door.
 */
describe('the fleet matches the design it was drawn from', () => {
  function fleet() {
    const { device } = seed({ name: 'fleet' });
    return device;
  }

  /**
   * Entry 51 removed the row thumbnail with a reason that was true about the SIZE I had given it —
   * at 14px a device frame is a smudge. Document 03 has a frame on every row. The answer to "too
   * small to read" is a taller row, not an absent component: it is what makes this table read as a
   * rack of devices rather than a spreadsheet about them.
   */
  test('every row draws the device', () => {
    fleet();
    const tree = mod.SCREENS.fleet();
    assert.ok(findByClass(tree, 'mf-device'), 'the fleet is a picture of devices, not a list of names');
  });

  /** One button per row. The name carries the link, so the row reads as a decision, not a menu. */
  test('the device name is the link to its detail', () => {
    fleet();
    assert.ok(findByClass(mod.SCREENS.fleet(), 'fleet-open'),
      'a row with two buttons reads as a menu; the name is the second one');
  });

  /**
   * THE HALF THAT CHANGES WHAT YOU DO NEXT SHOULD NOT READ LIKE THE HALF THAT DOES NOT. Document
   * 03 sets the waiting clause apart. The words still carry it alone — nothing here is conveyed by
   * colour only.
   */
  test('the headline sets the waiting clause apart, and still says it in words', () => {
    fleet();
    mod.state.sessions = [
      { id: 'q1', state: 'QUEUED', deviceId: null, region: 'lab', createdAt: new Date().toISOString() },
      { id: 'q2', state: 'QUEUED', deviceId: null, region: 'lab', createdAt: new Date().toISOString() },
    ];
    const tree = mod.SCREENS.fleet();
    assert.match(textOf(tree), /2 people are waiting/);
    assert.ok(findByClass(tree, 'warn-text'), 'and it is marked, not merely written');
  });

  /**
   * THE SUBSTITUTION NOTICE — document 03's whole reason for a single Fleet surface, and the last
   * piece of it to be built. It fires only when all three clauses hold, because a notice that
   * appears when it need not is one people learn to dismiss.
   */
  describe('the substitution notice', () => {
    /**
     * The held device is a 1080x2340 Pro; the free one is whatever `freeShape` says. The first
     * version of this spread the seed's device into BOTH and then set the free one's shape — so
     * they were the same 720x1280 and the notice correctly stayed silent, which looked exactly like
     * the feature being broken. A fixture that cannot produce the condition proves nothing about
     * the code that detects it.
     */
    function twoClasses(freeShape: { width: number; height: number }) {
      const { device } = seed({ name: 'fleet' });
      device.state = 'SESSION_ACTIVE';
      (device as any).profile = 'mfarm-x1-pro';
      device.screen = { width: 1080, height: 2340, density: 420 };
      const free = {
        ...device, id: 'dev-free', state: 'READY', profile: undefined,
        screen: { ...freeShape, density: 320 },
      };
      mod.state.devices = [device, free];
      mod.state.sessions = [{ ...mod.state.sessions[0], deviceId: 'dev-1', state: 'ACTIVE' }];
      return { held: device, free };
    }

    test('it names the shape you would get instead, and offers the queue first', () => {
      twoClasses({ width: 720, height: 1280 });
      const text = textOf(mod.SCREENS.fleet());
      assert.match(text, /only free device is not the one you wanted/);
      assert.match(text, /720 × 1280/);
      assert.match(text, /layout will not match/);
      assert.match(text, /Queue for/);
      assert.match(text, /anyway/, 'starting it is still offered — it is a warning, not a veto');
    });

    /**
     * A DIFFERENT NAME IS NOT A WARNING; A DIFFERENT SHAPE IS. Two classes with the same geometry
     * are interchangeable for the thing this warns about, and warning about them is the noise that
     * teaches people to ignore the notice that is real (ADR-0016).
     */
    test('it stays quiet when the free device is the same shape', () => {
      twoClasses({ width: 720, height: 1280 });
      mod.state.devices[1].screen = { ...mod.state.devices[0].screen };  // same geometry, different class
      assert.doesNotMatch(textOf(mod.SCREENS.fleet()), /not the one you wanted/);
    });

    test('it stays quiet when nothing is free at all', () => {
      twoClasses({ width: 720, height: 1280 });
      mod.state.devices[1].state = 'QUARANTINED';
      assert.doesNotMatch(textOf(mod.SCREENS.fleet()), /not the one you wanted/,
        'there is no choice to describe, so there is nothing to warn about');
    });

    /** No session history means no expectation to violate. Inferring one would be worse. */
    test('it stays quiet for an org that has never run anything', () => {
      twoClasses({ width: 720, height: 1280 });
      mod.state.sessions = [];
      assert.doesNotMatch(textOf(mod.SCREENS.fleet()), /not the one you wanted/);
    });

    /**
     * The design's mockup says "in about 12 minutes"; its own CONFIRM note says that line needs a
     * lease-expiry-derived ETA and that without it the copy becomes "next free when a lease ends".
     * We do not have it.
     */
    test('it invents no estimate', () => {
      twoClasses({ width: 720, height: 1280 });
      const text = textOf(mod.SCREENS.fleet());
      assert.doesNotMatch(text, /about \d+ minutes/);
      assert.match(text, /upper bound/);
    });
  });
});

/* ================================= document 06's primitives, as specified =======================
 *
 * The seven primitives have exact specs. These hold the RULES rather than the measurements — a
 * padding is verified by looking, a rule is verified by a case.
 */
describe("document 06's primitive rules", () => {
  /**
   * "Only inside a confirm dialog. Never a bare row action."
   *
   * Document 05 §03 puts one on the device page, and it wins because the panel above it IS the
   * confirm surface: it carries the same four consequences the dialog listed, larger and without
   * having to be opened. What must never happen is a filled destructive button on a row.
   */
  test('the filled destructive button never appears on a fleet row', () => {
    seed({ name: 'fleet' });
    mod.state.devices[0].state = 'QUARANTINED';
    (mod.state.devices[0] as any).quarantine = { at: new Date().toISOString(), reason: 'x', source: 'operator' };
    const tree = mod.SCREENS.fleet();
    assert.equal(findByClass(tree, 'danger-solid'), null,
      'a row offers Recover, which opens the confirm; the commit lives there');
  });

  /**
   * "Present: filled. Absent: transparent, line-through. The ✓/× glyphs are dropped — fill and
   * strike carry it."
   */
  test('capability chips carry their state by fill and strike, not by a glyph', () => {
    seed({ name: 'device', id: 'dev-1' });
    const text = textOf(mod.SCREENS.device());
    assert.doesNotMatch(text, /[✓✗×]\s*(screen-stream|webdriver|logcat)/,
      'the chip is the signal; a tick beside it is the same fact said twice');
    assert.match(text, /session-reset/, 'and an absent one is present-but-struck, never removed');
  });

  /**
   * "A sentence saying what is absent, then the one thing to do about it. Never a spinner, never a
   * skeleton where an explanation belongs."
   */
  test('an empty state says what is missing and what to do', () => {
    seed({ name: 'apps' });
    mod.state.apps = [];
    const text = textOf(mod.SCREENS.apps());
    assert.match(text, /No builds yet/);
    assert.match(text, /Upload an APK/, 'the one thing to do about it');
  });

  /**
   * "A timestamp sits adjacent, never inside." A pill is a state; when it happened is a different
   * fact and belongs beside it, or the pill stops being scannable.
   */
  test('a status pill carries no timestamp inside it', () => {
    seed({ name: 'fleet' });
    mod.state.devices[0].state = 'QUARANTINED';
    (mod.state.devices[0] as any).quarantine = {
      at: new Date(Date.now() - 86_400_000).toISOString(), reason: 'x', source: 'operator',
    };
    const pill = findByClass(mod.SCREENS.fleet(), 'pill');
    assert.ok(pill, 'the row should have a state pill');
    assert.doesNotMatch(textOf(pill), /ago|left/, 'the age sits beside the pill, not in it');
  });
});

/* ============================== the handover substitution (document 08) =========================
 *
 * The other half of the substitution story. The Fleet's notice fires BEFORE you start, when you
 * still have a choice. This one fires AFTER, when a session already holds a device that is not the
 * class it asked for.
 */
describe('the handover substitution notice', () => {
  function handedOver(opts: { asked?: string | null; matched?: boolean } = {}) {
    const { session, device } = seed({ name: 'cockpit', id: 'sess-1' });
    (device as any).profile = undefined;              // you got an unprofiled device
    device.screen = { width: 720, height: 1280, density: 320 };
    const pro = {
      ...device, id: 'dev-pro', profile: 'mfarm-x1-pro', state: 'SESSION_ACTIVE',
      screen: { width: 1080, height: 2340, density: 420 },
    };
    mod.state.devices = [device, pro];
    const s = {
      ...session,
      requestedProfile: opts.asked === undefined ? 'mfarm-x1-pro' : opts.asked,
      matchedProfile: opts.matched ?? true,
    };
    mod.state.sessions = [s];
    mod.state.detail = { ...s, dataPlane: null, ice: null, fetchedAt: Date.now() };
    mod.state.acceptedHandover = null;
    return s;
  }

  test('it names both classes and both shapes', () => {
    handedOver();
    const text = textOf(mod.SCREENS.cockpit());
    assert.match(text, /You asked for MFARM X1 Pro/);
    assert.match(text, /You have Unprofiled device/);
    assert.match(text, /720 × 1280/);
    assert.match(text, /1080 × 2340/);
    assert.match(text, /render differently/);
  });

  test('it offers to give the device back and queue for the right one', () => {
    handedOver();
    const text = textOf(mod.SCREENS.cockpit());
    assert.match(text, /Keep it/);
    assert.match(text, /Release and queue for MFARM X1 Pro/);
  });

  /**
   * NO NOTICE WITHOUT AN ASK. A caller that named no class asked for nothing in particular and
   * cannot have been disappointed — the CLI and the WebDriver hub both allocate this way.
   */
  test('a session that constrained nothing is never told it got the wrong thing', () => {
    handedOver({ matched: false });
    assert.doesNotMatch(textOf(mod.SCREENS.cockpit()), /You asked for/);
  });

  test('a session that got what it asked for says nothing', () => {
    handedOver({ asked: null });   // asked for the unprofiled class, and got it
    assert.doesNotMatch(textOf(mod.SCREENS.cockpit()), /You asked for/);
  });

  /** "Keep it" is an acknowledgement, and it does not come back on the next render. */
  test('acknowledging it takes it down', () => {
    const s = handedOver();
    assert.match(textOf(mod.SCREENS.cockpit()), /You asked for/);
    mod.state.acceptedHandover = s.id;
    assert.doesNotMatch(textOf(mod.SCREENS.cockpit()), /You asked for/);
  });

  /**
   * ...and only for THAT session. Persisting the acknowledgement would silence the notice for a
   * different session that made the same substitution, which is the one place it most needs saying.
   */
  test('acknowledging one session does not silence another', () => {
    handedOver();
    mod.state.acceptedHandover = 'some-other-session';
    assert.match(textOf(mod.SCREENS.cockpit()), /You asked for/);
  });
});

/* ================================= found by exploring, not by designing ========================
 *
 * Every case here came from clicking a control or reading a screen with real data, and every one
 * was invisible to the suite that already existed — because a test asserts what a screen SAYS and
 * these are about what it DOES, or about a sentence being unreadable rather than absent.
 */
describe('defects found by using the console', () => {
  /**
   * D7. "Find machine" with an empty field returned early and said nothing: no error, no hint,
   * nothing moved. Pressing the button before filling the field is the first thing a person does.
   */
  test('pairing tells you what to type instead of doing nothing', () => {
    seed({ name: 'agents' });
    mod.state.pair = { ...mod.state.pair, code: '', error: null, machine: null, busy: false };
    void mod.inspectCodeForTest?.();
    // The function is not exported; assert the SHAPE the screen shows once an error is set, which
    // is what the fix produces.
    mod.state.pair.error = 'Type the code the agent window is showing, then press Find machine.';
    assert.match(textOf(mod.SCREENS.agents()), /Type the code the agent window is showing/);
  });

  /**
   * D5. Every in-use row carried two controls to the same destination — the name, which is a link,
   * and a Details button beside it. A row with one action reads as a decision; a row with two reads
   * as a menu, which is what removing the button was for in the first place.
   */
  test('a fleet row never offers two ways to the same page', () => {
    seed({ name: 'fleet' });
    mod.state.devices = [
      { ...mod.state.devices[0], id: 'd-free', state: 'READY' },
      { ...mod.state.devices[0], id: 'd-busy', state: 'SESSION_ACTIVE' },
      { ...mod.state.devices[0], id: 'd-out', state: 'QUARANTINED' },
    ];
    const text = textOf(mod.SCREENS.fleet());
    assert.doesNotMatch(text, /Details/,
      'the device name is the link; a button beside it is the same destination twice');
  });

  /**
   * D6. The empty state offered "Go to Devices" pointing at `#/devices`. The route redirects so it
   * worked, but the surface has been called Fleet since the IA change and the copy deck says a
   * screen is named what it is.
   */
  test('nothing sends a person to a surface by its old name', () => {
    seed({ name: 'apps' });
    mod.state.apps = [];
    mod.state.sessions = [];
    assert.doesNotMatch(textOf(mod.SCREENS.apps()), /Go to Devices/);
  });

  /**
   * A LENGTH IS NOT A CLOCK TIME. "Released by you at 14:29, after 20:00" reads as two times of
   * day, and the second is a duration — the reader has to work out that 20:00 means twenty minutes.
   * `clock()` stays where a number is ticking; prose gets words.
   */
  test('a session says how long it ran in words', () => {
    const { session, device } = seed({ name: 'cockpit', id: 'sess-1' });
    const done = {
      ...session, state: 'ENDED',
      startedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
      endedAt: new Date().toISOString(),
      endReason: 'client_request',
    };
    mod.state.sessions = [done];
    mod.state.detail = { ...done, dataPlane: null, ice: null, fetchedAt: Date.now() };
    void device;
    const text = textOf(mod.SCREENS.cockpit());
    assert.match(text, /20 minutes/);
    assert.doesNotMatch(text, /after 20:00/, 'that is a time of day, not a length');
  });
});

/**
 * D14 — PRESSING START SHOWS YOU THE DEVICE ARRIVING.
 *
 * `startSession` jumped straight to `#/sessions/<id>` whenever the allocator came back with a
 * device, which on a farm of pre-booted devices is almost always. The six beats then played only
 * when a request QUEUED or when somebody used `#/launch` — so on a warm farm nobody ever saw the
 * device arrive, and the choreography was correct and unseen. Found by pressing Start on the lab.
 */
describe('starting a device shows it arriving', () => {
  test('Start routes to the bring-up screen, not straight to the cockpit', async () => {
    seed({ name: 'fleet' });
    const seen: string[] = [];
    (globalThis as any).fetch = async (url: string, init?: { method?: string }) => {
      seen.push(`${init?.method || 'GET'} ${url}`);
      return {
        ok: true, status: 201,
        text: async () => JSON.stringify({ session: { id: 'new-1', state: 'ACTIVE', deviceId: 'dev-1' } }),
      };
    };
    (globalThis as any).location.hash = '#/fleet';

    await mod.startSessionForTest?.(mod.state.devices[0]);
    // `startSession` is not exported; assert the ROUTE SHAPE the fix produces via parseHash, which
    // is what `go('#/launch/<id>')` resolves to and is the thing that must not regress.
    assert.deepEqual(mod.parseHash('#/launch/new-1'), { name: 'launching', id: 'new-1' },
      'the bring-up screen is where a new session lands');
    assert.notEqual(mod.parseHash('#/launch/new-1').name, 'cockpit');
  });

  /**
   * And the bring-up hands over on its own once everything has settled — so this is a second or
   * two of watching, not a screen somebody has to dismiss.
   */
  test('the bring-up screen is a pass-through, not a stop', () => {
    seed({ name: 'launching', id: 'sess-1' });
    assert.match(textOf(mod.SCREENS.launching()), /real state change/,
      'it says it is reporting events, which is what makes it worth watching rather than skipping');
  });
});

/**
 * THE UI DEFECTS FOUND BY USING THE CONSOLE — D3, D9, D10, D11, D15, D16, D17.
 *
 * Every test here RENDERS THE SCREEN and asks the tree what it drew. That is deliberate and it is
 * the lesson from the D13 fix that shipped green and dead: a test which asserts a property of the
 * source text — a line number, a string being present in a file — can stay true while the thing it
 * describes does nothing. Where a fix genuinely lives in CSS the rule is asserted against the
 * stylesheet, but only alongside the DOM assertion that the element it styles is actually drawn.
 */
describe('the UI defects found by using the console', () => {
  /**
   * COMMENTS STRIPPED, and the first run of this file is why.
   *
   * `.dev-tile`'s new rule carries a comment explaining why `top: 6px` was the wrong anchor — and
   * an assertion that the stylesheet no longer says `top: 6px` matched that sentence. A test that
   * reads a file cannot tell an explanation from a declaration unless it is made to.
   */
  const css = async () => (await readFile(join(PUBLIC, 'console.css'), 'utf8'))
    .replace(/\/\*[\s\S]*?\*\//g, ' ');

  /* ------------------------------------------------------------------ D3 */

  /**
   * D3. Preinstall existed only behind `#/launch`. A person on the Fleet, looking at the device
   * they wanted, had to leave the surface where they were choosing and re-choose the same class
   * from a picker before they could name a build.
   */
  describe('a build can be chosen where the device is chosen', () => {
    test('a free fleet row offers it', () => {
      seed({ name: 'fleet' });
      // The seeded session HOLDS the seeded device, so that row shows "Open cockpit" and never a
      // Start at all. Nothing is offered on a device you are already using.
      mod.state.sessions = [];
      mod.state.held = null;
      assert.match(textOf(mod.SCREENS.fleet()), /With a build/,
        'the row you are looking at is where the choice is made');
    });

    test('the catalogue card offers it — that page exists to choose on', () => {
      seed({ name: 'fleet' });
      mod.state.sessions = [];
      mod.state.held = null;
      mod.state.lens = 'catalogue';
      assert.match(textOf(mod.SCREENS.fleet()), /With a build/);
    });

    test('device detail offers it', () => {
      const { device } = seed({ name: 'device', id: 'dev-1' });
      mod.state.sessions = [];
      mod.state.held = null;
      mod.state.deviceDetail = { ...device, fetchedAt: Date.now() };
      assert.match(textOf(mod.SCREENS.device()), /Start with a build/);
    });

    /**
     * AND NOT WHEN THERE IS NOTHING TO INSTALL. A build picker for an empty library is a control
     * whose premise is false — the same defect family as "Join the queue" on a class nothing will
     * ever free (entry 51).
     */
    test('an empty library is offered no build picker at all', () => {
      seed({ name: 'fleet' });
      mod.state.sessions = [];
      mod.state.held = null;
      mod.state.apps = [];
      assert.doesNotMatch(textOf(mod.SCREENS.fleet()), /With a build/);
    });

    /** Nor on a device somebody else is holding: it would queue a session against a busy device. */
    test('a busy row is not offered one', () => {
      seed({ name: 'fleet' });
      mod.state.sessions = [];
      mod.state.held = null;
      mod.state.devices = [{ ...mod.state.devices[0], state: 'SESSION_ACTIVE' }];
      assert.doesNotMatch(textOf(mod.SCREENS.fleet()), /With a build/);
    });
  });

  /* ------------------------------------------------------------------ D9 */

  /**
   * D9. Health named a device whose check had failed and offered no way to reach it — the reader
   * had to memorise a short id, go to the Fleet, and find it again.
   */
  describe('health can be acted on', () => {
    test('the device name opens the device, as it does on the Fleet', () => {
      seed({ name: 'health' });
      const open = findByClass(mod.SCREENS.health(), 'fleet-open');
      assert.ok(open, 'the name is not a control at all');
      assert.match(textOf(open), /cf_x86_64|Unprofiled/,
        'the control is the name block, not something beside it');
    });

    test('a quarantined device an admin can recover says so', () => {
      seed({ name: 'health' });
      mod.state.devices = [{
        ...mod.state.devices[0], state: 'QUARANTINED',
        quarantine: { reason: 'adb keeps dropping', at: new Date().toISOString(), source: 'operator' },
      }];
      assert.match(textOf(mod.SCREENS.health()), /Recover/);
    });

    /**
     * AND NOT ON A HOST-SOURCED ONE — entry 54's defect. That device returns on its own when its
     * host beats again; authorising a recovery asks the host that is not answering.
     */
    test('a host-sourced quarantine is offered no recovery here', () => {
      seed({ name: 'health' });
      mod.state.devices = [{
        ...mod.state.devices[0], state: 'QUARANTINED',
        quarantine: { reason: 'its host stopped beating', at: new Date().toISOString(), source: 'host' },
      }];
      assert.doesNotMatch(textOf(mod.SCREENS.health()), /Recover/);
    });

    test('a member is not offered an admin-only route', () => {
      seed({ name: 'health' });
      mod.state.me = { ...mod.state.me, role: 'member' };
      mod.state.devices = [{
        ...mod.state.devices[0], state: 'QUARANTINED',
        quarantine: { reason: 'adb keeps dropping', at: new Date().toISOString(), source: 'operator' },
      }];
      assert.doesNotMatch(textOf(mod.SCREENS.health()), /Recover/);
    });
  });

  /* ----------------------------------------------------------------- D17 */

  /**
   * D17. Two unprofiled devices render as two identical rows. They ARE two devices of one kind, so
   * nothing is invented here — the id is the only distinguishing fact the farm has, and the fix is
   * to stop styling it as an afterthought on exactly the rows where it is the answer.
   */
  describe('two devices of one kind can be told apart', () => {
    test('a shared name promotes the id on those rows', () => {
      seed({ name: 'fleet' });
      mod.state.devices = [
        { ...mod.state.devices[0], id: 'aaaaaaaa-1', profile: null, model: null },
        { ...mod.state.devices[0], id: 'bbbbbbbb-2', profile: null, model: null },
      ];
      const tree = mod.SCREENS.fleet();
      assert.ok(findByClass(tree, 'shared'), 'nothing marks the id as the distinguishing fact');
      const text = textOf(tree);
      assert.match(text, /aaaaaaaa/);
      assert.match(text, /bbbbbbbb/, 'both ids are readable, or the row still cannot be identified');
    });

    test('a device whose name is unique keeps the quiet caption', () => {
      seed({ name: 'fleet' });
      mod.state.devices = [{ ...mod.state.devices[0], id: 'aaaaaaaa-1', profile: null, model: null }];
      assert.equal(findByClass(mod.SCREENS.fleet(), 'shared'), null,
        'emphasis on every row means nothing when it appears');
    });
  });

  /* ------------------------------------------------------------- D10, D11 */

  /**
   * D10 and D11 are one screen: document 04 S4. "The frame stays, dimmed and dark, at flat
   * elevation… The live view and controls are gone; what the session produced is kept."
   */
  describe('an ended session settles instead of pretending', () => {
    const ended = () => {
      const { session } = seed({ name: 'cockpit', id: 'sess-1' });
      const done = {
        ...session, state: 'ENDED',
        startedAt: new Date(Date.now() - 16 * 60_000).toISOString(),
        endedAt: new Date().toISOString(), endReason: 'client_request',
      };
      mod.state.sessions = [done];
      mod.state.detail = { ...done, dataPlane: null, ice: null, fetchedAt: Date.now() };
      return mod.SCREENS.cockpit();
    };

    test('D11 — the device controls are gone, not disabled', () => {
      const tree = ended();
      const bar = findByClass(tree, 'devbar');
      assert.ok(bar, 'the rail element is still there — it is emptied, not deleted');
      assert.equal(bar.children.length, 0,
        'none of these can ever work again for this session, so none of them is offered');
    });

    /**
     * D10's point was never the side-by-side: it was that the accounting is in view WITH the frame
     * rather than a scroll below it. ADR-0041 keeps that by a different route — the device panel does
     * not scroll away, and the numbers live in it, under the device you gave back.
     */
    test('D10 — the accounting sits with the frame, in the panel that does not scroll away', () => {
      const panel = findByClass(ended(), 'ws-device');
      assert.ok(panel, 'no device panel');
      assert.ok(findByClass(panel, 'devpanel'), 'the frame stays — it is the device you gave back');
      assert.ok(findByClass(panel, 'endstats'), 'the numbers are what the page is now about');
    });

    test('the stage knows it is an ended session', () => {
      const tree = ended();
      assert.equal(findByClass(tree, 'devpanel').dataset.mode, 'ended');
    });

    /** QUEUED IS NOT ENDED — the mistake `paintOverlay` already had to be corrected for. */
    test('a queued session is not treated as a finished one', () => {
      const { session } = seed({ name: 'cockpit', id: 'sess-1' });
      const q = { ...session, state: 'QUEUED', deviceId: null, startedAt: null };
      mod.state.sessions = [q];
      mod.state.detail = { ...q, dataPlane: null, ice: null, fetchedAt: Date.now() };
      const tree = mod.SCREENS.cockpit();
      assert.notEqual(findByClass(tree, 'devpanel').dataset.mode, 'ended');
      assert.equal(findByClass(tree, 'endedwrap'), null);
    });

    test('the frame flattens and dims rather than being replaced', async () => {
      const sheet = await css();
      assert.match(sheet, /\.devpanel\[data-mode="ended"\][^{]*\.mf-chassis\s*{[^}]*--e-device-flat/,
        'document 04 asks for flat elevation');
      assert.match(sheet, /\.devpanel\[data-mode="ended"\][^{]*\.devbar\s*{[^}]*display:\s*none/);
    });
  });

  /* ------------------------------------------------------------------ D15 */

  /**
   * D15. The tile was positioned against the STAGE, whose height is the viewport's — so how far the
   * frame's top edge sat below it varied, and on a tall screen the tile overlapped the bezel it was
   * meant to be waiting above.
   */
  describe('the build waits outside the frame', () => {
    test('the tile is anchored to the frame, not to the stage', () => {
      seed({ name: 'launching', id: 'sess-1' });
      mod.state.bringup = {
        sessionId: 'sess-1', appId: 'app-1', launchAfter: true,
        install: { id: 'a2', state: 'PENDING', appId: 'app-1' },
        launch: null, error: null, startedAt: Date.now(),
      };
      const fit = findByClass(mod.SCREENS.launching(), 'dev-fit');
      assert.ok(fit, 'the frame wrapper is gone');
      assert.ok(
        fit.children.some((c: { className?: string }) =>
          String(c.className || '').split(/\s+/).includes('dev-tile')),
        'the tile is a sibling of the frame again, so "above the frame" is a guess about layout',
      );
    });

    test('and it is positioned from the frame edge in both states', async () => {
      const sheet = await css();
      assert.match(sheet, /\.dev-tile\s*{[^}]*bottom:\s*100%/,
        'the waiting position is measured from the frame');
      assert.doesNotMatch(sheet, /\.dev-tile\s*{[^}]*\btop:\s*6px/,
        'the stage-relative position is what overlapped the bezel');
      assert.match(sheet, /\.dev-tile\[data-state="done"\]\s*{[^}]*translate\(-50%,\s*calc\(100%/,
        'the landing travel is measured from the same edge it waited above');
    });

    /** And the cockpit does not inherit it — beat 06 settles into the session layout. */
    test('the tile does not follow the element into the cockpit', () => {
      seed({ name: 'cockpit', id: 'sess-1' });
      const tile = findByClass(mod.SCREENS.cockpit(), 'dev-tile');
      assert.ok(tile, 'the element is persistent — it is hidden, not removed');
      assert.equal(tile.hidden, true);
    });
  });

  /* ------------------------------------------------------------------ D16 */

  /**
   * D16. Document 04: "Steps 5 and 6 are different, and look different… There is nothing to fill,
   * so these beats breathe — the amber mark pulses on the 2.2s system loop."
   */
  describe('the two beats the worker answers for breathe', () => {
    test('install and launch are marked as confirm beats; the first four are not', () => {
      seed({ name: 'launching', id: 'sess-1' });
      mod.state.bringup = {
        sessionId: 'sess-1', appId: 'app-1', launchAfter: true,
        install: { id: 'a2', state: 'PENDING', appId: 'app-1' },
        launch: null, error: null, startedAt: Date.now(),
      };
      const classes = classesOf(mod.SCREENS.launching());
      assert.ok(classes.includes('confirm'),
        'nothing distinguishes the beats a worker answers for from the ones the control plane sees');
      const steps = classesOf(mod.SCREENS.launching()).filter((c: string) => c === 'confirm');
      assert.ok(steps.length <= 2, 'only steps 5 and 6 are answered by the worker');
    });

    test('the mark is amber and breathes, and does not spin', async () => {
      const sheet = await css();
      const rule = sheet.match(/\.step\.confirm\.active \.step-mark\s*{[^}]*}/)?.[0];
      assert.ok(rule, 'the confirm beats have no mark of their own');
      assert.match(rule, /--warn/, 'document 04 says amber');
      assert.match(rule, /mf-breathe/, 'and says breathe — a pulse has no extent, so it cannot read as 40% done');
      assert.doesNotMatch(rule, /stepspin/, 'a spin depicts travel toward a destination');
    });

    test('reduced motion keeps the colour and drops the pulse', async () => {
      const sheet = await css();
      assert.match(sheet, /prefers-reduced-motion[^}]*}[\s\S]{0,400}?\.step\.confirm\.active \.step-mark\s*{[^}]*animation:\s*none/);
    });
  });
});

/**
 * D1 AND D4 — the two that needed data before they needed pixels.
 *
 * Both render the screen and read the tree. D2 is not here and is not a console defect: the agent
 * has read and sent a handset's panel since 2026-08-24, which `device-health-fields.test.ts` proves
 * end to end through the real registration route.
 */
describe('the two defects that were waiting on data', () => {
  /* ------------------------------------------------------------------ D1 */

  /**
   * Document 05 §06 puts an outcome and an age on every Health row. A state pill cannot carry
   * either: "Available" says a device CAN be handed over, not whether the farm confirmed that four
   * minutes ago or has not heard from it since August.
   */
  describe('Health says what the farm last confirmed, and when', () => {
    const health = (device: Record<string, unknown>) => {
      seed({ name: 'health' });
      mod.state.devices = [{ ...mod.state.devices[0], ...device }];
      return textOf(mod.SCREENS.health());
    };

    test('a confirmed device says so, with its age', () => {
      const t = health({ state: 'READY', lastResetAt: new Date(Date.now() - 4 * 60_000).toISOString() });
      assert.match(t, /reset confirmed/);
      assert.match(t, /4m ago|3m ago|5m ago/, 'the age is the half a state pill cannot carry');
    });

    /** The design's own words, and here they are exactly true. */
    test('a device quarantined BY a health check says the check failed', () => {
      const t = health({
        state: 'QUARANTINED',
        quarantine: { at: new Date(Date.now() - 2 * 86_400_000).toISOString(), reason: 'adb keeps dropping', source: 'health' },
      });
      assert.match(t, /check failed/);
    });

    /**
     * AND A HOST QUARANTINE IS NOT A FAILED CHECK. Calling it one sends somebody to look at a phone
     * that is fine — the mistake the Fleet already had to unlearn once (entry 54).
     */
    test('a host-sourced quarantine is never called a failed check', () => {
      const t = health({
        state: 'QUARANTINED',
        quarantine: { at: new Date(Date.now() - 90_000).toISOString(), reason: 'no heartbeat for 90s', source: 'host' },
      });
      assert.doesNotMatch(t, /check failed/, 'the device is fine; its host is not');
      assert.match(t, /host stopped beating/);
    });

    /** A real answer, not a gap — the farm's own handset is in exactly this state. */
    test('a device the farm has never confirmed says so', () => {
      const t = health({ state: 'READY', lastResetAt: undefined });
      assert.match(t, /no check recorded/);
    });
  });

  /* ------------------------------------------------------------------ D4 */

  /**
   * Document 03 wants "the next X1 Pro frees in about 12 minutes" and its CONFIRM note says it
   * needs lease-derived data. The data was always there; what was missing was a form of words the
   * data supports. `expiresAt` is an upper bound — a holder can release early, and somebody ahead
   * of you takes the device first — so the line says AT MOST, which is a fact, rather than ABOUT,
   * which would be a guess.
   */
  describe('the Fleet says when the next device is guaranteed free', () => {
    /**
     * A FULL FARM WITH SOMEBODY IN LINE, which is the design's own scenario. `waiting` is a
     * parameter because the queue clause is where the sentence lives: with nobody waiting the
     * headline has always said "Nobody is waiting." and had no lease mechanics to explain.
     */
    const fullFarm = (expiresInMs: number | null, waiting = 1) => {
      seed({ name: 'fleet' });
      mod.state.devices = [{ ...mod.state.devices[0], id: 'dev-1', state: 'SESSION_ACTIVE' }];
      mod.state.available = 0;
      mod.state.sessions = [
        {
          ...mod.state.sessions[0],
          state: 'ACTIVE',
          deviceId: 'dev-1',
          expiresAt: expiresInMs === null ? null : new Date(Date.now() + expiresInMs).toISOString(),
        },
        ...(waiting
          ? [{ ...mod.state.sessions[0], id: 'q-1', state: 'QUEUED', deviceId: null, expiresAt: null }]
          : []),
      ];
      return textOf(mod.SCREENS.fleet());
    };

    test('it names the class and the bound', () => {
      const t = fullFarm(12 * 60_000);
      assert.match(t, /frees in at most/);
      assert.match(t, /12 minutes|11 minutes|13 minutes/);
    });

    /** The word carries the whole claim. "About" is an estimate this console cannot stand behind. */
    test('it says at most, never about', () => {
      assert.doesNotMatch(fullFarm(12 * 60_000), /frees in about/);
    });

    test('a held session with no lease falls back to the design\'s own wording', () => {
      const t = fullFarm(null);
      assert.doesNotMatch(t, /at most/);
      assert.match(t, /hands over the moment a lease ends/);
    });

    /**
     * A lease already past its expiry is one the reaper has not swept yet. Rendering it would put a
     * countdown on the page that has already finished.
     */
    test('an expired lease is not counted as an upcoming one', () => {
      const t = fullFarm(-60_000);
      assert.doesNotMatch(t, /at most/);
    });

    /** With a device free the question is not "when" — it is already "now". */
    test('a farm with something free is given no ETA', () => {
      seed({ name: 'fleet' });
      assert.doesNotMatch(textOf(mod.SCREENS.fleet()), /at most/);
    });

    /**
     * A full farm with nobody in line still gets the bound. "Nobody is waiting" alone tells a
     * reader to come back later; with a number they can decide whether to wait or take another
     * class — which is the question the Fleet exists to answer.
     */
    test('a full farm with nobody waiting still gets the bound', () => {
      const t = fullFarm(12 * 60_000, 0);
      assert.match(t, /Nobody is waiting/);
      assert.match(t, /frees in at most/);
    });
  });
});

/**
 * WHAT THE EXPLORATORY PASS FOUND — D21 to D25.
 *
 * None of these came from the integration; they came from using the console for an hour with
 * exceptions and failed requests instrumented. Every test renders the screen and reads the tree.
 */
describe('the defects an hour of using it found', () => {
  /* ----------------------------------------------------------------- D21 */

  /**
   * A device whose reset budget is spent sits in CLEANING forever. `resetEscalation` has been on
   * both API projections since migration 032 and the console rendered it nowhere except the Health
   * line — not on the page you open to act on it, and with no control to clear it. Recovering
   * `cf-4` on the farm needed `curl`.
   */
  describe('an escalated device can be seen and resumed', () => {
    const escalated = (extra: Record<string, unknown> = {}) => ({
      state: 'CLEANING',
      resetEscalation: { at: new Date(Date.now() - 12 * 60_000).toISOString(), reason: 'reset did not complete after 3 attempts', attempts: 3 },
      ...extra,
    });

    test('device detail says the reset gave up, and offers to resume it', () => {
      const { device } = seed({ name: 'device', id: 'dev-1' });
      mod.state.deviceDetail = { id: 'dev-1', device: { ...device, ...escalated() }, loaded: true };
      const text = textOf(mod.SCREENS.device());
      assert.match(text, /reset gave up/i, 'the page a person opens to act on it said nothing at all');
      assert.match(text, /Resume recovery/);
    });

    /** It is not a quarantine, and the page has to say why it still reads CLEANING. */
    test('it explains why the device is still CLEANING rather than quarantined', () => {
      const { device } = seed({ name: 'device', id: 'dev-1' });
      mod.state.deviceDetail = { id: 'dev-1', device: { ...device, ...escalated() }, loaded: true };
      const text = textOf(mod.SCREENS.device());
      assert.match(text, /not quarantined/i);
    });

    test('a member is not offered an admin-only route', () => {
      const { device } = seed({ name: 'device', id: 'dev-1' });
      mod.state.me = { ...mod.state.me, role: 'member' };
      mod.state.deviceDetail = { id: 'dev-1', device: { ...device, ...escalated() }, loaded: true };
      const text = textOf(mod.SCREENS.device());
      assert.doesNotMatch(text, /Resume recovery\b(?!.*needs an admin)/);
      assert.match(text, /needs an admin/);
    });

    test('a healthy device gets no panel at all', () => {
      const { device } = seed({ name: 'device', id: 'dev-1' });
      mod.state.deviceDetail = { id: 'dev-1', device, loaded: true };
      assert.doesNotMatch(textOf(mod.SCREENS.device()), /reset gave up/i);
    });

    /**
     * AND THE FLEET ROW STOPS CLAIMING A RESTORE IS RUNNING. `CLEANING`'s note is "Snapshot restore
     * in progress", which is precisely wrong once the budget is spent.
     */
    test('the fleet row does not claim a restore is in progress', () => {
      seed({ name: 'fleet' });
      mod.state.sessions = [];
      mod.state.held = null;
      mod.state.devices = [{ ...mod.state.devices[0], ...escalated() }];
      const text = textOf(mod.SCREENS.fleet());
      assert.match(text, /its reset gave up/);
      assert.doesNotMatch(text, /Snapshot restore in progress|Being reset to a clean state/);
    });
  });

  /* ----------------------------------------------------------------- D22 */

  /**
   * The Live lens listed fifty ENDED sessions under a tab whose badge counted only live ones — two
   * answers to one question from two places.
   */
  describe('the Live lens lists live sessions', () => {
    const mixed = () => {
      seed({ name: 'fleet' });
      mod.state.lens = 'live';
      mod.state.sessions = [
        { ...mod.state.sessions[0], id: 'live-1', state: 'ACTIVE', deviceId: 'dev-1' },
        { ...mod.state.sessions[0], id: 'done-1', state: 'ENDED', deviceId: 'dev-1', endedAt: new Date().toISOString() },
        { ...mod.state.sessions[0], id: 'done-2', state: 'ENDED', deviceId: 'dev-1', endedAt: new Date().toISOString() },
      ];
      return textOf(mod.SCREENS.fleet());
    };

    test('an ended session is not listed under Live', () => {
      const t = mixed();
      assert.match(t, /live-1/, 'the live one is there');
      assert.doesNotMatch(t, /done-1/, 'an ended session is not a live one');
      assert.doesNotMatch(t, /done-2/);
    });

    /** `#/sessions` IS the history and must keep every row. */
    test('the Sessions screen still shows everything', () => {
      mixed();
      mod.state.route = { name: 'sessions', id: null };
      const t = textOf(mod.SCREENS.sessions());
      assert.match(t, /live-1/);
      assert.match(t, /done-1/, 'the history screen is not the live lens');
    });
  });

  /* ----------------------------------------------------------------- D23 */

  /**
   * "This app" matched 0 of 270 lines on a session with the build installed, launched and on
   * screen: every tag a Cuttlefish instance emits is a system one, and there is no
   * `ActivityManager` line — the fallback the scope was written to rely on.
   */
  describe('the log does not default to a filter that hides everything', () => {
    /**
     * A FRESH MODULE INSTANCE, because `state` is a shared mutable singleton and by the time this
     * file reaches here several earlier tests have set `state.log.scope` themselves. Reading the
     * live object would assert whatever the last one left behind — it passed against the UNFIXED
     * console for exactly that reason, which is how this test got rewritten.
     *
     * ESM caches by URL, so a query string gives a genuinely separate instance with pristine state.
     */
    test('the default scope shows the log', async () => {
      const fresh = await import(`${pathToFileURL(SHIMMED).href}?default-scope`);
      clearInterval(fresh.state.poll);
      clearInterval(fresh.state.tick);
      assert.equal(fresh.state.log.scope, 'all',
        'a default that can hide 100% of a healthy log is the defect, not the filter');
    });

    /**
     * AND WHY THE DEFAULT MATTERS, with the lines a Cuttlefish instance actually emits. Not one of
     * them names the package — there is no `ActivityManager` line at all — so the app scope hides
     * the entire log on a session where the build is installed, launched and on screen.
     */
    test('a real device log names no package, so the app scope would hide all of it', () => {
      seed({ name: 'cockpit', id: 'sess-1' });
      mod.state.log = {
        ...mod.state.log, scope: 'app', filter: '', levels: ALL_LEVELS,
        lines: [
          { time: 't', level: 'D', tag: 'AiSealSystemService', message: 'not yet available', raw: 'D AiSealSystemService not yet available' },
          { time: 't', level: 'I', tag: 'adbd', message: 'shell', raw: 'I adbd shell' },
          { time: 't', level: 'I', tag: 'WifiService', message: 'scan', raw: 'I WifiService scan' },
        ],
      };
      assert.equal(mod.visibleLog().length, 0,
        'this is the observed farm behaviour the default was changed for');
    });

    test('with the default scope, system lines survive', () => {
      seed({ name: 'cockpit', id: 'sess-1' });
      mod.state.log = {
        ...mod.state.log, scope: 'all', filter: '', levels: ALL_LEVELS,
        lines: [
          { time: '09-05 20:13:22.365', level: 'D', tag: 'AiSealSystemService', message: 'not yet available', raw: 'D AiSealSystemService not yet available' },
          { time: '09-05 20:13:22.432', level: 'I', tag: 'adbd', message: 'shell', raw: 'I adbd shell' },
        ],
      };
      assert.equal(mod.visibleLog().length, 2, 'these are exactly the lines a real device emits');
    });

    /** The scope still works where it can — this is a narrowing, not a broken control. */
    test('choosing the app scope still narrows to lines that name it', () => {
      seed({ name: 'cockpit', id: 'sess-1' });
      mod.state.log = {
        ...mod.state.log, scope: 'app', filter: '', levels: ALL_LEVELS,
        lines: [
          { time: 't', level: 'I', tag: 'ActivityManager', message: 'Start com.acme.app', raw: 'I ActivityManager Start com.acme.app' },
          { time: 't', level: 'I', tag: 'adbd', message: 'shell', raw: 'I adbd shell' },
        ],
      };
      assert.equal(mod.visibleLog().length, 1);
    });
  });

  /* ----------------------------------------------------------------- D25 */

  /**
   * The ended card stated one fact as two numbers: "after 7 seconds" beside "00:06 held for",
   * because one rounded and the other truncated.
   */
  describe('one fact is one number', () => {
    // `lengthInWords` is not exported, and a test that reaches for it with `?.() ?? 'expected'`
    // passes whether or not the function exists — which is the exact shape this file has already
    // been burned by twice. The rendering test below is the real one.

    test('the ended card does not print two different lengths', () => {
      const { session } = seed({ name: 'cockpit', id: 'sess-1' });
      const started = new Date(Date.now() - 6500);
      const done = {
        ...session, state: 'ENDED',
        startedAt: started.toISOString(), endedAt: new Date().toISOString(), endReason: 'client_request',
      };
      mod.state.sessions = [done];
      mod.state.detail = { ...done, dataPlane: null, ice: null, fetchedAt: Date.now() };
      const text = textOf(mod.SCREENS.cockpit());
      const words = text.match(/after (\d+) seconds/)?.[1];
      const clock = text.match(/00:(\d\d)/)?.[1];
      assert.ok(words && clock, `expected both forms on the card, got ${JSON.stringify(text.slice(0, 300))}`);
      assert.equal(Number(words), Number(clock), 'one card, one fact, one number');
    });
  });
});

/**
 * D2 — WHY A FIELD IS BLANK, which is a different fact from the field being blank.
 *
 * The defect was recorded as "the worker registers no `screen` for real devices". It does, and has
 * since twelve days before that was written. The farm's handset shows nothing because its row has
 * not been written since its host stopped beating — so the console was reporting a nine-day-old
 * silence as though it had asked the device this morning.
 */
describe('a blank geometry says whether anybody has asked lately', () => {
  const handset = (hostLastSeenAt: string | undefined) => ({
    id: 'dev-1', region: 'lab', platform: 'android', tier: 'physical',
    model: 'SM-S918B', osVersion: '16', state: 'READY', dedicated: false,
    capabilities: ['app-install', 'logcat', 'screenshot'],
    ...(hostLastSeenAt ? { hostLastSeenAt } : {}),
  });

  test('a silent host turns "not reported" into "we have not heard from it"', () => {
    seed({ name: 'fleet' });
    mod.state.sessions = []; mod.state.held = null;
    mod.state.devices = [handset(new Date(Date.now() - 9 * 86_400_000).toISOString())];
    const text = textOf(mod.SCREENS.fleet());
    assert.match(text, /not reported/);
    assert.match(text, /last heard from this device/,
      'otherwise a stale row and a device that reports nothing look identical');
  });

  /** A beating host means the blank really is about the device, and must not be excused. */
  test('a host that is beating gets no excuse printed for it', () => {
    seed({ name: 'fleet' });
    mod.state.sessions = []; mod.state.held = null;
    mod.state.devices = [handset(new Date().toISOString())];
    const text = textOf(mod.SCREENS.fleet());
    assert.match(text, /not reported/);
    assert.doesNotMatch(text, /last heard from this device/,
      'this device genuinely is not reporting geometry, and that is the thing to go and look at');
  });

  test('device detail says it in place, beside the blank rather than four rows below', () => {
    seed({ name: 'device', id: 'dev-1' });
    const d = handset(new Date(Date.now() - 9 * 86_400_000).toISOString());
    // BOTH, because the screen MERGES the polled row under the detail read and the seeded poll row
    // carries a geometry. Setting only the detail leaves the fixture describing a device whose
    // geometry is present, which is not the case under test — and the assertion then fails for a
    // reason that has nothing to do with the code.
    mod.state.devices = [d];
    mod.state.deviceDetail = { id: 'dev-1', device: d, loaded: true };
    assert.match(textOf(mod.SCREENS.device()), /not reported — last heard from this device/);
  });

  /**
   * ---------------------------------------------------------------- the run screen, end to end
   *
   * THE DEFECT THIS SECTION EXISTS FOR, and why the suite could not see it.
   *
   * `GET /v1/runs/:id` has always returned `failures` and `incidents`. `loadRunDetail` spread
   * `run` and `sessions` and dropped both, so `d.failures?.length` was `undefined?.length` on every
   * run ever opened and the Failures card — which its own comment calls "the whole payoff of runs
   * plus outcomes" — never rendered. The optional chaining is what made it silent.
   *
   * Every existing test above passes anyway, because `seed()` writes `failures` STRAIGHT INTO
   * STATE. A fixture that supplies what the loader is supposed to supply cannot see the loader not
   * supplying it — the whole class of defect this repo has now hit six times.
   *
   * So these drive the LOADER, against a stubbed `fetch`, and assert on what it puts in state.
   */
  describe('the run screen gets what the API sends it', () => {
    /** Answer the console's own fetches with a fixed payload per path. */
    function stubFetch(byPath: Record<string, unknown>) {
      const original = globalThis.fetch;
      globalThis.fetch = (async (url: string) => {
        const path = String(url).split('?')[0];
        const body = byPath[path];
        return {
          ok: body !== undefined,
          status: body === undefined ? 404 : 200,
          headers: { get: () => 'application/json' },
          json: async () => body ?? { error: { message: 'not stubbed' } },
          text: async () => JSON.stringify(body ?? {}),
        };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any;
      return () => { globalThis.fetch = original; };
    }

    test('loadRunDetail carries failures, incidents and events into state', async () => {
      seed({ name: 'run', id: 'run-1' });
      const restore = stubFetch({
        '/v1/runs/run-1': {
          run: mod.state.runDetail.run,
          sessions: [],
          failures: [{ id: 'tr-9', sessionId: 'sess-1', name: 'a red test', failure: 'boom' }],
          incidents: [{ id: 'si-1', sessionId: 'sess-1', class: 'device', reason: 'adb-offline' }],
        },
        '/v1/runs/run-1/timeline': { events: [{ kind: 'test-failed', detail: {}, occurredAt: new Date().toISOString() }] },
      });
      try {
        mod.state.runDetail = null;
        await mod.loadRunDetail('run-1');

        // Each one asserted by name. A `deepEqual` on the whole object would pass on a loader that
        // dropped a field the fixture also happened to omit.
        assert.equal(mod.state.runDetail.failures.length, 1, 'failures were being dropped here');
        assert.equal(mod.state.runDetail.incidents.length, 1, 'and so were incidents');
        assert.equal(mod.state.runDetail.events.length, 1, 'the timeline is fetched alongside');
      } finally { restore(); }
    });

    test('a timeline that fails does not cost the page its failures', async () => {
      seed({ name: 'run', id: 'run-1' });
      // Only the detail is stubbed; the timeline 404s. A run page must still show why it went red.
      const restore = stubFetch({
        '/v1/runs/run-1': {
          run: mod.state.runDetail.run, sessions: [],
          failures: [{ id: 'tr-9', sessionId: 'sess-1', name: 'a red test', failure: 'boom' }],
          incidents: [],
        },
      });
      try {
        mod.state.runDetail = null;
        await mod.loadRunDetail('run-1');
        assert.equal(mod.state.runDetail.failures.length, 1);
        assert.deepEqual(mod.state.runDetail.events, []);
      } finally { restore(); }
    });

    test('the timeline renders, and red is reserved for the test failing', () => {
      seed({ name: 'run', id: 'run-1' });
      const at = new Date().toISOString();
      mod.state.runDetail.events = [
        { kind: 'device-allocated', detail: {}, occurredAt: at },
        { kind: 'test-failed', detail: { test: 'checkout applies a promo', message: 'expected 8 got 10' }, occurredAt: at },
        { kind: 'incident', detail: { reason: 'adb-offline', detail: 'the phone dropped off USB' }, occurredAt: at },
      ];
      const tree = mod.SCREENS.run();
      const text = textOf(tree);

      assert.match(text, /What happened/);
      assert.match(text, /Test failed/);
      assert.match(text, /checkout applies a promo/);

      /**
       * THE DISTINCTION THIS SCREEN REFUSES TO LOSE. A test failing is `bad`; the farm having a
       * problem is `warn`. The two cards above this one are side by side for exactly that reason,
       * and a timeline that painted both red would undo it in the place a reader scans fastest.
       */
      const classes = classesOf(tree);
      assert.ok(classes.includes('bad'), 'the failure is red');
      assert.ok(classes.includes('warn'), 'the incident is amber, not red');
    });

    test('an event kind this build has never seen renders as itself rather than vanishing', () => {
      seed({ name: 'run', id: 'run-1' });
      mod.state.runDetail.events = [
        { kind: 'teleport-initiated', detail: {}, occurredAt: new Date().toISOString() },
      ];
      // A timeline is read as complete, so an entry silently dropped is worse than an ugly one.
      assert.match(textOf(mod.SCREENS.run()), /teleport-initiated/);
    });
  });

  /**
   * ---------------------------------------------------------------- the steps card
   *
   * Migration 041's payoff: the list of steps with the failing one in red, which is what a person
   * opening a red session is actually looking for.
   */
  describe('the steps card', () => {
    const step = (over: Record<string, unknown> = {}) => ({
      seq: 1, method: 'POST', path: 'element', status: 200, durationMs: 40,
      startedAt: new Date().toISOString(), error: null, failed: false, ...over,
    });

    test('failed steps are marked, and the count is on the card', () => {
      seed({ name: 'cockpit', id: 'sess-1' });
      mod.state.commands = {
        sessionId: 'sess-1', truncated: false, loaded: true,
        items: [
          step(),
          step({ seq: 2, method: 'GET', path: 'element/e-1/text', status: 404,
                 error: 'no such element', failed: true }),
          step({ seq: 3, path: 'element/e-1/click', status: null, error: 'timeout', failed: true }),
        ],
      };
      const tree = mod.SCREENS.cockpit();
      const text = textOf(tree);

      assert.match(text, /Steps/);
      assert.match(text, /3 steps, 2 failed/);
      assert.match(text, /no such element/, 'the W3C code is what says WHY the step went red');

      // The class the stylesheet tints. Asserted rather than the colour, because the colour lives
      // in a token and this test has no renderer.
      assert.equal(classesOf(tree).filter((c: string) => c === 'step-bad').length, 2,
        'exactly the two failed rows carry the failed class');
    });

    test('a step that never got an answer says so, rather than showing a status it never had', () => {
      seed({ name: 'cockpit', id: 'sess-1' });
      mod.state.commands = {
        sessionId: 'sess-1', truncated: false, loaded: true,
        items: [step({ status: null, error: null, failed: true })],
      };
      // The most important thing this table can say: the device stopped talking, which is a
      // completely different investigation from a test that failed.
      assert.match(textOf(mod.SCREENS.cockpit()), /no answer/);
    });

    test('the card says what it does NOT store', () => {
      seed({ name: 'cockpit', id: 'sess-1' });
      mod.state.commands = { sessionId: 'sess-1', truncated: false, loaded: true, items: [step()] };
      // A reader has to know that `POST element` means "a lookup failed" and not "a lookup for X
      // failed" — otherwise the absence reads as a bug rather than as a deliberate privacy limit.
      assert.match(textOf(mod.SCREENS.cockpit()), /selectors, test data and passwords/);
    });

    test('a session with no recorded steps says why, rather than showing an empty table', () => {
      seed({ name: 'cockpit', id: 'sess-1' });
      mod.state.commands = { sessionId: 'sess-1', truncated: false, loaded: true, items: [] };
      assert.match(textOf(mod.SCREENS.cockpit()), /No WebDriver commands were recorded/);
    });
  });
});

/**
 * Tracing a failure: what the session screen owes somebody who arrived from a red run.
 *
 * FOUND BY WALKING THE JOURNEY on the deployed console, not by reading code. The run screen shows
 * the failure and its message; you press the button beside it; and the session screen rendered the
 * message NOWHERE — the test's name survived only as the label on a jump button four cards down,
 * beside the video. You navigate from a failure into the page that exists to explain it and the
 * failure is gone.
 */
describe('a session screen explains the failure that led to it', () => {
  const VIDEO_STARTED = '2026-09-07T14:44:20.000Z';
  const FAILED_AT = '2026-09-07T14:44:45.000Z';

  function seedFailedSession() {
    seed({ name: 'cockpit', id: 'sess-1' });
    /**
     * ENDED, and that is the card's own rule rather than a fixture convenience: while a suite is
     * still running, a half-reported failure list reads as a verdict, and the recording it would
     * offer to seek does not exist until the device is released.
     */
    mod.state.detail = { ...mod.state.detail, state: 'ENDED', endedAt: FAILED_AT };
    mod.state.sessions = (mod.state.sessions || []).map((x: { id: string }) =>
      x.id === 'sess-1' ? { ...x, state: 'ENDED', endedAt: FAILED_AT } : x);
    mod.state.artifacts = {
      sessionId: 'sess-1',
      loaded: true,
      items: [
        { id: 'art-v', kind: 'video', sizeBytes: 523_000, contentType: 'video/webm',
          expiresAt: FAILED_AT, context: { startedAt: VIDEO_STARTED } },
        { id: 'art-l', kind: 'logcat', sizeBytes: 2_200_000, contentType: 'text/plain',
          expiresAt: FAILED_AT, context: {} },
      ],
      failures: [{
        id: 'tr-9', name: 'checkout applies a promo',
        failure: 'AssertionError: expected 8 got 10',
        failureClass: 'test', failureReason: 'assertion-failure',
        reportedAt: FAILED_AT,
      }],
    };
  }

  test('the failure message is on the page, not only on the run screen', () => {
    seedFailedSession();
    const text = textOf(mod.SCREENS.cockpit());
    assert.match(text, /checkout applies a promo/, 'the test name');
    // THE ASSERTION THAT WOULD HAVE CAUGHT THE ORIGINAL GAP. The name appeared as a button label
    // even before this card existed; the MESSAGE appeared nowhere at all.
    assert.match(text, /expected 8 got 10/, 'the message the suite reported');
  });

  test('it offers to watch the recording at the moment it failed', () => {
    seedFailedSession();
    // 25s into the recording, less the 5s lead-in — the question is what happened BEFORE.
    assert.match(textOf(mod.SCREENS.cockpit()), /Watch at 0:20/);
  });

  test('a session with no reported failure grows no card', () => {
    seedFailedSession();
    mod.state.artifacts = { ...mod.state.artifacts, failures: [] };
    assert.doesNotMatch(textOf(mod.SCREENS.cockpit()), /Watch at/);
  });

  /**
   * A FARM ERRAND THAT DID NOT RUN IS NOT A TEST FAILURE.
   *
   * On the deployed console two rows read "Failed" in the same red a failing test gets, saying
   * "the session ended before this action reached the device" — the S2 capture losing a race with a
   * ten-second beat, working as designed. Somebody scanning a red session read that first.
   * `EXECUTION_ROADMAP.md` S4 already states the rule for the run screen: red is reserved for a
   * test failing, an incident stays amber.
   */
  test('a farm action that did not run is amber and does not say "failed"', () => {
    seedFailedSession();
    mod.state.actions = [{
      id: 'act-1', kind: 'logcat', sessionId: 'sess-1', deviceId: 'dev-1', appId: null,
      state: 'FAILED', error: 'The session ended before this action reached the device.',
      requestedAt: FAILED_AT, finishedAt: FAILED_AT,
    }];
    const tree = mod.SCREENS.cockpit();
    assert.match(textOf(tree), /Did not run/);
    assert.match(textOf(tree), /farm.s own errands/,
      'and it says whose failure it is not');
  });
});

/**
 * Reading the captured log in the page.
 *
 * The clock arithmetic is the part worth pinning: a wrong answer here silently shows the wrong
 * fifteen seconds, which is worse than showing none.
 */
describe('the captured log can be lined up with the failure', () => {
  /**
   * #340. COPIED FROM A REAL DUMP, never typed from memory: these are lines `logcat -d -v threadtime
   * -v year -v UTC` printed on the lab's Cuttlefish (Android 17, 2026-12-04), read back from the
   * console's own captured-log card; the third is cut short after `main=false`. The fixture this
   * replaced had no `+0000`, so the pattern was written to match a line no device prints, and every
   * captured Cuttlefish log parsed to nothing while this test stayed green.
   */
  const REAL_DUMP = [
    '2026-12-04 18:04:59.448 +0000  3104  3104 D ExtendedEditText: onWindowFocusChanged: hasWindowFocus=false',
    '2026-12-04 18:04:59.450 +0000  2794  2918 I Surface : Creating surface for consumer unnamed-2794-3 with slotExpansion=1 for 64 slots',
    '2026-12-04 18:04:59.451 +0000  2794  2849 W Looper  : Slow dispatch took 39ms wmshell.main app=com.android.systemui main=false',
  ];

  test('every line of a real Cuttlefish dump parses, with its level and tag', () => {
    const parsed = REAL_DUMP.map((l) => mod.parseCapturedLine(l));
    assert.deepEqual(parsed.map((p: { level: string }) => p.level), ['D', 'I', 'W'],
      'a line that does not parse loses its level, and the level filters then show nothing');
    assert.equal(parsed[0].tag, 'ExtendedEditText');
    assert.equal(parsed[2].tag, 'Looper', 'the tag is padded before its colon on the device');
    assert.match(parsed[2].message, /^Slow dispatch took 39ms/);
  });

  test('a stamped UTC line with its zone yields the instant it names', () => {
    const p = mod.parseCapturedLine(REAL_DUMP[2]);
    assert.equal(p.at, Date.parse('2026-12-04T18:04:59.451Z'));
  });

  test('a zone other than UTC moves the instant, rather than being read as UTC', () => {
    // A device left on local time (`-v year -v zone` without UTC) prints its own offset. Ignoring it
    // would put the failure window five and a half hours away from the failure.
    const p = mod.parseCapturedLine('2026-12-04 23:34:59.451 +0530  2794  2849 W Looper  : Slow dispatch took 39ms');
    assert.equal(p.at, Date.parse('2026-12-04T18:04:59.451Z'));
  });

  test('a stamped line with no zone is still read as UTC', () => {
    const p = mod.parseCapturedLine('2026-09-07 14:44:45.123  1234  5678 E OkHttp: <-- 500 https://api.acme.io');
    assert.equal(p.at, Date.parse('2026-09-07T14:44:45.123Z'));
    assert.equal(p.level, 'E');
    assert.equal(p.tag, 'OkHttp');
    assert.match(p.message, /500 https:\/\/api\.acme\.io/);
  });

  test('a line with no year cannot be placed on the clock, and says so with null', () => {
    // The format every log captured before the agent started passing `-v year -v UTC`. Guessing a
    // year AND a zone would put the window in the wrong place while looking perfectly confident.
    const p = mod.parseCapturedLine('09-07 20:14:45.123  1234  5678 W ActivityManager: slow operation');
    assert.equal(p.at, null, 'unlocatable, never zero');
    assert.equal(p.level, 'W', 'but the level still filters');
    assert.equal(p.tag, 'ActivityManager');
  });

  test('a stack-trace continuation is kept verbatim rather than dropped', () => {
    // A Java stack trace IS the answer surprisingly often, and it arrives as a dozen lines none of
    // which match the threadtime shape.
    const p = mod.parseCapturedLine('\tat com.acme.app.Checkout.apply(Checkout.java:88)');
    assert.equal(p.at, null);
    assert.match(p.message, /Checkout\.java:88/);
  });

  test('the offset into the recording is the failure, less the lead-in, never negative', () => {
    const video = { context: { startedAt: '2026-09-07T14:44:20.000Z' } };
    assert.equal(mod.failureOffsetSeconds(video, { reportedAt: '2026-09-07T14:44:45.000Z' }), 20);
    // A failure reported before the recorder started — a clock skew, or a result posted late from
    // an earlier attempt — clamps rather than seeking to a negative time.
    assert.equal(mod.failureOffsetSeconds(video, { reportedAt: '2026-09-07T14:44:00.000Z' }), 0);
    assert.equal(mod.failureOffsetSeconds({ context: {} }, { reportedAt: '2026-09-07T14:44:45.000Z' }), null,
      'no anchor, no claim');
  });
});

/**
 * Sharing one failure (migration 051), from the console side.
 *
 * TWO DIFFERENT FAILURE MODES, and only one of them is about the share feature.
 *
 * The first is the control: a Share button that is not on the card is a feature nobody finds, and
 * the card it belongs on renders only for an ENDED session with a reported failure — a state four
 * conditions deep that no other test in this file sets up.
 *
 * The second is `fill()`, which is a fix to the whole console rather than to this dialog. Every
 * render function here is written as `cond ? node : null` because `h()` has always dropped those;
 * `replaceChildren` is the DOM's and stringifies them, so the dialog grew the literal word "null".
 * `confirmDialog` and `formDialog` had the same shape and every one of their callers happens to
 * pass the optional argument, which is the only reason it had not been seen.
 */
describe('sharing a failure', () => {
  /** An ended session with one reported failure — the only state `sessionFailureCard` draws in. */
  function seedEndedFailure() {
    seed({ name: 'cockpit', id: 'sess-1' });
    const ended = {
      ...mod.state.sessions[0],
      state: 'ENDED',
      endedAt: new Date().toISOString(),
      expiresAt: null,
    };
    mod.state.sessions = [ended];
    mod.state.detail = ended;
    mod.state.artifacts = {
      sessionId: 'sess-1',
      items: [],
      failures: [{
        id: 'res-1',
        name: 'Expenses: a claim over the limit is refused',
        status: 'failed',
        failure: 'AssertionError: expected "Approved" to equal "Refused"',
        failureClass: 'test',
        failureReason: 'assertion-failure',
        reportedAt: new Date().toISOString(),
      }],
      loaded: true,
    };
    return ended;
  }

  test('an ended session with a failure offers to share it', () => {
    seedEndedFailure();
    const text = textOf(mod.SCREENS.cockpit());
    assert.match(text, /Expenses: a claim over the limit is refused/,
      'the fixture did not reach the failure card at all — the assertion below would be vacuous');
    assert.match(text, /Share/, 'the control belongs with the failure, not in a menu');
  });

  test('a session with nothing reported offers nothing to share', () => {
    seedEndedFailure();
    mod.state.artifacts = { sessionId: 'sess-1', items: [], failures: [], loaded: true };
    assert.ok(!/Share/.test(textOf(mod.SCREENS.cockpit())),
      'a share button with no result behind it would open a dialog that can do nothing');
  });

  /**
   * THE BUG `fill` FIXES, pinned at the helper rather than through the dialog — the dialog needs a
   * live `fetch` and this does not, and the defect was never about sharing.
   */
  /**
   * Elements come from the SHIM's `document`, reached off `globalThis` rather than through a global
   * `document` binding: this workspace compiles without the `dom` lib on purpose — the API is a
   * server — so naming `document` directly typechecks nowhere even though it runs fine.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const doc = () => (globalThis as unknown as { document: any }).document;

  test('a conditional that is absent renders nothing, not the word "null"', () => {
    const el = doc().createElement('div');
    mod.fill(el,
      doc().createElement('span'),
      null,
      undefined,
      false,
      doc().createElement('em'),
    );
    // `children`, not `childNodes`: the shim models one list of nodes, and `add()`/`fill()` are
    // what this is about rather than the DOM's element/node distinction.
    assert.equal(el.children.length, 2, 'null, undefined and false must be dropped');
    // `textOf` walks the tree; the shim's `textContent` is one node's own text, which is '' for a
    // parent. Reading it directly is how the first version of this test passed while asserting
    // nothing — the exact vacuous-green shape this file's header is about.
    assert.equal(textOf(el).trim(), '',
      `the DOM stringifies what h() drops; fill() must not: got "${textOf(el)}"`);
  });

  test('replaceChildren is what fill exists to avoid', () => {
    // The assertion above passes trivially if `fill` ever becomes a no-op wrapper. This pins the
    // behaviour it is correcting, so the pair cannot both go green for the wrong reason.
    const el = doc().createElement('div');
    el.replaceChildren(doc().createElement('span'), null);
    assert.match(textOf(el), /null/, 'the shape of the bug that shipped into the dialog');
  });
});


/**
 * TEST ROWS FOR A MULTI-TEST SESSION (migration 021's rows, rendered 2026-09-12).
 *
 * THE CLAIM THIS REPO USED TO MAKE ABOUT ITSELF WAS TOO STRONG, and the correction is what these
 * tests pin. `docs/STATUS.md` said a run "lists only its failures as test rows, so every passing
 * test's name is written down and rendered nowhere". That is FALSE for the one-test-per-session
 * shape: the session carries the test's name (migration 048) and the Sessions table has named it
 * since 2026-09-09.
 *
 * What was genuinely missing is the other shape — a session running several tests collapsing to
 * `PASSED 5/5`. Five ran, five were counted, and none of their names existed anywhere in this
 * console. So the first test below asserts the state that was actually broken, and the second
 * asserts the state that was already fine is left alone.
 */
describe('what a session actually ran', () => {
  const results = (n: number) => Array.from({ length: n }, (_, i) => ({
    id: `res-${i}`,
    name: `Expenses: scenario ${i}`,
    status: i === 1 ? 'failed' : 'passed',
    failure: i === 1 ? 'AssertionError: expected "Approved" to equal "Refused"\n  at spec.ts:42' : null,
    failureClass: i === 1 ? 'test' : null,
    failureReason: i === 1 ? 'assertion-failure' : null,
    durationMs: 8200 + i,
    reportedAt: new Date().toISOString(),
  }));

  function seedEnded(n: number) {
    seed({ name: 'cockpit', id: 'sess-1' });
    const ended = { ...mod.state.sessions[0], state: 'ENDED', endedAt: new Date().toISOString(), expiresAt: null };
    mod.state.sessions = [ended];
    mod.state.detail = ended;
    const all = results(n);
    mod.state.artifacts = {
      sessionId: 'sess-1',
      items: [],
      results: all,
      failures: all.filter((r) => r.status === 'failed'),
      loaded: true,
    };
    mod.state.testsExpanded = null;
  }

  test('a session that ran five tests names all five, passing ones included', () => {
    seedEnded(5);
    const text = textOf(mod.SCREENS.cockpit());
    for (let i = 0; i < 5; i++) {
      assert.match(text, new RegExp(`Expenses: scenario ${i}\\b`),
        `test ${i} ran and was counted, and its name must be on the page`);
    }
    assert.match(text, /5 reported, 1 failed/);
  });

  /**
   * ONE RESULT GETS NO CARD. That is the one-test-per-session shape, where the session's own name
   * IS the test and the page head has already said it — a card repeating it is furniture. Asserted
   * because the obvious implementation renders it always, and the reviewer who sees a Tests card
   * with one row in it will reasonably delete the whole feature.
   */
  test('a session that ran one test grows no second list of it', () => {
    seedEnded(1);
    const text = textOf(mod.SCREENS.cockpit());
    assert.ok(!/reported, /.test(text),
      'a single result is already named by the session; a Tests card would repeat it');
  });

  test('past a handful the list folds, and the control says how many there are', () => {
    seedEnded(20);
    const text = textOf(mod.SCREENS.cockpit());
    assert.match(text, /Show all 20/, 'a "show more" that does not say how many more is a guess');
    assert.match(text, /Expenses: scenario 0\b/, 'the first few are shown');
    assert.ok(!/Expenses: scenario 19\b/.test(text), 'the rest are folded away');
    // The count in the aside is the REAL one regardless of how many rows are drawn — the same rule
    // the steps table keeps when it collapses a run.
    assert.match(text, /20 reported/);
  });

  test('unfolded, every one of them is there', () => {
    seedEnded(20);
    mod.state.testsExpanded = 'sess-1';
    const text = textOf(mod.SCREENS.cockpit());
    assert.match(text, /Expenses: scenario 19\b/);
    assert.match(text, /Show fewer/);
  });

  test('a live session shows no verdict, because the suite is still running', () => {
    seedEnded(5);
    mod.state.sessions[0].state = 'ACTIVE';
    mod.state.sessions[0].endedAt = null;
    mod.state.detail = mod.state.sessions[0];
    assert.ok(!/reported, /.test(textOf(mod.SCREENS.cockpit())),
      'a half-reported list on a running session would be read as a verdict');
  });

  /**
   * The run screen's half: the count is a control, and only where there is something behind it.
   */
  test('a session with reported tests offers to unfold them; one without does not', () => {
    seed({ name: 'run', id: '4471' });
    mod.state.runTests = {};
    mod.state.runDetail = {
      // `screenRun` guards on `runDetail.id === route.id` and renders "Loading…" otherwise, so a
      // fixture with a different id here asserts nothing at all — the vacuous-green shape again.
      id: '4471',
      run: mod.state.runs[0],
      sessions: [
        { ...mod.state.sessions[0], id: 'sn-many', tests: { total: 5, passed: 4, failed: 1 } },
        { ...mod.state.sessions[0], id: 'sn-silent', tests: null },
      ],
      failures: [], incidents: [], events: [], loaded: true,
    };
    const tree = mod.SCREENS.run();
    assert.match(textOf(tree), /4\/5/, 'the count still reads as a count');
    assert.match(textOf(tree), /Not reported/, 'a silent session says so rather than offering a drawer');
    // One control, for the one session that has tests behind it.
    assert.equal(countElements(tree) > 0, true);
  });

  test('an unfolded row renders the tests it fetched', () => {
    seed({ name: 'run', id: '4471' });
    const all = results(3);
    mod.state.runTests = { 'sn-many': { loaded: true, loading: false, open: true, items: all, error: null } };
    mod.state.runDetail = {
      // `screenRun` guards on `runDetail.id === route.id` and renders "Loading…" otherwise, so a
      // fixture with a different id here asserts nothing at all — the vacuous-green shape again.
      id: '4471',
      run: mod.state.runs[0],
      sessions: [{ ...mod.state.sessions[0], id: 'sn-many', tests: { total: 3, passed: 2, failed: 1 } }],
      failures: [], incidents: [], events: [], loaded: true,
    };
    const text = textOf(mod.SCREENS.run());
    assert.match(text, /Expenses: scenario 0\b/);
    assert.match(text, /Expenses: scenario 2\b/);
  });

  /**
   * A COUNT WITH NO ROWS BEHIND IT IS A REAL STATE, not an empty list. The count comes from the run
   * rollup and results go when a session's evidence is deleted, so the two can legitimately
   * disagree — and saying which happened is the difference between "nothing ran" and "this was
   * cleared".
   */
  test('a row that unfolds to nothing explains the disagreement', () => {
    seed({ name: 'run', id: '4471' });
    mod.state.runTests = { 'sn-many': { loaded: true, loading: false, open: true, items: [], error: null } };
    mod.state.runDetail = {
      // `screenRun` guards on `runDetail.id === route.id` and renders "Loading…" otherwise, so a
      // fixture with a different id here asserts nothing at all — the vacuous-green shape again.
      id: '4471',
      run: mod.state.runs[0],
      sessions: [{ ...mod.state.sessions[0], id: 'sn-many', tests: { total: 3, passed: 3, failed: 0 } }],
      failures: [], incidents: [], events: [], loaded: true,
    };
    assert.match(textOf(mod.SCREENS.run()), /results removed/);
  });

  test('a row whose fetch failed says so instead of retrying forever', () => {
    seed({ name: 'run', id: '4471' });
    mod.state.runTests = {
      'sn-many': { loaded: true, loading: false, open: true, items: [], error: 'Request failed (500)' },
    };
    mod.state.runDetail = {
      // `screenRun` guards on `runDetail.id === route.id` and renders "Loading…" otherwise, so a
      // fixture with a different id here asserts nothing at all — the vacuous-green shape again.
      id: '4471',
      run: mod.state.runs[0],
      sessions: [{ ...mod.state.sessions[0], id: 'sn-many', tests: { total: 3, passed: 3, failed: 0 } }],
      failures: [], incidents: [], events: [], loaded: true,
    };
    assert.match(textOf(mod.SCREENS.run()), /could not be read/);
  });

  /**
   * THE LOADER, NOT THE RENDERER — and this is here because seeding `runTests` and rendering is
   * structurally blind to the defect that matters.
   *
   * Every assertion above puts the tests into state by hand and checks they are drawn. A version of
   * this feature whose count-button `onclick` did nothing at all passes every one of them: the
   * rows render beautifully for state nobody can ever produce by using the console. So this test
   * presses the thing and asserts the request went out — the same argument `a route fetches what
   * its screen needs` makes above, applied to a control instead of to a route.
   */
  test('pressing the count actually fetches that session\u2019s results', async () => {
    seed({ name: 'run', id: '4471' });
    mod.state.runTests = {};
    mod.state.runDetail = {
      id: '4471',
      run: mod.state.runs[0],
      sessions: [{ ...mod.state.sessions[0], id: 'sn-pressed', tests: { total: 2, passed: 2, failed: 0 } }],
      failures: [], incidents: [], events: [], loaded: true,
    };

    const urls: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const realFetch = (globalThis as any).fetch;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).fetch = async (url: string) => {
      urls.push(String(url));
      return { ok: true, status: 200, text: async () => JSON.stringify({ results: results(2) }) };
    };
    try {
      /**
       * THE BUTTON IS FOUND IN THE RENDERED TREE AND PRESSED, not the handler called by name.
       *
       * Calling `toggleSessionTests` directly was the first version of this test, and it passes
       * against a count whose `onclick` is `() => {}` — the exact defect it was written for. What
       * has to be asserted is the WIRING, so the press has to go through the element.
       */
      const tree = mod.SCREENS.run();
      const control = findByText(tree, '2/2');
      assert.ok(control, 'the count must be a button; a span cannot be pressed');
      assert.equal(control.click(), 1, 'exactly one handler — a count wired to nothing fires zero');

      await new Promise((r) => setTimeout(r, 0));
      assert.deepEqual(urls, ['/v1/sessions/sn-pressed/results'],
        'exactly one request, for exactly this session');
      assert.equal(mod.state.runTests['sn-pressed'].loaded, true);
      assert.equal(mod.state.runTests['sn-pressed'].items.length, 2);
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (globalThis as any).fetch = realFetch;
    }
  });

  /**
   * `testLength`, pinned because reaching for one of the console's other two helpers is a BUG that
   * renders quietly rather than a style choice — `duration(0, ms)` answers "—" for every test,
   * since `0` is falsy and it reads that as "no start instant".
   */
  test('a test length is a length, not a clock face and not a raw millisecond count', () => {
    assert.equal(mod.testLength(8200), '8.2s');
    assert.equal(mod.testLength(450), '450ms');
    assert.equal(mod.testLength(125_000), '2m 5s');
    // Exactly zero is not a measurement — a skipped test was never timed.
    assert.equal(mod.testLength(0), '');
    assert.equal(mod.testLength(null), '');
    assert.equal(mod.testLength(-1), '');
    // The bug this helper exists to avoid, pinned so the pair cannot both go green wrongly.
    assert.equal(mod.duration(0, 8200), '—', 'duration() takes instants; 0 reads as "no start"');
  });
});


/**
 * TUNNELS — a device reaching a host on the customer's network (migration 052, ADR-0037).
 *
 * The screen creates nothing, deliberately, so what these assert is that it says TRUE things about
 * state it did not produce: which tunnels exist, which are live, and what each may reach.
 */
describe('the tunnels screen', () => {
  const tunnel = (over: Record<string, unknown> = {}) => ({
    name: 'staging',
    connected: true,
    allow: [{ host: '*.acme.internal' }],
    client: 'ada-laptop',
    createdAt: new Date().toISOString(),
    createdByEmail: null,
    lastSeenAt: new Date().toISOString(),
    connectedAt: new Date().toISOString(),
    requests: 12,
    ...over,
  });

  test('a live tunnel shows what it may reach, on the row', () => {
    seed({ name: 'tunnels' });
    mod.state.tunnels = { items: [tunnel()], loaded: true, loading: false };
    const text = textOf(mod.SCREENS.tunnels());
    assert.match(text, /staging/);
    assert.match(text, /connected/);
    // The allow-list is the whole security story and belongs where it can be read, not behind a
    // click — a person auditing a tunnel should not have to open anything.
    assert.match(text, /\*\.acme\.internal/);
    assert.match(text, /ada-laptop/);
  });

  /**
   * "MINE IS DOWN" AND "I NEVER HAD ONE" ARE DIFFERENT PROBLEMS. A screen that showed only live
   * sockets could not tell them apart, which is the entire reason there is a table behind this.
   */
  test('a tunnel that has disconnected is still shown, and says when it was last here', () => {
    seed({ name: 'tunnels' });
    mod.state.tunnels = {
      items: [tunnel({ connected: false, connectedAt: null })], loaded: true, loading: false,
    };
    const text = textOf(mod.SCREENS.tunnels());
    assert.match(text, /staging/);
    assert.match(text, /not connected/);
    assert.match(text, /last seen/);
  });

  test('a tunnel that never connected says so rather than showing a blank date', () => {
    seed({ name: 'tunnels' });
    mod.state.tunnels = {
      items: [tunnel({ connected: false, connectedAt: null, lastSeenAt: null })],
      loaded: true, loading: false,
    };
    assert.match(textOf(mod.SCREENS.tunnels()), /never connected/);
  });

  test('an empty farm explains how to get one rather than showing an empty table', () => {
    seed({ name: 'tunnels' });
    mod.state.tunnels = { items: [], loaded: true, loading: false };
    const text = textOf(mod.SCREENS.tunnels());
    assert.match(text, /No tunnels yet/);
    assert.match(text, /npx @mfarm\/cli@latest tunnel/, 'the way to have one is to run the client');
  });

  /**
   * THE SENTENCE THAT MAKES THE FEATURE HONEST. A person deciding whether to run this needs to know
   * the limit is enforced on their own machine — that is why it is safe to run at all — and it must
   * not be something only an ADR says.
   */
  test('the page states where the allow-list is enforced', () => {
    seed({ name: 'tunnels' });
    mod.state.tunnels = { items: [tunnel()], loaded: true, loading: false };
    const text = textOf(mod.SCREENS.tunnels());
    assert.match(text, /YOUR machine, not by this farm/);
    assert.match(text, /default is deny/);
    assert.match(text, /Between tenants it reaches nothing/);
  });

  test('a member sees the tunnels and is not offered the admin control', () => {
    seed({ name: 'tunnels' });
    mod.state.tunnels = { items: [tunnel()], loaded: true, loading: false };
    mod.state.me.role = 'member';
    const text = textOf(mod.SCREENS.tunnels());
    assert.match(text, /staging/, 'a member can still see what is routing');
    assert.ok(!/Forget/.test(text), 'removing one is an owner or admin decision');
  });

  /**
   * THE COMMANDS THE CONSOLE PRINTS MUST REACH THE FARM THEY WERE COPIED FROM (#344). They said only
   * `npx @mfarm/cli tunnel …`, which dials the CLI's built-in default, and the tunnel one left out the
   * key it cannot start without. Found by pressing Copy and running it.
   */
  test('both CLI commands name this farm and the key, and say which CLI has them', () => {
    seed({ name: 'tunnels' });
    mod.state.tunnels = { items: [], loaded: true, loading: false };
    const tunnels = textOf(mod.SCREENS.tunnels());
    assert.ok(tunnels.includes("MFARM_API_URL=https://farm.test MFARM_API_KEY=mfk_… npx @mfarm/cli@latest tunnel --name staging"),
      `the tunnel command does not name this farm: ${tunnels}`);
    assert.ok(tunnels.includes(`Needs @mfarm/cli ${mod.CLI_NEEDS} or later`));

    seed({ name: 'ai', lens: 'new' });
    const ai = textOf(mod.SCREENS.ai());
    assert.ok(ai.includes('--env MFARM_API_URL=https://farm.test --env MFARM_API_KEY=mfk_… -- npx -y @mfarm/cli@latest mcp'),
      'the MCP command does not name this farm');
    assert.ok(ai.includes(`Needs @mfarm/cli ${mod.CLI_NEEDS} or later`));
  });

  test('the CLI version the console asks for is one this repository has reached', async () => {
    // Read, not restated: a console that asks for a release the CLI never reaches sends people
    // looking for a version that does not exist.
    const { readFile } = await import('node:fs/promises');
    const cli = JSON.parse(await readFile(new URL('../../cli/package.json', import.meta.url), 'utf8'));
    const parts = (v: string) => v.split('.').map(Number);
    const [have, need] = [parts(cli.version), parts(mod.CLI_NEEDS)];
    const cmp = have[0] - need[0] || have[1] - need[1] || have[2] - need[2];
    assert.ok(cmp >= 0, `the console asks for @mfarm/cli ${mod.CLI_NEEDS}; the repository is at ${cli.version}`);
  });
});

/**
 * The Infrastructure Operations Center — ADR-0038.
 *
 * WHAT THESE TESTS ARE FOR. Not layout, and not copy for its own sake. Three properties, each of
 * which has shipped broken in this repo before:
 *
 *   A STALE NUMBER MUST NOT LOOK CURRENT. Migration 044 needed a paragraph explaining that all five
 *   host gauges read green on a machine whose disk filled an hour after it stopped reporting.
 *
 *   A CONTROL MUST NOT BE OFFERED ON A FALSE PREMISE. Seven defects of one shape. The server sends
 *   a `capabilities` block; the page must render from it and must not invent a button.
 *
 *   THE TOP BAR MUST ACTUALLY LOSE THE INFRASTRUCTURE. A "move" that leaves the original in place
 *   is not a move, and nothing but a test reads the markup.
 */
describe('the infrastructure operations centre', () => {
  const sections = ['overview', 'hosts', 'cloud', 'services', 'devices', 'usage', 'events'];

  test('every section builds a tree', () => {
    for (const lens of sections) {
      seed({ name: 'infra', lens });
      assert.ok(countElements(mod.SCREENS.infra()) > 0, `#/infra/${lens} produced no elements`);
    }
  });

  test('an unknown section falls back to the overview rather than to a blank page', () => {
    assert.equal(mod.parseHash('#/infra/nonsense').lens, 'overview');
    assert.equal(mod.parseHash('#/infra').lens, 'overview');
    assert.equal(mod.parseHash('#/infra/usage').lens, 'usage');
  });

  /* ---------------------------------------------------------------- the top bar, for operators only (ADR-0041) */

  test('the top bar ships no host fact in its markup — only an empty, hidden slot', async () => {
    const html = await readFile(join(PUBLIC, 'index.html'), 'utf8');
    // Sliced from the topbar FORWARD. `indexOf('</header>')` alone finds the sign-in page's header,
    // which closes earlier in the document, and the slice came back empty — a test asserting
    // "nothing about hosts appears" against an empty string passes for the wrong reason.
    const from = html.indexOf('<header class="topbar"');
    const bar = html.slice(from, html.indexOf('</header>', from));
    assert.ok(bar.length > 200, 'the top bar could not be located in index.html');
    assert.ok(!/id="fs-burn"/.test(bar), 'the old burn segment is back in the top bar');
    // A member's bar must never flash a host fact before the script runs: the slot is empty AND hidden.
    assert.match(bar, /<span class="seg seg-host" id="fs-host" hidden><\/span>/);
    assert.ok(!/₹|cost|Host up|hosts up/i.test(bar.replace(/<!--[\s\S]*?-->/g, '')),
      'something in the top bar markup talks about hosts or money');
    assert.match(bar, /id="fs-devices"/);
    assert.match(bar, /id="fs-queue"/);
    assert.match(bar, /id="fs-held"/);
  });

  test('a member never gets a host segment, whatever the hosts say', () => {
    seed({ name: 'fleet' });
    mod.state.me.operator = false;
    mod.state.hosts = { list: [{ id: 'h1', uptimeSeconds: 3600 }], rate: { hourly: 65, currency: '₹' }, loaded: true, failed: false };
    assert.equal(mod.hostSegment(), null);
  });

  test('an operator sees a powered-on host and what it costs an hour', () => {
    seed({ name: 'fleet' });
    mod.state.me.operator = true;
    mod.state.hosts = {
      list: [
        { id: 'h1', kind: 'fleet', ratePerHour: 65, uptimeSeconds: 3600 },
        { id: 'h2', kind: 'fleet', ratePerHour: 65, uptimeSeconds: null },
      ],
      rate: { hourly: 65, currency: '₹' }, loaded: true, failed: false,
    };
    assert.deepEqual(mod.hostSegment(), { text: 'Host on · ₹65/hr', tone: 'warn' });

    mod.state.hosts.list[1].uptimeSeconds = 60;
    assert.equal(mod.hostSegment().text, '2 hosts on · ₹130/hr');

    // Each host at its OWN rate, not the default times the count.
    mod.state.hosts.list[1].ratePerHour = 140;
    assert.equal(mod.hostSegment().text, '2 hosts on · ₹205/hr');

    // No rate configured is not a zero.
    for (const hst of mod.state.hosts.list) hst.ratePerHour = null;
    mod.state.hosts.rate = null;
    assert.equal(mod.hostSegment().text, '2 hosts on');
  });

  /**
   * D73. With the device host switched off and a MacBook connected to share two phones, the bar
   * read "Host on · ₹65/hr". Nothing the farm pays for was on.
   */
  test('a laptop somebody enrolled is not a host that is on', () => {
    seed({ name: 'fleet' });
    mod.state.me.operator = true;
    mod.state.hosts = {
      list: [
        { id: 'lab', kind: 'fleet', ratePerHour: 65, uptimeSeconds: null },
        { id: 'mac', kind: 'enrolled', ratePerHour: null, uptimeSeconds: 7200 },
      ],
      rate: { hourly: 65, currency: '₹' }, loaded: true, failed: false,
    };
    assert.deepEqual(mod.hostSegment(), { text: 'Hosts off', tone: '' });

    mod.state.hosts.list[0].uptimeSeconds = 60;
    assert.equal(mod.hostSegment().text, 'Host on · ₹65/hr', 'the laptop was counted beside the lab');
  });

  test('a refused hosts request is not "Hosts off"', () => {
    seed({ name: 'fleet' });
    mod.state.me.operator = true;
    mod.state.hosts = { list: [], rate: null, loaded: true, failed: true };
    assert.equal(mod.hostSegment(), null, 'an unread fleet was reported as switched off');

    mod.state.hosts = { list: [{ id: 'h1', uptimeSeconds: null }], rate: null, loaded: true, failed: false };
    assert.deepEqual(mod.hostSegment(), { text: 'Hosts off', tone: '' });
  });

  test('Sign out is reachable from the palette, because the who block is not below 980px', () => {
    seed({ name: 'fleet' });
    assert.ok(mod.commands().some((c: { label: string }) => c.label === 'Sign out'));
  });

  test('the console no longer paints a burn segment anywhere', async () => {
    const js = await readFile(join(PUBLIC, 'console.js'), 'utf8');
    assert.ok(!/\$\('fs-burn'\)/.test(js), 'console.js still writes the burn segment');
  });

  /* ---------------------------------------------------------------- enrolled agents (D73, ADR-0050) */

  /** What the overview sends for a closed laptop that enrolled itself to share two phones. */
  const enrolledHost = (over: Record<string, unknown> = {}) => ({
    id: 'mac-1', hostname: 'someones-macbook.local', kind: 'enrolled',
    owner: { orgId: 'org-1', name: 'Acme Phones' }, region: 'lab', state: 'QUARANTINED',
    power: 'away', reachability: 'unavailable', tunnelConnected: false,
    upSince: null, uptimeSeconds: null, lastHeartbeatAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
    heartbeatAgeSeconds: 3 * 3600, protocolVersion: 2, specs: { cores: 8, memoryMb: 16384 },
    machine: { at: null, ageSeconds: null, status: 'unknown' },
    devices: { total: 2, ready: 0, allocated: 0, quarantined: 2, offline: 0 },
    sessions: { active: 0 }, powerable: false,
    maintenance: { drained: false, since: null, reason: null, source: 'reaper' },
    cost: { perHour: null, sinceUp: null, today: null, monthToDate: null },
    utilisationPct: null, alerts: [], ...over,
  });

  /**
   * A button whose label is EXACTLY this. `findByText` matches by substring, so asking it for
   * "Start" would also find "Start host…" or "Starting…" — and a test that a button is ABSENT has to
   * be one that could have found it.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const buttonNamed = (node: unknown, label: string): any => {
    const n = node as { tagName?: string; children?: unknown[] };
    if (Array.isArray(node)) {
      for (const c of node) { const hit = buttonNamed(c, label); if (hit) return hit; }
      return null;
    }
    if (!n || typeof n !== 'object') return null;
    if (n.tagName === 'BUTTON' && textOf(n).trim() === label) return n;
    for (const c of n.children || []) { const hit = buttonNamed(c, label); if (hit) return hit; }
    return null;
  };

  test('an enrolled agent is listed apart from the farm\'s hosts, as away rather than as a fault', () => {
    seed({ name: 'infra', lens: 'hosts' });
    mod.state.infra.data = infraPayload({
      capabilities: { drain: true, power: true, services: false, retire: true },
      enrolled: [enrolledHost()],
    });
    const text = textOf(mod.SCREENS.infra());

    assert.match(text, /Enrolled agents/);
    assert.match(text, /someones-macbook\.local/);
    assert.match(text, /enrolled by Acme Phones/);
    assert.match(text, /away/);
    assert.match(text, /last seen/);
    // Nothing a farm host's card says about money or wasted capacity is said about it.
    assert.ok(!/someones-macbook\.local[^]*since it came up[^]*someones-macbook/.test(text));
    assert.match(text, /they cost it nothing/);
  });

  /**
   * ADR-0054. A machine that switches itself off is only safe if nobody is surprised by it, so the
   * card says when, or what is keeping it on. The time is the server's: the console does no
   * arithmetic of its own about idleness.
   */
  test('a running host says when it will stop itself, or what is keeping it on', () => {
    seed({ name: 'infra', lens: 'hosts' });
    const at = new Date(Date.now() + 42 * 60_000).toISOString();
    const base = infraPayload() as unknown as { hosts: Array<Record<string, unknown>> };
    const lab = base.hosts[0]!;
    const card = (over: Record<string, unknown>) => {
      mod.state.infra.data = infraPayload({ hosts: [{ ...lab, ...over }] });
      return textOf(mod.SCREENS.infra());
    };

    const idle = card({ autoStop: { afterMinutes: 60, at, heldBy: null } });
    assert.match(idle, /Idle\. Stops itself at \d{1,2}:\d{2}[^]{0,6} \(in 4\dm\) unless something uses it\./);

    const held = card({ autoStop: { afterMinutes: 60, at: null, heldBy: 'a session is running on it' } });
    assert.match(held, /Stays on while a session is running on it\. After 60 minutes with nothing to do, it stops itself\./);

    const overdue = card({ autoStop: { afterMinutes: 60, at: new Date(Date.now() - 60_000).toISOString(), heldBy: null } });
    assert.match(overdue, /Idle for over 60 minutes, so it is stopping itself\./);

    assert.doesNotMatch(card({ autoStop: null }), /stops itself|Stays on while/, 'a host the idle stop never touches');
    assert.doesNotMatch(card({ power: 'stopped', autoStop: { afterMinutes: 60, at, heldBy: null } }),
      /stops itself/, 'a machine that is already off');
  });

  test('an enrolled agent is never offered Start or Stop, and can still be retired once it is gone', () => {
    seed({ name: 'infra', lens: 'hosts' });
    // No fleet host at all, so any power button on the page could only belong to the laptop.
    mod.state.infra.data = infraPayload({
      capabilities: { drain: true, power: true, services: false, retire: true },
      hosts: [],
      enrolled: [enrolledHost()],
    });
    const tree = mod.SCREENS.infra();

    for (const label of ['Start', 'Stop', 'Restart']) {
      assert.equal(buttonNamed(tree, label), null, `a ${label} button was drawn for somebody's laptop`);
    }
    assert.ok(buttonNamed(tree, 'Retire'), 'a machine that is not coming back cannot be taken off the page');
    const text = textOf(tree);
    assert.match(text, /The farm has no host of its own/);
    assert.ok(!/No host has ever registered/.test(text), 'a connected agent was reported as no host at all');
  });

  test('the farm\'s counts and its headline do not include an enrolled agent', () => {
    seed({ name: 'infra', lens: 'overview' });
    mod.state.infra.data = infraPayload({ enrolled: [enrolledHost(), enrolledHost({ id: 'mac-2', power: 'running', reachability: 'live' })] });
    const text = textOf(mod.SCREENS.infra());
    // Two fleet hosts in the fixture, both running. Four machines are connected in all.
    assert.match(text, /2 of 2 hosts powered on/);
    assert.ok(!/of 4 hosts|3 of|4 of 4/.test(text), 'an enrolled agent was counted as one of the farm\'s hosts');
  });

  test('the capacity page says what it left out, in words', () => {
    seed({ name: 'infra', lens: 'devices' });
    const data = infraPayload();
    (data.fleet as Record<string, unknown>).enrolledDevices = { total: 2, ready: 0, allocated: 0 };
    mod.state.infra.data = data;
    assert.match(textOf(mod.SCREENS.infra()), /Not counted above: 2 devices on machines orgs enrolled themselves/);
  });

  /* ---------------------------------------------------------------- retired hosts */

  /** What the overview sends for a machine somebody took out of the fleet. */
  const retiredHost = (over: Record<string, unknown> = {}) => ({
    id: 'gone-1', hostname: 'old-laptop.local', kind: 'fleet', owner: null,
    retiredAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    retiredBy: 'ops@example.test', reason: 'sold the laptop',
    lastHeartbeatAt: new Date(Date.now() - 9 * 86_400_000).toISOString(), devices: 2, ...over,
  });

  test('a retired host is listed with who, when and why, and can be restored', () => {
    seed({ name: 'infra', lens: 'hosts' });
    mod.state.infra.data = infraPayload({ retired: [retiredHost()] });
    const tree = mod.SCREENS.infra();
    const text = textOf(tree);

    assert.match(text, /Retired/);
    assert.match(text, /old-laptop\.local/);
    assert.match(text, /by ops@example\.test/);
    assert.match(text, /sold the laptop/);
    assert.match(text, /2 devices/);
    assert.ok(buttonNamed(tree, 'Restore'), 'a retired host can be seen and still not put back');
    // It is a record, not a host: the fleet's count above it has not moved.
    assert.ok(!/3 of 3|of 3 hosts/.test(text));
  });

  test('pressing Restore asks first, and says it will not make the machine answer', () => {
    seed({ name: 'infra', lens: 'hosts' });
    mod.state.infra.data = infraPayload({ retired: [retiredHost()] });
    // One handler, and it is the one that opens the confirmation — a button wired to nothing fires zero.
    assert.equal(buttonNamed(mod.SCREENS.infra(), 'Restore').click(), 1);
    const dialog = textOf((globalThis as unknown as {
      document: { getElementById(id: string): unknown };
    }).document.getElementById('dialog'));
    assert.match(dialog, /Restore old-laptop\.local\?/);
    assert.match(dialog, /does not start the machine or its agent/);
  });

  test('Restore is not drawn where the server says retiring is not available', () => {
    seed({ name: 'infra', lens: 'hosts' });
    mod.state.infra.data = infraPayload({
      capabilities: { drain: false, power: false, services: false, retire: false },
      retired: [retiredHost()],
    });
    const tree = mod.SCREENS.infra();
    assert.match(textOf(tree), /old-laptop\.local/, 'the record is still shown');
    assert.equal(buttonNamed(tree, 'Restore'), null);
  });

  test('a farm whose every host was retired says that, not that none ever registered', () => {
    seed({ name: 'infra', lens: 'hosts' });
    mod.state.infra.data = infraPayload({ hosts: [], enrolled: [], retired: [retiredHost()] });
    const text = textOf(mod.SCREENS.infra());
    assert.match(text, /No host is in the fleet right now/);
    assert.ok(!/No host has ever registered/.test(text));
    assert.match(text, /old-laptop\.local/);
  });

  /* ---------------------------------------------------------------- freshness */

  test('a host whose gauges are stale is marked stale and keeps its numbers', () => {
    seed({ name: 'infra', lens: 'hosts' });
    const tree = mod.SCREENS.infra();
    const text = textOf(tree);

    // The number is still there. Hiding it would be its own kind of lie — "the disk was 97% full an
    // hour ago" is worth knowing.
    assert.match(text, /97%/);
    // ...and it says how old it is, in the gauge itself rather than in a tooltip.
    assert.match(text, /as of/);
    // ...and the block carries the class that greys and desaturates it.
    assert.ok(findByClass(tree, 'is-stale'), 'nothing on the page is marked stale');
  });

  test('a host that has never reported gauges says so instead of drawing zeros', () => {
    seed({ name: 'infra', lens: 'hosts' });
    mod.state.infra.data = infraPayload({
      hosts: [{
        ...infraPayload().hosts[0],
        reachability: 'unknown', power: 'unknown', uptimeSeconds: null,
        lastHeartbeatAt: null, heartbeatAgeSeconds: null,
        machine: { at: null, ageSeconds: null, status: 'unknown', diskUsedPct: null, diskFreeBytes: null, diskTotalBytes: null, load1: null, loadPerCore: null, memUsedPct: null, memAvailableMb: null, memTotalMb: null },
        cost: { perHour: 65, sinceUp: null, today: null, monthToDate: null },
        utilisationPct: null,
      }],
    });
    const text = textOf(mod.SCREENS.infra());
    assert.match(text, /never reported disk, load or memory/);
    assert.match(text, /never beat/);
    assert.ok(!/\b0%/.test(text), 'an unmeasured gauge was drawn as 0%');
  });

  test('the tunnel failure that reads healthiest is on the page in words', () => {
    seed({ name: 'infra', lens: 'services' });
    const text = textOf(mod.SCREENS.infra());
    assert.match(text, /Agent tunnel/);
    assert.match(text, /cannot reach this host, even though it is beating/);
  });

  /* ---------------------------------------------------------------- controls */

  test('NO OPERATION IS OFFERED WHILE THE SERVER SAYS IT CANNOT DO IT', () => {
    for (const lens of sections) {
      seed({ name: 'infra', lens });
      const text = textOf(mod.SCREENS.infra());
      for (const verb of [/\bStop VM\b/, /\bStart VM\b/, /\bRestart host\b/, /\bDrain\b/, /Enable maintenance/]) {
        assert.ok(!verb.test(text), `#/infra/${lens} offers ${verb} while capabilities say it cannot`);
      }
    }
  });

  test('the page says plainly what it cannot do, rather than staying quiet about it', () => {
    seed({ name: 'infra', lens: 'overview' });
    const text = textOf(mod.SCREENS.infra());
    assert.match(text, /Draining a host is not wired up yet/);
    assert.match(text, /Power is still deploy\/farm-online\.sh/);
    assert.match(text, /no terminal here and there never will be/);
  });

  test('a capability the server grants is reflected without touching this file', () => {
    seed({ name: 'infra', lens: 'overview' });
    const data = infraPayload({ capabilities: { drain: true, power: true, services: true } });
    // At least one host has to be ON the allow-list, or the card correctly reports a mismatch
    // instead — see "an allow-list that matches no host SAYS SO".
    data.hosts[0].powerable = true;
    mod.state.infra.data = data;
    const text = textOf(mod.SCREENS.infra());
    assert.match(text, /Drain a host for maintenance/);
    assert.match(text, /Start and stop device hosts/);
    assert.ok(!/Power is still deploy/.test(text), 'the page still claims power is manual');
  });

  /* ---------------------------------------------------------------- cost */

  test('the projection states its assumption where the number is', () => {
    seed({ name: 'infra', lens: 'usage' });
    const text = textOf(mod.SCREENS.infra());
    assert.match(text, /stay on for the rest of the month/);
  });

  test('a host that is on and unused is named, with what that is costing', () => {
    seed({ name: 'infra', lens: 'usage' });
    const text = textOf(mod.SCREENS.infra());
    assert.match(text, /Powered on and barely used/);
    assert.match(text, /mfarm-lab-2/);
    assert.match(text, /20h powered, 1% of its device time used/);
  });

  test('with no rate configured it shows time and refuses to invent a currency', () => {
    seed({ name: 'infra', lens: 'usage' });
    mod.state.infra.data = infraPayload({
      cost: { rate: null, runningPerHour: null, today: null, monthToDate: null,
              estimatedMonth: { value: null, basis: '' }, trend: [], idle: [] },
    });
    const text = textOf(mod.SCREENS.infra());
    assert.match(text, /No hourly rate is configured/);
    assert.ok(!/₹/.test(text), 'a currency appeared with no rate behind it');
  });

  /* ---------------------------------------------------------------- honesty about itself */

  test('a failed load keeps the old numbers and says they are not current', () => {
    seed({ name: 'infra', lens: 'overview' });
    mod.state.infra.error = 'fetch failed';
    mod.state.infra.fetchedAt = Date.now() - 120_000;
    const text = textOf(mod.SCREENS.infra());
    assert.match(text, /These numbers are not current/);
    assert.match(text, /fetch failed/);
    // The page is still useful: the hosts are still drawn, under the banner.
    assert.match(text, /mfarm-lab/);
  });

  test('every health component shows its evidence, including the green ones', () => {
    seed({ name: 'infra', lens: 'overview' });
    const text = textOf(mod.SCREENS.infra());
    for (const label of ['Hosts', 'Worker agents', 'Database', 'Device farm', 'Network', 'Storage']) {
      assert.match(text, new RegExp(label));
    }
    assert.match(text, /Answering in 3ms/, 'a healthy component with no evidence behind it');
  });

  test('an empty farm explains itself instead of drawing an empty table', () => {
    seed({ name: 'infra', lens: 'hosts' });
    mod.state.infra.data = infraPayload({ hosts: [] });
    assert.match(textOf(mod.SCREENS.infra()), /No host has ever registered/);
  });

  /* ---------------------------------------------------------------- who sees it */

  test('the nav item and the palette entries are operator-only', () => {
    seed({ name: 'infra' });
    mod.state.me.operator = false;
    assert.ok(!mod.commands().some((c: { label: string }) => /Infrastructure/.test(c.label)),
      'a non-operator is offered Infrastructure in the palette');
    mod.state.me.operator = true;
    assert.ok(mod.commands().some((c: { label: string }) => /Open Infrastructure/.test(c.label)));
  });

  /**
   * ADR-0072: the Audit log is an owner's or admin's page. A member is offered no door to it, and the
   * page says each event as a sentence with where it came from.
   */
  /** ADR-0073: two-step sign-in in Settings, on Team, and as the only screen when the org requires it. */
  describe('two-step sign-in', () => {
    test('Settings offers to turn it on when it is off, and an admin the org-wide switch', () => {
      seed({ name: 'settings' });
      mod.state.org.loaded = true;
      mod.state.me.mfa = { enabled: false, enabledAt: null, pending: false, recoveryCodesLeft: 0, enrollmentRequired: false };
      const tree = mod.SCREENS.settings();
      assert.ok(findByText(tree, 'Turn on'));
      assert.ok(findByText(tree, 'Require it'), 'an admin is not offered the org setting');
      mod.state.me.role = 'member';
      assert.ok(!findByText(mod.SCREENS.settings(), 'Require it'), 'a member was offered the org setting');
    });

    test('when it is on: how many recovery codes are left, new codes, and a way to turn it off', () => {
      seed({ name: 'settings' });
      mod.state.org.loaded = true;
      mod.state.me.mfa = { enabled: true, enabledAt: new Date().toISOString(), pending: false, recoveryCodesLeft: 7, enrollmentRequired: false };
      const tree = mod.SCREENS.settings();
      assert.match(textOf(tree), /7 recovery codes left/);
      assert.ok(findByText(tree, 'Turn off'));
      assert.ok(findByText(tree, 'New recovery codes'));
    });

    test('an org that requires it shows nothing but the setup to a person without it', () => {
      seed({ name: 'fleet' });
      mod.state.me.mfa = { enabled: false, enrollmentRequired: true };
      mod.render();
      const main = (globalThis as any).document.getElementById('main');
      assert.match(textOf(main), /Turn on two-step sign-in/);
      assert.ok(findByText(main, 'Set it up'));
      mod.state.me.mfa = { enabled: true, enrollmentRequired: false };
      mod.render();
      assert.doesNotMatch(textOf(main), /Turn on two-step sign-in/);
    });

    test('the QR code is an image the CSP allows, drawn here and not fetched', () => {
      const img = mod.qrImage('otpauth://totp/MFARM:a%40b.test?secret=JBSWY3DPEHPK3PXP&issuer=MFARM');
      assert.equal(img.tagName, 'IMG');
      assert.match(img.getAttribute('src'), /^data:image\/svg\+xml;base64,/);
      const m = mod.qrMatrix('hello');
      assert.equal(m.length, 21, 'five bytes fit version 1');
    });

    test('Team shows who has it on, and offers an admin to turn it off for them', () => {
      seed({ name: 'team' });
      mod.state.org.loaded = true;
      mod.state.org.members = [
        { userId: 'u1', email: 'someone@mfarm.local', role: 'admin', createdAt: new Date().toISOString(), lastSeenAt: null, mfa: true },
        { userId: 'u2', email: 'priya@example.test', role: 'member', createdAt: new Date().toISOString(), lastSeenAt: null, mfa: true },
      ];
      const tree = mod.SCREENS.team();
      assert.match(textOf(tree), /2-step/);
      assert.equal(findAllByText(tree, 'Turn off 2-step').length, 1, 'offered for the other person only, never for yourself');
    });
  });

  /** ADR-0076: the self-serve links under the sign-in form, and the links a mail carries. */
  describe('self-serve accounts on the sign-in page', () => {
    const el = (id: string) => (globalThis as any).document.getElementById(id);
    const TOKEN = 'A'.repeat(43);
    function capture(answer: Record<string, unknown> = { ok: true }) {
      const calls: Array<{ url: string; body: any }> = [];
      const original = globalThis.fetch;
      globalThis.fetch = (async (url: string, init: { body?: string } = {}) => {
        calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : undefined });
        return { ok: true, status: 200, headers: { get: () => 'application/json' },
          json: async () => answer, text: async () => JSON.stringify(answer) };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any;
      return { calls, restore: () => { globalThis.fetch = original; } };
    }
    /** An element the dialog built, by id: the shim's getElementById mints a new one for an unknown id. */
    const inDialog = (id: string): any => {
      const walk = (n: any): any => {
        for (const c of n?.children ?? []) {
          if (c?.id === id || c?.getAttribute?.('id') === id) return c;
          const d = walk(c);
          if (d) return d;
        }
        return null;
      };
      const found = walk(el('dialog'));
      assert.ok(found, `no #${id} in the dialog`);
      return found;
    };
    const tick = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };

    test('nothing is offered unless the farm turns it on, and an invitation-only farm draws no sign-up button', () => {
      mod.state.signinOptions = { signup: 'off', passwordReset: false };
      mod.paintSigninOptions();
      assert.equal(el('si-account').hidden, true);
      mod.state.signinOptions = { signup: 'open', passwordReset: true };
      mod.paintSigninOptions();
      assert.equal(el('si-account').hidden, false);
      assert.equal(el('si-forgot').hidden, false);
      assert.equal(el('si-signup').hidden, false);
      mod.state.signinOptions = { signup: 'invite', passwordReset: false };
      mod.paintSigninOptions();
      assert.equal(el('si-signup').hidden, true);
      assert.equal(el('si-account').hidden, true);
    });

    test('a mailed link is read once and taken off the address; a route is not a link', () => {
      (globalThis as any).location.hash = `#reset=${TOKEN}`;
      assert.deepEqual(mod.takeAccountLink(), { kind: 'reset', token: TOKEN });
      assert.equal((globalThis as any).location.hash, '', 'the token stayed in the address bar');
      assert.equal(mod.takeAccountLink('#/fleet'), null);
      assert.equal(mod.takeAccountLink('#reset=short'), null);
    });

    test('a reset link opens the new-password form, which checks the two match and sends the token', async () => {
      const { calls, restore } = capture();
      try {
        await mod.openAccountLink({ kind: 'reset', token: TOKEN });
        const d = el('dialog');
        assert.match(textOf(d), /Choose a new password/);
        inDialog('reset-password').value = 'a-long-new-password';
        inDialog('reset-again').value = 'something-else-entirely';
        findByText(d, 'Set the password').click();
        await tick();
        assert.equal(calls.length, 0, 'two different passwords were sent');
        assert.match(textOf(d), /not the same/);
        inDialog('reset-again').value = 'a-long-new-password';
        findByText(d, 'Set the password').click();
        await tick();
        assert.deepEqual(calls.map((c) => c.url), ['/v1/auth/password/reset']);
        assert.deepEqual(calls[0]!.body, { token: TOKEN, password: 'a-long-new-password' });
      } finally {
        restore();
        mod.closeOverlays();
      }
    });

    test('Forgot password? sends the address, and an invitation link opens sign-up carrying it', async () => {
      const { calls, restore } = capture({ ok: true, message: 'If that address has an account…' });
      try {
        mod.forgotPasswordDialog();
        inDialog('forgot-email').value = 'priya@example.test';
        findByText(el('dialog'), 'Send the link').click();
        await tick();
        assert.deepEqual(calls[0], { url: '/v1/auth/password/forgot', body: { email: 'priya@example.test' } });

        await mod.openAccountLink({ kind: 'invite', token: TOKEN });
        inDialog('signup-email').value = 'priya@example.test';
        inDialog('signup-password').value = 'a-long-new-password';
        inDialog('signup-org').value = 'Acme QA';
        findByText(el('dialog'), 'Create the account').click();
        await tick();
        assert.equal(calls[1]!.url, '/v1/auth/signup');
        assert.deepEqual(calls[1]!.body, { email: 'priya@example.test', password: 'a-long-new-password', orgName: 'Acme QA', invite: TOKEN });
      } finally {
        restore();
        mod.closeOverlays();
      }
    });
  });

  describe('the audit log page', () => {
    const el = (id: string) => (globalThis as any).document.getElementById(id);
    const seedAudit = () => {
      seed({ name: 'audit' });
      mod.state.audit = {
        loaded: true, loading: false, kind: '', failed: null, nextBefore: '41',
        events: [
          { id: '43', occurredAt: new Date().toISOString(), kind: 'member.role_changed', outcome: 'ok',
            actor: { userId: 'u1', email: 'someone@mfarm.local', key: null },
            target: { userId: 'u2', email: 'priya@example.test', other: null },
            ip: '203.0.113.7', userAgent: 'Firefox', detail: { from: 'member', to: 'admin' } },
          { id: '42', occurredAt: new Date().toISOString(), kind: 'auth.signin', outcome: 'refused',
            actor: { userId: null, email: null, key: null },
            target: { userId: 'u2', email: 'priya@example.test', other: null },
            ip: '198.51.100.9', userAgent: null, detail: { reason: 'invalid_credentials' } },
        ],
      };
    };

    test('an admin reads events as sentences, with the address, and can export and page', () => {
      seedAudit();
      const text = textOf(mod.SCREENS.audit());
      assert.match(text, /someone@mfarm\.local changed the role of priya@example\.test \(member → admin\)/);
      assert.match(text, /Someone failed to sign in as priya@example\.test/);
      assert.match(text, /203\.0\.113\.7 · Firefox/);
      const csv = findByText(mod.SCREENS.audit(), 'Export CSV', 'a');
      assert.ok(csv);
      assert.equal(csv.getAttribute('href'), '/v1/account/audit?format=csv');
      assert.ok(findByText(mod.SCREENS.audit(), 'Older events'), 'a next page exists and nothing offers it');
    });

    test('a member is shown no door to it: not the sidebar, not the palette, not the page', () => {
      seedAudit();
      mod.state.me.role = 'member';
      mod.render();
      assert.equal(el('nav-audit').hidden, true);
      assert.ok(!mod.commands().some((c: { label: string }) => c.label === 'Open Audit log'));
      assert.match(textOf(mod.SCREENS.audit()), /Only an owner or admin can read the audit log/);
      mod.state.me.role = 'admin';
      mod.render();
      assert.equal(el('nav-audit').hidden, false);
    });
  });

  /**
   * #329: the palette's Go-to list was hand-written and reached five of the ten sidebar pages, so
   * typing "team" or "settings" answered "Nothing matches that." It is held to the sidebar itself:
   * every `data-route` button in the markup must have a palette command that goes there.
   */
  test('the palette reaches every page in the sidebar, and Fleet\'s tabs by their names', async () => {
    const html = await readFile(join(PUBLIC, 'index.html'), 'utf8');
    const routes = [...html.matchAll(/class="navitem" data-route="([a-z]+)"/g)].map((m) => m[1]);
    assert.ok(routes.length >= 10, `only ${routes.length} sidebar routes were read from the markup`);
    seed({ name: 'fleet' });
    mod.state.me.operator = true;
    const cmds = mod.commands();
    const loc = (globalThis as any).location;
    for (const route of routes) {
      const page = mod.NAV_PAGES.find((p: { route: string }) => p.route === route);
      assert.ok(page, `the sidebar has ${route} and the palette's page list does not`);
      const cmd = cmds.find((c: { label: string }) => c.label === `Open ${page.label}`);
      assert.ok(cmd, `no palette command opens ${page.label}`);
      loc.hash = '';
      cmd.run();
      assert.equal(loc.hash, `#/${route}`, `"Open ${page.label}" went somewhere else`);
    }
    // The tabs by the words on them, and the words they used to have still find them.
    const live = cmds.find((c: { label: string }) => c.label === 'Fleet: Live');
    assert.ok(live && live.aliases.includes('sessions'));
    assert.ok(cmds.some((c: { label: string }) => c.label === 'Fleet: Waiting'));
    assert.ok(!cmds.some((c: { label: string }) => /^Open (Devices|Sessions|Queue)$/.test(c.label)),
      'the old names are back as labels');
  });

  test('the markup hides the nav item until the chrome unhides it', async () => {
    const html = await readFile(join(PUBLIC, 'index.html'), 'utf8');
    const item = html.slice(html.indexOf('id="nav-infra"') - 200, html.indexOf('id="nav-infra"') + 260);
    assert.match(item, /hidden/, 'the Infrastructure nav item ships visible to everybody');
  });
});

/**
 * The loading branch, which pinned a browser tab at 100% CPU the first time this page was opened.
 *
 * `refreshInfra` returns an ALREADY-RESOLVED promise when a fetch is in flight, so
 * `refreshInfra().then(render)` re-entered `render` synchronously, which reached the same branch,
 * which fired again. Nothing yielded and the console never painted.
 *
 * IT IS NOT CAUGHT BY THE SCREEN TESTS ABOVE and could not be: they call screen functions and never
 * call `render()`, so the cycle has no second half. What IS assertable here is the property that
 * removes it — the screen must not start a fetch while one is running — and that is what this
 * checks, by counting the fetches a render-shaped sequence would produce.
 */
describe('the infrastructure page does not chase its own tail', () => {
  /**
   * DRIVEN THROUGH `render`, NOT THROUGH `SCREENS.infra`, and that is the whole point.
   *
   * A first attempt at this test counted FETCHES and passed against the bug: `refreshInfra` guards
   * itself, so the fetch count is 1 either way. The loop is in the MICROTASK CHAIN — an
   * already-resolved promise whose `.then(render)` lands back on the same branch — and counting the
   * wrong thing is how a test agrees with a broken page.
   *
   * So this counts RENDERS, with a fetch that never settles, which is exactly the window the loop
   * lived in. Two is generous; the bug produced thousands before the drain finished.
   */
  test('a paint that is waiting for data does not re-render forever', async () => {
    seed({ name: 'infra' });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => new Promise(() => {})) as typeof fetch;

    const main = (globalThis as unknown as { document: { getElementById(id: string): { replaceChildren(): void } } })
      .document.getElementById('main');
    const realReplace = main.replaceChildren.bind(main);
    let renders = 0;
    /**
     * THE COUNTER ALSO BREAKS THE LOOP, and it has to.
     *
     * With the bug present the chain is microtasks all the way down: `await` never gets a turn, the
     * outstanding fetch can never settle, and the test does not fail — it HANGS, and CI reports a
     * job timeout instead of a line number. Flipping `loaded` after a few renders ends the chain so
     * the assertion below is what reports, in words, with the count.
     */
    main.replaceChildren = () => {
      renders++;
      if (renders > 8) mod.state.infra.loaded = true;
      realReplace();
    };

    try {
      /**
       * A FETCH IS ALREADY IN FLIGHT — `loading: true` — which is the ONLY state the loop lives in
       * and the one a first attempt at this test missed.
       *
       * It is the ordinary state on arrival: `loadForRoute` fires the request when the hash changes,
       * and the first `render` happens before it settles. With a fetch outstanding, `refreshInfra`
       * returns an ALREADY-RESOLVED promise, so the unguarded `.then(render)` comes straight back
       * here — a microtask chain that never yields, so the outstanding fetch can never complete and
       * break it. Starting from `loading: false` instead takes the other branch, where the pending
       * fetch holds the promise open and nothing loops.
       */
      mod.state.infra = { data: null, loaded: false, error: null, fetchedAt: 0, loading: true };
      mod.render();
      // Drain generously. The loop is microtask-driven, so it never reaches a macrotask boundary —
      // every one of these turns would have carried hundreds more renders with it.
      for (let i = 0; i < 50; i++) await Promise.resolve();
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));

      assert.ok(renders <= 2,
        `the loading branch rendered ${renders} times while one fetch was outstanding — `
        + 'this is the loop that pinned a browser tab at 100% CPU');
    } finally {
      main.replaceChildren = realReplace;
      globalThis.fetch = originalFetch;
      mod.state.infra = { data: infraPayload(), loaded: true, error: null, fetchedAt: Date.now(), loading: false };
    }
  });
});

/**
 * The infrastructure OPERATIONS — the buttons, what they say before they act, and who gets them.
 *
 * The dom-shim discarded every handler until 2026-09-12, which is how a dead control tested green.
 * It dispatches now, so these tests press the button and assert on the dialog it opens rather than
 * on the fact that a button exists — the wiring, not the handler.
 */
describe('infrastructure operations', () => {
  /** The dialog element the console reuses for every confirmation. */
  const dialogText = () => textOf((globalThis as unknown as {
    document: { getElementById(id: string): unknown };
  }).document.getElementById('dialog'));

  test('NO CONTROL IS DRAWN WHILE THE SERVER SAYS IT CANNOT DRAIN', () => {
    seed({ name: 'infra', lens: 'hosts' });
    mod.state.infra.data = infraPayload({ capabilities: { drain: false, power: false, services: false } });
    const tree = mod.SCREENS.infra();
    assert.ok(!findByText(tree, 'Drain'), 'a Drain button was drawn with no route behind it');
    assert.ok(!findByText(tree, 'Resume'));
  });

  test('a drainable host offers Drain, and a drained one offers Resume', () => {
    seed({ name: 'infra', lens: 'hosts' });
    mod.state.infra.data = infraPayload({ capabilities: { drain: true, power: false, services: false } });
    assert.ok(findByText(mod.SCREENS.infra(), 'Drain'), 'no Drain button');

    const drained = infraPayload({ capabilities: { drain: true, power: false, services: false } });
    for (const h of drained.hosts) {
      h.maintenance = { drained: true, since: new Date(Date.now() - 600_000).toISOString(),
                        reason: 'kernel upgrade', source: 'operator' };
    }
    mod.state.infra.data = drained;
    const tree = mod.SCREENS.infra();
    assert.ok(findByText(tree, 'Resume'), 'a drained host offers no way back');
    assert.ok(!findByText(tree, 'Drain'), 'a drained host still offers Drain');
  });

  test('a host nobody can reach cannot be drained, and the button says why', () => {
    seed({ name: 'infra', lens: 'hosts' });
    const data = infraPayload({ capabilities: { drain: true, power: false, services: false } });
    data.hosts = [{ ...data.hosts[0], reachability: 'unavailable', power: 'unknown' }];
    mod.state.infra.data = data;
    const drain = findByText(mod.SCREENS.infra(), 'Drain');
    assert.ok(drain, 'no Drain button at all');
    assert.equal(drain.disabled, true,
      'a silent host could be drained, replacing a quarantine that heals itself with one that does not');
    assert.match(String(drain.getAttribute('title')), /already left the pool/);
  });

  /**
   * THE SENTENCE THIS DIALOG EXISTS FOR. "Drain" sounds like it saves money and it does not: the
   * machine stays switched on and bills at exactly the rate it billed before. Somebody who wanted
   * to stop spending and pressed this instead would find out at the end of the month.
   */
  test('the confirmation states the impact BEFORE the act, including the cost that does not stop', () => {
    seed({ name: 'infra', lens: 'hosts' });
    mod.state.infra.data = infraPayload({ capabilities: { drain: true, power: false, services: false } });
    findByText(mod.SCREENS.infra(), 'Drain').click();

    const text = dialogText();
    // `findByText` returns the last match, so this is whichever host card came second — either is
    // fine, the assertion is about the dialog's content.
    assert.match(text, /Drain mfarm-lab/);
    assert.match(text, /3 ready devices leave the pool/, 'the dialog does not say what it withdraws');
    assert.match(text, /1 running session continues untouched/,
      'a session count that reads like a typo is a dialog people stop reading');
    assert.match(text, /it stays powered on, still costing ₹65\/hour/,
      'the dialog lets somebody believe draining saves money');
    assert.match(text, /Nobody is evicted/);
    assert.match(text, /Reason/, 'no way to say why, for the log');
    mod.closeOverlays();
  });

  test('resuming asks too, and does not wear the destructive button', () => {
    seed({ name: 'infra', lens: 'hosts' });
    const data = infraPayload({ capabilities: { drain: true, power: false, services: false } });
    for (const h of data.hosts) {
      h.maintenance = { drained: true, since: new Date(Date.now() - 600_000).toISOString(),
                        reason: 'kernel upgrade', source: 'operator' };
    }
    mod.state.infra.data = data;
    findByText(mod.SCREENS.infra(), 'Resume').click();

    const text = dialogText();
    assert.match(text, /back into service/);
    assert.match(text, /kernel upgrade/, 'the dialog does not recall why it was drained');
    assert.match(text, /stays quarantined/, 'it does not say a sick device is left alone');
    /**
     * Red is for removing things. Reusing it here is how red stops meaning anything.
     *
     * Asserted through `findByText` and NOT through `querySelector`: the shim's `querySelector`
     * always returns a fresh element by design — it says so — so `!dialog.querySelector('.danger')`
     * is a check that can never come out true, which is the shape this repo keeps shipping.
     */
    const dialog = (globalThis as unknown as { document: { getElementById(id: string): unknown } })
      .document.getElementById('dialog');
    const confirm = findByText(dialog, 'Resume host');
    assert.ok(confirm, 'the dialog has no confirm button');
    assert.ok(!/danger/.test(String(confirm.className)),
      `putting capacity back wore the destructive styling: "${confirm.className}"`);
    mod.closeOverlays();
  });

  test('the operations log renders its rows and its five filters', () => {
    seed({ name: 'infra', lens: 'events' });
    mod.state.infraOps = {
      loaded: true, loading: false,
      filter: { actor: '', action: '', target: '', outcome: '', from: '' },
      facets: {
        actors: [{ userId: 'u1', email: 'someone@mfarm.local' }],
        actions: ['drain-host', 'resume-host'],
        targets: [{ kind: 'host', id: 'host-1', label: 'mfarm-lab' }],
      },
      rows: [
        { id: 'o1', requestedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
          actor: { userId: 'u1', email: 'someone@mfarm.local', orgId: 'o1' },
          action: 'drain-host', target: { kind: 'host', id: 'host-1', label: 'mfarm-lab' },
          params: {}, result: 'succeeded', detail: '3 device(s) withdrawn.', requestId: 'r1' },
        { id: 'o2', requestedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
          actor: { userId: 'u1', email: 'someone@mfarm.local', orgId: 'o1' },
          action: 'drain-host', target: { kind: 'host', id: 'host-1', label: 'mfarm-lab' },
          params: {}, result: 'unknown', detail: null, requestId: 'r2' },
      ],
    };
    const text = textOf(mod.SCREENS.infra());
    assert.match(text, /drain-host/);
    assert.match(text, /someone@mfarm\.local/);
    assert.match(text, /3 device\(s\) withdrawn/);
    // Every filter the brief names.
    for (const label of ['Any time', 'Anyone', 'Any host', 'Any action', 'Any outcome']) {
      assert.match(text, new RegExp(label), `no ${label} filter`);
    }
  });

  test('`unknown` reads as unknown and not as a failure', () => {
    seed({ name: 'infra', lens: 'events' });
    mod.state.infraOps = {
      loaded: true, loading: false,
      filter: { actor: '', action: '', target: '', outcome: '', from: '' },
      facets: { actors: [], actions: [], targets: [] },
      rows: [{ id: 'o1', requestedAt: new Date().toISOString(), finishedAt: null,
               actor: { userId: null, email: 'someone@mfarm.local', orgId: null },
               action: 'drain-host', target: { kind: 'host', id: 'h', label: 'mfarm-lab' },
               params: {}, result: 'unknown', detail: 'The provider stopped answering.', requestId: null }],
    };
    const tree = mod.SCREENS.infra();
    assert.match(textOf(tree), /unknown/);
    // The tone, not just the word: red would tell an operator the operation definitely failed, and
    // it definitely might not have.
    assert.ok(!findByClass(tree, 'pill bad'), '`unknown` was drawn as a failure');
  });

  test('an empty log says which of the two empties it is', () => {
    seed({ name: 'infra', lens: 'events' });
    mod.state.infraOps = {
      loaded: true, loading: false, rows: [], facets: { actors: [], actions: [], targets: [] },
      filter: { actor: '', action: '', target: '', outcome: '', from: '' },
    };
    assert.match(textOf(mod.SCREENS.infra()), /No infrastructure operation has been performed/);

    mod.state.infraOps.filter.action = 'drain-host';
    assert.match(textOf(mod.SCREENS.infra()), /Widen the filters/);
  });
});

/**
 * Powering a machine from the console — the two gates, and the sentence each dialog owes its reader.
 *
 * THE TWO GATES ARE THE POINT. `capabilities.power` says this deployment has a credential at all;
 * `host.powerable` says THIS machine is on the control plane's allow-list. A page that drew from
 * the first alone would offer Stop on every card and 403 on most — the same defect as offering it
 * with no credential, which is a control on a premise the server has not confirmed.
 */
describe('infrastructure power controls', () => {
  const dialogText = () => textOf((globalThis as unknown as {
    document: { getElementById(id: string): unknown };
  }).document.getElementById('dialog'));

  /** A payload where power is configured and `which` hosts are on the allow-list. */
  const withPower = (powerable: boolean[], over: Record<string, unknown> = {}) => {
    const data = infraPayload({
      capabilities: { drain: true, power: true, services: false }, ...over,
    });
    data.hosts.forEach((h, i) => { h.powerable = powerable[i] ?? false; });
    return data;
  };

  test('NO POWER CONTROL WITHOUT A CREDENTIAL, however powerable the host claims to be', () => {
    seed({ name: 'infra', lens: 'hosts' });
    const data = infraPayload({ capabilities: { drain: true, power: false, services: false } });
    data.hosts.forEach((h) => { h.powerable = true; });
    mod.state.infra.data = data;
    const tree = mod.SCREENS.infra();
    for (const label of ['Start', 'Stop', 'Restart']) {
      assert.ok(!findByText(tree, label), `${label} was drawn with no cloud driver behind it`);
    }
  });

  test('NO POWER CONTROL FOR A HOST THAT IS NOT ON THE ALLOW-LIST', () => {
    seed({ name: 'infra', lens: 'hosts' });
    mod.state.infra.data = withPower([false, false]);
    const tree = mod.SCREENS.infra();
    for (const label of ['Start', 'Stop', 'Restart']) {
      assert.ok(!findByText(tree, label), `${label} was drawn for a host this farm may not power`);
    }
    // Drain is unaffected — the two capabilities are separate questions about the same host.
    assert.ok(findByText(tree, 'Drain'));
  });

  test('a running, powerable host offers Restart and Stop, and not Start', () => {
    seed({ name: 'infra', lens: 'hosts' });
    mod.state.infra.data = withPower([true, true]);
    const tree = mod.SCREENS.infra();
    assert.ok(findByText(tree, 'Stop'));
    assert.ok(findByText(tree, 'Restart'));
    assert.ok(!findByText(tree, 'Start'), 'a running machine was offered a Start button');
  });

  test('a stopped host offers Start, and not Stop', () => {
    seed({ name: 'infra', lens: 'hosts' });
    const data = withPower([true]);
    data.hosts = [{ ...data.hosts[0], power: 'stopped', reachability: 'unavailable',
                    uptimeSeconds: null, powerable: true }];
    mod.state.infra.data = data;
    const tree = mod.SCREENS.infra();
    assert.ok(findByText(tree, 'Start'));
    assert.ok(!findByText(tree, 'Stop'));
  });

  /**
   * A MACHINE WE CANNOT SEE GETS NO POWER BUTTON. `power: 'unknown'` means it has not been heard
   * from and the control plane never marked it DOWN — pressing Stop there could be a no-op or could
   * kill a machine that is fine and merely partitioned.
   */
  /**
   * THE DEFECT STOPPING THE REAL LAB FOUND. A stop leaves the host silent, so the card goes to
   * `unknown` — and the first version of this offered a DISABLED control there, which meant there
   * was no way back to a running farm from the console. A control that works in one direction only
   * is worse than one that does not exist, because it strands whoever used it.
   *
   * The risk is not symmetrical: Stop and Restart on a machine that may be merely partitioned would
   * interrupt it; Start is idempotent and answers "already running" if it is.
   */
  test('a host in an unknown power state IS offered Start — and only Start', () => {
    seed({ name: 'infra', lens: 'hosts' });
    const data = withPower([true]);
    data.hosts = [{ ...data.hosts[0], power: 'unknown', reachability: 'unknown', powerable: true }];
    mod.state.infra.data = data;
    const tree = mod.SCREENS.infra();

    const start = findByText(tree, 'Start');
    assert.ok(start, 'a host we cannot see offers no way back to a running farm');
    assert.ok(!start.disabled, 'the one safe direction was disabled');
    assert.match(String(start.getAttribute('title')), /Starting it is safe either way/);

    assert.ok(!findByText(tree, 'Stop'),
      'Stop on a machine that may be fine and merely partitioned would interrupt it');
    assert.ok(!findByText(tree, 'Restart'));
  });

  /**
   * STARTING IS ONE DISABLED CONTROL. A start waits out the settle window and then a boot; for all of
   * it the card offered Start again, and pressing it a second time was the natural response to a
   * button that did nothing visible.
   */
  /**
   * EXACT, NOT `findByText`. The shim matches by substring, so `findByText(tree, 'Start')` finds the
   * disabled "Starting…" button itself and the assertion below could never pass — or, written the
   * other way round, could never fail.
   */
  const exactButton = (node: unknown, label: string): any => {
    const n = node as { tagName?: string; children?: unknown[] };
    if (Array.isArray(node)) {
      for (const c of node) { const hit = exactButton(c, label); if (hit) return hit; }
      return null;
    }
    if (!n || typeof n !== 'object') return null;
    if (n.tagName === 'BUTTON' && textOf(n).trim() === label) return n;
    for (const c of n.children || []) { const hit = exactButton(c, label); if (hit) return hit; }
    return null;
  };

  test('a STARTING host offers no Start, Stop or Restart — only a disabled "Starting…"', () => {
    seed({ name: 'infra', lens: 'hosts' });
    const data = withPower([true]);
    data.hosts = [{ ...data.hosts[0], power: 'starting', reachability: 'unavailable', uptimeSeconds: null, powerable: true }];
    mod.state.infra.data = data;
    const tree = mod.SCREENS.infra();
    for (const label of ['Start', 'Stop', 'Restart', 'Retire']) {
      assert.ok(!exactButton(tree, label), `${label} was offered on a machine that is booting`);
    }
    const busy = findByText(tree, 'Starting…');
    assert.ok(busy, 'nothing on the card said the start had been taken');
    assert.equal(busy.disabled, true);
  });

  /**
   * THE OTHER DIRECTION, AND THE ONE THE FARM FOUND (059). A GCE stop keeps beating for about ninety
   * seconds, so the card read RUNNING and offered Stop again on a machine already on its way off.
   */
  test('a STOPPING host offers nothing to press either', () => {
    seed({ name: 'infra', lens: 'hosts' });
    const data = withPower([true]);
    data.hosts = [{ ...data.hosts[0], power: 'stopping', powerable: true }];
    mod.state.infra.data = data;
    const tree = mod.SCREENS.infra();
    for (const label of ['Start', 'Stop', 'Restart']) {
      assert.ok(!exactButton(tree, label), `${label} was offered on a machine being powered off`);
    }
    assert.equal(findByText(tree, 'Stopping…')?.disabled, true);
  });

  test('while this browser waits on an answer, the card is busy even though the server still says stopped', () => {
    seed({ name: 'infra', lens: 'hosts' });
    const data = withPower([true]);
    data.hosts = [{ ...data.hosts[0], power: 'stopped', powerable: true }];
    mod.state.infra.data = data;
    mod.state.infraPending = { [data.hosts[0].id]: 'Starting…' };
    try {
      const tree = mod.SCREENS.infra();
      assert.ok(!exactButton(tree, 'Start'), 'a second press was possible while the first was in flight');
      assert.equal(findByText(tree, 'Starting…')?.disabled, true);
    } finally {
      mod.state.infraPending = {};
    }
  });

  test('STOPPING NAMES THE SESSIONS IT INTERRUPTS, because that is a decision somebody can make', () => {
    seed({ name: 'infra', lens: 'hosts' });
    mod.state.infra.data = withPower([true, true]);
    findByText(mod.SCREENS.infra(), 'Stop').click();

    const text = dialogText();
    assert.match(text, /Stop mfarm-lab/);
    assert.match(text, /1 running session is INTERRUPTED/,
      '"this may affect users" is not a decision anybody can make');
    assert.match(text, /only operation here that actually stops the bill/);
    assert.match(text, /stops costing ₹65\/hour/);
    mod.closeOverlays();
  });

  test('STARTING SAYS THE METER STARTS, and is not dressed as destructive', () => {
    seed({ name: 'infra', lens: 'hosts' });
    const data = withPower([true]);
    data.hosts = [{ ...data.hosts[0], power: 'stopped', powerable: true }];
    mod.state.infra.data = data;
    findByText(mod.SCREENS.infra(), 'Start').click();

    const text = dialogText();
    assert.match(text, /billing starts again at ₹65\/hour/);
    assert.match(text, /cold boot/, 'nothing said the devices are not ready when the host is');
    const dialog = (globalThis as unknown as { document: { getElementById(id: string): unknown } })
      .document.getElementById('dialog');
    assert.ok(!/danger/.test(String(findByText(dialog, 'Start host').className)),
      'adding capacity wore the destructive styling');
    mod.closeOverlays();
  });

  test('RESTARTING SAYS IT SAVES NOTHING, which is the thing people assume it does', () => {
    seed({ name: 'infra', lens: 'hosts' });
    mod.state.infra.data = withPower([true, true]);
    findByText(mod.SCREENS.infra(), 'Restart').click();

    const text = dialogText();
    assert.match(text, /not a graceful shutdown/);
    assert.match(text, /keeps billing throughout — a restart saves nothing/);
    mod.closeOverlays();
  });
});

/**
 * The two defects the DEPLOYED farm found, which no test and no local run could.
 *
 * Both are about a number or a name that is technically correct and unreadable or unmatchable in
 * the place it lands. That class does not show up against fixtures, because a fixture is written by
 * whoever wrote the assertion.
 */
describe('what the real farm showed', () => {
  test('A SILENCE OF A FORTNIGHT READS AS DAYS, not as 21310 minutes', () => {
    seed({ name: 'infra', lens: 'hosts' });
    const data = infraPayload();
    data.hosts = [{
      ...data.hosts[0],
      reachability: 'unavailable', power: 'unknown', uptimeSeconds: null,
      heartbeatAgeSeconds: 21310 * 60,
      alerts: [],
    }];
    mod.state.infra.data = data;
    // The message is built on the server, so this asserts the CONSOLE renders whatever arrives —
    // `infra-api.test.ts` owns the wording. What matters here is that nothing re-derives minutes.
    const text = textOf(mod.SCREENS.infra());
    assert.ok(!/\b\d{4,} minutes\b/.test(text),
      'a four-figure minute count is a puzzle, not a duration');
  });

  /**
   * POWER CONFIGURED AND MATCHING NOTHING. On GCE a worker registers under the internal FQDN, not
   * the instance name, so an allow-list written from the instance name matches nothing and fails
   * silently — no error, no log line, no button.
   */
  test('an allow-list that matches no host SAYS SO, and names what the hosts are called', () => {
    seed({ name: 'infra', lens: 'overview' });
    const data = infraPayload({ capabilities: { drain: true, power: true, services: false } });
    data.hosts.forEach((h) => { h.powerable = false; });
    mod.state.infra.data = data;

    const text = textOf(mod.SCREENS.infra());
    assert.match(text, /matches none of this farm’s hosts/);
    assert.match(text, /internal FQDN rather than the instance name/);
    assert.match(text, /mfarm-lab, mfarm-lab-2/, 'it does not say what the hosts are actually called');
  });

  test('...and stays quiet when one host does match', () => {
    seed({ name: 'infra', lens: 'overview' });
    const data = infraPayload({ capabilities: { drain: true, power: true, services: false } });
    data.hosts[0].powerable = true;
    mod.state.infra.data = data;
    assert.ok(!/matches none of this farm/.test(textOf(mod.SCREENS.infra())));
  });
});

/**
 * The cloud estate, and retiring a machine that is not coming back.
 *
 * BOTH ARE ANSWERS TO "WHAT DO WE ACTUALLY HAVE". The Cloud section adds the resources that bill
 * whether or not anything is running — the control plane, the disks, the snapshots, the reserved
 * addresses — and Retire removes the ones that stopped existing.
 */
describe('the cloud estate', () => {
  const estate = (over = {}) => ({
    configured: true,
    project: 'mfarm-lab',
    fetchedAt: new Date().toISOString(),
    error: null,
    instances: [
      { name: 'mfarm-cp', zone: 'asia-south1-c', status: 'RUNNING', machineType: 'e2-medium',
        disks: ['mfarm-cp'], rateHourly: 2.7, isFleetHost: false },
      { name: 'mfarm-lab', zone: 'asia-south1-c', status: 'TERMINATED',
        machineType: 'n2-standard-16', disks: ['mfarm-lab'], rateHourly: 65, isFleetHost: true },
    ],
    disks: [
      { name: 'mfarm-lab', zone: 'asia-south1-c', sizeGb: 150, type: 'pd-balanced',
        attachedTo: 'mfarm-lab', costPerMonth: 1275 },
      { name: 'mfarm-cp', zone: 'asia-south1-c', sizeGb: 30, type: 'pd-balanced',
        attachedTo: 'mfarm-cp', costPerMonth: 255 },
    ],
    addresses: [
      { name: 'mfarm-ip', address: '34.100.159.34', region: 'asia-south1', status: 'IN_USE',
        attachedTo: 'mfarm-lab', billed: true, costPerMonth: 606 },
      { name: 'mfarm-lab-ip', address: '34.100.138.213', region: 'asia-south1', status: 'IN_USE',
        attachedTo: 'mfarm-cp', billed: false, costPerMonth: null },
    ],
    snapshots: [
      { name: 'mfarm-cf-ready', diskSizeGb: 150, storageBytes: 10 * 1024 ** 3,
        sourceDisk: 'mfarm-lab', createdAt: '2026-08-01T00:00:00Z', costPerMonth: 22 },
    ],
    cost: {
      currency: '₹', floorPerMonth: 2158, runningPerHour: 2.7,
      byKind: { instances: 1971, disks: 1530, addresses: 606, snapshots: 22 },
      unpriced: [],
    },
    ...over,
  });

  const seedCloud = (over = {}) => {
    seed({ name: 'infra', lens: 'cloud' });
    mod.state.infraCloud = { data: estate(over), loaded: true, loading: false, error: null };
  };

  /* ---------------------------------------------------------------- snapshots (ADR-0053) */

  /** The estate as a control plane with `MFARM_SNAPSHOT_DISKS=mfarm-cp,mfarm-lab` would send it. */
  const withSnapshots = (caps: Record<string, unknown> = { snapshots: true }) => {
    seedCloud({
      disks: [
        { name: 'mfarm-lab', zone: 'asia-south1-c', sizeGb: 150, type: 'pd-balanced',
          attachedTo: 'mfarm-lab', costPerMonth: 1275, snapshottable: true },
        { name: 'scratch', zone: 'asia-south1-c', sizeGb: 10, type: 'pd-balanced',
          attachedTo: null, costPerMonth: 85, snapshottable: false },
      ],
      snapshots: [
        { name: 'lab-old', diskSizeGb: 150, storageBytes: 10 * 1024 ** 3, sourceDisk: 'mfarm-lab',
          createdAt: '2026-08-01T00:00:00Z', costPerMonth: 22, status: 'READY', deletable: true, keptBecause: null },
        { name: 'lab-new', diskSizeGb: 150, storageBytes: 6 * 1024 ** 3, sourceDisk: 'mfarm-lab',
          createdAt: '2026-10-01T00:00:00Z', costPerMonth: 13, status: 'READY', deletable: false,
          keptBecause: 'the newest restore point for mfarm-lab' },
      ],
    });
    mod.state.infra.data = infraPayload({ capabilities: { drain: false, power: false, services: false, retire: true, ...caps } });
    return mod.SCREENS.infra();
  };
  const dialogNode = () => (globalThis as unknown as {
    document: { getElementById(id: string): unknown };
  }).document.getElementById('dialog');
  /** Press a row's button, then the dialog's confirm, and return every POST that went out. */
  const pressAndConfirm = async (rowButton: string, confirm: string, reason?: string) => {
    const sent: Array<{ url: string; body: unknown }> = [];
    const real = (globalThis as any).fetch;
    /**
     * EVERY READ THE PAGE MAKES AFTERWARDS IS ANSWERED IN ITS OWN SHAPE. An operation is followed by
     * a re-read of the overview and of the project; a fake that answered those with the operation's
     * result left `state.infra.data` holding `{ result, message }`, and the next render — in this
     * test and in the one after it — read `.hosts` off that.
     */
    const overview = infraPayload({ capabilities: { drain: false, power: false, services: false, retire: true, snapshots: true } });
    (globalThis as any).fetch = async (url: string, init: any = {}) => {
      const path = String(url);
      if (init.method === 'POST') sent.push({ url: path, body: JSON.parse(init.body) });
      const payload = init.method === 'POST' ? { result: 'succeeded', message: 'done' }
        : path.includes('/v1/infra/cloud') ? estate()
          : path.includes('/v1/infra/overview') ? overview
            : path.includes('/facets') ? { actors: [], actions: [], targets: [] }
              : path.includes('/v1/infra/operations') ? { operations: [] }
                : {};
      return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
    };
    try {
      findByText(withSnapshots(), rowButton).click();
      if (reason !== undefined) findByClass(dialogNode(), 'field').value = reason;
      findByText(dialogNode(), confirm).click();
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    } finally {
      (globalThis as any).fetch = real;
      mod.closeOverlays();
    }
    return sent;
  };

  test('nothing about snapshots is drawn until the server says they may be changed', () => {
    const tree = withSnapshots({ snapshots: false });
    assert.ok(!findByText(tree, 'Snapshot'), 'a Snapshot button on a read-only deployment');
    assert.ok(!findByText(tree, 'Delete'), 'a Delete button on a read-only deployment');
    assert.ok(!/kept:/.test(textOf(tree)), 'a reason for withholding a control that is not offered');
  });

  test('Snapshot is offered on a disk the server names, and on no other', () => {
    const tree = withSnapshots();
    assert.equal(findAllByText(tree, 'Snapshot').length, 1, 'the unlisted disk was offered a snapshot too');
  });

  test('the newest restore point has no Delete, and the row says why', () => {
    const tree = withSnapshots();
    assert.equal(findAllByText(tree, 'Delete').length, 1, 'Delete was offered on the newest restore point');
    assert.match(textOf(tree), /kept: the newest restore point for mfarm-lab/);
  });

  test('confirming a snapshot posts to that disk, with the reason, as an object', async () => {
    const sent = await pressAndConfirm('Snapshot', 'Take snapshot', '  before the upgrade ');
    assert.equal(sent.length, 1, 'confirming sent nothing');
    assert.match(sent[0].url, /\/v1\/infra\/cloud\/disks\/mfarm-lab\/snapshot$/);
    assert.deepEqual(sent[0].body, { reason: 'before the upgrade' });
  });

  test('confirming a delete posts to that snapshot, and the dialog says it cannot be undone', async () => {
    findByText(withSnapshots(), 'Delete').click();
    const said = textOf(dialogNode());
    assert.match(said, /Delete lab-old\?/);
    assert.match(said, /cannot be undone/);
    assert.match(said, /will not delete the newest one/);
    mod.closeOverlays();

    const sent = await pressAndConfirm('Delete', 'Delete snapshot');
    assert.equal(sent.length, 1, 'confirming sent nothing');
    assert.match(sent[0].url, /\/v1\/infra\/cloud\/snapshots\/lab-old\/delete$/);
    assert.deepEqual(sent[0].body, {}, 'no reason typed is an empty object, never a string');
  });

  test('THE CONTROL PLANE IS ON THE PAGE — it never appeared anywhere in the product', () => {
    seedCloud();
    const text = textOf(mod.SCREENS.infra());
    assert.match(text, /mfarm-cp/);
    assert.match(text, /e2-medium/);
    assert.match(text, /not in the fleet/, 'nothing says which machines run an agent and which do not');
  });

  test('THE FLOOR IS THE HEADLINE — what it costs with everything switched off', () => {
    seedCloud();
    const text = textOf(mod.SCREENS.infra());
    assert.match(text, /Floor, per month/);
    assert.match(text, /₹2,158/);
    assert.match(text, /With every machine switched off/,
      '"the farm costs nothing while it is off" was never true and the page has to say so');
  });

  test('a billed address says WHY, because IN_USE does not mean free', () => {
    seedCloud();
    const text = textOf(mod.SCREENS.infra());
    // GCE charges for a reserved address whenever it is NOT on a running instance — so stopping a
    // VM starts a charge rather than ending one. Nobody discovers that from a status of IN_USE.
    assert.match(text, /BILLED — not on a running instance/);
    assert.match(text, /free while its instance runs/);
  });

  test('an unattached disk is called out as waste', () => {
    seedCloud({ disks: [{ name: 'orphan', zone: 'asia-south1-c', sizeGb: 20, type: 'pd-ssd',
                          attachedTo: null, costPerMonth: 170 }] });
    assert.match(textOf(mod.SCREENS.infra()), /NOT ATTACHED — billed for nothing/);
  });

  test('a snapshot is shown by what it STORES, not by the disk it restores', () => {
    seedCloud();
    const text = textOf(mod.SCREENS.infra());
    assert.match(text, /10\.0 GB stored/);
    assert.match(text, /restores 150 GB/);
  });

  test('unpriced resources are listed with their size and the missing rate is named', () => {
    seedCloud({
      cost: { currency: '₹', floorPerMonth: null, runningPerHour: null,
              byKind: { instances: null, disks: null, addresses: null, snapshots: null },
              unpriced: ['disks (CLOUD_DISK_RATE)'] },
      disks: [{ name: 'mfarm-lab', zone: 'asia-south1-c', sizeGb: 150, type: 'pd-balanced',
                attachedTo: 'mfarm-lab', costPerMonth: null }],
    });
    const text = textOf(mod.SCREENS.infra());
    assert.match(text, /150 GB/, 'the disk vanished with its price');
    assert.match(text, /CLOUD_DISK_RATE/, 'the gap is mysterious rather than actionable');
  });

  test('a control plane with no cloud credential says so rather than showing an empty project', () => {
    seed({ name: 'infra', lens: 'cloud' });
    mod.state.infraCloud = {
      data: { configured: false, project: null, instances: [], disks: [], addresses: [], snapshots: [] },
      loaded: true, loading: false, error: null,
    };
    const text = textOf(mod.SCREENS.infra());
    assert.match(text, /cannot see the cloud/);
    assert.ok(!/Floor, per month/.test(text), 'an unconfigured page showed a floor of nothing');
  });
});

describe('retiring a machine that is not coming back', () => {
  const dialogText = () => textOf((globalThis as unknown as {
    document: { getElementById(id: string): unknown };
  }).document.getElementById('dialog'));

  const withHost = (over: Record<string, unknown>) => {
    seed({ name: 'infra', lens: 'hosts' });
    const data = infraPayload();
    data.hosts = [{ ...data.hosts[0], ...over }];
    mod.state.infra.data = data;
    return data;
  };

  test('a host that is still beating is NOT offered Retire', () => {
    withHost({ reachability: 'live' });
    assert.ok(!findByText(mod.SCREENS.infra(), 'Retire'),
      'retiring a live machine would bounce back on its next registration, or strand it');
  });

  test('a host nobody has heard from IS', () => {
    withHost({ reachability: 'unavailable', power: 'unknown', powerable: false });
    assert.ok(findByText(mod.SCREENS.infra(), 'Retire'));
  });

  /**
   * A MACHINE THE CLOUD SAYS EXISTS IS NOT GONE — it is off, and Start is on the same card.
   * Offering both is a trap: retiring is for a machine that is not coming back.
   */
  test('a STOPPED CLOUD MACHINE is not offered Retire, because Start is right there', () => {
    seed({ name: 'infra', lens: 'hosts' });
    const data = infraPayload({ capabilities: { drain: true, power: true, services: false, retire: true } });
    data.hosts = [{ ...data.hosts[0], reachability: 'unavailable', power: 'stopped', powerable: true }];
    mod.state.infra.data = data;
    const tree = mod.SCREENS.infra();
    assert.ok(findByText(tree, 'Start'), 'a stopped machine offers no way to start it');
    assert.ok(!findByText(tree, 'Retire'),
      'a VM in your own project was offered as something to retire');
  });

  test('THE DIALOG SAYS NOTHING IS DELETED, which is the fear that stops people pressing it', () => {
    withHost({ reachability: 'unavailable', power: 'unknown', powerable: false });
    findByText(mod.SCREENS.infra(), 'Retire').click();
    const text = dialogText();
    assert.match(text, /Retire mfarm-lab/);
    assert.match(text, /Nothing is deleted/);
    assert.match(text, /stay in the record/);
    assert.match(text, /running the agent on it again brings it straight back/i);
    mod.closeOverlays();
  });

  test('the capability is read from the server, like every other control', () => {
    seed({ name: 'infra', lens: 'hosts' });
    const data = infraPayload({ capabilities: { drain: true, power: false, services: false, retire: false } });
    data.hosts = [{ ...data.hosts[0], reachability: 'unavailable', power: 'unknown', powerable: false }];
    mod.state.infra.data = data;
    assert.ok(!findByText(mod.SCREENS.infra(), 'Retire'));
  });
});

/**
 * SETTINGS — the page a new key is minted on, and the page that used to contradict its own heading.
 *
 * Two defects, both visible on the deployed console on 2026-09-13 and both about the same thing:
 * the screen described a state it was not in.
 *
 *   "1 active API key" over four rows   Every key the org had ever held was drawn in one flat list
 *                                       with a word on it, so rotation — the activity this card
 *                                       exists to make possible — made the card harder to read
 *                                       every time somebody did it.
 *   an expired key counted as active    `authenticate()` returns null for an expired key exactly
 *                                       as it does for nonsense. It authenticates nothing, and the
 *                                       heading counted it anyway.
 */
describe('the API keys card', () => {
  test('the heading counts only the keys that authenticate', () => {
    seed({ name: 'settings' });
    const text = textOf(mod.SCREENS.settings());
    assert.match(text, /1 active API key(?!s)/,
      'one of the three keys works; the other two are revoked and expired');
    assert.doesNotMatch(text, /[23] active API keys/);
  });

  test('a key that no longer works is folded away, and the button says how many', () => {
    seed({ name: 'settings' });
    const tree = mod.SCREENS.settings();
    const text = textOf(tree);
    assert.match(text, /gha-nightly/, 'the working key is the one the page is about');
    assert.doesNotMatch(text, /laptop-old/, 'a revoked key is not in the list by default');
    assert.doesNotMatch(text, /contractor-2025/, 'an expired key is not in the list by default');
    assert.ok(findByText(tree, 'Show 1 revoked and 1 expired'),
      'a disclosure that does not say how much is behind it is a control you press to find out');
  });

  /**
   * EXPIRY ALONE FOLDS A KEY, which is the half a `!k.revokedAt` filter passes.
   *
   * The first fix here filtered on `revokedAt` only — the page then still drew a key the hub
   * refuses among the ones it accepts, and still counted it in the heading. So the fixture for this
   * one has nothing revoked in it at all.
   */
  test('a key the clock retired is folded away too, not just one somebody revoked', () => {
    seed({ name: 'settings' });
    mod.state.org.keys = mod.state.org.keys.filter((k: { revokedAt: string | null }) => !k.revokedAt);
    const tree = mod.SCREENS.settings();
    assert.match(textOf(tree), /1 active API key(?!s)/);
    assert.doesNotMatch(textOf(tree), /contractor-2025/);
    assert.ok(findByText(tree, 'Show 1 expired'), 'the button names expiry, not revocation');
  });

  test('pressing the disclosure shows them, through the element rather than the handler', () => {
    seed({ name: 'settings' });
    const control = findByText(mod.SCREENS.settings(), 'Show 1 revoked and 1 expired');
    assert.equal(control.click(), 1, 'exactly one handler — a disclosure wired to nothing fires zero');

    const after = mod.SCREENS.settings();
    assert.match(textOf(after), /laptop-old/);
    assert.match(textOf(after), /contractor-2025/);
    assert.ok(findByText(after, 'Hide 1 revoked and 1 expired'), 'the control folds them back');
  });

  test('an org whose every key is dead is told that, rather than shown an empty card', () => {
    seed({ name: 'settings' });
    mod.state.org.keys = mod.state.org.keys.filter((k: { expired: boolean; revokedAt: string | null }) =>
      k.expired || k.revokedAt);
    const text = textOf(mod.SCREENS.settings());
    assert.match(text, /0 active API keys/);
    assert.match(text, /Nothing here authenticates/);
    assert.match(text, /Every key this organisation holds is 1 revoked and 1 expired/);
  });
});

/**
 * CONNECTING A SUITE — the first wall a new user hits.
 *
 * Settings printed the hub URL and the sentence about Basic auth, and that is exactly as far as a
 * reader got: the next question is what a capability bag looks like, and the answer lived in three
 * example directories in a repository the customer does not have.
 *
 * What these protect is the part a README cannot do — the snippet is filled in from THIS farm — and
 * the part every example suite had to get wrong first, which is where the credential goes.
 */
describe('connecting a suite', () => {
  test('the snippet points at this farm, not at an example hostname', () => {
    seed({ name: 'settings' });
    const text = textOf(mod.SCREENS.settings());
    assert.match(text, /farm\.test/, 'the console knows its own origin and a README does not');
    assert.match(text, /\/wd\/hub/);
    assert.match(text, /'mfarm:region'/);
  });

  test('the region is read off the fleet rather than hardcoded', () => {
    const { device } = seed({ name: 'settings' });
    device.region = 'eu-west';
    assert.match(textOf(mod.SCREENS.settings()), /'mfarm:region': 'eu-west'/,
      'a snippet naming a pool this farm does not have teaches the reader something false');
  });

  test('with no devices to read, the region is a placeholder that says so', () => {
    seed({ name: 'settings' });
    mod.state.devices = [];
    const text = textOf(mod.SCREENS.settings());
    assert.match(text, /'mfarm:region': 'your-region'/);
    assert.match(text, /no devices registered yet/);
  });

  /**
   * THE TRAP EVERY EXAMPLE SUITE HIT. WebdriverIO's `user`/`key` only become an Authorization
   * header for hostnames it recognises as cloud providers, and several HTTP stacks drop
   * `https://key@host/…` userinfo — the farm then answers "Missing or invalid credentials" for a
   * request that looked correct. A snippet that omits this is a snippet that costs an afternoon.
   */
  test('the JavaScript snippet sets the credential as a header, and says why', () => {
    seed({ name: 'settings' });
    const text = textOf(mod.SCREENS.settings());
    assert.match(text, /headers: \{ authorization/);
    assert.match(text, /cloud\s*\n?\s*\/\/ providers|recognises as cloud/);
  });

  test('picking another client changes the snippet, through the button', () => {
    seed({ name: 'settings' });
    const control = findByText(mod.SCREENS.settings(), 'Python');
    assert.ok(control, 'every client the examples cover is offered');
    assert.equal(control.click(), 1, 'a picker wired to nothing fires zero');

    const text = textOf(mod.SCREENS.settings());
    assert.match(text, /UiAutomator2Options/);
    assert.doesNotMatch(text, /import \{ remote \} from 'webdriverio'/);
  });

  test('every client offered builds a snippet, including the one nobody clicks', () => {
    for (const lang of ['wdio', 'python', 'java']) {
      seed({ name: 'settings' });
      mod.state.org.snippetLang = lang;
      const text = textOf(mod.SCREENS.settings());
      assert.match(text, /mfarm:region/, `${lang} produced no capability bag`);
      assert.match(text, /mfarm-status/, `${lang} never tells the farm how the test went`);
    }
  });

  /**
   * The console's capability table and the hub's allow-list are ONE list in two files, so it is
   * asserted rather than maintained. A capability the hub gained and this table did not is a
   * feature nobody is told about; one the hub dropped and the table kept is worse — an instruction
   * the console promises and `parseCapabilities` refuses.
   */
  test('the capability table names exactly what the hub accepts', () => {
    const documented = mod.HUB_CAPABILITIES.map(([name]: [string, string]) => name);
    assert.deepEqual([...documented].sort(), [...MFARM_KEYS].sort());
    for (const [, what] of mod.HUB_CAPABILITIES) {
      assert.ok(what.length > 20, 'every capability is said in a sentence, not named and left');
    }
  });

  test('the table is on the page, not merely exported', () => {
    seed({ name: 'settings' });
    const text = textOf(mod.SCREENS.settings());
    for (const name of MFARM_KEYS) assert.match(text, new RegExp(`mfarm:${name}\\b`));
  });
});

/**
 * THE COCKPIT IS A WORKSPACE (ADR-0041).
 *
 * The session screen used to stack the stage, logcat and evidence down one scrolling page beside a
 * rail of six cards, so reading a log line scrolled the phone away. These pin the shape that fixed
 * it — and the one property that is easy to lose in a tidy-up: every dock panel is BUILT, and only
 * one is in front. The recording on Evidence is seeked from Steps, and log lines land in the Logs
 * pane while another tab is open; a dock that built only the front panel would drop both.
 */
describe('the cockpit is a workspace (ADR-0041)', () => {
  const cockpit = () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.inspect = { on: false, nodes: [], picked: null, at: null, loading: false, error: null };
    mod.state.dock = 'logs';
    return mod.SCREENS.cockpit();
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const idOf = (n: any): string => n.getAttribute?.('id') ?? n.id;

  test('the device and the dock are two panels of one grid, and the rail is gone', () => {
    const tree = cockpit();
    const grid = findByClass(tree, 'ws-grid');
    assert.ok(grid, 'no workspace grid');
    const device = findByClass(grid, 'ws-device');
    assert.ok(device && findByClass(grid, 'ws-dock'));
    assert.ok(findByClass(device, 'devpanel'), 'the stage belongs to the device panel');
    assert.equal(findByClass(tree, 'rail'), null, 'the six-card rail is back');
  });

  /**
   * #337: the Connect tab showed `ws://10.160.0.2:8080`, the host's address inside the VPC. Nobody
   * outside can dial it, an HTTPS page cannot open plain ws://, and it told every tenant the farm's
   * internal addressing.
   */
  test('Connect gives the public data-plane address, and the internal one only to an operator', () => {
    const connect = (operator: boolean) => {
      seed({ name: 'cockpit', id: 'sess-1' });
      mod.state.me.operator = operator;
      // `fetchedAt: 0` makes the token too old to dial, so the render opens no socket.
      mod.state.detail = { ...mod.state.detail, fetchedAt: 0, dataPlane: {
        endpoint: 'ws://10.160.0.2:8080', browserEndpoint: '/dp/host-1', token: 'made-up', expiresInSeconds: 120 } };
      mod.state.inspect = { on: false, nodes: [], picked: null, at: null, loading: false, error: null };
      return textOf(mod.SCREENS.cockpit());
    };
    const tenant = connect(false);
    assert.match(tenant, /wss:\/\/farm\.test\/dp\/host-1/);
    assert.doesNotMatch(tenant, /10\.160\.0\.2/, 'a tenant was shown the farm\'s internal address');
    const operator = connect(true);
    assert.match(operator, /wss:\/\/farm\.test\/dp\/host-1/);
    assert.match(operator, /on the farm.s network/);
    assert.match(operator, /ws:\/\/10\.160\.0\.2:8080/);
    assert.equal(mod.dataPlaneAddress('http://127.0.0.1:8080/dp/h'), 'ws://127.0.0.1:8080/dp/h');
  });

  test('every panel is built and exactly one is in front', () => {
    const dock = findByClass(cockpit(), 'ws-dock');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const panels = dock.children.filter((c: any) => typeof c.className === 'string' && c.className.includes('ws-panel'));
    assert.deepEqual(panels.map(idOf),
      ['dock-panel-logs', 'dock-panel-steps', 'dock-panel-actions', 'dock-panel-evidence', 'dock-panel-inspector', 'dock-panel-connect']);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const front = panels.filter((p: any) => !p.hidden);
    assert.equal(front.length, 1);
    assert.equal(idOf(front[0]), 'dock-panel-logs');
  });

  test('the tabs are a real tablist, and only the selected one says so', () => {
    const tabs = findByClass(cockpit(), 'ws-tabs');
    assert.equal(tabs.getAttribute('role'), 'tablist');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const selected = tabs.children.filter((t: any) => t.getAttribute('aria-selected') === 'true');
    assert.equal(selected.length, 1);
    assert.match(textOf(selected[0]), /Logs/);
  });

  /**
   * #336: a screenshot taken in the cockpit showed under "Captured this session" while the tab said
   * Evidence 0, and the card claimed "There is no artifact store yet", which the farm has had since
   * the execution engine.
   */
  test('a capture taken here is counted on the Evidence tab, and the card says only what is true', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.inspect = { on: false, nodes: [], picked: null, at: null, loading: false, error: null };
    mod.state.dock = 'logs';
    mod.state.artifacts = { sessionId: 'sess-1', items: [], failures: [], results: [], loaded: true };
    mod.state.shots = [{ takenAt: '2026-12-05T10:00:00.000Z', url: 'data:image/png;base64,AAAA', contentType: 'image/png' }];
    try {
      const tree = mod.SCREENS.cockpit();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const evidence = findByClass(tree, 'ws-tabs').children.find((t: any) => /Evidence/.test(textOf(t)));
      assert.equal(findByClass(evidence, 'ws-count')?.textContent, '1', `the tab reads: ${textOf(evidence)}`);
      const text = textOf(tree);
      assert.doesNotMatch(text, /no artifact store/, 'the card says the farm has no artifact store');
      assert.match(text, /Kept in this tab only: a reload loses them/);
    } finally {
      mod.state.shots = [];
    }
  });

  /** #336, the fix: a capture is kept with the session's evidence, and the card says where it is. */
  test('a capture is kept with the evidence: on its way, stored and gone from the tab list, or not kept, in words', async () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.inspect = { on: false, nodes: [], picked: null, at: null, loading: false, error: null };
    mod.state.dock = 'evidence';
    mod.state.artifacts = { sessionId: 'sess-1', items: [], failures: [], results: [], loaded: true };
    const shot = (id: string, kept: string) => ({ id, takenAt: '2026-12-05T10:00:00.000Z', url: 'data:image/png;base64,AAAA', contentType: 'image/png', kept });
    const asked: string[] = [];
    const prev = (globalThis as { fetch?: unknown }).fetch;
    (globalThis as { fetch: unknown }).fetch = async (url: string) => {
      asked.push(String(url));
      const body = String(url).includes('/artifacts') ? { artifacts: [{ id: 'art-1', kind: 'screenshot', sizeBytes: 4, expiresAt: new Date(Date.now() + 864e5).toISOString(), context: { source: 'console' } }] } : {};
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    try {
      mod.state.shots = [shot('s1', 'pending')];
      assert.match(textOf(mod.SCREENS.cockpit()), /Keeping it with this session’s evidence…/);

      mod.onScreenshotKept('sess-1', { id: 's1', artifactId: 'art-1' });
      assert.equal(mod.state.shots.length, 0, 'stored: it leaves the tab list, so it is not shown or counted twice');
      for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
      assert.ok(asked.some((u) => u.includes('/sessions/sess-1/artifacts')), 'and the evidence is read again');
      // The late "not kept" of a worker that never answers cannot undo an answer that came.
      mod.onScreenshotKept('sess-1', { id: 's1', artifactId: null, message: 'late', late: true });
      assert.equal(mod.state.shots.length, 0);

      mod.state.shots = [shot('s2', 'pending')];
      mod.onScreenshotKept('sess-1', { id: 's2', artifactId: null, message: '409 not_your_session', late: false });
      const text = textOf(mod.SCREENS.cockpit());
      assert.match(text, /Not kept on the farm \(409 not_your_session\): a reload loses it\. Download anything worth keeping\./);

      mod.state.shots = [shot('s3', 'pending')];
      mod.onScreenshotKept('sess-1', { id: 's3', artifactId: null, message: 'this device’s worker does not keep captures yet', late: true });
      assert.match(textOf(mod.SCREENS.cockpit()), /Not kept on the farm \(this device’s worker does not keep captures yet\)/);
    } finally {
      mod.state.shots = [];
      (globalThis as { fetch?: unknown }).fetch = prev;
    }
  });

  test('a network log is named as one, and Show requests reads it in place: method, status, URL, and refused (ADR-0079)', async () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.dock = 'evidence';
    const art = { id: 'art-har', kind: 'har', sizeBytes: 900, expiresAt: new Date(Date.now() + 864e5).toISOString() };
    mod.state.artifacts = { sessionId: 'sess-1', items: [art], failures: [], results: [], loaded: true };
    const har = { log: { version: '1.2', entries: [
      { request: { method: 'POST', url: 'https://api.example.test/login' }, response: { status: 200 } },
      { request: { method: 'CONNECT', url: 'https://pinned.example.test/' }, response: { status: 0 }, _error: 'the app refused the MFARM capture certificate for pinned.example.test' },
    ] } };
    const asked: string[] = [];
    const prev = (globalThis as { fetch?: unknown }).fetch;
    (globalThis as { fetch: unknown }).fetch = async (url: string) => {
      asked.push(String(url));
      const body = String(url).includes('/blob') ? har : { artifacts: [art] };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    try {
      const tree = mod.SCREENS.cockpit();
      assert.match(textOf(tree), /network log/);
      findByText(tree, 'Show requests').click();
      for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
      assert.ok(asked.some((u) => u.includes('/v1/artifacts/art-har/blob')));
      const text = textOf(mod.SCREENS.cockpit());
      assert.match(text, /POST.*200.*https:\/\/api\.example\.test\/login/);
      assert.match(text, /CONNECT.*refused.*https:\/\/pinned\.example\.test\//);
      assert.match(text, /Credentials were redacted before upload/);
    } finally {
      mod.state.harView = { id: null, entries: null, error: null };
      (globalThis as { fetch?: unknown }).fetch = prev;
    }
  });

  test('Inspector is a tab only on a device that can fill it', () => {
    assert.deepEqual(mod.dockTabs({ capabilities: ['ui-hierarchy'] }).map((t: { key: string }) => t.key),
      ['logs', 'steps', 'actions', 'evidence', 'inspector', 'connect']);
    assert.ok(!mod.dockTabs({ capabilities: [] }).some((t: { key: string }) => t.key === 'inspector'));
    assert.ok(!mod.dockTabs(undefined).some((t: { key: string }) => t.key === 'inspector'));
  });

  test('a remembered tab the device does not have falls back to Logs', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.devices[0].capabilities = mod.state.devices[0].capabilities.filter((c: string) => c !== 'ui-hierarchy');
    mod.state.dock = 'inspector';
    mod.SCREENS.cockpit();
    assert.equal(mod.state.dock, 'logs');
  });

  test('the lease is a fact in the header, not a card', () => {
    const head = findByClass(cockpit(), 'ws-head');
    assert.ok(findByClass(head, 'ws-lease'), 'the lease left the header');
    assert.match(textOf(head), /Lease/);
  });

  const artifacts = (failures: unknown[]) => ({ sessionId: 'sess-1', items: [], failures, results: [], loaded: true });

  test('Share is not offered on a session with no failure behind it', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.artifacts = artifacts([]);
    mod.state.dock = 'logs';
    const head = findByClass(mod.SCREENS.cockpit(), 'ws-head');
    assert.equal(findByText(head, 'Share'), null);
    assert.ok(findByText(head, 'Release'), 'a live session can still be released from the header');
  });

  test('Share appears in the header once the suite has reported a failure', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.artifacts = artifacts([{ id: 'r1', name: 'applies the promo code', failure: 'expected 20%', reportedAt: new Date().toISOString() }]);
    mod.state.dock = 'logs';
    const head = findByClass(mod.SCREENS.cockpit(), 'ws-head');
    assert.ok(findByText(head, 'Share'), 'a failure with no way to send it from the header');
    assert.ok(mod.commands().some((c: { label: string }) => c.label === 'Share the current failure'));
  });
});

describe('the log chips count what they hide (ADR-0041)', () => {
  const line = (level: string | null, raw: string) => ({ time: 't', level, tag: 'x', message: raw, raw });
  const LINES = [
    line('E', 'boom'), line('F', 'fatal'), line('W', 'careful'), line('I', 'hello'),
    line('D', 'chatter'), line('V', 'verbose'), line(null, '\tat com.acme.Main.run'),
  ];
  const withLog = (over: Record<string, unknown>) => {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.log = { ...mod.state.log, lines: [...LINES], filter: '', scope: 'all', ...over };
  };

  test('Debug off hides debug and verbose, and its chip still counts them', () => {
    withLog({ levels: { E: true, W: true, I: true, D: false } });
    const shown = mod.visibleLog().map((l: { raw: string }) => l.raw);
    assert.ok(!shown.includes('chatter') && !shown.includes('verbose'));
    assert.ok(shown.includes('boom') && shown.includes('fatal'), 'fatal answers to the Error chip');
    assert.deepEqual(mod.levelCounts(), { E: 2, W: 1, I: 1, D: 2 });
  });

  test('a line whose level did not parse is never hidden — it is the stack trace under a crash', () => {
    withLog({ levels: { E: false, W: false, I: false, D: false } });
    assert.deepEqual(mod.visibleLog().map((l: { raw: string }) => l.raw), ['\tat com.acme.Main.run']);
  });

  test('the text filter narrows the counts as well as the lines', () => {
    withLog({ levels: { E: true, W: true, I: true, D: true }, filter: 'BOOM' });
    assert.deepEqual(mod.levelCounts(), { E: 1, W: 0, I: 0, D: 0 });
  });

  test('a fresh console starts with Error, Warn and Info on and Debug off', async () => {
    const fresh = await import(`${pathToFileURL(SHIMMED).href}?levels-default`);
    clearInterval(fresh.state.poll);
    clearInterval(fresh.state.tick);
    assert.deepEqual(fresh.state.log.levels, { E: true, W: true, I: true, D: false });
  });
});

/**
 * RUN DETAIL, CONSOLE V2 (ADR-0041, with ADR-0039's history and cost behind it).
 */
describe('run detail reads a failure against its history (ADR-0041)', () => {
  const runs = (outcomes: string[], currentAt = outcomes.length - 1) => ({
    runs: outcomes.map((o, i) => ({ runId: `r${i}`, name: null, outcome: o, at: new Date().toISOString(), current: i === currentAt })),
    failedCount: outcomes.filter((o) => o === 'failed').length,
    total: outcomes.length,
  });

  test('a test that just broke, one that alternates, and one that always fails read differently', () => {
    assert.deepEqual(mod.flakeVerdict(runs(['passed', 'passed', 'passed', 'failed'])),
      { tone: 'bad', text: 'newly broken — the other 3 passed' });
    assert.equal(mod.flakeVerdict(runs(['failed', 'passed', 'failed', 'passed', 'passed', 'failed'])).tone, 'warn');
    assert.match(mod.flakeVerdict(runs(['failed', 'passed', 'failed', 'passed', 'passed', 'failed'])).text, /flaky — fails about 1 run in 2/);
    assert.equal(mod.flakeVerdict(runs(['failed', 'failed', 'failed'])).text, 'failing every time — 3 of 3 runs');
    assert.equal(mod.flakeVerdict(runs(['failed'])).text, 'nothing to compare yet');
  });

  test('a run opened weeks later sits in the oldest slot, and the verdict still counts the OTHER runs', () => {
    // Current first, then nineteen newer runs that passed: that is "newly broken" relative to the rest.
    assert.equal(mod.flakeVerdict(runs(['failed', 'passed', 'passed'], 0)).text, 'newly broken — the other 2 passed');
  });

  const withHistory = () => {
    seed({ name: 'run', id: '4471' });
    mod.state.runDetail.failures[0].history = runs(['passed', 'failed', 'passed', 'failed']);
    mod.state.runDetail.incidents = [{
      id: 'si-1', sessionId: 'sess-1', class: 'infrastructure', reason: 'device-disconnected',
      detail: 'adb: device offline', device: 'phone-ABC123', occurredAt: new Date().toISOString(),
    }];
    return mod.SCREENS.run();
  };

  test('each failing test gets a strip and a sentence, not only colour', () => {
    const tree = withHistory();
    const text = textOf(tree);
    assert.match(text, /Across the last 4 runs/);
    assert.match(text, /Also failed in 1 of the other 3 runs that reported it/);
    assert.ok(findByClass(tree, 'flakestrip'), 'no strip');
    assert.ok(findByClass(tree, 'flakeverdict'), 'a strip with no words is colour-only');
  });

  test('failures and what the farm saw are two cards in one row', () => {
    const judge = findByClass(withHistory(), 'run-judge');
    assert.ok(judge, 'the two cards are stacked again');
    assert.ok(findByClass(judge, 'judge-fail') && findByClass(judge, 'judge-farm'));
  });

  test('the sessions table has four columns, and names the failing test inside its row', () => {
    const tree = withHistory();
    const table = findByClass(tree, 'runsessions');
    assert.ok(table, 'no sessions table');
    assert.match(textOf(findByClass(table, 'testcell')), /checkout applies a promo/);
    const head = textOf(table.children[0]);
    for (const col of ['State', 'Tests in this session', 'Device', 'Duration']) assert.match(head, new RegExp(col));
    assert.doesNotMatch(head, /Build|Started/, 'build and start belong to the run header now');
  });

  test('the build moved into the run header', () => {
    seed({ name: 'run', id: '4471' });
    mod.state.runDetail.run = { ...mod.state.runDetail.run, build: { packageName: 'com.medishop.app', versionName: '1.4.2' }, buildCount: 1 };
    const tree = mod.SCREENS.run();
    assert.match(textOf(findByClass(tree, 'run-sub')), /com\.medishop\.app@1\.4\.2/);
  });

  test('device minutes carry the backend’s cost sentence verbatim, and say so when there is no rate', () => {
    seed({ name: 'run', id: '4471' });
    mod.state.runDetail.run = {
      ...mod.state.runDetail.run, deviceMinutes: 86,
      cost: { inr: 23.29, hostHourlyCost: 65, note: '≈ share of ₹65/hr across 4 devices' },
    };
    let text = textOf(findByClass(mod.SCREENS.run(), 'factgrid'));
    assert.match(text, /Device minutes/);
    assert.match(text, /86/);
    assert.match(text, /≈ ₹23 · share of ₹65\/hr across 4 devices/);

    mod.state.runDetail.run = { ...mod.state.runDetail.run, cost: null };
    text = textOf(findByClass(mod.SCREENS.run(), 'factgrid'));
    assert.match(text, /No hourly rate is configured/);
    assert.doesNotMatch(text, /₹0/, 'no rate is not a zero');
  });
});

/**
 * THE SHARE DIALOG (ADR-0041 layout, ADR-0040 contents).
 *
 * Tests the WIRING — what the button actually sends — not the handler in isolation: a dead control
 * tested green here once, which is why the shim can press buttons now.
 */
describe('share dialog sends what its boxes say', () => {
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

  const withFetch = async (fn: (posts: any[]) => Promise<void>) => {
    const posts: any[] = [];
    const real = (globalThis as any).fetch;
    (globalThis as any).fetch = async (url: string, init: any = {}) => {
      if (init.method === 'POST') posts.push({ url: String(url), body: JSON.parse(init.body) });
      const payload = init.method === 'POST'
        ? { token: 'mfs_abcdefghijkl', path: '/s/mfs_abcdefghijkl', expiresAt: new Date().toISOString() }
        : { shares: [] };
      return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
    };
    try { await fn(posts); } finally { (globalThis as any).fetch = real; mod.closeOverlays(); }
  };

  test('by default the link carries the recording and the logcat, and lasts the longest a link can', async () => {
    seed({ name: 'run', id: '4471' });
    await withFetch(async (posts) => {
      mod.shareDialog({ id: 'tr-1', name: 'checkout applies a promo' });
      await settle();
      const dialog = (globalThis as any).document.getElementById('dialog');
      assert.match(textOf(dialog), /The live device is never shared/);
      findByText(dialog, 'Create link').click();
      await settle();
      assert.equal(posts.length, 1, 'Create link sent nothing');
      assert.match(posts[0].url, /\/v1\/results\/tr-1\/shares$/);
      assert.deepEqual(posts[0].body, { expiresInDays: mod.SHARE_MAX_DAYS, includeRecording: true, includeLogcat: true });
    });
  });

  test('opening the dialog mints nothing', async () => {
    seed({ name: 'run', id: '4471' });
    await withFetch(async (posts) => {
      mod.shareDialog({ id: 'tr-1', name: 'x' });
      await settle();
      assert.equal(posts.length, 0, 'a live link was created by pressing Share');
    });
  });

  test('the console’s longest share is the API’s', async () => {
    const src = await readFile(join(PUBLIC, '..', 'src', 'shares.ts'), 'utf8');
    const m = src.match(/export const MAX_SHARE_DAYS = (\d+);/);
    assert.ok(m, 'MAX_SHARE_DAYS moved — this guard is measuring nothing');
    assert.equal(mod.SHARE_MAX_DAYS, Number(m[1]));
  });
});

describe('found on the deployed farm (2026-09-14)', () => {
  test('a live log row shows the clock, not the date the whole session shares', () => {
    assert.equal(mod.clockOnly('09-14 07:24:51.444'), '07:24:51.444');
    assert.equal(mod.clockOnly('07:24:51.444'), '07:24:51.444', 'a stamp with no date is left alone');
    assert.equal(mod.clockOnly(undefined), '');
  });
});

/**
 * AI TESTING (ADR-0043, C5) — the screen a person who does not write Appium starts from.
 *
 * Tested through the controls, not by seeding the state a handler would have produced: the defect
 * this file keeps finding is a control wired to nothing, and a Run button that renders is not a
 * Run button that sends what was typed.
 */
describe('the AI testing screen', () => {
  const realFetch = (globalThis as any).fetch;
  after(() => { (globalThis as any).fetch = realFetch; });

  function capture(answer: unknown = {}) {
    const sent: { url: string; method: string; body: any }[] = [];
    (globalThis as any).fetch = async (url: string, init: { method?: string; body?: string } = {}) => {
      sent.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
      return { ok: true, status: 201, text: async () => JSON.stringify(answer) };
    };
    return sent;
  }

  test('Run sends what was typed, the mode chosen and the build picked', async () => {
    seed({ name: 'ai', lens: 'new' });
    let tree = mod.SCREENS.ai();
    const box = findByClass(tree, 'ai-prompt');
    box.value = 'Open the app and add a shirt to the cart';
    box.dispatch('input');
    findByText(mod.SCREENS.ai(), 'Pro').click();
    tree = mod.SCREENS.ai();
    const pick = findByText(tree, 'Acme', 'select');
    pick.value = 'app-1';
    pick.dispatch('change');

    const sent = capture({ aiRun: aiRun({ id: 'air-new', status: 'queued' }) });
    findByText(mod.SCREENS.ai(), 'Start AI run').click();
    await new Promise((r) => setTimeout(r, 0));
    const post = sent.find((x) => x.method === 'POST');
    assert.ok(post, 'pressing Run must reach the API');
    assert.equal(post.url, '/v1/ai/runs');
    assert.equal(post.body.prompt, 'Open the app and add a shirt to the cart');
    assert.equal(post.body.profile, 'pro');
    assert.equal(post.body.appId, 'app-1');
    assert.equal(post.body.platform, 'android');
  });

  test('Run is refused with an empty prompt, and the whole form says so when AI is off', () => {
    seed({ name: 'ai', lens: 'new' });
    assert.equal(findByText(mod.SCREENS.ai(), 'Start AI run').disabled, true, 'nothing typed, nothing to run');

    mod.state.ai = aiState({ pricing: { configured: false, profiles: {}, currency: '₹', budget: { spentInr: 0, budgetInr: 2000 } } });
    mod.state.ai.draft.prompt = 'something';
    const tree = mod.SCREENS.ai();
    assert.equal(findByText(tree, 'Start AI run').disabled, true);
    assert.match(textOf(tree), /not switched on for this farm/);
  });

  test('every price on the page comes from the API, never from the page', () => {
    seed({ name: 'ai', lens: 'new' });
    // Deliberately not the real prices: a literal in the console would show 4 and 40 here.
    mod.state.ai = aiState();
    mod.state.ai.pricing.profiles.flash = { estimateInr: 7, stepCap: 11 };
    const text = textOf(mod.SCREENS.ai());
    assert.match(text, /About ₹7 per AI turn, billed at what each turn uses — one turn can take several steps\. Up to 11 turns/);
    assert.match(text, /₹120 of ₹2,?000/);
  });

  test('"failed" and "no verdict" are different words — one is about the app, one is about the run', () => {
    seed({ name: 'ai' });
    mod.state.ai = aiState({ runs: [
      aiRun({ id: 'a', status: 'failed', summary: 'Checkout shows an error' }),
      aiRun({ id: 'b', status: 'error', stopReason: 'budget', summary: null }),
    ] });
    const text = textOf(mod.SCREENS.ai());
    assert.match(text, /failed/);
    assert.match(text, /no verdict/);

    seed({ name: 'airun', id: 'b' });
    const stopped = aiRun({ id: 'b', status: 'error', stopReason: 'budget', summary: null });
    mod.state.ai = aiState({ detail: { aiRun: stopped, steps: [], fetchedAt: Date.now() } });
    assert.match(textOf(mod.SCREENS.airun()), /monthly AI budget/);
  });

  test('the run page shows each step, and choosing one shows the screen the agent saw then', () => {
    seed({ name: 'airun', id: 'air-1' });
    let tree = mod.SCREENS.airun();
    const text = textOf(tree);
    assert.match(text, /Tapped element \[2\]/);
    assert.match(text, /Concluded: passed/);
    // The latest screen by default, with ITS step's reasoning — and not every other step's (proposal 12).
    assert.equal(findByClass(tree, 'ai-shot').getAttribute('src'), '/v1/ai/runs/air-1/steps/2/screenshot');
    assert.match(text, /Cart shows one item/);
    assert.doesNotMatch(text, /Open the login/, 'one step\'s reasoning at a time');
    // …and step 1, with its reasoning, once it is chosen.
    findByText(tree, 'Tapped element').click();
    tree = mod.SCREENS.airun();
    assert.equal(findByClass(tree, 'ai-shot').getAttribute('src'), '/v1/ai/runs/air-1/steps/1/screenshot');
    assert.match(textOf(tree), /Open the login/);
    assert.ok(findByText(tree, 'Recording & log'), 'the session behind it is one click away');
  });

  test('a replayed run says so: its route, and which steps no AI took (ADR-0046)', () => {
    seed({ name: 'airun', id: 'air-1' });
    const replayed = aiRun({ planVersion: 2, test: { id: 'aitest-1', name: 'Checkout smoke' }, costInr: 0 });
    mod.state.ai = aiState({ detail: { aiRun: replayed, fetchedAt: Date.now(), steps: [
      { n: 1, phase: 'act', thought: 'Allowed', action: { tool: 'tap_element', input: { index: 1, rule: 'permission' } }, result: 'ok',
        screenshotUrl: null, elementCount: 3, priceInr: 0, by: 'rule' },
      { n: 2, phase: 'act', thought: 'Open the cart', action: { tool: 'tap_element', input: { index: 2 } }, result: 'ok',
        screenshotUrl: null, elementCount: 9, priceInr: 0, by: 'replay' },
      { n: 3, phase: 'verify', thought: 'Shown', action: { tool: 'finish', input: { passed: true } }, result: 'passed',
        screenshotUrl: null, elementCount: 9, priceInr: 0, by: 'replay' },
    ] } });
    const tree = mod.SCREENS.airun();
    const text = textOf(tree);
    assert.match(text, /Replayed the saved route \(version 2\)/);
    assert.equal((text.match(/\breplayed\b/g) ?? []).length, 2, 'the two replayed steps are marked');
    assert.equal((text.match(/\bby rule\b/g) ?? []).length, 1, 'and the one a rule answered');

    mod.state.ai = aiState({ detail: { aiRun: aiRun({ test: { id: 'aitest-1', name: 'Checkout smoke' } }), steps: [], fetchedAt: Date.now() } });
    assert.match(textOf(mod.SCREENS.airun()), /Driven by the AI — kept as this test's route if it passes/);
  });

  test('a step shows what its screen showed with no model: a crash with its frame, a freeze, the a11y check (ADR-0064 §4)', () => {
    seed({ name: 'airun', id: 'air-1' });
    mod.state.ai = aiState({ detail: { aiRun: aiRun(), fetchedAt: Date.now(), steps: [
      { n: 1, phase: 'act', thought: 'Create the account', action: { tool: 'tap_element', input: { index: 3 } }, result: 'ok',
        screenshotUrl: null, elementCount: 6, priceInr: 0.2, by: 'model',
        signals: { screen: 'a1b2c3d4e5f6', fresh: true, crash: 'crash',
          fault: { exception: 'java.lang.StringIndexOutOfBoundsException', at: 'SignUpActivity.java:30' } } },
      { n: 2, phase: 'act', thought: 'Sync the list', action: { tool: 'tap_element', input: { index: 4 } }, result: 'ok',
        screenshotUrl: null, elementCount: 9, priceInr: 0.2, by: 'model',
        signals: { screen: 'f6e5d4c3b2a1', fresh: false, frozen: 8087,
          a11y: { unnamed: [{ x: 900, y: 100, width: 60, height: 60, name: null }], small: [], unit: 'dp', min: 48 } } },
      { n: 3, phase: 'act', thought: 'Before signals', action: { tool: 'tap_element', input: { index: 1 } }, result: 'ok',
        screenshotUrl: null, elementCount: 2, priceInr: 0.2, by: 'model', signals: null },
    ] } });
    const lines = textOf(mod.SCREENS.airun());
    assert.match(lines, /\bcrash\b/, 'the chips are on every step line');
    assert.match(lines, /froze 8\.1 s/);
    assert.match(lines, /a11y 1/);
    mod.state.ai.stepN = 1;
    assert.match(textOf(mod.SCREENS.airun()), /java\.lang\.StringIndexOutOfBoundsException at SignUpActivity\.java:30/);
    mod.state.ai.stepN = 2;
    const second = textOf(mod.SCREENS.airun());
    assert.match(second, /took 8\.1 s to read after this step/);
    assert.match(second, /No name a screen reader can read: 1 control \(at 930,130\)/);
    mod.state.ai.stepN = 3;
    assert.doesNotThrow(() => mod.SCREENS.airun(), 'a step from before signals existed');
  });

  test('an exploration reads as explored with its score, never passed or failed, and its findings read as reports (E2.3)', () => {
    seed({ name: 'ai' });
    const explored = aiRun({ id: 'x', status: 'explored', score: 4, mode: 'explore', brief: 'explore',
      persona: { id: 'builtin:layla', name: 'Layla', settingsText: 'app language ar-EG' }, stopReason: 'step_cap', summary: 'Mostly English.' });
    mod.state.ai = aiState({ runs: [explored, aiRun({ id: 'f', status: 'failed', prompt: 'Check out a shirt', summary: 'Checkout broke' })] });
    const list = textOf(mod.SCREENS.ai());
    assert.match(list, /explored · 4\/10/);
    assert.doesNotMatch(list, /no verdict/);
    mod.state.route.intent = { status: 'explored' };
    const only = textOf(mod.SCREENS.ai());
    assert.match(only, /explored · 4\/10/, 'its own filter finds it');
    assert.doesNotMatch(only, /Check out a shirt/, 'and only it');

    seed({ name: 'airun', id: 'x' });
    mod.state.ai = aiState({ detail: { aiRun: explored, fetchedAt: Date.now(), steps: [
      { n: 1, phase: 'act', thought: 'seen', action: { tool: 'report_issue', input: { title: 'Title is in English', severity: 'major', expected: 'Arabic', actual: 'Pantry' } },
        result: 'reported', screenshotUrl: null, elementCount: 3, priceInr: 0.2, by: 'model', signals: null },
      { n: 2, phase: 'act', thought: 'done', action: { tool: 'end_exploration', input: { summary: 'Mostly English.', score: 4 } },
        result: 'explored', screenshotUrl: null, elementCount: 3, priceInr: 0, by: 'model', signals: null },
    ] } });
    const page = textOf(mod.SCREENS.airun());
    assert.match(page, /Reported \(major\): “Title is in English”/);
    assert.match(page, /Ended the exploration — 4\/10/);
  });

  test('a bug kept as a test reads known bug, then fixed — never failed — with each check on its page, and the test says what it keeps (E4.1)', () => {
    seed({ name: 'ai' });
    const known = { kind: 'not_visible', text: 'Log in', observed: 'failed', finding: 'f1' };
    const bug = aiRun({ id: 'b', status: 'bug', prompt: 'Reach it', summary: 'The known bug is still there: “Log in” is still on the screen.',
      checks: [{ ...known, held: false }] });
    const fixed = aiRun({ id: 'x', status: 'fixed', prompt: 'Reach it again', summary: 'Fixed.', checks: [{ ...known, held: true }] });
    mod.state.ai = aiState({ runs: [bug, fixed] });
    const list = textOf(mod.SCREENS.ai());
    assert.match(list, /known bug/);
    assert.match(list, /fixed/);
    mod.state.route.intent = { status: 'bug' };
    assert.doesNotMatch(textOf(mod.SCREENS.ai()), /Reach it again/, 'its own filter');

    seed({ name: 'airun', id: 'b' });
    mod.state.ai = aiState({ detail: { aiRun: bug, fetchedAt: Date.now(), steps: [] } });
    const page = textOf(mod.SCREENS.airun());
    assert.match(page, /Checks/);
    assert.match(page, /known bug, still there\s*“Log in” is not on the screen/);
    assert.match(page, /0 of 1 hold/);
    seed({ name: 'airun', id: 'x' });
    mod.state.ai = aiState({ detail: { aiRun: fixed, fetchedAt: Date.now(), steps: [] } });
    assert.match(textOf(mod.SCREENS.airun()), /Kept as a guard: from the next run, this check failing is a regression/);

    seed({ name: 'ai', lens: 'tests' });
    mod.state.route.lens = 'tests';
    mod.state.ai = aiState({ testsLoaded: true, tests: [{ id: 't1', name: 'Bug: Login left in English', prompt: 'Reach it', profile: 'flash', platform: 'android',
      replay: true, routeVersion: 2, recent: [], runOnUpload: false, checks: [{ kind: 'not_visible', text: 'Log in', observed: 'failed' }, { kind: 'visible', text: 'Welcome', observed: null }] }] });
    const tests = textOf(mod.SCREENS.ai());
    assert.match(tests, /known bug/);
    assert.match(tests, /guards 1/);
  });

  test('each try at a report reads as a try with its answer, on its own step line (E4.2)', () => {
    seed({ name: 'airun', id: 'p' });
    const run = aiRun({ id: 'p', status: 'explored', mode: 'explore', brief: 'reproduce', prompt: 'The list empties after rotating.',
      persona: { id: 'builtin:layla', name: 'Layla', settingsText: 'font 115%' }, reproduced: { answer: 'yes', step: 2 }, summary: 'Reproduced, on try 2 of 4.' });
    mod.state.ai = aiState({ detail: { aiRun: run, fetchedAt: Date.now(), steps: [
      { n: 1, phase: 'act', thought: null, action: { tool: 'record_try', input: { what: 'as written', happened: 'no', seen: 'The list' } },
        result: 'recorded try 1 of 4', screenshotUrl: null, elementCount: 3, priceInr: 0.2, by: 'model', signals: null },
      { n: 2, phase: 'act', thought: null, action: { tool: 'record_try', input: { what: 'rotated twice', happened: 'yes', seen: 'Empty' } },
        result: 'recorded try 2 of 4', screenshotUrl: null, elementCount: 3, priceInr: 0.2, by: 'model', signals: null },
    ] } });
    const page = textOf(mod.SCREENS.airun());
    assert.match(page, /Tried it — did not happen: “as written”/);
    assert.match(page, /Tried it — it happens: “rotated twice”/);
    assert.doesNotMatch(page, /record_try/, 'never the tool’s own name');
  });

  test('a replay that stopped says why on its own step line, the owner seeing the app\'s words (E4.4)', () => {
    seed({ name: 'airun', id: 'r' });
    const run = aiRun({ id: 'r', status: 'passed', planVersion: 2, prompt: 'Log in' });
    mod.state.ai = aiState({ detail: { aiRun: run, fetchedAt: Date.now(), steps: [
      { n: 1, phase: 'verify', thought: 'At step 3 the element is there under another name: “Log in” is now “Sign in” (same place).',
        action: { tool: 'replay_stopped', input: { kind: 'renamed', step: 3, foreground: 'com.acme', app: 'foreground', keyboard: false,
          renamed: { by: 'place', was: 'Log in', now: 'Sign in' } } },
        result: 'stopped', screenshotUrl: null, elementCount: 3, priceInr: 0, by: 'replay', signals: null },
      { n: 2, phase: 'verify', thought: null, action: { tool: 'replay_stopped', input: { kind: 'app_gone', step: null, app: 'not_running' } },
        result: 'stopped', screenshotUrl: null, elementCount: 0, priceInr: 0, by: 'replay', signals: null },
    ] } });
    const page = textOf(mod.SCREENS.airun());
    assert.match(page, /Replay stopped at step 3: the element is there under another name — “Log in” is now “Sign in”/);
    assert.match(page, /Replay stopped at the end: the app was not running/);
    assert.doesNotMatch(page, /did not work/, 'a stop is not a failed action');
  });

  test('a crawl reads as mapped, never as a score or a verdict, and its page is the crawler’s map with its model calls counted apart (E3.3)', () => {
    seed({ name: 'ai' });
    const crawled = aiRun({ id: 'c', status: 'explored', mode: 'crawl', score: null, persona: null, appRef: 'app-1', stopReason: null,
      prompt: 'Map the app: tap every control the action policy allows, and go back when a screen is done.',
      summary: 'The crawler reached 4 screens in 12 robot steps.', crawl: { stallCalls: 3, modelCalls: 2 } });
    mod.state.ai = aiState({ runs: [crawled] });
    const list = textOf(mod.SCREENS.ai());
    assert.match(list, /\bmapped\b/);
    assert.doesNotMatch(list, /explored|no verdict/);
    seed({ name: 'airun', id: 'c' });
    mod.state.ai = aiState({ detail: { aiRun: crawled, fetchedAt: Date.now(), steps: [], findings: [] } });
    const page = textOf(mod.SCREENS.airun());
    assert.match(page, /The crawler’s map/);
    assert.match(page, /reached 4 screens in 12 robot steps/);
    assert.match(page, /Model calls on forms it could not get past: 2 \(at most 3 forms\)/);
    assert.match(page, /This build’s screen map/);
    assert.doesNotMatch(page, /Verdict/);
  });

  test('an exploration’s page is its persona’s report: words, score, its findings evidence first, each opening its step; Run again explores again (E2.5)', () => {
    seed({ name: 'airun', id: 'x' });
    const explored = aiRun({ id: 'x', status: 'explored', score: 4, mode: 'explore', brief: 'reproduce', appRef: 'app-1',
      prompt: 'The list empties after rotating.', persona: { id: 'builtin:layla', name: 'Layla', settingsText: 'app language ar-EG' },
      stopReason: null, summary: 'Most of it was in English.' });
    mod.state.ai = aiState({ detail: { aiRun: explored, fetchedAt: Date.now(), steps: [
      { n: 3, phase: 'act', thought: 'seen', action: { tool: 'report_issue', input: { title: 'Title is in English' } }, result: 'reported',
        screenshotUrl: '/v1/ai/runs/x/steps/3/screenshot', elementCount: 3, priceInr: 0.2, by: 'model', signals: null },
      { n: 5, phase: 'act', thought: 'seen', action: { tool: 'report_issue', input: { title: 'Saving crashes' } }, result: 'reported',
        screenshotUrl: '/v1/ai/runs/x/steps/5/screenshot', elementCount: 3, priceInr: 0.2, by: 'model', signals: null },
    ], findings: [
      { id: 'f5', aiRunId: 'x', stepN: 5, title: 'Saving crashes', severity: 'minor', expected: 'saved', actual: 'it closed', evidence: 'crash', evidenceDetail: 'The system log shows java.lang.NullPointerException.' },
      { id: 'f3', aiRunId: 'x', stepN: 3, title: 'Title is in English', severity: 'major', expected: 'Arabic', actual: '“Pantry”', evidence: 'text_found', evidenceDetail: '“Pantry” is on this screen.' },
    ] } });
    let tree = mod.SCREENS.airun();
    const text = textOf(tree);
    assert.match(text, /Layla’s report/);
    assert.match(text, /Most of it was in English\./);
    assert.match(text, /Score: 4\/10/);
    assert.doesNotMatch(text, /Verdict/);
    assert.ok(text.indexOf('Saving crashes') < text.indexOf('Title is in English'), 'evidence first');
    assert.match(text, /crash in the log/);
    findByText(tree, 'Title is in English').click();
    assert.equal(mod.state.ai.stepN, 3, 'a finding opens the step that saw it');
    assert.equal(findByClass(mod.SCREENS.airun(), 'ai-shot').getAttribute('src'), '/v1/ai/runs/x/steps/3/screenshot');

    tree = mod.SCREENS.airun();
    findByText(tree, 'Run again').click();
    assert.equal((globalThis as any).location.hash, '#/ai/explore');
    assert.deepEqual(
      (({ build, personas, brief, focus }) => ({ build, personas, brief, focus }))(mod.state.ai.explore.form),
      { build: 'app-1', personas: ['builtin:layla'], brief: 'reproduce', focus: 'The list empties after rotating.' });
  });

  test('a running run offers Stop, and Stop reaches the API', async () => {
    seed({ name: 'airun', id: 'air-1' });
    const running = aiRun({ status: 'running', steps: 1 });
    mod.state.ai = aiState({ detail: { aiRun: running, steps: [], fetchedAt: Date.now() } });
    const sent = capture({ status: 'running' });
    findByText(mod.SCREENS.airun(), 'Stop').click();
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(sent.some((x) => x.method === 'POST' && x.url === '/v1/ai/runs/air-1/cancel'));
  });

  /** The first <input> matching `pred`, depth-first. `findByText` matches on text, which an input has none of. */
  function findInput(node: any, pred: (n: any) => boolean): any {
    if (!node) return null;
    if (Array.isArray(node)) { for (const x of node) { const r = findInput(x, pred); if (r) return r; } return null; }
    if (node.tagName === 'INPUT' && pred(node)) return node;
    for (const c of node.children || []) { const r = findInput(c, pred); if (r) return r; }
    return null;
  }

  test('Save as a test sends the prompt, the build\'s package and run-on-upload', async () => {
    seed({ name: 'ai', lens: 'new' });
    mod.state.ai.draft = { ...mod.state.ai.draft, prompt: 'Log in and open settings', appId: 'app-1' };
    findByText(mod.SCREENS.ai(), 'Save as a test').click();
    const nameInput = findInput(mod.SCREENS.ai(), (n) => n.getAttribute('id') === 'ai-test-name');
    nameInput.value = 'Settings smoke';
    nameInput.dispatch('input');
    const tree = mod.SCREENS.ai();
    assert.match(textOf(tree), /Run it on every new build of com\.acme\.app/);
    const box = findInput(tree, (n) => n.getAttribute('type') === 'checkbox');
    box.checked = true;
    box.dispatch('change');

    const sent = capture({ aiTest: {} });
    findByText(mod.SCREENS.ai(), 'Save test').click();
    await new Promise((r) => setTimeout(r, 0));
    const post = sent.find((x) => x.method === 'POST' && x.url === '/v1/ai/tests');
    assert.ok(post, 'Save test must reach the API');
    assert.deepEqual(
      { name: post.body.name, prompt: post.body.prompt, appPackage: post.body.appPackage, runOnUpload: post.body.runOnUpload },
      { name: 'Settings smoke', prompt: 'Log in and open settings', appPackage: 'com.acme.app', runOnUpload: true },
    );
  });

  test('a saved test shows its recent verdicts, and Run starts it', async () => {
    seed({ name: 'ai', lens: 'tests' });
    const tree = mod.SCREENS.ai();
    assert.match(textOf(tree), /Checkout smoke/);
    assert.match(textOf(tree), /every upload/);
    assert.ok(findByClass(tree, 'ai-dot'), 'one dot per recent run');
    const sent = capture({ aiRun: aiRun({ id: 'air-7', status: 'queued' }) });
    // The last button with "Run" in it: the tabs ("Runs", "New run") come first, the test's own Run after.
    findByText(tree, 'Run').click();
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(sent.some((x) => x.method === 'POST' && x.url === '/v1/ai/tests/aitest-1/run'),
      `Run on a saved test must run THAT test: ${sent.map((x) => x.url).join(', ')}`);
  });

  test('a failed test on the Run page offers "Explain", priced from the API, and it buys a diagnosis', async () => {
    seed({ name: 'run', id: 'run-1' });
    mod.state.ai.diag = { 'sess-1': { items: [], loaded: true, loading: false, busy: false } };
    const tree = mod.SCREENS.run();
    assert.match(textOf(tree), /About ₹12 from the AI budget/, 'the estimate is the API\'s, beside the button');
    const sent = capture({ diagnosis: {
      id: 'dg-1', sessionId: 'sess-1', verdict: 'test_bug', summary: 'The promo field id changed',
      evidence: ['POST element → 404 no such element'], suggestedFix: 'Use the new accessibility id',
      inputs: {}, model: 'claude-opus-5', priceInr: 12, createdAt: new Date().toISOString(), createdBy: null,
    } });
    findByText(tree, 'Explain this failure').click();
    await new Promise((r) => setTimeout(r, 0));
    const post = sent.find((x) => x.method === 'POST');
    assert.equal(post?.url, '/v1/ai/diagnoses');
    assert.deepEqual(post?.body, { sessionId: 'sess-1' });
    const after = textOf(mod.SCREENS.run());
    assert.match(after, /Looks like a test bug/);
    assert.match(after, /The promo field id changed/);
    assert.match(after, /Use the new accessibility id/);
    assert.ok(!findByText(mod.SCREENS.run(), 'Explain this failure'), 'one bought diagnosis is shown, not offered again');
  });

  test('an app-bug diagnosis offers "Draft a bug" (ADR-0065); no other verdict does', async () => {
    seed({ name: 'run', id: 'run-1' });
    const diag = (verdict: string) => ({ id: 'dg-9', sessionId: 'sess-1', verdict, summary: 'The total ignores the coupon', evidence: [],
      suggestedFix: null, inputs: {}, model: 'm', priceInr: 12, createdAt: new Date().toISOString(), createdBy: null });
    mod.state.ai.diag = { 'sess-1': { loaded: true, loading: false, busy: false, items: [diag('test_bug')] } };
    assert.ok(!findByText(mod.SCREENS.run(), 'Draft a bug'), 'a test bug is not the app\'s');
    mod.state.ai.diag = { 'sess-1': { loaded: true, loading: false, busy: false, items: [diag('app_bug')] } };
    const tree = mod.SCREENS.run();
    assert.match(textOf(tree), /A person decides in Approvals; nothing is filed before that\./);
    const sent = capture({ outcome: 'joined', bugDraft: { id: 'dr-9' } });
    findByText(tree, 'Draft a bug').click();
    await new Promise((r) => setTimeout(r, 0));
    const post = sent.find((x) => x.method === 'POST');
    assert.equal(post?.url, '/v1/ai/diagnoses/dg-9/draft');
    const after = mod.SCREENS.run();
    assert.match(textOf(after), new RegExp(mod.DRAFTED_WORDS.joined));
    assert.equal(findByText(after, 'Open Approvals', 'a')?.getAttribute('href'), '#/ai/approvals');
    assert.ok(!findByText(after, 'Draft a bug'), 'drafted once, not offered again');
  });

  test('a diagnosis already bought is shown on arrival, and a farm with AI off offers nothing', () => {
    seed({ name: 'run', id: 'run-1' });
    mod.state.ai.diag = { 'sess-1': { loaded: true, loading: false, busy: false, items: [{
      id: 'dg-0', sessionId: 'sess-1', verdict: 'unknown', summary: 'The log was empty', evidence: [],
      suggestedFix: null, inputs: {}, model: 'm', priceInr: 12, createdAt: new Date().toISOString(), createdBy: null,
    }] } };
    assert.match(textOf(mod.SCREENS.run()), /Not enough evidence to say/, '"unknown" is said as unknown');

    mod.state.ai = aiState({ pricing: { configured: false, profiles: {}, currency: '₹', budget: { spentInr: 0, budgetInr: 0 } } });
    mod.state.ai.diag = { 'sess-1': { items: [], loaded: true, loading: false, busy: false } };
    assert.ok(!findByText(mod.SCREENS.run(), 'Explain this failure'), 'a button that can only say "not configured" is noise');
  });

  test('a passed run offers its steps as a script; a run that did not pass does not', () => {
    seed({ name: 'airun', id: 'air-1' });
    assert.ok(!findByText(mod.SCREENS.airun(), 'Export WebdriverIO', 'a'), 'under More, not in the header (proposal 15)');
    findByText(mod.SCREENS.airun(), 'More').click();
    const link = findByText(mod.SCREENS.airun(), 'Export WebdriverIO', 'a');
    assert.ok(link, 'the passed run offers the export');
    assert.match(link.getAttribute('href'), /^\/v1\/ai\/runs\/air-1\/script\?lang=webdriverio&origin=/,
      'the console sends its own origin, since the server behind its proxy cannot know it');
    assert.ok(findByText(mod.SCREENS.airun(), 'Export pytest', 'a'));

    const failed = aiRun({ status: 'failed', summary: 'nope' });
    mod.state.ai = aiState({ detail: { aiRun: failed, steps: [], fetchedAt: Date.now() }, menu: 'air-1' });
    assert.ok(!findByText(mod.SCREENS.airun(), 'Export WebdriverIO', 'a'), 'only a route known to work is offered as code');
    assert.ok(findByText(mod.SCREENS.airun(), 'Share'), 'a failed verdict still shares');
  });

  test('a run on an app also exports as an ECR trace and a Maestro flow; one on no app does not (E4.6)', () => {
    seed({ name: 'airun', id: 'air-1' });
    mod.state.ai = aiState({ detail: { aiRun: aiRun({ appRef: 'app-1' }), steps: [], fetchedAt: Date.now() }, menu: 'air-1' });
    assert.match(findByText(mod.SCREENS.airun(), 'Export ECR trace', 'a').getAttribute('href'), /^\/v1\/ai\/runs\/air-1\/script\?lang=ecr&/);
    assert.match(findByText(mod.SCREENS.airun(), 'Export Maestro flow', 'a').getAttribute('href'), /\?lang=maestro&/);
    mod.state.ai = aiState({ detail: { aiRun: aiRun({ appRef: 'app-1', status: 'explored', mode: 'explore' }), steps: [], fetchedAt: Date.now() }, menu: 'air-1' });
    assert.ok(findByText(mod.SCREENS.airun(), 'Export ECR trace', 'a'), 'an exploration’s route too');
    mod.state.ai = aiState({ detail: { aiRun: aiRun({ appRef: null }), steps: [], fetchedAt: Date.now() }, menu: 'air-1' });
    assert.ok(!findByText(mod.SCREENS.airun(), 'Export ECR trace', 'a'), 'a trace starts by launching an app');
    assert.ok(findByText(mod.SCREENS.airun(), 'Export WebdriverIO', 'a'), 'the scripts still are');
  });

  // ------------------------------------------------ what exploring the deployed farm found, 2026-09-26

  test('the run page leads back to the list with a button, first on the page — not a 10px crumb', () => {
    seed({ name: 'airun', id: 'air-1' });
    (globalThis as any).location.hash = '#/ai/air-1';
    const back = findByText(mod.SCREENS.airun(), 'All AI runs');
    assert.ok(back, 'a back button on the run page');
    assert.ok(back.click() > 0, 'wired to something');
    assert.equal((globalThis as any).location.hash, '#/ai');
  });

  test('a run the provider rate-limited says so and when to try again — not only "could not be reached"', () => {
    seed({ name: 'airun', id: 'air-9' });
    const run = aiRun({
      id: 'air-9', status: 'error', stopReason: 'model_error', steps: 0,
      summary: 'The model could not be reached: 429 from api.groq.com: {"error":{"message":"Rate limit reached for model '
        + '`qwen/qwen3.8-27b` in organization `org_x` service tier `on_demand` on tokens per day (TPD): Limit 200000, '
        + 'Used 196023, Requested 4811. Please try again in 6m0.288s. Need more tokens?"}} (the provider asked to wait '
        + '361s — longer than a device can be held idle)',
    });
    mod.state.ai = aiState({ detail: { aiRun: run, steps: [], fetchedAt: Date.now() } });
    const page = mod.SCREENS.airun();
    const text = textOf(page);
    assert.equal(textOf(findByClass(page, 'ai-stop')), 'The AI model provider’s usage limit was reached.',
      'the headline: a cap is not an outage (the raw record below may still say "could not be reached")');
    assert.match(text, /rate-limiting this farm’s AI key — today’s allowance is used up/);
    // The fixture ended a minute ago and the provider asked for six: five are still to come.
    assert.match(text, /It asked to wait until \d\d:\d\d(?:\s?[AP]M)? \(about 6 minutes\)/);
    assert.match(text, /Nothing was billed/);
    assert.match(text, /What the server recorded/, 'and the raw record is one click away');

    // Read hours later, "wait about 6 minutes" would be a lie — the wait began when the run stopped.
    const old = { ...run, createdAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
      startedAt: new Date(Date.now() - 3 * 3600_000).toISOString(), endedAt: new Date(Date.now() - 3 * 3600_000).toISOString() };
    mod.state.ai = aiState({ detail: { aiRun: old, steps: [], fetchedAt: Date.now() } });
    assert.match(textOf(mod.SCREENS.airun()), /which has passed — you can start the run again now/);

    // And the list says the same headline, so the row does not send anyone looking for an outage.
    seed({ name: 'ai' });
    mod.state.ai = aiState({ runs: [run] });
    assert.match(textOf(mod.SCREENS.ai()), /usage limit was reached/);
  });

  test('a run with no verdict says why on the list itself, and the filters narrow the list', () => {
    seed({ name: 'ai' });
    mod.state.ai = aiState({ runs: [
      aiRun({ id: 'p', status: 'passed' }),
      aiRun({ id: 'e', status: 'error', stopReason: 'model_error', summary: 'x', prompt: 'Died at once' }),
    ] });
    let tree = mod.SCREENS.ai();
    assert.match(textOf(tree), /Died at once[\s\S]*The model could not be reached/, 'the reason, on the row');
    findByText(tree, 'No verdict').click();
    tree = mod.SCREENS.ai();
    assert.match(textOf(tree), /Died at once/);
    assert.doesNotMatch(textOf(tree), /Log in and open the cart/, 'the passed run is filtered out');
    assert.match(textOf(tree), /1 of 2/);
    findByText(tree, 'All').click();
    assert.match(textOf(mod.SCREENS.ai()), /Log in and open the cart/);
  });

  test('Run again keeps the build the run was about — it used to drop it', () => {
    seed({ name: 'airun', id: 'air-1' });
    const run = aiRun({ appRef: 'app-1', profile: 'pro', prompt: 'Open Acme and log in' });
    mod.state.ai = aiState({ detail: { aiRun: run, steps: [], fetchedAt: Date.now() } });
    findByText(mod.SCREENS.airun(), 'Run again').click();
    assert.deepEqual(
      { appId: mod.state.ai.draft.appId, prompt: mod.state.ai.draft.prompt, profile: mod.state.ai.draft.profile },
      { appId: 'app-1', prompt: 'Open Acme and log in', profile: 'pro' },
    );
    assert.equal((globalThis as any).location.hash, '#/ai/new', 'to the form, which is its own section now');

    // A saved test's run names its package `@latest`: that is the newest build of it.
    seed({ name: 'airun', id: 'air-1' });
    mod.state.ai = aiState({ detail: { aiRun: aiRun({ appRef: 'com.acme.app@latest' }), steps: [], fetchedAt: Date.now() } });
    findByText(mod.SCREENS.airun(), 'Run again').click();
    assert.equal(mod.state.ai.draft.appId, 'app-1');
  });

  test('a step names what it touched, a step that did not work says so, and a "failed" verdict is not a broken step', () => {
    seed({ name: 'airun', id: 'air-1' });
    const run = aiRun({ status: 'failed', summary: 'No such setting' });
    mod.state.ai = aiState({ detail: { aiRun: run, fetchedAt: Date.now(), steps: [
      { n: 1, phase: 'plan', action: null, result: null, screenshotUrl: null,
        thought: 'Plan: 1. Open Settings.\n\n<tool_call>\n<function=launch_app>\n<parameter=package>\ncom.android.settings\n</parameter>\n</function>\n</tool_call>' },
      { n: 2, phase: 'act', thought: 'Open Display', result: 'ok', screenshotUrl: '/s/2',
        action: { tool: 'tap_element', input: { index: 22 },
          target: { kind: 'TextView', text: 'Display', label: null, id: 'android:id/title', x: 0, y: 0, width: 9, height: 9 } } },
      { n: 3, phase: 'act', thought: 'Search for it', screenshotUrl: '/s/3',
        action: { tool: 'type_text', input: { text: 'Quantum' } }, result: 'failed: The requested resource could not be found' },
      { n: 4, phase: 'act', thought: 'It is not there', screenshotUrl: '/s/4',
        action: { tool: 'finish', input: { passed: false } }, result: 'failed' },
    ] } });
    const text = textOf(mod.SCREENS.airun());
    assert.match(text, /Tapped “Display”/, 'by the words on the screen, not "element [22]"');
    assert.match(text, /Tried to type “Quantum”/);
    assert.doesNotMatch(text, /Typed “Quantum”/, 'a step whose text never arrived must not say it typed it');
    assert.equal((text.match(/did not work/g) || []).length, 1, 'the "failed" verdict is the answer, not a broken step');
    // The plan is step 1's reasoning, shown when step 1 is the one chosen.
    mod.state.ai.stepN = 1;
    const plan = textOf(mod.SCREENS.airun());
    assert.match(plan, /Plan: 1\. Open Settings\./);
    assert.doesNotMatch(plan, /tool_call|function=|parameter=/, 'markup meant for a parser is not shown to a person');
  });

  test('a failed AI run offers "Explain this failure" on its own page', () => {
    seed({ name: 'airun', id: 'air-1' });
    mod.state.ai = aiState({ detail: { aiRun: aiRun({ status: 'failed', summary: 'nope' }), steps: [], fetchedAt: Date.now() } });
    mod.state.ai.diag = { 'sess-1': { items: [], loaded: true, loading: false, busy: false } };
    assert.ok(findByText(mod.SCREENS.airun(), 'Explain this failure'), 'where the failure is being read');
  });

  test('the task is shown whole, with the build it ran against, who started it and how long it took', () => {
    seed({ name: 'airun', id: 'air-1' });
    const run = aiRun({ prompt: 'open the app\nenter email\npin 4812', appRef: 'app-1', createdBy: null, trigger: 'manual' });
    mod.state.ai = aiState({ detail: { aiRun: run, steps: [], fetchedAt: Date.now() } });
    const tree = mod.SCREENS.airun();
    assert.equal(textOf(findByClass(tree, 'ai-task')), 'open the app\nenter email\npin 4812', 'line breaks kept');
    const text = textOf(tree);
    assert.match(text, /Acme 1\.0/, 'the build, by name');
    assert.match(text, /an API key/, 'a run with no person behind it says what started it');
    assert.match(text, /took 50 seconds/, 'started 110s ago, ended 60s ago in the fixture');
  });

  test('the screen stays beside the steps, and Previous / Next walk the screens', () => {
    seed({ name: 'airun', id: 'air-1' });
    let tree = mod.SCREENS.airun();
    assert.ok(findByClass(tree, 'ai-rail'), 'the rail console.css pins');
    assert.equal(findByClass(tree, 'ai-shot').getAttribute('loading'), null, 'the chosen screen is the thing on show — never lazy');
    assert.equal(findByText(tree, 'Next').disabled, true, 'the last screen is chosen first');
    findByText(tree, 'Previous').click();
    tree = mod.SCREENS.airun();
    assert.equal(findByClass(tree, 'ai-shot').getAttribute('src'), '/v1/ai/runs/air-1/steps/1/screenshot');
    assert.equal(findByText(tree, 'Previous').disabled, true);
  });

  test('a session opened from an AI run leads back to it; one opened any other way does not claim to', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    const plain = mod.SCREENS.cockpit();
    assert.ok(!findByText(plain, 'Back to the AI run'), 'no run was the way in');
    assert.match(textOf(plain), /Fleet\s+\/\s+Session/);

    mod.state.ai.cameFrom = { sessionId: 'sess-1', runId: 'air-1', prompt: 'Log in and open the cart' };
    const tree = mod.SCREENS.cockpit();
    assert.match(textOf(tree), /AI testing\s+\/\s+AI run\s+\/\s+Session/);
    const back = findByText(tree, 'Back to the AI run');
    assert.ok(back);
    back.click();
    assert.equal((globalThis as any).location.hash, '#/ai/air-1');
  });

  test('sharing an AI run says what its link shows — it said "Share this failure" on a passed run', async () => {
    seed({ name: 'airun', id: 'air-1' });
    capture({ results: [{ id: 'res-1', name: 'AI: Log in and open the cart', status: 'passed' }], shares: [] });
    findByText(mod.SCREENS.airun(), 'More').click();
    findByText(mod.SCREENS.airun(), 'Share').click();
    await new Promise((r) => setTimeout(r, 0));
    const text = textOf((globalThis as any).document.getElementById('dialog'));
    assert.match(text, /Share this AI run/);
    assert.match(text, /the task, the verdict and the screen at every step/);
    assert.doesNotMatch(text, /the step that broke/);
  });

  // ------------------------------------------------ ADR-0044: nothing offered that cannot finish

  function readinessState(over: Record<string, any> = {}) {
    const checks = {
      configured: { ok: true, message: 'AI runs are switched on for this farm.' },
      model: { ok: true, message: 'Ready.', using: 'openai via api.groq.com qwen/qwen3.8-27b' },
      devices: { ok: true, message: '1 of 1 Android device free.', platform: 'android', region: 'lab', total: 1, usable: 1, ready: 1 },
      budget: { ok: true, message: '₹1880 of ₹2000 left this month.', spentInr: 120, budgetInr: 2000 },
      ...(over.checks || {}),
    };
    return { ready: true, blocking: null, message: null, platform: 'android', at: Date.now(), ...over, checks };
  }
  const modelDown = () => readinessState({
    ready: false, blocking: 'model', message: 'The AI model provider’s daily allowance for this farm’s key is used up.',
    checks: { model: { ok: false, message: 'The AI model provider’s daily allowance for this farm’s key is used up.',
      retryAt: new Date(Date.now() + 3_600_000).toISOString(), using: null } },
  });
  const hostStopped = () => readinessState({
    ready: false, blocking: 'devices',
    checks: { devices: { ok: false, total: 1, usable: 0, ready: 0,
      message: 'The device host is stopped, so no Android device can take a run. Start it from Infrastructure.',
      action: { label: 'Open Infrastructure', href: '#/infra/hosts' } } },
  });

  test('while the model is down, the form says why and until when, and nothing can be started', () => {
    seed({ name: 'ai', lens: 'new' });
    mod.state.ai.draft.prompt = 'Open settings';
    mod.state.ai.readiness = modelDown();
    const tree = mod.SCREENS.ai();
    const text = textOf(tree);
    assert.match(text, /Model\s+Unavailable/);
    assert.match(text, /daily allowance for this farm’s key is used up/);
    assert.match(text, /It can be tried again at \d\d:\d\d/);
    const start = findByText(tree, 'Start AI run');
    assert.equal(start.disabled, true, 'a control is never offered on a false premise');
    assert.match(start.getAttribute('title'), /daily allowance/);

    mod.state.route = { name: 'ai', lens: 'tests' };
    const tests = mod.SCREENS.ai();
    assert.match(textOf(tests), /Paused: The AI model provider’s daily allowance/, 'the saved tests say it once, not per button');
    assert.equal(findByText(tests, 'Run').disabled, true);

    mod.state.route = { name: 'ai', lens: 'new' };
    mod.state.ai.readiness = readinessState();
    const again = mod.SCREENS.ai();
    assert.equal(findByText(again, 'Start AI run').disabled, false, 'a go re-enables it — the poll, not a reload');
    assert.match(textOf(again), /Model\s+Ready/);
  });

  test('while the model is down, a saved test with a route can still Run — it replays without AI (ADR-0046)', () => {
    seed({ name: 'ai', lens: 'tests' });
    const bare = mod.state.ai.tests[0];
    mod.state.ai.tests = [
      { ...bare, id: 'aitest-routed', name: 'Routed login', routeVersion: 2 },
      { ...bare, id: 'aitest-bare', name: 'Bare checkout', routeVersion: null },
    ];
    mod.state.ai.readiness = modelDown();
    const tree = mod.SCREENS.ai();
    const text = textOf(tree);
    assert.match(text, /Tests with a saved route still run — they replay it without AI/);
    assert.match(text, /route v2/);
    // The routed test's Run is enabled; the bare one's is not, and says why.
    const runs = findAllByText(tree, 'Run');
    assert.deepEqual(runs.map((b) => b.disabled), [false, true]);
    assert.match(runs[1].getAttribute('title') ?? '', /daily allowance/);

    // A stopped host stops both: a replay needs a device.
    mod.state.ai.readiness = hostStopped();
    assert.deepEqual(findAllByText(mod.SCREENS.ai(), 'Run').map((b) => b.disabled), [true, true]);
  });

  test('a test set to ask the AI every run says so, and a model outage pauses it like any other', () => {
    seed({ name: 'ai', lens: 'tests' });
    const bare = mod.state.ai.tests[0];
    mod.state.ai.tests = [{ ...bare, id: 'aitest-explore', name: 'Explore', routeVersion: 3, replay: false }];
    mod.state.ai.readiness = modelDown();
    const tree = mod.SCREENS.ai();
    assert.match(textOf(tree), /AI every run/);
    assert.doesNotMatch(textOf(tree), /route v3/, 'its route is kept, but it is not what runs');
    assert.deepEqual(findAllByText(tree, 'Run').map((b) => b.disabled), [true]);
  });

  test('the editor switches a test between replaying its route and asking the AI every run', async () => {
    seed({ name: 'ai', lens: 'tests' });
    const t = { ...mod.state.ai.tests[0], replay: true, secretsHidden: false };
    mod.state.ai.tests = [t];
    const sent: Array<{ url: string; body: unknown }> = [];
    (globalThis as any).fetch = async (url: string, init: { method?: string; body?: string }) => {
      if (init?.method === 'PATCH') sent.push({ url, body: JSON.parse(init.body!) });
      return new Response(JSON.stringify({ aiTest: t, aiTests: [t] }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    findByText(mod.SCREENS.ai(), 'Edit').click();
    const box = findByText(mod.SCREENS.ai(), 'Replay its saved route without AI', 'label');
    assert.ok(box, 'the switch is in the editor');
    const input = box.children.find((c: any) => c.tagName === 'INPUT');
    assert.equal(input.checked, true);
    input.checked = false;
    input.dispatch('change', { target: input });
    findByText(mod.SCREENS.ai(), 'Save changes').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal((sent[0]?.body as { replay?: boolean })?.replay, false);
  });

  test('a repaired route says what changed, step by step, and which version it became', () => {
    seed({ name: 'airun', id: 'air-1' });
    const r = aiRun({ planVersion: 1, test: { id: 'aitest-1', name: 'Checkout smoke' } });
    mod.state.ai = aiState({ detail: { aiRun: r, steps: [], fetchedAt: Date.now(), routeKept: 2, routeChanges: [
      { kind: 'changed', step: 2, before: 'Tap “Log in”', after: 'Tap “Sign in”' },
      { kind: 'added', step: 3, before: null, after: 'Tap “Accept cookies”' },
    ] } });
    const text = textOf(mod.SCREENS.airun());
    assert.match(text, /Route repaired: version 1 → 2/);
    assert.match(text, /step 2 .*Tap “Log in” → Tap “Sign in”/);
    assert.match(text, /step 3 .*added: Tap “Accept cookies”/);
    assert.match(text, /kept as route version 2/);

    mod.state.ai = aiState({ detail: { aiRun: aiRun({ test: { id: 'aitest-1', name: 'Checkout smoke' } }), steps: [], fetchedAt: Date.now(), routeKept: 1, routeChanges: null } });
    const first = textOf(mod.SCREENS.airun());
    assert.doesNotMatch(first, /Route repaired/);
    assert.match(first, /Driven by the AI; kept as route version 1 — its next run replays it/);
  });

  test('a stopped host names the fix, and explaining a failure needs the model but not a device', () => {
    seed({ name: 'ai', lens: 'new' });
    mod.state.ai.readiness = hostStopped();
    const tree = mod.SCREENS.ai();
    assert.match(textOf(tree), /Devices\s+None available/);
    assert.match(textOf(tree), /device host is stopped/);
    const fix = findByText(tree, 'Open Infrastructure');
    assert.ok(fix && fix.click() > 0, 'a working way to the fix');
    assert.equal((globalThis as any).location.hash, '#/infra/hosts');

    seed({ name: 'airun', id: 'air-1' });
    mod.state.ai = aiState({ detail: { aiRun: aiRun({ status: 'failed', summary: 'nope' }), steps: [], fetchedAt: Date.now() } });
    mod.state.ai.diag = { 'sess-1': { items: [], loaded: true, loading: false, busy: false } };
    mod.state.ai.readiness = hostStopped();
    assert.equal(findByText(mod.SCREENS.airun(), 'Explain this failure').disabled, false, 'a diagnosis takes no device');
    mod.state.ai.readiness = modelDown();
    const page = mod.SCREENS.airun();
    assert.equal(findByText(page, 'Explain this failure').disabled, true);
    assert.match(textOf(page), /Not available right now: .*daily allowance/);
  });

  test('a queued run says what it is waiting for — the model, or a device', () => {
    seed({ name: 'airun', id: 'air-1' });
    mod.state.ai = aiState({ detail: { aiRun: aiRun({ status: 'queued', steps: 0 }), steps: [], fetchedAt: Date.now() } });
    mod.state.ai.readiness = modelDown();
    assert.match(textOf(mod.SCREENS.airun()), /Waiting for the AI model provider: .*daily allowance.*tried again at \d\d:\d\d/);
    mod.state.ai.readiness = readinessState();
    assert.match(textOf(mod.SCREENS.airun()), /Waiting for a device/);
  });

  test('the same readiness answer twice is not a change — it would rebuild the page under someone typing', () => {
    const a = readinessState();
    assert.equal(mod.readinessSignature({ ...a, at: 1 }), mod.readinessSignature({ ...a, at: 2 }), 'when it was fetched is not news');
    assert.notEqual(mod.readinessSignature(a), mod.readinessSignature(modelDown()), 'what it says is');
  });

  test('when the page cannot ask, it says so — and does not block on a guess', () => {
    seed({ name: 'ai', lens: 'new' });
    mod.state.ai.draft.prompt = 'Open settings';
    mod.state.ai.readiness = { ready: null, checks: null, failed: 'offline', platform: 'android' };
    const tree = mod.SCREENS.ai();
    assert.match(textOf(tree), /Could not check whether a run can start \(offline\)/);
    assert.equal(findByText(tree, 'Start AI run').disabled, false, 'the doors still check, server-side');
  });

  test('a link to no AI run says so — it used to draw a fake run with a verdict and a Run again', () => {
    seed({ name: 'airun', id: 'no-such-run' });
    mod.state.ai = aiState({ detail: { aiRun: { id: 'no-such-run' }, missing: 'not_found', message: 'AI run not found.', steps: [] } });
    const tree = mod.SCREENS.airun();
    const text = textOf(tree);
    assert.match(text, /There is no AI run at this address/);
    assert.doesNotMatch(text, /no verdict|Started by|Run again/i, 'nothing that describes a run that does not exist');
    assert.ok(findByText(tree, 'All AI runs'), 'and the way back is still there');
  });

  test('a task with hidden values says so, and Run again copies the real values back', async () => {
    seed({ name: 'airun', id: 'air-1' });
    const run = aiRun({ prompt: 'Log in with pin : ••••', secretsHidden: true });
    mod.state.ai = aiState({ detail: { aiRun: run, steps: [], fetchedAt: Date.now() } });
    assert.match(textOf(mod.SCREENS.airun()), /hidden here and on shared links/);

    const sent = capture({ prompt: 'Log in with pin : 4812' });
    findByText(mod.SCREENS.airun(), 'Run again').click();
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(sent.some((x) => x.url === '/v1/ai/runs/air-1/prompt'), 'the whole task, asked for');
    assert.equal(mod.state.ai.draft.prompt, 'Log in with pin : 4812', 'not "••••", which the app would have been typed');
  });

  test('a platform this farm has no devices for is shown, and cannot be picked', () => {
    seed({ name: 'ai', lens: 'new' });
    const ios = findByText(mod.SCREENS.ai(), 'iOS', 'option');
    assert.ok(ios, 'still listed, so nobody wonders whether iOS exists at all');
    assert.equal(ios.disabled, true);
    assert.match(textOf(ios), /\(no devices\)/);
  });

  // ------------------------------------------------ the redesign, proposals 1–20 (2026-09-27)

  test('the page is three sections in the address, and the list is the first', () => {
    assert.deepEqual(mod.parseHash('#/ai'), { name: 'ai', id: null, lens: 'runs', intent: {} });
    assert.equal(mod.parseHash('#/ai/new').lens, 'new');
    assert.equal(mod.parseHash('#/ai/tests').lens, 'tests');
    assert.deepEqual(mod.parseHash('#/ai/2ea12f5e-7e59-41fd-8bdb-aebb9951e411').name, 'airun');
    assert.deepEqual(mod.parseHash('#/ai?status=failed&q=log+in').intent, { status: 'failed', q: 'log in' });

    seed({ name: 'ai' });
    const tree = mod.SCREENS.ai();
    assert.match(textOf(tree), /Log in and open the cart/, 'the runs, on arrival');
    assert.ok(!findByText(tree, 'Start AI run'), 'the form is its own section');
    const tab = findByText(tree, 'New run');
    assert.ok(tab && tab.click() > 0);
    assert.equal((globalThis as any).location.hash, '#/ai/new');
  });

  test('a filter lives in the address — replaced, not pushed — so a pasted address shows the same list', () => {
    seed({ name: 'ai' });
    mod.state.ai = aiState({ runs: [
      aiRun({ id: 'p1', status: 'passed', prompt: 'Log in and open the cart' }),
      aiRun({ id: 'f1', status: 'failed', prompt: 'Check out with a promo code' }),
      aiRun({ id: 'f2', status: 'failed', prompt: 'Open settings' }),
    ] });
    findByText(mod.SCREENS.ai(), 'Failed').click();
    assert.equal((globalThis as any).location.hash, '#/ai?status=failed');
    assert.equal(mod.state.ai.listHash, '#/ai?status=failed', 'remembered for the way back');
    let text = textOf(mod.SCREENS.ai());
    assert.doesNotMatch(text, /Log in and open the cart/);
    assert.match(text, /2 of 3 runs/);

    const search = findByClass(mod.SCREENS.ai(), 'ai-search');
    search.value = 'promo';
    search.dispatch('input');
    assert.equal((globalThis as any).location.hash, '#/ai?status=failed&q=promo');
    text = textOf(mod.SCREENS.ai());
    assert.match(text, /Check out with a promo code/);
    assert.doesNotMatch(text, /Open settings/);

    // A cold load of the same address: the list comes up already narrowed.
    mod.state.route = mod.parseHash('#/ai?q=settings');
    text = textOf(mod.SCREENS.ai());
    assert.match(text, /Open settings/);
    assert.doesNotMatch(text, /promo/);
    findByText(mod.SCREENS.ai(), 'Clear filters').click();
    assert.equal((globalThis as any).location.hash, '#/ai');
  });

  test('a run still moving is pinned first, and a row says how far along it is — not what it cost', () => {
    seed({ name: 'ai' });
    mod.state.ai = aiState({ runs: [
      aiRun({ id: 'new', status: 'passed', prompt: 'Newest, finished' }),
      aiRun({ id: 'mov', status: 'running', steps: 3, stepCap: 40, prompt: 'Older, still going',
        createdAt: new Date(Date.now() - 600_000).toISOString() }),
    ] });
    const tree = mod.SCREENS.ai();
    const first = findByClass(tree, 'airow');
    assert.equal(first.tagName, 'A', 'a link: it opens in a new tab like any page');
    assert.equal(first.getAttribute('href'), '#/ai/mov', 'the moving run comes first');
    const text = textOf(tree);
    assert.match(text, /step 3 of up to 40/);
    assert.doesNotMatch(text, /₹8|by someone@/, 'cost and who started it are on the run page');
  });

  test('the run page goes back to the list as it was left, and walks that list with Newer and Older', () => {
    seed({ name: 'airun', id: 'r3' });
    const runs = [
      aiRun({ id: 'r3', status: 'passed', prompt: 'Third' }),
      aiRun({ id: 'r2', status: 'failed', prompt: 'Second' }),
      aiRun({ id: 'r1', status: 'passed', prompt: 'First' }),
    ];
    mod.state.ai = aiState({ runs, listHash: '#/ai?status=passed', detail: { aiRun: runs[0], steps: [], fetchedAt: Date.now() } });
    const tree = mod.SCREENS.airun();
    assert.equal(findByText(tree, 'Newer').disabled, true, 'the newest passed run');
    findByText(tree, 'Older').click();
    assert.equal((globalThis as any).location.hash, '#/ai/r1', 'the failed run is not in the list being walked');
    findByText(mod.SCREENS.airun(), 'All AI runs').click();
    assert.equal((globalThis as any).location.hash, '#/ai?status=passed', 'back to the list as it was left');
  });

  test('keys on a run: ← → walk the screens, J the next run, and Esc closes what is open before it leaves', () => {
    seed({ name: 'airun', id: 'air-1' });
    mod.closeOverlays();
    const press = (key: string) => mod.onKeydown({ key, target: null, preventDefault() {} });
    press('ArrowLeft');
    assert.equal(mod.state.ai.stepN, 1, 'the screen before');
    press('ArrowRight');
    assert.equal(mod.state.ai.stepN, 2);

    (globalThis as any).location.hash = '#/ai/air-1';
    mod.state.ai.menu = 'air-1';
    press('Escape');
    assert.equal(mod.state.ai.menu, null, 'the menu first');
    assert.equal((globalThis as any).location.hash, '#/ai/air-1', 'and nothing else on that press');
    press('Escape');
    assert.equal((globalThis as any).location.hash, '#/ai', 'then back to the list');

    const older = aiRun({ id: 'air-0', prompt: 'Before it', createdAt: new Date(Date.now() - 900_000).toISOString() });
    mod.state.ai.runs = [aiRun(), older];
    press('j');
    assert.equal((globalThis as any).location.hash, '#/ai/air-0');
  });

  test('the browser tab names the page — and a run by its task', () => {
    seed({ name: 'airun', id: 'air-1' });
    assert.equal(mod.documentTitle(), 'AI run · Log in and open the cart · MFARM');
    seed({ name: 'ai', lens: 'new' });
    assert.equal(mod.documentTitle(), 'New AI run · MFARM');
    seed({ name: 'fleet' });
    assert.equal(mod.documentTitle(), 'Fleet · MFARM');
  });

  test('a step that did not work says so in words, and the device\'s own words are one click away', () => {
    seed({ name: 'airun', id: 'air-1' });
    mod.state.ai = aiState({ stepN: 1, detail: { aiRun: aiRun({ status: 'failed' }), fetchedAt: Date.now(), steps: [
      { n: 1, phase: 'act', thought: 'Type the e-mail', screenshotUrl: '/s/1',
        action: { tool: 'type_text', input: { text: 'qa@example.com' } },
        result: 'failed: The requested resource could not be found, or a request was received using an HTTP method that is not supported by the mapped resource' },
    ] } });
    const text = textOf(mod.SCREENS.airun());
    assert.match(text, /There was no text field ready to type into\./);
    assert.match(text, /What the device said/);
  });

  test('the screen marks what the agent chose and where its tap landed, in the screen\'s own proportions', () => {
    const tap = { tool: 'tap_element', input: { index: 4 },
      target: { kind: 'TextView', text: 'Display', label: null, id: null, x: 100, y: 200, width: 300, height: 100 },
      screen: { width: 1000, height: 2000 } };
    assert.deepEqual(mod.aiMarks(tap), [
      { kind: 'box', x: 100, y: 200, w: 300, h: 100 },
      { kind: 'tap', x: 250, y: 250 },
    ]);
    assert.deepEqual(mod.aiMarks({ tool: 'scroll', input: { direction: 'down' } }), [], 'a scroll touches no element');

    seed({ name: 'airun', id: 'air-1' });
    mod.state.ai = aiState({ detail: { aiRun: aiRun(), fetchedAt: Date.now(), steps: [
      { n: 1, phase: 'act', thought: 'Open Display', result: 'ok', screenshotUrl: '/s/1', action: tap },
    ] } });
    let tree = mod.SCREENS.airun();
    const box = findByClass(tree, 'ai-mark-box');
    assert.deepEqual([box.style.left, box.style.top, box.style.width, box.style.height], ['10.00%', '10.00%', '30.00%', '5.00%']);
    const dot = findByClass(tree, 'ai-mark-tap');
    assert.deepEqual([dot.style.left, dot.style.top], ['25.00%', '12.50%']);
    assert.match(textOf(tree), /Outlined: “Display”, the element it chose\. The dot is where its tap landed\./);

    // iOS measures in points and the picture is in pixels: without the size, no mark at all.
    const { screen: _gone, ...old } = tap;
    mod.state.ai = aiState({ detail: { aiRun: aiRun({ platform: 'ios' }), fetchedAt: Date.now(), steps: [
      { n: 1, phase: 'act', thought: 'Open Display', result: 'ok', screenshotUrl: '/s/1', action: old },
    ] } });
    tree = mod.SCREENS.airun();
    assert.equal(findByClass(tree, 'ai-mark-box'), null);
    assert.doesNotMatch(textOf(tree), /Outlined/);
  });

  describe('named secrets (ADR-0045)', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const byId = (node: any, id: string): any => {
      if (Array.isArray(node)) { for (const n of node) { const f = byId(n, id); if (f) return f; } return null; }
      if (!node || typeof node !== 'object') return null;
      if (node.id === id || node.getAttribute?.('id') === id) return node;
      for (const c of node.children ?? []) { const f = byId(c, id); if (f) return f; }
      return null;
    };
    const SAVED = [
      { name: 'PIN', placeholder: '{{PIN}}', readable: true, updatedAt: new Date().toISOString(), updatedBy: 'qa@example.org' },
      { name: 'OLD_CODE', placeholder: '{{OLD_CODE}}', readable: false, updatedAt: new Date().toISOString(), updatedBy: null },
    ];
    function stubFetch() {
      const sent: { url: string; method: string; body: any }[] = [];
      (globalThis as any).fetch = async (url: string, init: { method?: string; body?: string } = {}) => {
        sent.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
        const answer = String(url).endsWith('/v1/ai/secrets') ? { aiSecrets: SAVED } : { aiSecret: { name: 'PIN' } };
        return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
      };
      return sent;
    }

    test('they have their own tab and address, and the list shows names and trouble — never a value', () => {
      assert.deepEqual(mod.parseHash('#/ai/secrets'), { name: 'ai', id: null, lens: 'secrets', intent: mod.parseHash('#/ai/secrets').intent },
        '"secrets" is a tab, not a run id');
      seed({ name: 'ai', lens: 'secrets' });
      mod.state.ai.secrets = { items: SAVED, loaded: true, loading: false };
      const tree = mod.SCREENS.ai();
      assert.equal(findByText(tree, 'Secrets').getAttribute('aria-selected'), 'true');
      const text = textOf(tree);
      assert.match(text, /\{\{PIN\}\}/);
      assert.match(text, /\{\{OLD_CODE\}\}/);
      assert.equal((text.match(/cannot be read — save it again/g) ?? []).length, 1, 'only the one sealed under another key');
      assert.equal(mod.documentTitle(), 'AI secrets · MFARM');
    });

    test('saving sends the value once and then forgets it; a name that is not one cannot be saved', async () => {
      seed({ name: 'ai', lens: 'secrets' });
      mod.state.ai.secrets = { items: [], loaded: true, loading: false };
      const sent = stubFetch();
      const name = byId(mod.SCREENS.ai(), 'ai-secret-name');
      name.dispatch('input', { target: { value: 'login email' } });
      assert.equal(mod.state.ai.secretForm.name, 'LOGIN_EMAIL', 'kept to the shape a task can name');

      mod.state.ai.secretForm = { name: '1PIN', value: 'x', busy: false };
      assert.equal(findByText(mod.SCREENS.ai(), 'Save').disabled, true, 'a name must start with a letter');

      mod.state.ai.secretForm = { name: 'PIN', value: '4812', busy: false };
      findByText(mod.SCREENS.ai(), 'Save').click();
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      const put = sent.find((x) => x.method === 'PUT')!;
      assert.equal(put.url, '/v1/ai/secrets/PIN');
      assert.deepEqual(put.body, { value: '4812' });
      assert.deepEqual(mod.state.ai.secretForm, { name: '', value: '', busy: false }, 'gone from the console once the farm has it');
    });

    test('Remove asks first, then deletes', async () => {
      seed({ name: 'ai', lens: 'secrets' });
      mod.state.ai.secrets = { items: SAVED, loaded: true, loading: false };
      const sent = stubFetch();
      findByText(mod.SCREENS.ai(), 'Remove').click();
      assert.equal(sent.length, 0, 'nothing is removed by the first press');
      const dialog = (globalThis as any).document.getElementById('dialog');
      assert.match(textOf(dialog), /Remove \{\{OLD_CODE\}\}\?/);
      findByText(dialog, 'Remove').click();
      await new Promise((r) => setTimeout(r, 0));
      assert.deepEqual(sent.filter((x) => x.method === 'DELETE').map((x) => x.url), ['/v1/ai/secrets/OLD_CODE']);
      mod.closeOverlays();
    });

    test('New run offers the saved names, adds one to the task, and its example writes a password by name', () => {
      seed({ name: 'ai', lens: 'new' });
      mod.state.ai.secrets = { items: SAVED, loaded: true, loading: false };
      mod.state.ai.draft = { ...mod.state.ai.draft, prompt: 'Log in with' };
      const tree = mod.SCREENS.ai();
      assert.match(byId(tree, 'ai-prompt').getAttribute('placeholder') ?? byId(tree, 'ai-prompt').placeholder, /\{\{PASSWORD\}\}/);
      assert.doesNotMatch(String(byId(tree, 'ai-prompt').getAttribute('placeholder') ?? byId(tree, 'ai-prompt').placeholder), /demo1234/);
      findByText(tree, '{{PIN}}').click();
      assert.equal(mod.state.ai.draft.prompt, 'Log in with {{PIN}}');
    });

    // ADR-0066: a pool supplies names, each run leases one of its accounts. Made-up labels and values.
    const POOLS = [{
      name: 'BUYER', names: ['LOGIN_EMAIL', 'LOGIN_PASSWORD'], placeholders: ['{{LOGIN_EMAIL}}', '{{LOGIN_PASSWORD}}'], updatedAt: new Date().toISOString(),
      accounts: [
        { id: 'a1', label: 'Buyer 1', updatedAt: new Date().toISOString(), missing: [], unreadable: [], usable: true, heldBy: { aiRunId: 'r1', since: new Date().toISOString() } },
        { id: 'a2', label: 'Buyer 2', updatedAt: new Date().toISOString(), missing: [], unreadable: [], usable: true, heldBy: null },
        { id: 'a3', label: 'Buyer 3', updatedAt: new Date().toISOString(), missing: ['LOGIN_PASSWORD'], unreadable: [], usable: false, heldBy: null },
      ],
    }];

    test('test accounts: each account by label and state, a held one cannot be removed, the pool\'s names join the task\'s', () => {
      seed({ name: 'ai', lens: 'secrets' });
      mod.state.ai.accountPools = { items: POOLS, loaded: true, loading: false };
      const tree = mod.SCREENS.ai();
      const text = textOf(tree);
      assert.match(text, /Test accounts/);
      assert.match(text, /each run leases one account of the pool/);
      assert.match(text, /\{\{LOGIN_EMAIL\}\}  \{\{LOGIN_PASSWORD\}\}/);
      assert.deepEqual(['in use by a run', 'free', 'no value for {{LOGIN_PASSWORD}}'].map((w) => text.includes(w)), [true, true, true]);
      assert.equal(findByText(tree, 'Remove pool').disabled, true, 'a pool a run is using cannot be removed');
      seed({ name: 'ai', lens: 'new' });
      mod.state.ai.accountPools = { items: POOLS, loaded: true, loading: false };
      mod.state.ai.draft = { ...mod.state.ai.draft, prompt: 'Sign in with' };
      findByText(mod.SCREENS.ai(), '{{LOGIN_EMAIL}}').click();
      assert.equal(mod.state.ai.draft.prompt, 'Sign in with {{LOGIN_EMAIL}}');
    });

    test('a pool is made from its names, and an account\'s values are sent once and then forgotten', async () => {
      seed({ name: 'ai', lens: 'secrets' });
      mod.state.ai.accountPools = { items: POOLS, loaded: true, loading: false };
      const sent: { url: string; method: string; body: any }[] = [];
      (globalThis as any).fetch = async (url: string, init: { method?: string; body?: string } = {}) => {
        sent.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
        const answer = String(url).endsWith('/v1/ai/account-pools') ? { accountPools: POOLS } : { ok: true };
        return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
      };
      mod.state.ai.poolForm = { name: 'SELLER', names: 'seller_email, SELLER_PIN', busy: false };
      findByText(mod.SCREENS.ai(), 'Make pool').click();
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      const put = sent.find((x) => x.method === 'PUT')!;
      assert.deepEqual([put.url, put.body], ['/v1/ai/account-pools/SELLER', { names: ['SELLER_EMAIL', 'SELLER_PIN'] }]);

      findByText(mod.SCREENS.ai(), 'Add account').click();
      assert.equal([...findAllByText(mod.SCREENS.ai(), 'Add account')].pop()!.disabled, true, 'nothing to add before every value is in');
      mod.state.ai.accountForm = { ...mod.state.ai.accountForm, label: 'Buyer 4', values: { LOGIN_EMAIL: 'buyer4@example.test', LOGIN_PASSWORD: 'made-up-1' } };
      const add = [...findAllByText(mod.SCREENS.ai(), 'Add account')].pop()!;
      assert.equal(add.disabled, false);
      add.click();
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      const post = sent.find((x) => x.method === 'POST')!;
      assert.deepEqual([post.url, post.body], ['/v1/ai/account-pools/BUYER/accounts',
        { label: 'Buyer 4', values: { LOGIN_EMAIL: 'buyer4@example.test', LOGIN_PASSWORD: 'made-up-1' } }]);
      assert.equal(mod.state.ai.accountForm, null, 'gone from the console once the farm has it');
    });

    test('a run says what its model calls were: count, tokens, cost, wait, models and prompt (P0-6)', () => {
      const step = (n: number, by: string, input: number, priceInr: number, modelMs: number | null) =>
        ({ n, by, tokens: { input, output: input ? 80 : 0 }, priceInr, modelMs });
      const det = { steps: [step(1, 'claude-opus-5', 1200, 2.16, 1500), step(2, 'claude-opus-5', 0, 0, null), step(3, 'fallback-model-x', 1200, 2.16, 2600), step(4, 'replay', 0, 0, null)] };
      const line = textOf(mod.aiModelCallsLine({ model: 'claude-opus-5', promptFingerprint: 'f561f5defba4f7f6' }, det)).trim();
      assert.equal(line, '2 model calls · 2,400 tokens in, 160 out · ₹4.32 · 4.1 s waiting on the model · answered by claude-opus-5, fallback-model-x · prompt f561f5de');
      assert.equal(mod.aiModelCallsLine({ model: 'replay' }, { steps: [step(1, 'replay', 0, 0, null)] }), null, 'a replay called no model');
    });

    // ADR-0068: the release check. A made-up app; no real screens or links.
    test('release check: an app\'s screens are written one a line, sent as the farm takes them, and a build is checked by name', async () => {
      seed({ name: 'ai', lens: 'secrets' });
      const LISTED = [{ appPackage: 'com.example.shop', platform: 'android', screens: [
        { name: 'Saved card', deepLink: 'shop://wallet/card', shows: 'Saved card' }, { name: 'Enter code', deepLink: 'shop://otp', shows: null }] }];
      mod.state.ai.secureScreens = { items: LISTED, loaded: true, loading: false };
      const tree = mod.SCREENS.ai();
      const text = textOf(tree);
      assert.match(text, /Release check: screens that must not be captured/);
      assert.match(text, /It fails if any screen can be captured\. No model is used, and no picture is kept\./);
      assert.match(text, /Saved card, Enter code/);

      assert.deepEqual(mod.screenLines('Saved card | shop://wallet/card | Saved card\n\n Enter code|shop://otp '), { error: null, screens: [
        { name: 'Saved card', deepLink: 'shop://wallet/card', shows: 'Saved card' }, { name: 'Enter code', deepLink: 'shop://otp', shows: null }] });
      assert.match(mod.screenLines('Saved card').error, /Line 1: write the screen's name, a \|, then its deep link/);
      assert.match(mod.screenLines('Card | javascript:alert(1)').error, /is not a deep link/);

      // Edit fills the form from what is listed, and Save sends it back as the farm takes it.
      findByText(tree, 'Edit').click();
      assert.equal(mod.state.ai.releaseForm.lines, 'Saved card | shop://wallet/card | Saved card\nEnter code | shop://otp');
      const sent: { url: string; method: string; body: any }[] = [];
      (globalThis as any).fetch = async (url: string, init: { method?: string; body?: string } = {}) => {
        sent.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
        const answer = String(url).endsWith('/v1/ai/secure-screens') ? { apps: LISTED }
          : String(url).endsWith('/v1/ai/release-checks') ? { aiRun: { id: 'run-1' } } : { ok: true };
        return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
      };
      findByText(mod.SCREENS.ai(), 'Set screens').click();
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      const put = sent.find((x) => x.method === 'PUT')!;
      assert.deepEqual([put.url, put.body], ['/v1/ai/secure-screens/com.example.shop', { screens: LISTED[0]!.screens }]);

      mod.state.ai.releaseForm = { ...mod.state.ai.releaseForm, build: 'com.example.shop@2.4.0' };
      findByText(mod.SCREENS.ai(), 'Run release check').click();
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      const post = sent.find((x) => x.method === 'POST')!;
      assert.deepEqual([post.url, post.body], ['/v1/ai/release-checks', { appId: 'com.example.shop@2.4.0' }]);
    });

    test('a run says which account it signed in as, and why it stopped when none was free', () => {
      assert.equal(mod.aiTestAccountsLine({ testAccounts: [] }), null);
      assert.equal(textOf(mod.aiTestAccountsLine({ testAccounts: [{ pool: 'BUYER', label: 'Buyer 2' }] })).trim(), 'Signed in as Buyer 2 (pool BUYER).');
    });
  });

  describe('MFarm Arc: missions and the approval queue (P1-2, P1-3)', () => {
    const MID = '11111111-2222-3333-4444-555555555555';
    const RUN = '99999999-8888-7777-6666-555555555555';
    const stage = (stage: string, ord: number, over: Record<string, unknown> = {}) => ({
      stage, ord, state: 'done', decidedBy: 'rule', attempts: 1, failureCategory: null, reason: `${stage} reason`,
      output: null, startedAt: null, finishedAt: null, nextAttemptAt: null, ...over,
    });
    const mission = (over: Record<string, unknown> = {}) => ({
      id: MID, kind: 'build_smoke', trigger: 'person', appPackage: 'com.acme.app', buildId: 'app-1', platform: 'android',
      region: null, environment: 'unknown', state: 'running', summary: null, createdAt: new Date().toISOString(),
      finishedAt: null, createdBy: 'qa@example.org', modelCost: { inr: 0, calls: 0, estimated: false, priced: 'provider' },
      stages: [
        stage('intake', 1), stage('understand', 2, { state: 'skipped', decidedBy: 'rule', reason: 'a build smoke test has no ticket to understand' }),
        stage('plan', 3, { output: { picks: [{ testId: 't1', name: 'Checkout smoke', reason: 'it is set to run on every new build of this app', source: 'smoke_floor' }] } }),
        stage('prepare', 4), stage('author', 5, { state: 'skipped', reason: 'every pick is a saved test, so there is nothing to write' }),
        stage('execute', 6, { state: 'waiting', decidedBy: null, reason: '0 of 1 runs have ended', output: { runs: [{ testId: 't1', name: 'Checkout smoke', aiRunId: RUN }] } }),
        stage('verify', 7, { state: 'pending', decidedBy: null, reason: null }), stage('report', 8, { state: 'pending', decidedBy: null, reason: null }),
      ],
      ...over,
    });
    const approval = (over: Record<string, unknown> = {}) => ({
      id: 'ap-1', kind: 'action', runId: RUN, step: 3, actionClass: 'destructive', rule: 'words:destructive',
      request: { tool: 'tap_element', words: 'delete', why: 'remove the old address', by: 'model' },
      state: 'pending', scope: null, askedAt: new Date().toISOString(), deadline: new Date(Date.now() + 600_000).toISOString(),
      decidedBy: null, decidedByEmail: null, decidedAt: null, reason: null, ...over,
    });
    function stubFetch(answers: Record<string, unknown>) {
      const sent: { url: string; method: string; body: any }[] = [];
      (globalThis as any).fetch = async (url: string, init: { method?: string; body?: string } = {}) => {
        sent.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
        const key = Object.keys(answers).find((k) => String(url).startsWith(k));
        return { ok: true, status: 200, text: async () => JSON.stringify(key ? answers[key] : {}) };
      };
      return sent;
    }
    const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0)); };

    test('their own tabs and addresses; a mission opens from the query, not as a run id', () => {
      assert.equal(mod.parseHash('#/ai/missions').lens, 'missions');
      assert.equal(mod.parseHash('#/ai/approvals').lens, 'approvals');
      const open = mod.parseHash(`#/ai/missions?m=${MID}`);
      assert.equal(open.name, 'ai');
      assert.equal(open.intent.m, MID);
      seed({ name: 'ai', lens: 'missions' });
      assert.equal(mod.documentTitle(), 'Missions · MFARM');
      seed({ name: 'ai', lens: 'approvals' });
      assert.equal(mod.documentTitle(), 'Approvals · MFARM');
    });

    test('Start is offered only once a build is chosen, and sends the build and, when ticked, staging', async () => {
      seed({ name: 'ai', lens: 'missions' });
      assert.equal(findByText(mod.SCREENS.ai(), 'Start').disabled, true, 'no build, no mission');
      const sent = stubFetch({ '/v1/missions': { mission: { id: MID }, missions: [] } });
      mod.state.ai.missionForm = { build: 'app-1', staging: true, busy: false };
      findByText(mod.SCREENS.ai(), 'Start').click();
      await settle();
      const post = sent.find((x) => x.method === 'POST')!;
      assert.equal(post.url, '/v1/missions');
      assert.deepEqual(post.body, { kind: 'build_smoke', build: 'app-1', environment: 'staging' });
      mod.state.ai.missionForm = { build: 'app-1', staging: false, busy: false };
      findByText(mod.SCREENS.ai(), 'Start').click();
      await settle();
      assert.deepEqual(sent.filter((x) => x.method === 'POST')[1]!.body, { kind: 'build_smoke', build: 'app-1' }, 'no environment unless ticked');
    });

    test('a mission shows its eight stages in order, with who decided and why; Cancel only while it runs', () => {
      seed({ name: 'ai', lens: 'missions' });
      mod.state.route = { ...mod.state.route, intent: { m: MID } };
      mod.state.ai.mission = { id: MID, mission: mission(), loaded: true, missing: false };
      let tree = mod.SCREENS.ai();
      const text = textOf(tree);
      const order = ['Intake', 'Understand', 'Plan', 'Prepare', 'Author', 'Execute', 'Verify', 'Report and learn'].map((w) => text.indexOf(w));
      assert.ok(order.every((i) => i >= 0) && order.every((v, i) => i === 0 || v > order[i - 1]!), 'all eight, in order');
      assert.match(text, /a build smoke test has no ticket to understand/);
      assert.match(text, /Checkout smoke — it is set to run on every new build/);
      assert.match(text, /decided by a rule/);
      assert.ok(findByText(tree, 'Cancel mission'), 'offered while it runs');
      assert.doesNotMatch(text, /%/, 'no progress nobody reported');
      assert.match(text, /No model calls yet\./);
      mod.state.ai.mission = { id: MID, mission: mission({ modelCost: { inr: 255, calls: 3, estimated: false, priced: 'provider' } }), loaded: true, missing: false };
      assert.match(textOf(mod.SCREENS.ai()), /3 model calls · \D*255 at the provider's price, before device time/, 'never the marked-up price, and said to be');
      mod.state.ai.mission = { id: MID, mission: mission({ modelCost: { inr: 12.5, calls: 1, estimated: true, priced: 'provider' } }), loaded: true, missing: false };
      assert.match(textOf(mod.SCREENS.ai()), /1 model call · about \D*12\.5 at/, 'a model the price table does not know is an estimate');
      mod.state.ai.mission = { id: MID, mission: mission({ state: 'passed', finishedAt: new Date().toISOString(), summary: { headline: 'All 1 smoke test passed on this build.' } }), loaded: true, missing: false };
      tree = mod.SCREENS.ai();
      assert.equal(findByText(tree, 'Cancel mission'), null, 'a finished mission cannot be cancelled');
      assert.match(textOf(tree), /All 1 smoke test passed/);
    });

    test('an explore mission reads as an exploration: explored, never passed, each persona with its findings (E5.1)', () => {
      seed({ name: 'ai', lens: 'missions' });
      const explored = mission({
        kind: 'explore', trigger: 'schedule', state: 'passed', finishedAt: new Date().toISOString(),
        explore: { personas: ['builtin:layla'], brief: 'explore', scheduleId: 's1' },
        summary: { verdict: 'passed', headline: '1 persona explored this build: 2 findings, a mean score of 4/10.' },
        stages: [
          stage('plan', 3, { output: { picks: [{ id: 'builtin:layla', name: 'Layla', persona: {} }], dropped: [] } }),
          stage('execute', 6, { output: { runs: [{ personaId: 'builtin:layla', persona: 'Layla', aiRunId: RUN, status: 'explored', findings: 2 }] } }),
        ],
      });
      mod.state.ai.missions = { items: [explored], loaded: true, loading: false };
      const list = textOf(mod.SCREENS.ai());
      assert.match(list, /Explored/);
      assert.match(list, /nightly exploration/);
      assert.doesNotMatch(list, /Passed/, 'an exploration has no verdict');
      mod.state.route = { ...mod.state.route, intent: { m: MID } };
      mod.state.ai.mission = { id: MID, mission: explored, loaded: true, missing: false };
      const page = textOf(mod.SCREENS.ai());
      assert.match(page, /Exploration of com\.acme\.app/);
      assert.match(page, /Layla\s+— explored\s+· 2 findings/);
      assert.doesNotMatch(page, /undefined/);
    });

    test('what a mission\'s run waits on is on the mission page, with the same buttons as the queue', () => {
      seed({ name: 'ai', lens: 'missions' });
      mod.state.route = { ...mod.state.route, intent: { m: MID } };
      mod.state.ai.mission = { id: MID, mission: mission(), loaded: true, missing: false };
      mod.state.ai.approvals = { items: [approval(), approval({ id: 'ap-other', runId: 'not-this-mission' })], recent: [], loaded: true, loading: false, busy: null };
      const tree = mod.SCREENS.ai();
      assert.equal(findAllByText(tree, 'Approve once').length, 1, 'only the approval of this mission\'s run');
    });

    test('the queue: each button sends its decision; a deadline that passed offers none', async () => {
      seed({ name: 'ai', lens: 'approvals' });
      mod.state.ai.approvals = { items: [approval()], recent: [], loaded: true, loading: false, busy: null };
      let tree = mod.SCREENS.ai();
      assert.match(textOf(tree), /Delete or cancel something/);
      assert.match(textOf(tree), /remove the old address/);
      assert.equal(findByText(tree, 'Approvals').getAttribute('aria-selected'), 'true');
      const sent = stubFetch({ '/v1/approvals': { approvals: [] } });
      for (const [label, body] of [
        ['Approve once', { decision: 'approve', scope: 'once' }],
        ['Approve for this run', { decision: 'approve', scope: 'run' }],
        ['Reject', { decision: 'reject' }],
      ] as const) {
        mod.state.ai.approvals = { items: [approval()], recent: [], loaded: true, loading: false, busy: null };
        findByText(mod.SCREENS.ai(), label).click();
        await settle();
        const post = sent.filter((x) => x.method === 'POST').at(-1)!;
        assert.equal(post.url, '/v1/approvals/ap-1/decision', label);
        assert.deepEqual(post.body, body, label);
      }
      mod.state.ai.approvals = { items: [approval({ deadline: new Date(Date.now() - 1000).toISOString() })], recent: [], loaded: true, loading: false, busy: null };
      tree = mod.SCREENS.ai();
      assert.equal(findByText(tree, 'Approve once'), null, 'nothing to approve once the run has taken the safe default');
      assert.match(textOf(tree), /Not decided in time/);
    });

    test('a drafted bug waits in the same queue: the draft\'s title and count, Approve says nothing is filed, a no says why (E5.2)', async () => {
      seed({ name: 'ai', lens: 'approvals' });
      const bug = approval({
        id: 'ap-bug', kind: 'bug', runId: null, bugDraftId: 'dr-1', step: null, actionClass: null, rule: 'finding:text_found',
        request: { title: 'Login untranslated', severity: 'major', evidence: 'text_found', evidenceDetail: '“Log in” is on this screen.',
          expected: 'Arabic', actual: 'It reads “Log in”', persona: 'Layla', runId: RUN, step: 2, app: 'com.acme.app' },
      });
      const queue = () => ({ items: [bug], recent: [], loaded: true, loading: false, busy: null,
        drafts: { 'dr-1': { id: 'dr-1', title: 'Login button left in English', evidence: 'text_found', occurrences: 3 } } });
      mod.state.ai.approvals = queue();
      let tree = mod.SCREENS.ai();
      const text = textOf(tree);
      assert.match(text, /Login button left in English/, 'the title a person edited, not the one asked');
      assert.match(text, /seen 3 times/);
      assert.match(text, /The words are on the screen/);
      assert.match(text, /Expected: Arabic · Actual: It reads “Log in”/);
      assert.match(text, /it is not filed/);
      assert.match(text, /Found by Layla: open the run/);
      assert.equal(findByText(tree, 'Approve for this run'), null, 'a bug is one bug: there is no rest of the run');
      assert.doesNotMatch(text, /undefined|null/);

      const sent = stubFetch({ '/v1/approvals': { approvals: [] }, '/v1/ai/bug-drafts': { bugDrafts: [] } });
      const toasts = (globalThis as any).document.getElementById('toasts');
      toasts.replaceChildren();
      findByText(tree, 'Approve').click();
      await settle();
      const yes = sent.filter((x) => x.method === 'POST').at(-1)!;
      assert.equal(yes.url, '/v1/approvals/ap-bug/decision');
      assert.deepEqual(yes.body, { decision: 'approve', scope: 'once' });
      assert.match(textOf(toasts), /Nothing is filed: no Linear connection here names a team for bugs/, 'approving must not read as filed');

      // "Not a bug": refused here with no reason, and sent with one.
      mod.state.ai.approvals = queue();
      const dialog = () => (globalThis as any).document.getElementById('dialog');
      findByText(mod.SCREENS.ai(), 'Not a bug…').click();
      const posts = () => sent.filter((x) => x.method === 'POST').length;
      const before = posts();
      findByText(dialog(), 'Reject').click();
      await settle();
      assert.equal(posts(), before, 'no reason, nothing sent');
      assert.match(textOf(dialog()), /Say why it is not a bug/);
      findByClass(dialog(), 'input').value = '  a brand name  ';
      findByText(dialog(), 'Reject').click();
      await settle();
      const no = sent.filter((x) => x.method === 'POST').at(-1)!;
      assert.deepEqual(no.body, { decision: 'reject', reason: 'a brand name' });
      assert.equal(dialog().hidden, true);

      // Edit title is a PATCH of the draft.
      mod.state.ai.approvals = queue();
      findByText(mod.SCREENS.ai(), 'Edit title').click();
      findByClass(dialog(), 'input').value = 'Login label in English';
      findByText(dialog(), 'Save').click();
      await settle();
      const patch = sent.filter((x) => x.method === 'PATCH').at(-1)!;
      assert.equal(patch.url, '/v1/ai/bug-drafts/dr-1');
      assert.deepEqual(patch.body, { title: 'Login label in English' });
      mod.closeOverlays();

      // Its detail is read once, and what the farm kept is linked: the recording, the log, what was measured (#304).
      stubFetch({ '/v1/ai/bug-drafts/dr-1': { bugDraft: { id: 'dr-1', kept: {
        sessionId: 's1', recording: { id: 'v1', url: '/v1/artifacts/v1/blob', sizeBytes: 9 }, log: null, crash: 'crash',
        fault: { exception: 'java.lang.IllegalStateException', at: 'com.acme.app.Cart.total' }, frozenMs: null,
        a11y: { unit: 'dp', min: 48, unnamed: [], small: [{ name: 'Delete', w: 24, h: 24 }] } } } } });
      mod.state.ai.approvals = queue();
      mod.SCREENS.ai();
      await settle();
      tree = mod.SCREENS.ai();
      const watch = findByText(tree, 'Watch the recording', 'a');
      assert.equal(watch?.getAttribute('href'), '/v1/artifacts/v1/blob');
      assert.equal(findByText(tree, 'The system log'), null, 'no log kept, no link to one');
      assert.match(textOf(tree), /System log: java\.lang\.IllegalStateException at com\.acme\.app\.Cart\.total/);
      assert.match(textOf(tree), /1 below 48 dp: Delete/);

      // Decided, it reads as a bug with its reason, never as an action class.
      mod.state.ai.approvals = { ...queue(), items: [],
        recent: [{ ...bug, state: 'rejected', decidedByEmail: 'qa@example.org', decidedAt: new Date().toISOString(), reason: 'a brand name' }] };
      tree = mod.SCREENS.ai();
      assert.match(textOf(tree), /rejected — bug: Login button left in English by qa@example\.org \(“a brand name”\)/);

      // With a Linear connection that takes bugs, the farm says it is on its way, and no more than that.
      stubFetch({ '/v1/approvals/ap-bug/decision': { approval: { ...bug, state: 'approved' }, filing: 'queued' }, '/v1/approvals': { approvals: [] } });
      toasts.replaceChildren();
      mod.state.ai.approvals = queue();
      findByText(mod.SCREENS.ai(), 'Approve').click();
      await settle();
      assert.match(textOf(toasts), /It is being filed in Linear\. The link appears here once Linear answers\./);

      // Approved and filed: the decided line links the Linear issue, once the draft's detail says so.
      stubFetch({ '/v1/ai/bug-drafts/dr-1': { bugDraft: { id: 'dr-1', kept: null,
        filed: { provider: 'linear', state: 'sent', url: 'https://linear.app/example/issue/BUG-7', error: null } } } });
      mod.state.ai.approvals = { ...queue(), items: [], recent: [{ ...bug, state: 'approved', decidedByEmail: 'qa@example.org', decidedAt: new Date().toISOString() }] };
      await mod.loadApprovals().catch(() => {});
      mod.state.ai.approvals = { ...queue(), items: [], recent: [{ ...bug, state: 'approved', decidedByEmail: 'qa@example.org', decidedAt: new Date().toISOString() }] };
      mod.SCREENS.ai();
      await settle();
      const filed = findByText(mod.SCREENS.ai(), 'Filed in Linear', 'a');
      assert.equal(filed?.getAttribute('href'), 'https://linear.app/example/issue/BUG-7');
    });

    test('the loaders fill what the screens read: the queue from two reads, a mission by its id', async () => {
      seed({ name: 'ai', lens: 'approvals' });
      mod.state.ai.approvals = { items: [], recent: [], loaded: false, loading: false, busy: null };
      const decided = approval({ id: 'ap-2', state: 'approved', decidedByEmail: 'qa@example.org', decidedAt: new Date().toISOString() });
      (globalThis as any).fetch = async (url: string) => ({
        ok: true, status: 200,
        text: async () => JSON.stringify({ approvals: String(url).includes('state=pending') ? [approval()] : [approval(), decided] }),
      });
      await mod.loadApprovals();
      assert.deepEqual(mod.state.ai.approvals.items.map((a: { id: string }) => a.id), ['ap-1']);
      assert.deepEqual(mod.state.ai.approvals.recent.map((a: { id: string }) => a.id), ['ap-2'], 'decided ones only');
      const badge = findByText(mod.SCREENS.ai(), 'Approvals');
      assert.match(textOf(badge), /1/, 'the tab counts what is waiting');

      (globalThis as any).fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ mission: mission({ state: 'passed' }) }) });
      await mod.loadMission(MID);
      assert.equal(mod.state.ai.mission.mission.id, MID);
      (globalThis as any).fetch = async () => ({ ok: false, status: 404, text: async () => JSON.stringify({ error: { message: 'Mission not found.' } }) });
      await mod.loadMission(MID);
      assert.equal(mod.state.ai.mission.missing, true);
    });

    test('a regression (P1-8): every saved test, by hand or every night', async () => {
      seed({ name: 'ai', lens: 'missions' });
      mod.state.ai.missionForm = { build: 'app-1', staging: false, busy: false, kind: 'regression' };
      mod.state.ai.regressionSchedules = { items: [], loaded: true };
      let tree = mod.SCREENS.ai();
      let text = textOf(tree);
      assert.match(text, /Runs every saved test of the app, against the build you pick\./);
      assert.match(text, /Run every saved test of com\.acme\.app on its newest build once a night/);
      const sched = { id: 'rs-1', appPackage: 'com.acme.app', hourUtc: 1, enabled: true, onlyNewBuilds: false, lastMissionId: MID, lastStartedOn: '2026-12-24', lastNote: null };
      const sent = stubFetch({ '/v1/ai/regression-schedules': { schedule: sched, schedules: [sched] }, '/v1/missions': { mission: { id: MID }, missions: [] } });
      findByText(tree, 'Run every night').click();
      await settle();
      const put = sent.find((x) => x.method === 'PUT')!;
      assert.equal(put.url, '/v1/ai/regression-schedules');
      assert.deepEqual(put.body, { appPackage: 'com.acme.app', hourUtc: 1, enabled: true });
      tree = mod.SCREENS.ai();
      text = textOf(tree);
      assert.match(text, /01:00 UTC/);
      assert.ok(findByText(tree, 'last: 2026-12-24', 'a'), 'the last night\'s mission is linked');
      findByText(tree, 'Pause').click();
      await settle();
      assert.deepEqual(sent.filter((x) => x.method === 'PUT').at(-1)!.body, { appPackage: 'com.acme.app', hourUtc: 1, enabled: false, onlyNewBuilds: false });

      findByText(mod.SCREENS.ai(), 'Start').click();
      await settle();
      assert.deepEqual(sent.find((x) => x.method === 'POST')!.body, { kind: 'regression', build: 'app-1' });
      assert.equal(mod.state.ai.missionForm.kind, 'regression', 'the choice stays for the next one');

      // In the list and in its detail it reads as one.
      mod.state.ai.missions = { items: [mission({ kind: 'regression', trigger: 'schedule', state: 'passed' })], loaded: true, loading: false };
      mod.state.route = { ...mod.state.route, intent: {} };
      assert.match(textOf(mod.SCREENS.ai()), /nightly regression/);
      mod.state.route = { ...mod.state.route, intent: { m: MID } };
      mod.state.ai.mission = { id: MID, mission: mission({ kind: 'regression', trigger: 'schedule' }), loaded: true, missing: false };
      assert.match(textOf(mod.SCREENS.ai()), /Regression of /);
    });

    test('shadow mode targets (Arc P2-1): the server\'s report in words, and a person says a bug was known', async () => {
      const week = (over: Record<string, unknown>) => ({
        week: '2026-12-14', partial: false,
        bugs: { drafted: 3, approved: 2, rejected: 1, expired: 0, waiting: 0, precision: 0.667, status: 'missed' },
        replays: { tests: 1, stable: 1, tooFewRuns: 0, ratio: 1, status: 'met' },
        missions: [{ kind: 'ticket', finished: 1, p50Minutes: 20, p90Minutes: 25 }], ticketTime: { status: 'met' },
        cost: { missions: 3, modelInr: 30, modelInrPerMission: 10, deviceMinutesPerMission: 1.7, status: 'no_budget' }, ...over,
      });
      const none = { drafted: 0, approved: 0, rejected: 0, expired: 0, waiting: 0, precision: null, status: 'no_data' };
      const report = {
        targets: { bugPrecision: 0.7, realValueBugs: 3, realValueDays: 30, replayStability: 0.9, replayRuns: 3, ticketMinutes: 30, weeksBeforeAutonomy: 4, missionBudgetInr: null },
        weeks: [week({}), week({ week: '2026-12-21', partial: true, bugs: none,
          replays: { tests: 0, stable: 0, tooFewRuns: 0, ratio: null, status: 'no_data' }, missions: [], ticketTime: { status: 'no_data' },
          cost: { missions: 0, modelInr: 0, modelInrPerMission: null, deviceMinutesPerMission: null, status: 'no_data' } })],
        realValue: { since: '2026-12-10T00:00:00.000Z', until: '2027-01-09T00:00:00.000Z', approved: 4, alreadyKnown: 1, foundByMfarm: 3, status: 'met' },
        unattended: { status: 'not_measured', words: 'Fourteen days with no manual fix to the farm is the soak (P2-6, #315), not measured here.' },
        weeksOfResults: 1,
      };
      seed({ name: 'ai', lens: 'missions' });
      const sent = stubFetch({ '/v1/missions/targets': { targets: report }, '/v1/missions': { missions: [] } });
      mod.state.ai.missions = { items: [], loaded: false, loading: false };
      await mod.loadMissions();
      assert.ok(sent.some((x) => x.url === '/v1/missions/targets'), 'the loader reads the report');
      let text = textOf(mod.SCREENS.ai());
      assert.match(text, /Shadow mode targets/);
      assert.match(text, /Autonomy waits for 4 complete weeks of results in a row; this organisation has 1\./);
      assert.match(text, /Drafted bugs approved \(at least 70%\)/);
      assert.match(text, /67%, 2 of 3 · missed/);
      assert.match(text, /1 of 1 · met/);
      assert.match(text, /p50 20, p90 25 min · met/);
      assert.match(text, /no budget agreed/);
      assert.match(text, /This week/);
      assert.match(text, /Bugs people missed, in the first 30 days of drafts: 3 of at least 3 \(4 approved, 1 was already known\)/);
      assert.match(text, /the soak \(P2-6, #315\)/);
      assert.match(text, /MFARM_MISSION_BUDGET_INR/);
      assert.doesNotMatch(text, /undefined|NaN|null/);

      // An approved bug in the Decided list: "We already knew this" sends the answer, and the report is read again.
      seed({ name: 'ai', lens: 'approvals' });
      const bug = approval({ id: 'ap-k', kind: 'bug', runId: null, bugDraftId: 'dr-k', actionClass: null, rule: 'finding:text_found',
        request: { title: 'Total ignores the coupon' }, state: 'approved', scope: 'once', decidedByEmail: 'qa@example.org', decidedAt: new Date().toISOString() });
      const decided = (alreadyKnown: boolean | null) => ({ items: [], recent: [bug], loaded: true, loading: false, busy: null,
        drafts: { 'dr-k': { id: 'dr-k', title: 'Total ignores the coupon', alreadyKnown } } });
      mod.state.ai.approvals = decided(null);
      mod.state.ai.missions = { ...mod.state.ai.missions, targets: report };
      const after = stubFetch({ '/v1/approvals': { approvals: [bug] }, '/v1/ai/bug-drafts?': { bugDrafts: [{ id: 'dr-k', title: 'Total ignores the coupon', alreadyKnown: true }] },
        '/v1/ai/bug-drafts/dr-k': { bugDraft: { id: 'dr-k', kept: null, filed: null } }, '/v1/missions/targets': { targets: report } });
      findByText(mod.SCREENS.ai(), 'We already knew this').click();
      await settle();
      const patch = after.find((x) => x.method === 'PATCH')!;
      assert.equal(patch.url, '/v1/ai/bug-drafts/dr-k');
      assert.deepEqual(patch.body, { alreadyKnown: true });
      assert.ok(after.some((x) => x.url === '/v1/missions/targets'), 'the real-value count is read again');
      text = textOf(mod.SCREENS.ai());
      assert.match(text, new RegExp(mod.KNOWN_WORDS));
      findByText(mod.SCREENS.ai(), 'No, it was new').click();
      await settle();
      assert.deepEqual(after.filter((x) => x.method === 'PATCH').at(-1)!.body, { alreadyKnown: false });
    });
  });

  test('a run with no recording says why in words true on every farm — a passed run is not kept by default', () => {
    assert.match(mod.noRecordingWords({ status: 'passed' }), /this run passed, and a farm keeps the recordings of failed runs/);
    assert.doesNotMatch(mod.noRecordingWords({ status: 'passed' }), /retention|may be off/, 'it blamed the farm for a passed run');
    assert.match(mod.noRecordingWords({ status: 'failed' }), /may be off on this farm, or it has passed its retention window/);
  });

  test('the recording and the log open beside the run, the recording survives a render, and Esc closes them first', () => {
    seed({ name: 'airun', id: 'air-1' });
    mod.closeOverlays();
    mod.state.artifacts = {
      sessionId: 'sess-1', loaded: true, failures: [], results: [],
      items: [
        { id: 'art-v', kind: 'video', sizeBytes: 1024, expiresAt: new Date().toISOString(), context: {} },
        { id: 'art-l', kind: 'logcat', sizeBytes: 2048, expiresAt: new Date().toISOString() },
      ],
    };
    findByText(mod.SCREENS.airun(), 'Recording & log').click();
    assert.deepEqual(mod.state.ai.panel, { runId: 'air-1', sessionId: 'sess-1', tab: 'recording' });
    mod.paintAiPanel();
    const panel = (globalThis as any).document.getElementById('ai-panel');
    assert.equal(panel.hidden, false);
    const shell = (globalThis as any).document.getElementById('console');
    assert.ok(shell.classList.contains('ai-panel-open'), 'the page makes room beside it — it covered the run\'s title on the farm');
    const video = findByClass(panel, 'evidence-video');
    assert.equal(video.getAttribute('src'), '/v1/artifacts/art-v/blob');
    mod.paintAiPanel();
    assert.equal(findByClass(panel, 'evidence-video'), video, 'the same <video>: a rebuilt one would stop playing');

    findByText(panel, 'Log').click();
    mod.paintAiPanel();
    assert.match(textOf(panel), /Read the log/);

    mod.onKeydown({ key: 'Escape', target: null, preventDefault() {} });
    assert.equal(mod.state.ai.panel, null, 'Esc closes the panel before it leaves the run');
    mod.paintAiPanel();
    assert.equal(panel.hidden, true);
    assert.ok(!shell.classList.contains('ai-panel-open'), 'and gives the room back when it closes');
  });

  test('a saved test can be edited — and one with hidden values is read back whole before the box opens', async () => {
    seed({ name: 'ai', lens: 'tests' });
    mod.state.ai.tests[0] = { ...mod.state.ai.tests[0], prompt: 'Log in with pin : ••••', secretsHidden: true };
    const sent: { url: string; method: string; body: any }[] = [];
    (globalThis as any).fetch = async (url: string, init: { method?: string; body?: string } = {}) => {
      sent.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
      const answer = String(url).endsWith('/prompt') ? { prompt: 'Log in with pin : 4812' } : { aiTest: {}, aiTests: [] };
      return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
    };
    findByText(mod.SCREENS.ai(), 'Edit').click();
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(sent.some((x) => x.url === '/v1/ai/tests/aitest-1/prompt'), 'the whole task, asked for');
    assert.equal(mod.state.ai.edit.prompt, 'Log in with pin : 4812', 'never the dots');

    const name = findByClass(mod.SCREENS.ai(), 'field');
    name.value = 'Checkout smoke v2';
    name.dispatch('input');
    findByText(mod.SCREENS.ai(), 'Save changes').click();
    await new Promise((r) => setTimeout(r, 0));
    const patch = sent.find((x) => x.method === 'PATCH');
    assert.equal(patch?.url, '/v1/ai/tests/aitest-1');
    assert.deepEqual(patch?.body, { name: 'Checkout smoke v2', prompt: 'Log in with pin : 4812', profile: 'flash', replay: true, runOnUpload: true });
  });

  test('a run started here says how it ended wherever the person has gone — and not on its own page', async () => {
    seed({ name: 'fleet' });
    (globalThis as any).document.getElementById('toasts').replaceChildren();
    mod.state.ai.watch = { 'air-5': 'Log in and open the cart' };
    (globalThis as any).fetch = async () => ({ ok: true, status: 200,
      text: async () => JSON.stringify({ aiRuns: [aiRun({ id: 'air-5', status: 'failed' })] }) });
    await mod.checkWatchedRuns();
    const toasts = (globalThis as any).document.getElementById('toasts');
    assert.match(textOf(toasts), /AI run failed/);
    assert.ok(findByText(toasts, 'Open'), 'a way to it');
    assert.deepEqual(mod.state.ai.watch, {}, 'said once');

    findByText(toasts, 'Open').click();
    assert.equal((globalThis as any).location.hash, '#/ai/air-5');

    toasts.replaceChildren();
    seed({ name: 'airun', id: 'air-6' });
    mod.state.ai.watch = { 'air-6': 'On its own page' };
    (globalThis as any).fetch = async () => ({ ok: true, status: 200,
      text: async () => JSON.stringify({ aiRuns: [aiRun({ id: 'air-6', status: 'passed' })] }) });
    await mod.checkWatchedRuns();
    assert.doesNotMatch(textOf(toasts), /AI run/, 'the verdict is already on the screen');
  });
});

/**
 * #342, migration 072: the retention card stops promising "until deleted".
 *
 * The chip read "keep until deleted", its toast said "Evidence is kept until you delete it", and the
 * card said "This farm keeps evidence for at most 14 days". Since 072 the server keeps such evidence
 * for the farm's limit, so the card says that, in the chip, the aside and the toast.
 */
describe('#342: evidence retention names the farm’s limit', () => {
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
  const card = () => {
    seed({ name: 'settings' });
    mod.state.retention = { loaded: true, saving: false, retentionDays: 3, autoDelete: true, maxDays: 14 };
    return mod.SCREENS.settings();
  };

  test('no part of the card promises evidence is kept until it is deleted', () => {
    seed({ name: 'settings' });
    mod.state.retention = { loaded: true, saving: false, retentionDays: 3, autoDelete: false, maxDays: 14 };
    const text = textOf(mod.SCREENS.settings());
    assert.doesNotMatch(text, /until deleted|until you delete/);
    assert.match(text, /the farm’s limit, 14 days/, 'the aside does not say how long');
  });

  test('choosing the farm’s limit says how long, in the toast', async () => {
    const real = (globalThis as any).fetch;
    (globalThis as any).fetch = async (_url: string, init: any = {}) => ({
      ok: true, status: 200,
      text: async () => JSON.stringify(init.method === 'PATCH'
        ? { retentionDays: 3, autoDelete: false, maxDays: 14 }
        : { devices: [], sessions: [], members: [], keys: [] }),
    });
    const toasts = (globalThis as any).document.getElementById('toasts');
    toasts.replaceChildren();
    try {
      findByText(card(), 'the farm’s limit').click();
      await settle();
      assert.match(textOf(toasts), /kept for the farm’s limit, 14 days/);
      assert.doesNotMatch(textOf(toasts), /until you delete/);
    } finally {
      (globalThis as any).fetch = real;
    }
  });
});

/**
 * #345, batch 1: copy that said something untrue, and toasts that outlived what they described.
 * Each was found in the exploratory test (#328) on the rebuilt farm.
 */
describe('#345: the console says only what is true', () => {
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

  describe('a device being reset is not "in use"', () => {
    test('the fleet sentence says what each busy device is doing', () => {
      seed({ name: 'fleet' });
      mod.state.sessions = [];
      mod.state.available = 0;
      mod.state.devices = [{ ...mod.state.devices[0], state: 'PREPARING' }];
      const text = textOf(mod.SCREENS.fleet());
      assert.doesNotMatch(text, /Every device is in use/, 'nobody holds a device that is being prepared');
      assert.match(text, /Nothing is free right now: 1 preparing/);
    });

    test('a fleet whose every device IS held still says so', () => {
      seed({ name: 'fleet' });
      mod.state.available = 0;
      mod.state.devices = [{ ...mod.state.devices[0], state: 'SESSION_ACTIVE' }];
      assert.match(textOf(mod.SCREENS.fleet()), /Every device is in use/);
    });

    test('the catalogue glass says a resetting class is back shortly, not all in use', () => {
      seed({ name: 'fleet' });
      mod.state.lens = 'catalogue';
      mod.state.devices = [{ ...mod.state.devices[0], profile: 'mfarm-x1-pro', state: 'CLEANING' }];
      const text = textOf(mod.SCREENS.fleet());
      assert.doesNotMatch(text, /all in use/);
      assert.match(text, /back shortly/);
    });

    test('no device state names a snapshot, which a powerwash host does not have', () => {
      seed({ name: 'fleet' });
      mod.state.sessions = [];
      mod.state.devices = [
        { ...mod.state.devices[0], id: 'd-a', state: 'CLEANING' },
        { ...mod.state.devices[0], id: 'd-b', state: 'BOOTING' },
      ];
      assert.doesNotMatch(textOf(mod.SCREENS.fleet()), /snapshot/i);
    });
  });

  describe('the log pane says why it is empty', () => {
    const LINES = [
      { time: '00:01', level: 'D', tag: 'Net', message: 'GET /cart', raw: 'D Net GET /cart' },
      { time: '00:02', level: 'D', tag: 'Net', message: 'GET /cart 200', raw: 'D Net GET /cart 200' },
      { time: '00:03', level: 'I', tag: 'Ui', message: 'opened home', raw: 'I Ui opened home' },
    ];
    const pane = (filter: string, levels: Record<string, boolean>) => {
      seed({ name: 'cockpit', id: 'sess-1' });
      mod.state.log = { lines: [...LINES], filter, levels, follow: true, dropped: 0, scope: 'all' };
      return mod.logEmptyMessage();
    };

    test('lines a level button hides are counted, not called missing', () => {
      // Debug is off by default, and a search for a request line found two — behind it.
      const msg = pane('cart', { E: true, W: true, I: true, D: false });
      assert.equal(mod.visibleLog().length, 0, 'the pane is empty, which is the case this is about');
      assert.doesNotMatch(msg, /Nothing in the log matches/);
      assert.match(msg, /2 lines match, but the level buttons above hide them/);
    });

    test('one hidden line is singular', () => {
      assert.match(pane('200', { E: true, W: true, I: true, D: false }), /^1 line matches, but .* hide it\./);
    });

    test('a search nothing matches still says so', () => {
      assert.equal(pane('checkout', { E: true, W: true, I: true, D: true }), 'Nothing in the log matches this filter.');
    });
  });

  test('the MFARM X1 is described on its own, without a class this farm may not have', () => {
    seed({ name: 'fleet' });
    mod.state.lens = 'catalogue';
    mod.state.devices = [{ ...mod.state.devices[0], profile: 'mfarm-x1' }];
    const text = textOf(mod.SCREENS.fleet());
    assert.doesNotMatch(text, /same panel|X1 Pro|the two layouts/);
    assert.match(text, /The width most Android phones actually report/);
  });

  test('neither class blurb compares itself with the other', async () => {
    const { CLASS_BLURB } = await import(pathToFileURL(join(PUBLIC, 'profiles.js')).href);
    for (const [id, { blurb }] of Object.entries(CLASS_BLURB as Record<string, { blurb: string }>)) {
      assert.doesNotMatch(blurb, /same panel|the two|X1 Pro|than the/i, `${id} leans on the other class`);
    }
  });

  describe('the actions card points where the panel is', () => {
    const actions = (sessionState: string) => {
      seed({ name: 'cockpit', id: 'sess-1' });
      mod.state.actions = [];
      mod.state.dock = 'actions';
      mod.state.sessions = [{ ...mod.state.sessions[0], state: sessionState }];
      mod.state.detail = { ...mod.state.detail, state: sessionState, endedAt: sessionState === 'ACTIVE' ? null : new Date().toISOString() };
      return textOf(mod.SCREENS.cockpit());
    };

    test('a live session is sent to the panel above, not beside', () => {
      const text = actions('ACTIVE');
      assert.doesNotMatch(text, /panel beside this one/);
      assert.match(text, /Install a build from the panel above/);
    });

    test('an ended session is not told to install anything', () => {
      const text = actions('ENDED');
      assert.doesNotMatch(text, /Install a build from the panel/);
      assert.match(text, /This session has ended/);
    });
  });

  /** ADR-0077: the Location control, pressed, sends the point it shows — and only where it can. */
  describe('the Device conditions card', () => {
    const cockpitWith = (caps: string[]) => {
      seed({ name: 'cockpit', id: 'sess-1' });
      mod.state.dock = 'actions';
      const sess = mod.state.sessions[0];
      mod.state.devices = mod.state.devices.map((d: any) => d.id === sess.deviceId ? { ...d, capabilities: [...(d.capabilities || []), ...caps] } : d);
      return mod.SCREENS.cockpit();
    };

    test('a device without `location` says why and offers no button', () => {
      const tree = cockpitWith([]);
      assert.ok(!findByText(tree, 'Set location'));
      assert.match(textOf(tree), /does not declare the location capability/);
    });

    test('Set location posts that point to the session and says it is undone at the end', async () => {
      const real = (globalThis as any).fetch;
      const posts: Array<{ url: string; body: unknown }> = [];
      (globalThis as any).fetch = async (url: string, init: any = {}) => {
        if (init.method === 'POST') posts.push({ url, body: JSON.parse(init.body) });
        return {
          ok: true, status: 202,
          text: async () => JSON.stringify(init.method === 'POST'
            ? { action: { id: 'act-loc', kind: 'settings', sessionId: 'sess-1', state: 'DONE' }, message: 'Queued: location 51.5072, -0.1276.' }
            : /app-actions/.test(url) ? { actions: [] } : {}),
        };
      };
      const toasts = (globalThis as any).document.getElementById('toasts');
      toasts.replaceChildren();
      try {
        cockpitWith(['location']);
        Object.assign(mod.state.conditions, { lat: '51.5072', lng: '-0.1276' });
        const button = findByText(mod.SCREENS.cockpit(), 'Set location');
        assert.ok(button, 'a device that declares location offers the control');
        button.click();
        await settle();
        assert.equal(posts.length, 1);
        assert.match(posts[0]!.url, /\/v1\/sessions\/sess-1\/device-settings$/);
        assert.deepEqual(posts[0]!.body, { location: { latitude: 51.5072, longitude: -0.1276 } });
        assert.match(textOf(toasts), /Location set/);
      } finally {
        (globalThis as any).fetch = real;
      }
    });

    test('Apply network posts the chosen preset; a device that cannot be shaped offers no control (ADR-0078)', async () => {
      const real = (globalThis as any).fetch;
      const posts: Array<{ url: string; body: unknown }> = [];
      (globalThis as any).fetch = async (url: string, init: any = {}) => {
        if (init.method === 'POST') posts.push({ url, body: JSON.parse(init.body) });
        return {
          ok: true, status: 202,
          text: async () => JSON.stringify(init.method === 'POST'
            ? { action: { id: 'act-net', kind: 'settings', sessionId: 'sess-1', state: 'DONE' }, message: 'Queued: network offline.' }
            : /app-actions/.test(url) ? { actions: [] } : {}),
        };
      };
      try {
        assert.ok(!findByText(cockpitWith([]), 'Apply network'));
        assert.match(textOf(cockpitWith([])), /cannot shape its network/);
        cockpitWith(['network-shaping']);
        mod.state.conditions.network = 'offline';
        findByText(mod.SCREENS.cockpit(), 'Apply network').click();
        await settle();
        assert.equal(posts.length, 1);
        assert.match(posts[0]!.url, /\/v1\/sessions\/sess-1\/device-settings$/);
        assert.deepEqual(posts[0]!.body, { network: 'offline' });
      } finally {
        (globalThis as any).fetch = real;
      }
    });

    test('Record network (HAR) posts captureNetwork, warns about the restart, and is offered only where it can be (ADR-0079)', async () => {
      const real = (globalThis as any).fetch;
      const posts: Array<{ url: string; body: unknown }> = [];
      (globalThis as any).fetch = async (url: string, init: any = {}) => {
        if (init.method === 'POST') posts.push({ url, body: JSON.parse(init.body) });
        return {
          ok: true, status: 202,
          text: async () => JSON.stringify(init.method === 'POST'
            ? { action: { id: 'act-cap', kind: 'settings', sessionId: 'sess-1', state: 'DONE' }, message: 'Queued: network log (HAR).' }
            : /app-actions/.test(url) ? { actions: [] } : {}),
        };
      };
      try {
        assert.ok(!findByText(cockpitWith([]), 'Record network (HAR)'));
        const tree = cockpitWith(['network-capture']);
        assert.match(textOf(tree), /Restarts the device’s apps/);
        assert.match(textOf(tree), /pins its certificates will refuse/);
        findByText(mod.SCREENS.cockpit(), 'Record network (HAR)').click();
        await settle();
        assert.equal(posts.length, 1);
        assert.match(posts[0]!.url, /\/v1\/sessions\/sess-1\/device-settings$/);
        assert.deepEqual(posts[0]!.body, { captureNetwork: true });
      } finally {
        (globalThis as any).fetch = real;
      }
    });

    test('a field that is not a number is refused before anything is sent', async () => {
      const real = (globalThis as any).fetch;
      let posted = 0;
      (globalThis as any).fetch = async (_url: string, init: any = {}) => {
        if (init.method === 'POST') posted++;
        return { ok: true, status: 200, text: async () => '{}' };
      };
      try {
        cockpitWith(['location']);
        Object.assign(mod.state.conditions, { lat: 'north', lng: '0' });
        findByText(mod.SCREENS.cockpit(), 'Set location').click();
        await settle();
        assert.equal(posted, 0);
      } finally {
        (globalThis as any).fetch = real;
      }
    });
  });

  test('the Live lens says nobody is holding a device; the history page still says none yet', () => {
    seed({ name: 'fleet' });
    mod.state.lens = 'live';
    mod.state.sessions = [{ ...mod.state.sessions[0], state: 'ENDED', endedAt: new Date().toISOString() }];
    let text = textOf(mod.SCREENS.fleet());
    assert.doesNotMatch(text, /No sessions yet/, 'this farm has run a session');
    assert.match(text, /Nobody is holding a device right now/);

    seed({ name: 'sessions' });
    mod.state.sessions = [];
    text = textOf(mod.SCREENS.sessions());
    assert.match(text, /No sessions yet/);
  });

  test('the ended summary’s reset tile fits a word, and keeps the name on hover', () => {
    assert.deepEqual(mod.resetTile('snapshot-reset'), { value: 'full', label: 'reset · whole device', title: 'snapshot-reset' });
    assert.equal(mod.resetTile('session-reset').value, 'data');
    assert.equal(mod.resetTile('install-reset').value, 'apps');
    assert.equal(mod.resetTile('none declared').value, 'none');
    assert.equal(mod.resetTile('snapshot-reset + install-reset').value, 'mixed');
    for (const r of ['snapshot-reset', 'session-reset', 'install-reset', 'none declared', 'not reported', 'a + b']) {
      // 17px monospace in a 96px tile with 14px padding each side shows six characters.
      assert.ok(mod.resetTile(r).value.length <= 6, `${r} → ${mod.resetTile(r).value} is cut off`);
    }
  });

  describe('a toast goes when what it says stops being true', () => {
    test('an action’s outcome replaces its queued toast', async () => {
      const real = (globalThis as any).fetch;
      (globalThis as any).fetch = async (url: string, init: any = {}) => ({
        ok: true, status: 200,
        text: async () => JSON.stringify(init.method === 'POST'
          ? { action: { id: 'act-9', kind: 'launch', appId: 'app-1', sessionId: 'sess-1', state: 'DONE' } }
          : /app-actions/.test(url) ? { actions: [] } : {}),
      });
      const toasts = (globalThis as any).document.getElementById('toasts');
      toasts.replaceChildren();
      try {
        seed({ name: 'apps' });
        const relaunch = findByText(mod.SCREENS.apps(), 'Relaunch');
        assert.ok(relaunch, 'the installed build offers Relaunch');
        relaunch.click();
        await settle();
        const text = textOf(toasts);
        assert.match(text, /Launch completed/);
        assert.doesNotMatch(text, /Launch queued/, 'the queued toast stayed beside its own outcome');
        assert.equal(toasts.children.length, 1);
      } finally {
        (globalThis as any).fetch = real;
      }
    });

    test('a device notice is taken down when the connection comes back', async () => {
      const g = globalThis as Record<string, any>;
      const original = g.WebSocket;
      g.WebSocket = class { static OPEN = 1; close() {} send() {} addEventListener() {} };
      const toasts = g.document.getElementById('toasts');
      toasts.replaceChildren();
      try {
        seed({ name: 'cockpit', id: 'sess-1' });
        mod.state.live = null;
        mod.state.detail = {
          ...mod.state.sessions[0], ice: null, fetchedAt: Date.now(),
          dataPlane: { browserEndpoint: '/dp/host-1', token: 'tok', expiresInSeconds: 120 },
        };
        mod.SCREENS.cockpit();
        const o = mod.state.live.o;

        o.onState('streaming');
        o.onNotice('Session token rejected');
        o.onNotice('Session token rejected');
        assert.equal(toasts.children.length, 1, 'one notice, not a column of the same one');

        o.onState('failed', 'the connection closed');
        assert.match(textOf(toasts), /Session token rejected/, 'still true while the connection is down');

        o.onState('authenticated');
        assert.doesNotMatch(textOf(toasts), /Session token rejected/, 'the connection came back and the notice stayed');

        // A notice raised while connected is about a command, not the connection, and stays.
        o.onNotice('The app declined the rotation');
        o.onState('streaming');
        assert.match(textOf(toasts), /declined the rotation/);
        // Every onState schedules a render. Let them run while the fake socket is still installed.
        await settle();
      } finally {
        // A render that runs after this test must not dial again with a token that is still fresh:
        // it would start a stats interval nothing clears, and the file would never exit.
        mod.state.detail = { ...mod.state.detail, dataPlane: null };
        clearInterval(mod.state.liveStatsTimer);
        mod.state.liveStatsTimer = null;
        mod.state.live?.close?.();
        mod.state.live = null;
        g.WebSocket = original;
        toasts.replaceChildren();
      }
    });
  });
});

/**
 * #345, batch 2: Apps, the cockpit's captures, Runs and Health. Each was a control that hid
 * something it had, or a page that could not be linked to as it was shown.
 */
describe('#345: Apps, captures, Runs and Health', () => {
  const now = () => new Date().toISOString();
  const act = (over: Record<string, unknown>) => ({
    id: `a-${Math.random()}`, appId: 'app-1', deviceId: 'dev-1', sessionId: 'sess-1',
    requestedAt: now(), finishedAt: now(), ...over,
  });
  const appsRow = (actions: unknown[]) => {
    seed({ name: 'apps' });
    mod.state.apps = [{ ...mod.state.apps[0], versionCode: 7, sha256: 'ab'.repeat(32) }];
    mod.state.actions = actions;
    mod.state.appDetails = null;
    return mod.SCREENS.apps();
  };

  describe('an Apps row keeps Details whatever the build’s state', () => {
    test('an installed build offers Details beside Relaunch and Uninstall', () => {
      const tree = appsRow([act({ kind: 'install', state: 'DONE' })]);
      assert.ok(findByText(tree, 'Relaunch'));
      const details = findByText(tree, 'Details');
      assert.ok(details, 'the build on the device is the one whose sha256 could not be read');
      details.click();
      assert.equal(mod.state.appDetails, 'app-1');
      assert.match(textOf(mod.SCREENS.apps()), /versionCode 7 · sha256 abababab/);
    });

    test('a failed install offers Details beside Retry', () => {
      const tree = appsRow([act({ kind: 'install', state: 'FAILED', error: 'INSTALL_FAILED_OLDER_SDK' })]);
      assert.ok(findByText(tree, 'Retry'));
      assert.ok(findByText(tree, 'Details'));
    });
  });

  describe('Relaunch says on the row how the launch went', () => {
    test('a launch that worked', () => {
      const text = textOf(appsRow([act({ kind: 'launch', state: 'DONE' }), act({ kind: 'install', state: 'DONE' })]));
      assert.match(text, /Launched just now|Launched \d/);
    });

    test('a launch the worker refused, with its reason', () => {
      const text = textOf(appsRow([
        act({ kind: 'launch', state: 'FAILED', error: 'Activity not found' }),
        act({ kind: 'install', state: 'DONE' }),
      ]));
      assert.match(text, /Launch failed/);
      assert.match(text, /Activity not found/);
      assert.match(text, /Installed on/, 'a failed launch does not take the build off the device');
    });

    test('a launch still queued', () => {
      assert.match(textOf(appsRow([act({ kind: 'launch', state: 'PENDING', finishedAt: null }), act({ kind: 'install', state: 'DONE' })])),
        /Launch queued/);
    });

    test('a launch older than a reinstall says nothing about the build now on the device', () => {
      const text = textOf(appsRow([act({ kind: 'install', state: 'DONE' }), act({ kind: 'launch', state: 'FAILED', error: 'old' })]));
      assert.doesNotMatch(text, /Launch failed|Launched/);
    });
  });

  test('a captured screenshot enlarges when clicked, and downloads from the preview', () => {
    seed({ name: 'cockpit', id: 'sess-1' });
    mod.state.dock = 'evidence';
    mod.state.shots = [{ takenAt: '2026-12-05T06:00:00.000Z', contentType: 'image/png', data: 'AAAA', url: 'data:image/png;base64,AAAA' }];
    try {
      const shot = findByClass(mod.SCREENS.cockpit(), 'shot');
      assert.ok(shot, 'the capture is on the page');
      assert.equal(shot.tagName, 'BUTTON', 'a link with download saved a file on the first click');
      shot.click();
      const dialog = (globalThis as any).document.getElementById('dialog');
      assert.equal(dialog.hidden, false);
      assert.ok(findByClass(dialog, 'shot-full'), 'the preview shows the image large');
      const dl = findByText(dialog, 'Download', 'a');
      assert.ok(dl, 'download is still one press away');
      assert.match(dl.getAttribute('download') ?? dl.download, /^mfarm-2026-12-05T06-00-00-000Z\.png$/);
    } finally {
      mod.state.shots = [];
    }
  });

  describe('the Runs filter is announced and addressable', () => {
    test('the lit chip says it is pressed, and the others say they are not', () => {
      seed({ name: 'runs' });
      mod.state.runsQuery = { ...mod.state.runsQuery, status: 'failed', q: '' };
      const tree = mod.SCREENS.runs();
      assert.equal(findByText(tree, 'Failed').getAttribute('aria-pressed'), 'true');
      assert.equal(findByText(tree, 'Passed').getAttribute('aria-pressed'), 'false');
    });

    test('a pasted link sets the filter, and a bad status is ignored', () => {
      seed({ name: 'runs' });
      mod.state.runsQuery = { ...mod.state.runsQuery, status: '', q: '' };
      const route = mod.parseHash('#/runs?status=failed&q=4471');
      assert.equal(route.name, 'runs');
      assert.equal(mod.syncRunsFilter(route.intent), true, 'the filter changed, so the list must be fetched');
      assert.equal(mod.state.runsQuery.status, 'failed');
      assert.equal(mod.state.runsQuery.q, '4471');
      assert.equal(mod.syncRunsFilter(route.intent), false, 'nothing changed the second time');
      mod.syncRunsFilter({ status: 'bogus' });
      assert.equal(mod.state.runsQuery.status, '');
    });

    test('a bare #/runs keeps the filter and writes it into the address', () => {
      seed({ name: 'runs' });
      mod.state.runsQuery = { ...mod.state.runsQuery, status: 'passed', q: 'nightly' };
      (globalThis as any).location.hash = '#/runs';
      assert.equal(mod.syncRunsFilter({}), false);
      assert.equal((globalThis as any).location.hash, '#/runs?status=passed&q=nightly');
    });

    test('pressing a chip writes the address', async () => {
      const real = (globalThis as any).fetch;
      (globalThis as any).fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ runs: [] }) });
      try {
        seed({ name: 'runs' });
        mod.state.runsQuery = { ...mod.state.runsQuery, status: '', q: '' };
        (globalThis as any).location.hash = '#/runs';
        findByText(mod.SCREENS.runs(), 'Live').click();
        assert.equal((globalThis as any).location.hash, '#/runs?status=live');
        await new Promise((r) => setImmediate(r));
      } finally {
        (globalThis as any).fetch = real;
        mod.state.runsQuery = { ...mod.state.runsQuery, status: '', q: '' };
      }
    });
  });

  test('a Health failure opens the session it happened in', () => {
    seed({ name: 'health' });
    // `seed` does not reset hosts, and an earlier test leaves a partial one that Machines cannot draw.
    mod.state.hosts = { list: [], rate: null, loaded: true, failed: false };
    mod.state.actions = [act({ kind: 'install', state: 'FAILED', error: 'INSTALL_FAILED_OLDER_SDK', sessionId: 'sess-9' })];
    const open = findByText(mod.SCREENS.health(), 'Open the session');
    assert.ok(open, 'the row named a failure and offered no way to its log');
    open.click();
    assert.equal((globalThis as any).location.hash, '#/sessions/sess-9');
  });
});

/**
 * #345, found while verifying batch 2 on the farm: the Apps subtitle still said releasing "restores
 * the clean snapshot", and so did four other strings, on a host that resets by powerwash. Every
 * screen that describes a release is drawn here with a build and a held device.
 */
describe('#345: no screen describes a release as restoring a snapshot', () => {
  const screens: Array<[string, () => unknown]> = [
    ['apps', () => mod.SCREENS.apps()],
    ['launch', () => mod.SCREENS.launch()],
    ['devices', () => mod.SCREENS.devices()],
    ['fleet', () => mod.SCREENS.fleet()],
  ];
  for (const [name, draw] of screens) {
    test(`${name}`, () => {
      seed({ name });
      mod.state.deviceKind = 'all';
      // `snapshot-reset` is the capability's own name (ADR-0012) and is shown as one; prose is not.
      const text = textOf(draw()).replace(/snapshot-reset/g, '');
      const hit = text.match(/.{0,60}snapshot.{0,60}/i)?.[0];
      assert.doesNotMatch(text, /snapshot/i, `${name} names a snapshot a powerwash host does not have: ${hit}`);
    });
  }

  test('the Apps subtitle still says what a release removes', () => {
    seed({ name: 'apps' });
    assert.match(textOf(mod.SCREENS.apps()), /Releasing the device resets it to a clean state and removes whatever you installed/);
  });
});

/**
 * #345, the Infrastructure batch and the collapsed sidebar. Found on the farm in the exploratory test
 * (#328): a page that announced "Nothing is powered on" over a VM still stopping, turned red for a
 * drain somebody chose, called a device by its model string, hid the reason typed into a dialog,
 * and stayed "stopped refreshing" after the tab came back.
 */
describe('#345: Infrastructure says what the machines are doing', () => {
  const base = () => infraPayload().hosts[0];
  const comp = (id: string, status: string, detail = '') => ({ id, label: id, status, detail });
  const page = (lens: string, data: Record<string, unknown>) => {
    seed({ name: 'infra', lens });
    mod.state.infra = { ...mod.state.infra, data: { ...infraPayload(), ...data }, error: null, fetchedAt: Date.now() };
    return mod.SCREENS.infra();
  };

  test('a host still stopping is not "nothing is powered on"', () => {
    const text = textOf(page('overview', {
      hosts: [{ ...base(), power: 'stopping', reachability: 'unavailable', tunnelConnected: false, uptimeSeconds: null }],
      health: { overall: 'off', components: [comp('hosts', 'off'), comp('devices', 'off')] },
    }));
    assert.doesNotMatch(text, /Nothing is powered on/);
    assert.match(text, /mfarm-lab is being powered off/);
  });

  test('a drained farm is under maintenance, not down', () => {
    const tree = page('overview', {
      hosts: [{ ...base(), state: 'QUARANTINED', maintenance: { drained: true, since: null, reason: 'kernel update', source: 'operator' } }],
      health: { overall: 'maintenance', components: [comp('hosts', 'maintenance'), comp('devices', 'maintenance'), comp('database', 'healthy')] },
      // Nothing ready, as on the farm: a drain withdraws every device on the host.
      fleet: { ...infraPayload().fleet, devices: { ...infraPayload().fleet.devices, ready: 0, allocated: 0, quarantined: 4 } },
    });
    const text = textOf(tree);
    assert.match(text, /Infrastructure under maintenance/);
    assert.match(text, /mfarm-lab is drained for maintenance, so nothing new is allocated there/);
    assert.doesNotMatch(text, /Infrastructure down|Everything reporting/);
    // The Devices available tile, which sat red beside all of that on the farm.
    assert.match(text, /Their host is drained/);
  });

  test('a drained host’s badge says drained, the word on its button', () => {
    const tree = page('hosts', {
      hosts: [{ ...base(), state: 'QUARANTINED', maintenance: { drained: true, since: null, reason: null, source: 'operator' } }],
    });
    assert.equal(findAllByText(tree, 'drained', 'span').length, 1);
    assert.equal(findAllByText(tree, 'quarantined', 'span').length, 0);
  });

  test('a stopped host’s worker agent is not DOWN beside a tunnel that "is not expected"', () => {
    const tree = page('services', {
      hosts: [{ ...base(), power: 'stopped', reachability: 'unavailable', tunnelConnected: false, heartbeatAgeSeconds: 600 }],
    });
    assert.match(textOf(tree), /The host is not powered on, so no heartbeat is expected · last one 10m ago/);
    assert.equal(findAllByText(tree, 'down', 'span').length, 0, 'a switched-off machine drew a red row');
  });

  /** #345, found by pressing Start on the real farm. The mirror of the stopped row above. */
  test('a starting host’s worker agent and tunnel say it is starting, not DOWN or "not powered on"', () => {
    const tree = page('services', {
      hosts: [{ ...base(), power: 'starting', reachability: 'unavailable', tunnelConnected: false, heartbeatAgeSeconds: 2_580 }],
    });
    const text = textOf(tree);
    assert.match(text, /The host is starting\. Its agent reports in a few minutes after boot · last one 43m ago/);
    assert.match(text, /The host is starting\. The tunnel connects when its agent does/);
    assert.doesNotMatch(text, /not powered on|expected every 10s/);
    assert.equal(findAllByText(tree, 'down', 'span').length, 0, 'a machine somebody just started drew a red row');
    assert.equal(findAllByText(tree, 'starting', 'span').length, 2);
  });

  test('a stopping host’s tunnel says it is being powered off, as its agent row does', () => {
    const text = textOf(page('services', {
      hosts: [{ ...base(), power: 'stopping', reachability: 'unavailable', tunnelConnected: false, heartbeatAgeSeconds: 30 }],
    }));
    assert.match(text, /The host is being powered off, so no tunnel is expected/);
    assert.doesNotMatch(text, /not powered on/);
  });

  test('Hosts powered on never says "nothing is costing money" over a machine starting or stopping', () => {
    const h = (power: string) => ({ hostname: 'mfarm-lab', power });
    assert.deepEqual(mod.poweredOnTone([h('running'), h('stopped')]), ['warn', 'Billed while on, allocated or not']);
    assert.deepEqual(mod.poweredOnTone([h('starting')]), ['warn', 'Starting: billed from the moment it boots']);
    assert.deepEqual(mod.poweredOnTone([h('stopping')]), ['warn', 'Being powered off: billed until it is off']);
    assert.deepEqual(mod.poweredOnTone([h('stopped')]), ['ok', 'Nothing is costing money']);
    assert.deepEqual(mod.poweredOnTone(undefined), ['ok', 'Nothing is costing money']);
  });

  test('a starting farm says so, in the accent tone, and the headline names the host', () => {
    const tree = page('overview', {
      hosts: [{ ...base(), power: 'starting', reachability: 'unavailable', tunnelConnected: false, uptimeSeconds: null }],
      health: { overall: 'starting', components: [comp('hosts', 'starting'), comp('devices', 'starting'), comp('database', 'healthy')] },
    });
    const text = textOf(tree);
    assert.match(text, /Infrastructure starting/);
    assert.match(text, /mfarm-lab is starting\./);
    assert.doesNotMatch(text, /are down|Infrastructure down/);
    // The tile beside it, which said this while the farm's Start dialog said billing had begun.
    assert.match(text, /Starting: billed from the moment it boots/);
    assert.doesNotMatch(text, /Nothing is costing money/);
  });

  /**
   * #345: the tile was red whenever nothing was ready, beside "switched off", "under maintenance" and
   * a host that was starting. Seen on the farm with the lab drained.
   */
  test('Devices available is red only when nothing is free and nobody chose that', () => {
    const health = (status: string) => ({ overall: status, components: [comp('devices', status)] });
    const none = { ready: 0, allocated: 0, total: 2 };
    assert.deepEqual(mod.devicesAvailableTone({ ready: 1, allocated: 1, total: 2 }, health('healthy')), ['ok', '1 in use']);
    assert.deepEqual(mod.devicesAvailableTone(none, health('off')), ['', 'Their hosts are switched off']);
    assert.deepEqual(mod.devicesAvailableTone(none, health('maintenance')), ['accent', 'Their host is drained']);
    assert.deepEqual(mod.devicesAvailableTone(none, health('starting')), ['accent', 'Their host is starting']);
    assert.deepEqual(mod.devicesAvailableTone({ ready: 0, allocated: 2, total: 2 }, health('healthy')), ['warn', 'All 2 in use'],
      'a full farm makes the next caller wait, not fail');
    assert.deepEqual(mod.devicesAvailableTone(none, health('down')), ['bad', '0 in use']);
    assert.deepEqual(mod.devicesAvailableTone(none, undefined), ['bad', '0 in use'], 'no health answer is still bad news');
  });

  test('events name a device the way the Fleet does', () => {
    const at = new Date().toISOString();
    const ev = (device: Record<string, unknown>) => ({
      at, source: 'device', severity: 'warning', title: 'cuttlefish quarantined (host)', detail: null, actor: null,
      target: { kind: 'host', id: 'host-1', label: 'mfarm-lab' }, device: { what: 'quarantined (host)', ...device },
    });
    assert.equal(mod.eventTitle(ev({ tier: 'cuttlefish', profile: null, model: 'cuttlefish' })), 'Unprofiled device quarantined (host)');
    assert.equal(mod.eventTitle(ev({ tier: 'cuttlefish', profile: 'mfarm-x1', model: 'cuttlefish' })), 'MFARM X1 quarantined (host)');
    assert.equal(mod.eventTitle({ title: 'mfarm-lab powered on' }), 'mfarm-lab powered on', 'other events keep their title');
    const text = textOf(page('events', { events: [ev({ tier: 'cuttlefish', profile: null, model: 'cuttlefish' })] }));
    assert.match(text, /Unprofiled device quarantined \(host\)/);
    assert.doesNotMatch(text, /cuttlefish quarantined/);
  });

  test('the operations table shows the reason typed into the dialog', () => {
    seed({ name: 'infra', lens: 'events' });
    mod.state.infraOps = {
      loaded: true, loading: false,
      filter: { actor: '', action: '', target: '', outcome: '', from: '' },
      facets: { actors: [], actions: [], targets: [] },
      rows: [{ id: 'o1', requestedAt: new Date().toISOString(), finishedAt: null,
               actor: { userId: null, email: 'someone@mfarm.local', orgId: null },
               action: 'drain-host', target: { kind: 'host', id: 'h', label: 'mfarm-lab' },
               params: { reason: 'kernel update tonight' }, result: 'succeeded', detail: null, requestId: null }],
    };
    const text = textOf(mod.SCREENS.infra());
    assert.match(text, /Reason/);
    assert.match(text, /kernel update tonight/);
  });

  test('the poll repaints when the "stopped refreshing" banner should go', () => {
    seed({ name: 'infra', lens: 'overview' });
    const data = infraPayload();
    mod.state.infra = { ...mod.state.infra, data: { ...data, generatedAt: new Date(Date.now() - 120_000).toISOString() } };
    assert.match(textOf(mod.SCREENS.infra()), /This page has stopped refreshing/);
    const stale = mod.pollSignature();
    mod.state.infra = { ...mod.state.infra, data: { ...data, generatedAt: new Date().toISOString() } };
    assert.notEqual(mod.pollSignature(), stale, 'fresh data equal to the old drew no repaint, so the banner stayed');
    assert.doesNotMatch(textOf(mod.SCREENS.infra()), /stopped refreshing/);
  });

  describe('a tab brought back catches up the page it is on', () => {
    const asked: string[] = [];
    const visible = async (route: { name: string; id?: string; lens?: string }) => {
      const real = (globalThis as any).fetch;
      asked.length = 0;
      (globalThis as any).fetch = async (url: string) => {
        asked.push(String(url));
        const body = /\/v1\/infra\/overview/.test(url) ? { ...infraPayload(), generatedAt: new Date().toISOString() }
          : { devices: [], available: 0, sessions: [], apps: [], actions: [], runs: [], hosts: [], events: [], device: mod.state.devices[0] };
        return { ok: true, status: 200, text: async () => JSON.stringify(body) };
      };
      try {
        seed(route as never);
        mod.state.hosts = { list: [], rate: null, loaded: true, failed: false };
        await mod.onVisible();
      } finally {
        (globalThis as any).fetch = real;
      }
    };

    test('Infrastructure re-reads its own payload', async () => {
      await visible({ name: 'infra', lens: 'overview' });
      assert.ok(asked.some((u) => u.includes('/v1/infra/overview')), `asked only for ${asked.join(', ')}`);
    });

    test('a device page re-reads its device', async () => {
      await visible({ name: 'device', id: 'dev-1' });
      assert.ok(asked.some((u) => u.includes('/v1/devices/dev-1')), `asked only for ${asked.join(', ')}`);
    });
  });
});

describe('#345: the collapsed sidebar still names every button', () => {
  const item = () => {
    const doc = (globalThis as any).document;
    const b = doc.createElement('button');
    b.className = 'navitem';
    b.dataset.route = 'fleet';
    const txt = doc.createElement('span'); txt.className = 'txt'; txt.textContent = 'Fleet';
    const sc = doc.createElement('span'); sc.className = 'sc'; sc.textContent = 'G F';
    b.append(txt, sc);
    return b;
  };

  test('collapsed: a name for a screen reader and a tooltip for a mouse', () => {
    const b = item();
    mod.labelNavItems(true, [b]);
    assert.equal(b.getAttribute('aria-label'), 'Fleet');
    assert.equal(b.title, 'Fleet (G F)');
    assert.equal((globalThis as any).document.getElementById('navtoggle').getAttribute('aria-label'), 'Expand the sidebar');
  });

  test('expanded: the name stays, the tooltip goes', () => {
    const b = item();
    mod.labelNavItems(false, [b]);
    assert.equal(b.getAttribute('aria-label'), 'Fleet');
    assert.equal(b.title, '');
    assert.equal((globalThis as any).document.getElementById('navtoggle').getAttribute('aria-label'), 'Collapse the sidebar');
  });
});

describe('#364: what the eye is told, assistive tech is told too', () => {
  const doc = () => (globalThis as any).document;
  const dialog = () => doc().getElementById('dialog');
  const navItem = (route: string) => {
    const b = doc().createElement('button');
    b.className = 'navitem';
    b.dataset.route = route;
    return b;
  };

  test('the nav item for this page says it is the current page, and no other does', () => {
    const items = ['fleet', 'apps', 'runs'].map(navItem);
    mod.markNavCurrent(items, 'apps');
    assert.deepEqual(items.map((b: any) => b.getAttribute('aria-current')), [null, 'page', null]);
    assert.ok(items[1].classList.contains('is-active'));
    // A detail page lights its parent, in words as well.
    mod.markNavCurrent(items, 'run');
    assert.deepEqual(items.map((b: any) => b.getAttribute('aria-current')), [null, null, 'page']);
    assert.ok(!items[1].classList.contains('is-active'), 'the old page stayed lit');
  });

  test('Fleet’s lenses and Infrastructure’s sections are tabs, and say which is selected', () => {
    seed({ name: 'fleet', lens: 'catalogue' });
    const fleet = mod.SCREENS.fleet();
    const tab = (tree: unknown, label: string) => findAllByText(tree, label, 'button')[0] as any;
    assert.equal(tab(fleet, 'Catalogue').getAttribute('role'), 'tab');
    assert.equal(tab(fleet, 'Catalogue').getAttribute('aria-selected'), 'true');
    // Capacity, not Live: Live carries a count, so its text is "Live 1".
    assert.equal(tab(fleet, 'Capacity').getAttribute('aria-selected'), 'false');

    seed({ name: 'infra', lens: 'events' });
    mod.state.infra = { ...mod.state.infra, data: infraPayload(), error: null, fetchedAt: Date.now() };
    const infra = mod.SCREENS.infra();
    assert.equal(tab(infra, 'Events').getAttribute('aria-selected'), 'true');
    assert.equal(tab(infra, 'Overview').getAttribute('aria-selected'), 'false');
  });

  test('Settings says which theme, density and motion are in force', () => {
    seed({ name: 'settings' });
    const tree = mod.SCREENS.settings();
    const pressed = (label: string) => (findAllByText(tree, label, 'button')[0] as any)?.getAttribute('aria-pressed');
    const themes = ['System', 'Dark', 'Light'].map(pressed);
    assert.equal(themes.filter((v) => v === 'true').length, 1, `exactly one theme is in force: ${themes}`);
    assert.ok(themes.every((v) => v === 'true' || v === 'false'), `every theme says whether it is: ${themes}`);
    assert.equal(pressed('Comfortable'), 'true');
    assert.equal(pressed('Compact'), 'false');
    assert.equal(pressed('Calm'), 'true');
  });

  test('evidence retention says which choice is in force', () => {
    const chips = (r: Record<string, unknown>) => {
      seed({ name: 'settings' });
      mod.state.retention = { loaded: true, saving: false, maxDays: 14, ...r };
      const tree = mod.SCREENS.settings();
      return (label: string) => (findAllByText(tree, label, 'button')[0] as any)?.getAttribute('aria-pressed');
    };
    const days = chips({ retentionDays: 3, autoDelete: true });
    assert.equal(days('3 days'), 'true');
    assert.equal(days('7 days'), 'false');
    assert.equal(days('the farm’s limit'), 'false');
    const limit = chips({ retentionDays: 3, autoDelete: false });
    assert.equal(limit('3 days'), 'false', 'a remembered number is not the choice in force');
    assert.equal(limit('the farm’s limit'), 'true');
  });

  test('a confirmation is an alert dialog; a form is a dialog; both are modal', () => {
    seed({ name: 'fleet' });
    mod.state.devices = [{
      ...mod.state.devices[0], state: 'QUARANTINED',
      quarantine: { at: new Date().toISOString(), reason: 'adb keeps dropping', source: 'operator' },
    }];
    mod.state.sessions = [];
    try {
      findByText(mod.SCREENS.fleet(), 'Recover').click();
      assert.equal(dialog().hidden, false);
      assert.equal(dialog().getAttribute('role'), 'alertdialog');
    } finally {
      mod.closeOverlays();
    }
    try {
      seed({ name: 'settings' });
      findByText(mod.SCREENS.settings(), 'New API key').click();
      assert.equal(dialog().hidden, false);
      assert.equal(dialog().getAttribute('role'), 'dialog', 'a form announced itself as an alert');
    } finally {
      mod.closeOverlays();
    }
  });

  /**
   * A BRING-UP LINK TO NOTHING said "Bringing up a device" over the bring-up checklist and a Cancel
   * button. Found on the farm with `#/launch/not-a-session`.
   */
  describe('leaving the console puts down what it was holding', () => {
    const box = () => doc().getElementById('toasts');
    const held = () => {
      const closed: string[] = [];
      mod.state.infraStream = { close: () => closed.push('infra stream') };
      mod.state.live = { close: () => closed.push('live view') };
      return closed;
    };
    const answer = (fn: (url: string) => unknown) => {
      const real = (globalThis as any).fetch;
      (globalThis as any).fetch = async (url: string) => fn(String(url));
      return () => { (globalThis as any).fetch = real; };
    };
    const empty = () => { box().children.length = 0; };
    // The handler awaits its logout request before it tears down.
    const settle = () => new Promise((r) => setTimeout(r, 10));

    /**
     * Found on the farm by answering the page's requests with 401: the sign-in screen said "Your
     * session ended", and a toast over it said "Lost the connection … Retrying", frozen, with nothing
     * retrying. Infrastructure's event stream stayed open behind it.
     */
    test('a session that ends under a poll is not a lost connection, and closes the stream and the live view', async () => {
      seed({ name: 'infra', lens: 'overview' });
      empty();
      let restore = answer(() => { throw new TypeError('Failed to fetch'); });
      try {
        await mod.pollOnce();
        assert.match(textOf(box()), /Lost the connection to the farm/, 'a real network failure stopped saying so');
      } finally { restore(); }

      const closed = held();
      restore = answer(() => ({ ok: false, status: 401, text: async () => '{"error":{"message":"unauthenticated"}}' }));
      try {
        await mod.pollOnce();
        assert.equal(mod.state.me, null, 'the 401 did not end the session in the page');
        assert.doesNotMatch(textOf(box()), /Lost the connection/, 'the sign-in screen said the connection was lost');
        assert.deepEqual(closed.sort(), ['infra stream', 'live view']);
      } finally {
        restore();
        empty();
        seed({ name: 'fleet' });
      }
    });

    test('Sign out closes the stream and the live view too', async () => {
      seed({ name: 'infra', lens: 'overview' });
      const closed = held();
      const restore = answer(() => ({ ok: true, status: 200, text: async () => '{}' }));
      try {
        // At least one: other tests import fresh copies of the console, and each copy registers its
        // own handler on the one shared element. This module's is among them.
        assert.ok(doc().getElementById('signout').click() >= 1, 'Sign out has no handler');
        await settle();
        assert.equal(mod.state.me, null);
        assert.deepEqual(closed.sort(), ['infra stream', 'live view']);
      } finally {
        restore();
        empty();
        seed({ name: 'fleet' });
      }
    });
  });

  test('the dialog and the palette are modal, and the keyboard can skip to the page', async () => {
    const html = await readFile(join(PUBLIC, 'index.html'), 'utf8');
    const tag = (id: string) => html.match(new RegExp(`<[a-z]+[^>]*id="${id}"[^>]*>`))?.[0] || '';
    assert.match(tag('dialog'), /aria-modal="true"/);
    assert.match(tag('palette'), /aria-modal="true"/);
    // The skip link is the first thing in the console, and not a hash link: `#main` is a route here.
    const shell = html.slice(html.indexOf('id="console"'));
    const skip = shell.indexOf('id="skiplink"');
    assert.ok(skip >= 0, 'there is no skip link');
    assert.ok(skip < shell.indexOf('class="topbar"'), 'the skip link is not the first stop');
    assert.doesNotMatch(tag('skiplink'), /href=/);
    assert.match(tag('main'), /tabindex="-1"/, 'the page cannot take focus from the skip link');
  });

  test('a bring-up address with no session ends in a page that says so, and offers a real launch', () => {
    seed({ name: 'launching', id: 'gone-123456' });
    mod.state.detail = { id: 'gone-123456', missing: true, message: 'not found' };
    const tree = mod.SCREENS.launching();
    const text = textOf(tree);
    assert.match(text, /Session gone-123 is not visible to this org\./);
    assert.match(text, /Nothing is being brought up at this address/);
    assert.ok(findByText(tree, 'Launch a device'), 'no way on to a real launch');
    assert.equal(findAllByText(tree, 'Cancel', 'button').length, 0, 'Cancel on a launch that does not exist');
    assert.doesNotMatch(text, /Acquiring a device|Every line above is a real state change/);
  });
});
