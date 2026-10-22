//! IPC commands exposed to the shell webview.
//!
//! Every command is `async` on purpose: `Window::add_child` blocks the calling
//! thread until the main thread has built the webview, so it must never be
//! invoked *from* the main thread (where synchronous commands run).

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Runtime, State};

use crate::{
    columns, layer,
    license::{self, LicenseStatus},
    adblock::{self, AdblockState, AdblockStatus},
    columns::{
        column_webview, column_webviews, main_window, new_column_id, save_deck, spawn_column,
        ColumnConfig, Deck, DeckState, SHELL_WEBVIEW,
    },
    media::{self, MediaAttachment},
    platforms::{Platform, PlatformInfo, UserAgentKind},
    posts::{self, NewPost, PostStore, PostTarget, ScheduledPost, TargetCheck},
    rules::{self, RulesStatus},
    snapshot,
    update::{self, UpdateStatus},
};

type CmdResult<T> = Result<T, String>;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewColumn {
    pub platform: Platform,
    pub user_agent: Option<UserAgentKind>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnBounds {
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub visible: bool,
}

/// The shell's layout viewport (`window.innerHeight`), in CSS px.
///
/// Tauri gives the main window a full-size content view (its default
/// `TitleBarStyle::Visible` on macOS), so the shell webview extends under the
/// opaque title bar and WebKit insets the document below it. DOM coordinates
/// are therefore offset from the content view's by that inset; the shell's
/// native size minus its viewport recovers it. Zero where there is no inset.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellViewport {
    pub height: f64,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ColumnAction {
    Reload,
    Home,
    Back,
    Devtools,
    /// Switch between the phone and desktop site. The user agent is fixed
    /// when a webview is built, so the column's webview is recreated; the
    /// login survives because the profile (cookie jar) is unchanged.
    SetUserAgent { kind: UserAgentKind },
}

#[tauri::command]
pub async fn get_deck(state: State<'_, DeckState>) -> CmdResult<Deck> {
    Ok(state.deck.lock().map_err(err)?.clone())
}

#[tauri::command]
pub async fn list_platforms() -> CmdResult<Vec<PlatformInfo>> {
    Ok(Platform::ALL.iter().map(|p| p.spec().into()).collect())
}

#[tauri::command]
pub async fn add_column<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, DeckState>,
    req: NewColumn,
) -> CmdResult<ColumnConfig> {
    let spec = req.platform.spec();
    let id = new_column_id();

    // Every column starts on the platform's home page and owns its cookie
    // jar: the profile is the column id, so two columns of the same platform
    // are two independent logins. Nothing for the user to configure.
    let col = ColumnConfig {
        profile: id.clone(),
        id,
        platform: req.platform,
        url: spec.default_url.to_string(),
        title: spec.name.to_string(),
        user_agent: req.user_agent.unwrap_or(req.platform.spec().user_agent),
    };

    let window = main_window(&app).map_err(err)?;
    let webview = spawn_column(&app, &window, &col).map_err(err)?;
    if state.hidden() {
        let _ = webview.hide();
    }

    let deck = {
        let mut deck = state.deck.lock().map_err(err)?;
        deck.columns.push(col.clone());
        deck.clone()
    };
    save_deck(&app, &deck).map_err(err)?;
    Ok(col)
}

#[tauri::command]
pub async fn remove_column<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, DeckState>,
    id: String,
) -> CmdResult<()> {
    if let Ok(webview) = column_webview(&app, &id) {
        webview.close().map_err(err)?;
    }
    let deck = {
        let mut deck = state.deck.lock().map_err(err)?;
        deck.columns.retain(|c| c.id != id);
        deck.clone()
    };
    save_deck(&app, &deck).map_err(err)
}

#[tauri::command]
pub async fn reorder_columns<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, DeckState>,
    ids: Vec<String>,
) -> CmdResult<()> {
    let deck = {
        let mut deck = state.deck.lock().map_err(err)?;
        let mut reordered = Vec::with_capacity(deck.columns.len());
        for id in &ids {
            if let Some(pos) = deck.columns.iter().position(|c| &c.id == id) {
                reordered.push(deck.columns.remove(pos));
            }
        }
        // Anything the shell forgot to mention keeps its relative order at the end.
        reordered.append(&mut deck.columns);
        deck.columns = reordered;
        deck.clone()
    };
    save_deck(&app, &deck).map_err(err)
}

