/**
 * D130, WIRED: the PROCESS probes its model as it starts. `ai-vertex.test.ts` calls
 * `probeSlotsAtStart` itself, and a test that supplies its own caller cannot see a feature nobody
 * wired up (D47) — so this one starts the real service, configured for Vertex against a fake
 * metadata server and a fake Vertex that refuses, and waits for the refusal to reach the health
 * table that readiness reads. Its own file: `start()` closes the process's pools on the way out.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { start } from '../src/main.ts';
import { parseConfig } from '../src/config.ts';
import { providerHealth } from '../src/ai/health.ts';

async function listen(handler: (url: string) => { status: number; body: string }): Promise<{ server: Server; host: string; hits: string[] }> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits.push(req.url ?? '');
      const out = handler(req.url ?? '');
      res.writeHead(out.status, { 'content-type': 'application/json' });
      res.end(out.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, host: `127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
}

test('a Vertex farm probes its model as it starts, and a refusal reaches readiness before any run (D130)', async () => {
  const meta = await listen((url) => (url.endsWith('/token')
    ? { status: 200, body: JSON.stringify({ access_token: 'ya29.t', expires_in: 3600 }) }
    : { status: 200, body: 'mfarm-cloud' }));
  const vertex = await listen(() => ({ status: 403, body: JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED',
    message: 'Vertex AI API has not been used in project mfarm-cloud before or it is disabled.' } }) }));
  const env = { MFARM_AI_PROVIDER: 'vertex', GCE_METADATA_HOST: meta.host, MFARM_AI_BASE_URL: `http://${vertex.host}` };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    const svc = await start(parseConfig({
      PORT: '0', METRICS_PORT: '0', HOST: '127.0.0.1', LOG_LEVEL: 'silent', SHUTDOWN_GRACE_MS: '5000', ...env,
    }));
    try {
      const deadline = Date.now() + 5000;
      while (providerHealth('primary').state !== 'down' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      assert.equal(providerHealth('primary').state, 'down', 'the start-up probe never reached the health table');
      assert.match(String(providerHealth('primary').detail), /Vertex AI API has not been used/);
      assert.deepEqual(vertex.hits, ['/v1/projects/mfarm-cloud/locations/global/publishers/google/models/gemini-3.8-flash:generateContent']);
    } finally {
      await svc.close('test');
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    meta.server.close();
    vertex.server.close();
  }
});
