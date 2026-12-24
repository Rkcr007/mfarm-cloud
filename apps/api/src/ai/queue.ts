import { withTenant } from '../db.ts';
import { spendThisMonth } from './budget.ts';
import { ApiError, conflict } from '../http/errors.ts';
import { AI_CURRENCY, AI_PROFILES, estimateInr, isAiProfile, type AiProfile } from './pricing.ts';
import { aiReadiness } from './readiness.ts';
import { aiModelId, type ModelSlot } from './provider.ts';
import { latestPlan } from './plan-store.ts';
import { fleetRegions } from './fleet.ts';
import { EXPLORE_BUDGET, exploreBudget, type Brief } from './explore.ts';
import { CRAWL_BUDGET, CRAWL_MAX_STEPS } from './crawl.ts';
import type { RunSetup } from './setup.ts';

/**
 * PUTTING AN AI RUN IN THE QUEUE — the one writer, whoever asks (ADR-0043).
 *
 * Three doors lead here: a person pressing Run (`POST /v1/ai/runs`), a saved test's Run (C6), and a
 * build upload a saved test is listening for (C7). They must refuse the same way and write the same
 * row, so the budget check lives here and nowhere else — a door that skipped it would be a way to
 * queue runs the org cannot pay for.
 */

export { spendThisMonth } from './budget.ts';

export interface QueueInput {
  prompt: string;
  profile?: string;
  platform?: 'android' | 'ios';
  region?: string | null;
  appRef?: string | null;
  stepCap?: number;
  createdBy?: string | null;
  aiTestId?: string | null;
  trigger?: 'manual' | 'test' | 'upload' | 'mission';
  /** The mission whose execute stage queued it (migration 075): its runs are guarded (ADR-0060). */
  missionId?: string | null;
  /** An exploration (E2.3, migration 079): who explores, as they are now, and on what brief. */
  explore?: { persona: Record<string, unknown>; brief: Brief } | null;
  /** A crawl (E3.3, migration 082): a robot maps the app; `stallCalls` forms it may hand to the model. */
  crawl?: { stallCalls: number } | null;
  /** An exploration's setup (E4.5, migration 084), applied before the persona's first step. */
  setup?: RunSetup | null;
  /** A release check (ADR-0068, migration 093): `screens` sensitive screens, one step each, judged by rule. */
  capture?: { screens: number } | null;
}

/**
 * THE GO / NO-GO A DOOR APPLIES BEFORE IT QUEUES (ADR-0044) — readiness.ts decides, this says what
 * a no means for each kind of asker:
 *
 *   `require` — a person pressed Run. Every check must pass, or the answer is a 503 naming what is
 *               down and when it lifts. Queueing it would only have it fail later, holding a device.
 *   `defer`   — a build was uploaded and nobody is waiting on the page. A model that is down does not
 *               refuse it: it waits in the queue and the runner starts it when the model is back
 *               (runner.ts). Everything else still refuses — no amount of waiting fixes "no devices"
 *               or "no key", and the upload's answer says so.
 */
export interface QueueGate {
  slots: ModelSlot[];
  /** Tests inject a model; then there is no provider to be unhealthy. */
  injected: boolean;
  mode: 'require' | 'defer';
}

/**
 * THE REGION A RUN THAT NAMED NONE WILL USE — found on hardware 2026-09-26.
 *
 * The hub requires a region (Model A: the customer chooses where their devices are). The AI doors
 * made it optional and passed the absence through, so a run queued without one was ACCEPTED and then
 * died at allocation with "A region is required". Worse, the console's Save sends a region only when
 * its picker is shown — which is only when the fleet has more than one — so on a one-region farm every
 * saved test, and every run-on-upload of it, could never run.
 *
 * Resolved at QUEUE time, per run, so a saved test with no region follows the fleet: the farm's
 * `MFARM_DEFAULT_REGION` (the hub's own default), else the one region this org's devices of that
 * platform are in. More than one and none chosen is the caller's decision to make, so it is refused
 * with the list rather than guessed at.
 */