/// Hot path: called up to once per animation frame while the deck scrolls.
#[tauri::command]
pub async fn set_column_bounds<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, DeckState>,
    bounds: Vec<ColumnBounds>,
    viewport: ShellViewport,
) -> CmdResult<()> {
    let globally_hidden = state.hidden();
    let inset_top = shell_inset_top(&app, &viewport).map_err(err)?;
    for b in bounds {
        let Ok(webview) = column_webview(&app, &b.id) else { continue };
        if b.visible && !globally_hidden {
            layer::place(
                &webview,
                LogicalPosition::new(b.x, b.y + inset_top),
                LogicalSize::new(b.width.max(1.0), b.height.max(1.0)),
            )
            .map_err(err)?;
            webview.show().map_err(err)?;
        } else {
            webview.hide().map_err(err)?;
        }
    }
    Ok(())
}

/// How far the shell's document origin sits below the shell webview's own
/// top edge (see [`ShellViewport`]). Only a top inset is assumed: that is what
/// a title bar produces, and a left/right one has no known source.
fn shell_inset_top<R: Runtime>(
    app: &AppHandle<R>,
    viewport: &ShellViewport,
) -> Result<f64, tauri::Error> {
    let Some(shell) = app.get_webview(SHELL_WEBVIEW) else {
        return Ok(0.0);
    };
    let scale = main_window(app).map(|w| w.scale_factor()).unwrap_or(Ok(1.0))?;
    let native = shell.size()?.to_logical::<f64>(scale);
    Ok((native.height - viewport.height).max(0.0).round())
}

