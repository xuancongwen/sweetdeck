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

# linuxdeploy's AppImage plugin is itself an AppImage with a static-pie
# runtime, which Rosetta (Docker Desktop on Apple Silicon) cannot execute:
# "Exec format error", surfacing from linuxdeploy as "subprocess
# linuxdeploy-plugin-appimage.AppImage --plugin-api-version failed with exit
# code 2". The payload inside runs fine, so unpack it once (unsquashfs, at the
# offset after the ELF section headers) and leave a wrapper script under the
# name the Tauri bundler expects; it only downloads when the file is missing.
cache=/root/.cache/tauri
plugin=$cache/linuxdeploy-plugin-appimage.AppImage
unpacked=$cache/linuxdeploy-plugin-appimage.unpacked
mkdir -p "$cache"
if [ ! -f "$plugin" ]; then
  echo "▸ fetching linuxdeploy-plugin-appimage"
  curl -fsSL -o "$plugin" https://github.com/linuxdeploy/linuxdeploy-plugin-appimage/releases/download/continuous/linuxdeploy-plugin-appimage-x86_64.AppImage
  chmod +x "$plugin"
fi
if ! APPIMAGE_EXTRACT_AND_RUN=1 "$plugin" --plugin-api-version >/dev/null 2>&1; then
  if [ -x "$unpacked/AppRun" ] && [ "$unpacked/AppRun" -nt "$plugin" ]; then
    :
  else
    echo "▸ unpacking linuxdeploy-plugin-appimage (its AppImage runtime does not run here)"
    offset=$(readelf -h "$plugin" | awk '/Start of section headers/{s=$5} /Size of section headers/{z=$5} /Number of section headers/{n=$5} END{print s+z*n}')
    rm -rf "$unpacked"
    unsquashfs -q -d "$unpacked" -o "$offset" "$plugin" >/dev/null
    [ -x "$unpacked/AppRun" ] || { echo "could not unpack $plugin" >&2; exit 1; }
    printf '#!/bin/sh\nexec "%s/AppRun" "$@"\n' "$unpacked" > "$plugin"
    chmod +x "$plugin"
    touch "$unpacked/AppRun"
  fi
  "$plugin" --plugin-api-version >/dev/null || { echo "linuxdeploy-plugin-appimage still does not run" >&2; exit 1; }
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
