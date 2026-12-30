use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SvnVersionInfo {
    pub binary_path: String,
    pub source: String, // "bundled" | "custom" | "system"
    pub version: String,
    pub major: u32,
    pub minor: u32,
    pub patch: u32,
    pub supports_1_15: bool,
    pub supports_store_pristine: bool,
    pub supports_compatible_version: bool,
    pub supported_wc_formats: Vec<String>,
    pub supported_compatible_versions: Vec<String>,
    pub ra_modules: Vec<String>,
    pub svnadmin_path: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthOptions {
    pub username: Option<String>,
    pub password: Option<String>,
    pub trust_server_cert_failures: Option<String>,
    #[serde(default)]
    pub no_auth_cache: bool,
    #[serde(default)]
    pub realm: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WcInfo {
    pub path: String,
    pub url: String,
    pub relative_url: String,
    pub repo_root: String,
    pub repo_uuid: String,
    pub revision: i64,
    pub node_kind: String,
    pub last_changed_author: String,
    pub last_changed_rev: i64,
    pub last_changed_date: String,
    pub wc_root: String,
    pub schedule: String,
    pub depth: String,
    pub wc_format: Option<u32>,
    pub wc_compatible_version: Option<String>,
    pub store_pristine: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WcDiskStats {
    pub wc_bytes: u64,
    pub svn_dir_bytes: u64,
    pub pristine_bytes: u64,
    pub pristine_file_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusEntry {
    pub path: String,
    pub rel_path: String,
    pub name: String,
    pub item_status: String,
    pub props_status: String,
    pub revision: Option<i64>,
    pub commit_rev: Option<i64>,
    pub commit_author: Option<String>,
    pub commit_date: Option<String>,
    pub repo_item_status: Option<String>,
    pub repo_props_status: Option<String>,
    pub repo_rev: Option<i64>,
    pub repo_author: Option<String>,
    pub lock_owner: Option<String>,
    pub lock_comment: Option<String>,
    pub repo_lock_owner: Option<String>,
    pub tree_conflicted: bool,
    pub switched: bool,
    pub copied: bool,
    pub changelist: Option<String>,
    pub is_dir: bool,
    /// Counterpart of an `svn move`, relative to the working copy root
    pub moved_from: Option<String>,
    pub moved_to: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogPath {
    pub action: String,
    pub kind: String,
    pub path: String,
    pub copyfrom_path: Option<String>,
    pub copyfrom_rev: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub revision: i64,
    pub author: String,
    pub date: String,
    pub message: String,
    pub paths: Vec<LogPath>,
    pub merged_revisions: Vec<LogEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoEntry {
    pub kind: String,
    pub name: String,
    pub path: String,
    pub full_url: String,
    pub size: Option<u64>,
    pub commit_rev: i64,
    pub commit_author: String,
    pub commit_date: String,
    pub lock_owner: Option<String>,
    pub lock_comment: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlameLine {
    pub line_number: usize,
    pub revision: Option<i64>,
    pub author: Option<String>,
    pub date: Option<String>,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PropertyItem {
    pub target: String,
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InlineSegment {
    pub text: String,
    pub emphasized: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    pub kind: String, // "context" | "add" | "delete" | "meta"
    pub old_line_no: Option<usize>,
    pub new_line_no: Option<usize>,
    pub content: String,
    pub segments: Vec<InlineSegment>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffHunk {
    pub header: String,
    pub old_start: usize,
    pub old_count: usize,
    pub new_start: usize,
    pub new_count: usize,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffFile {
    pub path: String,
    pub old_header: String,
    pub new_header: String,
    pub is_binary: bool,
    pub is_property_only: bool,
    pub additions: usize,
    pub deletions: usize,
    pub hunks: Vec<DiffHunk>,
    pub raw_meta: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffResult {
    pub files: Vec<DiffFile>,
    pub truncated: bool,
    pub total_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageDiffData {
    pub path: String,
    pub mime_type: String,
    pub old_data_uri: Option<String>,
    pub new_data_uri: Option<String>,
    pub old_bytes: Option<usize>,
    pub new_bytes: Option<usize>,
    pub too_large: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompareRevisionResult {
    pub path: String,
    pub revision: String,
    pub left_label: String,
    pub right_label: String,
    /// "ok" | "identical" | "binary_diff" | "binary_identical" | "missing_in_revision" | "missing_in_wc" | "missing_in_right" | "missing_in_both" | "unversioned"
    pub status: String,
    pub diff: DiffResult,
    pub image_diff: Option<ImageDiffData>,
    pub old_bytes: Option<usize>,
    pub new_bytes: Option<usize>,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffSummaryEntry {
    pub path: String,
    pub full_target: String,
    pub item_status: String,
    pub props_status: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffSummaryResult {
    pub target: String,
    pub target_url: Option<String>,
    pub left_rev: String,
    pub right_rev: String,
    pub entries: Vec<DiffSummaryEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictLine {
    pub line_no: usize,
    pub text: String,
    pub segments: Vec<InlineSegment>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictSegment {
    /// "common" | "conflict"
    pub kind: String,
    pub conflict_index: Option<usize>,
    pub common_lines: Vec<String>,
    pub common_start_line: usize,
    pub mine_label: Option<String>,
    pub base_label: Option<String>,
    pub theirs_label: Option<String>,
    pub mine_lines: Vec<ConflictLine>,
    pub base_lines: Vec<String>,
    pub theirs_lines: Vec<ConflictLine>,
    pub raw_lines: Vec<String>,
    pub start_line: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictSidecarInfo {
    pub mine_file: Option<String>,
    pub base_file: Option<String>,
    pub theirs_file: Option<String>,
    pub prop_reject_file: Option<String>,
    pub mine_bytes: Option<u64>,
    pub base_bytes: Option<u64>,
    pub theirs_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictFileInspection {
    pub rel_path: String,
    pub abs_path: String,
    /// "markers" | "no_markers_text" | "binary" | "missing" | "tree_only" | "prop_only"
    pub mode: String,
    pub has_text_conflict: bool,
    pub has_prop_conflict: bool,
    pub has_tree_conflict: bool,
    pub tree_conflict_detail: Option<String>,
    pub prop_reject_content: Option<String>,
    pub eol: String,
    pub trailing_newline: bool,
    pub conflict_count: usize,
    pub mine_label: String,
    pub base_label: Option<String>,
    pub theirs_label: String,
    pub segments: Vec<ConflictSegment>,
    pub working_text: Option<String>,
    pub sidecars: ConflictSidecarInfo,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShelfItem {
    pub id: String,
    pub name: String,
    pub wc_path: String,
    pub created_at: String,
    pub message: String,
    pub files: Vec<String>,
    pub patch_path: String,
    pub line_additions: usize,
    pub line_deletions: usize,
    /// Folder with full file contents; shelves made before v0.5.3 only have a patch
    #[serde(default)]
    pub snapshot_dir: Option<String>,
    /// Made by the app before a revert; only the latest few are kept
    #[serde(default)]
    pub auto: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShelfConflict {
    pub path: String,
    /// "changed" | "exists" | "property" | "failed"
    pub reason: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShelfApplyResult {
    pub applied: Vec<String>,
    /// Items left untouched because applying them would overwrite something
    pub conflicts: Vec<ShelfConflict>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutOptions {
    pub url: String,
    pub target_dir: String,
    pub revision: Option<String>,
    pub depth: Option<String>,
    #[serde(default)]
    pub ignore_externals: bool,
    pub store_pristine: Option<bool>,
    pub compatible_version: Option<String>,
    pub auth: Option<AuthOptions>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeOptions {
    pub wc_path: String,
    /// "reintegrate" merges everything still eligible; "range" | "two-tree"
    pub mode: String,
    pub source_url: Option<String>,
    pub source_rev_range: Option<String>,
    pub url1: Option<String>,
    pub rev1: Option<String>,
    pub url2: Option<String>,
    pub rev2: Option<String>,
    #[serde(default)]
    pub dry_run: bool,
    #[serde(default)]
    pub ignore_ancestry: bool,
    /// Undo the revisions in `source_rev_range` instead of applying them
    #[serde(default)]
    pub reverse: bool,
    /// Only update svn:mergeinfo, leaving files untouched
    #[serde(default)]
    pub record_only: bool,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub allow_mixed_revisions: bool,
    /// "infinity" | "immediates" | "files" | "empty"; None follows the working copy depth
    pub depth: Option<String>,
    /// "change" | "all"
    pub whitespace: Option<String>,
    #[serde(default)]
    pub ignore_eol: bool,
    pub accept: Option<String>,
    pub auth: Option<AuthOptions>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeChange {
    /// Path relative to the working copy root ("." for the root itself)
    pub path: String,
    /// "added" | "deleted" | "updated" | "merged" | "replaced" | "existed" | "props" | "mergeinfo" | "skipped" | "conflicted"
    pub action: String,
    pub text_conflict: bool,
    pub prop_conflict: bool,
    pub tree_conflict: bool,
    pub props_changed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeResult {
    pub stdout: String,
    pub stderr: String,
    pub changes: Vec<MergeChange>,
    /// Paths that still need resolving (for a dry run: paths that would conflict)
    pub conflicts: Vec<String>,
    /// svn stopped at a conflicting range and left later ranges unmerged
    pub interrupted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePreflight {
    pub wc_url: String,
    pub min_revision: i64,
    pub max_revision: i64,
    pub mixed_revisions: bool,
    /// The repository has newer commits on this branch than the working copy
    pub behind_head: bool,
    pub modified_count: usize,
    pub conflicted_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeInfoRev {
    pub revision: i64,
    /// Merged into only part of the target tree
    pub partial: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeInfoResult {
    pub eligible: Vec<MergeInfoRev>,
    pub merged: Vec<MergeInfoRev>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupOptions {
    pub wc_path: String,
    #[serde(default)]
    pub remove_unversioned: bool,
    #[serde(default)]
    pub remove_ignored: bool,
    #[serde(default)]
    pub vacuum_pristines: bool,
    #[serde(default)]
    pub include_externals: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityEvent {
    pub task_id: String,
    pub command: String,
    pub stream: String, // "meta" | "stdout" | "stderr" | "done"
    pub line: String,
    pub exit_code: Option<i32>,
    pub duration_ms: Option<u64>,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookmarkGroup {
    pub id: String,
    pub name: String,
    pub scope: String, // "wc" | "repo"
    #[serde(default)]
    pub collapsed: bool,
    #[serde(default)]
    pub color: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingCopyBookmark {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub group_id: Option<String>,
    pub path: String,
    pub url: Option<String>,
    pub wc_format: Option<u32>,
    pub store_pristine: Option<bool>,
    pub last_opened: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoBookmark {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub group_id: Option<String>,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub svn_binary_path: Option<String>,
    pub language: String, // "zh" | "en"
    pub theme: String,    // "system" | "light" | "dark"
    pub default_store_pristine: Option<bool>,
    pub default_compatible_version: Option<String>,
    pub external_editor: Option<String>,
    #[serde(default)]
    pub diff_show_full_file: bool,
    /// Minutes between background checks for incoming changes; 0 turns them off
    #[serde(default)]
    pub remote_check_minutes: u32,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            svn_binary_path: None,
            language: "zh".to_string(),
            theme: "system".to_string(),
            default_store_pristine: None,
            default_compatible_version: Some("1.15".to_string()),
            external_editor: None,
            diff_show_full_file: false,
            remote_check_minutes: 0,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    pub working_copies: Vec<WorkingCopyBookmark>,
    pub repositories: Vec<RepoBookmark>,
    #[serde(default)]
    pub groups: Vec<BookmarkGroup>,
    pub settings: AppSettings,
    pub recent_commit_messages: Vec<String>,
    pub shelves: Vec<ShelfItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandOutputResult {
    pub stdout: String,
    pub stderr: String,
    pub lines: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateResult {
    pub stdout: String,
    pub stderr: String,
    pub changes: Vec<MergeChange>,
    pub conflicts: usize,
    pub skipped: usize,
    pub revision: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpgradeResult {
    pub stdout: String,
    pub stderr: String,
    pub lines: Vec<String>,
    /// Execution path actually used: "one-command" | "manual" | "format-only" | "noop"
    pub upgrade_path: String,
    pub wc_format: Option<u32>,
    pub store_pristine: Option<bool>,
    pub upgraded_format: bool,
    pub enabled_no_pristine: bool,
    pub updated_wc_count: usize,
    pub externals_updated_count: usize,
    pub pristine_bytes_before: u64,
    pub pristine_bytes_after: u64,
    pub freed_bytes: u64,
    pub dehydrated_count: u64,
    pub retained_hydrated_count: u64,
}
