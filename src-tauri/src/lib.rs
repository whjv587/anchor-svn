pub mod commands;
pub mod config;
pub mod conflict;
pub mod diff_engine;
pub mod error;
pub mod state;
pub mod svn;
pub mod watcher;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::Manager;

use crate::config::ConfigStore;
use crate::state::AppState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let cfg_dir = app
                .path()
                .app_config_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("anchor-svn"));
            let store = ConfigStore::load(cfg_dir);
            app.manage(AppState::new(store));

            // Build native menu so standard Cmd+C/V/X/A/Z work flawlessly on macOS WKWebView
            let handle = app.handle();
            let app_submenu = Submenu::with_items(
                handle,
                "AnchorSVN",
                true,
                &[
                    &PredefinedMenuItem::about(handle, Some("About AnchorSVN"), None)?,
                    &PredefinedMenuItem::separator(handle)?,
                    &PredefinedMenuItem::services(handle, None)?,
                    &PredefinedMenuItem::separator(handle)?,
                    &PredefinedMenuItem::hide(handle, None)?,
                    &PredefinedMenuItem::hide_others(handle, None)?,
                    &PredefinedMenuItem::show_all(handle, None)?,
                    &PredefinedMenuItem::separator(handle)?,
                    &PredefinedMenuItem::quit(handle, None)?,
                ],
            )?;

            let edit_submenu = Submenu::with_items(
                handle,
                "Edit",
                true,
                &[
                    &PredefinedMenuItem::undo(handle, None)?,
                    &PredefinedMenuItem::redo(handle, None)?,
                    &PredefinedMenuItem::separator(handle)?,
                    &PredefinedMenuItem::cut(handle, None)?,
                    &PredefinedMenuItem::copy(handle, None)?,
                    &PredefinedMenuItem::paste(handle, None)?,
                    &PredefinedMenuItem::select_all(handle, None)?,
                ],
            )?;

            let window_submenu = Submenu::with_items(
                handle,
                "Window",
                true,
                &[
                    &PredefinedMenuItem::minimize(handle, None)?,
                    &PredefinedMenuItem::maximize(handle, None)?,
                    &PredefinedMenuItem::separator(handle)?,
                    &PredefinedMenuItem::close_window(handle, None)?,
                ],
            )?;

            let version_hint = MenuItem::with_id(
                handle,
                "svn115_info",
                "SVN 1.15 Support Ready",
                false,
                None::<&str>,
            )?;
            let help_submenu = Submenu::with_items(handle, "Help", true, &[&version_hint])?;

            let menu = Menu::with_items(
                handle,
                &[&app_submenu, &edit_submenu, &window_submenu, &help_submenu],
            )?;
            app.set_menu(menu)?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_platform,
            commands::get_config,
            commands::update_settings,
            commands::get_svn_version,
            commands::probe_svn_binary,
            commands::list_detected_svn_binaries_cmd,
            commands::upsert_working_copy,
            commands::set_working_copy_label,
            commands::set_working_copy_group,
            commands::remove_working_copy,
            commands::upsert_repository,
            commands::set_repository_label,
            commands::set_repository_group,
            commands::remove_repository,
            commands::upsert_bookmark_group,
            commands::remove_bookmark_group,
            commands::watch_working_copy,
            commands::unwatch_working_copy,
            commands::cancel_task,
            commands::svn_info,
            commands::svn_wc_disk_stats,
            commands::svn_status,
            commands::svn_checkout,
            commands::svn_update,
            commands::svn_commit,
            commands::svn_revert,
            commands::svn_add,
            commands::svn_delete,
            commands::svn_move,
            commands::svn_copy,
            commands::svn_diff_working,
            commands::svn_diff_revisions,
            commands::svn_image_diff,
            commands::svn_compare_file_revision,
            commands::svn_diff_summary,
            commands::svn_materialize_file,
            commands::svn_log,
            commands::svn_list,
            commands::svn_cat,
            commands::svn_blame,
            commands::svn_proplist,
            commands::svn_propset,
            commands::svn_propdel,
            commands::svn_add_to_ignore,
            commands::svn_lock,
            commands::svn_unlock,
            commands::svn_changelist_add,
            commands::svn_changelist_remove,
            commands::svn_resolve,
            commands::svn_inspect_conflict,
            commands::svn_save_conflict_resolution,
            commands::svn_switch,
            commands::svn_relocate,
            commands::svn_merge,
            commands::svn_merge_preflight,
            commands::svn_mergeinfo,
            commands::svn_cleanup,
            commands::svn_cleanup_preview,
            commands::svn_repair_move,
            commands::svn_revert_to_revision,
            commands::preview_unversioned,
            commands::move_to_trash,
            commands::svn_import,
            commands::dir_has_files,
            commands::svn_upgrade,
            commands::svn_export,
            commands::svn_create_patch,
            commands::svn_apply_patch,
            commands::svn_remote_mkdir,
            commands::svn_remote_delete,
            commands::svn_remote_move,
            commands::shelf_list,
            commands::shelf_create,
            commands::shelf_diff,
            commands::shelf_apply,
            commands::shelf_pop,
            commands::shelf_drop,
            commands::create_local_repo,
            commands::reveal_in_file_manager,
            commands::open_in_terminal,
            commands::open_in_external_editor,
            commands::open_file_with_mode,
            commands::list_saved_logins,
            commands::forget_saved_login,
            commands::forget_all_saved_logins,
        ])
        .run(tauri::generate_context!())
        .expect("error while running AnchorSVN");
}
