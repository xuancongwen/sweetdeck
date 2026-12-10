//! Deck state, persistence and the lifecycle of native column webviews.

use std::{
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};

use serde::{Deserialize, Serialize};
use tauri::{
    webview::{PageLoadEvent, Webview, WebviewBuilder},
    window::Window,
    AppHandle, Emitter, EventTarget, LogicalPosition, LogicalSize, Manager, Runtime, WebviewUrl,
};
use url::Url;

use crate::{
    adblock, injection, layer, rules,
    platforms::{validate_home_url, NavPolicy, Platform, UserAgentKind},
};

pub type DeckError = Box<dyn std::error::Error + Send + Sync>;

pub const MAIN_WINDOW: &str = "main";
pub const SHELL_WEBVIEW: &str = "shell";
const DECK_FILE: &str = "deck.json";
const DECK_VERSION: u32 = 4;
const DEFAULT_COLUMN_WIDTH: u32 = 420;

/// Webviews are created off-screen; the shell lays them out on its first frame.
const PARKED: LogicalPosition<f64> = LogicalPosition { x: -10_000.0, y: 0.0 };

// ----------------------------------------------------------------- data model

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnConfig {
    pub id: String,
    pub platform: Platform,
    pub url: String,
    pub title: String,
    #[serde(default = "default_profile")]
    pub profile: String,
    #[serde(default)]
    pub user_agent: UserAgentKind,
}

fn default_profile() -> String {
    "default".into()
}

impl ColumnConfig {
    pub fn webview_label(&self) -> String {
        format!("col-{}", self.id)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Deck {
    pub version: u32,
    pub column_width: u32,
    /// Global ad / tracker blocking (see `adblock.rs`). On by default.
    #[serde(default = "default_true")]
    pub adblock: bool,
    #[serde(deserialize_with = "lenient_columns")]
    pub columns: Vec<ColumnConfig>,
}

/// Deserializes the column list one entry at a time, dropping (and logging)
/// entries that no longer parse instead of failing the whole deck. That is
/// how columns for platforms SweetDeck stopped supporting (Bluesky and
/// Mastodon, removed in deck v3) disappear without taking the other columns
/// with them.
fn lenient_columns<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<ColumnConfig>, D::Error> {
    let raw = Vec::<serde_json::Value>::deserialize(d)?;
    Ok(raw
        .into_iter()
        .filter_map(|v| match serde_json::from_value::<ColumnConfig>(v.clone()) {
            Ok(col) => Some(col),
            Err(e) => {
                log::warn!("dropping unreadable column {v}: {e}");
                None
            }
        })
        .collect())
}

fn default_true() -> bool {
    true
}

impl Default for Deck {
    fn default() -> Self {
        Deck {
            version: DECK_VERSION,
            column_width: DEFAULT_COLUMN_WIDTH,
            adblock: true,
            columns: Vec::new(),
        }
    }
}

/// Managed Tauri state.
#[derive(Default)]
pub struct DeckState {
    pub deck: Mutex<Deck>,
    /// Set while the shell shows a modal; layout updates must not re-show webviews.
    pub columns_hidden: AtomicBool,
}

impl DeckState {
    pub fn hidden(&self) -> bool {
        self.columns_hidden.load(Ordering::Relaxed)
    }
}

// ---------------------------------------------------------------- persistence

fn deck_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, DeckError> {
    let dir = app.path().app_config_dir()?;
    fs::create_dir_all(&dir)?;
    Ok(dir.join(DECK_FILE))
}

pub fn load_deck<R: Runtime>(app: &AppHandle<R>) -> Result<Deck, DeckError> {
    let path = deck_path(app)?;
    if !path.exists() {
        return Ok(Deck::default());
    }
    let raw = fs::read_to_string(&path)?;
    match serde_json::from_str::<Deck>(&raw) {
        Ok(mut deck) => {
            if migrate(&mut deck) {
                if let Err(e) = save_deck(app, &deck) {
                    log::warn!("could not write migrated deck.json: {e}");
                }
            }
            Ok(deck)
        }
        Err(e) => {
            // Never brick startup on a corrupt file: keep it aside and start fresh.
            log::error!("deck.json is unreadable ({e}); moving it to deck.json.broken");
            let _ = fs::rename(&path, path.with_extension("json.broken"));
            Ok(Deck::default())
        }
    }
}

/// Upgrades a deck written by an older version in place. Returns `true` when
/// something changed and the file should be rewritten.
///
/// * v1 → v2: columns render the mobile version of their site. v1 wrote the
///   then-default `desktop` user agent into every column explicitly, so all
///   of them are switched; re-add a column to opt back into desktop.
/// * v2 → v3: Bluesky and Mastodon columns are gone. They are dropped while
///   the file is read (see `lenient_columns`); the version bump only makes
///   sure the pruned list is written back.
/// * v3 → v4: TikTok columns render the desktop site. The mobile site is an
///   app wall (see the platform spec), so every TikTok column still on the
///   mobile user agent is switched; the column's 📱/🖥 button opts back in.
fn migrate(deck: &mut Deck) -> bool {
    if deck.version >= DECK_VERSION {
        return false;
    }
    if deck.version < 2 {
        for col in &mut deck.columns {
            col.user_agent = UserAgentKind::Mobile;
        }
    }
    if deck.version < 4 {
        for col in &mut deck.columns {
            if col.platform == Platform::Tiktok {
                col.user_agent = UserAgentKind::Desktop;
            }
        }
    }
    deck.version = DECK_VERSION;
    true
}

pub fn save_deck<R: Runtime>(app: &AppHandle<R>, deck: &Deck) -> Result<(), DeckError> {
    let path = deck_path(app)?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(deck)?)?;
    fs::rename(tmp, path)?;
    Ok(())
}

// -------------------------------------------------------------------- ids

pub fn new_column_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    // base36 keeps labels short and within Tauri's `[A-Za-z0-9-_/:]` label rules.
    let mut n = nanos;
    let mut out = String::new();
    while n > 0 {
        let d = (n % 36) as u8;
        out.push((if d < 10 { b'0' + d } else { b'a' + d - 10 }) as char);
        n /= 36;
    }
    out.chars().rev().collect()
}

