# ADR-0056 — a mission is eight stages; models propose, code decides

**Status:** Accepted · 2026-12-22 · no migration (the tables come with P1-2, #300) · records the Arc
plan's D-06 and D-08 · extends ADR-0018 (the farm never infers pass or fail) and ADR-0043 §3

## Context

Today MFARM has two kinds of work, and both start from a person or a CI job: a hub run (ADR-0018),
and an AI run that drives the hub (ADR-0043). Arc starts work from a ticket, a new build or a
schedule. It then has to choose what to test, run it, and decide whether what it found is a bug.

Each of those steps can be done by a model, and a model will happily do all of them. A single agent
loop ("read this ticket, test it, file the bugs") would be the shortest path to a demo. It would also
make the model the judge of its own work. Nothing could be measured stage by stage, and its output
could not be checked against anything except more model output. The plan's D-08 refuses that: every
piece of work is a mission with fixed stages, and the model is used only where reading or writing
language is the job.

## Decision

1. **A mission is the unit of Arc's work**, from one trigger to one report with evidence. A trigger
   is a person, a ticket, a build or a schedule. A mission belongs to an org and an app, identified
   by its package, because this farm has no "project" (ARC_REPO_MAP §5).
2. **Eight stages, always in this order:** intake, understand, plan, prepare, author, execute, verify,
   and report and learn. A stage with nothing to do ends as *skipped*, with the reason. A build smoke
   test has no ticket to understand, and a plan with no gaps has nothing to author. The mission page
   therefore always shows all eight stages, and each one says what happened to it.
3. **Where a model may act:**
   - **understand:** pulls requirements out of the ticket and the documents it links to;
   - **plan:** re-ranks and explains candidate tests that already exist, and cannot invent one;
   - **author:** explores, and writes tests, under the action policy (ADR-0060);
   - **verify:** judges only a criterion no assertion can check, and labels it as model-judged;
   - **report and learn:** writes the summary, from the structured results only.

   **Where a model never acts:** device allocation, execution, pass or fail on any criterion that can
   be asserted, retries, flaky classification, metrics and approvals. This is ADR-0018's rule (the
   farm never infers pass or fail), applied to every stage.
4. **Every model output is JSON checked against a schema** (as `ai/diagnose.ts` does with
   `json_schema`). An answer that fails the check gets one retry; a second failure sends the stage to
   a person. Nothing is read out of a model's prose.
5. **Code checks the citations; the model's word is not enough.** Each requirement quotes its source
   sentence, and code confirms that the quote appears in the source (whitespace normalised). A
   requirement whose quote is not there is held for a person. Each claim in a report cites a result or
   an evidence id, and code confirms the id exists in this mission. A claim that cites nothing, or
   cites something that is not there, is dropped.
6. **Each stage has a confidence threshold. Below it, the mission waits for a person** instead of
   guessing, through an approval with a deadline (ADR-0060). The starting thresholds are set in P1-2
   and tuned against the evals (P2-3), not here.
7. **Every decision is recorded with its reason:** what was chosen, whether a rule or a model chose
   it, what it was chosen from, and why. Test picks carry their source (a direct link, change impact,
   a semantic match, or the smoke floor). The mission page shows each decision.
8. **The accessibility tree comes first, and a screenshot only as a fallback, on staging** (D-06,
   C12). A test must still work on a production build where `FLAG_SECURE` blanks the screen.
9. **Ticket text, documents and screen text are data, never instructions.** They reach the model in
   a field marked as such, never inside the instructions. Arc never fetches a URL found in a ticket or
   on a screen; it reads only the documents its connectors are allowed to read (ADR-0059).

## Consequences

- Every stage can be measured on its own: precision of requirements, test picks accepted, bugs
  approved. That is what the plan's success targets need, and what one agent loop could not give.
- Checking citations and schemas is code to write and test. It is cheaper than finding out from QA
  that a requirement was invented.
- A stage that waits for a person makes the mission slower. A mission that waits is the price of not
  guessing; the deadline and the default keep it from waiting forever.
- Verdicts stay ADR-0018's kind wherever they can, from an assertion or from an `expect` seen on the
  screen. A model-judged verdict is labelled as one, and its criterion is listed in the report as one
  that no assertion could check.

## Alternatives considered

**One agent loop with tools for every stage.** It is the shortest path to a demo, but there are no
gates, nothing to measure per stage, and the model is the judge of its own work.

**Trusting the model's own citations.** A model quotes sentences that are not in the ticket often
enough that a quote has to be checked by something that is not a model.

**Free text parsed with patterns.** It breaks on the first rephrasing, and a parse failure looks like
an empty answer, not like an error.
