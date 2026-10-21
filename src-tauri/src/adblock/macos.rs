//! macOS backend: `WKContentRuleListStore` + `WKUserContentController`.
//!
//! Every function here must run on the main thread (`WKContentRuleList` and
//! friends are main-thread only); `mod.rs` guarantees that by dispatching via
//! `run_on_main_thread` / `with_webview`.

use std::{cell::RefCell, path::PathBuf, rc::Rc};

use block2::RcBlock;
use objc2::{rc::Retained, MainThreadMarker};
use objc2_foundation::{NSError, NSString};
use objc2_web_kit::{WKContentRuleList, WKContentRuleListStore, WKWebView};
use tauri::webview::PlatformWebview;

thread_local! {
    /// The compiled list, owned by the main thread.
    static LIST: RefCell<Option<Retained<WKContentRuleList>>> = const { RefCell::new(None) };
}

type Done = Rc<RefCell<Option<Box<dyn FnOnce(Result<(), String>)>>>>;
type Completion = RcBlock<dyn Fn(*mut WKContentRuleList, *mut NSError)>;

fn fire(done: &Done, result: Result<(), String>) {
    if let Some(cb) = done.borrow_mut().take() {
        cb(result);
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

/// Looks the list up in WebKit's store and compiles it only when missing.
/// `done` runs on the main thread once either succeeded or failed.
pub fn compile(
    _storage_dir: PathBuf,
    identifier: String,
    json: String,
    done: impl FnOnce(Result<(), String>) + 'static,
) {
    let done: Done = Rc::new(RefCell::new(Some(Box::new(done))));
    let Some(mtm) = MainThreadMarker::new() else {
        fire(&done, Err("adblock compile called off the main thread".into()));
        return;
    };
    // SAFETY: plain class method, main thread asserted above.
    let Some(store) = (unsafe { WKContentRuleListStore::defaultStore(mtm) }) else {
        fire(&done, Err("WKContentRuleListStore unavailable".into()));
        return;
    };
    let id = NSString::from_str(&identifier);

    let store_for_compile = store.clone();
    let id_for_compile = id.clone();
    let done_for_lookup = done.clone();
    let lookup: Completion = RcBlock::new(move |list: *mut WKContentRuleList, _err: *mut NSError| {
        // SAFETY: `list` is null or a valid object owned by WebKit; retaining
        // it is the documented way to keep it past the handler.
        if let Some(list) = unsafe { Retained::retain(list) } {
            install(list);
            fire(&done_for_lookup, Ok(()));
            return;
        }
        // Not cached (first launch or lists changed): compile from JSON.
        let done_for_compile = done_for_lookup.clone();
        let compiled: Completion = RcBlock::new(move |list: *mut WKContentRuleList, err: *mut NSError| {
            match unsafe { Retained::retain(list) } {
                Some(list) => {
                    install(list);
                    fire(&done_for_compile, Ok(()));
                }
                None => fire(&done_for_compile, Err(describe(err))),
            }
        });
        let source = NSString::from_str(&json);
        // SAFETY: all arguments are live for the duration of the call; WebKit
        // copies the block and the strings.
        unsafe {
            store_for_compile.compileContentRuleListForIdentifier_encodedContentRuleList_completionHandler(
                Some(&id_for_compile),
                Some(&source),
                Some(&compiled),
            );
        }
    });
    // SAFETY: as above.
    unsafe {
        store.lookUpContentRuleListForIdentifier_completionHandler(Some(&id), Some(&lookup));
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
