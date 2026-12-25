/**
 * A session's network log as HAR 1.2 (ADR-0079), redacted BEFORE it leaves the device host.
 *
 * WHAT IS REDACTED BY DEFAULT, and why on the host: a HAR is evidence that gets shared (share links,
 * bug drafts, a Linear ticket), and the bytes most worth stealing in it are the ones an app sends on
 * every request. So credentials are replaced here and never uploaded at all:
 *  - headers: Authorization, Proxy-Authorization, Cookie, Set-Cookie, and any header whose name says
 *    token, key, secret, session, password or auth;
 *  - query parameters with those words in their names;
 *  - JSON and form bodies: the values of fields with those words in their names.
 * The value becomes `[redacted]`, so a reader still sees THAT the request carried one.
 *
 * BOUNDED. Bodies are kept as text only when they look like text and only up to `MAX_BODY_TEXT`; a
 * session keeps at most `MAX_ENTRIES`, and at most `MAX_TOTAL_TEXT` of body text in all (a later
 * body is left out and says so), so the file stays under the API's default 64 MB upload limit and
 * the worker never holds more than that for one device.
 */
import { gunzipSync, inflateSync, brotliDecompressSync } from 'node:zlib';

export const MAX_BODY_TEXT = 256 * 1024;
export const MAX_ENTRIES = 5000;
export const MAX_TOTAL_TEXT = 32 * 1024 * 1024;
export const REDACTED = '[redacted]';

const SECRET_NAME = /(auth|token|secret|password|passwd|pwd|session|cookie|api[-_]?key|access[-_]?key|signature|^sig$|^key$|otp|pin$)/i;
const ALWAYS_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie']);

export interface HarHeader { name: string; value: string }

export interface HarEntry {
  startedDateTime: string;
  time: number;
  request: {
    method: string; url: string; httpVersion: string; headers: HarHeader[];
    queryString: HarHeader[]; cookies: []; headersSize: -1; bodySize: number;
    postData?: { mimeType: string; text: string };
  };
  response: {
    status: number; statusText: string; httpVersion: string; headers: HarHeader[]; cookies: [];
    content: { size: number; mimeType: string; text?: string; comment?: string };
    redirectURL: string; headersSize: -1; bodySize: number;
  };
  cache: Record<string, never>;
  timings: { send: number; wait: number; receive: number };
  /** Why there is no response: an upstream that refused, or an app that refused our certificate. */
  _error?: string;
}

/** The raw facts the proxy collects about one exchange; `toEntry` turns them into a HAR entry. */
export interface Exchange {
  started: number;
  method: string;
  url: string;
  requestHeaders: Record<string, string | string[] | undefined>;
  requestBody?: Buffer;
  requestBodySize: number;
  status?: number;
  statusText?: string;
  responseHeaders?: Record<string, string | string[] | undefined>;
  responseBody?: Buffer;
  responseBodySize?: number;
  /** The response body was longer than was kept. */
  responseTruncated?: boolean;
  firstByteAt?: number;
  ended?: number;
  error?: string;
}

export function redactHeaderValue(name: string, value: string): string {
  const n = name.toLowerCase();
  return ALWAYS_HEADERS.has(n) || SECRET_NAME.test(n) ? REDACTED : value;
}

function headerList(h: Exchange['requestHeaders'] | undefined, redact: boolean): HarHeader[] {
  const out: HarHeader[] = [];
  for (const [name, v] of Object.entries(h ?? {})) {
    if (v === undefined) continue;
    for (const value of Array.isArray(v) ? v : [v]) {
      out.push({ name, value: redact ? redactHeaderValue(name, String(value)) : String(value) });
    }
  }
  return out;
}

