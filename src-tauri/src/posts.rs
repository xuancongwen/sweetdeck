//! Crossposting and scheduled posts — without any platform API.
//!
//! How a post goes out:
//!
//! 1. For each target (platform + profile) a *poster*
//!    webview is created, parked off-screen, with the **same profile** as the
//!    matching column — so it shares the column's logged-in session.
//! 2. It navigates to the platform's *share intent* URL
//!    (`x.com/intent/post?text=…`, `threads.com/intent/post?text=…`,
//!    `linkedin.com/feed/?shareActive=true&text=…`), which opens
//!    the site's own composer pre-filled. Facebook has no text intent, so
//!    its poster starts on the home feed instead (see `poster_url`).
//! 3. `injections/poster.js` (document-start script) waits for the composer
//!    (opening it and typing the text where the URL could not), verifies the
//!    text landed, clicks the site's Post button and records a status in
//!    `window.__sdPoster.status`.
//! 4. Rust polls that status with `Webview::eval_with_callback` (the remote
//!    page has no IPC), records the outcome and closes the poster.
//!
//! Media: intent URLs carry no attachments, so once the poster reports the
//! composer is open Rust streams each file into the page as base64 chunks
//! through `Webview::eval` (`__sdPoster.receive` / `finish`). The page
//! rebuilds `File` objects, hands them to the composer's own file input and
//! only presses Post once the previews are showing. See `media.rs` for the
//! storage and the per-platform rules checked before queueing.
//!
//! Scheduling: `posts.json` holds every post; a scheduler thread sleeps
//! until the earliest queued post is due (or until `PostStore::wake` nudges
//! it) and claims whatever is due. With nothing queued it does not wake at all.
//! Overdue posts (e.g. the app was closed at the scheduled time) are sent at
//! the next launch and flagged as late in their result message.
//!
//! Sending: the scheduler does not post itself. Each claimed post's targets
//! go to a queue per platform, each drained by its own worker thread
//! (`enqueue` / `run_target`). So the X, Facebook and TikTok posters run side
//! by side, while two targets on the same platform — a second profile of the
//! same post, or the next post due — wait their turn: one composer per site
//! at a time, in scheduled order. The last target to finish settles the post.
//!
//! Links and deleting: when a target posts, the poster reads the new post's
//! address out of the site's own "create" response (`TargetResult::url`).
//! "Delete from sites" (`remove_published`) queues a removal per target on
//! the same per-platform queues; a hidden *remover* webview opens that
//! address in the posting profile and goes through the site's own ⋯ →
//! Delete → confirm (`injections/remover.js`). Removals on one site are
//! spaced out (`REMOVAL_GAP`): a burst of deletes looks automated.

