#!/bin/sh
# Keep a copy of the control plane's secrets somewhere that is not this disk and not the backup bucket.
#
#   deploy/escrow-secrets.sh            # escrow every non-empty file in deploy/secrets/ (run on mfarm-cp)
#   deploy/escrow-secrets.sh --check    # change nothing; exit 1 unless every file matches its escrow
#   deploy/escrow-secrets.sh --restore <dir>   # write every escrowed secret into <dir> (0600): the
#                                              # recovery, onto a new machine, and the drill's proof
#
# THE GAP (#393). `deploy/secrets/session_signing_key.pem` exists only on mfarm-cp. It signs every
# session token, and the AI vault's key is DERIVED from it (apps/api/src/ai/vault.ts): a database
# restored onto a new machine with a new signing key has every sealed AI secret and integration
# credential unreadable. A database backup without its key is half a restore. The other files
# (worker registration token, metrics token, relay secret) are recoverable by re-issuing, but only by
# touching every device host, so they are escrowed too.
#
# WHY SECRET MANAGER, AND NOT THE BACKUP BUCKET. The bucket holds the ciphertext the key opens; keeping
# both in one place means one leaked bucket credential is the whole vault. Secret Manager is a
# different service with its own IAM (`roles/secretmanager.secretVersionAdder` to write,
# `secretAccessor` to read). `ESCROW_PROJECT` can name ANOTHER project, which is what makes the escrow
# survive losing this one (#320, #394).
#
# NOTHING IS EVER PRINTED. Values travel from a file to gcloud by `--data-file`, never through argv
# (`ps`) or stdout. The comparison hashes the escrowed value inside a pipe, `sha256sum` of it against
# `sha256sum` of the file, and prints only "current" or "escrowed". Run it with `set -x` and you still
# see no value.
#
# A NEW VERSION ONLY WHEN THE FILE CHANGED, so re-running is free and the version history is the
# rotation history. Secret Manager keeps old versions: a rotation that went wrong can be undone.
set -eu

SECRETS_DIR="${SECRETS_DIR:-$(cd "$(dirname "$0")" && pwd)/secrets}"
ESCROW_PREFIX="${ESCROW_PREFIX:-mfarm-escrow}"
PROJECT_ARGS=""
[ -n "${ESCROW_PROJECT:-}" ] && PROJECT_ARGS="--project=${ESCROW_PROJECT}"
CHECK=0
RESTORE_DIR=""
[ "${1:-}" = "--check" ] && CHECK=1
if [ "${1:-}" = "--restore" ]; then
  RESTORE_DIR="${2:-}"
  [ -n "${RESTORE_DIR}" ] || { echo "[escrow] usage: $0 --restore <dir>" >&2; exit 2; }
fi
# The files a farm has (deploy/docker-compose.prod.yml's `secrets:`, plus Alertmanager's webhook).
# A restore onto a new machine has no deploy/secrets to list, so it asks for these by name.
KNOWN="session_signing_key.pem session_public_key.pem worker_registration_token metrics_token turn_secret slack_webhook_url"

log() { echo "[escrow] $*"; }
die() { log "FAILED: $*"; exit 1; }

command -v gcloud >/dev/null 2>&1 || die "gcloud is not on PATH"

id_for() { printf '%s-%s' "${ESCROW_PREFIX}" "$(printf '%s' "$1" | tr -c 'A-Za-z0-9_-' '-')"; }

if [ -n "${RESTORE_DIR}" ]; then
  # umask before mkdir and before any write: a key must never exist, even for an instant, readable
  # by anyone else on the machine.
  umask 077
  mkdir -p "${RESTORE_DIR}"
  restored=0
  for name in ${KNOWN}; do
    id="$(id_for "${name}")"
    # shellcheck disable=SC2086
    if gcloud secrets versions access latest --secret="${id}" ${PROJECT_ARGS} > "${RESTORE_DIR}/${name}.partial" 2>/dev/null \
       && [ -s "${RESTORE_DIR}/${name}.partial" ]; then
      mv "${RESTORE_DIR}/${name}.partial" "${RESTORE_DIR}/${name}"
      restored=$((restored + 1))
      log "${name}: restored from ${id}"
    else
      rm -f "${RESTORE_DIR}/${name}.partial"
      log "${name}: no escrow (${id})"
    fi
  done
  [ -f "${RESTORE_DIR}/session_signing_key.pem" ] \
    || die "the session signing key did not come back — the AI vault cannot be opened without it"
  log "ok — ${restored} secret(s) restored into ${RESTORE_DIR}"
  exit 0
fi

[ -d "${SECRETS_DIR}" ] || die "${SECRETS_DIR} does not exist — run this on the control plane, from the checkout"

hash_file() { sha256sum < "$1" | awk '{print $1}'; }

# The escrowed value's hash, or empty when there is none. The value itself goes straight into
# sha256sum and nowhere else.
hash_escrowed() {
  # shellcheck disable=SC2086
  gcloud secrets versions access latest --secret="$1" ${PROJECT_ARGS} 2>/dev/null | sha256sum | awk '{print $1}'
}
EMPTY_HASH="$(printf '' | sha256sum | awk '{print $1}')"

checked=0
differs=0
for f in "${SECRETS_DIR}"/*; do
  [ -f "$f" ] || continue
  # An empty file is a supported state for some secrets (turn_secret: "no relay"), and Secret
  # Manager refuses an empty version. Nothing to escrow.
  [ -s "$f" ] || { log "$(basename "$f"): empty, skipped"; continue; }
  name="$(basename "$f")"
  # Secret ids allow [A-Za-z0-9_-]: `session_signing_key.pem` becomes `mfarm-escrow-session_signing_key-pem`.
  id="$(id_for "${name}")"
  checked=$((checked + 1))

  want="$(hash_file "$f")"
  got="$(hash_escrowed "${id}")"
  if [ "${got}" = "${want}" ]; then
    log "${name}: current (${id})"
    continue
  fi

  if [ "${CHECK}" = 1 ]; then
    if [ "${got}" = "${EMPTY_HASH}" ]; then log "${name}: NOT ESCROWED (${id})"; else log "${name}: DIFFERS from its escrow (${id})"; fi
    differs=$((differs + 1))
    continue
  fi

  # shellcheck disable=SC2086
  if ! gcloud secrets describe "${id}" ${PROJECT_ARGS} >/dev/null 2>&1; then
    # shellcheck disable=SC2086
    gcloud secrets create "${id}" --replication-policy=automatic ${PROJECT_ARGS} \
      --labels=mfarm=escrow >/dev/null || die "could not create ${id} — does the account have roles/secretmanager.admin, and is the Secret Manager API enabled?"
  fi
  # shellcheck disable=SC2086
  gcloud secrets versions add "${id}" --data-file="$f" ${PROJECT_ARGS} >/dev/null \
    || die "could not add a version to ${id}"
  # Read back: what was stored is what is on disk.
  [ "$(hash_escrowed "${id}")" = "${want}" ] || die "${id} does not read back as ${name} after the write"
  log "${name}: escrowed (${id})"
done

[ "${checked}" -gt 0 ] || die "no secrets found in ${SECRETS_DIR}"
if [ "${CHECK}" = 1 ] && [ "${differs}" -gt 0 ]; then
  die "${differs} of ${checked} secret(s) are not escrowed as they are on disk"
fi
if [ "${CHECK}" = 1 ]; then log "ok — all ${checked} secret(s) match their escrow"; else log "ok — ${checked} secret(s) escrowed and read back"; fi
