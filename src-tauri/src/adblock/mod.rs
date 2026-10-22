//! Bundled ad / tracker blocking for the column webviews.
//!
//! Both WebKit flavours SweetDeck runs on accept the same *content blocker*
//! rule format (the JSON that Safari content-blocking extensions use):
//! `WKContentRuleList` on macOS and `WebKitUserContentFilter` on WebKitGTK.
//! WebKit compiles the rules into a byte-code matcher and enforces them in
//! the network layer, before a request is made. Nothing is proxied and no
//! JavaScript runs in the page for this; it is independent of the DOM
//! stripping injections.
//!
//! Pipeline:
//!
//! 1. `adblock/easylist.txt` + `adblock/easyprivacy.txt` are compiled into
//!    the binary (`include_str!`). No list is ever fetched at runtime.
//! 2. On first use they are converted to content-blocker JSON with Brave's
//!    `adblock` crate on a worker thread (~0.1 s for ~110 k rules).
//! 3. On the main thread WebKit compiles the JSON and caches the result under
//!    an identifier derived from the list contents. Later launches only look
//!    the compiled list up, which is instant.
//! 4. Every column (and poster) webview gets the list attached right after it
//!    is created. The global toggle attaches/detaches the list on all live
//!    webviews and reloads them; webviews are never recreated.
//!
//! All WebKit objects involved are main-thread only, so the compiled list is
//! kept in a thread-local on the main thread (see the `native` backends) and
//! every operation that touches it is dispatched there.

use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};

use serde::Serialize;
use tauri::{webview::Webview, AppHandle, Emitter, EventTarget, Manager, Runtime};

use crate::columns::{column_webviews, SHELL_WEBVIEW};

#[cfg(target_os = "macos")]
#[path = "macos.rs"]
mod native;
#[cfg(target_os = "linux")]
#[path = "linux.rs"]
mod native;
/// Platforms with a content-blocker binding in this code base.
const SUPPORTED: bool = cfg!(any(target_os = "macos", target_os = "linux"));

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
#[path = "stub.rs"]
mod native;

pub const ADBLOCK_EVENT: &str = "deck://adblock";

/// Bundled filter lists, in the order they are fed to the converter.
struct FilterList {
    name: &'static str,
    text: &'static str,
}

const LISTS: &[FilterList] = &[
    FilterList {
        name: "EasyList",
        text: include_str!("../../adblock/easylist.txt"),
    },
    FilterList {
        name: "EasyPrivacy",
        text: include_str!("../../adblock/easyprivacy.txt"),
    },
];

/// Bump whenever `convert` changes its output for the same input so that
/// WebKit's cache (keyed by `list_identifier`) is not reused.
const FORMAT_VERSION: u32 = 1;

/// Safari / WebKit refuse to compile a list with more rules than this.
const MAX_RULES: usize = 150_000;

