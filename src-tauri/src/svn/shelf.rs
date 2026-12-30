//! Shelves that keep full file contents, so binary files survive and nothing depends on whether
//! `svn patch` can place every hunk.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::diff_engine::is_likely_binary;
use crate::error::SvnError;
use crate::svn::client::SvnClient;
use crate::svn::merge::escape_local_path;
use crate::svn::models::{AuthOptions, ShelfApplyResult, ShelfConflict, StatusEntry};
use crate::svn::xml_parser::parse_proplist_xml;

const MANIFEST: &str = "manifest.json";
/// Keeps command lines below the Windows length limit.
const TARGETS_PER_CALL: usize = 60;

type Props = BTreeMap<String, String>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotEntry {
    path: String,
    /// "modified" | "added" | "deleted" | "replaced" | "normal" (properties only)
    status: String,
    is_dir: bool,
    symlink: bool,
    moved_from: Option<String>,
    /// `url@rev` for anything scheduled with history
    copied_from: Option<String>,
    /// Last committed revision of the original, to notice later changes to deleted items
    base_rev: Option<i64>,
    /// File names inside the snapshot folder
    content: Option<String>,
    base: Option<String>,
    /// `None` when properties were not touched
    props: Option<Props>,
    base_props: Props,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Snapshot {
    entries: Vec<SnapshotEntry>,
}

impl Snapshot {
    pub fn paths(&self) -> Vec<String> {
        self.entries.iter().map(|e| e.path.clone()).collect()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn load(dir: &Path) -> Result<Self, SvnError> {
        Ok(serde_json::from_str(&std::fs::read_to_string(dir.join(MANIFEST))?)?)
    }
}

fn is_below(path: &str, dir: &str) -> bool {
    path.strip_prefix(dir).is_some_and(|rest| rest.starts_with('/'))
}

/// Drops paths inside other listed folders. svn fails on a target that reverting its parent has
/// already removed.
pub(crate) fn outermost(paths: &[String]) -> Vec<String> {
    let set: HashSet<&str> = paths.iter().map(String::as_str).collect();
    let nested = |p: &str| p.match_indices('/').any(|(i, _)| set.contains(&p[..i]));
    paths.iter().filter(|p| !nested(p)).cloned().collect()
}

fn is_structural(status: &str) -> bool {
    matches!(status, "added" | "deleted" | "replaced")
}

/// A symlink is represented the way svn stores it: `link <target>`.
fn read_node(path: &Path) -> std::io::Result<Vec<u8>> {
    if path.symlink_metadata()?.is_symlink() {
        let target = std::fs::read_link(path)?;
        return Ok(format!("link {}", target.to_string_lossy()).into_bytes());
    }
    std::fs::read(path)
}

fn write_node(path: &Path, bytes: &[u8], symlink: bool) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    #[cfg(unix)]
    if symlink {
        let text = String::from_utf8_lossy(bytes);
        let _ = std::fs::remove_file(path);
        return std::os::unix::fs::symlink(text.strip_prefix("link ").unwrap_or(&text), path);
    }
    let _ = symlink;
    std::fs::write(path, bytes)
}

fn exists(path: &Path) -> bool {
    path.symlink_metadata().is_ok()
}

fn is_real_dir(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|m| m.is_dir())
}

/// Brings the change from `base` to `new` into `current`; `None` when they collide.
fn merge_content(base: &[u8], current: &[u8], new: &[u8]) -> Option<Vec<u8>> {
    if current == new || current == base {
        return Some(new.to_vec());
    }
    if base == new {
        return Some(current.to_vec());
    }
    if [base, current, new].iter().any(|b| is_likely_binary(b)) {
        return None;
    }
    diffy::merge_bytes(base, current, new).ok()
}

fn copy_source(info_xml: &str) -> Option<String> {
    let tag = |name: &str| {
        let rest = info_xml.split_once(&format!("<{name}>"))?.1;
        let text = rest.split_once("</")?.0;
        Some(quick_xml::escape::unescape(text).ok()?.into_owned())
    };
    Some(format!("{}@{}", tag("copy-from-url")?, tag("copy-from-rev")?))
}

#[derive(Debug, Clone, Copy, Default)]
pub struct SnapshotOptions {
    /// Selected folders stand for everything below them
    pub recursive: bool,
    /// Accept files with unresolved conflicts instead of failing
    pub keep_conflicted: bool,
}

