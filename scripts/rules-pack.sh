#!/usr/bin/env bash
# Builds a signed rule bundle from the repository's injections and filter
# lists, ready to upload to the URL in tauri.conf.json (plugins.rules.url).
#
#   scripts/rules-pack.sh                 # → rules-dist/
#   scripts/rules-pack.sh --out DIR       # elsewhere
#   scripts/rules-pack.sh --app '^0.2.0'  # app versions the bundle targets (default: ^<current>)
#   scripts/rules-pack.sh --no-version-bump   # keep src-tauri/rules.version as is
#
# Layout of the output, see src-tauri/src/rules.rs:
#   manifest.json        version, app requirement, sha256 + size per file
#   manifest.json.sig    minisign signature by `tauri signer`
#   blobs/<sha256>       the files, content-addressed
#
# Signing key: RULES_SIGNING_KEY (path, default ~/.tauri/sweetdeck-rules.key),
# RULES_KEY_PASSWORD (default empty), both also read from .env.release. Make
# the key once with `npx tauri signer generate -w ~/.tauri/sweetdeck-rules.key`
# and put the printed public key in tauri.conf.json. See docs/RULES.md.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

out="rules-dist"
app_req=""
bump=1
while [ $# -gt 0 ]; do
  case "$1" in
    --out) out="${2:?--out needs a directory}"; shift 2 ;;
    --app) app_req="${2:?--app needs a semver requirement}"; shift 2 ;;
    --no-version-bump) bump=0; shift ;;
    -h|--help) sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

say() { printf '\033[1m▸ %s\033[0m\n' "$*"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

if [ -f .env.release ]; then
  set -a; . ./.env.release; set +a
fi
key="${RULES_SIGNING_KEY:-$HOME/.tauri/sweetdeck-rules.key}"
[ -f "$key" ] || die "no signing key at $key (RULES_SIGNING_KEY); see docs/RULES.md"
command -v npx >/dev/null || die "node / npm not found"

# The public key the app trusts must be the one this private key belongs to.
if [ -f "$key.pub" ]; then
  expected=$(python3 -I -c 'import json;print(json.load(open("src-tauri/tauri.conf.json"))["plugins"]["rules"]["pubkey"])')
  [ "$(cat "$key.pub")" = "$expected" ] || die "$key.pub differs from plugins.rules.pubkey in tauri.conf.json: the app would reject this bundle"
fi

app_version=$(python3 -I -c 'import json;print(json.load(open("src-tauri/tauri.conf.json"))["version"])')
[ -n "$app_req" ] || app_req="^$app_version"

# Version: UTC minute stamp, always above the previous one.
previous=$(tr -d '[:space:]' < src-tauri/rules.version 2>/dev/null || echo 0)
version=$(date -u +%Y%m%d%H%M)
[ "$version" -gt "$previous" ] || version=$((previous + 1))
generated=$(date -u +%Y-%m-%dT%H:%M:%SZ)

rm -rf "$out"
mkdir -p "$out/blobs"
manifest=$(python3 -I - "$out" "$version" "$generated" "$app_req" <<'PY'
import hashlib, json, os, shutil, sys
out, version, generated, app_req = sys.argv[1:5]
files = {}
paths = sorted(
    [f"injections/{n}" for n in os.listdir("src-tauri/injections") if n.endswith((".css", ".js"))]
    + ["adblock/easylist.txt", "adblock/easyprivacy.txt"]
)
for rel in paths:
    data = open(f"src-tauri/{rel}", "rb").read()
    sha = hashlib.sha256(data).hexdigest()
    shutil.copyfile(f"src-tauri/{rel}", f"{out}/blobs/{sha}")
    files[rel] = {"sha256": sha, "size": len(data)}
manifest = {"format": 1, "version": int(version), "generated": generated, "app": app_req, "files": files}
with open(f"{out}/manifest.json", "w") as f:
    json.dump(manifest, f, indent=2, sort_keys=True)
    f.write("\n")
print(len(files))
PY
)

say "signing manifest.json ($manifest files, version $version, app $app_req)"
# The CLI refuses a key path next to TAURI_SIGNING_PRIVATE_KEY from the environment
# (.env.release may carry the updater's key); the rules key is the one given here.
env -u TAURI_SIGNING_PRIVATE_KEY -u TAURI_SIGNING_PRIVATE_KEY_PATH -u TAURI_SIGNING_PRIVATE_KEY_PASSWORD \
  npx tauri signer sign -f "$key" -p "${RULES_KEY_PASSWORD:-}" "$out/manifest.json" >/dev/null
[ -s "$out/manifest.json.sig" ] || die "tauri signer wrote no signature"

if [ "$bump" = 1 ]; then
  printf '%s\n' "$version" > src-tauri/rules.version
  say "src-tauri/rules.version = $version (commit it with the rules so the next release bundles the same version)"
fi

say "bundle ready: $out/"
echo "  upload the directory as-is to $(python3 -I -c 'import json;print(json.load(open("src-tauri/tauri.conf.json"))["plugins"]["rules"]["url"])')"
echo "  try it first:  SWEETDECK_RULES_URL=http://localhost:8765/ npm run app:dev   (python3 -m http.server 8765 -d $out)"
