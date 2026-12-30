use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Command;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use walkdir::WalkDir;

use crate::conflict::inspect_conflict_file;
use crate::diff_engine::{
    count_diff_stats, diff_text_buffers, image_mime_type, is_likely_binary, parse_unified_diff,
};
use crate::error::SvnError;
use crate::svn::discovery::{discover_svnadmin_sibling, probe_svn_version};
use crate::svn::merge::{parse_update_output, 
    build_merge_args, escape_local_path, new_url, parse_merge_output, parse_mergeinfo_revs,
    svn_target, with_peg,
};
use crate::svn::shelf::outermost;
use crate::svn::models::{UpdateResult, 
    AuthOptions, BlameLine, CheckoutOptions, CleanupOptions, CommandOutputResult,
    CompareRevisionResult, ConflictFileInspection, DiffFile, DiffResult, DiffSummaryEntry,
    DiffSummaryResult, ImageDiffData, LogEntry, MergeInfoResult, MergeOptions, MergePreflight,
    MergeResult, PropertyItem, RepoEntry, StatusEntry, SvnVersionInfo, UpgradeResult, WcDiskStats,
    WcInfo,
};
use crate::svn::runner::SvnRunner;
use crate::svn::wc_db::{discover_wc_roots, enable_no_pristine_in_wc_db, inspect_wc_db};
use crate::svn::xml_parser::{
    parse_blame_xml, parse_diff_summarize_xml, parse_info_xml, parse_list_xml, parse_log_xml,
    parse_proplist_xml, parse_status_xml, parse_status_xml_with_root,
};

const MAX_IMAGE_DIFF_BYTES: usize = 10 * 1024 * 1024;

fn is_conflicted(e: &StatusEntry) -> bool {
    e.tree_conflicted || e.item_status == "conflicted" || e.props_status == "conflicted"
}

/// Splits off the working copy root ("."), which recursive commands would expand to everything.
fn split_root(paths: &[String]) -> (bool, Vec<String>) {
    let rest: Vec<String> = paths.iter().filter(|p| p.as_str() != ".").cloned().collect();
    (rest.len() != paths.len(), rest)
}

/// `svn commit DIR` also commits every change below DIR. When the user picked a directory for its
/// own property change but left out something beneath it, returns the explicit target list to use
/// with `--depth empty`; otherwise `None`.
fn plan_shallow_commit(paths: &[String], changes: &[StatusEntry]) -> Option<Vec<String>> {
    let selected: HashSet<&str> = paths.iter().map(String::as_str).collect();
    let is_below = |path: &str, dir: &str| {
        dir == "." && path != "."
            || path
                .strip_prefix(dir)
                .is_some_and(|rest| rest.starts_with('/'))
    };
    let is_new = |e: &StatusEntry| matches!(e.item_status.as_str(), "added" | "replaced");

    let new_dirs: Vec<&str> = changes
        .iter()
        .filter(|e| is_new(e) && selected.contains(e.rel_path.as_str()))
        .map(|e| e.rel_path.as_str())
        .collect();
    let included = |path: &str| {
        selected.contains(path) || new_dirs.iter().any(|dir| is_below(path, dir))
    };

    let leaves_something_out = changes
        .iter()
        .filter(|d| {
            d.is_dir && d.item_status == "normal" && selected.contains(d.rel_path.as_str())
        })
        .any(|d| {
            changes
                .iter()
                .any(|e| is_below(&e.rel_path, &d.rel_path) && !included(&e.rel_path))
        });
    if !leaves_something_out {
        return None;
    }

    let mut targets = paths.to_vec();
    targets.extend(
        changes
            .iter()
            .filter(|e| !selected.contains(e.rel_path.as_str()) && included(&e.rel_path))
            .map(|e| e.rel_path.clone()),
    );
    Some(targets)
}

#[derive(Clone)]
pub struct SvnClient {
    pub runner: SvnRunner,
    pub version_info: SvnVersionInfo,
}

impl SvnClient {
    pub fn new(runner: SvnRunner) -> Result<Self, SvnError> {
        let source = if crate::svn::discovery::bundled_svn_path().as_deref()
            == Some(runner.binary_path.as_path())
        {
            "bundled"
        } else {
            "system"
        };
        Self::with_source(runner, source)
    }

    pub fn with_source(runner: SvnRunner, source: &str) -> Result<Self, SvnError> {
        let version_info = probe_svn_version(&runner.binary_path, source)?;
        Ok(Self {
            runner,
            version_info,
        })
    }

    pub fn binary_path(&self) -> &Path {
        &self.runner.binary_path
    }

    fn write_temp_message(&self, message: &str) -> Result<PathBuf, SvnError> {
        let path = std::env::temp_dir().join(format!("anchorsvn_msg_{}.txt", uuid::Uuid::new_v4()));
        std::fs::write(&path, message)?;
        Ok(path)
    }

    pub(crate) fn absolute_path(wc_path: &str, rel_or_abs: &str) -> String {
        let p = Path::new(rel_or_abs);
        if p.is_absolute() || rel_or_abs.contains("://") {
            rel_or_abs.to_string()
        } else {
            Path::new(wc_path)
                .join(rel_or_abs)
                .to_string_lossy()
                .to_string()
        }
    }

    /// Like [`absolute_path`](Self::absolute_path), escaped for use as an svn argument.
    pub(crate) fn resolve_target_path(wc_path: &str, rel_or_abs: &str) -> String {
        svn_target(&Self::absolute_path(wc_path, rel_or_abs))
    }

    fn to_output_result(stdout: String, stderr: String) -> CommandOutputResult {
        let mut lines: Vec<String> = stdout
            .lines()
            .map(|l| l.to_string())
            .filter(|l| !l.is_empty())
            .collect();
        if lines.is_empty() && !stderr.trim().is_empty() {
            lines = stderr
                .lines()
                .map(|l| l.to_string())
                .filter(|l| !l.is_empty())
                .collect();
        }
        CommandOutputResult {
            stdout,
            stderr,
            lines,
        }
    }

    pub async fn info(
        &self,
        target: &str,
        revision: Option<&str>,
        auth: Option<&AuthOptions>,
    ) -> Result<WcInfo, SvnError> {
        self.info_with_task(target, revision, auth, None).await
    }

    /// For URLs about to be created, where a trailing `@1` is part of the name.
    async fn url_exists(&self, url: &str, auth: Option<&AuthOptions>) -> bool {
        let args = vec!["info".to_string(), "--xml".to_string(), new_url(url)];
        self.runner.run_text(args, auth, None, None, false).await.is_ok()
    }

    pub async fn info_with_task(
        &self,
        target: &str,
        revision: Option<&str>,
        auth: Option<&AuthOptions>,
        task_id: Option<String>,
    ) -> Result<WcInfo, SvnError> {
        let mut args = vec!["info".to_string(), "--xml".to_string()];
        if let Some(rev) = revision {
            let r = rev.trim();
            if !r.is_empty() {
                args.push("-r".to_string());
                args.push(r.to_string());
            }
        }
        args.push(svn_target(target));

        let (xml, _) = self.runner.run_text(args, auth, None, task_id, false).await?;
        let mut entries = parse_info_xml(&xml)?;
        entries.pop().ok_or_else(|| SvnError::ParseError {
            message: format!("No info entry returned for '{}'", target),
        })
    }

    pub async fn wc_disk_stats(&self, wc_path: String) -> Result<WcDiskStats, SvnError> {
        tokio::task::spawn_blocking(move || {
            let root = PathBuf::from(&wc_path);
            let svn_dir = root.join(".svn");
            let pristine_dir = svn_dir.join("pristine");

            let mut wc_bytes: u64 = 0;
            let mut svn_dir_bytes: u64 = 0;
            let mut pristine_bytes: u64 = 0;
            let mut pristine_file_count: usize = 0;

            for entry in WalkDir::new(&root).follow_links(false).into_iter().flatten() {
                let path = entry.path();
                if entry.file_type().is_file() {
                    let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                    if path.starts_with(&svn_dir) {
                        svn_dir_bytes += size;
                        if path.starts_with(&pristine_dir) {
                            pristine_bytes += size;
                            pristine_file_count += 1;
                        }
                    } else {
                        wc_bytes += size;
                    }
                }
            }

            Ok(WcDiskStats {
                wc_bytes,
                svn_dir_bytes,
                pristine_bytes,
                pristine_file_count,
            })
        })
        .await
        .map_err(|e| SvnError::Io {
            message: e.to_string(),
        })?
    }

    pub async fn status(
        &self,
        wc_path: &str,
        check_updates: bool,
        include_unversioned: bool,
        include_all: bool,
        auth: Option<&AuthOptions>,
    ) -> Result<Vec<StatusEntry>, SvnError> {
        self.status_with_task(
            wc_path,
            check_updates,
            include_unversioned,
            include_all,
            auth,
            None,
        )
        .await
    }

    pub async fn status_with_task(
        &self,
        wc_path: &str,
        check_updates: bool,
        include_unversioned: bool,
        include_all: bool,
        auth: Option<&AuthOptions>,
        task_id: Option<String>,
    ) -> Result<Vec<StatusEntry>, SvnError> {
        let mut args = vec!["status".to_string(), "--xml".to_string()];
        if check_updates {
            args.push("-u".to_string());
        }
        if include_all {
            args.push("-v".to_string());
        }
        if !include_unversioned {
            args.push("-q".to_string());
        }
        args.push(escape_local_path(wc_path));

        let (xml, _) = self.runner.run_text(args, auth, None, task_id, false).await?;
        parse_status_xml(&xml, Path::new(wc_path))
    }