/// Picks the entries to save: the selection, everything below a folder that was added, deleted
/// or replaced, and the other half of every move.
fn select_entries(
    status: &[StatusEntry],
    paths: &[String],
    options: SnapshotOptions,
) -> Result<Vec<StatusEntry>, SvnError> {
    let externals: Vec<&str> = status
        .iter()
        .filter(|e| e.item_status == "external")
        .map(|e| e.rel_path.as_str())
        .collect();
    let relevant: Vec<&StatusEntry> = status
        .iter()
        .filter(|e| {
            matches!(
                e.item_status.as_str(),
                "modified" | "added" | "deleted" | "replaced" | "normal" | "conflicted"
            ) && !externals.iter().any(|x| is_below(&e.rel_path, x))
        })
        .collect();

    let mut wanted: HashSet<&str> = if paths.is_empty() {
        relevant.iter().map(|e| e.rel_path.as_str()).collect()
    } else {
        paths.iter().map(String::as_str).collect()
    };
    if options.recursive {
        for e in &relevant {
            if paths.iter().any(|p| is_below(&e.rel_path, p)) {
                wanted.insert(&e.rel_path);
            }
        }
    }
    loop {
        let before = wanted.len();
        let folders: Vec<&str> = relevant
            .iter()
            .filter(|e| is_structural(&e.item_status) && wanted.contains(e.rel_path.as_str()))
            .map(|e| e.rel_path.as_str())
            .collect();
        for e in &relevant {
            if folders.iter().any(|d| is_below(&e.rel_path, d)) {
                wanted.insert(&e.rel_path);
            }
            // A file inside a new folder cannot be restored without that folder.
            if is_structural(&e.item_status) && wanted.iter().any(|w| is_below(w, &e.rel_path)) {
                wanted.insert(&e.rel_path);
            }
            if wanted.contains(e.rel_path.as_str()) {
                wanted.extend(e.moved_from.as_deref());
                wanted.extend(e.moved_to.as_deref());
            }
        }
        if wanted.len() == before {
            break;
        }
    }

    let mut picked: Vec<StatusEntry> = relevant
        .into_iter()
        .filter(|e| wanted.contains(e.rel_path.as_str()))
        .cloned()
        .collect();
    let conflicted = |e: &StatusEntry| {
        e.tree_conflicted || e.item_status == "conflicted" || e.props_status == "conflicted"
    };
    if !options.keep_conflicted {
        if let Some(e) = picked.iter().find(|e| conflicted(e)) {
            return Err(SvnError::Conflict {
                message: format!("Resolve the conflict in '{}' before shelving", e.rel_path),
            });
        }
    }
    picked.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(picked)
}

impl SvnClient {
    async fn node_props(
        &self,
        path: &str,
        base: bool,
        auth: Option<&AuthOptions>,
    ) -> Result<Props, SvnError> {
        let mut args = ["proplist", "-v", "--xml"].map(String::from).to_vec();
        if base {
            args.extend(["-r", "BASE"].map(String::from));
        }
        args.push(escape_local_path(path));
        let (xml, _) = self.runner.run_text(args, auth, None, None, false).await?;
        Ok(parse_proplist_xml(&xml)?.into_iter().map(|p| (p.name, p.value)).collect())
    }

