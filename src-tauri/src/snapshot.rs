//! Column snapshots for drag-to-reorder (`src/columns.ts`).
//!
//! Native webviews always paint above the shell and cannot be made
//! translucent, scaled or layered, so a Finder-style drag cannot move them
//! directly. Instead, when a drag begins the shell asks for a picture of every
//! column, swaps each live webview for its image, runs the whole gesture as
//! plain DOM and swaps the webviews back on drop. macOS renders the pictures
//! with `WKWebView.takeSnapshot`; other platforms return nothing and the
//! shell shows a labelled card in place of the page.

/// JPEG bytes of the view's current contents. An empty vector means the
/// platform cannot render one.
pub type Picture = Result<Vec<u8>, String>;

#[cfg(target_os = "macos")]
mod macos {
    use std::{cell::RefCell, rc::Rc};

    use block2::RcBlock;
    use objc2::{rc::Retained, runtime::AnyObject, MainThreadMarker};
    use objc2_app_kit::{
        NSBitmapImageFileType, NSBitmapImageRep, NSBitmapImageRepPropertyKey, NSImage,
    };
    use objc2_foundation::{NSDictionary, NSError};
    use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};
    use tauri::webview::PlatformWebview;

    use super::Picture;

    type Done = Rc<RefCell<Option<Box<dyn FnOnce(Picture)>>>>;

    fn fire(done: &Done, result: Picture) {
        if let Some(cb) = done.borrow_mut().take() {
            cb(result);
        }
    }

    /// Must run on the main thread (`Webview::with_webview` guarantees it).
    /// `done` is called exactly once, on the main thread, later.
    pub fn capture(pw: &PlatformWebview, done: impl FnOnce(Picture) + 'static) {
        let done: Done = Rc::new(RefCell::new(Some(Box::new(done))));
        let Some(mtm) = MainThreadMarker::new() else {
            fire(&done, Err("snapshot requested off the main thread".into()));
            return;
        };
        // SAFETY: Tauri documents `inner()` as the WKWebView pointer; it stays
        // valid while the closure given to `with_webview` runs.
        let Some(webview) = (unsafe { (pw.inner() as *const WKWebView).as_ref() }) else {
            fire(&done, Err("no WKWebView behind this column".into()));
            return;
        };

        // SAFETY: plain init on the main thread.
        let config = unsafe { WKSnapshotConfiguration::new(mtm) };
        // Capture what is on screen now instead of waiting for a pending
        // layout pass: the drag has just started and latency matters more
        // than freshness.
        unsafe { config.setAfterScreenUpdates(false) };

        let done_for_handler = done.clone();
        let handler = RcBlock::new(move |image: *mut NSImage, err: *mut NSError| {
            // SAFETY: WebKit passes either a live NSImage or null plus an
            // NSError; both are valid for the duration of the handler and
            // retaining the image is the documented way to keep it.
            let result = match unsafe { Retained::retain(image) } {
                Some(image) => encode_jpeg(&image),
                None => Err(unsafe { err.as_ref() }
                    .map(|e| e.localizedDescription().to_string())
                    .unwrap_or_else(|| "snapshot failed".into())),
            };
            fire(&done_for_handler, result);
        });
        // SAFETY: main thread; WebKit retains the block until it has run.
        unsafe { webview.takeSnapshotWithConfiguration_completionHandler(Some(&config), &handler) };
    }

    fn encode_jpeg(image: &NSImage) -> Picture {
        let tiff = image
            .TIFFRepresentation()
            .ok_or("snapshot has no bitmap data")?;
        let rep = NSBitmapImageRep::imageRepWithData(&tiff).ok_or("snapshot bitmap unreadable")?;
        let props = NSDictionary::<NSBitmapImageRepPropertyKey, AnyObject>::new();
        // SAFETY: an empty property dictionary leaves every option at its
        // default, which is a valid call.
        let data = unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::JPEG, &props) }
            .ok_or("JPEG encoding failed")?;
        Ok(data.to_vec())
    }
}

#[cfg(target_os = "macos")]
pub use macos::capture;

#[cfg(not(target_os = "macos"))]
pub fn capture(_pw: &tauri::webview::PlatformWebview, done: impl FnOnce(Picture) + 'static) {
    done(Ok(Vec::new()));
}
