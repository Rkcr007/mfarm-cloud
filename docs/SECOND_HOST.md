# Adding a second device host

**A host outage is a farm outage.** ADR-0027 and migration 038 reduce what one costs; they do not
remove it. This is the page for removing it.

**Nothing in this repo needs to change to run a second host.** That was audited in
`EXECUTION_ROADMAP.md` S7.2 and re-checked when this page was written: the allocator, the queue, the
reaper, the WebDriver hub, the metrics and the console are all per-host already, and `/dp/*` on the
deployed farm relays through the API rather than naming one worker. What *did* assume a single host
was the tooling in `deploy/`, and that is fixed — see §5.

> **This costs money.** A second `n2-standard-16` is another **~₹65/hour while running** and
> **~₹1,260/month in disk even stopped**. Nothing below is reversible for free: deleting the disk is
> what stops the standing charge, and deleting the disk throws that host's devices away.
>
> **And on a free trial it does not fit at all.** A trial allows 12 vCPUs across every region
> (`CPUS_ALL_REGIONS`) and cannot ask for more. `mfarm-cloud` already uses 10 — the control plane's
> e2-medium and the first host's n2-standard-8 — so a second host waits for the billing account to
> be upgraded.

---

## 1. What you actually get

| | one host | two hosts |
|---|---|---|
| a host dies | **the farm is down** | half capacity, sessions on the survivor keep running |
| a host reboots for kernel updates | every device goes | drain one, patch it, drain the other |
| four devices busy | the fifth caller queues | the fifth caller gets a device on the other host |

What you do **not** get is redundancy for the control plane. `mfarm-cp` is still one VM and one API
process, and `STATUS.md` §4 is honest about that being unaddressed and deliberately so.

---

## 2. Before you start

You need, from the **existing** control plane:

```bash
# The registration token the new worker will present. It is the SAME token — it authenticates
# "a machine allowed to join this farm", not a particular machine.
gcloud compute ssh mfarm-cp --zone asia-south1-c --tunnel-through-iap \
  --command 'sudo cat ~/mfarm/deploy/secrets/worker_registration_token'
```

Copy it exactly, with no trailing newline — see §4b.

**The region matters more than it looks.** A device is allocated by region, platform, tier,
capabilities and org — never by host — so a second host **in the same region** is transparent extra
capacity, and a second host in a *new* region is a new pool that nothing will schedule onto until a
suite asks for it by name. Use the same region unless you specifically want a second pool.

---

## 3. Create the VM

```bash
gcloud compute instances create mfarm-lab-2 \
  --project mfarm-cloud --zone asia-south1-c \
  --machine-type n2-standard-16 \
  --enable-nested-virtualization \
  --image-family ubuntu-2404-lts-amd64 --image-project ubuntu-os-cloud \
  --boot-disk-size 200GB --boot-disk-type pd-balanced \
  --service-account mfarm-lab@mfarm-cloud.iam.gserviceaccount.com \
  --scopes logging-write,monitoring-write
```

**The service account is not optional either (ADR-0049).** Left out, the instance gets the Compute
Engine default account, which can read the control plane's database backups — on the one machine
that runs tenants' apps. `mfarm-lab@…` is created once, in `docs/RUNBOOK.md` under "Close what the
cloud leaves open"; changing it later needs the instance stopped.

**`--enable-nested-virtualization` is not optional and is not fixable later without recreating the
instance.** Cuttlefish needs KVM; without it `cvd start` fails in a way that reads like a Cuttlefish
problem rather than a VM one.

**No reserved address, and it needs none.** The relay (`coturn`, `turn.mfarm.app`) runs on the
control plane (ADR-0047): a browser watching a device on any host relays through it, because TURN is
a relay and not a device service. Add the new host's PRIVATE address to `MFARM_RELAY_PEERS` in
`deploy/farm.env` and re-run `deploy/setup-turn.sh` on the control plane, or the relay will refuse to
forward to it. `farm-online.sh` checks only the **relay host** against `MFARM_TURN_HOST` — see §5.

---

## 4. Bring it up

Everything below runs **on the new box**.

