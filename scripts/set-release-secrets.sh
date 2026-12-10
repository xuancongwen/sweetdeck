#!/usr/bin/env bash
# Stores the secrets the Release workflow (.github/workflows/release.yml) needs
# as GitHub Actions secrets of this repository. Run it once on the Mac that
# holds the keys, and again whenever one of them changes. The values go from
# this machine to GitHub through the GitHub CLI only; nothing is written to
# disk or echoed.
#
#   scripts/set-release-secrets.sh path/to/DeveloperID.p12
#
# The .p12 is the Developer ID Application certificate *with its private key*:
# Keychain Access → My Certificates → right-click "Developer ID Application: …"
# → Export… → .p12, with a password. Delete the file afterwards.
#
# Read from .env.release (docs/RELEASING.md) when present:
#   SIGNING_IDENTITY / APPLE_SIGNING_IDENTITY   → APPLE_SIGNING_IDENTITY, APPLE_TEAM_ID
#   TAURI_SIGNING_PRIVATE_KEY (path or text)    → TAURI_SIGNING_PRIVATE_KEY
#   TAURI_SIGNING_PRIVATE_KEY_PASSWORD          → the same name
# Asked for: the .p12 password, the Apple ID and an app-specific password for
# notarization (account.apple.com → Sign-In and Security → App-Specific
# Passwords; a notarytool keychain profile cannot be read back, so CI needs
# the password itself).
set -euo pipefail
cd "$(dirname "$0")/.."

die() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
say() { printf '\033[1m▸ %s\033[0m\n' "$*"; }

p12="${1:-}"
[ -n "$p12" ] && [ -f "$p12" ] || die "usage: $0 path/to/DeveloperID.p12 (see the header of this script)"
command -v gh >/dev/null || die "GitHub CLI (gh) not found"
gh auth status >/dev/null 2>&1 || die "gh is not logged in: gh auth login"
repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner)

if [ -f .env.release ]; then
  say "loading .env.release"
  set -a; . ./.env.release; set +a
fi

identity="${APPLE_SIGNING_IDENTITY:-${SIGNING_IDENTITY:-}}"
[ -n "$identity" ] || read -r -p "Signing identity (Developer ID Application: Name (TEAMID)): " identity
team=$(sed -n 's/.*(\([A-Z0-9]\{10\}\))$/\1/p' <<<"$identity")
[ -n "$team" ] || read -r -p "Apple Team ID: " team

key="${TAURI_SIGNING_PRIVATE_KEY:-}"
[ -n "$key" ] || read -r -p "Path to the updater key (~/.tauri/sweetdeck-updater.key): " key
key="${key/#\~/$HOME}"
[ -f "$key" ] && key=$(cat "$key")
[ -n "$key" ] || die "no updater key"
key_pw="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD-}"
if [ -z "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD+x}" ]; then
  read -r -s -p "Updater key password: " key_pw; echo
fi

read -r -s -p "Password of $p12: " p12_pw; echo
openssl pkcs12 -in "$p12" -passin "pass:$p12_pw" -noout -legacy 2>/dev/null \
  || openssl pkcs12 -in "$p12" -passin "pass:$p12_pw" -noout 2>/dev/null \
  || die "cannot open $p12 with that password"

apple_id="${APPLE_ID:-}"
[ -n "$apple_id" ] || read -r -p "Apple ID (email) for notarization: " apple_id
apple_pw="${APPLE_PASSWORD:-}"
if [ -z "$apple_pw" ]; then read -r -s -p "App-specific password for $apple_id: " apple_pw; echo; fi

put() { # put NAME VALUE: the value goes in on stdin, never on a command line
  if [ -z "$2" ]; then   # GitHub stores no empty secrets; an unset one reads as ""
    gh secret delete "$1" --repo "$repo" >/dev/null 2>&1 || true
    say "$1 is empty: left unset"; return
  fi
  printf '%s' "$2" | gh secret set "$1" --repo "$repo" >/dev/null
  say "set $1"
}
put APPLE_CERTIFICATE "$(base64 < "$p12" | tr -d '\n')"
put APPLE_CERTIFICATE_PASSWORD "$p12_pw"
put APPLE_SIGNING_IDENTITY "$identity"
put APPLE_TEAM_ID "$team"
put APPLE_ID "$apple_id"
put APPLE_PASSWORD "$apple_pw"
put TAURI_SIGNING_PRIVATE_KEY "$key"
put TAURI_SIGNING_PRIVATE_KEY_PASSWORD "$key_pw"
say "done: $repo has every secret the Release workflow reads (gh secret list)"