/** The URL with secret-looking query values replaced, and its query as HAR pairs. */
export function redactUrl(raw: string, redact: boolean): { url: string; query: HarHeader[] } {
  let u: URL;
  try { u = new URL(raw); } catch { return { url: raw, query: [] }; }
  const query: HarHeader[] = [];
  for (const [name, value] of u.searchParams) {
    query.push({ name, value: redact && SECRET_NAME.test(name) ? REDACTED : value });
  }
  if (redact && query.some((q) => q.value === REDACTED)) {
    const p = new URLSearchParams();
    for (const q of query) p.append(q.name, q.value);
    u.search = p.toString();
  }
  return { url: u.toString(), query };
}

function redactJson(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redactJson);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) out[k] = SECRET_NAME.test(k) && (typeof val !== 'object' || val === null) ? REDACTED : redactJson(val);
    return out;
  }
  return v;
}

/** A body's text with secret-named fields replaced, for JSON and form bodies. Other text is kept. */
export function redactBody(text: string, mimeType: string): string {
  if (/json/i.test(mimeType)) {
    try { return JSON.stringify(redactJson(JSON.parse(text))); } catch { return text; }
  }
  if (/x-www-form-urlencoded/i.test(mimeType)) {
    const p = new URLSearchParams(text);
    const out = new URLSearchParams();
    for (const [k, v] of p) out.append(k, SECRET_NAME.test(k) ? REDACTED : v);
    return out.toString();
  }
  return text;
}

const TEXTUAL = /^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded|graphql|[a-z.+-]*\+json|[a-z.+-]*\+xml))/i;

function header(h: Exchange['requestHeaders'] | undefined, name: string): string {
  const v = h?.[name] ?? h?.[name.toLowerCase()];
  return Array.isArray(v) ? v.join(', ') : v ?? '';
}

/** Decoded text of a captured body, or why it is not shown. */
function bodyText(buf: Buffer | undefined, mimeType: string, encoding: string, truncated: boolean): { text?: string; comment?: string } {
  if (!buf || !buf.length) return {};
  if (!TEXTUAL.test(mimeType)) return { comment: 'binary body not kept' };
  if (truncated) return { comment: `body longer than ${MAX_BODY_TEXT} bytes; not kept` };
  let plain = buf;
  try {
    const enc = encoding.toLowerCase();
    if (enc.includes('gzip')) plain = gunzipSync(buf);
    else if (enc.includes('br')) plain = brotliDecompressSync(buf);
    else if (enc.includes('deflate')) plain = inflateSync(buf);
  } catch {
    return { comment: `could not decode ${encoding}` };
  }
  if (plain.length > MAX_BODY_TEXT) return { comment: `body longer than ${MAX_BODY_TEXT} bytes; not kept` };
  return { text: plain.toString('utf8') };
}

/**
 * The secret VALUES this exchange's request carried, so they can be scrubbed wherever else they
 * appear. A server that echoes its request (httpbin does, and so do many error pages) would otherwise
 * put the bearer token and the password straight back into the response text: measured on the lab.
 */
export function secretsOf(x: Exchange): string[] {
  const out = new Set<string>();
  const add = (v: string) => {
    for (const part of [v, v.replace(/^(bearer|basic|token)\s+/i, '')]) if (part.length >= 4) out.add(part);
  };
  for (const [name, v] of Object.entries(x.requestHeaders ?? {})) {
    if (v === undefined || redactHeaderValue(name, 'x') !== REDACTED) continue;
    for (const value of Array.isArray(v) ? v : [v]) add(String(value));
  }
  try {
    for (const [name, value] of new URL(x.url).searchParams) if (SECRET_NAME.test(name)) add(value);
  } catch { /* not a URL */ }
  const body = x.requestBody?.toString('utf8') ?? '';
  const mime = header(x.requestHeaders, 'content-type');
  if (body && /json/i.test(mime)) {
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') for (const [k, val] of Object.entries(v)) {
        if (SECRET_NAME.test(k) && (typeof val === 'string' || typeof val === 'number')) add(String(val)); else walk(val);
      }
    };
    try { walk(JSON.parse(body)); } catch { /* not JSON after all */ }
  } else if (body && /x-www-form-urlencoded/i.test(mime)) {
    for (const [k, v] of new URLSearchParams(body)) if (SECRET_NAME.test(k)) add(v);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

function scrub(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) {
    out = out.split(s).join(REDACTED);
    const enc = encodeURIComponent(s);
    if (enc !== s) out = out.split(enc).join(REDACTED);
  }
  return out;
}