use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Read,
    path::PathBuf,
    sync::{
        mpsc::{self, RecvTimeoutError, Sender},
        Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::{
    webview::{Webview, WebviewBuilder},
    AppHandle, Emitter, EventTarget, LogicalPosition, LogicalSize, Manager, Runtime, Url, WebviewUrl,
};
use tauri_plugin_notification::NotificationExt;

use crate::{
    adblock, layer,
    columns::{apply_profile, main_window, new_column_id, DeckError, SHELL_WEBVIEW},
    injection,
    media::{self, MediaAttachment},
    platforms::{poster_url, NavPolicy, Platform, UserAgentKind},
    rules,
};

const POSTS_FILE: &str = "posts.json";
/// Longest the scheduler sleeps while a post is queued. The wait is on a
/// monotonic clock that does not advance while the machine sleeps, so a post
/// due during a long sleep still goes out within a minute of waking.
const SCHEDULER_MAX_WAIT: Duration = Duration::from_secs(60);
const POST_TIMEOUT: Duration = Duration::from_secs(75);
/// Extra patience per megabyte of attachments: transfer into the page plus
/// the site's own upload, which for video is the slow part.
const MEDIA_TIMEOUT_PER_MB: Duration = Duration::from_secs(3);
const MAX_POST_TIMEOUT: Duration = Duration::from_secs(45 * 60);
/// Raw bytes per `eval`; base64 makes the script ~1.4 MB, which WebKit
/// handles without a hitch while keeping the main-thread hops reasonable.
const MEDIA_CHUNK: usize = 1024 * 1024;
const POLL_INTERVAL: Duration = Duration::from_millis(700);
const PARKED: LogicalPosition<f64> = LogicalPosition { x: -10_000.0, y: 0.0 };
pub const POST_UPDATE_EVENT: &str = "deck://post-update";
pub const TARGET_CHECK_EVENT: &str = "deck://target-check";
/// Longest a remover may take: load the post, open its menu, confirm.
const REMOVE_TIMEOUT: Duration = Duration::from_secs(90);
/// Pause after each removal on a site before the next one there, plus up to
/// `REMOVAL_JITTER` more, so a bulk delete does not fire as a burst.
const REMOVAL_GAP: Duration = Duration::from_secs(6);
const REMOVAL_JITTER_MS: u64 = 6_000;
/// Attachments of sent and cancelled posts are deleted after this long; the
/// post itself stays in the history.
const MEDIA_RETENTION: Duration = Duration::from_secs(30 * 24 * 3600);

// ----------------------------------------------------------------- data model

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PostTarget {
    pub platform: Platform,
    pub profile: String,
    #[serde(default)]
    pub user_agent: UserAgentKind,
}

impl PostTarget {
    /// `platform|profile`, as the shell keys targets too (`targetKey` in
    /// src/compose.ts), so per-target text variants can be matched up.
    pub fn key(&self) -> String {
        format!("{}|{}", self.platform.id(), self.profile)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TargetState {
    Pending,
    Posting,
    Posted,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetResult {
    pub target: PostTarget,
    pub state: TargetState,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub finished_at: Option<i64>,
    /// Failed *after* Post was pressed (the site never confirmed): the post
    /// may well be out. The shell asks before retrying such a target.
    #[serde(default)]
    pub uncertain: bool,
    /// This target's own text, when it differs from the post's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// The published post's address, when the poster could identify it.
    /// Only addresses on the platform's own hosts are kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// "Delete from sites": where removing the published post stands.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removal: Option<Removal>,
}

impl TargetResult {
    pub fn text<'a>(&'a self, post_text: &'a str) -> &'a str {
        self.text.as_deref().unwrap_or(post_text)
    }

    /// A removal of this target is waiting or running.
    fn removing(&self) -> bool {
        matches!(self.removal.as_ref().map(|r| r.state), Some(RemovalState::Queued | RemovalState::Deleting))
    }

    /// Why this target cannot be deleted from its site, or `None` if it can.
    fn removal_blocker(&self) -> Option<&'static str> {
        if self.state != TargetState::Posted {
            return Some("it was not posted");
        }
        if self.url.is_none() {
            return Some("SweetDeck did not catch the post's address when it went out");
        }
        if !self.target.platform.supports_removal() {
            return Some("deleting is not supported on this site yet");
        }
        match self.removal.as_ref().map(|r| r.state) {
            Some(RemovalState::Queued | RemovalState::Deleting) => Some("it is being deleted already"),
            Some(RemovalState::Deleted) => Some("it is deleted already"),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RemovalState {
    /// Waiting in its platform's queue.
    Queued,
    Deleting,
    Deleted,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Removal {
    pub state: RemovalState,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub finished_at: Option<i64>,
    /// Failed *after* the delete was confirmed: the post may be gone.
    #[serde(default)]
    pub uncertain: bool,
}

/// One target of one post, as the shell names it for "Delete from sites".
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetRef {
    pub post_id: String,
    pub index: usize,
}

/// Outcome of a dry run of deleting one target ("Test delete").
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemovalCheck {
    pub post_id: String,
    pub index: usize,
    pub ok: bool,
    pub message: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PostStatus {
    Pending,
    Posting,
    Done,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledPost {
    pub id: String,
    pub text: String,
    /// Unix epoch milliseconds.
    pub scheduled_at: i64,
    pub created_at: i64,
    pub status: PostStatus,
    pub results: Vec<TargetResult>,
    /// Attachments, in the order they go into the composer.
    #[serde(default)]
    pub media: Vec<MediaAttachment>,
    /// The attachment files were deleted after [`MEDIA_RETENTION`]; `media`
    /// keeps their names for the history.
    #[serde(default)]
    pub media_pruned: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewPost {
    pub text: String,
    pub targets: Vec<PostTarget>,
    /// `None` → post now.
    pub scheduled_at: Option<i64>,
    /// Files previously staged with `stage_media`.
    #[serde(default)]
    pub media: Vec<MediaAttachment>,
    /// Per-target text, keyed like [`PostTarget::key`]; targets not listed
    /// (or listed with the post's own text) use `text`.
    #[serde(default)]
    pub variants: HashMap<String, String>,
}

/// Outcome of a dry run against one target ("Check targets").
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetCheck {
    pub target: PostTarget,
    /// `checking`, `ok` or `failed`.
    pub state: &'static str,
    pub message: String,
}

/// Managed state.
#[derive(Default)]
pub struct PostStore {
    pub posts: Mutex<Vec<ScheduledPost>>,
    wake: Mutex<Option<Sender<()>>>,
    /// One poster queue per platform, started on first use (see `enqueue`).
    queues: Mutex<HashMap<Platform, Sender<Job>>>,
}

/// Work waiting in a platform's queue: one target of one post, or one
/// target of a dry run. Both open that platform's composer, so both take
/// turns on the same queue.
enum Job {
    Post {
        post_id: String,
        /// Index into `ScheduledPost::results`.
        idx: usize,
        /// The post was overdue when it was claimed; its results say so.
        late: bool,
    },
    Check {
        target: PostTarget,
        /// Position in the caller's list, so results come back in order.
        order: usize,
        done: Sender<(usize, TargetCheck)>,
    },
    /// Delete one published target from its site.
    Remove { post_id: String, idx: usize },
    /// Dry run of `Remove`: stops before the site's final confirmation.
    RemoveCheck {
        post_id: String,
        idx: usize,
        order: usize,
        done: Sender<(usize, RemovalCheck)>,
    },
}

impl PostStore {
    /// Nudge the scheduler thread so a "post now" doesn't wait for the next tick.
    pub fn wake(&self) {
        if let Some(tx) = self.wake.lock().ok().and_then(|w| w.clone()) {
            let _ = tx.send(());
        }
    }
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------- persistence

fn posts_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, DeckError> {
    let dir = app.path().app_config_dir()?;
    fs::create_dir_all(&dir)?;
    Ok(dir.join(POSTS_FILE))
}

pub fn load_posts<R: Runtime>(app: &AppHandle<R>) -> Vec<ScheduledPost> {
    let Ok(path) = posts_path(app) else { return Vec::new() };
    let Ok(raw) = fs::read_to_string(&path) else { return Vec::new() };
    // One entry at a time: a post aimed at a platform SweetDeck no longer
    // knows (Bluesky, Mastodon) is dropped with a log line instead of making
    // the whole history unreadable.
    match serde_json::from_str::<Vec<serde_json::Value>>(&raw) {
        Ok(raw) => {
            let mut posts: Vec<ScheduledPost> = raw
                .into_iter()
                .filter_map(|v| match serde_json::from_value::<ScheduledPost>(v) {
                    Ok(p) => Some(p),
                    Err(e) => {
                        log::warn!("dropping unreadable post from posts.json: {e}");
                        None
                    }
                })
                .collect();
            // A removal cut short by quitting may or may not have gone
            // through; never re-run it unasked.
            for r in posts.iter_mut().flat_map(|p| p.results.iter_mut()).filter(|r| r.removing()) {
                let was_deleting = r.removal.as_ref().is_some_and(|x| x.state == RemovalState::Deleting);
                r.removal = Some(Removal {
                    state: RemovalState::Failed,
                    message: "interrupted: SweetDeck was closed before the delete finished".into(),
                    finished_at: Some(now_ms()),
                    uncertain: was_deleting,
                });
            }
            // A crash mid-post leaves `posting` states behind; make them retryable.
            for p in posts.iter_mut().filter(|p| p.status == PostStatus::Posting) {
                p.status = PostStatus::Pending;
                for r in p.results.iter_mut().filter(|r| r.state == TargetState::Posting) {
                    r.state = TargetState::Pending;
                }
            }
            posts
        }
        Err(e) => {
            log::error!("posts.json is unreadable ({e}); moving it aside");
            let _ = fs::rename(&path, path.with_extension("json.broken"));
            Vec::new()
        }
    }
}

fn save_posts<R: Runtime>(app: &AppHandle<R>, posts: &[ScheduledPost]) -> Result<(), DeckError> {
    let path = posts_path(app)?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(posts)?)?;
    fs::rename(tmp, path)?;
    Ok(())
}

/// Run `f` on the store, persist, and notify the shell about `notify_id`.
fn mutate<R: Runtime, T>(
    app: &AppHandle<R>,
    f: impl FnOnce(&mut Vec<ScheduledPost>) -> Result<T, String>,
    notify_id: Option<&str>,
) -> Result<T, String> {
    let store = app.state::<PostStore>();
    let (out, snapshot, changed) = {
        let mut posts = store.posts.lock().map_err(|e| e.to_string())?;
        let out = f(&mut posts)?;
        let changed = notify_id.and_then(|id| posts.iter().find(|p| p.id == id).cloned());
        (out, posts.clone(), changed)
    };
    save_posts(app, &snapshot).map_err(|e| e.to_string())?;
    if let Some(post) = changed {
        let _ = app.emit_to(EventTarget::webview(SHELL_WEBVIEW), POST_UPDATE_EVENT, post);
    }
    Ok(out)
}

// ------------------------------------------------------------------ commands

pub fn create<R: Runtime>(app: &AppHandle<R>, req: NewPost) -> Result<ScheduledPost, String> {
    let text = req.text.trim().to_string();
    let mut attachments = req.media;
    if text.is_empty() && attachments.is_empty() {
        return Err("the post is empty".into());
    }
    if req.targets.is_empty() {
        return Err("pick at least one target".into());
    }
    let mut ids = HashSet::new();
    for m in attachments.iter_mut() {
        if !ids.insert(m.id.clone()) {
            return Err(format!("`{}` is attached twice", m.name));
        }
        media::verify(app, m)?;
    }

    let mut seen = std::collections::HashSet::new();
    let mut results = Vec::new();
    for t in req.targets {
        if !seen.insert(t.key()) {
            continue;
        }
        if !t.platform.supports_crosspost() {
            return Err(format!(
                "{} columns cannot be posted to: {}",
                t.platform.spec().name,
                poster_url(t.platform, "").err().unwrap_or_default()
            ));
        }
        let variant = req
            .variants
            .get(&t.key())
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty() && *v != text);
        let own = variant.as_deref().unwrap_or(&text);
        if own.is_empty() && attachments.is_empty() {
            return Err(format!("the post for {} is empty", t.platform.spec().name));
        }
        let len = own.chars().count();
        let limit = t.platform.char_limit();
        if len > limit {
            return Err(format!(
                "{} allows {limit} characters; this post has {len}",
                t.platform.spec().name
            ));
        }
        media::check(t.platform, &attachments)?;
        results.push(TargetResult {
            target: t,
            state: TargetState::Pending,
            message: String::new(),
            finished_at: None,
            uncertain: false,
            text: variant,
            url: None,
            removal: None,
        });
    }

    let now = now_ms();
    let scheduled_at = match req.scheduled_at {
        Some(ts) if ts < now - 60_000 => return Err("the scheduled time is in the past".into()),
        Some(ts) => ts,
        None => now,
    };

    let post = ScheduledPost {
        id: new_column_id(),
        text,
        scheduled_at,
        created_at: now,
        status: PostStatus::Pending,
        results,
        media: attachments,
        media_pruned: false,
    };
    let id = post.id.clone();
    let created = mutate(
        app,
        |posts| {
            posts.push(post.clone());
            Ok(post)
        },
        Some(&id),
    )?;
    app.state::<PostStore>().wake();
    Ok(created)
}

pub fn cancel<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<(), String> {
    mutate(
        app,
        |posts| {
            let p = posts.iter_mut().find(|p| p.id == id).ok_or("unknown post")?;
            if p.status != PostStatus::Pending {
                return Err("only pending posts can be cancelled".into());
            }
            p.status = PostStatus::Cancelled;
            Ok(())
        },
        Some(id),
    )
}

pub fn retry<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<(), String> {
    mutate(
        app,
        |posts| {
            let p = posts.iter_mut().find(|p| p.id == id).ok_or("unknown post")?;
            if matches!(p.status, PostStatus::Posting | PostStatus::Pending) {
                return Err("post is already queued".into());
            }
            for r in p.results.iter_mut().filter(|r| r.state != TargetState::Posted) {
                r.state = TargetState::Pending;
                r.message.clear();
                r.finished_at = None;
                r.uncertain = false;
                r.url = None;
                r.removal = None;
            }
            p.status = PostStatus::Pending;
            p.scheduled_at = now_ms();
            Ok(())
        },
        Some(id),
    )?;
    app.state::<PostStore>().wake();
    Ok(())
}

pub fn delete<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<(), String> {
    let removed: Vec<MediaAttachment> = mutate(
        app,
        |posts| {
            if posts
                .iter()
                .any(|p| p.id == id && p.status == PostStatus::Posting)
            {
                return Err("post is being sent right now".into());
            }
            if posts.iter().any(|p| p.id == id && p.results.iter().any(TargetResult::removing)) {
                return Err("post is being deleted from its sites right now".into());
            }
            let media = posts
                .iter()
                .find(|p| p.id == id)
                .map(|p| p.media.clone())
                .unwrap_or_default();
            posts.retain(|p| p.id != id);
            Ok(media)
        },
        None,
    )?;
    for m in &removed {
        media::remove(app, m);
    }
    // The shell re-fetches on a delete; send a tombstone so it knows.
    let _ = app.emit_to(
        EventTarget::webview(SHELL_WEBVIEW),
        POST_UPDATE_EVENT,
        serde_json::json!({ "id": id, "deleted": true }),
    );
    Ok(())
}

/// Removes every sent, failed or cancelled post (and its files). Queued
/// posts stay. Returns how many went.
pub fn clear_history<R: Runtime>(app: &AppHandle<R>) -> Result<usize, String> {
    let gone: Vec<ScheduledPost> = mutate(
        app,
        |posts| {
            let (gone, kept): (Vec<_>, Vec<_>) = posts
                .drain(..)
                .partition(|p| {
                    !matches!(p.status, PostStatus::Pending | PostStatus::Posting)
                        && !p.results.iter().any(TargetResult::removing)
                });
            *posts = kept;
            Ok(gone)
        },
        None,
    )?;
    for p in &gone {
        for m in &p.media {
            media::remove(app, m);
        }
        let _ = app.emit_to(
            EventTarget::webview(SHELL_WEBVIEW),
            POST_UPDATE_EVENT,
            serde_json::json!({ "id": p.id, "deleted": true }),
        );
    }
    Ok(gone.len())
}

/// Deletes the attachment files of sent and cancelled posts older than
/// [`MEDIA_RETENTION`]. The posts stay, with their attachment names, so the
/// history still says what went out; only the bytes go.
fn prune_media<R: Runtime>(app: &AppHandle<R>, posts: &mut [ScheduledPost]) {
    let cutoff = now_ms() - MEDIA_RETENTION.as_millis() as i64;
    let mut pruned = 0;
    for p in posts.iter_mut().filter(|p| {
        !p.media_pruned
            && !p.media.is_empty()
            && p.scheduled_at < cutoff
            && matches!(p.status, PostStatus::Done | PostStatus::Cancelled)
    }) {
        for m in &p.media {
            media::remove(app, m);
        }
        p.media_pruned = true;
        pruned += 1;
    }
    if pruned > 0 {
        log::info!("removed the attachments of {pruned} post(s) older than 30 days");
        if let Err(e) = save_posts(app, posts) {
            log::warn!("saving posts.json after pruning failed: {e}");
        }
    }
}

/// Dry run against each target: the poster goes as far as the moment it
/// would press Post and stops. The checks go through the same per-platform
/// queues as real posts, so a check never opens a second composer on a site
/// that is posting right now; it waits its turn instead. Progress goes out as
/// `deck://target-check` events; the full list comes back at the end, in the
/// order asked.
pub fn check_targets<R: Runtime>(app: &AppHandle<R>, targets: Vec<PostTarget>) -> Vec<TargetCheck> {
    let (tx, rx) = mpsc::channel();
    let mut asked = 0;
    for (order, target) in dedup_targets(targets).into_iter().enumerate() {
        let platform = target.platform;
        enqueue(app, platform, Job::Check { target, order, done: tx.clone() });
        asked += 1;
    }
    drop(tx);
    // Ends early only if a worker died mid-check (its sender is dropped).
    let mut out: Vec<(usize, TargetCheck)> = rx.iter().take(asked).collect();
    out.sort_by_key(|(order, _)| *order);
    out.into_iter().map(|(_, c)| c).collect()
}

/// First occurrence of each `platform|profile`, in the order given.
fn dedup_targets(targets: Vec<PostTarget>) -> Vec<PostTarget> {
    let mut seen = HashSet::new();
    targets.into_iter().filter(|t| seen.insert(t.key())).collect()
}

fn run_check<R: Runtime>(app: &AppHandle<R>, target: PostTarget) -> TargetCheck {
    const TEXT: &str = "SweetDeck is checking that it can reach this composer. Nothing is posted.";
    let emit = |check: &TargetCheck| {
        let _ = app.emit_to(EventTarget::webview(SHELL_WEBVIEW), TARGET_CHECK_EVENT, check.clone());
    };
    let mut check = TargetCheck { target, state: "checking", message: String::new() };
    emit(&check);
    let outcome = post_to_target(app, TEXT, &[], &check.target, true);
    log::info!("check {} ({}): {:?}", check.target.platform.spec().name, check.target.profile, outcome);
    match outcome {
        Ok(posted) => {
            check.state = "ok";
            check.message = posted.message;
        }
        Err(f) => {
            check.state = "failed";
            check.message = f.message;
        }
    }
    emit(&check);
    check
}

// --------------------------------------------------------- deleting from sites

/// "Delete from sites": queues the removal of each named target on its
/// platform's queue. Refuses the whole request, before queueing anything, if
/// any target cannot be deleted (not posted, no address, already deleted or
/// being deleted). Returns how many removals were queued.
pub fn remove_published<R: Runtime>(app: &AppHandle<R>, refs: Vec<TargetRef>) -> Result<usize, String> {
    let refs = dedup_refs(refs);
    if refs.is_empty() {
        return Err("nothing selected".into());
    }
    let queued: Vec<(Platform, String, usize)> = mutate(
        app,
        |posts| {
            let mut out = Vec::new();
            for r in &refs {
                let (_, result) = find_target(posts, r)?;
                if let Some(why) = result.removal_blocker() {
                    return Err(format!("{} cannot be deleted: {why}", result.target.platform.spec().name));
                }
            }
            for r in &refs {
                let p = posts.iter_mut().find(|p| p.id == r.post_id).ok_or("unknown post")?;
                let result = p.results.get_mut(r.index).ok_or("unknown target")?;
                result.removal = Some(Removal {
                    state: RemovalState::Queued,
                    message: String::new(),
                    finished_at: None,
                    uncertain: false,
                });
                out.push((result.target.platform, r.post_id.clone(), r.index));
            }
            Ok(out)
        },
        None,
    )?;
    let ids: HashSet<&str> = queued.iter().map(|(_, id, _)| id.as_str()).collect();
    for id in ids {
        if let Some(post) = snapshot(app, id) {
            let _ = app.emit_to(EventTarget::webview(SHELL_WEBVIEW), POST_UPDATE_EVENT, post);
        }
    }
    for (platform, post_id, idx) in &queued {
        enqueue(app, *platform, Job::Remove { post_id: post_id.clone(), idx: *idx });
    }
    Ok(queued.len())
}

/// Dry run of "Delete from sites": for each target, opens the post and its
/// menu, finds Delete, and stops. Waits its turn on the platform queues like
/// a real removal (but without the pause after it). Results in the order asked.
pub fn check_removals<R: Runtime>(app: &AppHandle<R>, refs: Vec<TargetRef>) -> Result<Vec<RemovalCheck>, String> {
    let refs = dedup_refs(refs);
    let platforms: Vec<Platform> = {
        let store = app.state::<PostStore>();
        let posts = store.posts.lock().map_err(|e| e.to_string())?;
        refs.iter()
            .map(|r| find_target(&posts, r).map(|(_, t)| t.target.platform))
            .collect::<Result<_, _>>()?
    };
    let (tx, rx) = mpsc::channel();
    for (order, (r, platform)) in refs.into_iter().zip(platforms).enumerate() {
        enqueue(app, platform, Job::RemoveCheck { post_id: r.post_id, idx: r.index, order, done: tx.clone() });
    }
    drop(tx);
    let mut out: Vec<(usize, RemovalCheck)> = rx.iter().collect();
    out.sort_by_key(|(order, _)| *order);
    Ok(out.into_iter().map(|(_, c)| c).collect())
}

/// Opens the published post in the default browser. The address comes from
/// the store, never from the shell, and was checked against the platform's
/// hosts when it was captured.
pub fn open_link<R: Runtime>(app: &AppHandle<R>, r: TargetRef) -> Result<(), String> {
    let url = {
        let store = app.state::<PostStore>();
        let posts = store.posts.lock().map_err(|e| e.to_string())?;
        let (_, t) = find_target(&posts, &r)?;
        t.url.clone().ok_or("no link was captured for this post")?
    };
    open::that_detached(url).map_err(|e| e.to_string())
}

fn dedup_refs(refs: Vec<TargetRef>) -> Vec<TargetRef> {
    let mut seen = HashSet::new();
    refs.into_iter().filter(|r| seen.insert((r.post_id.clone(), r.index))).collect()
}

fn find_target<'a>(posts: &'a [ScheduledPost], r: &TargetRef) -> Result<(&'a ScheduledPost, &'a TargetResult), String> {
    let p = posts.iter().find(|p| p.id == r.post_id).ok_or("unknown post")?;
    let t = p.results.get(r.index).ok_or("unknown target")?;
    Ok((p, t))
}

/// Runs one queued removal and records the outcome.
fn run_removal<R: Runtime>(app: &AppHandle<R>, id: &str, idx: usize) {
    let Some(post) = snapshot(app, id) else { return };
    let Some(result) = post.results.get(idx).cloned() else { return };
    if result.removal.as_ref().map(|r| r.state) != Some(RemovalState::Queued) {
        return;
    }
    let Some(url) = result.url.clone() else { return };
    let set_removal = |removal: Removal| {
        let _ = mutate(
            app,
            |posts| {
                if let Some(r) = posts.iter_mut().find(|p| p.id == id).and_then(|p| p.results.get_mut(idx)) {
                    r.removal = Some(removal);
                }
                Ok(())
            },
            Some(id),
        );
    };
    set_removal(Removal { state: RemovalState::Deleting, message: String::new(), finished_at: None, uncertain: false });
    let outcome = remove_from_site(app, &result.target, &url, result.text(&post.text), false);
    log::info!("remove {id} → {} ({}): {:?}", result.target.platform.spec().name, result.target.profile, outcome);
    set_removal(match outcome {
        Ok(message) => Removal { state: RemovalState::Deleted, message, finished_at: Some(now_ms()), uncertain: false },
        Err(f) => Removal { state: RemovalState::Failed, message: f.message, finished_at: Some(now_ms()), uncertain: f.clicked },
    });
}

fn run_removal_check<R: Runtime>(app: &AppHandle<R>, id: &str, idx: usize) -> RemovalCheck {
    let fail = |message: &str| RemovalCheck { post_id: id.into(), index: idx, ok: false, message: message.into() };
    let Some(post) = snapshot(app, id) else { return fail("unknown post") };
    let Some(result) = post.results.get(idx) else { return fail("unknown target") };
    if let Some(why) = result.removal_blocker() {
        return fail(why);
    }
    let Some(url) = result.url.as_deref() else { return fail("no link") };
    match remove_from_site(app, &result.target, url, result.text(&post.text), true) {
        Ok(message) => RemovalCheck { post_id: id.into(), index: idx, ok: true, message },
        Err(f) => fail(&f.message),
    }
}

/// Pause after a removal so deletes on one site are spread out.
fn removal_pause() {
    let jitter = (now_ms().unsigned_abs() * 7919) % REMOVAL_JITTER_MS;
    std::thread::sleep(REMOVAL_GAP + Duration::from_millis(jitter));
}

// ----------------------------------------------------------------- scheduler

pub fn start_scheduler<R: Runtime>(app: AppHandle<R>) {
    let (tx, rx) = mpsc::channel::<()>();
    {
        let store = app.state::<PostStore>();
        let mut posts = load_posts(&app);
        prune_media(&app, &mut posts);
        // Files no post refers to are leftovers of an abandoned Compose
        // dialog (or a crash between staging and queueing).
        let keep: HashSet<String> = posts
            .iter()
            .filter(|p| !p.media_pruned)
            .flat_map(|p| p.media.iter().map(|m| m.file.clone()))
            .collect();
        media::sweep(&app, &keep);
        *store.posts.lock().unwrap() = posts;
        *store.wake.lock().unwrap() = Some(tx);
    }

    std::thread::Builder::new()
        .name("sweetdeck-scheduler".into())
        .spawn(move || loop {
            let woken = match time_until_due(&app) {
                Some(wait) => rx.recv_timeout(wait.min(SCHEDULER_MAX_WAIT)),
                // Nothing queued: sleep until a post is created or retried.
                None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
            };
            if let Err(RecvTimeoutError::Disconnected) = woken {
                break;
            }
            while let Some(id) = claim_due(&app) {
                dispatch_post(&app, &id);
            }
        })
        .expect("failed to start the scheduler thread");
}

/// How long until the earliest queued post is due (zero when overdue);
/// `None` with nothing queued.
fn time_until_due<R: Runtime>(app: &AppHandle<R>) -> Option<Duration> {
    let store = app.state::<PostStore>();
    let posts = store.posts.lock().ok()?;
    let next = posts
        .iter()
        .filter(|p| p.status == PostStatus::Pending)
        .map(|p| p.scheduled_at)
        .min()?;
    Some(Duration::from_millis(next.saturating_sub(now_ms()).max(0) as u64))
}

/// Marks the earliest due pending post as `posting` and returns its id.
fn claim_due<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    let now = now_ms();
    let is_due = |p: &ScheduledPost| p.status == PostStatus::Pending && p.scheduled_at <= now;
    // Peek first: `mutate` rewrites posts.json, which is pointless when
    // nothing is due (and used to happen on every tick).
    if !app.state::<PostStore>().posts.lock().ok()?.iter().any(is_due) {
        return None;
    }
    let claimed: Option<String> = mutate(
        app,
        |posts| {
            let due = posts
                .iter_mut()
                .filter(|p| is_due(p))
                .min_by_key(|p| p.scheduled_at);
            Ok(due.map(|p| {
                p.status = PostStatus::Posting;
                p.id.clone()
            }))
        },
        None,
    )
    .ok()
    .flatten();

    if let Some(post) = claimed.as_deref().and_then(|id| snapshot(app, id)) {
        // `mutate` only notifies for a known id; announce the claim now.
        let _ = app.emit_to(EventTarget::webview(SHELL_WEBVIEW), POST_UPDATE_EVENT, post);
    }
    claimed
}

fn snapshot<R: Runtime>(app: &AppHandle<R>, id: &str) -> Option<ScheduledPost> {
    app.state::<PostStore>()
        .posts
        .lock()
        .ok()
        .and_then(|ps| ps.iter().find(|p| p.id == id).cloned())
}

// ------------------------------------------------------------ per-platform queues

/// Hands every pending target of a claimed post to its platform's queue.
/// Platforms post in parallel, but a platform never runs two posters at
/// once: a second target on X waits until the first is through, while the
/// Facebook and TikTok posters carry on alongside.
fn dispatch_post<R: Runtime>(app: &AppHandle<R>, id: &str) {
    let Some(post) = snapshot(app, id) else { return };
    let late = now_ms() - post.scheduled_at > 5 * 60_000;
    let mut queued = 0;
    for (idx, result) in post.results.iter().enumerate() {
        if result.state != TargetState::Pending {
            continue;
        }
        enqueue(app, result.target.platform, Job::Post { post_id: id.to_string(), idx, late });
        queued += 1;
    }
    if queued == 0 {
        // Nothing left to send (a retry of a post whose targets all made it
        // the first time round): settle it right away.
        let settled = mutate(
            app,
            |posts| {
                let p = posts.iter_mut().find(|p| p.id == id).ok_or("unknown post")?;
                Ok(settle(p).then(|| p.clone()))
            },
            Some(id),
        );
        if let Ok(Some(post)) = settled {
            notify_outcome(app, &post);
        }
    }
}

/// Puts a job on its platform's queue, starting that platform's worker
/// thread the first time round. Workers live for the rest of the run and
/// take jobs strictly in the order they were queued.
fn enqueue<R: Runtime>(app: &AppHandle<R>, platform: Platform, job: Job) {
    let store = app.state::<PostStore>();
    let mut queues = store.queues.lock().unwrap_or_else(|e| e.into_inner());
    let tx = queues.entry(platform).or_insert_with(|| spawn_worker(app.clone(), platform));
    if let Err(mpsc::SendError(job)) = tx.send(job) {
        // The worker is gone (a panic inside a poster); start a fresh one.
        log::warn!("the {} poster thread died; restarting it", platform.spec().name);
        let tx = spawn_worker(app.clone(), platform);
        let _ = tx.send(job);
        queues.insert(platform, tx);
    }
}

fn spawn_worker<R: Runtime>(app: AppHandle<R>, platform: Platform) -> Sender<Job> {
    let (tx, rx) = mpsc::channel::<Job>();
    std::thread::Builder::new()
        .name(format!("sweetdeck-post-{}", platform.id()))
        .spawn(move || {
            for job in rx {
                match job {
                    Job::Post { post_id, idx, late } => run_target(&app, &post_id, idx, late),
                    Job::Check { target, order, done } => {
                        let _ = done.send((order, run_check(&app, target)));
                    }
                    Job::Remove { post_id, idx } => {
                        run_removal(&app, &post_id, idx);
                        removal_pause();
                    }
                    Job::RemoveCheck { post_id, idx, order, done } => {
                        let _ = done.send((order, run_removal_check(&app, &post_id, idx)));
                    }
                }
            }
        })
        .expect("failed to start a poster thread");
    tx
}

/// Sends one queued target, then settles the post if that was its last one.
fn run_target<R: Runtime>(app: &AppHandle<R>, id: &str, idx: usize, late: bool) {
    let Some(post) = snapshot(app, id) else { return };
    let Some(result) = post.results.get(idx) else { return };
    if post.status != PostStatus::Posting || result.state != TargetState::Pending {
        // Reset or removed while it waited in the queue; nothing to send.
        return;
    }
    let _ = mutate(
        app,
        |posts| {
            if let Some(r) = posts.iter_mut().find(|p| p.id == id).and_then(|p| p.results.get_mut(idx)) {
                r.state = TargetState::Posting;
            }
            Ok(())
        },
        Some(id),
    );

    let outcome = post_to_target(app, result.text(&post.text), &post.media, &result.target, false);
    log::info!(
        "post {id} → {} ({}): {:?}",
        result.target.platform.spec().name,
        result.target.profile,
        outcome
    );

    let settled = mutate(
        app,
        |posts| {
            let p = posts.iter_mut().find(|p| p.id == id).ok_or("unknown post")?;
            if let Some(r) = p.results.get_mut(idx) {
                r.finished_at = Some(now_ms());
                match outcome {
                    Ok(Posted { message, url }) => {
                        r.state = TargetState::Posted;
                        r.message = if late { format!("{message} (sent late)") } else { message };
                        r.uncertain = false;
                        r.url = url;
                    }
                    Err(f) => {
                        r.state = TargetState::Failed;
                        r.message = f.message;
                        r.uncertain = f.clicked;
                    }
                }
            }
            Ok(settle(p).then(|| p.clone()))
        },
        Some(id),
    );
    if let Ok(Some(post)) = settled {
        notify_outcome(app, &post);
    }
}

/// Moves a post whose every target is through to `done` / `failed`; true
/// when it did, so the caller notifies. False while a target is still
/// waiting or posting on another platform's thread, or once the post has
/// been settled already. Called under the store lock (inside `mutate`), so
/// of two platforms finishing together exactly one gets `true`.
fn settle(p: &mut ScheduledPost) -> bool {
    let in_flight = p
        .results
        .iter()
        .any(|r| matches!(r.state, TargetState::Pending | TargetState::Posting));
    if p.status != PostStatus::Posting || in_flight {
        return false;
    }
    p.status = if p.results.iter().all(|r| r.state == TargetState::Posted) {
        PostStatus::Done
    } else {
        PostStatus::Failed
    };
    true
}

/// A system notification once a post has been through every target. Posting
/// takes a while and scheduled posts go out unattended, so this is how the
/// user learns what happened without opening the Posts dialog.
fn notify_outcome<R: Runtime>(app: &AppHandle<R>, post: &ScheduledPost) {
    let names = |pred: &dyn Fn(&TargetResult) -> bool| -> Vec<&'static str> {
        post.results
            .iter()
            .filter(|r| pred(r))
            .map(|r| r.target.platform.spec().name)
            .collect()
    };
    let excerpt: String = {
        let t = post.text.trim();
        let mut s: String = t.chars().take(90).collect();
        if s.len() < t.len() {
            s.push('…');
        }
        if s.is_empty() {
            format!("{} attachment(s)", post.media.len())
        } else {
            s
        }
    };
    let (title, body) = if post.status == PostStatus::Done {
        (format!("Posted to {}", join_names(&names(&|r| r.state == TargetState::Posted))), excerpt)
    } else {
        let failed: Vec<String> = post
            .results
            .iter()
            .filter(|r| r.state == TargetState::Failed)
            .map(|r| {
                let name = r.target.platform.spec().name;
                if r.uncertain {
                    format!("{name}: Post was pressed but the site did not confirm — check the column before retrying")
                } else {
                    format!("{name}: {}", r.message)
                }
            })
            .collect();
        let posted = names(&|r| r.state == TargetState::Posted);
        let mut body = failed.join("\n");
        if !posted.is_empty() {
            body.push_str(&format!("\nPosted to {}", join_names(&posted)));
        }
        (format!("{} of {} targets failed", failed.len(), post.results.len()), body)
    };
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        log::warn!("notification failed: {e}");
    }
}

fn join_names(names: &[&str]) -> String {
    match names {
        [] => String::new(),
        [one] => one.to_string(),
        [init @ .., last] => format!("{} and {last}", init.join(", ")),
    }
}

/// Why a target failed, and whether the poster had already pressed Post
/// (in which case the post may be out regardless).
#[derive(Debug)]
pub struct PostFailure {
    pub message: String,
    pub clicked: bool,
}

// ---------------------------------------------------------------- the poster

#[derive(Debug, Deserialize)]
struct PosterStatus {
    state: String,
    #[serde(default)]
    message: String,
    /// The page is ready for the media: the composer is open with the text
    /// in it, or (media-first sites) the uploader's file input is there.
    #[serde(default)]
    composer: bool,
    /// Changes whenever the page (re)loads; media pushed before that is gone.
    #[serde(default)]
    boot: String,
    /// Post has been pressed (survives the site navigating afterwards).
    #[serde(default)]
    clicked: bool,
    /// The published post's address, "" when the poster could not tell.
    #[serde(default)]
    url: String,
}

/// A target that went out (or, for a dry run, was reachable).
#[derive(Debug)]
pub struct Posted {
    pub message: String,
    /// The post's address on the site, when captured and on the site's hosts.
    pub url: Option<String>,
}

/// Drives one target's composer. With `check` the poster stops short of
/// pressing Post and reports whether it got there (see `check_targets`).
fn post_to_target<R: Runtime>(
    app: &AppHandle<R>,
    text: &str,
    media: &[MediaAttachment],
    target: &PostTarget,
    check: bool,
) -> Result<Posted, PostFailure> {
    let fail = |message: String| PostFailure { message, clicked: false };
    let url = poster_url(target.platform, text).map_err(fail)?;
    let label = format!("post-{}", new_column_id());
    // Media-first sites only have an uploader on their desktop site.
    let kind = target.platform.poster_user_agent().unwrap_or(target.user_agent);
    let script = injection::build_poster_script(&rules::current(app), target.platform, text, media, &label, check);
    let page = HiddenPage::open(app, &label, url, target, kind, script).map_err(fail)?;
    let outcome = poll_poster(app, &page.webview, media).map(|mut posted| {
        posted.url = posted.url.filter(|u| link_allowed(target.platform, u));
        posted
    });
    page.close();
    outcome
}

/// Deletes (or, with `check`, rehearses deleting) the post at `url` from its
/// site, through the profile that posted it. Removers always run as the
/// desktop site, whose post menus the recipes are written for.
fn remove_from_site<R: Runtime>(
    app: &AppHandle<R>,
    target: &PostTarget,
    url: &str,
    text: &str,
    check: bool,
) -> Result<String, PostFailure> {
    let fail = |message: String| PostFailure { message, clicked: false };
    if !link_allowed(target.platform, url) {
        return Err(fail(format!("refusing to open {url}: not a {} address", target.platform.spec().name)));
    }
    let parsed = Url::parse(url).map_err(|e| fail(e.to_string()))?;
    let label = format!("remove-{}", new_column_id());
    let script = injection::build_remover_script(&rules::current(app), target.platform, url, text, &label, check);
    let page = HiddenPage::open(app, &label, parsed, target, UserAgentKind::Desktop, script).map_err(fail)?;
    let outcome = poll_remover(&page.webview);
    page.close();
    outcome
}

/// An https address on one of the platform's own hosts.
fn link_allowed(platform: Platform, url: &str) -> bool {
    Url::parse(url).is_ok_and(|u| u.scheme() == "https" && NavPolicy::for_platform(platform).allows(&u))
}

/// A child webview of the main window, parked off-screen, in a target's
/// profile, that stays on the target's platform. Posters and removers.
struct HiddenPage<R: Runtime> {
    webview: Webview<R>,
    /// SWEETDECK_SHOW_POSTER=1: shown at the top left so the recipe can be
    /// watched at work, and kept a few seconds after it finishes.
    shown: bool,
}

impl<R: Runtime> HiddenPage<R> {
    fn open(
        app: &AppHandle<R>,
        label: &str,
        url: Url,
        target: &PostTarget,
        kind: UserAgentKind,
        script: String,
    ) -> Result<Self, String> {
        let policy = NavPolicy::for_platform(target.platform);
        let mut builder = WebviewBuilder::new(label, WebviewUrl::External(url))
            .initialization_script(script)
            .focused(false)
            // Stay on the platform; never bounce the user's browser from here.
            .on_navigation(move |u| policy.allows(u));
        if let Some(ua) = target.platform.user_agent(kind) {
            builder = builder.user_agent(ua);
        }
        builder = apply_profile(app, builder, &target.profile).map_err(|e| e.to_string())?;

        let shown = std::env::var_os("SWEETDECK_SHOW_POSTER").is_some();
        let position = if shown { LogicalPosition::new(0.0, 44.0) } else { PARKED };
        let window = main_window(app).map_err(|e| e.to_string())?;
        let size = LogicalSize::new(520.0, 860.0);
        let webview = window.add_child(builder, position, size).map_err(|e| e.to_string())?;
        layer::adopt_child(&webview, position, size);
        adblock::attach(app, &webview);
        Ok(Self { webview, shown })
    }

    fn close(self) {
        if self.shown {
            std::thread::sleep(Duration::from_secs(5));
        }
        let _ = self.webview.close();
    }
}

/// Evaluates `expr` in the page and returns its JSON, or `None` when the
/// page did not answer within 5 s (mid-navigation; the caller polls again).
fn eval_json<R: Runtime>(webview: &Webview<R>, expr: &str) -> Result<Option<String>, String> {
    let (tx, rx) = mpsc::channel::<String>();
    webview
        .eval_with_callback(expr, move |raw| {
            let _ = tx.send(raw);
        })
        .map_err(|e| e.to_string())?;
    Ok(rx.recv_timeout(Duration::from_secs(5)).ok())
}

fn poll_remover<R: Runtime>(webview: &Webview<R>) -> Result<String, PostFailure> {
    let started = Instant::now();
    let mut clicked = false;
    loop {
        if started.elapsed() > REMOVE_TIMEOUT {
            let message = if clicked {
                "Delete was confirmed but the site never showed the post gone".into()
            } else {
                "timed out on the post's page (not logged in, or the site changed)".into()
            };
            return Err(PostFailure { message, clicked });
        }
        let raw = eval_json(webview, "window.__sdRemover ? window.__sdRemover.status : null")
            .map_err(|message| PostFailure { message, clicked })?;
        if let Some(st) = raw.as_deref().and_then(parse_status::<RemoverStatus>) {
            clicked |= st.clicked;
            match st.state.as_str() {
                "removed" | "ready" => return Ok(st.message),
                "error" => return Err(PostFailure { message: st.message, clicked }),
                _ => {}
            }
        }
        std::thread::sleep(POLL_INTERVAL);
    }
}

#[derive(Debug, Deserialize)]
struct RemoverStatus {
    state: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    clicked: bool,
}

fn poll_poster<R: Runtime>(
    app: &AppHandle<R>,
    webview: &Webview<R>,
    media: &[MediaAttachment],
) -> Result<Posted, PostFailure> {
    let started = Instant::now();
    let media_bytes: u64 = media.iter().map(|m| m.size).sum();
    let timeout = (POST_TIMEOUT + MEDIA_TIMEOUT_PER_MB * media_bytes.div_ceil(1024 * 1024) as u32).min(MAX_POST_TIMEOUT);
    // `boot` of the page instance the media was pushed into, if any.
    let mut pushed_into: Option<String> = None;
    // Once the poster reports Post pressed, every later failure is uncertain.
    let mut clicked = false;
    loop {
        if started.elapsed() > timeout {
            let message = if clicked {
                "Post was pressed but the site never confirmed".into()
            } else if pushed_into.is_some() {
                "timed out while the site was taking the attachments".into()
            } else {
                "timed out waiting for the site's composer (not logged in, or selectors changed?)".into()
            };
            return Err(PostFailure { message, clicked });
        }
        // The callback may never fire while the page is mid-navigation; just retry.
        let raw = eval_json(webview, "window.__sdPoster ? window.__sdPoster.status : null")
            .map_err(|message| PostFailure { message, clicked })?;
        if let Some(raw) = raw {
            if let Some(st) = parse_status::<PosterStatus>(&raw) {
                clicked |= st.clicked;
                let url = Some(st.url.clone()).filter(|u| !u.is_empty());
                match st.state.as_str() {
                    "posted" => {
                        let message = if st.message.is_empty() { "posted".into() } else { st.message };
                        return Ok(Posted { message, url });
                    }
                    "ready" => return Ok(Posted { message: st.message, url: None }),
                    "error" => return Err(PostFailure { message: st.message, clicked }),
                    _ => {}
                }
                // The intent page may redirect (twitter.com → x.com, a login
                // bounce) before the composer appears; each load starts a fresh
                // poster, so push only once the composer is there and again if
                // the page turns out to have reloaded since.
                if !media.is_empty() && st.composer && pushed_into.as_deref() != Some(st.boot.as_str()) {
                    pushed_into = Some(st.boot.clone());
                    push_media(app, webview, media).map_err(|message| PostFailure { message, clicked })?;
                }
            }
        }
        std::thread::sleep(POLL_INTERVAL);
    }
}

/// Streams every attachment into the poster page. `eval` queues scripts on
/// the main thread in order, so the chunks arrive sequentially and `finish`
/// runs after the last one; the page assembles a `File` per attachment.
fn push_media<R: Runtime>(
    app: &AppHandle<R>,
    webview: &Webview<R>,
    media: &[MediaAttachment],
) -> Result<(), String> {
    let engine = base64::engine::general_purpose::STANDARD;
    for (index, m) in media.iter().enumerate() {
        let path = media::path_of(app, m)?;
        let mut file = fs::File::open(&path).map_err(|e| format!("`{}`: {e}", m.name))?;
        let mut buf = Vec::with_capacity(MEDIA_CHUNK);
        loop {
            buf.clear();
            (&mut file)
                .take(MEDIA_CHUNK as u64)
                .read_to_end(&mut buf)
                .map_err(|e| format!("`{}`: {e}", m.name))?;
            if buf.is_empty() {
                break;
            }
            // Base64 has no quotes or backslashes, so it drops straight into a literal.
            let script = format!(
                "window.__sdPoster && window.__sdPoster.receive({index}, \"{}\")",
                engine.encode(&buf)
            );
            webview.eval(&script).map_err(|e| e.to_string())?;
        }
        webview
            .eval(format!("window.__sdPoster && window.__sdPoster.finish({index})"))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// `eval_with_callback` hands back the JSON-serialised result; depending on
/// the platform that is either the object itself or a JSON string of it.
fn parse_status<T: serde::de::DeserializeOwned>(raw: &str) -> Option<T> {
    if let Ok(st) = serde_json::from_str::<T>(raw) {
        return Some(st);
    }
    if let Ok(serde_json::Value::String(inner)) = serde_json::from_str::<serde_json::Value>(raw) {
        return serde_json::from_str::<T>(&inner).ok();
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(platform: Platform, profile: &str) -> PostTarget {
        PostTarget { platform, profile: profile.into(), user_agent: UserAgentKind::Desktop }
    }

    fn post(status: PostStatus, states: &[TargetState]) -> ScheduledPost {
        ScheduledPost {
            id: "p".into(),
            text: "hello".into(),
            scheduled_at: 0,
            created_at: 0,
            status,
            results: states
                .iter()
                .map(|&state| TargetResult {
                    target: target(Platform::X, "default"),
                    state,
                    message: String::new(),
                    finished_at: None,
                    uncertain: false,
                    text: None,
                    url: None,
                    removal: None,
                })
                .collect(),
            media: Vec::new(),
            media_pruned: false,
        }
    }

    use TargetState::{Failed, Pending, Posted, Posting};

    #[test]
    fn settle_waits_for_targets_still_queued_or_posting() {
        for waiting in [Pending, Posting] {
            let mut p = post(PostStatus::Posting, &[Posted, waiting]);
            assert!(!settle(&mut p), "{waiting:?} is still in flight");
            assert_eq!(p.status, PostStatus::Posting);
        }
    }

    #[test]
    fn settle_marks_done_only_when_every_target_posted() {
        let mut p = post(PostStatus::Posting, &[Posted, Posted]);
        assert!(settle(&mut p));
        assert_eq!(p.status, PostStatus::Done);

        let mut p = post(PostStatus::Posting, &[Posted, Failed]);
        assert!(settle(&mut p));
        assert_eq!(p.status, PostStatus::Failed);
    }

    #[test]
    fn settle_fires_once() {
        // Two platform threads finishing together: only the first notifies.
        let mut p = post(PostStatus::Posting, &[Posted, Posted]);
        assert!(settle(&mut p));
        assert!(!settle(&mut p));
    }

    #[test]
    fn settle_leaves_posts_that_are_not_sending_alone() {
        for status in [PostStatus::Pending, PostStatus::Cancelled, PostStatus::Done] {
            let mut p = post(status, &[Posted]);
            assert!(!settle(&mut p));
            assert_eq!(p.status, status);
        }
    }

    #[test]
    fn dedup_keeps_first_of_each_profile_in_order() {
        let got = dedup_targets(vec![
            target(Platform::X, "a"),
            target(Platform::Facebook, "a"),
            target(Platform::X, "a"),
            target(Platform::X, "b"),
        ]);
        let keys: Vec<_> = got.iter().map(PostTarget::key).collect();
        assert_eq!(keys, ["x|a", "facebook|a", "x|b"]);
    }

    fn published(platform: Platform, url: Option<&str>) -> TargetResult {
        let mut r = post(PostStatus::Done, &[Posted]).results.remove(0);
        r.target = target(platform, "default");
        r.url = url.map(String::from);
        r
    }

    fn removal(state: RemovalState) -> Option<Removal> {
        Some(Removal { state, message: String::new(), finished_at: None, uncertain: false })
    }

    #[test]
    fn only_posted_targets_with_a_link_can_be_deleted() {
        let link = Some("https://x.com/i/status/1");
        assert_eq!(published(Platform::X, link).removal_blocker(), None);
        assert!(published(Platform::X, None).removal_blocker().is_some(), "no link");
        assert!(published(Platform::Tiktok, Some("https://www.tiktok.com/@a/video/1")).removal_blocker().is_some());

        let mut failed = published(Platform::X, link);
        failed.state = Failed;
        assert!(failed.removal_blocker().is_some(), "never went out");
    }

    #[test]
    fn a_target_is_deleted_once() {
        let mut r = published(Platform::X, Some("https://x.com/i/status/1"));
        for (state, blocked) in [
            (RemovalState::Queued, true),
            (RemovalState::Deleting, true),
            (RemovalState::Deleted, true),
            (RemovalState::Failed, false), // may be tried again
        ] {
            r.removal = removal(state);
            assert_eq!(r.removal_blocker().is_some(), blocked, "{state:?}");
            assert_eq!(r.removing(), matches!(state, RemovalState::Queued | RemovalState::Deleting));
        }
    }

    #[test]
    fn links_must_be_https_on_the_platforms_own_hosts() {
        assert!(link_allowed(Platform::X, "https://x.com/i/status/123"));
        assert!(link_allowed(Platform::Threads, "https://www.threads.com/@me/post/AbC"));
        assert!(link_allowed(Platform::Linkedin, "https://www.linkedin.com/feed/update/urn:li:activity:1/"));
        assert!(!link_allowed(Platform::X, "http://x.com/i/status/123"));
        assert!(!link_allowed(Platform::X, "https://evil.example/x.com/status/1"));
        assert!(!link_allowed(Platform::X, "https://www.facebook.com/1"), "another platform's host");
        assert!(!link_allowed(Platform::X, "javascript:alert(1)"));
    }

    #[test]
    fn removal_refs_are_deduplicated_in_order() {
        let r = |id: &str, index| TargetRef { post_id: id.into(), index };
        let got = dedup_refs(vec![r("a", 0), r("b", 1), r("a", 0), r("a", 1)]);
        let got: Vec<_> = got.iter().map(|x| (x.post_id.as_str(), x.index)).collect();
        assert_eq!(got, [("a", 0), ("b", 1), ("a", 1)]);
    }

    #[test]
    fn old_posts_json_without_links_still_reads() {
        let raw = r#"{"target":{"platform":"x","profile":"default"},"state":"posted","message":"posted at 1:00"}"#;
        let r: TargetResult = serde_json::from_str(raw).unwrap();
        assert!(r.url.is_none() && r.removal.is_none());
        assert!(r.removal_blocker().is_some());
    }

    #[test]
    fn parse_status_reads_object_and_json_string() {
        let obj = r#"{"state":"posted","message":"ok","clicked":true}"#;
        let st = parse_status::<PosterStatus>(obj).unwrap();
        assert_eq!((st.state.as_str(), st.clicked), ("posted", true));

        let wrapped = serde_json::to_string(obj).unwrap();
        assert_eq!(parse_status::<PosterStatus>(&wrapped).unwrap().message, "ok");

        assert!(parse_status::<PosterStatus>("null").is_none());
        assert!(parse_status::<PosterStatus>("not json").is_none());
    }
}
