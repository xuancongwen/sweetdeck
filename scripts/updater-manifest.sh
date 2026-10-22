#!/usr/bin/env bash
# Writes the in-app updater's manifest (latest.json) from the assets of a
# GitHub release and attaches it to that release. The app fetches
#   https://github.com/<owner>/<repo>/releases/latest/download/latest.json
# (src-tauri/tauri.conf.json → plugins.updater.endpoints), so the manifest
# must sit on the newest published, non-prerelease release.
#
#   scripts/updater-manifest.sh v0.2.0              # build and upload
#   scripts/updater-manifest.sh v0.2.0 --dry-run    # print the manifest only
#
# Every `<asset>.sig` on the release pairs with `<asset>`; the asset name
# decides the platform keys (the updater looks `os-arch-installer` up first,
# then `os-arch`):
#
#   SweetDeck.app.tar.gz, *_universal.app.tar.gz   darwin-aarch64 + darwin-x86_64
#   *_aarch64.app.tar.gz / *_x64.app.tar.gz        darwin-aarch64 / darwin-x86_64
#   *_amd64.AppImage                               linux-x86_64-appimage, linux-x86_64
#   *_amd64.deb / *.x86_64.rpm                     linux-x86_64-deb / linux-x86_64-rpm
#   *_x64-setup.exe                                windows-x86_64-nsis, windows-x86_64
#   *_x64*.msi                                     windows-x86_64-msi
#
# (arm64 / aarch64 variants map to the matching aarch64 keys.)
#
# Needs the GitHub CLI, logged in or with GH_TOKEN; GH_REPO selects the
# repository when run outside a checkout. .github/workflows/updater-manifest.yml
# runs this whenever a release is published.
set -euo pipefail

tag="${1:?usage: updater-manifest.sh <tag> [--dry-run]}"
shift
dry=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry=1 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

command -v gh >/dev/null || { echo "GitHub CLI (gh) not found" >&2; exit 1; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

gh api "repos/{owner}/{repo}/releases/tags/$tag" > "$tmp/release.json"
mkdir -p "$tmp/sigs"
gh release download "$tag" --pattern '*.sig' --dir "$tmp/sigs" --clobber

python3 -I - "$tag" "$tmp/release.json" "$tmp/sigs" > "$tmp/latest.json" <<'PY'
import json, os, re, sys

tag, release_file, sig_dir = sys.argv[1:4]
release = json.load(open(release_file))
assets = {a["name"]: a for a in release.get("assets", [])}


def arch_of(name):
    n = name.lower()
    if re.search(r"(aarch64|arm64)", n):
        return "aarch64"
    if re.search(r"(x86_64|x64|amd64)", n):
        return "x86_64"
    return None


def keys_for(name):
    n = name.lower()
    arch = arch_of(name)
    if n.endswith(".app.tar.gz"):
        archs = [arch] if arch else ["aarch64", "x86_64"]  # universal / unnamed → both
        return [f"darwin-{a}" for a in archs]
    if not arch:
        return []
    if n.endswith(".appimage"):
        return [f"linux-{arch}-appimage", f"linux-{arch}"]
    if n.endswith(".deb"):
        return [f"linux-{arch}-deb"]
    if n.endswith(".rpm"):
        return [f"linux-{arch}-rpm"]
    if n.endswith("-setup.exe"):
        return [f"windows-{arch}-nsis", f"windows-{arch}"]
    if n.endswith(".msi"):
        return [f"windows-{arch}-msi"]
    return []


platforms = {}
for sig_name in sorted(os.listdir(sig_dir)):
    if not sig_name.endswith(".sig"):
        continue
    asset_name = sig_name[: -len(".sig")]
    asset = assets.get(asset_name)
    if not asset:
        print(f"warning: {sig_name} has no matching asset {asset_name}", file=sys.stderr)
        continue
    keys = keys_for(asset_name)
    if not keys:
        print(f"warning: {asset_name}: not an updater artifact, skipped", file=sys.stderr)
        continue
    signature = open(os.path.join(sig_dir, sig_name)).read().strip()
    entry = {"signature": signature, "url": asset["browser_download_url"]}
    for key in keys:
        # The first artifact for a key wins; a bare key stays with its primary
        # installer (nsis on Windows, AppImage on Linux).
        platforms.setdefault(key, entry)

if not platforms:
    sys.exit(f"{tag}: no signed updater artifacts (*.sig) on the release")

manifest = {
    "version": tag[1:] if tag.startswith("v") else tag,
    "notes": (release.get("body") or "").strip(),
    "pub_date": release.get("published_at") or release.get("created_at"),
    "platforms": dict(sorted(platforms.items())),
}
json.dump(manifest, sys.stdout, indent=2)
print()
PY

cat "$tmp/latest.json"
if [ "$dry" = 1 ]; then
  echo "(dry run: not uploaded)" >&2
  exit 0
fi
gh release upload "$tag" "$tmp/latest.json" --clobber
echo "uploaded latest.json to $tag" >&2
