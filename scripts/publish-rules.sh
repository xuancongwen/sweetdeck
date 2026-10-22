#!/usr/bin/env bash
# Publishes a signed rule bundle into the CASA Labs site, which serves it at
# https://casa.samwen.com/sweetdeck/rules/ (plugins.rules.url in tauri.conf.json).
#
#   scripts/publish-rules.sh [--no-pack] [--no-push]
#
# Runs scripts/rules-pack.sh (unless --no-pack: use the rules-dist/ that is there),
# copies rules-dist/ into public/sweetdeck/rules/ of the casa-labs checkout
# (CASA_LABS_REPO, default ../casa-labs), commits and pushes it there. The bundle
# goes live when the CASA Labs site is deployed: deploy/deploy.sh in that
# repository. Installed copies pick it up within a day. Afterwards commit
# src-tauri/rules.version here, so the next release bundles the same version.
set -euo pipefail
cd "$(dirname "$0")/.."
pack=1 push=1
for arg in "$@"; do
  case "$arg" in
    --no-pack) pack=0 ;;
    --no-push) push=0 ;;
    *) echo "usage: $0 [--no-pack] [--no-push]" >&2; exit 2 ;;
  esac
done
CASA="${CASA_LABS_REPO:-../casa-labs}"
[[ -d "$CASA/.git" ]] || { echo "No casa-labs checkout at $CASA; clone git@github.com:xuancongwen/casa-labs.git or set CASA_LABS_REPO." >&2; exit 1; }
[[ -z "$(git -C "$CASA" status --porcelain -- . ':!public/sweetdeck')" ]] || { echo "The casa-labs checkout has changes outside public/sweetdeck; commit or stash them first." >&2; exit 1; }
if [[ -n "$(git status --porcelain -- src-tauri/injections src-tauri/adblock)" ]]; then
  echo "Warning: uncommitted changes under src-tauri/injections or src-tauri/adblock; the bundle will not match a commit." >&2
fi

[[ $pack = 0 ]] || scripts/rules-pack.sh
[[ -s rules-dist/manifest.json.sig ]] || { echo "No signed bundle in rules-dist/; run scripts/rules-pack.sh." >&2; exit 1; }
VERSION="$(python3 -I -c 'import json;print(json.load(open("rules-dist/manifest.json"))["version"])')"
SOURCE="$(git rev-parse --short HEAD)"

DEST="$CASA/public/sweetdeck/rules"
mkdir -p "$DEST"
rsync -a --delete rules-dist/ "$DEST/"
git -C "$CASA" add -A public/sweetdeck/rules
if git -C "$CASA" diff --cached --quiet; then
  echo "The rules in $CASA already match bundle $VERSION; nothing to publish."
  exit 0
fi
git -C "$CASA" commit -q -m "SweetDeck rules $VERSION from $SOURCE"
if [[ $push = 1 ]]; then
  git -C "$CASA" push --quiet
  echo "Committed and pushed rules $VERSION to $CASA ($(git -C "$CASA" rev-parse --abbrev-ref HEAD))."
  echo "They go live with the next CASA Labs deploy:  (cd $CASA && deploy/deploy.sh)"
else
  echo "Committed rules $VERSION in $CASA (not pushed)."
fi
echo "Then commit src-tauri/rules.version here:  git commit -m 'Rules: publish $VERSION' src-tauri/rules.version"
