//! GTK backend: a `GtkOverlay` with the shell as its main child and a
//! `GtkFixed` layered above it for columns and posters. Everything here runs
//! on the GTK main thread (`mod.rs` dispatches there).

use std::cell::RefCell;

use gtk::prelude::*;
use tauri::webview::PlatformWebview;

thread_local! {
    /// The column layer, created by `adopt_shell`.
    static FIXED: RefCell<Option<gtk::Fixed>> = const { RefCell::new(None) };
}

fn layer() -> Option<gtk::Fixed> {
    FIXED.with(|f| f.borrow().clone())
}

/// Moves the shell out of tao's vertical box into an overlay that fills the
/// box, and hangs the column layer above it.
pub fn adopt_shell(pw: &PlatformWebview) {
    let shell = pw.inner();
    let Some(parent) = shell.parent() else {
        log::warn!("layer: shell webview has no parent yet");
        return;
    };
    let Some(vbox) = parent.downcast_ref::<gtk::Box>() else {
        return; // Already adopted, or an unexpected container.
    };
    vbox.remove(&shell);

    let overlay = gtk::Overlay::new();
    overlay.add(&shell);

    let fixed = gtk::Fixed::new();
    fixed.set_halign(gtk::Align::Fill);
    fixed.set_valign(gtk::Align::Fill);
    overlay.add_overlay(&fixed);
    // Input where no column sits falls through to the shell.
    overlay.set_overlay_pass_through(&fixed, true);

    vbox.pack_start(&overlay, true, true, 0);
    overlay.show_all();
    FIXED.with(|f| *f.borrow_mut() = Some(fixed));
    log::debug!("layer: shell adopted into overlay");
}

/// Moves a freshly created child out of the vertical box into the layer.
pub fn adopt_child(pw: &PlatformWebview, x: i32, y: i32, w: i32, h: i32) {
    let widget = pw.inner();
    let Some(fixed) = layer() else {
        log::warn!("layer: no column layer; child stays in the window box");
        return;
    };
    if let Some(parent) = widget.parent() {
        if parent == *fixed.upcast_ref::<gtk::Widget>() {
            fixed.move_(&widget, x, y);
            widget.set_size_request(w, h);
            return;
        }
        if let Some(container) = parent.downcast_ref::<gtk::Container>() {
            container.remove(&widget);
        }
    }
    widget.set_size_request(w, h);
    fixed.put(&widget, x, y);
    widget.show();
}

/// Moves and resizes a child inside the layer. A child that somehow is not
/// in the layer yet (the adopt closure is still queued) is adopted first.
pub fn place(pw: &PlatformWebview, x: i32, y: i32, w: i32, h: i32) {
    let widget = pw.inner();
    let Some(fixed) = layer() else { return };
    let in_layer = widget
        .parent()
        .is_some_and(|p| p == *fixed.upcast_ref::<gtk::Widget>());
    if !in_layer {
        adopt_child(pw, x, y, w, h);
        return;
    }
    widget.set_size_request(w, h);
    fixed.move_(&widget, x, y);
    if log::log_enabled!(log::Level::Trace) {
        let a = widget.allocation();
        log::trace!(
            "layer: place ({x},{y}) {w}x{h}; last allocation ({},{}) {}x{}",
            a.x(), a.y(), a.width(), a.height()
        );
    }
}
