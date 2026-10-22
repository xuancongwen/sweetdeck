# Architecture

## 1. The embedding problem, and why there is nothing to "bypass"

The brief asked for a way around `X-Frame-Options` / `frame-ancestors` so the
sites can sit side by side. Those headers only govern **framing** — a document
embedded in another document via `<iframe>`. SweetDeck never frames anything.

Tauri v2 exposes the underlying multi-webview capability of wry: a native
`Window` can host several `Webview`s, each an independent WebKit view with its
own navigation stack. Every column is therefore a *top-level* navigation to
`https://x.com/home` (etc.), exactly as in a browser tab. Framing headers do
not apply, CSP is enforced by the site as usual, nothing is proxied or
rewritten, and TLS terminates in WebKit. This is both simpler and safer than
response-header stripping, which Tauri cannot do for remote origins on
WebKitGTK/WKWebView anyway.

```
┌─ native Window "main" ─────────────────────────────────────────────┐
│ ┌─ Webview "shell"  (tauri://localhost → index.html) auto_resize ─┐ │
│ │  top bar + column headers + empty slots (.column__viewport)     │ │
│ │  ┌───────────┐ ┌───────────┐ ┌───────────┐                     │ │
│ │  │ Webview   │ │ Webview   │ │ Webview   │  ← children placed  │ │
│ │  │ col-a1z   │ │ col-b7q   │ │ col-c3k   │    over the slots   │ │
│ │  │ x.com     │ │ threads   │ │ facebook  │                     │ │
│ │  └───────────┘ └───────────┘ └───────────┘                     │ │
│ └─────────────────────────────────────────────────────────────────┘ │
└────────────────────────────────────────────────────────────────────┘
```

Relevant code:

* `src-tauri/src/lib.rs` — `WindowBuilder::new(app, "main")` builds a bare
  window (**`app.windows` is `[]` in `tauri.conf.json`**; a window created from
  config already owns a full-size webview and cannot host children), then
  `window.add_child(...)` for the shell and for each restored column.
* `src-tauri/src/columns.rs::spawn_column` — builds a column webview:
  `WebviewUrl::External(url)`, user agent, document-start script, navigation
  policy, page-load events, profile data store.
* `Cargo.toml` — `tauri = { features = ["unstable"] }` is what unlocks
  `Window::add_child` / `Manager::get_window`.

## 2. Layout: HTML decides, Rust positions

