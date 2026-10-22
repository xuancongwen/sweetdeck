//! In-app updates (the Sparkle role), on top of `tauri-plugin-updater`.
//!
//! Every published GitHub release carries signed updater artifacts and a
//! `latest.json` manifest (scripts/updater-manifest.sh, docs/RELEASING.md).
//! This module fetches that manifest shortly after launch and every few hours,
//! keeps the outcome in managed state and pushes it to the shell as
//! `deck://update` events; the shell renders a banner and the version button
//! in the top bar (src/update.ts). On macOS the app menu also gets
//! "Check for Updates…".
//!
//! "Install and relaunch" downloads the artifact, verifies its minisign
//! signature against the public key compiled in from `tauri.conf.json`
//! (`plugins.updater.pubkey`; the manifest's version must match the one the
//! signature was made for, `requireSignedVersion`), swaps the bundle in place
//! and restarts. On Windows the installer takes over and the app exits.
//!
//! Debug builds never check or install by themselves: an update would replace
//! whatever sits in `target/debug`. `SWEETDECK_UPDATER=1` turns the flow on
//! for testing against a real release.

use std::{
    fs,
    path::PathBuf,
    sync::Mutex,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, EventTarget, Manager, Runtime};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::columns::{DeckError, SHELL_WEBVIEW};
use crate::posts::now_ms;

pub const UPDATE_EVENT: &str = "deck://update";
/// Where "Download manually" sends the browser.
pub const RELEASES_URL: &str = "https://github.com/xuancongwen/sweetdeck/releases/latest";

const STATE_FILE: &str = "update.json";
/// Columns are restoring and the ad blocker may be compiling right after launch.
const FIRST_CHECK_DELAY: Duration = Duration::from_secs(20);
const RECHECK: Duration = Duration::from_secs(6 * 60 * 60);
/// Download progress events are rate-limited to this.
const PROGRESS_EVERY: Duration = Duration::from_millis(150);
/// For the manifest request; a stalled check must not block the next one.
const CHECK_TIMEOUT: Duration = Duration::from_secs(30);

// -------------------------------------------------------------------- types

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    /// No check has completed yet.
    Idle,
    Checking,
    /// A newer release exists; `version`, `notes` and `date` describe it.
    Available,
    /// `downloaded` / `total` move while the artifact comes down.
    Downloading,
    /// Verified and being swapped in; a relaunch follows.
    Installing,
    UpToDate,
    /// The check or the install failed; `message` says why. `version` is kept
    /// when an install failed so the shell can offer to try again.
    Error,
    /// Debug build without `SWEETDECK_UPDATER=1`.
    Disabled,
}

/// What the shell renders. Computed here, pushed on every change.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    pub phase: Phase,
    pub current_version: String,
    pub version: Option<String>,
    /// Release notes (the GitHub release body), plain text / Markdown.
    pub notes: Option<String>,
    /// RFC 3339, as published in the manifest.
    pub date: Option<String>,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub message: String,
    /// epoch ms of the last completed check (either outcome).
    pub checked_at: Option<i64>,
    /// The last check was started by the user (menu item or version button),
    /// so "up to date" and errors are worth showing.
    pub manual: bool,
    /// `version` is one the user chose to skip; the banner stays away unless
    /// the check was manual.
    pub skipped: bool,
    pub releases_url: &'static str,
}

impl UpdateStatus {
    fn new(current_version: String) -> Self {
        Self {
            phase: Phase::Idle,
            current_version,
            version: None,
            notes: None,
            date: None,
            downloaded: 0,
            total: None,
            message: String::new(),
            checked_at: None,
            manual: false,
            skipped: false,
            releases_url: RELEASES_URL,
        }
    }
}

/// What `update.json` holds.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    #[serde(default)]
    skipped: Option<String>,
}

#[derive(Default)]
struct Inner {
    status: Option<UpdateStatus>,
    /// The update behind `Phase::Available` / a failed install.
    update: Option<Update>,
    skipped: Option<String>,
    /// A download / install is running; checks wait.
    busy: bool,
}

/// Managed Tauri state.
#[derive(Default)]
pub struct UpdateState {
    inner: Mutex<Inner>,
}

// ----------------------------------------------------------------- helpers

/// Release builds always check; debug builds only when asked to.
fn enabled() -> bool {
    !cfg!(debug_assertions) || std::env::var_os("SWEETDECK_UPDATER").is_some()
}

