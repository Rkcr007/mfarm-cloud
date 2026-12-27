import Fastify, { type FastifyError, type FastifyInstance, type FastifyRequest } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { randomUUID } from 'node:crypto';
import { timingSafeEqual } from 'node:crypto';
import { authenticate, sha256, type Principal } from '../auth.ts';
import { authenticateSession, cookieValue, CSRF_HEADER, SESSION_COOKIE } from '../users.ts';
import { loadSigningKey, type Keypair } from '../tokens.ts';
import { ApiError, unauthorized, forbidden } from './errors.ts';
import { sessionRoutes } from './routes/sessions.ts';
import { authRoutes } from './routes/auth.ts';
import { pairingRoutes, type PairingRoutesOptions } from './routes/pairing.ts';
import { accountRoutes } from './routes/account.ts';
import { selfServeRoutes } from './routes/self-serve.ts';
import { mailerFromEnv, type Mailer } from '../mailer.ts';
import type { SelfServe } from '../accounts.ts';
import { artifactRoutes } from './routes/artifacts.ts';
import { uiRoutes, UI_PATHS } from './routes/ui.ts';
import { deviceRoutes } from './routes/devices.ts';
import { workerRoutes } from './routes/workers.ts';
import { webdriverRoutes } from './routes/webdriver.ts';
import { appRoutes } from './routes/apps.ts';
import { runRoutes } from './routes/runs.ts';
import { hostRoutes } from './routes/hosts.ts';
import { infraRoutes } from './routes/infra.ts';
import { reconcileOperations } from '../infra/reconcile.ts';
import { reconcileSnapshots } from '../infra/snapshots.ts';
import { sweepIdleHosts } from '../infra/idleStop.ts';
import { sweepQueuedDemand } from '../infra/autoStart.ts';
import { resultRoutes } from './routes/results.ts';
import { shareRoutes, sharePageRoutes } from './routes/shares.ts';
import { tunnelRoutes } from './routes/tunnels.ts';
import { reap } from '../allocator.ts';
import {
  httpDuration,
  httpRequests,
  reaperDuration,
  reaperExpired,
  reaperFailures,
  reaperPromoted,
  reaperRuns,
} from '../metrics.ts';
import { appPool, systemPool, withSystem } from '../db.ts';
import { GIT_SHA, BUILT_AT, shortSha } from '../version.ts';
import type { Pool } from 'pg';
import { TunnelRegistry, attachTunnel } from './tunnel.ts';
import { CustomerTunnelRegistry, mountCustomerTunnel } from './customer-tunnel.ts';
import { mountBidi } from './bidi.ts';
import { makeProxyRouter } from './proxy-router.ts';
import { aiRoutes, aiTestRoutes } from './routes/ai.ts';
import { aiSecretRoutes } from './routes/ai-secrets.ts';
import { testAccountRoutes } from './routes/test-accounts.ts';
import { releaseCheckRoutes } from './routes/release-checks.ts';
import { aiPersonaRoutes } from './routes/ai-personas.ts';
import { aiScreenMapRoutes } from './routes/ai-screen-map.ts';
import { integrationRoutes } from './routes/integrations.ts';
import { approvalRoutes } from './routes/approvals.ts';
import { draftRoutes } from './routes/drafts.ts';
import { missionRoutes } from './routes/missions.ts';
import { startMissionLoop } from '../missions/engine.ts';
import { MISSION_STAGES } from '../missions/kinds.ts';
import { startScheduleLoop } from '../missions/schedule.ts';
import { sendDue } from '../integrations/outbox.ts';
import { registerLinear } from '../integrations/linear.ts';
import { registerSlack } from '../integrations/slack.ts';

// The one Linear write this farm makes: filing an approved bug draft (#304).
registerLinear();
registerSlack();
import { loadConfig } from '../config.ts';
import { startAiRunner, aiConfigured } from '../ai/runner.ts';
import { configuredSlots, type ModelSlot } from '../ai/provider.ts';
import type { Model } from '../ai/agent.ts';

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
  }
  interface FastifyInstance {
    signingKey: Keypair;
    tunnels: TunnelRegistry;
    /** The customer tunnels this process is holding — migration 052, `customer-tunnel.ts`. */
    customerTunnels: CustomerTunnelRegistry;
    /** Whether this process can drive AI runs (ADR-0043) — the one answer every route gives. */
    aiConfigured: () => boolean;
    /** The providers a door checks before it queues a run (ADR-0044) — `queue.ts` `QueueGate`. */
    aiGate: () => { slots: ModelSlot[]; injected: boolean };
    /** Whether to mark the session cookie `Secure`. See ServerOptions.secureCookies. */
    secureCookies: boolean;
    /** Sign-up, reset and mail (ADR-0076): what is on, and the mailer if any. */
    selfServe: SelfServe;
  }
}

/** Routes reachable without credentials. Everything else is authenticated by default — the safe
 *  direction for the failure mode where someone forgets to add a guard.
 *
 *  The two WebDriver status paths are here because a client probes them before it has done anything
 *  at all, and they disclose nothing tenant-specific. Both spellings exist because Appium 2 serves
 *  at `/` and Selenium Grid and Appium 1 at `/wd/hub`. */
