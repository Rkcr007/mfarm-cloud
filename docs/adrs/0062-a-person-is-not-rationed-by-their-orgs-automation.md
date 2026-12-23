# ADR-0062 — a signed-in person is not rationed by their org's automation

**Status:** Accepted · 2026-12-23 · no migration · fixes D81 · amends the limiter of ADR-0001 and
the "per-key rate limits" alternative of ADR-0034, which it does not reverse

## Context

The API allows 120 requests a minute per rate-limit key (`RATE_LIMIT_MAX`, `server.ts`). Since the
console's sign-in was added (660dcb3, 2026-08-19), a signed-in person was counted in the same key as
the org's API keys: `org:<id>`. No document gave a reason; the line sat beside the API key's and
matched it.

One console tab polls four lists every five seconds: 48 requests a minute on an idle Fleet page,
measured on the farm on 2026-12-23, and more on a cockpit or the AI pages. So the org's 120 was
shared by every member's every tab and every CI suite or script using one of the org's keys, and any
of them could spend it. When it was spent, every console of the org was refused until the window
reset, up to a minute.

D81 is what that looks like. On 2026-10-09 the Fleet row of a released phone said RESTORING, with no
Start button, while `GET /v1/devices` answered READY; switching routes did not help, because the
Fleet route fetches nothing itself and redraws what the poll last stored. The curl that read READY
was polling with the org's key from the same Mac.

Reproduced on the farm on 2026-12-23 (control plane at `e4dc618`), with a second client of the same
org asking for the device list 20 times a second: the device's reset finished at 06:20:54 by the
server's own record, the console's poll was refused eleven times running from 06:20:12, and the row
said "Resetting" with no Start until 06:21:07. Without the second client, the row followed the
device within one poll.

## Decision

1. **A signed-in person has a bucket of their own, inside their org:** `person:<org>:<user>`. Their
   tabs share it; their colleagues and the org's keys do not.
2. **Its size is `RATE_LIMIT_PERSON_MAX`**, by default 600 a minute or `RATE_LIMIT_MAX` if that is
   higher. 600 holds a person's three busy tabs; the floor means no person is ever given less than
   the org's automation, and leaves every test that raises `RATE_LIMIT_MAX` as it was.
3. **Automation keeps the org's bucket** (`org:<id>`, 120 by default), so a CI fleet behind one NAT is
   still one customer, and minting another key still buys nothing.
4. **Device hosts and unauthenticated callers are unchanged** (`host:<id>`, `ip:<address>`).

One store, two kinds of key: `@fastify/rate-limit` 11 takes `max` as a function of the key, so this
is not the second in-memory structure ADR-0034 declined to build, and it moves to Redis with the
rest (ADR-0001's gate) unchanged.

The console's half, from the same run: a refusal is said as one, with the farm's `Retry-After`,
never as "Lost the connection to the farm" (D120); a poll turn draws what did arrive when one of its
requests was refused; and the bring-up screen and the session read survive a refusal instead of
stopping for good or calling the session gone (D121).

## Consequences

- A CI suite on the org's key can no longer leave its people's consoles stale, and a person's open
  tabs can no longer slow the suite. Each was the other's problem, invisibly.
- An org's total ceiling rises: 120 for automation plus up to 600 for each signed-in member. A
  member is authenticated with a password, can do only what the console does, and was already
  allowed to start sessions; the limiter exists to stop runaway clients and guessing, and both are
  still limited.
- A script that signs in as a person instead of using a key gets the person's budget. That is the
  same trade ADR-0034 made when it put the key's purpose in its scope: the credential says what it
  is for.

## Alternatives considered

**Raise `RATE_LIMIT_MAX`.** Moves the cliff without removing it: the bucket is still shared, and a
suite that grows with it starves the consoles again.

**One combined poll endpoint.** Would cut a tab's cost by three quarters, and is worth doing on its
own, but it is a new API surface for every screen; it narrows the window D81 needs without closing
it.

**A bucket per API key.** ADR-0034's alternative. Not needed for D81, and it would let an org buy
budget by minting keys.

**Exempting the console.** Leaves a signed-in client unlimited, which is the one thing a limiter is
for.

## Verification

- `http.test.ts`, "a person is not rationed by their org's automation (D81)": with the org at 3 and a
  person at 5, the key's fourth request is refused and the member is answered; five console requests
  leave the key answered; a person is refused at their sixth, and a colleague is not. Putting the
  person back in `org:<id>` fails all four.
- `console-screens.test.ts`, "a console the farm turns away for a moment": each of the console's four
  changes, removed on its own, fails one test.
- On the farm, 2026-12-23, control plane at `c1504b1`: a signed-in console's requests carry
  `x-ratelimit-limit: 600`, and a temporary `automation` key's carry `120`. With the key at 20 requests
  a second (refused 1,898 times over two minutes), a release reset MFARM X1, the server recorded the
  reset finished at 13:35:06.044, and the Fleet row said Available at 13:35:06.288. The console's
  48 requests in that window were all answered. Before the change the same load left the row
  13 seconds stale. The key was revoked afterwards and answers 401.
- On the farm, the console's own bucket spent: the session was created, the bring-up was refused
  for 37 seconds and asked again every 1.5 seconds under "The farm is limiting this console …
  Asking again in 36s", and it opened the cockpit 1.2 seconds after the minute reset, streaming at
  49.5 fps.

## References

- `docs/DEFECTS.md` — D80, D81, D120, D121, "Found reproducing D80 and D81 on the farm, 2026-12-23"
- `apps/api/src/http/server.ts` — `rateLimitKey`, the limiter
- ADR-0001 (the in-memory store and its multi-instance gate), ADR-0034 (per-key limits)
