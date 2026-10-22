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
| Instagram | `https://www.instagram.com/` (desktop site; media-first) | *Create* → the dialog's file input takes the files → *Next*, *Next* → caption typed into *Write a caption…* → *Share* |
| TikTok | `https://www.tiktok.com/upload` (desktop site; media-first, redirects to TikTok Studio) | the uploader's file input takes the video → caption (Draft.js, pre-filled with the file name) replaced → *Post*, once the upload has finished and the button enables |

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

**Media-first sites.** Instagram and TikTok have no text-only posts
(`MediaLimits::required`). They are listed as targets, tagged *media only*,
but start unticked until something is attached; a text-only post to them is
refused by `media::check` before it is queued. Their posters run with the
**desktop** user agent whatever the column uses (`Platform::poster_user_agent`),
because only the desktop sites have an uploader — the mobile pages hand off
to the app. The cookie jar is per profile, so the column's login carries
over. TikTok takes one video per post (photo carousels exist in the app;
`image_bytes` is 0 until the web uploader's photo mode is verified).

Character limits are enforced before queueing (X 280, Threads 500,
Facebook 63 206, LinkedIn 3 000, Instagram 2 200, TikTok 4 000 — adjust
`Platform::char_limit` for X Premium).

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

## The Posts dialog

**🕒 Posts** in the top bar lists every post, newest first, filtered with
**All / Queued / Sent / Failed**. Each card shows the status, when it went
(or will go) out, the text (folded after three lines; click to unfold), the
attachments, and one row per target: platform, the column it posts through
("column removed" if that column is gone — a retry needs it back), the
outcome, the time it finished, a target's own text if it had one, and the
failure reason or a note that a scheduled post went out late. **open
column** on a row scrolls the deck to that column (no post URL is captured:
every site reports success differently, and the post is at the top of the
column anyway).

Actions per card:

* **✎ Edit** (pending posts) reopens the post in Compose — text, per-target
  texts, targets, attachments and time. The original is deleted once the
  edited post is queued; cancelling Compose leaves it as it was.
* **⎘ Post again** does the same for a sent or failed post, without the time
  and without replacing anything. Attachments are copied: each post owns its
  files.
* **↻ Retry** re-sends the failed targets. A target marked **? unconfirmed**
  failed *after* the poster pressed Post (the site never confirmed, or showed
  an error afterwards), so the post may well be there; the dialog asks
  before retrying, since a retry would post it twice.
* **⏹ Cancel** a pending post; **✕ Delete** the record and its media.

The pill on the Posts button counts queued posts, or failed ones in red
until they are retried or deleted.

The tools row:

* **Check targets** is a dry run: for every column, the poster opens the
  site's composer, puts a line of text in it, and stops the moment it would
  press Post. A column that is logged out, or a site whose composer changed,
  shows up here instead of in a failed post later. About a minute per column
  at most; nothing is posted (on Facebook the typed text is discarded with
  the hidden webview).
* **Clear history** removes sent and cancelled posts and their files. Failed
  posts stay. Independently of this, the attachment *files* of sent and
  cancelled posts are deleted 30 days after the post (the names stay in the
  history, marked "files removed after 30 days").
* **Show the poster at work** keeps the poster webview on screen instead of
  parked off-screen — the in-app form of `SWEETDECK_SHOW_POSTER=1`.

A system notification goes out when a post has been through all its
targets: "Posted to X, Threads and LinkedIn", or which targets failed and
why. Scheduled posts go out unattended, so this is how you learn about them
without opening the dialog.

## Drafts and per-target text

Compose keeps a draft: text, per-target texts, ticked targets and the time
survive closing the dialog and quitting the app, until the post is queued.
Attachments do not (their staged copies are discarded on close).

Every target chip has a **✎** that unfolds a textarea for that target's own
text — a shorter version for X, a longer one for LinkedIn. It starts as a
copy of the main text; empty it (or press ✎ again) to go back to the main
text. The character counter speaks for the targets on the main text; a
target with its own text is judged on that and its chip turns red when it
is over the limit. `create_post` receives the overrides as `variants`
(keyed `platform|profile`) and stores each on its `TargetResult.text`; the
poster uses that text for the target.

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
| Instagram | 20, mixed; **required** | 8 MB | — | 1 GB |
| TikTok | 1 video; **required** | — | — | 4 GB (512 MB SweetDeck cap) |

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
   button. On media-first sites (Instagram, TikTok) this happens *before*
   the caption step exists: the files go into the uploader's input first,
   `afterAttach` steps through the wizard (*OK*, *Next*…) until the caption
   editor appears, and the text is typed last.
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
  `src-tauri/injections/poster.js` is stale. Tick **Show the poster at
  work** in the Posts dialog (or run with `SWEETDECK_SHOW_POSTER=1`) and
  use **Check targets** to watch the poster drive the site without posting
  (it stays visible for five seconds after finishing), then fix the recipe
  for that platform.
* Everything the scheduler does is logged at `info` level (`RUST_LOG=info`).