// ------------------------------------------------------------------- status

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CompileState {
    /// Nothing compiled yet (adblock has not been enabled this session).
    Idle,
    Compiling,
    Ready,
    Failed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdblockStatus {
    /// false on Windows: WebView2 has no content-blocker API, so the toggle
    /// is shown disabled instead of as a failure that invites retries.
    pub supported: bool,
    pub enabled: bool,
    pub state: CompileState,
    /// Number of content-blocker rules in the compiled list (0 until ready).
    pub rules: usize,
    pub lists: Vec<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

struct Inner {
    state: CompileState,
    rules: usize,
    message: Option<String>,
    /// Callbacks waiting for the current compilation; run on the main thread.
    waiting: Vec<Box<dyn FnOnce() + Send>>,
}

/// Managed Tauri state.
pub struct AdblockState {
    /// Mirrors `Deck::adblock` so webview creation can check it without the
    /// deck lock.
    enabled: AtomicBool,
    inner: Mutex<Inner>,
}

impl Default for AdblockState {
    fn default() -> Self {
        AdblockState {
            enabled: AtomicBool::new(true),
            inner: Mutex::new(Inner {
                state: CompileState::Idle,
                rules: 0,
                message: None,
                waiting: Vec::new(),
            }),
        }
    }
}

impl AdblockState {
    pub fn enabled(&self) -> bool {
        self.enabled.load(Ordering::Relaxed)
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::Relaxed);
    }

    pub fn status(&self) -> AdblockStatus {
        let inner = self.inner.lock().unwrap();
        AdblockStatus {
            supported: SUPPORTED,
            enabled: self.enabled(),
            state: inner.state,
            rules: inner.rules,
            lists: LISTS.iter().map(|l| l.name).collect(),
            message: inner.message.clone(),
        }
    }

    fn ready(&self) -> bool {
        self.inner.lock().unwrap().state == CompileState::Ready
    }
}

fn emit_status<R: Runtime>(app: &AppHandle<R>) {
    let status = app.state::<AdblockState>().status();
    let _ = app.emit_to(EventTarget::webview(SHELL_WEBVIEW), ADBLOCK_EVENT, status);
}

// --------------------------------------------------------------- conversion

/// Stable identifier for the compiled list: hash of the bundled sources plus
/// the converter version. WebKit caches compiled lists under this name.
fn list_identifier() -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let mut feed = |bytes: &[u8]| {
        for b in bytes {
            h = (h ^ *b as u64).wrapping_mul(0x0100_0000_01b3);
        }
    };
    feed(&FORMAT_VERSION.to_le_bytes());
    for list in LISTS {
        feed(list.name.as_bytes());
        feed(list.text.as_bytes());
    }
    format!("sweetdeck-adblock-{h:016x}")
}

/// ABP-syntax lists → content-blocker JSON. Runs off the main thread.
///
/// Only *network* rules are converted. The lists' generic cosmetic rules
/// (`##.ad-banner` and friends) would be injected into every page as one
/// enormous selector list for little gain: the supported platforms serve their
/// promoted posts first-party, and those are handled by the per-site
/// injections in `src-tauri/injections/`. Leaving them out also keeps the
/// rule count well under WebKit's limit.
fn convert() -> Result<(String, usize), String> {
    use adblock::lists::{FilterSet, ParseOptions, RuleTypes};

    let opts = ParseOptions {
        rule_types: RuleTypes::NetworkOnly,
        ..ParseOptions::default()
    };
    // `debug = true` keeps the raw lines around; the converter needs them.
    let mut set = FilterSet::new(true);
    for list in LISTS {
        set.add_filter_list(list.text.to_string(), opts);
    }
    let (rules, _used) = set
        .into_content_blocking()
        .map_err(|_| "filter set was not created in debug mode".to_string())?;
    if rules.len() > MAX_RULES {
        return Err(format!(
            "{} rules exceed WebKit's limit of {MAX_RULES}; trim the bundled lists",
            rules.len()
        ));
    }
    let json = serde_json::to_string(&rules).map_err(|e| e.to_string())?;
    Ok((json, rules.len()))
}

// ---------------------------------------------------------------- lifecycle

/// Makes sure the compiled list is available, then runs `done` on the main
/// thread. `done` also runs (immediately) when compilation has failed, so
/// callers can always proceed; they just get no blocking.
pub fn prepare<R: Runtime>(app: &AppHandle<R>, done: impl FnOnce() + Send + 'static) {
    let state = app.state::<AdblockState>();
    {
        let mut inner = state.inner.lock().unwrap();
        match inner.state {
            CompileState::Ready => {
                drop(inner);
                let _ = app.run_on_main_thread(done);
                return;
            }
            CompileState::Compiling => {
                inner.waiting.push(Box::new(done));
                return;
            }
            // `Failed` retries: the user may toggle again after fixing a list.
            CompileState::Idle | CompileState::Failed => {
                inner.state = CompileState::Compiling;
                inner.message = None;
                inner.waiting.push(Box::new(done));
            }
        }
    }
    emit_status(app);

    let storage_dir = app
        .path()
        .app_local_data_dir()
        .map(|d| d.join("adblock"))
        .unwrap_or_else(|_| std::env::temp_dir().join("sweetdeck-adblock"));

    let worker_app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("adblock-convert".into())
        .spawn(move || {
            let converted = convert();
            let main_app = worker_app.clone();
            let dispatched = worker_app.run_on_main_thread(move || match converted {
                Err(e) => finish(&main_app, Err(e)),
                Ok((json, rules)) => {
                    let identifier = list_identifier();
                    log::info!("adblock: compiling {rules} rules as {identifier}");
                    native::compile(storage_dir, identifier, json, move |result| {
                        finish(&main_app, result.map(|()| rules))
                    });
                }
            });
            if let Err(e) = dispatched {
                log::error!("adblock: main thread unavailable: {e}");
            }
        });
    if let Err(e) = spawned {
        finish(app, Err(format!("could not start converter thread: {e}")));
    }
}

