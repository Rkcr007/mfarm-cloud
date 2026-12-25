/**
 * The per-device capture proxy (ADR-0079): the guest's `http_proxy` points here, plain HTTP is
 * forwarded and recorded, and `CONNECT` is answered by terminating TLS with a leaf from the MFARM
 * CA, reading the HTTP/1.1 inside, and re-sending each request to the real host over a NEW TLS
 * connection that verifies the real host's certificate as normal.
 *
 * AN APP THAT PINS ITS CERTIFICATES REFUSES OUR LEAF. That is the pinning working, and the request
 * never happens: the app sees a failed connection. It is recorded as an entry with `_error` naming
 * the host, so the log says what was refused rather than silently missing it. Capture is opt-in per
 * session for exactly this reason: it changes what a pinned app can do.
 *
 * HTTP/1.1 ONLY towards the app (ALPN offers nothing else), so an HTTP/2 client falls back. WebSocket
 * upgrades through the proxy are refused and recorded; they are not captured.
 */
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createSecureContext, TLSSocket, type SecureContext } from 'node:tls';
import type { Duplex } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { HarRecorder, MAX_BODY_TEXT, type Exchange } from './har.ts';
import type { MitmCa } from './mitm-ca.ts';

/** Hop-by-hop headers, never forwarded. */
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

function forwardHeaders(h: IncomingMessage['headers']): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined && !HOP.has(k)) out[k] = v;
  return out;
}

export function parseAuthority(raw: string | undefined): { host: string; port: number } | null {
  if (!raw) return null;
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(raw) ?? /^([^:]+):(\d+)$/.exec(raw);
  if (!m) return null;
  const port = Number(m[2]);
  return port > 0 && port < 65536 ? { host: m[1]!, port } : null;
}

export interface CaptureProxyOptions {
  host: string;
  port?: number;
  ca: MitmCa;
  recorder: HarRecorder;
  /** Tests only: trust this CA for upstream TLS instead of the system's. */
  upstreamCa?: string;
}

export class CaptureProxy {
  private server?: Server;
  private readonly inner: Server;
  private readonly contexts = new Map<string, Promise<SecureContext>>();
  private readonly sockets = new Set<Duplex>();

  private readonly opts: CaptureProxyOptions;

  constructor(opts: CaptureProxyOptions) {
    this.opts = opts;
    // The decrypted side: every TLS socket the CONNECT handler finishes is handed to this server,
    // which parses HTTP/1.1 (keep-alive included) exactly as it would off a plain socket.
    this.inner = createServer((req, res) => {
      const sock = req.socket as TLSSocket & { mfarmTarget?: { host: string; port: number }; mfarmRequests?: number };
      sock.mfarmRequests = (sock.mfarmRequests ?? 0) + 1;
      const t = sock.mfarmTarget!;
      const port = t.port === 443 ? '' : `:${t.port}`;
      this.forward(req, res, `https://${t.host}${port}${req.url}`, true, t);
    });
    this.inner.on('upgrade', (req, socket) => this.refuseUpgrade(req, socket as Duplex));
  }

