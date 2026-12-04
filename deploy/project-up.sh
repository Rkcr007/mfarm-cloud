#!/usr/bin/env bash
#
# Build the farm's Google Cloud side on an EMPTY project. Run from your laptop.
#
#   ./deploy/project-up.sh            # everything except the device host
#   ./deploy/project-up.sh --lab      # ... and the device host (it bills by the hour from here on)
#
# WHY THIS EXISTS. The first farm was built by hand over August 2026, and the steps were written down
# in five places: docs/HARDWARE_DAY.html (the VM), docs/SECOND_HOST.md (the device host's flags),
# docs/RUNBOOK.md (three custom roles and the device host's service account), deploy/.env.example (the
# backup bucket) and ADR-0047/0049 (the firewall). When that project died with its trial billing on
# 2026-11-16 (issue #320), nothing could rebuild it in one go. This script is those five places in
# order, so the next rebuild is one command and the docs describe what it does instead of being it.
#
# It is IDEMPOTENT: every step looks before it creates, so a re-run after a failure picks up where
# the last one stopped and a run on a finished project changes nothing.
#
# What it does NOT do: anything on the machines themselves. The control plane is then brought up with
# deploy/farm-up.sh, setup-ingress.sh and setup-turn.sh on mfarm-cp, and the device host with
# spikes/bootstrap_cuttlefish.sh and the install-*.sh scripts (docs/SECOND_HOST.md §4).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=farm.env
. "$HERE/farm.env"

PROJECT="${MFARM_PROJECT:-mfarm-cloud}"
GCP_REGION="${MFARM_GCP_REGION:-asia-south1}"
ZONE="${MFARM_ZONE:-asia-south1-c}"
CP="${MFARM_CP:-mfarm-cp}"
LAB="${MFARM_LAB:-mfarm-lab}"
CP_TYPE="${MFARM_CP_MACHINE_TYPE:-e2-medium}"
# 8, not the first farm's 16. A Google Cloud free trial caps CPUS_ALL_REGIONS at 12 and cannot raise
# it (read on mfarm-cloud, 2026-12-04), and the control plane takes 2 of them. Upgrade the billing
# account, ask for more, then set this and resize: a stop, set-machine-type, start.
LAB_TYPE="${MFARM_LAB_MACHINE_TYPE:-n2-standard-8}"
CP_DISK_GB="${MFARM_CP_DISK_GB:-50}"
LAB_DISK_GB="${MFARM_LAB_DISK_GB:-150}"
ADDRESS="${MFARM_CP_ADDRESS:-mfarm-cp-ip}"
# Fixed PRIVATE addresses, because two things depend on them: the relay forwards only to the hosts in
# MFARM_RELAY_PEERS (farm.env), so the device host takes the first of those, and the control plane is
# pinned too so that creating it first cannot take the device host's address.
LAB_PRIVATE_IP="${MFARM_LAB_PRIVATE_IP:-${MFARM_RELAY_PEERS%% *}}"
CP_PRIVATE_IP="${MFARM_CP_PRIVATE_IP:-10.160.0.3}"
IAP_RANGE=35.235.240.0/20

WITH_LAB=0
for arg in "$@"; do
  case "$arg" in
    --lab) WITH_LAB=1 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

say()  { printf '\n== %s\n' "$*"; }
have() { "$@" >/dev/null 2>&1; }
# A service account is not usable the instant it exists: a binding made in the next second can fail
# with "does not exist". Retry those, and only those, for about a minute.
retry() { local n=0; until "$@" >/dev/null; do n=$((n+1)); [ "$n" -ge 6 ] && return 1; sleep 10; done; }

g() { gcloud "$@" --project "$PROJECT" --quiet; }

CP_SA="$CP@$PROJECT.iam.gserviceaccount.com"
LAB_SA="$LAB@$PROJECT.iam.gserviceaccount.com"

say "Project $PROJECT ($GCP_REGION / $ZONE)"
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')"
BUCKET="${MFARM_BACKUP_BUCKET:-gs://mfarm-backups-$PROJECT_NUMBER}"

say "APIs"
g services enable compute.googleapis.com iap.googleapis.com iam.googleapis.com \
  cloudresourcemanager.googleapis.com dns.googleapis.com storage.googleapis.com \
  logging.googleapis.com monitoring.googleapis.com

