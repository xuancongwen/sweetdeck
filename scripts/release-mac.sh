#!/usr/bin/env bash
# Builds the macOS release of SweetDeck: a universal (Apple Silicon + Intel)
# .app and .dmg, code-signed with a Developer ID, notarized and stapled.
#
#   scripts/release-mac.sh                     # universal, sign + notarize
#   scripts/release-mac.sh --arch aarch64      # Apple Silicon only (or x86_64)
#   scripts/release-mac.sh --skip-notarize     # sign only (Gatekeeper will refuse it elsewhere)
#
# Credentials come from the environment or from .env.release in the repo root
# (gitignored). See docs/RELEASING.md.
#
#   TAURI_SIGNING_PRIVATE_KEY           the updater's minisign private key (the key
#                                       itself or a path to it) and
#   TAURI_SIGNING_PRIVATE_KEY_PASSWORD  its password: `tauri build` signs the
#                                       updater artifact (SweetDeck.app.tar.gz) with it.
#   APPLE_SIGNING_IDENTITY  "Developer ID Application: Name (TEAMID)". Defaults
#                           to the only Developer ID Application identity in the
#                           keychain. On CI, APPLE_CERTIFICATE (base64 .p12) +
#                           APPLE_CERTIFICATE_PASSWORD let the Tauri CLI import it.
#   SIGNING_IDENTITY        accepted as an alias (same name as in other projects).
#   Notarization, one of:
#     NOTARY_PROFILE            name of a notarytool keychain profile, made once with
#                               xcrun notarytool store-credentials <name> --apple-id … --team-id … --password …
#                               (keeps the app-specific password in the keychain, not in a file)
#     APPLE_ID + APPLE_PASSWORD (app-specific password) + APPLE_TEAM_ID
#     APPLE_API_ISSUER + APPLE_API_KEY + APPLE_API_KEY_PATH (App Store Connect key)
#
# The Tauri CLI signs the .app and the .dmg and, given the APPLE_* variables,
# notarizes and staples the .app before the dmg is built. This script adds the
# toolchain selection for the universal build, the version check, notarization
# through a keychain profile (which the Tauri CLI cannot use), notarizing +
# stapling the .dmg, and the final Gatekeeper assessment.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

arch=universal
notarize=1
while [ $# -gt 0 ]; do
  case "$1" in
    --arch) arch="${2:?--arch needs universal|aarch64|x86_64}"; shift 2 ;;
    --arch=*) arch="${1#--arch=}"; shift ;;
    --skip-notarize) notarize=0; shift ;;
    -h|--help) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

say()  { printf '\033[1m▸ %s\033[0m\n' "$*"; }
warn() { printf '\033[33m! %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = Darwin ] || die "macOS only"
command -v npx >/dev/null || die "node / npm not found"
xcrun --find notarytool >/dev/null 2>&1 || die "Xcode command-line tools (notarytool) not found"

# ---------------------------------------------------------------- credentials
if [ -f .env.release ]; then
  say "loading .env.release"
  set -a; . ./.env.release; set +a
fi

case "$arch" in
  universal) triple=universal-apple-darwin; targets="aarch64-apple-darwin x86_64-apple-darwin" ;;
  aarch64|arm64) triple=aarch64-apple-darwin; targets="aarch64-apple-darwin" ;;
  x86_64|x64) triple=x86_64-apple-darwin; targets="x86_64-apple-darwin" ;;
  *) die "--arch must be universal, aarch64 or x86_64" ;;
esac

