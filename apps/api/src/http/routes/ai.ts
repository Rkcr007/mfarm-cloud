import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { withTenant } from '../../db.ts';
import { loadConfig } from '../../config.ts';
import { requireTenant } from '../server.ts';
import { badRequest, conflict, forbidden, notFound, unavailable } from '../errors.ts';
import { AI_CURRENCY, AI_MARGIN, AI_PROFILES, estimateInr, modelPrice } from '../../ai/pricing.ts';
import { queueAiRun, spendThisMonth } from '../../ai/queue.ts';
import { aiConfigured, aiStepStore, configuredModel } from '../../ai/runner.ts';
import { diagnoseSession, diagnosisJson, DIAGNOSIS_SELECT } from '../../ai/diagnose.ts';
import { exportScript, type ScriptLang, type ExportStep } from '../../ai/export.ts';
import { toEcrTrace, toMaestroFlow } from '../../ai/ecr.ts';
import type { Model } from '../../ai/agent.ts';
import { aiStrongModelId, configuredSlots } from '../../ai/provider.ts';
import { aiReadiness } from '../../ai/readiness.ts';
import { MASK, redact, redactDeep, secretsIn, stripToolMarkup } from '../../ai/secrets.ts';
import type { QueueGate } from '../../ai/queue.ts';
import { refuseUnknownSecrets } from '../../ai/secret-store.ts';
import { diffRoutes, routeOf, type PlanStep, type RecordedStep } from '../../ai/plan.ts';
import { checkFromFinding, isChecks, type CheckResult } from '../../ai/checks.ts';
import { compareBuilds } from '../../ai/compare.ts';
import { mapOfBuild } from '../../ai/screen-map-store.ts';
import { SETUP_SCHEMA, setupJson, setupOf, type RunSetup, type SetupBody } from '../../ai/setup.ts';
import { latestPlan, writePlan } from '../../ai/plan-store.ts';
import { BRIEFS, BRIEFS_WITH_FOCUS, defaultExplorePrompt, isBrief, type Brief } from '../../ai/explore.ts';
import { BUILT_IN_PERSONAS, personaJson } from '../../ai/personas.ts';
import { BENCH_APP, benchScore } from '../../ai/bench.ts';
import { explorerFingerprint } from '../../ai/prompt-fingerprint.ts';
import { runAccounts } from '../../ai/accounts.ts';
import { resolvePersona } from './ai-personas.ts';
import { byEvidence, groupFindings } from '../../ai/findings.ts';
import { CRAWL_MAX_STALL_CALLS, CRAWL_MAX_STEPS, CRAWL_PROMPT, CRAWL_STALL_CALLS } from '../../ai/crawl.ts';

/**
 * `/v1/ai` — AI runs: describe a test in English, a real device does it (ADR-0043, C2–C5).
 *
 * The console's "AI testing" section is built entirely on these, and so is anything a customer
 * scripts. A run is CREATED here and DRIVEN by the runner (`src/ai/runner.ts`); nothing here waits
 * on a device.
 */

/**
 * STARTING A RUN SPENDS THE ORG'S MONEY, so it takes a person or a `full` key.
 *
 * An `automation` key is refused for two reasons that are each sufficient. It is what sits in a CI
 * runner, and ADR-0034 made it the narrow credential. And it is what an AI run itself drives the hub
 * with (ADR-0043 §5), so accepting it here would let a run start runs.
 */
function requireSpender(req: FastifyRequest): { orgId: string; userId: string | null } {
  const { orgId } = requireTenant(req);
  const p = req.principal!;
  if (p.kind === 'tenant' && p.scope !== 'full') {
    throw forbidden('Starting an AI run spends from the monthly AI budget, which an `automation`-scope key '
      + 'cannot do. Use a `full` key, or start it from the console.');
  }
  return { orgId, userId: p.kind === 'user' ? p.userId : null };
}

interface RunRow {
  checks?: unknown;
  setup?: unknown;
  id: string; prompt: string; profile: string; platform: string; region: string | null;
  app_ref: string | null; step_cap: number; status: string; stop_reason: string | null;
  summary: string | null; evidence: string | null; model: string | null; session_id: string | null;
  run_id: string | null; steps: number; cost_inr: string; created_at: Date; started_at: Date | null;
  ended_at: Date | null; cancel_requested_at: Date | null; created_by_email: string | null;
  ai_test_id: string | null; trigger: string; test_name: string | null; plan_version: number | null;
  mission_id: string | null;
  mode: string; brief: string | null; persona: { id?: string; name?: string; settingsText?: string } | null;
  score: number | null; finding_count: number; stall_calls: number | null; model_calls: number | null;
  reproduced: string | null; reproduced_step: number | null;
  prompt_fingerprint?: string | null;
}

const RUN_COLUMNS = `r.id, r.prompt, r.profile, r.platform, r.region, r.app_ref, r.step_cap, r.status,
  r.stop_reason, r.summary, r.evidence, r.model, r.session_id, r.run_id, r.steps, r.cost_inr,
  r.created_at, r.started_at, r.ended_at, r.cancel_requested_at, u.email AS created_by_email,
  r.ai_test_id, r.trigger, r.mission_id, r.mode, r.brief, r.persona, r.score, r.stall_calls, r.checks, r.setup, r.reproduced, r.reproduced_step, r.prompt_fingerprint,
  CASE WHEN r.mode = 'crawl' THEN (SELECT count(*)::int FROM ai_steps st WHERE st.ai_run_id = r.id AND st.input_tokens > 0) END AS model_calls,
  (SELECT count(*)::int FROM ai_findings f WHERE f.ai_run_id = r.id) AS finding_count, (SELECT t.name FROM ai_tests t WHERE t.id = r.ai_test_id) AS test_name,
  (SELECT p.version FROM ai_test_plans p WHERE p.id = r.plan_id) AS plan_version`;

/**
 * A run as the API shows it: the task and everything the agent said about it MASKED (secrets.ts).
 * The whole task is read back only through `GET /v1/ai/runs/:id/prompt` (and a saved test's through
 * `GET /v1/ai/tests/:id/prompt`), by the org that owns it. A task sent back still holding the mask
 * is refused — `refuseMaskedPrompt`.
 */
export function runJson(r: RunRow) {
  const secrets = secretsIn(r.prompt);
  return {
    id: r.id,
    prompt: redact(r.prompt, secrets),
    /** True when values in the task are masked here — the page says so, so nobody thinks it broke. */
    secretsHidden: secrets.length > 0,
    profile: r.profile,
    platform: r.platform,
    region: r.region,
    appRef: r.app_ref,
    stepCap: r.step_cap,
    status: r.status,
    stopReason: r.stop_reason,
    summary: redact(r.summary, secrets),
    evidence: redact(r.evidence, secrets),
    model: r.model,
    /** Which prompt the model was given (P0-6): the benchmark's fingerprint (E5.3). Null when no model was asked. */
    promptFingerprint: r.prompt_fingerprint ?? null,
    sessionId: r.session_id,
    runId: r.run_id,
    steps: r.steps,
    costInr: Number(r.cost_inr),
    createdAt: r.created_at.toISOString(),
    startedAt: r.started_at?.toISOString() ?? null,
    endedAt: r.ended_at?.toISOString() ?? null,
    cancelRequested: r.cancel_requested_at !== null,
    createdBy: r.created_by_email,
    trigger: r.trigger,
    /** The mission whose execute stage queued it (MFarm Arc, migration 075), or null. */
    missionId: r.mission_id,
    test: r.ai_test_id ? { id: r.ai_test_id, name: r.test_name } : null,
    /** The saved route this run replayed (ADR-0046 phase 2), or null: the model drove it from the start. */
    planVersion: r.plan_version ?? null,
    /** `task` (a verdict), `explore` (findings and a score, E2.3) or `crawl` (a robot's map, E3.3). */
    mode: r.mode,
    /** A crawl's: the forms it may hand to the model, and the model calls it has made (the robot's steps are free). */
    crawl: r.mode === 'crawl' ? { stallCalls: r.stall_calls ?? 0, modelCalls: r.model_calls ?? 0 } : null,
    /**
     * Its route's checks and whether each held (E4.1), or null. `observed: 'failed'` is a known bug: the
     * run is `bug` while it still fails, `fixed` once it holds. The texts are the app's, for its owner.
     */
    checks: Array.isArray(r.checks) ? r.checks as CheckResult[] : null,
    /** What was done to the phone before the persona's first step (E4.5); never a file's bytes. */
    setup: setupJson(r.setup as RunSetup | null),
    brief: r.brief,
    /** Who explored, as they were when the run started; null for a task. */
    persona: r.persona ? { id: r.persona.id ?? null, name: r.persona.name ?? null, settingsText: r.persona.settingsText ?? null } : null,
    /** The persona's score out of 10, when it ended the exploration itself. */
    score: r.score,
    /** Findings an exploration reported (E2.4); 0 for a task. */
    findings: r.finding_count ?? 0,
    /**
     * A reproduce brief's answer (E4.2): yes, no or unclear, decided by code from the persona's tries,
     * and the step whose screen decided it. Null for every other run, and while one runs.
     */
    reproduced: r.reproduced ? { answer: r.reproduced, step: r.reproduced_step } : null,
  };
}

