import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AGENT_TOOLS } from '../src/ai/agent.ts';
import {
  aiFallbackConfig, aiModelId, aiParallelTools, aiProviderConfig, buildModel, configuredSlots, NO_RETRY, onModelRetry,
  probeSlotsAtStart, type RetryPolicy,
} from '../src/ai/provider.ts';
import {
  fromVertexResponse, inputTooLargeOf, outputCeilingOf, resetVertexCaches, takesThinkingLevel, toVertexRequest, vertexUrl,
} from '../src/ai/vertex.ts';
import { ModelError } from '../src/ai/model-error.ts';
import { providerHealth, resetProviderHealth } from '../src/ai/health.ts';
import { modelCheck } from '../src/ai/readiness.ts';
import { callPriceInr, modelPrice } from '../src/ai/pricing.ts';

/**
 * VERTEX AI (ADR-0071, #295) against a FAKE metadata server and a FAKE Vertex endpoint: what the
 * farm sends, how it signs in, and what it does with each of Google's answers. Nothing here reaches
 * Google; the real call is `apps/api/scripts/vertex-smoke.mjs`.
 */

const FAST: RetryPolicy = { baseMs: 1, maxSingleWaitMs: 50, maxTotalWaitMs: 500 };

interface Seen { method: string; url: string; headers: IncomingMessage['headers']; body: string }

async function serve(handler: (req: Seen) => { status?: number; body: unknown; headers?: Record<string, string> }): Promise<{ server: Server; base: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const s = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body };
      seen.push(s);
      const out = handler(s);
      res.writeHead(out.status ?? 200, { 'content-type': 'application/json', ...(out.headers ?? {}) });
      res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  return { server, base: `127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}
const servers: Server[] = [];
after(() => { for (const s of servers) s.close(); });

beforeEach(() => {
  resetVertexCaches();
  resetProviderHealth();
  onModelRetry(null);
});

/** A metadata server that hands out numbered tokens, as a GCE VM's does. */
async function fakeMetadata(project = 'mfarm-cloud') {
  let n = 0;
  return serve((req) => {
    if (req.headers['metadata-flavor'] !== 'Google') return { status: 403, body: 'Missing Metadata-Flavor:Google header.' };
    if (req.url === '/computeMetadata/v1/instance/service-accounts/default/token') {
      n++;
      return { body: { access_token: `ya29.token-${n}`, expires_in: 3599, token_type: 'Bearer' } };
    }
    if (req.url === '/computeMetadata/v1/project/project-id') return { body: project, headers: { 'content-type': 'application/text' } };
    return { status: 404, body: 'not found' };
  });
}

const ANSWER = {
  candidates: [{
    content: { role: 'model', parts: [
      { text: 'thinking about it', thought: true },
      { text: 'Tapping Sign in.' },
      { functionCall: { name: 'tap_element', args: { index: 3, why: 'the Sign in button' } }, thoughtSignature: 'c2ln' },
    ] },
    finishReason: 'STOP',
  }],
  usageMetadata: { promptTokenCount: 3000, cachedContentTokenCount: 1000, candidatesTokenCount: 40, thoughtsTokenCount: 60, totalTokenCount: 3100 },
  modelVersion: 'gemini-3.8-flash',
  responseId: 'resp-1',
};

const STEP = {
  model: 'gemini-3.8-flash', max_tokens: 16000,
  system: [{ type: 'text' as const, text: 'be a tester', cache_control: { type: 'ephemeral' as const } }],
  tools: AGENT_TOOLS, tool_choice: { type: 'auto' as const, disable_parallel_tool_use: false },
  thinking: { type: 'adaptive' as const },
  output_config: { effort: 'low' as const },
  messages: [{ role: 'user' as const, content: [
    { type: 'text' as const, text: 'TASK' },
    { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png' as const, data: 'AAAA' } },
  ] }],
};

function vertexEnv(meta: string, vertex: string, extra: Record<string, string> = {}) {
  return { MFARM_AI_PROVIDER: 'vertex', GCE_METADATA_HOST: meta, MFARM_AI_BASE_URL: `http://${vertex}`, ...extra };
}

