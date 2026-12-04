#!/usr/bin/env bash
# Fresh Ubuntu bare-metal -> Cuttlefish running, ready for spike 1 and 2a.
#
#   ./bootstrap_cuttlefish.sh          # run, reboot when told, run again
#
# Two phases because the group membership added in phase 1 (kvm, cvdnetwork, render) does not apply
# to the current session. State is kept in ~/.mfarm_bootstrap so re-running resumes rather than
# redoing. Safe to run repeatedly.
set -euo pipefail

# Resolve this BEFORE anything cd's. BASH_SOURCE is whatever path the caller typed, so for the
# usual `./spikes/bootstrap_cuttlefish.sh` it is relative — and the smoke test cd's into
# $WORKDIR/image first, where ./spikes does not exist. Resolving it late fails there.
SPIKES_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

STATE="${HOME}/.mfarm_bootstrap"
WORKDIR="${WORKDIR:-${HOME}/cf}"
BRANCH="${BRANCH:-aosp-android-latest-release}"
CF_REPO="https://github.com/google/android-cuttlefish"

# A pinned, verified build — not merely a default.
#
# Google has retired anonymous access to the v3 build API's LISTING endpoints (403 "migrate to
# Build API v4"), confirmed from four separate IPs. Single-artifact lookups still work, so a build
# we already know can be downloaded, but no build can be DISCOVERED without a browser session on
# ci.android.com. `cvd fetch` therefore has no unattended path to find an image on its own.
#
# 17087704 is the build cvd chose for itself on 2026-12-04, when the first pin (16102939, read off the
# grid by hand on 2026-08-18) had been garbage-collected and the listing below had closed. Pinning
# it keeps every device in the farm on one image: two devices drifting onto different builds turns
# any behavioural difference between them into a debugging problem you did not need. CI artifacts
# expire, so a pin is good for months, not forever — the fallback below is what happens after.
#
# To move to a different build: open
#   https://ci.android.com/builds/branches/aosp-android-latest-release/grid?legacy=1
# pick a green cell under $CF_TARGET whose artifacts include the -img- zip, and either set
# CF_BUILD_ID=<id> for one run or update this pin.
CF_PINNED_BUILD_ID="${CF_PINNED_BUILD_ID:-17087704}"

c_ok()   { printf '\033[32m  ok\033[0m  %s\n' "$*"; }
c_info() { printf '\033[36m  ..\033[0m  %s\n' "$*"; }
c_warn() { printf '\033[33m  !!\033[0m  %s\n' "$*"; }
die()    { printf '\033[31mBLOCKED\033[0m %s\n' "$*" >&2; exit 1; }
phase_done() { grep -qx "$1" "$STATE" 2>/dev/null; }
mark()   { echo "$1" >> "$STATE"; }

# Every network fetch below pulls from GitHub, and this script is expected to run on a cloud VM.
# Cloud providers hand out IP ranges shared by thousands of other machines, and GitHub rate-limits
# anonymous archive downloads per IP — so a 429 here is routine traffic policing that says nothing
# about this host, and credentials do not lift it on codeload.github.com. Bazel, git and cvd all
# keep a download cache, so a retry resumes instead of restarting; another attempt costs only the
# part that actually failed.
#
#     retry <attempts> <base_delay_seconds> <label> <command...>
#
# The backoff is exponential with jitter added. Jitter is not decoration: a rate limit is shared
# with every other client behind the same IP, and they are all backing off on the same schedule.
# Without jitter they wake in lockstep and collide again on the first retry.
RETRY_MAX_DELAY=${RETRY_MAX_DELAY:-300}
retry() {
  local attempts=$1 base=$2 label=$3; shift 3
  local n=1 delay
  while :; do
    if "$@"; then
      [ "$n" -gt 1 ] && c_ok "${label}: succeeded on attempt ${n}"
      return 0
    fi
    if [ "$n" -ge "$attempts" ]; then
      c_warn "${label}: failed after ${n} attempts"
      return 1
    fi
    delay=$(( base * (2 ** (n - 1)) + RANDOM % 20 ))
    [ "$delay" -gt "$RETRY_MAX_DELAY" ] && delay=$RETRY_MAX_DELAY
    c_warn "${label}: attempt ${n}/${attempts} failed, retrying in ${delay}s"
    sleep "$delay"
    n=$(( n + 1 ))
  done
}

