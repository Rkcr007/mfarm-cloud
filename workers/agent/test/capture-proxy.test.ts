/**
 * ADR-0079: the capture proxy, end to end on loopback, with a real TLS staging server behind it and
 * a real client in front. What these hold:
 *  - the client sees the real response through a leaf the MFARM CA issued;
 *  - the HAR has the exchange, with credentials redacted before anything could upload it;
 *  - a client that does not trust the MFARM CA (a pinned app) is recorded as refused, not lost.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer as createHttpsServer, type Server } from 'node:https';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { connect as netConnect, type AddressInfo } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { CaptureProxy } from '../src/capture-proxy.ts';
import { HarRecorder, redactUrl, redactBody, REDACTED, MAX_TOTAL_TEXT, MAX_BODY_TEXT } from '../src/har.ts';
import { MitmCa } from '../src/mitm-ca.ts';

let dir: string;
let upstream: Server;
let plain: HttpServer;
let upstreamCert: string;
let ca: MitmCa;
let caPem: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mfarm-capture-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'up.key'),
    '-out', join(dir, 'up.pem'), '-days', '2', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
  upstreamCert = await readFile(join(dir, 'up.pem'), 'utf8');
  const answer = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      // Echoes its request, as httpbin and many error pages do: the scrub must catch that too.
      const out = JSON.stringify({ url: req.url, auth: req.headers.authorization ?? null, data: body, gotBytes: Buffer.byteLength(body), sessionToken: 'tok-from-server', ok: true });
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'sid=abc', 'content-length': Buffer.byteLength(out) });
      res.end(out);
    });
  };
  upstream = createHttpsServer({ key: await readFile(join(dir, 'up.key')), cert: upstreamCert }, answer);
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  plain = createHttpServer(answer);
  await new Promise<void>((r) => plain.listen(0, '127.0.0.1', () => r()));
  ca = new MitmCa(join(dir, 'ca'));
  caPem = (await ca.ensure()).certPem;
});

after(async () => {
  upstream.close();
  plain.close();
  await rm(dir, { recursive: true, force: true });
});

/** CONNECT through the proxy, then speak TLS to "localhost" trusting `trust`; resolves the raw response. */
function viaConnect(proxyPort: number, upstreamPort: number, trust: string, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = netConnect(proxyPort, '127.0.0.1', () => s.write(`CONNECT localhost:${upstreamPort} HTTP/1.1\r\nhost: localhost:${upstreamPort}\r\n\r\n`));
    s.once('data', (d) => {
      if (!/^HTTP\/1\.1 200/.test(d.toString())) return reject(new Error(d.toString()));
      const t = tlsConnect({ socket: s, servername: 'localhost', ca: trust }, () => t.write(request));
      let out = '';
      t.on('data', (c) => (out += c));
      t.on('end', () => resolve(out));
      // As an app does: a refused handshake closes the connection.
      t.on('error', (e) => { s.destroy(); reject(e); });
    });
    s.on('error', reject);
  });
}

async function proxy() {
  const recorder = new HarRecorder();
  const p = new CaptureProxy({ host: '127.0.0.1', ca, recorder, upstreamCa: upstreamCert });
  const addr = await p.start();
  return { p, recorder, port: addr.port };
}

test('the MFARM CA has the name Android stores it under', async () => {
  const files = await ca.ensure();
  assert.match(files.androidName, /^[0-9a-f]{8}\.0$/);
  assert.match(files.certPem, /BEGIN CERTIFICATE/);
});

