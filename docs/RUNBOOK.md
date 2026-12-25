# Runbook — start it, ship to it, stop it

> **Just want it running?** `docs/START_HERE.md` is the seven-step path from a closed laptop to a
> device you can tap. This file is the reference underneath it.

Two machines (ADR-0006). The **control plane** stays on; the **device host** is the expensive half
and is off unless someone is using devices.

| | machine | what it runs | cost while running | cost while stopped |
|---|---|---|---|---|
| `mfarm-cp` | e2-medium | Postgres, API, console, Caddy, backups | ~₹3/hour (~₹2,300/mo) | ~₹250/mo (disk) |
| `mfarm-lab` | n2-standard-8 (16 on a paid account; this trial's `CPUS_ALL_REGIONS` quota is 16, read 2026-12-25, so a second 8-CPU host does not fit) | Cuttlefish, Appium, worker agent | **~₹33/hour** (estimate; the 16-core host was ~₹65) | ~₹1,260/mo (150 GB disk) |

Everything below assumes `gcloud` is authenticated and `--project mfarm-cloud --zone asia-south1-c`,
which is why every command carries them.

## On an empty project

`deploy/project-up.sh` builds the whole cloud side in one idempotent run: the APIs, the firewall
(SSH through IAP only, the web and relay ports on the control plane only), both service accounts,
the three custom roles below, the backup bucket, the control plane with deletion protection, and
the DNS records. `--lab` adds the device host, which bills by the hour from then on. It is the
August 2026 build, which was done by hand, gathered from the five places it was written down, and it
is how `mfarm-cloud` was built on 2026-12-04 after the first project died with its trial (#320).

```bash
./deploy/project-up.sh          # everything but the device host
./deploy/project-up.sh --lab    # and the device host
```

After it, "Turn on Stop and Start" and "Close what the cloud leaves open" below need only their
`deploy/.env` lines and the control plane's disk snapshot: the roles, the scopes, the firewall, the
device host's own account and deletion protection are already in place.

**On the boxes, in this order** — verified on `mfarm-cloud` on 2026-12-04, where every step below
stopped once and was fixed (D86 to D94):

1. **Control plane** (`mfarm-cp`): clone the repo to `~/mfarm`, then `./deploy/farm-up.sh --no-worker`
   (secrets, Postgres, the API image for the checked-out commit, a console user who is a fleet
   operator — without that grant the console has no Infrastructure page at all, D96),
   `./deploy/setup-ingress.sh` (Caddy and the certificate), `./deploy/setup-turn.sh` (the relay).
2. **The token across:** copy `deploy/secrets/worker_registration_token` from the control plane to
   the same path on the device host, mode 600, with no trailing newline.
3. **Device host** (`mfarm-lab`): `docs/SECOND_HOST.md` §4 — the bootstrap, `install-build-tools.sh`,
   `install-appium.sh`, `install-worker-service.sh`, `install-farm-service.sh`.
4. **Power and snapshots:** the `deploy/.env` lines in "Turn on Stop and Start" below, then recreate
   the API.
5. **Check it:** `./deploy/farm-check.sh` from your laptop, then `verify-webdriver.mjs` on the
   control plane with the minted key.

## The console is already up

**https://farm.mfarm.app** — user `admin@mfarm.local`, password in
`~/mfarm/deploy/.state/console_password` on `mfarm-cp`.

**No Infrastructure in the menu?** The signed-in user is not a fleet operator. `farm-up.sh` grants it
to the user it creates; anyone else, or a farm built before D96, gets it on the control plane with
the following command, then a page reload:

```bash
docker exec mfarm-api-1 node --experimental-strip-types apps/api/src/bin/grant-operator.ts <email>
``` The address is reserved and the certificate
survives restarts, so this URL does not change.

With the device host off you get a working console with an empty fleet. That is the point of the
split: the thing you look at is not the thing that costs ₹33/hour (₹65 on the first farm's n2-standard-16).

## Bring the devices up (~6 minutes, one command)

```bash
gcloud compute instances start mfarm-lab --project mfarm-cloud --zone asia-south1-c
```

That is genuinely all. The worker is a systemd unit (`mfarm-worker.service`, enabled), so on boot it
starts itself, brings up every Cuttlefish device, starts an Appium per device, and registers with the
control plane over its public URL.

**Budget the time.** A host boot discards the device snapshots baked into the disk (known issue 24),
so each device cold boots (~38s) and then re-snapshots (~4 GB). First fleet-ready is typically 5–8
minutes, not seconds.

Watch it arrive, either in the console's Devices tab or from a terminal:

```bash
# the fleet, as the control plane sees it
gcloud compute ssh rkcr070707@mfarm-cp --project mfarm-cloud --zone asia-south1-c --tunnel-through-iap \
  --command 'curl -s -H "Authorization: Bearer $(cat ~/mfarm/deploy/.state/api_key)" \
              http://127.0.0.1:3000/v1/devices'

# what the worker is doing, live
gcloud compute ssh rkcr070707@mfarm-lab --project mfarm-cloud --zone asia-south1-c --tunnel-through-iap \
  --command 'journalctl -u mfarm-worker -f'
```

You are waiting for `"available":2` on `mfarm-cloud` (`"available":4` on the first farm) — see the
next section for what they are.

## The four devices, and which two you must not touch

**`mfarm-cloud` runs two of them, `cf-1` and `cf-2`,** because a trial's n2-standard-8 carries two
(`CF_INSTANCES=2 CF_PROFILES=cf-2=mfarm-x1`): `cf-1` is the plain device and `cf-2` is an MFARM X1.
The table is the first farm's, and what a 16-vCPU host goes back to.

| | model | panel | dp width | profile |
|---|---|---|---|---|
| `cf-1`, `cf-2` | `cuttlefish` | 720×1280 @ 320 | 360dp | none |
| `cf-3` | MFARM X1 Pro | 1080×2340 @ 450 | 384dp | `mfarm-x1-pro` |
| `cf-4` | MFARM X1 | 1080×2340 @ 480 | 360dp | `mfarm-x1` |

`cf-3` and `cf-4` are configured with a panel, density, RAM and cores (ADR-0017). Everything a
profile sets is a cold-boot flag and true of the device; nothing is written into the guest. The two
differ in **density, not pixels** — 384dp against 360dp — because dp is what a layout bug is
expressed in.

`cf-1` and `cf-2` are deliberately left exactly as they were: they work, the render baseline was
measured on them, and they are the fallback if a profiled device misbehaves.

Which device gets which profile is `CF_PROFILES` in `~/mfarm/deploy/.state/worker.env` on the device host (written by `install-worker-service.sh`, read by the unit), keyed by local id:

```
CF_INSTANCES=4
CF_PROFILES=cf-3=mfarm-x1-pro,cf-4=mfarm-x1
```

A local id absent from that list gets no profile, and an unprofiled device takes byte-identical cvd
arguments to the ones it took before profiles existed. An unknown profile id fails the agent at
startup rather than quietly booting a default.

### NEVER `cvd reset` to change a profile

A profile applies on **cold boot only** — `restoreSnapshot` and `restartExisting` pass no
device-configuration flags, because configuration comes back out of cvd's instance database. So
editing `profiles.ts` does nothing to a device that already exists.

The device has to be created again, and the way to do that is a **new instance group**
(`cvd create --instance_nums=<n>`), which sits alongside the running ones. `cvd reset` tears down
**every device on the host**, including `cf-1` and `cf-2`.

### A profile writes nothing into the guest

Everything a profile does is a **cold-boot flag** — panel, density, RAM, cores. There is no
per-device setup step and no property to apply, so a device that boots is already correct and a
snapshot taken at any point stays correct.

This is deliberate (ADR-0017). Until 2026-08-29 profiled devices also wrote Samsung build properties
into the guest, and those lived in an `adb remount` overlay that `CF_RESET_MODE=powerwash` wipes —
so they had to be rewritten after **every reset**, at the cost of two extra reboots. Reset went from
~40s to ~100s on those devices. Both the properties and the cost are gone.

**The rule, if you are ever tempted to add guest state to a profile:** it must be a boot flag. A
guest edit does not survive a powerwash, and this farm resets by powerwash.

### Never stop the worker to get at `cvd`

`systemctl stop mfarm-worker` **takes every Cuttlefish instance down with it** — the worker owns the
device lifecycle, and the instances do not outlive it. So the sequence "stop the worker, run a `cvd`
command by hand, start it again" does not work: by the time the worker is stopped there is nothing
to run the command against, and `cvd powerwash` fails with

```
Failed to connect to instance monitor socket (/tmp/cf_avd_1001/cvd-3/launcher_monitor.sock)
```

Everything comes back on `systemctl start` (~30s per device, sequentially), so this costs time rather
than data — but there is no reason to pay it. **Reset a device through the product**: allocate a
session and use *Release & reset*, which is the same powerwash the worker would run, with the
control plane kept in step.

Two more things that only bite from a shell:

- `cvd` must run **as the user that owns the host config** (`sudo -u <owner> -H bash -lc 'cvd …'`).
  As anyone else it fails with `Run 'cvd setup' to configure the host`.
- `cvd fleet` on 1.55.1 frequently dies with `Failed to parse XML memory` from its own gflags
  parser. It is not a sign the fleet is unhealthy — `adb devices` and the worker's log are the
  reliable readouts.

### Stale guest properties clear on the first reset, not on restart

If a farm ran the pre-ADR-0017 build, its profiled devices still have Samsung build properties in the
guest overlay. **A restart does not clear them; only a powerwash does.** So immediately after
upgrading, the console correctly says *MFARM X1 Pro* while the guest still answers
`ro.product.model = SM-S938B` — and an app under test still branches on it.

It is self-healing: the first *Release & reset* on each profiled device wipes the overlay and the
device reverts to the image's own `Cuttlefish x86_64 phone 64-bit only`. To do it deliberately,
allocate a session on each profiled device and release it with reset. Devices cannot be pinned by the
allocator, so the practical move is to allocate every device at once and then release them all.

### `CF_PROFILES` after the rename

The profile ids are `mfarm-x1-pro` and `mfarm-x1`:

```
CF_PROFILES=cf-3=mfarm-x1-pro,cf-4=mfarm-x1
```

A unit file still naming `galaxy-s25-ultra` **fails the agent at startup**, by design — the
alternative is a device booting unprofiled at 720×1280 while the console shows it as an X1 Pro.
Fix `deploy/.state/worker.env` and restart the service.

## When the free trial ends: 2027-03-04 (#394)

`mfarm-cloud` runs on a free-trial billing account, and **a trial ends 90 days after it starts,
whatever credit is left**. That is what killed the first farm on 2026-11-16 (#320). The date is
derived, not read: Google's billing API does not expose a trial's end, and the Budgets API is not
enabled. The project was created 2026-12-04 16:05 UTC (`gcloud projects describe mfarm-cloud`),
so the trial ends on or about **2027-03-04**. The console's Billing page shows the exact day; check
it there.

If the billing account is not upgraded before then, at the end of the trial:

- **both VMs stop** and cannot be started: the console, `/v1`, `/wd/hub` and every device are gone;
- the **backup bucket** keeps its objects but refuses every download, and **DNS** for `mfarm.app`
  refuses to read (both were true of the first project);
- **Secret Manager** escrow and the **disk snapshots** (#393), once set up, are in the same project
  and go with it: only the second bucket, in another project or account, survives;
- about 30 days later Google deletes the project, and everything in it.

What to do, before 2027-03-04: upgrade the billing account in the console (Billing → Upgrade; the
unused credit carries over), then set a budget alert and ask for the CPU quota a second host needs.
The steps are the owner's; this repository cannot do them.

## Put it away (cost, not a teardown)

```bash
# the expensive half. Do this whenever you stop using devices.
gcloud compute instances stop mfarm-lab --project mfarm-cloud --zone asia-south1-c
```

Nothing is lost: the image, the Android system image, Appium and the agent all live on the disk.
Only the ~₹33/hour stops (~₹65 on a 16-vCPU host).

**The console stays up.** If you want it down too — saving roughly ₹2,000/month and giving up the
always-on URL — stop the control plane as well:

```bash
gcloud compute instances stop mfarm-cp --project mfarm-cloud --zone asia-south1-c   # optional
gcloud compute instances start mfarm-cp --project mfarm-cloud --zone asia-south1-c  # ~60s to return
```

The control plane comes back on its own: containers carry `restart: unless-stopped`, the reserved
address and certificate survive, and the reaper's boot-time quarantine now clears itself on the
worker's first heartbeat (migration 016).

**Do not** delete the device host's disk to save the ₹1,260/month. It carries the Cuttlefish build,
the Android image and hours of setup; rebuilding is most of a day. The snapshots of that disk
exist for a catastrophe, not for routine thrift. They are listed under **Infrastructure → Cloud**,
which is the only place to read which ones exist: this page used to name them, and since ADR-0053
they can be deleted from the console, so a name written here goes stale the day one is pruned
(`mfarm-cf-ready` was, on 2026-10-09).

## Turn on Stop and Start from the console (one-time, costs a control-plane restart)

ADR-0038's power control is **off until this is done**, and the console says so rather than drawing
a button that 403s. Two things have to change on GCP, and the second one is why this is not a
five-minute job.

### 1. A custom role with exactly four permissions, bound to the device hosts only

Project-wide `roles/compute.instanceAdmin.v1` would let the control plane reshape the project. This
grants four verbs on two named machines.

```bash
PROJECT=mfarm-cloud
ZONE=asia-south1-c
SA=mfarm-cp@mfarm-cloud.iam.gserviceaccount.com

gcloud iam roles create mfarmHostPower --project "$PROJECT" \
  --title "MFARM host power" \
  --description "Start, stop, reset and read the device hosts. Nothing else." \
  --permissions compute.instances.get,compute.instances.start,compute.instances.stop,compute.instances.reset \
  --stage GA

# Bound PER INSTANCE, not at the project. mfarm-cp is deliberately absent from this list.
for VM in mfarm-lab; do
  gcloud compute instances add-iam-policy-binding "$VM" \
    --project "$PROJECT" --zone "$ZONE" \
    --member "serviceAccount:$SA" \
    --role "projects/$PROJECT/roles/mfarmHostPower"
done
```

### 2. The instance's OAuth scopes — **and this needs the control plane stopped**

**Scopes cap IAM.** Verified on 2026-09-12: `mfarm-cp`'s scopes are `devstorage.read_write`,
`logging.write`, `monitoring.write`, `service.management.readonly`, `servicecontrol` and
`trace.append` — no compute scope at all. A token minted from the metadata server carries those
scopes whatever the role above says, so **step 1 alone changes nothing** and the symptom is a 403
that reads like a permissions problem while the IAM policy looks perfect.

`set-service-account` only works on a TERMINATED instance, so this is a planned outage of the
console, the API and the WebDriver hub. Minutes, not hours — but pick the moment.

```bash
gcloud compute instances stop mfarm-cp --project "$PROJECT" --zone "$ZONE"

gcloud compute instances set-service-account mfarm-cp \
  --project "$PROJECT" --zone "$ZONE" \
  --service-account "$SA" \
  --scopes cloud-platform

gcloud compute instances start mfarm-cp --project "$PROJECT" --zone "$ZONE"
```

`cloud-platform` is the broad scope and the narrow one is done by the ROLE — which is the right way
round: a scope is a coarse cap and IAM is where "four verbs on these two machines" is expressible.

### 3. Tell the control plane which machines it may touch

**READ THE HOST NAME, DO NOT GUESS IT.** A worker registers under whatever `hostname` its machine
reports, and on GCE that is the internal FQDN — not the instance name. Getting this wrong produces
no error at all: the allow-list simply matches nothing, no button appears, and there is nothing in
any log to say why.

```bash
# on mfarm-cp — the names the fleet actually registered under
docker exec $(docker ps -q -f name=postgres) \
  psql -U mfarm -d mfarm -c 'SELECT hostname, state FROM hosts ORDER BY hostname'
```

On the first farm (checked 2026-09-13) that was `mfarm-lab.asia-south1-c.c.mfarm-lab.internal`; on
`mfarm-cloud` the project part changes with it, so read it rather than copy this line. The
GCE instance is plain `mfarm-lab` — which is exactly what the `<host>=<instance>:<zone>` form is for:

```bash
# deploy/.env on mfarm-cp
GCP_PROJECT=mfarm-cloud
MFARM_POWER_INSTANCES=mfarm-lab.asia-south1-c.c.mfarm-cloud.internal=mfarm-lab:asia-south1-c
```

The startup log prints the resolved list — `powerInstances: <host>-><instance>@<zone>` — and the
Infrastructure page says plainly when power is configured and nothing on the farm matches it.

**This list is the actual security boundary, not a convenience.** `hosts.hostname` is a string a
worker chooses for itself at registration, so a control plane that resolved host names to instance
names would let a misconfigured agent put a Stop button for the control plane on the console.
Nothing outside this list is reachable, and the control plane additionally refuses to act on the
instance it is running on.

Restart the API and the Infrastructure page grows Start, Stop and Restart on the listed hosts only.
`deploy/farm-online.sh` keeps working and is still the right tool when the console itself is down.

### 4. The inventory needs a SECOND role, read-only and project-wide

You cannot scope a `list` to an instance, so the Cloud section cannot use the narrow binding above.
It gets its own role — no verbs, bound at the project — and that asymmetry is the point: the
dangerous permissions stay attached to two named machines.

```bash
gcloud iam roles create mfarmCloudInventory --project "$PROJECT" \
  --title "MFARM cloud inventory" \
  --description "Read the project's instances, disks, addresses and snapshots. No verbs." \
  --permissions compute.instances.list,compute.instances.get,compute.disks.list,compute.addresses.list,compute.snapshots.list \
  --stage GA

gcloud projects add-iam-policy-binding "$PROJECT" \
  --member "serviceAccount:$SA" \
  --role "projects/$PROJECT/roles/mfarmCloudInventory"
```

### 5. Prices, so the page can show money rather than only sizes

Unset means the estate is listed with its SIZES and no currency, which is still useful. These are
facts about **your** bill; the product will not invent them.

```bash
# deploy/.env — asia-south1 list prices as of 2026-09, in rupees. CHECK THEM AGAINST YOUR BILL.
CLOUD_DISK_RATE=8.5          # per GB per month (pd-balanced)
CLOUD_SNAPSHOT_RATE=2.2      # per GB per month, on bytes STORED
CLOUD_ADDRESS_RATE=0.83      # per hour, while NOT on a running instance
CLOUD_INSTANCE_RATES=mfarm-lab=65,mfarm-cp=2.7
```

**`CLOUD_ADDRESS_RATE` is the one worth understanding.** GCE bills a reserved address whenever it is
not attached to a running instance, so stopping the device host *starts* a charge rather than ending
one. The Cloud section says `BILLED — not on a running instance` against exactly those.

### 6. Take and delete snapshots from the console (ADR-0053)

The Cloud page is read-only until both halves below are done. It then offers **Snapshot** on each
disk you list and **Delete** on their older snapshots. It never deletes the newest restore point of
a disk, and never a snapshot of a disk that is not on the list.

```bash
PROJECT=mfarm-cloud; SA="mfarm-cp@$PROJECT.iam.gserviceaccount.com"
gcloud iam roles create mfarmSnapshots --project "$PROJECT" --title "MFARM snapshots" --description "Take and delete disk snapshots from the console." --permissions compute.disks.createSnapshot,compute.snapshots.create,compute.snapshots.get,compute.snapshots.delete,compute.snapshots.setLabels --stage GA
gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$SA" --role "projects/$PROJECT/roles/mfarmSnapshots" --condition=None
```

The role is project-wide because a snapshot is a project-level resource. The list below is what
narrows it: nothing outside it can be snapshotted, and no snapshot of anything outside it can be
deleted.

```bash
# deploy/.env on mfarm-cp — the DISK names, not the host names
MFARM_SNAPSHOT_DISKS=mfarm-cp:asia-south1-c,mfarm-lab:asia-south1-c
```

**Recreate the API, do not restart it.** A plain restart keeps the old environment, so the new
line would never be read. This is the command the deploy uses, and it keeps the image already
running because `deploy/.env` pins it:

```bash
docker compose -f deploy/docker-compose.prod.yml up -d --no-deps api
```

The startup log prints `snapshotDisks: mfarm-cp@asia-south1-c, …`, and `capabilities.snapshots` in
`/v1/infra/overview` turns true.

**The first snapshot you take from the console is the first time this meets the real cloud.** It is
tested against a fake provider only. If the provider refuses, the toast says which permission.

### A device host stops itself after an idle hour (ADR-0054)

With power configured, the control plane stops a fleet host that has had nothing to do for 60 minutes:
no session, no device in use or resetting, nothing queued for its region and no AI run. The
Infrastructure card says when ("Idle. Stops itself at 21:40") or what is keeping it on. The stop is
an ordinary `stop-host` row in Events, by `the farm (idle stop)`, with the reason. Start the host
from the console as usual: a Start counts as activity, so it gets a full hour.

```bash
# deploy/.env on mfarm-cp, then restart the API
MFARM_IDLE_STOP_MINUTES=60     # the default; 0 turns it off; up to 10080 (a week)
```

A suite that pauses for longer than the limit will find the host stopped. Since ADR-0081 its next
session starts it again (below).

### A queued session starts a stopped host (ADR-0081)

When a session is queued for a region and no fleet host there is UP or DRAINING, the control plane
starts one: the most recently powered host on `MFARM_POWER_INSTANCES`. The start is an ordinary
`start-host` row in Events, by `the farm (auto start)`. The caller is told "the farm is starting one
(…): about 8 minutes" on the 202 and on every poll, and the CLI prints it. A failed start is tried
again only after the cool-down, and the caller is told it failed and why. An enrolled or retired host
is never started.

```bash
# deploy/.env on mfarm-cp, then restart the API
MFARM_AUTO_START=off                   # on by default wherever power is configured
MFARM_AUTO_START_COOLDOWN_MINUTES=15   # between two starts in one region
MFARM_AUTO_START_MAX_PER_DAY=8         # starts by the farm in 24 hours, farm-wide
MFARM_AUTO_START_ETA_MINUTES=8         # what the caller is told to expect
```

The default `--wait` of `mfarm run` is 300 seconds, which is shorter than a host start. A CI job on
a farm that stops itself should set `wait: '900'`. A run that gives up anyway exits 75; its retry
finds the host up, because a started host stays on for its idle hour.

### Turning it off again

Remove `MFARM_POWER_INSTANCES` and restart. The buttons disappear and the page goes back to saying
power is a laptop operation. The IAM binding can stay or go; with no allow-list nothing uses it.

## Close what the cloud leaves open (one-time, ADR-0049)

Four changes to the GCP project, none of them to this repository. Each is followed by the command
that shows whether it has been done, so this section never has to be believed.

```bash
PROJECT=mfarm-cloud; ZONE=asia-south1-c
```

### 1. The device host stops being the project's Editor

`mfarm-lab` was created with the Compute Engine default service account, which can read the backup
bucket. `set-service-account` **only works on a stopped instance**, so do this while it is off.

```bash
gcloud iam service-accounts create mfarm-lab --project "$PROJECT" \
  --display-name "MFARM device host"
SA="mfarm-lab@$PROJECT.iam.gserviceaccount.com"
for role in roles/logging.logWriter roles/monitoring.metricWriter; do
  gcloud projects add-iam-policy-binding "$PROJECT" \
    --member "serviceAccount:$SA" --role "$role" --condition=None
done
gcloud compute instances set-service-account mfarm-lab --project "$PROJECT" --zone "$ZONE" \
  --service-account "$SA" --scopes logging-write,monitoring-write

# check: the account is mfarm-lab@…, and no scope mentions devstorage
gcloud compute instances describe mfarm-lab --project "$PROJECT" --zone "$ZONE" \
  --format='yaml(serviceAccounts)'
```

To undo it, run `set-service-account` again with the default account
(`<project-number>-compute@developer.gserviceaccount.com`) on the stopped instance.

### 2. Ports 22 and 3389 close to the internet

**Do this from a checkout that has ADR-0049's tooling**, or `farm-online.sh` will hang at "Waiting
for SSH": without `--tunnel-through-iap`, gcloud dials the public address.

```bash
# nothing listens on 3389; both machines are Ubuntu
gcloud compute firewall-rules delete default-allow-rdp --project "$PROJECT"
# SSH from Google's IAP range only
gcloud compute firewall-rules update default-allow-ssh --project "$PROJECT" \
  --source-ranges 35.235.240.0/20

# check: no rule opens 22 or 3389 to 0.0.0.0/0 …
gcloud compute firewall-rules list --project "$PROJECT" \
  --format='table(name,sourceRanges.list(),allowed[].map().firewall_rule().list(),disabled)'
# … port 22 no longer answers from outside (this should time out) …
nc -z -G 5 farm.mfarm.app 22 && echo "STILL OPEN" || echo "closed"
# … and the tunnel still works
./deploy/farm-check.sh
```

To undo the SSH half: the same `update` with `--source-ranges 0.0.0.0/0`.

### 3. The control plane's disk gets a snapshot

The six-hourly dump covers the database. This covers what is only on the disk: `deploy/.env`,
`deploy/secrets`, Caddy's certificates and the app store. It is taken from a running machine, so it
is crash-consistent: Postgres recovers from it the way it recovers from a power cut. It costs about
₹2.2 per stored GB per month.

```bash
gcloud compute snapshots create "mfarm-cp-$(date +%Y%m%d)" --project "$PROJECT" \
  --source-disk mfarm-cp --source-disk-zone "$ZONE" --storage-location asia

# check
gcloud compute snapshots list --project "$PROJECT" --filter='sourceDisk~mfarm-cp$' \
  --format='table(name,creationTimestamp.date(),storageBytes,status)'
```

It also appears under **Infrastructure → Cloud** in the console within a minute.

For a **daily** snapshot rather than one, run `deploy/snapshot-schedule.sh` once (ADR-0074; see
"Disaster recovery" below). It creates the schedule and attaches it, and `--check` proves it later.

### 4. The control plane cannot be deleted by accident

```bash
gcloud compute instances update mfarm-cp --project "$PROJECT" --zone "$ZONE" --deletion-protection

# check: True
gcloud compute instances describe mfarm-cp --project "$PROJECT" --zone "$ZONE" \
  --format='value(deletionProtection)'
```

## Disaster recovery: what leaves the machine, and how it comes back (ADR-0074, #393)

Four copies, each checked by something that runs. Set up once (the commands are the owner's; the
fix-all hand-over has them), then proved by the drill.

| What | Where | How often | What proves it |
|---|---|---|---|
| Postgres dumps | every `BACKUP_BUCKET` target | 6 h (copied within 15 min) | `.offsite-receipt` → `MfarmBackupNotOffsite`; `DRILL_BUCKET=` drill |
| Uploads and evidence (`mfarm_appstore`, `mfarm_artifacts`) | `<target>/files/appstore`, `<target>/files/artifacts` | 15 min, incremental | `.files-receipt` → `MfarmFilesNotOffsite`; `DRILL_FILES=` drill |
| `deploy/secrets/*` (the signing key opens the AI vault) | Secret Manager, `mfarm-escrow-*`, optionally another project | on every change (re-run the script) | `deploy/escrow-secrets.sh --check`; `DRILL_ESCROW=1` drill |
| The whole `mfarm-cp` disk | snapshots, multi-region `asia`, 14 days | daily 21:30 UTC | `deploy/snapshot-schedule.sh --check`; `gcloud compute snapshots list` |

Only the second bucket and an `ESCROW_PROJECT` survive losing the project (#320, #394). The
snapshots and the first bucket are the fast path, not the survival path.

### Set up (once)

1. A second bucket outside the project: add it to `BACKUP_BUCKET` in `deploy/.env`, space-separated
   after the first, and give `mfarm-cp`'s service account `storage.objectCreator` and
   `storage.objectViewer` on it.
2. Recreate the sidecar so it reads the new settings and mounts: `docker compose -f
   deploy/docker-compose.prod.yml --env-file deploy/.env up -d backup-offsite`. A deploy restarts
   only the API, so nothing else does this.
3. On `mfarm-cp`, from the checkout: `deploy/escrow-secrets.sh` (needs the Secret Manager API and
   `roles/secretmanager.admin` for whoever runs it; `ESCROW_PROJECT=<other project>` to put it
   elsewhere). Run it again after any secret changes.
4. From any machine with gcloud: `deploy/snapshot-schedule.sh`.

### Prove it (monthly, and after any change to the above)

On `mfarm-cp`, from the checkout:

```bash
DRILL_BUCKET=gs://<the OTHER bucket> DRILL_FILES=gs://<the OTHER bucket>/files DRILL_ESCROW=1 \
  PG_CONTAINER=mfarm-postgres-1 ./deploy/restore-drill.sh
deploy/snapshot-schedule.sh --check
```

`DRILL PASSED … N files intact, secrets restored from escrow and identical` is the answer. Write the
date and the time it took into HANDOFF.

### Bring it back

- **The disk died, the project is fine:** create a disk from the newest `mfarm-cp-daily` snapshot,
  boot a VM on it with the same name, zone and address. Everything comes back at once.
- **The project is gone:** rebuild with `deploy/project-up.sh` in the new project, then
  - secrets: `deploy/escrow-secrets.sh --restore deploy/secrets` (with `ESCROW_PROJECT` naming
    where they were escrowed) before the first start, so the new farm signs with the old key and
    the AI vault opens;
  - database: download the newest pair from the outside bucket into `deploy/backups/` and restore
    it as "Restoring" in `deploy/README.md` says;
  - files: `gcloud storage rsync --recursive gs://<bucket>/files/appstore
    /var/lib/docker/volumes/mfarm_appstore/_data`, and the same for `artifacts`, before the API
    starts.

## Turn on AI runs (any model provider)

MFARM pays the provider and bills per step, so this is the farm's own key. It is not tied to a
vendor: `MFARM_AI_PROVIDER` names the **wire protocol**, and `openai` means any OpenAI-compatible
endpoint. The model must accept images and tool calls.

### Vertex AI (Gemini): the farm's default, with no key (ADR-0071)

On a Google Cloud farm the API signs in to Vertex AI as the control plane's own service account, through
the VM's metadata server. Nothing goes in `deploy/.env`: `docker-compose.prod.yml` already sets
`MFARM_AI_PROVIDER=vertex`, the model defaults to `gemini-3.8-flash` and the location to `global`, and
the project is the VM's own. What it needs is cloud-side, and the owner's (Owner role on the project):

```sh
gcloud services enable aiplatform.googleapis.com --project mfarm-cloud
gcloud projects add-iam-policy-binding mfarm-cloud --member=serviceAccount:mfarm-cp@mfarm-cloud.iam.gserviceaccount.com --role=roles/aiplatform.user --condition=None
```

The VM also needs the `cloud-platform` access scope. `mfarm-cp` has it (read on 2026-12-25 with
`gcloud compute instances describe mfarm-cp --zone asia-south1-c --format="value(serviceAccounts[0].scopes)"`).
A VM without it must be stopped to change it, which takes the farm down for a few minutes.

Read back, then smoke-test with three real calls through the farm's own provider code (about ₹1):

```sh
gcloud services list --enabled --project mfarm-cloud --filter=config.name=aiplatform.googleapis.com --format="value(config.name)"
gcloud projects get-iam-policy mfarm-cloud --flatten="bindings[].members" --filter="bindings.role=roles/aiplatform.user" --format="value(bindings.members)"
$CP 'sudo docker exec mfarm-api-1 node --experimental-strip-types apps/api/scripts/vertex-smoke.mjs'
```

`PASS` three times (a probe, a tool step, a JSON answer) means the farm can call Gemini. Each line gives
the model, its tokens, its price and its latency. A `403 … PERMISSION_DENIED` names what is missing: the
API, the role (IAM takes up to seven minutes to apply), or the scope.

**The API probes the model once at start** (D130), so after a deploy the readiness strip already says
whether Vertex answers, with Google's words. A provider refused for its credentials is tried again 15
minutes later, or at once when the API is recreated:
`$CP 'cd ~/mfarm && docker compose -f deploy/docker-compose.prod.yml up -d --no-deps --force-recreate api'`.

**Then the first real run:** start the lab (Infrastructure › Hosts) and run, on the control plane,
`MFARM_API_KEY=$(cat ~/mfarm/deploy/.state/api_key) BENCH_OUT=/tmp/bench.json node deploy/ai-first-run.mjs`.
It refuses to start unless readiness says go, then runs an English-described test, one exploration of
the benchmark app per persona (`PERSONAS`, default `builtin:grace`) and scores the benchmark. It prints
the recall, the planted bugs missed, the cost and every failure. Pass `BENCH_APK=<pantry.apk>` if the farm
has no build of `dev.mfarm.bench` yet. `node deploy/bench-gate.mjs /tmp/bench.json --record` records the
first baseline.

- Other settings: `MFARM_AI_MODEL` (a Gemini id in `pricing.ts`, or name its price in
  `MFARM_AI_PRICES`), `MFARM_AI_STRONG_MODEL`, `MFARM_AI_VERTEX_PROJECT`, `MFARM_AI_VERTEX_LOCATION`
  (`global`, `us`, `eu` or a region; a regional endpoint costs about 10% more and serves fewer models).
- From a laptop, with an access token in place of the metadata server (it lasts an hour):
  `MFARM_AI_PROVIDER=vertex MFARM_AI_VERTEX_PROJECT=mfarm-cloud MFARM_AI_API_KEY=$(gcloud auth print-access-token) node --experimental-strip-types apps/api/scripts/vertex-smoke.mjs`.
- `mfarm_ai_model_retries_total{provider,reason}` counts requests Vertex made the farm send again
  (`rate_limited`, `server_error`, `resized`, `no_thinking`, `malformed_call`, `token_refresh`).
- Vertex cannot be the fallback provider. An Anthropic or OpenAI-compatible fallback works beside it.
- The trial credits pay until about 2027-03-04. After that the project needs a billing account, or
  every call is refused and the readiness strip says so.

### Any other provider, with a key

| You have a key from | `MFARM_AI_PROVIDER` | `MFARM_AI_BASE_URL` | `MFARM_AI_MODEL` (example) |
|---|---|---|---|
| Anthropic | `anthropic` (or unset) | unset | `claude-opus-5` (default) |
| OpenAI | `openai` | unset | `gpt-5` |
| Google Gemini | `openai` | `https://generativelanguage.googleapis.com/v1beta/openai` | `gemini-2.5-pro` |
| OpenRouter (any vendor behind one key) | `openai` | `https://openrouter.ai/api/v1` | `anthropic/claude-opus-5` |
| **Groq free tier** (no card; what the farm verified on, 2026-09-26) | `openai` | `https://api.groq.com/openai/v1` | `qwen/qwen3.8-27b` — its only model with image + tools |
| Self-hosted (Ollama, vLLM, LiteLLM) | `openai` | your server's `/v1` URL | whatever it serves |

Write the values without echoing the key into your shell history. `read -s` keeps it off the screen,
and the key travels on stdin, never on a command line:

```sh
read -rs AI_KEY && printf '%s' "$AI_KEY" | $CP 'cd ~/mfarm/deploy && K=$(cat) && \
  sed -i "/^MFARM_AI_\(API_KEY\|PROVIDER\|BASE_URL\|MODEL\)=/d; /^ANTHROPIC_API_KEY=/d" .env && \
  { echo "MFARM_AI_API_KEY=$K"; echo "MFARM_AI_PROVIDER=anthropic"; echo "MFARM_AI_MODEL=claude-opus-5"; } >> .env && \
  chmod 600 .env'; unset AI_KEY
```

Change the three `echo` lines to match the table (add `MFARM_AI_BASE_URL=...` if you need it). Then
recreate the API so it reads `.env`. A plain restart keeps the old environment. Use the same command
the deploy uses, pinned to the image already running:

```sh
$CP 'cd ~/mfarm && docker compose -f deploy/docker-compose.prod.yml up -d --no-deps api'
$CP 'cd ~/mfarm && docker compose -f deploy/docker-compose.prod.yml logs api 2>&1 | grep -m1 "\"ai\""'
```

The log line should read something like `"ai":"anthropic claude-opus-5, 2 at once, every 2000ms"`.
`off (no MFARM_AI_API_KEY)` means the key did not arrive. If the API refuses to start, the log names
the variable at fault: an unknown provider, `openai` with no model, or a base URL that is not http(s).
To turn AI off again, delete `MFARM_AI_API_KEY` (and any `ANTHROPIC_API_KEY`) and recreate the same way.

**On a free tier, set two more lines** — measured on Groq's (7,000 input tokens a minute; a step
counts ~4.4k, a diagnosis ~17.5k before trimming):

```
AI_MAX_CONCURRENT_RUNS=1          # two runs at once starved each other into model_error
MFARM_AI_MAX_INPUT_TOKENS=6000    # a request over the provider's cap is refused outright (413)
```

**Output is capped for you.** Groq's free tier also allows only 1,000 OUTPUT tokens a minute and refuses
outright a request that might need more; one that names no cap is assumed to need ~1,750, so every call
was refused (D54, 2026-09-27). The `openai` provider now learns the tier's limit from that refusal and
asks again at once for at most half of it (500 — a step's answer is 60 tokens at the median, 236 at
most). Nothing to set. `MFARM_AI_MAX_OUTPUT_TOKENS=<n>` caps it from the first call instead, for a
provider that refuses without saying its limit.

Expect about one step every 35 seconds: the model answers in under a second, and the rest is the
retry below waiting out the per-minute cap. **And about 45 steps a DAY**: Groq's free tier also caps
200,000 tokens per day, and past it every run stops on its first step with `model_error` naming
"tokens per day (TPD)" until the window rolls forward. GitHub Models is not an option — it was retired
2026-07-30, and `models.github.ai` answers a plain `200 OK` to every path, so a probe looks healthy.

**A rate-limited key is fine; an empty one is not.** On a free or low tier the `openai` provider waits
out a `429`/`5xx`: it honours `Retry-After` (or Gemini's `retryDelay`), else backs off 1s, 2s, 4s…,
at most 60s a wait and 120s a call, because the run's device session drops after 300s idle. A
provider that asks for longer (a daily cap) fails the step at once with its number in the message.
A `402` ("prepayment credits are depleted") is not retried: the key is valid but the account needs
money, and every run will stop on its first step as `model_error`. Probe a key before installing it:

```sh
curl -s -H "Authorization: Bearer $AI_KEY" -H 'content-type: application/json' \
  "$MFARM_AI_BASE_URL/chat/completions" -d "{\"model\":\"$MFARM_AI_MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"say ok\"}]}"
```

### A fallback provider, and what "not ready" means (ADR-0044)

Every model call reports to a health tracker. While the provider is down or rate-limited the console's
**Start AI run**, each saved test's **Run** and **Explain this failure** are disabled with the reason and
the time it lifts, and the API refuses the same way (`503 ai_not_ready`). A run started by an **upload**
waits in the queue instead and starts by itself when the provider is back (given up after 6 hours, with
the reason, nothing billed). Check it from anywhere:

```sh
curl -s -H "Authorization: Bearer $KEY" "https://farm.mfarm.app/v1/ai/readiness?platform=android" | jq '.blocking, .message'
```

| It says | What it means | What to do |
|---|---|---|
| *daily allowance … is used up* | The provider's free tier cap (429 with a long wait) | Wait for the time shown, or add a fallback. Saved tests with a route (`route vN`) still run — they replay without AI (ADR-0046) |
| *is rate-limiting* | A per-minute cap | Nothing; it lifts within a minute |
| *no credit left* / *rejected* / *not available to this key* | 402 / 401 / 404 — the key itself | Fix the key or model; re-checked every 15 minutes |
| *device host is stopped* | Every device of that platform is quarantined by a stop | Start it: Infrastructure › Hosts |
| *budget is used up* | The org's monthly AI budget | Wait for the 1st, or raise `orgs.ai_monthly_budget_inr` |

**A fallback provider** is used only while the primary cannot serve. Four more lines in `deploy/.env`,
the same meanings as the primary's (a different vendor is the useful kind — a second key on the same
provider shares its outage and its free allowance):

```
MFARM_AI_FALLBACK_API_KEY=…
MFARM_AI_FALLBACK_PROVIDER=openai
MFARM_AI_FALLBACK_BASE_URL=https://openrouter.ai/api/v1
MFARM_AI_FALLBACK_MODEL=…
```

Recreate the API as above; its `"ai"` log line then ends `…, fallback openai via openrouter.ai …`.
Each step of a run records the model that answered it, so a run half-served by the fallback says so.

### What a call is billed, and a stronger model (ADR-0046)

**A call is billed from what it used**: its measured tokens × its model's list price × 3, rounded up
to the paisa, written into `ai_steps.price_inr` when it answers. Only the first step of a call is
charged — a call may name several actions — and a step the runner takes by rule (a permission prompt)
is free. The console quotes an *estimate* of a typical call on this farm's model (`GET /v1/ai/pricing`).
List prices live in `apps/api/src/ai/pricing.ts`. A model that table does not know is billed as
`claude-sonnet-5`, never free, and the `"ai"` log line says so:
`…; billed at list price unknown for <model> — billed as claude-sonnet-5; set MFARM_AI_PRICES`. Name
its price in `deploy/.env`, dollars per million tokens:

```
MFARM_AI_PRICES=mistral-large-9=2/6,another-model=0.5/1.5/0.05   # model=input/output[/cached input]
```

**A fast model for acting, a strong one when it matters.** Set `MFARM_AI_MODEL` to a fast, cheap vision
model and `MFARM_AI_STRONG_MODEL` to a stronger one on the same provider: every acting call uses the
first; Pro's plan, and the call after two turns in a row went wrong, use the second. On Anthropic:

```
MFARM_AI_MODEL=claude-haiku-4-5
MFARM_AI_STRONG_MODEL=claude-sonnet-5
```

(Haiku refuses `effort` and adaptive thinking; the provider drops both for it.)

**Several actions in one answer** (`MFARM_AI_PARALLEL_TOOLS`) is on for `anthropic` and OFF for
`openai`-compatible servers unless set to `true`: whether a model there can write several tool calls
in one answer depends on the model, and one that cannot fails the call outright (D56 — qwen on Groq).
The `"ai"` log line says `several actions an answer` or `one action an answer`. The log line then
reads `anthropic claude-haiku-4-5 (strong: claude-sonnet-5), …`. `MFARM_AI_FALLBACK_STRONG_MODEL`
does the same for the fallback provider.

## Connect a tool: webhooks in, writes out (ADR-0059)

Since #298 the farm stores signed webhook deliveries from GitHub and Linear, and keeps an outbox for
writes to GitHub, Linear and Slack. **Nothing acts on either yet.** The missions that read the events
and the senders that post the writes come with P1-4 (Slack), P1-5 (Linear) and P1-11 (the GitHub
App). Until then, a connection shows that deliveries arrive and pass their signature check. There is
no console page for it yet, so use the API with a `full` key (an `automation` key is refused):

```bash
FARM=https://farm.mfarm.app
curl -s -X POST $FARM/v1/integrations -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"provider":"github","label":"the app repository"}'
SECRET=$(openssl rand -hex 32)
curl -s -X PUT $FARM/v1/integrations/<id>/credentials/webhook_secret -H "Authorization: Bearer $KEY" \
  -H 'content-type: application/json' -d "{\"value\":\"$SECRET\"}"
```

Then in the tool:
- **GitHub:** the repository's Settings → Webhooks. Payload URL `$FARM` plus the `webhookPath` the
  first call returned, content type `application/json`, and `$SECRET` as the secret. GitHub sends a
  `ping` at once.
- **Linear:** Settings → API → Webhooks, with the same URL. Linear makes its own signing secret: set
  that one on the farm instead of `$SECRET`.

`GET $FARM/v1/integrations` then shows `lastDeliveryAt`, `deliveriesLast24h` and, when a delivery
was turned away, `lastRejected.reason`: no secret set, a signature that does not match, a body that
is not JSON, or (Linear) a delivery more than a minute off the farm's clock.
`GET $FARM/v1/integrations/<id>/events` lists what arrived. No route returns a secret, and setting
one again replaces it.

**The alerts:**
- **`MfarmIntegrationDeliveriesRejected`:** the secret in the tool and on the farm differ, or someone
  is sending forged deliveries. Set the secret again on both sides.
- **`MfarmIntegrationWritesFailing`:** a tool is refusing or not answering. Writes are being retried,
  and nothing is lost yet.
- **`MfarmIntegrationWriteDead`:** a write was given up on. `GET $FARM/v1/integrations/<id>/outbox`
  says why: `auth` means set the token again; `bad_payload` means the request itself was wrong.

Deliveries and settled writes are kept for 30 days. Rotating the farm's signing key makes every
integration credential unreadable, as it does every named secret, and the list shows
`readable: false` until each one is set again.

## Run a build smoke mission (ADR-0056, ADR-0058)

A mission runs every saved test set to "run on every new build" of an app, against one build. It
goes through all eight stages:

- **No model decides anything** outside the AI runs it queues.
- **Understand and author are skipped,** with their reasons.
- **The mission's runs act under the action policy** (see "Decide a risky action").

Start one with a `full` key or from a signed-in session. An `automation` key is refused.

**From the console:** AI → **Missions**. Pick a build, tick "This is a staging build" only if it is
one, and press Start. The mission's page shows the eight stages as the farm records them, live, with
the tests it picked and links to the runs it queued. Whatever its runs wait on appears there with
the same buttons as the approval queue. Cancel is offered only while it runs.

From a script:

```bash
curl -s -X POST https://farm.mfarm.app/v1/missions -H "authorization: Bearer $MFARM_KEY" -H 'content-type: application/json' -d "{\"kind\":\"build_smoke\",\"build\":\"$BUILD_ID\"}" | jq '.mission | {id, state}'
```

Add `"environment":"staging"` only for a staging build. It lets a destructive or financial action ask
a person instead of being refused; it never lets one run unasked.

**Follow it live:** `curl -N -H "authorization: Bearer $MFARM_KEY" https://farm.mfarm.app/v1/missions/$ID/events`
replays what already happened, then streams. `GET /v1/missions/$ID` shows the eight stages, each
with its state, who decided it, its reason and its output.

**Cancel it:** `POST /v1/missions/$ID/cancel`. This cancels its unfinished stages and asks its runs to
stop.

**Reading the result:**

- **`passed`:** every pick passed.
- **`failed`:** a pick failed. This is the test's own verdict, counted, not judged.
- **`error`:** no verdict could be reached. Either a stage failed (its `failureCategory` and
  `reason` say why), a run ended without a verdict, or no saved test listens for the app.
- **A stage in `pending` with a `failureCategory`** is retrying: 30 s, doubling to 10 minutes, five
  attempts. App crash, assertion, policy block, budget, stale fence and script failures are never
  retried.

**Timers:** the loop claims stages every `missionIntervalMs` (2 s) on the API that runs the reaper.
The execute stage looks at its runs every 15 s.

**Metrics** (P1-10): `mfarm_missions_finished_total{kind,outcome}`, `mfarm_mission_duration_seconds`,
`mfarm_mission_stages_total{stage,outcome}`, `mfarm_mission_stage_duration_seconds`,
`mfarm_mission_stage_failures_total{category,outcome}` and `mfarm_mission_model_cost_inr`, which is the
provider's price with no margin and no device time. They are counted once each settlement commits.
Sampled at scrape: `mfarm_missions_running`, `mfarm_mission_overdue_seconds_max`,
`mfarm_mission_running_seconds_max`, `mfarm_ai_runs_queued_oldest_seconds` and
`mfarm_ai_runs_running`. A mission's page and `GET /v1/missions/$ID` show its `modelCost`. The
alerts are under "Alerts and what to do".

## Explore a build every night (AI Explore E5.1)

An **explore mission** runs the same eight stages around one exploration per persona. It has no
ticket to understand and nothing to author. Its report gives findings and scores, never a verdict:

- **`passed`** means every exploration ran.
- **`error`** means one did not.

Whether the app is any good is in the findings (AI → Explore, on the build).

**By hand:**
```bash
curl -s -X POST https://farm.mfarm.app/v1/missions -H "authorization: Bearer $MFARM_KEY" -H 'content-type: application/json' -d "{\"kind\":\"explore\",\"build\":\"$BUILD_ID\",\"personas\":[\"builtin:layla\",\"builtin:ravi\"]}" | jq '.mission | {id, state}'
```

**Every night.** Open AI → Explore and pick the build. Choose the personas and an explore, improve or
map brief in the form, then press **Explore every night** on the "Every night" card. From a script:
`PUT /v1/ai/explore-schedules` with `{"appPackage", "personas", "hourUtc", "brief"?, "enabled"?, "onlyNewBuilds"?}`.

- There is one schedule per app; a second PUT replaces it.
- `DELETE /v1/ai/explore-schedules/$ID` stops it. Its missions stay.
- Each schedule starts one mission a day, at its hour (UTC), on the newest Android build of the app.
- A night whose newest build was already explored by the schedule's last mission starts nothing
  (`onlyNewBuilds`, the default).
- A schedule saved after its hour has gone first runs the next day.
- `lastNote` says why a night started nothing: no build yet, the same build, or a refusal.
- The schedules are looked at once a minute by the API (`scheduleIntervalMs`, set in `main.ts`).
- Two API processes still start a night once: the claim is one UPDATE of `last_started_on`.

A nightly costs what its explorations use: each persona up to its brief's turn budget (30, or 60 for
a map). The farm needs a model. Without one, the prepare stage fails with category `environment`
and the reason "AI runs are not switched on for this farm: it has no model key". `environment` is
retried (30 s, doubling, five attempts), so the mission ends `error` after about eight minutes, as a
smoke mission does. Seen on the farm, 2026-12-24.

## Test accounts for runs at the same time (ADR-0066)

Runs at the same time must not sign in as the same person: they log each other out and change each
other's data. A **pool** supplies some secret names and has several accounts behind them. A task
writes the names as for any secret (`{{LOGIN_EMAIL}}`), and each run leases one account of the pool.

In the console: AI testing › Secrets › Test accounts. **Make pool** takes the pool's name and the names
it supplies. Then **Add account** once per account, with its label and a value for every name. From a
script (a person or a `full` key):

```bash
curl -s -X PUT  "$FARM/v1/ai/account-pools/BUYER" -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"names":["LOGIN_EMAIL","LOGIN_PASSWORD"]}'
curl -s -X POST "$FARM/v1/ai/account-pools/BUYER/accounts" -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d "{\"label\":\"Buyer 1\",\"values\":{\"LOGIN_EMAIL\":\"$EMAIL\",\"LOGIN_PASSWORD\":\"$PASSWORD\"}}"
curl -s "$FARM/v1/ai/account-pools" -H "authorization: Bearer $KEY" | jq '.accountPools[] | {name, accounts: [.accounts[] | {label, usable, missing, heldBy}]}'
```

- A name is in the store or in one pool, never both. To move a name into a pool, delete the store's
  secret first (409 `name_in_store` until then). Tests already written with the name need no edit.
- A run takes its accounts before it asks for a phone. When every account of the pool is in use it
  waits, looking again every 2 s (`MFARM_ACCOUNT_POLL_MS`), for up to 10 minutes
  (`MFARM_ACCOUNT_WAIT_MS`). Then it ends `error` / `no_account`, saying which pool and how many of
  its accounts are usable. The answer is more accounts, or fewer runs at once
  (`MFARM_AI_MAX_CONCURRENT_RUNS`).
- A pool with no account that has every value is refused at the door (400).
- The run's page says which account it signed in as ("Signed in as Buyer 2 (pool BUYER)"), from
  `testAccounts` on `GET /v1/ai/runs/:id`. It never shows what is in the account.
- An account a run holds cannot be removed (409 `account_in_use`), nor can its pool.
- A lease comes back on every way a run ends. If one ever does not, the minute sweep logs `released
  test accounts whose runs had ended`, and a lease ends on its own after 2 hours
  (`MFARM_ACCOUNT_LEASE_MAX_MS`).
- A WebDriver script does not lease: it types its own values from its runner's secrets.

## Trace a run's model calls (ADR-0067)

```bash
curl -s -H "authorization: Bearer $MFARM_KEY" "$FARM/v1/ai/runs/$RUN/trace" | jq '{model, promptFingerprint, totals, calls: [.calls[] | {step, model, fallback, modelMs, priceInr}]}'
```

- **What each call shows.** The model that answered, its tokens and price, and `modelMs`: the wait on
  the provider alone, not the action after it.
- **Fallbacks.** `fallback: true` is a call answered by neither the run's model nor the strong model
  (ADR-0044).
- **The prompt.** `promptFingerprint` is the prompt the model was given, the same hash
  `bench/baseline.json` records beside the benchmark score.
- **Older steps.** Steps recorded before migration 092 have no latency; `totals.timedCalls` says how
  many calls were timed.
- **On the run page.** One line under the verdict gives the number of model calls, tokens, cost, the
  wait, the models and the prompt.
- **Across the farm (Prometheus).**
  - `mfarm_ai_model_calls_total{model, outcome}`, where `failed` means the run stopped on
    `model_error`;
  - `mfarm_ai_model_call_seconds{model}`;
  - `mfarm_ai_model_tokens_total{model, kind}`.

  A fallback's model is a series of its own, so `sum by (model) (rate(mfarm_ai_model_calls_total[1h]))`
  shows how much the fallback carried.

**A card number the app shows** is masked to its last four (`•••• 4242`) in what the model reads, and
painted over in its screenshot, on every step. A run that checks "the card ending 4242" still can.
An order number of the same length is left alone, because a card number must have a card network's
prefix and length and a valid check digit.

## Check that a release build keeps its sensitive screens secret (ADR-0068)

A staging build may let the farm capture its payment and one-time-code screens; a release build must
set `FLAG_SECURE` on them. List each app's sensitive screens once, with the deep link that opens each:

```sh
curl -X PUT "$U/v1/ai/secure-screens/com.example.shop" -H "authorization: Bearer $FULL_KEY" \
  -H 'content-type: application/json' \
  -d '{"screens":[{"name":"Saved card","deepLink":"shop://wallet/card","shows":"Saved card"},
                  {"name":"Enter code","deepLink":"shop://otp"}]}'
```

or in the console, AI settings, "Release check". Then, from the release job, check the build it uploaded:

```sh
curl -X POST "$U/v1/ai/release-checks" -H "authorization: Bearer $CI_KEY" \
  -H 'content-type: application/json' -d '{"appId":"<build id from the upload>"}'
```

It answers 201 with the run. Poll `GET /v1/ai/runs/<id>` until `status` is `passed`, `failed` or
`error`:

- `failed`: a screen could be captured; the summary names it.
- `error` with `stopReason` `not_judged`: a screen was not reached (its deep link landed elsewhere,
  or it did not show its words) or its picture could not be read.

An `automation` key may start a check, because it calls no model and costs nothing. Only a person or
a full key may change the list. No picture is kept. To check the judgement against a real device, the
benchmark app has one screen of each kind: `pantry://card` refuses capture and `pantry://receipt`
does not.

## The benchmark gate (AI Explore E5.3)

A change to the explorer's prompt or model may not find fewer of the benchmark's planted bugs
(`bench/android`) than the one before it. The gate has two halves:

- **In CI.** `bench-gate.test.ts` hashes what the explorer is told: its system prompts, every brief,
  the tools and their schemas, and the limits of a run. The test fails when that hash is not the one
  in `bench/baseline.json`. After a deliberate change, run
  `npm run -s bench:fingerprint -w apps/api` and commit the file. A score measured on the old prompt
  stays in it, marked `"stale": true`.
- **On the farm, after the deploy.** The farm can only measure the prompt it runs, so this half comes
  after the merge. Explore a build of the benchmark app with the usual personas, then:

```bash
curl -s -H "authorization: Bearer $MFARM_KEY" "https://farm.mfarm.app/v1/ai/bench?build=$BUILD_ID" > bench.json
node deploy/bench-gate.mjs bench.json            # PASS or REFUSED, and why
node deploy/bench-gate.mjs bench.json --record   # on PASS, writes bench/baseline.json: commit it
```

The gate refuses a score when:

- the farm ran another prompt (`promptFingerprint` in the answer). Measure the deployed commit.
- recall dropped (`--allow-drop N` lets N planted bugs go).
- findings that match no planted bug grew by more than 2 (`--allow-noise N`). They may be real bugs
  nobody planted or false findings, so read them first.
- the answer key changed size.
- the runs found nothing at all.

A REFUSED score means the change made the explorer worse: revert it. The model the score was
measured on is recorded beside it. A model change keeps the hash and is judged by the same rule.

Until a model key is set (#397), the baseline holds the hash and no score. The first measured score
is always recorded.

## Self-serve sign-up and password reset (ADR-0076)

Both are OFF until these are set in `deploy/.env` on the control plane:

| Variable | Example | What it does |
| --- | --- | --- |
| `SMTP_URL` | `smtps://USER:PASS@smtp.example.com:465` | Turns mail on. `smtp://…:587` must offer STARTTLS. Percent-encode `@`, `:` and `/` in the password. |
| `MAIL_FROM` | `MFARM <noreply@mfarm.app>` | The sender. The domain needs SPF and DKIM for the provider, or the mail lands in spam. |
| `MFARM_PUBLIC_URL` | `https://farm.mfarm.app` | The base of every link in a mail. |
| `MFARM_SIGNUP` | `off` (default), `invite`, `open` | `invite`: an operator invites by address. `open`: anybody, after confirming the address. `open` refuses to start without mail. |

- With the three mail settings and `MFARM_SIGNUP=off`, only "Forgot password?" appears.
- An operator invites with `POST /v1/infra/signup-invites {"email": "…"}`, signed in, with the CSRF
  header. The response carries the link, which is also mailed.
- A self-serve org starts with `max_concurrent = 1` and `ai_monthly_budget_inr = 0`. Raise them in
  SQL for a customer who should have more.
- A mail that fails to send is logged as `mail not sent` (`docker compose logs api | grep 'mail not sent'`).
  It is not retried; the person asks again.
- Fleet operators are never sent a reset link. Reset one with `create-user` on the control plane.

## Decide a risky action: the approval queue (ADR-0060)

An agent run with an action policy (an MFarm Arc mission) classifies every action before it reaches
the phone. Read, navigate and type run at once. A permission grant or an outgoing message, and on a
staging build a destructive or financial action, waits for a person. Installing, leaving the app and
changing the network are always refused, and so are destructive and financial actions anywhere but
staging.

What is waiting, with the tool, its input (secrets as their placeholders), the words the rule read and
the agent's reason:

```bash
curl -s -H "authorization: Bearer $MFARM_KEY" https://farm.mfarm.app/v1/approvals | jq '.approvals[] | {id, actionClass, rule, request, deadline}'
```

Deciding takes a person signed in to the console: a key, even a `full` one, is refused with 403, so
an agent can never approve its own request. In the console it is AI → **Approvals**, whose tab
counts what waits, or the mission's own page. Each request offers Approve once, Approve for this run
and Reject until its deadline, and nothing after it. `scope: "run"` approves the same class for the rest of that
run; `once` (the default) approves this one action.

```bash
curl -s -X POST https://farm.mfarm.app/v1/approvals/$ID/decision -H "cookie: $SESSION" -H "x-mfarm-csrf: $CSRF" -H 'content-type: application/json' -d '{"decision":"approve","scope":"once"}'
```

- **Nobody answers in 15 minutes:** the row becomes `expired`, the action is not taken, and the agent is
  told to go another way. A decision after that is refused with 409.
- **The run ends first:** the row becomes `withdrawn`.
- **A decided row never changes,** even for the database owner (a trigger, migration 074).
- **Timing:** `MFARM_APPROVAL_TIMEOUT_MS`, `MFARM_APPROVAL_POLL_MS` and `MFARM_APPROVAL_KEEPALIVE_MS` (capped at
  4 minutes, under Appium's 5-minute idle limit) set it. While it waits the run reads the screen every
  minute, which keeps the device session alive. Commands do not extend the 30-minute lease, so one run
  holds at most one full wait comfortably.
- **Metrics:** `mfarm_policy_rulings_total{class,ruling}` and `mfarm_approvals_total{kind,outcome}`.
- **Drafted bugs wait in the same queue** (kind `bug`, AI Explore E5.2, migration 087). An exploration's
  findings become one draft per problem as the run ends; a repeat only adds to its count. A person
  approves once (no "for this run"), edits the title first if needed, or rejects with a reason, which
  is required. **Approving files it in Linear** when a Linear connection names a team for bugs (below);
  otherwise nothing is filed, and the draft can be copied as Markdown (`GET /v1/ai/bug-drafts/:id` →
  `markdown`). Nobody deciding in `MFARM_BUG_APPROVAL_HOURS` (default
  336, two weeks) leaves it unfiled, and it is asked about again if it is found again. Expiry happens
  when the queue or the drafts are read; nothing waits on a bug.
- **File approved bugs in Linear** (#304). An owner or admin, signed in, or a `full` key:
  1. In Linear, make a key that can create issues in the team (a personal API key `lin_api_…`, or an
     OAuth app token), and note the team's id and any label ids (Linear → Settings → API, or its
     GraphQL `teams { nodes { id name } }`).
  2. `POST /v1/integrations {"provider":"linear","label":"Bugs"}` → the connection's `id`.
  3. `PUT /v1/integrations/<id>/credentials/token {"value":"<the key>"}`: sealed, never read back.
  4. `PATCH /v1/integrations/<id> {"bugs":{"teamId":"<team id>","labelIds":["<label id>"]}}`;
     `{"bugs":{"teamId":null}}` stops it.
  From then on Approve writes an outbox row in the same transaction, and the sender makes one
  `issueCreate` (title, the draft's Markdown, a hidden `<!-- mfarm:bug-draft:<id> -->` marker). A
  retry after a lost answer searches for the marker first, so nothing files twice. The draft's
  `filed` and the console's decided list show the issue's link, or why it was not filed (an `auth`
  failure is dead at once: set the token again). Only `api.linear.app` is ever called.
- **Shadow mode's targets** (MFarm Arc P2-1, #310). `GET /v1/missions/targets?weeks=5` (1 to 12, any
  principal) and the Missions screen's "Shadow mode targets" card: each week (Monday, UTC; the last
  still going) against the plan's targets. Drafted bugs approved over judged (an expired one is shown
  beside the ratio, not in it). Saved tests with a route that passed their last 3 runs with no model
  step. Mission minutes per kind, p50 and p90, where only a ticket mission has a target. Model cost per
  mission, with device minutes beside it. Also bugs people missed in the first 30 days of drafts:
  approved, unless a person said "We already knew this" in the Decided list
  (`PATCH /v1/ai/bug-drafts/:id {"alreadyKnown":true|false|null}`, a person only, at any time). The
  budget per mission is `MFARM_MISSION_BUDGET_INR` on the API. Until someone agrees one, cost reads
  "no budget agreed". The 14-day soak is P2-6, not measured here.
- **Post the weekly report in Slack** (#310). An owner or admin, signed in, or a `full` key:
  1. In Slack, make an app with a bot token (`xoxb-…`) and the scopes `chat:write` and
     `channels:history` (`groups:history` too for a private channel). Invite the bot to the channel and
     note its id (`C…`, from the channel's details).
  2. `POST /v1/integrations {"provider":"slack","label":"Reports"}` → the connection's `id`.
  3. `PUT /v1/integrations/<id>/credentials/token {"value":"<the bot token>"}`.
  4. `PATCH /v1/integrations/<id> {"reports":{"channel":"C…"}}`; `{"reports":{"channel":null}}` stops it.
  Once a week has ended, and the hour has come (`MFARM_WEEKLY_REPORT_HOUR_UTC`, default 3, on
  Monday), the schedule loop queues that week's targets for each such connection. Each week is queued
  once, keyed `targets-week:<Monday>`. A connection made mid-week gets the last complete week at once.
  The message carries Slack's message metadata with that key. A retry after a lost answer reads the
  channel's recent history for the key first, so nothing posts twice. An `invalid_auth` is dead at
  once: set the token again. Only `slack.com` is ever called. These are not the Slack buttons (P1-4).
- **A regression every night** (MFarm Arc P1-8, #306, migration 089). A regression mission runs
  **every** live saved test of an app, not only the smoke floor, against one build. Start one from
  Missions → Test a build → Regression, or with `POST /v1/missions {"kind":"regression","build"}`.
  To run it every night, choose a build, press Every night → Run every night, or send
  `PUT /v1/ai/regression-schedules {"appPackage","hourUtc","enabled"?,"onlyNewBuilds"?}` (a person or a
  `full` key). It starts on the app's newest build at that hour (UTC), once a night however many
  processes tick. `onlyNewBuilds` is off by default, since the same build again is how a flaky test
  shows itself. When it ends, its summary (the headline and what failed) is queued once for the
  Slack reports channel above. Set `MFARM_CONSOLE_URL` on the API to make that message link the
  mission. Not in it yet: hub suites from CI (P1-1, #299), and starting a stopped device host for the
  night. ADR-0054 stops an idle one; starting one is a cost decision.
- **Draft a bug from a diagnosed failure** (ADR-0065, migration 090). On a failed result's "Explain
  this failure" diagnosis that says *Looks like an app bug*, a person presses **Draft a bug**
  (`POST /v1/ai/diagnoses/:id/draft`; a key gets 403). The draft waits in Approvals with the other
  bugs. Its evidence is "A test failed". It carries the failure, the diagnosis (labelled as the
  model's), the session's recording and log, and an AI run's steps. Approving it files it in Linear as
  above. A second diagnosis of the same failing test joins the draft while it waits. Any other
  verdict, or a session with no build recorded, is refused with a 409 that says why.

## Ship a change

**After a merge, let the auto-deployer deploy it.** `mfarm-cp` deploys main's newest Release image
every 5 minutes and logs `auto-deploy: deployed and healthy: <sha>` in `~/autodeploy.log`. A
`mfarm-deploy.sh` run by hand at the same time waits for it (D126): one deploy at a time, and one
migrator at a time. Deploy by hand only for a commit the auto-deployer will not take (a `blocked` one,
after a person has looked).

```bash
git push origin main            # CI runs; on green, Release publishes ghcr.io/rkcr007/mfarm-api:<sha>
gh run list --limit 3           # watch it
```

**Then wait.** Since ADR-0030 the control plane deploys itself: `mfarm-autodeploy.timer` asks every
five minutes whether the farm is running `main`, fast-forwards the checkout, deploys the released
image, and health-gates it. A merge normally reaches the farm within about ten minutes with nobody
typing anything.

```bash
./deploy/check-deployed.sh      # from a laptop — is it there yet?
```

Watch it decide, or make it decide now:

```bash
CP="gcloud compute ssh rkcr070707@mfarm-cp --project mfarm-cloud --zone asia-south1-c --tunnel-through-iap --command"

$CP 'tail -20 ~/autodeploy.log'                        # what each tick concluded
$CP 'cd ~/mfarm && ./deploy/auto-deploy.sh --dry-run'  # decide, change nothing
$CP 'sudo systemctl start mfarm-autodeploy.service'    # tick now, not in five minutes
$CP 'systemctl list-timers mfarm-autodeploy.timer'     # is it even scheduled
```

The verdicts are `current`, `waiting` (no image yet — Release runs after CI), `blocked` (a commit
failed its health gate and will not be retried), `paused`, and `unknown` (`git fetch` failed).

**Installing it** (once, on `mfarm-cp`):

```bash
$CP 'cd ~/mfarm && sudo -v && ./deploy/install-autodeploy-service.sh --enable'
```

The installer **chowns** `deploy/.state/autodeploy`, and that is not cosmetic. Docker creates a
missing bind-mount source as root, and the compose file mounts that directory into the API — so on
any box where a deploy happened before the installer ran, the directory already exists owned by
root and the deployer can see it and not write to it. A tick in that state exits fatal and says so
rather than running forever and recording nothing.

**Stop it deploying**, during an incident or a migration you want to watch by hand:

```bash
touch ~/mfarm/deploy/.state/autodeploy/paused     # …and rm it to resume
```

**When it refuses.** `blocked` means a commit deployed, failed its health gate, and the *image* was
rolled back to the last build that passed one. The refusal to retry is deliberate — it is what stops
one bad merge becoming a restart every five minutes. **The schema was not rolled back**, so if the
problem is a migration, the rollback has not undone it. Read `~/autodeploy.log`, fix `main`, and the
next tick picks it up; or clear the memory by hand with
`rm ~/mfarm/deploy/.state/autodeploy/failed-sha`.

**When the registry refuses.** `denied` means `docker manifest inspect` on the box was told `denied`
by ghcr.io, and nothing can deploy until that changes. **Since 2026-12-23 at 22:22 UTC `mfarm-api` is
public**, and `mfarm-cloud`'s control plane has no login and needs none. So on this farm, `denied`
first means the package went private again: open its settings on GitHub and read its visibility
before looking for a token. Before that, there was never a login on `mfarm-cloud` (D95), and the
timer said `denied` from its first tick, earlier that day. Until 2026-09-24 this read as `waiting`
and exited 0, which froze the farm on `5fa7034` for ten days while every tick reported success. A box
that must read a private package needs a login as the repo owner, with a token that has
`read:packages`:

```sh
$CP "sudo -u rkcr070707 bash -lc 'docker login ghcr.io -u <github user> --password-stdin'" < token.txt
$CP 'sudo systemctl start mfarm-autodeploy.service'    # and the next tick deploys main
```

`MfarmDeployBlocked`, `MfarmDeployerNotRunning` and `MfarmFarmBehindMain` page on all of this.

**Give the token a long life.** The 2026-09-24 login stopped working thirty days later to the minute,
and a farm already on `main` did not say so: `verdict=current` outranks `denied`, so it surfaced only
at the next merge (D85). To test the login at any time, read `released=` in `~/autodeploy.log`, not
`verdict=`. `Login Succeeded` proves nothing about pulling, because any valid GitHub token gets it.

### Deploying by hand

Still correct, and what you want on the device host (the timer is control-plane only) or when the
timer is paused:

```bash
gcloud compute ssh rkcr070707@mfarm-cp --project mfarm-cloud --zone asia-south1-c --tunnel-through-iap \
  --command 'cd ~/mfarm && git pull -q && ./deploy/mfarm-deploy.sh <sha>'
```

Short shas, branch names and `HEAD` all work — the script resolves them through git before it asks
the registry. It migrates, restarts **only** the API, and then asks the running process what commit
it is; a deploy that cannot confirm its own sha fails rather than reporting success.

**WAIT FOR THE RELEASE WORKFLOW, NOT JUST FOR THE MERGE.** `Release` runs on `workflow_run` after CI
succeeds, so for two or three minutes after a merge there is no image for that commit — and
`mfarm-deploy.sh` falls back to building one on the box. That fallback says so loudly, and on
`mfarm-cp` it does not even succeed: the build context includes `deploy/secrets/metrics_token`,
which the deploying user cannot read, so it dies with `checking context: no permission to read`.

That failure is safe — the running API is left exactly as it was, which is the same property that
makes a failed migration safe — but it wastes a deploy and reads alarmingly. Check first:

```bash
gh run list --branch main --workflow Release --limit 1
```

Same trap on the checkouts: `git merge --ff-only origin/main` on either box needs a `git fetch`
first, or it silently merges a stale `origin/main` and reports success having moved nothing.

**Confirm it landed without asking anyone**: reload the console. The header shows the running commit,
and hovering gives the full sha, CI's build time, process start and schema version.

**The live view comes back on its own now, but give it a minute.** Restarting the API drops the
agent's data-plane tunnel. Since ADR-0021 both ends ping, so the agent notices within ~60s and
redials with its own backoff — `deploy/farm-check.sh` run immediately after a deploy can still show
`no agent tunnel connected`, and re-running it shortly after is the right response.

Before ADR-0021 it never came back: the socket went half-open, no `close` event fired, and the agent
sat on a dead tunnel indefinitely while every device stayed `READY` and the console looked perfect.
The workaround was `systemctl restart mfarm-worker` after every deploy — **no longer necessary**, and
worth not doing, because that restart takes every Cuttlefish instance down with it.

Worker-side changes are their own step, and cheap — the agent adopts running cvd groups in ~0.1s, so
this does not reboot a device:

```bash
gcloud compute ssh rkcr070707@mfarm-lab --project mfarm-cloud --zone asia-south1-c --tunnel-through-iap \
  --command 'cd ~/mfarm && git pull -q && ./deploy/worker-deploy.sh'
```

**Not `git pull && sudo systemctl restart mfarm-worker`**, which is what this page said until
2026-10-10. The agent is not containerised: it runs out of the checkout and out of the checkout's
`node_modules`, and nothing in those two commands installs anything. #254 gave the agent a
dependency its first import reaches (`werift`), so from that commit on they would have stopped the
worker on start-up, five times, and left the host with no devices (D82). `worker-deploy.sh`
fast-forwards, runs `npm install`, **refuses to restart while anything the agent declares cannot be
resolved**, and then watches the worker long enough to know it stayed up.

```bash
./deploy/worker-deploy.sh --check    # on the device host: what is behind, what is missing; changes nothing
```

A restart ends any live session on that host. Look at the console first.

Rollback is the same deploy command with an older sha, because images are immutable and tagged by
commit. **Migrations do not roll back** — moving code back past one it depends on is a decision, not
a command.

## When something looks wrong

```bash
# is the API serving, and what is it?
curl -s https://farm.mfarm.app/health

# the control plane's logs
gcloud compute ssh rkcr070707@mfarm-cp --project mfarm-cloud --zone asia-south1-c --tunnel-through-iap \
  --command 'docker logs --tail 50 mfarm-api-1'

# the worker's logs (device host must be running)
gcloud compute ssh rkcr070707@mfarm-lab --project mfarm-cloud --zone asia-south1-c --tunnel-through-iap \
  --command 'journalctl -u mfarm-worker -n 100 --no-pager'

# a full WebDriver session against a real device, end to end
gcloud compute ssh rkcr070707@mfarm-cp --project mfarm-cloud --zone asia-south1-c --tunnel-through-iap \
  --command 'cd ~/mfarm && MFARM_API_KEY=$(cat deploy/.state/api_key) REGION=lab \
             node deploy/verify-webdriver.mjs'
```

**The console is unreachable but the box is up** — check the `mfarm-web` firewall tag is on
`mfarm-cp`. It follows the tag, not the address, so moving the IP without moving the tag produces a
console that answers on loopback and times out from the internet.

**The fleet says `available: 0` with devices clearly running** — read known issues 25 and 27. Since
migration 016 this self-heals on the next heartbeat; if it does not, the host is quarantined by an
operator rather than by the reaper, and only a human lifts that.

**One handset is quarantined and the rest of the farm is fine** — open it in the console. Since
migration 035 the device carries the reason and the source, and the source is what says where to
look: `host` clears itself when the host beats again, `operator` and `health` do not. **Release
quarantine** authorises ONE recovery attempt — the host resets the device and reports a health
check, and only a passing check puts it back in the pool. A failure returns it to quarantine with
the new reason, which is the sentence to act on. If it sits in `PREPARING` past ten minutes the
reaper has stopped; check the API container's log for `[reaper]` lines (ADR-0024).

**A deploy fell back to building locally** — the box could not pull `mfarm-api`. On that host,
`docker manifest inspect ghcr.io/rkcr007/mfarm-api:latest`. The package is public, so `unauthorized`
means it was made private again: make it public, or `docker login ghcr.io -u rkcr007` with a
`read:packages` token.

## Watched from outside (#391)

Prometheus and Alertmanager run on `mfarm-cp`, the machine they watch. When it dies, or Docker
stops, or the obs stack was never restarted after a reboot, they go quiet together, and quiet
looks exactly like healthy. Three things close that, and each one is the owner's to switch on
once, because each lives outside the repository:

| Layer | What it notices | Where it lives | Set up by |
|---|---|---|---|
| **Uptime check** on `https://farm.mfarm.app/health` | the console, `/v1` and `/wd/hub` are unreachable from the internet: the box, Caddy, the API, the address or the certificate | Cloud Monitoring, probed from several regions every minute; e-mail when more than one region fails for 5 minutes | `ALERT_EMAIL=<address> deploy/outside-watch.sh` |
| **Dead-man's switch** (`MfarmWatchdog`) | the alerting pipeline itself has stopped: Prometheus, Alertmanager or the box | an always-firing rule routed to a heartbeat service outside Google that e-mails when the pings stop | the ping URL in `deploy/secrets/deadman_url` |
| **Slack** | every other alert in `alerts.yml` | the incoming webhook in `deploy/secrets/slack_webhook_url` | the owner, in Slack (D119) |

**The uptime check.** `deploy/outside-watch.sh` creates an e-mail notification channel, an uptime
check named `mfarm-public-health` (HTTPS, path `/health`, the body must contain `"status":"ok"`, so
a proxy's error page served with 200 still fails) and an alert policy joining them. It finds each
by name first, so a second run changes nothing; `--check` changes nothing and exits 1 unless all
three exist. The address comes from `ALERT_EMAIL` at run time and is stored only in the channel;
it is never written into this repository. The channel needs `gcloud beta` (`gcloud components
install beta`). Uptime checks are free at this volume.

**The dead-man's switch.** `MfarmWatchdog` (`expr: vector(1)`) fires for as long as Prometheus
evaluates rules. Alertmanager's first route sends it, and only it, to the webhook URL read from
`/run/secrets/deadman_url`, re-sent every 5 minutes. Create a check on a heartbeat service
(healthchecks.io's free plan is enough: period 5 minutes, grace 10, its e-mail integration on),
then on `mfarm-cp`:

```bash
printf '%s' 'https://hc-ping.com/<uuid>' > ~/mfarm/deploy/secrets/deadman_url
sudo chown 65534:"$(id -g)" ~/mfarm/deploy/secrets/deadman_url
sudo chmod 640 ~/mfarm/deploy/secrets/deadman_url
cd ~/mfarm && docker compose -f deploy/docker-compose.prod.yml -f deploy/docker-compose.obs.yml --env-file deploy/.env up -d alertmanager prometheus
```

Within five minutes the heartbeat service shows its first ping. The file must exist before that
`up`: Compose refuses a missing secret file. An EMPTY file is accepted and every ping fails in
Alertmanager's log, so the outside check reports the farm down: the failure is loud, which is the
point. Never silence `MfarmWatchdog`; silencing it is the same as unplugging the alarm.

**Slack.** In Slack: create an app (api.slack.com/apps, "From scratch"), turn on Incoming
Webhooks, add one to the channel the alerts should land in (the channel is fixed by the webhook,
not by `alertmanager.yml`), and copy the URL. Write it to `deploy/secrets/slack_webhook_url` with
the same `chown 65534` and `chmod 640` as above, restart `alertmanager`, and send the test alert in
`deploy/README.md`. Until then, this section's two layers are the only ones that reach a person.

**Why there is no Alertmanager e-mail receiver.** It would need an SMTP account and a password on
the box, and the recipient address in `alertmanager.yml`, which is in a public repository. The
uptime check already e-mails without either, from outside the machine that might be down.

**Test all three** after setting them up: on `mfarm-cp`, `sudo systemctl stop caddy` for six
minutes, then `sudo systemctl start caddy`, and an e-mail arrives from Cloud Monitoring;
`docker stop mfarm-alertmanager-1` for fifteen minutes, then `docker start` it, and an e-mail arrives from the heartbeat service; the Slack
test alert is in `deploy/README.md`. Both stops take the console or the alerts down for that long:
do it when nobody is running a suite.

## Alerts and what to do

Prometheus evaluates `deploy/observability/alerts.yml`, and each rule's description is the first
thing to read. **On `mfarm-cloud` these fire but reach nobody yet:** the stack was started on 2026-12-23, and
Alertmanager has no receiver until the Slack webhook is installed (D119). "Watched from outside"
above is how the farm's own death reaches a person once its owner steps are done. Until then, read them in
Alertmanager (`127.0.0.1:9093` on `mfarm-cp`, through an IAP tunnel) rather than waiting to be told. Stop the lab from the console, not with `gcloud`: a
stop the control plane is not told about is a silent host and pages (ADR-0063). This section adds the first thing to do. `deploy/alerts-runbook.test.mjs` fails when a
rule has no entry here, or an entry names a rule that no longer exists. Commands for logs are under
"When something looks wrong".

**Is anything there at all**

- **`MfarmWatchdog`**: always firing, by design: the dead-man's switch (#391). It reaches only the
  outside heartbeat check, never Slack. Never silence it. If the heartbeat service says the pings
  stopped, see "Watched from outside": Prometheus, Alertmanager or `mfarm-cp` is down.
- **`MfarmControlPlaneDown`** (critical): the API's metrics listener has not answered for two
  minutes. Every other alert is unknown, not clear. Check `curl -s https://farm.mfarm.app/health`, then
  the API's log. A container that died on a new image: deploy the last good sha by hand ("Deploying
  by hand").
- **`MfarmMetricsStale`**: the API answers scrapes, but its database query fails, so every fleet
  gauge is a frozen copy. Read the API's log for the query error, and check that Postgres is up on
  `mfarm-cp` (`docker ps`).
- **`MfarmHostIdleAndBilling`**: every host has been on for two hours with nothing allocated, and is
  billed all the while. Stop it from Infrastructure → Hosts, or drain it if you are keeping it. The idle
  auto-stop should have stopped it after an hour ("A device host stops itself after an idle hour").

**Devices**

- **`MfarmDeviceResetStuck`** (critical): a device has been CLEANING for over five minutes. Its reset
  failed, and it will not come back by itself. Read the worker's log for the restore, then follow the
  fallback ladder in `docs/MVP_PLAN.md`: `powerwash_cvd`, then `stop_cvd --resume=false` and relaunch.
  Never stop the worker to get at `cvd` (see "Never stop the worker to get at `cvd`").
- **`MfarmDeviceQuarantined`** (critical): a device is drained and never scheduled. Open it in the
  console: its reason and source say where to look, and **Release quarantine** allows one recovery
  attempt (see "One handset is quarantined" under "When something looks wrong").
- **`MfarmDeviceRecoveryStuck`** (critical): a device released from quarantine has outlived its
  recovery timeout. The reaper is not running, so start with `MfarmReaperNotRunning`.
- **`MfarmDeviceOffline`**: the host has not reported a device for five minutes. Usually its cvd
  instance died, and sometimes the agent did. Read the worker's log on its host.
- **`MfarmNoUsableDevice`** (critical): every device is offline, cleaning, quarantined or evicted, and
  a CI gate pointed at the farm fails with exit 75. The device alerts above say which. A stopped
  device host comes back with "Bringing the farm back after a stop".

**Hosts**

- **`MfarmHostSilent`**: a host has not sent a heartbeat for a minute, so its devices' states are
  stale. Check that the VM is running (`gcloud compute instances list`), then read its worker's log.
- **`MfarmHostDiskLow`**: under 10% free on the agent's working volume. A restore that runs out of
  space shows up as a device stuck CLEANING. Prune the app cache and old artifacts.
- **`MfarmHostDiskCritical`** (critical): under 5% free. Resets are about to fail across the fleet.
  Prune now.
- **`MfarmHostStatsStale`**: the host is beating but has sent no machine readings for fifteen minutes.
  Its disk and load alerts are silent, not passing. Read the worker's log.
- **`MfarmHostSaturated`**: load has been over four times the core count for fifteen minutes. Tenants
  see slow frames and flaky timing, not failures. See who holds devices before adding any.

**Deploys**

- **`MfarmDeployBlocked`** (critical): a commit failed its health gate and was rolled back, and
  nothing deploys until a person looks. The image rolled back; the schema did not. Read
  `~/autodeploy.log` on `mfarm-cp`, then fix main, or clear `deploy/.state/autodeploy/failed-sha`.
- **`MfarmDeployerNotRunning`**: the auto-deploy timer has not finished a tick in half an hour. Run
  `systemctl status mfarm-autodeploy.timer`, and check that `deploy/.state/autodeploy` is writable by
  the checkout's owner.
- **`MfarmFarmBehindMain`**: the farm has run older code than main for half an hour. Read the verdict
  in `~/autodeploy.log`. `paused` means the kill switch is set. `waiting` means Release has not
  published main's image yet. `denied` means ghcr.io refused the box: check that `mfarm-api` is still
  public (see "When the registry refuses").

**Sessions and the reaper**

- **`MfarmQueueWaitLong`**: a session has waited a quarter of an hour for a device. See who holds what
  before adding hardware.
- **`MfarmReaperNotRunning`** (critical): no reaper sweep in ten minutes while the API is up.
  Abandoned sessions keep their devices and the queue is never promoted. The mission loop and the
  integration sender are started with the reaper, so a process started without `REAPER_INTERVAL_MS`
  runs none of the three. Read the API's log for `[reaper]` lines, and check `REAPER_INTERVAL_MS`.
- **`MfarmReaperFailing`**: sweeps are running and throwing. Read the API's log for the `[reaper]`
  error.

**Integrity and backups**

- **`MfarmMeteringRejected`**: a worker reported usage for a session that is not on it. Billing is
  unaffected, but the agent believes something false about the fleet. Compare the host's devices in
  the console with what its worker's log says it runs.
- **`MfarmResetsRejected`**: reset confirmations keep being refused (a stale fence, or another host's
  device), and those devices are not returning to the pool. Look for devices stuck CLEANING, and read
  the worker's log.
- **`MfarmPgPoolSaturated`**: requests are queueing for a database connection. The owner pool has five
  connections, shared with the reaper. Look in the API's log for slow queries, and at
  `pg_stat_activity`.
- **`MfarmApiErrors`**: more than one 5xx every twenty seconds, for ten minutes. A 4xx never counts.
  Find the failing route in the API's log.
- **`MfarmBackupStale`** (critical): no new database dump for over thirteen hours. Run `docker compose
  -f deploy/docker-compose.prod.yml logs backup`. Losing the database loses the fleet.
- **`MfarmBackupUnreadable`**: the API cannot read `BACKUP_DIR`, so backup freshness is unmeasured.
  Check the read-only bind mount on the api service.
- **`MfarmBackupNotOffsite`** (critical): the newest dump has not been confirmed in the bucket for an
  hour, so a lost disk is a lost farm. Run `docker compose -f deploy/docker-compose.prod.yml logs
  backup-offsite`. Usually the bucket permission or the bucket name changed.
- **`MfarmBackupOffsiteUnconfirmed`**: no backup has ever been confirmed off the machine. Either
  backup-offsite has never succeeded (its log, and `deploy/README.md` for its two IAM commands), or
  `BACKUP_BUCKET` is `none` on purpose. In that case silence this alert explicitly, so the choice is
  visible.
- **`MfarmFilesNotOffsite`**: the uploaded builds and the sessions' evidence have not reached the
  bucket for two hours (#393). The database backups are checked separately. Run `docker compose -f
  deploy/docker-compose.prod.yml logs backup-offsite` and find the `copying ... failed` line. A
  missing `storage.objects.list` or `get` on a new target bucket is the usual cause.
- **`MfarmFilesOffsiteUnconfirmed`**: no file copy has ever succeeded. Check that the `appstore` and
  `artifacts` volumes are mounted into `backup-offsite`, or that `BACKUP_FILES` is `none` on purpose,
  and then silence this alert explicitly.
- **`MfarmLiveViewHasNoAgent`**: a device host has READY devices but no agent tunnel, so every live
  view on it is dead. It is judged per host, and an enrolled laptop never counts (D84); the
  Infrastructure page marks the host tunnel-down. On the device host run `journalctl -u mfarm-worker -n50 | grep tunnel`, and check
  that the API is reachable from it at `CONTROL_PLANE_URL`.
- **`MfarmMetricSeriesDropped`**: a metric hit its cap on label combinations, so it now reports an
  incomplete picture. Find the metric whose series keep growing in `/metrics`. It is almost always a
  label that took an id, a URL or an error message. Fix the label in `metrics.ts`.

**Integrations** (see "Connect a tool")

- **`MfarmIntegrationWriteDead`**: a write was given up on, and it will not appear in the tool.
  `GET $FARM/v1/integrations/<id>/outbox` says why: `auth` means set the token again, and
  `bad_payload` means the request itself was wrong.
- **`MfarmIntegrationWritesFailing`**: a tool keeps refusing or not answering. The writes are being
  retried, so nothing is lost yet. Check the tool's status page. A `rate_limit` category means the farm
  is sending faster than the tool allows.
- **`MfarmIntegrationDeliveriesRejected`**: webhook deliveries keep failing their signature or time
  check. Either the secret in the tool and on the farm differ, so every real event is lost, or someone
  is forging deliveries. Set the secret again on both sides.

**Missions** (MFarm Arc; see "Run a build smoke mission")

- **`MfarmMissionLoopStalled`**: a stage has been due for over two minutes and nobody took it. Every
  running mission is frozen where it stands. Nothing is lost, and each resumes when the loop does. The
  loop is started with the reaper, so if `MfarmReaperNotRunning` fires too, start there. Otherwise read
  the API's log for `a mission stage threw` or `could not run the mission loop`.
- **`MfarmMissionRunningLong`**: a mission has run for over four hours. Open it at AI → Missions: its
  waiting stage says why. Runs waiting for a person show at AI → Approvals. Runs that cannot start
  are `MfarmAiQueueNotDraining`. Cancel the mission if it is not worth finishing.
- **`MfarmMissionStagesFailing`**: five or more stage failures in an hour for reasons that are the
  farm's (infrastructure, driver, network, environment, model_error, timeout). The dashboard's
  "Stage failures by category" says which. For `model_error`, check the AI page's readiness; for
  `driver` or `environment`, check the devices; for `infrastructure`, read the API's log. An app crash
  or a failed assertion never counts: those are findings.
- **`MfarmAiQueueNotDraining`**: AI runs have waited over ten minutes and none is running. A long queue
  that moves is normal, because a mission queues all its runs at once. The AI page's readiness says
  whether a model or a device is missing. A run that waits on an unreachable model is given up after
  the wait limit, with "Not started" and nothing billed.

## Bringing the farm back after a stop — two commands

Both VMs are stopped between sessions; the device host is ~95% of the cost. Everything on them
restarts itself (docker `unless-stopped`, systemd for the worker, Caddy and coturn), so this is
genuinely two commands:

```bash
./deploy/farm-online.sh     # start both machines, and re-point the media relay
./deploy/farm-check.sh      # wait for the devices, then report what is actually live
```

**Why the first one is a script rather than `gcloud compute instances start`.** The device host's
public IP is EPHEMERAL and changes on every stop/start, while coturn advertises it to browsers and
the control plane hands out `turn:<that address>` in every session's ICE block. After a restart both
point at an address that now belongs to somebody else, and the failure is silent in the worst way:
the console works, the device list is right, sessions start, and video never arrives — with an empty
relay log, because nobody ever called it. `farm-online.sh` detects the change and rewrites both ends.

The console's own address is reserved (`mfarm-lab-ip`, 34.100.138.213), so its URL and its Let's
Encrypt certificate survive a stop. Reserving one for the device host too (~₹250/month) would make
that reconcile unnecessary, and is worth it if this becomes routine.

`farm-check.sh` waits up to ten minutes, because four Cuttlefish devices cold boot after a host start.
It reports the running commit, the fleet as the CONTROL PLANE sees it, whether `/dp` reaches the
worker (a 426 is the proof), and whether the relay answers.

