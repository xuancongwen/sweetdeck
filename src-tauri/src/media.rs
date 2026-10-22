//! Media attachments for crossposts: images, GIFs and videos the Compose
//! dialog adds to a post.
//!
//! Files are copied into `<app local data>/media/<id>.<ext>` the moment the
//! user picks them, so a scheduled post still has its pictures if the
//! originals are moved or deleted. `posts.json` references them by
//! [`MediaAttachment`]; a post's files are removed with the post, and
//! anything no post references (an abandoned Compose dialog, a crash) is
//! swept at startup.
//!
//! Only formats every supported composer accepts are allowed in, and the
//! per-platform rules in [`check`] run before a post is queued — the poster
//! would otherwise discover the problem minutes or days later, in a hidden
//! webview, with no way to ask.

use std::{collections::HashSet, fs, path::PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

use crate::{
    columns::{new_column_id, DeckError},
    platforms::Platform,
};

const MEDIA_DIR: &str = "media";

/// Largest single file SweetDeck hands to a composer. The bytes travel into
/// the poster webview as base64 chunks through `Webview::eval` (the page has
/// no IPC and the sites' CSP would block any custom scheme), which is fine at
/// this size and gets slow well before the platforms' own video ceilings.
pub const MAX_FILE_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    Image,
    Gif,
    Video,
}

