import Anthropic from '@anthropic-ai/sdk';
import type { Model } from './agent.ts';
import { ModelError, ModelUnavailableError, type TooLarge } from './model-error.ts';
import {
  modelHalfOpen, modelUsable, providerHealth, recordModelFailure, recordModelOk, type ProviderSlot,
} from './health.ts';
import { VERTEX_DEFAULT_MODEL, vertexConfigOf, vertexHost, vertexModel, type VertexConfig } from './vertex.ts';

/**
 * WHICH MODEL SERVICE AI RUNS TALK TO — provider-agnostic by configuration (ADR-0043 addendum).
 *
 *   MFARM_AI_API_KEY   the credential. Generic: it is whatever the chosen endpoint accepts.
 *   MFARM_AI_PROVIDER  the WIRE PROTOCOL, not the vendor: `anthropic` (Messages API, the default),
 *                      `openai` (Chat Completions — OpenAI, Gemini's compat endpoint, OpenRouter,
 *                      Mistral, Groq, Together, Ollama, vLLM, LiteLLM all speak it), or `vertex`
 *                      (Gemini on Vertex AI, signed in as the VM's service account: NO key — vertex.ts,
 *                      ADR-0071).
 *   MFARM_AI_BASE_URL  optional; points either protocol at a gateway or a self-hosted server.
 *   MFARM_AI_MODEL     the model id that endpoint knows.
 *   MFARM_AI_MAX_OUTPUT_TOKENS  optional; the longest answer asked for. Unset, nothing is sent until
 *                      the provider's own refusal says what its tier allows (D54).
 *
 * ANTHROPIC_API_KEY / OPENAI_API_KEY are still read as fallbacks, so a farm configured before the
 * rename keeps working. The agent loop keeps speaking the Anthropic shape internally; the `openai`
 * adapter translates at this one boundary, so agent.ts and diagnose.ts never learn which it is.
 */

export type AiProvider = 'anthropic' | 'openai' | 'vertex';
export const AI_PROVIDERS: readonly AiProvider[] = ['anthropic', 'openai', 'vertex'];

export interface AiProviderConfig {
  provider: AiProvider;
  apiKey: string;
  baseUrl: string | null;
  /** A cap on each answer, when the operator set one (`MFARM_AI_MAX_OUTPUT_TOKENS`). */
  maxOutputTokens?: number;
  /** `vertex` only: where the model is served and how the farm signs in (vertex.ts). */
  vertex?: VertexConfig;
}

type Env = Record<string, string | undefined>;

