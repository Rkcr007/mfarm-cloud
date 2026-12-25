# ADR-0071 — the farm's model is Gemini on Vertex AI, signed in as the VM

**Status:** Accepted · 2026-12-25 · no migration · settles #397 (which model, who pays) · Arc P0-6 (#295) · builds on ADR-0043, ADR-0044, ADR-0046, ADR-0067

## Context

Since the farm moved to the `mfarm-cloud` project (2026-12-04) it has had no model at all. Every
model-driven AI feature answered `503`. Everything built since (AI Explore E0–E5, missions, bug
drafts, the benchmark gate) was tested only against a scripted fake model. The last real runs were on
Groq's free tier, in the old project, which covers about one persona a day (#397).

The owner chose **Vertex AI (Gemini)**, billed to the `mfarm-cloud` project's trial credits. The trial
ends about 2027-03-04; after that the bill is the owner's decision.

Three things had to be decided with it:

- **how the farm signs in.** The existing providers take a key in `deploy/.env`.
- **which wire protocol.** Vertex serves Gemini on its own `generateContent` API, and also through an
  OpenAI-compatible endpoint that the `openai` adapter could have used unchanged.
- **which model, and at what price.** `pricing.ts` bills a model it does not know as
  `claude-sonnet-5`.

## Decision

**1. No key: the control plane signs in as its own service account.** `MFARM_AI_PROVIDER=vertex`
asks the GCE metadata server (`169.254.169.254`, which a container on the VM reaches) for the VM's
OAuth token, caches it until a minute before it expires, and asks again once on a `401`. The project
is the VM's own unless `MFARM_AI_VERTEX_PROJECT` names another. So there is nothing secret in the
repository or in `deploy/.env`, nothing to rotate, and nothing for an agent to read. The access is
granted and taken away in IAM: `roles/aiplatform.user` on `mfarm-cp@mfarm-cloud.iam.gserviceaccount.com`,
the Vertex AI API on in the project, and the `cloud-platform` scope on the VM (it already has it).
`MFARM_AI_API_KEY`, for this provider, is an access token, for a smoke test from a laptop; it is never
refreshed.

**2. Vertex's own API, translated at the boundary** (`ai/vertex.ts`), like the `openai` adapter.
The agent and the diagnosis keep speaking the Messages shape. Mapped: a system prompt, one user turn
of text and base64 images, tools as JSON Schema (`parametersJsonSchema`), a JSON-schema answer
(`responseJsonSchema`), the plan's `effort` as Gemini 3's thinking level (low, medium, high). A single
turn means no thought signatures to carry. The answer's usage is mapped so the ledger stays right:
cached input apart, and thinking tokens counted as output, as Google bills them.

**3. The same manners as the other adapters.** `429` and `5xx` are retried with backoff, honouring
Google's `RetryInfo`, inside the device's 300-second idle budget (ADR-0044). An output ceiling named
in a refusal is learnt and the call sent again under it (D54's rule in Vertex's words). A model that
refuses a thinking level is asked again without one, and remembered. A function call Gemini wrote but
could not parse (`MALFORMED_FUNCTION_CALL`) is asked again, twice at most. An input too large is the
request's fault and does not mark the provider down.

**4. The default model is `gemini-3.8-flash` on the `global` endpoint.** It takes images and tools,
answers fast, and costs $1.50 / $7.50 per million tokens in / out from 2027-01-01 ($0.75 / $3.75
introductory until 2026-12-31; `pricing.ts` lists the 2027 price). One acting step of about 3,000
tokens in and 300 out is about ₹0.6 at Google's price, ₹1.8 billed. `MFARM_AI_STRONG_MODEL` can name a
Pro model for Pro plans; none is set by default. The Gemini models Vertex lists are in `pricing.ts`.

**5. Vertex is the default on the farm.** `docker-compose.prod.yml` sets `MFARM_AI_PROVIDER` to
`vertex` unless `.env` names another. Every remaining step is cloud-side and the owner's.

**6. The API probes its provider once at start (D130).** A provider never tried reads as usable, so
the first run after a deploy took a device before learning the model was refused. An eight-token
probe at boot puts Google's reason on the readiness strip before anyone presses Run.

**7. A retry is a traced fact.** `mfarm_ai_model_retries_total{provider,reason}` counts every
request sent again inside one call, so a slow `model_ms` (ADR-0067) can be told apart from a
provider's queue.

## Rejected

- **A service-account key file.** A secret on disk to rotate and to keep out of a public repository,
  for a VM that can already prove who it is.
- **Vertex's OpenAI-compatible endpoint through the `openai` adapter.** Less code, but it hides
  Gemini's finish reasons (a malformed call, a safety stop), its thinking tokens and its retry hints,
  and the `openai` adapter would still need a token source.
- **The Gemini API (AI Studio) with a key.** A key to hold again, and in September an AI Studio key on
  this account answered 402 and 404 for every model (prepaid credit spent). Vertex bills the project's
  trial credits.
- **Vertex as the fallback provider.** One VM has one service account; a fallback is useful only
  from another vendor. It is refused at boot.
- **Pricing at the introductory rate.** It ends six days after this decision. Billing high for six
  days is better than billing low after them.

## What this does not do

- **It has not been run against Google.** The Vertex AI API is not enabled in `mfarm-cloud`, and this
  laptop has no application-default credentials. Every behaviour above is tested against a fake
  metadata server and a fake Vertex endpoint (`ai-vertex.test.ts`). The first real call is
  `apps/api/scripts/vertex-smoke.mjs`, then `deploy/ai-first-run.mjs`.
- **Redaction** of one-time codes and personal data before a call stays #281's (ADR-0067).
- **After the trial**, the project needs a billing account, or AI stops with Google's own refusal on
  the readiness strip.
