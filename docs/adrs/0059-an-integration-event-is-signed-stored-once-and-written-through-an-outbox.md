# ADR-0059 — an integration event is signed and stored once, and every write goes through an outbox

**Status:** Accepted · 2026-12-22 · no migration (the tables come with P1-12, #298) · records the
Arc plan's integration model (D-11) · settles [`ARC_REPO_MAP.md`](../ARC_REPO_MAP.md) §4 A7 and A8 ·
extends ADR-0045 to a second kind of sealed value, and leaves its promise unchanged · keeps
ADR-0006's single ingress

## Context

Arc's version 1 talks to three tools:

- **Linear** starts a mission when a ticket moves to Ready for QA, and receives verdict comments and
  approved bugs.
- **GitHub** starts a plan-only check on a pull request, and receives the check.
- **Slack** carries a thread per mission and the approval buttons.

So events come in, and writes go out to someone else's system.

Both directions fail in familiar ways. A provider delivers the same event twice, or an unsigned
request claims to be one. A write that succeeded is retried, and the comment appears twice. Or the
API restarts between the database change and the write, and the write never happens.

The reference material put a GCP load balancer with Cloud Armor in front of an inbound gateway, and
kept the tools' tokens as named secrets. A load balancer is a new paid resource, and this farm has
one ingress: Caddy on the control plane (ADR-0006). A named secret is a value that is typed into a
device and **never read back by anyone** (ADR-0045). A Slack or Linear token has to be read by server
code on every call.

There are no webhooks here today, in either direction. The only Slack in the repository is
Alertmanager's receiver.

## Decision

1. **Webhooks arrive at the API behind the existing Caddy**, one route per provider under
   `/v1/integrations/`. No load balancer and no Cloud Armor.
2. **The signature is checked before anything else.** It is computed over the raw body with the
   provider's scheme (GitHub's `X-Hub-Signature-256`, Linear's `Linear-Signature`) and compared in
   constant time. The delivery's timestamp is checked too, where the provider sends one. A request
   that fails gets a 401 and is not parsed, stored or logged with its body. The routes sit under the
   API's rate limiter, with a limit set above each provider's own retry rate.
3. **An event is stored once, keyed by the provider's delivery id.** The raw event is written under
   a unique (provider, delivery id), and a repeat delivery is acknowledged and does nothing. The
   route answers as soon as the row is written. Deciding which mission an event starts happens later,
   from the stored row, in a loop (ADR-0058), never inside the request.
4. **Slack uses Socket Mode**, an outbound connection from the control plane, so it needs no inbound
   endpoint. Its events go into the same store and are deduplicated by envelope id.
5. **Every write to an external tool is an outbox row.** The row is committed in the same transaction
   as the change that causes it, and a sender loop delivers it with backoff and a rate limit per
   provider:
   - each row has a deduplication key: mission, stage and target;
   - after a successful write, the provider's own id for what it created is stored on the row;
   - before any retry, the sender looks for that id, so a retried comment never posts twice;
   - a row that keeps failing is marked dead and raises an alert (P1-10).
6. **Integration credentials have their own table, sealed by the same vault.** They use
   `ai/vault.ts`, with additional data that no task secret's name can take, so neither kind of value
   opens as the other. They are readable only inside the integration module. No route returns one:
   the console shows that a tool is connected, by whom, and when. Named secrets keep ADR-0045's
   promise unchanged: typed into a device, read by no one.
7. **Outbound calls go only to the allowlisted hosts of connected providers.** No URL that arrives in
   an event, a ticket or a screen is ever fetched.
8. **Each tool is connected with the narrowest scopes it needs.** Linear is installed as its own app
   user, never with admin. GitHub is an App with short-lived installation tokens. Slack's bot is
   limited to the channels it is invited to. P1-4, P1-5 and P1-11 list the exact scopes.

## Consequences

- Inbound events need the farm reachable, and it is (`farm.mfarm.app`). While the API is down, a
  provider that does not resend loses events. GitHub does not resend a failed delivery by itself, so
  P1-12 includes catching up on failed deliveries after downtime.
- Rotating the farm's signing key makes every integration credential unreadable, as it does every
  named secret (ADR-0045 §3). Each tool then has to be connected again. The console says which.
- External writes are delayed by at most one turn of the sender loop, and in exchange they cannot be
  lost or doubled.
- A dead outbox row is a visible failure with its reason, not a comment that silently never appeared.

## Alternatives considered

**A load balancer with Cloud Armor.** A new paid resource and a second way in. Signature checks and
the existing rate limiter already turn away requests that are not from the provider.

**Integration tokens as named secrets.** That breaks ADR-0045's promise that a named secret is read
by no one, and an org could see its Slack token offered as a placeholder in a task.

**GCP Secret Manager for the tokens.** Workable and cheap. It adds a new dependency, an IAM grant and
a network call to every outbound write, to hold what the existing vault already seals with the same
algorithm.

**Calling the tool directly when the state changes.** It is simpler, and it is how a comment gets
posted twice or never.