const PUBLIC_PATHS = new Set([
  '/health', '/ready', '/v1/workers/register', '/status', '/wd/hub/status',
  // Signing in cannot require being signed in. This is the one route that takes a password, and it
  // is rate limited like every other unauthenticated path.
  '/v1/auth/login',
  // ADR-0073's second step: its credential is the challenge `/auth/login` returned, which only a right
  // password mints, and it is rate limited like the first step.
  '/v1/auth/mfa',
  // ADR-0076: sign-up, the address check, and password reset are for people with no session. Each
  // has its own per-IP budget, and each answers 404 when the farm has not turned it on.
  '/v1/auth/options', '/v1/auth/signup', '/v1/auth/verify', '/v1/auth/password/forgot', '/v1/auth/password/reset',
  /**
   * ADR-0014. An agent asking to be paired HAS NO CREDENTIAL YET — obtaining one is the entire
   * point — so these two cannot be authenticated, exactly like `/v1/workers/register` above.
   *
   * What makes them safe is not a check in this hook. `/v1/pair` hands out a code that grants
   * NOTHING until a signed-in admin approves it, and what it then grants is decided by that
   * admin's org rather than by anything the caller said; `/v1/pair/poll` carries its own
   * credential — the 32-byte device code — in the same sense `/dp/*` does below.
   *
   * The two halves that a person drives, `/v1/pair/inspect` and `/v1/pair/approve`, are
   * deliberately NOT here: they need a session cookie, a CSRF token, and an org admin.
   */
  '/v1/pair', '/v1/pair/poll',
  // The console itself: the login page and the shell that renders it. Every byte is identical for an
  // anonymous visitor, and it receives no fleet data until it presents a cookie to /v1/*.
  ...UI_PATHS,
]);

/** Methods that must not change state, and so cannot be worth forging. */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Stable `code` values for the client errors the framework raises on our behalf. */
const CLIENT_ERROR_CODES: Record<number, string> = {
  405: 'method_not_allowed',
  408: 'request_timeout',
  413: 'payload_too_large',
  414: 'uri_too_long',
  415: 'unsupported_media_type',
  429: 'rate_limited',
};

/** Cheapest possible round trip: proves the pool can hand out a connection AND that the connection
 *  can reach the server, which a `totalCount` check would not. */
async function probePool(pool: Pool): Promise<Error | null> {
  try {
    await pool.query('SELECT 1');
    return null;
  } catch (err) {
    return err as Error;
  }
}

/**
 * The caller acts on an org's own data — either an API key issued to that org, or a person logged in
 * as a member of it.
 *
 * Admitting a browser session here is a deliberate widening of the two-principal rule at the top of
 * `auth.ts`, and the reasoning is that a human member of an org holds exactly the org's authority
 * already: the alternative is handing them an API key, which is strictly worse because it cannot be
 * attributed or revoked individually. What must NOT widen is the worker boundary — a person still
 * cannot register a host, and a worker still cannot read tenant data.
 *
 * The new exposure a cookie brings is that the browser attaches it to requests the user did not
 * make. That is answered by `SameSite=Strict` plus the CSRF check in the auth hook, not here.
 */
/**
 * When this process started, so the console can tell "the deploy restarted the API" from "the API
 * has been up since yesterday and your change never shipped" — the two look identical in a version
 * string alone when a redeploy lands the same SHA.
 */
const STARTED_AT = new Date().toISOString();

export function requireTenant(req: FastifyRequest): { orgId: string } {
  if (!req.principal) throw unauthorized();
  if (req.principal.kind === 'worker') {
    throw forbidden('This endpoint requires a tenant API key, not a worker token.');
  }
  return { orgId: req.principal.orgId };
}

/**
 * The caller may DESTROY this org's data — the same tenant boundary as `requireTenant`, plus the
 * scope check an API key now carries (migration 049).
 *
 * WHY THIS IS A SEPARATE FUNCTION RATHER THAN A FLAG. There are exactly three routes behind it and
 * they all delete evidence, so the question "which endpoints can a CI key not reach?" is answered
 * by finding the callers of this name. A boolean parameter on `requireTenant` would answer it with
 * a grep for `true`.
 *
 * A SIGNED-IN PERSON ALWAYS PASSES. Scope is a property of a key, not of a human: a member deleting
 * a recording from the console is the console working as designed, and ADR-0034 is about what a
 * credential left in a CI runner can do unattended. Restricting the person too would mean the
 * console could not offer a button the product already has.
 */
export function requireTenantDestructive(req: FastifyRequest): { orgId: string } {
  const { orgId } = requireTenant(req);
  if (req.principal?.kind === 'tenant' && req.principal.scope !== 'full') {
    throw forbidden(
      'This API key has the `automation` scope, which cannot delete evidence. '
      + 'Use a key with the `full` scope, or delete it from the console.',
    );
  }
  return { orgId };
}

/** A logged-in person specifically — for anything that is about the human rather than the org. */
export function requireUser(req: FastifyRequest): {
  userId: string; orgId: string; role: string; sessionId: string;
} {
  if (!req.principal) throw unauthorized();
  if (req.principal.kind !== 'user') {
    throw forbidden('This endpoint requires a signed-in user session.');
  }
  const { userId, orgId, role, sessionId } = req.principal;
  return { userId, orgId, role, sessionId };
}

/**
 * A FLEET OPERATOR — the only principal allowed anywhere near `/v1/infra` (migration 053).
 *
 * WHY IT IS NOT `requireUser` PLUS A ROLE CHECK, which is what every other privileged route in this
 * codebase does. `memberships.role` is scoped to an org and the machines are not tenant data:
 * `hosts.org_id IS NULL` for a shared host, and `002_rls.sql` revokes the table from `mfarm_app`
 * entirely for that reason. On today's single-tenant farm the two sets are the same people, which is
 * exactly why this has to be written down now — the day a second tenant arrives, "org admin" would
 * silently mean "may stop the production device host", and nobody would be looking at this line.
 *
 * A KEY CANNOT HOLD IT, at all. Infrastructure operations are for a person who is present and can
 * be asked afterwards what they were doing; a credential sitting in a CI runner is the opposite of
 * that. `requireUser` already refuses tenant and worker principals, and the operator bit only
 * exists on the user variant, so there is no shape of API key that reaches this.
 *
 * THE GRANT IS RE-READ ON EVERY REQUEST, not stamped into the session — see `SessionPrincipal`.
 */
