import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AI_PROVIDERS, aiApiKey, aiParallelTools, aiProviderOf, type AiProvider } from './ai/provider.ts';
import { VERTEX_DEFAULT_MODEL } from './ai/vertex.ts';
import { AI_MARGIN, MODEL_PRICES, UNKNOWN_MODEL_PRICE, modelPrice } from './ai/pricing.ts';

/**
 * The environment, read and judged once, at startup.
 *
 * Until this file existed every setting was read where it happened to be needed —
 * `Number(process.env.RATE_LIMIT_MAX ?? 120)` inside buildServer, a connection string default inside
 * db.ts. That has one failure mode and it is expensive: a missing or mistyped variable is found by
 * the first request that needs it, in production, and only ever one variable per restart. Deploying
 * then becomes a guessing loop. `parseConfig` collects EVERY complaint and refuses to start with the
 * whole list.
 *
 * `parseConfig` takes the environment as an argument and mutates nothing, so a test can ask what
 * would happen under a production environment without making the test process production.
 */

/** Mirrors the fallbacks in db.ts. They live here too so that production can REFUSE them — that is
 *  the only reason config needs to know a local-dev default exists. */
export const DEV_SYSTEM_URL = 'postgres://mfarm:mfarm@localhost:5433/mfarm';
export const DEV_APP_URL = 'postgres://mfarm_app:mfarm_app@localhost:5433/mfarm';

/** Passwords committed to 001_init.sql. Anything still using one is not a secret, whatever host it
 *  points at — HANDOFF issue 4. */
const COMMITTED_PASSWORDS = new Set(['mfarm', 'mfarm_app']);

/** pino throws on an unknown level, and it throws while the logger is being constructed — so a typo
 *  here kills the process at startup with a stack trace instead of a sentence. */
const LOG_LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']);

const NODE_ENVS = new Set(['production', 'development', 'test']);

/** Below this the reaper is a load generator: three fleet-wide queries per tick against the owner
 *  pool, which has 5 connections. */
const MIN_PRODUCTION_REAPER_MS = 1_000;

export type NodeEnv = 'production' | 'development' | 'test';

export interface Config {
  nodeEnv: NodeEnv;
  isProduction: boolean;
  port: number;
  host: string;
  /** Owner role. Migrations and fleet operations only — never a request handler. */
  databaseUrl: string;
  /** `mfarm_app`, the RLS-bound role every request handler goes through. */
  appDatabaseUrl: string;
  /** Connection ceiling for the RLS-bound request pool. */
  poolMax: number;
  /** Connection ceiling for the owner pool — migrations, fleet ops, the reaper. */
  systemPoolMax: number;
  /** How long `pool.connect()` waits before failing rather than queueing forever. */
  pgConnectTimeoutMs: number;
  /** Whether a real keypair was supplied. The key material itself is deliberately NOT carried on
   *  this object: config gets logged, and the cheapest way to guarantee a private key never reaches
   *  a log line is for the thing being logged to have never held it. tokens.ts reads the env. */
  signingKeySource: 'environment' | 'ephemeral';
  reaperIntervalMs: number;
  rateLimitMax: number;
  /** Requests per minute for ONE signed-in person, apart from the org's automation (ADR-0062, D81). */
  rateLimitPersonMax: number;
  logLevel: string;
  shutdownGraceMs: number;
  /** Whether to bind the second listener that serves `/metrics`. */
  metricsEnabled: boolean;
  /** Mark the console session cookie `Secure`. See the parse site for why it is not just isProduction. */
  sessionCookieSecure: boolean;
  /** Believe `X-Forwarded-For` when deciding the client address. See the parse site: this is only
   *  safe when something we control is the sole way in. */
  trustProxy: boolean;
  metricsPort: number;
  metricsHost: string;
  /** Whether a scrape credential was supplied. The token itself is deliberately NOT on this object,
   *  for the same reason the signing key is not: `describeConfig` gets logged. */
  metricsTokenSource: 'environment' | 'none';
  /** Where uploaded APKs are written. Content-addressed; see `appstore.ts`. */
  appStoreDir: string;
  /** Largest upload `POST /v1/apps` will accept, enforced on the stream rather than on a header. */
  appMaxUploadBytes: number;

  /** Where session artifacts (logcat, screenshots) are written. Content-addressed, same store. */
  artifactDir: string;
  /** Largest single artifact a worker may upload, enforced on the stream. */
  artifactMaxUploadBytes: number;
  /** How long an artifact is kept before the reaper deletes the row and, if unreferenced, the blob. */
  artifactRetentionHours: number;
  /**
   * Whether sessions are recorded, and which recordings are kept (S5, migration 045).
   *
   *   off        no session is recorded. The default, so this ships inert.
   *   failures   every session is recorded; only sessions whose suite reported a failure are kept.
   *   all        every session is recorded and every recording is kept.
   *
   * RECORDING AND KEEPING ARE ONE SETTING BECAUSE THEY ARE NOT INDEPENDENT. You cannot record a
   * session retroactively, so "record only failures" is not expressible — the honest choices are
   * these three. `failures` is what makes video affordable: a saturated farm keeping everything
   * writes ~2.2 GB/day at the measured bitrate, and keeping only what explains a red run is a
   * rounding error against that.
   */
  /**
   * What ONE HOST-HOUR COSTS THE OPERATOR, and the currency to say it in.
   *
   * CONFIGURATION, NEVER A DEFAULT, because MFARM is self-hosted: what a device host costs is a
   * fact about somebody's cloud bill, and a number invented in this file would be rendered by the
   * console as though the farm had measured it. Unset means the console shows elapsed time with no
   * money in it — which is still the sentence that matters, since "up 20h" is alarming on its own.
   *
   * One rate rather than a column per host: the device host is ~95% of this farm's bill, so a
   * single number is within a rounding error of the truth and a per-host rate is a table, a
   * migration and an admin screen for a farm with two machines.
   */
  hostHourlyCost: number | null;
  costCurrency: string;
  /**
   * WHICH MACHINES THIS CONTROL PLANE MAY POWER, and there is no other answer to that question.
   *
   * AN ALLOW-LIST AND NOT A LOOKUP, and this is the security decision in the whole power feature.
   * The obvious implementation is to take `hosts.hostname` and hand it to the cloud API — and
   * `hosts.hostname` is a string a WORKER chooses for itself at registration. An agent that
   * registered as `mfarm-cp` would put a Stop button for the CONTROL PLANE on the console, and a
   * misconfigured one would do it by accident. Nothing outside this list is powerable, so the
   * blast radius is a configuration file on the control plane rather than a field in a request.
   *
   * `MFARM_POWER_INSTANCES=mfarm-lab:asia-south1-c,mfarm-lab-2:asia-south1-c`. Empty means power is
   * not available at all, which is the default and what the console reports as `power: false`.
   */
  powerInstances: Map<string, { instance: string; zone: string }>;
  /** The cloud project the instances above live in. Required when the list is not empty. */
  gcpProject: string | null;
  /**
   * The disks this console may take a snapshot of, and whose snapshots it may delete (ADR-0053).
   *
   * AN ALLOW-LIST, for `powerInstances`' reason and one more. A snapshot is named by a string a
   * BROWSER sends, and "delete the snapshot called X" is a request this product should be unable to
   * carry out for any X somebody happens to type — the project also holds restore points nobody
   * made from here. Nothing is snapshottable, and no snapshot is deletable, unless its disk is
   * named in this list.
   *
   * `MFARM_SNAPSHOT_DISKS=mfarm-cp:asia-south1-c,mfarm-lab:asia-south1-c`. Empty means the Cloud
   * page stays read-only, which is the default and what the console reports as `snapshots: false`.
   */
  snapshotDisks: Map<string, { zone: string }>;
  /**
   * WHAT EACH PIECE OF THE CLOUD ESTATE COSTS — configuration, never a default, for exactly the
   * reason `hostHourlyCost` is: MFARM is self-hosted, a rate is a fact about somebody else's bill,
   * and a number invented here would be rendered as though the farm had measured it.
   *
   * Unset means the Infrastructure page shows the resource with its SIZE and no money, which is
   * still the useful half — "you have three snapshots you forgot about" needs no currency.
   *
   * `cloudInstanceRates` is PER INSTANCE, because a control plane and a sixteen-core device host do
   * not cost the same and one rate for both is how the control plane's share stayed invisible.
   * Anything unnamed falls back to `hostHourlyCost`.
   */
  cloudInstanceRates: Map<string, number>;
  cloudDiskRatePerGbMonth: number | null;
  cloudSnapshotRatePerGbMonth: number | null;
  cloudAddressRatePerHour: number | null;
  videoRecording: 'off' | 'failures' | 'all';
  /**
   * How long a kept recording lives. SHORTER THAN ARTIFACTS BY DEFAULT — three days against
   * fourteen — for the same reason the command trace is: a video is an order of magnitude larger
   * than everything else a session leaves behind, and sharing one retention number with logcat
   * means the disk conversation can only be had by shortening logcat too.
   */
  videoRetentionHours: number;