export async function resolveRegion(orgId: string, platform: 'android' | 'ios', asked: string | null | undefined): Promise<string> {
  if (asked) return asked;
  const fallback = (process.env.MFARM_DEFAULT_REGION ?? '').trim() || null;
  // The Fleet's regions, not every row in `devices`: a retired host's or a forgotten phone's region
  // is not one the console offers, so counting it here refused runs the console could not fix (D118).
  const regions = fallback ? [] : await fleetRegions(orgId, platform);
  return pickRegion(platform, asked, fallback, regions);
}

/** The decision itself, pure: what was asked, the farm's default, and the regions the org can see. */
export function pickRegion(platform: 'android' | 'ios', asked: string | null | undefined, fallback: string | null, regions: string[]): string {
  if (asked) return asked;
  if (fallback) return fallback;
  const os = platform === 'ios' ? 'iOS' : 'Android';
  if (regions.length === 1) return regions[0]!;
  if (regions.length === 0) throw new ApiError(400, 'no_region', `This farm has no ${os} devices, so there is nowhere to run this.`);
  throw new ApiError(400, 'region_required', `Choose a region: this farm has ${os} devices in ${regions.join(', ')}.`);
}

/**
 * Queue one run. Throws `ai_budget_exhausted` (409) when the budget cannot pay for a single step, and
 * `ai_not_ready` (503) when the gate says no — with `details.blocking` naming the check and
 * `details.retryAt` when it lifts by itself.
 */
export async function queueAiRun(orgId: string, input: QueueInput, gate?: QueueGate): Promise<string> {
  const profile: AiProfile = isAiProfile(input.profile) ? input.profile : 'flash';
  const spec = AI_PROFILES[profile];
  // An exploration's budget is its brief's (ADR-0064 §3), never more than a map's; a task's is its profile's.
  // A crawl's steps are a robot's, free but for the device's time (E3.3).
  const ceiling = input.crawl ? CRAWL_MAX_STEPS : input.explore ? EXPLORE_BUDGET.map : spec.stepCap;
  const stepCap = input.capture ? Math.max(1, input.capture.screens) : Math.min(input.stepCap ?? (input.crawl ? CRAWL_BUDGET
    : input.explore ? exploreBudget(input.explore.brief) : spec.stepCap), ceiling);
  const platform = input.platform ?? 'android';
  const region = await resolveRegion(orgId, platform, input.region);

  /** A run that replays without a model pays nothing until one takes over, and is asked then. */
  let freeUntilTakeover = false;
  if (gate) {
    const r = await aiReadiness(orgId, { platform, region, slots: gate.slots, injected: gate.injected });
    // A saved test with a route replays it without a model (ADR-0046 phase 2): when the model is all
    // that says no, it is let through — the devices and the budget still decide.
    // So is a crawl: the robot needs no model, and one that is down only leaves its stalled forms unhanded.
    // And since E4.1, a route needs no model configured at all: a farm with no key still runs the bugs
    // it keeps as tests, and a route gone stale ends saying nothing could take over.
    // A release check (ADR-0068) calls no model ever, so neither a model that is down nor none configured stops it.
    const replayable = (input.crawl || input.capture) && (r.blocking === 'model' || r.blocking === 'configured') ? true
      : (r.blocking === 'model' || r.blocking === 'configured') && input.aiTestId
        ? Boolean(await latestPlan(orgId, input.aiTestId, input.prompt, platform))
        : false;
    const blocking = replayable ? (r.checks.devices.ok ? null : 'devices') : r.blocking;
    if (replayable) freeUntilTakeover = true;
    const deferrable = gate.mode === 'defer' && blocking === 'model';
    // Budget keeps its own 409 below, which callers already branch on.
    if (blocking && blocking !== 'budget' && !deferrable) {
      const c = r.checks[blocking];
      throw new ApiError(503, 'ai_not_ready', `${blocking === r.blocking ? r.message : c.message} Nothing was queued.`, {
        blocking, retryAt: c.retryAt ?? null, action: c.action ?? null,
      });
    }
  }

  // Refused up front when the budget cannot pay for even one typical call. A run that would run out
  // part-way is allowed to start and stops cleanly at the call that would overspend.
  // A crawl is let through: its robot is free, and each call it would hand to the model is asked then.
  const { spentInr, budgetInr } = await spendThisMonth(orgId);
  if (!input.crawl && !input.capture && !freeUntilTakeover && spentInr + estimateInr(profile, aiModelId()) > budgetInr) {
    throw conflict('ai_budget_exhausted',
      `This organisation has spent ${AI_CURRENCY}${spentInr} of its ${AI_CURRENCY}${budgetInr} monthly AI budget. `
      + 'Raise the budget or wait for next month.');
  }

  return withTenant(orgId, async (c) => {
    const { rows } = await c.query<{ id: string }>(
      `INSERT INTO ai_runs (org_id, created_by, prompt, profile, platform, region, app_ref, step_cap,
                            ai_test_id, trigger, mission_id, mode, brief, persona, stall_calls, setup, device_settings)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16::jsonb,
               -- A test's phone, as the persona it was kept from set it (E4.1): copied, so an edit later
               -- does not rewrite a run that already happened.
               (SELECT t.device_settings FROM ai_tests t WHERE t.id = $9)) RETURNING id`,
      [orgId, input.createdBy ?? null, input.prompt.trim(), profile, platform,
       region, input.appRef ?? null, stepCap, input.aiTestId ?? null, input.trigger ?? 'manual', input.missionId ?? null,
       input.capture ? 'capture' : input.crawl ? 'crawl' : input.explore ? 'explore' : 'task', input.explore?.brief ?? null,
       input.explore ? JSON.stringify(input.explore.persona) : null, input.crawl ? input.crawl.stallCalls : null,
       input.setup ? JSON.stringify(input.setup) : null],
    );
    return rows[0]!.id;
  });
}

