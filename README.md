# SweetDeck

A lightweight, multi-column social deck for macOS, Windows and Linux — the
classic TweetDeck layout for **X**, **Threads**, **Facebook**,
**LinkedIn**, **Instagram** and **TikTok**.

No developer APIs, no OAuth, no server. Each column is the platform's own web
client, embedded as a native web view (WebKit; WebView2 on Windows) and
stripped down to its timeline.

```
┌──────────────────────────────────────────────────────────────────────────┐
│ ▤ SweetDeck             Width ───●──── 420                 ＋ Add column │
├──────────────────────────────────────────────────────────────────────────┤
│ ▐▌ X  Home ▐▌ Threads ▐▌ Facebook ▐  LinkedIn    Instagram   TikTok      │
├──────────────┬──────────────┬──────────────┬──────────────┬─────────────┤
│ X  Home      │ Threads      │ Facebook     │ LinkedIn     │             │
│ ⠿ ⌂ ← ↻ ✕    │ ⠿ ⌂ ← ↻ ✕    │ ⠿ ⌂ ← ↻ ✕    │ ⠿ ⌂ ← ↻ ✕    │             │
│ ╭──────────╮ │ ╭──────────╮ │ ╭──────────╮ │ ╭──────────╮ │             │
│ │ native   │ │ │ native   │ │ │ native   │ │ │ native   │ │             │
│ │ webview  │ │ │ webview  │ │ │ webview  │ │ │ webview  │ │             │
│ │ (x.com)  │ │ │(threads) │ │ │(facebook)│ │ │(linkedin)│ │             │
│ ╰──────────╯ │ ╰──────────╯ │ ╰──────────╯ │ ╰──────────╯ │             │
└──────────────┴──────────────┴──────────────┴──────────────┴─────────────┘
```

## How it works (30 seconds)

* **One window, many webviews.** Tauri v2's multi-webview API
  (`Window::add_child`) hosts a *shell* webview (our HTML chrome) plus one
  native child webview per column, each pointed straight at `x.com`,
  `threads.com`, `facebook.com`, `linkedin.com`, `instagram.com` or
  `tiktok.com`.
* **No frame-busting to bypass.** A child webview is a top-level browsing
  context, not an `<iframe>`, so `X-Frame-Options` and CSP `frame-ancestors`
  never apply. Nothing is proxied, no headers are rewritten.
* **Crossposting without APIs.** A hidden *poster* webview reuses a column's
  session, opens the platform's share-intent URL with your text and presses
  its own Post button. A local scheduler sends queued posts when due.
* **DOM cleansing by user script.** Rust registers a document-start script per
  column (`src-tauri/injections/`) that injects CSS and runs mutation-driven
  cleaners to remove sidebars, feed modules, ads and "get the app" prompts.
  The site's own navigation bars stay: they are how you move around a column.
* **Built-in ad & tracker blocking.** EasyList + EasyPrivacy are bundled and
  compiled by WebKit itself into a content rule list (`WKContentRuleList` /
  `WebKitUserContentFilter`), enforced in the network layer of every column.
  One top-bar button toggles it; see [docs/ADBLOCK.md](docs/ADBLOCK.md).
* **Rules update without a release.** The stripping rules and filter lists
  are also fetched as a signed bundle, verified against a key compiled into
  the app, so a site redesign is fixed by a data push; see
  [docs/RULES.md](docs/RULES.md).
* **Sessions persist natively.** WebKit's cookie jar, localStorage and caches
  live in the app's data directory. Every column has its own cookie jar, so
  a second column of the same platform is a second account.
* **Locked-down IPC.** Only the shell webview holds a capability; the remote
  column webviews cannot call a single Tauri command.

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design and
[docs/INJECTIONS.md](docs/INJECTIONS.md) for the per-site stripping rules.

## Requirements

