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
//! Scheduling: `posts.json` holds every post; a background thread sleeps
//! until the earliest queued post is due (or until `PostStore::wake` nudges
//! it) and runs whatever is due. With nothing queued it does not wake at all.
//! Overdue posts (e.g. the app was closed at the scheduled time) are sent at
//! the next launch and flagged as late in their result message.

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
    AppHandle, Emitter, EventTarget, LogicalPosition, LogicalSize, Manager, Runtime, WebviewUrl,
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
}

impl TargetResult {
    pub fn text<'a>(&'a self, post_text: &'a str) -> &'a str {
        self.text.as_deref().unwrap_or(post_text)
    }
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
                .partition(|p| !matches!(p.status, PostStatus::Pending | PostStatus::Posting));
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

/// Dry run against each target, one after the other: the poster goes as far
/// as the moment it would press Post and stops. Progress goes out as
/// `deck://target-check` events; the full list comes back at the end.
pub fn check_targets<R: Runtime>(app: &AppHandle<R>, targets: Vec<PostTarget>) -> Vec<TargetCheck> {
    const TEXT: &str = "SweetDeck is checking that it can reach this composer. Nothing is posted.";
    let emit = |check: &TargetCheck| {
        let _ = app.emit_to(EventTarget::webview(SHELL_WEBVIEW), TARGET_CHECK_EVENT, check.clone());
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for target in targets.into_iter().filter(|t| seen.insert(t.key())) {
        let mut check = TargetCheck { target, state: "checking", message: String::new() };
        emit(&check);
        let outcome = post_to_target(app, TEXT, &[], &check.target, true);
        log::info!("check {} ({}): {:?}", check.target.platform.spec().name, check.target.profile, outcome);
        match outcome {
            Ok(msg) => {
                check.state = "ok";
                check.message = msg;
            }
            Err(f) => {
                check.state = "failed";
                check.message = f.message;
            }
        }
        emit(&check);
        out.push(check);
    }
    out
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
                run_post(&app, &id);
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

    if let Some(id) = &claimed {
        // `mutate` only notifies for a known id; announce the claim now.
        let snapshot = app
            .state::<PostStore>()
            .posts
            .lock()
            .ok()
            .and_then(|ps| ps.iter().find(|p| &p.id == id).cloned());
        if let Some(post) = snapshot {
            let _ = app.emit_to(EventTarget::webview(SHELL_WEBVIEW), POST_UPDATE_EVENT, post);
        }
    }
    claimed
}

fn run_post<R: Runtime>(app: &AppHandle<R>, id: &str) {
    let Some(post) = app
        .state::<PostStore>()
        .posts
        .lock()
        .ok()
        .and_then(|ps| ps.iter().find(|p| p.id == id).cloned())
    else {
        return;
    };
    let late = now_ms() - post.scheduled_at > 5 * 60_000;

    for (idx, result) in post.results.iter().enumerate() {
        if result.state != TargetState::Pending {
            continue;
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

        let _ = mutate(
            app,
            |posts| {
                if let Some(r) = posts.iter_mut().find(|p| p.id == id).and_then(|p| p.results.get_mut(idx)) {
                    r.finished_at = Some(now_ms());
                    match outcome {
                        Ok(msg) => {
                            r.state = TargetState::Posted;
                            r.message = if late { format!("{msg} (sent late)") } else { msg };
                            r.uncertain = false;
                        }
                        Err(f) => {
                            r.state = TargetState::Failed;
                            r.message = f.message;
                            r.uncertain = f.clicked;
                        }
                    }
                }
                Ok(())
            },
            Some(id),
        );
    }

    let finished = mutate(
        app,
        |posts| {
            let p = posts.iter_mut().find(|p| p.id == id).ok_or("unknown post")?;
            p.status = if p.results.iter().all(|r| r.state == TargetState::Posted) {
                PostStatus::Done
            } else {
                PostStatus::Failed
            };
            Ok(p.clone())
        },
        Some(id),
    );
    if let Ok(post) = finished {
        notify_outcome(app, &post);
    }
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
}

/// Drives one target's composer. With `check` the poster stops short of
/// pressing Post and reports whether it got there (see `check_targets`).
fn post_to_target<R: Runtime>(
    app: &AppHandle<R>,
    text: &str,
    media: &[MediaAttachment],
    target: &PostTarget,
    check: bool,
) -> Result<String, PostFailure> {
    let fail = |message: String| PostFailure { message, clicked: false };
    let url = poster_url(target.platform, text).map_err(fail)?;
    let policy = NavPolicy::for_platform(target.platform);
    let label = format!("post-{}", new_column_id());

    // Media-first sites only have an uploader on their desktop site.
    let user_agent = target.platform.poster_user_agent().unwrap_or(target.user_agent);
    let mut builder = WebviewBuilder::new(&label, WebviewUrl::External(url))
        .user_agent(user_agent.as_str())
        .initialization_script(injection::build_poster_script(
            &rules::current(app),
            target.platform,
            text,
            media,
            &label,
            check,
        ))
        .focused(false)
        // Stay on the platform; never bounce the user's browser from a poster.
        .on_navigation(move |u| policy.allows(u));
    builder = apply_profile(app, builder, &target.profile).map_err(|e| fail(e.to_string()))?;

    // Watch the poster work (debugging selectors): SWEETDECK_SHOW_POSTER=1.
    let show = std::env::var_os("SWEETDECK_SHOW_POSTER").is_some();
    let position = if show { LogicalPosition::new(0.0, 44.0) } else { PARKED };

    let window = main_window(app).map_err(|e| fail(e.to_string()))?;
    let size = LogicalSize::new(520.0, 860.0);
    let webview = window
        .add_child(builder, position, size)
        .map_err(|e| fail(e.to_string()))?;
    layer::adopt_child(&webview, position, size);
    adblock::attach(app, &webview);

    let outcome = poll_poster(app, &webview, media);
    if show {
        std::thread::sleep(Duration::from_secs(5));
    }
    let _ = webview.close();
    outcome
}

fn poll_poster<R: Runtime>(
    app: &AppHandle<R>,
    webview: &Webview<R>,
    media: &[MediaAttachment],
) -> Result<String, PostFailure> {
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
        let (tx, rx) = mpsc::channel::<String>();
        webview
            .eval_with_callback(
                "window.__sdPoster ? window.__sdPoster.status : null",
                move |raw| {
                    let _ = tx.send(raw);
                },
            )
            .map_err(|e| PostFailure { message: e.to_string(), clicked })?;

        // The callback may never fire while the page is mid-navigation; just retry.
        if let Ok(raw) = rx.recv_timeout(Duration::from_secs(5)) {
            if let Some(st) = parse_status(&raw) {
                clicked |= st.clicked;
                match st.state.as_str() {
                    "posted" => return Ok(if st.message.is_empty() { "posted".into() } else { st.message }),
                    "ready" => return Ok(st.message),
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
fn parse_status(raw: &str) -> Option<PosterStatus> {
    if let Ok(st) = serde_json::from_str::<PosterStatus>(raw) {
        return Some(st);
    }
    if let Ok(serde_json::Value::String(inner)) = serde_json::from_str::<serde_json::Value>(raw) {
        return serde_json::from_str::<PosterStatus>(&inner).ok();
    }
    None
}
