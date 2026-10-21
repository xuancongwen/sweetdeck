# SweetDeck

A lightweight, open-source, multi-column social deck for Linux and macOS — the
classic TweetDeck layout for **X**, **Threads**, **Bluesky**, **Facebook**,
**LinkedIn** and any **Mastodon** instance.

No developer APIs, no OAuth, no server. Each column is the platform's own web
client, embedded as a native WebKit view and stripped down to its timeline.

```
┌──────────────────────────────────────────────────────────────────────────┐
│ ▤ SweetDeck        ◀ ▶  Width ───●──── 420                 ＋ Add column │
├──────────────┬──────────────┬──────────────┬──────────────┬─────────────┤
│ X  Home      │ Bluesky      │ mastodon.soc │ Threads      │             │
│ ⌂ ← ↻ ☰ ◁ ▷ ✕│ ⌂ ← ↻ ☰ ◁ ▷ ✕│ ⌂ ← ↻ ☰ ◁ ▷ ✕│ ⌂ ← ↻ ☰ ◁ ▷ ✕│             │
│ ╭──────────╮ │ ╭──────────╮ │ ╭──────────╮ │ ╭──────────╮ │             │
│ │ native   │ │ │ native   │ │ │ native   │ │ │ native   │ │             │
│ │ webview  │ │ │ webview  │ │ │ webview  │ │ │ webview  │ │             │
│ │ (x.com)  │ │ │(bsky.app)│ │ │(instance)│ │ │(threads) │ │             │
│ ╰──────────╯ │ ╰──────────╯ │ ╰──────────╯ │ ╰──────────╯ │             │
└──────────────┴──────────────┴──────────────┴──────────────┴─────────────┘
```

## How it works (30 seconds)

* **One window, many webviews.** Tauri v2's multi-webview API
  (`Window::add_child`) hosts a *shell* webview (our HTML chrome) plus one
  native child webview per column, each pointed straight at `x.com`,
  `threads.com`, `bsky.app` or your Mastodon instance.
* **No frame-busting to bypass.** A child webview is a top-level browsing
  context, not an `<iframe>`, so `X-Frame-Options` and CSP `frame-ancestors`
  never apply. Nothing is proxied, no headers are rewritten.
* **Crossposting without APIs.** A hidden *poster* webview reuses a column's
  session, opens the platform's share-intent URL with your text and presses
  its own Post button. A local scheduler sends queued posts when due.
* **DOM cleansing by user script.** Rust registers a document-start script per
  column (`src-tauri/injections/`) that injects CSS and runs mutation-driven
  cleaners to remove sidebars, nav bars, ads and "get the app" prompts. The ☰
  button in each column header toggles the site's own navigation back on.
* **Built-in ad & tracker blocking.** EasyList + EasyPrivacy are bundled and
  compiled by WebKit itself into a content rule list (`WKContentRuleList` /
  `WebKitUserContentFilter`), enforced in the network layer of every column.
  One top-bar button toggles it; see [docs/ADBLOCK.md](docs/ADBLOCK.md).
* **Sessions persist natively.** WebKit's cookie jar, localStorage and caches
  live in the app's data directory. Named *profiles* give a column its own
  cookie jar for multi-account use.
* **Locked-down IPC.** Only the shell webview holds a capability; the remote
  column webviews cannot call a single Tauri command.

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design and
[docs/INJECTIONS.md](docs/INJECTIONS.md) for the per-site stripping rules.

## Requirements

| Platform | Needs |
| --- | --- |
| Linux | `webkit2gtk-4.1`, `libsoup3`, `gtk3` (Arch: `webkit2gtk-4.1`; Debian/Ubuntu: `libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev`) |
| macOS | Xcode command-line tools; macOS 12+ (named profiles need macOS 14+) |
| Both | Rust stable ≥ 1.80, Node ≥ 20 |

## Quick start

```bash
git clone <your-remote> sweetdeck && cd sweetdeck
npm install                 # frontend + Tauri CLI
npm run setup               # installs git hooks (see "Git workflow")
npm run app:dev             # Vite dev server + tauri dev
```

Production bundles (`AppImage`, `deb`, `rpm` on Linux; `.app`/`.dmg` on
macOS):

```bash
npm run app:build
```

Rust-only checks:

```bash
cd src-tauri && cargo check && cargo clippy
```

## Using the deck

* **Add column** (⌘/Ctrl+N): pick a platform, optionally edit the start URL
  (required for Mastodon) and choose a *profile*. Columns show the site's
  **mobile** web version by default; pick *Desktop site* per column if you
  need a feature the phone version lacks.
* **Column header**: ⌂ home · ← back · ↻ reload · ☰ show/hide the site's own
  nav · ◁ ▷ move · ✕ remove. Drag a header to reorder.
