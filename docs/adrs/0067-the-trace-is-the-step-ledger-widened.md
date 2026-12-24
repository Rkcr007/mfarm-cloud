# ADR-0067 — the trace is the step ledger, widened

**Status:** Accepted · 2026-12-24 · migration 092 · settles ADR-0061 §3 and §5 · Arc P0-6 (#295)

## Context

ADR-0061 decided that the ledger is the trace. It left P0-6 two questions:

- whether a model call gets a table beside `ai_steps`, or `ai_steps` is widened;
- whether any question needs Langfuse.

Before this, a step recorded which model answered, its tokens, its price and how long it took
(migration 061). It did not record:

- **the model's own latency.** `duration_ms` of an acting step includes the action that followed: a
  tap, the wait for the screen, the next observation;
- **which prompt the model was given.** The `prompt_sha256` on a saved route hashes the person's
  task, not MFARM's system prompt;
- **a series a dashboard can read.** `metrics.ts` had no model-call series.

## Decision

**1. Widen `ai_steps`; no second table.** A model call is the step that carries its cost, as it
already is for billing. `ai_steps.model_ms` (migration 092) is the call's own latency, measured from
the request to the answer. It is set on that step only: null on the other steps of a parallel turn
and on rule and replay steps, so a run's sum is the time spent waiting on models. A second table
would duplicate the model, the tokens and the price, and the bill and the trace could then disagree.

**2. The prompt version is on the run.** `ai_runs.prompt_fingerprint` is `explorerFingerprint()`
(`ai/prompt-fingerprint.ts`): a hash of every system prompt, brief, tool schema and limit. It is the
hash `bench/baseline.json` keeps beside the benchmark score (E5.3). A run is driven by one process
from start to end (a restart interrupts it, `sweepInterrupted`), so all its calls had one prompt. A
run that called no model (a crawl's robot, a replayed route) has none.

**3. A fallback is told apart by the model that answered.** A call answered by neither the run's model
nor the farm's strong model is marked `fallback` (ADR-0044). The step's model is the one the
provider says answered (`servedBy`), so this needs nothing new.

**4. `GET /v1/ai/runs/:id/trace`.** It lists every model call of a run:

- the step and the model, and whether it was a fallback;
- tokens in, out, cache read and cache written;
- the price and the latency;
- the run's prompt version;
- totals.

It holds numbers only, never what the model said. The run page draws it as one line: calls, tokens,
cost, the wait, the models, and the prompt.

**5. Prometheus series, counted where the step is recorded** (ADR-0061 §4):

- `mfarm_ai_model_calls_total{model, outcome}`: `ok`, or `failed` when the run stopped on
  `model_error`;
- `mfarm_ai_model_call_seconds{model}`;
- `mfarm_ai_model_tokens_total{model, kind}`.

They are counted at the same place the ledger row is written, so the two cannot disagree on what
was called. Model ids are bounded by configuration and cut at 60 characters.

**6. No Langfuse.** These rows answer the questions P0-6 named:

- which model, which prompt, tokens, cost and latency of each call;
- which calls fell back;
- a mission's calls, through `ai_runs.mission_id`;
- the prompt a benchmark score was measured on.

None of them needs a timeline in a vendor's interface. ADR-0061 §5 stands: Langfuse comes when a
question these rows cannot answer is named.

## What this does not do

- **Vertex AI** (ADR-0061 §1, §2). It needs the owner's IAM grant and model access in `mfarm-cloud`.
- **Redaction of one-time codes and personal data on screen** (ADR-0061 §8). Named secrets are
  redacted (ADR-0045). Since #459 so is a card number the app shows (`ai/pii.ts`): masked to its last
  four in the element list and painted over in the run's screenshot, but only when it has a
  network's prefix and length and a valid Luhn digit. Since #460 a card number in a diagnosis's text
  is masked too, but a diagnosis's screenshot is sent as it was: a session keeps no element tree to
  say where to paint. What else to mask without blinding the model is a judgement the pilot app
  should inform (#281).
- **A hash of each call's inputs** (ADR-0061 §9). The screenshot's hash is already on the step; the
  element list and history are not hashed.
- **A diagnosis's model call** (`ai_diagnoses`) has its own row with its model and tokens, and is not in
  a run's trace.

## Consequences

- A same-named model served by another provider is not told apart from the primary. The provider's
  answer names the model, not the provider.
- Steps recorded before migration 092 have no latency. The trace says how many calls were timed
  (`timedCalls`).
