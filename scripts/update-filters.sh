#!/usr/bin/env bash
# Refreshes the bundled ad / tracker filter lists in src-tauri/adblock/.
# The lists are compiled into the binary; rebuild after running this.
set -euo pipefail

dir="$(cd "$(dirname "$0")/.." && pwd)/src-tauri/adblock"
fetch() {
  local name="$1" url="$2" tmp
  tmp="$(mktemp)"
  curl -fsSL --retry 3 -o "$tmp" "$url"
  head -1 "$tmp" | grep -q '^\[Adblock' || { echo "✗ $name: not an Adblock Plus list" >&2; rm -f "$tmp"; exit 1; }
  mv "$tmp" "$dir/$name"
  printf '▸ %s  %s\n' "$name" "$(grep -m1 '^! Version:' "$dir/$name")"
}

fetch easylist.txt    https://easylist.to/easylist/easylist.txt
fetch easyprivacy.txt https://easylist.to/easylist/easyprivacy.txt
