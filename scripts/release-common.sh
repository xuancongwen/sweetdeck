#!/usr/bin/env bash
# Shared pieces of scripts/release-linux.sh and scripts/release-windows.sh.
# Source it from the repo root after `set -euo pipefail`:
#
#   . scripts/release-common.sh
#   release_load_env          # .env.release → environment (gitignored, see docs/RELEASING.md)
#   release_check_version     # package.json, tauri.conf.json, Cargo.toml agree → $version
#   release_check_polar       # warn when the licensing values are missing
#   release_resolve_updater_key [--no-updater]
#                             # TAURI_SIGNING_PRIVATE_KEY set (key text or path) → $updater=1,
#                             # or --no-updater → $updater=0 and $tauri_config_args disables
#                             # bundle.createUpdaterArtifacts for this build only
#
# The Mac script predates this file and carries its own copies of the same
# checks; keep the behaviour in step when changing either.

say()  { printf '\033[1m▸ %s\033[0m\n' "$*"; }
warn() { printf '\033[33m! %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

release_load_env() {
  if [ -f .env.release ]; then
    say "loading .env.release"
    set -a; . ./.env.release; set +a
  fi
}

# Sets $version after checking the three places it is written agree.
release_check_version() {
  local ver_pkg ver_cfg ver_crate
  ver_pkg=$(node -p "require('./package.json').version")
  ver_cfg=$(node -p "require('./src-tauri/tauri.conf.json').version")
  ver_crate=$(sed -n 's/^version *= *"\(.*\)"/\1/p' src-tauri/Cargo.toml | head -1)
  if [ "$ver_pkg" != "$ver_cfg" ] || [ "$ver_pkg" != "$ver_crate" ]; then
    die "version mismatch: package.json=$ver_pkg tauri.conf.json=$ver_cfg Cargo.toml=$ver_crate"
  fi
  version="$ver_pkg"
}

# The Polar settings are compiled in (docs/LICENSING.md). A build without them
# runs, but cannot accept license keys and hides the Buy button.
release_check_polar() {
  [ -n "${SWEETDECK_POLAR_ORG_ID:-}" ] || warn "SWEETDECK_POLAR_ORG_ID is not set: this build cannot validate license keys"
  [ -n "${SWEETDECK_CHECKOUT_URL:-}" ] || warn "SWEETDECK_CHECKOUT_URL is not set: the Buy button will be hidden"
  if [ -n "${SWEETDECK_POLAR_API:-}" ] && [ "$SWEETDECK_POLAR_API" != "https://api.polar.sh" ]; then
    warn "SWEETDECK_POLAR_API=$SWEETDECK_POLAR_API (not production)"
  fi
}

# `tauri build` refuses to run with bundle.createUpdaterArtifacts on and no
# signing key. Either the key is present (and the installers get their .sig
# files for the in-app updater) or --no-updater turns the artifacts off for
# this build, which yields installers the updater will never offer.
release_resolve_updater_key() {
  updater=1
  tauri_config_args=()
  local arg
  for arg in "$@"; do
    [ "$arg" = --no-updater ] && updater=0
  done
  if [ "$updater" = 1 ]; then
    [ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" ] || die "TAURI_SIGNING_PRIVATE_KEY is not set: the build signs the updater artifacts with it (docs/RELEASING.md, In-app updates).
  Pass --no-updater to build installers without updater signatures."
    # The variable may hold the key itself or a path to it; the Tauri CLI takes
    # either, but a container or a sub-shell only sees the text, so resolve it.
    if [ -f "$TAURI_SIGNING_PRIVATE_KEY" ]; then
      TAURI_SIGNING_PRIVATE_KEY="$(cat "$TAURI_SIGNING_PRIVATE_KEY")"
      export TAURI_SIGNING_PRIVATE_KEY
    fi
  else
    warn "--no-updater: no .sig files; installed copies will not be offered this build as an update"
    tauri_config_args=(--config '{"bundle":{"createUpdaterArtifacts":false}}')
    unset TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD
  fi
}

# Prints the bundle files for a target triple under src-tauri/target.
release_list_bundles() {  # release_list_bundles <triple> <bundle-dir…>
  local triple="$1" dir f
  shift
  for dir in "$@"; do
    for f in src-tauri/target/"$triple"/release/bundle/"$dir"/*; do
      [ -f "$f" ] || continue
      case "$f" in *.sig) continue ;; esac
      printf '  %s (%s)\n' "$f" "$(du -h "$f" | cut -f1)"
      if [ -f "$f.sig" ]; then printf '  %s.sig\n' "$f"; fi
    done
  done
  return 0
}