function positiveInt(v: string | undefined): number | null {
  const n = Number((v ?? '').trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function aiProviderOf(env: Env = process.env): AiProvider | null {
  const p = (env.MFARM_AI_PROVIDER ?? '').trim().toLowerCase() || 'anthropic';
  return (AI_PROVIDERS as readonly string[]).includes(p) ? p as AiProvider : null;
}

/** The key for the configured provider, generic name first. Empty string when there is none. */
export function aiApiKey(env: Env = process.env): string {
  const generic = (env.MFARM_AI_API_KEY ?? '').trim();
  if (generic) return generic;
  const provider = aiProviderOf(env);
  if (provider === 'openai') return (env.OPENAI_API_KEY ?? '').trim();
  if (provider === 'anthropic') return (env.ANTHROPIC_API_KEY ?? '').trim();
  return '';
}

export function aiProviderConfig(env: Env = process.env): AiProviderConfig | null {
  const provider = aiProviderOf(env);
  const apiKey = aiApiKey(env);
  const maxOutputTokens = positiveInt(env.MFARM_AI_MAX_OUTPUT_TOKENS);
  // Vertex needs no key: the VM's metadata server signs it in. Naming the provider is the switch.
  if (provider === 'vertex') {
    const vertex = { ...vertexConfigOf(env), ...(maxOutputTokens ? { maxOutputTokens } : {}) };
    return { provider, apiKey, baseUrl: vertex.baseUrl, ...(maxOutputTokens ? { maxOutputTokens } : {}), vertex };
  }
  if (!provider || !apiKey) return null;
  return { provider, apiKey, baseUrl: (env.MFARM_AI_BASE_URL ?? '').trim() || null, ...(maxOutputTokens ? { maxOutputTokens } : {}) };
}

/** The model id the primary provider is asked for — the one name config.ts and the runner share. */
export function aiModelId(env: Env = process.env): string {
  return (env.MFARM_AI_MODEL ?? '').trim() || (aiProviderOf(env) === 'vertex' ? VERTEX_DEFAULT_MODEL : 'claude-opus-5');
}

/**
 * `MFARM_AI_STRONG_MODEL`: the primary provider's STRONGER model, optional (ADR-0046 §3.7). With one,
 * `MFARM_AI_MODEL` should be the fast, cheap model every acting call uses, and this one is asked for
 * the Pro plan and when a run has gone wrong twice running. Without one, every call uses the one model.
 */
export function aiStrongModelId(env: Env = process.env): string | null {
  return (env.MFARM_AI_STRONG_MODEL ?? '').trim() || null;
}

/**
 * `MFARM_AI_PARALLEL_TOOLS`: whether the primary model may name several actions in one answer
 * (ADR-0046). Unset, it follows the protocol: on for `anthropic`, whose models write parallel tool
 * calls well; OFF for `openai`-compatible servers, where it depends on the model and one that cannot
 * fails the call outright — qwen3.8-27b on Groq, on the farm, 2026-09-27 (D56). ON for `vertex`:
 * Gemini writes parallel function calls as part of its API, and a malformed one is asked again.
 */
export function aiParallelTools(env: Env = process.env): boolean {
  const v = (env.MFARM_AI_PARALLEL_TOOLS ?? '').trim().toLowerCase();
  if (v === 'true' || v === '1') return true;
  if (v === 'false' || v === '0') return false;
  const p = aiProviderOf(env);
  return p === 'anthropic' || p === 'vertex';
}

export function buildModel(cfg: AiProviderConfig, retry?: RetryPolicy): Model {
  if (cfg.provider === 'vertex') return vertexModel(cfg.vertex ?? vertexConfigOf({}), retry);
  return cfg.provider === 'openai' ? openaiModel(cfg, retry) : anthropicModel(cfg, retry);
}

/**
 * A MODEL REQUEST SENT AGAIN, and why — for the trace (ADR-0067, #295). A call's `model_ms` includes
 * every wait inside it; without this a run slowed by a provider's 429s reads as a slow model. The
 * adapters report here and `main.ts` counts it (`mfarm_ai_model_retries_total{provider,reason}`), so
 * this file imports no metrics and stays testable without a database.
 */
let retryHook: ((provider: string, reason: string) => void) | null = null;
export function onModelRetry(hook: ((provider: string, reason: string) => void) | null): void {
  retryHook = hook;
}
export function noteModelRetry(provider: string, reason: string): void {
  try { retryHook?.(provider, reason); } catch { /* a counter must never fail a call */ }
}

// ---------------------------------------------------------------- the fallback provider (ADR-0044)

/**
 * A SECOND PROVIDER, used only while the first cannot serve. Optional; the same four meanings as the
 * primary's variables, under `MFARM_AI_FALLBACK_*`:
 *
 *   MFARM_AI_FALLBACK_API_KEY   its credential. Unset: there is no fallback.
 *   MFARM_AI_FALLBACK_PROVIDER  its wire protocol, `anthropic` (default) or `openai`.
 *   MFARM_AI_FALLBACK_BASE_URL  optional gateway or self-hosted endpoint.
 *   MFARM_AI_FALLBACK_MODEL     required for `openai`; defaults to claude-opus-5 for `anthropic`.
 *   MFARM_AI_FALLBACK_MAX_OUTPUT_TOKENS  optional, as for the primary.
 *
 * A different VENDOR is the useful kind: a second key on the same provider shares its outage, and on
 * a free tier usually its allowance too.
 */
export interface AiSlotConfig extends AiProviderConfig {
  model: string;
}

export function aiFallbackConfig(env: Env = process.env): AiSlotConfig | null {
  const apiKey = (env.MFARM_AI_FALLBACK_API_KEY ?? '').trim();
  if (!apiKey) return null;
  const provider = (env.MFARM_AI_FALLBACK_PROVIDER ?? '').trim().toLowerCase() || 'anthropic';
  // Vertex is the primary's provider only: it has no key, and one VM has one service account.
  if (!(AI_PROVIDERS as readonly string[]).includes(provider) || provider === 'vertex') return null;
  const model = (env.MFARM_AI_FALLBACK_MODEL ?? '').trim() || (provider === 'anthropic' ? 'claude-opus-5' : '');
  if (!model) return null;
  const maxOutputTokens = positiveInt(env.MFARM_AI_FALLBACK_MAX_OUTPUT_TOKENS);
  return {
    provider: provider as AiProvider, apiKey, baseUrl: (env.MFARM_AI_FALLBACK_BASE_URL ?? '').trim() || null, model,
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
  };
}

/** One provider the farm may use: its place in the order, the model it is asked for, and how to call it. */
export interface ModelSlot {
  slot: ProviderSlot;
  model: string;
  /** Asked for when a call wants the `strong` tier; absent, the slot answers with `model`. */
  strongModel?: string | null;
  /** "openai via api.groq.com qwen/qwen3.8-27b" — what an operator configured, in one line. */
  label: string;
  call: Model;
  /** The same provider with no retries — a probe must answer "is it back?" in one request. */
  probe: Model;
}

function slotOf(slot: ProviderSlot, cfg: AiProviderConfig, model: string, strongModel: string | null): ModelSlot {
  const via = cfg.vertex
    ? ` ${cfg.vertex.project ?? '(this VM\'s project)'}/${cfg.vertex.location}${cfg.baseUrl ? ` via ${new URL(vertexHost(cfg.vertex)).host}` : ''}`
    : cfg.baseUrl ? ` via ${new URL(cfg.baseUrl).host}` : '';
  return {
    slot, model, strongModel, label: `${cfg.provider}${via} ${model}${strongModel ? ` (strong: ${strongModel})` : ''}`,
    call: buildModel(cfg), probe: buildModel(cfg, NO_RETRY),
  };
}

/** The providers this farm is configured with, primary first. Empty when AI is off. */
export function configuredSlots(env: Env = process.env): ModelSlot[] {
  const primary = aiProviderConfig(env);
  if (!primary) return [];
  const slots = [slotOf('primary', primary, aiModelId(env), aiStrongModelId(env))];
  const fallback = aiFallbackConfig(env);
  if (fallback) slots.push(slotOf('fallback', fallback, fallback.model, (env.MFARM_AI_FALLBACK_STRONG_MODEL ?? '').trim() || null));
  return slots;
}

/**
 * THE MODEL THE AGENT AND DIAGNOSIS ACTUALLY CALL: the first provider that is usable, recording what
 * each call taught about it (health.ts). A provider known to be down or limited is skipped WITHOUT
 * being contacted; when none is usable, `ModelUnavailableError` says why and until when — at once,
 * rather than after the run has taken a device.
 *
 * The agent names the model it wants; each provider is asked for ITS OWN model instead, and every
 * step records the model that answered (agent.ts), so a run half-served by the fallback says so.
 */
export function resilientModel(slots: ModelSlot[]): Model {
  return async (params, opts) => {
    for (const s of slots) {
      if (!modelUsable(s.slot)) continue;
      try {
        const model = opts?.tier === 'strong' && s.strongModel ? s.strongModel : s.model;
        const message = await s.call({ ...params, model });
        recordModelOk(s.slot);
        return message;
      } catch (err) {
        // Null: the REQUEST's own fault (a schema, a size). Another provider would refuse it too, and
        // it says nothing about this one — so it is neither recorded nor retried elsewhere.
        if (!recordModelFailure(s.slot, err)) throw err;
      }
    }
    throw modelUnavailable(slots);
  };
}

/** Why no provider can serve, from the primary's side, and the earliest time one is worth trying. */
export function modelUnavailable(slots: ModelSlot[]): ModelUnavailableError {
  const primary = providerHealth('primary');
  const retryAt = slots.map((s) => providerHealth(s.slot).retryAt)
    .filter((t): t is number => t !== null).sort((a, b) => a - b)[0] ?? null;
  const parts = [primary.reason ?? 'The AI model is unavailable.'];
  const fallback = slots.find((s) => s.slot === 'fallback');
  if (fallback) {
    const fb = providerHealth('fallback');
    if (fb.reason) parts.push(`The fallback is unavailable too: ${fb.reason}`);
  }
  // Machine-readable on purpose: the console turns it into a clock time in the reader's zone.
  if (retryAt) parts.push(`It can be tried again at ${new Date(retryAt).toISOString()}.`);
  if (primary.detail) parts.push(`(${primary.detail.slice(0, 300)})`);
  return new ModelUnavailableError(parts.join(' '), retryAt);
}

const lastProbeAt = new Map<ProviderSlot, number>();
/** A half-open provider is probed at most this often, however many callers ask. */
export const PROBE_EVERY_MS = 30_000;

/**
 * GO / NO-GO FOR SOMETHING ABOUT TO TAKE A DEVICE. True at once for a provider that last worked (or
 * was never tried); for one only let back in by the clock, one tiny request decides — so a provider
 * that is still down costs a request, never a device. False when nothing can serve.
 */
export async function ensureModelReady(slots: ModelSlot[], now = Date.now()): Promise<boolean> {
  for (const s of slots) {
    if (!modelUsable(s.slot, now)) continue;
    if (!modelHalfOpen(s.slot, now)) return true;
    if ((lastProbeAt.get(s.slot) ?? -Infinity) > now - PROBE_EVERY_MS) continue;
    lastProbeAt.set(s.slot, now);
    try {
      await s.probe({ model: s.model, max_tokens: 8, messages: [{ role: 'user', content: 'Reply with OK.' }] });
      recordModelOk(s.slot, now);
      return true;
    } catch (err) {
      // A probe the provider ANSWERED with a request error still proves it is reachable.
      if (!recordModelFailure(s.slot, err, now)) {
        recordModelOk(s.slot, now);
        return true;
      }
    }
  }
  return false;
}

/**
 * ONE PROBE PER PROVIDER AS THE PROCESS STARTS (D130). A provider never tried reads `unknown`, which
 * readiness and the runner treat as usable — so after a deploy the FIRST run took a device and only
 * then learned the farm's model was refused (a Vertex project without the API or the role, a key
 * typed wrong). Asked once at boot, an eight-token request, the console says why before anyone
 * presses Run. What each answered, for the boot log.
 */
export async function probeSlotsAtStart(slots: ModelSlot[], now = Date.now()): Promise<string[]> {
  const out: string[] = [];
  for (const s of slots) {
    try {
      await s.probe({ model: s.model, max_tokens: 8, messages: [{ role: 'user', content: 'Reply with OK.' }] });
      recordModelOk(s.slot, now);
      out.push(`${s.slot} ${s.label}: answered`);
    } catch (err) {
      const h = recordModelFailure(s.slot, err, now);
      if (!h) recordModelOk(s.slot, now); // refused the REQUEST: the provider is there
      out.push(`${s.slot} ${s.label}: ${h ? `${h.state} — ${h.reason} ${(h.detail ?? '').slice(0, 200)}` : 'answered (refused the probe itself)'}`);
    }
  }
  return out;
}

/** Tests only: forget when each slot was last probed. */
export function resetProbes(): void {
  lastProbeAt.clear();
}

// ---------------------------------------------------------------- anthropic

/** An SDK failure as a `ModelError`: its status, and the provider's own retry hint. */
function fromAnthropicError(err: unknown): ModelError {
  if (err instanceof Anthropic.APIError) {
    const status = typeof err.status === 'number' ? err.status : null;
    const headers = err.headers as { get?(n: string): string | null } | undefined;
    const hint = headers?.get ? retryAfterMs({ headers: { get: (n) => headers.get!(n) } }, '') : null;
    return new ModelError(err.message, { status, retryAfterMs: hint, body: err.message });
  }
  return new ModelError((err as Error)?.message ?? String(err), { status: null });
}

function anthropicModel(cfg: AiProviderConfig, retry?: RetryPolicy): Model {
  const client = new Anthropic({
    apiKey: cfg.apiKey,
    ...(cfg.baseUrl ? { baseURL: cfg.baseUrl } : {}),
    // The SDK retries 429 and 5xx itself; a probe must not.
    ...(retry?.maxAttempts === 1 ? { maxRetries: 0 } : {}),
  });
  // Server-side refusal fallback is Anthropic's own feature; a compatible gateway may reject the beta.
  const create: Model = cfg.baseUrl
    ? (params) => client.beta.messages.create(params)
    : (params) => client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
  const cap = cfg.maxOutputTokens;
  return async (params) => {
    try {
      const fitted = forModel(params);
      return await create(cap && fitted.max_tokens > cap ? { ...fitted, max_tokens: cap } : fitted);
    } catch (err) {
      throw fromAnthropicError(err);
    }
  };
}

/**
 * WHAT THIS MODEL ACCEPTS. The loop asks every model for adaptive thinking and an `effort`; Claude
 * Haiku 4.5 — the cheap, fast model an acting call is meant for — refuses `effort` and takes thinking
 * only as a fixed budget, so for it both are dropped (it answers without thinking, which is the point
 * of a cheap acting call). A structured-output `format` is kept.
 */
export function forModel(params: Params): Params {
  if (!/^claude-haiku-4/.test(params.model)) return params;
  const { thinking: _thinking, output_config, ...rest } = params;
  const format = output_config?.format;
  return { ...rest, ...(format ? { output_config: { format } } : {}) } as Params;
}

// ---------------------------------------------------------------- openai-compatible

type Params = Parameters<Model>[0];
type Message = Awaited<ReturnType<Model>>;

type OaPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

interface OaResponse {
  id?: string;
  model?: string;
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | null;
      refusal?: string | null;
      tool_calls?: Array<{ id: string; type?: string; function: { name: string; arguments: string } }>;
    };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
}

/**
 * Translate one Messages request to Chat Completions and back. Only what agent.ts and diagnose.ts
 * send is mapped: a system prompt, ONE user turn of text and base64 images, strict tools with a
 * single tool call per turn, and an optional JSON-schema output. Anthropic-only knobs (adaptive
 * thinking, effort, cache_control) have no portable equivalent and are dropped, not guessed at.
 * A cap on the answer is sent only when one is KNOWN — `MFARM_AI_MAX_OUTPUT_TOKENS`, or what the
 * provider's own refusal taught (D54) — as `max_completion_tokens`, the name OpenAI and Groq use today.
 * Otherwise none: servers disagree on the name, and the step cap is what bounds a run's cost.
 */
export function toOpenAiRequest(params: Params, maxOutput: number | null = null): Record<string, unknown> {
  const system = typeof params.system === 'string'
    ? params.system
    : (params.system ?? []).map((b) => b.text).join('\n');
  const messages: Array<Record<string, unknown>> = system ? [{ role: 'system', content: system }] : [];
  for (const m of params.messages) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text' as const, text: m.content }] : m.content;
    const parts: OaPart[] = [];
    for (const b of blocks) {
      if (b.type === 'text') parts.push({ type: 'text', text: b.text });
      else if (b.type === 'image' && b.source.type === 'base64') {
        parts.push({ type: 'image_url', image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } });
      } else {
        throw new Error(`the openai provider cannot send a ${b.type} block`);
      }
    }
    messages.push({ role: m.role, content: parts });
  }

  const body: Record<string, unknown> = { model: params.model, messages };
  if (maxOutput) body.max_completion_tokens = Math.min(params.max_tokens ?? maxOutput, maxOutput);
  if (params.tools?.length) {
    body.tools = params.tools.map((t) => {
      if (!('input_schema' in t)) throw new Error('the openai provider supports only custom tools');
      return {
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.input_schema, ...(t.strict ? { strict: true } : {}) },
      };
    });
    body.tool_choice = 'auto';
    // Several actions in one call is how the agent saves calls (ADR-0046); the Messages flag says whether it may.
    const tc = params.tool_choice as { disable_parallel_tool_use?: boolean } | undefined;
    body.parallel_tool_calls = tc?.disable_parallel_tool_use !== true;
  }
  const format = params.output_config?.format;
  if (format?.type === 'json_schema') {
    body.response_format = { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: format.schema } };
  }
  return body;
}

