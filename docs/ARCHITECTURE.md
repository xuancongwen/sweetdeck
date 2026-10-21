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
│ │  │ x.com     │ │ bsky.app  │ │ mastodon  │                     │ │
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
`set_column_bounds` IPC per animation frame. Rust applies
`Webview::set_position` + `set_size`, and `hide()`s columns that have scrolled
fully out of view.

Consequences worth knowing:

* Native views always paint above the shell. HTML modals cannot cover them,
  so `AddColumnDialog` calls `set_columns_visible(false)` while open; Rust
  remembers that flag (`DeckState::columns_hidden`) so layout frames do not
  re-show them.
* Wheel/keyboard events over a column go to that site, not the shell. Deck
  scrolling is available from the top bar, column headers, ◀ ▶ buttons and
  Shift+←/→.
* Reordering never recreates a webview; the DOM nodes are re-appended and the
  next layout frame moves the native views.

## 3. Security model

| Surface | Grant |
| --- | --- |
| Shell webview (`label: "shell"`, origin `tauri://localhost`) | `capabilities/default.json`: `core:default` + the nine app commands. |
| Column webviews (remote origins) | **No capability.** Tauri refuses IPC from webviews that are not listed in a capability; the sites cannot call `add_column`, read `deck.json`, etc. |
| App commands | Declared in `build.rs` via `AppManifest::commands`, so tauri-build generates `allow-<cmd>` permissions and validates the capability file at compile time. |
| Shell CSP | `default-src 'self'`, no remote scripts, `frame-src 'none'`. |
| Navigation | `platforms.rs::NavPolicy` — each column may only navigate within its platform's hosts (+ login/redirector hosts, + the Mastodon instance host). Any other `http(s)` URL is blocked and opened in the system browser (`open` crate); non-web schemes (app deep links such as `barcelona://`, which the mobile sites fire on load) are blocked and dropped. |
| Injection sources | Compiled into the binary with `include_str!`. The shell only ever sends a *platform id*; script text never crosses IPC. |
| Ad blocking | Filter lists are compiled in too and turned into a WebKit content rule list enforced in the network layer (`adblock.rs`). No list is fetched at runtime; the shell only sends a boolean. |

## 4. Session persistence

* **Linux (WebKitGTK):** Tauri sets every webview's `data_directory` to the
  app-local-data dir when none is given (`tauri/src/manager/webview.rs`), and
  wry builds a persistent `WebsiteDataManager` there with a text cookie store
  (`<dir>/cookies`). Nothing to configure: logins survive restarts.
* **macOS (WKWebView):** the default persistent `WKWebsiteDataStore`.
* **Profiles:** a column with `profile != "default"` gets
  `data_directory(<local-data>/profiles/<name>)` on Linux and
  `data_store_identifier(hash(name))` on macOS ≥ 14, i.e. an isolated cookie
  jar — two X accounts in two columns.

## 5. User agents

Every column renders the **mobile** version of its site when the site offers
one: `UserAgentKind::Mobile` (iPhone Safari) is the default for new columns
and for poster webviews. A deck column is phone-sized, the phone versions are
lighter and already single-column, and Facebook and LinkedIn in particular
serve a materially different, simpler app to phones. The extra "open in app"
prompts this invites are removed by the injections (`common.js` plus the
per-site cleaners).

`UserAgentKind::Desktop` (macOS Safari) stays selectable per column in the
Add dialog for a site feature that only the desktop version has. The site
rules in `src-tauri/injections/` cover both layouts.

`deck.json` v1 stored the old `desktop` default in every column; loading a
v1 file switches all columns to `mobile` and rewrites it as v2
(`columns.rs::migrate`).

## 6. IPC commands (`src-tauri/src/commands.rs`)

All commands are `async` so they run on Tauri's thread pool: `add_child`
blocks the caller until the main thread has built the webview, and calling it
*from* the main thread (where sync commands run) would deadlock.

| Command | Purpose |
| --- | --- |
| `get_deck` | persisted layout (`deck.json`) |
| `list_platforms` | catalogue for the dialog |
| `add_column { req }` | validate URL/profile → spawn webview → persist |
| `remove_column { id }` | close webview → persist |
| `reorder_columns { ids }` | persist new order |
| `set_column_bounds { bounds[] }` | hot path, once per frame |
| `set_columns_visible { visible }` | modal support |
| `column_action { id, action }` | reload / home / back / devtools / set_nav |
| `set_column_width { width }` | persist slider |
| `get_adblock` / `set_adblock { enabled }` | bundled content blocker status / global toggle (docs/ADBLOCK.md) |

Rust → shell events: `deck://page-load` `{ id, url, state }` (progress line
and current path in each header). `deck://adblock` carries the content
blocker status (`{ enabled, state, rules, lists, message? }`).

## 7. Persistence format (`deck.json`)

```json
{
  "version": 2,
  "columnWidth": 420,
  "columns": [
    { "id": "m2k9x1", "platform": "x", "url": "https://x.com/home",
      "title": "X", "profile": "default", "userAgent": "mobile", "navVisible": false }
  ]
}
```

Written atomically (temp file + rename). A corrupt file is moved aside and the
app starts empty rather than failing to launch. Older versions are migrated in
place on load (see §5 for v1 → v2).