export function toEntry(x: Exchange, redact = true): HarEntry {
  const secrets = redact ? secretsOf(x) : [];
  const { url, query } = redactUrl(x.url, redact);
  const reqMime = header(x.requestHeaders, 'content-type');
  const resMime = header(x.responseHeaders, 'content-type') || 'x-unknown';
  const reqText = bodyText(x.requestBody, reqMime, header(x.requestHeaders, 'content-encoding'), false).text;
  const res = bodyText(x.responseBody, resMime, header(x.responseHeaders, 'content-encoding'), Boolean(x.responseTruncated));
  const end = x.ended ?? Date.now();
  const firstByte = x.firstByteAt ?? end;
  return {
    startedDateTime: new Date(x.started).toISOString(),
    time: Math.max(0, end - x.started),
    request: {
      method: x.method, url, httpVersion: 'HTTP/1.1', headers: headerList(x.requestHeaders, redact),
      queryString: query, cookies: [], headersSize: -1, bodySize: x.requestBodySize,
      ...(reqText !== undefined ? { postData: { mimeType: reqMime, text: redact ? redactBody(reqText, reqMime) : reqText } } : {}),
    },
    response: {
      status: x.status ?? 0, statusText: x.statusText ?? '', httpVersion: 'HTTP/1.1',
      headers: headerList(x.responseHeaders, redact).map((h) => ({ ...h, value: scrub(h.value, secrets) })), cookies: [],
      content: {
        size: x.responseBodySize ?? 0, mimeType: resMime,
        ...(res.text !== undefined ? { text: redact ? scrub(redactBody(res.text, resMime), secrets) : res.text } : {}),
        ...(res.comment ? { comment: res.comment } : {}),
      },
      redirectURL: scrub(header(x.responseHeaders, 'location'), secrets), headersSize: -1, bodySize: x.responseBodySize ?? 0,
    },
    cache: {},
    timings: { send: 0, wait: Math.max(0, firstByte - x.started), receive: Math.max(0, end - firstByte) },
    ...(x.error ? { _error: x.error } : {}),
  };
}

/** One session's log. */
export class HarRecorder {
  private readonly entries: HarEntry[] = [];
  private dropped = 0;
  private textBytes = 0;

  private readonly redact: boolean;

  constructor(redact = true) { this.redact = redact; }

  add(x: Exchange): void {
    if (this.entries.length >= MAX_ENTRIES) { this.dropped++; return; }
    const e = toEntry(x, this.redact);
    // The byte budget: request and response text count; once it is spent, a body is left out.
    const req = e.request.postData?.text.length ?? 0;
    const res = e.response.content.text?.length ?? 0;
    if (this.textBytes + req + res > MAX_TOTAL_TEXT) {
      if (e.request.postData) e.request.postData.text = '';
      if (e.response.content.text !== undefined) {
        delete e.response.content.text;
        e.response.content.comment = `body not kept: the log reached ${MAX_TOTAL_TEXT} bytes of body text`;
      }
    } else {
      this.textBytes += req + res;
    }
    this.entries.push(e);
  }

  get size(): number { return this.entries.length; }

  toHar(): object {
    return {
      log: {
        version: '1.2',
        creator: { name: 'MFARM network capture', version: '1' },
        pages: [],
        entries: [...this.entries].sort((a, b) => a.startedDateTime.localeCompare(b.startedDateTime)),
        comment: [
          this.redact ? 'Credentials (auth headers, cookies, secret-named query and body fields) are redacted.' : 'NOT redacted.',
          this.dropped ? `${this.dropped} later requests were not kept (limit ${MAX_ENTRIES}).` : '',
        ].filter(Boolean).join(' '),
      },
    };
  }
}