export function fromOpenAiResponse(r: OaResponse, model: string): Message {
  const choice = r.choices?.[0];
  const msg = choice?.message ?? {};
  const content: Array<Record<string, unknown>> = [];
  if (msg.content) content.push({ type: 'text', text: msg.content, citations: null });
  for (const call of msg.tool_calls ?? []) {
    let input: unknown = {};
    try { input = JSON.parse(call.function.arguments || '{}'); } catch { /* the turn reads as no action */ continue; }
    content.push({ type: 'tool_use', id: call.id, name: call.function.name, input });
  }
  const refused = Boolean(msg.refusal) || choice?.finish_reason === 'content_filter';
  const stop = refused ? 'refusal'
    : content.some((b) => b.type === 'tool_use') ? 'tool_use'
    : choice?.finish_reason === 'length' ? 'max_tokens'
    : 'end_turn';
  // Chat Completions counts cached tokens INSIDE prompt_tokens; Messages counts them apart.
  const cached = r.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    id: r.id ?? '',
    type: 'message',
    role: 'assistant',
    model: r.model ?? model,
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: {
      input_tokens: Math.max(0, (r.usage?.prompt_tokens ?? 0) - cached),
      output_tokens: r.usage?.completion_tokens ?? 0,
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: 0,
    },
  } as unknown as Message;
}

