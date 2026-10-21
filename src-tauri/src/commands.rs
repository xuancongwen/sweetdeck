//! IPC commands exposed to the shell webview.
//!
//! Every command is `async` on purpose: `Window::add_child` blocks the calling
//! thread until the main thread has built the webview, so it must never be
//! invoked *from* the main thread (where synchronous commands run).

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Runtime, State};

use crate::{
    adblock::{self, AdblockState, AdblockStatus},
    columns::{
        column_webview, column_webviews, main_window, new_column_id, save_deck, spawn_column,
        ColumnConfig, Deck, DeckState,
    },
    injection,
    platforms::{validate_home_url, Platform, PlatformInfo, UserAgentKind},
    posts::{self, NewPost, PostStore, ScheduledPost},
};

type CmdResult<T> = Result<T, String>;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewColumn {
    pub platform: Platform,
    pub url: Option<String>,
    pub profile: Option<String>,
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

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ColumnAction {
    Reload,
    Home,
    Back,
    Devtools,
    SetNav { visible: bool },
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
    let home = validate_home_url(req.platform, req.url.as_deref())?;
    let profile = req
        .profile
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .unwrap_or_else(|| "default".into());
    if !profile
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        || profile.len() > 32
    {
        return Err("profile names may only contain letters, digits, `-` and `_`".into());
    }

    let spec = req.platform.spec();
    let title = if spec.needs_instance {
        home.host_str().unwrap_or(spec.name).to_string()
    } else {
        spec.name.to_string()
    };

    let col = ColumnConfig {
        id: new_column_id(),
        platform: req.platform,
        url: home.to_string(),
        title,
        profile,
        user_agent: req.user_agent.unwrap_or_default(),
        nav_visible: false,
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
) -> CmdResult<()> {
    let globally_hidden = state.hidden();
    for b in bounds {
        let Ok(webview) = column_webview(&app, &b.id) else { continue };
        if b.visible && !globally_hidden {
            webview
                .set_position(LogicalPosition::new(b.x, b.y))
                .map_err(err)?;
            webview
                .set_size(LogicalSize::new(b.width.max(1.0), b.height.max(1.0)))
                .map_err(err)?;
            webview.show().map_err(err)?;
        } else {
            webview.hide().map_err(err)?;
        }
    }
    Ok(())
}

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
        ColumnAction::Reload => webview.reload().map_err(err),
        ColumnAction::Back => webview.eval("history.back()").map_err(err),
        ColumnAction::Devtools => {
            // Always compiled in: Cargo.toml enables tauri's `devtools` feature so
            // selectors can be tuned against the live sites in release builds too.
            webview.open_devtools();
            Ok(())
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
        ColumnAction::SetNav { visible } => {
            webview.eval(injection::set_nav_script(visible)).map_err(err)?;
            let deck = {
                let mut deck = state.deck.lock().map_err(err)?;
                if let Some(c) = deck.columns.iter_mut().find(|c| c.id == id) {
                    c.nav_visible = visible;
                }
                deck.clone()
            };
            save_deck(&app, &deck).map_err(err)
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
