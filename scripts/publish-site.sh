#!/usr/bin/env bash
# Publishes the website into the CASA Labs site, which serves it at https://casa.samwen.com/sweetdeck/.
# Copies site/ into public/sweetdeck/ of the casa-labs checkout (CASA_LABS_REPO, default ../casa-labs),
# commits and pushes it there. Vite copies public/ into that site's build verbatim, so nothing else
# changes over there. The files go live when the CASA Labs site is deployed: deploy/deploy.sh in that
# repository. public/sweetdeck/rules/ (scripts/publish-rules.sh) and public/sweetdeck/downloads/ are
# left alone.
#
#   scripts/publish-site.sh [--no-push]
set -euo pipefail
cd "$(dirname "$0")/.."
push=1
[[ "${1:-}" != "--no-push" ]] || push=0
CASA="${CASA_LABS_REPO:-../casa-labs}"
[[ -d "$CASA/.git" ]] || { echo "No casa-labs checkout at $CASA; clone git@github.com:xuancongwen/casa-labs.git or set CASA_LABS_REPO." >&2; exit 1; }
[[ -z "$(git -C "$CASA" status --porcelain -- . ':!public/sweetdeck')" ]] || { echo "The casa-labs checkout has changes outside public/sweetdeck; commit or stash them first." >&2; exit 1; }
SOURCE="$(git rev-parse --short HEAD)"
DEST="$CASA/public/sweetdeck"
mkdir -p "$DEST"
rsync -a --delete --exclude '/rules/' --exclude '/downloads/' --exclude 'README.md' --exclude 'og.html' site/ "$DEST/"
git -C "$CASA" add -A public/sweetdeck
if git -C "$CASA" diff --cached --quiet; then
  echo "The site in $CASA already matches $SOURCE; nothing to publish."
  exit 0
fi
git -C "$CASA" commit -q -m "SweetDeck site from $SOURCE"
if [[ $push = 1 ]]; then
  git -C "$CASA" push --quiet
  echo "Committed and pushed the site from $SOURCE to $CASA ($(git -C "$CASA" rev-parse --abbrev-ref HEAD))."
  echo "It goes live with the next CASA Labs deploy:  (cd $CASA && deploy/deploy.sh)"
else
  echo "Committed the site from $SOURCE in $CASA (not pushed)."
fi
