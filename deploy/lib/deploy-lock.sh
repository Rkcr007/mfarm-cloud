# shellcheck shell=bash
# ONE DEPLOY AT A TIME ON A MACHINE (D126).
#
# On 2026-12-24 a person ran mfarm-deploy.sh for a commit the auto-deployer was deploying at the same
# moment. Both ran migrations; the second failed on a column the first had just added and stopped,
# and nothing had told either that the other existed. The migrator now locks too (migrate.mjs); this
# lock keeps the rest — the pull, the restart and the proof — from interleaving.
#
#   take_deploy_lock <lock-file> <seconds-to-wait>
#
# Held on file descriptor 9 until the shell exits, however it exits. Returns 1 if another deploy held
# it for the whole wait. A machine with no `flock` (a Mac) deploys without it, and says so.
take_deploy_lock() {
  if ! command -v flock >/dev/null 2>&1; then
    printf '  %s\n' 'no flock on this machine: deploying without the one-deploy-at-a-time lock'
    return 0
  fi
  exec 9>"$1"
  flock -n 9 && return 0
  printf '  %s\n' "another deploy is running on this machine; waiting up to ${2}s for it to finish"
  # A retry each second rather than `flock -w`, which BusyBox's flock does not have.
  _waited=0
  while [ "$_waited" -lt "$2" ]; do
    sleep 1
    _waited=$((_waited + 1))
    flock -n 9 && return 0
  done
  return 1
}
