import { Readable } from 'node:stream';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { withSystem, withTenant } from '../db.ts';
import { createApiKey, revokeApiKey } from '../auth.ts';
import { appStore, type AppStore } from '../appstore.ts';
import { release } from '../allocator.ts';
import { callPriceInr, estimateInr, isAiProfile, type AiProfile } from './pricing.ts';
import { spendThisMonth } from './queue.ts';
import { aiParallelTools, aiProviderConfig, aiStrongModelId, configuredSlots, ensureModelReady, modelUnavailable, resilientModel, type ModelSlot } from './provider.ts';
import { aiRunNames, redact, secretsIn } from './secrets.ts';
import { runAgent, type ActionGuard, type AgentOutcome, type AgentTiming, type Device, type DeviceKey, type Model, type Sink, type StopReason } from './agent.ts';
import type { CheckResult } from './checks.ts';
import { setupJson, setupWords, type RunSetup } from './setup.ts';
import { policyGuard } from './guard.ts';
import { SEVERITIES, defaultExplorePrompt, isBrief, type Severity } from './explore.ts';
import { COLOUR_FILTERS, type ColourFilter } from './personas.ts';
import { approvalTiming } from './approvals.ts';
import { loadRunSecrets } from './secret-store.ts';
import { leaseRunAccounts, releaseRunAccounts, sweepAccountLeases } from './accounts.ts';
import { modelCallDuration, modelCalls, modelLabel, modelTokens } from '../metrics.ts';
import { explorerFingerprint } from './prompt-fingerprint.ts';
import { secretNamesIn } from './vault.ts';
import { hasRouteSql, keepRoute, latestPlan } from './plan-store.ts';
import { ROBOT, STALL_STEPS, STALL_TASK, crawl, type StallHelp } from './crawl.ts';
import { checkScreens, type SecureScreen } from './capture-check.ts';
import { crossCheckBuild } from './cross-store.ts';
import { draftRun } from './drafts.ts';
import { mapOfBuild } from './screen-map-store.ts';
import { unreachedPaths } from './screen-map.ts';

/**
 * THE AI RUN RUNNER — takes queued AI runs and drives each to a verdict (ADR-0043).
 *
 * OWNED BY THE SERVER, like the reaper: started by `buildServer` when an interval is configured,
 * stopped by `onClose`. It claims a queued run on the system pool (the only cross-org read), then
 * does everything else for that one org through `withTenant`.
 *
 * THE DEVICE IS REACHED THROUGH THE HUB, IN-PROCESS. `app.inject()` against `/wd/hub` with a key
 * minted for this run alone: allocation, `mfarm:appId` install, run joining, command recording and
 * release are the hub's own code paths, and no socket or new trust path exists (ADR-0043 §5).
 */

/** A run holds its key no longer than this. The step cap ends a run long before; this is the backstop. */
const RUN_KEY_TTL_MS = 3 * 60 * 60_000;
/** Capacity wait at allocation — the same the MCP server and the example suites use. */
const QUEUE_TIMEOUT_SECONDS = 300;
/**
 * How long a queued run may wait for the model provider to come back before it is given up. Only a
 * run queued while the provider was down waits at all — an upload's run (queue.ts `defer`); a person
 * pressing Run is refused at the door instead. Long enough for a daily allowance to reset overnight.
 */
export const DEFAULT_QUEUE_MAX_WAIT_MS = 6 * 3_600_000;

export interface AiRunnerOptions {
  intervalMs: number;
  /** Step screenshots older than this are deleted; the step rows (the ledger) stay. */
  retentionHours: number;
  maxConcurrent: number;
  modelId: string;
  /** Tests inject a scripted model. Production builds one from MFARM_AI_API_KEY (provider.ts). */
  model?: Model;
  artifactDir: string;
  /** Overrides DEFAULT_QUEUE_MAX_WAIT_MS — a test seam, so the give-up can be seen without waiting hours. */
  queueMaxWaitMs?: number;
  /** Overrides the configured providers — tests, to drive the health gate without a real one. */
  slots?: ModelSlot[];
}

/**
 * The configured providers' model (provider.ts): the first usable of the primary and the fallback,
 * with every call reported to the health tracker. Undefined when AI is not configured.
 */
export function configuredModel(): Model | undefined {
  const slots = configuredSlots();
  return slots.length ? resilientModel(slots) : undefined;
}

/** True when this process can run AI at all. Checked at creation so a run is refused, not stranded. */
export function aiConfigured(opts: { model?: Model } = {}): boolean {
  return Boolean(opts.model) || aiProviderConfig() !== null;
}

export function aiStepStore(artifactDir: string): AppStore {
  // A subdirectory of its own: session artifacts are swept by their rows' retention, and a blob with
  // no `artifacts` row must never be mistaken for an orphan of theirs.
  return appStore(join(artifactDir, 'ai'));
}

export interface ClaimedRun {
  id: string;
  org_id: string;
  prompt: string;
  profile: AiProfile;
  platform: 'android' | 'ios';
  region: string | null;
  app_ref: string | null;
  step_cap: number;
  /** The saved test this is a run of — whose route (ADR-0046 phase 2) it replays, and keeps. */
  ai_test_id: string | null;
  /** The mission that queued it (migration 075). Its actions go through the action policy (ADR-0060). */
  mission_id: string | null;
  /** `explore` (E2.3, migration 079): a persona with a brief, ending in findings and a score. */
  mode?: 'task' | 'explore' | 'crawl' | 'capture';
  brief?: string | null;
  /** A crawl's (E3.3, migration 082): forms its robot may hand to the model. */
  stall_calls?: number | null;
  /** An exploration's setup (E4.5, migration 084): what is done to the phone before its first step. */
  setup?: RunSetup | null;
  /** The phone a saved test runs on, as the persona it was kept from set it (E4.1, migration 083). */
  device_settings?: Record<string, unknown> | null;
  /** The persona as it was when the run was queued (`personaJson`). */
  persona?: { name?: string; about?: string; goal?: string; settings?: Record<string, unknown>; colourFilter?: unknown } | null;
}

