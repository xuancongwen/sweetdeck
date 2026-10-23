#!/usr/bin/env bash
# Publishes the website into the CASA Labs site, which serves it at https://casa.samwen.com/sweetdeck/.
# Copies site/ into public/sweetdeck/ of the casa-labs checkout (CASA_LABS_REPO, default ../casa-labs),
# commits and pushes it there. Vite copies public/ into that site's build verbatim, so nothing else
# changes over there. The files go live when the CASA Labs site is deployed: deploy/deploy.sh in that
# repository. public/sweetdeck/rules/ (scripts/publish-rules.sh) is left alone.
#
# Binaries travel with the site. Every file the download cards in site/index.html link to
# (href="downloads/<file>") must exist, or the publish is refused: a page with dead download
# links is worse than no update. The files come from site/downloads/ (gitignored), which this
# script first fills from the local build output:
#
#   src-tauri/target/universal-apple-darwin/release/bundle/dmg/SweetDeck_<version>_universal.dmg
#     (scripts/release-mac.sh)
#   src-tauri/target/linux/release/bundle/{appimage,deb,rpm}/*          (scripts/release-linux.sh)
#   src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/*       (scripts/release-windows.sh)
#   src-tauri/target/release/bundle/{appimage,deb,rpm,nsis,msi}/*       (npm run app:build on that OS)
#
# Builds made on other machines are dropped into site/downloads/ by hand. In the
# casa-labs checkout the binaries live untracked in public/sweetdeck/downloads/ (gitignored
# there): the deploy builds from public/ and uploads them, but git never carries them.
#
#   scripts/publish-site.sh [--no-push] [--allow-missing]
#
#   --allow-missing   publish even if some linked binaries are absent (their links will 404)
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
SOURCE="$(git rev-parse --short HEAD)"
DEST="$CASA/public/sweetdeck"
mkdir -p "$DEST/downloads" site/downloads

# ---- 1. stage binaries from the local build output into site/downloads/ -----------------------
version="$(node -p "require('./src-tauri/tauri.conf.json').version")"
stage() { # stage <path>: copy a build artifact if it exists and is newer than the staged copy
  local f="$1"
  [[ -f "$f" ]] || return 0
  if [[ ! -f "site/downloads/$(basename "$f")" || "$f" -nt "site/downloads/$(basename "$f")" ]]; then
    cp "$f" site/downloads/ && echo "staged $(basename "$f")"
  fi
}
stage "src-tauri/target/universal-apple-darwin/release/bundle/dmg/SweetDeck_${version}_universal.dmg"
# target/release/bundle: a native `npm run app:build`. target/<dir>/release/bundle: the
# release scripts (linux/ from release-linux.sh, x86_64-pc-windows-msvc/ from release-windows.sh).
for f in src-tauri/target/{,*/}release/bundle/appimage/*_"$version"_*.AppImage \
         src-tauri/target/{,*/}release/bundle/deb/*_"$version"_*.deb \
         src-tauri/target/{,*/}release/bundle/rpm/*-"$version"-*.rpm \
         src-tauri/target/{,*/}release/bundle/nsis/*_"$version"_*-setup.exe \
         src-tauri/target/{,*/}release/bundle/msi/*_"$version"_*.msi; do
  stage "$f"
done

# ---- 2. every download link on the page must resolve --------------------------------------------
missing=()
while IFS= read -r name; do
  [[ -f "site/downloads/$name" ]] || missing+=("$name")
done < <(grep -o 'href="downloads/[^"]*"' site/index.html | sed 's/^href="downloads\///; s/"$//' | sort -u)
if (( ${#missing[@]} )); then
  echo "site/index.html links to binaries that are not in site/downloads/:" >&2
  printf '  %s\n' "${missing[@]}" >&2
  if (( allow_missing )); then
    echo "continuing (--allow-missing): those download links will 404" >&2
  else
    echo "Build or copy them there (see the header of this script), or pass --allow-missing." >&2
    exit 1
  fi
fi

# ---- 3. copy the site, then the binaries (additively: older versions stay downloadable) ---------
rsync -a --delete --exclude '/rules/' --exclude '/downloads/' --exclude 'README.md' --exclude 'og.html' site/ "$DEST/"
rsync -a --exclude 'README.md' --exclude '.gitignore' site/downloads/ "$DEST/downloads/"

# ---- 4. commit the pages in casa-labs (binaries are gitignored there) ---------------------------
grep -qx 'public/sweetdeck/downloads/' "$CASA/.gitignore" 2>/dev/null || {
  printf '\n# SweetDeck release binaries: deployed from here, never committed (scripts/publish-site.sh in sweetdeck)\npublic/sweetdeck/downloads/\n' >> "$CASA/.gitignore"
  git -C "$CASA" add .gitignore
}
git -C "$CASA" add -A public/sweetdeck
if git -C "$CASA" diff --cached --quiet; then
  echo "The site in $CASA already matches $SOURCE; nothing to publish."
  echo "Binaries in $DEST/downloads: $(ls "$DEST/downloads" | tr '\n' ' ')"
  exit 0
fi
git -C "$CASA" commit -q -m "SweetDeck site from $SOURCE"
if [[ $push = 1 ]]; then
  git -C "$CASA" push --quiet
  echo "Committed and pushed the site from $SOURCE to $CASA ($(git -C "$CASA" rev-parse --abbrev-ref HEAD))."
else
  echo "Committed the site from $SOURCE in $CASA (not pushed)."
fi
echo "Binaries in $DEST/downloads: $(ls "$DEST/downloads" | tr '\n' ' ')"
echo "It goes live with the next CASA Labs deploy:  (cd $CASA && deploy/deploy.sh)"