test('vertex is switched on by naming it: no key, Gemini by default, several actions an answer', () => {
  const cfg = aiProviderConfig({ MFARM_AI_PROVIDER: 'vertex' })!;
  assert.equal(cfg.provider, 'vertex');
  assert.equal(cfg.apiKey, '');
  assert.deepEqual({ project: cfg.vertex!.project, location: cfg.vertex!.location, metadataHost: cfg.vertex!.metadataHost },
    { project: null, location: 'global', metadataHost: '169.254.169.254' });
  assert.equal(aiModelId({ MFARM_AI_PROVIDER: 'vertex' }), 'gemini-3.8-flash');
  assert.equal(aiModelId({ MFARM_AI_PROVIDER: 'vertex', MFARM_AI_MODEL: 'gemini-3.5-flash-lite' }), 'gemini-3.5-flash-lite');
  assert.equal(aiParallelTools({ MFARM_AI_PROVIDER: 'vertex' }), true);
  // Vertex has no key and one VM has one account: it is never the fallback.
  assert.equal(aiFallbackConfig({ MFARM_AI_FALLBACK_API_KEY: 'k', MFARM_AI_FALLBACK_PROVIDER: 'vertex', MFARM_AI_FALLBACK_MODEL: 'm' }), null);
  const [slot] = configuredSlots({ MFARM_AI_PROVIDER: 'vertex', MFARM_AI_VERTEX_PROJECT: 'mfarm-cloud' });
  assert.equal(slot!.label, 'vertex mfarm-cloud/global gemini-3.8-flash');
});

test('the endpoint is Google\'s documented form: the global host, or a region\'s own', () => {
  assert.equal(vertexUrl({ baseUrl: null, location: 'global' }, 'p', 'gemini-3.8-flash'),
    'https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/gemini-3.8-flash:generateContent');
  assert.equal(vertexUrl({ baseUrl: null, location: 'us-central1' }, 'p', 'gemini-2.5-flash'),
    'https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent');
});

test('a Messages request becomes generateContent: system, image, tools as JSON Schema, thinking from effort', () => {
  const body = toVertexRequest(STEP) as {
    systemInstruction: unknown; contents: unknown;
    tools: Array<{ functionDeclarations: Array<{ name: string; parametersJsonSchema: unknown }> }>;
    toolConfig: unknown; generationConfig: Record<string, unknown>;
  };
  assert.deepEqual(body.systemInstruction, { parts: [{ text: 'be a tester' }] });
  assert.deepEqual(body.contents, [{ role: 'user', parts: [{ text: 'TASK' }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } }] }]);
  assert.equal(body.tools[0]!.functionDeclarations.length, AGENT_TOOLS.length);
  assert.equal(body.tools[0]!.functionDeclarations[0]!.name, 'tap_element');
  assert.deepEqual(body.tools[0]!.functionDeclarations[0]!.parametersJsonSchema, (AGENT_TOOLS[0] as { input_schema: unknown }).input_schema);
  assert.deepEqual(body.toolConfig, { functionCallingConfig: { mode: 'AUTO' } });
  assert.deepEqual(body.generationConfig, { maxOutputTokens: 16000, thinkingConfig: { thinkingLevel: 'LOW' } });

  // Pro's effort is HIGH; a 2.x model takes no level at all; a known cap is applied.
  const pro = toVertexRequest({ ...STEP, output_config: { effort: 'high' } }) as { generationConfig: Record<string, unknown> };
  assert.deepEqual(pro.generationConfig.thinkingConfig, { thinkingLevel: 'HIGH' });
  const old = toVertexRequest({ ...STEP, model: 'gemini-2.5-flash' }, { maxOutput: 8192 }) as { generationConfig: Record<string, unknown> };
  assert.deepEqual(old.generationConfig, { maxOutputTokens: 8192 });
  assert.equal(takesThinkingLevel('gemini-3.8-flash'), true);
  assert.equal(takesThinkingLevel('gemini-2.5-pro'), false);

  // A diagnosis's JSON answer.
  const schema = { type: 'object', properties: { cause: { type: 'string' } }, required: ['cause'], additionalProperties: false };
  const diag = toVertexRequest({ model: 'gemini-3.8-flash', max_tokens: 100, messages: [{ role: 'user', content: 'why?' }],
    output_config: { effort: 'medium', format: { type: 'json_schema', schema } } }) as { generationConfig: Record<string, unknown>; tools?: unknown };
  assert.equal(diag.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(diag.generationConfig.responseJsonSchema, schema);
  assert.deepEqual(diag.generationConfig.thinkingConfig, { thinkingLevel: 'MEDIUM' });
  assert.equal(diag.tools, undefined);
});