export async function readRun(orgId: string, id: string): Promise<RunRow> {
  return withTenant(orgId, async (c) => (await c.query<RunRow>(
    `SELECT ${RUN_COLUMNS} FROM ai_runs r LEFT JOIN users u ON u.id = r.created_by WHERE r.org_id = $1 AND r.id = $2`,
    [orgId, id],
  )).rows[0]!);
}

export interface AiRouteOptions {
  /** Tests inject the model the runner uses, so "is AI configured" answers the same way. */
  aiModel?: Model;
  aiModelId?: string;
}

/** What a door hands the queue so it can refuse a run whose dependencies are down (ADR-0044). */
export function gateFor(opts: AiRouteOptions, mode: QueueGate['mode']): QueueGate {
  return { slots: opts.aiModel ? [] : configuredSlots(), injected: Boolean(opts.aiModel), mode };
}

export async function aiRoutes(app: FastifyInstance, opts: AiRouteOptions): Promise<void> {
  const cfg = loadConfig();
  const store = aiStepStore(cfg.artifactDir);
  const configured = () => aiConfigured({ model: opts.aiModel });

  /**
   * GO / NO-GO FOR STARTING A RUN (ADR-0044): is AI configured, is the model provider answering, can a
   * device of this platform take it, can the budget pay a step. The console polls this while a person
   * is on an AI screen and gates its buttons on it; the doors below apply the same answer, so a button
   * that is enabled is never refused by the server for a reason the page could have shown.
   */
  app.get<{ Querystring: { platform?: string; region?: string } }>('/ai/readiness', {
    schema: {
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          platform: { type: 'string', enum: ['android', 'ios'] },
          region: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  }, async (req) => {
    const { orgId } = requireTenant(req);
    const gate = gateFor(opts, 'require');
    return aiReadiness(orgId, {
      platform: (req.query.platform as 'android' | 'ios' | undefined) ?? 'android',
      region: req.query.region ?? null, slots: gate.slots, injected: gate.injected,
    });
  });

  /**
   * THE PRICE LIST, as the server bills it (ADR-0046 §6). A call is billed from the tokens it used, so
   * what a person is quoted is an ESTIMATE of one typical call on this farm's model — from the same
   * function the budget checks use (`ai/pricing.ts`). The console renders this and never a literal.
   */
  app.get('/ai/pricing', async (req) => {
    const { orgId } = requireTenant(req);
    const model = opts.aiModelId ?? cfg.aiModel;
    return {
      configured: configured(),
      currency: AI_CURRENCY,
      billing: 'measured',
      margin: AI_MARGIN,
      model,
      // False when the farm runs a model `pricing.ts` does not know: it is billed as a known one, not free.
      modelPriceKnown: modelPrice(model).known,
      profiles: Object.fromEntries(Object.entries(AI_PROFILES).map(([k, v]) =>
        [k, { estimateInr: estimateInr(k as keyof typeof AI_PROFILES, model), stepCap: v.stepCap }])),
      diagnoseEstimateInr: estimateInr('diagnose', model),
      budget: await spendThisMonth(orgId),
    };
  });

  app.post<{ Body: {
    prompt?: string; profile?: string; platform?: string; region?: string; appId?: string; stepCap?: number;
    mode?: 'task' | 'explore' | 'crawl'; persona?: string; brief?: string; stallCalls?: number; setup?: SetupBody;
  } }>(
    '/ai/runs',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            prompt: { type: 'string', minLength: 1, maxLength: 4000 },
            mode: { type: 'string', enum: ['task', 'explore', 'crawl'] },
            stallCalls: { type: 'integer', minimum: 0, maximum: CRAWL_MAX_STALL_CALLS },
            persona: { type: 'string', minLength: 1, maxLength: 80 },
            brief: { type: 'string', enum: [...BRIEFS] },
            profile: { type: 'string', enum: ['flash', 'pro'] },
            platform: { type: 'string', enum: ['android', 'ios'] },
            region: { type: 'string', minLength: 1, maxLength: 64 },
            appId: { type: 'string', minLength: 1, maxLength: 300 },
            stepCap: { type: 'integer', minimum: 1, maximum: Math.max(200, CRAWL_MAX_STEPS) },
            setup: SETUP_SCHEMA,
          },
        },
      },
    },
    async (req, reply) => {
      const { orgId, userId } = requireSpender(req);
      // A crawl's robot needs no model (E3.3): it is the one run a farm without one can still start.
      const crawl = req.body.mode === 'crawl' ? crawlOf(req.body, configured()) : null;
      if (!crawl && !configured()) {
        throw unavailable('AI runs are not configured on this farm (no model credential). Nothing was queued.');
      }
      const platform = (req.body.platform as 'android' | 'ios') ?? 'android';
      const explore = req.body.mode === 'explore' ? await exploreOf(orgId, req.body, platform) : null;
      if (!crawl && req.body.stallCalls !== undefined) throw badRequest('stallCalls belongs to a crawl: send mode "crawl" with it.');
      if (!explore && (req.body.persona || req.body.brief)) {
        throw badRequest('persona and brief belong to an exploration: send mode "explore" with them.');
      }
      // What is done to the phone before the persona's first step (E4.5).
      if (!explore && req.body.setup) throw badRequest('setup belongs to an exploration: send mode "explore" with it.');
      const setup = req.body.setup ? setupOf(req.body.setup) : null;
      if (setup?.test) {
        const t = await withTenant(orgId, async (c) => (await c.query<{ id: string; prompt: string; platform: 'android' | 'ios' }>(
          'SELECT id, prompt, platform FROM ai_tests WHERE org_id = $1 AND id = $2 AND archived_at IS NULL', [orgId, uuidParam(setup.test!, 'AI test')],
        )).rows[0]);
        if (!t) throw badRequest('The setup names a saved test this organisation does not have.');
        if (t.platform !== platform || !(await latestPlan(orgId, t.id, t.prompt, platform))) {
          throw badRequest('The setup test has no saved route to replay. Run it once until it passes, so MFARM keeps its route — a setup never calls the AI.');
        }
      }
      const said = req.body.prompt?.trim() ?? '';
      if (!explore && !crawl && !said) throw badRequest('The prompt is empty.');
      const prompt = crawl ? CRAWL_PROMPT : said || defaultExplorePrompt(String(explore!.persona.name), explore!.brief);
      refuseMaskedPrompt(prompt);
      await refuseUnknownSecrets(orgId, prompt);
      const id = await queueAiRun(orgId, {
        prompt, profile: req.body.profile, platform,
        region: req.body.region ?? null, appRef: req.body.appId ?? null, stepCap: req.body.stepCap,
        createdBy: userId, explore, crawl, setup,
      }, gateFor(opts, 'require'));
      const row = await readRun(orgId, id);
      return reply.code(201).send({ aiRun: runJson(row) });
    },
  );

  /**
   * FINDINGS ACROSS RUNS (E2.4): every finding on one build, or of one run, evidence first, with the
   * duplicate groups across personas computed as it is read (`groupFindings`).
   */
  app.get<{ Querystring: { build?: string; run?: string } }>(
    '/ai/findings',
    { schema: { querystring: { type: 'object', additionalProperties: false, properties: {
      build: { type: 'string', minLength: 1, maxLength: 64 }, run: { type: 'string', minLength: 1, maxLength: 64 },
    } } } },
    async (req) => {
      const { orgId } = requireTenant(req);
      const { build, run } = req.query;
      if (!build === !run) throw badRequest('Say whose findings: build=<app build id> or run=<AI run id>, one of them.');
      const id = uuidParam(build ?? run!);
      const rows = await withTenant(orgId, async (c) => (await c.query<FindingRow>(
        `SELECT ${FINDING_COLUMNS} FROM ai_findings f JOIN ai_runs r ON r.id = f.ai_run_id
           LEFT JOIN ai_steps s ON s.ai_run_id = f.ai_run_id AND s.n = f.step_n
          WHERE f.org_id = $1 AND ${build ? 'f.app_build_id' : 'f.ai_run_id'} = $2
          ORDER BY f.created_at, f.step_n LIMIT 1000`, [orgId, id],
      )).rows);
      const findings = rows.map(findingJson);
      const groups = groupFindings(findings.map((f) => ({ id: f.id, title: f.title, screen: f.screen })));
      const byId = new Map(findings.map((f) => [f.id, f]));
      return {
        findings: [...findings].sort(byEvidence),
        // Each group led by its best-evidenced finding, and the groups in that order too.
        groups: groups.map((g) => {
          const members = g.members.map((m) => byId.get(m)!).sort(byEvidence);
          return { id: g.id, lead: members[0]!.id, members: members.map((m) => m.id),
            personas: [...new Set(members.map((m) => m.persona).filter(Boolean))], maybe: g.maybe,
            evidence: members[0]!.evidence, severity: members[0]!.severity };
        }).sort((a, b) => byEvidence(byId.get(a.lead)!, byId.get(b.lead)!)),
      };
    },
  );

  /**
   * TWO BUILDS, THE SAME PERSONAS (E4.3): each persona's newest exploration of each build — status,
   * score, findings, screens reached — and every problem marked new, gone or on both (`compare.ts`).
   * No model: the explorations already ran.
   */
  app.get<{ Querystring: { build?: string; base?: string } }>('/ai/compare', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: {
      build: { type: 'string', minLength: 1, maxLength: 64 }, base: { type: 'string', minLength: 1, maxLength: 64 },
    } } },
  }, async (req) => {
    const { orgId } = requireTenant(req);
    const build = uuidParam(req.query.build ?? '', 'build');
    const base = uuidParam(req.query.base ?? '', 'base');
    if (build === base) throw badRequest('Compare a build with another one.');
    const [head, before] = [await mapOfBuild(orgId, build), await mapOfBuild(orgId, base)];
    if (!head || !before) throw notFound('App build');
    if (head.pkg !== before.pkg) throw badRequest(`Those are two apps (${before.pkg}, ${head.pkg}): compare two builds of one.`);
    const { runs, rows } = await withTenant(orgId, async (c) => {
      const runs = (await c.query<{ id: string; build: string; persona: { name?: string } | null; status: string; score: number | null;
        created_at: Date; findings: number }>(
        `SELECT r.id, s.app_build_id AS build, r.persona, r.status, r.score, r.created_at,
                (SELECT count(*)::int FROM ai_findings f WHERE f.ai_run_id = r.id) AS findings
           FROM ai_runs r JOIN sessions s ON s.id = r.session_id
          WHERE r.org_id = $1 AND r.mode = 'explore' AND s.app_build_id = ANY($2::uuid[])
          ORDER BY r.created_at LIMIT 500`, [orgId, [base, build]],
      )).rows;
      const rows = (await c.query<FindingRow>(
        `SELECT ${FINDING_COLUMNS} FROM ai_findings f JOIN ai_runs r ON r.id = f.ai_run_id
           LEFT JOIN ai_steps s ON s.ai_run_id = f.ai_run_id AND s.n = f.step_n
          WHERE f.org_id = $1 AND f.app_build_id = ANY($2::uuid[]) ORDER BY f.created_at, f.step_n LIMIT 2000`, [orgId, [base, build]],
      )).rows;
      return { runs, rows };
    });
    // Screens a run reached: its lane through the build's map.
    const reached = new Map<string, number>();
    for (const m of [head, before]) for (const l of m.map.lanes) reached.set(l.runId, new Set(l.path).size);
    const findings = rows.map(findingJson);
    const cmp = compareBuilds(base, build,
      runs.map((r) => ({ id: r.id, build: r.build, persona: String(r.persona?.name ?? 'A persona'), status: r.status, score: r.score,
        findings: r.findings, screens: reached.get(r.id) ?? 0, createdAt: r.created_at.toISOString() })),
      findings.map((f) => ({ id: f.id, run: f.aiRunId, build: f.buildId!, title: f.title, screen: f.screen, persona: f.persona, check: f.check })));
    const kept = new Set(cmp.groups.flatMap((g) => [...g.base, ...g.build]));
    return { build, base, appPackage: head.pkg, ...cmp, findings: findings.filter((f) => kept.has(f.id)) };
  });

  /**
   * THE BENCHMARK, SCORED (E0.3 → E5.3, `ai/bench.ts`): on a build of the planted-bug app, every
   * finding against the answer key — recall, each planted bug found and by what, each one missed, and
   * the findings that match nothing planted — for the build, and for each exploration of it.
   */
  app.get<{ Querystring: { build?: string } }>('/ai/bench', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { build: { type: 'string', minLength: 1, maxLength: 64 } } } },
  }, async (req) => {
    const { orgId } = requireTenant(req);
    const build = uuidParam(req.query.build ?? '', 'build');
    const { pkg, runs, rows } = await withTenant(orgId, async (c) => {
      const pkg = (await c.query<{ package_name: string }>('SELECT package_name FROM app_builds WHERE org_id = $1 AND id = $2', [orgId, build])).rows[0]?.package_name;
      if (!pkg || pkg !== BENCH_APP) return { pkg, runs: [], rows: [] };
      const runs = (await c.query<{ id: string; persona: { name?: string } | null; status: string; mode: string; created_at: Date }>(
        `SELECT r.id, r.persona, r.status, r.mode, r.created_at FROM ai_runs r JOIN sessions s ON s.id = r.session_id
          WHERE r.org_id = $1 AND s.app_build_id = $2 AND r.mode IN ('explore', 'crawl') ORDER BY r.created_at LIMIT 500`, [orgId, build])).rows;
      const rows = (await c.query<{ id: string; ai_run_id: string; title: string; expected: string | null; actual: string | null }>(
        'SELECT id, ai_run_id, title, expected, actual FROM ai_findings WHERE org_id = $1 AND app_build_id = $2 ORDER BY created_at LIMIT 2000',
        [orgId, build])).rows;
      return { pkg, runs, rows };
    });
    if (!pkg) throw notFound('App build');
    if (pkg !== BENCH_APP) throw badRequest(`Only a build of the benchmark app (${BENCH_APP}) has an answer key; this is ${pkg}.`);
    const findings = rows.map((f) => ({ id: f.id, run: f.ai_run_id, title: f.title, expected: f.expected, actual: f.actual }));
    return {
      build, app: pkg, ...benchScore(findings),
      // Which prompt and model this score is of (E5.3): `deploy/bench-gate.mjs` refuses a score of another prompt.
      promptFingerprint: explorerFingerprint(), model: opts.aiModelId ?? cfg.aiModel,
      // The screen is not checked here: a finding knows its screen by signature, the key by title.
      screenChecked: false,
      runs: runs.map((r) => {
        const own = benchScore(findings.filter((f) => f.run === r.id));
        return { aiRunId: r.id, persona: r.persona?.name ?? null, mode: r.mode, status: r.status, recall: own.recall, found: own.found,
          findings: findings.filter((f) => f.run === r.id).length };
      }),
    };
  });

  /**
   * EVERY MODEL CALL OF A RUN, TRACED (Arc P0-6, #295; ADR-0067): which model answered, with which
   * prompt, what it read and wrote, what it cost and how long it was waited on. A call answered by
   * neither the run's model nor the farm's strong model is a FALLBACK (ADR-0044), and says so.
   * Rule and replay steps called no model and are not here. Numbers only: nothing the model said.
   */
  app.get<{ Params: { id: string } }>('/ai/runs/:id/trace', async (req) => {
    const { orgId } = requireTenant(req);
    const id = uuidParam(req.params.id);
    const { run, calls } = await withTenant(orgId, async (c) => {
      const run = (await c.query<{ id: string; model: string | null; prompt_fingerprint: string | null; status: string }>(
        'SELECT id, model, prompt_fingerprint, status FROM ai_runs WHERE org_id = $1 AND id = $2', [orgId, id])).rows[0];
      if (!run) return { run: null, calls: [] };
      const calls = (await c.query<{
        n: number; phase: string; model: string; input_tokens: number; output_tokens: number; cache_read_tokens: number;
        cache_write_tokens: number; price_inr: string; model_ms: number | null; started_at: Date;
      }>(
        `SELECT n, phase, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, price_inr, model_ms, started_at
           FROM ai_steps WHERE org_id = $1 AND ai_run_id = $2
            AND (input_tokens > 0 OR output_tokens > 0 OR model_ms IS NOT NULL) ORDER BY n`, [orgId, id])).rows;
      return { run, calls };
    });
    if (!run) throw notFound('AI run');
    const strong = aiStrongModelId();
    const expected = new Set([run.model, strong].filter((m): m is string => Boolean(m)));
    const list = calls.map((s) => ({
      step: s.n, phase: s.phase, model: s.model, fallback: !expected.has(s.model),
      inputTokens: s.input_tokens, outputTokens: s.output_tokens, cacheReadTokens: s.cache_read_tokens, cacheWriteTokens: s.cache_write_tokens,
      priceInr: Number(s.price_inr), modelMs: s.model_ms, startedAt: s.started_at.toISOString(),
    }));
    const sum = (k: 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'priceInr') => list.reduce((t, x) => t + x[k], 0);
    const timed = list.filter((x) => typeof x.modelMs === 'number');
    return {
      aiRunId: run.id, status: run.status, model: run.model, strongModel: strong, promptFingerprint: run.prompt_fingerprint,
      calls: list,
      totals: {
        calls: list.length, fallbacks: list.filter((x) => x.fallback).length,
        inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), cacheReadTokens: sum('cacheReadTokens'), cacheWriteTokens: sum('cacheWriteTokens'),
        priceInr: Math.round(sum('priceInr') * 100) / 100,
        // Over the calls that were timed: steps recorded before migration 092 have no latency.
        modelMs: timed.reduce((t, x) => t + (x.modelMs ?? 0), 0), timedCalls: timed.length,
      },
    };
  });

  app.get<{ Querystring: { limit?: number } }>(
    '/ai/runs',
    { schema: { querystring: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 200 } } } } },
    async (req) => {
      const { orgId } = requireTenant(req);
      const rows = await withTenant(orgId, async (c) => (await c.query<RunRow>(
        `SELECT ${RUN_COLUMNS} FROM ai_runs r LEFT JOIN users u ON u.id = r.created_by
          WHERE r.org_id = $1 ORDER BY r.created_at DESC LIMIT $2`,
        [orgId, req.query.limit ?? 50],
      )).rows);
      return { aiRuns: rows.map(runJson) };
    },
  );

  app.get<{ Params: { id: string } }>('/ai/runs/:id', async (req) => {
    const { orgId } = requireTenant(req);
    const id = uuidParam(req.params.id);
    return withTenant(orgId, async (c) => {
      const run = (await c.query<RunRow>(
        `SELECT ${RUN_COLUMNS} FROM ai_runs r LEFT JOIN users u ON u.id = r.created_by
          WHERE r.org_id = $1 AND r.id = $2`, [orgId, id],
      )).rows[0];
      if (!run) throw notFound('AI run');
      const steps = (await c.query<{
        n: number; phase: string; thought: string | null; action: unknown; result: string | null;
        screenshot_sha256: string | null; element_count: number | null; price_inr: string;
        input_tokens: number; output_tokens: number; started_at: Date; duration_ms: number; model: string;
        signals: unknown; model_ms: number | null;
      }>(
        `SELECT n, phase, thought, action, result, screenshot_sha256, element_count, price_inr,
                input_tokens, output_tokens, started_at, duration_ms, model, signals, model_ms
           FROM ai_steps WHERE org_id = $1 AND ai_run_id = $2 ORDER BY n`, [orgId, id],
      )).rows;
      // What the agent said and typed, masked with the task's own secrets: a model repeats what it
      // was told, and a type_text step carries the value itself.
      const secrets = secretsIn(run.prompt);
      // The route this run KEPT (ADR-0046 phase 2), and — when it repaired one it replayed — what changed.
      const kept = (await c.query<{ version: number; steps: PlanStep[] }>(
        'SELECT version, steps FROM ai_test_plans WHERE org_id = $1 AND source_run_id = $2 ORDER BY version DESC LIMIT 1',
        [orgId, id],
      )).rows[0] ?? null;
      const replayed = kept ? (await c.query<{ steps: PlanStep[] }>(
        `SELECT p.steps FROM ai_test_plans p JOIN ai_runs r ON r.plan_id = p.id WHERE r.org_id = $1 AND r.id = $2`,
        [orgId, id],
      )).rows[0] ?? null : null;
      const routeChanges = kept && replayed
        ? diffRoutes(replayed.steps, kept.steps).map((ch) => ({
            ...ch, before: redact(ch.before, secrets), after: redact(ch.after, secrets),
          }))
        : null;
      const found = (await c.query<FindingRow>(
        `SELECT ${FINDING_COLUMNS} FROM ai_findings f JOIN ai_runs r ON r.id = f.ai_run_id
           LEFT JOIN ai_steps s ON s.ai_run_id = f.ai_run_id AND s.n = f.step_n
          WHERE f.org_id = $1 AND f.ai_run_id = $2`, [orgId, id],
      )).rows;
      return {
        /** What an exploration found (E2.4), evidence first and severity second; [] for a task. */
        findings: found.map(findingJson).sort(byEvidence),
        /** The route version this run kept for its saved test, or null. */
        routeKept: kept?.version ?? null,
        /** What its repair of the replayed route changed, step by step; null when it repaired none. */
        routeChanges,
        /** The test accounts it leased, by label: which account a failure happened in, never what is in it (ADR-0066). */
        testAccounts: await runAccounts(orgId, run.id, c),
        aiRun: runJson(run),
        steps: steps.map((s) => ({
          n: s.n,
          phase: s.phase,
          thought: redact(stripToolMarkup(s.thought), secrets),
          action: redactDeep(s.action, secrets),
          result: redact(s.result, secrets),
          screenshotUrl: s.screenshot_sha256 ? `/v1/ai/runs/${id}/steps/${s.n}/screenshot` : null,
          elementCount: s.element_count,
          priceInr: Number(s.price_inr),
          tokens: { input: s.input_tokens, output: s.output_tokens },
          // Who took the step: a model's id, `replay` (a saved route, no model) or `rule` (a prompt
          // answered without asking one) — ADR-0046.
          by: s.model,
          startedAt: s.started_at.toISOString(),
          durationMs: s.duration_ms,
          /** The model call's own latency, on the step that carried it (P0-6); null otherwise. */
          modelMs: s.model_ms,
          // What the screen showed without a model (ADR-0064 §4): signature, novelty, a11y, crash. Null
          // on steps recorded before migration 076. Element names in it are the app's, masked the same way.
          signals: redactDeep(s.signals ?? null, secrets),
        })),
      };
    });
  });

  /**
   * THE WHOLE TASK, secrets included — for the owner's own edit box ("Run again"), and nowhere else.
   * Everything that SHOWS a run masks it (secrets.ts); this is the one read that must not, or a run
   * copied back into the form would type "••••" into the app.
   */
  app.get<{ Params: { id: string } }>('/ai/runs/:id/prompt', async (req) => {
    const { orgId } = requireSpender(req);
    const id = uuidParam(req.params.id);
    const row = await withTenant(orgId, async (c) => (await c.query<{ prompt: string }>(
      'SELECT prompt FROM ai_runs WHERE org_id = $1 AND id = $2', [orgId, id])).rows[0]);
    if (!row) throw notFound('AI run');
    return { prompt: row.prompt };
  });

  app.get<{ Params: { id: string; n: string } }>('/ai/runs/:id/steps/:n/screenshot', async (req, reply) => {
    const { orgId } = requireTenant(req);
    const id = uuidParam(req.params.id);
    const n = Number(req.params.n);
    if (!Number.isInteger(n) || n < 1) throw notFound('Step');
    const sha = await withTenant(orgId, async (c) => (await c.query<{ screenshot_sha256: string | null }>(
      'SELECT screenshot_sha256 FROM ai_steps WHERE org_id = $1 AND ai_run_id = $2 AND n = $3', [orgId, id, n],
    )).rows[0]?.screenshot_sha256);
    if (!sha) throw notFound('Screenshot');
    const path = store.pathFor(sha);
    const st = await stat(path).catch(() => null);
    if (!st) throw notFound('Screenshot');
    return reply
      .type('image/png')
      .header('content-length', st.size)
      // Content-addressed and tenant-checked above: the bytes never change, the permission might.
      .header('cache-control', 'private, max-age=86400, immutable')
      .send(createReadStream(path));
  });

  /**
   * C9 — the run as a WebdriverIO or pytest script, from the locators its steps recorded; or (E4.6)
   * as an Explore-Compile-Replay trace (`ecr`, JSON) or the Maestro flow it compiles to (`maestro`).
   *
   * `origin` is where the CONSOLE is served from, sent by the console, because this farm has no
   * configured public URL and behind its proxy this process sees plain HTTP on an internal host —
   * a script pointing there would not reach the hub. Only an http(s) origin is accepted; anything
   * else falls back to this request's host.
   */
  app.get<{ Params: { id: string }; Querystring: { lang?: string; origin?: string } }>('/ai/runs/:id/script', {
    schema: {
      querystring: {
        type: 'object', additionalProperties: false,
        properties: { lang: { type: 'string', enum: ['webdriverio', 'python', 'ecr', 'maestro'] }, origin: { type: 'string', maxLength: 300 } },
      },
    },
  }, async (req, reply) => {
    const { orgId } = requireTenant(req);
    const id = uuidParam(req.params.id);
    const asked = req.query.lang ?? 'webdriverio';
    const lang: ScriptLang = asked === 'python' ? 'python' : 'webdriverio';
    let origin = `https://${req.headers.host ?? 'localhost'}`;
    try {
      const u = new URL(req.query.origin ?? '');
      if (u.protocol === 'https:' || u.protocol === 'http:') origin = u.origin;
    } catch { /* keep the default */ }
    const { run, steps, pkg } = await withTenant(orgId, async (c) => {
      const run = (await c.query<RunRow>(
        `SELECT ${RUN_COLUMNS} FROM ai_runs r LEFT JOIN users u ON u.id = r.created_by WHERE r.org_id = $1 AND r.id = $2`,
        [orgId, id],
      )).rows[0];
      if (!run) throw notFound('AI run');
      const steps = (await c.query<ExportStep>(
        'SELECT n, phase, action, result FROM ai_steps WHERE org_id = $1 AND ai_run_id = $2 ORDER BY n', [orgId, id],
      )).rows;
      const pkg = (await c.query<{ package_name: string }>(
        `SELECT b.package_name FROM sessions s JOIN app_builds b ON b.id = s.app_build_id WHERE s.org_id = $1 AND s.id = $2`,
        [orgId, run.session_id])).rows[0]?.package_name ?? null;
      return { run, steps, pkg };
    });
    if (asked === 'ecr' || asked === 'maestro') {
      // A mobile trace starts by launching its app: a run on no uploaded app has nothing to name.
      const appPackage = pkg ?? (run.app_ref && /^[A-Za-z0-9._-]+$/.test(run.app_ref.split('@')[0]!) ? run.app_ref.split('@')[0]! : null);
      if (!appPackage) throw badRequest('This run was not on an app MFARM installed, so a trace has no app to launch. Export it as a script instead.');
      const exportRun = { id: run.id, prompt: run.prompt, platform: run.platform === 'ios' ? 'ios' as const : 'android' as const,
        region: run.region, appRef: run.app_ref, status: run.status, summary: run.summary, evidence: run.evidence };
      const { trace, dropped } = toEcrTrace(exportRun, steps, {
        persona: run.mode === 'explore' ? run.persona as never : null, appPackage,
        task: redact(run.prompt, secretsIn(run.prompt)) ?? '', startedAt: run.started_at, model: run.model,
      });
      const base = `mfarm-ai-${run.id.slice(0, 8)}`;
      return asked === 'ecr'
        ? reply.type('application/json; charset=utf-8').header('content-disposition', `attachment; filename="${base}.trace.json"`)
          .send(`${JSON.stringify(trace, null, 2)}\n`)
        : reply.type('text/yaml; charset=utf-8').header('content-disposition', `attachment; filename="${base}.flow.yaml"`)
          .send(toMaestroFlow(trace, dropped));
    }
    const text = exportScript(lang, {
      id: run.id, prompt: run.prompt, platform: run.platform === 'ios' ? 'ios' : 'android', region: run.region,
      appRef: run.app_ref, status: run.status, summary: run.summary, evidence: run.evidence,
    }, steps, origin);
    const file = `mfarm-ai-${run.id.slice(0, 8)}.${lang === 'python' ? 'py' : 'ts'}`;
    return reply
      .type('text/plain; charset=utf-8')
      .header('content-disposition', `attachment; filename="${file}"`)
      .send(text);
  });

  /**
   * C8 — explain a failed session. One billed model call; kept, so asking again shows the answer
   * already paid for (`GET`) rather than buying a second one. `POST` always buys a fresh one — that is
   * what a person pressing "Explain again" after new evidence arrived is asking for.
   */
  app.post<{ Body: { sessionId: string } }>('/ai/diagnoses', {
    schema: {
      body: {
        type: 'object', required: ['sessionId'], additionalProperties: false,
        properties: { sessionId: { type: 'string', minLength: 36, maxLength: 36 } },
      },
    },
  }, async (req, reply) => {
    const { orgId, userId } = requireSpender(req);
    const sessionId = uuidParam(req.body.sessionId, 'Session');
    const model = opts.aiModel ?? configuredModel();
    const d = await diagnoseSession(orgId, sessionId, {
      model, modelId: opts.aiModelId ?? cfg.aiModel, artifactDir: cfg.artifactDir, createdBy: userId,
    });
    return reply.code(201).send({ diagnosis: d });
  });

  app.get<{ Querystring: { sessionId: string } }>('/ai/diagnoses', {
    schema: { querystring: { type: 'object', required: ['sessionId'], properties: { sessionId: { type: 'string' } } } },
  }, async (req) => {
    const { orgId } = requireTenant(req);
    const sessionId = uuidParam(req.query.sessionId, 'Session');
    const rows = await withTenant(orgId, async (c) => (await c.query(
      `${DIAGNOSIS_SELECT} WHERE d.org_id = $1 AND d.session_id = $2 ORDER BY d.created_at DESC LIMIT 10`,
      [orgId, sessionId],
    )).rows);
    return { diagnoses: rows.map((r) => diagnosisJson(r as Parameters<typeof diagnosisJson>[0])) };
  });

  /**
   * Cancel. A queued run ends now; a running one stops before its next step — the step in flight
   * finishes and is billed, because the model call has already been paid for.
   */
  app.post<{ Params: { id: string } }>('/ai/runs/:id/cancel', async (req) => {
    const { orgId } = requireTenant(req);
    const id = uuidParam(req.params.id);
    const row = await withTenant(orgId, async (c) => {
      const { rows } = await c.query<{ status: string }>(
        `UPDATE ai_runs SET
            status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE status END,
            ended_at = CASE WHEN status = 'queued' THEN now() ELSE ended_at END,
            stop_reason = CASE WHEN status = 'queued' THEN 'cancelled' ELSE stop_reason END,
            cancel_requested_at = COALESCE(cancel_requested_at, now())
          WHERE org_id = $1 AND id = $2 AND status IN ('queued', 'running')
          RETURNING status`, [orgId, id],
      );
      if (rows[0]) return rows[0];
      const exists = await c.query('SELECT status FROM ai_runs WHERE org_id = $1 AND id = $2', [orgId, id]);
      if (!exists.rows[0]) throw notFound('AI run');
      return exists.rows[0] as { status: string };
    });
    return { status: row.status };
  });
}

