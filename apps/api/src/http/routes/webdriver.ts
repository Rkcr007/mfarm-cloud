import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { withTenant, withSystem } from '../../db.ts';
import { allocate, activate, release } from '../../allocator.ts';
import { recordTestResult } from './results.ts';
import { requireTenant } from '../server.ts';
import { sessionBindingFromBasic } from '../../auth.ts';
import { mintSessionToken, type SessionClaims } from '../../tokens.ts';
import { ApiError } from '../errors.ts';
import { parseCapabilities, type ParsedCapabilities } from '../webdriver/capabilities.ts';
import { describeAppRef, resolveAppRef, type ResolvedApp } from '../../appref.ts';
import { awaitAppAction, installAbiVerdict, requestAppAction } from '../../appactions.ts';
import { findOrCreateRun, stampSessionRun, type Run } from '../../runs.ts';
import {
  WebDriverError, invalidSessionId, sessionNotCreated, toW3cBody, fromApiError, invalidArgument,
} from '../webdriver/errors.ts';
import { parseTunnelAutomationUrl, DEVICE_SETTINGS_CAPABILITY, describeDeviceSettings, settingsCapabilities, type DeviceSettings } from '@mfarm/protocol';
import { callOverTunnel } from '../automation-tunnel.ts';
import type { TunnelRegistry } from '../tunnel.ts';
import { recordSessionEvent, recordRunEvent } from '../../executionEvents.ts';
import { record, drainCommandLog } from '../../commandLog.ts';
import { clientGone } from '../clientGone.ts';

/**
 * The W3C WebDriver hub — v2 decision 10, and the actual adoption path.
 *
 * A team migrates by changing one URL and adding two capabilities. Their existing Appium suite,
 * their existing client library, their existing CI config: unchanged. That is the whole point, and
 * it is why the wire protocol is the product and the UI is the demo.
 *
 * ---
 *
 * THIS ENDPOINT PROXIES, AND THAT IS A DELIBERATE EXCEPTION TO "never proxy the data plane".
 *
 * Interactive input goes browser -> worker directly, because a human notices 30 ms. WebDriver does
 * not get the same treatment, for two reasons:
 *
 *   1. A WebDriver client resolves ONE base URL and uses it for the session's entire life. There is
 *      no redirect in the protocol and no client-side hook to move a live session to another host.
 *      "One hub URL" and "connect straight to the worker" are mutually exclusive; the hub URL wins,
 *      because that is the thing customers are buying.
 *   2. The automation server must not be publicly reachable. An exposed Appium port is
 *      unauthenticated device control — anyone who finds it owns the device and every session on it.
 *      Proxying means the tenant boundary is enforced in front of it, by code that knows about orgs.
 *
 * The cost is one extra hop of a few milliseconds on commands that already take tens to hundreds of
 * milliseconds inside the device. It does not touch the glass-to-glass number the product is sold on.
 * Media and artifacts never come through here.
 */

/** Appium session creation installs apps and boots drivers; minutes is normal, not pathological. */
const NEW_SESSION_TIMEOUT_MS = Number(process.env.MFARM_WD_NEW_SESSION_TIMEOUT_MS ?? 300_000);
const COMMAND_TIMEOUT_MS = Number(process.env.MFARM_WD_COMMAND_TIMEOUT_MS ?? 180_000);

/**
 * Far above the global limit on purpose. A suite with an implicit wait polls `findElement` in a
 * tight loop, so the control plane's 120/min would fail honest tests as abuse — the exact
 * first-hour experience a migration cannot survive.
 */
const WD_RATE_LIMIT_MAX = Number(process.env.MFARM_WD_RATE_LIMIT_MAX ?? 6_000);

/** `pushFile` and `setClipboard` carry base64 payloads that blow past the 1 MB global limit. APKs
 *  are not meant to travel this way — `appium:app` takes a URL — but a few MB has to work. */
const WD_BODY_LIMIT = Number(process.env.MFARM_WD_BODY_LIMIT ?? 16 * 1024 * 1024);

/**
 * How long `mfarm:appId` will wait for the app to land on the device before giving up.
 *
 * Generous on purpose, and the budget has three parts: up to one heartbeat (10 s) before the worker
 * is even told, the download of an APK it may not have cached, and `adb install` plus the dexopt
 * pass — which on a software-rendered Cuttlefish is the slow one. A session that dies at 30 s
 * because a 150 MB build was still installing is a worse failure than one that took two minutes.
 *
 * Read when the plugin is REGISTERED rather than when this module is parsed, which is the same
 * choice `appRoutes` makes for `loadConfig()` and for the same reason: `import` is hoisted above
 * every statement in the importing file, so a module-scope read happens before a test — or a
 * bootstrap that configures the process — has had a chance to set anything.
 */
const appInstallTimeoutMs = () => Number(process.env.MFARM_WD_APP_INSTALL_TIMEOUT_MS ?? 240_000);

const POLL_INTERVAL_MS = 500;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface UpstreamReply {
  status: number;
  contentType: string;
  text: string;
}

/**
 * Where a device's automation gateway is, and how to get to it.
 *
 * `hostId` is not optional and is not looked up here: every caller has already joined `devices` to
 * `hosts` to mint the grant's `aud`, so asking again would be a second round trip to learn
 * something the caller is holding.
 */
interface UpstreamRoute {
  tunnels: TunnelRegistry;
  hostId: string;
}

/**
 * One request to a device's automation gateway, by whichever transport that gateway advertised.
 *
 * TWO TRANSPORTS, ONE CALLER (ADR-0011). A `mfarm+tunnel:` endpoint means the host is not dialable
 * — a laptop behind NAT, which is how physical devices actually arrive — so the request rides the
 * socket the agent already holds open. Anything else is fetched directly, unchanged, which is what
 * keeps the existing farm on the path it was verified on.
 *
 * The choice is the ENDPOINT'S, not this function's: the agent writes the scheme at registration
 * according to how it can actually be reached, and the hub does what the string says. A hub that
 * guessed — probing, falling back — would sometimes reach a device by a route its operator had
 * deliberately closed.
 *
 * Both branches end in a fully-read body, both throw rather than fabricate a status, and both put a
 * `TimeoutError` on the deadline, because the proxy path reads `e.name` to tell a timeout from a
 * dead host. The callers cannot tell them apart and must not need to.
 */
async function callUpstream(
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
  timeoutMs: number,
  route: UpstreamRoute,
): Promise<UpstreamReply> {
  const tunnelPath = parseTunnelAutomationUrl(url);
  if (tunnelPath) {
    const reply = await callOverTunnel(route.tunnels, route.hostId, tunnelPath, init, timeoutMs);
    return {
      status: reply.status,
      contentType: reply.headers['content-type'] ?? 'application/json; charset=utf-8',
      text: reply.text,
    };
  }

  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  return {
    status: res.status,
    contentType: res.headers.get('content-type') ?? 'application/json; charset=utf-8',
    text: await res.text(),
  };
}

const parseJson = (text: string): unknown => {
  try { return JSON.parse(text); } catch { return undefined; }
};

/**
 * Pull the session id out of an upstream reply, accepting either dialect.
 *
 * Appium 2 answers W3C (`value.sessionId`); some drivers and every 1.x server answer JSONWP
 * (top-level `sessionId`). We speak to whatever is actually there rather than requiring the fleet to
 * be homogeneous.
 */
function readUpstreamSession(body: unknown): { id: string; capabilities: Record<string, unknown> } | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  const value = (typeof b.value === 'object' && b.value !== null ? b.value : {}) as Record<string, unknown>;
  const id = (typeof value.sessionId === 'string' ? value.sessionId : undefined)
    ?? (typeof b.sessionId === 'string' ? b.sessionId : undefined);
  if (!id) return null;
  const caps = (typeof value.capabilities === 'object' && value.capabilities !== null
    ? value.capabilities
    : value) as Record<string, unknown>;
  return { id, capabilities: caps };
}

/** Whatever the upstream said went wrong, in one line a test author can act on. */
function upstreamFailureMessage(reply: UpstreamReply): string {
  const body = parseJson(reply.text) as { value?: { message?: string; error?: string } } | undefined;
  const detail = body?.value?.message ?? body?.value?.error ?? reply.text.slice(0, 500);
  return detail?.trim() ? detail.trim() : `automation server returned HTTP ${reply.status}`;
}

/** Capability values a suite may legitimately send that must not end up sitting in our database. */
const SECRET_KEY = /pass(word)?|secret|token|credential|apikey|api_key|authorization/i;

function redact(caps: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(caps)) out[k] = SECRET_KEY.test(k) ? '[redacted]' : v;
  return out;
}