# True when a log contains the signature of a rate limit rather than a real build error. Worth
# distinguishing because the two failures need opposite responses: wait and retry, versus stop and
# read the log.
rate_limited() { grep -qE '429 Too Many Requests|rate limit|too many requests' "$1" 2>/dev/null; }

touch "$STATE"

# ---------------------------------------------------------------- preflight
echo "== preflight =="
[ "$(uname -s)" = Linux ] || die "Linux required. This is $(uname -s). Cuttlefish cannot run on macOS."
. /etc/os-release 2>/dev/null || die "cannot read /etc/os-release"
[ "${ID:-}" = ubuntu ] || c_warn "tested on Ubuntu; ${ID:-unknown} may need adjustment"
c_ok "${PRETTY_NAME:-unknown}"

ARCH=$(uname -m)
# Release branches name these targets "..._only_phone...". aosp-main used to publish a plain
# aosp_cf_x86_64_phone-userdebug, and assuming that name is what sent an earlier run chasing a
# missing artifact on a branch where it does not exist. Override with CF_TARGET if a branch you
# pick names them differently again.
case "$ARCH" in
  x86_64)  CF_TARGET="${CF_TARGET:-aosp_cf_x86_64_only_phone-userdebug}" ;;
  aarch64) CF_TARGET="${CF_TARGET:-aosp_cf_arm64_only_phone-userdebug}" ;;
  *) die "unsupported arch: $ARCH" ;;
esac
c_ok "arch $ARCH -> $CF_TARGET"

[ -e /dev/kvm ] || die "/dev/kvm missing.
  This is almost always one of:
    - a cloud VM created WITHOUT nested virtualisation enabled. It is a per-instance setting and
      it cannot be turned on after the fact — delete the instance and recreate it with the flag:
        GCP  gcloud compute instances create ... --enable-nested-virtualization  (not E2, not Arm)
        AWS  C8i/M8i/R8i with NestedVirtualization enabled, or a .metal instance
    - a shared VPS that does not offer it at all (most 'KVM VPS' listings mean the HOST uses KVM)
    - virtualisation disabled in BIOS, on a physical box
  See docs/HARDWARE_DAY.md for the full walkthrough."
c_ok "/dev/kvm present"

# Ubuntu 24.04 ships kernel.apparmor_restrict_unprivileged_userns=1, which confines unprivileged
# user namespaces to an AppArmor profile that denies CAP_SYS_ADMIN. crosvm sandboxes every virtual
# device in a user namespace via minijail, so the denial kills it partway through VM setup. What
# you see instead is a chain of misleading symptoms: crosvm reports "the architecture failed to
# build the vm / failed to create a PCI root hub", kernel.log stays empty, `cvd fleet` still says
# "Starting", and the webRTC and adb helpers retry forever against a VM that is already dead. The
# only place AppArmor is named is `dmesg`. Check it here so nobody has to find that twice.
#
# This relaxes a host-wide hardening setting (unprivileged userns is a local-privesc surface).
# Acceptable on a single-purpose device-farm host, which is what this script is for; think before
# running it on a shared machine.
USERNS_SYSCTL=kernel.apparmor_restrict_unprivileged_userns
if [ "$(sysctl -n "$USERNS_SYSCTL" 2>/dev/null || echo 0)" != 0 ]; then
  c_warn "${USERNS_SYSCTL}=1 — crosvm cannot sandbox its devices and will die during VM setup"
  echo "${USERNS_SYSCTL}=0" | sudo tee /etc/sysctl.d/99-cuttlefish-userns.conf >/dev/null
  sudo sysctl -q -w "${USERNS_SYSCTL}=0"
  c_ok "disabled it, persisted in /etc/sysctl.d/99-cuttlefish-userns.conf"