// ------------------------------------------------------------- webview setup

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PageLoadPayload {
    id: String,
    url: String,
    state: &'static str,
}

/// Cookie-jar location for a named profile.
///
/// * Linux: a dedicated WebKitGTK `WebContext` data directory. Tauri uses the
///   app-local-data dir for the `default` profile automatically.
/// * Windows: the same `data_directory`, which becomes the WebView2 user data
///   folder of a separate browser environment (cookies, cache, storage).
/// * macOS: `WKWebsiteDataStore(forIdentifier:)` (macOS ≥ 14) keyed by a
///   stable 16-byte hash of the profile name.
pub(crate) fn apply_profile<R: Runtime>(
    app: &AppHandle<R>,
    builder: WebviewBuilder<R>,
    profile: &str,
) -> Result<WebviewBuilder<R>, DeckError> {
    if profile == "default" {
        return Ok(builder);
    }

    #[cfg(any(target_os = "linux", target_os = "windows"))]
    {
        let dir = app
            .path()
            .app_local_data_dir()?
            .join("profiles")
            .join(profile);
        fs::create_dir_all(&dir)?;
        Ok(builder.data_directory(dir))
    }

    #[cfg(target_os = "macos")]
    {
        let _ = app;
        Ok(builder.data_store_identifier(profile_identifier(profile)))
    }

    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    {
        let _ = app;
        Ok(builder)
    }
}

#[cfg(target_os = "macos")]
fn profile_identifier(profile: &str) -> [u8; 16] {
    // FNV-1a over the profile name, folded into 16 bytes. Stable across runs.
    let mut h1: u64 = 0xcbf2_9ce4_8422_2325;
    let mut h2: u64 = 0x84222325_cbf29ce4;
    for b in profile.bytes() {
        h1 = (h1 ^ b as u64).wrapping_mul(0x0100_0000_01b3);
        h2 = (h2 ^ (b as u64).rotate_left(3)).wrapping_mul(0x0100_0000_01b3);
    }
    let mut out = [0u8; 16];
    out[..8].copy_from_slice(&h1.to_le_bytes());
    out[8..].copy_from_slice(&h2.to_le_bytes());
    out
}

