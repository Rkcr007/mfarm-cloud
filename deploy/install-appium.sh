#!/usr/bin/env bash
# Put Appium and its UiAutomator2 driver on a device host. Without them every device registers
# WITHOUT the `webdriver` capability: the live view works, and no automation session can start.
#
# WHY THIS EXISTS. Appium had no installer. The only mention was a note inside farm-up.sh — a script
# a DEVICE HOST never runs — and the first farm's lab had Appium only because somebody installed it
# by hand in August. The first fresh device host (mfarm-cloud, 2026-12-04) started its worker, booted
# both devices, and logged `spawn appium ENOENT` six times per device before giving up on WebDriver.
#
# PINNED, and to the 3.x line rather than the newest. Appium 4.0 shipped on 2026-11-15 and nothing in
# this repo has run against it; the console, the hub and the MCP tools were verified against the
# line before it. Moving the major is a change to make on purpose, with a WebDriver session on real
# hardware as the check (deploy/verify-dataplane.mjs), not a side effect of rebuilding a machine.
# The driver is pinned to the newest release whose peer range accepts Appium 3.
#
# RUN AS THE WORKER'S USER, NOT ROOT. Appium itself is a global npm package and needs sudo, but a
# driver installs into the invoking user's APPIUM_HOME (~/.appium). Installed as root it would land
# in /root/.appium, and the worker — which runs as the checkout's owner — would find no driver.
#
# Idempotent: exits early when both pinned versions are already there.
#
#   ./deploy/install-appium.sh
#   APPIUM_VERSION=3.9.1 UIA2_VERSION=8.7.3 ./deploy/install-appium.sh

set -euo pipefail

APPIUM_VERSION="${APPIUM_VERSION:-3.9.1}"
UIA2_VERSION="${UIA2_VERSION:-8.7.3}"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_USER="$(stat -c '%U' "$REPO_ROOT")"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
note() { printf '  %s\n' "$*"; }
die() { printf '\n\033[31mFAILED: %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -un)" = "$RUN_USER" ] \
  || die "run this as $RUN_USER (the checkout's owner, who runs the worker), not as $(id -un)"
command -v npm >/dev/null || die "no npm on PATH — the worker's Node install provides it"

driver_version() {
  # `driver list --json` prints a map keyed by driver name; absent or not installed means none.
  appium driver list --installed --json 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const v=JSON.parse(s).uiautomator2;process.stdout.write(v&&v.installed!==false&&v.version||"")}catch{}})'
}

say "Appium $APPIUM_VERSION"
have="$(appium --version 2>/dev/null || true)"
if [ "$have" != "$APPIUM_VERSION" ]; then
  note "found ${have:-nothing}; installing"
  sudo npm install -g --no-fund --no-audit --loglevel=error "appium@$APPIUM_VERSION" >/dev/null
fi
note "appium $(appium --version) at $(command -v appium)"

say "UiAutomator2 driver $UIA2_VERSION"
drv="$(driver_version)"
if [ "$drv" != "$UIA2_VERSION" ]; then
  # `driver install` refuses a driver that is already there, and `driver update` never goes down a
  # version, so a different version is removed first.
  if [ -n "$drv" ]; then
    note "found $drv; replacing"
    appium driver uninstall uiautomator2 >/dev/null
  fi
  appium driver install "uiautomator2@$UIA2_VERSION" >/dev/null
fi
drv="$(driver_version)"
[ "$drv" = "$UIA2_VERSION" ] || die "uiautomator2 driver is ${drv:-missing} after install, expected $UIA2_VERSION"
note "uiautomator2 $drv in ${APPIUM_HOME:-$HOME/.appium}"

# The agent's supervisor gives up after six failed starts and does not try again, so a worker that
# started before Appium existed keeps its devices without `webdriver` until it restarts.
say "Restart the worker so its devices advertise webdriver"
note "sudo systemctl restart mfarm-worker"
