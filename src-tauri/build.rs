//! Build script. Declares the app's IPC commands in the Tauri "app manifest" so
//! that tauri-build generates `allow-<command>` / `deny-<command>` permissions.
//! Those are referenced from `capabilities/default.json`; any webview that is
//! not listed there (i.e. every remote column) cannot call them.

fn main() {
    // The Polar settings are compiled in with `option_env!` (src/license.rs).
    for var in ["SWEETDECK_POLAR_ORG_ID", "SWEETDECK_CHECKOUT_URL", "SWEETDECK_POLAR_API"] {
        println!("cargo:rerun-if-env-changed={var}");
    }
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "get_deck",
            "list_platforms",
            "add_column",
            "remove_column",
            "reorder_columns",
            "set_column_bounds",
            "set_columns_visible",
            "column_action",
            "set_column_width",
            "snapshot_column",
            "get_adblock",
            "set_adblock",
            "get_rules",
            "refresh_rules",
            "list_posts",
            "create_post",
            "cancel_post",
            "retry_post",
            "delete_post",
            "clear_history",
            "check_targets",
            "set_show_poster",
            "stage_media",
            "copy_media",
            "discard_media",
            "get_license",
            "activate_license",
            "refresh_license",
            "deactivate_license",
            "open_checkout",
            "get_update",
            "check_update",
            "install_update",
            "skip_update",
            "open_releases",
        ])),
    )
    .expect("failed to run tauri-build");
}
