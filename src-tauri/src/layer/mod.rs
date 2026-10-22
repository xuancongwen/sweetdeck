//! Where child webviews sit inside the window.
//!
//! On macOS Tauri positions child webviews itself and `Webview::set_position`
//! / `set_size` do what they say. On Linux (tauri-runtime-wry 2.12 / wry 0.57)
//! every child is packed into the window's vertical `GtkBox` and those two
//! calls are no-ops, so a deck comes up as a stack of full-width strips. This
//! module owns the difference: callers say where a webview should be and the
//! platform backend makes it so.
//!
//! Linux layout (see `linux.rs`):
//!
//! ```text
//! GtkWindow ─ GtkBox (tao) ─ GtkOverlay ─┬─ shell WebKitWebView   (fills)
//!                                        └─ GtkFixed (pass-through)
//!                                             ├─ col-… WebKitWebView
//!                                             └─ post-… WebKitWebView
//! ```

use tauri::{webview::Webview, LogicalPosition, LogicalSize, Runtime};

#[cfg(target_os = "linux")]
mod linux;

/// Takes over the shell webview right after it is created.
pub fn adopt_shell<R: Runtime>(webview: &Webview<R>) {
    #[cfg(target_os = "linux")]
    dispatch(webview, |pw| linux::adopt_shell(&pw));
    #[cfg(not(target_os = "linux"))]
    let _ = webview;
}

/// Takes over a column or poster webview right after it is created, at the
/// bounds that were passed to `add_child`.
pub fn adopt_child<R: Runtime>(
    webview: &Webview<R>,
    position: LogicalPosition<f64>,
    size: LogicalSize<f64>,
) {
    #[cfg(target_os = "linux")]
    {
        let (x, y, w, h) = ints(position, size);
        dispatch(webview, move |pw| linux::adopt_child(&pw, x, y, w, h));
    }
    #[cfg(not(target_os = "linux"))]
    let _ = (webview, position, size);
}

/// Moves and resizes a child webview (logical pixels, window coordinates).
pub fn place<R: Runtime>(
    webview: &Webview<R>,
    position: LogicalPosition<f64>,
    size: LogicalSize<f64>,
) -> tauri::Result<()> {
    #[cfg(target_os = "linux")]
    {
        let (x, y, w, h) = ints(position, size);
        dispatch(webview, move |pw| linux::place(&pw, x, y, w, h));
        Ok(())
    }
    #[cfg(not(target_os = "linux"))]
    {
        webview.set_position(position)?;
        webview.set_size(size)
    }
}

#[cfg(target_os = "linux")]
fn ints(position: LogicalPosition<f64>, size: LogicalSize<f64>) -> (i32, i32, i32, i32) {
    (
        position.x.round() as i32,
        position.y.round() as i32,
        size.width.round().max(1.0) as i32,
        size.height.round().max(1.0) as i32,
    )
}

/// Runs `f` on the GTK main thread with the native webview.
#[cfg(target_os = "linux")]
fn dispatch<R: Runtime>(
    webview: &Webview<R>,
    f: impl FnOnce(tauri::webview::PlatformWebview) + Send + 'static,
) {
    if let Err(e) = webview.with_webview(f) {
        log::warn!("layer: cannot reach native webview {}: {e}", webview.label());
    }
}