  /**
   * How long a session's command trace is kept (migration 041).
   *
   * SHORTER THAN ARTIFACTS BY DEFAULT — three days against fourteen — because this is the only
   * table written once per WebDriver command rather than once per session. The trace answers "why
   * did this run fail", which is a question asked within hours; a fortnight of every click on the
   * farm is disk spent on a question nobody is still asking.
   */
  commandRetentionHours: number;

  /**
   * How long the security audit log keeps a row (ADR-0072), in days. 400 by default: a year and a
   * month, so "who had access this time last year" still has an answer.
   */
  auditRetentionDays: number;

  /**
   * Self-serve accounts (ADR-0076). `off` (the default): only an admin adds people. `invite`: a
   * person with an invitation a fleet operator made may create an account and an org. `open`:
   * anybody may, and must confirm their address before they can sign in.
   */
  signupMode: 'off' | 'invite' | 'open';
  /**
   * Whether outgoing mail is configured (`SMTP_URL` and `MAIL_FROM`). The URL carries a password,
   * so it is not on Config: `mailer.ts` reads it. Without mail, password reset is off.
   */
  mailConfigured: boolean;
  /** The farm's own https address, for links in mail. Required with mail. */
  publicUrl: string | null;

  /**
   * Public base url of the data-plane route, or null when no live view is reachable.
   *
   * The worker's own `hosts.endpoint` is what a program on the network dials. This is what a
   * BROWSER dials, and they are not the same thing since ADR-0007: the browser reaches the worker
   * through the console's own TLS ingress (`wss://<console>/dp/<hostId>`), which is what keeps the
   * socket same-origin and the strict CSP intact. Null is a supported state and means the console
   * says the live view has no route rather than offering a button that hangs.
   */
  dataPlanePublicBase: string | null;

  /**
   * The TURN relay ADR-0005 chose, and the secret its credentials are derived from.
   *
   * The secret is NOT on this object — `describeConfig` gets logged — only whether one was
   * supplied. Without both, `GET /v1/sessions/:id` returns no `ice` block and the viewer falls back
   * to whatever the device's own host suggests, which works on a LAN and not from a hotspot.
   */
  turnUrls: string[];
  turnSecretSource: 'environment' | 'none';
  /**
   * AI runs (ADR-0043). The model credential itself is NOT on this object — ai/provider.ts reads
   * MFARM_AI_API_KEY from the environment and `describeConfig` gets logged — only whether one is set.
   */
  /** `metadata`: Vertex AI, signed in as the VM's service account (ADR-0071) — there is no key. */
  aiKeySource: 'environment' | 'metadata' | 'none';
  /** `MFARM_AI_PROVIDER`: the wire protocol (`anthropic` | `openai`-compatible | `vertex`), not the vendor. */
  aiProvider: AiProvider;
  /** `MFARM_AI_BASE_URL`, when a gateway or self-hosted endpoint stands in for the vendor's own. */
  aiBaseUrl: string | null;
  /** `MFARM_AI_MODEL`. A cheaper model is a pricing decision for the owner, not a default. */
  aiModel: string;
  /** The fallback provider in one line (ADR-0044), or null when there is none. Never the key. */
  aiFallback: string | null;
  /** `MFARM_AI_STRONG_MODEL`: the primary provider's model for Pro plans and escalations (ADR-0046). */
  aiStrongModel: string | null;
  /** How AI calls are priced on this farm, in words for the boot log — and a warning when it is a guess. */
  aiPricing: string;
  /** `MFARM_AI_PARALLEL_TOOLS`, resolved: whether one model answer may name several actions. */
  aiParallelTools: boolean;
  /** How often the AI runner looks for queued runs. 0 turns AI runs off in this process. */
  aiRunnerIntervalMs: number;
  /** Runs driven at once. Each holds a device, so this is also a cap on devices AI can occupy. */
  aiMaxConcurrentRuns: number;
  /** How long a minted TURN credential stays valid. Not the lease — see `turn.ts`. */
  turnTtlSeconds: number;
}

// Fields are declared and assigned explicitly rather than through constructor parameter properties:
// those emit runtime code, which Node's native type stripping rejects.
export class ConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(
      `Refusing to start — ${problems.length} configuration problem(s):\n` +
        problems.map((p) => `  * ${p}`).join('\n'),
    );
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

type Env = Record<string, string | undefined>;

/** `Number('')` is 0 and `Number('30s')` is NaN; both have shipped as a silently wrong setting. */
function intVar(
  raw: string | undefined,
  name: string,
  fallback: number,
  min: number,
  max: number,
  problems: string[],
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    problems.push(`${name}="${raw}" must be a whole number between ${min} and ${max}.`);
    return fallback;
  }
  return n;
}

/**
 * A boolean that refuses to guess.
 *
 * `Boolean(env.X)` is true for the string "false", and `x === 'true'` silently reads a typo as off —
 * which for a feature flag means the feature is missing and nothing says so. Accept the spellings
 * people actually type, reject everything else by name.
 */
function boolVar(raw: string | undefined, name: string, fallback: boolean, problems: string[]): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  const v = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  problems.push(`${name}="${raw}" is not a boolean. Use 1/0, true/false, yes/no or on/off.`);
  return fallback;
}

/** Addresses that cannot be reached from off the box, so a listener on one needs no credential of
 *  its own. Deliberately not a pattern: `127.0.0.2` is loopback too, and so is every address in
 *  127/8, but nothing here binds one and a broad match is how `0.0.0.0` eventually slips in. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

function parsePostgresUrl(raw: string, name: string, problems: string[]): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    problems.push(`${name} is not a URL. Expected postgres://user:password@host:port/database.`);
    return null;
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    problems.push(`${name} has scheme "${url.protocol}"; pg only understands postgres: or postgresql:.`);
    return null;
  }
  return url;
}

/**
 * Whether two connection strings dial the same role on the same database.
 *
 * `===` on the raw strings was the whole check, and it is trivially defeated by spelling: adding
 * `?sslmode=require` to one, writing `postgresql://` in one and `postgres://` in the other, a
 * trailing slash on the database name. All four are the same connection and all four used to pass,
 * producing a control plane where every request runs as the schema owner — owner bypasses RLS, so
 * every policy reads as enabled while enforcing nothing.
 *
 * Compare what pg actually dials. Password is excluded (two credentials for one role are still one
 * role) and so are the query parameters (TLS settings do not change who you are). Host aliases —
 * `db.internal` vs `db-primary.internal` vs the pgbouncer address — are still invisible here, which
 * is why `assertAppRoleIsRlsBound()` re-checks against the live server at startup.
 */