say "Firewall (ADR-0049: SSH only through IAP; ADR-0047: the relay on the control plane)"
# A new project's default network opens 22 and 3389 to the whole internet. Nothing listens on 3389.
if have g compute firewall-rules describe default-allow-rdp; then
  g compute firewall-rules delete default-allow-rdp
fi
if [ "$(g compute firewall-rules describe default-allow-ssh --format='value(sourceRanges.list())')" != "$IAP_RANGE" ]; then
  g compute firewall-rules update default-allow-ssh --source-ranges "$IAP_RANGE"
fi
have g compute firewall-rules describe mfarm-allow-web ||
  g compute firewall-rules create mfarm-allow-web --network default --direction INGRESS \
    --allow tcp:80,tcp:443 --target-tags mfarm-web --source-ranges 0.0.0.0/0
# coturn's port and its relay range — the same numbers as listening-port and min/max-port in
# setup-turn.sh. Only the control plane carries the tag.
have g compute firewall-rules describe mfarm-allow-turn ||
  g compute firewall-rules create mfarm-allow-turn --network default --direction INGRESS \
    --allow udp:3478,tcp:3478,udp:49152-65535 --target-tags mfarm-turn --source-ranges 0.0.0.0/0

say "Service accounts"
# The device host gets its own account with logs and metrics only: it runs tenants' apps, so it must
# never hold the Compute default account, which is the project's Editor and can read the backups.
have g iam service-accounts describe "$LAB_SA" ||
  g iam service-accounts create "$LAB" --display-name "MFARM device host"
have g iam service-accounts describe "$CP_SA" ||
  g iam service-accounts create "$CP" --display-name "MFARM control plane"
for sa in "$LAB_SA" "$CP_SA"; do
  for role in roles/logging.logWriter roles/monitoring.metricWriter; do
    retry g projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$sa" \
      --role "$role" --condition=None
  done
done

say "Custom roles (docs/RUNBOOK.md: power, inventory, snapshots)"
have g iam roles describe mfarmHostPower ||
  g iam roles create mfarmHostPower --title "MFARM host power" \
    --description "Start, stop, reset and read the device hosts. Nothing else." \
    --permissions compute.instances.get,compute.instances.start,compute.instances.stop,compute.instances.reset \
    --stage GA
have g iam roles describe mfarmCloudInventory ||
  g iam roles create mfarmCloudInventory --title "MFARM cloud inventory" \
    --description "Read the project's instances, disks, addresses and snapshots. No verbs." \
    --permissions compute.instances.list,compute.instances.get,compute.disks.list,compute.addresses.list,compute.snapshots.list \
    --stage GA
have g iam roles describe mfarmSnapshots ||
  g iam roles create mfarmSnapshots --title "MFARM snapshots" \
    --description "Take and delete disk snapshots from the console." \
    --permissions compute.disks.createSnapshot,compute.snapshots.create,compute.snapshots.get,compute.snapshots.delete,compute.snapshots.setLabels \
    --stage GA
# Inventory and snapshots are project-wide because list and snapshot are project-level. Power is NOT
# bound here: it is bound to the device host alone, below, so the control plane cannot stop itself.
for role in mfarmCloudInventory mfarmSnapshots; do
  retry g projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$CP_SA" \
    --role "projects/$PROJECT/roles/$role" --condition=None
done

say "The control plane's public address"
have g compute addresses describe "$ADDRESS" --region "$GCP_REGION" ||
  g compute addresses create "$ADDRESS" --region "$GCP_REGION"
CP_IP="$(g compute addresses describe "$ADDRESS" --region "$GCP_REGION" --format='value(address)')"

say "Backup bucket $BUCKET"
if ! have g storage buckets describe "$BUCKET"; then
  g storage buckets create "$BUCKET" --location "$GCP_REGION" --default-storage-class STANDARD \
    --uniform-bucket-level-access --public-access-prevention
  lc="$(mktemp)"
  printf '{"rule":[{"action":{"type":"Delete"},"condition":{"age":90}}]}' > "$lc"
  g storage buckets update "$BUCKET" --lifecycle-file "$lc"
  rm -f "$lc"
