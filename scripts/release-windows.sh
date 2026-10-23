#!/usr/bin/env bash
# Cross-builds the Windows installer of SweetDeck (NSIS, x86_64) from macOS or
# Linux. No MSI: WiX only runs on Windows, and one installer is enough.
#
#   scripts/release-windows.sh                 # SweetDeck_<version>_x64-setup.exe (+ .sig)
#   scripts/release-windows.sh --no-updater    # without the updater signature (no key at hand)
#
# Credentials come from the environment or from .env.release in the repo root
# (gitignored), as for scripts/release-mac.sh; see docs/RELEASING.md:
#
#   TAURI_SIGNING_PRIVATE_KEY (+ _PASSWORD)   the in-app updater's minisign key
#   SWEETDECK_POLAR_ORG_ID, SWEETDECK_CHECKOUT_URL   licensing, compiled in
#
# Tools (one-time setup):
#   cargo-xwin   `cargo install cargo-xwin`. Compiles for the MSVC target with
#                clang/lld and downloads the Windows SDK + CRT once (~1.5 GB,
#                under ~/.cache/cargo-xwin).
#   LLVM         clang-cl, lld-link, llvm-lib, llvm-rc. macOS: `brew install llvm lld`
#                (both keg-only; this script adds them to PATH; Homebrew ships lld
#                as its own formula). Linux: clang + lld + llvm.
#   makensis     NSIS 3. macOS: `brew install nsis`. Debian/Ubuntu: `apt install nsis`.
#                Arch: AUR `nsis`, or unpack Debian's package under ~/.local and
#                wrap makensis with NSISDIR set.
#   rustup       the newest installed stable toolchain is used (pinned with
#                RUSTUP_TOOLCHAIN for this build only; the default stays as it is)
#                and the x86_64-pc-windows-msvc target is added to it on first run.
#
# Output: src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/, where
# scripts/publish-site.sh finds it. The installer is not Authenticode-signed
# (README, distribution notes): SmartScreen warns on first launch.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
. scripts/release-common.sh

triple=x86_64-pc-windows-msvc
updater_args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --no-updater) updater_args+=(--no-updater); shift ;;
    -h|--help) sed -n '2,27p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
done

# ---------------------------------------------------------------- tools
export PATH="$HOME/.cargo/bin:$HOME/.local/bin:$PATH"
# Homebrew's llvm and lld are keg-only; Linux distributions put the tools on PATH.
for prefix in /opt/homebrew/opt/llvm /usr/local/opt/llvm /opt/homebrew/opt/lld /usr/local/opt/lld; do
  [ -d "$prefix/bin" ] || continue
  case ":$PATH:" in *":$prefix/bin:"*) ;; *) export PATH="$prefix/bin:$PATH" ;; esac
done
command -v npx >/dev/null        || die "node / npm not found"
command -v cargo-xwin >/dev/null || die "cargo-xwin not found: cargo install cargo-xwin"
command -v makensis >/dev/null   || die "makensis not found: brew install nsis (macOS) / apt install nsis (Debian, Ubuntu); see the header of this script"
for tool in clang-cl lld-link llvm-lib llvm-rc; do
  command -v "$tool" >/dev/null || die "$tool not found: brew install llvm lld (macOS) / install clang, lld and llvm (Linux)"
done
if command -v rustup >/dev/null; then
  # The default toolchain may be an old one (a stale Intel install on an
  # Apple Silicon Mac, say); the crates need a current Cargo. Pin the newest
  # stable toolchain for this build only, like scripts/release-mac.sh does.
  newest=$(for tc in $(rustup toolchain list | awk '{print $1}' | grep '^stable-'); do
    printf '%s %s\n' "$(rustup run "$tc" rustc --version 2>/dev/null | awk '{print $2}')" "$tc"
  done | sort -V | tail -1 | awk '{print $2}')
  [ -n "$newest" ] || die "no stable rustup toolchain installed: rustup toolchain install stable"
  export RUSTUP_TOOLCHAIN="$newest"
  rustup target list --installed | grep -qx "$triple" || { say "adding the $triple target to $newest"; rustup target add "$triple"; }
else
  rustc --print sysroot >/dev/null 2>&1 && [ -d "$(rustc --print sysroot)/lib/rustlib/$triple" ] \
    || die "the Rust toolchain has no $triple target and rustup is not installed"
fi

release_load_env
release_check_version
release_check_polar
release_resolve_updater_key "${updater_args[@]}"

# ---------------------------------------------------------------- build
say "building SweetDeck $version for $triple ($(makensis -VERSION 2>/dev/null | head -1), $(rustc --version))"
npx tauri build --runner cargo-xwin --target "$triple" --bundles nsis "${tauri_config_args[@]}"

# ---------------------------------------------------------------- verify
bundle="src-tauri/target/$triple/release/bundle"
setup="$bundle/nsis/SweetDeck_${version}_x64-setup.exe"
[ -f "$setup" ] || die "no installer at $setup"
if [ "$updater" = 1 ]; then
  [ -s "$setup.sig" ] || die "no updater signature at $setup.sig"
fi
if command -v file >/dev/null; then
  file -b "$setup" | grep -q 'Nullsoft Installer' || warn "$setup does not look like an NSIS installer: $(file -b "$setup")"
fi

say "done"
release_list_bundles "$triple" nsis
[ "$updater" = 0 ] || echo "  attach the installer and its .sig to the GitHub release for in-app updates"