// ---------------------------------------------------------------- saved tests (C6, C7)

interface TestRow {
  id: string; name: string; prompt: string; profile: string; platform: string; region: string | null;
  app_package: string | null; run_on_upload: boolean; replay: boolean; created_at: Date; updated_at: Date;
  created_by_email: string | null;
  recent: { id: string; status: string; at: string }[] | null;
  route_version: number | null;
  device_settings: Record<string, unknown> | null;
  route_checks: unknown;
}

function testJson(t: TestRow) {
  return {
    // Masked like a run's task: a saved test is listed on the same page, to the same people.
    id: t.id, name: t.name, prompt: redact(t.prompt, secretsIn(t.prompt)), secretsHidden: secretsIn(t.prompt).length > 0,
    profile: t.profile, platform: t.platform,
    region: t.region, appPackage: t.app_package, runOnUpload: t.run_on_upload,
    /** False: every run is driven by the AI from its first step — an exploratory test (ADR-0046, 066). */
    replay: t.replay,
    createdAt: t.created_at.toISOString(), updatedAt: t.updated_at.toISOString(),
    createdBy: t.created_by_email,
    // Newest first — a saved test's history is the question "has this been passing?".
    recent: t.recent ?? [],
    /**
     * The route its next run replays without AI (ADR-0046 phase 2), or null: the model drives it. Such a
     * test can run while the model provider is down — the console keeps its Run button.
     */
    routeVersion: t.route_version ?? null,
    /** The phone it runs on, as the persona it was kept from set it (E4.1); null: the phone as it came. */
    deviceSettings: t.device_settings ?? null,
    /** What its route checks at its end (E4.1): a known bug (`observed: 'failed'`) or a guard. */
    checks: isChecks(t.route_checks) ? t.route_checks.map(({ kind, text, observed }) => ({ kind, text, observed })) : [],
  };
}