else
  c_ok "unprivileged user namespaces available to crosvm"
fi

CORES=$(nproc); RAM_GB=$(free -g | awk '/^Mem:/{print $2}'); DISK_GB=$(df -BG --output=avail "$HOME" | tail -1 | tr -dc 0-9)
echo "  host: ${CORES} cores, ${RAM_GB} GB RAM, ${DISK_GB} GB free"
[ "$RAM_GB" -lt 16 ] && c_warn "${RAM_GB} GB RAM is thin for a density ramp; expect an early cliff"
[ "$DISK_GB" -lt 60 ] && c_warn "${DISK_GB} GB free; images + snapshots need ~40 GB"
sudo -n true 2>/dev/null || c_info "sudo password will be requested"

# ---------------------------------------------------------------- phase 1: packages
if ! phase_done pkgs; then
  echo; echo "== phase 1: install Cuttlefish =="
  sudo apt-get update -qq
  # Runtime deps only. The heavy build toolchain is installed further down, and only if we actually
  # have to build — which on the prebuilt path we do not.
  sudo apt-get install -y -qq curl ca-certificates unzip python3 f2fs-tools \
       android-sdk-platform-tools bc >/dev/null
  c_ok "runtime deps installed"

  # ---- path A: prebuilt debs from Google's Artifact Registry.
  #
  # Strongly preferred, and the upstream README's first recommendation. Building from source drives
  # Bazel to pull external archives from GitHub, which rate-limits per source IP — and cloud VM IP
  # ranges are shared with thousands of other machines, so a 429 there is routine and unfixable from
  # this end. Artifact Registry is a different host with no such limit, and skips the build outright:
  # minutes instead of an hour, and no toolchain to go stale.
  #
  # CF_INSTALL=source forces the build path; CF_INSTALL=prebuilt makes a failure here fatal instead
  # of falling through.
  CF_INSTALL="${CF_INSTALL:-auto}"
  PREBUILT_OK=no
  if [ "$CF_INSTALL" != source ]; then
    c_info "trying prebuilt packages from Artifact Registry"
    prebuilt_once() {
      sudo curl -fsSL https://us-apt.pkg.dev/doc/repo-signing-key.gpg \
           -o /etc/apt/trusted.gpg.d/artifact-registry.asc \
        && sudo chmod a+r /etc/apt/trusted.gpg.d/artifact-registry.asc \
        && echo "deb https://us-apt.pkg.dev/projects/android-cuttlefish-artifacts android-cuttlefish main" \
           | sudo tee /etc/apt/sources.list.d/artifact-registry.list >/dev/null \
        && sudo apt-get update -qq \
        && sudo apt-get install -y -qq cuttlefish-base cuttlefish-user >/dev/null
    }
    # tee (not tee -a) above: re-running must not stack duplicate source lines, which makes apt warn
    # on every subsequent update.
    if retry 3 20 "artifact registry install" prebuilt_once; then
      PREBUILT_OK=yes
      c_ok "cuttlefish-base + cuttlefish-user installed from Artifact Registry (no build needed)"
    else
      [ "$CF_INSTALL" = prebuilt ] && die "prebuilt install failed and CF_INSTALL=prebuilt forbids the source fallback."
      c_warn "Artifact Registry unavailable; falling back to building from source"
    fi
  fi
fi