/**
 * C7 — a new build was uploaded; queue every saved test that listens for its package.
 *
 * BEST EFFORT BY DESIGN. The upload has already succeeded and is the customer's to keep; an AI
 * budget that ran out, or a farm with AI switched off, must never turn a good upload into an error.
 * What did and did not start is returned, so the upload's answer can say so.
 */
export async function queueUploadRuns(
  orgId: string,
  build: { id: string; packageName: string },
  gate?: Omit<QueueGate, 'mode'>,
): Promise<{ queued: { aiRunId: string; testId: string; testName: string }[]; skipped: string | null }> {
  const tests = await withTenant(orgId, async (c) => (await c.query<{
    id: string; name: string; prompt: string; profile: string; platform: 'android' | 'ios'; region: string | null;
  }>(
    `SELECT id, name, prompt, profile, platform, region FROM ai_tests
      WHERE org_id = $1 AND run_on_upload AND archived_at IS NULL AND app_package = $2
      ORDER BY created_at`,
    [orgId, build.packageName],
  )).rows);

  const queued: { aiRunId: string; testId: string; testName: string }[] = [];
  for (const t of tests) {
    try {
      const aiRunId = await queueAiRun(orgId, {
        prompt: t.prompt, profile: t.profile, platform: t.platform, region: t.region,
        // The build that was just uploaded, by id — not `@latest`, which a second upload a moment
        // later would silently retarget.
        appRef: build.id, aiTestId: t.id, trigger: 'upload',
      }, gate ? { ...gate, mode: 'defer' } : undefined);
      queued.push({ aiRunId, testId: t.id, testName: t.name });
    } catch (err) {
      const e = err as { code?: string; details?: { blocking?: string } };
      const skipped = e.code === 'ai_budget_exhausted' ? 'budget'
        : e.code === 'region_required' || e.code === 'no_region' ? 'region'
          // `devices` or `configured`: said as the check that failed, so the CLI can name it.
          : e.code === 'ai_not_ready' ? (e.details?.blocking ?? 'error')
            : 'error';
      return { queued, skipped };
    }
  }
  return { queued, skipped: null };
}