test('https through CONNECT: the app gets the real answer, and the HAR has it with secrets redacted', async () => {
  const { p, recorder, port } = await proxy();
  try {
    const body = JSON.stringify({ user: 'ana@example.test', password: 'hunter2', items: [1, 2] });
    const raw = await viaConnect(port, (upstream.address() as AddressInfo).port, caPem,
      `POST /login?lang=en&access_token=abc123 HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer secret-1\r\n`
      + `x-api-key: k-2\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
    assert.match(raw, /^HTTP\/1\.1 200/);
    assert.match(raw, /"ok":true/, 'the app saw the real server\'s answer');
    await new Promise((r) => setTimeout(r, 50));

    const har = recorder.toHar() as { log: { entries: Array<Record<string, any>>; comment: string } };
    assert.equal(har.log.entries.length, 1);
    const e = har.log.entries[0]!;
    assert.equal(e.request.method, 'POST');
    assert.match(e.request.url, /^https:\/\/localhost:\d+\/login\?lang=en&access_token=%5Bredacted%5D$/);
    assert.equal(e.request.headers.find((h: any) => h.name === 'authorization').value, REDACTED);
    assert.equal(e.request.headers.find((h: any) => h.name === 'x-api-key').value, REDACTED);
    assert.deepEqual(JSON.parse(e.request.postData.text), { user: 'ana@example.test', password: REDACTED, items: [1, 2] });
    assert.equal(e.response.status, 200);
    assert.equal(e.response.headers.find((h: any) => h.name === 'set-cookie').value, REDACTED);
    assert.equal(JSON.parse(e.response.content.text).sessionToken, REDACTED);
    assert.equal(JSON.parse(e.response.content.text).ok, true);
    const text = JSON.stringify(har);
    for (const secret of ['hunter2', 'secret-1', 'k-2', 'abc123', 'tok-from-server', 'sid=abc']) {
      assert.ok(!text.includes(secret), `${secret} reached the HAR`);
    }
  } finally {
    await p.stop();
  }
});

test('an app that does not trust the MFARM CA is recorded as refused, naming the host', async () => {
  const { p, recorder, port } = await proxy();
  try {
    await assert.rejects(viaConnect(port, (upstream.address() as AddressInfo).port, upstreamCert, 'GET / HTTP/1.1\r\nhost: localhost\r\n\r\n'));
    for (let i = 0; i < 50 && recorder.size === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const entries = (recorder.toHar() as { log: { entries: Array<{ _error?: string }> } }).log.entries;
    assert.equal(entries.length, 1);
    assert.match(entries[0]!._error!, /refused the MFARM capture certificate for localhost \(certificate pinning/);
  } finally {
    await p.stop();
  }
});

test('plain http is forwarded and recorded; a non-proxy request is refused', async () => {
  const { p, recorder, port } = await proxy();
  try {
    const plainPort = (plain.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/`, { method: 'GET' }).catch((e) => e);
    assert.equal((res as Response).status, 400);
    const raw = await new Promise<string>((resolve) => {
      const s = netConnect(port, '127.0.0.1', () => s.write(`GET http://127.0.0.1:${plainPort}/a?b=1 HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: close\r\n\r\n`));
      let out = '';
      s.on('data', (c) => (out += c));
      s.on('end', () => resolve(out));
    });
    assert.match(raw, /^HTTP\/1\.1 200/);
    await new Promise((r) => setTimeout(r, 50));
    const e = (recorder.toHar() as { log: { entries: Array<Record<string, any>> } }).log.entries[0]!;
    assert.equal(e.request.url, `http://127.0.0.1:${plainPort}/a?b=1`);
    assert.deepEqual(e.request.queryString, [{ name: 'b', value: '1' }]);
  } finally {
    await p.stop();
  }
});

test('redaction rules, directly', () => {
  assert.equal(redactUrl('https://x.test/p?q=1&apiKey=9&sig=3', true).url, 'https://x.test/p?q=1&apiKey=%5Bredacted%5D&sig=%5Bredacted%5D');
  assert.equal(redactBody('user=a&password=b&pin=1234', 'application/x-www-form-urlencoded'), 'user=a&password=%5Bredacted%5D&pin=%5Bredacted%5D');
  assert.equal(redactBody('not json', 'application/json'), 'not json', 'a body that does not parse is kept as it is');
});

test('a long session keeps every request but stops keeping bodies once the byte budget is spent', () => {
  const rec = new HarRecorder();
  const body = Buffer.alloc(MAX_BODY_TEXT - 1, 'a');
  const n = Math.ceil(MAX_TOTAL_TEXT / body.length) + 3;
  for (let i = 0; i < n; i++) {
    rec.add({
      started: Date.now() + i, method: 'GET', url: `https://x.test/${i}`, requestHeaders: {}, requestBodySize: 0,
      status: 200, responseHeaders: { 'content-type': 'text/plain' }, responseBody: body, responseBodySize: body.length, ended: Date.now() + i,
    });
  }
  const har = rec.toHar() as { log: { entries: Array<{ response: { content: { text?: string; comment?: string } } }> } };
  assert.equal(har.log.entries.length, n, 'every request is still listed');
  const kept = har.log.entries.reduce((s, e) => s + (e.response.content.text?.length ?? 0), 0);
  assert.ok(kept <= MAX_TOTAL_TEXT, `kept ${kept} bytes of body text`);
  assert.match(har.log.entries.at(-1)!.response.content.comment ?? '', /body not kept/);
});