/// Creates the native webview for a column and parks it off-screen.
pub fn spawn_column<R: Runtime>(
    app: &AppHandle<R>,
    window: &Window<R>,
    col: &ColumnConfig,
) -> Result<Webview<R>, DeckError> {
    spawn_column_at(app, window, col, None)
}

/// `spawn_column` starting at `at` instead of the column's home page, for a
/// recreated webview that should stay where the user was. Any URL the
/// navigation policy let the old webview reach is on the platform's hosts.
pub fn spawn_column_at<R: Runtime>(
    app: &AppHandle<R>,
    window: &Window<R>,
    col: &ColumnConfig,
    at: Option<Url>,
) -> Result<Webview<R>, DeckError> {
    let home: Url = validate_home_url(col.platform, Some(&col.url))?;
    let policy = NavPolicy::for_platform(col.platform);
    let start = at.filter(|u| policy.allows(u)).unwrap_or(home);
    let page_app = app.clone();
    let page_id = col.id.clone();

    // The document-start script is fixed for the webview's lifetime, so it
    // takes the rule set current now; `respawn_column` brings a newer one.
    let rules = rules::current(app);
    let mut builder = WebviewBuilder::new(col.webview_label(), WebviewUrl::External(start))
        .initialization_script(injection::build_init_script(&rules, col))
        .zoom_hotkeys_enabled(true)
        .focused(false)
        // A file dropped on a column goes to the site's own UI (an image into
        // its composer, say) instead of being swallowed by Tauri's handler.
        // While the Compose dialog is up the columns are hidden, so drops
        // anywhere in the window reach the shell.
        .disable_drag_drop_handler()
        .on_navigation(move |url| {
            if policy.allows(url) {
                return true;
            }
            // Web links leaving the platform (links in posts, etc.) open in
            // the user's default browser instead of hijacking the column.
            // Anything else is an app deep link the mobile sites fire on
            // load (`barcelona://` on Threads, `twitter://` on X):
            // the desktop has no handler, and handing it to the OS pops a
            // "no application set to open the URL" dialog. Drop it silently.
            if matches!(url.scheme(), "http" | "https") {
                if let Err(e) = open::that_detached(url.as_str()) {
                    log::warn!("failed to open {url} externally: {e}");
                }
            } else {
                log::debug!("dropped non-web navigation to {url}");
            }
            false
        })
        .on_page_load(move |_wv, payload| {
            let state = match payload.event() {
                PageLoadEvent::Started => "started",
                PageLoadEvent::Finished => "finished",
            };
            let _ = page_app.emit_to(
                EventTarget::webview(SHELL_WEBVIEW),
                "deck://page-load",
                PageLoadPayload {
                    id: page_id.clone(),
                    url: payload.url().to_string(),
                    state,
                },
            );
        });

    if let Some(ua) = col.platform.user_agent(col.user_agent) {
        builder = builder.user_agent(ua);
    }
    builder = apply_profile(app, builder, &col.profile)?;

    let size = LogicalSize::new(400.0, 600.0);
    let webview = window.add_child(builder, PARKED, size)?;
    layer::adopt_child(&webview, PARKED, size);
    // Queued on the main thread right behind the creation, so the rule list
    // is in place before the page's sub-resources start loading.
    adblock::attach(app, &webview);
    rules::record_webview(app, webview.label(), rules.version);
    Ok(webview)
}

/// Replaces a column's webview with a fresh one: for a user-agent switch,
/// and for a reload when the column was built with rules older than the
/// current set. The login survives (same profile); `at` keeps the page.
pub fn respawn_column<R: Runtime>(
    app: &AppHandle<R>,
    col: &ColumnConfig,
    at: Option<Url>,
) -> Result<Webview<R>, DeckError> {
    if let Some(old) = app.get_webview(&col.webview_label()) {
        old.close()?;
    }
    let window = main_window(app)?;
    let fresh = spawn_column_at(app, &window, col, at)?;
    if app.state::<DeckState>().hidden() {
        let _ = fresh.hide();
    }
    Ok(fresh)
}

