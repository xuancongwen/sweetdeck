//! SweetDeck: a multi-column social deck built on Tauri v2's multi-webview API.
//!
//! Architecture in one paragraph: a single native window hosts (a) the *shell*
//! webview, which renders the column chrome from `index.html`, and (b) one
//! native child webview per column, each pointed straight at the social
//! site's web client. Because every column is a top-level navigation in its
//! own WebKit view — not an `<iframe>` — `X-Frame-Options` and
//! `frame-ancestors` never apply. The shell measures its column slots and
//! tells Rust where to position the native views; Rust injects a document-
//! start user script per platform that strips the site down to its timeline.

mod adblock;
mod columns;
mod commands;
mod injection;
mod layer;
mod license;
mod media;
mod platforms;
mod posts;
mod rules;
mod snapshot;
mod update;

use tauri::{
    webview::WebviewBuilder, window::WindowBuilder, LogicalPosition, LogicalSize, Manager,
    WebviewUrl,
};

use columns::{load_deck, restore_columns, DeckState, MAIN_WINDOW, SHELL_WEBVIEW};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = env_logger::Builder::from_env(
        env_logger::Env::default().default_filter_or("sweetdeck_lib=info"),
    )
    .try_init();

    tauri::Builder::default()
        // System notifications when a post has been through its targets
        // (src/posts.rs); used from Rust only, so no capability is granted.
        .plugin(tauri_plugin_notification::init())
        // In-app updates (src/update.rs). Used from Rust only; the shell
        // reaches it through our own commands, not the plugin's JS API.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(DeckState::default())
        .manage(adblock::AdblockState::default())
        .manage(posts::PostStore::default())
        .manage(rules::RulesState::default())
        .manage(license::LicenseState::default())
        .manage(update::UpdateState::default())
        .invoke_handler(tauri::generate_handler![
            commands::get_deck,
            commands::list_platforms,
            commands::add_column,
            commands::remove_column,
            commands::reorder_columns,
            commands::set_column_bounds,
            commands::set_columns_visible,
            commands::column_action,
            commands::set_column_width,
            commands::snapshot_column,
            commands::get_adblock,
            commands::set_adblock,
            commands::get_rules,
            commands::refresh_rules,
            commands::list_posts,
            commands::create_post,
            commands::cancel_post,
            commands::retry_post,
            commands::delete_post,
            commands::clear_history,
            commands::check_targets,
            commands::stage_media,
            commands::copy_media,
            commands::discard_media,
            commands::get_license,
            commands::activate_license,
            commands::refresh_license,
            commands::deactivate_license,
            commands::open_checkout,
            commands::get_update,
            commands::check_update,
            commands::install_update,
            commands::skip_update,
            commands::open_releases,
        ])
        .setup(|app| {
            let handle = app.handle().clone();

            // 1. One plain window. No webview is attached by tauri.conf.json
            //    (`app.windows` is empty) so it can host multiple children.
            let window = WindowBuilder::new(app, MAIN_WINDOW)
                .title("SweetDeck")
                .inner_size(1440.0, 900.0)
                .min_inner_size(720.0, 480.0)
                .build()?;

            let scale = window.scale_factor()?;
            let size = window.inner_size()?.to_logical::<f64>(scale);

            // 2. The shell: our own HTML, full-window, auto-resizing. It is the
            //    only webview with IPC capabilities (see capabilities/default.json).
            //    `Object.prototype` is frozen here and only here. Tauri's
            //    `app.security.freezePrototype` would inject the freeze into every
            //    webview, and the sites in the columns assign to inherited
            //    `Object.prototype` members (Facebook's mobile runtime sets
            //    `URI.prototype.valueOf` and a module's `exports.constructor`);
            //    under a frozen prototype those strict-mode writes throw, which
            //    stalled Facebook sign-in.
            let shell = window.add_child(
                //    Tauri's native drag-drop handler is off: it would swallow
                //    every drag and report bare paths, and only for drags that
                //    carry paths (not Photos or browser images). WebKit handles
                //    the drag instead and the shell's HTML5 handlers receive
                //    `File` objects (see src/compose.ts).
                WebviewBuilder::new(SHELL_WEBVIEW, WebviewUrl::App(Default::default()))
                    .initialization_script("Object.freeze(Object.prototype);")
                    .auto_resize()
                    .zoom_hotkeys_enabled(false)
                    .disable_drag_drop_handler(),
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(size.width, size.height),
            )?;
            layer::adopt_shell(&shell);

            // 3. Restore persisted columns. Each becomes a native child webview
            //    parked off-screen until the shell reports its slot geometry.
            //    With ad blocking on, creation waits for the compiled rule
            //    list (instant from WebKit's cache; a few seconds on the very
            //    first launch) so it is attached before the sites load.
            // Newest verified rule bundle from an earlier launch, before any
            // column webview takes its document-start script from it.
            rules::init(&handle);

            let deck = load_deck(&handle).map_err(|e| e.to_string())?;
            let adblock_enabled = deck.adblock;
            app.state::<adblock::AdblockState>().set_enabled(adblock_enabled);
            *app.state::<DeckState>().deck.lock().unwrap() = deck;

            let restore = {
                let handle = handle.clone();
                move || {
                    if let Err(e) = restore_columns(&handle) {
                        log::error!("restoring columns failed: {e}");
                    }
                }
            };
            if adblock_enabled {
                adblock::prepare(&handle, restore);
            } else {
                restore();
            }

            // 4. Pro license: read the cached key now (the shell asks for it
            //    at boot) and re-validate with Polar in the background.
            license::load(&handle);
            license::start_revalidation(handle.clone());

            // 5. Scheduled / queued posts run on their own thread; posters are
            //    child webviews of this same window.
            posts::start_scheduler(handle.clone());

            // 6. Signed rule updates: a check after launch, then daily.
            rules::start(handle.clone());

            // 7. App updates: a check shortly after launch and every few hours;
            //    the shell shows the banner. macOS also gets the menu item.
            update::load(&handle);
            update::start(handle.clone());
            #[cfg(target_os = "macos")]
            update::install_menu(app)?;

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running SweetDeck");
}