  async start(): Promise<{ host: string; port: number }> {
    const server = createServer((req, res) => this.forwardPlain(req, res));
    server.on('connect', (req, socket, head) => void this.onConnect(req, socket as Duplex, head));
    server.on('upgrade', (req, socket) => this.refuseUpgrade(req, socket as Duplex));
    server.on('connection', (s) => { this.sockets.add(s); s.on('close', () => this.sockets.delete(s)); });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.opts.port ?? 0, this.opts.host, () => resolve());
    });
    this.server = server;
    const a = server.address() as AddressInfo;
    return { host: this.opts.host, port: a.port };
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server = undefined;
  }

  private refuseUpgrade(req: IncomingMessage, socket: Duplex): void {
    this.opts.recorder.add({
      started: Date.now(), method: req.method ?? 'GET', url: req.url ?? '', requestHeaders: req.headers,
      requestBodySize: 0, ended: Date.now(), error: 'WebSocket upgrades are not captured; the proxy refused it',
    });
    socket.end('HTTP/1.1 501 Not Implemented\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
  }

  private forwardPlain(req: IncomingMessage, res: ServerResponse): void {
    const url = req.url ?? '';
    if (!/^http:\/\//i.test(url)) {
      res.writeHead(400, { 'content-type': 'text/plain' }).end('This is a forward proxy: send an absolute http:// URL, or CONNECT.\n');
      return;
    }
    const u = new URL(url);
    this.forward(req, res, url, false, { host: u.hostname, port: Number(u.port || 80) });
  }

  private secureContextFor(host: string): Promise<SecureContext> {
    let p = this.contexts.get(host);
    if (!p) {
      p = this.opts.ca.leaf(host).then(({ key, cert }) => createSecureContext({ key, cert }));
      this.contexts.set(host, p);
      p.catch(() => this.contexts.delete(host));
    }
    return p;
  }

  private async onConnect(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const target = parseAuthority(req.url);
    socket.on('error', () => { /* the app hung up */ });
    if (!target) {
      socket.end('HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    const started = Date.now();
    let ctx: SecureContext;
    try {
      ctx = await this.secureContextFor(target.host);
    } catch (e) {
      this.opts.recorder.add({ started, method: 'CONNECT', url: `https://${target.host}:${target.port}/`, requestHeaders: {},
        requestBodySize: 0, ended: Date.now(), error: `no certificate could be made for ${target.host}: ${(e as Error).message}` });
      socket.end('HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) socket.unshift(head);
    const tls = new TLSSocket(socket, {
      isServer: true,
      secureContext: ctx,
      ALPNProtocols: ['http/1.1'],
      SNICallback: (name, cb) => {
        this.secureContextFor(name || target.host).then((c) => cb(null, c), (e: Error) => cb(e, undefined));
      },
    }) as TLSSocket & { mfarmTarget?: { host: string; port: number }; mfarmRequests?: number };
    tls.mfarmTarget = target;
    let secured = false;
    tls.once('secure', () => {
      secured = true;
      this.inner.emit('connection', tls);
    });
    let refused = false;
    const refuse = (why: string) => {
      if (refused) return;
      refused = true;
      // THE PINNING CASE: the app read our leaf and hung up, so no request ever came. Recorded,
      // so the log says which host was refused instead of silently missing it.
      this.opts.recorder.add({
        started, method: 'CONNECT', url: `https://${target.host}${target.port === 443 ? '' : `:${target.port}`}/`,
        requestHeaders: {}, requestBodySize: 0, ended: Date.now(),
        error: `the app refused the MFARM capture certificate for ${target.host} (certificate pinning, or the app does not trust system CAs)${why ? `: ${why}` : ''}`,
      });
    };
    tls.on('error', (e: Error) => {
      // A TLS 1.3 refusal can arrive as an alert after our side saw 'secure'; a socket that errored
      // before carrying a single request is that refusal, whichever side of 'secure' it is.
      if (!(secured && tls.mfarmRequests)) refuse(e.message);
      socket.destroy();
    });
    // More often there is no error at all: the client sends its alert and closes before the
    // handshake finishes on our side. The http server's sockets are half-open by default, so that
    // arrives as an 'end' that would otherwise hold the socket until the proxy stops.
    const hungUp = () => {
      if (secured) return;
      refuse('');
      tls.destroy();
    };
    tls.on('end', hungUp);
    tls.on('close', hungUp);
  }

  private forward(req: IncomingMessage, res: ServerResponse, url: string, tls: boolean, target: { host: string; port: number }): void {
    const x: Exchange = { started: Date.now(), method: req.method ?? 'GET', url, requestHeaders: req.headers, requestBodySize: 0 };
    const reqChunks: Buffer[] = [];
    let reqKept = 0;
    const u = new URL(url);
    const options = {
      host: target.host, port: target.port, method: req.method, path: `${u.pathname}${u.search}`,
      headers: forwardHeaders(req.headers),
      ...(tls ? { servername: target.host, ...(this.opts.upstreamCa ? { ca: this.opts.upstreamCa } : {}) } : {}),
    };
    const up = (tls ? httpsRequest : httpRequest)(options, (upRes) => {
      x.firstByteAt = Date.now();
      x.status = upRes.statusCode;
      x.statusText = upRes.statusMessage;
      x.responseHeaders = upRes.headers;
      const fwd = forwardHeaders(upRes.headers);
      if (upRes.statusMessage) res.writeHead(upRes.statusCode ?? 502, upRes.statusMessage, fwd);
      else res.writeHead(upRes.statusCode ?? 502, fwd);
      const chunks: Buffer[] = [];
      let size = 0;
      upRes.on('data', (c: Buffer) => {
        size += c.length;
        if (size <= MAX_BODY_TEXT * 4) chunks.push(c); else x.responseTruncated = true;
      });
      upRes.on('end', () => {
        x.responseBody = Buffer.concat(chunks);
        x.responseBodySize = size;
        x.ended = Date.now();
        this.opts.recorder.add(x);
      });
      upRes.pipe(res);
    });
    up.on('error', (e) => {
      x.ended = Date.now();
      x.error = `the proxy could not reach ${target.host}:${target.port}: ${e.message}`;
      this.opts.recorder.add(x);
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end(`MFARM capture proxy: ${x.error}\n`);
    });
    req.on('data', (c: Buffer) => {
      x.requestBodySize += c.length;
      if (reqKept < MAX_BODY_TEXT) { reqChunks.push(c); reqKept += c.length; }
    });
    req.on('end', () => { x.requestBody = Buffer.concat(reqChunks); });
    req.pipe(up);
  }
}
