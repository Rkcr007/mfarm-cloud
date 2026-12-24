/**
 * SPIKE (2026-12-25): an MFARM device as a Vibium "device" — the WebDriver BiDi subset Roadie serves
 * (github.com/VibiumDev/roadie, API.md "WebDriver BiDi") plus Vibium's proposed `roadie:tree.get`,
 * answered from an ordinary MFARM hub session. Vibium decides a target is a device when it answers
 * `roadie:screen.getViewport`; from then on it drives it with screenshots, W3C input actions and, if
 * the target has one, the native UI tree.
 *
 *   VIBIUM_CONNECT_URL=ws://127.0.0.1:9515/session VIBIUM_CONNECT_API_KEY=<mfarm key> vibium start
 *
 * The bearer key Vibium sends IS the MFARM API key: the bridge forwards it to `/wd/hub` and keeps no
 * secret of its own, so the same mapping works unchanged as a hosted `wss://…/session`.
 *
 * Not product code: no tests, no metering of its own (the hub session meters itself), Android first.
 */
import { createServer, type IncomingMessage } from 'node:http';
import { appendFileSync } from 'node:fs';
import { WebSocketServer, type WebSocket } from 'ws';
import { HubClient, HubError } from '../../apps/cli/src/hub.ts';
import { parseUiTree, type UiElement } from '../../apps/cli/src/wire.ts';

const PORT = Number(process.env.BIDI_PORT ?? 9515);
const API_URL = process.env.MFARM_API_URL ?? 'https://farm.mfarm.app';
const LOG = process.env.BIDI_LOG ?? '';
const EXTRA_CAPS = JSON.parse(process.env.BIDI_CAPS ?? '{}') as Record<string, unknown>;
const IDLE_MS = 5 * 60_000;
/** Roadie: a screenshot right after input waits at least 300 ms, then until the picture holds, at most 2 s. */
const SETTLE_MIN_MS = 300;
const SETTLE_MAX_MS = 2_000;

interface Cmd { id: number; method: string; params?: Record<string, unknown> }
type Reply = { type: 'success'; id: number; result: unknown } | { type: 'error'; id: number; error: string; message: string };

class BidiError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

function log(line: Record<string, unknown>): void {
  const s = JSON.stringify({ t: new Date().toISOString(), ...line });
  process.stderr.write(`[bidi] ${s}\n`);
  if (LOG) appendFileSync(LOG, s + '\n');
}