if [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
  die "TAURI_SIGNING_PRIVATE_KEY is not set: the build signs the in-app updater artifact with it (docs/RELEASING.md, In-app updates)"
fi

# ---------------------------------------------------------------- version check
ver_pkg=$(python3 -I -c 'import json;print(json.load(open("package.json"))["version"])')
ver_cfg=$(python3 -I -c 'import json;print(json.load(open("src-tauri/tauri.conf.json"))["version"])')
ver_crate=$(sed -n 's/^version *= *"\(.*\)"/\1/p' src-tauri/Cargo.toml | head -1)
if [ "$ver_pkg" != "$ver_cfg" ] || [ "$ver_pkg" != "$ver_crate" ]; then
  die "version mismatch: package.json=$ver_pkg tauri.conf.json=$ver_cfg Cargo.toml=$ver_crate"
fi
version="$ver_pkg"

# The Polar ids are compiled in (docs/LICENSING.md); without them the build
# cannot check license keys and hides the Buy button. Same check as
# release_check_polar in scripts/release-common.sh.
[ -n "${SWEETDECK_POLAR_ORG_ID:-}" ] || warn "SWEETDECK_POLAR_ORG_ID is not set: this build cannot validate license keys"
[ -n "${SWEETDECK_CHECKOUT_URL:-}" ] || warn "SWEETDECK_CHECKOUT_URL is not set: the Buy button will be hidden"

# ---------------------------------------------------------------- toolchain
# A universal build needs a toolchain with the std library for both targets.
# Homebrew's rust only ships its host; rustup toolchains can hold both.
has_targets() {  # has_targets <rustc> <target…>
  local sysroot t
  sysroot=$("$1" --print sysroot 2>/dev/null) || return 1
  for t in "${@:2}"; do [ -d "$sysroot/lib/rustlib/$t/lib" ] || return 1; done
}
pick_toolchain() {
  # shellcheck disable=SC2086
  if has_targets rustc $targets; then return 0; fi
  if command -v rustup >/dev/null; then
    local tc
    for tc in $(rustup toolchain list | awk '{print $1}'); do
      # shellcheck disable=SC2086
      if RUSTUP_TOOLCHAIN=$tc has_targets "$HOME/.cargo/bin/rustc" $targets; then
        export RUSTUP_TOOLCHAIN="$tc"
        export PATH="$HOME/.cargo/bin:$PATH"
        return 0
      fi
    done
  fi
  return 1
}
pick_toolchain || die "no Rust toolchain has the std for: $targets
  Install one with rustup, e.g. on Apple Silicon:
    rustup toolchain install stable-aarch64-apple-darwin
    rustup target add x86_64-apple-darwin --toolchain stable-aarch64-apple-darwin"
say "toolchain: $(rustc --version) (${RUSTUP_TOOLCHAIN:-cargo on PATH}) → $triple"

# ---------------------------------------------------------------- signing identity
if [ -z "${APPLE_SIGNING_IDENTITY:-}" ] && [ -n "${SIGNING_IDENTITY:-}" ]; then
  export APPLE_SIGNING_IDENTITY="$SIGNING_IDENTITY"
fi
if [ -z "${APPLE_SIGNING_IDENTITY:-}" ] && [ -z "${APPLE_CERTIFICATE:-}" ]; then
  ids=$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: .*\)"/\1/p')
  n=$(printf '%s\n' "$ids" | grep -c . || true)
  if [ "$n" -eq 1 ]; then
    export APPLE_SIGNING_IDENTITY="$ids"
  elif [ "$n" -gt 1 ]; then
    die "several Developer ID identities; set APPLE_SIGNING_IDENTITY to one of:
$ids"
  else
    warn "no Developer ID Application identity in the keychain: the build will be unsigned"
    warn "(an Apple Development identity signs, but macOS refuses it on other Macs)"
    notarize=0
  fi
fi
[ -z "${APPLE_SIGNING_IDENTITY:-}" ] || say "signing as: $APPLE_SIGNING_IDENTITY"