/// Creates the webviews for every persisted column that does not have one
/// yet, drops columns that fail to spawn, and saves the result.
///
/// Runs at startup — possibly a little after the shell is already up, when
/// the ad blocker is still compiling its list on first launch. A column added
/// from the shell in the meantime already has its webview and is kept.
pub fn restore_columns<R: Runtime>(app: &AppHandle<R>) -> Result<(), DeckError> {
    let window = main_window(app)?;
    let state = app.state::<DeckState>();
    let columns = state.deck.lock().map_err(|e| e.to_string())?.columns.clone();

    let mut keep = Vec::with_capacity(columns.len());
    for col in &columns {
        if app.get_webview(&col.webview_label()).is_some() {
            keep.push(col.id.clone());
            continue;
        }
        match spawn_column(app, &window, col) {
            Ok(webview) => {
                if state.hidden() {
                    let _ = webview.hide();
                }
                keep.push(col.id.clone());
            }
            Err(e) => log::error!("dropping column {} ({}): {e}", col.id, col.url),
        }
    }

    let deck = {
        let mut deck = state.deck.lock().map_err(|e| e.to_string())?;
        deck.columns.retain(|c| keep.contains(&c.id));
        deck.clone()
    };
    save_deck(app, &deck)
}

pub fn main_window<R: Runtime>(app: &AppHandle<R>) -> Result<Window<R>, DeckError> {
    app.get_window(MAIN_WINDOW)
        .ok_or_else(|| "main window not found".into())
}

pub fn column_webview<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<Webview<R>, DeckError> {
    app.get_webview(&format!("col-{id}"))
        .ok_or_else(|| format!("column `{id}` has no webview").into())
}

/// All column webviews (`col-*`). Poster webviews (`post-*`) are excluded so
/// hiding the deck for a modal never interrupts a post in flight.
pub fn column_webviews<R: Runtime>(app: &AppHandle<R>) -> Vec<Webview<R>> {
    app.webviews()
        .into_values()
        .filter(|w| w.label().starts_with("col-"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_platform_columns_are_dropped_not_fatal() {
        let raw = r#"{
            "version": 2, "columnWidth": 420, "adblock": true,
            "columns": [
                { "id": "a", "platform": "x", "url": "https://x.com/home", "title": "X" },
                { "id": "b", "platform": "bluesky", "url": "https://bsky.app/", "title": "Bluesky" },
                { "id": "c", "platform": "mastodon", "url": "https://mastodon.social/home", "title": "mastodon.social" },
                { "id": "d", "platform": "linkedin", "url": "https://www.linkedin.com/feed/", "title": "LinkedIn" }
            ]
        }"#;
        let mut deck: Deck = serde_json::from_str(raw).expect("deck with stale platforms still loads");
        let ids: Vec<&str> = deck.columns.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, ["a", "d"]);
        assert!(migrate(&mut deck));
        assert_eq!(deck.version, DECK_VERSION);
    }

    #[test]
    fn v3_tiktok_columns_move_to_the_desktop_site() {
        let raw = r#"{
            "version": 3, "columnWidth": 420, "adblock": true,
            "columns": [
                { "id": "a", "platform": "tiktok", "url": "https://www.tiktok.com/foryou", "title": "TikTok", "userAgent": "mobile" },
                { "id": "b", "platform": "facebook", "url": "https://www.facebook.com/", "title": "Facebook", "userAgent": "mobile" }
            ]
        }"#;
        let mut deck: Deck = serde_json::from_str(raw).unwrap();
        assert!(migrate(&mut deck));
        assert_eq!(deck.version, DECK_VERSION);
        assert_eq!(deck.columns[0].user_agent, UserAgentKind::Desktop);
        assert_eq!(deck.columns[1].user_agent, UserAgentKind::Mobile);
        assert!(!migrate(&mut deck));
    }
}