test('Gemini\'s answer becomes a Messages answer: calls as tool_use, thoughts dropped, thinking billed as output', () => {
  const m = fromVertexResponse(ANSWER, 'gemini-3.8-flash');
  assert.equal(m.model, 'gemini-3.8-flash');
  assert.equal(m.stop_reason, 'tool_use');
  assert.deepEqual(m.content.map((b) => b.type), ['text', 'tool_use']);
  const call = m.content[1] as { name: string; input: unknown; id: string };
  assert.equal(call.name, 'tap_element');
  assert.deepEqual(call.input, { index: 3, why: 'the Sign in button' });
  assert.ok(call.id, 'a call without an id from Gemini still gets one');
  assert.deepEqual(m.usage, { input_tokens: 2000, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 });

  const blocked = fromVertexResponse({ candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] }, 'g');
  assert.equal(blocked.stop_reason, 'refusal');
  assert.equal(fromVertexResponse({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }, 'g').stop_reason, 'refusal');
  const cut = fromVertexResponse({ candidates: [{ content: { parts: [{ text: '{"cau' }] }, finishReason: 'MAX_TOKENS' }] }, 'g');
  assert.equal(cut.stop_reason, 'max_tokens');
});

test('the farm signs in through the metadata server, asks it for the project, and reuses the token', async () => {
  const meta = await fakeMetadata('mfarm-cloud');
  const vx = await serve(() => ({ body: ANSWER }));
  const model = buildModel(aiProviderConfig(vertexEnv(meta.base, vx.base))!, FAST);
  const first = await model(STEP);
  await model(STEP);
  assert.equal(first.stop_reason, 'tool_use');
  assert.equal(vx.seen.length, 2);
  assert.equal(vx.seen[0]!.url, '/v1/projects/mfarm-cloud/locations/global/publishers/google/models/gemini-3.8-flash:generateContent');
  assert.equal(vx.seen[0]!.headers.authorization, 'Bearer ya29.token-1');
  assert.equal(vx.seen[1]!.headers.authorization, 'Bearer ya29.token-1', 'the token is cached, not fetched per call');
  assert.equal(meta.seen.filter((s) => s.url.endsWith('/token')).length, 1);
  assert.equal(meta.seen.filter((s) => s.url.endsWith('/project-id')).length, 1);
  assert.ok(meta.seen.every((s) => s.headers['metadata-flavor'] === 'Google'));
  const sent = JSON.parse(vx.seen[0]!.body) as Record<string, unknown>;
  assert.ok(sent.contents && sent.tools && sent.systemInstruction);
});

test('a named project and a fixed access token (a laptop smoke test) skip the metadata server', async () => {
  const vx = await serve(() => ({ body: ANSWER }));
  const model = buildModel(aiProviderConfig({
    MFARM_AI_PROVIDER: 'vertex', MFARM_AI_BASE_URL: `http://${vx.base}`, MFARM_AI_VERTEX_PROJECT: 'other-proj',
    MFARM_AI_VERTEX_LOCATION: 'us-central1', MFARM_AI_API_KEY: 'ya29.from-gcloud', GCE_METADATA_HOST: '127.0.0.1:1',
  })!, FAST);
  await model(STEP);
  assert.equal(vx.seen[0]!.url, '/v1/projects/other-proj/locations/us-central1/publishers/google/models/gemini-3.8-flash:generateContent');
  assert.equal(vx.seen[0]!.headers.authorization, 'Bearer ya29.from-gcloud');
});

test('429 and 5xx are retried with backoff, honouring Google\'s retryDelay, and each retry is counted', async () => {
  const meta = await fakeMetadata();
  let n = 0;
  const vx = await serve(() => {
    n++;
    if (n === 1) return { status: 429, body: { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Resource exhausted.',
      details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '0.02s' }] } } };
    if (n === 2) return { status: 503, body: { error: { code: 503, status: 'UNAVAILABLE', message: 'The service is currently unavailable.' } } };
    return { body: ANSWER };
  });
  const retries: string[] = [];
  onModelRetry((p, r) => retries.push(`${p}:${r}`));
  const m = await buildModel(aiProviderConfig(vertexEnv(meta.base, vx.base))!, FAST)(STEP);
  assert.equal(m.stop_reason, 'tool_use');
  assert.equal(n, 3);
  assert.deepEqual(retries, ['vertex:rate_limited', 'vertex:server_error']);
});