/**
 * A 429 IS "SLOW DOWN", NOT "BROKEN". Free and low tiers (GitHub Models, Groq, Gemini free) answer
 * 429 on a per-minute cap several times a run; without a retry the run stopped as `model_error` on
 * its first busy minute and read as a product defect. The Anthropic SDK already retries these; this
 * gives the openai adapter the same manners.
 *
 * The waiting is BOUNDED BY THE DEVICE, not by patience: the runner's session has
 * `appium:newCommandTimeout: 300`, so a model call that waits too long loses the phone it was about
 * to drive. One wait is capped at `maxSingleWaitMs` and all waits at `maxTotalWaitMs`, well under
 * 300s. A server asking for longer than one wait (a daily cap says "come back in 6 hours") fails
 * now, with its number in the message, rather than holding a device for nothing.
 */
export interface RetryPolicy {
  baseMs: number;
  maxSingleWaitMs: number;
  maxTotalWaitMs: number;
  /** A hard stop on requests. Without it a zero-wait policy would re-send forever: 0 + 0 is never > 0. */
  maxAttempts?: number;
}
export const DEFAULT_RETRY: RetryPolicy = Object.freeze({ baseMs: 1_000, maxSingleWaitMs: 60_000, maxTotalWaitMs: 120_000 });
/** One request and its answer — what a probe needs. */
export const NO_RETRY: RetryPolicy = Object.freeze({ baseMs: 0, maxSingleWaitMs: 0, maxTotalWaitMs: 0, maxAttempts: 1 });

