# ADR-0063 — a host switched off on purpose is not watched as if it had failed

**Status:** Accepted · 2026-12-23 · no migration · fixes D122 · applies ADR-0042 ("a stopped host is
not capacity") to the metrics, which it had never reached

## Context

D119's stack was started on `mfarm-cp` on 2026-12-23, the first Prometheus to run on the rebuilt
farm. The device host had been switched off ten minutes earlier, and five alerts went pending at
once: MfarmHostSilent and MfarmHostStatsStale for `mfarm-lab`, then MfarmDeviceQuarantined and
MfarmNoUsableDevice (both critical, repeated hourly by `alertmanager.yml`), and
MfarmDeployerNotRunning.

The last of those is true (the auto-deployer was never installed on `mfarm-cloud`). The other four
are the farm's normal state since ADR-0054: the lab is off unless somebody is using it, and the idle
auto-stop switches it off an hour after its last session. That stop goes through `stopHost`, like the
console's Stop. `mark_host_down` (058) sets the host `DOWN` and quarantines its devices, so nothing
allocates them. `collectFleet` then exported:

- the stop's quarantine in `mfarm_devices{state="QUARANTINED"}`, like any fault;
- those devices in `mfarm_devices_total`, so "every device is unusable" held;
- the host's heartbeat and stats, ageing from the moment it stopped.

So every night the farm was switched off on purpose, it paged twice about it. With a receiver
configured, the critical alerts would repeat every hour until morning, and the one response that
stops that is muting the alerts that matter most.

(This session's own stop was a `gcloud compute instances stop`, which the control plane is not told
about. That host is `QUARANTINED` by silence, not `DOWN`, and alerting on it is correct.)

## Decision

**A `DOWN` host and its devices leave the alerting gauges, and are counted where the dashboard can
still show them.**

- `mfarm_devices` and `mfarm_devices_total` count devices on hosts that are not `DOWN`. A placement
  whose only host is `DOWN` keeps its zero-filled series, so "no READY device" stays expressible.
- A new gauge, `mfarm_devices_on_stopped_hosts`, counts the rest. The dashboard's "Devices by state"
  draws it as its own line.
- A `DOWN` host is still counted in `mfarm_hosts{state="DOWN"}`, and publishes no heartbeat, disk,
  load, memory or stats-age series.

`DOWN` is safe to key on because only `mark_host_down` writes it ("this control plane switched it
off", `operations.ts`). A host that dies on its own, or is stopped out of band, stays `UP` until the
silence sweep quarantines it. Every alert still fires for it.

No rule changes. The rules were right about the farm they were written for, which was always on;
the data now describes the farm as it runs.

## Consequences

- A farm stopped from the console or by the idle auto-stop pages nobody. A farm stopped with
  `gcloud` still pages, because the control plane cannot tell that from a dead machine. Stop the lab
  from the console (Infrastructure › Stop), or let the idle auto-stop do it.
- `mfarm_devices` no longer answers "how many devices does the farm own" while a host is off. That
  is now `mfarm_devices_total + mfarm_devices_on_stopped_hosts`.
- Not covered, as before: a Start that never comes back. A host started from the console stays
  `DOWN` until its first beat, so a machine that boots and never beats is silent here; the
  console's operations log records the start, not the missing beat. An alert for it needs a "start
  requested at" series, and is not built.

## Alternatives considered

- **`unless` clauses in each rule, against a per-host power series.** Rejected: every future rule
  about hosts or devices would have to remember the clause, and the first one that forgot would
  page every night. The exporter is the one place that already decides what is in the fleet, for
  retired hosts (056) and enrolled laptops (D73).
- **Silencing in Alertmanager while the farm is off.** Rejected: a silence has to be set by somebody
  for each stop, and the idle auto-stop has nobody.
- **Dropping the devices of a stopped host entirely.** Rejected: the dashboard would show a farm of
  zero devices every night, which reads as a farm that lost them.

## Verification

- `metrics.test.ts`, "a host switched off from the console is not silent, and its devices are not
  quarantined capacity". It seeds a host silent for three hours with two READY devices, and shows
  its heartbeat still exported (the control). It then calls `mark_host_down` and checks that no
  heartbeat or disk series remains, the quarantine count is unchanged, the total is down two and
  the new gauge is up two. Finally it calls `lift_host_down`, after which everything is back.
  Removing either exclusion fails it.
- `alerts.test.yml`, three tests. A quarantined device on a running host pages, a running farm with
  nothing usable pages (neither rule had a test before), and the series of a farm switched off from
  the console page nobody for three hours.
- On the farm, 2026-12-23, control plane at `093cd10`. The lab came up at 15:41:30 with 2 devices
  READY, idled, and the idle auto-stop switched it off at 16:42. From then on Prometheus read
  `mfarm_hosts{state="DOWN"} 1`, `mfarm_devices_on_stopped_hosts 2`, `mfarm_devices_total 0`, and
  no heartbeat series. Over the next 2 h 8 min, none of MfarmHostSilent, MfarmHostStatsStale,
  MfarmDeviceQuarantined or MfarmNoUsableDevice went even pending. The control was the same
  morning: from 15:30 to 15:41 the lab, stopped with `gcloud`, was `QUARANTINED`, and all four
  were firing.

## References

- `docs/DEFECTS.md`: D119 and D122
- `apps/api/src/metrics.ts`: `collectFleet`, `mfarm_devices_on_stopped_hosts`
- ADR-0042 (a stopped host is not capacity), ADR-0054 (idle auto-stop), migration 058