/// Records the outcome of a compilation and releases everyone waiting on it.
fn finish<R: Runtime>(app: &AppHandle<R>, result: Result<usize, String>) {
    let state = app.state::<AdblockState>();
    let waiting = {
        let mut inner = state.inner.lock().unwrap();
        match result {
            Ok(rules) => {
                inner.state = CompileState::Ready;
                inner.rules = rules;
                inner.message = None;
                log::info!("adblock: ready ({rules} rules)");
            }
            Err(e) => {
                inner.state = CompileState::Failed;
                inner.rules = 0;
                log::error!("adblock: {e}");
                inner.message = Some(e);
            }
        }
        std::mem::take(&mut inner.waiting)
    };
    emit_status(app);
    for cb in waiting {
        cb();
    }
}

/// Attaches the compiled list to a freshly created webview. No-op unless
/// blocking is enabled and the list is ready; call it right after
/// `add_child` so the list is in place before sub-resources load.
pub fn attach<R: Runtime>(app: &AppHandle<R>, webview: &Webview<R>) {
    let state = app.state::<AdblockState>();
    if !state.enabled() || !state.ready() {
        return;
    }
    let label = webview.label().to_string();
    if let Err(e) = webview.with_webview(move |pw| native::attach(&pw, &label)) {
        log::warn!("adblock: cannot reach native webview {}: {e}", webview.label());
    }
}

pub fn detach<R: Runtime>(webview: &Webview<R>) {
    let label = webview.label().to_string();
    if let Err(e) = webview.with_webview(move |pw| native::detach(&pw, &label)) {
        log::warn!("adblock: cannot reach native webview {}: {e}", webview.label());
    }
}

/// Global toggle. Attaches or detaches the list on every column webview and
/// reloads them so the change applies to the current page too. Persisting
/// the flag in `deck.json` is the caller's job.
pub fn set_enabled<R: Runtime>(app: &AppHandle<R>, enabled: bool) {
    app.state::<AdblockState>().set_enabled(enabled);
    if enabled {
        let app2 = app.clone();
        prepare(app, move || apply_all(&app2, true));
    } else {
        apply_all(app, false);
    }
    emit_status(app);
}

fn apply_all<R: Runtime>(app: &AppHandle<R>, enabled: bool) {
    for webview in column_webviews(app) {
        if enabled {
            attach(app, &webview);
        } else {
            detach(&webview);
        }
        // `with_webview` and `reload` go through the same main-thread queue,
        // so the reload always sees the updated rule set.
        if let Err(e) = webview.reload() {
            log::warn!("adblock: reload of {} failed: {e}", webview.label());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_lists_convert_within_webkit_limits() {
        let (json, rules) = convert().expect("bundled lists convert");
        assert!(rules > 50_000, "suspiciously few rules: {rules}");
        assert!(rules <= MAX_RULES, "{rules} rules exceed WebKit's limit");
        assert_eq!(json.matches("\"url-filter\"").count(), rules);
        // Network rules only: no cosmetic selectors should survive.
        assert!(!json.contains("css-display-none"));
        // A well-known tracker host from EasyPrivacy becomes a block rule.
        assert!(json.contains("google-analytics"));
    }

    #[test]
    fn identifier_is_stable_and_namespaced() {
        let id = list_identifier();
        assert_eq!(id, list_identifier());
        assert!(id.starts_with("sweetdeck-adblock-"), "{id}");
    }
}