export function requireOperator(req: FastifyRequest): {
  userId: string; orgId: string; role: string; sessionId: string;
} {
  const who = requireUser(req);
  if (req.principal?.kind !== 'user' || !req.principal.operator) {
    throw forbidden(
      'Infrastructure is restricted to fleet operators. This is a farm-wide capability, separate '
      + 'from your role in an organisation; an existing operator grants it with '
      + '`grant-operator.ts` on the control plane.',
    );
  }
  return who;
}

export function requireWorker(req: FastifyRequest): { hostId: string; region: string } {
  if (!req.principal) throw unauthorized();
  if (req.principal.kind !== 'worker') {
    throw forbidden('This endpoint requires a worker token, not a tenant API key.');
  }
  return { hostId: req.principal.hostId, region: req.principal.region };
}

/** How long a readiness result is reused. Long enough that a probe storm costs one query pair,
 *  short enough that a load balancer still pulls the instance out within one probe interval. */
const DEFAULT_READY_CACHE_MS = 1_000;

/** Per IP per minute, on top of the cache. Far above any real probe rate (a kubelet asks every few
 *  seconds), and low enough that `/ready` cannot be used as an amplifier. */
const DEFAULT_READY_RATE_LIMIT_MAX = 60;

interface Readiness {
  app: Error | null;
  system: Error | null;
}

/**
 * Readiness, computed at most once per `ttlMs` and at most once concurrently.
 *
 * `/ready` is public and does I/O on both pools, so without this it is an unauthenticated,
 * unmetered handle on 25 connections: a few hundred concurrent GETs exhaust appPool (20) and
 * systemPool (5), and every tenant request and every reaper query queues behind them. No credential
 * needed and nothing spent by the caller.
 *
 * Coalescing the in-flight probe matters as much as the TTL — N simultaneous requests arriving on a
 * cold cache would otherwise be N query pairs, which is precisely the burst being defended against.
 */
function createReadinessProbe(ttlMs: number): () => Promise<Readiness> {
  let cached: Readiness | undefined;
  let cachedAt = 0;
  let inflight: Promise<Readiness> | undefined;

  return () => {
    if (cached && Date.now() - cachedAt < ttlMs) return Promise.resolve(cached);
    inflight ??= Promise.all([probePool(appPool), probePool(systemPool)])
      .then(([app, system]) => {
        cached = { app, system };
        cachedAt = Date.now();
        return cached;
      })
      .finally(() => {
        inflight = undefined;
      });
    return inflight;
  };
}

/**
 * The bucket a request is counted in (ADR-0062). Automation shares its org's; a signed-in person
 * has one of their own, inside their org; a device host has its own; anything unauthenticated is
 * counted by address, which is what stops key guessing.
 */
export function rateLimitKey(p: Principal | undefined, ip: string): string {
  if (p?.kind === 'tenant') return `org:${p.orgId}`;
  if (p?.kind === 'worker') return `host:${p.hostId}`;
  if (p?.kind === 'user') return `person:${p.orgId}:${p.userId}`;
  return `ip:${ip}`;
}

export interface ServerOptions {
  logger?: boolean;
  /**
   * Requests per minute per rate-limit key. Passed explicitly by `start()` so the running limit is
   * the one config parsed; falls back to `RATE_LIMIT_MAX` for callers that do not.
   */
  rateLimitMax?: number;
  /**
   * Requests per minute for one signed-in person, counted apart from the org's automation
   * (ADR-0062). Falls back to `RATE_LIMIT_PERSON_MAX`, then to 600 or `rateLimitMax`, whichever is
   * higher.
   */
  rateLimitPersonMax?: number;
  /** Readiness cache window. 0 disables caching, which only a test wants. */
  readyCacheMs?: number;
  /** Per-IP requests per minute for `/ready`. */
  readyRateLimitMax?: number;
  /**
   * Rate-limit overrides for the pairing routes (ADR-0014). Tests raise them; a deployment should
   * leave them alone. Same reason `loginRateLimitMax` exists — a test pairs more often in a few
   * seconds than a person ever will, and would otherwise spend the budget on itself.
   */
  pairing?: PairingRoutesOptions;

