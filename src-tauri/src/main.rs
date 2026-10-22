// Prevents an additional console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(target_os = "linux")]
    wayland_workaround();
    sweetdeck_lib::run()
}

/// WebKitGTK's DMA-BUF renderer makes GTK3 draw the whole toplevel through a
/// GL context. On Wayland compositors with explicit sync (Hyprland, and
/// NVIDIA's EGL in particular) GTK3 then commits a plain shared-memory
/// buffer on a surface Mesa has already bound to a syncobj, and the
/// compositor kills the connection with
/// `wp_linux_drm_syncobj_surface_v1: Missing acquire timeline`
/// ("Error 71 (Protocol error) dispatching to Wayland display").
///
/// Disabling the DMA-BUF renderer keeps WebKit on its shared-memory path,
/// which every compositor accepts. Set the variable yourself (to anything,
/// including an empty string) to keep control of it.
#[cfg(target_os = "linux")]
fn wayland_workaround() {
    const KEY: &str = "WEBKIT_DISABLE_DMABUF_RENDERER";
    let wayland = std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty());
    if wayland && std::env::var_os(KEY).is_none() {
        // Runs before any other thread exists and before GTK or WebKit
        // have read their environment.
        std::env::set_var(KEY, "1");
    }
}