const TEST_SELECT = `SELECT t.id, t.name, t.prompt, t.profile, t.platform, t.region, t.app_package, t.run_on_upload, t.replay,
       t.created_at, t.updated_at, u.email AS created_by_email,
       (SELECT json_agg(json_build_object('id', r.id, 'status', r.status, 'at', r.created_at) ORDER BY r.created_at DESC)
          FROM (SELECT id, status, created_at FROM ai_runs WHERE ai_test_id = t.id
                 ORDER BY created_at DESC LIMIT 10) r) AS recent,
       (SELECT max(p.version) FROM ai_test_plans p
         WHERE p.ai_test_id = t.id AND p.platform = t.platform
           AND p.prompt_sha256 = encode(sha256(convert_to(t.prompt, 'UTF8')), 'hex')) AS route_version,
       t.device_settings,
       (SELECT p.checks FROM ai_test_plans p
         WHERE p.ai_test_id = t.id AND p.platform = t.platform
           AND p.prompt_sha256 = encode(sha256(convert_to(t.prompt, 'UTF8')), 'hex')
         ORDER BY p.version DESC LIMIT 1) AS route_checks
  FROM ai_tests t LEFT JOIN users u ON u.id = t.created_by`;

const TEST_BODY = {
  name: { type: 'string', minLength: 1, maxLength: 120 },
  prompt: { type: 'string', minLength: 1, maxLength: 4000 },
  profile: { type: 'string', enum: ['flash', 'pro'] },
  platform: { type: 'string', enum: ['android', 'ios'] },
  region: { type: ['string', 'null'], minLength: 1, maxLength: 64 },
  appPackage: { type: ['string', 'null'], minLength: 1, maxLength: 255 },
  runOnUpload: { type: 'boolean' },
  replay: { type: 'boolean' },
} as const;

