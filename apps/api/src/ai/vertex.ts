import type { Model } from './agent.ts';
import { ModelError, type TooLarge } from './model-error.ts';
import { DEFAULT_RETRY, noteModelRetry, retryAfterMs, type RetryPolicy } from './provider.ts';

/**
 * VERTEX AI (GEMINI) — THE FARM'S OWN GOOGLE CLOUD PROJECT PAYS, AND NO KEY EXISTS (ADR-0071, #295).
 *
 * The control plane is a GCE VM with a service account. Vertex AI accepts that account's OAuth token,
 * which the VM's metadata server hands out on request and renews itself; so there is no key file, no
 * secret in `deploy/.env`, and nothing to rotate. What the farm needs is cloud-side: the Vertex AI API
 * enabled, `roles/aiplatform.user` on the VM's account, and the `cloud-platform` scope on the VM.
 *
 *   MFARM_AI_PROVIDER=vertex
 *   MFARM_AI_MODEL             a Gemini model id; default `gemini-3.8-flash` (VERTEX_DEFAULT_MODEL).
 *   MFARM_AI_VERTEX_PROJECT    the project billed; unset, the metadata server's own project.
 *   MFARM_AI_VERTEX_LOCATION   `global` (default; Gemini 3.x is served there) or a region / `us` / `eu`.
 *   MFARM_AI_BASE_URL          optional: another endpoint host (a test's fake Vertex, a proxy).
 *   MFARM_AI_API_KEY           optional: a short-lived ACCESS TOKEN instead of the metadata server's —
 *                              for a smoke test from a laptop (`gcloud auth print-access-token`). It is
 *                              never refreshed, so it lasts about an hour.
 *   GCE_METADATA_HOST          Google's own name for the metadata server's address; tests point it at
 *                              a fake. Default 169.254.169.254, which a container on the VM reaches.
 *
 * Gemini speaks `generateContent`, not the Messages API; this file translates at the boundary, as the
 * `openai` adapter does, so agent.ts and diagnose.ts never learn which provider answered. Only what
 * they send is mapped: a system prompt, ONE user turn of text and base64 images, tools as JSON Schema,
 * and an optional JSON-schema answer. A single turn needs no thought signatures: nothing is replayed.
 */

export const VERTEX_DEFAULT_MODEL = 'gemini-3.8-flash';
export const VERTEX_DEFAULT_LOCATION = 'global';
export const DEFAULT_METADATA_HOST = '169.254.169.254';

export interface VertexConfig {
  /** Null: ask the metadata server which project this VM is in. */
  project: string | null;
  location: string;
  /** An endpoint host to use instead of Google's (`https://…`); null for Google's. */
  baseUrl: string | null;
  metadataHost: string;
  /** A fixed access token (smoke tests off GCE). Null: the metadata server's. */
  staticToken: string | null;
  maxOutputTokens?: number;
}

type Env = Record<string, string | undefined>;

export function vertexConfigOf(env: Env = process.env): VertexConfig {
  return {
    project: (env.MFARM_AI_VERTEX_PROJECT ?? '').trim() || null,
    location: (env.MFARM_AI_VERTEX_LOCATION ?? '').trim().toLowerCase() || VERTEX_DEFAULT_LOCATION,
    baseUrl: (env.MFARM_AI_BASE_URL ?? '').trim() || null,
    metadataHost: (env.GCE_METADATA_HOST ?? '').trim() || DEFAULT_METADATA_HOST,
    staticToken: (env.MFARM_AI_API_KEY ?? '').trim() || null,
  };
}

/** `global` → aiplatform.googleapis.com; a region → its own host. Google's documented forms. */
export function vertexHost(cfg: Pick<VertexConfig, 'baseUrl' | 'location'>): string {
  if (cfg.baseUrl) return cfg.baseUrl.replace(/\/+$/, '');
  return cfg.location === 'global' ? 'https://aiplatform.googleapis.com' : `https://${cfg.location}-aiplatform.googleapis.com`;
}

