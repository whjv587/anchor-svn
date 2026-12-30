use std::path::Path;
use std::process::Command;

use chrono::Utc;
use tauri::{AppHandle, State};

use crate::diff_engine::{count_diff_stats, parse_unified_diff};
use crate::error::SvnError;
use crate::state::AppState;
use crate::svn::discovery::{discover_svn_binary, list_detected_svn_binaries, probe_svn_version};
use crate::svn::models::{
    AppConfig, AppSettings, AuthOptions, BlameLine, BookmarkGroup, CheckoutOptions, CleanupOptions,
    CommandOutputResult, CompareRevisionResult, ConflictFileInspection, DiffResult,
    DiffSummaryResult, ImageDiffData, LogEntry, MergeInfoResult, MergeOptions, MergePreflight,
    MergeResult, PropertyItem, RepoBookmark, RepoEntry, ShelfItem, StatusEntry, SvnVersionInfo,
    UpgradeResult, WcDiskStats, WcInfo, WorkingCopyBookmark,
};

#[tauri::command]
pub fn get_platform() -> String {
    std::env::consts::OS.to_string()
}

#[tauri::command]
pub fn get_config(state: State<'_, AppState>) -> AppConfig {
    state
        .config
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .data
        .clone()
}

#[tauri::command]
pub fn update_settings(
    state: State<'_, AppState>,
    settings: AppSettings,
) -> Result<AppConfig, SvnError> {
    let mut cfg = state.config.lock().unwrap_or_else(|e| e.into_inner());
    cfg.update_settings(settings)?;
    Ok(cfg.data.clone())
}

#[tauri::command]
pub fn get_svn_version(
    state: State<'_, AppState>,
    custom_path: Option<String>,
) -> Result<SvnVersionInfo, SvnError> {
    let configured = custom_path.or_else(|| {
        state
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .data
            .settings
            .svn_binary_path
            .clone()
    });
    let (bin, source) = discover_svn_binary(configured.as_deref())?;
    probe_svn_version(&bin, source)
}

#[tauri::command]
pub fn probe_svn_binary(custom_path: Option<String>) -> Result<SvnVersionInfo, SvnError> {
    let (bin, source) = discover_svn_binary(custom_path.as_deref())?;
    probe_svn_version(&bin, source)
}

#[tauri::command]
pub fn list_detected_svn_binaries_cmd() -> Vec<SvnVersionInfo> {
    list_detected_svn_binaries()
}

#[tauri::command]
pub fn upsert_working_copy(
    state: State<'_, AppState>,
    bookmark: WorkingCopyBookmark,
) -> Result<AppConfig, SvnError> {
    let mut cfg = state.config.lock().unwrap_or_else(|e| e.into_inner());
    cfg.upsert_working_copy(bookmark)?;
    Ok(cfg.data.clone())
}

#[tauri::command]
pub fn set_working_copy_label(
    state: State<'_, AppState>,
    id: String,
    label: Option<String>,
) -> Result<AppConfig, SvnError> {
    let mut cfg = state.config.lock().unwrap_or_else(|e| e.into_inner());
    cfg.set_working_copy_label(&id, label)?;
    Ok(cfg.data.clone())
}

#[tauri::command]
pub fn set_working_copy_group(
    state: State<'_, AppState>,
    id: String,
    group_id: Option<String>,
) -> Result<AppConfig, SvnError> {
    let mut cfg = state.config.lock().unwrap_or_else(|e| e.into_inner());
    cfg.set_working_copy_group(&id, group_id)?;
    Ok(cfg.data.clone())
}

#[tauri::command]
pub fn remove_working_copy(
    state: State<'_, AppState>,
    id: String,
) -> Result<AppConfig, SvnError> {
    let mut cfg = state.config.lock().unwrap_or_else(|e| e.into_inner());
    cfg.remove_working_copy(&id)?;
    Ok(cfg.data.clone())
}

#[tauri::command]
pub fn upsert_repository(
    state: State<'_, AppState>,
    repo: RepoBookmark,
) -> Result<AppConfig, SvnError> {
    let mut cfg = state.config.lock().unwrap_or_else(|e| e.into_inner());
    cfg.upsert_repository(repo)?;
    Ok(cfg.data.clone())
}

