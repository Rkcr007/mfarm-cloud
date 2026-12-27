# ADR-0069 — a Vibium client drives a farm device over WebDriver BiDi

**Status:** Accepted · 2026-12-26 (proposed 2026-12-25) · no migration · built in
`apps/api/src/http/bidi.ts`, tested in `apps/api/test/bidi.test.ts` · the spike behind it
(`spikes/vibium-bidi/`) ran the real Vibium CLI against a lab Cuttlefish device

## Context

[Vibium](https://github.com/VibiumDev/vibium) (Apache-2.0) is a browser-automation tool built on
WebDriver BiDi: one binary that is a CLI, an MCP server for agents, and clients in JS, Python and
Java. Its makers also ship [Roadie](https://github.com/VibiumDev/roadie), a phone rig, which serves a
small BiDi dialect for a device. Vibium treats any target that answers `roadie:screen.getViewport` as
a device. A device has one browsing context, `screen`, plus screenshots and W3C input actions.
Vibium has also written client code for a proposed `roadie:tree.get`, a device's element tree in one
fixed shape. Roadie does not serve it; Vibium's tree-first `find` uses it when a target does.

A Vibium user connects to a remote target with two environment variables, `VIBIUM_CONNECT_URL` and
`VIBIUM_CONNECT_API_KEY`. The key is sent as `Authorization: Bearer`. MFARM has the devices, the
element tree and the W3C hub. What it lacks is a socket that speaks this dialect.

The spike (`spikes/vibium-bidi/bridge.ts`, 341 lines) is that socket, run on a laptop. It turns
each BiDi command into a call to the existing `/wd/hub`. On 2026-12-25 the real `vibium` 26.11.16
drove a lab Cuttlefish phone through it:

- `find` by description, answered from our tree with no model call;
- `click` on a ref, re-checked by Vibium against a fresh tree;
- typing digits, mixed case and spaces, and pressing Enter, all as W3C key actions under
  UiAutomator2;
- a swipe, screenshots, and a 55-step recording.

Times measured there:
- a session took 7.5 to 9.7 s with a device free;
- a screenshot took 0.4 to 0.9 s;
- a tree took about 0.1 s (1.4 s for the first).

It also found what a hosted version has to get right:

- **Vibium waits 60 s for any command, `session.new` included**, then hangs up
  (`defaultCommandTimeout`). A device reset made one `session.new` take 77 s. The device then arrived
  with nobody left to release it, and the farm held it for 10 minutes until the idle reaper.
- **Vibium sends the connect key back** inside a `script.callFunction` argument, because its
  recording redacts it. A log that writes command parameters writes the key.
- **The two lab devices differ in size** (720×1348 and 1080×2340). Each one's screenshot, window and
  tree agree, so a tap from either lands. A "scale bug" here was two devices.

## Decision

**1. One path on the API: `wss://<farm>/bidi/session`.** It joins the upgrade chain in `tunnel.ts`,
which already claims `/tunnel`, the customer tunnel and `/dp/*`, and stays the one place that answers
an unknown path with a 404. A Vibium user sets:

```
VIBIUM_CONNECT_URL=wss://farm.mfarm.app/bidi/session
VIBIUM_CONNECT_API_KEY=mfk_…
```

Query parameters on the URL are capabilities (`?mfarm:region=lab&mfarm:appId=…`). That is the only
way a Vibium user can choose a device, because Vibium's own `session.new` carries browser
capabilities.

**2. An API key, checked before the socket opens.** The key comes from the `Authorization` header
(`Bearer` or Basic `key:`) and goes through the same `authenticate` as the hub. An `automation`
key is enough, as for the hub. A console cookie is not accepted: a web page can open a WebSocket to
any origin with the user's cookies attached, but it cannot set this header. A missing or bad key gets
`401` on the upgrade, and the socket never opens.

**3. Every command becomes a hub request, made in-process.** The socket handler calls the hub's own
routes with `app.inject()` under the caller's credential:

- `session.new` becomes `POST /wd/hub/session`;
- a screenshot becomes `GET …/screenshot`;
- a tree becomes `GET …/source`;
- input becomes `POST …/actions`;
- the end becomes `DELETE`.

So the hub's rules apply unchanged: allocation and the queue, org concurrency, the per-org rate
limit, metering (D51), the session list, video evidence, the idle reaper and release. Nothing about
a device session is written twice.

**4. The dialect is Roadie's device methods plus `roadie:tree.get`**, mapped as in the spike:

| Method | Answer |
|---|---|
| `session.status`, `session.new`, `session.end` | as Roadie; `session.new` returns `roadie:viewport` |
| `browsingContext.getTree` | one context, `screen`, answered locally |
| `browsingContext.captureScreenshot`, `roadie:screen.getViewport` | the hub's screenshot; the viewport is read from the PNG header |
| `roadie:tree.get` | the hub's page source through `parseUiTree`, as `{platform, provider, generation, screen, nodes}` |
| `input.performActions`, `input.releaseActions` | W3C actions: a mouse pointer becomes touch, a wheel scroll becomes a swipe |

- A screenshot taken within 2 s of input waits until two shots agree, or 2 s pass, as Roadie's does.
- `generation` increases when the tree changes.
- A node's role comes from its class (`EditText` is `textbox`, a clickable `ImageView` is `button`).
  Its name comes from the accessibility label, else its text, because Vibium matches descriptions
  against names.
- Any other method gets `{type:"error", error:"unknown command"}`. Vibium tolerates that answer for
  `session.subscribe` and `script.addPreloadScript`.

**5. One socket owns at most one session, and the socket's end is the session's end.**

- Closing the socket deletes the session.
- A session that arrives after its socket closed is deleted at once. This is the 77 s case above.
- The hub queue wait is 50 s, so a busy farm answers "no device free" before Vibium's own 60 s.
- A socket idle for 5 minutes is closed with `1001`, under the hub's 10-minute reaper.
- Capabilities that reach the hub are only `platformName`, `mfarm:*` and `appium:*`. Vibium's browser
  capabilities would be refused.

**6. Nothing a command carries is logged.** A command's log line has its method, outcome and
duration, never its parameters. A redaction list that names the key is not enough, because Vibium
could put it somewhere new. An unknown method is logged by name only.

**7. Limits for a path the rate limiter cannot see.** An upgrade arrives before routing, so the
per-org limiter never sees it, as the customer tunnel's comment says. So:
- unauthenticated upgrades are capped, as there (64);
- a message is capped at 1 MiB, because commands are small and screenshots flow the other way;
- an org's open sockets are capped at its `orgs.max_concurrent` plus 2, so a socket waiting on the
  queue costs little and a leak of them is bounded.

The hub's per-org limit still governs the commands, because each one is a hub request.

**8. It is measured.** `mfarm_bidi_sockets` counts open sockets. `mfarm_bidi_commands_total` counts
commands by method and outcome, with `unknown command` as its own outcome, so a method Vibium starts
sending shows up there.

## As built

- `http/bidi.ts` holds the dialect (pure, and unit-tested) and the socket. `tunnel.ts` hands it the
  upgrade for `BIDI_PATH` before the customer tunnel and the 404.
- A caller's own `mfarm:queueTimeoutSeconds` is honoured below 50 and held at 50 above it.
- **A stopped farm (ADR-0081, which landed between the proposal and the build).** The hub's
  50 s wait creates a QUEUED session, and the farm's sweep starts a host for it. A host takes about
  8 minutes, far past Vibium's 60 s, so `session.new` still fails. Its message then says which host is
  starting, how long it will take, and to run `vibium start` again. If the sweep has not reached the
  region yet, this starts the host itself, as `POST /v1/sessions` does. The REST sentence ("the
  session starts by itself") is not used, because here nothing would start it.
- `MFARM_BIDI_IDLE_MS` winds the 5-minute idle close. It is read when a socket opens, not at import.
- The tests run against a listening server with a real `ws` client, because what this owns is a
  socket's lifecycle and `app.inject` has no socket to close. Mutations they catch:
  - a late session not released;
  - a mouse left as a mouse;
  - parameters in a log line;
  - no per-org socket cap;
  - a cold farm's failure with no note.

## What was rejected

- **A copy of the hub's session logic in the socket handler.** Allocation, quota, metering and
  release took dozens of defects to get right (D51 alone). A second copy would drift from the first.
- **Calling the hub over loopback HTTP**, as the spike does. That works, but it adds an address and a
  port to configure, a second TLS question, and a request that leaves the process to come back.
  `app.inject()` runs the same routes with none of that.
- **A separate service.** Another unit to deploy, monitor and update, for a translation layer that is
  a few hundred lines.
- **The standard `webSocketUrl` capability on a classic session.** In W3C, a classic `POST /session`
  asking for `webSocketUrl: true` is given a socket for that session. Vibium does not connect that
  way: it opens the socket first and sends `session.new` on it. Serving `webSocketUrl` is a separate
  feature for other BiDi clients, and nothing asks for it yet.
- **Shipping `mfarm bidi` in the CLI as the product.** A local bridge works with no change to the
  farm, but every user would run a process beside Vibium, and the CLI must stay dependency-free while
  this needs a WebSocket server. It stays the spike's shape: a way to try this before it is built.
- **Answering `script.callFunction`.** Vibium's `map`, `a11y-tree` and `click "<text>"` run page
  scripts. A phone has no page, and Roadie does not answer them either. Faking a DOM from the tree
  would be a second contract no one has agreed to.

## What this does not do

- **Vibium's Run and Check.** Vibium documents that live Run and Check reject remote connections. A
  Vibium user here drives the device with `find`, `click @ref`, `type`, `keys`, `swipe`,
  `screenshot` and `record`, from the CLI, a client library, or an agent through Vibium's MCP server.
- **Video in Vibium's recording.** Vibium records screenshots only on a remote connection. The
  farm's own evidence for the session is kept, as for any hub session.
- **iOS.** The spike is Android only. Whether XCUITest's screenshot pixels and action points agree
  (they differ by the scale factor on a real iPhone) has not been checked.
- **Settle the tree contract.** `roadie:tree.get` is Vibium's proposal and Roadie does not serve it.
  This follows Vibium at commit dc38ba4 (2026-12-22). Agreeing the shape with VibiumDev comes before
  calling it stable, and a change on their side is a change here.
- **Audio.** `roadie:audio` is declared off (`play: false, capture: false`).