export function vertexUrl(cfg: Pick<VertexConfig, 'baseUrl' | 'location'>, project: string, model: string): string {
  return `${vertexHost(cfg)}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(cfg.location)}`
    + `/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
}

// ---------------------------------------------------------------- the metadata server

interface CachedToken { token: string; expiresAt: number }
const tokens = new Map<string, CachedToken>();
const projects = new Map<string, string>();
/** A token is renewed this long before it expires, so none is sent in its last minute. */
const TOKEN_MARGIN_MS = 60_000;

/** Tests only: forget every token and project the metadata server gave. */
export function resetVertexCaches(): void {
  tokens.clear();
  projects.clear();
  learnedCaps.clear();
  noThinking.clear();
}

async function metadata(host: string, path: string): Promise<string> {
  const url = `http://${host}/computeMetadata/v1/${path}`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { 'metadata-flavor': 'Google' }, signal: AbortSignal.timeout(5_000) });
  } catch (err) {
    throw new ModelError(`the GCE metadata server (${host}) did not answer: ${(err as Error).message}. Vertex AI signs in as this `
      + 'machine\'s service account, so the API has to run on a Google Cloud VM (or MFARM_AI_API_KEY holds an access token).', { status: null });
  }
  const text = await res.text();
  if (!res.ok) {
    // 404 on the token path: the VM has no service account. A person has to act, as for a bad key.
    throw new ModelError(`the GCE metadata server refused ${path}: ${res.status} ${text.slice(0, 200)}`, { status: 401, body: text });
  }
  return text;
}

/** The VM's service-account token, cached until a minute before it expires. */
export async function metadataToken(host: string, refresh = false, now = Date.now()): Promise<string> {
  const have = tokens.get(host);
  if (!refresh && have && have.expiresAt - TOKEN_MARGIN_MS > now) return have.token;
  const text = await metadata(host, 'instance/service-accounts/default/token');
  let body: { access_token?: string; expires_in?: number };
  try { body = JSON.parse(text); } catch { body = {}; }
  if (!body.access_token) throw new ModelError('the GCE metadata server answered without an access token.', { status: 401, body: text.slice(0, 200) });
  tokens.set(host, { token: body.access_token, expiresAt: now + Math.max(0, Number(body.expires_in) || 0) * 1000 });
  return body.access_token;
}

async function projectOf(cfg: VertexConfig): Promise<string> {
  if (cfg.project) return cfg.project;
  const have = projects.get(cfg.metadataHost);
  if (have) return have;
  const id = (await metadata(cfg.metadataHost, 'project/project-id')).trim();
  projects.set(cfg.metadataHost, id);
  return id;
}

// ---------------------------------------------------------------- the request and the answer

type Params = Parameters<Model>[0];
type Message = Awaited<ReturnType<Model>>;

type VxPart =
  | { text: string; thought?: boolean; thoughtSignature?: string }
  | { inlineData: { mimeType: string; data: string } }
  | { functionCall: { id?: string; name: string; args?: Record<string, unknown> }; thoughtSignature?: string };

export interface VxResponse {
  candidates?: Array<{ content?: { role?: string; parts?: VxPart[] }; finishReason?: string }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    cachedContentTokenCount?: number;
    toolUsePromptTokenCount?: number;
  };
  modelVersion?: string;
  responseId?: string;
}

/**
 * Whether a model takes `thinkingConfig.thinkingLevel`. Gemini 3 and later do (LOW / MEDIUM / HIGH);
 * 2.x took a token budget instead and refuses the level. Anything else is sent no thinking settings.
 */
export function takesThinkingLevel(model: string): boolean {
  const m = /^gemini-(\d+)/.exec(model);
  return m ? Number(m[1]) >= 3 : false;
}

const LEVEL = { low: 'LOW', medium: 'MEDIUM', high: 'HIGH' } as const;

/**
 * One Messages request as `generateContent`. `effort` becomes the thinking level: a Flash plan's
 * `low` thinks least, which is also the cheapest — thinking tokens are billed as output. A request
 * that asks for no thinking (a probe, a diagnosis without it) thinks at LOW, the floor Gemini 3.8
 * Flash accepts (it refuses MINIMAL). Cache hints have no equivalent and are dropped.
 */
