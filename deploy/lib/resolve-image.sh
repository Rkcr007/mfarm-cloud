# shellcheck shell=bash
#
# Which API image a control plane runs, for a checkout that has never run one.
#
#   . deploy/lib/resolve-image.sh
#   mfarm_resolve_image <repo root> <env file>     # sets MFARM_RESOLVED_IMAGE
#
# WHY THIS IS A FILE OF ITS OWN (D86). `farm-up.sh` used to run `docker compose build` and then read
# the uid out of `mfarm-api:latest`. The compose file lost its `build:` section in 8a8245c, when
# images moved to ghcr, so that build has built nothing since. It prints nothing and exits 0, and
# `mfarm-api:latest` exists on no machine that did not have it from before. The first farm kept
# working on images left over from the old way; the first fresh control plane (mfarm-cloud,
# 2026-12-04) stopped at "could not read the API image's uid". The compose file's own comment
# still said farm-up.sh "builds its own image".
#
# It does what `mfarm-deploy.sh` does for a named commit, for the commit that is checked out: the
# image CI built for it if the registry gives it to us, otherwise a local build tagged with the SAME
# name, said out loud, because an image built here is not the artifact CI tested. Then it writes
# MFARM_IMAGE into the env file, which is what compose reads, so the stack that comes up next runs
# exactly this image and never the compose file's `:latest` fallback.

mfarm_resolve_image() {
  local root="$1" env_file="$2" sha repo image
  sha="$(git -C "$root" rev-parse HEAD)"
  repo="${MFARM_IMAGE_REPO:-ghcr.io/rkcr007/mfarm-api}"
  image="$repo:$sha"

  if docker image inspect "$image" >/dev/null 2>&1; then
    printf '    %s is already here\n' "$image"
  elif docker pull "$image" >/dev/null 2>&1; then
    printf '    pulled %s from the registry\n' "$image"
  else
    printf '    the registry did not give us %s — building it here (NOT the image CI tested)\n' "$image"
    printf '    for a pull instead: docker login ghcr.io -u rkcr007   (a read:packages token)\n'
    docker build -f "$root/apps/api/Dockerfile" -t "$image" \
      --build-arg "GIT_SHA=$sha" \
      --build-arg "BUILT_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      "$root" || return 1
  fi

  if grep -q '^MFARM_IMAGE=' "$env_file" 2>/dev/null; then
    sed -i.bak "s|^MFARM_IMAGE=.*|MFARM_IMAGE=$image|" "$env_file" && rm -f "$env_file.bak"
  else
    printf '\n# Written by deploy/lib/resolve-image.sh. Makes a bare `docker compose up` serve this\n# image instead of falling back to :latest.\nMFARM_IMAGE=%s\n' "$image" >> "$env_file"
  fi
  MFARM_RESOLVED_IMAGE="$image"
}
