# ADR-0070 — an ARM-only build is refused by name until an ARM device host exists

**Status:** Accepted · 2026-12-25 · migration 094 · fixes D128 · settles HANDOFF known issue 34 ·
amends ADR-0016 §6

## Context

Every virtual device on the farm is x86_64 Cuttlefish (`aosp_cf_x86_64_only_phone`, Android 17,
build 17087704). Most production Android builds that carry native code (React Native, Flutter, games,
anything built with the NDK and split by ABI) ship it for arm64-v8a only.

ADR-0016 §6 added an install preflight: compare the APK's `lib/<abi>/` directories with the device's
`ro.product.cpu.abilist`, and refuse by name when nothing matches. On this image that list reads
`x86_64,arm64-v8a`, so the preflight passed every arm64-only build. Whether arm64 code then *ran* was
left open (HANDOFF issue 34).

**Settled on the lab, 2026-12-25.** Two probe APKs, identical except for one native library: an
AArch64 ELF in `lib/arm64-v8a/`, or an x86-64 ELF in `lib/x86_64/`. Each calls `System.loadLibrary`
in `onCreate`.

| | x86_64 probe | arm64-only probe |
|---|---|---|
| `adb install` | Success | Success |
| `primaryCpuAbi` | x86_64 | arm64-v8a |
| Launch | `native answer=42` | `FATAL EXCEPTION … UnsatisfiedLinkError: dlopen failed: … is for EM_AARCH64 (183) instead of EM_X86_64 (62)` |

The image's properties agree: `ro.dalvik.vm.native.bridge=0`, no `libndk_translation` or `libhoudini`,
an empty `binfmt_misc`. Android accepts the build and has nothing to run it with. So a suite naming an
arm64-only build through `mfarm:appId` got a session whose app crashed the moment it opened, and the
hub's path had no ABI check at all (D128).

## Decision

**1. A device reports what it EXECUTES beside what it ACCEPTS.** The worker reads
`ro.product.cpu.abi` (the primary ABI, which is always native) and keeps the accepted ABIs of that
family as `nativeAbis`; it reads `ro.dalvik.vm.native.bridge` as `abiBridge` (`0` or empty means
none). Both travel at registration and are stored in `devices.native_abis` and `devices.abi_bridge`
(migration 094). `abis` keeps its meaning. If either read fails, neither is published, because a
native list next to an unread bridge would claim "no translation" and refuse installs.

**2. One preflight, both install doors.** `installAbiVerdict` answers for the console/CLI install
(`POST /v1/sessions/:id/app-actions`) and for the hub's `mfarm:appId`:

- no native code, or a device that never reported its ABIs: **allowed** (unchanged);
- no APK ABI in the accepted list: **`abi_mismatch`** (unchanged: Android would refuse the install);
- an APK ABI the CPU runs natively: **allowed**;
- accepted, not native, and a bridge is present: **allowed with a warning** naming the bridge
  (`warning` on the 202; logged on the hub path);
- accepted, not native, no bridge: **`abi_not_executable`**, a 409 or a W3C `session not created`.
  The message says the build would install and crash with `UnsatisfiedLinkError`, and names the fix:
  upload a build that also has x86_64 (a universal APK, or add it to `abiFilters`), or use a physical
  arm64 device.

A device whose worker predates this sends no native list, and is judged by the accepted list alone.

**3. The upload says it first.** `POST /v1/apps` and `GET /v1/apps/:id` return `abiCheck`
(`runnable`, `translated`, `refused`, `message`) over every Android device the org can be given. The
CLI prints the message as a warning on stderr (stdout stays the build id) and the console shows it as
a toast. The upload is not refused: the build may be meant for an enrolled phone.

**4. ARM translation is not enabled on the Cuttlefish image.** It was weighed and rejected for now:

- The translator that exists for x86_64 Android is Google's `libndk_translation`. It ships only
  inside the Android Emulator's system images, under the Android SDK licence, which does not grant
  redistribution, and offering it to customers as a hosted service would need that settled first.
- It is not a single library. It is the translator plus a full set of ARM guest copies of the
  platform's libraries, built for one Android release, and the farm runs an AOSP API 37 build that
  no emulator image was made from. A mismatch fails at run time, in the app, which is the failure
  this ADR exists to remove. (Not tried: this is a reading of how the bridge is packaged.)
- Installing it means remounting `/system` on every device (`adb root`, `disable-verity`, reboot,
  `remount`) and the writes land in an overlay, so every powerwash or image upgrade would have to
  redo them. A device would then run its customer's app through a translator that is slower and that
  some apps detect and refuse.

The code does not assume this decision holds. If an image does carry a bridge, the worker reports it
and the preflight allows the build with a warning, which is the behaviour a translating image needs.

**5. The long-term answer is an arm64 device host, written down and not bought.** Cuttlefish builds
for arm64 (`aosp_cf_arm64_only_phone`) and runs it under KVM on an arm64 Linux host. On such a host
an arm64-only build runs natively, and the preflight already allows it, because `nativeAbis` reads
`arm64-v8a`. What is not known yet, and has to be checked before any money is spent:

- whether a GCP Arm shape exposes `/dev/kvm`. GCP documents nested virtualisation for Intel machine
  types; T2A (Ampere) and C4A (Axion) VMs are not listed, so the candidate is a bare-metal Arm shape
  where one is offered. Arm bare metal elsewhere (AWS Graviton `.metal`) is the known-working
  alternative;
- whether the trial's 16-vCPU quota allows it (today it does not: cp 2 + lab 8);
- what an arm64 device costs per hour, against the x86 host's ~₹16 per device-hour.

The first step is a one-hour instance and `ls /dev/kvm`, recorded in this ADR. Joining the farm is
the second-host path (`docs/SECOND_HOST.md`) with the arm64 image; the allocator needs no change,
because a build is placed by capabilities and the preflight already reads ABIs per device.

## Consequences

- An arm64-only build is refused at the install, by name, on both doors, before a device is spent
  on it. It used to install, then crash.
- A universal APK (or one with an x86_64 split) runs on the farm today, natively.
- Physical devices do not report ABIs yet (`physical.ts`), so the preflight allows everything there,
  as before. They are arm64, so that is the right answer for the builds this blocks elsewhere.
- Split APKs are still read one file at a time (ADR-0016's known gap).

## Rejected

- **Install libndk_translation on the image now.** Licence, version mismatch and a per-reset remount;
  see §4.
- **Report only `nativeAbis` in `abis`.** It would turn "Android will refuse it" and "Android will
  install it and it will crash" into one message, and an image with a bridge could never say so.
- **Refuse the upload.** The same library serves enrolled phones, which run arm64 natively.