# ---- path B: build from source. Only reached when the prebuilt path was skipped or failed.
if ! phase_done pkgs && [ "${PREBUILT_OK:-no}" != yes ]; then
  sudo apt-get install -y -qq git devscripts equivs config-package-dev debhelper-compat \
       golang >/dev/null
  c_ok "build deps installed"

  mkdir -p "$WORKDIR"; cd "$WORKDIR"
  if [ -d android-cuttlefish/.git ]; then
    git -C android-cuttlefish pull --ff-only >/dev/null 2>&1 || c_warn "pull failed, using existing checkout"
  else
    clone_once() { git clone --depth 1 "$CF_REPO" >/dev/null 2>&1; }
    retry 4 20 "clone android-cuttlefish" clone_once || die "clone failed: $CF_REPO"
  fi
  cd android-cuttlefish
  c_ok "source at $PWD"

  c_info "building debs (several minutes; retries on rate limits)"
  if [ -x tools/buildutils/build_packages.sh ]; then
    # Bazel resolves external deps by downloading archives from GitHub, which is where the 429s
    # land. It keeps what it already fetched, so each retry re-attempts only the missing archive
    # rather than rebuilding. Six attempts at 60s doubling reaches roughly half an hour of patience,
    # which is the observed order of magnitude for a shared-IP limit to clear.
    build_once() { ./tools/buildutils/build_packages.sh >/tmp/cf_build.log 2>&1; }
    if ! retry 6 60 "cuttlefish build" build_once; then
      if rate_limited /tmp/cf_build.log; then
        die "build blocked by GitHub rate limiting, not by a build error.

  Bazel could not download an external dependency because GitHub returned 429. This is applied
  per source IP, and cloud VM IP ranges are shared, so it is not about your account — adding
  credentials does not lift it on codeload.github.com.

  Options, cheapest first:
    - wait 30-60 minutes and re-run this script; it resumes from here
    - re-run with more patience:  RETRY_MAX_DELAY=900 $0
    - if it persists for hours, the VM's whole IP range is saturated. Recreate the instance to
      land on a different address (step B11 then B3), or build from a different region.

  Last lines of /tmp/cf_build.log:
$(tail -15 /tmp/cf_build.log)"
      fi
      die "build failed. Last lines:
$(tail -25 /tmp/cf_build.log)
  The upstream build steps change; check $CF_REPO README."
    fi
  else
    # older layout: build each package directory in turn
    for d in base frontend; do
      [ -d "$d" ] || continue
      ( cd "$d" && sudo mk-build-deps -i -t 'apt-get -y -o Debug::pkgProblemResolver=yes --no-install-recommends' >/dev/null 2>&1
        dpkg-buildpackage -uc -us >>/tmp/cf_build.log 2>&1 )
    done
  fi
  c_ok "packages built"

  sudo dpkg -i ./cuttlefish-base_*.deb ./cuttlefish-user_*.deb >/dev/null 2>&1 \
    || sudo apt-get install -f -y -qq >/dev/null
  c_ok "cuttlefish-base + cuttlefish-user installed from source build"
fi

# ---- common tail. Runs once whichever install path got us here, so the groups and the phase
# marker are not duplicated in both branches.
if ! phase_done pkgs; then
  sudo usermod -aG kvm,cvdnetwork,render "$USER"
  mark pkgs

  echo
  c_warn "REBOOT REQUIRED — group membership (kvm, cvdnetwork, render) is not active in this session."
  echo
  echo "    sudo reboot"
  echo "    # then re-run this script; it resumes from here"
  exit 0
fi
c_ok "packages already installed"

# ---------------------------------------------------------------- verify groups took effect
echo; echo "== verifying group membership =="
for g in kvm cvdnetwork render; do
  id -nG | tr ' ' '\n' | grep -qx "$g" \
    || die "not in group '$g' yet. Reboot (sudo reboot) and re-run this script."
done
c_ok "kvm, cvdnetwork, render active"
command -v cvd >/dev/null || die "cvd not on PATH despite install. Try: sudo apt-get install -f"
c_ok "cvd $(cvd version 2>/dev/null | head -1 || echo present)"

