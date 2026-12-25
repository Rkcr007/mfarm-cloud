# ADR-0079 — a session records its network as a HAR through the host, and the reset removes the CA

**Status:** Accepted · 2026-12-25 · migration 098 · extends ADR-0064 §5, ADR-0077 and ADR-0078

## Context

When a test fails, the next question is often what the app sent and what came back. BrowserStack,
Sauce Labs and LambdaTest all offer a per-session network log as HAR. MFARM offered logcat, a
screenshot and a video, but nothing at the HTTP level.

An app's HTTPS can be read only by something it trusts. On Android 7 and later, an app trusts
user-installed CAs only if it opts in, so a user CA is not enough. The CA must be in the system
store. On Android 14 and later, that store comes from the Conscrypt APEX
(`/apex/com.android.conscrypt/cacerts`), and each app's mount namespace has its own view of it.

The following was measured on the lab on 2026-12-25 (Cuttlefish, AOSP 17, userdebug):
- `su 0` works in the guest.
- A tmpfs holding the APEX certificates plus ours, bind-mounted over the APEX path, is visible in
  zygote's namespace.
- An app forked afterwards still failed with "Trust anchor not found". **Zygote keeps the store it
  loaded at boot.**
- After `setprop ctl.restart zygote`, the same app reached `https://httpbin.org` through the proxy
  with a 200, and the HAR held the POST.
- adb and the live view survive the zygote restart.
- A powerwash removes the mount, because it is a tmpfs in a running guest.

## Decision

1. **A capture is a device setting.** `DeviceSettings.captureNetwork: true` rides the `settings`
   action. Only `true` is accepted. A capture stays on until the session ends, so there is nothing
   to turn off mid-session.

2. **A proxy on the device's own host.**
   - The worker starts a listener on the address the guest already routes to the host (the gateway
     from `ip route`, as for ADR-0037's tunnel) and points `settings global http_proxy` at it.
   - Plain HTTP is forwarded as is.
   - `CONNECT` is answered with a TLS server using a per-host leaf, issued for the SNI name by a
     P-256 CA kept on the host (`~/.mfarm/capture-ca`, one CA per host, made with `openssl`). It is
     then forwarded upstream with normal verification.
   - WebSocket upgrades are refused and recorded, because they are not HAR.

3. **The CA becomes a system CA, then zygote restarts.**
   - The worker pushes the PEM and a script, then runs `su 0 sh` on the script. The script copies
     the APEX certificates plus ours into a tmpfs and bind-mounts it over
     `/system/etc/security/cacerts` and the APEX path.
   - The worker then runs `setprop ctl.restart zygote` and waits for `pm path android`.
   - The proxy is set last, so the guest is never pointed at something that is not listening.
   - Any failure clears the proxy setting and stops the listener.
   - **Consequence:** starting a capture restarts every app. Through the hub it runs before the
     automation session. Through the route or the console, the answer and the control say so.

4. **Redacted on the host, before upload.** Redaction is the default and is not optional through
   the API:
   - `Authorization`, `Proxy-Authorization`, `Cookie` and `Set-Cookie` are always redacted. So is
     any header whose name says token, key, secret, session, password, auth, signature, OTP or PIN.
   - Query parameters, form fields and JSON fields with those names are redacted.
   - **Echoes are scrubbed.** The redacted values found in a request are also removed wherever they
     reappear in its response: body, headers and redirect URL. This was found on the lab: httpbin
     echoed the request, so the secrets reached the HAR before this step existed.
   - The file is bounded:
     - 256 KB of text per body;
     - 32 MB of body text per session, after which bodies are left out and the entry says so;
     - 5,000 entries.

5. **Pinned apps are recorded, not hidden.** When a client refuses our leaf, the HAR gets an entry
   with `_error` naming the host. This covers a TLS alert, a hang-up before the handshake, and a
   handshake with no request after it. The console shows it as "refused".

6. **Kept as evidence.** At release, before the reset, the agent uploads the HAR as artifact kind
   `har`. Migration 098 widens `artifacts_kind_check`, rewritten from 045's live constraint. It is
   served as `application/json`. It is listed and deleted with the rest of the session's evidence.
   It is NOT added to share links: a HAR is the most sensitive thing a session leaves.

7. **Its own capability: `network-capture`.** A Cuttlefish device declares it only where all of
   these hold:
   - `su 0 id` says uid 0;
   - the guest has a route to the host;
   - the host's CA exists or can be made.

   A phone never declares it (there is no root, and a user CA is not enough).

8. **Doors.**
   - `mfarm:deviceSettings: { captureNetwork: true }`;
   - `POST /v1/sessions/:id/device-settings`;
   - `mfarm session capture <id>`;
   - the Device conditions card's **Record network (HAR)**.

   With `mfarm:tunnel` it is refused as an invalid argument, because both need the device's one
   proxy setting. A device already pointed at a proxy refuses to start one.

9. **Every reset removes it and reads it back.**
   - `beforeReset` clears the proxy setting and stops the listener.
   - The powerwash or restore removes the mount.
   - `captureLeft` asks the guest whether our CA file is still in the APEX store, and whether a
     listener is still running.
   - It joins the agent's post-reset read-back (`settingsAfterReset`, and the recovery path). A
     second failure quarantines the device.

## Rejected

- **A user CA.** Apps on Android 7 and later ignore one unless they opt in.
- **Writing `/system` (remount).** It needs verity off and a reboot, and it survives a reset that
  does not reflash.
- **Restarting only the app under test.** Zygote's copy of the store is what a new app inherits.
  That was measured.
- **Recording in the guest** (`tcpdump`, a VPN app). It cannot read TLS without the same CA, and it
  adds an app to the device under test.
- **Redaction as an option that defaults off.** A HAR travels: bug drafts, tickets, downloads.
- **Sharing the proxy with a staging tunnel now.** The tunnel would have to chain through the
  capture proxy. That is possible, but it is not built.

## Not verified

- A capture driven through the API on the farm. It needs an API key, which is an owner step.
- That the reset removes the mount on hardware. The powerwash's tmpfs argument is sound, and
  `captureLeft` would catch it, but it was not watched.
- An app that uses HTTP/2 only. The proxy offers ALPN `http/1.1`, which every Android HTTP stack
  accepts.
