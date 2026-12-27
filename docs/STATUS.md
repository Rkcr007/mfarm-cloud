# MFARM — status

**Open this first.** What the product is, what works, what is left, and what it costs to run.
Re-derived 2026-09-07 at `5089232` / migration 043 / ADR-0029 — **and deployed**: the farm is running this — every number below was read from the
code, the farm or `git` on that day, not carried forward from the last version of this page. Two
numbers on the last version had decayed and are corrected here; see §5.

**Updated 2026-09-11** at `975693f` / migration 048: the hub contract is now verified on real
devices, and one claim this page made about test rows was too strong and is corrected in §4.6.

**Updated 2026-10-09** at #260 / migration 068 / ADR-0048. Re-read against the repo, `git`, `gh`,
npm and the farm on that day:
- §2's power state;
- §3's Video, Physical devices and Observability rows, which had decayed;
- the open-work list at the top of §4;
- every number in §5.

Rows not named here carry their own dates and were not re-checked.

**Updated 2026-10-10** at #273 / migration 070 / ADR-0053. Re-read against the repo, `git`, `gh`,
`gcloud` and CI on that day:
- §2's power state, and which machine holds the relay;
- §3's Console, Deploy / ops, Infrastructure ops and Cloud estate rows, which did not carry
  ADR-0049 to ADR-0053;
- one row added to the open-work list at the top of §4;
- the tests, merged PRs and defects in §5.

The same holds for this update: a row it does not name was not re-checked.

**Updated 2026-10-30**, the first work after twenty days without a commit. Read from `git`, `gh`, npm
and `gcloud` on that day:
- §2's power state;
- one row added to the open-work list at the top of §4;
- the tests in §5.

**Not read on that day:** anything on either machine.

**Updated 2026-10-31.** Read from `mfarm-cp`: its registry login had expired and it sat on `3a6c870`
(D85). The owner renewed the login at 15:26 UTC, and at 15:29 it deployed `7b42d21` by itself, running
Fastify 5.12.7. Re-read for that:
- §3's Deploy / ops row;
- one more row at the top of §4;
- the migrations, merged PRs and defects in §5.

The device host was not started, so nothing device-side was read.

**Updated 2026-12-04**, for MFarm Arc's first task (#290). Read from `gcloud`, the project's logs,
DNS and the code on that day:
- §2's power state: **the farm has been off since 2026-11-16**, because billing is closed;
- two rows added at the top of §4;
- §7, which gains [`ARC_REPO_MAP.md`](ARC_REPO_MAP.md).

**Not read on that day:** anything on either machine. Neither can be reached.

