#!/usr/bin/env bash
# Runs inside the container from scripts/docker/Dockerfile.linux, started by
# scripts/release-linux.sh with the repository mounted at /work. Builds the
# AppImage, deb and rpm. Any arguments are passed on to `tauri build`.
#
# Environment (all passed through by release-linux.sh):
#   TAURI_SIGNING_PRIVATE_KEY(_PASSWORD)   updater key → .sig next to each bundle
#   SWEETDECK_POLAR_ORG_ID, SWEETDECK_CHECKOUT_URL, SWEETDECK_POLAR_API   licensing
#   HOST_UID, HOST_GID   owner for the files this build writes into the mount
#                        (Linux hosts; Docker Desktop maps ownership by itself)
set -euo pipefail
cd /work

# /work/node_modules is a named volume (release-linux.sh), so this Linux
# install never replaces the host's own node_modules: @tauri-apps/cli ships a
# per-platform binary and the two would fight over the same directory.
if [ ! -x node_modules/.bin/tauri ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
  echo "▸ npm ci"
  npm ci --no-audit --no-fund
fi

echo "▸ tauri build (linux: appimage, deb, rpm)"
npx tauri build --bundles appimage,deb,rpm "$@"

# Hand the results back to the user who started the build, so they are not
# root-owned on a Linux host. dist/ and the schema files are rewritten by
# every build, on any platform, so they are covered too.
if [ -n "${HOST_UID:-}" ] && [ "${HOST_UID}" != 0 ]; then
  chown -R "${HOST_UID}:${HOST_GID:-$HOST_UID}" \
    src-tauri/target/linux dist src-tauri/gen 2>/dev/null || true
fi
