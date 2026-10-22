# Crossposting and scheduled posts

SweetDeck can publish one text to several platforms at once, now or at a
chosen time — still without any API key or OAuth app. It does so the way you
would: by opening each platform's own composer in a logged-in session and
pressing its Post button.

## How a post is sent

```
Compose dialog ──create_post──▶ posts.json (pending)
                                     │  scheduler thread (every 15 s, or woken)
                                     ▼
                     for each target: poster webview  ──▶  <intent URL>?text=…
                     (same profile ⇒ same cookies)          site composer opens, pre-filled
                                     │                      poster.js verifies text, clicks Post
                                     ▼
                     Rust polls window.__sdPoster.status via eval_with_callback
                                     │
                                     ▼
                     posts.json (posted / failed per target) → deck://post-update → Posts dialog
```

| Platform | Intent URL used | Post button |
| --- | --- | --- |
| X | `https://x.com/intent/post?text=…` | `[data-testid="tweetButton"]` |
| Threads | `https://www.threads.com/intent/post?text=…` | dialog button labelled *Post* |
| LinkedIn | `https://www.linkedin.com/feed/?shareActive=true&text=…` | `.share-actions__primary-action` or the share-box button labelled *Post* |
| Facebook | `https://www.facebook.com/` (no text intent exists; `sharer.php?u=` only shares a link) | the poster taps *What's on your mind?*, types the text with `insertText`, then clicks the button labelled *Post* |

Why intent URLs wherever they exist: the platforms maintain these entry
points for "share" buttons across the web, and they put the text into the
composer through the site's own state management. Simulating input into
Draft.js / Lexical / TipTap editors is more fragile, so only Facebook does it.
There the poster uses `document.execCommand("insertText")`, which WebKit turns
into the same `beforeinput` events a keyboard produces, and verifies the
editor really contains the text before pressing Post.

The poster webview is a child of the main window parked off-screen, created
with the **same profile** as the column you chose, so it reuses that column's
cookies. It has no IPC capability; Rust reads its status by evaluating
`window.__sdPoster.status` and never trusts anything else from the page.

## Targets

The Compose dialog offers one target per column (each column is its own
login). That is deliberate: a target is a
logged-in session, and columns are where you log in. Add a column, log in,
and it becomes available for posting. Platforms whose `PlatformInfo.crosspost`
is `false` (none today; the flag is for a platform without a poster recipe)
never appear as targets.

Character limits are enforced before queueing (X 280, Threads 500,
Facebook 63 206, LinkedIn 3 000 — adjust `Platform::char_limit` for X Premium).

## Scheduling

* Pick a time in **Schedule for** and press **Schedule**. The post waits in
  `posts.json` (`<app config dir>/posts.json`) with status `pending`.
* A background thread sends it when due; **SweetDeck must be running**. There
  is no server — this is a local client.
* Posts that were due while the app was closed are sent at the next launch
  and their result is marked *(sent late)*. Cancel them from the Posts dialog
  before they go out if that is not what you want.
* Statuses: `pending` → `posting` → `done` | `failed` (any target failed;
  **Retry** re-sends only the failed targets) | `cancelled`.

## Text only (for now)

Intent URLs carry text (and links) but not media. Attaching images means
feeding a `File` into the composer's file input through a `DataTransfer`;
that is a planned follow-up and the plumbing (poster webview + status
polling) already supports it.

## Debugging a failing target

* **"not logged in"** — the profile the target uses has no session. Open the
  matching column and log in; the poster shares its cookie jar.
* **"composer not found"** or **"site did not confirm the post"** — a
  selector in `src-tauri/injections/poster.js` is stale. Run the app with
  `SWEETDECK_SHOW_POSTER=1` to watch the poster on screen (it stays visible
  for five seconds after finishing), then fix the recipe for that platform.
* Everything the scheduler does is logged at `info` level (`RUST_LOG=info`).