export function startAiRunner(app: FastifyInstance, opts: AiRunnerOptions): void {
  const slots = opts.slots ?? (opts.model ? [] : configuredSlots());
  const model = opts.model ?? (slots.length ? resilientModel(slots) : undefined);
  const maxWaitMs = opts.queueMaxWaitMs ?? DEFAULT_QUEUE_MAX_WAIT_MS;
  const store = aiStepStore(opts.artifactDir);
  const inFlight = new Set<Promise<void>>();
  let closing = false;
  let ticking = false;

  /**
   * THE MODEL FIRST, THEN A DEVICE (ADR-0044). A run claimed while the provider is down would allocate
   * a device, install the app and fail on its first call — what a person saw on 2026-09-26. So no run
   * is claimed until the provider is usable, and one only let back in by the clock gets a one-token
   * probe first.
   *
   * Asked before EVERY claim. The first version asked once per tick, and only when something was
   * already queued — so a run queued between that check and the claim was claimed unchecked (caught
   * by `ai-runs.test.ts`). "Nothing queued" now means "claim nothing", which also keeps an idle farm
   * from spending a probe.
   */
  /**
   * …EXCEPT A RUN THAT NEEDS NO MODEL (ADR-0046 phase 2). A saved test with a route replays it without
   * one, so while the provider is down those runs are still claimed — and never given up on — and the
   * rest wait. Found on the farm 2026-09-27: the provider's daily allowance ran out and a replayable run
   * was refused like any other.
   */
  /**
   * …AND A CRAWL (E3.3): its robot needs no model at all, so a farm with none still runs one, and
   * claims nothing else.
   */
  const readyToClaim = async (): Promise<Claimable | false> => {
    if (!(await anyQueued())) return false;
    if (await ensureModelReady(slots)) return 'all';
    await giveUpWaiting(maxWaitMs, modelUnavailable(slots).message);
    return 'replayable';
  };

  const tick = async () => {
    if (ticking || closing) return;
    ticking = true;
    try {
      while (!closing && inFlight.size < opts.maxConcurrent) {
        // No model at all: crawls, and saved tests with a route (E4.1) — both run without one.
        const may: Claimable | false = !model ? ((await anyQueued()) ? 'replayable' : false)
          : slots.length ? await readyToClaim() : 'all';
        if (!may) break;
        const run = await claimNext(may);
        if (!run) break;
        const p = driveRun(app, run, { model, modelId: opts.modelId, store, isClosing: () => closing })
          .catch((err: Error) => app.log.error({ err, aiRun: run.id }, 'ai run crashed'))
          .finally(() => inFlight.delete(p));
        inFlight.add(p);
      }
    } catch (err) {
      app.log.error({ err }, 'ai runner tick failed');
    } finally {
      ticking = false;
    }
  };

  // A run that was mid-flight when the previous process died cannot be resumed: its key was in that
  // process's memory and the device's state is unknown. Say so, give back what it held.
  void sweepInterrupted().then(tick, (err: Error) => app.log.error({ err }, 'ai runner boot sweep failed'));
  void renameStoredAiRuns().then(
    (n) => { if (n) app.log.info({ renamed: n }, 'ai runner: masked and re-clipped the names of earlier AI runs'); },
    (err: Error) => app.log.error({ err }, 'ai runner: renaming earlier AI runs failed'));
  const timer = setInterval(() => { void tick(); }, opts.intervalMs);
  timer.unref?.();
  // Hourly, and on its own timer: a slow disk must never delay a claim.
  const retention = setInterval(() => {
    void expireAiScreenshots(store, opts.retentionHours)
      .catch((err: Error) => app.log.error({ err }, 'ai screenshot retention failed'));
  }, 3_600_000);
  retention.unref?.();
  // Test accounts a run never gave back (ADR-0066 §4): its run ended some way that skipped the release.
  const leases = setInterval(() => {
    void sweepAccountLeases().then(
      (n) => { if (n) app.log.info({ released: n }, 'ai runner: released test accounts whose runs had ended'); },
      (err: Error) => app.log.error({ err }, 'ai runner: the test-account sweep failed'));
  }, 60_000);
  leases.unref?.();
  app.addHook('onClose', async () => {
    closing = true;
    clearInterval(timer);
    clearInterval(retention);
    clearInterval(leases);
    await Promise.allSettled([...inFlight]);
  });
}

/**
 * NAMES WRITTEN BEFORE 2026-09-26, rewritten from the task — masked and cut at a word (secrets.ts).
 *
 * Until then an AI run's names were its task's first characters, verbatim and cut mid-word: a PIN in
 * the task was on the Runs page, in the session's test name, and on every link that shared the
 * result. Run once per boot; a name that is already right is not touched, and only rows that an AI
 * run itself wrote ("AI: …") are. A failure message is masked too — the agent's summary can repeat
 * what it typed.
 */
export async function renameStoredAiRuns(): Promise<number> {
  const runs = await withSystem(async (c) => (await c.query<{ prompt: string; session_id: string | null; run_id: string | null }>(
    'SELECT prompt, session_id, run_id FROM ai_runs WHERE session_id IS NOT NULL OR run_id IS NOT NULL',
  )).rows);
  let changed = 0;
  for (const r of runs) {
    const n = aiRunNames(r.prompt);
    const secrets = secretsIn(r.prompt);
    changed += await withSystem(async (c) => {
      let k = 0;
      if (r.run_id) {
        k += (await c.query(
          `UPDATE runs SET name = $2 WHERE id = $1 AND name LIKE 'AI:%' AND name IS DISTINCT FROM $2`,
          [r.run_id, n.runName])).rowCount ?? 0;
      }
      if (r.session_id) {
        k += (await c.query(
          `UPDATE sessions SET name = $2 WHERE id = $1 AND name LIKE 'AI:%' AND name IS DISTINCT FROM $2`,
          [r.session_id, n.sessionName])).rowCount ?? 0;
        k += (await c.query(
          `UPDATE test_results SET name = $2 WHERE session_id = $1 AND name LIKE 'AI:%' AND name IS DISTINCT FROM $2`,
          [r.session_id, n.resultName])).rowCount ?? 0;
        if (secrets.length) {
          const results = (await c.query<{ id: string; failure: string | null }>(
            `SELECT id, failure FROM test_results WHERE session_id = $1 AND failure IS NOT NULL`, [r.session_id])).rows;
          for (const t of results) {
            const masked = redact(t.failure, secrets);
            if (masked !== t.failure) {
              k += (await c.query('UPDATE test_results SET failure = $2 WHERE id = $1', [t.id, masked])).rowCount ?? 0;
            }
          }
        }
      }
      return k;
    });
  }
  return changed;
}

