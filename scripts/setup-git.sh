#!/usr/bin/env bash
# Configures this clone (and, via core.hooksPath, every worktree of it) to:
#   • run the repo's commit hooks from scripts/git-hooks/
#   • verify a human identity is configured — no values are ever *set* here.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

git config core.hooksPath scripts/git-hooks
chmod +x scripts/git-hooks/* scripts/*.sh

name="$(git config user.name || true)"
email="$(git config user.email || true)"
if [[ -z "$name" || -z "$email" ]]; then
  echo "✗ git user.name / user.email are not set. Configure your own identity:" >&2
  echo "    git config --global user.name  \"Your Name\"" >&2
  echo "    git config --global user.email \"you@example.com\"" >&2
  exit 1
fi
echo "✓ hooks installed (core.hooksPath=scripts/git-hooks); commits will be authored as $name <$email>"
