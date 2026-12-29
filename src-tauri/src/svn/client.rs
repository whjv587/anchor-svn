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
use crate::svn::merge::{
    build_merge_args, parse_merge_output, parse_mergeinfo_revs, with_peg,
};
use crate::svn::models::{
    AuthOptions, BlameLine, CheckoutOptions, CleanupOptions, CommandOutputResult,
    CompareRevisionResult, ConflictFileInspection, DiffFile, DiffResult, DiffSummaryEntry,
    DiffSummaryResult, ImageDiffData, LogEntry, MergeInfoResult, MergeOptions, MergePreflight,
    MergeResult, PropertyItem, RepoEntry, StatusEntry, SvnVersionInfo, WcDiskStats, WcInfo,
};
use crate::svn::runner::SvnRunner;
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

    fn resolve_target_path(wc_path: &str, rel_or_abs: &str) -> String {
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
        args.push(target.to_string());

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
        args.push(wc_path.to_string());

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

        args.push(options.url.trim().to_string());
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
    ) -> Result<CommandOutputResult, SvnError> {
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
            args.push(wc_path.to_string());
        } else {
            for p in paths {
                args.push(Self::resolve_target_path(wc_path, p));
            }
        }

        let (stdout, stderr) = self
            .runner
            .run_text(args, auth, Some(wc_path), task_id, true)
            .await?;
        Ok(Self::to_output_result(stdout, stderr))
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
            .any(|p| Path::new(&Self::resolve_target_path(wc_path, p)).is_dir());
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
            args.push(wc_path.to_string());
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
                wc_path.to_string(),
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
        let paths = rest.as_slice();

        let mut args = vec!["revert".to_string()];
        if recursive {
            args.push("-R".to_string());
        }
        if paths.is_empty() {
            args.push(wc_path.to_string());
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
            Self::resolve_target_path(wc_path, dst),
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
        args.push(src.trim().to_string());
        args.push(dst.trim().to_string());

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
                args.push(Self::resolve_target_path(wc_path, p));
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
        args.push(target.to_string());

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
                    full_path.to_string_lossy().to_string(),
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
            target_for_cat.to_string()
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
                    target_trimmed.to_string(),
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
                target_trimmed.to_string(),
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
                trimmed_target.to_string()
            } else {
                rel_path.to_string()
            }
        } else if trimmed_target.contains("://") && is_numeric_rev {
            format!("{}@{}", trimmed_target, rev)
        } else if !trimmed_target.is_empty() {
            trimmed_target.to_string()
        } else if let Some(wc) = wc_path.filter(|w| !w.trim().is_empty()) {
            Self::resolve_target_path(wc, rel_path)
        } else {
            rel_path.to_string()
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
            "-l".to_string(),
            limit.to_string(),
        ];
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
        args.push(with_peg(target));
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

        parse_log_xml(&xml)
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
        args.push(target.to_string());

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
        blame_args.push(target.to_string());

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
        args.push(target.to_string());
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
            target.to_string(),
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
            target.to_string(),
        ];
        let (stdout, stderr) = self.runner.run_text(args, None, None, None, true).await?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub async fn add_to_ignore(
        &self,
        parent_dir: &str,
        pattern: &str,
    ) -> Result<CommandOutputResult, SvnError> {
        let existing = self
            .runner
            .run_text(
                vec![
                    "propget".to_string(),
                    "svn:ignore".to_string(),
                    parent_dir.to_string(),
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
        self.propset(parent_dir, "svn:ignore", &next_val).await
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
            args.push(wc_path.to_string());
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
        let abs_str = Self::resolve_target_path(wc_path, rel_path);
        let abs_path = PathBuf::from(&abs_str);
        // Query `svn info --xml <target>` silently for conflict metadata & sidecar paths
        let info_args = vec!["info".to_string(), "--xml".to_string(), abs_str.clone()];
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
        let abs_str = Self::resolve_target_path(wc_path, rel_path);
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
    ) -> Result<CommandOutputResult, SvnError> {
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
        args.push(url.trim().to_string());
        args.push(wc_path.to_string());

        let (stdout, stderr) = self
            .runner
            .run_text(args, auth, Some(wc_path), task_id, true)
            .await?;
        Ok(Self::to_output_result(stdout, stderr))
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
            wc_path.to_string(),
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
                wc_path.to_string(),
            ];
            async move { self.runner.run_text(args, auth, None, None, false).await }
        };
        let (eligible, merged) = tokio::try_join!(query("eligible"), query("merged"))?;
        Ok(MergeInfoResult {
            eligible: parse_mergeinfo_revs(&eligible.0),
            merged: parse_mergeinfo_revs(&merged.0),
        })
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
        args.push(options.wc_path.clone());

        let (stdout, stderr) = self
            .runner
            .run_text(args, None, Some(&options.wc_path), None, true)
            .await?;
        Ok(Self::to_output_result(stdout, stderr))
    }

    pub async fn upgrade(
        &self,
        wc_path: &str,
        compatible_version: Option<&str>,
    ) -> Result<CommandOutputResult, SvnError> {
        let mut args = vec!["upgrade".to_string()];
        if self.version_info.supports_compatible_version {
            if let Some(cv) = compatible_version {
                let c = cv.trim();
                if !c.is_empty() {
                    args.push(format!("--compatible-version={}", c));
                }
            }
        }
        args.push(wc_path.to_string());

        let (stdout, stderr) = self
            .runner
            .run_text(args, None, Some(wc_path), None, true)
            .await?;
        Ok(Self::to_output_result(stdout, stderr))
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
        args.push(src.trim().to_string());
        args.push(dst.trim().to_string());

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
        args.push(patch_file.to_string());
        args.push(wc_path.to_string());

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
        args.push(url.trim().to_string());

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
            url.trim().to_string(),
        ];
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
        let mf = self.write_temp_message(message)?;
        let args = vec![
            "move".to_string(),
            "--parents".to_string(),
            "-F".to_string(),
            mf.to_string_lossy().to_string(),
            "--encoding".to_string(),
            "UTF-8".to_string(),
            src_url.trim().to_string(),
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
}
