# ADR-0078 — a session shapes the device's network on the host, and the reset takes the shape off

**Status:** Accepted · 2026-12-25 · no migration · extends ADR-0064 §5 and ADR-0077

## Context

A test that never sees a slow network has not tested loading states, retries, timeouts or offline
handling. BrowserStack, Sauce Labs and LambdaTest all offer throttling profiles. MFARM offered none.

Each Cuttlefish device reaches the world only through its host's taps for its instance
(`cvd-mtap-NN`, `cvd-etap-NN`, `cvd-wifiap-NN`). The guest's data path (`buried_eth0`, default via
192.168.97.1) runs through `cvd-mtap-NN`; this was measured on the lab. Things the app's traffic
crosses go through these taps. Things that control the device do not:
- adb (vsock),
- the live view (the host's own streamer),
- Appium's commands.

The host is Debian with iproute2 6.1 and `tc`. The worker runs as a user with passwordless sudo.

## Decision

1. **A network is a device setting.** `DeviceSettings.network` is a profile. It can be written as a
   preset or as numbers:

   | Preset | Down | Up | RTT added | Jitter | Loss |
   |---|---|---|---|---|---|
   | `none` | unshaped | unshaped | 0 | 0 | 0 |
   | `4g` | 12 Mbps | 4 Mbps | 60 ms | 10 ms | 0 |
   | `3g` | 1.6 Mbps | 750 kbps | 150 ms | 20 ms | 0 |
   | `2g` | 250 kbps | 50 kbps | 300 ms | 50 ms | 0 |
   | `lossy` | 4 Mbps | 1 Mbps | 100 ms | 40 ms | 5 % |
   | `offline` | — | — | — | — | 100 % |

   Custom numbers are `{ downKbps, upKbps, latencyMs?, jitterMs?, lossPercent? }`. Latency is round
   trip, the way DevTools and the competitors state it.

   The control plane expands a preset into numbers (`parseNetworkProfile`). The worker, the session
   record and the console therefore read the same values.

2. **Shaped on the host, both directions.**
   - **Download:** a `netem` root qdisc on each tap (the tap's egress is what the guest receives).
   - **Upload:** the tap's ingress is redirected (`matchall` → `mirred`) to an `ifb` device and shaped
     on its egress.
   - Half the round trip and half the jitter go each way.
   - All three taps are shaped, so the guest cannot route around a shape by switching networks.
   - Every command is `sudo -n`, so nothing ever waits on a password prompt.

3. **Its own capability: `network-shaping`.** A Cuttlefish device declares it only when a probe on
   its host works:
   - its taps exist;
   - `tc` runs without a password;
   - an `ifb` device can be made and removed.

   A phone never declares it, because the host cannot shape a phone's Wi-Fi or cellular link. The
   capability is declared after any shape a crashed agent left behind has been taken off.

4. **Doors.** The same doors as a location (ADR-0077):
   - `mfarm:deviceSettings: { network: "3g" }`, shaped before the automation session starts;
   - `POST /v1/sessions/:id/device-settings` with `{ "network": … }`;
   - `mfarm session network <id> <preset>|down=…,up=…,latency=…,jitter=…,loss=…`;
   - the cockpit's Device conditions card (a preset list and **Apply network**).

   `none` takes the shape off mid-session.

5. **Undone at every reset, and read back from the kernel.**
   - `resetToSnapshot` removes the root and ingress qdiscs and the ifb devices.
   - `networkLeft()` reads `tc qdisc show` on every tap. It answers null only if none shows `netem`
     or `ingress`.
   - The agent's post-reset read-back combines it with the settings and location checks. A device
     still shaped after a second reset is quarantined.

## Consequences

- **Measured on the lab (2026-12-25)**, running this code against cf-2's real taps:

  | | Guest RTT | Result |
  |---|---|---|
  | Unshaped | 1.1 ms | |
  | `3g` | 158.8 ms | a 3 MB download took 15.7 s, timed on the host (1.53 Mbps against 1.6 configured) |
  | `offline` | — | 100% loss, adb still answered |
  | Cleared | 1.1 ms | `fq_codel` back on the tap, no `ifb` left |

  `matchall`, `mirred` and `ifb` all work on the lab's kernel, and the worker's user has the
  passwordless sudo the probe needs.

  A trap for anyone re-measuring: `date +%s%N` inside the guest gave a 1 MB transfer at 3G as one
  second. Time a transfer from the host.

- `offline` takes away the app's network only. The test keeps control of the device and the live
  view keeps streaming, which is the point of an offline test.
- The tunnel to the customer's staging network (ADR-0037) goes through the tap, so it is shaped too.
  That matches what an app on a slow network sees.
- A shape is per device, not per app. Every app on the device shares the slow network, as on a real
  phone.
- Physical devices are not shaped. PHYSICAL_DEVICES says so, and the API refuses with the
  capability's name.

## Rejected

- **`tc` inside the guest** (`adb shell tc`). The guest's own reset could race it, the app's
  process could in principle observe it, and it needs root in the guest.
- **A shaping proxy** (Charles- or toxiproxy-style). It shapes only what goes through the proxy,
  misses UDP and QUIC, and needs every app to honour a proxy.
- **Shaping only `cvd-mtap`.** A guest whose Wi-Fi is up would route around it.
- **`police` on ingress instead of `ifb`.** Policing drops what exceeds the rate. It cannot delay,
  so upload latency would be wrong in every preset.