const RETRYABLE = (status: number) => status === 429 || status >= 500;

/** How long the server asked us to wait, in ms, or null when it did not say. */
export function retryAfterMs(res: { headers: { get(name: string): string | null } }, body: string, now = Date.now()): number | null {
  const h = res.headers.get('retry-after');
  if (h) {
    const secs = Number(h);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const at = Date.parse(h);
    if (Number.isFinite(at)) return Math.max(0, at - now);
  }
  // Gemini says it in the body: google.rpc.RetryInfo { "retryDelay": "37s" }.
  const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(body);
  return m ? Number(m[1]) * 1000 : null;
}

/**
 * A REFUSAL FOR SIZE, read from the provider's words once, here, so nothing downstream matches prose
 * (D54). Groq, 2026-09-27: 429 "Request too large for model `…` … on output tokens per minute (OTPM):
 * Limit 1000, Requested 1748". OpenAI words its input limit the same way ("… on tokens per min (TPM):
 * Limit 10000, Requested 12000").
 */
export function tooLargeOf(status: number, body: string): TooLarge | null {
  if ((status !== 429 && status !== 413) || !/request too large/i.test(body)) return null;
  const m = /Limit:?\s*(\d+),\s*Requested:?\s*(\d+)/i.exec(body);
  return { limit: m ? Number(m[1]) : null, requested: m ? Number(m[2]) : null, output: /output tokens|\bOTPM\b/i.test(body) };
}

