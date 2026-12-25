/**
 * A Vibium client drives a farm device over WebDriver BiDi (ADR-0069).
 *
 *   VIBIUM_CONNECT_URL=wss://farm.mfarm.app/bidi/session?mfarm:region=lab
 *   VIBIUM_CONNECT_API_KEY=mfk_…
 *
 * Vibium (github.com/VibiumDev/vibium) treats a target that answers `roadie:screen.getViewport` as a
 * device: one browsing context, `screen`, screenshots, W3C input actions, and, when the target has
 * one, the element tree over Vibium's proposed `roadie:tree.get`. This file serves that dialect from
 * an ordinary hub session.
 *
 * EVERY COMMAND IS A HUB REQUEST, MADE IN-PROCESS (`app.inject`) under the caller's own credential.
 * So allocation, the queue, org concurrency, the per-org rate limit, metering, the session list,
 * evidence, the idle reaper and release are the hub's, unchanged. Nothing here decides anything
 * about a device. What it owns is the socket: one socket holds at most one session, and the socket's
 * end is the session's end.
 *
 * NOTHING A COMMAND CARRIES IS LOGGED. Vibium hands the connect key back to the target inside a
 * `script.callFunction` argument (its recording redacts it), so a log of parameters is a log of keys.
 * A line has the method, the outcome and the time taken. An unknown method is logged by name only.
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { WebSocketServer, type WebSocket } from 'ws';
import { parseUiTree, type UiElement } from '@mfarm/protocol';
import { authenticate } from '../auth.ts';
import { withSystem } from '../db.ts';
import { bidiSockets, bidiCommands } from '../metrics.ts';
import { planAutoStart, actOnPlan, autoStartEtaMinutes } from '../infra/autoStart.ts';

export const BIDI_PATH = '/bidi/session';

/** Under Vibium's own 60 s wait for any command (`defaultCommandTimeout`), `session.new` included.
 *  Past it Vibium hangs up, so a longer queue only turns "no device free" into a bare timeout. */
export const BIDI_QUEUE_MAX_SECONDS = 50;
/** A socket with no command for this long is closed, and its session with it. Under the hub's own
 *  10-minute reaper, so the socket is what ends an abandoned session in the ordinary case. */
const idleMs = () => Number(process.env.MFARM_BIDI_IDLE_MS ?? 5 * 60_000);
/** Commands are small; screenshots flow the other way. */
const MAX_FRAME_BYTES = 1024 * 1024;
/** Upgrades still authenticating. A backstop: an upgrade arrives before routing, so the per-org
 *  rate limiter never sees one (the customer tunnel has the same cap for the same reason). */
const MAX_PENDING = 64;
/** An org may hold this many sockets beyond its device concurrency: a socket waiting on the queue
 *  costs little, and a client that leaks them is still bounded. */
const SOCKETS_OVER_CONCURRENCY = 2;
/** Roadie's settled frame: a screenshot just after input waits 300 ms, then until two agree, ≤ 2 s. */
const SETTLE_MIN_MS = 300;
const SETTLE_MAX_MS = 2_000;
const TREE_MAX_NODES = 400;

/** The methods this serves. Anything else is `unknown command`, and counted as method `other`, so a
 *  client cannot mint metric series by sending names. */
export const BIDI_METHODS = [
  'session.status', 'session.new', 'session.end',
  'browsingContext.getTree', 'browsingContext.captureScreenshot',
  'roadie:screen.getViewport', 'roadie:tree.get',
  'input.performActions', 'input.releaseActions',
] as const;
const KNOWN = new Set<string>(BIDI_METHODS);

export class BidiError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

// ---------------------------------------------------------------- the dialect, pure