#[tauri::command]
pub fn set_repository_label(
    state: State<'_, AppState>,
    id: String,
    label: Option<String>,
) -> Result<AppConfig, SvnError> {
    let mut cfg = state.config.lock().unwrap_or_else(|e| e.into_inner());
    cfg.set_repository_label(&id, label)?;
    Ok(cfg.data.clone())
}

#[tauri::command]
pub fn set_repository_group(
    state: State<'_, AppState>,
    id: String,
    group_id: Option<String>,
) -> Result<AppConfig, SvnError> {
    let mut cfg = state.config.lock().unwrap_or_else(|e| e.into_inner());
    cfg.set_repository_group(&id, group_id)?;
    Ok(cfg.data.clone())
}

#[tauri::command]
pub fn remove_repository(state: State<'_, AppState>, id: String) -> Result<AppConfig, SvnError> {
    let mut cfg = state.config.lock().unwrap_or_else(|e| e.into_inner());
    cfg.remove_repository(&id)?;
    Ok(cfg.data.clone())
}

#[tauri::command]
pub fn upsert_bookmark_group(
    state: State<'_, AppState>,
    group: BookmarkGroup,
) -> Result<AppConfig, SvnError> {
    let mut cfg = state.config.lock().unwrap_or_else(|e| e.into_inner());
    cfg.upsert_bookmark_group(group)?;
    Ok(cfg.data.clone())
}

#[tauri::command]
pub fn remove_bookmark_group(
    state: State<'_, AppState>,
    id: String,
) -> Result<AppConfig, SvnError> {
    let mut cfg = state.config.lock().unwrap_or_else(|e| e.into_inner());
    cfg.remove_bookmark_group(&id)?;
    Ok(cfg.data.clone())
}

