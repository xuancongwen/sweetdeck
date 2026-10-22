//! Fallback for platforms without a content-blocker API binding (Windows).
//! Blocking is reported as failed and the webviews load unfiltered.

use std::path::Path;

use tauri::webview::PlatformWebview;

pub fn lookup(_storage_dir: &Path, _identifier: &str, found: impl FnOnce(bool) + 'static) {
    found(false);
}

pub fn compile(
    _storage_dir: &Path,
    _identifier: &str,
    _json: String,
    done: impl FnOnce(Result<(), String>) + 'static,
) {
    done(Err("ad blocking is not supported on this platform".into()));
}

pub fn attach(_pw: &PlatformWebview, _label: &str) {}
pub fn detach(_pw: &PlatformWebview, _label: &str) {}