/** Width and height from a PNG's IHDR, which every W3C screenshot is. */
export function pngSize(b64: string): { width: number; height: number } | null {
  const b = Buffer.from(b64.slice(0, 64), 'base64');
  if (b.length < 24 || b.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

/** The roles Vibium's description matcher names (`describe.go` roleWords), from a short class. */
export function roleOf(e: Pick<UiElement, 'kind' | 'clickable'>): string {
  const k = e.kind;
  if (/RadioButton$/.test(k)) return 'radio';
  if (/(Switch|SwitchCompat|SwitchMaterial|ToggleButton)$/.test(k)) return 'switch';
  if (/(CheckBox|CheckedTextView)$/.test(k)) return 'checkbox';
  if (/(SearchField|SearchView|SearchAutoComplete)$/.test(k)) return 'searchbox';
  if (/(EditText|AutoCompleteTextView|TextField|SecureTextField)$/.test(k)) return 'textbox';
  if (/(SeekBar|Slider)$/.test(k)) return 'slider';
  if (/(Spinner|PickerWheel|Picker)$/.test(k)) return 'combobox';
  if (/^Link$/.test(k)) return 'link';
  if (/^Tab|TabView$/.test(k)) return 'tab';
  if (/Button$/.test(k)) return 'button';
  if (/(ImageView|^Image)$/.test(k)) return e.clickable ? 'button' : 'img';
  // A clickable TextView or ViewGroup is how most Android rows and buttons are built.
  return e.clickable ? 'button' : 'text';
}

export interface TreeNode {
  id: string;
  role: string;
  /** What Vibium matches a description against: the accessibility label, else the text. */
  name: string;
  text: string;
  bounds: { x: number; y: number; width: number; height: number };
  clickable: boolean;
  hints: { class: string; id?: string; focused?: true };
}

/** A page source as `roadie:tree.get` nodes, in Vibium's shape (`clicker/internal/api/tree.go`). */
export function treeNodes(xml: string): TreeNode[] {
  return parseUiTree(xml, TREE_MAX_NODES).map((e) => ({
    id: `n${e.index}`,
    role: roleOf(e),
    name: (e.label ?? e.text ?? '').trim(),
    text: e.text ?? '',
    bounds: { x: e.x, y: e.y, width: e.width, height: e.height },
    clickable: e.clickable,
    hints: { class: e.kind, ...(e.id ? { id: e.id } : {}), ...(e.focused ? { focused: true as const } : {}) },
  }));
}

interface Action { type: string; x?: unknown; y?: unknown; duration?: unknown; deltaY?: unknown; [k: string]: unknown }
interface Source { type: string; id: string; parameters?: Record<string, unknown>; actions: Action[] }

/**
 * Vibium's input as a phone takes it. A mouse pointer becomes touch: Vibium's click is a mouse,
 * which an Android app can read as a hover-capable tool, and Roadie makes it a touch too. A wheel
 * scroll becomes the finger swipe that moves the content as far: UiAutomator2 has no wheel.
 */
export function phoneActions(sources: unknown, viewport: { width: number; height: number }): Source[] {
  if (!Array.isArray(sources)) throw new BidiError('invalid argument', 'actions must be a list');
  const out: Source[] = [];
  for (const raw of sources as Source[]) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.actions)) {
      throw new BidiError('invalid argument', 'each input source needs an actions list');
    }
    if (raw.type === 'wheel') {
      for (const a of raw.actions) {
        if (a.type !== 'scroll') continue;
        const x = Math.round(Number(a.x ?? viewport.width / 2));
        const y0 = Math.round(Number(a.y ?? viewport.height / 2));
        const h = viewport.height || 2000;
        const y1 = Math.max(1, Math.min(h - 1, Math.round(y0 - Number(a.deltaY ?? 0))));
        out.push({
          type: 'pointer', id: `wheel-${out.length}`, parameters: { pointerType: 'touch' },
          actions: [
            { type: 'pointerMove', duration: 0, x, y: y0 },
            { type: 'pointerDown', button: 0 },
            { type: 'pointerMove', duration: 300, x, y: y1 },
            { type: 'pointerUp', button: 0 },
          ],
        });
      }
      continue;
    }
    const touch = raw.type === 'pointer' ? { parameters: { ...raw.parameters, pointerType: 'touch' } } : {};
    out.push({
      ...raw,
      ...touch,
      actions: raw.actions.map((a) => (a.type === 'pointerMove'
        ? { ...a, x: Math.round(Number(a.x ?? 0)), y: Math.round(Number(a.y ?? 0)), duration: a.duration ?? 0 }
        : a)),
    });
  }
  return out;
}