| Platform | Needs |
| --- | --- |
| Linux | `webkit2gtk-4.1`, `libsoup3`, `gtk3` (Arch: `webkit2gtk-4.1`; Debian/Ubuntu: `libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev`). Bundling an AppImage also needs `patchelf` (Arch: `patchelf`; Debian/Ubuntu: `patchelf`), which linuxdeploy's GStreamer plugin calls. |
| macOS | Xcode command-line tools; macOS 12+ (per-column cookie jars need macOS 14+) |
| Windows | Visual Studio Build Tools (C++ workload), the [WebView2 runtime](https://developer.microsoft.com/microsoft-edge/webview2/) (present on Windows 10 1803+ / 11; the installer fetches it otherwise) |
| All | Rust stable ≥ 1.80, Node ≥ 20 |

On Wayland the app starts WebKit with `WEBKIT_DISABLE_DMABUF_RENDERER=1`.
Without it, compositors with explicit sync (Hyprland, NVIDIA's EGL) close the
connection as soon as the window maps, with `Error 71 (Protocol error)
dispatching to Wayland display` (`wp_linux_drm_syncobj_surface_v1: Missing
acquire timeline`). Set the variable yourself to take control of it, e.g.
`WEBKIT_DISABLE_DMABUF_RENDERER=0 npm run app:dev` to try the GPU path.

## Quick start

```bash
git clone https://github.com/xuancongwen/sweetdeck.git && cd sweetdeck
npm install                 # frontend + Tauri CLI
npm run setup               # installs git hooks (see "Git workflow")
npm run app:dev             # Vite dev server + tauri dev
```

Production bundles (`AppImage`, `deb`, `rpm` on Linux; `.app`/`.dmg` on
macOS; NSIS `-setup.exe` and `.msi` on Windows):

```bash
npm run app:build
```

They land in `src-tauri/target/release/bundle/` (or `$CARGO_TARGET_DIR`).
Releases are built by the [Release workflow](.github/workflows/release.yml),
started by hand (`gh workflow run release.yml`): GitHub's machines build all
three platforms and attach them to a draft GitHub release, which the website's
download links point at once it is published.

A release can also be built locally from one Mac: `scripts/release-mac.sh`
(signed, notarized, universal dmg), `scripts/release-linux.sh` (AppImage, deb,
rpm in a Docker container) and `scripts/release-windows.sh` (the NSIS
installer, cross-compiled with cargo-xwin). Linux hosts can run the latter
two as well; nothing but a Mac builds the Mac version. See
[docs/RELEASING.md](docs/RELEASING.md).

### Distribution notes

* **Linux**: the AppImage bundles WebKitGTK's media framework and runs on
  any glibc distro with GTK 3; the `deb` / `rpm` depend on the distro's
  `webkit2gtk-4.1`. On Wayland the app forces WebKit's shared-memory
  renderer (see above).
* **Windows**: columns get their own WebView2 user data folder each (same
  per-column logins as on Linux/macOS). Ad & tracker blocking is **not
  available**: WebView2 has no content-blocker API, so the toolbar toggle is
  disabled and columns load unfiltered. The NSIS installer is per-user (no
  admin prompt) and downloads the WebView2 runtime only if it is missing.
* **Updates**: release builds check the GitHub releases for a newer version
  shortly after launch and every six hours, and offer to install it in place
  (a banner under the top bar; on macOS also *SweetDeck → Check for
  Updates…*). Updates are minisign-signed and verified before they are
  applied; see [docs/RELEASING.md](docs/RELEASING.md). Debug builds do not
  update themselves.
* **Signing**: the Linux and Windows installers are unsigned; Windows
  SmartScreen warns on first launch until a certificate is wired into
  `bundle.windows.certificateThumbprint`. macOS builds are signed and
  notarized by `scripts/release-mac.sh`.

Rust-only checks:

```bash
cd src-tauri && cargo check && cargo clippy
```

## Using the deck

* **Add column** (⌘/Ctrl+N): pick a platform. Each column starts on the
  platform's home page with its own login. Each platform starts on the
  version of its site that fits a column best (desktop for X, Threads,
  Instagram and TikTok, whose sites re-flow; phone for Facebook and LinkedIn,
  whose desktop sites don't). The 📱/🖥 button in the column header switches
  it in place; the login stays.
* **Column header**: 🖥/📱 site version · ⌂ home · ← back · ↻ reload · ✕ remove (asks first: the
  column's login goes with it). To move a column, drag its header (the ⠿ grip marks it):
  the whole column lifts and follows the pointer, the others slide aside, and
  it drops into the dashed slot. Esc cancels.
* **Scrolling the deck**: the bar under the top bar is a map of the columns
  with a frame over the visible part — drag the frame, click a column to jump
  to it, or use the mouse wheel over it. Shift+←/→ also work. (Wheel events
  over a native webview go to that site.)
* **Width** slider resizes every column; sites re-flow to their mobile layout.
* **🛡 Adblock** turns the bundled ad/tracker blocker on or off for all
  columns (they reload). Blue = on, pulsing = compiling the lists (first
  launch only), red = failed (hover for the reason).
* **Logging in** happens inside the column exactly like in a browser, with
  your password manager filling or pasting the credentials — see
  [Logging in and password managers](#logging-in-and-password-managers).
* Links that leave a platform open in your default browser.
* **Compose** (Ctrl+Shift+N) writes one post to any set of your columns, now
  or at a scheduled time, with a different text per target if you like;
  drafts survive closing the dialog. **Posts** shows the queue and history
  with the outcome per target, can edit, retry or re-use a post, and runs a
  dry run against every column to catch a logged-out session or a changed
  site before a real post hits it. A system notification reports each
  post's outcome.
  Facebook has no text share intent, so its poster opens the composer and
  types the text itself.
  See [docs/CROSSPOST.md](docs/CROSSPOST.md).

Your layout is stored in `deck.json` under the app config directory
(`~/.config/com.samwen.sweetdeck/` on Linux, `~/Library/Application
Support/com.samwen.sweetdeck/` on macOS). Cookies and site data live under the
app's local-data directory (`~/.local/share/com.samwen.sweetdeck/` on Linux).

## Logging in and password managers

A column is a native WebKit view, not a browser tab, so browser extensions
(the 1Password or Bitwarden extension) cannot run inside it. Log in with the
site's own password form and let your manager fill it from its desktop app:

| Manager | macOS | Linux |
| --- | --- | --- |
| **1Password** | *Universal Autofill*: click the username field and press ⌘\ (or open Quick Access, ⇧⌘Space, and choose *Fill*). Needs 1Password's Accessibility permission and a **signed** SweetDeck build (below). | Copy & paste from the 1Password app; Universal Autofill is Mac-only. |
| **Bitwarden** | Copy & paste from the desktop app. Bitwarden has no app-level autofill on desktop. | Same. |
| **KeePassXC** | Auto-Type into the focused field. The window title is `SweetDeck`, so give your entries a window association on it, or use the "select entry" Auto-Type shortcut. | Same (X11; on Wayland Auto-Type depends on the compositor). |
| **Apple Passwords** | Copy from the Passwords app. Whether the system AutoFill menu also appears inside a column depends on the macOS version; it is reported to on macOS 26. | — |

What SweetDeck does to keep this working:

* The site-stripping rules never hide a box that contains a username,
  password or one-time-code field, and sites cannot cancel paste into one.
* Nothing intercepts the managers' shortcuts: the shell binds only ⌘N, ⌘⇧N
  and Shift+←/→, and only while the shell itself is focused.
* Sessions persist per column, so you log in once per account.

**Signed build for 1Password Universal Autofill.** 1Password refuses to fill
into apps whose code signature is *ad-hoc* — which is what `tauri dev` and an
unsigned `tauri build` produce. Sign the bundle with any Apple-issued identity
(the *Apple Development* certificate of a free developer account is enough):

```bash
security find-identity -v -p codesigning        # list your identities
APPLE_SIGNING_IDENTITY="Apple Development: Your Name (TEAMID)" npm run app:build
open src-tauri/target/release/bundle/macos/SweetDeck.app
```

The first fill into a column asks whether to link the login to SweetDeck;
*Always Allow* remembers it. Google / Apple "Sign in with…" popups are not
supported inside webviews — use the password form (or an app password).
Passkeys do not work in columns either: WebKit only enables WebAuthn in
embedded web views for apps holding the browser entitlement.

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
│   ├── tauri.macos.conf.json  # macOS bundle overlay (app + dmg, min version)
│   ├── Info.plist             # usage strings merged into the app bundle
│   ├── capabilities/default.json   # IPC grant for the shell webview ONLY
│   ├── build.rs               # declares commands → generated allow-* perms
│   ├── injections/            # per-platform CSS/JS, compiled in + signed updates (docs/RULES.md)
│   ├── adblock/               # bundled EasyList + EasyPrivacy, same
│   └── src/
│       ├── lib.rs             #   window + shell + column restore
│       ├── platforms.rs       #   catalogue, UAs, host allow-lists, nav policy
│       ├── columns.rs         #   deck state, persistence, webview lifecycle
│       ├── commands.rs        #   IPC commands (all async)
│       ├── posts.rs           #   crosspost scheduler, per-platform queues, delete from sites
│       ├── rules.rs           #   rule set in force; fetch + verify signed bundles
│       ├── adblock/           #   content-blocker: list conversion + macOS/Linux backends
│       └── injection.rs       #   assembles the document-start script
├── scripts/
│   ├── wt.sh                  # git worktree manager
│   ├── update-filters.sh      # refreshes src-tauri/adblock/*.txt
│   ├── rules-pack.sh          # builds + signs a rule bundle (docs/RULES.md)
│   ├── release-mac.sh         # signed, notarized, universal macOS dmg (docs/RELEASING.md)
│   ├── setup-git.sh           # installs hooks (core.hooksPath)
│   ├── third-party-notices.sh # regenerates src-tauri/THIRD-PARTY-NOTICES.md
│   └── git-hooks/             # prepare-commit-msg, commit-msg, pre-commit
└── docs/                      # ARCHITECTURE, INJECTIONS, ADBLOCK, CROSSPOST, WORKTREES, RELEASING, RULES
```

## Git workflow

* `npm run setup` (or `scripts/setup-git.sh`) points `core.hooksPath` at
  `scripts/git-hooks/`. The hooks check that a commit carries your own
  `user.name`/`user.email` rather than a bot identity, and strip
  tool-generated attribution trailers from commit messages.
* Optional: `scripts/wt.sh` keeps several branches checked out side by side
  as git worktrees sharing one Cargo target directory; see
  [docs/WORKTREES.md](docs/WORKTREES.md).
* Pull requests run the [CI workflow](.github/workflows/ci.yml): `npm run
  build`, `cargo clippy -D warnings` and `cargo test` on Linux, macOS and
  Windows.

## Contributing

Bug reports, site-rule fixes and pull requests are welcome; read
[CONTRIBUTING.md](CONTRIBUTING.md) first. Report security problems privately
as described in [SECURITY.md](SECURITY.md), not in a public issue.

## Website and rule updates

The website at <https://xuancongwen.github.io/sweetdeck/> is `site/`, including the terms per network
(`terms.html`), served by GitHub Pages: the [Pages workflow](.github/workflows/pages.yml)
deploys it whenever something under `site/` lands on master. Its download
links point at the newest published GitHub release, so a release needs no
change there.

Site-stripping rules and filter lists reach installed copies the same way:
`scripts/publish-rules.sh` builds and signs a bundle and commits it to
`site/rules/`, served at <https://xuancongwen.github.io/sweetdeck/rules/>. See [docs/RULES.md](docs/RULES.md).

## Known limitations

* Native child webviews always paint **above** the shell; HTML overlays cannot
  cover them. The app hides the columns while its own dialog is open.
* Selectors for X/Threads/Facebook/LinkedIn/Instagram/TikTok break when the sites ship redesigns. Each
  column exposes `window.__sweetdeck.inspect()` in its devtools to re-tune
  them quickly; see docs/INJECTIONS.md.
* WebKitGTK stores cookies in a plain-text file under the app data dir (Tauri's
  default). Treat `~/.local/share/com.samwen.sweetdeck/` like a browser profile.
* Crossposting relies on each site's composer; a redesign can break a poster
  recipe (see docs/CROSSPOST.md for debugging).
* Instagram and TikTok have no text-only posts: they are offered as targets
  only once a photo or video is attached, and their posters drive the desktop
  sites' upload wizards, the most redesign-prone recipes of the lot.
* Threads, Instagram and TikTok selectors are heuristic (obfuscated class
  names) and need verification against a logged-in session.

## Free and open source

SweetDeck is free, with every feature unlocked: no license keys, no paid
tier, no account. Ready-made builds for macOS, Windows and Linux are on the
[website](https://xuancongwen.github.io/sweetdeck/) and the GitHub releases; the
source is all here under the MIT license.

## Accounts and terms

SweetDeck is a browser. Using a third-party client may violate each network's
terms of service (X: access outside the published interfaces; Facebook: automated
access, modifying the service, one account; LinkedIn §8.2: overlays, framing,
plug-ins; TikTok §3.4: automation; Instagram and Threads: unauthorized or
automated access). You are responsible for your accounts; X has suspended
accounts that used unofficial clients. The clauses per network are listed in
[site/terms.html](site/terms.html).

Sessions live only in WebKit's local data stores under the app's data
directory. SweetDeck has no server and sends nothing about your accounts
anywhere.

## License

[MIT](LICENSE). © 2026 Casa Labs LLC. The bundled EasyList and
EasyPrivacy filter lists are © The EasyList authors, used under CC BY-SA 3.0;
see [src-tauri/adblock/README.md](src-tauri/adblock/README.md). The licences
of every Rust crate and npm package compiled into the app, and of the filter
lists, are collected in
[src-tauri/THIRD-PARTY-NOTICES.md](src-tauri/THIRD-PARTY-NOTICES.md), which
every installer ships next to the app (`scripts/third-party-notices.sh`
regenerates it).
