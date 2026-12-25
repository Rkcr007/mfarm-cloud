import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { withTenant, withSystem } from '../../db.ts';
import { allocate, release, queueStanding, type QueueStanding } from '../../allocator.ts';
import { TUNNEL_CAPABILITY, describeDeviceSettings } from '@mfarm/protocol';

/**
 * The queue standing, as JSON.
 *
 * `estimatedStartAt` is nullable and often null, and that is deliberate rather than a gap — see
 * `queue_standing` in migration 043. A confident wrong number is what makes people stop trusting a
 * queue, so this reports what can be proved and omits the field where it cannot.
 */
const queueJson = (q: QueueStanding) => ({
  position: q.position,
  ahead: q.ahead,
  ...(q.estimatedStartAt ? { estimatedStartAt: q.estimatedStartAt.toISOString() } : {}),
});

/**
 * The same thing in a sentence, because the caller most likely to read it is a person watching a
 * CI log rather than a program.
 *
 * "about" and "at the latest" carry the honest shape of the estimate: it reads the LEASE, which is
 * the latest a session may run rather than when it will actually end, so the real wait is usually
 * shorter. A queue that is early is a queue people trust.
 */
function queueSentence(q: QueueStanding): string {
  const place = q.ahead === 0
    ? 'You are next in the queue'
    : `You are ${q.position}${nth(q.position)} in the queue, behind ${q.ahead} session${q.ahead === 1 ? '' : 's'}`;
  if (!q.estimatedStartAt) {
    return `No device is free right now. ${place}; the session will start automatically.`;
  }
  const mins = Math.max(1, Math.round((q.estimatedStartAt.getTime() - Date.now()) / 60_000));
  return `No device is free right now. ${place}. A device frees up in about ${mins} minute`
    + `${mins === 1 ? '' : 's'} at the latest; the session will start automatically.`;
}

/** ADR-0081: what a queued caller is told about a stopped farm. `state` is what the farm is doing. */
function hostStartJson(plan: AutoStartPlan, message: string) {
  return {
    state: plan.kind === 'refused' ? 'not-starting' : 'starting',
    ...(plan.kind === 'start' || plan.kind === 'starting' ? { hostname: plan.hostname, etaMinutes: autoStartEtaMinutes() } : {}),
    message,
  };
}

/** 1st, 2nd, 3rd, 4th. The 11-13 exception is why this is not `['st','nd','rd'][n-1]`. */
function nth(n: number): string {
  if (n % 100 >= 11 && n % 100 <= 13) return 'th';
  return { 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] ?? 'th';
}
import { openUserAttempt } from '../../attempts.ts';
import { actOnPlan, autoStartEtaMinutes, autoStartSentence, planAutoStart, type AutoStartPlan } from '../../infra/autoStart.ts';
import { mintSessionToken, DEFAULT_TTL_SECONDS } from '../../tokens.ts';
import { mintIce, type IceBlock } from '../../turn.ts';
import { loadConfig } from '../../config.ts';
import { requireTenant } from '../server.ts';
import { notFound, badRequest } from '../errors.ts';
import { idempotencyKey, claim, complete, abandon } from '../idempotency.ts';
import { recordSessionEvent } from '../../executionEvents.ts';
import { fromRequest, recordSecurityEvent } from '../../audit.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const createSchema = {
  body: {
    type: 'object',
    required: ['region', 'platform'],
    additionalProperties: false,
    properties: {
      region: { type: 'string', minLength: 1, maxLength: 64 },
      platform: { type: 'string', enum: ['android', 'ios'] },
      tier: { type: 'string', enum: ['cuttlefish', 'avd', 'container', 'simulator', 'physical'] },
      ttlMinutes: { type: 'integer', minimum: 1, maximum: 240 },
      requested: { type: 'object' },
      // Capabilities the device must declare, e.g. ["webdriver"]. Distinct from `requested`, which
      // is an opaque tenant blob: these are scheduling input, and the allocator records them on the
      // session so promotion off the queue re-applies the same constraints.
      //
      // Without this the CLI could not allocate a device it can then drive over WebDriver — it would
      // get any device, and binding would fail at the hub with "no automation server" (ADR-0002 D1).
      requireCapabilities: {
        type: 'array', maxItems: 8, uniqueItems: true,
        items: { type: 'string', minLength: 1, maxLength: 64 },
      },
      /**
       * The device CLASS, when the caller is asking for one — scheduling input, like
       * `requireCapabilities` and unlike the opaque `requested` blob above.
       *
       * `matchProfile` exists because "no profile" is a class somebody can genuinely ask for: this
       * farm has unprofiled devices and a picker offering them has to be able to mean it. With one
       * nullable field that request is indistinguishable from "any device". Nullable rather than
       * absent-only for the same reason.
       *
       * Both omitted by the CLI and the WebDriver hub, whose behaviour is therefore unchanged.
       */
      profile: { type: ['string', 'null'], maxLength: 64 },
      matchProfile: { type: 'boolean' },
    },
  },
} as const;