#[tauri::command]
pub async fn watch_working_copy(
    app: AppHandle,
    state: State<'_, AppState>,
    path: Option<String>,
) -> Result<(), SvnError> {
    let Some(p) = path else {
        return Ok(());
    };
    let path_buf = std::path::PathBuf::from(&p);
    if !path_buf.is_dir() {
        return Ok(());
    }

    // Fast path: already watched in LRU pool -> O(1) touch, zero OS watcher churn
    {
        let mut watcher = state.watcher.lock().unwrap_or_else(|e| e.into_inner());
        if watcher.touch_if_watched(&path_buf) {
            return Ok(());
        }
    }

    // Cold path: register recursive OS watcher on a blocking worker thread outside the mutex
    let app_clone = app.clone();
    let pb_clone = path_buf.clone();
    let created = tokio::task::spawn_blocking(move || {
        crate::watcher::create_watcher(app_clone, pb_clone)
    })
    .await;

    if let Ok(Ok(rec_watcher)) = created {
        let mut watcher = state.watcher.lock().unwrap_or_else(|e| e.into_inner());
        if !watcher.touch_if_watched(&path_buf) {
            watcher.insert_watcher(path_buf, rec_watcher);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn unwatch_working_copy(state: State<'_, AppState>, path: String) -> Result<(), SvnError> {
    let mut watcher = state.watcher.lock().unwrap_or_else(|e| e.into_inner());
    watcher.unwatch(Path::new(&path));
    Ok(())
}

#[tauri::command]
pub fn cancel_task(state: State<'_, AppState>, task_id: String) -> bool {
    let tx = state
        .active_tasks
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&task_id);
    if let Some(sender) = tx {
        let _ = sender.send(());
        return true;
    }
    false
}

#[tauri::command]
pub async fn svn_info(
    app: AppHandle,
    state: State<'_, AppState>,
    target: String,
    revision: Option<String>,
    auth: Option<AuthOptions>,
    task_id: Option<String>,
) -> Result<WcInfo, SvnError> {
    let client = state.client(&app)?;
    client
        .info_with_task(&target, revision.as_deref(), auth.as_ref(), task_id)
        .await
}

#[tauri::command]
pub async fn svn_wc_disk_stats(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
) -> Result<WcDiskStats, SvnError> {
    let client = state.client(&app)?;
    client.wc_disk_stats(wc_path).await
}

#[tauri::command]
pub async fn svn_status(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    check_updates: bool,
    include_unversioned: bool,
    include_all: bool,
    auth: Option<AuthOptions>,
    task_id: Option<String>,
) -> Result<Vec<StatusEntry>, SvnError> {
    let client = state.client(&app)?;
    client
        .status_with_task(
            &wc_path,
            check_updates,
            include_unversioned,
            include_all,
            auth.as_ref(),
            task_id,
        )
        .await
}

#[tauri::command]
pub async fn svn_checkout(
    app: AppHandle,
    state: State<'_, AppState>,
    options: CheckoutOptions,
    task_id: Option<String>,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client.checkout(&options, task_id).await
}

#[tauri::command]
pub async fn svn_update(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    paths: Vec<String>,
    revision: Option<String>,
    depth: Option<String>,
    ignore_externals: bool,
    auth: Option<AuthOptions>,
    task_id: Option<String>,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client
        .update(
            &wc_path,
            &paths,
            revision.as_deref(),
            depth.as_deref(),
            ignore_externals,
            auth.as_ref(),
            task_id,
        )
        .await
}

#[tauri::command]
pub async fn svn_commit(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    paths: Vec<String>,
    message: String,
    keep_locks: bool,
    changelist: Option<String>,
    auth: Option<AuthOptions>,
    task_id: Option<String>,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    let res = client
        .commit(
            &wc_path,
            &paths,
            &message,
            keep_locks,
            changelist.as_deref(),
            auth.as_ref(),
            task_id,
        )
        .await?;
    {
        let mut cfg = state.config.lock().unwrap_or_else(|e| e.into_inner());
        let _ = cfg.push_commit_message(&message);
    }
    Ok(res)
}

#[tauri::command]
pub async fn svn_revert(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    paths: Vec<String>,
    recursive: bool,
    auth: Option<AuthOptions>,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client.revert(&wc_path, &paths, recursive, auth.as_ref()).await
}

#[tauri::command]
pub async fn svn_add(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    paths: Vec<String>,
    force: bool,
    parents: bool,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client.add(&wc_path, &paths, force, parents).await
}

#[tauri::command]
pub async fn svn_delete(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    paths: Vec<String>,
    keep_local: bool,
    force: bool,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client.delete(&wc_path, &paths, keep_local, force).await
}

#[tauri::command]
pub async fn svn_move(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    src: String,
    dst: String,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client.move_path(&wc_path, &src, &dst).await
}

#[tauri::command]
pub async fn svn_copy(
    app: AppHandle,
    state: State<'_, AppState>,
    src: String,
    dst: String,
    message: String,
    revision: Option<String>,
    parents: bool,
    auth: Option<AuthOptions>,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client
        .copy_path(&src, &dst, &message, revision.as_deref(), parents, auth.as_ref())
        .await
}

#[tauri::command]
pub async fn svn_diff_working(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    paths: Vec<String>,
    ignore_whitespace: bool,
    full_context: Option<bool>,
    auth: Option<AuthOptions>,
) -> Result<DiffResult, SvnError> {
    let client = state.client(&app)?;
    client
        .diff_working(
            &wc_path,
            &paths,
            ignore_whitespace,
            full_context.unwrap_or(false),
            auth.as_ref(),
        )
        .await
}

#[tauri::command]
pub async fn svn_diff_revisions(
    app: AppHandle,
    state: State<'_, AppState>,
    target: String,
    rev1: Option<String>,
    rev2: Option<String>,
    change_rev: Option<i64>,
    ignore_whitespace: bool,
    full_context: Option<bool>,
    auth: Option<AuthOptions>,
) -> Result<DiffResult, SvnError> {
    let client = state.client(&app)?;
    client
        .diff_revisions(
            &target,
            rev1.as_deref(),
            rev2.as_deref(),
            change_rev,
            ignore_whitespace,
            full_context.unwrap_or(false),
            auth.as_ref(),
        )
        .await
}

#[tauri::command]
pub async fn svn_image_diff(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    rel_path: String,
    auth: Option<AuthOptions>,
) -> Result<Option<ImageDiffData>, SvnError> {
    let client = state.client(&app)?;
    client.image_diff(&wc_path, &rel_path, auth.as_ref()).await
}

#[tauri::command]
pub async fn svn_compare_file_revision(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    rel_path: String,
    revision: String,
    right_revision: Option<String>,
    repo_target_url: Option<String>,
    ignore_whitespace: bool,
    full_context: Option<bool>,
    auth: Option<AuthOptions>,
) -> Result<CompareRevisionResult, SvnError> {
    let client = state.client(&app)?;
    client
        .compare_file_revision(
            &wc_path,
            &rel_path,
            &revision,
            right_revision.as_deref(),
            repo_target_url.as_deref(),
            ignore_whitespace,
            full_context.unwrap_or(false),
            auth.as_ref(),
        )
        .await
}

#[tauri::command]
pub async fn svn_diff_summary(
    app: AppHandle,
    state: State<'_, AppState>,
    target: String,
    wc_path: Option<String>,
    left_rev: String,
    right_rev: String,
    auth: Option<AuthOptions>,
) -> Result<DiffSummaryResult, SvnError> {
    let client = state.client(&app)?;
    client
        .diff_summary(&target, wc_path.as_deref(), &left_rev, &right_rev, auth.as_ref())
        .await
}

#[tauri::command]
pub async fn svn_materialize_file(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: Option<String>,
    target: String,
    rel_path: String,
    revision: Option<String>,
    auth: Option<AuthOptions>,
) -> Result<String, SvnError> {
    let client = state.client(&app)?;
    client
        .materialize_file(
            wc_path.as_deref(),
            &target,
            &rel_path,
            revision.as_deref(),
            auth.as_ref(),
        )
        .await
}

#[tauri::command]
pub async fn svn_log(
    app: AppHandle,
    state: State<'_, AppState>,
    target: String,
    limit: u32,
    start_rev: Option<String>,
    end_rev: Option<String>,
    stop_on_copy: bool,
    use_merge_history: bool,
    search: Option<String>,
    auth: Option<AuthOptions>,
    task_id: Option<String>,
) -> Result<Vec<LogEntry>, SvnError> {
    let client = state.client(&app)?;
    client
        .log_with_task(
            &target,
            limit,
            start_rev.as_deref(),
            end_rev.as_deref(),
            stop_on_copy,
            use_merge_history,
            search.as_deref(),
            auth.as_ref(),
            task_id,
        )
        .await
}

#[tauri::command]
pub async fn svn_list(
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
    revision: Option<String>,
    auth: Option<AuthOptions>,
) -> Result<Vec<RepoEntry>, SvnError> {
    let client = state.client(&app)?;
    client.list(&url, revision.as_deref(), auth.as_ref()).await
}

#[tauri::command]
pub async fn svn_cat(
    app: AppHandle,
    state: State<'_, AppState>,
    target: String,
    revision: Option<String>,
    auth: Option<AuthOptions>,
) -> Result<String, SvnError> {
    let client = state.client(&app)?;
    client.cat(&target, revision.as_deref(), auth.as_ref()).await
}

#[tauri::command]
pub async fn svn_blame(
    app: AppHandle,
    state: State<'_, AppState>,
    target: String,
    revision: Option<String>,
    use_merge_history: bool,
    auth: Option<AuthOptions>,
) -> Result<Vec<BlameLine>, SvnError> {
    let client = state.client(&app)?;
    client
        .blame(&target, revision.as_deref(), use_merge_history, auth.as_ref())
        .await
}

#[tauri::command]
pub async fn svn_proplist(
    app: AppHandle,
    state: State<'_, AppState>,
    target: String,
    recursive: bool,
    auth: Option<AuthOptions>,
) -> Result<Vec<PropertyItem>, SvnError> {
    let client = state.client(&app)?;
    client.proplist(&target, recursive, auth.as_ref()).await
}

#[tauri::command]
pub async fn svn_propset(
    app: AppHandle,
    state: State<'_, AppState>,
    target: String,
    name: String,
    value: String,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client.propset(&target, &name, &value).await
}

#[tauri::command]
pub async fn svn_propdel(
    app: AppHandle,
    state: State<'_, AppState>,
    target: String,
    name: String,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client.propdel(&target, &name).await
}

#[tauri::command]
pub async fn svn_add_to_ignore(
    app: AppHandle,
    state: State<'_, AppState>,
    parent_dir: String,
    pattern: String,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client.add_to_ignore(&parent_dir, &pattern).await
}

#[tauri::command]
pub async fn svn_lock(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    paths: Vec<String>,
    message: String,
    force: bool,
    auth: Option<AuthOptions>,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client
        .lock(&wc_path, &paths, &message, force, auth.as_ref())
        .await
}

#[tauri::command]
pub async fn svn_unlock(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    paths: Vec<String>,
    force: bool,
    auth: Option<AuthOptions>,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client.unlock(&wc_path, &paths, force, auth.as_ref()).await
}

#[tauri::command]
pub async fn svn_changelist_add(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    name: String,
    paths: Vec<String>,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client.changelist_add(&wc_path, &name, &paths).await
}

#[tauri::command]
pub async fn svn_changelist_remove(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    paths: Vec<String>,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client.changelist_remove(&wc_path, &paths).await
}

#[tauri::command]
pub async fn svn_resolve(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    paths: Vec<String>,
    accept: String,
    auth: Option<AuthOptions>,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client.resolve(&wc_path, &paths, &accept, auth.as_ref()).await
}

#[tauri::command]
pub async fn svn_inspect_conflict(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    rel_path: String,
) -> Result<ConflictFileInspection, SvnError> {
    let client = state.client(&app)?;
    client.inspect_conflict(&wc_path, &rel_path).await
}

#[tauri::command]
pub async fn svn_save_conflict_resolution(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    rel_path: String,
    content: String,
    mark_resolved: bool,
    auth: Option<AuthOptions>,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client
        .save_conflict_resolution(&wc_path, &rel_path, &content, mark_resolved, auth.as_ref())
        .await
}

#[tauri::command]
pub async fn svn_switch(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    url: String,
    revision: Option<String>,
    ignore_ancestry: bool,
    auth: Option<AuthOptions>,
    task_id: Option<String>,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client
        .switch(
            &wc_path,
            &url,
            revision.as_deref(),
            ignore_ancestry,
            auth.as_ref(),
            task_id,
        )
        .await
}

#[tauri::command]
pub async fn svn_relocate(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    from_url: String,
    to_url: String,
    auth: Option<AuthOptions>,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client
        .relocate(&wc_path, &from_url, &to_url, auth.as_ref())
        .await
}

#[tauri::command]
pub async fn svn_merge(
    app: AppHandle,
    state: State<'_, AppState>,
    options: MergeOptions,
    task_id: Option<String>,
) -> Result<MergeResult, SvnError> {
    let client = state.client(&app)?;
    client.merge(&options, task_id).await
}

#[tauri::command]
pub async fn svn_merge_preflight(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    auth: Option<AuthOptions>,
) -> Result<MergePreflight, SvnError> {
    let client = state.client(&app)?;
    client.merge_preflight(&wc_path, auth.as_ref()).await
}

#[tauri::command]
pub async fn svn_mergeinfo(
    app: AppHandle,
    state: State<'_, AppState>,
    source_url: String,
    wc_path: String,
    auth: Option<AuthOptions>,
) -> Result<MergeInfoResult, SvnError> {
    let client = state.client(&app)?;
    client.mergeinfo(&source_url, &wc_path, auth.as_ref()).await
}

#[tauri::command]
pub async fn svn_cleanup(
    app: AppHandle,
    state: State<'_, AppState>,
    options: CleanupOptions,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client.cleanup(&options).await
}

#[tauri::command]
pub async fn svn_upgrade(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    compatible_version: Option<String>,
    enable_no_pristine: Option<bool>,
    auth: Option<AuthOptions>,
    task_id: Option<String>,
) -> Result<UpgradeResult, SvnError> {
    let client = state.client(&app)?;
    let want_no_pristine = enable_no_pristine.unwrap_or_else(|| {
        compatible_version
            .as_deref()
            .map(|v| {
                let mut parts = v.trim().split('.');
                let major: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
                let minor: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
                (major, minor) >= (1, 15)
            })
            .unwrap_or(true)
    });
    client
        .upgrade(
            &wc_path,
            compatible_version.as_deref(),
            want_no_pristine,
            auth.as_ref(),
            task_id,
        )
        .await
}

#[tauri::command]
pub async fn svn_export(
    app: AppHandle,
    state: State<'_, AppState>,
    src: String,
    dst: String,
    revision: Option<String>,
    force: bool,
    auth: Option<AuthOptions>,
    task_id: Option<String>,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client
        .export(&src, &dst, revision.as_deref(), force, auth.as_ref(), task_id)
        .await
}

#[tauri::command]
pub async fn svn_create_patch(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    paths: Vec<String>,
    output_file: String,
    auth: Option<AuthOptions>,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client
        .create_patch(&wc_path, &paths, &output_file, auth.as_ref())
        .await
}

#[tauri::command]
pub async fn svn_apply_patch(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    patch_file: String,
    dry_run: bool,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client.apply_patch(&wc_path, &patch_file, dry_run).await
}

#[tauri::command]
pub async fn svn_remote_mkdir(
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
    message: String,
    parents: bool,
    auth: Option<AuthOptions>,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client
        .remote_mkdir(&url, &message, parents, auth.as_ref())
        .await
}

#[tauri::command]
pub async fn svn_remote_delete(
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
    message: String,
    auth: Option<AuthOptions>,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client.remote_delete(&url, &message, auth.as_ref()).await
}

#[tauri::command]
pub async fn svn_remote_move(
    app: AppHandle,
    state: State<'_, AppState>,
    src_url: String,
    dst_url: String,
    message: String,
    auth: Option<AuthOptions>,
) -> Result<CommandOutputResult, SvnError> {
    let client = state.client(&app)?;
    client
        .remote_move(&src_url, &dst_url, &message, auth.as_ref())
        .await
}

// Local Patch-backed Shelves
#[tauri::command]
pub fn shelf_list(state: State<'_, AppState>, wc_path: Option<String>) -> Vec<ShelfItem> {
    let cfg = state.config.lock().unwrap_or_else(|e| e.into_inner());
    match wc_path {
        Some(p) => cfg
            .data
            .shelves
            .iter()
            .filter(|s| s.wc_path == p)
            .cloned()
            .collect(),
        None => cfg.data.shelves.clone(),
    }
}

#[tauri::command]
pub async fn shelf_create(
    app: AppHandle,
    state: State<'_, AppState>,
    wc_path: String,
    name: String,
    message: String,
    revert_after: bool,
    auth: Option<AuthOptions>,
) -> Result<ShelfItem, SvnError> {
    let client = state.client(&app)?;
    let patch_text = client.raw_diff_text(&wc_path, &[], auth.as_ref()).await?;
    if patch_text.trim().is_empty() {
        return Err(SvnError::CommandFailed {
            code: None,
            stderr: "No local diff changes to shelve".to_string(),
            command: "shelf_create".to_string(),
        });
    }

    let parsed = parse_unified_diff(&patch_text);
    let files: Vec<String> = parsed.files.iter().map(|f| f.path.clone()).collect();
    let (line_additions, line_deletions) = count_diff_stats(&patch_text);

    let id = uuid::Uuid::new_v4().to_string();
    let patch_path = {
        let cfg = state.config.lock().unwrap_or_else(|e| e.into_inner());
        std::fs::create_dir_all(cfg.shelves_dir())?;
        cfg.shelves_dir().join(format!("{}.patch", id))
    };
    std::fs::write(&patch_path, &patch_text)?;

    let item = ShelfItem {
        id,
        name,
        wc_path: wc_path.clone(),
        created_at: Utc::now().to_rfc3339(),
        message,
        files,
        patch_path: patch_path.to_string_lossy().to_string(),
        line_additions,
        line_deletions,
    };

    if revert_after {
        let _ = client.revert(&wc_path, &[], true, auth.as_ref()).await?;
    }

    let mut cfg = state.config.lock().unwrap_or_else(|e| e.into_inner());
    cfg.add_shelf(item.clone())?;
    Ok(item)
}

#[tauri::command]
pub fn shelf_diff(state: State<'_, AppState>, id: String) -> Result<DiffResult, SvnError> {
    let patch_path = {
        let cfg = state.config.lock().unwrap_or_else(|e| e.into_inner());
        cfg.get_shelf(&id)
            .map(|s| s.patch_path.clone())
            .ok_or_else(|| SvnError::Io {
                message: "Shelf not found".to_string(),
            })?
    };
    let raw = std::fs::read_to_string(&patch_path)?;
    Ok(parse_unified_diff(&raw))
}

#[tauri::command]
pub async fn shelf_apply(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<CommandOutputResult, SvnError> {
    let (wc_path, patch_path) = {
        let cfg = state.config.lock().unwrap_or_else(|e| e.into_inner());
        let s = cfg.get_shelf(&id).ok_or_else(|| SvnError::Io {
            message: "Shelf not found".to_string(),
        })?;
        (s.wc_path.clone(), s.patch_path.clone())
    };
    let client = state.client(&app)?;
    client.apply_patch(&wc_path, &patch_path, false).await
}

#[tauri::command]
pub async fn shelf_pop(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<CommandOutputResult, SvnError> {
    let res = shelf_apply(app, state.clone(), id.clone()).await?;
    let _ = shelf_drop(state, id);
    Ok(res)
}

#[tauri::command]
pub fn shelf_drop(state: State<'_, AppState>, id: String) -> Result<(), SvnError> {
    let mut cfg = state.config.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(item) = cfg.remove_shelf(&id)? {
        let _ = std::fs::remove_file(item.patch_path);
    }
    Ok(())
}

#[tauri::command]
pub fn create_local_repo(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<String, SvnError> {
    let client = state.client(&app)?;
    client.create_local_repo(&path)
}

#[tauri::command]
pub fn reveal_in_file_manager(path: String) -> Result<(), SvnError> {
    #[cfg(target_os = "macos")]
    {
        Command::new("open").args(["-R", &path]).spawn()?;
    }
    #[cfg(target_os = "windows")]
    {
        Command::new("explorer")
            .args([format!("/select,{}", path)])
            .spawn()?;
    }
    #[cfg(target_os = "linux")]
    {
        let dir = if Path::new(&path).is_dir() {
            path
        } else {
            Path::new(&path)
                .parent()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or(path)
        };
        Command::new("xdg-open").arg(dir).spawn()?;
    }
    Ok(())
}

#[tauri::command]
pub fn open_in_terminal(path: String) -> Result<(), SvnError> {
    let dir = if Path::new(&path).is_dir() {
        path
    } else {
        Path::new(&path)
            .parent()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or(path)
    };
    #[cfg(target_os = "macos")]
    {
        Command::new("open").args(["-a", "Terminal", &dir]).spawn()?;
    }
    #[cfg(target_os = "windows")]
    {
        Command::new("cmd")
            .args(["/c", "start", "cmd", "/k", &format!("cd /d \"{}\"", dir)])
            .spawn()?;
    }
    #[cfg(target_os = "linux")]
    {
        Command::new("x-terminal-emulator")
            .current_dir(&dir)
            .spawn()?;
    }
    Ok(())
}

fn open_path_with_system_default(path: &str) -> Result<(), SvnError> {
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg(path).spawn()?;
    }
    #[cfg(target_os = "windows")]
    {
        Command::new("cmd").args(["/c", "start", "", path]).spawn()?;
    }
    #[cfg(target_os = "linux")]
    {
        Command::new("xdg-open").arg(path).spawn()?;
    }
    Ok(())
}

fn open_path_with_app(path: &str, app_cmd: &str) -> Result<(), SvnError> {
    let trimmed = app_cmd.trim();
    if trimmed.is_empty() {
        return open_path_with_system_default(path);
    }
    #[cfg(target_os = "macos")]
    {
        if trimmed.ends_with(".app") || trimmed.ends_with(".app/") {
            Command::new("open")
                .args(["-a", trimmed.trim_end_matches('/'), path])
                .spawn()?;
            return Ok(());
        }
    }
    Command::new(trimmed).arg(path).spawn()?;
    Ok(())
}

#[tauri::command]
pub fn open_in_external_editor(state: State<'_, AppState>, path: String) -> Result<(), SvnError> {
    let editor = state
        .config
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .data
        .settings
        .external_editor
        .clone();

    if let Some(cmd) = editor {
        let trimmed = cmd.trim();
        if !trimmed.is_empty() {
            return open_path_with_app(&path, trimmed);
        }
    }

    open_path_with_system_default(&path)
}

/// Opens a file with an explicit mode:
/// - `"editor"`: configured external editor (falls back to OS default app)
/// - `"default"`: OS default associated application
/// - `"open_with"`: specified `app_path` (macOS `open -a` / executable) or native Windows Open With dialog
/// - `"reveal"`: highlight file in Finder / Explorer
#[tauri::command]
pub fn open_file_with_mode(
    state: State<'_, AppState>,
    path: String,
    mode: String,
    app_path: Option<String>,
) -> Result<(), SvnError> {
    match mode.as_str() {
        "reveal" => reveal_in_file_manager(path),
        "default" => open_path_with_system_default(&path),
        "editor" => open_in_external_editor(state, path),
        "open_with" => {
            if let Some(app) = app_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                return open_path_with_app(&path, app);
            }
            #[cfg(target_os = "windows")]
            {
                Command::new("rundll32.exe")
                    .args(["shell32.dll,OpenAs_RunDLL", &path])
                    .spawn()?;
                return Ok(());
            }
            #[allow(unreachable_code)]
            open_path_with_system_default(&path)
        }
        _ => open_path_with_system_default(&path),
    }
}