    /// Saves the local changes of `paths` (all changes when empty) into `dir`. The working copy
    /// is not modified.
    pub async fn save_snapshot(
        &self,
        wc_path: &str,
        paths: &[String],
        dir: &Path,
        options: SnapshotOptions,
        auth: Option<&AuthOptions>,
    ) -> Result<Snapshot, SvnError> {
        let status = self.status(wc_path, false, false, false, None).await?;
        let picked = select_entries(&status, paths, options)?;
        std::fs::create_dir_all(dir)?;

        let mut entries = Vec::new();
        for (i, e) in picked.iter().enumerate() {
            let abs = Self::absolute_path(wc_path, &e.rel_path);
            let on_disk = Path::new(&abs);
            let status = if e.item_status == "conflicted" { "modified" } else { &e.item_status };
            let symlink = on_disk.symlink_metadata().is_ok_and(|m| m.is_symlink());
            let is_dir = e.is_dir && !symlink;

            let mut copied_from = None;
            if e.copied && matches!(status, "added" | "replaced") {
                let args = vec!["info".into(), "--xml".into(), escape_local_path(&abs)];
                let (xml, _) = self.runner.run_text(args, auth, None, None, false).await?;
                copied_from = copy_source(&xml);
            }

            let mut content = None;
            let mut base = None;
            if !is_dir && matches!(status, "modified" | "added" | "replaced") && exists(on_disk) {
                let name = format!("{i}.new");
                std::fs::write(dir.join(&name), read_node(on_disk)?)?;
                content = Some(name);
                if status == "modified" || copied_from.is_some() {
                    let args =
                        vec!["cat".into(), "-r".into(), "BASE".into(), escape_local_path(&abs)];
                    let out = self.runner.run_bytes(args, auth, None, None, false).await?;
                    let name = format!("{i}.base");
                    std::fs::write(dir.join(&name), out.stdout)?;
                    base = Some(name);
                }
            }

            let props_changed = !matches!(e.props_status.as_str(), "none" | "normal");
            let (props, base_props) = if status == "deleted" {
                (None, Props::new())
            } else if is_structural(status) {
                (Some(self.node_props(&abs, false, auth).await?), Props::new())
            } else if props_changed {
                (
                    Some(self.node_props(&abs, false, auth).await?),
                    self.node_props(&abs, true, auth).await?,
                )
            } else {
                (None, Props::new())
            };

            entries.push(SnapshotEntry {
                path: e.rel_path.clone(),
                status: status.to_string(),
                is_dir,
                symlink,
                moved_from: e.moved_from.clone(),
                copied_from,
                base_rev: e.commit_rev,
                content,
                base,
                props,
                base_props,
            });
        }

        let snapshot = Snapshot { entries };
        // Written last: a folder without a manifest is an unfinished snapshot.
        std::fs::write(dir.join(MANIFEST), serde_json::to_string(&snapshot)?)?;
        Ok(snapshot)
    }

    /// Unified diff of exactly the saved entries, for display.
    pub async fn snapshot_diff(
        &self,
        wc_path: &str,
        snapshot: &Snapshot,
        auth: Option<&AuthOptions>,
    ) -> Result<String, SvnError> {
        let mut text = String::new();
        for chunk in snapshot.paths().chunks(TARGETS_PER_CALL) {
            let mut args = ["diff", "--depth", "empty"].map(String::from).to_vec();
            args.extend(chunk.iter().cloned());
            text += &self.runner.run_text(args, auth, Some(wc_path), None, false).await?.0;
        }
        Ok(text)
    }

    /// Reverts exactly the saved entries. Added files are removed from disk, since they would
    /// otherwise stay behind as unversioned files.
    pub async fn revert_snapshot(
        &self,
        wc_path: &str,
        snapshot: &Snapshot,
        auth: Option<&AuthOptions>,
    ) -> Result<(), SvnError> {
        let (structural, plain): (Vec<_>, Vec<_>) =
            snapshot.entries.iter().partition(|e| is_structural(&e.status));
        for (depth, group) in [("empty", plain), ("infinity", structural)] {
            let mut paths: Vec<String> = group.iter().map(|e| e.path.clone()).collect();
            if depth == "infinity" {
                paths = outermost(&paths);
            }
            for chunk in paths.chunks(TARGETS_PER_CALL) {
                let mut args = ["revert", "--depth", depth].map(String::from).to_vec();
                args.extend(chunk.iter().map(|p| Self::resolve_target_path(wc_path, p)));
                self.runner.run_text(args, auth, Some(wc_path), None, true).await?;
            }
        }
        for e in snapshot.entries.iter().rev().filter(|e| e.status == "added") {
            let path = Path::new(wc_path).join(&e.path);
            if e.is_dir {
                // Fails when the folder still holds files that were never part of the snapshot.
                let _ = std::fs::remove_dir(&path);
            } else if e.content.is_some() && exists(&path) {
                std::fs::remove_file(&path)?;
            }
        }
        Ok(())
    }