type TestBody = {
  name?: string; prompt?: string; profile?: string; platform?: string; region?: string | null;
  appPackage?: string | null; runOnUpload?: boolean; replay?: boolean;
};

/**
 * A TASK THAT STILL HOLDS THE MASK IS REFUSED, wherever a task is written (2026-09-27).
 *
 * The console shows a task's secrets as `••••` (secrets.ts), and reads the real values back before
 * anything is edited or run again. If that read-back is skipped — an older tab, a copy and paste from
 * the run page — the mask itself would be saved, and the agent would type four bullets into a PIN
 * field and report the app broken. Refused at the door instead, with the reason.
 */
function refuseMaskedPrompt(prompt: string): string {
  if (prompt.includes(MASK)) {
    throw badRequest(`The task contains ${MASK} where a hidden value was shown. Type the value again — `
      + 'the agent would otherwise type the dots themselves.');
  }
  return prompt;
}

/** Postgres' refusals, as the sentences a person can act on. */
function testWriteError(err: unknown): never {
  const e = err as { code?: string; constraint?: string };
  if (e.code === '23505') throw conflict('ai_test_name_taken', 'A saved AI test already has that name.');
  if (e.constraint === 'ai_tests_upload_needs_package') {
    throw badRequest('Running on every upload needs the app package this test is about.');
  }
  throw err;
}

