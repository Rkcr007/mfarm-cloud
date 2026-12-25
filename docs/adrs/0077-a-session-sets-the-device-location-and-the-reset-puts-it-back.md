# ADR-0077 — a session sets the device's location, and the reset is seen to put it back

**Status:** Accepted · 2026-12-25 · no migration · extends ADR-0064 §5 (settings proven undone)

## Context

BrowserStack, Sauce Labs and LambdaTest all let a test say where the device is. MFARM could not, so
any app that behaves differently by region (delivery radius, currency, store availability, geofenced
features) could only be tested where the farm happens to be.

The two kinds of device need two different mechanisms.

- **Cuttlefish** has a GNSS proxy on the HOST for each instance (ports 7200 and 7201 on the lab).
  `cvd_update_location --instance_num=N --latitude --longitude --elevation` feeds it. The guest's GNSS
  HAL then reports that position to every app, as real hardware would. Measured on the lab on
  2026-12-25:
  - the tool ships in both `/usr/lib/cuttlefish-common/bin` and the image's `bin/`;
  - the guest boots at 37.422001, -122.084061, altitude 1.6;
  - the tool must run with the cvd **group's** HOME (`/var/tmp/cvd/<uid>/<id>/home`). With the user's
    HOME it reads a stale config and fails with "Failed to send gps location data".
- **A phone** has no host-side GPS. What adb can do is install a *test provider*: `cmd location
  providers add-test-provider gps …`, then `set-test-provider-location`. The shell must hold
  `android:mock_location` (appops). OxygenOS refuses several shell writes by default (see
  PHYSICAL_DEVICES §8), so whether a phone accepts this is found by trying, never by reading a
  property.

Either way the location is a per-session mutation of the device. A location left behind is the next
tenant's wrong test. For Cuttlefish it also survives a guest powerwash, because it lives on the host.

## Decision

1. **A location is a device setting.** `DeviceSettings.location = { latitude, longitude, altitude? }`.
   It is parsed strictly: latitude -90..90, longitude -180..180, altitude -500..9000 m, coordinates
   rounded to 6 decimal places. It travels as the existing `settings` app action, so ADR-0064 §5's
   machinery (queue, apply, report, read back after reset) carries it unchanged.

2. **Its own capability: `location`.** `settingsCapabilities(settings)` names what a request needs:
   `location` for a location and `device-settings` for anything else. A phone can declare `location`
   without `device-settings` (it cannot prove a font undone, but it can prove a test provider gone).
   So a location-only session can run on a phone, and a font cannot.
   - **Cuttlefish** declares `location` only when `cvd_update_location` exists in its image.
   - **A phone** declares it only if the shell can be given `mock_location` and the grant reads back.
   Both then put the default back.

3. **Three doors, one action.**
   - WebDriver: `mfarm:deviceSettings: { location: {…} }`, set before the automation session starts.
   - API: `POST /v1/sessions/:id/device-settings` during a live session. It returns 202 with an action
     to poll. It refuses a language, because this route names no app.
   - CLI: `mfarm session location <id> <lat>,<lng>[,<alt>]`. It takes one comma-separated argument,
     because a western longitude written as its own word reads as an option.

   The console has a **Device conditions** card in the cockpit's Actions tab. It is shown only on a
   device that declares `location`; otherwise a sentence says why it is absent.

4. **Undone at every reset, and seen to be undone.**
   - **Cuttlefish:** `resetToSnapshot` sends the boot default back through the same tool after the
     powerwash or restore.
   - **Phone:** the reset removes the test provider and sets `mock_location` back to `default`.
   - **Both:** `locationLeft()` answers null only when the last command that ran was the restore, and
     it succeeded. The agent's post-reset read-back (`settingsAfterReset`, and the same in recovery)
     combines `settingsLeft` and `locationLeft`. A device that still has a location after a second
     reset is quarantined with the reason, exactly as for a font.
   - A restore that fails never fails the reset itself. It is reported, so the device leaves the pool
     rather than being handed on.

## Consequences

- **Honest limits, stated where a person reads them.**
  - Cuttlefish's location is the platform's own GNSS: every app sees it, and `isMock()` is false.
  - A phone's is a mock provider. `Location.isMock()` is true, an app that refuses mocks will refuse
    it, the fused provider may blend in Wi-Fi/cell fixes, and altitude is not settable from the
    shell.
  - The console card says the matching sentence for each device.
- **No movement or routes yet.** One fixed point per request. `cvd_import_locations` (GPX/KML)
  exists on the host and is the path to a route; it is not built.
- **Watched on the lab (2026-12-25)** at the device level, with the exact command the worker runs. A
  probe app listening on `gps` received `lat=12.9716 lng=77.594597 alt=920.0 mock=false
  provider=gps` within a second. The reset's restore moved it back to the boot default. Driving it
  through the API on the farm waits on an API key.

## Rejected

- **`adb emu geo fix`.** That is the Android Emulator's console. Cuttlefish has no emulator console,
  so the command has nothing to talk to.
- **A mock provider on Cuttlefish too.** One mechanism for both would be simpler. But a mock is
  detectable, and it fails the very apps a location test is for. The host's GNSS proxy is
  indistinguishable from a real fix.
- **Folding `location` into `device-settings`.** Then no phone could take a location, because a
  phone cannot declare `device-settings`. The capability names what the reset can prove, and a phone
  can prove this.
- **A "clear location" button.** It would suggest that a location you forget to clear outlives the
  session. It does not: the release clears it.
