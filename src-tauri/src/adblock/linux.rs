//! WebKitGTK backend: `WebKitUserContentFilterStore` + `WebKitUserContentManager`.
//!
//! The `webkit2gtk` Rust bindings do not wrap the content-filter API, so this
//! goes through `webkit2gtk-sys` directly. Everything runs on the GTK main
//! thread (`mod.rs` dispatches there), which is also where the GIO async
//! callbacks are delivered.

use std::{cell::Cell, cell::RefCell, path::Path, ptr, rc::Rc};

use tauri::webview::PlatformWebview;
use webkit2gtk::{
    gio,
    glib::{self, translate::*},
    WebViewExt,
};
use webkit2gtk_sys as ffi;

thread_local! {
    static STORE: Cell<*mut ffi::WebKitUserContentFilterStore> = const { Cell::new(ptr::null_mut()) };
    /// The compiled filter, owned by the main thread (ref held forever).
    static FILTER: Cell<*mut ffi::WebKitUserContentFilter> = const { Cell::new(ptr::null_mut()) };
}

/// A callback that runs exactly once, from whichever GIO completion fires.
type Once<T> = Rc<RefCell<Option<Box<dyn FnOnce(T)>>>>;
type Callback = Box<dyn FnOnce(Result<*mut ffi::WebKitUserContentFilter, glib::Error>)>;

fn once<T: 'static>(f: impl FnOnce(T) + 'static) -> Once<T> {
    Rc::new(RefCell::new(Some(Box::new(f))))
}

fn fire<T>(slot: &Once<T>, value: T) {
    if let Some(cb) = slot.borrow_mut().take() {
        cb(value);
    }
}

fn install(filter: *mut ffi::WebKitUserContentFilter) {
    FILTER.with(|slot| {
        let old = slot.replace(filter);
        if !old.is_null() {
            // SAFETY: we owned that reference.
            unsafe { ffi::webkit_user_content_filter_unref(old) };
        }
    });
}

unsafe extern "C" fn load_done(
    source: *mut glib::gobject_ffi::GObject,
    result: *mut gio::ffi::GAsyncResult,
    user_data: glib::ffi::gpointer,
) {
    let cb: Box<Callback> = Box::from_raw(user_data as *mut Callback);
    let mut error = ptr::null_mut();
    let filter = ffi::webkit_user_content_filter_store_load_finish(
        source as *mut ffi::WebKitUserContentFilterStore,
        result,
        &mut error,
    );
    cb(if filter.is_null() { Err(from_glib_full(error)) } else { Ok(filter) });
}

unsafe extern "C" fn save_done(
    source: *mut glib::gobject_ffi::GObject,
    result: *mut gio::ffi::GAsyncResult,
    user_data: glib::ffi::gpointer,
) {
    let cb: Box<Callback> = Box::from_raw(user_data as *mut Callback);
    let mut error = ptr::null_mut();
    let filter = ffi::webkit_user_content_filter_store_save_finish(
        source as *mut ffi::WebKitUserContentFilterStore,
        result,
        &mut error,
    );
    cb(if filter.is_null() { Err(from_glib_full(error)) } else { Ok(filter) });
}

fn store(storage_dir: &Path) -> Result<*mut ffi::WebKitUserContentFilterStore, String> {
    STORE.with(|slot| {
        if slot.get().is_null() {
            std::fs::create_dir_all(storage_dir).map_err(|e| e.to_string())?;
            let path = storage_dir.to_string_lossy().into_owned();
            // SAFETY: `path` outlives the call; the store is a GObject we keep
            // one reference to for the life of the process.
            let s = unsafe { ffi::webkit_user_content_filter_store_new(path.to_glib_none().0) };
            if s.is_null() {
                return Err("webkit_user_content_filter_store_new returned NULL".into());
            }
            slot.set(s);
        }
        Ok(slot.get())
    })
}

/// Loads the compiled filter from the on-disk store. On a hit it is installed
/// and `found` runs with `true`; otherwise with `false`. Main thread only.
pub fn lookup(storage_dir: &Path, identifier: &str, found: impl FnOnce(bool) + 'static) {
    let found = once(found);
    let store = match store(storage_dir) {
        Ok(s) => s,
        Err(e) => {
            log::warn!("adblock: {e}");
            fire(&found, false);
            return;
        }
    };
    let on_load: Callback = Box::new(move |result| match result {
        Ok(filter) => {
            install(filter);
            fire(&found, true);
        }
        Err(_) => fire(&found, false),
    });
    // SAFETY: the store is a live GObject we hold a reference to; the
    // callback box is reclaimed exactly once in `load_done`.
    unsafe {
        ffi::webkit_user_content_filter_store_load(
            store,
            identifier.to_glib_none().0,
            ptr::null_mut(),
            Some(load_done),
            Box::into_raw(Box::new(on_load)) as glib::ffi::gpointer,
        );
    }
}

/// Compiles `json` into the on-disk store under `identifier` and installs the
/// result. `done` runs on the main thread once it succeeded or failed.
pub fn compile(
    storage_dir: &Path,
    identifier: &str,
    json: String,
    done: impl FnOnce(Result<(), String>) + 'static,
) {
    let done = once(done);
    let store = match store(storage_dir) {
        Ok(s) => s,
        Err(e) => {
            fire(&done, Err(e));
            return;
        }
    };
    let on_save: Callback = Box::new(move |result| match result {
        Ok(filter) => {
            install(filter);
            fire(&done, Ok(()));
        }
        Err(e) => fire(&done, Err(e.to_string())),
    });
    let bytes = glib::Bytes::from_owned(json.into_bytes());
    // SAFETY: WebKit copies the source synchronously; the callback box is
    // reclaimed exactly once in `save_done`.
    unsafe {
        ffi::webkit_user_content_filter_store_save(
            store,
            identifier.to_glib_none().0,
            bytes.to_glib_none().0,
            ptr::null_mut(),
            Some(save_done),
            Box::into_raw(Box::new(on_save)) as glib::ffi::gpointer,
        );
    }
}

fn manager(pw: &PlatformWebview) -> Option<webkit2gtk::UserContentManager> {
    pw.inner().user_content_manager()
}

pub fn attach(pw: &PlatformWebview, label: &str) {
    let Some(manager) = manager(pw) else { return };
    FILTER.with(|slot| {
        let filter = slot.get();
        if !filter.is_null() {
            // SAFETY: main thread; both pointers are live GObjects/boxed types.
            unsafe { ffi::webkit_user_content_manager_add_filter(manager.to_glib_none().0, filter) };
            log::debug!("adblock: attached to {label}");
        }
    });
}

pub fn detach(pw: &PlatformWebview, label: &str) {
    let Some(manager) = manager(pw) else { return };
    // SAFETY: see `attach`.
    unsafe { ffi::webkit_user_content_manager_remove_all_filters(manager.to_glib_none().0) };
    log::debug!("adblock: detached from {label}");
}