test('a 429 that outlasts the wait budget fails as a ModelError the health tracker reads as limited', async () => {
  const meta = await fakeMetadata();
  const vx = await serve(() => ({ status: 429, body: { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded.' } } }));
  await assert.rejects(buildModel(aiProviderConfig(vertexEnv(meta.base, vx.base))!, { baseMs: 1, maxSingleWaitMs: 5, maxTotalWaitMs: 10 })(STEP),
    (err: unknown) => err instanceof ModelError && err.status === 429 && /RESOURCE_EXHAUSTED: Quota exceeded/.test(err.message));
});

test('an expired token is renewed once from the metadata server', async () => {
  const meta = await fakeMetadata();
  let n = 0;
  const vx = await serve((req) => {
    n++;
    return req.headers.authorization === 'Bearer ya29.token-1'
      ? { status: 401, body: { error: { code: 401, status: 'UNAUTHENTICATED', message: 'Request had invalid authentication credentials.' } } }
      : { body: ANSWER };
  });
  const m = await buildModel(aiProviderConfig(vertexEnv(meta.base, vx.base))!, FAST)(STEP);
  assert.equal(m.stop_reason, 'tool_use');
  assert.equal(n, 2);
  assert.equal(vx.seen[1]!.headers.authorization, 'Bearer ya29.token-2');
});

test('an output ceiling a refusal names is learnt and the call sent again under it (D54, Vertex\'s words)', async () => {
  const meta = await fakeMetadata();
  const caps: unknown[] = [];
  const vx = await serve((req) => {
    const max = (JSON.parse(req.body) as { generationConfig: { maxOutputTokens: number } }).generationConfig.maxOutputTokens;
    caps.push(max);
    return max > 8192
      ? { status: 400, body: { error: { code: 400, status: 'INVALID_ARGUMENT', message:
        'Unable to submit request because it has a maxOutputTokens value of 16000 but the supported range is from 1 (inclusive) to 8193 (exclusive). Update the value and try again.' } } }
      : { body: ANSWER };
  });
  const model = buildModel(aiProviderConfig(vertexEnv(meta.base, vx.base, { MFARM_AI_MODEL: 'gemini-2.0-flash' }))!, NO_RETRY);
  await model({ ...STEP, model: 'gemini-2.0-flash' });
  await model({ ...STEP, model: 'gemini-2.0-flash' });
  assert.deepEqual(caps, [16000, 8192, 8192], 'the second call is sent at the ceiling straight away');
  assert.equal(outputCeilingOf(400, 'maxOutputTokens … supported range is from 1 (inclusive) to 65537 (exclusive)'), 65536);
  assert.equal(outputCeilingOf(400, 'something else'), null);
});

test('a model that refuses a thinking level is asked again without one, and remembered', async () => {
  const meta = await fakeMetadata();
  const sent: unknown[] = [];
  const vx = await serve((req) => {
    const g = (JSON.parse(req.body) as { generationConfig: Record<string, unknown> }).generationConfig;
    sent.push(g.thinkingConfig ?? null);
    return g.thinkingConfig
      ? { status: 400, body: { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Thinking level is not supported for this model.' } } }
      : { body: ANSWER };
  });
  const model = buildModel(aiProviderConfig(vertexEnv(meta.base, vx.base))!, FAST);
  await model(STEP);
  await model(STEP);
  assert.deepEqual(sent, [{ thinkingLevel: 'LOW' }, null, null]);
});

test('a malformed function call is asked again, twice at most, then read as no action', async () => {
  const meta = await fakeMetadata();
  let n = 0;
  const vx = await serve(() => {
    n++;
    return { body: { candidates: [{ content: { parts: [] }, finishReason: 'MALFORMED_FUNCTION_CALL' }], usageMetadata: { promptTokenCount: 10 } } };
  });
  const m = await buildModel(aiProviderConfig(vertexEnv(meta.base, vx.base))!, FAST)(STEP);
  assert.equal(n, 3);
  assert.equal(m.stop_reason, 'end_turn');
  assert.equal(m.content.length, 0);
});

test('an input too large is the request\'s fault: no retry, and the provider is not marked down', async () => {
  assert.deepEqual(inputTooLargeOf(400, 'INVALID_ARGUMENT: The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).'),
    { limit: 1048576, requested: 1200000, output: false });
  const meta = await fakeMetadata();
  const vx = await serve(() => ({ status: 400, body: { error: { code: 400, status: 'INVALID_ARGUMENT',
    message: 'The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).' } } }));
  await assert.rejects(buildModel(aiProviderConfig(vertexEnv(meta.base, vx.base))!, FAST)(STEP),
    (err: unknown) => err instanceof ModelError && err.tooLarge !== null);
  assert.equal(vx.seen.length, 1);
});

test('the start-up probe learns a refused project before any run takes a device (D130)', async () => {
  const meta = await fakeMetadata();
  const vx = await serve(() => ({ status: 403, body: { error: { code: 403, status: 'PERMISSION_DENIED',
    message: 'Vertex AI API has not been used in project mfarm-cloud before or it is disabled.' } } }));
  const slots = configuredSlots(vertexEnv(meta.base, vx.base));
  // Before the probe, a provider never tried reads as ready — the gap D130 is.
  assert.equal(modelCheck({ slots }).ok, true);
  const said = await probeSlotsAtStart(slots);
  assert.equal(vx.seen.length, 1, 'one request, no retries');
  assert.match(said[0]!, /^primary vertex .*: down/);
  assert.equal(providerHealth('primary').state, 'down');
  const check = modelCheck({ slots });
  assert.equal(check.ok, false);
  assert.match(String(check.detail), /Vertex AI API has not been used/);
  const sent = JSON.parse(vx.seen[0]!.body) as { generationConfig: Record<string, unknown> };
  assert.deepEqual(sent.generationConfig, { maxOutputTokens: 8, thinkingConfig: { thinkingLevel: 'LOW' } });
});

test('a probe that is answered marks the provider ok; one off GCE says the metadata server did not answer', async () => {
  const meta = await fakeMetadata();
  const vx = await serve(() => ({ body: { candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] } }));
  await probeSlotsAtStart(configuredSlots(vertexEnv(meta.base, vx.base)));
  assert.equal(providerHealth('primary').state, 'ok');

  resetProviderHealth();
  resetVertexCaches();
  const nowhere = configuredSlots({ MFARM_AI_PROVIDER: 'vertex', GCE_METADATA_HOST: '127.0.0.1:1', MFARM_AI_BASE_URL: `http://${vx.base}` });
  const [line] = await probeSlotsAtStart(nowhere);
  assert.match(line!, /metadata server \(127\.0\.0\.1:1\) did not answer/);
  assert.equal(providerHealth('primary').state, 'down');
});

test('Gemini models are priced from the list, not billed as a guess', () => {
  assert.equal(modelPrice('gemini-3.8-flash').known, true);
  assert.equal(modelPrice('gemini-3.5-flash-lite').price.input, 0.3, 'the longer id wins over its prefix');
  assert.equal(modelPrice('gemini-3.5-flash').price.output, 9);
  // One acting step: 2,000 fresh + 1,000 cached input, 100 output (40 answer + 60 thinking).
  // $ = (2000×1.5 + 1000×0.15 + 100×7.5) / 1e6 = 0.0039; ×85×3 = ₹0.9945 → ₹1.00.
  assert.equal(callPriceInr('gemini-3.8-flash', { input: 2000, output: 100, cacheRead: 1000, cacheWrite: 0 }), 1);
});

test('the smoke script asks the three questions through the farm\'s own provider code and judges each', async () => {
  const { smoke } = await import('../scripts/vertex-smoke.mjs');
  const meta = await fakeMetadata();
  const vx = await serve((req) => {
    const b = JSON.parse(req.body) as { tools?: unknown; generationConfig: { responseMimeType?: string } };
    const parts = b.tools ? ANSWER.candidates[0]!.content.parts
      : b.generationConfig.responseMimeType ? [{ text: '{"cause":"a Rate us dialog covered the button","confidence":"high"}' }]
      : [{ text: 'OK' }];
    return { body: { ...ANSWER, candidates: [{ content: { parts }, finishReason: 'STOP' }] } };
  });
  const lines: string[] = [];
  assert.equal(await smoke(configuredSlots(vertexEnv(meta.base, vx.base)), (l) => lines.push(l)), true);
  assert.equal(lines.filter((l) => l.includes('PASS')).length, 3, lines.join('\n'));
  assert.match(lines.find((l) => l.includes('tool step'))!, /tap_element\(\{"index":3/);

  // A model that answers the step in words, not a tool, fails the smoke.
  const words = await serve(() => ({ body: { candidates: [{ content: { parts: [{ text: 'I would tap Email.' }] }, finishReason: 'STOP' }] } }));
  resetVertexCaches();
  const out: string[] = [];
  assert.equal(await smoke(configuredSlots(vertexEnv(meta.base, words.base)), (l) => out.push(l)), false);
  assert.ok(out.some((l) => /FAIL tool step/.test(l)));
});
