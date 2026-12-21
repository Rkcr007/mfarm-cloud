# ADR-0061 — Vertex AI comes first, and the ledger is the trace

**Status:** Accepted · 2026-12-22 · no migration (the columns come with P0-6, #295) · records the
Arc plan's D-13 · settles [`ARC_REPO_MAP.md`](../ARC_REPO_MAP.md) §4 A4 and A5 · **amends
ADR-0044**: its single fallback provider becomes an ordered list · extends ADR-0043 §4's ledger to
missions

## Context

**Providers.** The AI line speaks two wire protocols, `anthropic` and `openai` (any
OpenAI-compatible endpoint). It has one optional fallback provider, behind ADR-0044's per-provider
circuit breaker and readiness check (`ai/provider.ts`, `health.ts`, `readiness.ts`). The plan wants
Vertex AI first, with Claude and Gemini served inside the farm's own GCP project, so that billing,
quotas and data controls stay in one place. The Anthropic API and the OpenAI API follow it.

**Tracing.** Every model call is already a row: `ai_steps` for a run's steps and `ai_diagnoses` for
an explained failure. Each row records the model that answered, its tokens and its price, and one
monthly budget reads both tables. No workspace depends on OpenTelemetry, `metrics.ts` has no
model-call series, and a row records no prompt version. (The `prompt_sha256` on a saved route hashes
the person's task, not MFARM's system prompt.) The plan named Langfuse for prompt versions and
traces. Langfuse is not a library: its self-hosted form brings stateful services of its own (in its
current version ClickHouse, Redis and an object store, next to Postgres; P0-6 confirms which). Each
would be one more thing to keep alive on the single control-plane machine. That is the cost
`DIRECTION.md` §4 gave for declining an S3 store.

**Cost.** Each AI line call is charged at list price times `AI_MARGIN` (3), because the line was
built to be sold. Arc is not sold (ADR-0055), and its success target is model and device cost per
mission under a budget. Measuring that against a marked-up price would make the number three times
wrong.

## Decision

1. **Provider order: Vertex AI, then the Anthropic API, then the OpenAI API.** This is ADR-0044's
   machinery with the list made longer, not a second system:
   - Vertex AI is a third protocol in `ai/provider.ts`;
   - the fallback becomes an ordered list;
   - each provider keeps its own circuit breaker;
   - readiness still answers for all of them at once;
   - every row records the model and provider that actually answered.
2. **Vertex AI signs in as the control plane's attached service account**, with a token from the
   metadata server as `infra/cloud.ts` already does. There is no key file. The IAM role it needs is
   the owner's change to make.
3. **The ledger is the trace.** Every model call is a ledger row that carries its `mission_id`, its
   stage and a **prompt version**: a hash of the system prompt and its template, distinct from the
   task's hash. From a mission, the rows join through its stages to its runs, their sessions and the
   hub's command log (ADR-0029). That chain answers "what happened, in what order, for how much",
   from the trigger down to each device command. P0-6 decides whether mission calls get a table
   beside `ai_steps` or widen it. Either way, the budget reads them all.
4. **Prometheus series for model calls**, by provider, model and stage: calls, failures, latency and
   tokens, next to the farm's existing metrics. Structured logs carry `org_id`, `mission_id` and
   `session_id`, and never a secret value or screen text.
5. **Langfuse only if P0-6's ADR names a question these rows cannot answer.** The same goes for
   OpenTelemetry: it arrives when something needs a span the rows cannot give.
6. **A mission's cost is shown at the provider's price**, from the tokens on its rows, plus device
   time at the host's rate (ADR-0035, ADR-0039). The AI line's margin stays where it is, on AI runs
   (ADR-0043 §4).
7. **Each mission has a budget, checked before every call**, as a run's step cap is. A mission that
   reaches it ends its stage with what it has and the category *budget*, which is never retried
   (ADR-0058 §5).
8. **Redaction comes before any call.** Named secrets already never reach a model (ADR-0045).
   One-time codes, card numbers and personal data are masked in text and painted over in
   screenshots before a call, in the same two places (`ai/secrets.ts`, `ai/png-cover.ts`). P0-6
   extends both. A one-time code never appears in a prompt, a row or a log.
9. **For reproducibility:** each row stores the model, the prompt version and a hash of the inputs,
   with temperature 0 where the provider allows it.

## Consequences

- Vertex AI needs the owner to grant one IAM role in `mfarm-cloud`, and model access enabled for
  the project. Claude on Vertex AI is offered in a limited set of regions, so a call may be served
  outside `asia-south1`. P0-6 records where.
- A third provider makes readiness and the console's "model" line list more than two providers. That
  is ADR-0044's code with a longer list.
- A trace is a SQL join, not a timeline in a vendor's interface. The mission page (P1-2) is where it
  is drawn.
- Two prices exist for one kind of call: the AI line's at its margin, and a mission's at the
  provider's price. Each page says which one it shows.

## Alternatives considered

**Langfuse from the start.** It brings several services to keep alive, before anyone has asked a
question the ledger cannot answer. Langfuse Cloud would send prompts and screenshots of a staging
app to a third party.

**OpenTelemetry everywhere now.** It needs a collector and a store this farm does not have. The ids
already join the rows that matter.

**A model gateway such as LiteLLM.** One more process that sits between the API and every model, to
do what ADR-0044's circuit breakers already do in-process.

**Pricing missions with the margin.** The cost target would read three times high, and the number
would measure the price list, not the work.