# ---------------------------------------------------------------- phase 2: device image
if ! phase_done image; then
  echo; echo "== phase 2: fetch device image (${BRANCH} / ${CF_TARGET}) =="
  mkdir -p "$WORKDIR/image"; cd "$WORKDIR/image"
  # `cvd fetch` with a bare branch/target resolves the NEWEST build id and downloads it blindly.
  # The newest build is frequently not one whose artifacts finished uploading, and the build API
  # cheerfully mints a signed download URL for an object that was never written — so the download
  # dies with a bare "File Not Found" that reads like a missing target rather than an unfinished
  # build. Resolve a build that demonstrably HAS the image, and pin the fetch to it.
  BUILD_API="https://androidbuildinternal.googleapis.com/android/internal/build/v3"
  # Artifact is named after the target with the build variant stripped:
  #   aosp_cf_x86_64_phone-userdebug  ->  aosp_cf_x86_64_phone-img-<id>.zip
  CF_PRODUCT="${CF_TARGET%-*}"

  # True when the image zip for this build id is actually present in storage. A range request keeps
  # this to a kilobyte rather than pulling the whole multi-GB object just to test existence; a real
  # object answers 206, a missing one answers 404 with a NoSuchKey body.
  build_has_image() {
    local id=$1 code
    code=$(curl -sSL --max-time 45 -o /dev/null -r 0-1023 -w '%{http_code}' \
      "${BUILD_API}/builds/${id}/${CF_TARGET}/attempts/latest/artifacts/${CF_PRODUCT}-img-${id}.zip/url?redirect=true" 2>/dev/null)
    [ "$code" = 206 ] || [ "$code" = 200 ]
  }

  # NOTE: this runs inside $( ), so stdout IS the return value. Every diagnostic here must go to
  # stderr or it is silently swallowed into the captured build id — which is exactly how an earlier
  # version managed to fail with no explanation at all.
  BUILD_LIST_RAW=/tmp/cf_buildlist.json
  resolve_build_id() {
    local list ids id n
    # No server-side `successful` filter: it is not reliably honoured, and the artifact probe below
    # is a stricter test anyway — a build with a published image is good by definition.
    list=$(curl -sS --max-time 30 \
      "${BUILD_API}/builds?branch=${BRANCH}&buildType=submitted&target=${CF_TARGET}&maxResults=40" 2>/dev/null)
    printf '%s' "$list" > "$BUILD_LIST_RAW"

    if [ -z "$list" ]; then
      c_warn "build API returned nothing (network or DNS)" >&2
      return 1
    fi
    # The legacy v3 API is being retired and throttles anonymous callers hard. Its 403 is not a
    # missing build, so say so rather than letting it look like one.
    if printf '%s' "$list" | grep -q rateLimitExceeded; then
      c_warn "build API is rate-limiting this IP (legacy v3 API); cannot list builds" >&2
      return 1
    fi
    ids=$(printf '%s' "$list" | python3 -c '
import json,sys
try: d=json.load(sys.stdin)
except Exception as e:
    sys.stderr.write("could not parse build list as JSON: %s\n" % e); sys.exit(1)
if "error" in d:
    sys.stderr.write("build API error: %s\n" % d["error"].get("message","?")); sys.exit(1)
for b in d.get("builds", []):
    if b.get("buildId"): print(b["buildId"])
')
    if [ -z "$ids" ]; then
      c_warn "build API listed no builds for ${BRANCH}/${CF_TARGET}; raw response in ${BUILD_LIST_RAW}" >&2
      return 1
    fi
    n=$(printf '%s\n' "$ids" | wc -l | tr -d ' ')
    c_info "build API listed ${n} builds; probing newest first for a published image" >&2
    for id in $ids; do
      if build_has_image "$id"; then printf '%s' "$id"; return 0; fi
      c_info "  build ${id}: no image zip" >&2
    done
    c_warn "none of the ${n} listed builds has a published image zip" >&2
    return 1
  }

  # Prefer the pin, but never trust it blindly — CI artifacts are garbage-collected eventually, and
  # a pin that has expired should degrade to a search rather than to a confusing download failure.
  if [ -z "${CF_BUILD_ID:-}" ] && [ -n "${CF_PINNED_BUILD_ID:-}" ]; then
    c_info "checking pinned build ${CF_PINNED_BUILD_ID}"
    if build_has_image "$CF_PINNED_BUILD_ID"; then
      CF_BUILD_ID="$CF_PINNED_BUILD_ID"
    else
      c_warn "pinned build ${CF_PINNED_BUILD_ID} no longer has a published image; searching instead"
    fi
  fi

  if [ -n "${CF_BUILD_ID:-}" ]; then
    c_ok "using build ${CF_BUILD_ID}"
  elif CF_BUILD_ID=$(resolve_build_id); then
    c_ok "build ${CF_BUILD_ID} has a published image"
  else
    # THE LISTING IS GONE, AND cvd NO LONGER NEEDS IT. Anonymous listing on the v3 build API now fails
    # outright (it did on 2026-12-04, from mfarm-cloud), and this script used to stop here and send a
    # person to ci.android.com in a browser. cvd 1.57 resolves a bare branch/target itself: on
    # 2026-12-04 it picked 17087704 and fetched the 3.1 GB image in about a minute, on a host whose
    # pinned build had expired. The risk the comment above names — the newest build not finished
    # uploading — is real, so this stays the FALLBACK behind the pin and the probe, and the fetch
    # below retries. The build it chose is read back and printed, so it can become the next pin.
    c_warn "no build could be listed; letting cvd fetch the newest build of ${BRANCH} itself"
    CF_BUILD_ID=""
  fi

  c_info "downloading, this is several GB"
  # A build id when one is known; otherwise the branch, which cvd resolves to its newest build.
  fetch_once() { cvd fetch --default_build="${CF_BUILD_ID:-$BRANCH}/${CF_TARGET}" >/tmp/cf_fetch.log 2>&1; }
  if retry 4 45 "cvd fetch" fetch_once; then
    if [ -z "$CF_BUILD_ID" ]; then
      CF_BUILD_ID=$(python3 -c 'import json,sys
d=json.load(open(sys.argv[1]))
def walk(o):
    if isinstance(o, dict):
        if o.get("build_id"): print(o["build_id"]); sys.exit(0)
        for v in o.values(): walk(v)
    elif isinstance(o, list):
        for v in o: walk(v)
walk(d)' "$WORKDIR/image/fetcher_config.json" 2>/dev/null || true)
      c_warn "cvd chose build ${CF_BUILD_ID:-?} — pin it (CF_PINNED_BUILD_ID) so every device stays on one image"
    fi
    c_ok "image fetched via cvd fetch (build ${CF_BUILD_ID:-?})"
  else
    c_warn "cvd fetch failed; see /tmp/cf_fetch.log"
    rate_limited /tmp/cf_fetch.log \
      && c_warn "the log shows rate limiting — waiting an hour and re-running is likely enough"
    cat <<EOF

  Manual fallback. Note that ci.android.com is a JavaScript app: fetching an artifact path with
  curl returns its HTML shell, not the file. Go through the build API instead, which redirects to
  real storage:

      cd $PWD
      B=${CF_BUILD_ID}
      for A in ${CF_PRODUCT}-img-\$B.zip cvd-host_package.tar.gz; do
        curl -L -o "\$A" \\
          "${BUILD_API}/builds/\$B/${CF_TARGET}/attempts/latest/artifacts/\$A/url?redirect=true"
      done
      unzip -o ${CF_PRODUCT}-img-\$B.zip && tar xzf cvd-host_package.tar.gz

  Then re-run this script.
EOF
    exit 1
  fi
  mark image
fi
c_ok "device image present at $WORKDIR/image"

# ---------------------------------------------------------------- smoke test
echo; echo "== smoke test: boot one instance, then tear down =="
cd "$WORKDIR/image"
cvd stop >/dev/null 2>&1 || true
cvd rm >/dev/null 2>&1 || true

# cvd 1.x keeps an instance database, and the verbs are not interchangeable: `create` builds a new
# instance group out of the artifacts in the current directory, `start` only restarts a group that
# already exists. On a fresh host the database is empty, so `cvd start` fails with "no devices
# present" — which reads like a boot failure but happens before anything is booted. Older
# `launch_cvd`-era docs have no such split, hence the confusion.
if cvd help 2>&1 | grep -qw create; then CVD_BOOT=create; else CVD_BOOT=start; fi
c_info "booting with: cvd ${CVD_BOOT}"

# `cvd create` does not take the host tools from the current directory. It defaults --host_path to
# $HOME, so on a fresh box it fails with "'/home/<user>/bin/' does not contain any of
# '[cvd_internal_start, launch_cvd]'" even though cvd fetch put everything under $WORKDIR/image.
# Locate both roots ourselves and pass them explicitly, which is what that error message advises.
# The layout cvd fetch produces has moved between versions (sometimes flat, sometimes one level
# down under a per-target directory), so search rather than assume.
find_root() {  # find_root <relative/path> -> prints the directory that contains it, if any
  local needle=$1 hit
  hit=$(find "$WORKDIR/image" -maxdepth 4 -path "*/${needle}" -print -quit 2>/dev/null || true)
  [ -n "$hit" ] && printf '%s\n' "${hit%/${needle}}"
  return 0
}
HOST_PATH=$(find_root bin/launch_cvd)
[ -n "$HOST_PATH" ] || HOST_PATH=$(find_root bin/cvd_internal_start)
PRODUCT_PATH=$(find_root super.img)
[ -n "$PRODUCT_PATH" ] || PRODUCT_PATH=$(find_root system.img)
[ -n "$PRODUCT_PATH" ] || PRODUCT_PATH=$HOST_PATH

if [ -z "$HOST_PATH" ]; then
  die "host tools missing under $WORKDIR/image — cvd fetch downloaded the images but not
cvd-host_package.tar.gz, or did not unpack it. What is actually there:

$(ls -la "$WORKDIR/image" | head -30)

Fetch and unpack the host package by hand, then re-run:

    cd $WORKDIR/image
    curl -L -o cvd-host_package.tar.gz \\
      \"${BUILD_API}/builds/${CF_BUILD_ID:-17087704}/${CF_TARGET}/attempts/latest/artifacts/cvd-host_package.tar.gz/url?redirect=true\"
    tar xzf cvd-host_package.tar.gz"
fi
c_info "host tools: ${HOST_PATH}/bin"
c_info "product images: ${PRODUCT_PATH}"

# `start` (restart an existing group) rejects the path flags; only `create` accepts them.
PATH_FLAGS=()
[ "$CVD_BOOT" = create ] && PATH_FLAGS=(--host_path="$HOST_PATH" --product_path="$PRODUCT_PATH")

# These two flags are what B7's snapshot work needs (see docs/MVP_PLAN.md and HANDOFF.md known
# issue 2). Boot with them here too, otherwise the cold-boot number below is measured against a
# different device configuration than the snapshot restore it exists to be compared with.
START=$(date +%s)
cvd "$CVD_BOOT" "${PATH_FLAGS[@]}" \
  --start_webrtc=true --report_anonymous_usage_stats=n --daemon \
  --gpu_mode=guest_swiftshader --enable_virtiofs=false >/tmp/cf_start.log 2>&1 \
  || die "cvd ${CVD_BOOT} failed. Last lines:
$(tail -25 /tmp/cf_start.log)"

# THE SERIAL IS CVD'S TO SAY (D88). Older cvd connected the instance as 0.0.0.0:6520, cvd 1.57 as
# 127.0.0.1:6520, and adb matches the string exactly. This loop asked for 0.0.0.0:6520 and reported
# "did not reach boot_completed in 300s" about a device that had booted in 43 seconds (mfarm-cloud,
# 2026-12-04). Read the serial from cvd fleet, and fall back to the old form only if it says none.
SERIAL=$(cvd fleet 2>/dev/null | python3 -c 'import json,sys
def walk(o):
    if isinstance(o, dict):
        if o.get("adb_serial") and str(o.get("adb_port", "6520")) == "6520": print(o["adb_serial"]); sys.exit(0)
        for v in o.values(): walk(v)
    elif isinstance(o, list):
        for v in o: walk(v)
try: walk(json.load(sys.stdin))
except Exception: pass' || true)
SERIAL=${SERIAL:-0.0.0.0:6520}
c_info "waiting for ${SERIAL} to report boot_completed"
BOOTED=no
for _ in $(seq 1 300); do
  if adb -s "$SERIAL" shell getprop sys.boot_completed 2>/dev/null | grep -q 1; then
    BOOTED=yes; break
  fi
  sleep 1
done
ELAPSED=$(( $(date +%s) - START ))

if [ "$BOOTED" != yes ]; then
  # Do NOT tear down before collecting evidence: cvd stop takes the instance directory's logs with
  # it, and /tmp/cf_start.log only holds the launcher's own stdout, which says nothing about why a
  # guest failed to come up. The distinction that matters is whether crosvm is alive.
  INST=$(ls -d /var/tmp/cvd/*/*/home/cuttlefish/instances/cvd-1 2>/dev/null | head -1)
  if pgrep -x crosvm >/dev/null 2>&1; then
    WHY="crosvm is still running, so the VM exists and the guest is genuinely slow or wedged.
  Read the guest's own output:  tail -50 ${INST:-<instance dir>}/kernel.log"
  else
    WHY="crosvm is NOT running — the VM died during setup and nothing ever booted. cvd will still
  have reported 'Starting'. The cause is usually a host restriction that Cuttlefish's own logs do
  not name; dmesg does:  sudo dmesg | grep -iE 'apparmor|denied|crosvm|traps' | tail -20"
  fi
  die "instance did not reach boot_completed in 300s.

  ${WHY}

  Launcher log (crosvm's stderr is relayed into it, under 'log_tee'):
      grep -a log_tee ${INST:-<instance dir>}/logs/launcher.log | grep -ai error

  Nothing has been torn down, so the logs above are still intact. Clean up with: cvd stop; cvd rm"
fi
c_ok "booted in ${ELAPSED}s"
cvd stop >/dev/null 2>&1 || true
c_ok "torn down cleanly"
mark verified

cat <<EOF

================== READY ==================
  cold boot on this host: ${ELAPSED}s
  image dir:              ${WORKDIR}/image

  Run the spikes from the image directory:

      cd ${WORKDIR}/image
      ${SPIKES_DIR}/spike1_latency.sh       # then measure with a 240fps camera
      ${SPIKES_DIR}/spike2_android_density.sh

  Spike 1 needs the camera protocol in spikes/README.md — a software timer cannot pass it.
  Spike 2a runs two passes (~1-2h) and prints the interactive/automated density ratio.

  The invocation that worked here — B7 and workers/agent/src/devices/cuttlefish.ts both need it,
  and the two path flags are not optional (cvd defaults them to \$HOME, not the current directory):

      cvd ${CVD_BOOT} --host_path=${HOST_PATH} --product_path=${PRODUCT_PATH} \\
        --start_webrtc=true --report_anonymous_usage_stats=n --daemon \\
        --gpu_mode=guest_swiftshader --enable_virtiofs=false

  Those last two flags are the snapshot prerequisites, so ${ELAPSED}s is a like-for-like baseline
  for the snapshot-restore time B7 measures — see docs/HARDWARE_DAY.html step 8.
===========================================
EOF