function sameConnection(a: URL | null, b: URL | null): boolean {
  if (!a || !b) return false;
  const key = (u: URL) =>
    [
      decodeURIComponent(u.username),
      u.hostname.toLowerCase(),
      u.port || '5432',
      decodeURIComponent(u.pathname).replace(/\/+$/, ''),
      // '\0' as an escape, never a literal NUL byte in the source. A raw NUL makes this file
      // `data` rather than text to grep, diff and some editors — and any tool that silently
      // drops it turns the separator into '', so host 'db' + port '5432' would then compare
      // equal to host 'db5432' + no port. Same value at runtime, no longer invisible.
    ].join('\0');
  return key(a) === key(b);
}

/** A constant. The signature is over a fixed string, so the self-test discloses nothing about the
 *  process and costs one Ed25519 sign plus one verify at startup. */
const KEYPAIR_PROOF = Buffer.from('mfarm control plane keypair self-test');

function parseKey(pem: string, name: string, priv: boolean, problems: string[]): KeyObject | null {
  try {
    return priv ? createPrivateKey(pem) : createPublicKey(pem);
  } catch (err) {
    problems.push(
      `${name} is not a readable ${priv ? 'private' : 'public'} key: ${(err as Error).message}`,
    );
    return null;
  }
}

/** True when the PEM carries private key material, whatever it is called. `createPublicKey()` is no
 *  help here — it accepts a private PEM and quietly derives the public half. */
function isPrivatePem(pem: string): boolean {
  try {
    createPrivateKey(pem);
    return true;
  } catch {
    return false;
  }
}

/**
 * The two halves are the same Ed25519 pair, proven rather than assumed.
 *
 * `createPublicKey()` succeeding says almost nothing: it accepts a private PEM, and it accepts a
 * public key from a different (or differently-typed) pair. Both of those boot cleanly and fail
 * later — the first by putting the signing key in the variable everyone hands to workers, the
 * second by minting tokens that no worker can verify. A sign/verify round trip catches both, and
 * stays pure.
 */
function checkKeypair(priv: string, pub: string, problems: string[]): void {
  if (isPrivatePem(pub)) {
    problems.push(
      'SESSION_PUBLIC_KEY contains PRIVATE key material. createPublicKey() accepts a private PEM ' +
        'and derives the public half from it, so this would validate — while the variable that gets ' +
        'distributed to every worker holds the key that mints tokens.',
    );
  }
  const privateKey = parseKey(priv, 'SESSION_SIGNING_KEY', true, problems);
  const publicKey = parseKey(pub, 'SESSION_PUBLIC_KEY', false, problems);
  if (!privateKey || !publicKey) return;

  for (const [name, key] of [['SESSION_SIGNING_KEY', privateKey], ['SESSION_PUBLIC_KEY', publicKey]] as const) {
    if (key.asymmetricKeyType !== 'ed25519') {
      problems.push(
        `${name} is ${key.asymmetricKeyType ?? 'not an asymmetric key'}, not ed25519. Session tokens ` +
          'are signed with Ed25519 (TOKEN_ALG) and mintSessionToken() would throw on the first request.',
      );
    }
  }
  if (privateKey.asymmetricKeyType !== 'ed25519' || publicKey.asymmetricKeyType !== 'ed25519') return;

  if (!verify(null, KEYPAIR_PROOF, publicKey, sign(null, KEYPAIR_PROOF, privateKey))) {
    problems.push(
      'SESSION_PUBLIC_KEY is not the public half of SESSION_SIGNING_KEY — a signature made with one ' +
        'does not verify with the other. Both parse, so nothing else notices; every session token ' +
        'minted would be rejected by every worker. The usual cause is one half left over from the ' +
        'previous rotation.',
    );
  }
}

/**
 * Both halves of the pair or neither. Half a pair is the worst of the three states: loadSigningKey()
 * requires both and falls back to an ephemeral key when either is missing, so a deployment that sets
 * only one mints tokens that stop verifying at the next restart — and the only symptom is workers
 * rejecting sessions that were valid a moment ago.
 */
function checkSigningKey(env: Env, isProduction: boolean, problems: string[]): 'environment' | 'ephemeral' {
  const priv = env.SESSION_SIGNING_KEY;
  const pub = env.SESSION_PUBLIC_KEY;

  if (!priv && !pub) {
    if (isProduction) {
      problems.push(
        'SESSION_SIGNING_KEY and SESSION_PUBLIC_KEY are unset. In production the ephemeral fallback ' +
          'is not an option: the keypair would change on every restart and on every replica, so ' +
          'every session token in flight would stop verifying at the worker.',
      );
    }
    return 'ephemeral';
  }
  if (!priv || !pub) {
    problems.push(
      `${priv ? 'SESSION_PUBLIC_KEY' : 'SESSION_SIGNING_KEY'} is missing while the other half is set. ` +
        'loadSigningKey() needs both and quietly generates an ephemeral pair otherwise, so the ' +
        'key you deployed would not be the key in use.',
    );
    return 'ephemeral';
  }

  // Parse, do not pattern-match. A truncated PEM (a secret manager that dropped the trailing
  // newline, a value pasted through a shell that ate the line breaks) still contains the header.
  // And parsing alone is not enough either — see checkKeypair.
  checkKeypair(priv, pub, problems);
  return 'environment';
}

/** Everything `db.ts` needs to build its two pools. */
export interface DbConfig {
  databaseUrl: string;
  appDatabaseUrl: string;
  poolMax: number;
  systemPoolMax: number;
  pgConnectTimeoutMs: number;
}

/**
 * The single reader for the database environment. Called from `parseConfig` AND from `db.ts`.
 *
 * It exists because those two used to read the same variables independently: `db.ts` had its own
 * copies of the local-dev connection strings, so the literals lived in two files and would drift
 * silently — the day someone changed the dev port in one of them, the other would keep working
 * against a database nobody meant to use (known issue 7).
 *
 * `problems` is an accumulator rather than a throw, which is what lets the two callers behave
 * differently on bad input without duplicating the parsing. See the call in `db.ts`.
 */
export function parseDbConfig(env: Env, problems: string[]): DbConfig {
  return {
    databaseUrl: env.DATABASE_URL ?? DEV_SYSTEM_URL,
    appDatabaseUrl: env.APP_DATABASE_URL ?? DEV_APP_URL,
    // Bounded, and previously unbounded and unchecked: `Number('twenty')` is NaN, and a pool built
    // with `max: NaN` does not fail loudly — it misbehaves under load, which is the worst time to
    // find out (known issue 8). The upper bound is a sanity rail: a pool larger than Postgres'
    // own max_connections cannot help and will exhaust the server instead.
    poolMax: intVar(env.PG_POOL_MAX, 'PG_POOL_MAX', 20, 1, 1000, problems),
    systemPoolMax: intVar(env.PG_SYSTEM_POOL_MAX, 'PG_SYSTEM_POOL_MAX', 5, 1, 1000, problems),
    // 0 is allowed and means "wait forever", which is pg's own default. It is a bad idea here and
    // the comment in db.ts says why, but it is a legitimate choice rather than a typo.
    pgConnectTimeoutMs: intVar(env.PG_CONNECT_TIMEOUT_MS, 'PG_CONNECT_TIMEOUT_MS', 10_000, 0, 600_000, problems),
  };
}