fn path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, DeckError> {
    let dir = app.path().app_config_dir()?;
    fs::create_dir_all(&dir)?;
    Ok(dir.join(STATE_FILE))
}

fn emit<R: Runtime>(app: &AppHandle<R>, status: &UpdateStatus) {
    let _ = app.emit_to(EventTarget::webview(SHELL_WEBVIEW), UPDATE_EVENT, status);
}

/// Runs `f` on the status under the lock, then pushes the result to the shell.
fn mutate<R: Runtime>(app: &AppHandle<R>, f: impl FnOnce(&mut Inner, &mut UpdateStatus)) -> UpdateStatus {
    let state = app.state::<UpdateState>();
    let mut inner = state.inner.lock().unwrap();
    let mut status = inner
        .status
        .take()
        .unwrap_or_else(|| UpdateStatus::new(app.package_info().version.to_string()));
    f(&mut inner, &mut status);
    inner.status = Some(status.clone());
    drop(inner);
    emit(app, &status);
    status
}

/// The updater's errors are precise but aimed at developers; keep the detail
/// but lead with what it means.
fn explain(e: &tauri_plugin_updater::Error) -> String {
    use tauri_plugin_updater::Error as E;
    match e {
        E::Reqwest(_) | E::Network(_) => format!("Could not reach GitHub to check for updates. {e}"),
        E::ReleaseNotFound => "No release manifest was found: the latest release has no latest.json yet.".into(),
        E::TargetNotFound(_) | E::TargetsNotFound(_) => {
            "This release has no build for your platform. Download it by hand if one appears later.".into()
        }
        E::Minisign(_) | E::SignatureUtf8(_) | E::Base64(_) => {
            format!("The downloaded update is not signed by SweetDeck's release key and was discarded. {e}")
        }
        _ => e.to_string(),
    }
}

// --------------------------------------------------------------------- API

/// Reads `update.json` into the managed state. Called once at startup.
pub fn load<R: Runtime>(app: &AppHandle<R>) {
    let skipped = match path(app) {
        Ok(p) if p.exists() => fs::read_to_string(&p)
            .ok()
            .and_then(|raw| serde_json::from_str::<Stored>(&raw).ok())
            .and_then(|s| s.skipped),
        Ok(_) => None,
        Err(e) => {
            log::warn!("cannot resolve the update state file: {e}");
            None
        }
    };
    let state = app.state::<UpdateState>();
    let mut inner = state.inner.lock().unwrap();
    inner.skipped = skipped;
    let mut status = UpdateStatus::new(app.package_info().version.to_string());
    if !enabled() {
        status.phase = Phase::Disabled;
        status.message = "Debug builds do not update themselves (SWEETDECK_UPDATER=1 enables the flow).".into();
    }
    inner.status = Some(status);
}

pub fn status<R: Runtime>(app: &AppHandle<R>) -> UpdateStatus {
    let state = app.state::<UpdateState>();
    let inner = state.inner.lock().unwrap();
    inner
        .status
        .clone()
        .unwrap_or_else(|| UpdateStatus::new(app.package_info().version.to_string()))
}

/// Asks the release manifest whether something newer exists. `manual` marks a
/// user-initiated check so the shell also reports "up to date" and failures.
pub async fn check<R: Runtime>(app: &AppHandle<R>, manual: bool) -> UpdateStatus {
    if !enabled() {
        return mutate(app, |_, s| s.manual = manual);
    }
    {
        let state = app.state::<UpdateState>();
        let inner = state.inner.lock().unwrap();
        if inner.busy || matches!(inner.status.as_ref().map(|s| s.phase), Some(Phase::Checking)) {
            return inner.status.clone().unwrap_or_else(|| UpdateStatus::new(app.package_info().version.to_string()));
        }
    }
    mutate(app, |_, s| {
        s.phase = Phase::Checking;
        s.manual = manual;
        s.message.clear();
    });

    let result = match app.updater_builder().timeout(CHECK_TIMEOUT).build() {
        Ok(updater) => updater.check().await,
        Err(e) => Err(e),
    };

    mutate(app, |inner, s| {
        s.checked_at = Some(now_ms());
        s.downloaded = 0;
        s.total = None;
        match result {
            Ok(Some(update)) => {
                log::info!("update available: {} (running {})", update.version, update.current_version);
                s.phase = Phase::Available;
                s.version = Some(update.version.clone());
                s.notes = update.body.clone().filter(|b| !b.trim().is_empty());
                s.date = update.raw_json.get("pub_date").and_then(|v| v.as_str()).map(str::to_owned);
                s.skipped = inner.skipped.as_deref() == Some(update.version.as_str());
                s.message.clear();
                inner.update = Some(update);
            }
            Ok(None) => {
                s.phase = Phase::UpToDate;
                s.version = None;
                s.notes = None;
                s.date = None;
                s.skipped = false;
                s.message.clear();
                inner.update = None;
            }
            Err(e) => {
                log::warn!("update check failed: {e}");
                s.phase = Phase::Error;
                s.version = None;
                s.notes = None;
                s.date = None;
                s.skipped = false;
                s.message = explain(&e);
                inner.update = None;
            }
        }
    })
}