# ---------------------------------------------------------------- notarization creds
notary_args=()
notarize_app_here=0   # 1: this script notarizes the .app (the Tauri CLI did not)
if [ "$notarize" = 1 ]; then
  if [ -n "${NOTARY_PROFILE:-}" ]; then
    notary_args=(--keychain-profile "$NOTARY_PROFILE")
    notarize_app_here=1
  elif [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_PASSWORD:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ]; then
    notary_args=(--apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID")
  elif [ -n "${APPLE_API_ISSUER:-}" ] && [ -n "${APPLE_API_KEY:-}" ] && [ -n "${APPLE_API_KEY_PATH:-}" ]; then
    notary_args=(--key "$APPLE_API_KEY_PATH" --key-id "$APPLE_API_KEY" --issuer "$APPLE_API_ISSUER")
  else
    warn "no notarization credentials (NOTARY_PROFILE, APPLE_ID/APPLE_PASSWORD/APPLE_TEAM_ID or APPLE_API_*): signing only"
    warn "Gatekeeper on other Macs will refuse an un-notarized build; see docs/RELEASING.md"
    notarize=0
  fi
fi
if [ "$notarize" = 0 ] || [ "$notarize_app_here" = 1 ]; then
  # The Tauri CLI notarizes whenever these are set; keep it in step with
  # --skip-notarize, and let the keychain profile win when both are present.
  unset APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID APPLE_API_ISSUER APPLE_API_KEY APPLE_API_KEY_PATH
fi

# ---------------------------------------------------------------- build
say "building SweetDeck $version for $triple"
npx tauri build --target "$triple"

target_dir=$(cd src-tauri && cargo metadata --format-version 1 --no-deps | python3 -I -c 'import json,sys;print(json.load(sys.stdin)["target_directory"])')
bundle="$target_dir/$triple/release/bundle"
app="$bundle/macos/SweetDeck.app"
dmg=$(ls "$bundle"/dmg/SweetDeck_"$version"_*.dmg 2>/dev/null | head -1)
[ -d "$app" ] || die "no app bundle at $app"
[ -n "$dmg" ] || die "no dmg in $bundle/dmg"

# ---------------------------------------------------------------- dmg: sign, notarize, staple
if [ -n "${APPLE_SIGNING_IDENTITY:-}" ]; then
  if ! codesign --verify "$dmg" 2>/dev/null; then
    say "signing dmg"
    codesign --sign "$APPLE_SIGNING_IDENTITY" --timestamp "$dmg"
  fi
  if [ "$notarize" = 1 ]; then
    # Notarizing the dmg covers the .app inside it; Apple issues tickets for
    # every nested code object. Both get stapled so Gatekeeper needs no
    # network: the dmg for the download, the .app for a direct copy.
    say "notarizing dmg (this waits for Apple, usually 1–5 minutes)"
    xcrun notarytool submit "$dmg" --wait "${notary_args[@]}" | tee "$bundle/notarization.log"
    grep -q 'status: Accepted' "$bundle/notarization.log" || die "notarization failed; run: xcrun notarytool log <id> ${notary_args[*]}"
    xcrun stapler staple "$dmg"
    [ "$notarize_app_here" = 0 ] || xcrun stapler staple "$app"
  fi
fi

# ---------------------------------------------------------------- updater artifact
# `tauri build` wrote macos/SweetDeck.app.tar.gz (+ .sig), the archive the
# in-app updater downloads, from the .app as it was then. When this script
# notarized and stapled the app afterwards, re-pack and re-sign it so updates
# install exactly what the dmg carries.
updater_tar="$bundle/macos/SweetDeck.app.tar.gz"
[ -f "$updater_tar" ] || die "no updater artifact at $updater_tar (bundle.createUpdaterArtifacts off?)"
if [ "$notarize" = 1 ] && [ "$notarize_app_here" = 1 ]; then
  say "re-packing the updater archive from the stapled app"
  rm -f "$updater_tar" "$updater_tar.sig"
  COPYFILE_DISABLE=1 tar -czf "$updater_tar" -C "$bundle/macos" SweetDeck.app
  if [ -f "$TAURI_SIGNING_PRIVATE_KEY" ]; then
    # `signer sign` takes the key string from TAURI_SIGNING_PRIVATE_KEY; a path goes through _PATH.
    env -u TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PATH="$TAURI_SIGNING_PRIVATE_KEY" \
      npx tauri signer sign --app-version "$version" "$updater_tar" >/dev/null
  else
    npx tauri signer sign --app-version "$version" "$updater_tar" >/dev/null
  fi
  [ -s "$updater_tar.sig" ] || die "signing $updater_tar produced no .sig"
fi

# ---------------------------------------------------------------- verify
say "verifying"
echo "  archs: $(lipo -archs "$app/Contents/MacOS/sweetdeck")"
codesign --verify --deep --strict --verbose=1 "$app" 2>&1 | sed 's/^/  /'
if [ "$notarize" = 1 ]; then
  xcrun stapler validate "$app" >/dev/null && echo "  app: notarization ticket stapled"
  xcrun stapler validate "$dmg" >/dev/null && echo "  dmg: notarization ticket stapled"
  spctl --assess --type execute -vv "$app" 2>&1 | sed 's/^/  /'
  spctl --assess --type open --context context:primary-signature -vv "$dmg" 2>&1 | sed 's/^/  /'
else
  warn "not notarized: other Macs will show “Apple could not verify SweetDeck”"
fi

say "done"
echo "  $app"
echo "  $dmg"
echo "  $updater_tar (+ .sig): attach both to the GitHub release for in-app updates"
