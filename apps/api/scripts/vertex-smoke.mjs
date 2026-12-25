#!/usr/bin/env node
/**
 * THE CONFIGURED MODEL, ASKED THREE REAL QUESTIONS (ADR-0071, #295). It uses the farm's own provider
 * code and environment, so it proves what the runner will do, not what a curl does:
 *
 *   1. a probe ("Reply with OK."), as readiness asks;
 *   2. one acting step: the agent's real tools and a screen described in text, expecting a tool call;
 *   3. a JSON answer to a schema, as a diagnosis asks.
 *
 * It prints, per question, the model that answered, how it stopped, its tokens, what it would bill and
 * how long it took; exit 0 only when all three answered as expected. It costs three small model calls.
 *
 * On the control plane, inside the running API (Vertex signs in as the VM; nothing else is needed):
 *   sudo docker exec mfarm-api-1 node --experimental-strip-types apps/api/scripts/vertex-smoke.mjs
 * From a laptop, with an access token instead of the metadata server:
 *   MFARM_AI_PROVIDER=vertex MFARM_AI_VERTEX_PROJECT=mfarm-cloud MFARM_AI_API_KEY=$(gcloud auth print-access-token) \
 *     node --experimental-strip-types apps/api/scripts/vertex-smoke.mjs
 */
import { AGENT_TOOLS } from '../src/ai/agent.ts';
import { configuredSlots } from '../src/ai/provider.ts';
import { callPriceInr, modelPrice } from '../src/ai/pricing.ts';

const SCREEN = [
  'TASK: Sign in to the app.',
  'SCREEN (Android, com.example.app/.LoginActivity):',
  '[0] TextView "Welcome back"',
  '[1] EditText "Email" (empty)',
  '[2] EditText "Password" (empty)',
  '[3] Button "Sign in"',
  'Choose your next action with a tool. The fields are empty; start with the email field.',
].join('\n');

const DIAGNOSIS = {
  type: 'object', additionalProperties: false, required: ['cause', 'confidence'],
  properties: { cause: { type: 'string' }, confidence: { type: 'string', enum: ['low', 'medium', 'high'] } },
};

export const QUESTIONS = [
  { name: 'probe', params: (m) => ({ model: m, max_tokens: 8, messages: [{ role: 'user', content: 'Reply with OK.' }] }), ok: () => true },
  {
    name: 'tool step',
    params: (m) => ({
      model: m, max_tokens: 16000, system: 'You test Android apps by calling exactly the tools given.',
      tools: AGENT_TOOLS, tool_choice: { type: 'auto', disable_parallel_tool_use: false },
      thinking: { type: 'adaptive' }, output_config: { effort: 'low' },
      messages: [{ role: 'user', content: [{ type: 'text', text: SCREEN }] }],
    }),
    ok: (msg) => msg.content.some((b) => b.type === 'tool_use'),
  },
  {
    name: 'json answer',
    params: (m) => ({
      model: m, max_tokens: 2000,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: DIAGNOSIS } },
      messages: [{ role: 'user', content: 'A test failed with "element not found: Sign in" right after the app showed a "Rate us" dialog. Diagnose.' }],
    }),
    ok: (msg) => {
      const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
      try { return typeof JSON.parse(text).cause === 'string'; } catch { return false; }
    },
  },
];

export async function smoke(slots, out = console.log) {
  if (!slots.length) {
    out('No model is configured: set MFARM_AI_PROVIDER (vertex needs nothing else on a GCE VM).');
    return false;
  }
  let allOk = true;
  for (const s of slots) {
    out(`${s.slot}: ${s.label}${modelPrice(s.model).known ? '' : ' (price unknown — billed as a guess; set MFARM_AI_PRICES)'}`);
    for (const q of QUESTIONS) {
      const t0 = Date.now();
      try {
        const msg = await s.call(q.params(s.model));
        const u = msg.usage;
        const usage = { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: 0 };
        const good = q.ok(msg);
        allOk &&= good;
        const said = msg.content.map((b) => (b.type === 'tool_use' ? `${b.name}(${JSON.stringify(b.input).slice(0, 80)})` : b.type === 'text' ? JSON.stringify(b.text.slice(0, 80)) : b.type)).join(' ');
        out(`  ${good ? 'PASS' : 'FAIL'} ${q.name}: ${msg.model} stop=${msg.stop_reason} in=${usage.input} cached=${usage.cacheRead} out=${usage.output} `
          + `₹${callPriceInr(msg.model, usage)} ${Date.now() - t0}ms — ${said || '(nothing)'}`);
      } catch (err) {
        allOk = false;
        out(`  FAIL ${q.name}: ${err?.message ?? err} (${Date.now() - t0}ms)`);
      }
    }
  }
  return allOk;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const ok = await smoke(configuredSlots());
  process.exit(ok ? 0 : 1);
}