  /** Per-IP sign-in attempts per minute. Tests raise it; see `routes/auth.ts` for the default. */
  loginRateLimitMax?: number;
  /**
   * Self-serve accounts (ADR-0076). Each falls back to config: `MFARM_SIGNUP`, the mailer built from
   * `SMTP_URL` and `MAIL_FROM`, and `MFARM_PUBLIC_URL`. Tests inject a `FakeMailer`.
   */
  signup?: 'off' | 'invite' | 'open';
  mailer?: Mailer | null;
  publicUrl?: string | null;
  /** Per-IP requests per ten minutes on each self-serve route. Tests raise it. */
  selfServeRateLimitMax?: number;
  /**
   * Run `reap()` on this interval. 0 (the default) leaves it off, which is right for tests — the
   * reaper is fleet-wide, so a suite that shares a database with another one would collect its
   * sessions.
   *
   * A deployment must set this. Without it `expire_sessions()` never runs (a crashed client holds
   * its device until someone notices) and `promote_queued()` never runs, so a QUEUED session stays
   * queued forever and the WebDriver hub's capacity wait can only time out.
   */
  reaperIntervalMs?: number;
  /**
   * How often the integration outbox is sent (ADR-0059). Runs only where the reaper does, so a test
   * server sends nothing unless it asks for both. Default 2 s: a write to Slack or Linear waits at most
   * that long after the change that caused it commits.
   */
  outboxIntervalMs?: number;
  /**
   * How often the mission loop claims stages whose turn has come (ADR-0058 §8). Runs only where the
   * reaper does. Default 2 s. `missionRecheckMs` is how long an execute stage waits between looks at
   * its runs (default 15 s).
   */
  missionIntervalMs?: number;
  missionRecheckMs?: number;
  /**
   * How often the nightly exploration schedules are looked at (E5.1). Off unless given: a test's
   * server never starts a mission from another file's schedule. `main.ts` passes one minute.
   */
  scheduleIntervalMs?: number;
  /**
   * Mark the browser session cookie `Secure`.
   *
   * Passed in rather than derived from the request, because behind a reverse proxy the connection to
   * this process is plain HTTP even when the browser is on TLS — `req.protocol` would drop the flag
   * on exactly the deployments that need it. `start()` passes `isProduction`; a plain-HTTP local
   * farm leaves it off, because a cookie the browser refuses to send looks like a broken login.
   */
  secureCookies?: boolean;
  /**
   * Take the client address from `X-Forwarded-For` instead of the socket peer.
   *
   * Only ever true when a proxy we control is the sole route in, because `req.ip` is the rate
   * limiter's key for anonymous traffic and a caller who can choose it has no limit at all. See
   * `config.ts` for the full argument, and note it defaults off there while `secureCookies` defaults
   * to `isProduction` — the failure modes are not symmetric.
   */
  trustProxy?: boolean;
  /**
   * Drive queued AI runs every this many ms (ADR-0043). Off by default, like the reaper, and for the
   * same reason: the runner claims queued runs fleet-wide, so a test suite sharing a database must
   * opt in rather than have its runs collected by another suite's server.
   */
  aiRunnerIntervalMs?: number;
  aiMaxConcurrentRuns?: number;
  aiModelId?: string;
  /** Tests inject a scripted model; production builds one from MFARM_AI_API_KEY (ai/provider.ts). */
  aiModel?: Model;
  /**
   * Tests only: providers the RUNNER consults before it claims a run (ADR-0044), so its hold-until-
   * the-model-is-back behaviour can be driven without a real provider. The model it calls is still
   * `aiModel`. Production reads the configured providers itself.
   */
  aiSlots?: ModelSlot[];
  /** Tests only: how long a queued run waits for the model before it is given up. */
  aiQueueMaxWaitMs?: number;
}

