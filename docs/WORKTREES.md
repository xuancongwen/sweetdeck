# Parallel development with git worktrees

Worktrees let several branches be checked out at once in separate
directories. For SweetDeck that means the Tauri/webview work and the
DOM-stripping work (or any two tasks) can proceed concurrently without
stashing, without branch switching and without re-running `npm install` or
recompiling 2 000 Rust crates each time.

## Layout

```
~/dev/tauri-deck/
├── main/                          # branch: master
├── features/
│   ├── webview-security/          # branch: feat/webview-security
│   └── dom-stripping/             # branch: feat/dom-stripping
└── .cargo-target/                 # shared CARGO_TARGET_DIR
```

Each worktree owns its `node_modules/` and `dist/` (npm's cache is
content-addressed, so a second `npm ci` is seconds). All worktrees share one
Rust target directory, so dependency crates compile once; only the `sweetdeck`
crate itself rebuilds when you switch between worktrees. Cargo serialises
concurrent builds on a lock — if you really want two branches compiling at
the same time, `WT_ISOLATED_TARGET=1` gives each worktree its own target dir.

## Commands (`scripts/wt.sh`)

```bash
# one-time: create the layout from this clone (or from a remote URL)
scripts/wt.sh init ~/dev/tauri-deck            # clones this repo → ~/dev/tauri-deck/main
scripts/wt.sh init ~/dev/tauri-deck git@github.com:you/sweetdeck.git

cd ~/dev/tauri-deck/main

# start parallel tasks
scripts/wt.sh new webview-security            # feat/webview-security from master
scripts/wt.sh new dom-stripping master        # explicit base ref

# work in one of them
eval "$(scripts/wt.sh env dom-stripping)"     # exports CARGO_TARGET_DIR etc.
cd ~/dev/tauri-deck/features/dom-stripping
npm run app:dev

# …or without changing your shell
scripts/wt.sh dev dom-stripping               # = run dom-stripping -- npm run app:dev
scripts/wt.sh run webview-security -- cargo clippy --manifest-path src-tauri/Cargo.toml

scripts/wt.sh ls
scripts/wt.sh rm dom-stripping -D             # remove worktree and delete feat/dom-stripping
scripts/wt.sh prune
```

`wt.sh new` also writes a `.envrc` (git-ignored) with the same exports, so
[direnv](https://direnv.net) users get the shared target dir automatically on
`cd`.

If the repository was cloned somewhere other than `…/main`, worktrees go to a
sibling `<repo>-worktrees/features/` directory; override with
`SWEETDECK_WT_ROOT`.

## Integrating a feature

```bash
cd ~/dev/tauri-deck/main
git merge --no-ff feat/dom-stripping          # or rebase the feature first:
# scripts/wt.sh run dom-stripping -- git rebase master
scripts/wt.sh rm dom-stripping -D
```

## Commit identity and hooks

`scripts/setup-git.sh` (run by `wt.sh init/new`, or `npm run setup`) sets
`core.hooksPath = scripts/git-hooks` — a repo-level setting shared by every
worktree. Commits use whatever `git config user.name` / `user.email` resolve
to; the scripts never pass `--author` or add trailers. The hooks:

| Hook | Behaviour |
| --- | --- |
| `prepare-commit-msg` | strips `Co-Authored-By: … <claude/anthropic/copilot/…>`, `🤖 Generated with …` lines from templates before the editor opens |
| `commit-msg` | rejects any remaining AI/bot attribution (names, "AI-generated", robot emoji) |
| `pre-commit` | refuses to commit under a bot/placeholder identity |

Tooling that writes commits for you must therefore produce plain messages;
anything else is rejected before it reaches history.
