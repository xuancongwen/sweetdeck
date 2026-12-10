#!/usr/bin/env bash
# Publishes a signed rule bundle to GitHub Pages, which serves it at
# https://xuancongwen.github.io/sweetdeck/rules/ (plugins.rules.url in tauri.conf.json).
#
#   scripts/publish-rules.sh [--no-pack] [--no-push]
#
# Runs scripts/rules-pack.sh (unless --no-pack: use the rules-dist/ that is there),
# copies rules-dist/ into site/rules/, and commits that together with
# src-tauri/rules.version, so the next release compiles in the same version it
# publishes. Pushing to master runs the Pages workflow, which deploys it within a
# couple of minutes; installed copies pick it up within a day.
#
# Only signed output is committed: the signing key stays outside the repository
# (RULES_SIGNING_KEY, see docs/RULES.md), so this has to run where the key is.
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
[[ "$(git rev-parse --abbrev-ref HEAD)" = master ]] || { echo "Publish from master: the Pages workflow deploys master." >&2; exit 1; }
if [[ -n "$(git status --porcelain -- src-tauri/injections src-tauri/adblock)" ]]; then
  echo "Uncommitted changes under src-tauri/injections or src-tauri/adblock; commit them first so the bundle matches a commit." >&2
  exit 1
fi
[[ -z "$(git diff --cached --name-only)" ]] || { echo "Something is already staged; commit or unstage it first." >&2; exit 1; }

[[ $pack = 0 ]] || scripts/rules-pack.sh
[[ -s rules-dist/manifest.json.sig ]] || { echo "No signed bundle in rules-dist/; run scripts/rules-pack.sh." >&2; exit 1; }
VERSION="$(python3 -I -c 'import json;print(json.load(open("rules-dist/manifest.json"))["version"])')"

mkdir -p site/rules
rsync -a --delete rules-dist/ site/rules/
git add -A site/rules src-tauri/rules.version
if git diff --cached --quiet; then
  echo "site/rules already holds bundle $VERSION; nothing to publish."
  exit 0
fi
git commit -q -m "Rules: publish $VERSION"
if [[ $push = 1 ]]; then
  git push --quiet origin master
  echo "Pushed rules $VERSION; the Pages workflow deploys them: gh run watch"
else
  echo "Committed rules $VERSION (not pushed; they go live when master is pushed)."
fi
