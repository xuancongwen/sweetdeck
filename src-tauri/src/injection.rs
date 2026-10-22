//! Assembles the document-start script for a column webview.
//!
//! Layout of the generated script:
//!
//! ```text
//! (() => {
//!   const SD_CONFIG = { platform, css, navVisible };   // JSON-encoded by Rust
//!   <injections/common.js>                             // runtime + style injector
//!   <injections/<platform>.js>                         // site-specific cleaners
//! })();
//! ```
//!
//! Tauri registers it with `WebviewBuilder::initialization_script`, which maps
//! to a WebKit *user script* at document-start, main frame only. It runs
//! before any of the site's own JavaScript, on every navigation inside that
//! webview, and cannot be removed by the page.

use crate::{columns::ColumnConfig, media::MediaAttachment};

const COMMON_JS: &str = include_str!("../injections/common.js");
const POSTER_JS: &str = include_str!("../injections/poster.js");

use crate::platforms::Platform;

pub fn build_init_script(col: &ColumnConfig) -> String {
    let spec = col.platform.spec();
    let config = serde_json::json!({
        "platform": col.platform,
        "css": spec.css,
        "navVisible": col.nav_visible,
    });
    format!(
        "(() => {{\n\"use strict\";\nconst SD_CONFIG = {config};\n{common}\n{site}\n}})();",
        config = config,
        common = COMMON_JS,
        site = spec.js,
    )
}

/// JS snippet run via `Webview::eval` to flip the site's own nav on/off.
pub fn set_nav_script(visible: bool) -> String {
    format!("window.__sweetdeck && window.__sweetdeck.setNavVisible({visible});")
}

/// Document-start script for a *poster* webview (see `posts.rs`). It carries
/// the text so the page-side script can verify the composer was pre-filled,
/// the attachments' names, types and sizes (the bytes follow over
/// `Webview::eval` once the composer is open), and an `id` unique to this
/// attempt: the script keys its "already clicked Post" marker on it so a page
/// navigation after posting does not restart the flow and post twice.
pub fn build_poster_script(platform: Platform, text: &str, media: &[MediaAttachment], id: &str, check: bool) -> String {
    let media: Vec<serde_json::Value> = media
        .iter()
        .map(|m| serde_json::json!({ "name": m.name, "type": m.mime, "size": m.size }))
        .collect();
    let config = serde_json::json!({
        "mode": "poster",
        "platform": platform,
        "text": text,
        "media": media,
        "id": id,
        "check": check,
    });
    format!("(() => {{\n\"use strict\";\nconst SD_CONFIG = {config};\n{POSTER_JS}\n}})();")
}