> **`farm-up.sh` IS NOT THE COMMAND HERE, and this page said it was until the scripts were read.**
> It stands up a control plane — secrets, Postgres, the API image, the seed, a console user — before
> it ever looks for `/dev/kvm`. Running it on a second device host gives you a **second control
> plane** with its own empty database beside the real one. The device host's path is the three
> scripts below, which is what `farm-up.sh`'s own comment says: *"the device host runs
> `deploy/install-worker-service.sh` instead, which needs `CONTROL_PLANE_URL`."*

### 4a. Cuttlefish itself

```bash
git clone https://github.com/Rkcr007/mfarm-cloud.git ~/mfarm && cd ~/mfarm
npm install

./spikes/bootstrap_cuttlefish.sh     # run, reboot when it says to, run again
./deploy/install-build-tools.sh      # a JDK and Android Build Tools
./deploy/install-appium.sh           # Appium 3 and the UiAutomator2 driver, as YOU, not root
```

**The device image is whatever cvd says is newest when the pin has expired** (D89). The pinned
build ages out of Google's build server after a few months; the bootstrap then asks
`cvd fetch --default_build=<branch>/<target>` for the newest one and tells you which id to pin. On
2026-12-04 that was 17087704, Android 17.

**`install-appium.sh` is the step this page did not have until 2026-12-04** (D93). Without it the
worker boots every device, logs `spawn appium ENOENT`, and registers them without `webdriver`: the
live view works and no automation session can start. Run it as the account that owns the checkout,
because the driver installs into that user's `~/.appium`. If the worker was already running,
restart it afterwards — Appium's supervisor does not try again once it has given up (D94).

**`install-build-tools.sh` is not optional even though the farm appears to work without it.** The
first host ran real WebDriver sessions for days before anybody noticed: a session naming an
already-installed package needs neither tool, and the moment a suite ships its own APK the driver
fails with `Could not find 'aapt2'` several hops from the cause.

### 4b. The registration token

`install-worker-service.sh` reads it from a **file**, not the environment, and refuses to run
without one:

```bash
mkdir -p ~/mfarm/deploy/secrets && chmod 700 ~/mfarm/deploy/secrets
printf '%s' '<the token from §2>' > ~/mfarm/deploy/secrets/worker_registration_token
chmod 600 ~/mfarm/deploy/secrets/worker_registration_token
```

`printf` rather than `echo`, because a trailing newline in that file is a token the control plane
does not recognise — and the failure is a 401 on registration, which reads like a wrong token
rather than a whitespace one.

### 4c. The worker and the boot unit

```bash
CONTROL_PLANE_URL=https://farm.mfarm.app \
REGION=lab \
CF_INSTANCES=4 \
  ./deploy/install-worker-service.sh

sudo -v && ./deploy/install-farm-service.sh
sudo systemctl enable mfarm-farm.service
```

**`CF_INSTANCES` is what the machine can carry, not a target.** An n2-standard-16 runs four; the
n2-standard-8 a trial allows runs two, which is what `mfarm-lab` in `mfarm-cloud` was set up with:
`CF_INSTANCES=2 CF_PROFILES=cf-2=mfarm-x1` — one plain device and one MFARM X1 (4 vCPU, 6 GB), six of
the eight vCPUs.

**`REGION` is the variable, not `MFARM_REGION`** — and it defaults to `lab`, which is the first
host's region. A device is allocated by region and never by host, so leaving the default is what
makes the new host transparent extra capacity. Set it to something else only if you want a second
pool that nothing schedules onto until a suite asks for it by name.

**`CF_PROFILES` decides which devices look like which hardware** (ADR-0016) and defaults to
`cf-3=mfarm-x1-pro,cf-4=mfarm-x1`. Leaving the default means the new host offers the same device
classes as the first, which is what you want for capacity; naming different ones gives you a host
that only serves certain classes, which is almost never what you want.

