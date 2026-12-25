# `@mfarm/cli`

Run the mobile test suite you already have on a cloud device.

Requires Node 20.3 or newer. The CLI refuses to start on anything older rather than failing later
with a missing global.

## Installing it

```sh
npm install --save-dev @mfarm/cli
```

**The package is `@mfarm/cli`; the command it installs is `mfarm`.** Install it rather than reaching
for `npx mfarm` — that unscoped name is not this project, and whatever is published under it would
run in a process holding your `MFARM_API_KEY`. If you must run it without installing, name the
package explicitly and pin it:

```sh
npx --package @mfarm/cli@0.1.0 mfarm run --region us-east -- npx appium-test
```

## Adopting it

You change one thing: where your Appium client points.

```diff
- const driver = await remote({ hostname: 'localhost', port: 4723 });
+ const driver = await remote(process.env.MFARM_WEBDRIVER_URL);
```

Then wrap the command you already run:

```diff
- npx appium-test
+ npx mfarm run --region us-east -- npx appium-test
```

`mfarm` allocates a device, sets `MFARM_WEBDRIVER_URL` (and the rest of the coordinates) in your
command's environment, runs it, and releases the device. It does not run your tests, parse your
output, or touch your exit code — it is a wrapper, and everything between `--` and the end of the
line is yours.

Set `MFARM_API_KEY` as a CI secret. That is the whole migration.

## Commands

```
mfarm run [options] -- <command> [args...]   allocate a device, run the command, release
mfarm devices [options]                      list devices visible to your organisation
mfarm session get <id>                       inspect one session
mfarm session rm <id>                        force-release a session
mfarm app upload <file.apk>                  add a build to your organisation's library
mfarm app list [--package <name>]            list builds
mfarm app install <app-id> --session <id>    install a build onto the device that session holds
mfarm app launch <app-id> --session <id>     open it on that device
mfarm app uninstall <app-id> --session <id>  remove it from that device
mfarm app status <action-id>                 what happened to a queued action
mfarm --version | --help
```

| flag | env | default |
|---|---|---|
| `--api <url>` | `MFARM_API_URL` | `https://farm.mfarm.app` |
| `--api-key <key>` | `MFARM_API_KEY` | — (required) |
| `--json` | | off — one JSON object on stdout |
| `--quiet` | | off — silences progress on stderr |
| `--region <r>` | `MFARM_REGION` | required for `run` |
| `--platform <android\|ios>` | `MFARM_PLATFORM` | `android` |
| `--tier <t>` | `MFARM_TIER` | unset; the server picks |
| `--ttl <minutes>` | `MFARM_TTL` | 30 |
| `--wait <seconds>` | `MFARM_WAIT` | 300 (`0` fails immediately instead of queueing) |
| `--no-webdriver` | | off — by default `run` allocates a device that can serve Appium, because `MFARM_WEBDRIVER_URL` needs one. Pass this for commands that only speak the raw data plane. |
| `--session <id>` | `MFARM_SESSION_ID` | required for `app install`, `launch` and `uninstall` |
| `--package <name>` | | filter for `app list` |

### `mfarm app`

An upload is keyed on the file's own sha256, so re-uploading a build you already have is a no-op
that returns the same id — safe to run on every CI build, and safe to retry.

Install, launch and uninstall are asynchronous by nature: the control plane cannot dial a worker, so
the request queues a job the host performs on its next heartbeat. Each waits for the outcome by
default (`--wait`, 300s) and the exit code is the answer:

| exit | meaning |
|---|---|
| 0 | the device did it — or `--wait 0`, where queueing is all you asked for |
| 1 | it failed on the device (the worker's own error text is on stderr), or the wait ran out |

The verb travels into the failure message: a launch that fails because the APK has no launcher
activity says `launch failed`, not `install failed`. `mfarm app status <action-id>` answers the same
question later, which is what makes `--wait 0` useful.

Inside `mfarm run`, `MFARM_SESSION_ID` is already in the environment, so `mfarm app install <id>`
installs onto the device the run is holding with no further arguments.

Prefer the environment variables in CI: an API key on a command line is visible to every other
process on the runner via `ps`, and shells with `set -x` echo it into the build log.

### `mfarm mcp`

A [Model Context Protocol](https://modelcontextprotocol.io) server, so an AI agent (Claude Code,
Cursor, Codex, Windsurf, Google's Artemis…) can borrow a real farm device, read its screen and drive
it. It speaks MCP on stdin/stdout; register it with your agent once:

```sh
claude mcp add mfarm --env MFARM_API_KEY=mfk_… --env MFARM_REGION=us-east -- npx -y @mfarm/cli mcp
```

or, in any client that takes a JSON config:

```json
{ "mcpServers": { "mfarm": {
  "command": "npx", "args": ["-y", "@mfarm/cli", "mcp"],
  "env": { "MFARM_API_KEY": "mfk_…", "MFARM_REGION": "us-east" } } } }
```

| tool | does |
|---|---|
| `list_devices`, `list_apps` | what the org can use |
| `start_session` | borrow a device; with `appId`, install and launch a build first |
| `ui_tree` | the readable/tappable elements as numbered lines with centre points |
| `screenshot` | the screen as an image — for canvas and game screens the tree cannot see |
| `tap`, `type_text`, `swipe`, `press_key`, `launch_app` | act; `tap` takes a `ui_tree` index or `x,y` |
| `device_logs` | logcat (Android) or syslog (iOS), with an optional filter |
| `end_session` | give the device back |

It drives devices through the same `/wd/hub` your Appium suite uses, so an agent's session is
recorded, reset and billed exactly like a scripted one and appears in the console. **One device at a
time**, released on `end_session`, when the client disconnects, and on SIGINT/SIGTERM; the farm's
idle sweep is the backstop. Nothing but protocol is written to stdout — progress goes to stderr.

## Environment given to your command

```
MFARM_SESSION_ID
MFARM_DEVICE_ID
MFARM_REGION
MFARM_WEBDRIVER_URL         <api-origin>/wd/hub, with your key as basic-auth userinfo
                            and this run's session id as the basic-auth password, so the hub
                            drives the device mfarm already allocated instead of taking another
MFARM_DATA_PLANE_ENDPOINT   } only when the device was allocated immediately — a session that
MFARM_SESSION_TOKEN         } waited in a queue is promoted without new data-plane coordinates
```

`MFARM_WEBDRIVER_URL` contains your API key. It is masked wherever `mfarm` prints it, but if you
echo the environment in a build step, you will publish a credential.

## Exit codes

| code | meaning |
|---|---|
| *child's own* | your command ran; its exit code is passed through untouched |
| `1` | allocation, auth or configuration failure before your command started |
| `75` | no device became available within `--wait` — `EX_TEMPFAIL`, retry the job |
| `130` | interrupted (SIGINT/SIGTERM) |

`75` exists so a capacity problem is distinguishable from a failing test. Retry on `75`; page
someone on a real failure.

## The device is always released

On a clean exit, on a crash, on `^C`, on `SIGTERM`, on an allocation error after the session
exists, and on an internal error. A device that is not released is billed to you and is out of the
pool until the server-side reaper collects it at TTL.

Release is best-effort: if the release call itself fails, `mfarm` says so on stderr and leaves the
exit code alone. A cleanup hiccup must never turn a green test run red — the reaper is the backstop.

## Requirements

Node ≥ 22.6. No build step, no runtime dependencies.

```bash
node --test --experimental-strip-types test/*.test.ts
```