The shell is ordinary HTML/CSS: a horizontally scrolling flex container of
`<section class="column">`, each with a header and an empty
`.column__viewport`. `src/layout.ts` observes resize/scroll, measures every
viewport with `getBoundingClientRect()` (CSS pixels relative to the window's
client area = Tauri's *logical* coordinates) and sends one
`set_column_bounds` IPC per animation frame. Rust applies the bounds through
`src-tauri/src/layer/` and `hide()`s columns that have scrolled fully out of
view.

`layer` exists because the two desktop backends differ:

* **macOS:** Tauri positions child webviews itself; `layer::place` is
  `Webview::set_position` + `set_size`.
* **Linux:** tauri-runtime-wry packs every child webview into the window's
  vertical `GtkBox` and `set_position` / `set_size` are no-ops, which stacks
  the shell and the columns as full-width strips. `layer/linux.rs` moves the
  shell into a `GtkOverlay` that fills the box, hangs a pass-through
  `GtkFixed` above it, and reparents each column and poster webview into that
  fixed on creation (`layer::adopt_child`). Placement is then
  `gtk_fixed_move` + `set_size_request`. `main.rs` also starts WebKit with
  `WEBKIT_DISABLE_DMABUF_RENDERER=1` on Wayland; see the README.

Consequences worth knowing:

* Native views always paint above the shell. HTML modals cannot cover them,
  so `AddColumnDialog` calls `set_columns_visible(false)` while open; Rust
  remembers that flag (`DeckState::columns_hidden`) so layout frames do not
  re-show them.
* Wheel/keyboard events over a column go to that site, not the shell. Deck
  scrolling is available from the deck scrollbar under the top bar
  (`src/scrollbar.ts`: a minimap of the columns with a draggable frame over
  the visible part), a wheel over the top bar or column headers, and
  Shift+←/→. The deck's own WebKit scrollbar is hidden: macOS draws it as an
  overlay that only shows while scrolling, and it sat under the webviews.
* Reordering never recreates a webview; the DOM nodes are re-appended and the
  next layout frame moves the native views.
* Header drag-to-reorder uses pointer capture, not HTML5 drag-and-drop. An
  HTML5 drag starts a *native* drag session, and the column webviews are drop
  targets of their own, so the drop landed in whichever site was under the
  cursor and the shell never saw it. After a `pointerdown` on a header, every
  move/up event reaches the shell regardless of the view under the cursor.
* The drag itself is pure DOM. Native views paint above the shell and cannot
  be made translucent or layered, so a ghost dragged across them would vanish
  behind them. When a drag begins the shell calls `snapshot_column` for every
  column (`WKWebView.takeSnapshot` → JPEG, `snapshot.rs`), puts each picture
  over its viewport and hides the live view (`is-frozen`, honoured by
  `layout.ts`). The dragged column becomes a dashed slot, a `.drag-ghost`
  built from its snapshot follows the pointer, and the other columns slide
  with a FLIP transform. On release the ghost settles into the slot, the
  order is persisted, the live views are shown again and the pictures are
  removed a few frames later. Platforms without a snapshot API get a
  labelled card instead of a picture.

## 3. Security model

| Surface | Grant |
| --- | --- |
| Shell webview (`label: "shell"`, origin `tauri://localhost`) | `capabilities/default.json`: `core:default` + the nine app commands. |
| Column webviews (remote origins) | **No capability.** Tauri refuses IPC from webviews that are not listed in a capability; the sites cannot call `add_column`, read `deck.json`, etc. |
| App commands | Declared in `build.rs` via `AppManifest::commands`, so tauri-build generates `allow-<cmd>` permissions and validates the capability file at compile time. |
| Shell CSP | `default-src 'self'`, no remote scripts, `frame-src 'none'`. |
| Shell prototype | `Object.freeze(Object.prototype)` as a document-start script on the shell webview only (`lib.rs`). Tauri's `app.security.freezePrototype` is off: it would reach every webview, and Facebook's mobile runtime assigns to inherited `Object.prototype` members (`URI.prototype.valueOf`, a module's `exports.constructor`), which throws under a frozen prototype and stalled sign-in. |
| Navigation | `platforms.rs::NavPolicy` — each column may only navigate within its platform's hosts (+ login/redirector/embed hosts, + exact URL prefixes for embedded captcha frames such as reCAPTCHA). Any other `http(s)` URL is blocked and opened in the system browser (`open` crate); non-web schemes (app deep links such as `barcelona://`, which the mobile sites fire on load) are blocked and dropped. The policy runs for iframes too, so a third-party embed on a site (Facebook's `fbsbx.com` pixels, the Google-hosted "Continue with Google" button on the X and LinkedIn login pages) must be a passthrough host or it bounces to the browser on every page load. |
| Injection sources | Compiled into the binary with `include_str!`, or a newer bundle that verified against the public key compiled in (`rules.rs`, docs/RULES.md). The shell only ever sends a *platform id*; script text never crosses IPC. |
| Ad blocking | Filter lists travel the same way and are turned into a WebKit content rule list enforced in the network layer (`adblock.rs`). Lists are never fetched on their own; the shell only sends a boolean. |

## 4. Session persistence

* **Linux (WebKitGTK):** Tauri sets every webview's `data_directory` to the
  app-local-data dir when none is given (`tauri/src/manager/webview.rs`), and
  wry builds a persistent `WebsiteDataManager` there with a text cookie store
  (`<dir>/cookies`). Nothing to configure: logins survive restarts.
* **macOS (WKWebView):** the default persistent `WKWebsiteDataStore`.
* **Profiles:** every new column gets `profile = <column id>`, i.e. its own
  cookie jar; a column with `profile != "default"` gets
  `data_directory(<local-data>/profiles/<name>)` on Linux and
  `data_store_identifier(hash(name))` on macOS ≥ 14, i.e. an isolated cookie
  jar — two X accounts in two columns.

## 5. User agents

Each platform picks the version of its site that lays out best at column
width (`PlatformSpec::user_agent`), relying on the site's own responsive
rules rather than on CSS of ours:

| Platform | Default | Why |
| --- | --- | --- |
| X, Threads, Instagram, TikTok | `Desktop` (macOS Safari) | One responsive app; at ~560 px it already collapses to a single column. The phone version of each is an app wall ("Open in app", App Store links, returning login prompts). |
| Facebook, LinkedIn | `Mobile` (iPhone Safari) | The desktop sites are fixed-width three-pane layouts; only the phone sites re-flow. |

The desktop string claims Safari on a Mac on every OS: that is what the
engine is, and a Linux or Chrome string gets served code paths WebKit may not
have. The "Get the Mac app" style prompts this invites are removed by the
injections (`common.js` plus the per-site cleaners), which cover both layouts.

A column's header button (📱/🖥) switches it. The user agent is fixed when a
webview is built, so `column_action { set_user_agent }` closes the webview
and spawns it again with the same profile; the login carries over. The Add
dialog preselects the platform default (`PlatformInfo::default_user_agent`).

`deck.json` v1 stored the old `desktop` default in every column; loading a
v1 file switches all columns to `mobile` and rewrites it as v2
(`columns.rs::migrate`). v3 removed the Bluesky and Mastodon platforms: the
column list is deserialized entry by entry (`columns.rs::lenient_columns`),
so columns for a platform the build no longer knows are logged and dropped
while the rest of the deck loads. `posts.json` is read the same way.

## 6. IPC commands (`src-tauri/src/commands.rs`)

All commands are `async` so they run on Tauri's thread pool: `add_child`
blocks the caller until the main thread has built the webview, and calling it
*from* the main thread (where sync commands run) would deadlock.

| Command | Purpose |
| --- | --- |
| `get_deck` | persisted layout (`deck.json`) |
| `list_platforms` | catalogue for the dialog |
| `add_column { req }` | platform + render mode → home URL, own profile → spawn webview → persist |
| `remove_column { id }` | close webview → persist |
| `reorder_columns { ids }` | persist new order |
| `set_column_bounds { bounds[] }` | hot path, once per frame |
| `set_columns_visible { visible }` | modal support |
| `column_action { id, action }` | reload / home / back / devtools |
| `set_column_width { width }` | persist slider |
| `snapshot_column { id }` | JPEG of the column (raw bytes) for the drag ghost; empty where unsupported |
| `get_adblock` / `set_adblock { enabled }` | bundled content blocker status / global toggle (docs/ADBLOCK.md) |
| `get_rules` / `refresh_rules` | rule set in force / check the update URL now (docs/RULES.md) |

Rust → shell events: `deck://page-load` `{ id, url, state }` (progress line
and current path in each header). `deck://adblock` carries the content
blocker status (`{ enabled, state, rules, lists, message? }`); `deck://rules`
the rule-set status after every update check.

## 7. Persistence format (`deck.json`)

```json
{
  "version": 3,
  "columnWidth": 420,
  "columns": [
    { "id": "m2k9x1", "platform": "x", "url": "https://x.com/home",
      "title": "X", "profile": "m2k9x1", "userAgent": "mobile" }
  ]
}
```

Written atomically (temp file + rename). A corrupt file is moved aside and the
app starts empty rather than failing to launch. Older versions are migrated in
place on load (see §5 for v1 → v2 → v3).

## 8. Logging in and password managers

Columns are plain `WKWebView` / WebKitGTK views: there is no extension host,
so the 1Password and Bitwarden *browser* extensions never see them. Logging in
relies on the managers' app-level paths; SweetDeck's job is not to break them.

| Path | How it reaches a column | What it depends on |
| --- | --- | --- |
| **1Password Universal Autofill** (macOS) | Finds the focused text field through the Accessibility API and types into it. WebKit exposes form controls as AX elements, so a focused `<input>` in any column qualifies. | 1Password (≥ 8.7.1) verifies the target app's code signature and rejects **ad-hoc** signatures. `tauri dev` binaries and unsigned `tauri build` bundles are ad-hoc; build with `APPLE_SIGNING_IDENTITY` set (or `bundle.macOS.signingIdentity`). Items are linked to the bundle id `com.samwen.sweetdeck`. |
| **System AutoFill** (Apple Passwords; 1Password / Bitwarden as credential providers) | Offered by macOS in Safari and native text fields. Whether it appears inside a `WKWebView` depends on the macOS version (reported to work on macOS 26); nothing to configure on our side. | — |
| **KeePassXC Auto-Type** | Synthesises keystrokes into the focused window and matches on the window title. | The window title is `SweetDeck`; entries need a window association on it. |
| **Copy & paste** (Bitwarden; everything on Linux) | The user pastes into the site's form. | Tauri installs the default macOS **Edit** menu (`Menu::default`), so ⌘V reaches the webview. `common.js` stops the site from cancelling `paste` on credential fields. |

Rules in the injection runtime (`common.js`):

* `hide()` refuses any element that is, or contains, a *credential field*:
  `input[type=password]`, `autocomplete` of `username` / `current-password` /
  `new-password` / `one-time-code`, LinkedIn's `session_key` /
  `session_password`. Heuristic cleaners (app-store links, promo text, heading
  walk-ups) could otherwise swallow a login card together with the "Get the
  app" link rendered next to it.
* A capturing `paste` listener on `document` calls `stopImmediatePropagation`
  for those fields. The site's handlers (React listens on its root container,
  below `document`) never run, and the default insertion proceeds because
  nothing calls `preventDefault`.

Keyboard: the shell binds only ⌘/Ctrl+N, ⌘/Ctrl+Shift+N and Shift+←/→, and
only while the shell webview is focused. A focused column receives every other
key, including ⌘\ (1Password) and the KeePassXC Auto-Type shortcut.

Not supported: Google / Apple SSO popups (`NavPolicy` blocks navigations to
foreign hosts and opens them in the system browser, where the session does not
transfer back) and passkeys (WebKit enables WebAuthn in `WKWebView` only for
apps with the browser public-key-credential entitlement).
