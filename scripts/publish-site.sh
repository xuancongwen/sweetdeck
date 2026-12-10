#!/usr/bin/env bash
# Publishes the website into the CASA Labs site, which serves it at https://casa.samwen.com/sweetdeck/.
# Copies site/ into public/sweetdeck/ of the casa-labs checkout (CASA_LABS_REPO, default ../casa-labs),
# commits and pushes it there. Vite copies public/ into that site's build verbatim, so nothing else
# changes over there. The files go live when the CASA Labs site is deployed: deploy/deploy.sh in that
# repository. public/sweetdeck/rules/ (scripts/publish-rules.sh) is left alone.
#
# The download cards in site/index.html link straight to the files of a GitHub release
# (https://github.com/xuancongwen/sweetdeck/releases/download/v<version>/<file>), which the
# Release workflow builds (docs/RELEASING.md). Every linked file must be on a *published*
# release, or the publish is refused: a page with dead download links is worse than no update.
# Drafts do not count, because nobody but the owner can download from a draft.
#
#   scripts/publish-site.sh [--no-push] [--allow-missing]
#
#   --allow-missing   publish even if some linked files are not downloadable yet (their links will 404)
set -euo pipefail
cd "$(dirname "$0")/.."
push=1 allow_missing=0
for arg in "$@"; do
  case "$arg" in
    --no-push) push=0 ;;
    --allow-missing) allow_missing=1 ;;
    *) echo "usage: $0 [--no-push] [--allow-missing]" >&2; exit 2 ;;
  esac
done
CASA="${CASA_LABS_REPO:-../casa-labs}"
[[ -d "$CASA/.git" ]] || { echo "No casa-labs checkout at $CASA; clone git@github.com:xuancongwen/casa-labs.git or set CASA_LABS_REPO." >&2; exit 1; }
[[ -z "$(git -C "$CASA" status --porcelain -- . ':!public/sweetdeck')" ]] || { echo "The casa-labs checkout has changes outside public/sweetdeck; commit or stash them first." >&2; exit 1; }
command -v gh >/dev/null || { echo "GitHub CLI (gh) not found; it checks the release files the page links to." >&2; exit 1; }
SOURCE="$(git rev-parse --short HEAD)"
DEST="$CASA/public/sweetdeck"

# ---- 1. every download link on the page must point at a file on a published release -------------
version="$(node -p "require('./src-tauri/tauri.conf.json').version")"
links=$(grep -o 'href="https://github.com/[^"]*/releases/download/[^"]*"' site/index.html | sed 's/^href="//; s/"$//' | sort -u)
[[ -n "$links" ]] || { echo "site/index.html has no release download links." >&2; exit 1; }
grep -q "/releases/download/v$version/" <<<"$links" || echo "note: the download links do not name v$version, the version in tauri.conf.json" >&2
missing=()
declare -A assets=()
while IFS= read -r url; do
  repo=$(sed -E 's#https://github.com/([^/]+/[^/]+)/releases/.*#\1#' <<<"$url")
  tag=$(sed -E 's#.*/releases/download/([^/]+)/.*#\1#' <<<"$url")
  name=${url##*/}
  key="$repo@$tag"
  if [[ -z "${assets[$key]+x}" ]]; then
    # Published releases only: a draft's files 404 for everyone else.
    assets[$key]=$(gh release view "$tag" --repo "$repo" --json isDraft,assets \
      --jq 'if .isDraft then "" else (.assets[].name) end' 2>/dev/null || true)
  fi
  grep -qxF "$name" <<<"${assets[$key]}" || missing+=("$url")
done <<<"$links"
if (( ${#missing[@]} )); then
  echo "site/index.html links to files that are not on a published GitHub release:" >&2
  printf '  %s\n' "${missing[@]}" >&2
  if (( allow_missing )); then
    echo "continuing (--allow-missing): those download links will 404" >&2
  else
    echo "Run the Release workflow and publish its draft (docs/RELEASING.md), or pass --allow-missing." >&2
    exit 1
  fi
fi

# ---- 2. copy the site ---------------------------------------------------------------------------
# downloads/ is excluded so binaries an older page served from there stay downloadable.
mkdir -p "$DEST"
rsync -a --delete --exclude '/rules/' --exclude '/downloads/' --exclude 'README.md' --exclude 'og.html' site/ "$DEST/"

# ---- 3. commit the pages in casa-labs ----------------------------------------------------------
git -C "$CASA" add -A public/sweetdeck
if git -C "$CASA" diff --cached --quiet; then
  echo "The site in $CASA already matches $SOURCE; nothing to publish."
  exit 0
fi
git -C "$CASA" commit -q -m "SweetDeck site from $SOURCE"
if [[ $push = 1 ]]; then
  git -C "$CASA" push --quiet
  echo "Committed and pushed the site from $SOURCE to $CASA ($(git -C "$CASA" rev-parse --abbrev-ref HEAD))."
else
  echo "Committed the site from $SOURCE in $CASA (not pushed)."
fi
echo "It goes live with the next CASA Labs deploy:  (cd $CASA && deploy/deploy.sh)"