interface CreateBody {
  region: string;
  platform: 'android' | 'ios';
  tier?: 'cuttlefish' | 'avd' | 'container' | 'simulator' | 'physical';
  ttlMinutes?: number;
  requested?: Record<string, unknown>;
  requireCapabilities?: string[];
  profile?: string | null;
  matchProfile?: boolean;
}

/** States in which a session has a device and can still be driven. Outside these there is nothing
 *  to hand coordinates for, and minting a token would produce a credential for a device somebody
 *  else now holds. */
const LIVE_STATES = new Set(['ALLOCATING', 'ACTIVE']);

interface HostRow {
  id: string;
  endpoint: string | null;
  region: string;
}

/**
 * Where a BROWSER opens the data-plane socket for a session on this host (ADR-0007).
 *
 * Distinct from `hosts.endpoint`, which is where a program on the same network dials and which the
 * worker registers for itself. A browser cannot use that one: it is loopback or a VPC address, and a
 * page served over HTTPS cannot open a plain-ws socket to either. So the route is composed from the
 * console's own origin, and the console's TLS ingress proxies `/dp/<hostId>` to the worker.
 *
 * The host id is in the PATH rather than in a query string because a proxy routes on paths. It
 * discloses nothing: it is fleet infrastructure, it is already in every session's response, and it
 * authorises nothing on its own — the socket still refuses everything until a signed grant arrives.
 *
 * ---------------------------------------------------------------- SAME ORIGIN IS THE DEFAULT
 *
 * This used to return null unless `DATA_PLANE_PUBLIC_BASE` named an absolute `wss://` origin, and
 * that was a bug with an expensive shape: `setup-ingress.sh` already proxies `/dp/*` through the
 * console's own TLS name — it has since ADR-0007, and over the agent tunnel since ADR-0011 — while
 * `deploy/docker-compose.prod.yml` leaves the variable empty. So the ingress was routing the live
 * view and the API was telling the browser no route existed. On a tunnelled host it went further
 * and REFUSED THE SESSION outright (see the guard that used to sit below).
 *
 * A RELATIVE PATH is the fix, and it is the whole fix. `new WebSocket('/dp/<id>')` on a page served
 * over HTTPS resolves against the document's base url and upgrades the scheme, so the browser opens
 * `wss://<this console>/dp/<id>` — the exact url the ingress is already listening for. Nothing has
 * to be configured, the CSP stays `connect-src 'self'` because the socket is genuinely same-origin,
 * and there is no second externally exposed port for anyone to forget to firewall.
 *
 * `DATA_PLANE_PUBLIC_BASE` still wins where it is set, and it keeps its one real use: a worker
 * reached DIRECTLY on its own host and port, which is what a developer running the API and a fake
 * farm on one laptop has. That is the case that genuinely needs a second origin named, and naming
 * one is now an explicit act rather than the only way to make the feature work at all.
 */