    pub async fn checkout(
        &self,
        options: &CheckoutOptions,
        task_id: Option<String>,
    ) -> Result<CommandOutputResult, SvnError> {
        let mut args = vec!["checkout".to_string()];

        if let Some(rev) = &options.revision {
            let r = rev.trim();
            if !r.is_empty() && !r.eq_ignore_ascii_case("HEAD") {
                args.push("-r".to_string());
                args.push(r.to_string());
            }
        }
        if let Some(depth) = &options.depth {
            let d = depth.trim();
            if !d.is_empty() && d != "infinity" {
                args.push("--depth".to_string());
                args.push(d.to_string());
            }
        }
        if options.ignore_externals {
            args.push("--ignore-externals".to_string());
        }
        if self.version_info.supports_store_pristine {
            if let Some(store) = options.store_pristine {
                args.push(format!("--store-pristine={}", if store { "yes" } else { "no" }));
            }
        }
        if self.version_info.supports_compatible_version {
            if let Some(compat) = &options.compatible_version {
                let c = compat.trim();
                if !c.is_empty() {
                    args.push(format!("--compatible-version={}", c));
                }
            }
        }

        args.push(with_peg(&options.url));
        args.push(options.target_dir.trim().to_string());

        let (stdout, stderr) = self
            .runner
            .run_text(args, options.auth.as_ref(), None, task_id, true)
            .await?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub async fn update(
        &self,
        wc_path: &str,
        paths: &[String],
        revision: Option<&str>,
        depth: Option<&str>,
        ignore_externals: bool,
        auth: Option<&AuthOptions>,
        task_id: Option<String>,
    ) -> Result<UpdateResult, SvnError> {
        let mut args = vec!["update".to_string()];
        if let Some(rev) = revision {
            let r = rev.trim();
            if !r.is_empty() {
                args.push("-r".to_string());
                args.push(r.to_string());
            }
        }
        if let Some(d) = depth {
            let dt = d.trim();
            if !dt.is_empty() {
                args.push("--depth".to_string());
                args.push(dt.to_string());
            }
        }
        if ignore_externals {
            args.push("--ignore-externals".to_string());
        }

        if paths.is_empty() {
            args.push(escape_local_path(wc_path));
        } else {
            for p in paths {
                args.push(Self::resolve_target_path(wc_path, p));
            }
        }

        let (stdout, stderr) = self
            .runner
            .run_text(args, auth, Some(wc_path), task_id, true)
            .await?;
        Ok(parse_update_output(stdout, stderr, wc_path))
    }

    pub async fn commit(
        &self,
        wc_path: &str,
        paths: &[String],
        message: &str,
        keep_locks: bool,
        changelist: Option<&str>,
        auth: Option<&AuthOptions>,
        task_id: Option<String>,
    ) -> Result<CommandOutputResult, SvnError> {
        let includes_dir = paths
            .iter()
            .any(|p| Path::new(&Self::absolute_path(wc_path, p)).is_dir());
        let shallow_targets = if includes_dir {
            let changes = self.status(wc_path, false, false, false, None).await?;
            plan_shallow_commit(paths, &changes)
        } else {
            None
        };

        let msg_file = self.write_temp_message(message)?;
        let mut args = vec![
            "commit".to_string(),
            "-F".to_string(),
            msg_file.to_string_lossy().to_string(),
            "--encoding".to_string(),
            "UTF-8".to_string(),
        ];
        if keep_locks {
            args.push("--no-unlock".to_string());
        }
        if let Some(cl) = changelist {
            let c = cl.trim();
            if !c.is_empty() {
                args.push("--changelist".to_string());
                args.push(c.to_string());
            }
        }
        if shallow_targets.is_some() {
            args.push("--depth".to_string());
            args.push("empty".to_string());
        }
        let paths = shallow_targets.as_deref().unwrap_or(paths);
        if paths.is_empty() {
            args.push(escape_local_path(wc_path));
        } else {
            for p in paths {
                args.push(Self::resolve_target_path(wc_path, p));
            }
        }

        let res = self
            .runner
            .run_text(args, auth, Some(wc_path), task_id, true)
            .await;
        let _ = std::fs::remove_file(&msg_file);
        let (stdout, stderr) = res?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub async fn revert(
        &self,
        wc_path: &str,
        paths: &[String],
        recursive: bool,
        auth: Option<&AuthOptions>,
    ) -> Result<CommandOutputResult, SvnError> {
        let (has_root, rest) = split_root(paths);
        let mut root_stdout = String::new();
        if has_root {
            let args = vec![
                "revert".to_string(),
                "--depth".to_string(),
                "empty".to_string(),
                escape_local_path(wc_path),
            ];
            let (stdout, stderr) = self
                .runner
                .run_text(args, auth, Some(wc_path), None, true)
                .await?;
            if rest.is_empty() {
                return Ok(Self::to_output_result(stdout, stderr));
            }
            root_stdout = stdout;
        }
        let rest = if recursive { outermost(&rest) } else { rest };
        let paths = rest.as_slice();

        let mut args = vec!["revert".to_string()];
        if recursive {
            args.push("-R".to_string());
        }
        if paths.is_empty() {
            args.push(escape_local_path(wc_path));
        } else {
            for p in paths {
                args.push(Self::resolve_target_path(wc_path, p));
            }
        }
        let (stdout, stderr) = self
            .runner
            .run_text(args, auth, Some(wc_path), None, true)
            .await?;
        Ok(Self::to_output_result(root_stdout + &stdout, stderr))
    }

    pub async fn add(
        &self,
        wc_path: &str,
        paths: &[String],
        force: bool,
        parents: bool,
    ) -> Result<CommandOutputResult, SvnError> {
        let mut args = vec!["add".to_string()];
        if force {
            args.push("--force".to_string());
        }
        if parents {
            args.push("--parents".to_string());
        }
        for p in paths {
            args.push(Self::resolve_target_path(wc_path, p));
        }
        let (stdout, stderr) = self
            .runner
            .run_text(args, None, Some(wc_path), None, true)
            .await?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub async fn delete(
        &self,
        wc_path: &str,
        paths: &[String],
        keep_local: bool,
        force: bool,
    ) -> Result<CommandOutputResult, SvnError> {
        let mut args = vec!["delete".to_string()];
        if keep_local {
            args.push("--keep-local".to_string());
        }
        if force {
            args.push("--force".to_string());
        }
        for p in paths {
            args.push(Self::resolve_target_path(wc_path, p));
        }
        let (stdout, stderr) = self
            .runner
            .run_text(args, None, Some(wc_path), None, true)
            .await?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub async fn move_path(
        &self,
        wc_path: &str,
        src: &str,
        dst: &str,
    ) -> Result<CommandOutputResult, SvnError> {
        let args = vec![
            "move".to_string(),
            "--parents".to_string(),
            Self::resolve_target_path(wc_path, src),
            Self::absolute_path(wc_path, dst),
        ];
        let (stdout, stderr) = self
            .runner
            .run_text(args, None, Some(wc_path), None, true)
            .await?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub async fn copy_path(
        &self,
        src: &str,
        dst: &str,
        message: &str,
        revision: Option<&str>,
        parents: bool,
        auth: Option<&AuthOptions>,
    ) -> Result<CommandOutputResult, SvnError> {
        let is_remote_dst = dst.contains("://");
        // svn would silently create the copy inside the existing folder instead.
        if is_remote_dst && self.url_exists(dst.trim(), auth).await {
            return Err(SvnError::AlreadyExists { path: dst.trim().to_string() });
        }
        let mut msg_file: Option<PathBuf> = None;
        let mut args = vec!["copy".to_string()];
        if parents {
            args.push("--parents".to_string());
        }
        if let Some(rev) = revision {
            let r = rev.trim();
            if !r.is_empty() {
                args.push("-r".to_string());
                args.push(r.to_string());
            }
        }
        if is_remote_dst {
            let mf = self.write_temp_message(message)?;
            args.push("-F".to_string());
            args.push(mf.to_string_lossy().to_string());
            args.push("--encoding".to_string());
            args.push("UTF-8".to_string());
            msg_file = Some(mf);
        }
        args.push(svn_target(src.trim()));
        args.push(new_url(dst));

        let res = self.runner.run_text(args, auth, None, None, true).await;
        if let Some(mf) = msg_file {
            let _ = std::fs::remove_file(mf);
        }
        let (stdout, stderr) = res?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub fn build_diff_extensions(ignore_whitespace: bool, full_context: bool) -> Option<String> {
        let mut parts: Vec<&str> = Vec::new();
        if ignore_whitespace {
            parts.push("-w");
        }
        if full_context {
            parts.push("-U 999999");
        }
        if parts.is_empty() {
            None
        } else {
            Some(parts.join(" "))
        }
    }

    pub async fn diff_working(
        &self,
        wc_path: &str,
        paths: &[String],
        ignore_whitespace: bool,
        full_context: bool,
        auth: Option<&AuthOptions>,
    ) -> Result<DiffResult, SvnError> {
        let mut args = vec!["diff".to_string()];
        if let Some(ext) = Self::build_diff_extensions(ignore_whitespace, full_context) {
            args.push("-x".to_string());
            args.push(ext);
        }
        if paths == ["."] {
            // The root itself, i.e. its properties, not everything below it.
            args.extend(["--depth", "empty"].map(String::from));
        }
        if paths.is_empty() {
            args.push(wc_path.to_string());
        } else {
            for p in paths {
                args.push(Self::absolute_path(wc_path, p));
            }
        }

        let (stdout, _) = self
            .runner
            .run_text(args, auth, Some(wc_path), None, false)
            .await?;
        Ok(parse_unified_diff(&stdout))
    }

    pub async fn diff_revisions(
        &self,
        target: &str,
        rev1: Option<&str>,
        rev2: Option<&str>,
        change_rev: Option<i64>,
        ignore_whitespace: bool,
        full_context: bool,
        auth: Option<&AuthOptions>,
    ) -> Result<DiffResult, SvnError> {
        let mut args = vec!["diff".to_string()];
        if let Some(c) = change_rev {
            args.push("-c".to_string());
            args.push(c.to_string());
        } else if let (Some(r1), Some(r2)) = (rev1, rev2) {
            args.push("-r".to_string());
            args.push(format!("{}:{}", r1.trim(), r2.trim()));
        }
        if let Some(ext) = Self::build_diff_extensions(ignore_whitespace, full_context) {
            args.push("-x".to_string());
            args.push(ext);
        }
        args.push(svn_target(target));

        let (stdout, _) = self.runner.run_text(args, auth, None, None, false).await?;
        Ok(parse_unified_diff(&stdout))
    }

    pub async fn image_diff(
        &self,
        wc_path: &str,
        rel_path: &str,
        auth: Option<&AuthOptions>,
    ) -> Result<Option<ImageDiffData>, SvnError> {
        let Some(mime) = image_mime_type(rel_path) else {
            return Ok(None);
        };
        let full_path = Path::new(wc_path).join(rel_path);

        let new_bytes_vec = if full_path.is_file() {
            std::fs::read(&full_path).ok()
        } else {
            None
        };

        let old_bytes_vec = match self
            .runner
            .run_bytes(
                vec![
                    "cat".to_string(),
                    "-r".to_string(),
                    "BASE".to_string(),
                    escape_local_path(&full_path.to_string_lossy()),
                ],
                auth,
                Some(wc_path),
                None,
                false,
            )
            .await
        {
            Ok(o) => Some(o.stdout),
            Err(e @ (SvnError::AuthRequired { .. } | SvnError::SslCertUntrusted { .. })) => {
                return Err(e);
            }
            Err(_) => None,
        };

        let old_len = old_bytes_vec.as_ref().map(|b| b.len());
        let new_len = new_bytes_vec.as_ref().map(|b| b.len());
        let too_large = old_len.unwrap_or(0) > MAX_IMAGE_DIFF_BYTES
            || new_len.unwrap_or(0) > MAX_IMAGE_DIFF_BYTES;

        if too_large {
            return Ok(Some(ImageDiffData {
                path: rel_path.to_string(),
                mime_type: mime.to_string(),
                old_data_uri: None,
                new_data_uri: None,
                old_bytes: old_len,
                new_bytes: new_len,
                too_large: true,
            }));
        }

        let old_data_uri =
            old_bytes_vec.map(|b| format!("data:{};base64,{}", mime, BASE64.encode(&b)));
        let new_data_uri =
            new_bytes_vec.map(|b| format!("data:{};base64,{}", mime, BASE64.encode(&b)));

        Ok(Some(ImageDiffData {
            path: rel_path.to_string(),
            mime_type: mime.to_string(),
            old_data_uri,
            new_data_uri,
            old_bytes: old_len,
            new_bytes: new_len,
            too_large: false,
        }))
    }

    pub fn normalize_revision_arg(raw: &str) -> Result<String, SvnError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(SvnError::CommandFailed {
                code: None,
                stderr: "Revision cannot be empty".to_string(),
                command: "svn cat".to_string(),
            });
        }
        if trimmed.starts_with('-') || trimmed.contains('\n') || trimmed.contains('\r') || trimmed.contains('\0') {
            return Err(SvnError::CommandFailed {
                code: None,
                stderr: format!("Invalid SVN revision: {}", trimmed),
                command: "svn cat".to_string(),
            });
        }
        if let Some(rest) = trimmed.strip_prefix('r').or_else(|| trimmed.strip_prefix('R')) {
            if !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()) {
                return Ok(rest.to_string());
            }
        }
        let upper = trimmed.to_ascii_uppercase();
        if matches!(upper.as_str(), "BASE" | "PREV" | "HEAD" | "COMMITTED") {
            return Ok(upper);
        }
        if trimmed.chars().all(|c| c.is_ascii_digit()) {
            return Ok(trimmed.to_string());
        }
        if trimmed.starts_with('{') && trimmed.ends_with('}') && trimmed.len() > 2 {
            return Ok(trimmed.to_string());
        }
        Err(SvnError::CommandFailed {
            code: None,
            stderr: format!("Invalid SVN revision: {}", trimmed),
            command: "svn cat".to_string(),
        })
    }

    fn format_rev_display(normalized_rev: &str) -> String {
        if normalized_rev.chars().all(|c| c.is_ascii_digit()) {
            format!("r{}", normalized_rev)
        } else {
            normalized_rev.to_string()
        }
    }

    async fn fetch_revision_file_bytes(
        &self,
        wc_path: Option<&str>,
        target_for_cat: &str,
        normalized_rev: &str,
        auth: Option<&AuthOptions>,
    ) -> Result<Result<Vec<u8>, (String, bool)>, SvnError> {
        let is_numeric_rev = normalized_rev.chars().all(|c| c.is_ascii_digit());
        let cat_target = if target_for_cat.contains("://") && is_numeric_rev {
            format!("{}@{}", target_for_cat, normalized_rev)
        } else {
            svn_target(target_for_cat)
        };

        let cat_args = vec![
            "cat".to_string(),
            "-r".to_string(),
            normalized_rev.to_string(),
            cat_target,
        ];

        match self
            .runner
            .run_bytes(cat_args, auth, wc_path, None, false)
            .await
        {
            Ok(out) => Ok(Ok(out.stdout)),
            Err(
                e @ (SvnError::AuthRequired { .. }
                | SvnError::SslCertUntrusted { .. }
                | SvnError::Cancelled),
            ) => Err(e),
            Err(SvnError::CommandFailed {
                code,
                stderr,
                command,
            }) => {
                let lower = stderr.to_lowercase();
                if stderr.contains("E155010")
                    || lower.contains("is not under version control")
                    || lower.contains("not a working copy")
                    || lower.contains("has no url")
                {
                    return Ok(Err((stderr.trim().to_string(), true)));
                }
                if stderr.contains("E160013")
                    || stderr.contains("E195012")
                    || stderr.contains("E200009")
                    || stderr.contains("E160006")
                    || lower.contains("unable to find repository location")
                    || lower.contains("file not found")
                    || lower.contains("path not found")
                    || lower.contains("does not exist")
                    || lower.contains("no such revision")
                    || lower.contains("was not found in the repository")
                    || lower.contains("is not a file")
                {
                    return Ok(Err((stderr.trim().to_string(), false)));
                }
                Err(SvnError::CommandFailed {
                    code,
                    stderr,
                    command,
                })
            }
            Err(e) => Err(e),
        }
    }

    pub async fn compare_file_revision(
        &self,
        wc_path: &str,
        rel_path: &str,
        revision: &str,
        right_revision: Option<&str>,
        repo_target_url: Option<&str>,
        ignore_whitespace: bool,
        full_context: bool,
        auth: Option<&AuthOptions>,
    ) -> Result<CompareRevisionResult, SvnError> {
        let left_rev = Self::normalize_revision_arg(revision)?;

        let right_rev_norm = match right_revision.map(str::trim) {
            None | Some("") => None,
            Some(r) if r.eq_ignore_ascii_case("WORKING") => None,
            Some(r) => Some(Self::normalize_revision_arg(r)?),
        };
        let right_is_working = right_rev_norm.is_none();
        let right_label = match right_rev_norm.as_deref() {
            None => "WORKING".to_string(),
            Some(r) => Self::format_rev_display(r),
        };

        let empty_diff = DiffResult {
            files: Vec::new(),
            truncated: false,
            total_bytes: 0,
        };

        let wc_opt = if wc_path.trim().is_empty() {
            None
        } else {
            Some(wc_path)
        };
        let full_local_path = wc_opt.map(|wc| Path::new(wc).join(rel_path));
        let cat_base_target = repo_target_url
            .map(str::trim)
            .filter(|u| !u.is_empty())
            .map(|u| u.to_string())
            .or_else(|| full_local_path.as_ref().map(|p| p.to_string_lossy().to_string()))
            .unwrap_or_else(|| rel_path.to_string());

        let is_wc_only_rev = |rev: &str| matches!(rev, "BASE" | "PREV" | "COMMITTED");

        let resolve_target_and_rev = |rev: &str,
                                      remote_info: Option<&WcInfo>|
         -> (String, String) {
            if is_wc_only_rev(rev) {
                if let Some(p) = full_local_path.as_ref() {
                    return (p.to_string_lossy().to_string(), rev.to_string());
                }
                if let Some(info) = remote_info {
                    let committed = if info.last_changed_rev > 0 {
                        info.last_changed_rev
                    } else {
                        info.revision
                    };
                    let resolved = match rev {
                        "PREV" => committed.saturating_sub(1).max(1).to_string(),
                        "COMMITTED" => committed.to_string(),
                        _ => info.revision.to_string(),
                    };
                    return (cat_base_target.clone(), resolved);
                }
            }
            (cat_base_target.clone(), rev.to_string())
        };

        let needs_remote_info = full_local_path.is_none()
            && (is_wc_only_rev(&left_rev)
                || right_rev_norm
                    .as_deref()
                    .map(is_wc_only_rev)
                    .unwrap_or(false));
        let remote_info = if needs_remote_info {
            self.info(&cat_base_target, None, auth).await.ok()
        } else {
            None
        };

        let (left_cat_target, left_effective_rev) =
            resolve_target_and_rev(&left_rev, remote_info.as_ref());
        let left_display = Self::format_rev_display(&left_effective_rev);
        let left_label = left_display.clone();

        let left_fetch = self
            .fetch_revision_file_bytes(wc_opt, &left_cat_target, &left_effective_rev, auth)
            .await?;

        let (old_bytes_opt, left_note, left_unversioned) = match left_fetch {
            Ok(b) => (Some(b), None, false),
            Err((msg, is_unv)) => (None, Some(msg), is_unv),
        };

        let (right_label, new_bytes_opt, right_note, right_unversioned) = if right_is_working {
            let fetched = match full_local_path.as_ref() {
                Some(p) if p.is_file() => (Some(std::fs::read(p)?), None, false),
                _ => (None, None, false),
            };
            (right_label, fetched.0, fetched.1, fetched.2)
        } else {
            let r_rev = right_rev_norm.as_deref().unwrap();
            let (right_cat_target, right_effective_rev) =
                resolve_target_and_rev(r_rev, remote_info.as_ref());
            let effective_right_label = Self::format_rev_display(&right_effective_rev);
            match self
                .fetch_revision_file_bytes(wc_opt, &right_cat_target, &right_effective_rev, auth)
                .await?
            {
                Ok(b) => (effective_right_label, Some(b), None, false),
                Err((msg, is_unv)) => (effective_right_label, None, Some(msg), is_unv),
            }
        };

        let old_len = old_bytes_opt.as_ref().map(|b| b.len());
        let new_len = new_bytes_opt.as_ref().map(|b| b.len());

        if left_unversioned || right_unversioned {
            return Ok(CompareRevisionResult {
                path: rel_path.to_string(),
                revision: left_display,
                left_label,
                right_label,
                status: "unversioned".to_string(),
                diff: empty_diff,
                image_diff: None,
                old_bytes: old_len,
                new_bytes: new_len,
                note: left_note.or(right_note),
            });
        }

        // Helper for one-sided or two-sided image previews
        let build_image_diff = |old_b: Option<&[u8]>, new_b: Option<&[u8]>| -> Option<ImageDiffData> {
            image_mime_type(rel_path).map(|mime| {
                let ol = old_b.map(|b| b.len());
                let nl = new_b.map(|b| b.len());
                let too_large = ol.unwrap_or(0) > MAX_IMAGE_DIFF_BYTES
                    || nl.unwrap_or(0) > MAX_IMAGE_DIFF_BYTES;
                ImageDiffData {
                    path: rel_path.to_string(),
                    mime_type: mime.to_string(),
                    old_data_uri: if too_large {
                        None
                    } else {
                        old_b.map(|b| format!("data:{};base64,{}", mime, BASE64.encode(b)))
                    },
                    new_data_uri: if too_large {
                        None
                    } else {
                        new_b.map(|b| format!("data:{};base64,{}", mime, BASE64.encode(b)))
                    },
                    old_bytes: ol,
                    new_bytes: nl,
                    too_large,
                }
            })
        };

        match (old_bytes_opt, new_bytes_opt) {
            (None, None) => Ok(CompareRevisionResult {
                path: rel_path.to_string(),
                revision: left_display,
                left_label,
                right_label,
                status: "missing_in_both".to_string(),
                diff: empty_diff,
                image_diff: None,
                old_bytes: None,
                new_bytes: None,
                note: left_note.or(right_note),
            }),
            (None, Some(new_b)) => {
                let img = build_image_diff(None, Some(&new_b));
                let diff = if img.is_none() && !is_likely_binary(&new_b) {
                    let new_text = String::from_utf8_lossy(&new_b);
                    diff_text_buffers(
                        rel_path,
                        "",
                        &new_text,
                        &format!("{} ({} - nonexistent)", rel_path, left_label),
                        &format!("{} ({})", rel_path, right_label),
                        ignore_whitespace,
                        true,
                    )
                } else {
                    empty_diff
                };
                Ok(CompareRevisionResult {
                    path: rel_path.to_string(),
                    revision: left_display,
                    left_label,
                    right_label,
                    status: "missing_in_revision".to_string(),
                    diff,
                    image_diff: img,
                    old_bytes: None,
                    new_bytes: Some(new_b.len()),
                    note: left_note,
                })
            }
            (Some(old_b), None) => {
                let img = build_image_diff(Some(&old_b), None);
                let diff = if img.is_none() && !is_likely_binary(&old_b) {
                    let old_text = String::from_utf8_lossy(&old_b);
                    diff_text_buffers(
                        rel_path,
                        &old_text,
                        "",
                        &format!("{} ({})", rel_path, left_label),
                        &format!("{} ({} - nonexistent)", rel_path, right_label),
                        ignore_whitespace,
                        true,
                    )
                } else {
                    empty_diff
                };
                Ok(CompareRevisionResult {
                    path: rel_path.to_string(),
                    revision: left_display,
                    left_label,
                    right_label,
                    status: if right_is_working {
                        "missing_in_wc".to_string()
                    } else {
                        "missing_in_right".to_string()
                    },
                    diff,
                    image_diff: img,
                    old_bytes: Some(old_b.len()),
                    new_bytes: None,
                    note: right_note,
                })
            }
            (Some(old_bytes_vec), Some(new_bytes_vec)) => {
                let ol = old_bytes_vec.len();
                let nl = new_bytes_vec.len();
                if let Some(image_diff) = build_image_diff(Some(&old_bytes_vec), Some(&new_bytes_vec)) {
                    let status = if old_bytes_vec == new_bytes_vec {
                        "binary_identical"
                    } else {
                        "binary_diff"
                    };
                    return Ok(CompareRevisionResult {
                        path: rel_path.to_string(),
                        revision: left_display,
                        left_label,
                        right_label,
                        status: status.to_string(),
                        diff: empty_diff,
                        image_diff: Some(image_diff),
                        old_bytes: Some(ol),
                        new_bytes: Some(nl),
                        note: None,
                    });
                }

                if is_likely_binary(&old_bytes_vec) || is_likely_binary(&new_bytes_vec) {
                    let identical = old_bytes_vec == new_bytes_vec;
                    let diff = DiffResult {
                        files: vec![DiffFile {
                            path: rel_path.to_string(),
                            old_header: format!("{} ({})", rel_path, left_label),
                            new_header: format!("{} ({})", rel_path, right_label),
                            is_binary: true,
                            is_property_only: false,
                            additions: 0,
                            deletions: 0,
                            hunks: Vec::new(),
                            raw_meta: Vec::new(),
                        }],
                        truncated: false,
                        total_bytes: ol + nl,
                    };
                    return Ok(CompareRevisionResult {
                        path: rel_path.to_string(),
                        revision: left_display,
                        left_label,
                        right_label,
                        status: if identical {
                            "binary_identical".to_string()
                        } else {
                            "binary_diff".to_string()
                        },
                        diff,
                        image_diff: None,
                        old_bytes: Some(ol),
                        new_bytes: Some(nl),
                        note: None,
                    });
                }

                let old_text = String::from_utf8_lossy(&old_bytes_vec);
                let new_text = String::from_utf8_lossy(&new_bytes_vec);
                let diff = diff_text_buffers(
                    rel_path,
                    &old_text,
                    &new_text,
                    &format!("{} ({})", rel_path, left_label),
                    &format!("{} ({})", rel_path, right_label),
                    ignore_whitespace,
                    full_context,
                );
                let status = if diff.files.is_empty() {
                    "identical"
                } else {
                    "ok"
                };

                Ok(CompareRevisionResult {
                    path: rel_path.to_string(),
                    revision: left_display,
                    left_label,
                    right_label,
                    status: status.to_string(),
                    diff,
                    image_diff: None,
                    old_bytes: Some(ol),
                    new_bytes: Some(nl),
                    note: None,
                })
            }
        }
    }

    pub fn normalize_summary_entry_path(
        raw_path: &str,
        base_target: &str,
        base_url: Option<&str>,
    ) -> (String, String) {
        let raw_clean = raw_path.trim();
        let raw_slash = raw_clean.replace('\\', "/");
        let base_url_clean = base_url.map(|u| u.trim().trim_end_matches('/'));
        let base_target_slash = base_target.trim().replace('\\', "/");
        let base_target_clean = base_target_slash.trim_end_matches('/');

        let rel = if let Some(u) = base_url_clean {
            if let Some(rest) = raw_slash.strip_prefix(u) {
                rest.trim_start_matches('/').to_string()
            } else if let Some(rest) = raw_slash.strip_prefix(base_target_clean) {
                rest.trim_start_matches('/').to_string()
            } else {
                raw_slash.trim_start_matches('/').to_string()
            }
        } else if let Some(rest) = raw_slash.strip_prefix(base_target_clean) {
            rest.trim_start_matches('/').to_string()
        } else {
            raw_slash.trim_start_matches('/').to_string()
        };

        let rel_display = if rel.is_empty() {
            raw_slash
                .rsplit('/')
                .next()
                .unwrap_or(raw_clean)
                .to_string()
        } else {
            rel.clone()
        };

        let full_target = if raw_clean.contains("://") {
            raw_clean.to_string()
        } else if let Some(u) = base_url_clean {
            if rel.is_empty() {
                u.to_string()
            } else {
                format!("{}/{}", u, rel)
            }
        } else if Path::new(raw_clean).is_absolute() {
            raw_clean.to_string()
        } else if !base_target_clean.is_empty() {
            if rel.is_empty() {
                base_target.to_string()
            } else {
                format!("{}/{}", base_target_clean, rel)
            }
        } else {
            raw_clean.to_string()
        };

        (rel_display, full_target)
    }

    /// Computes a structured summary of all changed files/directories between two SVN revisions
    /// (or between an SVN revision and the local WORKING copy) for a working copy, subdirectory, or repo URL.
    pub async fn diff_summary(
        &self,
        target: &str,
        wc_path: Option<&str>,
        left_rev: &str,
        right_rev: &str,
        auth: Option<&AuthOptions>,
    ) -> Result<DiffSummaryResult, SvnError> {
        let mut left_norm = Self::normalize_revision_arg(left_rev)?;

        let right_trimmed = right_rev.trim();
        let right_is_working =
            right_trimmed.is_empty() || right_trimmed.eq_ignore_ascii_case("WORKING");
        let mut right_norm = if right_is_working {
            "WORKING".to_string()
        } else {
            Self::normalize_revision_arg(right_trimmed)?
        };

        let target_trimmed = target.trim();
        let target_is_url = target_trimmed.contains("://");

        // Resolve canonical repository URL (and revision info if needed for remote PREV/BASE/COMMITTED).
        let is_wc_only_rev = |rev: &str| matches!(rev, "BASE" | "PREV" | "COMMITTED");
        let target_info = if !target_is_url
            || is_wc_only_rev(&left_norm)
            || (!right_is_working && is_wc_only_rev(&right_norm))
        {
            self.info(target_trimmed, None, auth).await.ok()
        } else {
            None
        };

        if target_is_url {
            if let Some(info) = target_info.as_ref() {
                let committed = if info.last_changed_rev > 0 {
                    info.last_changed_rev
                } else {
                    info.revision
                };
                let resolve_remote = |rev: &str| match rev {
                    "PREV" => committed.saturating_sub(1).max(1).to_string(),
                    "COMMITTED" => committed.to_string(),
                    "BASE" => info.revision.to_string(),
                    other => other.to_string(),
                };
                if is_wc_only_rev(&left_norm) {
                    left_norm = resolve_remote(&left_norm);
                }
                if !right_is_working && is_wc_only_rev(&right_norm) {
                    right_norm = resolve_remote(&right_norm);
                }
            }
        }

        let left_display = Self::format_rev_display(&left_norm);
        let right_display = if right_is_working {
            "WORKING".to_string()
        } else {
            Self::format_rev_display(&right_norm)
        };

        let target_url: Option<String> = if target_is_url {
            Some(target_trimmed.trim_end_matches('/').to_string())
        } else {
            target_info
                .as_ref()
                .map(|i| i.url.trim_end_matches('/').to_string())
                .filter(|u| !u.is_empty())
        };

        let mut entries: Vec<DiffSummaryEntry> = Vec::new();

        if right_is_working {
            if target_is_url {
                return Err(SvnError::CommandFailed {
                    code: None,
                    stderr: "Cannot compare a remote repository URL against WORKING copy".to_string(),
                    command: "svn diff".to_string(),
                });
            }
            if left_norm == "BASE" {
                let statuses = self
                    .status(target_trimmed, false, false, false, auth)
                    .await?;
                for st in statuses {
                    if st.item_status == "unversioned"
                        || st.item_status == "ignored"
                        || (st.item_status == "normal" && st.props_status == "none")
                    {
                        continue;
                    }
                    let rel = st.rel_path.replace('\\', "/");
                    let full_target = match target_url.as_deref() {
                        Some(u) if rel == "." => u.to_string(),
                        Some(u) => format!("{}/{}", u, rel.trim_start_matches('/')),
                        None => st.path.clone(),
                    };
                    entries.push(DiffSummaryEntry {
                        path: rel,
                        full_target,
                        item_status: st.item_status,
                        props_status: st.props_status,
                        kind: if st.is_dir {
                            "dir".to_string()
                        } else {
                            "file".to_string()
                        },
                    });
                }
            } else {
                // Compare arbitrary revision `left_norm` against local WORKING copy.
                let args = vec![
                    "diff".to_string(),
                    "-r".to_string(),
                    left_norm.clone(),
                    svn_target(target_trimmed),
                ];
                let (stdout, _) = self
                    .runner
                    .run_text(args, auth, wc_path.or(Some(target_trimmed)), None, false)
                    .await?;
                let parsed = parse_unified_diff(&stdout);
                for f in parsed.files {
                    let (rel, full_target) = Self::normalize_summary_entry_path(
                        &f.path,
                        target_trimmed,
                        target_url.as_deref(),
                    );
                    let old_lower = f.old_header.to_lowercase();
                    let new_lower = f.new_header.to_lowercase();
                    let item_status = if f.is_property_only {
                        "none".to_string()
                    } else if old_lower.contains("(nonexistent)")
                        || old_lower.contains("(revision 0)")
                    {
                        "added".to_string()
                    } else if new_lower.contains("(nonexistent)") {
                        "deleted".to_string()
                    } else {
                        "modified".to_string()
                    };
                    let props_status = if f.is_property_only
                        || f.raw_meta
                            .iter()
                            .any(|m| m.starts_with("Property changes on:"))
                    {
                        "modified".to_string()
                    } else {
                        "none".to_string()
                    };
                    entries.push(DiffSummaryEntry {
                        path: rel,
                        full_target,
                        item_status,
                        props_status,
                        kind: "file".to_string(),
                    });
                }
            }
        } else {
            // Repo-to-repo summary via `svn diff --summarize --xml -r left:right target`
            let args = vec![
                "diff".to_string(),
                "--summarize".to_string(),
                "--xml".to_string(),
                "-r".to_string(),
                format!("{}:{}", left_norm, right_norm),
                svn_target(target_trimmed),
            ];
            let cwd = if target_is_url {
                wc_path
            } else {
                wc_path.or(Some(target_trimmed))
            };
            let (xml, _) = self
                .runner
                .run_text(args, auth, cwd, None, false)
                .await?;
            let raw_paths = parse_diff_summarize_xml(&xml)?;
            for rp in raw_paths {
                let (rel, full_target) = Self::normalize_summary_entry_path(
                    &rp.path,
                    target_trimmed,
                    target_url.as_deref(),
                );
                entries.push(DiffSummaryEntry {
                    path: rel,
                    full_target,
                    item_status: rp.item_status,
                    props_status: rp.props_status,
                    kind: rp.kind,
                });
            }
        }

        // Sort files before dirs (or lexicographically by path with files prioritized)
        entries.sort_by(|a, b| a.path.cmp(&b.path));

        Ok(DiffSummaryResult {
            target: target_trimmed.to_string(),
            target_url,
            left_rev: left_display,
            right_rev: right_display,
            entries,
        })
    }

    pub fn build_snapshot_filename(rel_path: &str, normalized_rev: &str) -> String {
        let normalized_path = rel_path.replace('\\', "/");
        let raw_name = normalized_path
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or("file");
        let sanitized_name: String = raw_name
            .chars()
            .map(|c| match c {
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0' => '_',
                _ => c,
            })
            .collect();
        let rev_tag = if normalized_rev.chars().all(|c| c.is_ascii_digit()) {
            format!("r{}", normalized_rev)
        } else {
            let safe_rev: String = normalized_rev
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                .collect();
            if safe_rev.is_empty() {
                "rev".to_string()
            } else {
                safe_rev
            }
        };

        // Keep original file extension at the end so macOS LaunchServices / Windows ShellExecute / IDEs detect file type properly.
        if let Some(dot_idx) = sanitized_name.rfind('.') {
            if dot_idx > 0 && dot_idx + 1 < sanitized_name.len() {
                let stem = &sanitized_name[..dot_idx];
                let ext = &sanitized_name[dot_idx + 1..];
                return format!("{}.{}.{}", stem, rev_tag, ext);
            }
        }
        format!("{}.{}", sanitized_name, rev_tag)
    }

    /// Resolves either a local working-copy file or materializes an SVN revision snapshot
    /// (`svn cat -r REV`) into a read-only temporary file preserving the original extension,
    /// ready to be opened in an external editor or application.
    pub async fn materialize_file(
        &self,
        wc_path: Option<&str>,
        target: &str,
        rel_path: &str,
        revision: Option<&str>,
        auth: Option<&AuthOptions>,
    ) -> Result<String, SvnError> {
        let rev_opt = revision
            .map(|r| r.trim())
            .filter(|r| !r.is_empty() && !r.eq_ignore_ascii_case("WORKING"));

        if rev_opt.is_none() {
            let local_path = if !target.contains("://") && Path::new(target).is_absolute() {
                PathBuf::from(target)
            } else if let Some(wc) = wc_path {
                Path::new(wc).join(rel_path)
            } else {
                PathBuf::from(target)
            };
            if !local_path.is_file() {
                return Err(SvnError::Io {
                    message: format!("File does not exist on disk: {}", local_path.display()),
                });
            }
            return Ok(local_path.to_string_lossy().to_string());
        }

        let rev = Self::normalize_revision_arg(rev_opt.unwrap())?;
        let is_numeric_rev = rev.chars().all(|c| c.is_ascii_digit());
        let is_wc_only_rev = matches!(rev.as_str(), "BASE" | "PREV" | "COMMITTED");
        let trimmed_target = target.trim();
        let cat_target = if is_wc_only_rev {
            if let Some(wc) = wc_path.filter(|w| !w.trim().is_empty()) {
                Self::resolve_target_path(wc, rel_path)
            } else if !trimmed_target.is_empty() {
                svn_target(trimmed_target)
            } else {
                svn_target(rel_path)
            }
        } else if trimmed_target.contains("://") && is_numeric_rev {
            format!("{}@{}", trimmed_target, rev)
        } else if !trimmed_target.is_empty() {
            svn_target(trimmed_target)
        } else if let Some(wc) = wc_path.filter(|w| !w.trim().is_empty()) {
            Self::resolve_target_path(wc, rel_path)
        } else {
            svn_target(rel_path)
        };

        let out = self
            .runner
            .run_bytes(
                vec![
                    "cat".to_string(),
                    "-r".to_string(),
                    rev.clone(),
                    cat_target,
                ],
                auth,
                wc_path,
                None,
                false,
            )
            .await?;

        use std::collections::hash_map::DefaultHasher;
        use std::hash::{Hash, Hasher};
        let mut hasher = DefaultHasher::new();
        trimmed_target.hash(&mut hasher);
        rel_path.hash(&mut hasher);
        rev.hash(&mut hasher);
        let dir_hash = format!("{:016x}", hasher.finish());

        let snapshot_dir = std::env::temp_dir()
            .join("anchorsvn-preview")
            .join(dir_hash);
        std::fs::create_dir_all(&snapshot_dir)?;

        let file_name = Self::build_snapshot_filename(rel_path, &rev);
        let snapshot_path = snapshot_dir.join(file_name);

        // If an older read-only snapshot exists here, clear read-only before overwriting.
        if snapshot_path.exists() {
            if let Ok(meta) = std::fs::metadata(&snapshot_path) {
                let mut perms = meta.permissions();
                if perms.readonly() {
                    perms.set_readonly(false);
                    let _ = std::fs::set_permissions(&snapshot_path, perms);
                }
            }
        }

        tokio::fs::write(&snapshot_path, &out.stdout).await?;

        // Mark historical snapshot read-only so external editors do not mislead users into editing it.
        if let Ok(meta) = std::fs::metadata(&snapshot_path) {
            let mut perms = meta.permissions();
            perms.set_readonly(true);
            let _ = std::fs::set_permissions(&snapshot_path, perms);
        }

        Ok(snapshot_path.to_string_lossy().to_string())
    }

    pub async fn log(
        &self,
        target: &str,
        limit: u32,
        start_rev: Option<&str>,
        end_rev: Option<&str>,
        stop_on_copy: bool,
        use_merge_history: bool,
        search: Option<&str>,
        auth: Option<&AuthOptions>,
    ) -> Result<Vec<LogEntry>, SvnError> {
        self.log_with_task(
            target,
            limit,
            start_rev,
            end_rev,
            stop_on_copy,
            use_merge_history,
            search,
            auth,
            None,
        )
        .await
    }

    pub fn build_log_args(
        target: &str,
        limit: u32,
        start_rev: Option<&str>,
        end_rev: Option<&str>,
        stop_on_copy: bool,
        use_merge_history: bool,
        search: Option<&str>,
        default_head_range_for_local: bool,
    ) -> (Vec<String>, bool) {
        let mut args = vec![
            "log".to_string(),
            "-v".to_string(),
            "--xml".to_string(),
        ];
        // `-l` counts revisions before `--search` filters them, which would hide older matches.
        if search.is_none_or(|q| q.trim().is_empty()) {
            args.push("-l".to_string());
            args.push(limit.to_string());
        }
        if stop_on_copy {
            args.push("--stop-on-copy".to_string());
        }
        if use_merge_history {
            args.push("-g".to_string());
        }

        let explicit_range = match (start_rev, end_rev) {
            (Some(s), Some(e)) if !s.trim().is_empty() && !e.trim().is_empty() => {
                Some(format!("{}:{}", s.trim(), e.trim()))
            }
            _ => None,
        };

        let mut used_default_head_range = false;
        if let Some(range) = explicit_range {
            args.push("-r".to_string());
            args.push(range);
        } else if default_head_range_for_local && !target.trim().contains("://") {
            // Subversion defaults `svn log <wc_path>` to `-r BASE:1`, hiding commits newer than
            // the WC root's BASE revision (e.g. commits made externally or without `svn update`).
            // Query `-r HEAD:1` so local working copies see the latest repository history just like URLs.
            args.push("-r".to_string());
            args.push("HEAD:1".to_string());
            used_default_head_range = true;
        }

        if let Some(q) = search {
            let qt = q.trim();
            if !qt.is_empty() {
                args.push("--search".to_string());
                args.push(qt.to_string());
            }
        }
        args.push(svn_target(target));
        (args, used_default_head_range)
    }

    pub async fn log_with_task(
        &self,
        target: &str,
        limit: u32,
        start_rev: Option<&str>,
        end_rev: Option<&str>,
        stop_on_copy: bool,
        use_merge_history: bool,
        search: Option<&str>,
        auth: Option<&AuthOptions>,
        task_id: Option<String>,
    ) -> Result<Vec<LogEntry>, SvnError> {
        let (args, used_default_head_range) = Self::build_log_args(
            target,
            limit,
            start_rev,
            end_rev,
            stop_on_copy,
            use_merge_history,
            search,
            true,
        );

        let xml = match self
            .runner
            .run_text(args, auth, None, task_id.clone(), false)
            .await
        {
            Ok((xml, _)) => xml,
            Err(SvnError::CommandFailed { stderr, .. }) if used_default_head_range => {
                let lower = stderr.to_lowercase();
                let should_fallback_to_base = stderr.contains("E160006")
                    || stderr.contains("E160013")
                    || stderr.contains("E195012")
                    || stderr.contains("E200009")
                    || lower.contains("no such revision")
                    || lower.contains("file not found")
                    || lower.contains("path not found")
                    || lower.contains("unable to find repository location")
                    || lower.contains("was not found in the repository");
                if !should_fallback_to_base {
                    return Err(SvnError::CommandFailed {
                        code: None,
                        stderr,
                        command: "svn log".to_string(),
                    });
                }
                let (fallback_args, _) = Self::build_log_args(
                    target,
                    limit,
                    start_rev,
                    end_rev,
                    stop_on_copy,
                    use_merge_history,
                    search,
                    false,
                );
                let (fallback_xml, _) = self
                    .runner
                    .run_text(fallback_args, auth, None, task_id, false)
                    .await?;
                fallback_xml
            }
            Err(e) => return Err(e),
        };

        let mut entries = parse_log_xml(&xml)?;
        entries.truncate(limit as usize);
        Ok(entries)
    }

    pub async fn list(
        &self,
        url: &str,
        revision: Option<&str>,
        auth: Option<&AuthOptions>,
    ) -> Result<Vec<RepoEntry>, SvnError> {
        let mut args = vec!["list".to_string(), "--xml".to_string()];
        if let Some(r) = revision {
            let rt = r.trim();
            if !rt.is_empty() && !rt.eq_ignore_ascii_case("HEAD") {
                args.push("-r".to_string());
                args.push(rt.to_string());
            }
        }
        args.push(with_peg(url));

        let (xml, _) = self.runner.run_text(args, auth, None, None, false).await?;
        parse_list_xml(&xml, url)
    }

    pub async fn cat(
        &self,
        target: &str,
        revision: Option<&str>,
        auth: Option<&AuthOptions>,
    ) -> Result<String, SvnError> {
        let mut args = vec!["cat".to_string()];
        if let Some(r) = revision {
            let rt = r.trim();
            if !rt.is_empty() {
                args.push("-r".to_string());
                args.push(rt.to_string());
            }
        }
        args.push(svn_target(target));

        let (stdout, _) = self.runner.run_text(args, auth, None, None, false).await?;
        Ok(stdout)
    }

    pub async fn blame(
        &self,
        target: &str,
        revision: Option<&str>,
        use_merge_history: bool,
        auth: Option<&AuthOptions>,
    ) -> Result<Vec<BlameLine>, SvnError> {
        let mut blame_args = vec!["blame".to_string(), "--xml".to_string()];
        if use_merge_history {
            blame_args.push("-g".to_string());
        }
        if let Some(r) = revision {
            let rt = r.trim();
            if !rt.is_empty() {
                blame_args.push("-r".to_string());
                blame_args.push(rt.to_string());
            }
        }
        blame_args.push(svn_target(target));

        let (xml, _) = self
            .runner
            .run_text(blame_args, auth, None, None, false)
            .await?;

        // Read actual content (working file if local path without revision, otherwise svn cat)
        let content = if revision.is_none()
            && !target.contains("://")
            && Path::new(target).is_file()
        {
            std::fs::read_to_string(target)
                .unwrap_or_else(|_| String::from_utf8_lossy(&std::fs::read(target).unwrap_or_default()).to_string())
        } else {
            match self.cat(target, revision, auth).await {
                Ok(text) => text,
                Err(e @ (SvnError::AuthRequired { .. } | SvnError::SslCertUntrusted { .. })) => {
                    return Err(e);
                }
                Err(_) => String::new(),
            }
        };

        parse_blame_xml(&xml, &content)
    }

    pub async fn proplist(
        &self,
        target: &str,
        recursive: bool,
        auth: Option<&AuthOptions>,
    ) -> Result<Vec<PropertyItem>, SvnError> {
        let mut args = vec!["proplist".to_string(), "-v".to_string(), "--xml".to_string()];
        if recursive {
            args.push("-R".to_string());
        }
        args.push(svn_target(target));
        let (xml, _) = self.runner.run_text(args, auth, None, None, false).await?;
        parse_proplist_xml(&xml)
    }

    pub async fn propset(
        &self,
        target: &str,
        name: &str,
        value: &str,
    ) -> Result<CommandOutputResult, SvnError> {
        let args = vec![
            "propset".to_string(),
            name.trim().to_string(),
            value.to_string(),
            svn_target(target),
        ];
        let (stdout, stderr) = self.runner.run_text(args, None, None, None, true).await?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub async fn propdel(
        &self,
        target: &str,
        name: &str,
    ) -> Result<CommandOutputResult, SvnError> {
        let args = vec![
            "propdel".to_string(),
            name.trim().to_string(),
            svn_target(target),
        ];
        let (stdout, stderr) = self.runner.run_text(args, None, None, None, true).await?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    /// `recursive` also ignores matches in every subfolder.
    pub async fn add_to_ignore(
        &self,
        parent_dir: &str,
        pattern: &str,
        recursive: bool,
    ) -> Result<CommandOutputResult, SvnError> {
        let prop = if recursive { "svn:global-ignores" } else { "svn:ignore" };
        let existing = self
            .runner
            .run_text(
                vec![
                    "propget".to_string(),
                    prop.to_string(),
                    svn_target(parent_dir),
                ],
                None,
                None,
                None,
                false,
            )
            .await
            .map(|(s, _)| s)
            .unwrap_or_default();

        let mut lines: Vec<String> = existing
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect();
        let trimmed = pattern.trim().to_string();
        if !lines.iter().any(|l| l == &trimmed) {
            lines.push(trimmed);
        }
        let next_val = format!("{}\n", lines.join("\n"));
        self.propset(parent_dir, prop, &next_val).await
    }

    /// Turns a rename made outside svn (`from` missing, `to` unversioned) into an `svn move`.
    pub async fn repair_move(&self, wc_path: &str, from: &str, to: &str) -> Result<(), SvnError> {
        let (old, new) = (Self::absolute_path(wc_path, from), Self::absolute_path(wc_path, to));
        if Path::new(&old).symlink_metadata().is_ok() {
            return Err(SvnError::AlreadyExists { path: old });
        }
        if let Some(parent) = Path::new(&old).parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::rename(&new, &old)?;
        if let Err(err) = self.move_path(wc_path, from, to).await {
            std::fs::rename(&old, &new)?;
            return Err(err);
        }
        Ok(())
    }

    /// Brings `rel` back to its content at `revision` as a local change to review and commit.
    pub async fn revert_to_revision(
        &self,
        wc_path: &str,
        rel: &str,
        revision: i64,
        auth: Option<&AuthOptions>,
        task_id: Option<String>,
    ) -> Result<UpdateResult, SvnError> {
        // A commit leaves mixed revisions behind, which svn refuses to merge into.
        let paths = [rel.to_string()];
        let updated = self
            .update(wc_path, &paths, None, None, false, auth, task_id.clone())
            .await?;
        if updated.conflicts > 0 {
            return Ok(updated);
        }
        let target = Self::resolve_target_path(wc_path, rel);
        let mut args = ["merge", "--accept", "postpone", "-r"].map(String::from).to_vec();
        args.extend([format!("BASE:{revision}"), target.clone(), target]);
        let (stdout, stderr) =
            self.runner.run_text(args, auth, Some(wc_path), task_id, true).await?;
        Ok(parse_update_output(stdout, stderr, wc_path))
    }

    /// Shows a file svn does not track yet as if every line was added. `None` for binary files.
    pub fn preview_unversioned(&self, wc_path: &str, rel: &str) -> Result<Option<String>, SvnError> {
        const MAX_BYTES: u64 = 2 * 1024 * 1024;
        let path = Path::new(wc_path).join(rel);
        if std::fs::metadata(&path)?.len() > MAX_BYTES {
            return Ok(None);
        }
        let bytes = std::fs::read(&path)?;
        if crate::diff_engine::is_likely_binary(&bytes) {
            return Ok(None);
        }
        let text = String::from_utf8_lossy(&bytes);
        let count = text.lines().count();
        let mut diff = format!(
            "Index: {rel}\n{}\n--- {rel}\t(nonexistent)\n+++ {rel}\t(working copy)\n@@ -0,0 +1,{count} @@\n",
            "=".repeat(67)
        );
        for line in text.lines() {
            diff.push('+');
            diff.push_str(line);
            diff.push('\n');
        }
        Ok(Some(diff))
    }

    pub async fn lock(
        &self,
        wc_path: &str,
        paths: &[String],
        message: &str,
        force: bool,
        auth: Option<&AuthOptions>,
    ) -> Result<CommandOutputResult, SvnError> {
        let mut args = vec!["lock".to_string()];
        if force {
            args.push("--force".to_string());
        }
        if !message.trim().is_empty() {
            args.push("-m".to_string());
            args.push(message.trim().to_string());
        }
        for p in paths {
            args.push(Self::resolve_target_path(wc_path, p));
        }
        let (stdout, stderr) = self
            .runner
            .run_text(args, auth, Some(wc_path), None, true)
            .await?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub async fn unlock(
        &self,
        wc_path: &str,
        paths: &[String],
        force: bool,
        auth: Option<&AuthOptions>,
    ) -> Result<CommandOutputResult, SvnError> {
        let mut args = vec!["unlock".to_string()];
        if force {
            args.push("--force".to_string());
        }
        for p in paths {
            args.push(Self::resolve_target_path(wc_path, p));
        }
        let (stdout, stderr) = self
            .runner
            .run_text(args, auth, Some(wc_path), None, true)
            .await?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub async fn changelist_add(
        &self,
        wc_path: &str,
        name: &str,
        paths: &[String],
    ) -> Result<CommandOutputResult, SvnError> {
        let mut args = vec!["changelist".to_string(), name.trim().to_string()];
        for p in paths {
            args.push(Self::resolve_target_path(wc_path, p));
        }
        let (stdout, stderr) = self
            .runner
            .run_text(args, None, Some(wc_path), None, true)
            .await?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub async fn changelist_remove(
        &self,
        wc_path: &str,
        paths: &[String],
    ) -> Result<CommandOutputResult, SvnError> {
        let mut args = vec!["changelist".to_string(), "--remove".to_string()];
        for p in paths {
            args.push(Self::resolve_target_path(wc_path, p));
        }
        let (stdout, stderr) = self
            .runner
            .run_text(args, None, Some(wc_path), None, true)
            .await?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub async fn resolve(
        &self,
        wc_path: &str,
        paths: &[String],
        accept: &str,
        auth: Option<&AuthOptions>,
    ) -> Result<CommandOutputResult, SvnError> {
        let mut args = vec![
            "resolve".to_string(),
            "--accept".to_string(),
            accept.trim().to_string(),
        ];
        if paths.is_empty() {
            args.push("-R".to_string());
            args.push(escape_local_path(wc_path));
        } else {
            for p in paths {
                args.push(Self::resolve_target_path(wc_path, p));
            }
        }
        let (stdout, stderr) = self
            .runner
            .run_text(args, auth, Some(wc_path), None, true)
            .await?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub async fn inspect_conflict(
        &self,
        wc_path: &str,
        rel_path: &str,
    ) -> Result<ConflictFileInspection, SvnError> {
        let abs_str = Self::absolute_path(wc_path, rel_path);
        let abs_path = PathBuf::from(&abs_str);
        // Query `svn info --xml <target>` silently for conflict metadata & sidecar paths
        let info_args = vec!["info".to_string(), "--xml".to_string(), escape_local_path(&abs_str)];
        let info_xml = self
            .runner
            .run_text(info_args, None, Some(wc_path), None, false)
            .await
            .ok()
            .map(|(stdout, _)| stdout);
        Ok(inspect_conflict_file(
            rel_path,
            &abs_path,
            info_xml.as_deref(),
        ))
    }

    pub async fn save_conflict_resolution(
        &self,
        wc_path: &str,
        rel_path: &str,
        content: &str,
        mark_resolved: bool,
        auth: Option<&AuthOptions>,
    ) -> Result<CommandOutputResult, SvnError> {
        let abs_str = Self::absolute_path(wc_path, rel_path);
        let abs_path = PathBuf::from(&abs_str);
        let canonical_wc = std::fs::canonicalize(wc_path).unwrap_or_else(|_| PathBuf::from(wc_path));
        if let Some(parent) = abs_path.parent() {
            let canonical_parent =
                std::fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
            if !canonical_parent.starts_with(&canonical_wc) {
                return Err(SvnError::Io {
                    message: format!(
                        "Refusing to write outside working copy root: {}",
                        abs_path.display()
                    ),
                });
            }
        }
        tokio::fs::write(&abs_path, content.as_bytes()).await?;
        if mark_resolved {
            self.resolve(wc_path, &[rel_path.to_string()], "working", auth)
                .await
        } else {
            Ok(CommandOutputResult {
                stdout: format!("Saved merged content to {}", rel_path),
                stderr: String::new(),
                lines: vec![format!("Saved merged content to {}", rel_path)],
            })
        }
    }

    pub async fn switch(
        &self,
        wc_path: &str,
        url: &str,
        revision: Option<&str>,
        ignore_ancestry: bool,
        auth: Option<&AuthOptions>,
        task_id: Option<String>,
    ) -> Result<UpdateResult, SvnError> {
        let mut args = vec!["switch".to_string()];
        if let Some(rev) = revision {
            let r = rev.trim();
            if !r.is_empty() && !r.eq_ignore_ascii_case("HEAD") {
                args.push("-r".to_string());
                args.push(r.to_string());
            }
        }
        if ignore_ancestry {
            args.push("--ignore-ancestry".to_string());
        }
        args.push(with_peg(url));
        args.push(wc_path.to_string());

        let (stdout, stderr) = self
            .runner
            .run_text(args, auth, Some(wc_path), task_id, true)
            .await?;
        Ok(parse_update_output(stdout, stderr, wc_path))
    }

    pub async fn relocate(
        &self,
        wc_path: &str,
        from_url: &str,
        to_url: &str,
        auth: Option<&AuthOptions>,
    ) -> Result<CommandOutputResult, SvnError> {
        let args = vec![
            "relocate".to_string(),
            from_url.trim().to_string(),
            to_url.trim().to_string(),
            wc_path.to_string(),
        ];
        let (stdout, stderr) = self
            .runner
            .run_text(args, auth, Some(wc_path), None, true)
            .await?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub async fn merge(
        &self,
        options: &MergeOptions,
        task_id: Option<String>,
    ) -> Result<MergeResult, SvnError> {
        let args = build_merge_args(options)?;
        let command = SvnRunner::redact_args(&args);
        let wc_path = options.wc_path.as_str();

        // These two codes mean the working copy was changed but conflicts remain: E155015 when
        // svn stopped before later ranges, E155027 when `--accept` cannot settle a tree conflict.
        let out = self
            .runner
            .run_streaming_tolerating(
                args,
                options.auth.as_ref(),
                Some(wc_path),
                task_id,
                &["E155015", "E155027"],
            )
            .await?;

        let stdout = String::from_utf8_lossy(&out.stdout).to_string();
        let changes = parse_merge_output(&stdout, wc_path);
        let failed = out.exit_code != Some(0);

        // `--accept` may have settled conflicts that the notifications still list as "C".
        let conflicts: Vec<String> = if options.dry_run {
            changes
                .iter()
                .filter(|c| c.action == "conflicted")
                .map(|c| c.path.clone())
                .collect()
        } else {
            self.status(wc_path, false, false, false, None)
                .await?
                .into_iter()
                .filter(is_conflicted)
                .map(|e| e.rel_path)
                .collect()
        };

        if failed && changes.is_empty() {
            return Err(SvnError::classify_stderr(out.exit_code, &out.stderr, command));
        }

        Ok(MergeResult {
            interrupted: failed && out.stderr.contains("E155015"),
            stdout,
            stderr: out.stderr,
            changes,
            conflicts,
        })
    }

    /// Collects what a user should know before merging into `wc_path`.
    pub async fn merge_preflight(
        &self,
        wc_path: &str,
        auth: Option<&AuthOptions>,
    ) -> Result<MergePreflight, SvnError> {
        let status_args = vec![
            "status".to_string(),
            "--xml".to_string(),
            "-v".to_string(),
            "-q".to_string(),
            escape_local_path(wc_path),
        ];
        let info = self.info(wc_path, None, auth).await?;
        let (xml, _) = self
            .runner
            .run_text(status_args, auth, None, None, false)
            .await?;
        let entries = parse_status_xml_with_root(&xml, Path::new(wc_path))?;

        let mut min_revision = i64::MAX;
        let mut max_revision = 0;
        let mut modified_count = 0;
        let mut conflicted_count = 0;
        for e in &entries {
            if is_conflicted(e) {
                conflicted_count += 1;
            } else if matches!(
                e.item_status.as_str(),
                "modified" | "added" | "deleted" | "replaced" | "missing"
            ) || e.props_status == "modified"
            {
                modified_count += 1;
            }
            if let Some(rev) = e.revision.filter(|r| *r >= 0) {
                if !matches!(e.item_status.as_str(), "added" | "external") && !e.copied {
                    min_revision = min_revision.min(rev);
                    max_revision = max_revision.max(rev);
                }
            }
        }
        if min_revision == i64::MAX {
            min_revision = info.revision;
            max_revision = info.revision;
        }

        let remote = self.info(&with_peg(&info.url), Some("HEAD"), auth).await?;
        Ok(MergePreflight {
            wc_url: info.url,
            min_revision,
            max_revision,
            mixed_revisions: min_revision != max_revision,
            behind_head: remote.last_changed_rev > min_revision,
            modified_count,
            conflicted_count,
        })
    }

    /// Lists which revisions of `source_url` are already merged into `wc_path` and which are not,
    /// taking uncommitted merges in the working copy into account.
    pub async fn mergeinfo(
        &self,
        source_url: &str,
        wc_path: &str,
        auth: Option<&AuthOptions>,
    ) -> Result<MergeInfoResult, SvnError> {
        let query = |which: &str| {
            let args = vec![
                "mergeinfo".to_string(),
                "--show-revs".to_string(),
                which.to_string(),
                with_peg(source_url),
                escape_local_path(wc_path),
            ];
            async move { self.runner.run_text(args, auth, None, None, false).await }
        };
        let (eligible, merged) = tokio::try_join!(query("eligible"), query("merged"))?;
        Ok(MergeInfoResult {
            eligible: parse_mergeinfo_revs(&eligible.0),
            merged: parse_mergeinfo_revs(&merged.0),
        })
    }

    /// Paths that `cleanup` would delete.
    pub async fn cleanup_preview(
        &self,
        wc_path: &str,
        unversioned: bool,
        ignored: bool,
    ) -> Result<Vec<String>, SvnError> {
        let mut args = ["status", "--xml", "--no-ignore"].map(String::from).to_vec();
        args.push(escape_local_path(wc_path));
        let (xml, _) = self.runner.run_text(args, None, None, None, false).await?;
        let doomed = |e: &StatusEntry| match e.item_status.as_str() {
            "unversioned" => unversioned,
            "ignored" => ignored,
            _ => false,
        };
        let entries = parse_status_xml(&xml, Path::new(wc_path))?;
        Ok(entries.into_iter().filter(doomed).map(|e| e.rel_path).collect())
    }

    pub async fn cleanup(&self, options: &CleanupOptions) -> Result<CommandOutputResult, SvnError> {
        let mut args = vec!["cleanup".to_string()];
        if options.remove_unversioned {
            args.push("--remove-unversioned".to_string());
        }
        if options.remove_ignored {
            args.push("--remove-ignored".to_string());
        }
        if options.vacuum_pristines {
            args.push("--vacuum-pristines".to_string());
        }
        if options.include_externals {
            args.push("--include-externals".to_string());
        }
        args.push(escape_local_path(&options.wc_path));

        let (stdout, stderr) = self
            .runner
            .run_text(args, None, Some(&options.wc_path), None, true)
            .await?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    fn is_format32_target_version(cv: Option<&str>) -> bool {
        let Some(raw) = cv.map(str::trim).filter(|s| !s.is_empty()) else {
            return false;
        };
        let mut parts = raw.split('.');
        let major: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
        let minor: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
        (major, minor) >= (1, 15)
    }

    pub(crate) fn help_output_supports_upgrade_store_pristine(help_stdout: &str) -> bool {
        help_stdout.contains("--store-pristine")
    }

    async fn probe_upgrade_supports_store_pristine(&self) -> bool {
        let args = vec!["help".to_string(), "upgrade".to_string()];
        match self.runner.run_text(args, None, None, None, false).await {
            Ok((stdout, _)) => Self::help_output_supports_upgrade_store_pristine(&stdout),
            Err(_) => false,
        }
    }

    async fn measure_pristine_bytes_for_roots(wc_roots: Vec<PathBuf>) -> u64 {
        tokio::task::spawn_blocking(move || {
            let mut total: u64 = 0;
            for root in wc_roots {
                let pristine_dir = root.join(".svn").join("pristine");
                if !pristine_dir.exists() {
                    continue;
                }
                for entry in WalkDir::new(&pristine_dir)
                    .follow_links(false)
                    .into_iter()
                    .flatten()
                {
                    if entry.file_type().is_file() {
                        total += entry.metadata().map(|m| m.len()).unwrap_or(0);
                    }
                }
            }
            total
        })
        .await
        .unwrap_or(0)
    }

    async fn discover_roots_async(wc_root: &str) -> Vec<PathBuf> {
        let root_path = PathBuf::from(wc_root);
        tokio::task::spawn_blocking(move || discover_wc_roots(&root_path))
            .await
            .unwrap_or_else(|_| vec![PathBuf::from(wc_root)])
    }

    async fn inspect_all_roots(roots: Vec<PathBuf>) -> (bool, u64, u64) {
        tokio::task::spawn_blocking(move || {
            let mut all_f32_no_pristine = !roots.is_empty();
            let mut total_dehydrated: u64 = 0;
            let mut total_hydrated: u64 = 0;
            for root in roots {
                match inspect_wc_db(&root) {
                    Ok(summary) => {
                        if summary.wc_format < 32 || summary.store_pristine != Some(false) {
                            all_f32_no_pristine = false;
                        }
                        total_dehydrated += summary.dehydrated_count;
                        total_hydrated += summary.hydrated_count;
                    }
                    Err(_) => {
                        all_f32_no_pristine = false;
                    }
                }
            }
            (all_f32_no_pristine, total_dehydrated, total_hydrated)
        })
        .await
        .unwrap_or((false, 0, 0))
    }

    /// Upgrade a working copy to the requested compatible format, and when upgrading to 1.15
    /// with `enable_no_pristine = true`, switch the working copy (and all nested directory
    /// `svn:externals`) to Subversion 1.15 Pristines on Demand (`store-pristine=no`):
    ///
    /// - **Path 1 (`one-command`)**: Probes `svn help upgrade` for `--store-pristine`. If the
    ///   active SVN client accepts `--store-pristine=no` on `svn upgrade` (e.g. custom builds),
    ///   runs `svn upgrade --compatible-version=1.15 --store-pristine=no <wc_root>`.
    /// - **Path 2 (`manual`, Apache Subversion 1.15 community client)**:
    ///   1. Runs `svn upgrade --compatible-version=1.15 <wc_root>` (upgrades main WC & externals).
    ///   2. Updates `SETTINGS.store_pristine = 0` in every `.svn/wc.db` (main WC + directory
    ///      externals) using actual `WCROOT.id` values, without manually modifying
    ///      `PRISTINE.hydrated` or deleting `.svn/pristine`.
    ///   3. Runs `svn update <wc_root>` so Subversion 1.15 itself dehydrates unmodified pristine
    ///      files across the main WC and all externals.
    ///
    /// When `enable_no_pristine == false` (e.g. targeting `1.8` / `1.14`), only runs plain
    /// `svn upgrade [--compatible-version=<cv>] <wc_root>` without touching `store-pristine`.
    pub async fn upgrade(
        &self,
        wc_path: &str,
        compatible_version: Option<&str>,
        enable_no_pristine: bool,
        auth: Option<&AuthOptions>,
        task_id: Option<String>,
    ) -> Result<UpgradeResult, SvnError> {
        let trimmed_cv = compatible_version.map(str::trim).filter(|s| !s.is_empty());

        let effective_cv: Option<String> = if enable_no_pristine {
            if let Some(cv) = trimmed_cv {
                if !Self::is_format32_target_version(Some(cv)) {
                    return Err(SvnError::CommandFailed {
                        code: None,
                        stderr: format!(
                            "Pristines on Demand (--store-pristine=no) requires Format 32 (SVN 1.15+), which is incompatible with --compatible-version={}.",
                            cv
                        ),
                        command: "svn upgrade".to_string(),
                    });
                }
            }
            if !self.version_info.supports_1_15 || !self.version_info.supports_compatible_version {
                return Err(SvnError::CommandFailed {
                    code: None,
                    stderr: format!(
                        "Current SVN client ({}) does not support Format 32 / Pristines on Demand. Please switch to Subversion 1.15 or newer.",
                        self.version_info.version
                    ),
                    command: "svn upgrade".to_string(),
                });
            }
            Some(trimmed_cv.unwrap_or("1.15").to_string())
        } else {
            if Self::is_format32_target_version(trimmed_cv)
                && (!self.version_info.supports_1_15 || !self.version_info.supports_compatible_version)
            {
                return Err(SvnError::CommandFailed {
                    code: None,
                    stderr: format!(
                        "Current SVN client ({}) does not support Format 32 (--compatible-version=1.15). Please switch to Subversion 1.15 or newer.",
                        self.version_info.version
                    ),
                    command: "svn upgrade".to_string(),
                });
            }
            trimmed_cv.map(ToString::to_string)
        };

        let activity_tid = task_id
            .clone()
            .unwrap_or_else(|| format!("upgrade-{}", uuid::Uuid::new_v4()));

        // Probe pre-upgrade state. Pre-1.7 working copies return WorkingCopyTooOld here,
        // so fall back to `wc_path` until `svn upgrade` migrates metadata.
        let pre_info = self.info(wc_path, None, None).await.ok();
        let mut wc_root = pre_info
            .as_ref()
            .map(|i| i.wc_root.clone())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| wc_path.to_string());
        let pre_format = pre_info.as_ref().and_then(|i| i.wc_format);
        let pre_store_pristine = pre_info.as_ref().and_then(|i| i.store_pristine);

        let initial_roots = Self::discover_roots_async(&wc_root).await;
        let pristine_bytes_before =
            Self::measure_pristine_bytes_for_roots(initial_roots.clone()).await;

        let mut all_stdout = Vec::<String>::new();
        let mut all_stderr = Vec::<String>::new();
        let mut upgraded_format = false;
        let mut enabled_no_pristine = false;
        let mut updated_wc_count: usize = 0;
        let mut externals_updated_count: usize = 0;

        // Format-only upgrade path (e.g. 1.8 / 1.14 or user opted out of No Pristine).
        if !enable_no_pristine {
            let mut args = vec!["upgrade".to_string()];
            if self.version_info.supports_compatible_version {
                if let Some(cv) = effective_cv.as_deref() {
                    args.push(format!("--compatible-version={}", cv));
                }
            }
            args.push(escape_local_path(&wc_root));

            let (stdout, stderr) = self
                .runner
                .run_text(args, None, Some(&wc_root), task_id.clone(), true)
                .await?;
            if !stdout.trim().is_empty() {
                all_stdout.push(stdout.trim().to_string());
            }
            if !stderr.trim().is_empty() {
                all_stderr.push(stderr.trim().to_string());
            }

            let final_info = self.info(&wc_root, None, None).await.ok();
            if let Some(ref fi) = final_info {
                if !fi.wc_root.is_empty() {
                    wc_root = fi.wc_root.clone();
                }
                if let Some(ff) = fi.wc_format {
                    upgraded_format = pre_format.map(|pf| ff > pf).unwrap_or(true);
                }
            }
            let final_roots = Self::discover_roots_async(&wc_root).await;
            let pristine_bytes_after =
                Self::measure_pristine_bytes_for_roots(final_roots.clone()).await;
            let (_, dehydrated_count, retained_hydrated_count) =
                Self::inspect_all_roots(final_roots).await;

            let base = Self::to_output_result(all_stdout.join("\n"), all_stderr.join("\n"));
            return Ok(UpgradeResult {
                stdout: base.stdout,
                stderr: base.stderr,
                lines: base.lines,
                upgrade_path: "format-only".to_string(),
                wc_format: final_info.as_ref().and_then(|i| i.wc_format),
                store_pristine: final_info.as_ref().and_then(|i| i.store_pristine),
                upgraded_format,
                enabled_no_pristine: false,
                updated_wc_count: 0,
                externals_updated_count: 0,
                pristine_bytes_before,
                pristine_bytes_after,
                freed_bytes: pristine_bytes_before.saturating_sub(pristine_bytes_after),
                dehydrated_count,
                retained_hydrated_count,
            });
        }

        // Check whether main WC and all discovered externals are ALREADY Format 32 + store-pristine=no.
        let (all_already_ready, init_dehydrated, init_hydrated) =
            Self::inspect_all_roots(initial_roots.clone()).await;
        if pre_format.unwrap_or(0) >= 32
            && pre_store_pristine == Some(false)
            && all_already_ready
        {
            let msg = format!(
                "Working copy '{}' (and all externals) is already at Format {} with Pristines on Demand (store-pristine=no).",
                wc_root,
                pre_format.unwrap_or(32)
            );
            self.runner
                .log_activity_line(&activity_tid, "svn upgrade", &msg);
            return Ok(UpgradeResult {
                stdout: msg.clone(),
                stderr: String::new(),
                lines: vec![msg],
                upgrade_path: "noop".to_string(),
                wc_format: pre_format,
                store_pristine: pre_store_pristine,
                upgraded_format: false,
                enabled_no_pristine: false,
                updated_wc_count: 0,
                externals_updated_count: 0,
                pristine_bytes_before,
                pristine_bytes_after: pristine_bytes_before,
                freed_bytes: 0,
                dehydrated_count: init_dehydrated,
                retained_hydrated_count: init_hydrated,
            });
        }

        let target_cv = effective_cv.as_deref().unwrap_or("1.15");
        let mut used_one_command = false;

        // Path 1: Probe whether this `svn` binary supports `svn upgrade --store-pristine=no`.
        if self.probe_upgrade_supports_store_pristine().await {
            self.runner.log_activity_line(
                &activity_tid,
                "svn upgrade",
                format!(
                    "Detected --store-pristine support on `svn upgrade`; running one-command upgrade (--compatible-version={} --store-pristine=no)...",
                    target_cv
                ),
            );
            let one_cmd_args = vec![
                "upgrade".to_string(),
                format!("--compatible-version={}", target_cv),
                "--store-pristine=no".to_string(),
                escape_local_path(&wc_root),
            ];
            match self
                .runner
                .run_text(one_cmd_args, auth, Some(&wc_root), task_id.clone(), true)
                .await
            {
                Ok((stdout, stderr)) => {
                    if !stdout.trim().is_empty() {
                        all_stdout.push(stdout.trim().to_string());
                    }
                    if !stderr.trim().is_empty() {
                        all_stderr.push(stderr.trim().to_string());
                    }
                    if let Ok(post_info) = self.info(&wc_root, None, None).await {
                        if !post_info.wc_root.is_empty() {
                            wc_root = post_info.wc_root.clone();
                        }
                        if let Some(pf) = post_info.wc_format {
                            upgraded_format = pre_format.map(|f| pf > f).unwrap_or(true);
                        }
                        let roots_after = Self::discover_roots_async(&wc_root).await;
                        let (all_ready, _, _) =
                            Self::inspect_all_roots(roots_after.clone()).await;
                        if post_info.wc_format.unwrap_or(0) >= 32
                            && post_info.store_pristine == Some(false)
                            && all_ready
                        {
                            used_one_command = true;
                            enabled_no_pristine = true;
                            updated_wc_count = roots_after.len();
                            externals_updated_count = roots_after.len().saturating_sub(1);
                        } else {
                            self.runner.log_activity_line(
                                &activity_tid,
                                "svn upgrade",
                                "One-command upgrade left main WC or externals on store-pristine=yes; continuing with manual wc.db + svn update path...",
                            );
                        }
                    }
                }
                Err(SvnError::CommandFailed { ref stderr, .. })
                    if stderr.to_lowercase().contains("store-pristine")
                        || stderr.to_lowercase().contains("doesn't accept option")
                        || stderr.to_lowercase().contains("invalid option") =>
                {
                    self.runner.log_activity_line(
                        &activity_tid,
                        "svn upgrade",
                        "Client rejected --store-pristine on `svn upgrade`; falling back to manual upgrade path (upgrade -> wc.db -> svn update)...",
                    );
                }
                Err(err) => return Err(err),
            }
        }

        // Path 2 (Manual path for Apache Subversion 1.15 community client):
        // 1. `svn upgrade --compatible-version=1.15 <wc_root>` (upgrades main WC + externals)
        // 2. Update `SETTINGS.store_pristine = 0` in every `.svn/wc.db` (main WC + externals)
        //    using actual WCROOT ids (never hardcoding wc_id = 1, never modifying PRISTINE.hydrated
        //    or manually deleting `.svn/pristine`).
        // 3. `svn update <wc_root>` so Subversion 1.15 dehydrates unmodified pristines cleanly.
        if !used_one_command {
            self.runner.log_activity_line(
                &activity_tid,
                "svn upgrade",
                format!(
                    "Step 1/3: Running `svn upgrade --compatible-version={}` on working copy (and externals)...",
                    target_cv
                ),
            );
            let upgrade_args = vec![
                "upgrade".to_string(),
                format!("--compatible-version={}", target_cv),
                escape_local_path(&wc_root),
            ];
            let (up_out, up_err) = self
                .runner
                .run_text(upgrade_args, None, Some(&wc_root), task_id.clone(), true)
                .await?;
            if !up_out.trim().is_empty() {
                all_stdout.push(up_out.trim().to_string());
            }
            if !up_err.trim().is_empty() {
                all_stderr.push(up_err.trim().to_string());
            }

            let mid_info = self.info(&wc_root, None, None).await?;
            if !mid_info.wc_root.is_empty() {
                wc_root = mid_info.wc_root.clone();
            }
            let mid_fmt = mid_info.wc_format.unwrap_or(0);
            if mid_fmt < 32 {
                return Err(SvnError::CommandFailed {
                    code: None,
                    stderr: format!(
                        "Working copy '{}' remained at Format {} after svn upgrade; Format 32 is required for Pristines on Demand.",
                        wc_root, mid_fmt
                    ),
                    command: "svn upgrade".to_string(),
                });
            }
            if pre_format.map(|pf| mid_fmt > pf).unwrap_or(true) {
                upgraded_format = true;
            }

            // Discover main WC + every nested directory external under wc_root.
            let discovered_roots = Self::discover_roots_async(&wc_root).await;
            let main_root_path = PathBuf::from(&wc_root);

            self.runner.log_activity_line(
                &activity_tid,
                "svn upgrade",
                format!(
                    "Step 2/3: Updating SETTINGS.store_pristine = 0 in {} working copy database(s)...",
                    discovered_roots.len()
                ),
            );

            for root in &discovered_roots {
                let root_str = root.to_string_lossy().to_string();
                let is_external = root != &main_root_path;

                // Ensure nested directory externals are also upgraded to Format 32 before updating wc.db.
                let db_info = {
                    let p = root.clone();
                    tokio::task::spawn_blocking(move || inspect_wc_db(&p))
                        .await
                        .ok()
                        .and_then(Result::ok)
                };
                if db_info.as_ref().map(|s| s.wc_format < 32).unwrap_or(true) {
                    let ext_up_args = vec![
                        "upgrade".to_string(),
                        format!("--compatible-version={}", target_cv),
                        escape_local_path(&root_str),
                    ];
                    let (ext_out, ext_err) = self
                        .runner
                        .run_text(ext_up_args, None, Some(&root_str), task_id.clone(), true)
                        .await?;
                    if !ext_out.trim().is_empty() {
                        all_stdout.push(ext_out.trim().to_string());
                    }
                    if !ext_err.trim().is_empty() {
                        all_stderr.push(ext_err.trim().to_string());
                    }
                }

                let p = root.clone();
                let db_outcome = tokio::task::spawn_blocking(move || {
                    enable_no_pristine_in_wc_db(&p)
                })
                .await
                .map_err(|e| SvnError::Io {
                    message: format!("Failed to join wc.db task: {}", e),
                })??;

                if db_outcome.changed {
                    enabled_no_pristine = true;
                    updated_wc_count += 1;
                    if is_external {
                        externals_updated_count += 1;
                    }
                }
            }

            // Step 3/3: Run `svn update <wc_root>` (without --ignore-externals) so Subversion 1.15
            // itself dehydrates unmodified pristine files and sets PRISTINE.hydrated = 0 across
            // both the main WC and all directory externals.
            self.runner.log_activity_line(
                &activity_tid,
                "svn upgrade",
                "Step 3/3: Running `svn update` to clean unmodified pristine caches (including externals)...",
            );
            let update_args = vec!["update".to_string(), escape_local_path(&wc_root)];
            let (upd_out, upd_err) = self
                .runner
                .run_text(update_args, auth, Some(&wc_root), task_id.clone(), true)
                .await?;
            if !upd_out.trim().is_empty() {
                all_stdout.push(upd_out.trim().to_string());
            }
            if !upd_err.trim().is_empty() {
                all_stderr.push(upd_err.trim().to_string());
            }
        }

        let final_info = self.info(&wc_root, None, None).await?;
        let final_format = final_info.wc_format;
        let final_store_pristine = final_info.store_pristine;

        if final_format.unwrap_or(0) < 32 || final_store_pristine != Some(false) {
            return Err(SvnError::CommandFailed {
                code: None,
                stderr: format!(
                    "Upgrade finished, but svn info reports format={:?}, store_pristine={:?} for '{}'.",
                    final_format, final_store_pristine, wc_root
                ),
                command: "svn upgrade".to_string(),
            });
        }

        let final_roots = Self::discover_roots_async(&wc_root).await;
        let pristine_bytes_after =
            Self::measure_pristine_bytes_for_roots(final_roots.clone()).await;
        let freed_bytes = pristine_bytes_before.saturating_sub(pristine_bytes_after);
        let (_, dehydrated_count, retained_hydrated_count) =
            Self::inspect_all_roots(final_roots).await;

        let upgrade_path = if used_one_command {
            "one-command".to_string()
        } else {
            "manual".to_string()
        };

        self.runner.log_activity_line(
            &activity_tid,
            "svn upgrade",
            format!(
                "Completed ({} path): Format {}, store-pristine=no, updated {} wc.db ({} external(s)), dehydrated {} pristine(s) ({} retained), reclaimed {} bytes.",
                upgrade_path,
                final_format.unwrap_or(32),
                updated_wc_count,
                externals_updated_count,
                dehydrated_count,
                retained_hydrated_count,
                freed_bytes
            ),
        );

        let base = Self::to_output_result(all_stdout.join("\n"), all_stderr.join("\n"));

        Ok(UpgradeResult {
            stdout: base.stdout,
            stderr: base.stderr,
            lines: base.lines,
            upgrade_path,
            wc_format: final_format,
            store_pristine: final_store_pristine,
            upgraded_format,
            enabled_no_pristine,
            updated_wc_count,
            externals_updated_count,
            pristine_bytes_before,
            pristine_bytes_after,
            freed_bytes,
            dehydrated_count,
            retained_hydrated_count,
        })
    }

    pub async fn export(
        &self,
        src: &str,
        dst: &str,
        revision: Option<&str>,
        force: bool,
        auth: Option<&AuthOptions>,
        task_id: Option<String>,
    ) -> Result<CommandOutputResult, SvnError> {
        let mut args = vec!["export".to_string()];
        if force {
            args.push("--force".to_string());
        }
        if let Some(r) = revision {
            let rt = r.trim();
            if !rt.is_empty() && !rt.eq_ignore_ascii_case("HEAD") {
                args.push("-r".to_string());
                args.push(rt.to_string());
            }
        }
        args.push(svn_target(src.trim()));
        args.push(escape_local_path(dst.trim()));

        let (stdout, stderr) = self.runner.run_text(args, auth, None, task_id, true).await?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub async fn raw_diff_text(
        &self,
        wc_path: &str,
        paths: &[String],
        auth: Option<&AuthOptions>,
    ) -> Result<String, SvnError> {
        let (has_root, rest) = split_root(paths);
        let mut text = String::new();
        if paths.is_empty() || !rest.is_empty() {
            let mut args = vec!["diff".to_string()];
            if rest.is_empty() {
                args.push(".".to_string());
            }
            args.extend(rest);
            text = self
                .runner
                .run_text(args, auth, Some(wc_path), None, false)
                .await?
                .0;
        }
        if has_root {
            let args = ["diff", "--depth", "empty", "."].map(String::from).to_vec();
            text += &self
                .runner
                .run_text(args, auth, Some(wc_path), None, false)
                .await?
                .0;
        }
        Ok(text)
    }

    pub async fn create_patch(
        &self,
        wc_path: &str,
        paths: &[String],
        output_file: &str,
        auth: Option<&AuthOptions>,
    ) -> Result<CommandOutputResult, SvnError> {
        let patch = self.raw_diff_text(wc_path, paths, auth).await?;
        std::fs::write(output_file, &patch)?;
        let (adds, dels) = count_diff_stats(&patch);
        Ok(Self::to_output_result(
            format!("Saved patch to {} (+{} / -{})", output_file, adds, dels),
            String::new(),
        ))
    }

    pub async fn apply_patch(
        &self,
        wc_path: &str,
        patch_file: &str,
        dry_run: bool,
    ) -> Result<CommandOutputResult, SvnError> {
        let mut args = vec!["patch".to_string()];
        if dry_run {
            args.push("--dry-run".to_string());
        }
        args.push(escape_local_path(patch_file));
        args.push(escape_local_path(wc_path));

        let (stdout, stderr) = self
            .runner
            .run_text(args, None, Some(wc_path), None, true)
            .await?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub async fn remote_mkdir(
        &self,
        url: &str,
        message: &str,
        parents: bool,
        auth: Option<&AuthOptions>,
    ) -> Result<CommandOutputResult, SvnError> {
        let mf = self.write_temp_message(message)?;
        let mut args = vec!["mkdir".to_string()];
        if parents {
            args.push("--parents".to_string());
        }
        args.push("-F".to_string());
        args.push(mf.to_string_lossy().to_string());
        args.push("--encoding".to_string());
        args.push("UTF-8".to_string());
        args.push(new_url(url));

        let res = self.runner.run_text(args, auth, None, None, true).await;
        let _ = std::fs::remove_file(&mf);
        let (stdout, stderr) = res?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub async fn remote_delete(
        &self,
        url: &str,
        message: &str,
        auth: Option<&AuthOptions>,
    ) -> Result<CommandOutputResult, SvnError> {
        let mf = self.write_temp_message(message)?;
        let args = vec![
            "delete".to_string(),
            "-F".to_string(),
            mf.to_string_lossy().to_string(),
            "--encoding".to_string(),
            "UTF-8".to_string(),
            new_url(url),
        ];
        let res = self.runner.run_text(args, auth, None, None, true).await;
        let _ = std::fs::remove_file(&mf);
        let (stdout, stderr) = res?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    /// Imports the contents of a local folder into a new repository folder.
    pub async fn import(
        &self,
        source: &str,
        url: &str,
        message: &str,
        auth: Option<&AuthOptions>,
    ) -> Result<CommandOutputResult, SvnError> {
        // svn would mix the files into an existing folder.
        if self.url_exists(url, auth).await {
            return Err(SvnError::AlreadyExists { path: url.to_string() });
        }
        let mf = self.write_temp_message(message)?;
        let mut args = vec!["import".to_string(), "-F".to_string()];
        args.push(mf.to_string_lossy().to_string());
        // Unlike other commands, import takes both paths literally, `@` included.
        args.extend(["--encoding", "UTF-8", source, url.trim()].map(String::from));
        let res = self.runner.run_text(args, auth, None, None, true).await;
        let _ = std::fs::remove_file(&mf);
        let (stdout, stderr) = res?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub async fn remote_move(
        &self,
        src_url: &str,
        dst_url: &str,
        message: &str,
        auth: Option<&AuthOptions>,
    ) -> Result<CommandOutputResult, SvnError> {
        // svn would move the item inside the existing folder.
        if self.url_exists(dst_url, auth).await {
            return Err(SvnError::AlreadyExists { path: dst_url.to_string() });
        }
        let mf = self.write_temp_message(message)?;
        let args = vec![
            "move".to_string(),
            "--parents".to_string(),
            "-F".to_string(),
            mf.to_string_lossy().to_string(),
            "--encoding".to_string(),
            "UTF-8".to_string(),
            new_url(src_url),
            dst_url.trim().to_string(),
        ];
        let res = self.runner.run_text(args, auth, None, None, true).await;
        let _ = std::fs::remove_file(&mf);
        let (stdout, stderr) = res?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub fn create_local_repo(&self, path: &str) -> Result<String, SvnError> {
        let svnadmin = discover_svnadmin_sibling(self.binary_path()).ok_or_else(|| {
            SvnError::BinaryNotFound {
                searched: vec!["svnadmin (sibling of svn)".to_string()],
            }
        })?;

        let target = PathBuf::from(path);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let mut cmd = Command::new(&svnadmin);
        cmd.args(["create", path]);
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }

        let output = cmd.output()?;
        if !output.status.success() {
            return Err(SvnError::CommandFailed {
                code: output.status.code(),
                stderr: String::from_utf8_lossy(&output.stderr).to_string(),
                command: format!("svnadmin create {}", path),
            });
        }

        let canon = target.canonicalize().unwrap_or(target);
        let url_path = canon.to_string_lossy().replace('\\', "/");
        let file_url = if url_path.starts_with('/') {
            format!("file://{}", url_path)
        } else {
            format!("file:///{}", url_path)
        };
        Ok(file_url)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_valid_svn_revisions() {
        assert_eq!(SvnClient::normalize_revision_arg("12345").unwrap(), "12345");
        assert_eq!(SvnClient::normalize_revision_arg("r12345").unwrap(), "12345");
        assert_eq!(SvnClient::normalize_revision_arg(" R42 ").unwrap(), "42");
        assert_eq!(SvnClient::normalize_revision_arg("base").unwrap(), "BASE");
        assert_eq!(SvnClient::normalize_revision_arg("Prev").unwrap(), "PREV");
        assert_eq!(SvnClient::normalize_revision_arg("HEAD").unwrap(), "HEAD");
        assert_eq!(
            SvnClient::normalize_revision_arg("{2026-01-15}").unwrap(),
            "{2026-01-15}"
        );
    }

    #[test]
    fn rejects_invalid_svn_revisions() {
        assert!(SvnClient::normalize_revision_arg("").is_err());
        assert!(SvnClient::normalize_revision_arg("-r 1").is_err());
        assert!(SvnClient::normalize_revision_arg("rabc").is_err());
        assert!(SvnClient::normalize_revision_arg("12; rm -rf /").is_err());
    }

    #[test]
    fn builds_diff_extensions_for_whitespace_and_full_context() {
        assert_eq!(SvnClient::build_diff_extensions(false, false), None);
        assert_eq!(
            SvnClient::build_diff_extensions(true, false).as_deref(),
            Some("-w")
        );
        assert_eq!(
            SvnClient::build_diff_extensions(false, true).as_deref(),
            Some("-U 999999")
        );
        assert_eq!(
            SvnClient::build_diff_extensions(true, true).as_deref(),
            Some("-w -U 999999")
        );
    }

    #[test]
    fn builds_extension_preserving_snapshot_filenames() {
        assert_eq!(
            SvnClient::build_snapshot_filename("src/components/DiffViewer.tsx", "BASE"),
            "DiffViewer.BASE.tsx"
        );
        assert_eq!(
            SvnClient::build_snapshot_filename("assets/logo.png", "1234"),
            "logo.r1234.png"
        );
        assert_eq!(
            SvnClient::build_snapshot_filename("Makefile", "42"),
            "Makefile.r42"
        );
        assert_eq!(
            SvnClient::build_snapshot_filename(".gitignore", "PREV"),
            ".gitignore.PREV"
        );
    }

    #[test]
    fn normalizes_summary_entry_paths_for_urls_and_local_paths() {
        let (rel1, full1) = SvnClient::normalize_summary_entry_path(
            "https://svn.example.com/repo/trunk/src/App.tsx",
            "/Users/dev/project",
            Some("https://svn.example.com/repo/trunk"),
        );
        assert_eq!(rel1, "src/App.tsx");
        assert_eq!(full1, "https://svn.example.com/repo/trunk/src/App.tsx");

        let (rel2, full2) = SvnClient::normalize_summary_entry_path(
            "/Users/dev/project/src/utils.rs",
            "/Users/dev/project",
            Some("https://svn.example.com/repo/trunk"),
        );
        assert_eq!(rel2, "src/utils.rs");
        assert_eq!(full2, "https://svn.example.com/repo/trunk/src/utils.rs");

        let (rel3, full3) = SvnClient::normalize_summary_entry_path(
            "docs/README.md",
            "/Users/dev/project",
            Some("https://svn.example.com/repo/trunk"),
        );
        assert_eq!(rel3, "docs/README.md");
        assert_eq!(full3, "https://svn.example.com/repo/trunk/docs/README.md");
    }

    #[test]
    fn builds_log_args_with_head_range_for_local_wc_paths() {
        let (local_args, used_default) = SvnClient::build_log_args(
            "/Users/dev/project",
            100,
            None,
            None,
            false,
            false,
            None,
            true,
        );
        assert!(used_default);
        assert!(local_args.windows(2).any(|w| w == ["-r", "HEAD:1"]));

        // Remote URLs already default to HEAD:1 in SVN without forcing -r
        let (url_args, used_url_default) = SvnClient::build_log_args(
            "https://svn.example.com/repo/trunk",
            100,
            None,
            None,
            false,
            false,
            None,
            true,
        );
        assert!(!used_url_default);
        assert!(!url_args.iter().any(|a| a == "-r"));

        // Explicit revision ranges are preserved verbatim
        let (explicit_args, used_explicit) = SvnClient::build_log_args(
            "/Users/dev/project",
            30,
            Some("99"),
            Some("1"),
            false,
            false,
            None,
            true,
        );
        assert!(!used_explicit);
        assert!(explicit_args.windows(2).any(|w| w == ["-r", "99:1"]));
    }

    #[test]
    fn detects_upgrade_store_pristine_support_from_help_output() {
        let official_help = r#"upgrade: Upgrade the metadata storage format for a working copy.
usage: upgrade [WCPATH[@]...]

Valid options:
  -q [--quiet]             : print nothing, or only summary information
  --compatible-version ARG : use working copy format compatible with version ARG
"#;
        assert!(!SvnClient::help_output_supports_upgrade_store_pristine(
            official_help
        ));

        let custom_help = r#"upgrade: Upgrade the metadata storage format for a working copy.
usage: upgrade [WCPATH[@]...]

Valid options:
  -q [--quiet]             : print nothing, or only summary information
  --compatible-version ARG : use working copy format compatible with version ARG
  --store-pristine ARG     : configure pristine storage (yes or no)
"#;
        assert!(SvnClient::help_output_supports_upgrade_store_pristine(
            custom_help
        ));
    }

    #[test]
    fn recognizes_format_32_target_versions() {
        assert!(SvnClient::is_format32_target_version(Some("1.15")));
        assert!(SvnClient::is_format32_target_version(Some("1.15.0")));
        assert!(SvnClient::is_format32_target_version(Some("1.16")));
        assert!(!SvnClient::is_format32_target_version(Some("1.14")));
        assert!(!SvnClient::is_format32_target_version(Some("1.8")));
        assert!(!SvnClient::is_format32_target_version(None));
    }
}