async function anyQueued(): Promise<boolean> {
  return withSystem(async (c) => (await c.query<{ any: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM ai_runs WHERE status = 'queued') AS any`,
  )).rows[0]!.any);
}

/**
 * Runs that have waited longer than `maxWaitMs` for the model to come back are given up: an honest
 * "not started, and why" beats a queue that fills for ever behind a key nobody is fixing. Nothing
 * was billed — they never took a step.
 */
async function giveUpWaiting(maxWaitMs: number, why: string): Promise<void> {
  const hours = Math.max(1, Math.round(maxWaitMs / 3_600_000));
  await withSystem((c) => c.query(
    `UPDATE ai_runs r SET status = 'error', stop_reason = 'model_error', ended_at = now(), summary = $2
      WHERE status = 'queued' AND created_at < now() - make_interval(secs => $1::double precision)
        AND NOT ${hasRouteSql('r')} AND r.mode <> 'crawl'`,
    [maxWaitMs / 1000, `Not started: the AI model stayed unavailable for ${maxWaitMs < 3_600_000 ? 'too long' : `${hours} hour${hours === 1 ? '' : 's'}`}, `
      + `so this run was given up. Nothing was billed. ${why}`.slice(0, 1000)],
  ));
}

/** What may be claimed: anything; only what needs no model now (a saved route, a crawl); only crawls (no model at all). */
type Claimable = 'all' | 'replayable' | 'crawl';

async function claimNext(may: Claimable = 'all'): Promise<ClaimedRun | null> {
  const only = may === 'replayable' ? `AND (${hasRouteSql('r')} OR r.mode = 'crawl')`
    : may === 'crawl' ? `AND r.mode = 'crawl'` : '';
  return withSystem(async (c) => {
    const { rows } = await c.query<ClaimedRun>(
      `UPDATE ai_runs SET status = 'running', started_at = now()
        WHERE id = (SELECT id FROM ai_runs r WHERE status = 'queued'
                       ${only}
                     ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
        RETURNING id, org_id, prompt, profile, platform, region, app_ref, step_cap, ai_test_id, mission_id,
                  mode, brief, persona, stall_calls, device_settings, setup`,
    );
    return rows[0] ?? null;
  });
}

async function sweepInterrupted(): Promise<void> {
  const stranded = await withSystem(async (c) => (await c.query<{ id: string; org_id: string; session_id: string | null }>(
    `UPDATE ai_runs SET status = 'error', stop_reason = 'interrupted', ended_at = now(),
            summary = 'The control plane restarted while this run was in progress.'
      WHERE status = 'running' RETURNING id, org_id, session_id`,
  )).rows);
  for (const r of stranded) {
    await revokeRunKeys(r.org_id, r.id);
    await releaseRunAccounts(r.org_id, r.id, 'interrupted').catch(() => {});
    // The hub's idle sweep would collect the device anyway; ending it now stops the meter now.
    if (r.session_id) await releaseSession(r.org_id, r.session_id).catch(() => {});
  }
}

/**
 * Step screenshots past retention. Same two-step order as `expire_artifacts` in the reaper, and for
 * its reason: rows first, files second — a crash between leaves an unreferenced file (disk), never a
 * row pointing at bytes that are gone (a 404 while someone chases a failure). A blob is deleted only
 * when no step at all still points at it, because content addressing shares one file between runs.
 */
export async function expireAiScreenshots(store: AppStore, retentionHours: number, batch = 500): Promise<number> {
  return withSystem(async (c) => {
    // Two statements, not one: a single statement's NOT EXISTS would read the rows it is clearing
    // as they were before it began, and would always find the blob still referenced.
    const cleared = (await c.query<{ sha: string }>(
      `WITH old AS (
         SELECT id, screenshot_sha256 AS sha FROM ai_steps
          WHERE screenshot_sha256 IS NOT NULL AND created_at < now() - make_interval(hours => $1)
          LIMIT $2 FOR UPDATE SKIP LOCKED)
       UPDATE ai_steps s SET screenshot_sha256 = NULL FROM old WHERE s.id = old.id RETURNING old.sha`,
      [retentionHours, batch],
    )).rows.map((r) => r.sha);
    if (cleared.length === 0) return 0;
    const orphaned = (await c.query<{ sha: string }>(
      `SELECT DISTINCT sha FROM unnest($1::text[]) AS sha
        WHERE NOT EXISTS (SELECT 1 FROM ai_steps WHERE screenshot_sha256 = sha)`,
      [cleared],
    )).rows.map((r) => r.sha);
    for (const sha of orphaned) await store.remove(sha);
    return orphaned.length;
  });
}

async function revokeRunKeys(orgId: string, runId: string): Promise<void> {
  const prefixes = await withSystem(async (c) => (await c.query<{ prefix: string }>(
    'SELECT prefix FROM api_keys WHERE ai_run_id = $1 AND revoked_at IS NULL', [runId],
  )).rows.map((r) => r.prefix));
  for (const p of prefixes) await revokeApiKey(orgId, p);
}

async function releaseSession(orgId: string, sessionId: string): Promise<void> {
  // The run's own key is already revoked here, so end it the way the reaper would.
  await release(orgId, sessionId, 'ai_run_interrupted');
}

/** The screens a release build of this app must not let anything capture, in the order they were listed (ADR-0068). */
export async function secureScreensOf(orgId: string, platform: string, appPackage: string): Promise<SecureScreen[]> {
  return withTenant(orgId, async (c) => (await c.query<{ name: string; deep_link: string; shows: string | null }>(
    `SELECT name, deep_link, shows FROM secure_screens
      WHERE org_id = $1 AND platform = $2 AND app_package = $3 ORDER BY position`,
    [orgId, platform, appPackage],
  )).rows.map((r) => ({ name: r.name, deepLink: r.deep_link, shows: r.shows })));
}

// ---------------------------------------------------------------- one run

class HubError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** A WebDriver client of this process's own hub. */
function hubCaller(app: FastifyInstance, key: string) {
  return async (method: 'GET' | 'POST' | 'DELETE', url: string, body?: unknown): Promise<unknown> => {
    const res = await app.inject({
      method,
      url: `/wd/hub${url}`,
      headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
    let parsed: { value?: { error?: string; message?: string } & Record<string, unknown> } | null = null;
    try { parsed = res.body ? JSON.parse(res.body) : null; } catch { /* handled below */ }
    if (res.statusCode >= 400) {
      throw new HubError(
        res.statusCode,
        parsed?.value?.error ?? 'unknown error',
        parsed?.value?.message ?? `HTTP ${res.statusCode} from the hub`,
      );
    }
    return parsed?.value ?? null;
  };
}

const ANDROID_KEYCODES: Record<DeviceKey, number> = { back: 4, home: 3, enter: 66, app_switch: 187 };

function hubDevice(call: ReturnType<typeof hubCaller>, sessionId: string, platform: 'android' | 'ios'): Device {
  const s = `/session/${encodeURIComponent(sessionId)}`;
  const pointer = (actions: unknown[]) => call('POST', `${s}/actions`, {
    actions: [{ type: 'pointer', id: 'finger1', parameters: { pointerType: 'touch' }, actions }],
  });
  let size: { width: number; height: number } | null = null;
  return {
    platform,
    async screenshot() {
      const v = await call('GET', `${s}/screenshot`);
      if (typeof v !== 'string') throw new Error('the device returned no screenshot');
      return v;
    },
    async source() {
      const v = await call('GET', `${s}/source`);
      return typeof v === 'string' ? v : '';
    },
    async size() {
      if (!size) {
        const v = await call('GET', `${s}/window/rect`) as { width?: number; height?: number } | null;
        size = { width: Math.round(v?.width ?? 1080), height: Math.round(v?.height ?? 2400) };
      }
      return size;
    },
    async tap(x, y) {
      await pointer([
        { type: 'pointerMove', duration: 0, x: Math.round(x), y: Math.round(y) },
        { type: 'pointerDown', button: 0 }, { type: 'pause', duration: 80 }, { type: 'pointerUp', button: 0 },
      ]);
    },
    async swipe(x1, y1, x2, y2) {
      await pointer([
        { type: 'pointerMove', duration: 0, x: Math.round(x1), y: Math.round(y1) },
        { type: 'pointerDown', button: 0 }, { type: 'pause', duration: 50 },
        { type: 'pointerMove', duration: 300, x: Math.round(x2), y: Math.round(y2) },
        { type: 'pointerUp', button: 0 },
      ]);
    },
    async typeText(text) {
      // GET, per W3C. Appium 2 answers POST (the old JSON Wire form) with "unknown command", so every
      // type_text failed on the farm's first real runs while the fake device here accepted either.
      const active = await call('GET', `${s}/element/active`) as Record<string, unknown> | null;
      const id = active?.['element-6066-11e4-a52e-4f735466cecf'] ?? active?.ELEMENT;
      if (typeof id !== 'string') throw new Error('no field has focus — tap the field first');
      await call('POST', `${s}/element/${encodeURIComponent(id)}/value`, { text, value: [...text] });
    },
    async pressKey(key) {
      if (platform === 'ios') {
        await call('POST', `${s}/execute/sync`, { script: 'mobile: pressButton', args: [{ name: 'home' }] });
      } else {
        await call('POST', `${s}/execute/sync`, { script: 'mobile: pressKey', args: [{ keycode: ANDROID_KEYCODES[key] }] });
      }
    },
    async launchApp(appId) {
      const args = platform === 'ios' ? { bundleId: appId } : { appId };
      await call('POST', `${s}/execute/sync`, { script: 'mobile: activateApp', args: [args] });
    },
    // No shell: `queryAppState` is an ordinary driver command, allowed without `--allow-insecure`.
    async appState(appId) {
      const args = platform === 'ios' ? { bundleId: appId } : { appId };
      const v = await call('POST', `${s}/execute/sync`, { script: 'mobile: queryAppState', args: [args] });
      return typeof v === 'number' && v >= 0 && v <= 4 ? v as 0 | 1 | 2 | 3 | 4 : null;
    },
    // Appium's own logcat buffer, drained by each read. The session's logcat ARTIFACT is the worker's
    // adb dump at release, a separate copy, so reading here takes nothing from it.
    async logs() {
      const v = await call('POST', `${s}/se/log`, { type: 'logcat' });
      return Array.isArray(v) ? v.map((e) => String((e as { message?: unknown })?.message ?? '')) : [];
    },
    // Both drivers answer it (UiAutomator2, XCUITest); anything else is "could not say".
    async keyboardShown() {
      const v = await call('GET', `${s}/appium/device/is_keyboard_shown`);
      return typeof v === 'boolean' ? v : null;
    },
  };
}

/**
 * `MFARM_AI_SETTLE_POLL_MS` / `_MAX_MS` / `_AFTER_ACTION_MS` / `_EXPECT_MS` / `_FOCUS_MS`: how long a run
 * waits on screens (agent.ts `AgentTiming`). Unset in production; the suite winds them down so a
 * test's run takes milliseconds, not the seconds a real phone needs.
 */
export function agentTiming(env: Record<string, string | undefined> = process.env): Partial<AgentTiming> {
  const ms = (v: string | undefined) => {
    const n = Number(v);
    return v !== undefined && v.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  const t: Partial<AgentTiming> = {
    pollMs: ms(env.MFARM_AI_SETTLE_POLL_MS), maxMs: ms(env.MFARM_AI_SETTLE_MAX_MS),
    afterActionMs: ms(env.MFARM_AI_SETTLE_AFTER_ACTION_MS), expectMs: ms(env.MFARM_AI_SETTLE_EXPECT_MS),
    focusMs: ms(env.MFARM_AI_SETTLE_FOCUS_MS),
  };
  return Object.fromEntries(Object.entries(t).filter(([, v]) => v !== undefined)) as Partial<AgentTiming>;
}

interface DriveContext {
  model: Model | undefined;
  modelId: string;
  store: AppStore;
  isClosing: () => boolean;
}

async function finishRun(
  orgId: string,
  runId: string,
  fields: {
    status: string; stop_reason?: string | null; summary?: string | null; evidence?: string | null; score?: number | null;
    checks?: CheckResult[] | null; reproduced?: { answer: string; step: number | null } | null;
  },
): Promise<void> {
  await withTenant(orgId, (c) => c.query(
    `UPDATE ai_runs SET status = $3, stop_reason = $4, summary = $5, evidence = $6, score = $7, checks = $8::jsonb,
            reproduced = $9, reproduced_step = $10, ended_at = now()
      WHERE org_id = $1 AND id = $2`,
    [orgId, runId, fields.status, fields.stop_reason ?? null, fields.summary ?? null, fields.evidence ?? null, fields.score ?? null,
      fields.checks ? JSON.stringify(fields.checks) : null, fields.reproduced?.answer ?? null, fields.reproduced?.step ?? null],
  ));
}

/** A setup that could not be applied (E4.5): the run ends with it, before the persona's first step. */
class SetupStopped extends Error {
  readonly outcome: AgentOutcome;
  constructor(outcome: AgentOutcome) { super('setup stopped'); this.outcome = outcome; }
}

/** Every account of a pool the task names stayed in use for as long as the run may wait (ADR-0066 §3). */
class AccountsUnavailable extends Error {
  readonly outcome: AgentOutcome;
  constructor(outcome: AgentOutcome) { super('no test account'); this.outcome = outcome; }
}

/** A sink whose steps are numbered after `offset` steps already recorded. */
function offsetSink(sink: Sink, offset: number): Sink {
  if (!offset) return sink;
  return {
    beforeStep: (k) => sink.beforeStep(offset + k),
    record: (st) => sink.record({ ...st, n: offset + st.n }),
  };
}

/**
 * THE PHONE SET UP BEFORE THE PERSONA'S FIRST STEP (E4.5, `setup.ts`): permissions, files, the sign-in
 * replayed with no model, a deep link — in that order, each a step of its own (`setup`, by rule). The
 * first that does not work ends the run there, on one screenshot of where it stood: a persona dropped
 * on the wrong screen spends its turns finding its way, and reports the way as the app's problem.
 */
async function applySetup(o: {
  orgId: string; run: ClaimedRun; setup: RunSetup; appId: string; call: ReturnType<typeof hubCaller>; sessionId: string;
  device: Device; sink: Sink; signingKey: string; density: number | null;
}): Promise<{ steps: number; failed: AgentOutcome | null }> {
  const s = `/session/${encodeURIComponent(o.sessionId)}`;
  let n = 0;
  const step = async (input: Record<string, unknown>, thought: string, result: string, shot: boolean) => {
    n++;
    let screenshotB64: string | null = null;
    if (shot) screenshotB64 = await o.device.screenshot().catch(() => null);
    await o.sink.record({
      n, phase: 'plan', thought, action: { tool: 'setup', input, target: null }, result, screenshotB64, elementCount: 0,
      signals: null, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, model: 'rule', billed: false,
      startedAt: new Date(), durationMs: 0,
    });
  };
  const stop = (message: string): { steps: number; failed: AgentOutcome } =>
    ({ steps: n, failed: { status: 'error', reason: 'setup_failed', message: message.slice(0, 500), steps: n } });
  const tried = async (input: Record<string, unknown>, words: string, act: () => Promise<unknown>) => {
    try {
      await act();
      await step(input, words, 'done', false);
      return null;
    } catch (err) {
      const why = (err as Error).message.slice(0, 300);
      await step(input, words, `failed: ${why}`, true);
      return stop(`The setup could not be applied — ${words.toLowerCase()}: ${why}`);
    }
  };

  if (o.setup.permissions.length) {
    const f = await tried({ permissions: o.setup.permissions }, setupWords.permissions(o.setup.permissions),
      () => o.call('POST', `${s}/execute/sync`, { script: 'mobile: changePermissions',
        args: [{ permissions: o.setup.permissions, appPackage: o.appId, action: 'grant' }] }));
    if (f) return f;
  }
  for (const file of o.setup.files) {
    const f = await tried({ file: file.name, sizeBytes: file.sizeBytes }, setupWords.file(file),
      () => o.call('POST', `${s}/appium/device/push_file`, { path: `/sdcard/Download/${file.name}`, data: file.data ?? '' }));
    if (f) return f;
  }
  // The bytes are on the phone: the run keeps their names and sizes only.
  if (o.setup.files.length) {
    await withTenant(o.orgId, (c) => c.query('UPDATE ai_runs SET setup = $3::jsonb WHERE org_id = $1 AND id = $2',
      [o.orgId, o.run.id, JSON.stringify(setupJson(o.setup))]));
  }
  if (o.setup.test) {
    const t = await withTenant(o.orgId, async (c) => (await c.query<{ id: string; name: string; prompt: string }>(
      'SELECT id, name, prompt FROM ai_tests WHERE org_id = $1 AND id = $2', [o.orgId, o.setup.test])).rows[0]);
    const plan = t ? await latestPlan(o.orgId, t.id, t.prompt, o.run.platform) : null;
    if (!t || !plan) {
      await step({ test: o.setup.test }, 'The sign-in setup', 'failed: the saved test or its route is gone', true);
      return stop('The setup test, or its saved route, no longer exists.');
    }
    // Replayed with NO model: a setup that needs the AI to get through is not a setup. Its own secrets.
    const secrets = await loadRunSecrets(o.orgId, t.prompt, o.signingKey, o.run.id);
    let last = 0;
    let stoppedWords: string | null = null;
    const out = await runAgent({
      task: t.prompt, profile: 'flash', device: o.device, model: NO_MODEL, modelId: 'replay', plan, secrets,
      sink: { beforeStep: (k) => o.sink.beforeStep(n + k), async record(st) {
        last = Math.max(last, st.n);
        if (st.action?.tool === 'replay_stopped') stoppedWords = st.thought;
        await o.sink.record({ ...st, n: n + st.n, phase: 'plan' });
      } },
      timing: agentTiming(), appId: o.appId, density: o.density ?? undefined,
    });
    n += last;
    const words = setupWords.test(t.name);
    if (out.status !== 'passed') {
      await step({ test: t.id }, words, `failed: ${stoppedWords ?? ('message' in out ? out.message : out.summary)}`.slice(0, 1000), false);
      return stop(`The sign-in setup “${t.name}” did not get through${stoppedWords ? `: ${stoppedWords}` : '.'}`);
    }
    await step({ test: t.id }, words, 'done', false);
  }
  if (o.setup.deepLink) {
    const f = await tried({ deepLink: o.setup.deepLink }, setupWords.deepLink(o.setup.deepLink),
      () => o.call('POST', `${s}/execute/sync`, { script: 'mobile: deepLink', args: [{ url: o.setup.deepLink, package: o.appId }] }));
    if (f) return f;
  }
  return { steps: n, failed: null };
}

/**
 * A FARM WITH NO MODEL, replaying a saved route (E4.1): where the route goes stale there is nothing to
 * take over, and the run ends saying so — never with a verdict nobody judged.
 */
const NO_MODEL: Model = async () => {
  throw new Error('no AI model is configured on this farm, so nothing could take over where the saved route stopped (its last step says why)');
};

export async function driveRun(app: FastifyInstance, run: ClaimedRun, ctx: DriveContext): Promise<void> {
  const orgId = run.org_id;
  const isCrawl = run.mode === 'crawl';
  // A release check (ADR-0068) judges by rule, like a crawl's robot: it needs no model at all.
  const isCapture = run.mode === 'capture';
  // No model: a crawl's robot, or a saved test's route (E4.1), replayed with nothing to take over.
  const routedOnly = !ctx.model && !isCrawl && !isCapture && run.ai_test_id
    ? Boolean(await latestPlan(orgId, run.ai_test_id, run.prompt, run.platform)) : false;
  if (!ctx.model && !isCrawl && !isCapture && !routedOnly) {
    await finishRun(orgId, run.id, { status: 'error', stop_reason: 'not_configured', summary: 'AI runs are not configured on this farm.' });
    return;
  }
  const profile: AiProfile = isAiProfile(run.profile) ? run.profile : 'flash';

  const key = await createApiKey(orgId, `AI run ${run.id.slice(0, 8)}`, {
    scope: 'automation',
    expiresAt: new Date(Date.now() + RUN_KEY_TTL_MS),
  });
  await withSystem((c) => c.query('UPDATE api_keys SET ai_run_id = $1 WHERE prefix = $2', [run.id, key.prefix]));
  // A crawl with no model to hand a form to is the robot's alone (E3.3).
  const stallModel = isCrawl && ctx.model && (run.stall_calls ?? 0) > 0 ? ctx.model : null;
  // Which model, and which prompt it is given (P0-6): the prompt's hash is the benchmark's (E5.3).
  const asksModel = !(isCrawl && !stallModel) && !routedOnly && !isCapture;
  await withTenant(orgId, (c) => c.query(
    'UPDATE ai_runs SET model = $3, prompt_fingerprint = $4 WHERE org_id = $1 AND id = $2',
    [orgId, run.id, isCapture ? 'rule' : isCrawl && !stallModel ? ROBOT : routedOnly ? 'replay' : ctx.modelId, asksModel ? explorerFingerprint() : null],
  ));

  const call = hubCaller(app, key.plaintext);
  const names = aiRunNames(run.prompt);
  const explore = run.mode === 'explore' && run.persona && isBrief(run.brief) ? { persona: run.persona, brief: run.brief } : null;
  const personaSettings = explore?.persona.settings && Object.keys(explore.persona.settings).length
    ? explore.persona.settings
    : run.device_settings && Object.keys(run.device_settings).length ? run.device_settings : null;
  let sessionId: string | null = null;
  let outcome: AgentOutcome | null = null;
  /** The build the session ran, once it is known: the cross-persona checks run over it at the end (E3.4). */
  let buildId: string | null = null;
  try {
    // The run's test accounts first (ADR-0066): a run waiting for one holds no phone while it waits.
    await takeAccounts(orgId, run, ctx);
    const created = await call('POST', '/session', {
      capabilities: {
        alwaysMatch: {
          platformName: run.platform === 'ios' ? 'iOS' : 'Android',
          'appium:automationName': run.platform === 'ios' ? 'XCUITest' : 'UiAutomator2',
          'appium:newCommandTimeout': 300,
          ...(run.platform === 'android' ? { 'appium:autoGrantPermissions': true } : {}),
          'mfarm:queueTimeoutSeconds': QUEUE_TIMEOUT_SECONDS,
          'mfarm:runId': `ai-${run.id}`,
          // Masked and cut at a word (secrets.ts) — these names are shown on the Runs page and on
          // every shared link, where the task's PIN used to be printed in full.
          'mfarm:runName': names.runName,
          'mfarm:name': names.sessionName,
          ...(run.region ? { 'mfarm:region': run.region } : {}),
          ...(run.app_ref ? { 'mfarm:appId': run.app_ref } : {}),
          // The phone as the persona uses it (E2.1): set before the session, proven undone by the reset.
          ...(personaSettings ? { 'mfarm:deviceSettings': personaSettings } : {}),
        },
        firstMatch: [{}],
      },
    }) as { sessionId?: string; capabilities?: { deviceScreenDensity?: unknown } } | null;
    if (!created?.sessionId) throw new HubError(502, 'session not created', 'The hub answered without a session.');
    sessionId = created.sessionId;
    // The density turns pixels into dp for the touch-target check (ADR-0064 §4); Appium reports it on
    // the session's answer, so it costs no call. Measured on the farm: 280 on cf-1.
    const rawDensity = Number(created.capabilities?.deviceScreenDensity);
    const density = Number.isFinite(rawDensity) && rawDensity > 0 ? rawDensity : null;

    await withTenant(orgId, (c) => c.query(
      `UPDATE ai_runs SET session_id = $3,
              run_id = (SELECT run_id FROM sessions WHERE id = $3)
        WHERE org_id = $1 AND id = $2`,
      [orgId, run.id, sessionId],
    ));
    // The app under test, as the session resolved it: its state is read with each screen, so a run
    // sees the app vanish after a tap (a first crash on Android shows no dialog).
    const build = await withTenant(orgId, async (c) => (await c.query<{ id: string; package_name: string }>(
      `SELECT b.id, b.package_name FROM sessions s JOIN app_builds b ON b.id = s.app_build_id
        WHERE s.org_id = $1 AND s.id = $2`, [orgId, sessionId],
    )).rows[0] ?? null);
    const appId = build?.package_name ?? null;
    buildId = build?.id ?? null;

    // A call is priced from what it used, once it has answered (ADR-0046 §6); before it, the budget is
    // asked whether a TYPICAL call would fit.
    const estimate = estimateInr(profile, ctx.modelId);
    // A crawl's robot is free: the budget is asked only while the model has a stalled form (E3.3).
    let paying = !isCrawl && !isCapture;
    const sink: Sink = {
      async beforeStep(): Promise<StopReason | null> {
        // A deploy is not a person pressing Cancel; the run reads as interrupted, like the boot sweep's.
        if (ctx.isClosing()) return 'interrupted';
        const cancelled = await withTenant(orgId, async (c) => (await c.query<{ cancelled: boolean }>(
          'SELECT (cancel_requested_at IS NOT NULL) AS cancelled FROM ai_runs WHERE org_id = $1 AND id = $2',
          [orgId, run.id],
        )).rows[0]?.cancelled ?? true);
        if (cancelled) return 'cancelled';
        if (!paying) return null;
        // The same sum the routes quote from — one definition of "spent this month" (queue.ts).
        const { spentInr, budgetInr } = await spendThisMonth(orgId);
        if (spentInr + estimate > budgetInr) return 'budget';
        return null;
      },
      async record(step) {
        // One model call is one charge, however many actions it named, at what it used on the model that
        // answered; a step taken by rule is free.
        const charged = step.billed ? callPriceInr(step.model, step.usage) : 0;
        if (step.billed) countModelCall(step);
        let sha: string | null = null;
        if (step.screenshotB64) {
          const blob = await ctx.store.put(Readable.from([Buffer.from(step.screenshotB64, 'base64')]), 20 * 1024 * 1024);
          sha = blob.sha256;
        }
        await withTenant(orgId, async (c) => {
          await c.query(
            `INSERT INTO ai_steps (org_id, ai_run_id, n, phase, thought, action, result, screenshot_sha256,
                                   element_count, model, input_tokens, output_tokens, cache_read_tokens,
                                   cache_write_tokens, price_inr, started_at, duration_ms, signals, model_ms)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
            [orgId, run.id, step.n, step.phase, step.thought?.slice(0, 4000) ?? null,
             step.action ? JSON.stringify(step.action) : null, step.result?.slice(0, 1000) ?? null, sha,
             step.elementCount, step.model, step.usage.input, step.usage.output, step.usage.cacheRead,
             step.usage.cacheWrite, charged, step.startedAt, step.durationMs,
             step.signals ? JSON.stringify(step.signals) : null,
             step.billed && typeof step.modelMs === 'number' ? Math.max(0, Math.round(step.modelMs)) : null],
          );
          await c.query(
            'UPDATE ai_runs SET steps = $3, cost_inr = cost_inr + $4 WHERE org_id = $1 AND id = $2',
            [orgId, run.id, step.n, charged],
          );
          // A finding the loop accepted is kept as a row of its own, with its step (E2.4).
          const f = step.action?.tool === 'report_issue' && step.result === 'reported' ? step.action : null;
          if (f?.evidence) {
            const i = f.input as { title?: unknown; severity?: unknown; expected?: unknown; actual?: unknown };
            await c.query(
              `INSERT INTO ai_findings (org_id, ai_run_id, step_n, title, severity, expected, actual, evidence,
                                        evidence_detail, screen, app_build_id, persona_name)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
              [orgId, run.id, step.n, String(i.title ?? '').slice(0, 200),
               SEVERITIES.includes(i.severity as Severity) ? i.severity : 'minor',
               String(i.expected ?? '').slice(0, 1000), String(i.actual ?? '').slice(0, 1000),
               f.evidence.evidence, f.evidence.detail.slice(0, 300), step.signals?.screen ?? null,
               build?.id ?? null, explore ? String(explore.persona.name ?? '').slice(0, 40) || null : null],
            );
          }
        });
      },
    };

    // Opened for this run only, and passed to nothing but the agent (ADR-0045).
    const secrets = await loadRunSecrets(orgId, run.prompt, app.signingKey.privateKeyPem, run.id);
    // A saved test replays the route its last passing run took, with no model (ADR-0046 phase 2).
    const plan = run.ai_test_id ? await latestPlan(orgId, run.ai_test_id, run.prompt, run.platform) : null;
    if (plan) {
      await withTenant(orgId, (c) => c.query(
        'UPDATE ai_runs SET plan_id = $3 WHERE org_id = $1 AND id = $2', [orgId, run.id, plan.id],
      ));
    }
    const device = hubDevice(call, sessionId, run.platform);
    if (isCapture) {
      if (!appId) throw new Error('A release check needs an app, and this session has none.');
      const screens = await secureScreensOf(orgId, run.platform, appId);
      const checked = await checkScreens({ call, sessionId, appId, screens, sink });
      // A leak found before a cancel still fails the build; otherwise the stop is what is said.
      outcome = checked.stopped && checked.status !== 'failed'
        ? { status: checked.stopped === 'cancelled' ? 'cancelled' : 'error', reason: checked.stopped, message: checked.summary, steps: checked.results.length }
        : checked.status === 'error'
        ? { status: 'error', reason: 'not_judged', message: checked.summary, steps: checked.results.length }
        : { status: checked.status, summary: checked.summary, evidence: checked.evidence, steps: checked.results.length };
    } else if (isCrawl) {
      if (!appId) throw new Error('A crawl needs an app, and this session has none.');
      // The model, for a form the robot cannot get past: a few steps under the policy, numbered after the
      // crawl's own, each call billed and counted (E3.3).
      const help: StallHelp | undefined = stallModel ? async (offset) => {
        let last = 0;
        let calls = 0;
        paying = true;
        try {
          await runAgent({
            task: STALL_TASK, profile: 'flash', device, model: stallModel, modelId: ctx.modelId, stepCap: STALL_STEPS,
            sink: {
              beforeStep: (k) => sink.beforeStep(offset + k),
              async record(s) { last = Math.max(last, s.n); if (s.billed) calls += 1; await sink.record({ ...s, n: offset + s.n }); },
            },
            guard: runGuard(orgId, run.id, 'unknown', appId), timing: agentTiming(), parallelTools: aiParallelTools(),
            appId, density,
          });
        } finally {
          paying = false;
        }
        return { steps: last, calls };
      } : undefined;
      outcome = await crawl({
        device, sink, appId, stepCap: run.step_cap, timing: agentTiming(), density, help, stallCalls: run.stall_calls ?? 0,
      });
    } else {
      // The phone set up before the persona's first step (E4.5): its steps come first, numbered 1…k.
      const prepared = explore && run.setup && appId
        ? await applySetup({ orgId, run, setup: run.setup, appId, call, sessionId, device, sink, signingKey: app.signingKey.privateKeyPem, density })
        : { steps: 0, failed: null };
      if (prepared.failed) throw new SetupStopped(prepared.failed);
      const after = offsetSink(sink, prepared.steps);
      // Coverage steering (E3.4): where the build's other runs have been and no persona has. Best effort.
      const unreached = explore && build
        ? await mapOfBuild(orgId, build.id)
          .then((m) => (m ? unreachedPaths(m.map, (who) => who !== 'Crawler' && !who.startsWith('Task: ')) : []))
          .catch(() => [])
        : [];
      outcome = await runAgent({
        plan,
        // An exploration decides its own actions on an app nobody scripted, so it acts under the policy
        // as a mission does: nothing is taken to be staging, and leaving the app is leaving its package.
        guard: run.mission_id ? await missionGuard(orgId, run.id, run.mission_id)
          : explore ? runGuard(orgId, run.id, 'unknown', appId) : undefined,
        ...(explore ? {
          explore: {
            persona: { name: String(explore.persona.name ?? 'A user'), about: String(explore.persona.about ?? ''), goal: String(explore.persona.goal ?? '') },
            brief: explore.brief,
            colourFilter: isColourFilter(explore.persona.colourFilter) ? explore.persona.colourFilter : null,
            focus: run.prompt === defaultExplorePrompt(String(explore.persona.name ?? ''), explore.brief) ? null : run.prompt,
            unreached,
          },
        } : {}),
        task: run.prompt,
        secrets,
        profile,
        device,
        sink: after,
        model: ctx.model ?? NO_MODEL,
        modelId: ctx.modelId,
        stepCap: run.step_cap,
        timing: agentTiming(),
        strongModelId: aiStrongModelId() ?? undefined,
        parallelTools: aiParallelTools(),
        appId,
        density,
      });
    }
  } catch (err) {
    const e = err as Error;
    if (err instanceof SetupStopped || err instanceof AccountsUnavailable) {
      outcome = err.outcome;
    } else {
      // Before a session exists this is allocation — no capacity, an unknown build, a region with no
      // devices — and the hub's message says which. After, the device went away under the run.
      outcome = { status: 'error', reason: sessionId ? 'device_lost' : 'no_device', message: e.message.slice(0, 500), steps: 0 };
    }
  }

  // Report the verdict on the session, so it reads like any test's in Runs, flake history and shares.
  // A bug kept as a test (E4.1): `fixed` is a pass; `bug`, the known bug still there, is SKIPPED — an
  // expected failure, which must not turn every build red until someone fixes it.
  const resultStatus = outcome.status === 'passed' || outcome.status === 'fixed' ? 'passed'
    : outcome.status === 'failed' ? 'failed' : outcome.status === 'bug' ? 'skipped' : null;
  if (sessionId && resultStatus) {
    await app.inject({
      method: 'POST',
      url: `/v1/sessions/${sessionId}/result`,
      headers: { authorization: `Bearer ${key.plaintext}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        status: resultStatus,
        name: names.resultName,
        // The agent's own words can repeat what it typed; the failure is shown on shared links too.
        ...(outcome.status === 'failed' ? { failure: redact(outcome.summary, secretsIn(run.prompt)).slice(0, 4000) } : {}),
      }),
    }).catch(() => {});
  }
  if (sessionId) await call('DELETE', `/session/${encodeURIComponent(sessionId)}`).catch(() => {});
  await revokeRunKeys(orgId, run.id);
  // A call that never answered stopped the run; it is counted against the model it was asked of (P0-6).
  if (outcome.status === 'error' && 'reason' in outcome && outcome.reason === 'model_error' && ctx.modelId) {
    modelCalls.inc({ model: modelLabel(ctx.modelId), outcome: 'failed' });
  }
  // Its test accounts go back with its keys, on every way a run ends; the sweeps catch the rest.
  await releaseRunAccounts(orgId, run.id).catch((err) => app.log.warn({ err, aiRun: run.id }, 'ai: test accounts not released; the sweep will'));

  // A pass the model had a hand in is the saved test's route from now on. Best effort: a run that
  // raced another to the same version, or that cannot be replayed for certain, keeps what was there.
  // A run judged by its checks keeps them, and a `fixed` one turns its bugs into guards (E4.1).
  if (run.ai_test_id && (outcome.status === 'passed' || outcome.status === 'bug' || outcome.status === 'fixed')) {
    const judged = 'checks' in outcome && outcome.checks?.length
      ? { verdict: outcome.status as 'passed' | 'bug' | 'fixed', results: outcome.checks } : null;
    await keepRoute(orgId, { id: run.id, ai_test_id: run.ai_test_id, prompt: run.prompt, platform: run.platform }, judged)
      .catch((err) => app.log.warn({ err, aiRun: run.id }, 'ai: the route of a passing run was not kept'));
  }

  if (outcome.status === 'explored') {
    // The same screens under other phones, compared with no model (E3.4) — BEFORE the run reads as
    // ended, so nobody sees it explored without the findings code adds to it. Best effort.
    if (buildId) {
      await crossCheckBuild(orgId, buildId, run.id)
        .catch((err) => app.log.warn({ err, aiRun: run.id }, 'ai: the cross-persona checks failed'));
    }
    // Its findings join the app's bug drafts, or become new ones waiting for a person (E5.2). Best effort.
    await draftRun(orgId, run.id)
      .catch((err) => app.log.warn({ err, aiRun: run.id }, 'ai: the findings were not drafted'));
    await finishRun(orgId, run.id, {
      status: 'explored', stop_reason: outcome.reason, summary: outcome.summary, score: outcome.score, reproduced: outcome.reproduced ?? null,
    });
  } else if ('summary' in outcome) {
    await finishRun(orgId, run.id, { status: outcome.status, summary: outcome.summary, evidence: outcome.evidence,
      checks: outcome.checks ?? null });
  } else {
    await finishRun(orgId, run.id, { status: outcome.status, stop_reason: outcome.reason, summary: outcome.message });
  }
}