/// Downloads, verifies and installs the available update, then relaunches.
/// Returns early (with the unchanged status) when nothing is available.
pub async fn install<R: Runtime>(app: &AppHandle<R>) -> UpdateStatus {
    let update = {
        let state = app.state::<UpdateState>();
        let mut inner = state.inner.lock().unwrap();
        match inner.update.clone() {
            Some(u) if !inner.busy => {
                inner.busy = true;
                u
            }
            _ => return inner.status.clone().unwrap_or_else(|| UpdateStatus::new(app.package_info().version.to_string())),
        }
    };

    mutate(app, |_, s| {
        s.phase = Phase::Downloading;
        s.downloaded = 0;
        s.total = None;
        s.message.clear();
    });

    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now() - PROGRESS_EVERY;
    let on_chunk = |chunk: usize, total: Option<u64>| {
        downloaded += chunk as u64;
        if last_emit.elapsed() < PROGRESS_EVERY {
            return;
        }
        last_emit = Instant::now();
        mutate(app, |_, s| {
            s.downloaded = downloaded;
            s.total = total;
        });
    };
    let on_finished = || {
        mutate(app, |_, s| {
            s.phase = Phase::Installing;
            s.downloaded = s.total.unwrap_or(s.downloaded);
        });
    };

    match update.download_and_install(on_chunk, on_finished).await {
        Ok(()) => {
            // Windows does not get here: the installer is running and the app
            // has exited. macOS and Linux have the new bundle in place.
            log::info!("update {} installed; relaunching", update.version);
            mutate(app, |inner, s| {
                inner.busy = false;
                s.phase = Phase::Installing;
                s.message = "Relaunching…".into();
            });
            app.restart();
        }
        Err(e) => {
            log::error!("update install failed: {e}");
            mutate(app, |inner, s| {
                inner.busy = false;
                s.phase = Phase::Error;
                s.message = explain(&e);
                s.manual = true;
            })
        }
    }
}

/// Remembers `version` as one not to nag about again.
pub fn skip<R: Runtime>(app: &AppHandle<R>, version: String) -> Result<UpdateStatus, DeckError> {
    let file = path(app)?;
    fs::write(&file, serde_json::to_string_pretty(&Stored { skipped: Some(version.clone()) })?)?;
    Ok(mutate(app, |inner, s| {
        inner.skipped = Some(version.clone());
        s.skipped = s.version.as_deref() == Some(version.as_str());
    }))
}

/// Background checks: one shortly after launch, then every [`RECHECK`].
pub fn start<R: Runtime>(app: AppHandle<R>) {
    if !enabled() {
        return;
    }
    std::thread::Builder::new()
        .name("sweetdeck-updater".into())
        .spawn(move || {
            std::thread::sleep(FIRST_CHECK_DELAY);
            loop {
                tauri::async_runtime::block_on(check(&app, false));
                std::thread::sleep(RECHECK);
            }
        })
        .expect("failed to start the updater thread");
}

/// macOS: "Check for Updates…" right under "About SweetDeck" in the app menu,
/// where Sparkle puts it. The rest of the menu is Tauri's default.
#[cfg(target_os = "macos")]
pub fn install_menu<R: Runtime>(app: &tauri::App<R>) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem};
    const CHECK_ID: &str = "check-for-updates";

    let handle = app.handle();
    let menu = Menu::default(handle)?;
    if let Some(app_menu) = menu.items()?.first().and_then(|item| item.as_submenu().cloned()) {
        let item = MenuItem::with_id(handle, CHECK_ID, "Check for Updates…", true, None::<&str>)?;
        app_menu.insert(&item, 1)?;
    }
    app.set_menu(menu)?;
    app.on_menu_event(|app, event| {
        if event.id().as_ref() == CHECK_ID {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                check(&app, true).await;
            });
        }
    });
    Ok(())
}