/**
 * The connect URL's query as capabilities: the only way a Vibium user can choose a device, because
 * Vibium's own `session.new` carries browser capabilities. A value that reads as JSON is JSON
 * (`mfarm:queueTimeoutSeconds=30` is a number), anything else is the string.
 */
export function urlCapabilities(search: URLSearchParams): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of search) {
    try { out[k] = JSON.parse(v); } catch { out[k] = v; }
  }
  return out;
}

/**
 * What goes to the hub's `POST /session`. Only `platformName`, `mfarm:*` and `appium:*` pass:
 * Vibium's browser capabilities (`browserName`, `webSocketUrl`, …) would be refused. The queue wait
 * is held under Vibium's 60 s.
 */
export function hubCapabilities(asked: Record<string, unknown>, fromUrl: Record<string, unknown>): Record<string, unknown> {
  const passed = Object.fromEntries(Object.entries({ ...asked, ...fromUrl })
    .filter(([k]) => k === 'platformName' || k.startsWith('mfarm:') || k.startsWith('appium:')));
  const platformName = String(passed.platformName ?? 'Android');
  const ios = /ios/i.test(platformName);
  const wait = Number(passed['mfarm:queueTimeoutSeconds'] ?? BIDI_QUEUE_MAX_SECONDS);
  return {
    'appium:automationName': ios ? 'XCUITest' : 'UiAutomator2',
    'mfarm:name': 'vibium',
    ...passed,
    platformName,
    'mfarm:queueTimeoutSeconds': Math.max(0, Math.min(BIDI_QUEUE_MAX_SECONDS, Number.isFinite(wait) ? wait : BIDI_QUEUE_MAX_SECONDS)),
  };
}

/**
 * What a Vibium user is told when no device came free and the region's hosts are all stopped
 * (ADR-0081). The hub's queued session is what the farm's sweep starts a host for; this also starts
 * it at once if the sweep has not yet, as `POST /v1/sessions` does. The REST sentence says "the
 * session starts by itself", which is not true here: Vibium gave up at 60 s, so the user is told to
 * start again when the host is up.
 */
export async function coldFarmNote(region: string | undefined, now: number = Date.now()): Promise<string | null> {
  if (!region) return null;
  const plan = await planAutoStart(region, now).catch(() => null);
  if (!plan || plan.kind === 'none') return null;
  if (plan.kind === 'refused') return `No device host is running: ${plan.why}.`;
  if (plan.kind === 'start') {
    void actOnPlan(region, plan, `a Vibium client asked for a device in ${region} and no device host there was running`);
  }
  const eta = plan.kind === 'start'
    ? autoStartEtaMinutes()
    : Math.max(1, autoStartEtaMinutes() - Math.floor((now - plan.since.getTime()) / 60_000));
  return `A device host (${plan.hostname}) is starting: about ${eta} minute${eta === 1 ? '' : 's'}. `
    + 'Run `vibium start` again then: Vibium gives up on a session after 60 s, before a host can boot.';
}

// ---------------------------------------------------------------- one socket

interface Cmd { id: number; method: string; params?: Record<string, unknown> }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Connection {
  private session: string | null = null;
  private closed = false;
  private platform: 'android' | 'ios' = 'android';
  private viewport = { width: 0, height: 0 };
  private lastInput = 0;
  private generation = 0;
  private lastTree = '';
  private queue: Promise<void> = Promise.resolve();
  private readonly idle: NodeJS.Timeout;
  private readonly app: FastifyInstance;
  private readonly ws: WebSocket;
  private readonly authorization: string;
  private readonly urlCaps: Record<string, unknown>;
  readonly ended: Promise<void>;
  private markEnded!: () => void;