    /// Puts saved changes back. Items that would overwrite something else are left alone and
    /// reported, so applying the same snapshot again is safe.
    pub async fn apply_snapshot(
        &self,
        wc_path: &str,
        dir: &Path,
        auth: Option<&AuthOptions>,
    ) -> Result<ShelfApplyResult, SvnError> {
        let snapshot = Snapshot::load(dir)?;
        let mut result = ShelfApplyResult::default();
        for e in &snapshot.entries {
            match self.apply_entry(wc_path, dir, e, &snapshot, auth).await {
                Ok(None) => result.applied.push(e.path.clone()),
                Ok(Some(reason)) => result.conflicts.push(ShelfConflict {
                    path: e.path.clone(),
                    reason: reason.to_string(),
                }),
                Err(
                    err @ (SvnError::AuthRequired { .. }
                    | SvnError::SslCertUntrusted { .. }
                    | SvnError::WorkingCopyLocked { .. }),
                ) => return Err(err),
                Err(_) => result.conflicts.push(ShelfConflict {
                    path: e.path.clone(),
                    reason: "failed".to_string(),
                }),
            }
        }
        Ok(result)
    }

    async fn apply_entry(
        &self,
        wc_path: &str,
        dir: &Path,
        e: &SnapshotEntry,
        snapshot: &Snapshot,
        auth: Option<&AuthOptions>,
    ) -> Result<Option<&'static str>, SvnError> {
        let abs = Self::absolute_path(wc_path, &e.path);
        let path = Path::new(&abs);
        let load = |name: &Option<String>| -> Result<Option<Vec<u8>>, SvnError> {
            Ok(match name {
                Some(n) => Some(std::fs::read(dir.join(n))?),
                None => None,
            })
        };
        let content = load(&e.content)?;
        let base = load(&e.base)?;
        let rel = vec![e.path.clone()];

        match e.status.as_str() {
            "deleted" => {
                let done_by_move = snapshot.entries.iter().any(|o| {
                    o.moved_from.as_deref().is_some_and(|m| m == e.path || is_below(&e.path, m))
                });
                if done_by_move {
                    return Ok(None);
                }
                let current = match self.info(&abs, None, None).await {
                    Ok(info) => info,
                    Err(_) if !exists(path) => return Ok(None),
                    Err(err) => return Err(err),
                };
                if current.schedule != "delete" {
                    if e.base_rev.is_some_and(|rev| rev != current.last_changed_rev) {
                        return Ok(Some("changed"));
                    }
                    // Without --force svn refuses to delete anything with local changes.
                    match self.delete(wc_path, &rel, false, false).await {
                        Err(SvnError::CommandFailed { .. }) => return Ok(Some("changed")),
                        other => other?,
                    };
                }
                return Ok(None);
            }
            "added" => {
                let tracked = exists(path)
                    && self.info(&abs, None, None).await.is_ok_and(|i| i.schedule != "delete");
                let mut new = content.clone();
                if exists(path) {
                    let same = if e.is_dir {
                        is_real_dir(path)
                    } else {
                        !is_real_dir(path) && content == Some(read_node(path)?)
                    };
                    if !same || (e.is_dir && !tracked && e.copied_from.is_some()) {
                        return Ok(Some("exists"));
                    }
                }
                if !tracked {
                    let source = e.moved_from.as_deref().filter(|src| {
                        exists(&Path::new(wc_path).join(src))
                    });
                    if let (Some(src), Some(base), Some(saved)) = (source, &base, &content) {
                        let current = read_node(&Path::new(wc_path).join(src))?;
                        match merge_content(base, &current, saved) {
                            Some(merged) => new = Some(merged),
                            None => return Ok(Some("changed")),
                        }
                    }
                    if e.copied_from.is_some() && exists(path) {
                        // A revert leaves this identical file behind, in the way of the copy.
                        std::fs::remove_file(path)?;
                    }
                    match source {
                        Some(src) => {
                            self.move_path(wc_path, src, &e.path).await?;
                        }
                        None => self.create_node(wc_path, e, new.as_deref(), auth).await?,
                    }
                }
                if let (false, Some(new)) = (e.is_dir, new) {
                    if read_node(path)? != new {
                        write_node(path, &new, e.symlink)?;
                    }
                }
            }
            "replaced" => {
                let current = self.info(&abs, None, None).await?;
                if current.schedule != "replace" {
                    if e.base_rev.is_some_and(|rev| rev != current.last_changed_rev) {
                        return Ok(Some("changed"));
                    }
                    match self.delete(wc_path, &rel, false, false).await {
                        Err(SvnError::CommandFailed { .. }) => return Ok(Some("changed")),
                        other => other?,
                    };
                    self.create_node(wc_path, e, content.as_deref(), auth).await?;
                    if let (false, Some(new)) = (e.is_dir, &content) {
                        write_node(path, new, e.symlink)?;
                    }
                } else if !e.is_dir && content != Some(read_node(path)?) {
                    return Ok(Some("changed"));
                }
            }
            _ => {
                if let (Some(new), Some(base)) = (&content, &base) {
                    if !exists(path) {
                        return Ok(Some("changed"));
                    }
                    let current = read_node(path)?;
                    match merge_content(base, &current, new) {
                        Some(merged) if merged == current => {}
                        Some(merged) => write_node(path, &merged, e.symlink)?,
                        None => return Ok(Some("changed")),
                    }
                }
            }
        }
        self.apply_props(&abs, e, auth).await
    }

    async fn create_node(
        &self,
        wc_path: &str,
        e: &SnapshotEntry,
        content: Option<&[u8]>,
        auth: Option<&AuthOptions>,
    ) -> Result<(), SvnError> {
        let abs = Self::absolute_path(wc_path, &e.path);
        if let Some(source) = &e.copied_from {
            let args = vec!["copy".into(), "--parents".into(), source.clone(), abs];
            self.runner.run_text(args, auth, Some(wc_path), None, true).await?;
            return Ok(());
        }
        if e.is_dir {
            std::fs::create_dir_all(&abs)?;
        } else {
            write_node(Path::new(&abs), content.unwrap_or_default(), e.symlink)?;
        }
        let args = vec![
            "add".to_string(),
            "--depth".to_string(),
            "empty".to_string(),
            "--parents".to_string(),
            "--no-ignore".to_string(),
            escape_local_path(&abs),
        ];
        self.runner.run_text(args, None, Some(wc_path), None, true).await?;
        Ok(())
    }

    async fn apply_props(
        &self,
        abs: &str,
        e: &SnapshotEntry,
        auth: Option<&AuthOptions>,
    ) -> Result<Option<&'static str>, SvnError> {
        let Some(saved) = &e.props else {
            return Ok(None);
        };
        let current = self.node_props(abs, false, auth).await?;
        // `svn add` may set properties of its own (auto-props), which the saved ones replace.
        let base = if is_structural(&e.status) { &current } else { &e.base_props };
        let mut conflict = None;
        let names: HashSet<&String> = saved.keys().chain(base.keys()).collect();
        for name in names {
            let (was, want, now) = (base.get(name), saved.get(name), current.get(name));
            if want == now || was == want {
                continue;
            }
            if now != was {
                conflict = Some("property");
                continue;
            }
            match want {
                Some(value) => self.propset(abs, name, value).await?,
                None => self.propdel(abs, name).await?,
            };
        }
        Ok(conflict)
    }
}