/**
 * Pure: reads `env`, touches nothing else, and throws a ConfigError naming every problem at once.
 */
export function parseConfig(env: Env): Config {
  const problems: string[] = [];

  const rawNodeEnv = env.NODE_ENV ?? 'development';
  if (!NODE_ENVS.has(rawNodeEnv)) {
    problems.push(
      `NODE_ENV="${rawNodeEnv}" is not one of production, development, test. A misspelt value ` +
        'reads as "not production", which switches off every production guard below.',
    );
  }
  const nodeEnv = (NODE_ENVS.has(rawNodeEnv) ? rawNodeEnv : 'development') as NodeEnv;
  const isProduction = nodeEnv === 'production';

  const port = intVar(env.PORT, 'PORT', 3000, 0, 65535, problems);

  // 0.0.0.0 by default because the normal deployment is a container: binding 127.0.0.1 there
  // produces a process that is up, healthy, and unreachable from outside its own namespace.
  const host = env.HOST?.trim() || '0.0.0.0';

  const db = parseDbConfig(env, problems);
  const { databaseUrl, appDatabaseUrl } = db;
  const systemUrl = parsePostgresUrl(databaseUrl, 'DATABASE_URL', problems);
  const appUrl = parsePostgresUrl(appDatabaseUrl, 'APP_DATABASE_URL', problems);

  // Same parsed comparison as the owner/app check below, and for the same reason: a `?sslmode=`
  // suffix or a `postgresql://` spelling must not launder the local-dev default past this.
  const isDevSystem = sameConnection(systemUrl, new URL(DEV_SYSTEM_URL));
  const isDevApp = sameConnection(appUrl, new URL(DEV_APP_URL));

  if (isProduction) {
    if (isDevSystem) {
      problems.push(
        'DATABASE_URL is still the local-dev default. It points at localhost:5433 with a password ' +
          'that is committed to 001_init.sql, and the compose file it belongs to keeps its data on ' +
          'tmpfs — so at best this fails to connect, at worst it connects to something that is not ' +
          'the fleet database and loses everything written to it on reboot.',
      );
    }
    if (isDevApp) {
      problems.push(
        'APP_DATABASE_URL is still the local-dev default, whose password is committed to ' +
          '001_init.sql. That credential is the RLS boundary for every tenant.',
      );
    }
    if (sameConnection(systemUrl, appUrl)) {
      problems.push(
        'APP_DATABASE_URL and DATABASE_URL are the same connection, so request handling would run ' +
          'as the schema owner. Owners bypass row-level security (and superusers bypass it even ' +
          'with FORCE), which means every tenant policy still reads as enabled while enforcing ' +
          'nothing. This is the tenant-isolation failure that shows up as a customer seeing ' +
          "another customer's session.",
      );
    }
    // Skipped for a variable already reported as the dev default, whose password is committed by
    // definition. Saying it twice makes the list look like noise, and a list that looks like noise
    // gets skimmed.
    const alreadyFlagged = new Set<string>();
    if (isDevSystem) alreadyFlagged.add('DATABASE_URL');
    if (isDevApp) alreadyFlagged.add('APP_DATABASE_URL');
    for (const [name, url] of [['DATABASE_URL', systemUrl], ['APP_DATABASE_URL', appUrl]] as const) {
      if (!alreadyFlagged.has(name) && url && COMMITTED_PASSWORDS.has(decodeURIComponent(url.password))) {
        problems.push(
          `${name} still uses a password that is committed to 001_init.sql. Pointing it at a ` +
            'different host does not make it a secret.',
        );
      }
    }
  }

  const signingKeySource = checkSigningKey(env, isProduction, problems);

  const aiProvider = aiProviderOf(env);
  if (!aiProvider) {
    problems.push(`MFARM_AI_PROVIDER=${env.MFARM_AI_PROVIDER} is not one of ${AI_PROVIDERS.join(', ')}. It names the `
      + 'wire protocol: `openai` covers any OpenAI-compatible endpoint (OpenAI, Gemini, OpenRouter, Ollama, vLLM), '
      + '`vertex` is Gemini on Vertex AI signed in as this VM\'s service account.');
  }
  // Vertex (ADR-0071): no key, so nothing secret to check — but a typo in where it is served must fail
  // the boot, not the first run. Google's location names: `global`, `us`, `eu`, or a region.
  const vertexLocation = (env.MFARM_AI_VERTEX_LOCATION ?? '').trim().toLowerCase();
  if (vertexLocation && !/^(global|us|eu|[a-z]+-[a-z]+\d+)$/.test(vertexLocation)) {
    problems.push(`MFARM_AI_VERTEX_LOCATION=${vertexLocation} is not a Vertex AI location: \`global\`, \`us\`, \`eu\` or a region such as us-central1.`);
  }
  const vertexProject = (env.MFARM_AI_VERTEX_PROJECT ?? '').trim();
  if (vertexProject && !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(vertexProject)) {
    problems.push(`MFARM_AI_VERTEX_PROJECT=${vertexProject} is not a Google Cloud project id (6–30 lowercase letters, digits and hyphens).`);
  }
  const aiBaseUrl = (env.MFARM_AI_BASE_URL ?? '').trim() || null;
  if (aiBaseUrl && !/^https?:\/\/[^/]/.test(aiBaseUrl)) {
    problems.push(`MFARM_AI_BASE_URL=${aiBaseUrl} is not an http(s) URL.`);
  }
  const aiModelSet = (env.MFARM_AI_MODEL ?? '').trim();
  if (aiProvider === 'openai' && aiApiKey(env) && !aiModelSet) {
    problems.push('MFARM_AI_PROVIDER=openai needs MFARM_AI_MODEL: the default, claude-opus-5, is an Anthropic model id.');
  }
  const aiModel = aiModelSet || (aiProvider === 'vertex' ? VERTEX_DEFAULT_MODEL : 'claude-opus-5');
  const aiStrongModel = (env.MFARM_AI_STRONG_MODEL ?? '').trim() || null;
  // Billed from measured tokens at the model's list price (ADR-0046 §6). A model pricing.ts does not know
  // is billed as a known one — never free — and the boot log says so, with the fix.
  const unpriced = [aiModel, aiStrongModel].filter((m): m is string => Boolean(m) && !modelPrice(m!, env).known);
  const aiPricing = unpriced.length
    ? `list price unknown for ${unpriced.join(', ')} — billed as ${Object.keys(MODEL_PRICES).find((k) => MODEL_PRICES[k] === UNKNOWN_MODEL_PRICE)}; set MFARM_AI_PRICES`
    : `measured tokens × list price × ${AI_MARGIN}`;
  /**
   * THE FALLBACK PROVIDER (ADR-0044) — optional, and checked as strictly as the primary: a typo here
   * must fail the boot, not the first outage the fallback exists to cover.
   */
  const fbKey = (env.MFARM_AI_FALLBACK_API_KEY ?? '').trim();
  const fbProvider = (env.MFARM_AI_FALLBACK_PROVIDER ?? '').trim().toLowerCase() || 'anthropic';
  const fbBaseUrl = (env.MFARM_AI_FALLBACK_BASE_URL ?? '').trim() || null;
  const fbModel = (env.MFARM_AI_FALLBACK_MODEL ?? '').trim();
  let aiFallback: string | null = null;
  if (fbKey) {
    if (!(AI_PROVIDERS as readonly string[]).includes(fbProvider)) {
      problems.push(`MFARM_AI_FALLBACK_PROVIDER=${env.MFARM_AI_FALLBACK_PROVIDER} is not one of ${AI_PROVIDERS.join(', ')}.`);
    }
    const fbUrlOk = !fbBaseUrl || /^https?:\/\/[^/]/.test(fbBaseUrl);
    if (!fbUrlOk) problems.push(`MFARM_AI_FALLBACK_BASE_URL=${fbBaseUrl} is not an http(s) URL.`);
    if (fbProvider === 'vertex') {
      problems.push('MFARM_AI_FALLBACK_PROVIDER=vertex is not supported: Vertex signs in as the VM itself, so it can only be the primary (MFARM_AI_PROVIDER=vertex).');
    }
    if (fbProvider === 'openai' && !fbModel) {
      problems.push('MFARM_AI_FALLBACK_PROVIDER=openai needs MFARM_AI_FALLBACK_MODEL: the default, claude-opus-5, is an Anthropic model id.');
    }
    if (!aiApiKey(env) && aiProvider !== 'vertex') {
      problems.push('MFARM_AI_FALLBACK_API_KEY is set but MFARM_AI_API_KEY is not: a fallback has to fall back from something.');
    }
    aiFallback = `${fbProvider}${fbBaseUrl && fbUrlOk ? ` via ${new URL(fbBaseUrl).host}` : ''} ${fbModel || 'claude-opus-5'}`;
  } else if (fbModel || fbBaseUrl || (env.MFARM_AI_FALLBACK_PROVIDER ?? '').trim()) {
    problems.push('MFARM_AI_FALLBACK_* is set without MFARM_AI_FALLBACK_API_KEY, so there is no fallback. Set the key or remove the rest.');
  }
  const aiRunnerIntervalMs = intVar(env.AI_RUNNER_INTERVAL_MS, 'AI_RUNNER_INTERVAL_MS', 2_000, 0, 600_000, problems);
  const aiMaxConcurrentRuns = intVar(env.AI_MAX_CONCURRENT_RUNS, 'AI_MAX_CONCURRENT_RUNS', 2, 1, 64, problems);
  const aiKeySource = aiProvider === 'vertex' ? 'metadata' as const : aiApiKey(env) ? 'environment' as const : 'none' as const;

  const reaperIntervalMs = intVar(env.REAPER_INTERVAL_MS, 'REAPER_INTERVAL_MS', 30_000, 0, 3_600_000, problems);
  if (isProduction && reaperIntervalMs === 0) {
    problems.push(
      'REAPER_INTERVAL_MS is 0, which turns the reaper off. Then expire_sessions() never runs, so a ' +
        'client that crashes holds its device until a human notices; promote_queued() never runs, ' +
        'so a QUEUED WebDriver session can only ever time out; and nothing purges idempotency_keys, ' +
        'a table on the hot path of every session creation that otherwise grows forever.',
    );
  } else if (isProduction && reaperIntervalMs < MIN_PRODUCTION_REAPER_MS) {
    problems.push(
      `REAPER_INTERVAL_MS=${reaperIntervalMs} is below ${MIN_PRODUCTION_REAPER_MS}ms. The reaper is ` +
        'fleet-wide and costs three queries per tick on the owner pool, which has five connections; ' +
        'at this rate it competes with the migrations and fleet operations that share it.',
    );
  }

  const rateLimitMax = intVar(env.RATE_LIMIT_MAX, 'RATE_LIMIT_MAX', 120, 1, 1_000_000, problems);
  // A person's consoles have their own budget (ADR-0062, D81). One idle console tab asks for about
  // 48 a minute, so three tabs fit in 600; and a person is never given less than the org's
  // automation, which keeps every test file that raises RATE_LIMIT_MAX unaffected.
  const rateLimitPersonMax = intVar(env.RATE_LIMIT_PERSON_MAX, 'RATE_LIMIT_PERSON_MAX',
    Math.max(600, rateLimitMax), 1, 1_000_000, problems);

  const logLevel = env.LOG_LEVEL?.trim() || 'info';
  if (!LOG_LEVELS.has(logLevel)) {
    problems.push(`LOG_LEVEL="${logLevel}" is not one of ${[...LOG_LEVELS].join(', ')}.`);
  }

  // 15s fits inside Kubernetes' default 30s terminationGracePeriodSeconds with room for the pod to
  // be pulled from endpoints first. A grace longer than the platform's own is not a longer drain —
  // it is a SIGKILL in the middle of one.
  const shutdownGraceMs = intVar(env.SHUTDOWN_GRACE_MS, 'SHUTDOWN_GRACE_MS', 15_000, 0, 300_000, problems);

  // --- metrics ---------------------------------------------------------------------------------
  const metricsEnabled = boolVar(env.METRICS_ENABLED, 'METRICS_ENABLED', true, problems);

  /**
   * Mark the console's session cookie `Secure`.
   *
   * Defaults to ON in production and it must stay overridable, because the two are genuinely
   * independent: this farm is a production deployment that serves plain HTTP on :3000 and gets its
   * TLS from `tailscale serve` in front, or from nothing at all on a LAN.
   *
   * Get it wrong in either direction and the failure is confusing rather than loud. Set when the
   * browser is on plain HTTP and the browser REFUSES TO STORE THE COOKIE AT ALL — login returns 200
   * and the next request is anonymous, which reads as "login silently does nothing". Unset when the
   * browser is on TLS and the cookie is one downgraded request away from travelling in the clear.
   */
  const sessionCookieSecure = boolVar(
    env.SESSION_COOKIE_SECURE, 'SESSION_COOKIE_SECURE', isProduction, problems,
  );
  /**
   * Take the client address from `X-Forwarded-For` rather than from the socket.
   *
   * Defaults OFF, and deliberately NOT to `isProduction` the way the cookie flag above does. The two
   * look like the same question and are not. Marking a cookie `Secure` when nothing terminates TLS
   * costs a confusing login; believing a forwarded header when nothing sets it hands every caller a
   * free `req.ip` of their choosing, and `req.ip` is what the rate limiter keys anonymous traffic on.
   * A spoofable limiter key is not a limiter. So this stays off until a deployment states that a
   * proxy it controls is the ONLY way in — which is exactly what `deploy/README.md` now asks of it.
   *
   * The symptom when it is wrongly off is not an error either, which is why it is worth naming: with
   * a proxy in front, every anonymous request in the world arrives from one address (the docker
   * bridge gateway, in this deployment), so the whole internet shares a single rate-limit bucket and
   * one attacker can 429 everybody else's login.
   */
  const trustProxy = boolVar(env.TRUST_PROXY, 'TRUST_PROXY', false, problems);
  // 0 is allowed and means "let the kernel choose", exactly as it does for PORT. Useless for a
  // deployment — Prometheus has to be told a number — and the only way a test can start the real
  // entrypoint without two children fighting over a fixed port.
  const metricsPort = intVar(env.METRICS_PORT, 'METRICS_PORT', 9464, 0, 65535, problems);
  const metricsHost = env.METRICS_HOST?.trim() || '127.0.0.1';
  const metricsToken = env.METRICS_TOKEN?.trim();
  const metricsTokenSource = metricsToken ? 'environment' : 'none';

  // `0 === 0` is not a collision: both mean "the kernel picks", and it picks twice.
  if (metricsEnabled && metricsPort !== 0 && metricsPort === port) {
    problems.push(
      `METRICS_PORT=${metricsPort} is also PORT. The metrics listener is a second server on purpose — ` +
        'sharing the port would put fleet-wide, cross-tenant gauges on the same listener as the ' +
        'WebDriver hub, which is internet-facing by design. One of the two would also simply fail to ' +
        'bind, and which one is a race.',
    );
  }

  // Loopback is the default and needs no credential, because nothing off the box can reach it. Any
  // other bind address can, so it must carry one. The realistic case is a container: `METRICS_HOST`
  // has to be 0.0.0.0 for Prometheus to scrape across the compose network, and "only reachable on
  // the docker network" stops being true the first time someone publishes the port.
  if (isProduction && metricsEnabled && !LOOPBACK_HOSTS.has(metricsHost) && !metricsToken) {
    problems.push(
      `METRICS_HOST="${metricsHost}" is not loopback and METRICS_TOKEN is unset. /metrics reports every ` +
        'device, session and host in the fleet across every org — it is collected on the owner pool ' +
        'precisely because RLS would hide it — so an unauthenticated non-loopback listener discloses ' +
        'the whole fleet. Set METRICS_TOKEN, or bind 127.0.0.1 and scrape through the host.',
    );
  }

  // --- app library -----------------------------------------------------------------------------
  //
  // The default is a temp directory, and production is REQUIRED to override it. Both halves are
  // deliberate. A default of nothing means `npm test` and a laptop run work with no setup; a temp
  // directory in production means the app library survives until the next reboot and then quietly
  // does not, with a database full of rows pointing at blobs that no longer exist. That failure
  // appears as "install failed: no such file" days later, on someone else's shift.
  const appStoreDir = env.APP_STORE_DIR?.trim() || join(tmpdir(), 'mfarm-app-store');
  if (isProduction && !env.APP_STORE_DIR?.trim()) {
    problems.push(
      'APP_STORE_DIR is unset. Uploaded APKs would be written under the system temp directory, ' +
        'which is cleared on reboot while the app_builds rows naming them survive. Point it at ' +
        'persistent storage (the compose file uses a named volume).',
    );
  }

  // Artifacts get their own root, not a subdirectory of the app store. They have a different
  // lifetime — apps live until deleted, artifacts expire — and mixing them means the retention sweep
  // walks a tree full of things it must never touch.
  const artifactDir = env.ARTIFACT_DIR?.trim() || join(tmpdir(), 'mfarm-artifacts');
  if (isProduction && !env.ARTIFACT_DIR?.trim()) {
    problems.push(
      'ARTIFACT_DIR is unset. Session logcat and screenshots would be written under the system ' +
        'temp directory, which is cleared on reboot while the artifacts rows naming them survive — ' +
        'so a failed run links to evidence that 404s. Point it at persistent storage.',
    );
  }

  // 64 MB. A full session logcat compresses badly and a 720p screenshot is well under a megabyte;
  // this is generous for both and small enough that a runaway capture cannot fill the disk before
  // the next sweep.
  const artifactMaxUploadBytes = intVar(
    env.ARTIFACT_MAX_UPLOAD_BYTES, 'ARTIFACT_MAX_UPLOAD_BYTES', 64 * 1024 * 1024, 1024, 1024 * 1024 * 1024, problems,
  );

  // Two weeks. Long enough that a flake noticed on Monday can still be investigated the following
  // Friday, short enough that a busy fortnight does not need a disk conversation.
  const artifactRetentionHours = intVar(
    env.ARTIFACT_RETENTION_HOURS, 'ARTIFACT_RETENTION_HOURS', 14 * 24, 1, 365 * 24, problems,
  );
  /**
   * OFF BY DEFAULT, so this migration and this code ship inert on a farm nobody has configured.
   *
   * An unrecognised value is a startup problem rather than a silent fallback: "VIDEO_RECORDING=true"
   * quietly meaning `off` is exactly the kind of configuration that is discovered weeks later by
   * somebody looking for a recording that was never made.
   */
  /**
   * Refused rather than ignored when it is not a number. An operator who set HOST_HOURLY_COST and
   * got silence would believe the console was showing them a cost, and every figure on the page
   * would then be missing the thing they configured it for.
   */
  let hostHourlyCost: number | null = null;
  const costRaw = (env.HOST_HOURLY_COST ?? '').trim();
  if (costRaw) {
    const n = Number(costRaw);
    if (!Number.isFinite(n) || n < 0) {
      problems.push(`HOST_HOURLY_COST must be a non-negative number, not ${JSON.stringify(costRaw)}`);
    } else {
      hostHourlyCost = n;
    }
  }
  // A symbol or code, printed verbatim. Not validated against a currency list: this farm bills in
  // rupees, somebody else's in dollars, and a list is a thing to be wrong about.
  const costCurrency = (env.COST_CURRENCY ?? '₹').trim() || '₹';

  /**
   * The power allow-list — `hostname:zone` pairs, comma-separated.
   *
   * PARSED STRICTLY AND REFUSED LOUDLY. A malformed entry is not skipped: an operator who wrote
   * `mfarm-lab` without a zone and got silence would believe power was configured, find the button
   * missing, and go looking in the wrong place. `config.ts` exists to turn that into a sentence at
   * startup.
   *
   * The instance NAME defaults to the host name, because on this farm they are the same string and
   * requiring both would be ceremony. `hostname=instance:zone` names them separately for a farm
   * where they are not.
   */
  const powerInstances = new Map<string, { instance: string; zone: string }>();
  const powerRaw = (env.MFARM_POWER_INSTANCES ?? '').trim();
  if (powerRaw) {
    for (const entry of powerRaw.split(',').map((e) => e.trim()).filter(Boolean)) {
      const [left, zone] = entry.split(':');
      const [host, instance] = (left ?? '').split('=');
      if (!host || !zone) {
        problems.push(
          `MFARM_POWER_INSTANCES entry ${JSON.stringify(entry)} is not "<host>:<zone>" `
          + 'or "<host>=<instance>:<zone>"');
        continue;
      }
      // A name the cloud provider would reject anyway, refused here where the message can say which
      // entry — and where it cannot reach an API call.
      if (!/^[a-z]([-a-z0-9]*[a-z0-9])?$/.test(instance || host)) {
        problems.push(`MFARM_POWER_INSTANCES: ${JSON.stringify(instance || host)} is not a valid instance name`);
        continue;
      }
      if (!/^[a-z0-9-]+$/.test(zone)) {
        problems.push(`MFARM_POWER_INSTANCES: ${JSON.stringify(zone)} is not a valid zone`);
        continue;
      }
      powerInstances.set(host, { instance: instance || host, zone });
    }
  }
  const gcpProject = (env.GCP_PROJECT ?? '').trim() || null;

  const snapshotDisks = new Map<string, { zone: string }>();
  for (const entry of (env.MFARM_SNAPSHOT_DISKS ?? '').split(',').map((e) => e.trim()).filter(Boolean)) {
    const [disk, zone, ...rest] = entry.split(':');
    if (!disk || !zone || rest.length) {
      problems.push(`MFARM_SNAPSHOT_DISKS entry ${JSON.stringify(entry)} is not "<disk>:<zone>"`);
      continue;
    }
    // The provider's own rule for a resource name, refused here where the message can say which
    // entry — and where a bad one cannot reach a URL.
    if (!/^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/.test(disk)) {
      problems.push(`MFARM_SNAPSHOT_DISKS: ${JSON.stringify(disk)} is not a valid disk name`);
      continue;
    }
    if (!/^[a-z0-9-]+$/.test(zone)) {
      problems.push(`MFARM_SNAPSHOT_DISKS: ${JSON.stringify(zone)} is not a valid zone`);
      continue;
    }
    snapshotDisks.set(disk, { zone });
  }
  if (snapshotDisks.size > 0 && !gcpProject) {
    problems.push('MFARM_SNAPSHOT_DISKS is set but GCP_PROJECT is not — there is no project to act in');
  }

  /** A non-negative rate, or null, refusing garbage loudly rather than silently dropping it. */
  const rate = (raw: string | undefined, name: string): number | null => {
    const text = (raw ?? '').trim();
    if (!text) return null;
    const n = Number(text);
    if (!Number.isFinite(n) || n < 0) {
      problems.push(`${name} must be a non-negative number, not ${JSON.stringify(text)}`);
      return null;
    }
    return n;
  };
  const cloudDiskRatePerGbMonth = rate(env.CLOUD_DISK_RATE, 'CLOUD_DISK_RATE');
  const cloudSnapshotRatePerGbMonth = rate(env.CLOUD_SNAPSHOT_RATE, 'CLOUD_SNAPSHOT_RATE');
  const cloudAddressRatePerHour = rate(env.CLOUD_ADDRESS_RATE, 'CLOUD_ADDRESS_RATE');

  /** `CLOUD_INSTANCE_RATES=mfarm-lab=65,mfarm-cp=2.7` — per instance, per hour. */
  const cloudInstanceRates = new Map<string, number>();
  for (const entry of (env.CLOUD_INSTANCE_RATES ?? '').split(',').map((e) => e.trim()).filter(Boolean)) {
    const at = entry.lastIndexOf('=');
    const name = at === -1 ? '' : entry.slice(0, at).trim();
    const value = rate(at === -1 ? undefined : entry.slice(at + 1), `CLOUD_INSTANCE_RATES (${entry})`);
    if (!name || value === null) {
      if (name) continue; // `rate` already recorded why
      problems.push(`CLOUD_INSTANCE_RATES entry ${JSON.stringify(entry)} is not "<instance>=<rate>"`);
      continue;
    }
    cloudInstanceRates.set(name, value);
  }
  if (powerInstances.size > 0 && !gcpProject) {
    problems.push('MFARM_POWER_INSTANCES is set but GCP_PROJECT is not — there is no project to act in');
  }

  const videoRaw = (env.VIDEO_RECORDING ?? 'off').trim().toLowerCase();
  if (!['off', 'failures', 'all'].includes(videoRaw)) {
    problems.push(`VIDEO_RECORDING must be one of off | failures | all, not ${JSON.stringify(videoRaw)}`);
  }
  const videoRecording = (['off', 'failures', 'all'].includes(videoRaw) ? videoRaw : 'off') as
    'off' | 'failures' | 'all';

  // Three days. See the field comment: a recording is ~10x everything else a session leaves behind.
  const videoRetentionHours = intVar(
    env.VIDEO_RETENTION_HOURS, 'VIDEO_RETENTION_HOURS', 3 * 24, 1, 365 * 24, problems,
  );

  const commandRetentionHours = intVar(
    env.COMMAND_RETENTION_HOURS, 'COMMAND_RETENTION_HOURS', 3 * 24, 1, 365 * 24, problems,
  );

  const auditRetentionDays = intVar(
    env.AUDIT_RETENTION_DAYS, 'AUDIT_RETENTION_DAYS', 400, 30, 3650, problems,
  );

  // ADR-0076: self-serve sign-up and password reset, both off unless the operator turns them on.
  const signupRaw = (env.MFARM_SIGNUP ?? 'off').trim().toLowerCase();
  if (!['off', 'invite', 'open'].includes(signupRaw)) {
    problems.push(`MFARM_SIGNUP must be one of off | invite | open, not ${JSON.stringify(signupRaw)}`);
  }
  const signupMode = (['off', 'invite', 'open'].includes(signupRaw) ? signupRaw : 'off') as 'off' | 'invite' | 'open';
  const smtpUrl = env.SMTP_URL?.trim() || '';
  const mailFrom = env.MAIL_FROM?.trim() || '';
  const publicUrlRaw = env.MFARM_PUBLIC_URL?.trim() || '';
  let publicUrl: string | null = null;
  if (publicUrlRaw) {
    try {
      const u = new URL(publicUrlRaw);
      if (u.protocol !== 'https:' && (isProduction || u.protocol !== 'http:')) {
        problems.push(`MFARM_PUBLIC_URL="${publicUrlRaw}" must be an https:// address: it is the link in every reset mail.`);
      } else publicUrl = publicUrlRaw.replace(/\/+$/, '');
    } catch {
      problems.push(`MFARM_PUBLIC_URL="${publicUrlRaw}" is not a url.`);
    }
  }
  if (smtpUrl) {
    try {
      const u = new URL(smtpUrl);
      if (u.protocol !== 'smtp:' && u.protocol !== 'smtps:') problems.push('SMTP_URL must start smtp:// or smtps://');
      else if (isProduction && u.searchParams.get('starttls') === 'off') {
        problems.push('SMTP_URL has ?starttls=off in production: the SMTP password and every reset link would cross the network in clear.');
      }
    } catch {
      // Never echo it: it carries the SMTP password.
      problems.push('SMTP_URL is not a url (smtp://user:pass@host:587 or smtps://user:pass@host:465).');
    }
    if (!mailFrom) problems.push('SMTP_URL is set without MAIL_FROM: a mail needs a sender.');
    if (!publicUrlRaw) problems.push('SMTP_URL is set without MFARM_PUBLIC_URL: a reset mail needs a link to the farm.');
  } else if (mailFrom) {
    problems.push('MAIL_FROM is set without SMTP_URL: there is nothing to send it with.');
  }
  const mailConfigured = Boolean(smtpUrl && mailFrom && publicUrl);
  if (signupMode === 'open' && !smtpUrl) {
    problems.push('MFARM_SIGNUP=open needs mail (SMTP_URL): a new account must confirm its address before it can sign in.');
  }

  // 512 MB. Comfortably past a large debug build with every ABI in it, and far short of a number
  // that lets one upload fill the disk the snapshots live on.
  const appMaxUploadBytes = intVar(
    env.APP_MAX_UPLOAD_BYTES, 'APP_MAX_UPLOAD_BYTES', 512 * 1024 * 1024, 1024, 4 * 1024 * 1024 * 1024, problems,
  );

  /**
   * Where the console tells a browser to reach the data plane.
   *
   * Validated as a url with a websocket scheme, because the failure it prevents is silent: a value
   * of `https://...` produces a viewer that cannot connect and a console that shows a spinner, and
   * the mistake is one character away from correct.
   */
  const dataPlanePublicBase = (() => {
    const raw = env.DATA_PLANE_PUBLIC_BASE?.trim();
    if (!raw) return null;
    try {
      const u = new URL(raw);
      if (u.protocol !== 'ws:' && u.protocol !== 'wss:') {
        problems.push(`DATA_PLANE_PUBLIC_BASE="${raw}" must be a ws:// or wss:// url — it is what a browser opens a WebSocket to.`);
        return null;
      }
      if (isProduction && u.protocol === 'ws:') {
        problems.push('DATA_PLANE_PUBLIC_BASE is ws:// in production. A page served over HTTPS cannot open a plain-ws socket, so the live view would fail as mixed content.');
        return null;
      }
      return raw.replace(/\/+$/, '');
    } catch {
      problems.push(`DATA_PLANE_PUBLIC_BASE="${raw}" is not a url.`);
      return null;
    }
  })();

  // Comma-separated because a working TURN deployment is normally several urls — udp, tcp and 443
  // for the networks that only allow that — and asking an operator to pick one guarantees the
  // hotspot case fails.
  const turnUrls = (env.TURN_URLS ?? '').split(',').map((u) => u.trim()).filter(Boolean);
  const turnSecret = env.TURN_SECRET?.trim();
  if (turnUrls.length > 0 && !turnSecret) {
    problems.push('TURN_URLS is set without TURN_SECRET. Credentials are derived from the shared secret coturn is started with (`use-auth-secret`), so a url alone mints nothing.');
  }
  if (turnSecret && turnUrls.length === 0) {
    problems.push('TURN_SECRET is set without TURN_URLS. There is nowhere to point a viewer.');
  }
  // 12 hours. Long enough that no lease outlives its own relay credential mid-session — a session
  // can be extended, and a relay that stops working half way through a debugging session presents
  // as the device freezing. Short enough that a leaked one is not a permanent grant of bandwidth.
  const turnTtlSeconds = intVar(env.TURN_TTL_SECONDS, 'TURN_TTL_SECONDS', 12 * 3600, 60, 24 * 3600, problems);

  if (problems.length > 0) throw new ConfigError(problems);

  return Object.freeze({
    nodeEnv,
    isProduction,
    port,
    host,
    databaseUrl,
    appDatabaseUrl,
    poolMax: db.poolMax,
    systemPoolMax: db.systemPoolMax,
    pgConnectTimeoutMs: db.pgConnectTimeoutMs,
    signingKeySource,
    reaperIntervalMs,
    rateLimitMax,
    rateLimitPersonMax,
    logLevel,
    shutdownGraceMs,
    metricsEnabled,
    sessionCookieSecure,
    trustProxy,
    metricsPort,
    metricsHost,
    metricsTokenSource,
    appStoreDir,
    appMaxUploadBytes,
    artifactDir,
    artifactMaxUploadBytes,
    artifactRetentionHours,
    hostHourlyCost,
    costCurrency,
    powerInstances,
    gcpProject,
    snapshotDisks,
    cloudInstanceRates,
    cloudDiskRatePerGbMonth,
    cloudSnapshotRatePerGbMonth,
    cloudAddressRatePerHour,
    videoRecording,
    videoRetentionHours,
    commandRetentionHours,
    auditRetentionDays,
    signupMode,
    mailConfigured,
    publicUrl,
    dataPlanePublicBase,
    turnUrls,
    turnSecretSource: turnSecret ? 'environment' as const : 'none' as const,
    aiKeySource,
    aiProvider: aiProvider ?? 'anthropic',
    aiBaseUrl,
    aiModel,
    aiFallback,
    aiStrongModel,
    aiPricing,
    aiParallelTools: aiParallelTools(env),
    aiRunnerIntervalMs,
    aiMaxConcurrentRuns,
    turnTtlSeconds,
  });
}