  constructor(app: FastifyInstance, ws: WebSocket, authorization: string, urlCaps: Record<string, unknown>) {
    this.app = app;
    this.ws = ws;
    this.authorization = authorization;
    this.urlCaps = urlCaps;
    this.ended = new Promise((r) => { this.markEnded = r; });
    // Read when a socket opens, not at import, so a test (or an operator) can wind it without the
    // order of imports deciding whether the setting is seen.
    const idle = idleMs();
    this.idle = setTimeout(() => this.ws.close(1001, `idle for ${Math.round(idle / 1000)}s`), idle);
    ws.on('message', (data) => {
      this.idle.refresh();
      // One command at a time, in order, as Roadie answers them.
      this.queue = this.queue.then(() => this.handle(String(data)));
    });
    ws.on('close', () => {
      this.closed = true;
      clearTimeout(this.idle);
      void this.end('socket closed').finally(() => this.markEnded());
    });
  }

  private send(r: unknown): void {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(r));
  }

  private async handle(raw: string): Promise<void> {
    let cmd: Cmd;
    try {
      cmd = JSON.parse(raw) as Cmd;
      if (typeof cmd?.method !== 'string') throw new Error('no method');
    } catch {
      this.send({ type: 'error', id: null, error: 'invalid argument', message: 'a command is a JSON object with an id and a method' });
      return;
    }
    const started = Date.now();
    const method = KNOWN.has(cmd.method) ? cmd.method : 'other';
    try {
      const result = await this.dispatch(cmd);
      this.send({ type: 'success', id: cmd.id, result });
      bidiCommands.inc({ method, outcome: 'ok' });
    } catch (err) {
      const code = err instanceof BidiError ? err.code : 'unknown error';
      const message = err instanceof Error ? err.message : String(err);
      this.send({ type: 'error', id: cmd.id, error: code, message });
      bidiCommands.inc({ method, outcome: code === 'unknown command' ? 'unknown_command' : 'error' });
      // The method and the outcome, never the parameters: see the file header.
      if (method === 'other') this.app.log.info({ bidiMethod: String(cmd.method).slice(0, 80) }, 'bidi: unknown method');
      else if (code !== 'unknown command') this.app.log.info({ bidiMethod: method, code, ms: Date.now() - started }, 'bidi: command failed');
    }
  }

  /** A hub request, in-process, under the caller's own credential. The hub's error comes back as
   *  the BiDi error of the same name: the W3C error codes and BiDi's share their strings. */
  private async hub(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<unknown> {
    const res = await this.app.inject({
      method,
      url: `/wd/hub${path}`,
      headers: { authorization: this.authorization, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
    let parsed: { value?: unknown } = {};
    try { parsed = JSON.parse(res.body) as { value?: unknown }; } catch { /* below */ }
    if (res.statusCode >= 400) {
      const v = (parsed.value ?? {}) as { error?: unknown; message?: unknown };
      throw new BidiError(typeof v.error === 'string' ? v.error : 'unknown error',
        typeof v.message === 'string' ? v.message : `the hub answered ${res.statusCode}`);
    }
    return parsed.value;
  }

  private need(): string {
    if (!this.session) throw new BidiError('invalid session id', 'no session: send session.new first');
    return this.session;
  }

  private async dispatch(cmd: Cmd): Promise<unknown> {
    const p = cmd.params ?? {};
    switch (cmd.method) {
      case 'session.status':
        return { ready: !this.session, message: this.session ? 'a session is active' : 'ready' };
      case 'session.new':
        return this.newSession(p);
      case 'session.end':
        await this.end('session.end');
        return {};
      case 'browsingContext.getTree':
        return { contexts: [{ context: 'screen', url: '', children: [], parent: null }] };
      case 'browsingContext.captureScreenshot':
        return { data: await this.screenshot(), 'roadie:viewport': this.viewport };
      case 'roadie:screen.getViewport':
        if (!this.viewport.width) await this.rawShot();
        return this.viewport;
      case 'roadie:tree.get':
        return this.tree();
      case 'input.performActions': {
        const id = this.need();
        const actions = phoneActions(p.actions, this.viewport);
        if (actions.length) await this.hub('POST', `/session/${id}/actions`, { actions });
        this.lastInput = Date.now();
        return {};
      }
      case 'input.releaseActions':
        await this.hub('DELETE', `/session/${this.need()}/actions`).catch(() => undefined);
        return {};
      default:
        throw new BidiError('unknown command', `unsupported method: ${String(cmd.method).slice(0, 80)}`);
    }
  }

  private async newSession(p: Record<string, unknown>): Promise<unknown> {
    if (this.session) throw new BidiError('session not created', 'this connection already has a session; one socket holds one device');
    const asked = ((p.capabilities as { alwaysMatch?: Record<string, unknown> } | undefined)?.alwaysMatch) ?? {};
    const caps = hubCapabilities(asked, this.urlCaps);
    this.platform = /ios/i.test(String(caps.platformName)) ? 'ios' : 'android';
    let v: { sessionId: string; capabilities: Record<string, unknown> };
    try {
      v = await this.hub('POST', '/session', { capabilities: { alwaysMatch: caps, firstMatch: [{}] } }) as typeof v;
    } catch (err) {
      if (!(err instanceof BidiError) || err.code !== 'session not created') throw err;
      const region = typeof caps['mfarm:region'] === 'string' ? caps['mfarm:region'] : process.env.MFARM_DEFAULT_REGION;
      const note = await coldFarmNote(region);
      throw note ? new BidiError(err.code, `${err.message} ${note}`) : err;
    }
    if (this.closed) {
      // The caller hung up while the farm was finding a device (on the farm: 77 s while two devices
      // reset, against Vibium's 60 s). Nobody will end this session, so it is ended here; before
      // this the device stayed held until the hub's idle reaper.
      await this.hub('DELETE', `/session/${v.sessionId}`).catch(() => undefined);
      throw new BidiError('session not created', 'the connection closed before a device was ready');
    }
    this.session = v.sessionId;
    try { await this.rawShot(); } catch { /* the viewport is read again on the first screenshot */ }
    return {
      sessionId: v.sessionId,
      capabilities: {
        acceptInsecureCerts: false,
        browserName: 'mfarm',
        platformName: this.platform,
        setWindowRect: false,
        'roadie:viewport': this.viewport,
        'roadie:audio': { play: false, capture: false },
        'mfarm:sessionId': v.sessionId,
      },
    };
  }

  async end(_why: string): Promise<void> {
    const id = this.session;
    if (!id) return;
    this.session = null;
    await this.hub('DELETE', `/session/${id}`).catch((err: unknown) => {
      this.app.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'bidi: releasing the session failed; the hub reaper will');
    });
  }

  private async rawShot(): Promise<string> {
    const v = await this.hub('GET', `/session/${this.need()}/screenshot`);
    if (typeof v !== 'string') throw new BidiError('unable to capture screenshot', 'the device answered without an image');
    const size = pngSize(v);
    if (size) this.viewport = size;
    return v;
  }

  /** After input, the screen once it has caught up with it, as Roadie's settled frame. */
  private async screenshot(): Promise<string> {
    const since = Date.now() - this.lastInput;
    if (since >= SETTLE_MAX_MS) return this.rawShot();
    if (since < SETTLE_MIN_MS) await sleep(SETTLE_MIN_MS - since);
    let prev = await this.rawShot();
    while (Date.now() - this.lastInput < SETTLE_MAX_MS) {
      const next = await this.rawShot();
      if (next === prev) return next;
      prev = next;
    }
    return prev;
  }

  private async tree(): Promise<unknown> {
    const xml = await this.hub('GET', `/session/${this.need()}/source`);
    if (typeof xml !== 'string') throw new BidiError('unknown error', 'the device answered without a page source');
    if (!this.viewport.width) await this.rawShot();
    const nodes = treeNodes(xml);
    const key = JSON.stringify(nodes);
    if (key !== this.lastTree) { this.lastTree = key; this.generation += 1; }
    return {
      platform: this.platform,
      provider: this.platform === 'ios' ? 'wda' : 'uiautomator',
      generation: this.generation,
      screen: { width: this.viewport.width, height: this.viewport.height, rotation: 0 },
      nodes,
    };
  }

  close(code: number, reason: string): void { this.ws.close(code, reason); }
}

// ---------------------------------------------------------------- the upgrade

function refuse(socket: Duplex, status: string, message?: string): void {
  const body = message ? JSON.stringify({ error: { message } }) : '';
  socket.write(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  socket.destroy();
}

/**
 * The upgrade handler for `BIDI_PATH`, for `attachTunnel` to call. Only an API key in the
 * `Authorization` header opens a socket: a console cookie is never read, because a web page can open
 * a WebSocket to any origin with the user's cookies attached, but it cannot set this header.
 */
export function mountBidi(app: FastifyInstance): (req: IncomingMessage, socket: Duplex, head: Buffer) => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  const open = new Map<string, Set<Connection>>();
  let pending = 0;
  let total = 0;
  bidiSockets.set({}, 0);
  for (const m of [...BIDI_METHODS, 'other']) {
    bidiCommands.inc({ method: m, outcome: 'ok' }, 0);
  }

  app.addHook('onClose', async () => {
    const all = [...open.values()].flatMap((s) => [...s]);
    for (const c of all) c.close(1001, 'the server is shutting down');
    await Promise.race([Promise.all(all.map((c) => c.ended)), sleep(5_000)]);
    wss.close();
  });

  return (req, socket, head) => {
    if (pending >= MAX_PENDING) return refuse(socket, '503 Service Unavailable');
    pending += 1;
    const authorization = req.headers.authorization ?? '';
    void (async () => {
      const principal = await authenticate(authorization || undefined);
      if (principal?.kind !== 'tenant') {
        return refuse(socket, '401 Unauthorized',
          'An MFARM API key is required in the Authorization header (Vibium: VIBIUM_CONNECT_API_KEY).');
      }
      const limit = await withSystem(async (c) =>
        Number((await c.query('SELECT max_concurrent FROM orgs WHERE id = $1', [principal.orgId])).rows[0]?.max_concurrent ?? 1));
      const mine = open.get(principal.orgId) ?? new Set<Connection>();
      if (mine.size >= limit + SOCKETS_OVER_CONCURRENCY) {
        return refuse(socket, '429 Too Many Requests',
          `This org has ${mine.size} BiDi connections open, its limit. Close one (vibium stop) first.`);
      }
      const url = new URL(req.url ?? BIDI_PATH, 'http://localhost');
      const caps = urlCapabilities(url.searchParams);
      wss.handleUpgrade(req, socket, head, (ws) => {
        const conn = new Connection(app, ws, authorization, caps);
        mine.add(conn);
        open.set(principal.orgId, mine);
        total += 1;
        bidiSockets.set({}, total);
        void conn.ended.then(() => {
          mine.delete(conn);
          if (mine.size === 0) open.delete(principal.orgId);
          total -= 1;
          bidiSockets.set({}, total);
        });
      });
    })().catch((err: unknown) => {
      app.log.error({ err }, 'bidi: upgrade failed');
      refuse(socket, '500 Internal Server Error');
    }).finally(() => { pending -= 1; });
  };
}