/// A JPEG of the column's current contents, as raw bytes; empty where the
/// platform cannot render one. The shell swaps live webviews for these while
/// a column is being dragged (see `snapshot.rs`).
#[tauri::command]
pub async fn snapshot_column<R: Runtime>(
    app: AppHandle<R>,
    id: String,
) -> CmdResult<tauri::ipc::Response> {
    let webview = column_webview(&app, &id).map_err(err)?;
    let (tx, rx) = std::sync::mpsc::channel::<snapshot::Picture>();
    webview
        .with_webview(move |pw| {
            snapshot::capture(&pw, move |picture| {
                let _ = tx.send(picture);
            })
        })
        .map_err(err)?;
    // WebKit renders in the web process; block a pool thread, not the runtime.
    let bytes = tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(SNAPSHOT_TIMEOUT))
        .await
        .map_err(err)?
        .map_err(|_| "snapshot timed out".to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Longer than any snapshot should take; the shell falls back to a plain
/// card for that column when it elapses.
const SNAPSHOT_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(1500);

/// Hides/shows every column webview (used while the shell displays a modal).
#[tauri::command]
pub async fn set_columns_visible<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, DeckState>,
    visible: bool,
) -> CmdResult<()> {
    state
        .columns_hidden
        .store(!visible, std::sync::atomic::Ordering::Relaxed);
    for webview in column_webviews(&app) {
        if visible {
            webview.show().map_err(err)?;
        } else {
            webview.hide().map_err(err)?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn column_action<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, DeckState>,
    id: String,
    action: ColumnAction,
) -> CmdResult<()> {
    let webview = column_webview(&app, &id).map_err(err)?;
    match action {
        ColumnAction::Reload => {
            // A column built with an older rule set is recreated on reload so
            // the current injections and filter list apply; the page is kept.
            if rules::webview_stale(&app, webview.label()) {
                let col = {
                    let deck = state.deck.lock().map_err(err)?;
                    deck.columns.iter().find(|c| c.id == id).cloned().ok_or("unknown column")?
                };
                let at = webview.url().ok();
                columns::respawn_column(&app, &col, at).map_err(err)?;
                return Ok(());
            }
            webview.reload().map_err(err)
        }
        ColumnAction::Back => webview.eval("history.back()").map_err(err),
        ColumnAction::Devtools => {
            // Always compiled in: Cargo.toml enables tauri's `devtools` feature so
            // selectors can be tuned against the live sites in release builds too.
            webview.open_devtools();
            Ok(())
        }
        ColumnAction::SetUserAgent { kind } => {
            let (col, deck) = {
                let mut deck = state.deck.lock().map_err(err)?;
                let col = deck
                    .columns
                    .iter_mut()
                    .find(|c| c.id == id)
                    .ok_or("unknown column")?;
                col.user_agent = kind;
                (col.clone(), deck.clone())
            };
            columns::respawn_column(&app, &col, None).map_err(err)?;
            save_deck(&app, &deck).map_err(err)
        }
        ColumnAction::Home => {
            let home = {
                let deck = state.deck.lock().map_err(err)?;
                deck.columns
                    .iter()
                    .find(|c| c.id == id)
                    .map(|c| c.url.clone())
                    .ok_or("unknown column")?
            };
            let url = home.parse().map_err(err)?;
            webview.navigate(url).map_err(err)
        }
    }
}

#[tauri::command]
pub async fn set_column_width<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, DeckState>,
    width: u32,
) -> CmdResult<()> {
    let deck = {
        let mut deck = state.deck.lock().map_err(err)?;
        deck.column_width = width.clamp(280, 900);
        deck.clone()
    };
    save_deck(&app, &deck).map_err(err)
}

// -------------------------------------------------------------------- rules

#[tauri::command]
pub async fn get_rules<R: Runtime>(app: AppHandle<R>) -> CmdResult<RulesStatus> {
    Ok(rules::status(&app))
}

/// Checks the update URL now instead of waiting for the daily check. Blocks
/// on the network, so it runs on a blocking thread.
#[tauri::command]
pub async fn refresh_rules<R: Runtime>(app: AppHandle<R>) -> CmdResult<RulesStatus> {
    tauri::async_runtime::spawn_blocking(move || rules::run_check(&app))
        .await
        .map_err(err)
}

// ------------------------------------------------------------------ adblock

#[tauri::command]
pub async fn get_adblock(state: State<'_, AdblockState>) -> CmdResult<AdblockStatus> {
    Ok(state.status())
}

/// Global toggle: persists the flag, then attaches/detaches the compiled rule
/// list on every column and reloads them. The returned status may still be
/// `compiling` on first enable; the shell gets `deck://adblock` when it settles.
#[tauri::command]
pub async fn set_adblock<R: Runtime>(
    app: AppHandle<R>,
    deck_state: State<'_, DeckState>,
    adblock_state: State<'_, AdblockState>,
    enabled: bool,
) -> CmdResult<AdblockStatus> {
    let deck = {
        let mut deck = deck_state.deck.lock().map_err(err)?;
        deck.adblock = enabled;
        deck.clone()
    };
    save_deck(&app, &deck).map_err(err)?;
    adblock::set_enabled(&app, enabled);
    Ok(adblock_state.status())
}

// ------------------------------------------------------------- crossposting

#[tauri::command]
pub async fn list_posts(store: State<'_, PostStore>) -> CmdResult<Vec<ScheduledPost>> {
    Ok(store.posts.lock().map_err(err)?.clone())
}

#[tauri::command]
pub async fn create_post<R: Runtime>(app: AppHandle<R>, req: NewPost) -> CmdResult<ScheduledPost> {
    // Pro gates two things: more than one column at once, and a time.
    // Posting to a single column right now is free.
    let distinct = req.targets.iter().map(PostTarget::key).collect::<std::collections::HashSet<_>>().len();
    if distinct > 1 || req.scheduled_at.is_some() {
        license::require_pro(&app)?;
    }
    posts::create(&app, req)
}

#[tauri::command]
pub async fn cancel_post<R: Runtime>(app: AppHandle<R>, id: String) -> CmdResult<()> {
    posts::cancel(&app, &id)
}

#[tauri::command]
pub async fn retry_post<R: Runtime>(app: AppHandle<R>, id: String) -> CmdResult<()> {
    posts::retry(&app, &id)
}

#[tauri::command]
pub async fn delete_post<R: Runtime>(app: AppHandle<R>, id: String) -> CmdResult<()> {
    posts::delete(&app, &id)
}

/// Removes sent and cancelled posts; returns how many.
#[tauri::command]
pub async fn clear_history<R: Runtime>(app: AppHandle<R>) -> CmdResult<usize> {
    posts::clear_history(&app)
}

/// Dry run against each target (nothing is posted). Takes up to a minute
/// per target; progress arrives as `deck://target-check` events meanwhile.
/// The poll loop sleeps, so it runs on a blocking thread, not the runtime.
#[tauri::command]
pub async fn check_targets<R: Runtime>(app: AppHandle<R>, targets: Vec<PostTarget>) -> CmdResult<Vec<TargetCheck>> {
    tauri::async_runtime::spawn_blocking(move || posts::check_targets(&app, targets))
        .await
        .map_err(err)
}

// -------------------------------------------------------------------- media

/// Stores one file the Compose dialog picked. The bytes come as the raw
/// request body (`invoke(cmd, ArrayBuffer, { headers })`) rather than JSON,
/// so a video does not get base64-encoded twice on its way in. The file name
/// is percent-encoded in `x-sd-name` because header values are Latin-1 only.
#[tauri::command]
pub async fn stage_media<R: Runtime>(
    app: AppHandle<R>,
    request: tauri::ipc::Request<'_>,
) -> CmdResult<MediaAttachment> {
    let header = |key: &str| {
        request
            .headers()
            .get(key)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
    };
    let name = header("x-sd-name")
        .map(|n| percent_encoding::percent_decode_str(&n).decode_utf8_lossy().into_owned())
        .unwrap_or_else(|| "file".into());
    let mime = header("x-sd-type").unwrap_or_default();
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected the file as a raw body".into());
    };
    media::stage(&app, &name, &mime, bytes)
}