export async function webdriverRoutes(app: FastifyInstance) {
  /**
   * The credential the automation hop travels under (ADR-0004).
   *
   * Appium binds loopback, so something on the worker has to terminate the connection and forward —
   * and that something must be able to tell an authorised request from a stranger's. This is that
   * proof, and it is deliberately the SAME token a browser presents to drive a device: minted with
   * the control plane's Ed25519 key, verifiable offline by a worker that holds only the public half,
   * scoped to one session, one device and one host, and valid for two minutes.
   *
   * The alternative was a private network, which authenticates the packet's origin rather than the
   * request — so every peer on it could drive every device. See ADR-0004 for why that is worse
   * rather than simpler.
   *
   * A bare Appium ignores the header, so sending it is safe before the worker-side gateway exists.
   */
  const grantHeader = (claims: Omit<SessionClaims, 'iat' | 'exp'>) => ({
    authorization: `Bearer ${mintSessionToken(claims, app.signingKey.privateKeyPem)}`,
  });

  // Registered under two prefixes (Appium 2 serves at `/`, Selenium Grid and Appium 1 at `/wd/hub`),
  // so the proxy has to know which one it was reached through to reconstruct the upstream path.
  const prefix = app.prefix;

  /**
   * Every failure under this prefix must come back in the W3C envelope. The control plane's own
   * `{error:{...}}` shape is opaque to a WebDriver client, which is how an expired API key turns
   * into "unknown server-side error" in someone's CI log.
   */
  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof WebDriverError) {
      return reply.code(err.statusCode).type('application/json').send(toW3cBody(err, req.id));
    }
    if (err instanceof ApiError) {
      const w = fromApiError(err.statusCode, err.code, err.message);
      return reply.code(w.statusCode).type('application/json').send(toW3cBody(w, req.id));
    }
    // 413 from bodyLimit, 415 from a content-type Appium's HTTP layer chose, 429 from the limiter:
    // all thrown with a status attached, and all indistinguishable from a crash without this.
    const status = (err as { statusCode?: number }).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      const w = fromApiError(status, 'client_error', err.message);
      return reply.code(status).type('application/json').send(toW3cBody(w, req.id));
    }
    req.log.error({ err, reqId: req.id }, 'unhandled error in webdriver hub');
    const w = new WebDriverError('unknown error', 'Internal error. Quote the requestId when reporting it.', { mfarmCode: 'internal' });
    return reply.code(500).type('application/json').send(toW3cBody(w, req.id));
  });

  const routeOpts = {
    bodyLimit: WD_BODY_LIMIT,
    config: {
      rateLimit: {
        max: WD_RATE_LIMIT_MAX,
        timeWindow: '1 minute',
        // Returns an Error, not a body: the plugin throws this, so a plain object would arrive at
        // the error handler unrecognised and come back as a 500 instead of a 429.
        errorResponseBuilder: (_req: FastifyRequest, ctx: { ttl: number; statusCode: number }) =>
          fromApiError(
            ctx.statusCode,
            'rate_limited',
            `Rate limit exceeded. Retry after ${Math.ceil(ctx.ttl / 1000)}s.`,
          ),
      },
    },
  };

  // ---------------------------------------------------------------- status

  /**
   * Unauthenticated by design: clients call it to check the hub is alive before they have done
   * anything, and it discloses nothing tenant-specific.
   */
  app.get('/status', routeOpts, async () => ({
    value: {
      ready: true,
      message: 'mfarm WebDriver hub. Send platformName plus mfarm:region to POST /session; '
        + 'add mfarm:appId to have a build from your app library installed first.',
      build: { version: process.env.MFARM_VERSION ?? 'dev' },
    },
  }));

  // ---------------------------------------------------------------- new session

  app.post('/session', routeOpts, async (req, reply) => {
    const { orgId } = requireTenant(req);
    // Registered before the first await, because that is the window it has to cover: both waits
    // below can run for minutes, and a client that hangs up during one of them should give its
    // device back rather than hold it for the session's whole TTL. See `clientGone`.
    const gone = clientGone(reply);
    const caps = parseCapabilities(req.body, {
      defaultRegion: process.env.MFARM_DEFAULT_REGION,
      urlSessionId: sessionBindingFromBasic(req.headers.authorization),
    });

    // Resolved BEFORE anything is allocated. A typo in `mfarm:appId` is the caller's mistake and
    // costs nothing to catch here; catching it after allocation would have spent a device lease —
    // and, when the farm is busy, a queue wait — to say "no such build".
    const build = caps.appRef ? await resolveApp(orgId, caps) : null;

    // The run is found-or-created here for the same reason, and it is cheap: one INSERT that
    // usually conflicts. Doing it before allocation means a run row exists even for a session that
    // never gets a device, which is correct — a CI job whose twenty tests all failed to allocate is
    // a run that happened and produced nothing, and that is exactly what somebody will come looking
    // for. Names are per-org and reused on purpose, so this creates one row per run, not per test.
    const run = caps.runId
      ? await withTenant(orgId, (c) => findOrCreateRun(c,
          { orgId, externalId: caps.runId!, ...(caps.runName ? { name: caps.runName } : {}) }))
      : null;

    // Two ways in, and which one it is decides who owns the device afterwards.
    //
    //   bind      — the caller already allocated a session and is telling us to drive it. They keep
    //               the lifecycle; we borrow the device and give back nothing (ADR-0002 D1).
    //   allocate  — a plain WebDriver client with only a hub URL. We allocate, and we are then
    //               responsible for releasing on every exit path.
    const bound = caps.bindSessionId
      ? await bind(orgId, caps.bindSessionId, caps.platform, caps.region)
      : null;

    let sessionId: string;
    let deviceId: string | null;
    let fence: number | null;
    /**
     * How long capacity was waited for before this session got a device.
     *
     * Declared out here with the other three rather than beside the wait that sets it, because the
     * timeline is written further down in a different block — and it is the single most common
     * question about a slow run ("four of those six minutes were queueing"), which the session rows
     * cannot answer afterwards: a queued allocation and an instant one leave identical rows.
     */
    let queuedMs = 0;
    const hubAllocated = bound === null;

    if (bound) {
      ({ sessionId, deviceId, fence } = bound);
    } else {
      const region = caps.region;
      if (region === undefined) {
        // parseCapabilities enforces this whenever there is no session to bind to. Restated here
        // because the type cannot carry "one of these two is always present".
        throw sessionNotCreated('A region is required. Set the `mfarm:region` capability.', 'no_region');
      }

      const alloc = await allocate({
        orgId,
        userId: null,
        region,
        platform: caps.platform,
        tier: caps.tier ?? null,
        ttlMinutes: caps.ttlMinutes,
        /**
         * The device CLASS, when the suite asked for one (migration 037, `mfarm:deviceClass`).
         *
         * `matchProfile` is what carries the ASKING — see `AllocationRequest`. A suite that names
         * no class allocates exactly as it did before, which is the whole fleet; one that names a
         * class queues for that class rather than taking whatever was free, and a farm with none of
         * that class says so instead of running the suite on the wrong screen.
         */
        profile: caps.deviceClass ?? null,
        matchProfile: caps.matchDeviceClass,
        // A device with no automation server cannot serve this session. Demanding the capability up
        // front is the difference between "no capacity" and allocating, failing, and trying again.
        // `app-install` joins it when there is a build to put on the device, for the same reason:
        // allocating a device that cannot install, then failing, wastes a lease and a reset.
        // `network-proxy` joins them when the suite named a tunnel (ADR-0037). The ADR argued that
        // `mfarm:tunnel` constrains no device because "every device can proxy", and that held only
        // while NO device could — nothing applied the guest's proxy setting at all. Now that some
        // backends do and some cannot, the choice is between refusing up front and handing back a
        // device that installs, runs for four minutes and reaches nothing. It still does not narrow
        // by device CLASS, which is what that reasoning was protecting.
        requireCapabilities: [
          'webdriver',
          ...(build ? ['app-install'] : []),
          ...(caps.tunnel ? ['network-proxy'] : []),
          // Only a device whose reset is proven to undo them (ADR-0064 §5). A phone never has it.
          // A location alone needs only `location`, which a phone may declare (ADR-0077).
          ...(caps.deviceSettings ? settingsCapabilities(caps.deviceSettings) : []),
        ],
        /**
         * WHAT THE SUITE ASKED FOR THAT IS NOT AN ALLOCATION CONSTRAINT (migration 052).
         *
         * `mfarm:tunnel` does not narrow which device is chosen — every device can proxy — so it
         * has no business in the fields above. It has to reach the session ROW, because that is
         * what `proxy-router.ts` reads when a device later asks to fetch something, and the router
         * deliberately takes the org and the tunnel from rows rather than from anything a worker
         * says.
         *
         * Written only when there is one, so a session that asked for no tunnel has an empty
         * `requested` rather than a key with `undefined` in it.
         */
        // `mfarm:deviceSettings` too: the session page and its share link say what the phone was set
        // to (ADR-0064 §5), and this row is where they read it.
        requested: caps.tunnel || caps.deviceSettings
          ? {
            ...(caps.tunnel ? { 'mfarm:tunnel': caps.tunnel } : {}),
            ...(caps.deviceSettings ? { [DEVICE_SETTINGS_CAPABILITY]: caps.deviceSettings } : {}),
          }
          : undefined,
      });
      sessionId = alloc.sessionId;
      deviceId = alloc.deviceId;
      fence = alloc.fence;

      if (deviceId === null) {
        const wait = await waitForCapacity(gone, orgId, sessionId, caps.queueTimeoutSeconds);
        queuedMs = wait.waitedMs;
        if (!wait.promoted) {
          await release(orgId, sessionId, 'no_capacity');
          // Every branch reports what actually happened. The old single message quoted
          // `queueTimeoutSeconds` straight from the request, so it claimed the full wait whether or
          // not any of it had elapsed — and when the abandon predicate was broken it claimed two
          // minutes for a wait of one poll. See `clientGone`.
          const waited = Math.round(wait.waitedMs / 1000);
          const want = `${caps.platform} device ${wanted(build, caps)}`;
          throw sessionNotCreated(
            wait.gaveUp === 'never_waited'
              ? `No ${want} is free in region ${region}. Set the \`mfarm:queueTimeoutSeconds\` capability to wait for one instead of failing.`
              : wait.gaveUp === 'abandoned'
                ? `The client disconnected after ${waited}s of waiting for a ${want} in region ${region}.`
                : wait.gaveUp === 'session_gone'
                  ? `The queued session ended after ${waited}s before a ${want} could be assigned in region ${region}.`
                  : `No ${want} became free in region ${region} after waiting ${waited}s.`,
            'no_capacity',
          );
        }
        deviceId = wait.promoted.deviceId;
        fence = wait.promoted.fence;
      }
    }

    // From here on the device is in play and every exit path has to leave it in a defensible state.
    // A device left in RESERVED because Appium failed to start is capacity that is billed to nobody
    // and usable by nobody until the reaper notices — but only the session's OWNER may release it,
    // which on the bound path is not us.
    try {
      // Inside the try, so a refusal below still releases a device this handler allocated.
      //
      // Both paths land here. On the allocated path the session is seconds old and its `run_id` is
      // trivially NULL; on the bound path the caller allocated it themselves and may already have
      // labelled it, which is why this can fail rather than just assign.
      if (run) {
        await joinRun(orgId, sessionId, run);
        // AFTER the join, never before: the timeline reads `run_id` off the session row, so an
        // event emitted first would find nothing to attribute and silently write nothing.
        if (run.created) await recordRunEvent(orgId, run.id, 'run-created', { externalId: run.externalId });
        /**
         * BOTH PATHS REPORT THE ALLOCATION — but only one of them may date it `now`.
         *
         * An earlier version recorded nothing on the bound path (`mfarm run` allocated the session
         * and handed the hub its id), because the device was claimed minutes earlier by a process
         * this handler never saw, and stamping it `now` would date somebody else's allocation to
         * the moment we happened to bind. A timeline that is wrong about WHEN is worse than one
         * that is silent, since the reader cannot tell.
         *
         * But the objection was only ever about the TIME, and the right time is sitting in the
         * session row: `at: 'session-created'`. So the run gets its first event either way, and a
         * `mfarm run` timeline no longer mysteriously begins at `session-active`.
         *
         * `allocatedBy` distinguishes them, because the difference is real and a reader will ask.
         * `queuedMs` rides only on the hub's own allocation: the CLI's wait for capacity happened
         * inside `POST /v1/sessions` and this handler has no honest number for it.
         */
        const where = { region: caps.region ?? null, tier: caps.tier ?? null };
        if (hubAllocated) {
          // A queued session gets BOTH events, in order: it waited, and then it was allocated. One
          // combined event would make "how long did anything queue last week" a scan of a jsonb key
          // instead of a count of a kind.
          if (queuedMs > 0) await recordSessionEvent(orgId, sessionId, 'session-queued', { ...where, queuedMs });
          await recordSessionEvent(orgId, sessionId, 'device-allocated',
            { ...where, queuedMs, allocatedBy: 'hub' });
        } else {
          await recordSessionEvent(orgId, sessionId, 'device-allocated',
            { ...where, allocatedBy: 'client' }, { at: 'session-created' });
        }
      }

      /**
       * THE SESSION LEARNS WHAT TEST IT IS (migration 048), before anything can go wrong downstream.
       *
       * Here rather than after the upstream `createSession`, and that ordering is the point: the
       * question this capability answers is "which scenario is the phone that is stuck on?", and a
       * session that hangs installing an app or waiting on Appium is exactly the one somebody is
       * looking at. A name written after the device answered would be missing from every session
       * worth naming.
       *
       * INSIDE THE TRY, so a failure to label still releases the device. Not swallowed, though —
       * unlike a timeline event, this is a thing the caller ASKED for, and a session running under
       * the wrong name is worse than one that refused to start.
       */
      if (caps.name) await nameSession(orgId, sessionId, caps.name);

      const target = await withSystem(async (c) => {
        const { rows } = await c.query(
          // COALESCE, not `d.automation_endpoint` alone: a v1 worker names one server for the whole
          // host and sets no device column at all (migration 010). Preferring the device row is
          // what lets a v2 host point each device at its own gateway path.
          // COALESCE, not `d.automation_endpoint` alone: a v1 worker names one server for the whole
          // host and sets no device column at all (migration 010). Preferring the device row is
          // what lets a v2 host point each device at its own gateway path.
          `SELECT d.local_id, d.host_id, d.adb_serial, d.system_port, d.mjpeg_server_port,
                  d.capabilities,
                  COALESCE(d.automation_endpoint, h.automation_endpoint) AS automation_endpoint
             FROM devices d JOIN hosts h ON h.id = d.host_id
            WHERE d.id = $1`,
          [deviceId],
        );
        return rows[0] as {
          local_id: string | null; host_id: string; automation_endpoint: string | null;
          adb_serial: string | null; system_port: number | null; mjpeg_server_port: number | null;
          capabilities: string[] | null;
        } | undefined;
      });

      if (!target?.automation_endpoint) {
        throw sessionNotCreated(
          'The allocated device has no automation server. Its host must register an automationEndpoint before it can serve WebDriver sessions.',
          'no_automation_endpoint',
        );
      }

      // A device whose worker never told us its serial cannot be targeted. Refusing is deliberate:
      // the two alternatives are both worse. Sending `local_id` is what B3 was — a udid no driver
      // matches — and omitting `appium:udid` lets the driver pick whichever device it feels like,
      // which on a multi-device host can be one currently allocated to another tenant.
      if (!target.adb_serial) {
        throw sessionNotCreated(
          `The allocated device reports no adb serial, so no WebDriver session can be targeted at it. ` +
          `Its worker must register one (protocol v2). This is expected for a host that has not ` +
          `re-registered since the upgrade — restart its agent.`,
          'no_device_identity',
        );
      }

      // The install goes first, and everything about the ordering is deliberate.
      //
      // Appium's `createSession` is what launches the app, so the build has to be on the device
      // before that call — installing afterwards would mean the session opened against whatever was
      // on screen and the test's first action ran against the wrong thing. It also costs nothing on
      // the failure path: if the app cannot be installed, no automation session was ever started, so
      // the error the suite gets is about its APK rather than about Appium.
      if (build) {
        await installBeforeSession(req, gone, orgId, sessionId, deviceId!, target.capabilities, build);
      }
      // Settings after the install, because the app's language names the installed app, and before
      // Appium's session, because the screen size is read once when a run starts (ADR-0064,
      // "Measured"). A setting that did not take fails the session here, never silently.
      if (caps.deviceSettings) {
        await applySettingsBeforeSession(req, gone, orgId, sessionId, target.capabilities, caps.deviceSettings, build);
      }

      const base = target.automation_endpoint.replace(/\/+$/, '');
      const upstreamCaps: Record<string, unknown> = { ...caps.upstream };
      // Appium is told WHICH app to bring to the foreground, since it is no longer the one handing
      // over the APK. `appActivity` is deliberately not set: the driver resolves the launchable
      // activity from the package, and guessing it here would be guessing at the caller's manifest.
      // A suite that wants a specific entry point sets `appium:appActivity` itself.
      //
      // Only when the suite named no app of its own — `appium:app` cannot be here (the parser
      // refuses it beside `mfarm:appId`), but a suite may legitimately preload one build and drive
      // another, and an explicit `appium:appPackage` is how it says so.
      if (build && upstreamCaps['appium:appPackage'] === undefined) {
        upstreamCaps['appium:appPackage'] = build.packageName;
      }
      // THE APP'S LANGUAGE SURVIVES THE SESSION'S START (E2.1, found on the farm 2026-12-24). Without
      // `noReset`, UiAutomator2 clears the app's data as the session starts, and clearing an app's
      // data clears its per-app language with it: the worker read `ar-EG` back, and the app opened
      // in English. The clear does nothing else here: the build was installed on a device the reset
      // had just wiped. A suite that asked for a reset as well is refused by the parser.
      if (caps.deviceSettings?.locale && upstreamCaps['appium:noReset'] === undefined) {
        upstreamCaps['appium:noReset'] = true;
      }
      // Overridden, never merged: a client that picks its own udid is choosing a device, and the
      // device it chooses may belong to another tenant right now.
      //
      // The value is the ADB SERIAL, not `local_id`. `local_id` is our name for the device and
      // UiAutomator2 has never heard of it — that was blocker B3, and it would have failed on the
      // first real driver.
      upstreamCaps['appium:udid'] = target.adb_serial;
      // Both default to a fixed number for every session (8200 and 7810), so two concurrent
      // sessions on one host collide and the second fails to start. Only reachable since a host
      // could serve more than one WebDriver device, which is why nothing caught it before.
      if (target.system_port !== null) upstreamCaps['appium:systemPort'] = target.system_port;
      if (target.mjpeg_server_port !== null) upstreamCaps['appium:mjpegServerPort'] = target.mjpeg_server_port;

      const upstreamRes = await callUpstream(
        `${base}/session`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...grantHeader({ sid: sessionId, did: deviceId, org: orgId, fence: fence!, aud: target.host_id }),
          },
          body: JSON.stringify({ capabilities: { alwaysMatch: upstreamCaps, firstMatch: [{}] } }),
        },
        NEW_SESSION_TIMEOUT_MS,
        { tunnels: app.tunnels, hostId: target.host_id },
      ).catch((e: Error) => {
        throw sessionNotCreated(
          `Could not reach the automation server for the allocated device: ${e.message}`,
          'automation_unreachable',
        );
      });

      const created = upstreamRes.status < 400 ? readUpstreamSession(parseJson(upstreamRes.text)) : null;
      if (!created) {
        throw sessionNotCreated(upstreamFailureMessage(upstreamRes), 'upstream_rejected');
      }

      // The resolved build id rides back on the capabilities, and is stored with them.
      //
      // `com.acme.app@latest` resolves at session creation, so the same suite run twice can get two
      // builds — which is the point of it, and exactly why the answer has to be recorded rather than
      // left implicit. This is the line that makes "which build did last night's run actually use?"
      // answerable, and a caller that wants to reproduce the run copies this value back into
      // `mfarm:appId` to pin it.
      const sessionCaps: Record<string, unknown> = {
        ...created.capabilities,
        ...(build ? { 'mfarm:appId': build.id } : {}),
        // Echoed back for the same reason, minus the resolution: it is what the caller wrote, and
        // seeing it in the returned capabilities is how a suite author confirms the run was joined
        // rather than the capability quietly doing nothing.
        ...(run ? { 'mfarm:runId': run.externalId } : {}),
      };

      await withTenant(orgId, async (c) => {
        // `app_build_id` is a COLUMN as well as a capability (migration 020). The jsonb blob is
        // kept for support — it is the upstream's answer, verbatim — but "which sessions ran this
        // build" has to be an indexed foreign key, not a cast inside a predicate.
        await c.query(
          `INSERT INTO webdriver_sessions
             (session_id, org_id, device_id, upstream_session_id, upstream_base_url, capabilities,
              hub_allocated, app_build_id)
           VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)`,
          [sessionId, orgId, deviceId, created.id, base,
           JSON.stringify(redact(sessionCaps)), hubAllocated, build?.id ?? null],
        );
        /**
         * AND ON THE SESSION, WHICH IS THE ONE THAT SURVIVES (migration 036).
         *
         * The row above is the live proxy mapping and `DELETE /wd/hub/session/:id` deletes it on
         * `driver.quit()` — correctly, because the upstream session is gone. That made the build a
         * fact **the client destroyed by behaving properly**: `routes/runs.ts` read it through a
         * join on `webdriver_sessions`, so every well-behaved suite reported `build: null`, and the
         * only runs that ever named a build were the ones whose sessions leaked.
         *
         * Found by running `examples/medishop-suite` against the farm on 2026-09-04 — 8/8 green,
         * and a run that could not say what it had tested.
         *
         * Written only when there is a build. A session that named none must not have the column
         * overwritten with NULL on a re-bind: `mfarm run` can open a second WebDriver session
         * against a device it already holds, and the first one is the one that installed.
         */
        if (build) {
          await c.query('UPDATE sessions SET app_build_id = $2 WHERE id = $1', [sessionId, build.id]);
        }
      });

      // The WebDriver session being live IS the session being active — there is no separate signal
      // to wait for, and leaving it ALLOCATING would have the reaper collect a working session. A
      // bound session may already be ACTIVE (its owner drove the data plane first, or an earlier
      // WebDriver session on the same allocation already activated it), and activate() answering
      // false for that is not a failure.
      await activate(orgId, sessionId, fence!);
      if (run) await recordSessionEvent(orgId, sessionId, 'session-active', { deviceId });

      // The session id we hand back is the mfarm session id, not Appium's. One id in the test log,
      // the API, the artifact index and the invoice.
      const value = { sessionId, capabilities: sessionCaps };
      return reply
        .code(200)
        .send(caps.protocol === 'jsonwp'
          ? { sessionId, status: 0, value: sessionCaps }
          : { value });
    } catch (err) {
      // Only the owner releases. On the bound path the caller is holding this session — `mfarm run`
      // will release it on its own way out — and releasing it here would end a run that is still
      // going, from under a process that believes it owns the device.
      if (hubAllocated) {
        await release(orgId, sessionId, 'session_not_created').catch(() => {});
      } else {
        req.log.warn(
          { sessionId, err },
          'webdriver session could not be created on a bound session; leaving it for its owner to release',
        );
      }
      throw err;
    }
  });

  // ---------------------------------------------------------------- list sessions

  app.get('/sessions', routeOpts, async (req) => {
    const { orgId } = requireTenant(req);
    const rows = await withTenant(orgId, async (c) => {
      const { rows } = await c.query(
        `SELECT w.session_id, w.capabilities, w.created_at
           FROM webdriver_sessions w JOIN sessions s ON s.id = w.session_id
          WHERE s.state IN ('ALLOCATING','ACTIVE')
          ORDER BY w.created_at`,
      );
      return rows;
    });
    return {
      value: rows.map((r) => ({ id: r.session_id, capabilities: r.capabilities, createdAt: r.created_at })),
    };
  });

  // ---------------------------------------------------------------- quit

  app.delete<{ Params: { sessionId: string } }>('/session/:sessionId', routeOpts, async (req) => {
    const { orgId } = requireTenant(req);
    const row = await lookup(orgId, req.params.sessionId);

    const quitStartedAt = new Date();
    const quitStartedHr = process.hrtime.bigint();

    // Best effort, and deliberately not fatal. Telling the automation server to clean up is polite;
    // giving the device back is the part that must happen, because the snapshot restore that
    // follows erases whatever the upstream would have tidied anyway.
    let quitFailed: string | null = null;
    await callUpstream(
      `${row.upstream_base_url}/session/${encodeURIComponent(row.upstream_session_id)}`,
      { method: 'DELETE', headers: grantFor(orgId, req.params.sessionId, row) },
      30_000,
      { tunnels: app.tunnels, hostId: row.host_id },
    ).catch((e: Error) => {
      quitFailed = e.name === 'TimeoutError' ? 'timeout' : 'automation unreachable';
      req.log.warn({ err: e, sessionId: req.params.sessionId }, 'upstream session delete failed; releasing anyway');
    });

    /**
     * QUIT IS A STEP TOO, and the last one in the trace.
     *
     * Worth its own row because it can fail on its own: an upstream that will not answer the delete
     * is a real and confusing failure — the suite believes it tidied up and the farm reclaimed the
     * device by timeout instead. A trace that stopped at the previous command would leave that
     * looking like a suite that simply stopped talking.
     */
    record(orgId, req.params.sessionId, {
      method: 'DELETE', path: '', status: quitFailed ? null : 200,
      durationMs: Number((process.hrtime.bigint() - quitStartedHr) / 1_000_000n),
      startedAt: quitStartedAt, error: quitFailed,
    });

    await withTenant(orgId, (c) =>
      c.query('DELETE FROM webdriver_sessions WHERE session_id = $1', [req.params.sessionId]),
    );

    // `driver.quit()` ends the WebDriver session. Whether it also ends the mfarm SESSION depends on
    // who allocated it: for a plain client the two are the same thing, but under `mfarm run` the
    // caller owns the device and quit is just the end of one test. Releasing here would take the
    // device away mid-run — and a suite that quits between tests would then need a fresh allocation
    // for every one of them, which is the double-billing defect in a different shape.
    if (row.hub_allocated) {
      await recordSessionEvent(orgId, req.params.sessionId, 'session-ended', { reason: 'webdriver_quit' });
      await release(orgId, req.params.sessionId, 'webdriver_quit');
      /**
       * `device-released` beside `session-ended`, and on this path they are the same instant.
       *
       * That is exactly why the distinction is easy to lose and worth keeping: on the BOUND path
       * (`mfarm run`) the branch above does not run at all, so a reader sees `session-ended` and no
       * release — which is the truth, because the caller still holds the device. Emitting the pair
       * here is what makes that absence legible rather than ambiguous.
       *
       * NOT YET EMITTED by the reaper's own release paths — `expire_sessions`,
       * `expire_idle_webdriver_sessions` and a host quarantine all take devices back with no event.
       * Those are set-based SQL returning counts rather than ids, so recording per-session events
       * from them is a change to the functions' signatures rather than a line here. A timeline that
       * ends at `session-active` still means "the farm reclaimed this", and that is worse than it
       * sounds — but it is the gap that already existed, not one this introduces.
       */
      await recordSessionEvent(orgId, req.params.sessionId, 'device-released', { reason: 'webdriver_quit' });
    }

    /**
     * AWAITED HERE AND NOWHERE ELSE ON THE HOT PATH.
     *
     * Quit is the one moment where waiting is right: a suite that finishes and immediately reads
     * its own trace — which is what a CI job does — should see all of it rather than all but the
     * last few hundred milliseconds. Every other command returns without waiting for the write.
     *
     * `drainCommandLog` swallows its own errors, so this cannot turn a successful quit into a 500.
     */
    await drainCommandLog();

    return { value: null };
  });

  /**
   * The W3C error CODE out of an upstream error body, and nothing else.
   *
   * A failing WebDriver response is `{"value": {"error": "no such element", "message": "…"}}`. The
   * `error` field is a fixed vocabulary defined by the specification — safe to store, and exactly
   * what a step list needs to say why a step went red.
   *
   * THE MESSAGE IS NOT TAKEN, and that is the whole reason this is a function rather than a field
   * access at the call site. Appium's message routinely quotes the selector that failed, which is
   * the customer's test data; migration 041's header refuses to store bodies for the same reason
   * and this is where that refusal is actually enforced.
   *
   * Returns null on anything unparseable. A body this hub cannot read is one it has no opinion
   * about, which is the same position it takes on every other payload.
   */
  function webdriverErrorCode(body: string): string | null {
    try {
      const v = (JSON.parse(body) as { value?: { error?: unknown } })?.value;
      return typeof v?.error === 'string' && v.error ? v.error.slice(0, 200) : null;
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- command proxy

  /**
   * Everything else. The hub does not model WebDriver commands and must not start: the automation
   * server is the authority on what exists, and a hub that enumerates commands is a hub that breaks
   * every time Appium adds one.
   */
  app.all<{ Params: { sessionId: string; '*': string } }>(
    '/session/:sessionId/*',
    routeOpts,
    async (req, reply) => {
      const { orgId } = requireTenant(req);
      const row = await lookup(orgId, req.params.sessionId);

      // Rebuilt from the raw URL rather than from the parsed wildcard so percent-encoding in
      // element ids and selectors survives exactly as the client sent it.
      const suffix = req.url.slice(prefix.length);
      const upstreamPath = suffix.replace(
        `/session/${req.params.sessionId}`,
        `/session/${encodeURIComponent(row.upstream_session_id)}`,
      );

      const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'DELETE';

      /**
       * THE STEP THIS COMMAND WILL BECOME (migration 041), timed around the upstream hop only.
       *
       * `startedAt` is taken before the call and the duration measured across it, so what a person
       * reads as "click took 84ms" is the device's time and not this hub's bookkeeping.
       *
       * `commandPath` drops the `/session/<id>` prefix: it is identical on every row of a session,
       * and it carries the AUTOMATION SERVER'S session id, which has no business in a
       * tenant-readable table. What is left — `element/abc-123/click` — is what distinguishes one
       * step from the next.
       */
      const commandPath = upstreamPath.replace(
        `/session/${encodeURIComponent(row.upstream_session_id)}`, '').replace(/^\//, '');
      const startedAt = new Date();
      const startedHr = process.hrtime.bigint();
      const elapsedMs = () => Number((process.hrtime.bigint() - startedHr) / 1_000_000n);

      /**
       * A HOOK THE SUITE ALREADY KNOWS HOW TO CALL.
       *
       * `executeScript("lambda-status=failed")` is how a LambdaTest suite reports its outcome, and
       * `browserstack_executor` is how a BrowserStack one does. Both exist because the reporting
       * hook has to run inside a teardown that already holds a driver and often nothing else — no
       * HTTP client configured for the farm, no credential in scope, no session id it has bothered
       * to keep. `POST /v1/sessions/:id/result` is the better API and stays the documented one; it
       * is also the API a Java `@After` cannot call without new code, a new dependency and a place
       * to put the key. This is the same report through the door the suite already has open.
       *
       * INTERCEPTED, NEVER FORWARDED. `mfarm-…` is not a script and Appium would fail it — which is
       * the correct outcome for a typo and the wrong one for the hook.
       */
      if (isExecute(commandPath) && hasBody) {
        const handled = await runScriptHook(orgId, req.params.sessionId, req.body, req.log);
        if (handled) {
          // Recorded like any other step. The hook is a command the suite issued, it took time, and
          // a timeline that hid it would leave an unexplained gap at exactly the interesting moment.
          record(orgId, req.params.sessionId, {
            method: req.method, path: commandPath, status: 200,
            durationMs: elapsedMs(), startedAt, error: null,
          });
          // The W3C envelope, because that is what the client will try to parse. `null` is what
          // Appium returns for a script with no return value, which is what this is.
          return reply.code(200).type('application/json').send(JSON.stringify({ value: null }));
        }
      }

      const res = await callUpstream(
        `${row.upstream_base_url}${upstreamPath}`,
        {
          method: req.method,
          headers: {
            ...(hasBody ? { 'content-type': 'application/json' } : {}),
            // Minted per command, not per session: a grant lives two minutes, and a suite's session
            // lives for the length of the suite.
            ...grantFor(orgId, req.params.sessionId, row),
          },
          body: hasBody ? JSON.stringify(req.body ?? {}) : undefined,
        },
        COMMAND_TIMEOUT_MS,
        { tunnels: app.tunnels, hostId: row.host_id },
      ).catch((e: Error) => {
        /**
         * RECORDED WITH A NULL STATUS, which is a state worth being able to see: the command was
         * sent and its outcome is unknown. A timeline that showed nothing here would suggest the
         * suite simply stopped, when what happened is that the device stopped answering — and those
         * two send a person looking in completely different places.
         */
        record(orgId, req.params.sessionId, {
          method: req.method, path: commandPath, status: null,
          durationMs: elapsedMs(), startedAt,
          error: e.name === 'TimeoutError' ? 'timeout' : 'automation unreachable',
        });
        // A dead host is not a dead session yet — a restart or a blip is survivable, and ending the
        // session here would throw away a device the client may still recover. The TTL collects it
        // if it really is gone.
        throw new WebDriverError(
          e.name === 'TimeoutError' ? 'timeout' : 'unknown error',
          `The device's automation server did not answer: ${e.message}`,
          { mfarmCode: 'automation_unreachable' },
        );
      });

      // Synchronous and unawaited by design — see `commandLog.ts`. A command must never be slower
      // or less reliable because it was written down.
      record(orgId, req.params.sessionId, {
        method: req.method, path: commandPath, status: res.status,
        durationMs: elapsedMs(), startedAt,
        error: res.status >= 400 ? webdriverErrorCode(res.text) : null,
      });

      await touch(orgId, req.params.sessionId, row.last_command_at);

      // Passed through verbatim: the upstream body is already a W3C response, and re-encoding it
      // would mean this hub has an opinion about payloads it does not understand.
      return reply.code(res.status).type(res.contentType).send(res.text);
    },
  );

  // ---------------------------------------------------------------- helpers

  /**
   * Resolve a session the caller already owns into something this hub can drive.
   *
   * Everything here is a refusal the alternative — allocating a second device — would have hidden.
   * The session must be this org's (RLS), live, actually holding a device, that device must be able
   * to run Appium, and it must not already be driving a WebDriver session. Each of those is a
   * question the allocator answers implicitly on the unbound path, so binding has to ask them all
   * explicitly.
   */
  async function bind(
    orgId: string,
    sessionId: string,
    declaredPlatform: 'android' | 'ios',
    declaredRegion: string | undefined,
  ): Promise<{ sessionId: string; deviceId: string; fence: number }> {
    const row = await withTenant(orgId, async (c) => {
      const { rows } = await c.query(
        `SELECT s.state, s.device_id, s.fence, s.region,
                d.platform AS device_platform,
                d.capabilities AS device_capabilities,
                (SELECT count(*) FROM webdriver_sessions w WHERE w.session_id = s.id) AS bound
           FROM sessions s
           LEFT JOIN devices d ON d.id = s.device_id
          WHERE s.id = $1`,
        [sessionId],
      );
      return rows[0] as {
        state: string; device_id: string | null; fence: string | null; region: string;
        device_platform: string | null; device_capabilities: string[] | null; bound: string;
      } | undefined;
    });

    // Another org's session id is indistinguishable from one that never existed — the same
    // disclosure boundary the rest of the API keeps.
    if (!row) {
      throw sessionNotCreated(
        `No session ${sessionId} in this organisation. \`mfarm:sessionId\` must name a session this API key can see.`,
        'unknown_session',
      );
    }
    if (row.state === 'QUEUED') {
      throw sessionNotCreated(
        `Session ${sessionId} is still queued and has no device yet. Wait for it to reach ALLOCATING or ACTIVE before pointing a WebDriver client at it.`,
        'session_queued',
      );
    }
    if (row.state !== 'ALLOCATING' && row.state !== 'ACTIVE') {
      throw sessionNotCreated(
        `Session ${sessionId} is ${row.state}; it can no longer be driven.`,
        'session_not_live',
      );
    }
    if (!row.device_id || row.fence === null) {
      throw sessionNotCreated(`Session ${sessionId} holds no device.`, 'session_has_no_device');
    }
    if (Number(row.bound) > 0) {
      throw sessionNotCreated(
        `Session ${sessionId} already has a WebDriver session. Quit it before starting another, or allocate a second session.`,
        'session_already_bound',
      );
    }
    // The unbound path demands the `webdriver` capability from the allocator. Binding has to check
    // the same thing, or `mfarm run` on a device with no Appium fails several hundred milliseconds
    // later at the proxy hop with a far worse message.
    if (!(row.device_capabilities ?? []).includes('webdriver')) {
      throw sessionNotCreated(
        `The device on session ${sessionId} has no automation server, so it cannot serve WebDriver. Allocate with the \`webdriver\` capability.`,
        'no_automation_endpoint',
      );
    }
    // `platformName` is required by the protocol, so every client sends one. It is a claim about
    // what the device is, and if it is wrong the run cannot work — the mismatch would otherwise
    // surface as an unrelated Appium error several hundred milliseconds later.
    if (row.device_platform !== declaredPlatform) {
      throw sessionNotCreated(
        `\`platformName\` is ${declaredPlatform} but session ${sessionId} holds a ${row.device_platform} device.`,
        'platform_mismatch',
      );
    }
    // A region on the request is a claim about where this test is running. If it disagrees with the
    // session, one of the two is wrong and quietly preferring either is how a suite ends up
    // reporting results from a region it never asked for.
    if (declaredRegion !== undefined && declaredRegion !== row.region) {
      throw sessionNotCreated(
        `\`mfarm:region\` is ${declaredRegion} but session ${sessionId} is in ${row.region}. The session's region wins; remove the capability.`,
        'region_mismatch',
      );
    }

    return { sessionId, deviceId: row.device_id, fence: Number(row.fence) };
  }

  /**
   * Is this the `executeScript` endpoint?
   *
   * BOTH DIALECTS. W3C spells it `execute/sync` (and `execute/async`); JSONWP spelled it `execute`,
   * and the Appium 1.x clients a lot of suites are still pinned to send exactly that — the same
   * suites this hook exists to spare a rewrite.
   */
  const isExecute = (path: string) =>
    path === 'execute' || path === 'execute/sync' || path === 'execute/async';

  /** `mfarm-status=failed` → `['status', 'failed']`. Anything else is not ours. */
  const HOOK = /^mfarm-(status|name)\s*=\s*([\s\S]*)$/;

  /**
   * Handle a `mfarm-…` script, or decline so the command goes upstream unchanged.
   *
   * DECLINING IS THE COMMON CASE and has to be cheap and total: every `executeScript` a suite makes
   * for its own purposes — `mobile: shell`, a scroll helper, a deep link — passes through here, and
   * a hook that threw on an unfamiliar payload would break ordinary automation to serve a
   * convenience. So anything that is not exactly our prefix is somebody else's script.
   *
   * A MALFORMED HOOK IS REFUSED, not passed on. `mfarm-status=pased` is unambiguously aimed at this
   * hook and unambiguously wrong, and forwarding it would hand Appium a script it cannot run — so
   * the suite would get "unknown command" for what is really a typo in a status word. This is the
   * one case where saying no is more useful than being liberal.
   */
  async function runScriptHook(
    orgId: string,
    sessionId: string,
    body: unknown,
    log: { info(o: object, m: string): void; warn(o: object, m: string): void },
  ): Promise<boolean> {
    const script = (body as { script?: unknown } | null)?.script;
    if (typeof script !== 'string') return false;
    const m = HOOK.exec(script.trim());
    if (!m) return false;

    const [, verb, rawValue] = m;
    const value = rawValue.trim();

    if (verb === 'name') {
      if (!value) throw invalidArgument('`mfarm-name=` needs a name after the equals sign.');
      await nameSession(orgId, sessionId, value.slice(0, 300));
      return true;
    }

    /**
     * The status word, and the whole vocabulary this hub will accept.
     *
     * `lambda-status` takes `passed`/`failed` and BrowserStack takes `passed`/`failed` too, so a
     * suite that ports its teardown across sends one of those two — and `skipped` is here because
     * `test_results` has always had it and a reporting hook that could not say it would force a
     * skipped test to be recorded as a lie.
     */
    const STATUSES = ['passed', 'failed', 'skipped'] as const;
    const status = STATUSES.find((x) => x === value.toLowerCase());
    if (!status) {
      throw invalidArgument(
        `\`mfarm-status\` must be one of ${STATUSES.join(', ')} — got "${value}".`,
      );
    }

    /**
     * THE NAME COMES FROM THE SESSION, because the hook has no room to carry one.
     *
     * This is the whole reason `mfarm:name` and this hook are one feature rather than two: a
     * teardown sending only a status has already told us the test's name at `@Before`, and a result
     * row needs one. A session that never said falls back to a label that is honestly about the
     * session rather than pretending to be a test name somebody chose.
     */
    const named = await withTenant(orgId, async (c) => {
      const { rows } = await c.query<{ name: string | null }>(
        'SELECT name FROM sessions WHERE id = $1', [sessionId]);
      return rows[0]?.name ?? null;
    });

    await recordTestResult({
      orgId, sessionId, status,
      name: named ?? `session ${sessionId.slice(0, 8)}`,
    }, log);

    log.info({ sessionId, status, viaHook: true }, 'suite reported a result through executeScript');
    return true;
  }

  /**
   * Write the test's name onto the session — `mfarm:name`, and the `mfarm-name` script hook.
   *
   * LAST WRITE WINS, which is the opposite of the run's rule one file over, and the difference is
   * what each thing IS. A run is one row that many sessions join, so a later session renaming it
   * would move the label under a reader. A session is one test, and the two writers here are the
   * same caller at two moments — the capability at `@Before`, the hook when the suite learns
   * something better (a retry number, a parameterised Examples row). The later one is the one they
   * meant.
   */
  async function nameSession(orgId: string, sessionId: string, name: string): Promise<void> {
    await withTenant(orgId, (c) => c.query(
      'UPDATE sessions SET name = $2 WHERE id = $1', [sessionId, name]));
  }

  /**
   * What the no-capacity message should say we were looking for.
   *
   * THE CLASS IS NAMED WHEN ONE WAS ASKED FOR, because it changes what the reader should do about
   * it. "No android device is free" sends somebody to the fleet to wait; "no android device of
   * class mfarm-x1-pro is free" sends them to check whether this farm has one at all — and on a
   * farm that has none, waiting is not a thing that will ever work.
   */
  const wanted = (build: ResolvedApp | null, caps: ParsedCapabilities) => {
    const cls = !caps.matchDeviceClass ? ''
      : caps.deviceClass === null ? ' of no device class (unprofiled)'
      : ` of class ${caps.deviceClass}`;
    // Named by what was asked for: a location alone needs `location`, which a phone may have, and
    // "proven to undo device settings" would send its reader looking for the wrong device.
    const needs = caps.deviceSettings ? settingsCapabilities(caps.deviceSettings) : [];
    const settings = [
      needs.includes('device-settings') ? ' whose reset is proven to undo device settings (Cuttlefish in powerwash mode)' : '',
      needs.includes('location') ? `${needs.includes('device-settings') ? ' and' : ''} that can take a location` : '',
      needs.includes('network-shaping') ? `${needs.length > 1 ? ' and' : ''} whose network the host can shape` : '',
      needs.includes('network-capture') ? `${needs.length > 1 ? ' and' : ''} whose network the host can record` : '',
    ].join('');
    return `${cls} ${build ? 'with an automation server that can install apps' : 'with an automation server'}${settings}`.trim();
  };

  /**
   * Turn `mfarm:appId` into a build, or refuse the session naming what was not found.
   *
   * RLS does the scoping, so another org's build id is indistinguishable from one that never
   * existed — the same disclosure boundary as everywhere else. What that costs is a slightly vaguer
   * error, and the message earns it back by naming the two things that are actually wrong most of
   * the time: nothing uploaded yet, or a version that never shipped.
   */
  async function resolveApp(orgId: string, caps: ParsedCapabilities): Promise<ResolvedApp> {
    const ref = caps.appRef!;
    const found = await withTenant(orgId, (c) => resolveAppRef(c, ref, caps.platform));
    if (found) return found;

    const written = caps.appRefRaw ?? describeAppRef(ref);
    throw sessionNotCreated(
      ref.kind === 'id'
        ? `\`mfarm:appId\` names build ${written}, which is not in this account's app library. ` +
          'Upload it with `mfarm app upload` (or `POST /v1/apps`) first.'
        : `No ${caps.platform} build matches \`mfarm:appId: "${written}"\` in this account's app ` +
          `library. Check the package name and version — \`mfarm app list\` shows what is there.`,
      'no_such_app',
    );
  }

  /**
   * Label this session with the run the caller named, or refuse if it is already in another.
   *
   * A second WebDriver session against one `mfarm run` allocation, passing the same `mfarm:runId`,
   * is ordinary and silent. Two DIFFERENT run ids on one session is a caller bug with no
   * defensible resolution — the lease, its artifacts and its cost belong to one run or the other,
   * and picking either would file them under a run that did not incur them. So it is refused, and
   * the message names both ids because the caller is the only party who knows which is stale.
   */
  async function joinRun(orgId: string, sessionId: string, run: Run): Promise<void> {
    const joined = await withTenant(orgId, (c) => stampSessionRun(c, { sessionId, runId: run.id }));
    if (joined) return;

    const existing = await withTenant(orgId, async (c) => {
      const { rows } = await c.query<{ external_id: string }>(
        `SELECT r.external_id FROM sessions s JOIN runs r ON r.id = s.run_id WHERE s.id = $1`,
        [sessionId],
      );
      return rows[0]?.external_id ?? null;
    });

    throw sessionNotCreated(
      existing
        ? `Session ${sessionId} is already part of run "${existing}", so it cannot also join ` +
          `"${run.externalId}". Remove \`mfarm:runId\` from the capabilities, or start a new session.`
        : `Session ${sessionId} could not be added to run "${run.externalId}" — it is no longer ` +
          'available to label.',
      'run_conflict',
    );
  }

  /**
   * Put the build on the device, and do not return until it is there.
   *
   * This reuses the app-action pipeline rather than adding a second way to install: the heartbeat
   * carries the job down and `POST /v1/workers/events` carries the outcome up, which buys the fence
   * re-check at delivery, the host-scoped blob authorisation, and the worker's digest verification
   * for free (migrations 014 and 015). A direct call to the worker would have to re-earn all three,
   * and the control plane cannot dial a worker anyway.
   *
   * The price is latency, and it is not small: nothing starts until the device's next heartbeat, so
   * a session with `mfarm:appId` costs up to 10 s before `adb install` has even begun. That is the
   * floor, it is paid on EVERY session — a device is powerwashed between leases, so nothing is ever
   * already installed — and the fix if it starts to hurt is a shorter beat or a nudge on the
   * automation endpoint, not a second install path.
   */
  /**
   * THE PHONE SET UP AS ASKED, OR NO SESSION (ADR-0064 §5, AI Explore E2.1). One `settings` action:
   * the worker applies each setting with adb, reads it back, and reports DONE only when every one
   * reads back as asked. Its words otherwise name the setting and what the device said.
   */
  async function applySettingsBeforeSession(
    req: FastifyRequest,
    gone: () => boolean,
    orgId: string,
    sessionId: string,
    deviceCapabilities: string[] | null,
    settings: DeviceSettings,
    build: ResolvedApp | null | undefined,
  ): Promise<void> {
    // The bound path chose its device without the allocator, so the allocator's filter is checked
    // again here: a device whose reset cannot undo the settings is never set up with them.
    const missing = settingsCapabilities(settings).filter((c) => !(deviceCapabilities ?? []).includes(c));
    if (missing.includes('location') && !missing.includes('device-settings')) {
      throw sessionNotCreated(
        `The device on session ${sessionId} cannot take a location: it does not declare \`location\`.`,
        'no_location',
      );
    }
    if (missing.includes('network-capture') && !missing.includes('device-settings')) {
      throw sessionNotCreated(
        `The device on session ${sessionId} cannot record its network: it does not declare \`network-capture\`.`,
        'no_network_capture',
      );
    }
    if (missing.includes('network-shaping') && !missing.includes('device-settings')) {
      throw sessionNotCreated(
        `The device on session ${sessionId} cannot have its network shaped: it does not declare \`network-shaping\`.`,
        'no_network_shaping',
      );
    }
    if (missing.length) {
      throw sessionNotCreated(
        `The device on session ${sessionId} cannot take \`${DEVICE_SETTINGS_CAPABILITY}\`: its reset is not `
        + 'proven to undo them, so the next session would inherit them.',
        'no_device_settings',
      );
    }
    const action = await withTenant(orgId, (c) =>
      requestAppAction(c, { sessionId, appId: build?.id ?? null, kind: 'settings', settings }));
    if (!action) {
      throw sessionNotCreated(
        `Session ${sessionId} stopped holding a device before its settings could be applied.`,
        'device_settings_unqueued',
      );
    }
    const words = describeDeviceSettings(settings);
    req.log.info({ sessionId, actionId: action.id, settings }, 'applying device settings before the webdriver session');
    const outcome = await awaitAppAction(orgId, action.id, {
      timeoutMs: appInstallTimeoutMs(), pollIntervalMs: POLL_INTERVAL_MS, abandoned: gone,
    });
    if (outcome.state === 'DONE') return;
    if (outcome.state === 'FAILED') {
      throw sessionNotCreated(
        `The device could not be set to ${words}: ${outcome.error ?? 'the worker reported no reason'}`,
        'device_settings_failed',
      );
    }
    if (outcome.state === 'GONE') {
      throw sessionNotCreated(`The settings for session ${sessionId} were discarded before they ran.`, 'device_settings_lost');
    }
    const waited = Math.round(outcome.waitedMs / 1000);
    throw sessionNotCreated(
      outcome.gaveUp === 'abandoned'
        ? `The client went away after ${waited}s, while the device was being set to ${words}.`
        : `The device was not set to ${words} after ${waited}s: its worker did not answer.`,
      outcome.gaveUp === 'abandoned' ? 'device_settings_abandoned' : 'device_settings_timeout',
    );
  }

  async function installBeforeSession(
    req: FastifyRequest,
    gone: () => boolean,
    orgId: string,
    sessionId: string,
    deviceId: string,
    deviceCapabilities: string[] | null,
    build: ResolvedApp,
  ): Promise<void> {
    // Checked here rather than trusted from the allocator, because the bound path never went
    // through the allocator: `mfarm:sessionId` arrives holding a device somebody else chose.
    if (!(deviceCapabilities ?? []).includes('app-install')) {
      throw sessionNotCreated(
        `The device on session ${sessionId} does not declare the \`app-install\` capability, so ` +
        `\`mfarm:appId\` cannot be honoured. Its worker must expose an install path for this tier.`,
        'no_app_install',
      );
    }

    // D128: the same ABI preflight the console's install has had since ADR-0016, and that this door
    // never ran. An arm64-only build on the farm's x86_64 devices installs and crashes on launch, so
    // the suite would have got a session whose app is already dead. Refused here, by name, before
    // the device is spent on it; a translated build opens with the warning in the log and timeline.
    const verdict = await withTenant(orgId, (c) => installAbiVerdict(c, build.id, deviceId));
    if (verdict.verdict === 'refuse') throw sessionNotCreated(verdict.reason, verdict.code);
    if (verdict.verdict === 'translated') {
      req.log.warn({ sessionId, appId: build.id }, verdict.reason);
    }

    const action = await withTenant(orgId, (c) =>
      requestAppAction(c, { sessionId, appId: build.id, kind: 'install' }));
    if (!action) {
      // The session was live a moment ago and the build resolved a moment before that, so this is a
      // race with the reaper rather than a caller error.
      throw sessionNotCreated(
        `Session ${sessionId} stopped holding a device before ${build.packageName} could be installed.`,
        'app_install_unqueued',
      );
    }

    req.log.info(
      { sessionId, deviceId, actionId: action.id, appId: build.id, packageName: build.packageName,
        versionName: build.versionName },
      'installing a library build before handing over the webdriver session',
    );

    /**
     * THE INSTALL ON THE TIMELINE (migration 030's `build-install-started`/`-finished`).
     *
     * Both kinds have been in the schema's CHECK since 030 and were written by nothing. The first
     * real suite run made the cost visible: its timeline read `device-allocated → session-active →
     * session-ended`, with a ~10s install — most of the session-open latency, and the whole of what
     * `mfarm:appId` does — invisible between the first two.
     *
     * That is ADR-0003's rule inverted. A capability list may not claim what the system cannot do;
     * an event vocabulary may not either.
     */
    const installedAt = Date.now();
    await recordSessionEvent(orgId, sessionId, 'build-install-started', {
      appId: build.id, packageName: build.packageName,
      ...(build.versionName ? { versionName: build.versionName } : {}),
      actionId: action.id,
    });

    const outcome = await awaitAppAction(orgId, action.id, {
      timeoutMs: appInstallTimeoutMs(),
      pollIntervalMs: POLL_INTERVAL_MS,
      // A cancelled CI job is the common case for a long wait ending early. Nothing aborts the
      // handler when the socket closes, and the caller's catch releases the device — so stopping
      // here gives it back seconds rather than minutes.
      abandoned: gone,
    });

    // MEASURED, both ways. The reader's question is "how long did my session take to open, and
    // where did the time go", and the answer is only useful if the failing case carries it too — an
    // install that took 90 seconds and then failed is a different story from one that failed at
    // once, and `outcome.state` alone cannot tell them apart.
    await recordSessionEvent(orgId, sessionId, 'build-install-finished', {
      appId: build.id, packageName: build.packageName, actionId: action.id,
      outcome: outcome.state, durationMs: Date.now() - installedAt,
      ...(outcome.state === 'FAILED' && outcome.error ? { error: outcome.error } : {}),
    });

    if (outcome.state === 'DONE') return;
    if (outcome.state === 'FAILED') {
      // adb's own words, because they are the ones that name the cause — a bad signature, a wrong
      // ABI, no space left. A category here would send the reader back to us for the detail.
      throw sessionNotCreated(
        `Installing ${build.packageName}${build.versionName ? ` ${build.versionName}` : ''} on the ` +
        `device failed: ${outcome.error ?? 'the worker reported no reason'}`,
        'app_install_failed',
      );
    }
    if (outcome.state === 'GONE') {
      throw sessionNotCreated(
        `The install of ${build.packageName} was discarded before it ran.`, 'app_install_lost',
      );
    }
    // MEASURED, never the configured budget. Quoting `timeoutMs` here is what let a wait that
    // lasted one millisecond announce itself as a 240-second timeout, and that number was believed
    // — it read as a slow device for as long as it took to check the session timestamps. An error
    // that reports a limit is describing the configuration; only an elapsed time describes what
    // happened.
    const waited = Math.round(outcome.waitedMs / 1000);

    if (outcome.gaveUp === 'abandoned') {
      // Nobody is left to read this, and that is the point of saying it plainly: it goes in the log
      // beside the release, so the device coming back early is explicable rather than mysterious.
      throw sessionNotCreated(
        `The client disconnected after ${waited}s, while ${build.packageName} was still installing. ` +
        'The device was released; the install itself may have succeeded.',
        'app_install_abandoned',
      );
    }

    throw sessionNotCreated(
      `${build.packageName} was still installing after ${waited}s. ` +
      'The device may be offline, or the build may be very large — check `mfarm app status`.',
      'app_install_timeout',
    );
  }

  interface SessionRow {
    upstream_session_id: string;
    upstream_base_url: string;
    last_command_at: Date;
    hub_allocated: boolean;
    /** Everything the automation grant has to say. Read here so no proxied command needs a second
     *  round trip to mint one (ADR-0004). */
    device_id: string;
    host_id: string;
    fence: string;
  }

  /** The grant for a live session, built from the row `lookup` already fetched. */
  const grantFor = (orgId: string, sessionId: string, row: SessionRow) =>
    grantHeader({
      sid: sessionId, did: row.device_id, org: orgId,
      fence: Number(row.fence), aud: row.host_id,
    });

  /**
   * Resolve a WebDriver session id for this tenant.
   *
   * RLS scopes both tables, so another org's session id is indistinguishable from one that never
   * existed — the same disclosure boundary the REST API keeps. The state filter matters just as
   * much: an expired session whose device has been reset and handed to someone else must stop
   * accepting commands here, not just upstream.
   */
  async function lookup(orgId: string, sessionId: string): Promise<SessionRow> {
    // A malformed id would make Postgres raise on the uuid cast, which is a 500 for what is really
    // a client error. The shape is checked exactly, not loosely — `------...` is 36 characters too.
    if (!UUID.test(sessionId)) throw invalidSessionId();

    const row = await withTenant(orgId, async (c) => {
      const { rows } = await c.query(
        `SELECT w.upstream_session_id, w.upstream_base_url, w.last_command_at, w.hub_allocated,
                w.device_id, s.fence, d.host_id
           FROM webdriver_sessions w
           JOIN sessions s ON s.id = w.session_id
           JOIN devices  d ON d.id = w.device_id
          WHERE w.session_id = $1 AND s.state IN ('ALLOCATING','ACTIVE')`,
        [sessionId],
      );
      return rows[0] as SessionRow | undefined;
    });
    if (!row) throw invalidSessionId();
    return row;
  }

  /** Idle tracking, written at most once per 10 s so a polling suite does not turn every
   *  findElement into a database write. */
  async function touch(orgId: string, sessionId: string, last: Date): Promise<void> {
    if (Date.now() - new Date(last).getTime() < 10_000) return;
    await withTenant(orgId, (c) =>
      c.query('UPDATE webdriver_sessions SET last_command_at = now() WHERE session_id = $1', [sessionId]),
    );
  }

  /**
   * Block until the queued session gets a device, or give up.
   *
   * A WebDriver client cannot be told "queued, come back later" — the protocol has one answer, and
   * it is a session or an error. So waiting happens here, holding the request open, which is what
   * every device cloud does and what CI actually wants.
   *
   * Promotion itself is `promote_queued()`, driven by the reaper. Nothing schedules the reaper yet
   * (see buildServer's `reaperIntervalMs`), so a deployment that leaves it off makes this wait
   * always time out.
   */
  /**
   * Why a wait for capacity ended, and how long it actually took.
   *
   * FOUR outcomes rather than `null`, because they are four different things to tell somebody and
   * the old signature could say none of them. A client that hung up, a session the reaper
   * collected, and a farm that stayed full for the whole timeout all produced the same "no device
   * became free in Ns" — with N read off the configuration, so the message was equally confident
   * whether it had waited two minutes or two milliseconds.
   */
  type CapacityWait = {
    promoted: { deviceId: string; fence: number } | null;
    /** Measured. The whole point. */
    waitedMs: number;
    gaveUp?: 'deadline' | 'abandoned' | 'session_gone' | 'never_waited';
  };

  async function waitForCapacity(
    gone: () => boolean,
    orgId: string,
    sessionId: string,
    timeoutSeconds: number,
  ): Promise<CapacityWait> {
    const startedAt = Date.now();
    const waited = () => Date.now() - startedAt;
    if (timeoutSeconds <= 0) return { promoted: null, waitedMs: 0, gaveUp: 'never_waited' };
    const deadline = startedAt + timeoutSeconds * 1000;

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));

      // A cancelled CI job is the common case for a long wait ending early. Nothing aborts the
      // handler when the socket closes, so without this the promotion still lands and a device is
      // held for the session's whole TTL for a client that stopped listening minutes ago.
      if (gone()) return { promoted: null, waitedMs: waited(), gaveUp: 'abandoned' };

      const row = await withTenant(orgId, async (c) => {
        const { rows } = await c.query(
          'SELECT state, device_id, fence FROM sessions WHERE id = $1',
          [sessionId],
        );
        return rows[0] as { state: string; device_id: string | null; fence: string | null } | undefined;
      });
      if (!row) return { promoted: null, waitedMs: waited(), gaveUp: 'session_gone' };
      if (row.state === 'ALLOCATING' && row.device_id) {
        return { promoted: { deviceId: row.device_id, fence: Number(row.fence) }, waitedMs: waited() };
      }
      // Ended or failed while queued: someone cancelled it, or the reaper did. Stop waiting.
      if (row.state !== 'QUEUED') return { promoted: null, waitedMs: waited(), gaveUp: 'session_gone' };
    }
    return { promoted: null, waitedMs: waited(), gaveUp: 'deadline' };
  }
}