function browserEndpoint(hostId: string): string {
  const base = loadConfig().dataPlanePublicBase;
  return base
    ? `${base}/${encodeURIComponent(hostId)}`
    : `/dp/${encodeURIComponent(hostId)}`;
}

/**
 * The host behind a device, on the owner pool.
 *
 * `hosts` is fleet infrastructure with no `org_id`, so this cannot go through `withTenant` — the
 * tenant-scoped read is the session row, and that has already happened by the time this is called.
 */
function hostForDevice(deviceId: string): Promise<HostRow | undefined> {
  return withSystem(async (c) => {
    const { rows } = await c.query<HostRow>(
      `SELECT h.id, h.endpoint, h.region
         FROM devices d JOIN hosts h ON h.id = d.host_id
        WHERE d.id = $1`,
      [deviceId],
    );
    return rows[0];
  });
}

/**
 * Did this caller ask for a tunnel? Both spellings, matching `pickTunnel` in `proxy-router.ts`.
 *
 * The two must agree: this one decides which devices may be allocated and that one decides whether
 * a request is routed, and a session allocated on one reading and refused on the other is a device
 * that installs, runs and reaches nothing.
 */
function tunnelRequested(bag: Record<string, unknown> | undefined): boolean {
  if (!bag || typeof bag !== 'object') return false;
  const v = bag[TUNNEL_CAPABILITY] ?? bag.tunnel;
  return typeof v === 'string' && v.length > 0;
}