export async function buildServer(opts: ServerOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger === false ? false : {
      level: process.env.LOG_LEVEL ?? 'info',
      // Credentials must never reach a log line, an error report, or a support ticket.
      redact: ['req.headers.authorization', 'req.headers["x-worker-registration-token"]'],
    },
    genReqId: () => randomUUID(),
    // Off unless the deployment says a proxy it controls is the only way in. See ServerOptions.
    trustProxy: opts.trustProxy ?? false,
    // Fastify's AJV defaults to removeAdditional:true, which STRIPS unknown fields instead of
    // rejecting them — so `additionalProperties: false` in a schema silently does nothing. A client
    // that misspells `ttlMinutes` would get the default and never be told. Reject instead.
    ajv: { customOptions: { removeAdditional: false, coerceTypes: true, useDefaults: true } },
    // Reject oversized bodies before parsing. This is the limit for JSON; `POST /v1/apps` raises
    // it for itself alone and streams the body to disk rather than buffering it (routes/apps.ts).
    bodyLimit: 1_048_576,
  });

  app.decorate('signingKey', loadSigningKey());
  {
    const cfg = loadConfig();
    app.decorate('selfServe', {
      signup: opts.signup ?? cfg.signupMode,
      mailer: opts.mailer !== undefined ? opts.mailer : (cfg.mailConfigured ? mailerFromEnv() : null),
      publicUrl: opts.publicUrl !== undefined ? opts.publicUrl : cfg.publicUrl,
      log: { warn: (o: object, msg: string) => app.log.warn(o, msg) },
    } satisfies SelfServe);
  }
  app.decorate('aiConfigured', () => aiConfigured({ model: opts.aiModel }));
  app.decorate('aiGate', () => ({ slots: opts.aiModel ? [] : configuredSlots(), injected: Boolean(opts.aiModel) }));

  /**
   * The live data-plane tunnels, one per connected agent.
   *
   * Decorated rather than module-global so a test can build two servers without them sharing a
   * fleet — the same reason the reaper is opt-in per server.
   */
  app.decorate('tunnels', new TunnelRegistry());
  /**
   * The CUSTOMER tunnels (migration 052), one per connected client.
   *
   * A second registry rather than a mode on the first, because they are opposite directions with
   * opposite credentials: an agent tunnel carries requests OUT to a machine holding devices, and a
   * customer tunnel carries requests OUT to a machine on somebody's private network. Sharing a
   * class would mean every method growing a branch on which kind it was holding.
   *
   * Decorated for the same reason `tunnels` is: two servers in one test must not share a fleet.
   */
  app.decorate('customerTunnels', new CustomerTunnelRegistry());
  attachTunnel(
    app,
    app.tunnels,
    mountCustomerTunnel(app, app.customerTunnels),
    makeProxyRouter(app, app.customerTunnels),
    // ADR-0069: a Vibium client drives a device. Every command it sends is a hub request made with
    // app.inject, so the hub must be registered by the time a socket sends one; it is, below.
    mountBidi(app),
  );
  app.addHook('onClose', async () => { app.customerTunnels.closeAll(); });
  app.decorate('secureCookies', opts.secureCookies ?? false);

  // Fastify's default JSON parser throws on an empty body when content-type is application/json,
  // which surfaces as a 500. Bodyless POSTs (heartbeat) are a normal shape, and a 500 on routine
  // traffic is an alert nobody should be woken for. Treat empty as {}.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const raw = (body as string).trim();
    if (raw.length === 0) return done(null, {});
    try {
      done(null, JSON.parse(raw));
    } catch {
      done(new ApiError(400, 'bad_request', 'Request body is not valid JSON.'), undefined);
    }
  });

  // --- auth ------------------------------------------------------------------------------------
  //
  // Split in two, either side of the rate limiter, because the obvious single hook leaves the most
  // attackable traffic on the API unlimited.
  //
  // Rejecting an unknown credential in `onRequest` aborts the request before the limiter ever
  // counts it — @fastify/rate-limit attaches per route, and route hooks run after every
  // instance-level onRequest hook. Unauthenticated requests are exactly the ones worth limiting:
  // key guessing against /v1/*, and registration-token guessing against the one route that hands
  // out fleet credentials. Each attempt also costs a database round trip, so an unlimited stream of
  // them is a cheap way to saturate the pool.
  //
  // So: resolve without judging in `onRequest`, let the limiter count, then fail closed in
  // `preParsing` — the first phase that runs after route hooks, and still before a body is read, so
  // an anonymous caller cannot make us parse a megabyte. The rejection stays GLOBAL rather than a
  // per-route guard, which keeps the property that a route added without an explicit check is not
  // reachable anonymously.
  //
  // `/dp/*` is the one PREFIX rather than an exact path, and it is public in the same sense
  // `/v1/workers/register` is: it carries its own credential, just not one this hook can read. The
  // live-view socket authenticates with an Ed25519 grant inside its `hello` frame, verified offline
  // by the AGENT (ADR-0004) — the control plane relays bytes and decides nothing. The upgrade
  // itself never reaches here at all; it is served from the raw `upgrade` event, before routing.
  // What is left under this prefix is a single route that answers a constant 426, so "public" costs
  // exactly that constant.
  //
  // ANYTHING ELSE MOUNTED UNDER /dp/ WOULD INHERIT THIS and be reachable anonymously. Nothing
  // should be: the prefix belongs to the data plane, whose authority lives on the other end.
  /**
   * `/s/` and `/v1/shares/` are the OTHER two prefixes, and they are public in exactly the sense
   * `/dp/` is: each carries its own credential, just not one this hook can read.
   *
   * A share token is a 32-byte secret in the path, matched against a sha256 in `result_shares` by
   * `resolveShare`, which also refuses a revoked or expired one. The control plane checks it in the
   * handler because an anonymous caller has no org and therefore no `current_org()` for a policy to
   * scope by — the same reason `authenticate()` resolves an API key on the system pool.
   *
   * ANYTHING ELSE MOUNTED UNDER EITHER PREFIX WOULD INHERIT THIS. `/v1/shares/:prefix` under DELETE
   * is the one route under that prefix which is NOT anonymous, and it stays authenticated because
   * this exemption is read by `preParsing` as "no principal is required", not as "no principal is
   * possible": the handler calls `requireTenant`, which throws without one. A future GET added
   * there would be reachable by anybody, so add it under `/v1/results/` instead.
   */
  const isPublic = (req: FastifyRequest) => {
    const path = req.url.split('?')[0];
    if (PUBLIC_PATHS.has(path)) return true;
    if (path.startsWith('/dp/') || path.startsWith('/s/')) return true;
    /**
     * A WEBHOOK FROM A CONNECTED TOOL (ADR-0059), POST only. It carries its own credential, the
     * signature over its body, checked in `integrations/inbound.ts` against the secret of the
     * connection its path names; an unsigned or wrongly signed delivery is refused there and stores
     * nothing. Every other route under `/v1/integrations/` manages connections and keeps its principal.
     */
    if (path.startsWith('/v1/integrations/hooks/') && req.method === 'POST') return true;
    // GET only. A DELETE under this prefix is the revoke route and must keep its principal.
    return path.startsWith('/v1/shares/') && SAFE_METHODS.has(req.method);
  };

  app.addHook('onRequest', async (req) => {
    if (isPublic(req)) return;
    // An Authorization header is exclusive: if one is PRESENT, it is the only credential considered,
    // even when it fails. Falling back to the cookie would mean a request carrying a wrong,
    // expired or revoked key silently succeeds with whatever authority the browser happened to be
    // signed in as — the caller asked to act as the key and would be told it worked as someone else.
    // A cookie is consulted only when no header was offered at all.
    const authz = req.headers.authorization;
    req.principal = (authz
      ? await authenticate(authz)
      : await authenticateSession(cookieValue(req.headers.cookie, SESSION_COOKIE))
    ) ?? undefined;

    // CSRF, and only for cookie-borne authority: an API key is never attached automatically, so a
    // cross-site page cannot cause one to be sent. A session cookie is. `SameSite=Strict` already
    // stops the browser attaching it to a cross-site request, and this is the second lock — it is
    // the one that still holds if a future deployment needs to relax SameSite for an embed.
    //
    // Safe methods are exempt because they must not change anything; if a GET here mutates, the bug
    // is the GET.
    if (req.principal?.kind === 'user' && !SAFE_METHODS.has(req.method)) {
      const presented = req.headers[CSRF_HEADER];
      const token = Array.isArray(presented) ? presented[0] : presented;
      // Compared as digests so the check is constant-time and length-independent.
      const ok = typeof token === 'string'
        && timingSafeEqual(
          Buffer.from(sha256(token), 'hex'),
          Buffer.from(sha256(req.principal.csrf), 'hex'),
        );
      if (!ok) throw forbidden('Missing or invalid CSRF token for a cookie-authenticated request.');
    }

    /**
     * THE ORG REQUIRES TWO-STEP SIGN-IN and this person has not turned it on (ADR-0073). Their
     * session authenticates, so they can see who they are, turn it on, or sign out; every other
     * route is refused with a code the console reads as "show the setup". Checked here, once, rather
     * than in each route, so a route added next month cannot forget it.
     */
    if (req.principal?.kind === 'user' && req.principal.mfaEnrollmentRequired) {
      const path = req.url.split('?')[0]!;
      const allowed = path === '/v1/auth/me' || path === '/v1/auth/logout' || path === '/v1/version'
        || path === '/v1/account/mfa' || path.startsWith('/v1/account/mfa/');
      if (!allowed) {
        throw new ApiError(403, 'mfa_enrollment_required',
          'Your organisation requires two-step sign-in. Turn it on under Settings before doing anything else.');
      }
    }
  });

  // --- rate limiting ---------------------------------------------------------------------------
  // Automation is limited per org, not per IP: a CI fleet behind one NAT is one customer, and an
  // agent workload is many short bursts from many addresses.
  //
  // A SIGNED-IN PERSON HAS A BUDGET OF THEIR OWN (ADR-0062, D81). They shared the org's until
  // 2026-12-23, and one console tab polls about 48 times a minute, so the org's CI suite, a script
  // on its key or a colleague's three tabs could spend the 120 and leave everyone's console refused
  // for the rest of the minute. Reproduced on the farm: a device was READY at 06:20:54 and its
  // Fleet row still said "Resetting", with no Start button, at 06:21:07. The other way round, a
  // person's open tabs no longer eat into the budget their CI runs on.
  //
  // NOTE: this store is in-memory, so limits are per API instance. Correct for Phase 1 (single
  // instance); moving to Redis is required before running more than one.
  const orgMax = opts.rateLimitMax ?? Number(process.env.RATE_LIMIT_MAX ?? 120);
  const personMax = opts.rateLimitPersonMax
    ?? (process.env.RATE_LIMIT_PERSON_MAX ? Number(process.env.RATE_LIMIT_PERSON_MAX) : Math.max(600, orgMax));
  await app.register(rateLimit, {
    global: true,
    max: (_req, key) => (key.startsWith('person:') ? personMax : orgMax),
    timeWindow: '1 minute',
    keyGenerator: (req) => rateLimitKey((req as FastifyRequest).principal, req.ip),
    // Must return an ERROR, not a response body: the plugin `throw`s whatever this returns, so a
    // plain object arrives at the error handler as an unrecognised throwable and comes back as a
    // 500. That is not theoretical — it is what this endpoint did until a test asked for a 429 and
    // got "Internal error" instead, on the one path that is supposed to protect the service.
    errorResponseBuilder: (_req, ctx) =>
      new ApiError(
        ctx.statusCode,
        ctx.ban ? 'banned' : 'rate_limited',
        `Rate limit exceeded. Retry after ${Math.ceil(ctx.ttl / 1000)}s.`,
      ),
  });

  // The second half of auth: everything non-public needs a principal, and by now the limiter has
  // already counted the attempt.
  app.addHook('preParsing', async (req, _reply, payload) => {
    if (!isPublic(req) && !req.principal) throw unauthorized();
    return payload;
  });

  // --- metrics ---------------------------------------------------------------------------------
  //
  // `onResponse` rather than `onSend`, so the timing includes serialisation, and so a request that
  // was rejected by the limiter or by auth is still counted — those are the responses worth
  // graphing, and a hook placed later would miss every one of them.
  //
  // The label is `routeOptions.url`, the ROUTE PATTERN. Labelling by `req.url` would put a session
  // uuid in a label and make the series count grow with traffic forever; `metrics.ts` caps it, but
  // the cap is a backstop, not the design. An unmatched request has no pattern and is bucketed as
  // one series rather than by the path it invented.
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions?.url ?? 'unmatched';
    const method = req.method;
    httpRequests.inc({ method, route, status: String(reply.statusCode) });
    httpDuration.observe({ method, route }, reply.elapsedTime / 1000);
  });

  // --- errors ----------------------------------------------------------------------------------
  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof ApiError) {
      return reply.code(err.statusCode).send({
        error: { code: err.code, message: err.message, requestId: req.id, ...(err.details ?? {}) },
      });
    }
    if ((err as { validation?: unknown }).validation) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: err.message, requestId: req.id },
      });
    }
    // Fastify and its plugins report client errors by throwing something that carries a status:
    // 413 when a body exceeds bodyLimit, 415 for an unknown content-type, 429 from the limiter.
    // Without this they are all indistinguishable from a crash — the caller is told to report an
    // internal error for a mistake only they can fix, and the log fills with false alarms.
    const status = (err as { statusCode?: number }).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return reply.code(status).send({
        error: { code: CLIENT_ERROR_CODES[status] ?? 'bad_request', message: err.message, requestId: req.id },
      });
    }
    // Unexpected: log the detail, return none. Stack traces are a disclosure vector.
    req.log.error({ err, reqId: req.id }, 'unhandled error');
    return reply.code(500).send({
      error: { code: 'internal', message: 'Internal error. Quote the requestId when reporting it.', requestId: req.id },
    });
  });

  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({
      error: { code: 'not_found', message: `No route for ${req.method} ${req.url}.`, requestId: req.id },
    }),
  );

  // --- probes ----------------------------------------------------------------------------------
  //
  // Liveness and readiness are two endpoints because they answer two questions with opposite
  // remedies, and only one of them may touch the database.
  //
  // /health is "is this process alive", answered from memory, no I/O, and it cannot fail while the
  // process can serve at all. A liveness probe that queries Postgres converts a ten-second database
  // blip into a rolling restart of every replica — which removes the capacity that would have
  // absorbed the blip, discards every warm pool, and stampedes the recovering database with
  // reconnects. The outage gets longer because of the check.
  //
  // /ready is "should this instance be sent traffic", and that is where I/O belongs. Failing it
  // pulls the instance out of the load balancer and puts it back when the dependency returns, with
  // no process death in between and nothing to crash-loop.
  //
  // /health is exempt from the limiter entirely: a 429 on a liveness probe is indistinguishable
  // from a dead pod to a kubelet, so leaving it in the global bucket lets one noisy IP restart the
  // fleet. It costs nothing to serve, so exemption costs nothing either.
  app.get('/health', { config: { rateLimit: false } }, async () => ({ status: 'ok' }));

  /**
   * The running release: the commit this image was built from, when it was built, and the last
   * migration the database has applied.
   *
   * AUTHENTICATED, unlike `/health`. A build SHA is not a secret in the way a credential is, but it
   * names the exact source of an internet-facing service to anyone who asks, and the console — the
   * only thing that needs it — is behind a session cookie anyway. `/health` stays anonymous because
   * a liveness probe cannot present a credential; this has no such excuse.
   *
   * The migration row matters as much as the SHA. Code and schema deploy as one unit here (the
   * compose stack runs `migrate` before `api`), and the failure worth catching is the one where
   * they disagree — an image expecting a column that a half-applied migration never created.
   */
  app.get('/v1/version', async (req) => {
    requireTenant(req);
    const { rows } = await withSystem((c) => c.query<{ name: string; applied_at: Date }>(
      'SELECT name, applied_at FROM schema_migrations ORDER BY name DESC LIMIT 1',
    ));
    return {
      sha: GIT_SHA,
      short: shortSha(),
      builtAt: BUILT_AT,
      startedAt: STARTED_AT,
      migration: rows[0]?.name ?? null,
      migratedAt: rows[0]?.applied_at ?? null,
    };
  });

  // /ready does NOT get that exemption, and the argument for /health does not transfer to it: this
  // endpoint does I/O. HOST defaults to 0.0.0.0 and the WebDriver hub has to be internet-facing on
  // the same listener, so /ready is reachable from the internet by anyone. Two defences, because
  // either alone leaves the hole open: the cache means N probes cost one query pair, and the per-IP
  // limit means one source cannot spin the cache or occupy the accept queue. The limit is generous
  // enough that a real probe interval never reaches it.
  //
  // Both pools are checked, not one. They are separate roles, separate grants and separate limits:
  // appPool can be exhausted or mfarm_app's password rotated out from under us while the owner
  // connection is perfectly healthy, and appPool is the one every request handler goes through.
  // Checking only the owner would report ready while nothing tenant-facing works.
  const readiness = createReadinessProbe(opts.readyCacheMs ?? DEFAULT_READY_CACHE_MS);
  const readyOpts = {
    config: {
      rateLimit: {
        max: opts.readyRateLimitMax ?? DEFAULT_READY_RATE_LIMIT_MAX,
        timeWindow: '1 minute',
        // Per IP, not per principal: /ready is public, so there is never a principal to key on.
        keyGenerator: (req: FastifyRequest) => `ready:${req.ip}`,
      },
    },
  };

  app.get('/ready', readyOpts, async (req, reply) => {
    const { app: appErr, system: systemErr } = await readiness();
    if (!appErr && !systemErr) return { status: 'ready' };

    // The reason is logged, not returned. /ready is unauthenticated, and a pg error message carries
    // the host, port, database and role it failed to reach.
    req.log.error({ appErr, systemErr }, 'readiness probe failed');
    return reply.code(503).send({
      error: {
        code: 'not_ready',
        message: 'Database is not reachable. This instance should not receive traffic.',
        requestId: req.id,
        pools: { app: appErr ? 'down' : 'up', system: systemErr ? 'down' : 'up' },
      },
    });
  });

  // --- routes ----------------------------------------------------------------------------------
  await app.register(uiRoutes);
  await app.register(authRoutes, { prefix: '/v1', loginRateLimitMax: opts.loginRateLimitMax });
  await app.register(accountRoutes, { prefix: '/v1' });
  await app.register(selfServeRoutes, { prefix: '/v1', selfServe: app.selfServe, rateLimitMax: opts.selfServeRateLimitMax });
  // ADR-0014. Two of its four routes are UNAUTHENTICATED, which is safe for the reason written out
  // in that file: the code they hand out grants nothing until an authenticated admin approves it.
  await app.register(pairingRoutes, { prefix: '/v1', ...(opts.pairing ?? {}) });
  await app.register(sessionRoutes, { prefix: '/v1' });
  await app.register(deviceRoutes, { prefix: '/v1' });
  await app.register(workerRoutes, { prefix: '/v1' });
  // Registered last of the /v1 group, and in its own encapsulation context so its
  // stream-through content-type parser for APK uploads cannot affect any route above it.
  await app.register(appRoutes, { prefix: '/v1' });
  await app.register(artifactRoutes, { prefix: '/v1' });
  await app.register(runRoutes, { prefix: '/v1' });
  await app.register(hostRoutes, { prefix: '/v1' });
  await app.register(infraRoutes, { prefix: '/v1' });
  await app.register(resultRoutes, { prefix: '/v1' });
  await app.register(shareRoutes, { prefix: '/v1' });
  await app.register(tunnelRoutes, { prefix: '/v1' });
  await app.register(aiRoutes, { prefix: '/v1', aiModel: opts.aiModel, aiModelId: opts.aiModelId });
  await app.register(aiTestRoutes, { prefix: '/v1', aiModel: opts.aiModel });
  await app.register(aiSecretRoutes, { prefix: '/v1' });
  await app.register(testAccountRoutes, { prefix: '/v1' });
  await app.register(releaseCheckRoutes, { prefix: '/v1', aiModel: opts.aiModel, aiModelId: opts.aiModelId });
  await app.register(aiPersonaRoutes, { prefix: '/v1' });
  await app.register(aiScreenMapRoutes, { prefix: '/v1' });
  await app.register(integrationRoutes, { prefix: '/v1' });
  await app.register(approvalRoutes, { prefix: '/v1' });
  await app.register(draftRoutes, { prefix: '/v1' });
  await app.register(missionRoutes, { prefix: '/v1' });
  // Outside `/v1`: this one serves a page to a person, not JSON to a client, and its path is what
  // gets pasted into a chat window. See `sharePageRoutes`.
  await app.register(sharePageRoutes);

  // The WebDriver hub, mounted at both spellings the world uses: Appium 2 clients default to `/`,
  // Selenium Grid and Appium 1.x clients to `/wd/hub`. Serving both means the migration is one URL
  // change whichever client the team is on, which is the entire promise of the endpoint.
  await app.register(webdriverRoutes, { prefix: '/wd/hub' });
  await app.register(webdriverRoutes);

  // --- AI runs (ADR-0043) -------------------------------------------------------------------------
  if (opts.aiRunnerIntervalMs && opts.aiRunnerIntervalMs > 0) {
    startAiRunner(app, {
      intervalMs: opts.aiRunnerIntervalMs,
      maxConcurrent: opts.aiMaxConcurrentRuns ?? 2,
      modelId: opts.aiModelId ?? 'claude-opus-5',
      model: opts.aiModel,
      ...(opts.aiSlots ? { slots: opts.aiSlots } : {}),
      ...(opts.aiQueueMaxWaitMs !== undefined ? { queueMaxWaitMs: opts.aiQueueMaxWaitMs } : {}),
      artifactDir: loadConfig().artifactDir,
      retentionHours: loadConfig().artifactRetentionHours,
    });
  }

  // --- reaper ------------------------------------------------------------------------------------
  if (opts.reaperIntervalMs && opts.reaperIntervalMs > 0) {
    const timer = setInterval(() => {
      // Counted, not just logged. The reaper has no caller: nothing retries it, nothing notices a
      // sweep that did not happen, and its two jobs — expiring an abandoned session, promoting a
      // queued one — fail as "a device is stuck" and "my run never started" hours later and
      // somewhere else. `mfarm_reaper_failures_total` is the only place that failure is legible.
      const t0 = process.hrtime.bigint();
      void reap()
        .then((r) => {
          reaperRuns.inc();
          reaperExpired.inc({}, r.expired);
          reaperPromoted.inc({}, r.promoted);
        })
        .catch((err: Error) => {
          reaperFailures.inc();
          app.log.error({ err }, 'reaper failed');
        })
        .finally(() => reaperDuration.observe({}, Number(process.hrtime.bigint() - t0) / 1e9));
    }, opts.reaperIntervalMs);
    timer.unref?.();
    app.addHook('onClose', async () => clearInterval(timer));

    /**
     * FINISH THE OPERATIONS THAT OUTLIVED THEIR OWN REQUEST — ADR-0038.
     *
     * A power operation watches a machine for twenty-five seconds and then answers honestly; on this
     * farm a GCE stop takes longer, so it answers `accepted` and the row stays open. Nothing closed
     * it, and an audit log full of operations that never finished stops answering the question it
     * exists for: did anything actually change?
     *
     * ON THE REAPER'S TIMER RATHER THAN ITS OWN, because it is the same kind of work — a bounded
     * sweep that reconciles what the world says with what the database believes — and a second timer
     * would be a second thing to forget to start. It does NOT ride `reap()` itself: a failure to
     * reach the cloud API must not count as a reaper failure, which is the metric that says sessions
     * are not being expired.
     *
     * SILENT WHEN THERE IS NOTHING TO DO, which is almost always: it costs one indexed query against
     * a partial index over rows that are nearly all settled.
     */
    const reconciler = setInterval(() => {
      void reconcileOperations()
        .then((r) => {
          if (r.settled || r.gaveUp) {
            app.log.info({ ...r }, 'settled infrastructure operations that outlived their request');
          }
        })
        .catch((err: Error) => app.log.warn({ err }, 'could not reconcile infrastructure operations'));
      // Snapshots too (ADR-0053): one that was still being written when its request returned is
      // finished here, from the snapshot's own state. Its own promise, so a provider that will not
      // answer about a snapshot cannot stop a power operation being settled.
      void reconcileSnapshots()
        .then((r) => {
          if (r.settled || r.gaveUp) {
            app.log.info({ ...r }, 'settled snapshot operations that outlived their request');
          }
        })
        .catch((err: Error) => app.log.warn({ err }, 'could not reconcile snapshot operations'));
      // A device host nobody has used for an hour is switched off (ADR-0054). Its own promise, for
      // the same reason: a provider that will not answer must not hold up the two above.
      void sweepIdleHosts()
        .catch((err: Error) => app.log.warn({ err }, 'could not sweep idle hosts'));
      // And the other half: a queued session in a region with no host up starts one (ADR-0081).
      void sweepQueuedDemand()
        .catch((err: Error) => app.log.warn({ err }, 'could not start a host for a queued session'));
    }, opts.reaperIntervalMs);
    reconciler.unref?.();
    app.addHook('onClose', async () => clearInterval(reconciler));

    /**
     * SEND WHAT THE INTEGRATIONS OUTBOX HOLDS (ADR-0059 §5). Its own timer, faster than the reaper's,
     * because a person waiting for a Slack thread notices thirty seconds. One indexed query against a
     * partial index when there is nothing to send. A failed turn is logged and the next one runs:
     * every row it held is either settled or taken back when its lease runs out.
     */
    const outbox = setInterval(() => {
      void sendDue({ signingKeyPem: app.signingKey.privateKeyPem, log: app.log })
        .catch((err: Error) => app.log.warn({ err }, 'could not send the integration outbox'));
    }, opts.outboxIntervalMs ?? 2_000);
    outbox.unref?.();
    app.addHook('onClose', async () => clearInterval(outbox));

    /** MISSIONS (ADR-0058 §8): one claimer per process, rows and SKIP LOCKED for correctness beyond one. */
    // Each mission kind its own stages (E5.1): a build smoke test's, or an exploration's.
    const stopMissions = startMissionLoop(MISSION_STAGES, {
      gate: () => app.aiGate(), recheckMs: opts.missionRecheckMs, log: app.log,
    }, opts.missionIntervalMs ?? 2_000);
    app.addHook('onClose', async () => stopMissions());
    if (opts.scheduleIntervalMs && opts.scheduleIntervalMs > 0) {
      const stopSchedules = startScheduleLoop(opts.scheduleIntervalMs, app.log);
      app.addHook('onClose', async () => stopSchedules());
    }
  }

  return app;
}