let cached: Config | undefined;

/**
 * The configuration for this process, parsed once.
 *
 * A function rather than a module-scope `const` on purpose: a const would parse during module
 * evaluation, so an invalid environment would throw while `main` was still being imported — before
 * any handler exists to turn a ConfigError into the list of sentences it was written to be. What
 * operators would get instead is an ESM stack trace, which is the opposite of the point.
 */
export function loadConfig(env: Env = process.env): Config {
  return (cached ??= parseConfig(env));
}

/** Password out, everything else intact — a connection string is useless in a log without the host
 *  and database name, and dangerous in one with the password. */
export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return '<unparseable>';
  }
}

/** What `main` logs at startup. Anything added to Config must be added here deliberately, which is
 *  the checkpoint that keeps a future secret from being logged by default. */
export function describeConfig(c: Config): Record<string, string | number | boolean> {
  return {
    nodeEnv: c.nodeEnv,
    listen: `${c.host}:${c.port}`,
    databaseUrl: redactUrl(c.databaseUrl),
    appDatabaseUrl: redactUrl(c.appDatabaseUrl),
    poolMax: c.poolMax,
    systemPoolMax: c.systemPoolMax,
    pgConnectTimeoutMs: c.pgConnectTimeoutMs,
    signingKeySource: c.signingKeySource,
    reaperIntervalMs: c.reaperIntervalMs,
    rateLimitMax: c.rateLimitMax,
    rateLimitPersonMax: c.rateLimitPersonMax,
    logLevel: c.logLevel,
    shutdownGraceMs: c.shutdownGraceMs,
    metrics: c.metricsEnabled ? `${c.metricsHost}:${c.metricsPort}` : 'disabled',
    sessionCookie: c.sessionCookieSecure ? 'Secure' : 'not Secure (plain HTTP)',
    clientAddress: c.trustProxy ? 'X-Forwarded-For (proxied)' : 'socket peer',
    metricsTokenSource: c.metricsTokenSource,
    appStoreDir: c.appStoreDir,
    appMaxUploadBytes: c.appMaxUploadBytes,
    artifactDir: c.artifactDir,
    artifactMaxUploadBytes: c.artifactMaxUploadBytes,
    artifactRetentionHours: c.artifactRetentionHours,
    hostHourlyCost: c.hostHourlyCost ?? 'unset (elapsed time shown without a cost)',
    costCurrency: c.costCurrency,
    // The NAMES, at startup, in the log. An allow-list nobody can see is an allow-list nobody
    // audits — and this one decides which machines a browser can switch off.
    powerInstances: c.powerInstances.size
      ? [...c.powerInstances].map(([h, i]) => `${h}->${i.instance}@${i.zone}`).join(', ')
      : 'none (power control disabled)',
    gcpProject: c.gcpProject ?? 'unset',
    // Named at startup for the same reason: this list decides what a browser may delete.
    snapshotDisks: c.snapshotDisks.size
      ? [...c.snapshotDisks].map(([d, v]) => `${d}@${v.zone}`).join(', ')
      : 'none (the Cloud page is read-only)',
    // Named at startup, like the allow-list, so an operator can see what the money on the page is
    // computed from rather than guessing which rate is missing.
    cloudRates: [
      c.cloudInstanceRates.size
        ? `instances ${[...c.cloudInstanceRates].map(([n, r]) => `${n}=${r}/h`).join(' ')}`
        : 'instances: HOST_HOURLY_COST for all',
      `disk ${c.cloudDiskRatePerGbMonth ?? 'unset'}/GB-month`,
      `snapshot ${c.cloudSnapshotRatePerGbMonth ?? 'unset'}/GB-month`,
      `address ${c.cloudAddressRatePerHour ?? 'unset'}/hour`,
    ].join(', '),
    videoRecording: c.videoRecording,
    videoRetentionHours: c.videoRetentionHours,
    commandRetentionHours: c.commandRetentionHours,
    // "unset (no live view route)" was true and is not any more: unset now means the live-view
    // socket is same-origin on this console's own ingress, which is the recommended shape.
    dataPlanePublicBase: c.dataPlanePublicBase ?? 'unset (same-origin /dp on this console)',
    ai: c.aiKeySource === 'none'
      ? 'off (no MFARM_AI_API_KEY)'
      : `${c.aiProvider}${c.aiKeySource === 'metadata' ? ' (signed in as this VM\'s service account)' : ''}${c.aiBaseUrl ? ` via ${new URL(c.aiBaseUrl).host}` : ''} ${c.aiModel}${c.aiStrongModel ? ` (strong: ${c.aiStrongModel})` : ''}${c.aiFallback ? `, fallback ${c.aiFallback}` : ''}, ${c.aiParallelTools ? 'several actions' : 'one action'} an answer, ${c.aiMaxConcurrentRuns} at once, every ${c.aiRunnerIntervalMs}ms; billed at ${c.aiPricing}`,
    turn: c.turnUrls.length ? `${c.turnUrls.length} url(s), secret ${c.turnSecretSource}` : 'unconfigured',
  };
}