/// Fresh copies of an earlier post's attachments, staged for a new post
/// ("Post again" / "Edit"); discarded like any staged file if unused.
#[tauri::command]
pub async fn copy_media<R: Runtime>(app: AppHandle<R>, media: Vec<MediaAttachment>) -> CmdResult<Vec<MediaAttachment>> {
    media::duplicate(&app, &media)
}

/// Removes staged files the user took back out of the Compose dialog (or
/// left behind by closing it). Files a queued post refers to are kept.
#[tauri::command]
pub async fn discard_media<R: Runtime>(
    app: AppHandle<R>,
    store: State<'_, PostStore>,
    media: Vec<MediaAttachment>,
) -> CmdResult<()> {
    let in_use: std::collections::HashSet<String> = store
        .posts
        .lock()
        .map_err(err)?
        .iter()
        .flat_map(|p| p.media.iter().map(|m| m.file.clone()))
        .collect();
    for m in media.iter().filter(|m| !in_use.contains(&m.file)) {
        media::remove(&app, m);
    }
    Ok(())
}

// ------------------------------------------------------------------ license

#[tauri::command]
pub async fn get_license<R: Runtime>(app: AppHandle<R>) -> CmdResult<LicenseStatus> {
    Ok(license::status(&app))
}

/// Enters a key. Network round trips happen off the async runtime's workers.
#[tauri::command]
pub async fn activate_license<R: Runtime>(app: AppHandle<R>, key: String) -> CmdResult<LicenseStatus> {
    tauri::async_runtime::spawn_blocking(move || license::activate(&app, &key))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn refresh_license<R: Runtime>(app: AppHandle<R>) -> CmdResult<LicenseStatus> {
    tauri::async_runtime::spawn_blocking(move || license::refresh(&app))
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn deactivate_license<R: Runtime>(app: AppHandle<R>) -> CmdResult<LicenseStatus> {
    tauri::async_runtime::spawn_blocking(move || license::deactivate(&app))
        .await
        .map_err(err)?
}

/// Opens the Polar checkout in the default browser.
#[tauri::command]
pub async fn open_checkout() -> CmdResult<()> {
    let url = license::checkout_url().ok_or("This build has no checkout link configured.")?;
    open::that_detached(url).map_err(err)
}

// ------------------------------------------------------------------ updates

#[tauri::command]
pub async fn get_update<R: Runtime>(app: AppHandle<R>) -> CmdResult<UpdateStatus> {
    Ok(update::status(&app))
}

/// A user-initiated check (version button); outcomes land in the status.
#[tauri::command]
pub async fn check_update<R: Runtime>(app: AppHandle<R>) -> CmdResult<UpdateStatus> {
    Ok(update::check(&app, true).await)
}

/// Downloads, verifies and installs the available update, then relaunches.
#[tauri::command]
pub async fn install_update<R: Runtime>(app: AppHandle<R>) -> CmdResult<UpdateStatus> {
    Ok(update::install(&app).await)
}

#[tauri::command]
pub async fn skip_update<R: Runtime>(app: AppHandle<R>, version: String) -> CmdResult<UpdateStatus> {
    update::skip(&app, version).map_err(err)
}

/// Opens the releases page in the default browser (manual download).
#[tauri::command]
pub async fn open_releases() -> CmdResult<()> {
    open::that(update::RELEASES_URL).map_err(err)
}
