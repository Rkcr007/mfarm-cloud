#!/usr/bin/env bash
# Give the control plane's disk a daily snapshot, kept in another region (#393).
#
#   deploy/snapshot-schedule.sh             # create the schedule if missing, attach it if not attached
#   deploy/snapshot-schedule.sh --check     # change nothing; exit 1 unless the schedule is attached
#
# WHY A SNAPSHOT AS WELL AS THE DUMPS. The dumps are the database. A snapshot is the WHOLE MACHINE:
# the secrets in deploy/secrets, deploy/.env, the uploads and evidence volumes, Caddy's certificates,
# the auto-deployer's state. Restoring one is "create a disk from it, boot a VM", minutes, where a
# rebuild from the runbook is an afternoon. It does not replace the dumps: a snapshot of a database
# mid-write is crash-consistent, which Postgres recovers from, but the verified dump is the thing the
# drill proves.
#
# WHERE IT IS KEPT. `SNAPSHOT_LOCATION` defaults to the multi-region `asia`: a copy outside
# asia-south1, so a regional outage does not take the snapshots with the disk. It is still inside the
# PROJECT, so it does not survive the project (#320, #394); the off-project copy is the second
# backup bucket and the escrow (deploy/README.md, "Disaster recovery").
#
# IDEMPOTENT. It reads before it writes: an existing policy is reused (and reported if its settings
# differ from these), and a disk that already carries it is left alone. `mfarm-lab` is deliberately
# not covered: it is rebuilt by the runbook and its devices are reset anyway (#393).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REGION="${REGION:-asia-south1}"
ZONE="${ZONE:-${REGION}-c}"
INSTANCE="${INSTANCE:-mfarm-cp}"
POLICY="${POLICY:-${INSTANCE}-daily}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
# UTC. 21:30 UTC is 03:00 in India: the quietest hour, and after the 6-hourly dump at 18:00 UTC.
START_TIME="${START_TIME:-21:30}"
SNAPSHOT_LOCATION="${SNAPSHOT_LOCATION:-asia}"
# `${PROJECT_ARGS[@]+...}` below, because bash 3.2 (macOS) calls an empty array unbound under `set -u`.
PROJECT_ARGS=()
[ -n "${PROJECT:-}" ] && PROJECT_ARGS=(--project="${PROJECT}")
CHECK=0
[ "${1:-}" = "--check" ] && CHECK=1

say() { echo "[snapshots] $*"; }
die() { say "FAILED: $*"; exit 1; }
command -v gcloud >/dev/null 2>&1 || die "gcloud is not on PATH"

# The boot disk's name, from the instance rather than assumed: a rebuilt machine's disk need not be
# named after it.
DISK="$(gcloud compute instances describe "${INSTANCE}" --zone="${ZONE}" ${PROJECT_ARGS[@]+"${PROJECT_ARGS[@]}"} \
  --format='value(disks[0].source.basename())' 2>/dev/null)" || true
[ -n "${DISK}" ] || die "cannot read ${INSTANCE}'s boot disk in ${ZONE} — wrong ZONE or PROJECT?"
say "${INSTANCE} boots from disk ${DISK} (${ZONE})"

if gcloud compute resource-policies describe "${POLICY}" --region="${REGION}" ${PROJECT_ARGS[@]+"${PROJECT_ARGS[@]}"} \
     --format='value(name)' >/dev/null 2>&1; then
  have="$(gcloud compute resource-policies describe "${POLICY}" --region="${REGION}" ${PROJECT_ARGS[@]+"${PROJECT_ARGS[@]}"} \
    --format='value(snapshotSchedulePolicy.retentionPolicy.maxRetentionDays,snapshotSchedulePolicy.snapshotProperties.storageLocations)' 2>/dev/null || true)"
  say "policy ${POLICY} exists (retention, location: ${have//$'\t'/, })"
elif [ "${CHECK}" = 1 ]; then
  die "no snapshot policy ${POLICY} in ${REGION}"
else
  gcloud compute resource-policies create snapshot-schedule "${POLICY}" \
    --region="${REGION}" ${PROJECT_ARGS[@]+"${PROJECT_ARGS[@]}"} \
    --description="Daily snapshot of ${INSTANCE}'s disk (deploy/snapshot-schedule.sh, #393)" \
    --max-retention-days="${RETENTION_DAYS}" \
    --on-source-disk-delete=keep-auto-snapshots \
    --daily-schedule --start-time="${START_TIME}" \
    --storage-location="${SNAPSHOT_LOCATION}" >/dev/null \
    || die "could not create ${POLICY} — does the account have compute.resourcePolicies.create?"
  say "created ${POLICY}: daily at ${START_TIME} UTC, kept ${RETENTION_DAYS} days, stored in ${SNAPSHOT_LOCATION}"
fi

attached="$(gcloud compute disks describe "${DISK}" --zone="${ZONE}" ${PROJECT_ARGS[@]+"${PROJECT_ARGS[@]}"} \
  --format='value(resourcePolicies)' 2>/dev/null || true)"
case ";${attached//,/;};" in
  *"/${POLICY};"*) say "disk ${DISK} already carries ${POLICY}" ;;
  *)
    [ "${CHECK}" = 1 ] && die "disk ${DISK} does not carry ${POLICY}"
    gcloud compute disks add-resource-policies "${DISK}" --zone="${ZONE}" ${PROJECT_ARGS[@]+"${PROJECT_ARGS[@]}"} \
      --resource-policies="${POLICY}" >/dev/null \
      || die "could not attach ${POLICY} to ${DISK}"
    say "attached ${POLICY} to ${DISK}"
    ;;
esac

say "ok — list them with: gcloud compute snapshots list --filter=\"sourceDisk~${DISK}\""