/**
 * THE CAP SENT AFTER AN OUTPUT REFUSAL: half the tier's per-minute limit, so two steps fit in one
 * minute. Measured on the farm (48 steps of qwen/qwen3.8-27b, 2026-09-26): an answer is 60 tokens at
 * the median and 236 at the most, so 500 of a 1,000 limit never cuts one short.
 */
export const outputCapFor = (limit: number): number => Math.max(64, Math.floor(limit / 2));

/** Per endpoint and model, the cap a provider's refusal taught. In memory, like health.ts: one request re-learns it. */
const learnedOutputCaps = new Map<string, number>();

/**
 * Per endpoint and model: it could not write several tool calls in one answer. Found on the farm
 * 2026-09-27 (D56): asked for several actions a turn (ADR-0046), qwen3.8-27b on Groq wrote tool calls
 * Groq could not parse — `400 tool_use_failed` — and every run died on its second or sixth call.
 */
const noParallelTools = new Set<string>();

/** Tests only: forget what providers' refusals taught about tool calls. */
export function resetLearnedToolLimits(): void {
  noParallelTools.clear();
}

function openaiModel(cfg: AiProviderConfig, retry: RetryPolicy = DEFAULT_RETRY): Model {
  const url = `${(cfg.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '')}/chat/completions`;
  const host = new URL(url).host;
  return async (params) => {
    const capKey = `${url} ${params.model}`;
    const capNow = () => {
      const caps = [cfg.maxOutputTokens, learnedOutputCaps.get(capKey)].filter((n): n is number => typeof n === 'number' && n > 0);
      return caps.length ? Math.min(...caps) : null;
    };
    const build = () => {
      const r = toOpenAiRequest(params, capNow());
      if (r.tools && noParallelTools.has(capKey)) r.parallel_tool_calls = false;
      return r;
    };
    let request = build();
    let body = JSON.stringify(request);
    let waited = 0;
    let regenerated = false;
    let resized = 0;
    let toolRetries = 0;
    for (let attempt = 0; ; attempt++) {
      const last = attempt + 1 >= (retry.maxAttempts ?? Infinity);
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
          body,
          signal: AbortSignal.timeout(600_000),
        });
      } catch (err) {
        // No HTTP answer at all — DNS, a refused connection, the timeout. Retried like a 5xx, and said
        // as "did not answer" rather than surfacing as fetch's bare "fetch failed".
        const failure = `${host} did not answer: ${(err as Error).message}`;
        const wait = Math.min(retry.maxSingleWaitMs, retry.baseMs * 2 ** attempt);
        if (last || waited + wait > retry.maxTotalWaitMs) {
          throw new ModelError(`${failure} (after ${attempt + 1} attempt${attempt ? 's' : ''})`, { status: null });
        }
        noteModelRetry('openai', 'no_answer');
        waited += wait;
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      const text = await res.text();
      if (res.ok) return fromOpenAiResponse(JSON.parse(text) as OaResponse, params.model);
      const failure = `${res.status} from ${host}: ${text.slice(0, 300)}`;
      const big = tooLargeOf(res.status, text);
      if (big) {
        // The answer is ours to cap: learn the tier's limit and send the same call smaller, at once —
        // before any attempt or wait budget is consulted, so a probe (one attempt) learns it too. The
        // input is not ours to shrink here: that one fails.
        const cap = big.output && big.limit ? outputCapFor(big.limit) : null;
        const sent = request.max_completion_tokens as number | undefined;
        if (cap && resized < 2 && (sent === undefined || cap < sent)) {
          learnedOutputCaps.set(capKey, Math.min(learnedOutputCaps.get(capKey) ?? Infinity, cap));
          request = build();
          body = JSON.stringify(request);
          resized++;
          continue;
        }
        throw new ModelError(`${failure} (larger than this key's tier allows — no wait changes that)`,
          { status: res.status, body: text, tooLarge: big });
      }
      // A structured answer the server's own validator rejected (Groq: `json_validate_failed`). It is
      // the model's sampling, not the request: the same diagnosis parsed on 2 of 2 re-sends. Once.
      if (res.status === 400 && !regenerated && !last && request.response_format && /json_validate_failed/.test(text)) {
        regenerated = true;
        continue;
      }
      // A tool call the model WROTE but the server could not read (Groq: `tool_use_failed`) is the
      // model's sampling too. Asked again at once — twice at most — and with one tool call an answer:
      // several in one answer is what qwen on Groq could not write (D56), and it is remembered for
      // this model, so the next call does not fail first to find out.
      if (res.status === 400 && request.tools && toolRetries < 2 && !last && /tool_use_failed/.test(text)) {
        toolRetries++;
        if (request.parallel_tool_calls !== false) noParallelTools.add(capKey);
        request = build();
        body = JSON.stringify(request);
        continue;
      }
      const asked = retryAfterMs(res, text);
      if (!RETRYABLE(res.status)) throw new ModelError(failure, { status: res.status, retryAfterMs: asked, body: text });
      if (asked !== null && asked > retry.maxSingleWaitMs) {
        throw new ModelError(`${failure} (the provider asked to wait ${Math.ceil(asked / 1000)}s — longer than a device can be held idle)`,
          { status: res.status, retryAfterMs: asked, body: text });
      }
      const wait = asked ?? Math.min(retry.maxSingleWaitMs, retry.baseMs * 2 ** attempt);
      if (last || waited + wait > retry.maxTotalWaitMs) {
        throw new ModelError(`${failure} (still refused after ${attempt + 1} attempts and ${Math.round(waited / 1000)}s of waiting)`,
          { status: res.status, retryAfterMs: asked, body: text });
      }
      noteModelRetry('openai', res.status === 429 ? 'rate_limited' : 'server_error');
      waited += wait;
      await new Promise((r) => setTimeout(r, wait));
    }
  };
}