impl MediaKind {
    fn label(self) -> &'static str {
        match self {
            MediaKind::Image => "image",
            MediaKind::Gif => "GIF",
            MediaKind::Video => "video",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MediaAttachment {
    pub id: String,
    /// The user's file name: shown in the UI and given to the composer.
    pub name: String,
    pub mime: String,
    pub kind: MediaKind,
    pub size: u64,
    /// File name inside the media directory (`<id>.<ext>`), never a path.
    pub file: String,
}

/// MIME types SweetDeck accepts, with the extension the copy is stored under.
/// These are the formats all three composers take; anything else is refused
/// up front rather than failing inside the poster.
fn extension_for(mime: &str) -> Option<&'static str> {
    Some(match mime {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "video/mp4" => "mp4",
        "video/quicktime" => "mov",
        _ => return None,
    })
}

fn kind_for(mime: &str) -> MediaKind {
    if mime == "image/gif" {
        MediaKind::Gif
    } else if mime.starts_with("video/") {
        MediaKind::Video
    } else {
        MediaKind::Image
    }
}

pub fn media_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, DeckError> {
    let dir = app.path().app_local_data_dir()?.join(MEDIA_DIR);
    fs::create_dir_all(&dir)?;
    Ok(dir)
}

pub fn path_of<R: Runtime>(app: &AppHandle<R>, m: &MediaAttachment) -> Result<PathBuf, String> {
    if m.file.is_empty() || m.file.contains(['/', '\\']) || m.file.starts_with('.') {
        return Err(format!("invalid media file name `{}`", m.file));
    }
    Ok(media_dir(app).map_err(|e| e.to_string())?.join(&m.file))
}

fn describe(name: &str, mime: &str, size: u64) -> Result<(MediaKind, &'static str), String> {
    let ext = extension_for(mime).ok_or_else(|| {
        format!("`{name}`: unsupported type `{mime}` — use JPEG, PNG, WebP, GIF, MP4 or MOV")
    })?;
    if size == 0 {
        return Err(format!("`{name}` is empty"));
    }
    if size > MAX_FILE_BYTES {
        return Err(format!(
            "`{name}` is {}; SweetDeck can attach files up to {}",
            fmt_bytes(size),
            fmt_bytes(MAX_FILE_BYTES)
        ));
    }
    Ok((kind_for(mime), ext))
}

/// Stores a file the shell uploaded over IPC.
pub fn stage<R: Runtime>(
    app: &AppHandle<R>,
    name: &str,
    mime: &str,
    bytes: &[u8],
) -> Result<MediaAttachment, String> {
    let name = clean_name(name);
    let (kind, ext) = describe(&name, mime, bytes.len() as u64)?;
    let id = new_column_id();
    let file = format!("{id}.{ext}");
    let path = media_dir(app).map_err(|e| e.to_string())?.join(&file);
    fs::write(&path, bytes).map_err(|e| format!("could not store `{name}`: {e}"))?;
    Ok(MediaAttachment { id, name, mime: mime.to_string(), kind, size: bytes.len() as u64, file })
}

/// Re-checks an attachment the shell sends back with a post: the shell is the
/// only webview with IPC, but the record still has to match a real file.
pub fn verify<R: Runtime>(app: &AppHandle<R>, m: &mut MediaAttachment) -> Result<(), String> {
    let path = path_of(app, m)?;
    let meta = fs::metadata(&path).map_err(|_| format!("`{}` is no longer staged; attach it again", m.name))?;
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    if extension_for(&m.mime) != Some(ext) {
        return Err(format!("`{}`: type does not match its file", m.name));
    }
    m.kind = kind_for(&m.mime);
    m.size = meta.len();
    m.name = clean_name(&m.name);
    Ok(())
}

/// Fresh copies of a post's attachments, for a new post built from an old
/// one ("Post again", "Edit"). Each post owns its files — deleting a post
/// deletes them — so two posts never share one. An attachment whose file is
/// gone (pruned, or deleted by hand) fails the whole copy and is named.
pub fn duplicate<R: Runtime>(app: &AppHandle<R>, media: &[MediaAttachment]) -> Result<Vec<MediaAttachment>, String> {
    let mut copies = Vec::with_capacity(media.len());
    let mut missing = Vec::new();
    for m in media {
        let from = path_of(app, m)?;
        if !from.is_file() {
            missing.push(m.name.clone());
            continue;
        }
        let id = new_column_id();
        let ext = from.extension().and_then(|e| e.to_str()).unwrap_or("bin");
        let file = format!("{id}.{ext}");
        let to = media_dir(app).map_err(|e| e.to_string())?.join(&file);
        fs::copy(&from, &to).map_err(|e| format!("could not copy `{}`: {e}", m.name))?;
        copies.push(MediaAttachment { id, file, ..m.clone() });
    }
    if !missing.is_empty() {
        for c in &copies {
            remove(app, c);
        }
        return Err(format!("no longer available: {}", missing.join(", ")));
    }
    Ok(copies)
}

pub fn remove<R: Runtime>(app: &AppHandle<R>, m: &MediaAttachment) {
    if let Ok(path) = path_of(app, m) {
        if let Err(e) = fs::remove_file(&path) {
            if e.kind() != std::io::ErrorKind::NotFound {
                log::warn!("could not delete media {}: {e}", path.display());
            }
        }
    }
}

/// Deletes every file in the media directory that `keep` does not name.
pub fn sweep<R: Runtime>(app: &AppHandle<R>, keep: &HashSet<String>) {
    let Ok(dir) = media_dir(app) else { return };
    let Ok(entries) = fs::read_dir(&dir) else { return };
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if keep.contains(&name) || !entry.path().is_file() {
            continue;
        }
        if fs::remove_file(entry.path()).is_ok() {
            removed += 1;
        }
    }
    if removed > 0 {
        log::info!("swept {removed} orphaned media file(s)");
    }
}

/// Whether `platform`'s composer will take this set of attachments.
pub fn check(platform: Platform, media: &[MediaAttachment]) -> Result<(), String> {
    let name = platform.spec().name;
    let limits = platform.media_limits();
    if media.is_empty() {
        if limits.required {
            let what = if limits.image_bytes == 0 { "a video" } else { "a photo or video" };
            return Err(format!("{name} posts need {what} — text alone cannot be posted there"));
        }
        return Ok(());
    }
    if limits.max_items == 0 {
        return Err(format!("{name} posts cannot carry media"));
    }
    if media.len() > limits.max_items {
        return Err(format!(
            "{name} allows {} attachments; this post has {}",
            limits.max_items,
            media.len()
        ));
    }
    for m in media {
        let cap = match m.kind {
            MediaKind::Image => limits.image_bytes,
            MediaKind::Gif => limits.gif_bytes,
            MediaKind::Video => limits.video_bytes,
        };
        if cap == 0 {
            return Err(format!("{name} does not accept {} uploads (`{}`)", m.kind.label(), m.name));
        }
        if m.size > cap {
            return Err(format!(
                "{name} allows {}s up to {}; `{}` is {}",
                m.kind.label(),
                fmt_bytes(cap),
                m.name,
                fmt_bytes(m.size)
            ));
        }
    }
    if !limits.mixed && media.len() > 1 && media.iter().any(|m| m.kind != MediaKind::Image) {
        return Err(format!("on {name} a GIF or video has to be the only attachment"));
    }
    Ok(())
}