fi
# Creator + viewer, never objectAdmin: the uploader writes and reads back, it never deletes, so a
# compromised control plane cannot destroy the backups it made (deploy/.env.example).
for role in roles/storage.objectCreator roles/storage.objectViewer; do
  retry g storage buckets add-iam-policy-binding "$BUCKET" --member "serviceAccount:$CP_SA" --role "$role"
done

say "Control plane $CP ($CP_TYPE)"
# cloud-platform is the broad SCOPE on purpose: a scope caps IAM, and the narrow part is done by the
# roles above (docs/RUNBOOK.md). Changing either later needs the instance stopped.
have g compute instances describe "$CP" --zone "$ZONE" ||
  g compute instances create "$CP" --zone "$ZONE" --machine-type "$CP_TYPE" \
    --image-family ubuntu-2404-lts-amd64 --image-project ubuntu-os-cloud \
    --boot-disk-size "${CP_DISK_GB}GB" --boot-disk-type pd-balanced \
    --address "$ADDRESS" --private-network-ip "$CP_PRIVATE_IP" \
    --tags mfarm-web,mfarm-turn \
    --service-account "$CP_SA" --scopes cloud-platform
# The machine that holds the database must not be one confirm-click from gone (ADR-0049 §4).
if [ "$(g compute instances describe "$CP" --zone "$ZONE" --format='value(deletionProtection)')" != True ]; then
  g compute instances update "$CP" --zone "$ZONE" --deletion-protection
fi

if [ "$WITH_LAB" = 1 ]; then
  say "Device host $LAB ($LAB_TYPE)"
  # Nested virtualisation cannot be added later without recreating the instance, and Cuttlefish
  # needs /dev/kvm. No public address is reserved and no tag is set: nothing on the internet reaches
  # it, and Cuttlefish binds adb and its web UI on 0.0.0.0, so the firewall is what keeps it private.
  have g compute instances describe "$LAB" --zone "$ZONE" ||
    g compute instances create "$LAB" --zone "$ZONE" --machine-type "$LAB_TYPE" \
      --enable-nested-virtualization \
      --image-family ubuntu-2404-lts-amd64 --image-project ubuntu-os-cloud \
      --boot-disk-size "${LAB_DISK_GB}GB" --boot-disk-type pd-balanced \
      --private-network-ip "$LAB_PRIVATE_IP" \
      --service-account "$LAB_SA" --scopes logging-write,monitoring-write
  retry g compute instances add-iam-policy-binding "$LAB" --zone "$ZONE" \
    --member "serviceAccount:$CP_SA" --role "projects/$PROJECT/roles/mfarmHostPower"
fi

say "DNS: $MFARM_PUBLIC_HOST and $MFARM_TURN_HOST -> $CP_IP"
APEX="${MFARM_DNS_APEX:-${MFARM_PUBLIC_HOST#*.}}"
DNS_ZONE="$(g dns managed-zones list --filter "dnsName=$APEX." --format 'value(name)' | head -1)"
if [ -z "$DNS_ZONE" ]; then
  echo "No Cloud DNS zone for $APEX in $PROJECT. Register the domain with Cloud DNS, or set the two A records yourself." >&2
  exit 1
fi
for host in "$MFARM_PUBLIC_HOST" "$MFARM_TURN_HOST"; do
  current="$(g dns record-sets describe "$host." --type A --zone "$DNS_ZONE" --format 'value(rrdatas[0])' 2>/dev/null || true)"
  if [ -z "$current" ]; then
    g dns record-sets create "$host." --type A --ttl 300 --zone "$DNS_ZONE" --rrdatas "$CP_IP"
  elif [ "$current" != "$CP_IP" ]; then
    g dns record-sets update "$host." --type A --ttl 300 --zone "$DNS_ZONE" --rrdatas "$CP_IP"
  fi
done

say "Done"
cat <<EOF
  control plane  $CP  $CP_IP  (private $CP_PRIVATE_IP)
  console        https://$MFARM_PUBLIC_HOST   (answers once setup-ingress.sh has run on $CP)
  relay          $MFARM_TURN_HOST
  backups        $BUCKET
EOF
[ "$WITH_LAB" = 1 ] && echo "  device host    $LAB  (private $LAB_PRIVATE_IP)"
true