* **Scrolling the deck**: ◀ ▶ buttons, Shift+←/→, or a mouse wheel over the top
  bar. (Wheel events over a native webview go to that site.)
* **Width** slider resizes every column; sites re-flow to their mobile layout.
* **🛡 Adblock** turns the bundled ad/tracker blocker on or off for all
  columns (they reload). Blue = on, pulsing = compiling the lists (first
  launch only), red = failed (hover for the reason).
* **Logging in** happens inside the column exactly like in a browser. Use
  password logins; Google/Apple SSO popups are not supported inside webviews.
* Links that leave a platform open in your default browser.
* **Compose** (Ctrl+Shift+N) writes one post to any set of your columns, now
  or at a scheduled time; **Posts** shows the queue and per-target results.
  Facebook is column-only (it has no text share intent).
  See [docs/CROSSPOST.md](docs/CROSSPOST.md).

Your layout is stored in `deck.json` under the app config directory
(`~/.config/com.samwen.sweetdeck/` on Linux, `~/Library/Application
Support/com.samwen.sweetdeck/` on macOS). Cookies and site data live under the
app's local-data directory (`~/.local/share/com.samwen.sweetdeck/` on Linux).

## Repository layout

```
.
├── index.html                 # shell markup (column chrome, dialog, template)
├── src/                       # vanilla TypeScript, no framework
│   ├── main.ts                #   boot, top bar, keyboard shortcuts
│   ├── api.ts                 #   typed invoke/listen bridge to Rust
│   ├── layout.ts              #   measures slots → positions native webviews
│   ├── columns.ts             #   column chrome, actions, drag-reorder
│   ├── dialog.ts              #   "Add column" modal
│   ├── compose.ts             #   Compose + Posts dialogs (crossposting)
│   └── style.css
├── src-tauri/
│   ├── tauri.conf.json        # no config windows; CSP; capability wiring
│   ├── capabilities/default.json   # IPC grant for the shell webview ONLY
│   ├── build.rs               # declares commands → generated allow-* perms
│   ├── injections/            # per-platform CSS/JS, compiled in via include_str!
│   ├── adblock/               # bundled EasyList + EasyPrivacy (include_str!)
│   └── src/
│       ├── lib.rs             #   window + shell + column restore
│       ├── platforms.rs       #   catalogue, UAs, host allow-lists, nav policy
│       ├── columns.rs         #   deck state, persistence, webview lifecycle
│       ├── commands.rs        #   IPC commands (all async)
│       ├── posts.rs           #   crosspost queue, scheduler thread, poster flow
│       ├── adblock/           #   content-blocker: list conversion + macOS/Linux backends
│       └── injection.rs       #   assembles the document-start script
├── scripts/
│   ├── wt.sh                  # git worktree manager
│   ├── update-filters.sh      # refreshes src-tauri/adblock/*.txt
│   ├── setup-git.sh           # installs hooks (core.hooksPath)
│   └── git-hooks/             # prepare-commit-msg, commit-msg, pre-commit
├── mcp/trackstar-server/      # MCP server for the Trackstar project tracker
├── .mcp.json                  # Claude Code project-scope MCP config
└── docs/                      # ARCHITECTURE, INJECTIONS, ADBLOCK, CROSSPOST, WORKTREES, MCP
```

## Git workflow

* `npm run setup` (or `scripts/setup-git.sh`) points `core.hooksPath` at
  `scripts/git-hooks/`. The hooks strip and reject any AI/bot attribution in
  commit messages and refuse bot identities, so history always reads as one
  human developer's work using the local `user.name`/`user.email`.
* Parallel work happens in **git worktrees**, not by branch switching. See
  [docs/WORKTREES.md](docs/WORKTREES.md) and `scripts/wt.sh --help`.

## Project tracking (Trackstar via MCP)

`mcp/trackstar-server` exposes a self-hosted Trackstar instance to any MCP
client (Claude Code, Claude Desktop, …) so tasks can be queried, created,
updated and closed as milestones land. See [docs/MCP.md](docs/MCP.md).

## Known limitations

* Native child webviews always paint **above** the shell; HTML overlays cannot
  cover them. The app hides the columns while its own dialog is open.
* Selectors for X/Threads/Bluesky break when the sites ship redesigns. Each
  column exposes `window.__sweetdeck.inspect()` in its devtools to re-tune
  them quickly; see docs/INJECTIONS.md.
* WebKitGTK stores cookies in a plain-text file under the app data dir (Tauri's
  default). Treat `~/.local/share/com.samwen.sweetdeck/` like a browser profile.
* Crossposting is text-only and relies on each site's composer; a redesign
  can break a poster recipe (see docs/CROSSPOST.md for debugging).
* Threads selectors are heuristic (obfuscated class names) and need
  verification against a logged-in session.

## License

MIT.