/** One answered model call, in the series beside the ledger (ADR-0061 §4). */
function countModelCall(step: { model: string; modelMs?: number | null; usage: { input: number; output: number; cacheRead: number; cacheWrite: number } }): void {
  const model = modelLabel(step.model);
  modelCalls.inc({ model, outcome: 'ok' });
  if (typeof step.modelMs === 'number') modelCallDuration.observe({ model }, step.modelMs / 1000);
  for (const [kind, n] of [['input', step.usage.input], ['output', step.usage.output], ['cache_read', step.usage.cacheRead], ['cache_write', step.usage.cacheWrite]] as const) {
    if (n > 0) modelTokens.inc({ model, kind }, n);
  }
}

/**
 * THE RUN'S TEST ACCOUNTS (ADR-0066): one of each pool its task, and its setup's sign-in test, name.
 * A cancel or a deploy ends the wait; a pool still full at the end of it ends the run, in words.
 */
async function takeAccounts(orgId: string, run: ClaimedRun, ctx: DriveContext): Promise<void> {
  const setupTest = run.setup?.test ?? null;
  const setupPrompt = setupTest ? await withTenant(orgId, async (c) => (await c.query<{ prompt: string }>(
    'SELECT prompt FROM ai_tests WHERE org_id = $1 AND id = $2', [orgId, setupTest])).rows[0]?.prompt ?? '') : '';
  const names = secretNamesIn(`${run.prompt}\n${setupPrompt}`);
  if (!names.length) return;
  const got = await leaseRunAccounts(orgId, run.id, names, {
    shouldStop: async () => ctx.isClosing() || await withTenant(orgId, async (c) => (await c.query<{ cancelled: boolean }>(
      'SELECT (cancel_requested_at IS NOT NULL) AS cancelled FROM ai_runs WHERE org_id = $1 AND id = $2', [orgId, run.id])).rows[0]?.cancelled ?? true),
  });
  if (got.ok) return;
  if (got.reason === 'stopped') {
    throw new AccountsUnavailable({ status: 'error', reason: ctx.isClosing() ? 'interrupted' : 'cancelled',
      message: 'Stopped while it waited for a test account.', steps: 0 });
  }
  const minutes = Math.max(1, Math.round(got.waitedMs / 60_000));
  const message = got.complete
    ? `Every account of the pool ${got.pool} (${got.complete} of ${got.accounts} usable) stayed in use by other runs for ${minutes} min. `
      + 'Add an account to the pool, or run fewer at once.'
    : `The pool ${got.pool} has no account with a value for every name it supplies. Add one in AI testing › Secrets.`;
  throw new AccountsUnavailable({ status: 'error', reason: 'no_account', message, steps: 0 });
}

