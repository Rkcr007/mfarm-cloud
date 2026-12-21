# ADR-0055 — MFarm Arc is in-house, its code is public, and it tests only staging

**Status:** Accepted · 2026-12-22 · no migration · the first of MFarm Arc's decisions (P0-2, #291) ·
records the plan's D-01, D-03, D-04 and D-14 · settles [`ARC_REPO_MAP.md`](../ARC_REPO_MAP.md) §4 A3
and the scope half of A4

## Context

MFarm Arc runs **missions** around the farm: a ticket, a build or a schedule goes through eight stages
and ends in evidence and in bug drafts that a person approves (ADR-0056). Its plan was written for
one team's app, the pilot, and is kept outside this repository because it describes that app. The
repository is public, under MIT.

The plan's first decision (D-01) said Arc is "in-house only: not sold, not open source". Two parts
of that met things already true here:

- **"Not open source"** met a public repository. The owner's rule was to go private only if nothing
  broke, and on 2026-12-04 three things would (#321). GitHub Free gives a private repository about
  2,000 Actions minutes a month and then blocks usage; a merged PR here uses about 19 to 36, and
  September merged 179. A private action owned by a personal account can be used only by that
  account's repositories, so the pilot's CI could not use `action.yml`. And the farm fetches `main`
  without credentials.
- **"Not sold"** met an AI line built to be sold: each model call is charged at its list price times
  three (`AI_MARGIN` in `ai/pricing.ts`, ADR-0043 §4) against a monthly budget in rupees.

## Decision

1. **Arc is for in-house use and is not sold.** Arc adds no plan, price, invoice or customer-facing
   bill. What the AI line already bills stays as it is (ADR-0043 §4). Arc neither removes that nor
   builds on it: a mission's cost is measured at the provider's price (ADR-0061).
2. **Its code is public, under MIT, in this repository.** Arc code is written knowing anyone can read
   it, the action policy's rules and the prompts included. Nothing Arc relies on for safety depends on
   that text being secret.
3. **Pilot material never enters the repository**, its issues, its PRs or its commit messages. That
   covers the app's name, its builds, tickets, screens, accounts and domains. Golden tickets and eval
   sets (D-18) are kept outside the repository. Tests and examples use made-up values of the same
   shape, as every fixture here already must.
4. **Every new table is still a tenant table.** It has `org_id` referencing `orgs(id)`, row-level
   security, and an isolation test, although one team uses it. Keeping that costs nothing, because
   every existing table already works this way. Taking it out would make Arc's tables the only ones a
   definer function can leak across (DIRECTION.md §5).
5. **Arc runs on the existing deployment:** the `mfarm-cloud` project, with the control plane and
   the device host on separate machines (ADR-0006). Builds and evidence go in the control plane's
   existing stores. Workloads authenticate as the machine's attached service account, never with a
   key file. A new paid resource (GKE, Cloud SQL, a load balancer and the like) needs an ADR and the
   owner's yes first.
6. **Version 1 is Android only:** Cuttlefish devices, plus a physical Android phone through the
   outbound agent (ADR-0008). The plan named a Samsung; that handset has been quarantined since
   2026-08-29, and the phone that works is the OnePlus 8T (`PHYSICAL_DEVICES.md`). iOS waits until
   the plan's success targets have held for four weeks, and then needs an ADR.
7. **Arc tests only staging:** staging builds, staging backends, test accounts and test payment
   data. Nothing Arc runs is pointed at production. That is why the action policy may deny
   destructive and financial actions outright outside staging (ADR-0060).

## Consequences

- Anyone can read how Arc decides. The policy is tested code, so a reader learns its rules, not a
  way around them. Its decisions are enforced on the server.
- Golden sets and the pilot's tickets live outside the repository, so an eval run in CI (P2-3) has
  to fetch them from a private location with a credential. P2-3 decides where that is.
- If the minutes or the `action.yml` limit change, going private is a new ADR, not a setting. Nothing
  here assumes the repository stays public forever.
- The AI line's margin and budgets stay in the code. A later decision to stop selling the AI line
  would also be an ADR, and would remove them.

## Alternatives considered

**Make the repository private now.** It breaks the three things above, on the day the pilot's CI
would start using the farm.

**Keep Arc in a second, private repository.** Arc extends `apps/api` (ADR-0057). A second repository
would be a fork of the API, with two copies of the code to keep in step, and the same Actions limit.

**Drop `org_id` and row-level security from Arc's tables because one team uses them.** Arc's tables
would then be the only ones without the protection every other table has. A function written for one
of them could leak across orgs the day a second org signs in, and nothing would say so.