/** Width and height from a PNG's IHDR, which every W3C screenshot is. */
function pngSize(b64: string): { width: number; height: number } | null {
  const b = Buffer.from(b64.slice(0, 64), 'base64');
  if (b.length < 24 || b.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

/** The roles Vibium's description parser names (`describe.go` roleWords), from an Android/iOS class. */
function roleOf(e: UiElement): string {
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

class Connection {
  private session: string | null = null;
  private closed = false;
  private platform: 'android' | 'ios' = 'android';
  private viewport = { width: 0, height: 0 };
  private lastInput = 0;
  private generation = 0;
  private lastTreeKey = '';
  private queue: Promise<void> = Promise.resolve();
  private idle: NodeJS.Timeout;
  private readonly hub: HubClient;
  private readonly ws: WebSocket;
  private readonly urlCaps: Record<string, unknown>;
  private readonly key: string;

  constructor(ws: WebSocket, apiKey: string, urlCaps: Record<string, unknown>) {
    this.ws = ws;
    this.key = apiKey;
    this.urlCaps = urlCaps;
    this.hub = new HubClient({ apiBaseUrl: API_URL, apiKey });
    this.idle = setTimeout(() => this.ws.close(1001, 'idle for 5m0s'), IDLE_MS);
    ws.on('message', (data) => {
      this.idle.refresh();
      // One command at a time, in order, as Roadie answers them.
      this.queue = this.queue.then(() => this.handle(String(data)));
    });
    ws.on('close', () => { this.closed = true; clearTimeout(this.idle); void this.end('socket closed'); });
  }

  private send(r: Reply): void { this.ws.send(JSON.stringify(r)); }

  private async handle(raw: string): Promise<void> {
    let cmd: Cmd;
    try { cmd = JSON.parse(raw) as Cmd; } catch {
      this.send({ type: 'error', id: 0, error: 'invalid argument', message: 'invalid JSON' });
      return;
    }
    const started = Date.now();
    try {
      const result = await this.dispatch(cmd);
      this.send({ type: 'success', id: cmd.id, result });
      log({ method: cmd.method, ms: Date.now() - started, ok: true, params: summarize(cmd.params, this.key) });
    } catch (err) {
      const code = err instanceof BidiError ? err.code : err instanceof HubError ? err.code : 'unknown error';
      const message = err instanceof Error ? err.message : String(err);
      this.send({ type: 'error', id: cmd.id, error: code, message });
      log({ method: cmd.method, ms: Date.now() - started, ok: false, error: code, message: message.split(this.key).join('<key>').slice(0, 300), params: summarize(cmd.params, this.key) });
    }
  }

  private need(): string {
    if (!this.session) throw new BidiError('invalid session id', 'no session: send session.new first');
    return this.session;
  }

  private async dispatch(cmd: Cmd): Promise<unknown> {
    const p = cmd.params ?? {};
    switch (cmd.method) {
      case 'session.status':
        return { ready: true, message: 'ready' };
      case 'session.new':
        return this.newSession(p);
      case 'session.end':
        await this.end('session.end');
        return {};
      case 'browsingContext.getTree':
        return { contexts: [{ context: 'screen', url: '', children: [] }] };
      case 'browsingContext.captureScreenshot': {
        const data = await this.screenshot();
        return { data, 'roadie:viewport': this.viewport };
      }
      case 'roadie:screen.getViewport':
        if (!this.viewport.width) await this.screenshot();
        return this.viewport;
      case 'roadie:tree.get':
        return this.tree();
      case 'input.performActions':
        await this.perform(p.actions as Source[] | undefined);
        return {};
      case 'input.releaseActions':
        await this.hub.command(this.need(), 'DELETE', 'actions').catch(() => undefined);
        return {};
      default:
        throw new BidiError('unknown command', `unsupported method: ${cmd.method}`);
    }
  }

  private async newSession(p: Record<string, unknown>): Promise<unknown> {
    if (this.session) throw new BidiError('session not created', 'a session is already active');
    const asked = ((p.capabilities as { alwaysMatch?: Record<string, unknown> } | undefined)?.alwaysMatch) ?? {};
    // Only what MFARM understands goes upstream; Vibium's browser capabilities would be refused.
    const passed = Object.fromEntries(Object.entries({ ...asked, ...this.urlCaps })
      .filter(([k]) => k === 'platformName' || k.startsWith('mfarm:') || k.startsWith('appium:')));
    const platformName = String(passed.platformName ?? EXTRA_CAPS.platformName ?? 'Android');
    this.platform = /ios/i.test(platformName) ? 'ios' : 'android';
    const caps = {
      platformName,
      'appium:automationName': this.platform === 'ios' ? 'XCUITest' : 'UiAutomator2',
      // Under Vibium's own 60 s wait for session.new: past it Vibium hangs up, so a longer queue only
      // turns a clear "no device free" into a bare timeout (seen on the farm: 77 s while devices reset).
      'mfarm:queueTimeoutSeconds': 50,
      'mfarm:name': 'vibium (bidi spike)',
      ...EXTRA_CAPS,
      ...passed,
    };
    const s = await this.hub.newSession(caps);
    if (this.closed) {
      // The caller hung up while the farm was still finding a device. Nobody will ever end this
      // session, so release it now: on the farm this orphan held a device until the hub's idle reaper.
      await this.hub.deleteSession(s.sessionId).catch(() => undefined);
      log({ event: 'released', why: 'caller left before session.new finished' });
      throw new BidiError('session not created', 'the connection closed before a device was ready');
    }
    this.session = s.sessionId;
    await this.screenshot();
    return {
      sessionId: s.sessionId,
      capabilities: {
        acceptInsecureCerts: false,
        browserName: 'mfarm',
        platformName: this.platform,
        setWindowRect: false,
        'roadie:viewport': this.viewport,
        'roadie:audio': { play: false, capture: false },
        'mfarm:device': s.capabilities['mfarm:deviceId'] ?? s.capabilities['appium:deviceName'] ?? null,
      },
    };
  }

  private async end(why: string): Promise<void> {
    const id = this.session;
    if (!id) return;
    this.session = null;
    try { await this.hub.deleteSession(id); log({ event: 'released', why }); }
    catch (err) { log({ event: 'release failed', why, message: err instanceof Error ? err.message : String(err) }); }
  }

  private async rawShot(): Promise<string> {
    const v = await this.hub.command(this.need(), 'GET', 'screenshot');
    if (typeof v !== 'string') throw new BidiError('unable to capture screenshot', 'the hub answered without an image');
    const size = pngSize(v);
    if (size) this.viewport = size;
    return v;
  }

  /** After input, the screen once it has caught up with it, as Roadie's SettledFrame does. */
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
    const xml = await this.hub.command(this.need(), 'GET', 'source');
    if (typeof xml !== 'string') throw new BidiError('unknown error', 'the hub answered without a page source');
    if (!this.viewport.width) await this.rawShot();
    const elements = parseUiTree(xml, 400);
    const nodes = elements.map((e) => {
      const name = (e.label ?? e.text ?? '').trim();
      return {
        id: `n${e.index}`,
        role: roleOf(e),
        name,
        text: e.text ?? '',
        bounds: { x: e.x, y: e.y, width: e.width, height: e.height },
        clickable: e.clickable,
        hints: { class: e.kind, ...(e.id ? { id: e.id } : {}), ...(e.focused ? { focused: true } : {}) },
      };
    });
    const key = JSON.stringify(nodes);
    if (key !== this.lastTreeKey) {
      this.lastTreeKey = key; this.generation += 1;
      // BIDI_LOG_TREE=1 prints each new tree once, so a miss in `vibium find` can be read against it.
      if (process.env.BIDI_LOG_TREE) {
        console.log(`[tree g${this.generation}] ` + nodes.map((n) =>
          `${n.role}${n.clickable ? '*' : ''} "${n.name}" ${n.hints.class}${n.hints.id ? '#' + n.hints.id : ''} @${n.bounds.x},${n.bounds.y} ${n.bounds.width}x${n.bounds.height}`).join('\n  '));
      }
    }
    return {
      platform: this.platform,
      provider: this.platform === 'ios' ? 'wda' : 'uiautomator',
      generation: this.generation,
      screen: { width: this.viewport.width, height: this.viewport.height, rotation: 0 },
      nodes,
    };
  }

  private async perform(sources: Source[] | undefined): Promise<void> {
    const id = this.need();
    if (!Array.isArray(sources)) throw new BidiError('invalid argument', 'actions must be a list');
    const out: Source[] = [];
    for (const s of sources) {
      if (s.type === 'wheel') {
        // UiAutomator2 has no wheel: a scroll becomes the finger swipe that moves the content as far.
        for (const a of s.actions) {
          if (a.type !== 'scroll') continue;
          const x = Math.round(Number(a.x ?? this.viewport.width / 2));
          const y0 = Math.round(Number(a.y ?? this.viewport.height / 2));
          const h = this.viewport.height || 2000;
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
      // A phone has a finger, not a mouse: Vibium's click is a mouse pointer, which an Android app can
      // read as a hover-capable tool. Roadie makes it a touch on a phone too.
      const touch = s.type === 'pointer' ? { parameters: { ...s.parameters, pointerType: 'touch' } } : {};
      out.push({
        ...s,
        ...touch,
        actions: s.actions.map((a) => (a.type === 'pointerMove'
          ? { ...a, x: Math.round(Number(a.x ?? 0)), y: Math.round(Number(a.y ?? 0)), duration: a.duration ?? 0 }
          : a)),
      });
    }
    if (out.length === 0) return;
    await this.hub.command(id, 'POST', 'actions', { actions: out });
    this.lastInput = Date.now();
  }
}

interface Action { type: string; x?: number; y?: number; duration?: number; deltaY?: number; [k: string]: unknown }
interface Source { type: string; id: string; parameters?: Record<string, unknown>; actions: Action[] }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A log line for a command. Vibium hands the connect key back to the target inside a
 * `script.callFunction` (its recording redaction list), so the key is cut out of every logged params.
 */
function summarize(p: unknown, key: string): unknown {
  const s = JSON.stringify(p ?? {}).split(key).join('<key>');
  return s.length > 400 ? s.slice(0, 400) + '…' : JSON.parse(s);
}

function bearer(req: IncomingMessage): string | null {
  const h = req.headers.authorization ?? '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1]!.trim() : (process.env.MFARM_API_KEY ?? null);
}

const server = createServer((_req, res) => { res.writeHead(404).end(); });
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const key = bearer(req);
  if (url.pathname !== '/session' || !key) {
    socket.end(`HTTP/1.1 ${key ? '404 Not Found' : '401 Unauthorized'}\r\n\r\n`);
    return;
  }
  // `?mfarm:appId=…&platformName=iOS` on the connect URL picks the device like capabilities do.
  const urlCaps = Object.fromEntries(url.searchParams.entries());
  wss.handleUpgrade(req, socket, head, (ws) => {
    log({ event: 'connected', caps: urlCaps });
    new Connection(ws, key, urlCaps);
  });
});
server.listen(PORT, '127.0.0.1', () => log({ event: 'listening', url: `ws://127.0.0.1:${PORT}/session`, hub: API_URL }));
