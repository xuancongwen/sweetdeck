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

## Media

Attach images, GIFs or a video from the Compose dialog (**📎 Add media**, or
drop files anywhere on the window while composing). Accepted formats are the ones every supported
composer takes: JPEG, PNG, WebP, GIF, MP4 and MOV, up to 512 MB per file.

| Platform | Per post | Image | GIF | Video |
| --- | --- | --- | --- | --- |
| X | 4 images, or 1 GIF / video alone | 5 MB | 15 MB | 512 MB |
| Threads | 20, mixed | 8 MB | 8 MB | 1 GB |
| LinkedIn | 20 images, or 1 video alone | 8 MB | — | 512 MB (SweetDeck's cap) |
| Facebook | 10, mixed | 30 MB | — | 1 GB |

The limits live in `Platform::media_limits`; the Compose dialog shows which
selected target a given set of files is too much for, and `create_post`
refuses the post the same way.

How the files get into a composer that never sees a file dialog:

1. Picking a file copies it to `<app local data>/media/<id>.<ext>` right away
   (`stage_media`), so a scheduled post still has its pictures when the
   originals are gone. `posts.json` references the copies; deleting the post
   deletes them, and files no post refers to are swept at startup.
2. Once `poster.js` reports the composer is open with the text in it
   (`status.composer`), Rust streams each file into the page as base64 chunks
   with `Webview::eval` (`__sdPoster.receive` / `finish`). The page has no IPC
   and the sites' CSP would block a custom scheme, so plain script evaluation
   is the one channel that always works. `status.boot` identifies the page
   load; if the intent page redirects after the push, Rust pushes again.
3. The page rebuilds `File` objects, puts them into the composer's own hidden
   `<input type="file">` through a `DataTransfer` and fires `change` (X:
   `[data-testid="fileInput"]`; Threads / LinkedIn: the file input inside the
   dialog or share box). Without an input it dispatches a synthetic drop on
   the editor. LinkedIn's image editor step is dismissed with its *Next*
   button.
4. Post is pressed only once the composer shows a preview per attachment
   (`blob:` / `data:` images or videos inside the composer; X's
   `[data-testid="attachments"]`). If they do not all appear the target fails
   with "the composer shows n of m attachments — not posted" rather than
   sending a text-only post. Timeouts grow with the attachment size so a
   video upload gets the time it needs.

A post may be media only: the text is optional once something is attached.

## Debugging a failing target

* **"not logged in"** — the profile the target uses has no session. Open the
  matching column and log in; the poster shares its cookie jar.
* **"composer not found"**, **"site did not confirm the post"** or **"the
  composer shows n of m attachments"** — a selector in
  `src-tauri/injections/poster.js` is stale. Run the app with
  `SWEETDECK_SHOW_POSTER=1` to watch the poster on screen (it stays visible
  for five seconds after finishing), then fix the recipe for that platform.
* Everything the scheduler does is logged at `info` level (`RUST_LOG=info`).
