//! macOS backend: `WKContentRuleListStore` + `WKUserContentController`.
//!
//! Every function here must run on the main thread (`WKContentRuleList` and
//! friends are main-thread only); `mod.rs` guarantees that by dispatching via
//! `run_on_main_thread` / `with_webview`.

use std::{cell::RefCell, path::Path, rc::Rc};

use block2::RcBlock;
use objc2::{rc::Retained, MainThreadMarker};
use objc2_foundation::{NSError, NSString};
use objc2_web_kit::{WKContentRuleList, WKContentRuleListStore, WKWebView};
use tauri::webview::PlatformWebview;

thread_local! {
    /// The compiled list, owned by the main thread.
    static LIST: RefCell<Option<Retained<WKContentRuleList>>> = const { RefCell::new(None) };
}

/// A callback that runs exactly once, from whichever WebKit completion
/// handler fires first.
type Once<T> = Rc<RefCell<Option<Box<dyn FnOnce(T)>>>>;
type Completion = RcBlock<dyn Fn(*mut WKContentRuleList, *mut NSError)>;

fn once<T: 'static>(f: impl FnOnce(T) + 'static) -> Once<T> {
    Rc::new(RefCell::new(Some(Box::new(f))))
}

fn fire<T>(slot: &Once<T>, value: T) {
    if let Some(cb) = slot.borrow_mut().take() {
        cb(value);
    }
}

fn describe(err: *mut NSError) -> String {
    // SAFETY: WebKit hands us either null or a live NSError for the duration
    // of the completion handler.
    unsafe { err.as_ref() }
        .map(|e| e.localizedDescription().to_string())
        .unwrap_or_else(|| "unknown WebKit error".into())
}

fn install(list: Retained<WKContentRuleList>) {
    LIST.with(|slot| *slot.borrow_mut() = Some(list));
}

/// WebKit's default store, or `None` off the main thread / when unavailable.
fn store() -> Option<Retained<WKContentRuleListStore>> {
    let mtm = MainThreadMarker::new()?;
    // SAFETY: plain class method, main thread asserted above.
    unsafe { WKContentRuleListStore::defaultStore(mtm) }
}

/// Looks the compiled list up in WebKit's store. On a hit it is installed
/// and `found` runs with `true`; otherwise with `false`. Main thread only.
pub fn lookup(_storage_dir: &Path, identifier: &str, found: impl FnOnce(bool) + 'static) {
    let found = once(found);
    let Some(store) = store() else {
        fire(&found, false);
        return;
    };
    let id = NSString::from_str(identifier);
    let handler: Completion = RcBlock::new(move |list: *mut WKContentRuleList, _err: *mut NSError| {
        // SAFETY: `list` is null or a valid object owned by WebKit; retaining
        // it is the documented way to keep it past the handler.
        match unsafe { Retained::retain(list) } {
            Some(list) => {
                install(list);
                fire(&found, true);
            }
            None => fire(&found, false),
        }
    });
    // SAFETY: all arguments are live for the duration of the call; WebKit
    // copies the block and the string.
    unsafe {
        store.lookUpContentRuleListForIdentifier_completionHandler(Some(&id), Some(&handler));
    }
}

/// Compiles `json` into WebKit's store under `identifier` and installs the
/// result. `done` runs on the main thread once it succeeded or failed.
pub fn compile(
    _storage_dir: &Path,
    identifier: &str,
    json: String,
    done: impl FnOnce(Result<(), String>) + 'static,
) {
    let done = once(done);
    let Some(store) = store() else {
        fire(&done, Err("WKContentRuleListStore unavailable off the main thread".into()));
        return;
    };
    let id = NSString::from_str(identifier);
    let source = NSString::from_str(&json);
    let handler: Completion = RcBlock::new(move |list: *mut WKContentRuleList, err: *mut NSError| {
        // SAFETY: see `lookup`.
        match unsafe { Retained::retain(list) } {
            Some(list) => {
                install(list);
                fire(&done, Ok(()));
            }
            None => fire(&done, Err(describe(err))),
        }
    });
    // SAFETY: all arguments are live for the duration of the call; WebKit
    // copies the block and the strings.
    unsafe {
        store.compileContentRuleListForIdentifier_encodedContentRuleList_completionHandler(
            Some(&id),
            Some(&source),
            Some(&handler),
        );
    }
}

fn wk_webview(pw: &PlatformWebview) -> Option<&WKWebView> {
    // SAFETY: Tauri documents `inner()` as the WKWebView pointer; it stays
    // valid while the closure given to `with_webview` runs.
    unsafe { (pw.inner() as *const WKWebView).as_ref() }
}

pub fn attach(pw: &PlatformWebview, label: &str) {
    let Some(webview) = wk_webview(pw) else { return };
    LIST.with(|slot| {
        if let Some(list) = slot.borrow().as_ref() {
            // SAFETY: main thread; `configuration()` returns a copy whose
            // userContentController is the live controller of this webview.
            unsafe { webview.configuration().userContentController().addContentRuleList(list) };
            log::debug!("adblock: attached to {label}");
        }
    });
}

pub fn detach(pw: &PlatformWebview, label: &str) {
    let Some(webview) = wk_webview(pw) else { return };
    // SAFETY: see `attach`.
    unsafe { webview.configuration().userContentController().removeAllContentRuleLists() };
    log::debug!("adblock: detached from {label}");
}
