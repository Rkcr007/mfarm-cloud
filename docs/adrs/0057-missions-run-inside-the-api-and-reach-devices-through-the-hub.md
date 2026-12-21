# ADR-0057 — missions run inside the API, and reach devices only through the hub

**Status:** Accepted · 2026-12-22 · no migration · records the Arc plan's D-02 and D-05 · settles
[`ARC_REPO_MAP.md`](../ARC_REPO_MAP.md) §4 A1 and A2 · extends ADR-0043 · keeps ADR-0003, ADR-0004,
ADR-0011 and ADR-0029 as they are

## Context

Arc's reference material was written before anyone read this repository. It puts missions and the
explorer in a new Python `ai-worker`, next to separate `api` and `control` services, a Go `hostd`
and a gRPC tunnel. It also has every device host ship mobilecli, with mobile-mcp as the agents' tool
layer.

None of that exists here, and part of it was rejected before. ADR-0043 rebuilt MFARM AI natively, as
one runtime inside the API that drives devices through the hub, and turned down a second runtime.
The hub is where a session's lease and fence are checked, where the device host's gateway verifies
a signed grant on every hop (ADR-0004, ADR-0011), and where every forwarded command is written down
(ADR-0029). A tool that reaches a device by any other path, such as `adb` on the host or a second
server next to Appium, skips all three. It also advertises a capability no supervisor watches
(ADR-0003).

The plan itself took the TypeScript side (D-02, D-05) and left two questions open. Does the explorer
bake-off (P0-4) justify a second runtime? Does the tool-layer bake-off (P0-3) justify a path around
the hub?

## Decision

1. **Missions, the test catalogue, approvals, the action policy and the integrations are modules in
   `apps/api`.** They share the database and its row-level security, the readiness check
   (ADR-0044), the ledger (ADR-0061), the vault (ADR-0045) and the hub. There is no Python
   `ai-worker`, and no separate `control` service, Go `hostd` or gRPC tunnel: the API, the agent in
   `workers/agent`, its tunnel and the CLI already do those jobs.
2. **A second process only for an explorer that exists only in another language, and only on these
   terms.** If P0-4 picks one, it runs as a **hub client**, the way `mfarm mcp` is one:
   - it gets a per-mission key that expires with the mission and is revoked when the mission ends
     (ADR-0043 §5);
   - it drives the device only through `/wd/hub`;
   - it gets no `adb`, no host shell and no database connection;
   - every model call it makes is counted in the ledger. An explorer whose calls cannot be counted is
     not adopted.
3. **Every agent action reaches a device through the hub.** That means the lease and its fence, the
   gateway's grant check and the hub's command record, with no exceptions for speed. This applies to
   MFARM's own engine, a P0-4 explorer, and any agent that comes through `mfarm mcp`.
4. **A tool-layer contender is adopted only if it clears four bars.** mobilecli with mobile-mcp, and
   agent-device, compete with the hub and `mfarm mcp` in P0-3. A contender is adopted only if it:
   - wins clearly on P0-3's measures (tree completeness, action latency at the 95th percentile, and
     an 8-hour soak);
   - runs behind the gateway's grant check;
   - records its commands as the hub does;
   - is supervised the way Appium is, so the host never advertises it while it is down.

   Two licence notes for that ADR: mobilecli is under FSL-1.1, which allows internal use; mobile-mcp
   sends telemetry unless it is turned off.
5. **The device host agent changes only for what P0-3 decides.** A lease held by a client that
   crashed already ends on its TTL through the reaper, and Arc relies on that rather than adding a
   second release path.

## Consequences

- One runtime and one deploy: Arc ships the way the API does now, and the control plane still runs
  one API process (ADR-0001).
- Mission code shares the API's event loop. Arc's heavy parts are model calls, which wait on the
  network, so they cost little CPU. Anything CPU-bound, such as image work on screenshots, has to stay
  as bounded as `ai/png-cover.ts` is now, or move off the request path.
- A restart of the API stops the stages it was running at that moment. ADR-0058 makes a stage
  durable, so the next process picks it up.
- Every agent action is in the hub's record. A mission's evidence, a share, flake history and a
  replay all read from the same place, whoever drove the device.

## Alternatives considered

**The reference material's Python `ai-worker`.** It is a second runtime and a second deploy. It
would need its own copies of provider health, readiness, the vault and the ledger, or a network API
to all four. ADR-0043 turned this down for the AI line, and nothing in Arc changes the reasons.

**mobilecli or mobile-mcp installed on every host, used directly.** Faster to wire up, but the
agent's actions would skip the fence, the grant and the command record, and an agent could act on a
device another session holds.

**A separate TypeScript service for missions.** It costs the same as the Python worker, apart from
the language. Nothing about a mission needs another process.