export async function sessionRoutes(app: FastifyInstance) {
  /**
   * Allocate a device and return the DATA PLANE coordinates.
   *
   * The response is the whole of v2 decision 2 in practice: the API hands back a worker endpoint and
   * a short-lived signed token, and then has nothing further to do with the session. The browser
   * connects straight to the worker. No frame and no tap ever transits this process.
   */
  app.post<{ Body: CreateBody }>('/sessions', { schema: createSchema }, async (req, reply) => {
    const { orgId } = requireTenant(req);
    const idemKey = idempotencyKey(req.headers['idempotency-key']);

    if (idemKey) {
      const outcome = await claim(orgId, idemKey, 'POST', '/v1/sessions', req.body);
      if (outcome.kind === 'replay') {
        return reply.code(outcome.statusCode).header('idempotent-replay', 'true').send(outcome.body);
      }
    }

    // The claim is held from here on, so every failure path has to release it — otherwise one
    // transient error makes the client's own retry collide with its abandoned claim.
    try {
      return await createSession(req, reply, orgId, idemKey);
    } catch (err) {
      if (idemKey) await abandon(orgId, idemKey).catch(() => {});
      throw err;
    }
  });

  async function createSession(
    req: { body: CreateBody; principal?: FastifyRequest['principal'] },
    reply: FastifyReply,
    orgId: string,
    idemKey: string | null,
  ) {
    const alloc = await allocate({
      orgId,
      /**
       * WHO OPENED IT, when that is a person (#354). It was `null` for every caller, so
       * `sessions.user_id` was never written and the list's holder join never found anyone: the
       * Fleet said "A session is holding it" about a device the reader had just started, and could
       * never say "in use by priya". An API key is not a person and stays null — which is the
       * ordinary case, every CI run.
       */
      userId: req.principal?.kind === 'user' ? req.principal.userId : null,
      region: req.body.region,
      platform: req.body.platform,
      tier: req.body.tier ?? null,
      ttlMinutes: req.body.ttlMinutes,
      requested: req.body.requested,
      /**
       * A session that named a tunnel needs a device that can actually be pointed at one (ADR-0037).
       *
       * DERIVED HERE RATHER THAN DEMANDED OF THE CALLER, and the hub does the same thing on its own
       * path. `mfarm:tunnel` is the request; `network-proxy` is what serving it requires, and a
       * client should not have to know the second name to get the first thing. Added rather than
       * replacing, so a caller that asked for other capabilities still gets them.
       */
      requireCapabilities: tunnelRequested(req.body.requested)
        ? [...new Set([...(req.body.requireCapabilities ?? []), 'network-proxy'])]
        : req.body.requireCapabilities,
      profile: req.body.profile ?? null,
      matchProfile: req.body.matchProfile ?? false,
    });

    let status: number;
    let payload: Record<string, unknown>;

    if (alloc.deviceId === null) {
      // Queued is a success, not a failure: the client holds a real session id and can poll or wait
      // for the webhook. Returning 409 here is what forces clients to build their own retry loops.
      status = 202;

      /**
       * WHERE THEY STAND, not merely that they are queued (migration 043).
       *
       * "No device is free right now" over fifteen minutes of a CI log is indistinguishable from a
       * hang, and the difference between a person waiting calmly and a person killing the job is
       * entirely in whether the queue said anything.
       *
       * Best-effort: a standing that cannot be computed must not turn a successful queue into a
       * 500. The session is real and pollable either way, and this is a courtesy on top of it.
       */
      const standing = await queueStanding(orgId, alloc.sessionId).catch((e: Error) => {
        // `console`, not the request logger: this arm runs inside a helper whose `req` is narrowed
        // to its body, and reaching for the logger here would be a type error standing in for a
        // real question — which is whether a failure to count a queue is worth a request-scoped
        // log line at all. It is not; nothing is broken for the caller.
        console.warn(`[sessions] could not compute queue standing for ${alloc.sessionId}: ${e.message}`);
        return null;
      });

      /**
       * A COLD FARM STARTS A HOST FOR THIS SESSION (ADR-0081). When every device host in the region
       * is stopped (the idle stop's doing, usually), the queue would otherwise wait for an operator.
       * The start is not awaited: the provider can take half a minute to accept it, and the caller
       * already has its answer. Best-effort like the standing above.
       */
      const plan = await planAutoStart(req.body.region).catch(() => null);
      if (plan) {
        void actOnPlan(req.body.region, plan,
          `session ${alloc.sessionId} was queued for ${req.body.region} and no device host there was running`);
      }
      const hostNote = plan ? autoStartSentence(plan) : null;

      payload = {
        // `queue` INSIDE the session, matching `GET /v1/sessions/:id`. A field that lives beside
        // the session on one endpoint and inside it on the other is a client bug waiting to be
        // written, and the CLI reads both.
        session: {
          id: alloc.sessionId, state: 'QUEUED', deviceId: null,
          ...(standing ? { queue: queueJson(standing) } : {}),
          ...(plan && hostNote ? { hostStart: hostStartJson(plan, hostNote) } : {}),
        },
        message: hostNote ?? (standing
          ? queueSentence(standing)
          : 'No device is free right now. The session is queued and will start automatically.'),
      };
    } else {
      const host = await hostForDevice(alloc.deviceId!);

      if (!host?.endpoint) {
        // A device whose host has no data-plane endpoint cannot serve a session. Give the device
        // back immediately rather than leaving it reserved against a session that can never connect.
        await release(orgId, alloc.sessionId, 'no_endpoint');
        throw badRequest('The allocated device has no data-plane endpoint configured. Its host must register an endpoint before it can take sessions.');
      }

      /**
       * A TUNNELLED HOST HAS NO DIALABLE ADDRESS, AND THE INGRESS IS THE ONLY WAY IN.
       *
       * `endpoint` is `mfarm+tunnel:/dp` for an agent on a laptop — a marker, not a url, exactly as
       * `automation_endpoint` is since ADR-0011. The browser uses `browserEndpoint` for every host,
       * so `mfarm+tunnel:/dp` is never handed to a client as something to open.
       *
       * THE GUARD THAT USED TO SIT HERE IS GONE, and its absence is the fix rather than a
       * regression. It released the device and refused the session when `DATA_PLANE_PUBLIC_BASE`
       * was unset — which is the DEFAULT in `deploy/docker-compose.prod.yml`, while
       * `setup-ingress.sh` was already proxying `/dp/*` on the console's own name. So the one
       * configuration the deployment scripts actually produce was the one that could not allocate a
       * session on a tunnelled host. `browserEndpoint` now returns a same-origin path for exactly
       * that case, so there is no longer a state in which the address is missing.
       */
      const browser = browserEndpoint(host.id);

      const token = mintSessionToken(
        { sid: alloc.sessionId, did: alloc.deviceId, org: orgId, fence: alloc.fence!, aud: host.id },
        app.signingKey.privateKeyPem,
      );

      /**
       * THE USER'S ONE ATTEMPT (migration 033).
       *
       * Opened HERE, at the moment a device is actually held, rather than at the top of this
       * handler — a queued session has no device to attribute an attempt to, and a request that
       * fails before allocation is not an attempt at anything.
       *
       * Exactly one of these exists per session, enforced by a partial unique index rather than by
       * this being the only caller. Every retry MFARM performs afterwards to recover its own
       * infrastructure is an `infra-retry` row and never becomes a second user attempt: the farm
       * absorbs its own recovery, which is the whole accounting rule.
       *
       * Logged and swallowed, never thrown. This row is accounting and diagnosis; the session is
       * the product, and failing a customer's allocation to protect a counter would be the wrong
       * trade in a way that is obvious only after it has happened (the rule `executionEvents.ts`
       * already sets for the timeline). At error level, though — a missing user attempt makes a
       * number wrong rather than a chart sparse.
       */
      try {
        await openUserAttempt(alloc.sessionId);
      } catch (err) {
        // `console` rather than the request logger, for the reason `executionEvents.ts` gives:
        // this same call is made from handler, reaper and worker paths, and threading a logger
        // through all three to report an accounting write would weigh more than the failure does.
        console.error(
          `[attempts] could not record the user attempt for session ${alloc.sessionId}:`,
          err instanceof Error ? err.message : err,
        );
      }

      status = 201;
      payload = {
        session: {
          id: alloc.sessionId,
          state: alloc.state,
          deviceId: alloc.deviceId,
          fence: alloc.fence,
          region: host.region,
        },
        dataPlane: {
          endpoint: host.endpoint,
          browserEndpoint: browser,
          token,
          expiresInSeconds: DEFAULT_TTL_SECONDS,
        },
      };
    }

    if (idemKey) await complete(orgId, idemKey, status, payload);
    return reply.code(status).send(payload);
  }

  /**
   * Recent sessions for this org, newest first.
   *
   * Deliberately NOT paginated by offset. Sessions are append-only and a farm generates them
   * steadily, so an offset walks a shifting list; a caller who needs more than this asks for a
   * larger limit or filters by state. `limit` is clamped rather than validated into an error,
   * because the console asking for too many is not worth a failed page.
   *
   * No data-plane token here, unlike GET /sessions/:id. A list is a browsing surface and minting a
   * live device credential for every row of it would hand out N credentials to answer one question.
   */
  app.get<{ Querystring: { limit?: string; state?: string } }>('/sessions', async (req) => {
    const { orgId } = requireTenant(req);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const state = typeof req.query.state === 'string' ? req.query.state : undefined;

    const rows = await withTenant(orgId, async (c) => {
      const { rows } = await c.query(
        `SELECT s.id, s.state, s.device_id, s.region, s.created_at, s.started_at, s.ended_at,
                s.end_reason, s.name, d.local_id AS device_local_id, d.model AS device_model,
                s.run_id, r.external_id AS run_external_id, r.name AS run_name,
                s.expires_at, u.email AS holder_email, s.user_id AS holder_id
           FROM sessions s
           LEFT JOIN devices d ON d.id = s.device_id
           LEFT JOIN runs r    ON r.id = s.run_id
           -- WHO IS HOLDING IT, and WHEN THEY GIVE IT BACK.
           --
           -- The fleet's capacity view answers one question - can I get a device right now, and if
           -- not, why not - and it cannot answer the second half without these two. "In use" tells
           -- somebody to go away; "in use by priya, 12 minutes left" tells them whether to wait.
           --
           -- NOT A DISCLOSURE. The sessions table carries FORCE ROW LEVEL SECURITY scoped to the
           -- org, so this join can only ever surface a colleague inside the same organisation - the
           -- same people already listed on the Team page. A LEFT join because a session opened by
           -- an API key has no user, and that is the ordinary case (every CI run).
           --
           -- NO BACKTICKS IN HERE. This is inside a template literal, so one ends the string and
           -- TypeScript then reports a syntax error pointing at prose several lines away.
           LEFT JOIN users u   ON u.id = s.user_id
          WHERE ($1::text IS NULL OR s.state = $1::session_state)
          ORDER BY s.created_at DESC
          LIMIT $2`,
        [state ?? null, limit],
      );
      return rows;
    });

    return {
      sessions: rows.map((r: Record<string, unknown>) => ({
        id: r.id,
        /**
         * The TEST this session is running, from `mfarm:name` (migration 048).
         *
         * The reason this list is worth reading during a run rather than after it: two phones and
         * two uuids say nothing, and two phones with scenario names on them say which one is stuck.
         */
        name: r.name ?? null,
        state: r.state,
        region: r.region,
        deviceId: r.device_id,
        device: r.device_local_id ?? r.device_model ?? null,
        createdAt: r.created_at,
        startedAt: r.started_at,
        endedAt: r.ended_at,
        endReason: r.end_reason,
        // The lease, so a queued reader can see when the device in front of them frees up. Sent as
        // the instant rather than as a remaining duration: a duration computed here is stale by the
        // time it renders, and the console already ticks every second.
        expiresAt: r.expires_at,
        // Null for a session an API key opened, which is most of them. The console shows the key's
        // run id instead where there is one — see `holderOf`.
        holder: r.holder_email ?? null,
        // The PERSON who opened it, by id (#355): "Your sessions" in the console means these, and an
        // email is a worse key for "is this me" than the id `/auth/me` already returns.
        holderId: r.holder_id ?? null,
        // Both ids: the uuid is what links to the run, `runId` is the name the caller gave it and
        // the only one they will recognise in their own CI.
        run: r.run_id
          ? { id: r.run_id, runId: r.run_external_id, name: r.run_name ?? null }
          : null,
      })),
    };
  });

  app.get<{ Params: { id: string } }>('/sessions/:id', async (req) => {
    const { orgId } = requireTenant(req);
    const row = await withTenant(orgId, async (c) => {
      const { rows } = await c.query(
        `SELECT s.id, s.state, s.device_id, s.fence, s.region, s.created_at, s.started_at,
                s.expires_at, s.ended_at, s.end_reason, s.name,
                s.run_id, r.external_id AS run_external_id, r.name AS run_name,
                -- WHAT WAS ASKED FOR, so the console can tell whether it got it.
                --
                -- The constraints column is where migration 006 records the scheduling inputs so
                -- promote_queued can re-apply them minutes later; ADR-0025 added the device class
                -- to it. Reading it back is what lets a session say "you asked for an X1 Pro and
                -- you have an unprofiled device" instead of silently handing over a different
                -- screen -- document 08's handover panel, which had no data behind it.
                --
                -- Only meaningful when the caller CONSTRAINED. A CLI or hub request that named no
                -- class asked for nothing in particular and cannot have been disappointed.
                --
                -- No backticks in here: this is inside a JS template literal, and one ends the
                -- string on a line of prose. TS1005 then points at the next SQL keyword.
                s.constraints->>'profile'   AS requested_profile,
                (s.constraints->>'matchProfile')::boolean AS matched_profile,
                -- What the phone was set to for this session (ADR-0064 section 5, migration 077).
                s.requested->'mfarm:deviceSettings' AS device_settings
           FROM sessions s
           LEFT JOIN runs r ON r.id = s.run_id
          WHERE s.id = $1`,
        [req.params.id],
      );
      return rows[0];
    });
    // RLS makes another org's session indistinguishable from a nonexistent one, which is the
    // correct disclosure boundary — a 403 here would confirm the id exists.
    if (!row) throw notFound('Session');

    /**
     * The data-plane block, and the reason this endpoint mints a token at all (known issue 9).
     *
     * Two things made its absence a real bug rather than an omission. A session created on the
     * QUEUED path gets no coordinates from `POST` — there is no device yet — so `mfarm run` had
     * nothing to hand its child once the reaper promoted the session, and anything speaking the raw
     * data plane simply did not work after a wait. And a session token lives for
     * DEFAULT_TTL_SECONDS (120s), so even on the immediate path the coordinates from `POST` go
     * stale during any run longer than two minutes and there was nowhere to refresh them.
     *
     * Minting on a GET is safe because it discloses nothing new: the caller already proved they are
     * the org that owns this session — RLS returned the row — and the claims are exactly those
     * `POST` would have issued. What it must not do is mint for a session that has ended, which is
     * why LIVE_STATES is checked rather than just `device_id IS NOT NULL`: a device is reassigned
     * the moment it is reset, and a token naming a fence that has moved on is a credential for
     * someone else's device. The worker's fence check would reject it, but a token that has to be
     * rejected should never have been issued.
     */
    let dataPlane: {
      endpoint: string;
      browserEndpoint: string;
      token: string;
      expiresInSeconds: number;
    } | undefined;
    /**
     * Relay credentials, minted on exactly the same condition as the token above.
     *
     * The condition is the point. ICE credentials for an ENDED session are bandwidth granted to
     * whoever holds that device now — not a screen leak, because the grant is separate and this
     * carries no device id, but still a thing issued to someone with no reason to have it.
     */
    let ice: IceBlock | null = null;
    if (row.device_id && row.fence !== null && LIVE_STATES.has(row.state)) {
      const host = await hostForDevice(row.device_id);
      // An endpoint-less host is a real state (a worker registered before it had one), not an
      // error. `POST` releases the device in that case because it is mid-allocation and can still
      // undo it; here the session is already running, so the honest answer is coordinates omitted.
      if (host?.endpoint) {
        ice = mintIce(row.id, loadConfig(), process.env.TURN_SECRET);
        dataPlane = {
          endpoint: host.endpoint,
          browserEndpoint: browserEndpoint(host.id),
          token: mintSessionToken(
            {
              sid: row.id,
              did: row.device_id,
              org: orgId,
              fence: Number(row.fence),
              aud: host.id,
            },
            app.signingKey.privateKeyPem,
          ),
          expiresInSeconds: DEFAULT_TTL_SECONDS,
        };
      }
    }

    /**
     * A POLLING CALLER NEEDS THIS MORE THAN THE ONE WHO JUST QUEUED (migration 043).
     *
     * `mfarm run` polls this endpoint every few seconds while it waits, and the POST's answer is
     * already stale by the second poll — the position moves as other sessions are promoted, and
     * watching it move is most of what makes a wait tolerable.
     *
     * Only for a QUEUED session, and best-effort: this endpoint also mints a session token and
     * serves the data plane, and none of that may fail over a courtesy.
     */
    const standing = row.state === 'QUEUED'
      ? await queueStanding(orgId, req.params.id).catch(() => null)
      : null;
    // ADR-0081: whether the farm is starting a host for this queue. Read only; the sweep acts.
    const plan = row.state === 'QUEUED' ? await planAutoStart(row.region).catch(() => null) : null;
    const hostNote = plan ? autoStartSentence(plan) : null;

    return {
      session: {
        id: row.id, state: row.state, deviceId: row.device_id,
        /** The test, from `mfarm:name` or the `mfarm-name` hook. Null when the suite never said. */
        name: row.name ?? null,
        ...(standing ? { queue: queueJson(standing) } : {}),
        ...(plan && hostNote ? { hostStart: hostStartJson(plan, hostNote) } : {}),
        fence: row.fence === null ? null : Number(row.fence),
        region: row.region, createdAt: row.created_at, startedAt: row.started_at,
        expiresAt: row.expires_at, endedAt: row.ended_at, endReason: row.end_reason,
        run: row.run_id
          ? { id: row.run_id, runId: row.run_external_id, name: row.run_name ?? null }
          : null,
        // What the phone was set to (ADR-0064 §5). Absent when nothing was asked.
        ...(row.device_settings
          ? { deviceSettings: row.device_settings, deviceSettingsText: describeDeviceSettings(row.device_settings) }
          : {}),
        // Sent only when the caller actually constrained — see the query. Absent means "anything
        // was acceptable", which is a different thing from "asked for nothing and got nothing".
        ...(row.matched_profile
          ? { requestedProfile: row.requested_profile ?? null, matchedProfile: true }
          : {}),
      },
      ...(dataPlane ? { dataPlane } : {}),
      ...(ice ? { ice } : {}),
    };
  });

  app.delete<{ Params: { id: string } }>('/sessions/:id', async (req, reply) => {
    const { orgId } = requireTenant(req);
    // Whose it was, read through RLS BEFORE the release, for the audit log (ADR-0072). A uuid that
    // is not a uuid finds nothing here and the release below answers it.
    const opener = UUID_RE.test(req.params.id)
      ? await withTenant(orgId, async (c) => (await c.query<{ user_id: string | null; email: string | null; device: string | null }>(
        `SELECT s.user_id, u.email, d.local_id AS device FROM sessions s
           LEFT JOIN users u ON u.id = s.user_id LEFT JOIN devices d ON d.id = s.device_id
          WHERE s.id = $1`, [req.params.id])).rows[0] ?? null)
      : null;
    const ok = await release(orgId, req.params.id, 'client_request');
    if (!ok) throw notFound('Active session');
    /**
     * SOMEBODY ELSE'S SESSION, released, is an audit event: a person releasing one a colleague or a
     * CI key opened, or a key releasing one a person opened (#355, ADR-0072). Releasing your own is
     * the ordinary end of a session and is not logged here.
     */
    const p = req.principal;
    const actorUser = p?.kind === 'user' ? p.userId : null;
    if (opener && (opener.user_id ?? null) !== actorUser) {
      await recordSecurityEvent({
        orgId, kind: 'session.released_other', ...(await fromRequest(req)), target: req.params.id,
        targetUserId: opener.user_id, targetEmail: opener.email,
        detail: { device: opener.device, openedBy: opener.user_id ? 'person' : 'api key' },
      });
    }
    /**
     * `device-released`, which is NOT the same event as `session-ended` (migration 030).
     *
     * On the plain WebDriver path the two coincide, which is why the distinction is easy to lose —
     * and it is exactly the case where losing it costs nothing. On the BOUND path (`mfarm run`,
     * ADR-0002 D1) they are minutes apart: `driver.quit()` records `session-ended` and the hub
     * deliberately releases nothing, because the caller still owns the device. THIS is where the
     * lease actually ends and the device goes to CLEANING.
     *
     * Recorded AFTER the release rather than before, so the event cannot claim something the
     * `release_device` call then failed to do.
     */
    await recordSessionEvent(orgId, req.params.id, 'device-released', { reason: 'client_request' });
    return reply.code(204).send();
  });
}