**Updated 2026-12-04, evening**, for the rebuild (#320): §2's machine table and current state, and
§4 row 16. Read from `gcloud` on the new project `mfarm-cloud`, and from public DNS.

**Updated 2026-12-04, night**, when the device host joined (#320): §2's current state, §4 row 16 and
the Defects row. Read from the farm itself — `farm-check.sh` and the `verify-*` scripts below.

**Updated 2026-12-24**, as an audit of what is open. Read from `gh`, `gcloud` (project `mfarm-cloud`), npm and
HANDOFF on that day: the open-work table at the top of §4 only. Its owner-blocked rows now each have an
issue (#391 to #394), and #320 is closed. **Not read on that day:** anything on either machine.

Two other documents complete the picture and nothing else is required reading:

| | |
|---|---|
| [`DEFECTS.md`](DEFECTS.md) | Everything found by USING the product, with severity by what it costs a person |
| [`DIRECTION.md`](DIRECTION.md) | What changed and why — every pivot, every decision, every road not taken |

---

## 1. What this application is

**A self-hosted Android device farm.** You point an existing Appium or WebdriverIO suite at one
extra URL, and it runs on Android devices the farm allocates, resets and accounts for — instead of
on an emulator on somebody's laptop.

The devices are **Cuttlefish** virtual Android instances on a Linux host with KVM, presented as
MFARM's own hardware (*MFARM X1 Pro*, *MFARM X1*), plus **physical handsets** on any machine running
the agent. The bet is physical-device-like testing at virtual-device economics.

Three ways in, all built:

- **WebDriver** — `https://farm.mfarm.app/wd/hub`, one URL and two capabilities. An existing suite
  migrates without changing a test.
- **The console** — `https://farm.mfarm.app`. Pick a device, watch it boot, tap it live, install a
  build, read logcat, release it.
- **The CLI** — `npx @mfarm/cli`, plus a GitHub Action for CI.
- **Vibium** — `wss://farm.mfarm.app/bidi/session` (ADR-0069). A Vibium user sets
  `VIBIUM_CONNECT_URL` and `VIBIUM_CONNECT_API_KEY` and drives a device with `find`, `click`,
  `type`, `swipe`, `screenshot` and `record`; each command is a hub request.

---

## 2. What it costs to run

This is the constraint that shapes every operational decision in the repo.

| Machine | What it is | Running | Stopped |
|---|---|---|---|
| `mfarm-cp` | control plane: Postgres, API, console, Caddy/TLS, coturn (the media relay, ADR-0047) | ~₹3/hour (~₹2,300/mo) | ~₹250/mo (disk) |
| `mfarm-lab` | device host: Cuttlefish devices, Appium, worker. **n2-standard-8 on the rebuild** (the trial's `CPUS_ALL_REGIONS` quota is 16, read 2026-12-25); the first farm's was n2-standard-16 with four devices | **~₹33/hour** (an estimate: half of the 16-core ₹65, not yet read from a bill) | ~₹1,260/mo (disk) |

**The device host is ~95% of the bill, so it is stopped between sessions and the control plane is
not.** That split is why ADR-0006 puts them on separate machines at all: the thing you look at is
not the thing that costs ₹65/hour, and the console, the API and every link into them keep resolving
while the expensive half is off.

Stopped VMs still bill for disks. Only deleting the disks stops that, and that throws away the farm.

**Current state, read 2026-12-04 night: the farm is rebuilt in a new project and serving, with two
devices.** The first project, `mfarm-lab`, has been off since 2026-11-16, when its free trial's
billing account closed. Nothing could be taken out of it: its backup bucket lists its 576 objects
but refuses every download, and its DNS and domain refuse to read at all while billing is off. The
owner chose to start clean rather than turn that billing back on (#320). Google deletes it about
2026-12-16, and `mfarm.dev` goes with it.

The new project is **`mfarm-cloud`** on a new account. `deploy/project-up.sh` built its cloud side,
and by 17:30 UTC the **control plane was serving**: `https://farm.mfarm.app` answers with a Let's
Encrypt certificate (read from this Mac), the database, API and both backup jobs run on the image
built for `909eee4` (built on the box: the ghcr package was private then and the box had no login),
and the relay on `turn.mfarm.app` answers STUN from the internet on UDP and TCP. Two defects stopped
the documented bring-up of a fresh control plane, and both were fixed on the way (D86, D87).
**The device host `mfarm-lab` (n2-standard-8) joined the farm the same night** with two devices:
`cf-1`, plain, and `cf-2`, an MFARM X1, both on a fresh Android 17 image (build 17087704). Its
documented bring-up stopped seven times, once per defect, and each was fixed on the way (D88 to D94):
the agent could not reach a device on today's cvd, the image could not be fetched, the build tools
neither installed nor ran, the worker installer and Appium had no path on a fresh host.
`./deploy/farm-check.sh` says the farm is live. Run against it and passing: `verify-webdriver`
(M3, 9.2 s), `verify-dataplane` (through the public name), `verify-allocation` (4), `verify-execution`
(26, S1 to S6), `verify-queue`, `verify-hub-contract` (30) and `verify-device-detail` (7). Power and
snapshots are configured in the console. **Not checked yet: the live view in a browser** (it needs a
person signed in) and video, which is off. The database started empty: no users, keys or history came
across. Not set up yet: auto-deploy (needs the ghcr decision), the Slack webhook (alerts reach
nobody), and a disk snapshot. **The device host bills ~₹33/hour while it runs.** Since ADR-0054 the control plane stops it after an hour with nothing to do (`MFARM_IDLE_STOP_MINUTES`); stop it yourself sooner when you are done. Since ADR-0081 a session queued while it is stopped starts it again (about 8 minutes; `MFARM_AUTO_START`).

**The trial ends 90 days after it started, whatever credit is left: on or about 2027-03-04.** That
is what stopped the first farm. The date is derived (project created 2026-12-04 16:05 UTC, read with
`gcloud` on 2026-12-25; the billing API does not expose a trial's end). When it ends, both VMs stop,
the backup bucket refuses downloads, DNS refuses to read, and about 30 days later the project is
deleted with everything in it. Upgrade the billing account before then (the unused credit carries
over); docs/RUNBOOK.md, "When the free trial ends" (#394).

*In the first project, read from `gcloud` on 2026-10-30: `mfarm-cp` RUNNING, and `mfarm-lab` TERMINATED since
2026-10-10 15:06 UTC. That was the resting state, and it held until 2026-11-16.*

**This sentence was WRONG for three and a half hours on 2026-09-12, and the correction is the
point.** It used to end "…and returned to rest afterwards", written on 2026-09-11 about the
migration-048 verification. The machine did not return to rest: it ran from 23:39 UTC on the 11th
until it was noticed and stopped at 03:10 on the 12th — **₹230**, for nothing, while this page
asserted it was off.

That is ADR-0035's incident at one-sixth the size and with the same cause: the only signal that the
farm is on is knowing you switched it on. The difference is that the console now SAYS so — the
header read `host up 3h 1m · ~₹196` the whole time — so the instrument worked and nobody was looking
at it.

**Corrected 2026-10-09:** this paragraph said the idle-host alert did not exist. It has existed since
#186 (2026-09-13), as `MfarmHostIdleAndBilling` in `deploy/observability/alerts.yml`. It fires
after a host has been powered on for two hours with no device allocated, and routes to Slack
through `/run/secrets/slack_webhook_url`. **Whether that webhook is installed on `mfarm-cp` was not
checked.** Without it, the rule fires into nothing.

**Do not trust this line. Ask the machine:**

```bash
gcloud compute instances list --project mfarm-cloud --format='table(name,status)'
```

---

## 3. Where each part stands

| Area | State | The honest caveat |
|---|---|---|
| **Console (UI)** | **Working, and now the only one.** The full design package at `/`: sign-in, Fleet, catalogue, cockpit, bring-up, apps, runs, health, agents, team, settings. Both themes. **Console v2 (ADR-0041, 2026-09-14)** re-laid the shell, the cockpit (a non-scrolling workspace: device panel beside a tabbed dock), Apps and Run detail from `design_handoff_mfarm_console 2/`. Zero console exceptions across every surface. The React console at `/app` is deleted — it never reached parity, and while both were served the new sign-in screen landed on its two-screen preview instead of on the product. | Twenty-five defects had been found in it by 2026-09-06, all by USING it and **none by the test suite**, and the register has grown the same way since. D80 (the first Try again after a failed live view was refused) and D81 (a Fleet row that stayed RESTORING after a release) were reproduced on the farm and fixed on 2026-12-23 (ADR-0062), with D120 and D121, found alongside; the fixes for D81, D120 and D121 were watched working on the farm the same day at `c1504b1`. |
| **API / control plane** | **Working** — allocation, leases, fencing, reset, quarantine and gated recovery, runs, outcomes, artifacts, RLS tenancy, metrics. 99 migrations. API keys are labelled, scoped, expiring and attributed (ADR-0034). | **Single instance only.** Rate limiting is in-memory, so a second API process silently multiplies every limit. |
| **WebDriver hub** | **Working**, hardware-verified. An existing Appium suite migrates with one URL and two capabilities. A Vibium client reaches the same hub over WebDriver BiDi at `/bidi/session` (ADR-0069). | The hosted BiDi endpoint is tested against a stub device. The same mapping, run as the spike, drove a lab Cuttlefish with the real Vibium CLI. Android only. |
| **Virtual devices** | **Working** — two Cuttlefish on one host on the rebuilt farm (the first farm ran four), ~30s cold boot, live view 49–53 fps. | One device host **today**, not by design: the control plane has been audited per-host and the tooling now takes a list, so adding a second is a VM and a runbook rather than code — [`SECOND_HOST.md`](SECOND_HOST.md). Until somebody pays for one, a host outage is still a farm outage. **x86_64 only**: an arm64-only build is refused at install by name (ADR-0070, D128), since the image accepts it and cannot run it; a universal APK runs. |
| **AI runs (ADR-0043, 0044)** | **Built, on, and run against real devices** (2026-09-26, Groq's free `qwen/qwen3.8-27b`). `POST /v1/ai/runs` queues an English-described test; the runner drives a device through the hub (Flash / Pro), bills each step from `ai/pricing.ts`, and reports the verdict on the session. Console: Farm › AI testing. Since ADR-0044 nothing is started that cannot finish: `GET /v1/ai/readiness` is the go / no-go (model, devices, budget) the console and every door apply, with an optional fallback provider. `mfarm mcp` lets a customer's own agent drive a device. Tracker: `docs/AI_PRODUCT_LINE.md`. | On a free model tier: ~one step every 35s and ~45 steps a day. `@mfarm/cli` 0.2.0 (with `mfarm mcp`) not yet on npm. Diagnosis (C8) not yet seen answering on the farm. |
| **Physical devices** | **Working, on a OnePlus 8T** (2026-10-03). Agent, pairing (ADR-0014), org-pinning, the outbound tunnel and the reset story (ADR-0012) are built; a phone streams live (M6, 60 fps; touches go to it live over scrcpy's control socket, ~74 ms to the first frame that answers them) or is operated from its picture and elements without video (M4). | Served only while the laptop it is plugged into runs the agent. A viewer off the phone's network goes through the relay on the control plane (ADR-0047), about 175 ms a touch. Since ADR-0048 the stream follows the slowest viewer's link between 4 and 0.4 Mbit/s, at a constant bitrate, with the two lowest rates at 30 and 15 fps. **Verified in Chrome on the OnePlus over a 2 Mbit/s relayed link (2026-10-09):** it held 1.5 Mbit/s at 60 fps with 0 loss, and the view survives a held queue. The `SM-S918B` is quarantined behind a machine that has not beaten since 2026-08-29. |
| **Agent** | **Working.** One binary, loopback window, no admin rights (ADR-0009). | A device ARRIVING still re-registers the agent — the heartbeat reconciles devices it knows and cannot create one. Deliberate (ADR-0027). |
| **Deploy / ops** | **Working.** `check-deployed.sh` answers "is this farm running `main`?" for the serving image and for **each** device host's checkout (it takes `MFARM_LABS`); `verify-live.sh` asks it too. Deploy is **automatic** — `mfarm-autodeploy.timer` pulls every five minutes, health-gates on five consecutive `/ready` answers and refuses to retry a commit that failed (ADR-0030). **Every ssh the scripts make goes through IAP (ADR-0049, 2026-10-09).** Read from the project on 2026-10-10: port 22 admits Google's IAP range only, the RDP rule is gone, `mfarm-cp` has deletion protection and one snapshot, and `mfarm-lab` runs as its own service account. | **The control plane's registry login expired on 2026-10-24 and nothing said so until a merge on 2026-10-31.** It is renewed, and a signal that does not wait for a merge is not built (D85). The **device host** is deliberately excluded from auto-deploy: fast-forwarding its tree restarts the agent under running sessions, so it is brought forward by hand, with `deploy/worker-deploy.sh`. Until 2026-10-10 the documented step skipped the install and would have stopped the worker (D82); on that day the device host was found on `cd1a251`, thirteen days behind `main`, and was brought to `c9c8d0a` with the new script. `verify-live.sh` and `farm-check.sh` could not read the tunnel gauge on the farm (D83, fixed and seen working there the same day). The gauge counts an enrolled laptop's tunnel too, so with one connected it cannot say whether the device host's is up (D84, open). A `gcloud compute ssh` without `--tunnel-through-iap` now times out, and reads like a dead machine. |
| **Observability** | **Running on `mfarm-cloud` since 2026-12-23, delivering to nobody (D119)**: Prometheus, Alertmanager and Grafana run on `mfarm-cp` (loopback only), scraping the API, with all 36 rules evaluating. Alertmanager has no receiver until the Slack webhook is installed. A farm switched off from the console no longer pages (D122, ADR-0063). The API publishes its metrics, with host heartbeat and tunnel metrics. Host disk/load/memory and what a powered-on host is costing are readable in the console (ADR-0035, migration 050), and since ADR-0038 they live on a page that can act on them. | No worker-side metrics: the agent reports incidents, not gauges. On **2026-09-12** an idle host cost ₹230 while nothing paged. The alert rule `MfarmHostIdleAndBilling` has existed since 2026-09-13 (#186), and routes to Slack. **Not checked:** whether the Slack webhook is installed on the farm, so whether that alert reaches anybody. |
| **Infrastructure ops** | **Working, deployed 2026-09-13** (ADR-0038, migrations 053–056). `#/infra` — seven sections, a health rollup with the evidence under every light, per-host gauges that age separately from the heartbeat, cost from a power ledger rather than from `up_since`, an append-only operations log with five filters, and an SSE stream. **Start, stop, restart, drain, resume and retire are all live**, idempotent and audited, on the real farm. Gated on `users.operator`, a **farm-wide** capability no API key can hold. **Added 2026-10-09:** a machine an org enrolled is listed apart as an enrolled agent, with no rate, no silence alarm and no place in the rollup or the cost (ADR-0050); a retired host is listed with who retired it, when and why, and can be restored (ADR-0051); a device that is gone can be forgotten and restored, and comes back by itself when its agent sees it (ADR-0052, migration 069). | **Per-service restart** (Caddy, coturn, Appium, cvd) is not built: it needs the agent to learn a job kind, so those still need SSH. The 2026-10-09 additions are tested and deployed; restoring a host and forgetting a device are not recorded as watched on the live farm (D74, D75). A host's rate cannot be edited from the console. |
| **Cloud estate** | **Working** (ADR-0038). `#/infra/cloud` lists every instance, disk, snapshot and reserved address in the project — including the **control plane**, which had never appeared anywhere in the product — and prices whatever has a configured rate. The headline is the **floor**: what the estate costs with every machine switched off, which is the number that makes "we stopped it, so it costs nothing" checkable. It was never true: 180 GB of disk, ~21 GB of snapshots and a reserved address on a stopped instance all bill. **Since ADR-0053 (2026-10-09, migration 070)** a fleet operator can take a snapshot of a listed disk and delete an older one from this page; the newest READY snapshot of a disk cannot be deleted from here. On 2026-10-10 the project holds three snapshots, about 27 GB stored. | Rates are configuration (`CLOUD_*`), unset by default — a self-hosted farm has not told the product what it pays, so an unpriced resource is shown with its size and no money rather than with an invented number. Snapshots are off until `MFARM_SNAPSHOT_DISKS` is set on the control plane and its service account holds the `mfarmSnapshots` role (`RUNBOOK.md`, "Take and delete snapshots from the console"). **Not checked on 2026-10-10:** whether this farm has them switched on. Releasing an address, a snapshot schedule and restoring from a snapshot are not built, deliberately. |
| **Video / recording** | **Built and deployed 2026-09-07 (ADR-0032, migration 045).** Cuttlefish's own host-side recorder (`record_cvd`) records each session at 29.8 fps against 29.9 unrecorded. The farm keeps only what a suite reported as failed (`VIDEO_RECORDING=failures`). Verified by `deploy/verify-video.mjs`, 17/17, and played back by eye on the deployed console. *(Corrected 2026-10-09: this row said "Not built" for a month after §4.5 closed it.)* | Four BUSY recorded devices at once have not been measured; see §4.5. Physical handsets have no recording. |
| **Test rows** | **Built 2026-09-12; moved into the row 2026-09-14 (ADR-0041).** A run's session row names its failed tests straight away and unfolds the passed ones in place, and the session screen lists everything it reported — passing tests named, not only counted. No new endpoint: `/v1/sessions/:id/results` already answered it. | A test that ran and never reported is not here and is not counted as passing — the farm cannot see an assertion. |
| **Execution timeline UI** | **Built (2026-09-07).** A *What happened* card on the run screen, and a *Steps* card on the session screen with the failing WebDriver commands in red (ADR-0029). | Red is reserved for a test failing; an incident is amber. The distinction the run screen already kept, kept here too. |
| **Failure evidence** | **Built (2026-09-07).** A failed result requests its own screenshot and logcat, each naming the test (migration 040). | Up to one beat — ten seconds — after the assertion. The step trace is what makes a late screenshot readable. |
| **Tunnel to a private host** | **Built 2026-09-12 (ADR-0037, migration 052), and its last hop wired and verified on hardware the same day.** `npx @mfarm/cli tunnel` dials out from the customer's network; a session sets `mfarm:tunnel`, the beat tells the worker which devices may reach it, and the agent points each guest at a per-device listener on its own host. The allow-list is enforced in the customer's own client, default deny. Console screen at `#/tunnels`. | **`https://` is carried as a CONNECT byte stream since 2026-12-25** (TLS end to end; tested, not yet watched on the lab). And **physical handsets do not declare `network-proxy`**, so a tunnelled session does not allocate one — the agent cannot honestly say which host address a phone on somebody's LAN can reach. |
| **Sharing a failure** | **Built 2026-09-12 (ADR-0036, migration 051); widened 2026-09-14 (ADR-0040, migration 057).** A revocable, expiring link at `/s/<token>` shows ONE test result — its message, the screenshot captured for it, and the steps between the previous test and this one — to somebody with no account here. Its own page, not the console. Since ADR-0040 a link can also carry the session's **logcat** and **recording** (played from the failure); the console's dialog ticks both by default, the API defaults both off. | **Carrying the log is the owner's accepted risk:** nobody reads a logcat before sending it, and apps print tokens into it — the dialog says so beside the box. The recording shows every test on the session, not only this one. A link can outlive the evidence it points at, since artifacts go on their org's retention schedule. |
| **Hub contract** | **Extended and DEPLOYED 2026-09-09** (`7faf06c`, migration 048, ADR-0033).** A session takes its test name at creation (`mfarm:name`), a run takes a readable one (`mfarm:runName`), a suite can ask for a device class (`mfarm:deviceClass`), and an outcome can be reported through the driver the teardown already holds (`executeScript("mfarm-status=…")`). `examples/java-testng/` is the adapter for a suite arriving from LambdaTest. | **VERIFIED ON REAL CUTTLEFISH 2026-09-11** — `deploy/verify-hub-contract.mjs`, 30/30: a session reads back its test name before any result is posted, `mfarm:deviceClass=mfarm-x1-pro` lands on the X1 Pro, an absent class is refused *naming the class*, the teardown hook writes a named row through the driver, a misspelled status is refused without killing the session, an ordinary `executeScript` still reaches Appium, and the second session joins the run without renaming it. Seen on the console: Runs shows `Android_UAE_Expenses_…` over its CI id. The remaining gap is narrower than this page used to claim — see §4.6. |
| **Queue** | **Working, fair (ADR-0028), and it says where you stand (migration 043).** FIFO within an org, round-robin across them, per-org caps, device-class matching (ADR-0025). A queued caller gets a position and, where one can be proved, an estimate. | The estimate reads the lease, so it is the LATEST a device frees — usually pessimistic — and it is omitted rather than guessed where no lease is readable. |

---

## 4. What is pending, in priority order

**Open work, re-read 2026-12-24 against `gh`, `gcloud`, npm and HANDOFF.** Rows 5, 7, 12 and 14 were about machines in the closed project `mfarm-lab`; they are struck or restated for `mfarm-cloud`. The numbered sections below are the history.
Several of them are closed, and their numbers are referenced elsewhere, so they stay as they are.

| | What | Needs |
|---|---|---|
| 1 | A second team uses the farm for a day (§4.1). Still not done on 2026-12-24 | A decision, not code |
| 2 | ~~Make ADR-0048 relieve a narrow link~~ **Done 2026-10-09** (D77–D79, verified in Chrome on the OnePlus). D80 (the first Try again after a failure) and D81 (Fleet stale after a release), left from it, were fixed on 2026-12-23 (ADR-0062) | — |
| 3 | Publish `@mfarm/cli` 0.2.1, which adds `mfarm mcp` (0.2.0) and the live default farm (D131). npm still serves 0.1.0 (checked 2026-12-25), while the console prints commands only 0.2.0 and later have (D102). Then pin `action.yml` to it | The owner's npm 2FA code (#392) |
| 4 | The Slack webhook for alerts. Checked 2026-12-23: the file on `mfarm-cp` is empty, so Alertmanager delivers nothing, `MfarmHostIdleAndBilling` included (D119) | The owner's webhook URL, then a test alert (#391) |
| 5 | ~~Stop the lab's old coturn~~ **Moot 2026-12-04:** that machine was in the closed project. The rebuilt farm's relay is on `mfarm-cp` from the start | — |
| 6 | `SM-S918B` back in the fleet (§4.3) | `npx @mfarm/agent` on its machine, after the owner publishes `@mfarm/agent` (2FA); from a checkout until then |
| 7 | ~~Reboot `mfarm-cp` for a pending kernel~~ **Moot 2026-12-04:** that machine was in the closed project; the rebuilt one was installed fresh | — |
| 8 | Per-service restart from the console (Caddy, coturn, Appium, cvd) | A new agent job kind; SSH until then |
| 9 | `https://` through the customer tunnel; tunnel and proxy on handsets (§4.7) | Building, when a customer needs it |
| 10 | Watch the 2026-10-09 infrastructure work on the live farm: restore a retired host (D74), forget and restore a device (D75), take and delete a snapshot (ADR-0053, D76). All three are tested and deployed; none is recorded as watched | An operator in the console. Snapshots also need the runbook's switch-on first |
| 11 | ~~Bring `mfarm-lab`'s worker to `main`~~ **Done 2026-10-10**, `cd1a251` → `c9c8d0a` (D82). A WebDriver session and `verify-execution.mjs` (26 of 26) passed against it | — |
| 12 | On the rebuilt device host (2026-12-04), the live view (D103) and `verify-hub-contract.mjs` were run and pass. **Video recording** and an **app install** are not recorded as run there. (The row this replaces was about the old project's host.) | The lab up: `verify-video.mjs`, then `verify-runs.mjs`, one at a time |
| 13 | ~~The tunnel gauge counts an enrolled laptop (D84)~~ **Fixed 2026-12-22 (#383):** the gauge counts fleet hosts only, and the live-view alert is judged per host | — |
| 14 | ~~Fastify 5.12.0 on the device host~~ **Moot:** that host was in the closed project. The rebuilt host was installed from `main` and is deployed with `deploy/worker-deploy.sh` | — |
| 15 | ~~Renew the control plane's registry login~~ **Done 2026-10-31.** Left: a signal for `released=denied` that does not wait for a merge, so the next expiry is not silent (D85) | Building |
| 16 | **Rebuild the farm in `mfarm-cloud` (started 2026-12-04).** Done: the project, its cloud side (`deploy/project-up.sh`), the domain `mfarm.app`, the control plane serving with TLS and the relay (D86, D87), and the device host with two devices, verified end to end by the scripts in §2 (D88 to D94). The live view was checked in a browser (D103, and again on 2026-12-23 at 49.5 fps). On 2026-12-23 the alert stack was started (D119; no receiver yet). The auto-deploy timer was installed the same day. Until 22:22 UTC that night `mfarm-api` on ghcr.io was private and the box had no login, so every deploy until then was built on the box (D95); the owner then made the package public, and the box reads it with no login. The first merge after that deployed itself from CI's image (HANDOFF 170). **Done 2026-12-24 (#320 closed).** Left, each in its own issue: a disk snapshot and a copy of the backups outside the project (#393), and the trial's end, around 2027-03-04, with a CPU quota of 16 that fits no second 8-vCPU host (#394) | #393, #394 |
| 17 | MFarm Arc, Phase 0 (#316): the plan is mapped onto the code in [`ARC_REPO_MAP.md`](ARC_REPO_MAP.md), and its decisions are ADRs 0055 to 0061 (P0-2, 2026-12-22): in-house and staging only, eight-stage missions, inside the API and through the hub, rows not a workflow engine, signed webhooks and an outbox, QA approves every bug, Vertex AI first with the ledger as the trace. The explorer and replay ADRs wait for the P0-4 and P0-5 bake-offs. **P1-12 (#298), the integration gateway and outbox, is built** (migration 073): signed webhooks stored once, and an outbox with no tool's sender yet. **P1-3 (#301), the action policy and approvals, is built** (migration 074): every action of a guarded run is classified, risky ones wait for a signed-in person and the rest are refused outside staging. **P1-2 (#300), the mission engine, is built for a build smoke test** (migration 075): eight stage rows claimed by a loop, with a lease and categorised retries, events over SSE, and runs that act under the action policy. Ticket missions wait for P0-7 (#296). The console starts a mission and shows its stages live (AI → Missions), and a person decides what waits at AI → Approvals. **P1-10 (#308) measures it:** mission and stage outcomes, durations and failure categories, model cost per mission at the provider's price, four alerts (a stalled loop, a mission running long, the farm failing stages, an AI queue that does not drain), a dashboard row, and a runbook entry for every alert. The repository stays public for now (#321) | The pilot's inputs (#281 to #289) and Vertex AI access for P0-6 (#295). The farm itself is ready (row 16) |

### 1. Decide whether a two-device farm goes in front of a second team

**Not a capability question, and still the only one that matters.** The execution model works, the
console has been used hard and its register is empty, and the farm has run real suites. What has
never happened is somebody who did not build it trying to use it for a day. Everything below is
smaller than this.

### 2. ~~Deploy is manual~~ — **CLOSED 2026-09-07, ADR-0030**

A merged, CI-green, released commit used to reach the farm when a human ran `mfarm-deploy.sh`. It
went unnoticed for ninety minutes once, while the defect register claimed those fixes were live.

`mfarm-autodeploy.timer` now asks every five minutes whether the farm is running `main`, and the box
PULLS rather than CI pushing — a deploy job in Actions would need a standing SSH credential into
production, and pulling is ADR-0006's shape. It health-gates what it deploys on five *consecutive*
`/ready` answers, rolls back the image on failure, and **refuses to retry a commit that failed** —
without that memory a timer turns one bad merge into a restart every five minutes forever.

Both halves of the old suggestion shipped: the deploy is automatic AND the divergence is alerted.
`mfarm_autodeploy_pending_seconds` is the gap as a number, and `MfarmFarmBehindMain` pages on it.

**The device host is deliberately excluded.** Fast-forwarding the worker's tree restarts the agent
under running sessions; the installer refuses that box and names the by-hand path. That guard was
itself wrong on its first attempt and is now D28.

### 3. The handset is out of the fleet, and one command puts it back

`SM-S918B` is quarantined behind a machine that last beat on 2026-08-29. `npx @mfarm/agent` on that
machine (once the package is published: it is publishable since 2026-12-25, and the first publish
is the owner's; until then `npm start -w @mfarm/agent` from a checkout) re-registers it with its panel and its capabilities. **Physical hardware — cannot be done
from the repo.**

### 4. Single-instance only — and the blocker is NOT the rate limiter

Rate limiting is in-memory (`apps/api/src/http/server.ts`), correct for one instance and named as
such in the code. It was described here as "the one module between here and running two". **That is
wrong**, and the audit in `EXECUTION_ROADMAP.md` S7.3 says why: `TunnelRegistry` is decorated per
Fastify instance and holds its hosts in a process-local `Map`, and since ADR-0011 it carries
**automation**, not only the live view. Behind a naive round-robin a second instance would not
merely double the limits — roughly half of all tunnel-transport WebDriver sessions would fail.

Correct order is tunnel affinity first, rate-limit store second. Neither is worth building until
something needs a second instance, and nothing does.

### 5. ~~Video~~ — **CLOSED 2026-09-07, ADR-0032, migration 045**

Both options this section offered turned out to be the wrong question. **Cuttlefish already ships a
host-side recorder**: `record_cvd` drives `RecordingManager`, which tees the same
`VideoTrackSourceInterface` that feeds the live view into its own VP8 encoder, on the host. Measured
on the farm: **29.8 fps recording against 29.9 not**, where guest `screenrecord` costs 33%.

Record everything, keep only what a suite reported as failed (`VIDEO_RECORDING=off|failures|all`,
the farm runs `failures`). Verified end to end by `deploy/verify-video.mjs`, 17/17 on real
Cuttlefish. Measured output ~120 kbps — about 8x cheaper than the 1 Mbps `EXECUTION_MODEL.md` §4.4
assumed, which moves a saturated farm from filling the disk in 1.3 days to 11.

**The execution engine is now complete**: every step of `EXECUTION_ROADMAP.md` is built or
deliberately deferred with a reason.

**The player is verified by eye on the deployed console (2026-09-07).** Signed in as a real user at
`https://farm.mfarm.dev`, a failed session's Evidence card renders the recording with the browser's
own controls reading **0:00 / 0:23** — a duration it can only know by fetching the header over a
range request — and a **Jump to: verify-video** button under it. That closes the D26-shaped gap:
until then the `<video>` was covered only by tests against seeded state.

**One thing about it is still unverified**, and it is not a blocker: four *busy* recorded devices.
Arm D of the perturbation measurement drove one of four, and an idle device publishes almost no
frames, so it showed that three idle recorders are free rather than that four working ones are.

### 6. ~~Test rows~~ — **CLOSED 2026-09-12**

**The half that was already fine, stated first, because this page got it wrong once.** The run
screen's **Sessions** table has a TEST column, and with **one test per session** — the LambdaTest
shape, one Appium session per Cucumber scenario, and exactly what `examples/java-testng/` migrates
— every test has rendered by name, passing ones included, since migration 048. This document and
`DEFECTS.md` both once claimed otherwise; that correction stands.

**What was genuinely missing is now built.** A session running SEVERAL tests collapsed to one row
reading `PASSED 5/5`: five ran, five were counted, and not one of their names existed anywhere in
the console. Two surfaces close it, and neither adds an endpoint —
`GET /v1/sessions/:id/results` already answers this exactly:

- **On the run screen, a session names its tests in its own row** (ADR-0041). Failed tests are named
  straight away — the run already carries them — and the `passed/total` count unfolds the rest in
  place, one request per row a person opens, so a nightly run of two hundred sessions costs nothing
  until somebody asks. Several rows can be open at once, which is the point: "which of these ran the
  OTP scenario" is a comparative question. Each failing test also carries its last runs and a plain
  verdict — newly broken, flaky, failing every time (ADR-0039).
- **On the session screen's Steps tab, a Tests card** lists everything that session reported, not only what
  failed. Folded past eight, with the real total on the control. A session that reported ONE test
  grows no card — the session's own name is already that test.

**What it still cannot show is a test that ran and never reported.** MFARM cannot observe an
assertion; a suite that crashes before its `afterEach` leaves nothing here, and the card says so
rather than counting it as passing.

### 7. `https://` through the tunnel, and handsets

**The tunnel's last hop was NOT "one adb command away" — it was unbuilt, and this section said
otherwise.** ADR-0037 shipped with `DeviceProxy` tested end to end over real sockets and with no
caller anywhere in the worker: nothing started a listener, nothing ran `settings put global
http_proxy`, and `mfarm:tunnel` therefore did nothing on a farm. The previous version of this
section described that as a command waiting to be run against a live guest, because everything
*downstream* of the command was genuinely tested. It is D47, and it is the clearest example this
repo has of a feature that a green suite cannot distinguish from a working one.

**Built and verified on hardware 2026-09-12.** The beat now carries the devices whose live session
named a tunnel; the agent converges on that set, binding one listener per device on the address the
guest itself reports as its gateway and pointing the guest at it. Measured on the lab: a WebView
request arrives at the host listener as an absolute-URL proxy request, and the setting does **not**
survive the reset between sessions — so a route into a customer's network cannot outlive the tenant
that opened it. See ADR-0037's amendment for what was added and for the one paragraph it reverses.

**`https://` through the tunnel: BUILT 2026-12-25** (ADR-0037's second amendment). A CONNECT is
carried as a byte stream on the same `proxy` channel; TLS stays end to end between the app and the
customer's host, and the customer's client checks `host:port` against its allow rules before it
dials. Tested end to end with a real TLS server; not yet watched from a device on the lab, which
needs the worker redeployed (`deploy/worker-deploy.sh`) and the customer on the new CLI. The lab had
shown the case is real: a guest pointed at the proxy sent `CONNECT clientservices.googleapis.com:443`
within seconds of being pointed there (now a 403 from the customer's own allow rules).

**Still not offered on physical handsets.** `settings put global http_proxy` works over adb on a
phone; what the agent cannot honestly answer is which host address a phone on somebody's LAN can
reach. Reading it from configuration would be a capability declared from config rather than from
observation — the rule this repo has already broken once — and the failure it produces is a silent
timeout. So handsets do not declare `network-proxy` and a tunnelled session does not allocate one.

### 8. Frameworks that do not speak WebDriver

**Not a capability — an execution path, and none exists.** `/wd/hub` is the only automation entrance
in this repo; there is no `adb shell am instrument` door anywhere in `apps/api` or `workers/agent`.

Anything with an Appium client already works in any language, and `examples/python-pytest/` is the
evidence: a suite in a language this repo had never used, written and green on real devices the same
hour, with zero farm-side changes. **Espresso, native UIAutomator and Maestro are the ones that do
not fit** — they are instrumentation, not WebDriver, and none of them runs on the farm as of
2026-12-25. When a runner for one lands, `mfarm --help` and `docs/ci.md` are where it will show.

### 9. A device arriving still restarts the agent

Bounded and deliberate after ADR-0027. Worth revisiting only if hot-plug becomes common.

---

## 5. The numbers, measured

| | |
|---|---|
| Tests | **3186**, green — api 2337, cli 97, agent 540, `deploy` 212 — read 2026-12-25 from CI's log on `cf143b1` (run 51761178755) |
| Migrations | 99 migrations, numbered to 099 (073 is MFarm Arc's first: integrations, #298; 074 is its approvals, #301; 075 its missions, #300). The control plane's own number is read with `check-deployed.sh` |
| Decisions | 80 ADRs, numbered to 0081 (there is no 0013); 0075 watches the farm from outside itself (#391); 0074 takes the files, the key and the disk off the machine (#393); 0055 to 0061 are MFarm Arc's, 0064 is AI Explore's, 0065 drafts a bug from a diagnosed failure, 0066 leases a test account to one run at a time, 0067 makes the step ledger the model-call trace, 0068 checks that a release build keeps its sensitive screens from capture, 0069 lets a Vibium client drive a farm device over WebDriver BiDi, 0070 refuses an ARM-only build by name until an arm64 device host exists, 0071 makes Gemini on Vertex AI the farm's model, signed in as the VM with no key, 0072 keeps an append-only security audit log per org, 0073 adds two-step sign-in (TOTP) and lets an org require it, 0076 adds self-serve sign-up and password reset by mail, off unless turned on, 0077 lets a session set the device's location and holds every reset to putting it back, 0078 shapes a virtual device's network on its host and holds every reset to taking it off, 0079 records a session's network as a HAR through the host and holds every reset to removing the CA, 0080 runs Espresso and Maestro on the device and records every test they report, 0081 starts a stopped device host when a session is queued for its region |
| Merged PRs | 381, read with `gh pr list --state merged` on 2026-12-25 (after #488). None closed unmerged |
| Defects | 132 recorded, **130 fixed, 2 open** (D85, D119) — counted from the register's status column on 2026-12-25; D132 is the signed-out page and the docs promising iOS, a 12-hour session, a version and per-team billing the farm does not have (found by the 2026-12-25 evaluation); D131 is the CLI and the GitHub Action defaulting to `api.mfarm.dev`, a domain that died with the first project (found by the 2026-12-25 evaluation); D130 is a model provider nobody had tried yet reading as ready, so the first run after a deploy took a device before learning the model was refused (found building the Vertex provider, ADR-0071); D129 is the palette offering to release a colleague's or a CI run's session as yours, because "your sessions" meant every live session in the org (#355, decided: yours means you opened it); D128 is an arm64-only build that installed on the farm's x86_64 devices and crashed on launch, because the image accepts arm64-v8a with no translator behind it and the hub's install never checked (ADR-0070); D127 is an org admin who could set the password of a person in any other org, because Add someone upserted the farm-wide `users` row by email (found by the 2026-12-25 evaluation, fixed the same day); D126 is a person's deploy and the auto-deployer's racing on a migration (neither the migrator nor the deploy took a lock; found deploying #454, no harm done); D125 is a phone that could neither sign out nor search, because below 760 px the console hid the palette's button on the premise that ⌘K opens it (found by #364's phone-width pass); D124 is a person who had decided an approval and could then never be deleted (074's trigger refused the `ON DELETE SET NULL` its own comment relied on), found by E5.2's test; D123 is a persona's app language that the worker read back and Appium then erased as the session started (its default `noReset: false` clears the app's data, and its language with it), found by E2.1's farm check; D122 is a farm switched off on purpose that paged as a broken one, found the hour D119's stack was started; D80 and D81 were reproduced on the farm that day: D80 had been fixed on 2026-12-05 by #339 without anyone knowing it was the same fault, and D81 was a signed-in person sharing their org's 120 requests a minute with every API key (ADR-0062); D120 is a refusal the console announced as a lost connection, and D121 a bring-up screen that one refused request stopped for good; D84 (an enrolled laptop's tunnel counted as the farm's) was fixed the same day; D119 is a farm that has run no Prometheus since the rebuild, so no alert has fired there and the Observability row below read Working; D118 is an AI run that counted the devices of a retired host and of a forgotten phone, so a farm that had retired a host would have refused every saved test that named no region (found by the local test database, never seen on the farm); D117 is a stale reset request that wiped the next holder's device and filed their screen as the last session's evidence; D116 is a Release image that failed to build on every merge for a day, unseen because CI never builds it and the control plane builds from its own cache; D97 to D115 came from the console's exploratory test (#328) and its verification on hardware: a cockpit that dialled with an expired token (D97), a captured log no line of which parsed (D98), a session page that said no log existed while it was being captured (D99), a cost trend that drew every day the farm was off as 24 hours (D100), dialogs that closed themselves on a refusal (D101), CLI commands that named no farm (D102), a device host installed with no live view (D103, fixed on `mfarm-lab` too and watched streaming after a powerwash), a device page that never re-read its device (D104, D105), dialogs that called steps removals (D106), a Connect tab that showed the host's private address (D107), a palette that could not reach half the sidebar (D108), a captures card that said the farm had no artifact store (D109), a device history that never recorded its host coming back (D110), a console that showed one of two held devices (D111), a device host's boot unit that failed on every boot (D112), a launch checklist that ticked its steps out of order under a false restore (D113), sessions that never recorded the person who opened them (D114), and a "keep until deleted" switch that lifted the operator's evidence ceiling (D115); D86 to D96 were found and fixed on the rebuild: a fresh control plane could get neither its image nor its relay (D86, D87), a fresh device host stopped at every step of its documented bring-up (D88 to D94), the control plane could build its own image only once (D95), and its only user could not see Infrastructure (D96). Three of the fixed (D74 to D76) are not recorded as watched on the farm |
| Fleet | 2 Cuttlefish on `mfarm-lab` (the rebuilt farm, since 2026-12-04; the first farm had four). Physical handsets are in the fleet only while a machine running the agent shares them: the OnePlus 8T on the owner's laptop. The `SM-S918B` was on the first farm and is not registered on this one |
| Cold boot | ~30s per device |
| Live view | 49–53 fps, ~39ms round trip, direct path; a phone 60 fps, ~74 ms input to first frame direct, ~175 ms relayed |
| Install → confirmed | ~8–12s, worker-reported |

**Two numbers moved down, and neither is a regression.** The suite was 1441 across five workspaces
on 2026-09-06 and is 1382 across three today: deleting the React console at `/app` (PR #122) took its
tests with it, and `packages/protocol` has no test script at all — the "five workspaces" was counting
workspaces, not workspaces with tests. Both figures were carried forward rather than re-read, which
is the failure mode this page's header exists to prevent.

**The ratio worth knowing:** every one of the first 25 defects was found by clicking through a real farm.
The suite has never found a console defect. That is not an argument against the suite — it catches
different things, and it caught two security regressions this month — it is an argument for using
the product before believing it works.

---

## 6. Verifying any of this yourself

```bash
./deploy/check-deployed.sh    # is the farm running main? ask this FIRST
./deploy/farm-online.sh       # start both machines
./deploy/farm-check.sh        # wait for devices, report what is live
./deploy/verify-live.sh       # on mfarm-cp: the full post-start check
./deploy/verify-console.sh    # 64 checks against the deployed console, from anywhere
```

An hour spent verifying against a farm running something other than `main` is an hour spent
measuring nothing, which is why the first line is first.

---

## 7. Everything else in this repo

These three documents are the whole picture. The rest is reference, and each sits under one of them:

- **Operating it** — [`START_HERE.md`](START_HERE.md) (closed laptop → a device you can tap),
  [`RUNBOOK.md`](RUNBOOK.md) (start, ship, stop), [`SECOND_HOST.md`](SECOND_HOST.md) (adding a
  device host, and what is still single afterwards).
- **Building it** — [`EXECUTION_ROADMAP.md`](EXECUTION_ROADMAP.md), the sequenced plan from here to
  a production execution engine: what each step changes in the schema, in the code, and how it is
  verified. [`ARC_REPO_MAP.md`](ARC_REPO_MAP.md): MFarm Arc, the mission programme, mapped onto this
  code, with every place its plan meets an accepted ADR.
- **Using it** — [`EXECUTION_MODEL.md`](EXECUTION_MODEL.md), [`ci.md`](ci.md),
  [`../examples/medishop-suite/README.md`](../examples/medishop-suite/README.md).
- **The record** — [`../HANDOFF.md`](../HANDOFF.md) is the numbered session log. **Trust its dated
  entries over its summary; the entries have held up under audit and the summaries decay.**
- **Historical plans** — `MVP_PLAN.md`, `E2E_MVP_PLAN.md`, `DOMAIN_PLAN.md`, and the two
  `product_guide` files at the repo root. Read for reasoning, not for current truth.
