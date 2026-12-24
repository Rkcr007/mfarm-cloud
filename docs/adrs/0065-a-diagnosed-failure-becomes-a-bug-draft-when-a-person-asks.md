# ADR-0065 — a diagnosed failure becomes a bug draft when a person asks

**Status:** Accepted · 2026-12-24 · migration 090 · carries MFarm Arc P1-6 (#304, "every failure
becomes one well-evidenced draft") past exploration findings · builds on ADR-0043 (failure diagnosis,
C8), ADR-0060 (no bug reaches a tracker until a person approves it) and E5.2 (bug drafts, migration
087)

## Context

E5.2 made an exploration's findings into bug drafts: one draft per problem, waiting in the approval
queue, filed in Linear when approved. P1-6 asks for more: a failure of any test should be able to
become a draft too, carrying its evidence, with repeats grouped.

A failed test is not a bug by itself. It might be a bug in the app, a test that went stale, or the
farm. MFARM already has the step that tells these apart. That is diagnosis (C8, ADR-0043): one
model call over the session's own evidence, answering whose problem it is (`app_bug`, `test_bug`,
`environment`, `unknown`). It runs only when a person asks for one, and costs a model call.

So there are two ways to draft from a failure:

- **Automatically**, whenever a failure is diagnosed `app_bug`. That would need every failure
  diagnosed, which means a model call per failure, paid for on every red run, and a model's verdict
  turning into a queue item with no person having looked.
- **When a person asks**, from a diagnosis they asked for and read. The person who reads "this is the
  app's bug" presses one button, and it joins the same queue as an exploration's drafts.

## Decision

1. **A person drafts a bug from a diagnosis, and only from one that says `app_bug`.** Use
   `POST /v1/ai/diagnoses/:id/draft`, or the console's "Draft a bug" on that diagnosis. A key cannot,
   because a person is the one who read it. A `test_bug`, `environment` or `unknown` verdict is
   refused, with the reason, since it is not the app's bug. Nothing drafts automatically. ADR-0060 §1
   still holds: the draft then waits for a person's Approve before anything is filed.
2. **The app is the session's build** (`sessions.app_build_id`). A session with no build recorded
   cannot be drafted, because a draft belongs to one app.
3. **One draft per failing test while it waits.** The failing test's identity is the draft's
   `failure_key`:
   - for an AI run, its saved test (`ai-test:<id>`);
   - otherwise the suite's first failed test name (`test:<name>`);
   - with neither, the session (`session:<id>`).

   A second diagnosis of the same failing test joins the draft while that draft still waits: it adds
   one occurrence and is listed under "seen". Once the draft is decided, the next one makes a new
   draft. The same diagnosis drafted twice returns the same draft.
4. **The evidence grade is `test_failed`**: a test's own assertion failed, which is code's word and
   not the model's. The diagnosis (its summary, evidence lines and suggested fix) is carried as the
   model's account, and labelled as the model's. The draft also keeps what an exploration's draft
   keeps: the session's recording and system log, and an AI run's steps.
5. **The same queue, the same filing.** Kind `bug` in `approvals`, the same Approve, Reject (with a
   reason), title edit and "already known" mark (088), and the same Linear filing through the outbox
   (#450).

## Consequences

- A team can send every kind of failure through one queue, without a model call per red run.
- The drafting is only as good as the diagnosis a person read. The person, not the farm, decides that
  it is the app's.
- Automatic drafting stays possible later: rule 1's button would become a rule. That waits for
  shadow mode's numbers (P2-1), measured on drafts like these.
