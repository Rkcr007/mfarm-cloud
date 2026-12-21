# ADR-0060 — QA approves every bug, a PR check only advises, and a risky action waits for a person

**Status:** Accepted · 2026-12-22 · no migration (the tables come with P1-3, #301, and P1-6, #304) ·
records the Arc plan's D-09 and D-10 · settles [`ARC_REPO_MAP.md`](../ARC_REPO_MAP.md) §4 A9

## Context

Arc can do two things that people outside the farm will see: file a bug in the team's tracker, and
act on an app. A wrong bug costs QA time and trust. A wrong action on a staging app can delete a test
account, send a message, or move test money. Each risk needs a person in the loop until the numbers
say otherwise.

The plan built its action policy on "Pro's pre-action check". That check was never built:
`AI_PRODUCT_LINE.md` listed it under C3, and the code has none. Pro plans with checkpoints and
re-checks its verdict on a fresh screen. Nothing classifies, holds or refuses an action before it
reaches the device. The C3 row was corrected on 2026-12-04 (#322), and the policy is built from
scratch.

## Decision

1. **No bug reaches the tracker until a person approves it.** A drafted bug waits in an approval
   queue. **Approve** files it through the outbox (ADR-0059). **Reject** records a reason, which goes
   into the eval set (D-18). In version 1 there is no setting that turns this off. Filing bugs
   automatically waits until after Gate 2, and needs an ADR.
2. **A pull request check only advises.** It finishes as *neutral*, never *failure*, so it cannot
   block a merge even if someone marks it required. It lists the tests it would run and why, and uses
   no device time (P1-11). A blocking check also waits until after Gate 2, and needs an ADR.
3. **Plan approval stays on for ticket missions until QA has accepted at least 80% of test picks,**
   measured from the decisions (ADR-0056 §7). Then it becomes a per-app setting. The plan said
   "per project"; this farm scopes by app.
4. **Agents act at autonomy level 2, and nowhere higher, in version 1.** At level 2 an agent may read,
   navigate and type (secrets as placeholders, ADR-0045); a risky action waits for a person. Levels
   3 and 4 (acting unattended in a sandbox, and fully unattended) are not built.
5. **Every agent action gets a class before it runs.** The classes are read, navigate, input,
   input_secret, destructive, financial, external_comms, permissions, install, external_deep_link
   and network_change:
   - **rules classify first,** from the element's label, its resource id and the screen;
   - **a model may raise a class, never lower it;**
   - **an ambiguous action takes the higher class.**
6. **What happens to each class:**

   | Class | Outcome |
   |---|---|
   | read, navigate, input, input_secret | Allowed |
   | financial, destructive | Denied outside staging (ADR-0055 §7); on staging, waits for approval |
   | external_comms, permissions | Waits for approval |
   | install, external_deep_link, network_change | Denied: the farm installs the build itself, and deep links stay within the app's own schemes |
   | Anything unclassified | Denied |

7. **The policy is a TypeScript module with unit tests**, not OPA or Rego. It covers about thirty
   lines of rules, and it is tested in the same suite as everything it guards.
8. **An approval is a row with a deadline and a safe default:**
   - an action that times out is not taken, and the agent backtracks (15 minutes to start with);
   - a bug that times out is not filed, and stays in the queue;
   - every decision is audited: who decided, when, what was asked, and the rule that asked.

   The console and Slack show the same queue (P1-4, P1-6). A person can approve once, approve for
   the rest of this exploration, edit (a bug), or reject.
9. **Only a signed-in person can approve.** An API key, an automation key, and the mission itself
   cannot, so nothing approves its own request. Which people may approve, by role, comes with sign-in
   with GitHub (D-12).

## Consequences

- A mission that reaches a risky action with nobody around waits out the deadline and then
  backtracks. It is slower, and it never guesses. Unattended nightly runs mostly replay saved tests
  and routes (C13), which make no agent decisions.
- The approval rate and the reasons for rejection are the precision measure the plan's targets need
  (at least 70% of drafted bugs approved).
- The rules are public (ADR-0055), and their safety comes from enforcement on the server, not from
  keeping them secret.

## Alternatives considered

**OPA and Rego.** A second language and runtime for about thirty lines of rules, which are harder to
test next to the code they guard.

**Letting the model classify its own actions.** It is the party the policy exists to check. It may
raise a class, and that is all.

**Filing bugs automatically above a confidence threshold.** That trades QA's trust for speed before
there are any numbers to justify it. It waits for Gate 2.

**A blocking PR check.** Same reason. An advisory check earns its way to required, and doesn't start
there.
