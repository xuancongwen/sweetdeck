#!/usr/bin/env bash
# Builds the Linux packages of SweetDeck (AppImage, deb, rpm) inside a Docker
# container, so they can be made from the Mac or any other machine with Docker.
#
#   scripts/release-linux.sh                 # build the image if needed, then the packages
#   scripts/release-linux.sh --no-updater    # without updater signatures (no key at hand)
#   scripts/release-linux.sh --rebuild-image # refresh the toolchain image (newer Rust, Node, libs)
#
# Credentials come from the environment or from .env.release in the repo root
# (gitignored), as for scripts/release-mac.sh; see docs/RELEASING.md:
#
#   TAURI_SIGNING_PRIVATE_KEY (+ _PASSWORD)   the in-app updater's minisign key: the
#                                             AppImage, deb and rpm each get a .sig
#   SWEETDECK_POLAR_ORG_ID, SWEETDECK_CHECKOUT_URL   licensing, compiled in
#
# The image (scripts/docker/Dockerfile.linux) is Ubuntu 22.04 with WebKitGTK,
# Node 22 and stable Rust, like the GitHub release workflow; the build itself
# is scripts/docker/linux-build.sh. The repository is bind-mounted, so the
# packages land in the usual place for scripts/publish-site.sh to pick up:
#
#   src-tauri/target/linux/release/bundle/{appimage,deb,rpm}/
#
# Cargo's registry, the npm cache, the bundler's linuxdeploy download and the
# container's node_modules live in named Docker volumes (sweetdeck-linux-*),
# so the second build is incremental. `docker volume rm` them to start over.
# On an Apple Silicon Mac the x86_64 container runs under emulation and a
# cold build takes a good while; Docker Desktop's Rosetta setting helps.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
. scripts/release-common.sh

image=sweetdeck-linux-builder
rebuild_image=0
updater_args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --no-updater) updater_args+=(--no-updater); shift ;;
    --rebuild-image) rebuild_image=1; shift ;;
    -h|--help) sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
done

command -v docker >/dev/null || die "docker not found (Docker Desktop on macOS, the docker package on Linux)"
docker info >/dev/null 2>&1 || die "docker is not running, or this user may not use it"
command -v node >/dev/null || die "node not found (needed to read the version from the config files)"

release_load_env
release_check_version
release_check_polar
release_resolve_updater_key "${updater_args[@]}"

# ---------------------------------------------------------------- image
build_args=()
[ "$rebuild_image" = 0 ] || build_args+=(--no-cache --pull)
if [ "$rebuild_image" = 1 ] || ! docker image inspect "$image" >/dev/null 2>&1; then
  say "building the $image image (once; --rebuild-image refreshes it)"
  docker build --platform linux/amd64 "${build_args[@]}" -t "$image" -f scripts/docker/Dockerfile.linux scripts/docker
fi

# ---------------------------------------------------------------- build
# Secrets travel as `-e NAME` (value taken from this environment, never on the
# command line, multi-line safe); unset ones are simply absent in the container.
env_args=()
for var in TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD \
           SWEETDECK_POLAR_ORG_ID SWEETDECK_CHECKOUT_URL SWEETDECK_POLAR_API; do
  [ -z "${!var:-}" ] || { export "${var?}"; env_args+=(-e "$var"); }
done

tty_args=()
[ -t 1 ] && tty_args=(-t)

say "building SweetDeck $version for Linux x86_64 in Docker"
docker run --rm --platform linux/amd64 "${tty_args[@]}" \
  -v "$root":/work \
  -v sweetdeck-linux-node-modules:/work/node_modules \
  -v sweetdeck-linux-cargo-registry:/usr/local/cargo/registry \
  -v sweetdeck-linux-cache:/root/.cache \
  -v sweetdeck-linux-npm:/root/.npm \
  -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  "${env_args[@]}" \
  "$image" bash scripts/docker/linux-build.sh "${tauri_config_args[@]}"

# ---------------------------------------------------------------- verify
bundle="src-tauri/target/linux/release/bundle"
appimage=$(ls "$bundle"/appimage/*_"$version"_*.AppImage 2>/dev/null | head -1)
deb=$(ls "$bundle"/deb/*_"$version"_*.deb 2>/dev/null | head -1)
rpm=$(ls "$bundle"/rpm/*-"$version"-*.rpm 2>/dev/null | head -1)
[ -n "$appimage" ] || die "no AppImage in $bundle/appimage"
[ -n "$deb" ] || die "no deb in $bundle/deb"
[ -n "$rpm" ] || die "no rpm in $bundle/rpm"
if [ "$updater" = 1 ]; then
  for f in "$appimage" "$deb" "$rpm"; do
    [ -s "$f.sig" ] || die "no updater signature next to $f"
  done
fi

say "done"
release_list_bundles linux appimage deb rpm
[ "$updater" = 0 ] || echo "  attach the three packages and their .sig files to the GitHub release for in-app updates"