export function toVertexRequest(params: Params, opts: { maxOutput?: number | null; thinking?: boolean } = {}): Record<string, unknown> {
  const system = typeof params.system === 'string'
    ? params.system
    : (params.system ?? []).map((b) => b.text).join('\n');
  const contents = params.messages.map((m) => {
    const blocks = typeof m.content === 'string' ? [{ type: 'text' as const, text: m.content }] : m.content;
    const parts: VxPart[] = [];
    for (const b of blocks) {
      if (b.type === 'text') parts.push({ text: b.text });
      else if (b.type === 'image' && b.source.type === 'base64') parts.push({ inlineData: { mimeType: b.source.media_type, data: b.source.data } });
      else throw new Error(`the vertex provider cannot send a ${b.type} block`);
    }
    return { role: m.role === 'assistant' ? 'model' : 'user', parts };
  });

  const generationConfig: Record<string, unknown> = {};
  const cap = opts.maxOutput ?? null;
  if (params.max_tokens) generationConfig.maxOutputTokens = cap ? Math.min(params.max_tokens, cap) : params.max_tokens;
  if ((opts.thinking ?? true) && takesThinkingLevel(params.model)) {
    const effort = (params.output_config as { effort?: keyof typeof LEVEL } | undefined)?.effort;
    generationConfig.thinkingConfig = { thinkingLevel: (effort && LEVEL[effort]) || (params.thinking ? 'MEDIUM' : 'LOW') };
  }
  const format = params.output_config?.format;
  if (format?.type === 'json_schema') {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseJsonSchema = format.schema;
  }

  const body: Record<string, unknown> = { contents, generationConfig };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (params.tools?.length) {
    body.tools = [{
      functionDeclarations: params.tools.map((t) => {
        if (!('input_schema' in t)) throw new Error('the vertex provider supports only custom tools');
        return { name: t.name, description: t.description, parametersJsonSchema: t.input_schema };
      }),
    }];
    body.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
  }
  return body;
}

/** Gemini's finish reasons that mean "would not answer", as the Messages API's `refusal`. */
const REFUSED = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY']);
/** The model wrote a function call the server could not read — its sampling, worth asking again. */
const MALFORMED = new Set(['MALFORMED_FUNCTION_CALL', 'UNEXPECTED_TOOL_CALL']);

export function fromVertexResponse(r: VxResponse, model: string): Message {
  const cand = r.candidates?.[0];
  const content: Array<Record<string, unknown>> = [];
  let n = 0;
  for (const p of cand?.content?.parts ?? []) {
    if ('functionCall' in p) {
      content.push({ type: 'tool_use', id: p.functionCall.id || `vx_${r.responseId ?? 'call'}_${n++}`, name: p.functionCall.name, input: p.functionCall.args ?? {} });
    } else if ('text' in p && !p.thought && p.text) {
      content.push({ type: 'text', text: p.text, citations: null });
    }
  }
  const refused = Boolean(r.promptFeedback?.blockReason) || REFUSED.has(cand?.finishReason ?? '');
  const stop = refused ? 'refusal'
    : content.some((b) => b.type === 'tool_use') ? 'tool_use'
    : cand?.finishReason === 'MAX_TOKENS' ? 'max_tokens'
    : 'end_turn';
  const u = r.usageMetadata ?? {};
  // promptTokenCount INCLUDES the cached part; thinking is billed as output but counted apart.
  const cached = u.cachedContentTokenCount ?? 0;
  return {
    id: r.responseId ?? '',
    type: 'message',
    role: 'assistant',
    model: r.modelVersion || model,
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: {
      input_tokens: Math.max(0, (u.promptTokenCount ?? 0) - cached) + (u.toolUsePromptTokenCount ?? 0),
      output_tokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: 0,
    },
  } as unknown as Message;
}

/** Google's error envelope: `{ error: { code, message, status } }`. The message, or the raw text. */
function googleMessage(text: string): string {
  try {
    const e = (JSON.parse(text) as { error?: { message?: string; status?: string } }).error;
    if (e?.message) return `${e.status ? `${e.status}: ` : ''}${e.message}`;
  } catch { /* not JSON */ }
  return text;
}

/**
 * THE OUTPUT CAP A REFUSAL TEACHES (D54's lesson, Vertex's words). A model whose ceiling is under what
 * was asked refuses the whole call: "… maxOutputTokens … supported range is from 1 (inclusive) to
 * 8193 (exclusive)". Read once, here; the call is sent again at the ceiling.
 */
export function outputCeilingOf(status: number, text: string): number | null {
  if (status !== 400 || !/max_?output_?tokens/i.test(text)) return null;
  const m = /to\s+(\d+)\s*\(exclusive\)/i.exec(text);
  if (m) return Math.max(1, Number(m[1]) - 1);
  const inc = /to\s+(\d+)\s*\(inclusive\)/i.exec(text);
  return inc ? Number(inc[1]) : null;
}

/** "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576)": the request's fault. */
export function inputTooLargeOf(status: number, text: string): TooLarge | null {
  if (status !== 400) return null;
  const m = /input token count[^\d]*(\d+)[^\d]+exceeds[^\d]+(\d+)/i.exec(text);
  return m ? { limit: Number(m[2]), requested: Number(m[1]), output: false } : null;
}

/** Per endpoint and model: the output ceiling a refusal taught, and models that refused a thinking level. */
const learnedCaps = new Map<string, number>();
const noThinking = new Set<string>();

const RETRYABLE = (status: number) => status === 429 || status >= 500;

