# SweetDeck — working rules for assistants

## Commits
- Use the repository's configured `git config user.name` / `user.email`. Never pass `--author`.
- Never add `Co-Authored-By`, "Generated with …", 🤖 or any mention of Claude/Anthropic/AI in commit messages or PR text. The hooks in `scripts/git-hooks/` reject it.
- Commit only when asked.

## Workflow
- Parallel tasks live in git worktrees managed by `scripts/wt.sh` (see docs/WORKTREES.md); do not switch branches in `main/`.
- Track work in the Trackstar project `sweetdeck` (via the claude.ai Trackstar connector): start → finish stories as milestones land; leave a closing comment with the commit.

## Code
- Backend: Tauri v2 + Rust (`src-tauri/`). Multi-webview via the `unstable` feature; all IPC commands are `async`.
- Frontend: vanilla TypeScript + CSS (`src/`). No frameworks, no Tailwind.
- Site-stripping rules live in `src-tauri/injections/` and are compiled in with `include_str!` (`src-tauri/src/rules.rs`). Prefer `data-testid` / ARIA selectors; never generated class names.
- Ad blocking: bundled EasyList/EasyPrivacy in `src-tauri/adblock/` → WebKit content rule list (`src-tauri/src/adblock/`). Refresh lists with `scripts/update-filters.sh`; never fetch lists on their own.
- Rules reach installed copies as a signed bundle (`scripts/rules-pack.sh`, docs/RULES.md). Only the manifest signature and the compiled-in public key are trusted; never add an unsigned fetch path. The signing key stays outside the repo.
- Validate with `npm run build` and `cargo check` / `cargo clippy` in `src-tauri/` before finishing.
