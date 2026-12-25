#!/usr/bin/env bash
# Watch the farm from outside the farm: a Cloud Monitoring uptime check on the public /health, and an
# e-mail when it fails (#391).
#
#   ALERT_EMAIL=<you@example.com> deploy/outside-watch.sh   # create what is missing; idempotent
#   deploy/outside-watch.sh --check                          # change nothing; exit 1 unless all three exist
#
# WHY. Prometheus and Alertmanager run on `mfarm-cp`, the machine they watch. When it dies they die
# with it, silently: the one failure they cannot report is their own. Google's uptime checkers probe
# `https://<MFARM_PUBLIC_HOST>/health` from several regions every minute, and Cloud Monitoring sends
# the e-mail, so nothing here depends on the box being up. (The dead-man's switch, MfarmWatchdog,
# covers the other half: the alerting pipeline itself going quiet. docs/RUNBOOK.md, "Watched from
# outside".)
#
# THE ADDRESS IS NEVER IN THIS REPOSITORY. It comes from ALERT_EMAIL at run time and lives only in
# the notification channel. It is not printed.
#
# THREE THINGS, each found by display name before anything is created, so a re-run changes nothing:
#   1. a notification channel of type email   "MFARM outside watch e-mail"   (gcloud beta)
#   2. an uptime check                        "mfarm-public-health"
#   3. an alert policy                        "MFARM unreachable from outside"
# The policy fires when the check fails from more than one region for 5 minutes: one checker's bad
# minute is not an outage.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=farm.env
. "${ROOT}/deploy/farm.env"
WATCH_HOST="${WATCH_HOST:-${MFARM_PUBLIC_HOST}}"
PROJECT="${PROJECT:-$(gcloud config get-value project 2>/dev/null || true)}"
CHANNEL_NAME="MFARM outside watch e-mail"
CHECK_NAME="mfarm-public-health"
POLICY_NAME="MFARM unreachable from outside"
CHECK=0
[ "${1:-}" = "--check" ] && CHECK=1

say() { echo "[outside-watch] $*"; }
die() { say "FAILED: $*"; exit 1; }
command -v gcloud >/dev/null 2>&1 || die "gcloud is not on PATH"
[ -n "${PROJECT}" ] || die "no project: set PROJECT, or gcloud config set project <id>"
P=(--project="${PROJECT}")

# ---------------------------------------------------------------- 1. the e-mail channel
CHANNEL="$(gcloud beta monitoring channels list "${P[@]}" \
  --filter="displayName=\"${CHANNEL_NAME}\"" --format='value(name)' 2>/dev/null | head -1 || true)"
if [ -n "${CHANNEL}" ]; then
  say "channel exists: ${CHANNEL_NAME}"
elif [ "${CHECK}" = 1 ]; then
  die "no notification channel \"${CHANNEL_NAME}\""
else
  [ -n "${ALERT_EMAIL:-}" ] || die "set ALERT_EMAIL to the address that should be told (it is not stored in the repo)"
  CHANNEL="$(gcloud beta monitoring channels create "${P[@]}" --display-name="${CHANNEL_NAME}" \
    --type=email --channel-labels="email_address=${ALERT_EMAIL}" --format='value(name)')" \
    || die "could not create the e-mail channel (is the beta component installed: gcloud components install beta?)"
  say "created channel ${CHANNEL_NAME}; Google sends no confirmation for e-mail channels, so test it (RUNBOOK)"
fi

# ---------------------------------------------------------------- 2. the uptime check
CHECK_ID="$(gcloud monitoring uptime list-configs "${P[@]}" \
  --filter="displayName=\"${CHECK_NAME}\"" --format='value(name)' 2>/dev/null | head -1 || true)"
if [ -n "${CHECK_ID}" ]; then
  say "uptime check exists: ${CHECK_NAME}"
elif [ "${CHECK}" = 1 ]; then
  die "no uptime check \"${CHECK_NAME}\""
else
  # /health answers {"status":"ok"} with no credentials; matching the body as well as the status
  # means a proxy's error page served with 200 is still a failure.
  CHECK_ID="$(gcloud monitoring uptime create "${CHECK_NAME}" "${P[@]}" \
    --resource-type=uptime-url --resource-labels="host=${WATCH_HOST},project_id=${PROJECT}" \
    --protocol=https --port=443 --path=/health --validate-ssl=true \
    --period=1 --timeout=10 --status-classes=2xx \
    --matcher-type=contains-string --matcher-content='"status":"ok"' \
    --format='value(name)')" || die "could not create the uptime check"
  say "created uptime check ${CHECK_NAME}: https://${WATCH_HOST}/health every minute"
fi
CHECK_SHORT="${CHECK_ID##*/}"

# ---------------------------------------------------------------- 3. the alert policy
POLICY="$(gcloud monitoring policies list "${P[@]}" \
  --filter="displayName=\"${POLICY_NAME}\"" --format='value(name)' 2>/dev/null | head -1 || true)"
if [ -n "${POLICY}" ]; then
  say "alert policy exists: ${POLICY_NAME}"
elif [ "${CHECK}" = 1 ]; then
  die "no alert policy \"${POLICY_NAME}\""
else
  POLICY_FILE="$(mktemp)"
  trap 'rm -f "${POLICY_FILE}"' EXIT
  cat > "${POLICY_FILE}" <<JSON
{
  "displayName": "${POLICY_NAME}",
  "combiner": "OR",
  "conditions": [{
    "displayName": "https://${WATCH_HOST}/health fails from more than one region",
    "conditionThreshold": {
      "filter": "metric.type=\"monitoring.googleapis.com/uptime_check/check_passed\" AND metric.label.check_id=\"${CHECK_SHORT}\" AND resource.type=\"uptime_url\"",
      "aggregations": [{
        "alignmentPeriod": "60s",
        "perSeriesAligner": "ALIGN_NEXT_OLDER",
        "crossSeriesReducer": "REDUCE_COUNT_FALSE",
        "groupByFields": ["resource.label.*"]
      }],
      "comparison": "COMPARISON_GT",
      "thresholdValue": 1,
      "duration": "300s",
      "trigger": { "count": 1 }
    }
  }],
  "documentation": {
    "content": "The farm's public /health has failed from more than one region for 5 minutes. Prometheus and Alertmanager run on the same machine, so they may say nothing. Start with docs/RUNBOOK.md, 'Watched from outside'.",
    "mimeType": "text/markdown"
  },
  "notificationChannels": ["${CHANNEL}"],
  "enabled": true
}
JSON
  gcloud monitoring policies create "${P[@]}" --policy-from-file="${POLICY_FILE}" >/dev/null \
    || die "could not create the alert policy"
  say "created alert policy ${POLICY_NAME}, notifying ${CHANNEL_NAME}"
fi

say "ok — watched from outside: https://${WATCH_HOST}/health"