/// Strips directory parts and control characters; what is left is shown in
/// the UI and becomes the `File.name` the composer sees.
fn clean_name(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw);
    let cleaned: String = base.chars().filter(|c| !c.is_control()).take(120).collect();
    if cleaned.trim().is_empty() {
        "file".into()
    } else {
        cleaned
    }
}

pub fn fmt_bytes(n: u64) -> String {
    const MB: f64 = 1024.0 * 1024.0;
    if n >= 1024 * 1024 * 1024 {
        format!("{:.1} GB", n as f64 / (MB * 1024.0))
    } else if n >= 1024 * 1024 {
        format!("{:.0} MB", n as f64 / MB)
    } else {
        format!("{} KB", n.div_ceil(1024))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn att(kind: MediaKind, size: u64) -> MediaAttachment {
        let mime = match kind {
            MediaKind::Image => "image/png",
            MediaKind::Gif => "image/gif",
            MediaKind::Video => "video/mp4",
        };
        MediaAttachment {
            id: "a".into(),
            name: "a".into(),
            mime: mime.into(),
            kind,
            size,
            file: "a.bin".into(),
        }
    }

    #[test]
    fn x_takes_four_images_or_one_video() {
        let img = att(MediaKind::Image, 1024);
        assert!(check(Platform::X, &[img.clone(), img.clone(), img.clone(), img.clone()]).is_ok());
        assert!(check(Platform::X, &vec![img.clone(); 5]).is_err());
        assert!(check(Platform::X, &[att(MediaKind::Video, 1024)]).is_ok());
        assert!(check(Platform::X, &[att(MediaKind::Video, 1024), img.clone()]).is_err());
        assert!(check(Platform::X, &[att(MediaKind::Image, 6 * 1024 * 1024)]).is_err());
    }

    #[test]
    fn threads_mixes_and_linkedin_refuses_gifs() {
        assert!(check(Platform::Threads, &[att(MediaKind::Video, 1024), att(MediaKind::Image, 1024)]).is_ok());
        assert!(check(Platform::Linkedin, &[att(MediaKind::Gif, 1024)]).is_err());
        assert!(check(Platform::Facebook, &[att(MediaKind::Image, 1024), att(MediaKind::Video, 1024)]).is_ok());
        assert!(check(Platform::Facebook, &[att(MediaKind::Gif, 1024)]).is_err());
        assert!(check(Platform::Instagram, &[att(MediaKind::Image, 1024), att(MediaKind::Video, 1024)]).is_ok());
        assert!(check(Platform::Instagram, &[att(MediaKind::Gif, 1024)]).is_err());
    }

    #[test]
    fn media_first_sites_refuse_text_only_posts() {
        assert!(check(Platform::Instagram, &[]).is_err());
        assert!(check(Platform::Tiktok, &[]).is_err());
        assert!(check(Platform::X, &[]).is_ok());
        assert!(check(Platform::Tiktok, &[att(MediaKind::Video, 1024)]).is_ok());
        assert!(check(Platform::Tiktok, &[att(MediaKind::Image, 1024)]).is_err());
    }

    #[test]
    fn names_are_basenames_without_controls() {
        assert_eq!(clean_name("/tmp/dir/pic\u{7}.png"), "pic.png");
        assert_eq!(clean_name("C:\\x\\y.jpg"), "y.jpg");
        assert_eq!(clean_name("   "), "file");
    }
}