**`CF_RESET_MODE` decides whether this host has a live view**, and the installer now writes
`powerwash` unless you say otherwise (#335). A Cuttlefish restored from a snapshot publishes no
display, so the console shows "Connected, but no display" while logs, screenshots and Appium all
work. That is exactly what the rebuilt farm did on 2026-12-05, because the first farm's `powerwash`
had been typed on the box and nothing in the repo carried it. Pass `CF_RESET_MODE=snapshot` only for
a host that serves Appium and that nobody watches: it recycles in ~10 s instead of ~40–80 s. The
installer refuses any other value, because the agent reads anything but `powerwash` as `snapshot`.

**What brings the devices back after a reboot is the worker unit**, `mfarm-worker.service`, which
`install-worker-service.sh` enables. The boot unit that `install-farm-service.sh` installs runs
`farm-up.sh`, and on a device host that script sees one and exits without doing anything (#352). So
on a device host the boot unit is optional. This page used to call it "the step people skip" and
say the devices would not come back without it. On 2026-12-05 the rebuilt lab's boot unit failed on
every boot (D112) and both devices came back anyway. If you install it, install it **from the repo**
rather than editing it on the box. That is D20: the unit existed only on the VM and had drifted to
declaring `CF_INSTANCES=2` on a host running four.

## 5. Tell your laptop there are two

The scripts take a **list**. `MFARM_LAB` still names one, so nothing you already have stops working.

```bash
export MFARM_LABS="mfarm-lab mfarm-lab-2"

./deploy/farm-online.sh     # starts the control plane and BOTH device hosts
./deploy/farm-check.sh      # devices from both appear in the fleet count
./deploy/check-deployed.sh  # reports each host's checkout separately
```

Put it in your shell profile, or in `deploy/farm.env` if every operator should get it.

**Two things the scripts now distinguish, and both matter:**

- **`MFARM_RELAY_HOST`** — which machine publishes `MFARM_TURN_HOST`. Defaults to the control plane
  (ADR-0047); `MFARM_RELAY_LAB` is its old name and still works. Only that machine is compared
  against the turn address, because a device host has no reserved address; comparing its ephemeral
  IP would report DRIFT on every start, which is the always-on warning that check was rewritten to
  stop being.
- **A host that cannot be described** is now reported as an error rather than as "stopped".
  `check-deployed.sh` used to treat any non-`RUNNING` status as stopped, and an empty status means
  *gcloud could not read the instance* — a typo in the list, or a VM that no longer exists. On a
  two-host farm that would silently drop a host from the report while printing something reassuring.

---

## 6. Check it actually joined

```bash
./deploy/farm-check.sh     # expect the combined device count, e.g. 8 READY
```

In the console, **Health → Machines** lists each host separately with its own disk, load, memory and
cost (ADR-0035, migration 050). Two hosts means two rows and two hourly charges — the cost display
is per host and does not sum, so read both.

**The specific thing worth confirming by hand**, because it is the one that fails quietly: open a
device *on the new host* in the cockpit and check the live view arrives. That exercises the path
this page claims needs no change — `/dp/<hostId>` relayed through the API, down the tunnel the new
agent dialled out — and it is the only claim here that a device count cannot verify.

---

## 7. Taking one out again

```bash
# Drain rather than stop: quarantining the host stops it being scheduled while letting
# sessions already on it finish.
#   (console: Health -> Machines -> the host -> Quarantine)

gcloud compute instances stop mfarm-lab-2 --project mfarm-cloud --zone asia-south1-c
```

A stopped host stops beating; the reaper quarantines it after 90 seconds (migration 038) and the
allocator stops choosing it. Sessions that were on it fail — which is why draining first is worth
the extra minute.

**To stop paying for it entirely**, delete the instance *and its disk*. That throws away its
devices' snapshots, so the rebuild is §3 and §4 again from scratch.

---

## 8. What is still single

Said plainly, because a page about removing a single point of failure should not leave you believing
you removed all of them:

| | |
|---|---|
| **The control plane** | one VM, one API process. Rate limiting is in-memory and `TunnelRegistry` is per process — `EXECUTION_ROADMAP.md` S7.3 has the order in which that would have to be fixed. |
| **Postgres** | one instance on `mfarm-cp`, with backups (`deploy/backup.sh`) and a restore drill. |
| **The relay** | one coturn, on the control plane (ADR-0047), so it goes when the control plane does. Without it the live view degrades to the direct path, which works on the same network and not across NAT. |
