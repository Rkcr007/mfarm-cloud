# MFARM — start here

**There are three documents. Everything else is reference under one of them.**

| | |
|---|---|
| **[STATUS.md](STATUS.md)** | What the product is, what works, what is left in priority order, and what it costs to run. **Open this first.** |
| **[DEFECTS.md](DEFECTS.md)** | Everything wrong with it, how each was found, and the rule for when one is closed. |
| **[DIRECTION.md](DIRECTION.md)** | What changed and why — every pivot, every decision and the alternative it rejected, the roads not taken, the invariants, and what hardware taught us that tests could not. |

---

### Why this page is now four lines

It used to be "the one curated page" and carried the status, the decisions and the roadmap together.
That made it the single most load-bearing file in the repo and the one most likely to be wrong: on
2026-09-06 it was found pinned thirteen days and sixteen migrations behind, listing four things as
pending that were already built and one library as unpublishable that had been on npm for a week.

Splitting it is not tidying. **Status decays weekly, decisions do not decay at all, and defects have
their own lifecycle** — keeping them in one document meant the parts that never change dragged the
part that changes constantly out of date, and nothing forced a re-read. Each of the three now has
one job and one reason to be edited.

The filename stays because a lot of things link to it.

---

### The rest, and where it sits

- **Operating it** — [START_HERE.md](START_HERE.md) (closed laptop → a device you can tap),
  [RUNBOOK.md](RUNBOOK.md) (start, ship, stop), [DOMAIN_PLAN.md](DOMAIN_PLAN.md).
- **Using it** — [EXECUTION_MODEL.md](EXECUTION_MODEL.md) (how a suite actually runs),
  [ci.md](ci.md), [RENDER_BASELINE.md](RENDER_BASELINE.md) (what SwiftShader can and cannot test),
  [../examples/medishop-suite/README.md](../examples/medishop-suite/README.md), and
  [../examples/java-testng/README.md](../examples/java-testng/README.md) for a Java/TestNG/Cucumber
  suite moving off LambdaTest.
- **Building on it** — [AGENT_BUILD_PLAN.md](AGENT_BUILD_PLAN.md),
  [PHYSICAL_DEVICES.md](PHYSICAL_DEVICES.md), [adrs/](adrs/) (75 decisions; there is no 0013 —
  [0039](adrs/0039-a-failure-is-read-against-its-own-history.md) is a failing test's run history and
  what a run cost; a phone's live view relays through the control plane —
  [0047](adrs/0047-the-media-relay-lives-on-the-control-plane.md) — and its stream follows the
  viewer's link — [0048](adrs/0048-a-phones-stream-follows-its-viewers-link.md); SSH reaches the
  farm through IAP and the device host holds no project credential —
  [0049](adrs/0049-ssh-reaches-the-farm-through-iap.md); a machine an org enrolled is not the
  farm's, so it has no rate, no alarm and no place in the rollup —
  [0050](adrs/0050-an-enrolled-host-is-not-the-farms.md); a retired host can be seen and put
  back — [0051](adrs/0051-a-retired-host-can-be-seen-and-put-back.md); a device that is gone can
  be forgotten — [0052](adrs/0052-a-device-can-be-forgotten.md); snapshots can be taken and
  deleted from the console —
  [0053](adrs/0053-snapshots-can-be-taken-and-deleted-from-the-console.md); a device host idle for an
  hour stops itself — [0054](adrs/0054-a-device-host-stops-itself-after-an-idle-hour.md); MFarm
  Arc's decisions, from what it is ([0055](adrs/0055-arc-is-in-house-public-and-staging-only.md))
  to its model providers and tracing
  ([0061](adrs/0061-vertex-ai-comes-first-and-the-ledger-is-the-trace.md))), and [AI_PRODUCT_LINE.md](AI_PRODUCT_LINE.md) — MFARM AI: the MCP server, AI runs,
  pricing, and the tracker of every AI capability
  ([0043](adrs/0043-mfarm-ai-is-an-agent-on-our-own-hub.md); nothing is started that cannot finish —
  [0044](adrs/0044-nothing-is-started-that-cannot-finish.md); a secret is named in a task, never written into
  it — [0045](adrs/0045-a-secret-is-named-never-written.md); the model writes a test once, the farm runs it —
  [0046](adrs/0046-the-model-writes-the-test-once.md)), and [ARC_REPO_MAP.md](ARC_REPO_MAP.md) —
  MFarm Arc, the mission programme, mapped onto this code: what exists, what it adds, and where its
  plan meets an accepted ADR.
- **The record** — [../HANDOFF.md](../HANDOFF.md), the numbered session log. **Trust its dated
  entries over its summary sections:** the entries have held up under two audits, the summaries have
  been found carrying seventeen and then twelve stale claims.
- **Historical** — [MVP_PLAN.md](MVP_PLAN.md), [E2E_MVP_PLAN.md](E2E_MVP_PLAN.md), and the two
  `product_guide` files at the repo root. Read for reasoning, not for current truth.