export function vertexModel(cfg: VertexConfig, retry: RetryPolicy = DEFAULT_RETRY): Model {
  const host = new URL(vertexHost(cfg)).host;
  const token = (refresh = false) => (cfg.staticToken ? Promise.resolve(cfg.staticToken) : metadataToken(cfg.metadataHost, refresh));
  return async (params) => {
    const project = await projectOf(cfg);
    const url = vertexUrl(cfg, project, params.model);
    const key = `${url}`;
    const build = () => {
      const caps = [cfg.maxOutputTokens, learnedCaps.get(key)].filter((n): n is number => typeof n === 'number' && n > 0);
      return JSON.stringify(toVertexRequest(params, { maxOutput: caps.length ? Math.min(...caps) : null, thinking: !noThinking.has(key) }));
    };
    let body = build();
    let waited = 0;
    let resized = 0;
    let rethought = false;
    let refreshed = false;
    let malformed = 0;
    for (let attempt = 0; ; attempt++) {
      const last = attempt + 1 >= (retry.maxAttempts ?? Infinity);
      const wait = async (ms: number, failure: string, extra: { status: number | null; retryAfterMs?: number | null; body?: string }, reason: string) => {
        if (last || waited + ms > retry.maxTotalWaitMs) {
          throw new ModelError(`${failure} (still refused after ${attempt + 1} attempt${attempt ? 's' : ''} and ${Math.round(waited / 1000)}s of waiting)`, extra);
        }
        noteModelRetry('vertex', reason);
        waited += ms;
        await new Promise((r) => setTimeout(r, ms));
      };
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${await token()}` },
          body,
          signal: AbortSignal.timeout(600_000),
        });
      } catch (err) {
        if (err instanceof ModelError) throw err; // the metadata server's, already said
        await wait(Math.min(retry.maxSingleWaitMs, retry.baseMs * 2 ** attempt), `${host} did not answer: ${(err as Error).message}`,
          { status: null }, 'no_answer');
        continue;
      }
      const text = await res.text();
      if (res.ok) {
        const r = JSON.parse(text) as VxResponse;
        const finish = r.candidates?.[0]?.finishReason ?? '';
        const called = (r.candidates?.[0]?.content?.parts ?? []).some((p) => 'functionCall' in p);
        // A call the model wrote and the server could not read: its sampling. Asked again at once, twice at most.
        if (MALFORMED.has(finish) && !called && malformed < 2 && !last) {
          malformed++;
          noteModelRetry('vertex', 'malformed_call');
          continue;
        }
        return fromVertexResponse(r, params.model);
      }
      const said = googleMessage(text);
      const failure = `${res.status} from ${host}: ${said.slice(0, 300)}`;
      // An expired or revoked token: the metadata server is asked for a fresh one, once.
      if (res.status === 401 && !cfg.staticToken && !refreshed) {
        refreshed = true;
        tokens.delete(cfg.metadataHost);
        noteModelRetry('vertex', 'token_refresh');
        continue;
      }
      const ceiling = outputCeilingOf(res.status, said);
      if (ceiling && resized < 2) {
        learnedCaps.set(key, Math.min(learnedCaps.get(key) ?? Infinity, ceiling));
        body = build();
        resized++;
        noteModelRetry('vertex', 'resized');
        continue;
      }
      // A model that takes no thinking level (a 2.x id, or one that changed): sent again without, and remembered.
      if (res.status === 400 && !rethought && /thinking/i.test(said) && !noThinking.has(key)) {
        rethought = true;
        noThinking.add(key);
        body = build();
        noteModelRetry('vertex', 'no_thinking');
        continue;
      }
      const tooBig = inputTooLargeOf(res.status, said);
      if (tooBig) throw new ModelError(`${failure} (larger than this model accepts — no wait changes that)`, { status: res.status, body: text, tooLarge: tooBig });
      const asked = retryAfterMs(res, text);
      if (!RETRYABLE(res.status)) throw new ModelError(failure, { status: res.status, retryAfterMs: asked, body: text });
      if (asked !== null && asked > retry.maxSingleWaitMs) {
        throw new ModelError(`${failure} (the provider asked to wait ${Math.ceil(asked / 1000)}s — longer than a device can be held idle)`,
          { status: res.status, retryAfterMs: asked, body: text });
      }
      await wait(asked ?? Math.min(retry.maxSingleWaitMs, retry.baseMs * 2 ** attempt), failure,
        { status: res.status, retryAfterMs: asked, body: text }, res.status === 429 ? 'rate_limited' : 'server_error');
    }
  };
}