/**
 * A MISSION'S RUN ACTS UNDER THE ACTION POLICY (ADR-0060). Its environment and its app come from the
 * mission: `staging` only when whoever started it said so, and leaving the app is leaving the
 * mission's package. Cancelling the run (or its mission) withdraws an approval it is waiting on.
 * Every other AI run passes no guard, and acts as it always has.
 */
async function missionGuard(orgId: string, runId: string, missionId: string): Promise<ActionGuard> {
  const m = await withTenant(orgId, async (c) => (await c.query<{ environment: 'staging' | 'unknown'; app_package: string }>(
    'SELECT environment, app_package FROM missions WHERE id = $1', [missionId])).rows[0]);
  return runGuard(orgId, runId, m?.environment ?? 'unknown', m?.app_package ?? null);
}

/** The action policy for one run, on one app. A cancel withdraws an approval it is waiting on. */
function runGuard(orgId: string, runId: string, environment: 'staging' | 'unknown', appId: string | null): ActionGuard {
  return policyGuard({
    orgId, runId, environment, appId, timing: approvalTiming(),
    cancelled: async () => withTenant(orgId, async (c) => (await c.query<{ cancelled: boolean }>(
      'SELECT (cancel_requested_at IS NOT NULL) AS cancelled FROM ai_runs WHERE org_id = $1 AND id = $2', [orgId, runId],
    )).rows[0]?.cancelled ?? true),
  });
}

const isColourFilter = (v: unknown): v is ColourFilter => (COLOUR_FILTERS as readonly unknown[]).includes(v);