/// `svn patch` exits with 0 even when it could not place a hunk or find a file.
pub fn parse_patch_output(stdout: &str) -> ShelfApplyResult {
    let mut result = ShelfApplyResult::default();
    for line in stdout.lines() {
        if line.starts_with("Summary of conflicts") {
            break;
        }
        let conflict = |path: &str, reason: &str| ShelfConflict {
            path: path.to_string(),
            reason: reason.to_string(),
        };
        if line.starts_with("Skipped ") {
            let path = line.split('\'').nth(1).unwrap_or(line);
            result.conflicts.push(conflict(path, "failed"));
        } else if let Some((flags, path)) = line.split_at_checked(5) {
            let path = path.trim();
            if path.is_empty() || flags.starts_with('>') || !flags.is_ascii() {
                continue;
            }
            if flags.contains('C') {
                result.conflicts.push(conflict(path, "changed"));
            } else if flags.contains(['A', 'D', 'U', 'G']) {
                result.applied.push(path.to_string());
            }
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_failures_from_patch_output() {
        let out = "U         a.txt\nC         f.txt\n>         rejected hunk @@ -1,1 +1,1 @@\nSkipped 'n.txt' -- obstructed by unversioned node\nSummary of conflicts:\n  Text conflicts: 1\n";
        let r = parse_patch_output(out);
        assert_eq!(r.applied, ["a.txt"]);
        let failed: Vec<&str> = r.conflicts.iter().map(|c| c.path.as_str()).collect();
        assert_eq!(failed, ["f.txt", "n.txt"]);
    }
}