export async function aiTestRoutes(app: FastifyInstance, opts: AiRouteOptions): Promise<void> {
  const configured = () => aiConfigured({ model: opts.aiModel });

  app.get('/ai/tests', async (req) => {
    const { orgId } = requireTenant(req);
    const rows = await withTenant(orgId, async (c) => (await c.query<TestRow>(
      `${TEST_SELECT} WHERE t.org_id = $1 AND t.archived_at IS NULL ORDER BY lower(t.name)`, [orgId],
    )).rows);
    return { aiTests: rows.map(testJson) };
  });

  app.post<{ Body: TestBody }>('/ai/tests', {
    schema: { body: { type: 'object', required: ['name', 'prompt'], additionalProperties: false, properties: TEST_BODY } },
  }, async (req, reply) => {
    const { orgId, userId } = requireSpender(req);
    const b = req.body;
    refuseMaskedPrompt(b.prompt!);
    await refuseUnknownSecrets(orgId, b.prompt!);
    const id = await withTenant(orgId, async (c) => (await c.query<{ id: string }>(
      `INSERT INTO ai_tests (org_id, created_by, name, prompt, profile, platform, region, app_package, run_on_upload, replay)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [orgId, userId, b.name!.trim(), b.prompt!.trim(), b.profile ?? 'flash', b.platform ?? 'android',
       b.region ?? null, b.appPackage?.trim() || null, b.runOnUpload ?? false, b.replay ?? true],
    )).rows[0]!.id).catch(testWriteError);
    const row = await withTenant(orgId, async (c) =>
      (await c.query<TestRow>(`${TEST_SELECT} WHERE t.org_id = $1 AND t.id = $2`, [orgId, id])).rows[0]!);
    return reply.code(201).send({ aiTest: testJson(row) });
  });

  /**
   * A FINDING KEPT AS A TEST (E4.1). Its route is the exploration's steps up to the one that saw it;
   * its check, what the finding saw (“Pantry” still on the screen), marked as the known bug; its phone,
   * the persona's. Every run of it then ends `bug` while the bug is there and `fixed` once it is gone
   * — with no model, unless the app changed enough that the route needs repairing. Asked twice for
   * one finding, it answers with the test it already made.
   */
  app.post<{ Params: { id: string } }>('/ai/findings/:id/test', async (req, reply) => {
    const { orgId, userId } = requireSpender(req);
    const id = uuidParam(req.params.id, 'finding');
    const made = await withTenant(orgId, async (c) => {
      const f = (await c.query<{
        id: string; ai_run_id: string; step_n: number; title: string; evidence: string; evidence_detail: string; actual: string;
        platform: 'android' | 'ios'; region: string | null; persona: { settings?: Record<string, unknown> } | null; pkg: string | null;
      }>(
        `SELECT f.id, f.ai_run_id, f.step_n, f.title, f.evidence, f.evidence_detail, f.actual,
                r.platform, r.region, r.persona, b.package_name AS pkg
           FROM ai_findings f JOIN ai_runs r ON r.id = f.ai_run_id
           LEFT JOIN sessions s ON s.id = r.session_id LEFT JOIN app_builds b ON b.id = s.app_build_id
          WHERE f.org_id = $1 AND f.id = $2`, [orgId, id],
      )).rows[0];
      if (!f) throw notFound('finding');
      const already = (await c.query<{ id: string }>(
        `SELECT t.id FROM ai_tests t JOIN ai_test_plans p ON p.ai_test_id = t.id
          WHERE t.org_id = $1 AND t.archived_at IS NULL AND p.checks @> $2::jsonb
          ORDER BY t.created_at LIMIT 1`, [orgId, JSON.stringify([{ finding: f.id }])],
      )).rows[0];
      if (already) return { id: already.id, created: false };
      const check = checkFromFinding(f);
      if (!check) {
        throw badRequest('This finding names no text on its screen, so there is nothing a check can look for. '
          + 'Findings that quote what the screen showed, or that MFARM measured (text left in English, cut off), can be kept as tests.');
      }
      if (!f.pkg) throw badRequest('The run that found this had no app installed, so a test has no app to launch.');
      const steps = (await c.query<RecordedStep>(
        'SELECT action, result, model FROM ai_steps WHERE org_id = $1 AND ai_run_id = $2 AND n < $3 ORDER BY n',
        [orgId, f.ai_run_id, f.step_n],
      )).rows;
      const route = routeOf(steps);
      if (!route) {
        throw badRequest('The way to this finding cannot be replayed for certain: a step tapped a point, or an element '
          + 'nothing named alone. Explore again, or write the test as a task.');
      }
      const prompt = `Reach the screen where this was found, and finish as passed once you are on it: “${f.title}”.`;
      const settings = f.persona?.settings && Object.keys(f.persona.settings).length ? f.persona.settings : null;
      // A name nobody has yet: the finding's title, numbered when another test already has it.
      let testId: string | null = null;
      for (let i = 1; i <= 20 && !testId; i++) {
        const name = `Bug: ${f.title}`.slice(0, i === 1 ? 120 : 112) + (i === 1 ? '' : ` (${i})`);
        await c.query('SAVEPOINT name_try');
        try {
          testId = (await c.query<{ id: string }>(
            `INSERT INTO ai_tests (org_id, created_by, name, prompt, profile, platform, region, app_package, replay, device_settings)
             VALUES ($1,$2,$3,$4,'flash',$5,$6,$7,true,$8::jsonb) RETURNING id`,
            [orgId, userId, name, prompt, f.platform, f.region, f.pkg, settings ? JSON.stringify(settings) : null],
          )).rows[0]!.id;
          await c.query('RELEASE SAVEPOINT name_try');
        } catch (err) {
          await c.query('ROLLBACK TO SAVEPOINT name_try');
          if ((err as { code?: string }).code !== '23505') throw err;
        }
      }
      if (!testId) throw conflict('ai_test_name_taken', 'Every name this finding could take is taken.');
      await writePlan(c, orgId, { id: f.ai_run_id, ai_test_id: testId, prompt, platform: f.platform },
        { steps: route, expect: '', checks: [check] });
      return { id: testId, created: true };
    });
    const row = await withTenant(orgId, async (c) =>
      (await c.query<TestRow>(`${TEST_SELECT} WHERE t.org_id = $1 AND t.id = $2`, [orgId, made.id])).rows[0]!);
    return reply.code(made.created ? 201 : 200).send({ aiTest: testJson(row) });
  });

  app.patch<{ Params: { id: string }; Body: TestBody }>('/ai/tests/:id', {
    schema: { body: { type: 'object', additionalProperties: false, properties: TEST_BODY } },
  }, async (req) => {
    const { orgId } = requireSpender(req);
    const id = uuidParam(req.params.id, 'AI test');
    const b = req.body;
    const sets: string[] = [];
    const vals: unknown[] = [orgId, id];
    const put = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
    if (b.name !== undefined) put('name', b.name.trim());
    if (b.prompt !== undefined) {
      put('prompt', refuseMaskedPrompt(b.prompt).trim());
      await refuseUnknownSecrets(orgId, b.prompt);
    }
    if (b.profile !== undefined) put('profile', b.profile);
    if (b.platform !== undefined) put('platform', b.platform);
    if (b.region !== undefined) put('region', b.region);
    if (b.appPackage !== undefined) put('app_package', b.appPackage?.trim() || null);
    if (b.runOnUpload !== undefined) put('run_on_upload', b.runOnUpload);
    if (b.replay !== undefined) put('replay', b.replay);
    if (sets.length === 0) throw badRequest('Nothing to change.');
    const row = await withTenant(orgId, async (c) => {
      const r = await c.query(
        `UPDATE ai_tests SET ${sets.join(', ')}, updated_at = now()
          WHERE org_id = $1 AND id = $2 AND archived_at IS NULL RETURNING id`, vals,
      ).catch(testWriteError);
      if (!r.rows[0]) throw notFound('AI test');
      return (await c.query<TestRow>(`${TEST_SELECT} WHERE t.org_id = $1 AND t.id = $2`, [orgId, id])).rows[0]!;
    });
    return { aiTest: testJson(row) };
  });

  /**
   * THE WHOLE TASK OF A SAVED TEST, for the org that owns it — the edit box's twin of
   * `GET /v1/ai/runs/:id/prompt`. The list shows it masked; an edit started from the masked text
   * would save "••••" over the PIN, and the next run would type that into the app.
   */
  app.get<{ Params: { id: string } }>('/ai/tests/:id/prompt', async (req) => {
    const { orgId } = requireSpender(req);
    const id = uuidParam(req.params.id, 'AI test');
    const row = await withTenant(orgId, async (c) => (await c.query<{ prompt: string }>(
      'SELECT prompt FROM ai_tests WHERE org_id = $1 AND id = $2 AND archived_at IS NULL', [orgId, id])).rows[0]);
    if (!row) throw notFound('AI test');
    return { prompt: row.prompt };
  });

  /** Archive. Its runs keep pointing at it, so their history keeps its name. */
  app.post<{ Params: { id: string } }>('/ai/tests/:id/archive', async (req) => {
    const { orgId } = requireSpender(req);
    const id = uuidParam(req.params.id, 'AI test');
    const ok = await withTenant(orgId, async (c) => (await c.query(
      `UPDATE ai_tests SET archived_at = now(), run_on_upload = false, updated_at = now()
        WHERE org_id = $1 AND id = $2 AND archived_at IS NULL`, [orgId, id],
    )).rowCount);
    if (!ok) throw notFound('AI test');
    return { archived: true };
  });

  /** Run a saved test now. With no build given, the latest build of its package. */
  app.post<{ Params: { id: string }; Body: { appId?: string } | undefined }>('/ai/tests/:id/run', {
    schema: {
      body: { type: ['object', 'null'], additionalProperties: false, properties: { appId: { type: 'string', minLength: 1, maxLength: 300 } } },
    },
  }, async (req, reply) => {
    const { orgId, userId } = requireSpender(req);
    const id = uuidParam(req.params.id, 'AI test');
    const t = await withTenant(orgId, async (c) => (await c.query<{
      prompt: string; profile: string; platform: 'android' | 'ios'; region: string | null; app_package: string | null;
    }>('SELECT prompt, profile, platform, region, app_package FROM ai_tests WHERE org_id = $1 AND id = $2 AND archived_at IS NULL',
      [orgId, id])).rows[0]);
    if (!t) throw notFound('AI test');
    // A test with a route replays it without a model (E4.1): a farm with no key still runs the bugs it keeps.
    if (!configured() && !(await latestPlan(orgId, id, t.prompt, t.platform))) {
      throw unavailable('AI runs are not configured on this farm (no model credential). Nothing was queued.');
    }
    // Saved while its secrets existed; one may have been removed since.
    await refuseUnknownSecrets(orgId, t.prompt);
    const runId = await queueAiRun(orgId, {
      prompt: t.prompt, profile: t.profile, platform: t.platform, region: t.region,
      appRef: req.body?.appId ?? (t.app_package ? `${t.app_package}@latest` : null),
      createdBy: userId, aiTestId: id, trigger: 'test',
    }, gateFor(opts, 'require'));
    return reply.code(201).send({ aiRun: runJson(await readRun(orgId, runId)) });
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A malformed id is a 404 like an unknown one — never a Postgres cast error surfacing as a 500. */
function uuidParam(v: string, what = 'AI run'): string {
  if (!UUID.test(v)) throw notFound(what);
  return v;
}

/**
 * AN EXPLORATION, AS ASKED (E2.3): its persona resolved to a snapshot, its brief, and the refusals in
 * words. Android only and on an app only: the persona's phone settings are Cuttlefish's (E2.1), and an
 * app language needs the app.
 */
async function exploreOf(
  orgId: string, body: { persona?: string; brief?: string; appId?: string; prompt?: string }, platform: 'android' | 'ios',
): Promise<{ persona: Record<string, unknown>; brief: Brief }> {
  if (platform !== 'android') throw badRequest('An exploration runs on Android: a persona sets the phone up, and only Android phones on this farm can be.');
  if (!body.appId) throw badRequest('An exploration needs the app to explore: send appId.');
  if (!body.persona) throw badRequest(`An exploration needs a persona: send persona, e.g. "${BUILT_IN_PERSONAS[0]!.id}" or one of your own's id (GET /v1/ai/personas).`);
  const brief: Brief = isBrief(body.brief) ? body.brief : 'explore';
  if (BRIEFS_WITH_FOCUS.includes(brief) && !body.prompt?.trim()) {
    throw badRequest(brief === 'feature' ? 'A feature brief needs the feature: say which in prompt.'
      : 'A reproduce brief needs the report to reproduce: put it in prompt.');
  }
  const p = await resolvePersona(orgId, body.persona);
  if (!p) throw badRequest(`No persona "${body.persona}": use a built-in's id (builtin:anna …) or one of your live personas' (GET /v1/ai/personas).`);
  return { persona: { ...personaJson(p) }, brief };
}

/**
 * A CRAWL, AS ASKED (E3.3): Android, an app, and how many forms it may hand to the model — by default
 * a few when the farm has a model and none when it does not; more than none without one is refused,
 * so nobody waits for help that cannot come.
 */
function crawlOf(
  body: { platform?: string; appId?: string; prompt?: string; persona?: string; brief?: string; stallCalls?: number },
  haveModel: boolean,
): { stallCalls: number } {
  if ((body.platform ?? 'android') !== 'android') throw badRequest('A crawl runs on Android: it goes Back with the system key, which iOS has not got.');
  if (!body.appId) throw badRequest('A crawl needs the app to map: send appId.');
  if (body.persona || body.brief) throw badRequest('A crawl is a robot, not a persona: send persona and brief with mode "explore" instead.');
  if (body.prompt?.trim()) throw badRequest('A crawl takes no prompt: it taps every control it may, and maps what it reaches.');
  if (!haveModel && (body.stallCalls ?? 0) > 0) {
    throw badRequest('This farm has no AI model, so a crawl cannot hand it a form: send stallCalls 0, or leave it out.');
  }
  return { stallCalls: body.stallCalls ?? (haveModel ? CRAWL_STALL_CALLS : 0) };
}

interface FindingRow {
  id: string; ai_run_id: string; step_n: number; title: string; severity: string; expected: string; actual: string;
  evidence: string; evidence_detail: string; screen: string | null; app_build_id: string | null;
  persona_name: string | null; created_at: Date; prompt: string; has_shot: boolean;
}

const FINDING_COLUMNS = `f.id, f.ai_run_id, f.step_n, f.title, f.severity, f.expected, f.actual, f.evidence,
  f.evidence_detail, f.screen, f.app_build_id, f.persona_name, f.created_at, r.prompt,
  (s.screenshot_sha256 IS NOT NULL) AS has_shot`;

/** A finding as the API shows it: what the model said, masked like its run's steps, and what code graded it. */
function findingJson(f: FindingRow) {
  const secrets = secretsIn(f.prompt);
  return {
    id: f.id,
    aiRunId: f.ai_run_id,
    stepN: f.step_n,
    title: redact(f.title, secrets),
    /** The model's, as it said it. */
    severity: f.severity,
    expected: redact(f.expected, secrets),
    actual: redact(f.actual, secrets),
    /** Code's: crash, stuck, measured, text_found, screenshot or none (`ai/findings.ts`). */
    evidence: f.evidence,
    // A cross-persona check's finding (E3.4) is tagged `cross:<kind>` for the store; a person reads the rest.
    evidenceDetail: f.evidence_detail.replace(/^cross:[a-z_]+ /, ''),
    /** Which no-model cross-persona check found it (E3.4): untranslated, truncated or not_mirrored; null otherwise. */
    check: /^cross:([a-z_]+) /.exec(f.evidence_detail)?.[1] ?? null,
    screen: f.screen,
    buildId: f.app_build_id,
    persona: f.persona_name,
    screenshotUrl: f.has_shot ? `/v1/ai/runs/${f.ai_run_id}/steps/${f.step_n}/screenshot` : null,
    createdAt: f.created_at.toISOString(),
  };
}
