//! Assembles the document-start script for a column webview.
//!
//! Layout of the generated script:
//!
//! ```text
//! (() => {
//!   const SD_CONFIG = { platform, css };               // JSON-encoded by Rust
//!   <injections/common.js>                             // runtime + style injector
//!   <injections/<platform>.js>                         // site-specific cleaners
//! })();
//! ```
//!
//! The CSS and JS texts come from `rules.rs`: the copy compiled into the
//! binary, or a newer signed bundle fetched out of band.
//!
//! Tauri registers it with `WebviewBuilder::initialization_script`, which maps
//! to a WebKit *user script* at document-start, main frame only. It runs
//! before any of the site's own JavaScript, on every navigation inside that
//! webview, and cannot be removed by the page.

use crate::{
    columns::ColumnConfig,
    media::MediaAttachment,
    platforms::Platform,
    rules::{self, RuleSet},
};

/// The sources come from the rule set in force when the webview is created
/// (`rules::current`): the compiled-in copy, or a newer signed bundle.
pub fn build_init_script(rules: &RuleSet, col: &ColumnConfig) -> String {
    let config = serde_json::json!({
        "platform": col.platform,
        "css": rules.text(&rules::css_path(col.platform)),
    });
    format!(
        "(() => {{\n\"use strict\";\nconst SD_CONFIG = {config};\n{common}\n{site}\n}})();",
        config = config,
        common = rules.text(rules::COMMON_JS),
        site = rules.text(&rules::js_path(col.platform)),
    )
}

/// Document-start script for a *poster* webview (see `posts.rs`). It carries
/// the text so the page-side script can verify the composer was pre-filled,
/// the attachments' names, types and sizes (the bytes follow over
/// `Webview::eval` once the composer is open), and an `id` unique to this
/// attempt: the script keys its "already clicked Post" marker on it so a page
/// navigation after posting does not restart the flow and post twice.
pub fn build_poster_script(
    rules: &RuleSet,
    platform: Platform,
    text: &str,
    media: &[MediaAttachment],
    id: &str,
    check: bool,
) -> String {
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
    let poster = rules.text(rules::POSTER_JS);
    format!("(() => {{\n\"use strict\";\nconst SD_CONFIG = {config};\n{poster}\n}})();")
}

/// Document-start script for a *remover* webview (see `posts.rs`): the
/// post's address and text, so the page-side script deletes only a post
/// that shows that text, and an `id` for its "already confirmed" marker.
pub fn build_remover_script(rules: &RuleSet, platform: Platform, url: &str, text: &str, id: &str, check: bool) -> String {
    let config = serde_json::json!({
        "mode": "remover",
        "platform": platform,
        "url": url,
        "text": text,
        "id": id,
        "check": check,
    });
    let remover = rules.text(rules::REMOVER_JS);
    format!("(() => {{\n\"use strict\";\nconst SD_CONFIG = {config};\n{remover}\n}})();")
}
