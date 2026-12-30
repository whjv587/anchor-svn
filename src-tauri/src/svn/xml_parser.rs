use std::path::Path;

use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;

use crate::error::SvnError;
use crate::svn::models::{BlameLine, LogEntry, LogPath, PropertyItem, RepoEntry, StatusEntry, WcInfo};

fn attr_str(e: &BytesStart<'_>, name: &[u8]) -> Option<String> {
    for attr in e.attributes().flatten() {
        if attr.key.as_ref() == name {
            return attr.unescape_value().ok().map(|s| s.to_string());
        }
    }
    None
}

fn attr_i64(e: &BytesStart<'_>, name: &[u8]) -> Option<i64> {
    attr_str(e, name).and_then(|s| s.parse::<i64>().ok())
}

fn attr_u64(e: &BytesStart<'_>, name: &[u8]) -> Option<u64> {
    attr_str(e, name).and_then(|s| s.parse::<u64>().ok())
}

fn attr_bool(e: &BytesStart<'_>, name: &[u8]) -> bool {
    attr_str(e, name)
        .map(|s| s == "true" || s == "1")
        .unwrap_or(false)
}

pub fn parse_info_xml(xml: &str) -> Result<Vec<WcInfo>, SvnError> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    let mut entries = Vec::new();
    let mut cur: Option<WcInfo> = None;
    let mut current_tag = String::new();
    let mut in_commit = false;
    let mut buf = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_string();
                match name.as_str() {
                    "entry" => {
                        cur = Some(WcInfo {
                            path: attr_str(&e, b"path").unwrap_or_default(),
                            url: String::new(),
                            relative_url: String::new(),
                            repo_root: String::new(),
                            repo_uuid: String::new(),
                            revision: attr_i64(&e, b"revision").unwrap_or(0),
                            node_kind: attr_str(&e, b"kind").unwrap_or_default(),
                            last_changed_author: String::new(),
                            last_changed_rev: 0,
                            last_changed_date: String::new(),
                            wc_root: String::new(),
                            schedule: "normal".to_string(),
                            depth: "infinity".to_string(),
                            wc_format: None,
                            wc_compatible_version: None,
                            store_pristine: None,
                        });
                    }
                    "commit" => {
                        in_commit = true;
                        if let Some(info) = cur.as_mut() {
                            if let Some(rev) = attr_i64(&e, b"revision") {
                                info.last_changed_rev = rev;
                            }
                        }
                    }
                    _ => {}
                }
                current_tag = name;
            }
            Ok(Event::Text(t)) => {
                let text = t.unescape().map_err(|e| SvnError::ParseError {
                    message: e.to_string(),
                })?;
                if let Some(info) = cur.as_mut() {
                    match current_tag.as_str() {
                        "url" => info.url = text.to_string(),
                        "relative-url" => info.relative_url = text.to_string(),
                        "root" => info.repo_root = text.to_string(),
                        "uuid" => info.repo_uuid = text.to_string(),
                        "wcroot-abspath" => info.wc_root = text.to_string(),
                        "wc-format" => info.wc_format = text.trim().parse::<u32>().ok(),
                        "wc-compatible-version" => {
                            info.wc_compatible_version = Some(text.trim().to_string())
                        }
                        "store-pristine" => {
                            info.store_pristine = match text.trim().to_lowercase().as_str() {
                                "yes" | "true" | "1" => Some(true),
                                "no" | "false" | "0" => Some(false),
                                _ => None,
                            };
                        }
                        "schedule" => info.schedule = text.to_string(),
                        "depth" => info.depth = text.to_string(),
                        "author" if in_commit => info.last_changed_author = text.to_string(),
                        "date" if in_commit => info.last_changed_date = text.to_string(),
                        _ => {}
                    }
                }
            }
            Ok(Event::End(e)) => {
                let name = e.name();
                if name.as_ref() == b"entry" {
                    if let Some(info) = cur.take() {
                        entries.push(info);
                    }
                } else if name.as_ref() == b"commit" {
                    in_commit = false;
                }
                current_tag.clear();
            }
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(SvnError::ParseError {
                    message: format!("info XML parse error: {}", e),
                })
            }
            _ => {}
        }
        buf.clear();
    }

    Ok(entries)
}

/// The working copy root is listed (as ".") only when it carries local changes, such as the
/// `svn:mergeinfo` written by a merge; it must be committed along with the merged files.
pub fn parse_status_xml(xml: &str, wc_root: &Path) -> Result<Vec<StatusEntry>, SvnError> {
    let mut entries = parse_status_xml_with_root(xml, wc_root)?;
    entries.retain(|e| {
        e.rel_path != "."
            || e.tree_conflicted
            || e.item_status == "conflicted"
            || !matches!(e.props_status.as_str(), "none" | "normal")
    });
    Ok(entries)
}

pub fn parse_status_xml_with_root(
    xml: &str,
    wc_root: &Path,
) -> Result<Vec<StatusEntry>, SvnError> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    let mut entries = Vec::new();
    let mut cur: Option<StatusEntry> = None;
    let mut current_changelist: Option<String> = None;
    let mut current_lock_scope: Option<&'static str> = None; // "wc" | "repo"
    let mut current_tag = String::new();
    let mut in_commit = false;
    let mut buf = Vec::new();

    let canonical_root = wc_root
        .canonicalize()
        .unwrap_or_else(|_| wc_root.to_path_buf());

    let handle_start_or_empty = |e: &BytesStart<'_>,
                                 is_empty: bool,
                                 cur: &mut Option<StatusEntry>,
                                 current_changelist: &mut Option<String>,
                                 current_lock_scope: &mut Option<&'static str>,
                                 in_commit: &mut bool,
                                 current_tag: &mut String,
                                 entries: &mut Vec<StatusEntry>| {
        let name = String::from_utf8_lossy(e.name().as_ref()).to_string();
        match name.as_str() {
            "changelist" if !is_empty => {
                *current_changelist = attr_str(e, b"name");
            }
            "entry" => {
                let raw_path = attr_str(e, b"path").unwrap_or_default();
                let rel_path = compute_rel_path(&raw_path, wc_root, &canonical_root);
                let file_name = Path::new(&raw_path)
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| raw_path.clone());
                let is_dir = Path::new(&raw_path).is_dir();

                let entry = StatusEntry {
                    path: raw_path,
                    rel_path,
                    name: file_name,
                    item_status: "normal".to_string(),
                    props_status: "none".to_string(),
                    revision: None,
                    commit_rev: None,
                    commit_author: None,
                    commit_date: None,
                    repo_item_status: None,
                    repo_props_status: None,
                    repo_rev: None,
                    repo_author: None,
                    lock_owner: None,
                    lock_comment: None,
                    repo_lock_owner: None,
                    tree_conflicted: false,
                    switched: false,
                    copied: false,
                    changelist: current_changelist.clone(),
                    is_dir,
                    moved_from: None,
                    moved_to: None,
                };
                if is_empty {
                    entries.push(entry);
                } else {
                    *cur = Some(entry);
                }
            }
            "wc-status" => {
                if let Some(entry) = cur.as_mut() {
                    if let Some(item) = attr_str(e, b"item") {
                        entry.item_status = item;
                    }
                    if let Some(props) = attr_str(e, b"props") {
                        entry.props_status = props;
                    }
                    entry.revision = attr_i64(e, b"revision");
                    entry.tree_conflicted = attr_bool(e, b"tree-conflicted");
                    entry.switched = attr_bool(e, b"switched");
                    entry.copied = attr_bool(e, b"copied");
                    let rel = |name: &[u8]| {
                        attr_str(e, name).map(|p| compute_rel_path(&p, wc_root, &canonical_root))
                    };
                    entry.moved_from = rel(b"moved-from");
                    entry.moved_to = rel(b"moved-to");
                }
                if !is_empty {
                    *current_lock_scope = Some("wc");
                }
            }
            "repos-status" => {
                if let Some(entry) = cur.as_mut() {
                    entry.repo_item_status = attr_str(e, b"item").filter(|s| s != "none");
                    entry.repo_props_status = attr_str(e, b"props").filter(|s| s != "none");
                }
                if !is_empty {
                    *current_lock_scope = Some("repo");
                }
            }
            "commit" => {
                if let Some(entry) = cur.as_mut() {
                    if let Some(rev) = attr_i64(e, b"revision") {
                        entry.commit_rev = Some(rev);
                    }
                }
                if !is_empty {
                    *in_commit = true;
                }
            }
            _ => {}
        }
        if !is_empty {
            *current_tag = name;
        }
    };

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                handle_start_or_empty(
                    &e,
                    false,
                    &mut cur,
                    &mut current_changelist,
                    &mut current_lock_scope,
                    &mut in_commit,
                    &mut current_tag,
                    &mut entries,
                );
            }
            Ok(Event::Empty(e)) => {
                handle_start_or_empty(
                    &e,
                    true,
                    &mut cur,
                    &mut current_changelist,
                    &mut current_lock_scope,
                    &mut in_commit,
                    &mut current_tag,
                    &mut entries,
                );
            }
            Ok(Event::Text(t)) => {
                if let Some(entry) = cur.as_mut() {
                    let text = t.unescape().map_err(|e| SvnError::ParseError {
                        message: e.to_string(),
                    })?;
                    match current_tag.as_str() {
                        "author" if in_commit => entry.commit_author = Some(text.to_string()),
                        "date" if in_commit => entry.commit_date = Some(text.to_string()),
                        "owner" => match current_lock_scope {
                            Some("wc") => entry.lock_owner = Some(text.to_string()),
                            Some("repo") => entry.repo_lock_owner = Some(text.to_string()),
                            _ => {}
                        },
                        "comment" if current_lock_scope == Some("wc") => {
                            entry.lock_comment = Some(text.to_string());
                        }
                        _ => {}
                    }
                }
            }
            Ok(Event::End(e)) => {
                let tag = e.name();
                match tag.as_ref() {
                    b"entry" => {
                        if let Some(mut entry) = cur.take() {
                            if entry.rel_path.is_empty() {
                                entry.rel_path = ".".to_string();
                            }
                            entries.push(entry);
                        }
                    }
                    b"changelist" => current_changelist = None,
                    b"wc-status" | b"repos-status" => current_lock_scope = None,
                    b"commit" => in_commit = false,
                    _ => {}
                }
                current_tag.clear();
            }
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(SvnError::ParseError {
                    message: format!("status XML parse error: {}", e),
                })
            }
            _ => {}
        }
        buf.clear();
    }

    Ok(entries)
}

fn compute_rel_path(raw: &str, wc_root: &Path, canonical_root: &Path) -> String {
    let p = Path::new(raw);
    if let Ok(rel) = p.strip_prefix(wc_root) {
        return normalize_sep(&rel.to_string_lossy());
    }
    if let Ok(rel) = p.strip_prefix(canonical_root) {
        return normalize_sep(&rel.to_string_lossy());
    }
    if let Ok(canon_p) = p.canonicalize() {
        if let Ok(rel) = canon_p.strip_prefix(canonical_root) {
            return normalize_sep(&rel.to_string_lossy());
        }
    }
    normalize_sep(raw)
}

fn normalize_sep(s: &str) -> String {
    s.replace('\\', "/").trim_start_matches('/').to_string()
}

pub fn parse_log_xml(xml: &str) -> Result<Vec<LogEntry>, SvnError> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);
    let mut root_entries: Vec<LogEntry> = Vec::new();
    let mut stack: Vec<LogEntry> = Vec::new();
    let mut current_path: Option<LogPath> = None;
    let mut current_tag = String::new();
    let mut text_buf = String::new();
    let mut buf = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_string();
                match name.as_str() {
                    "logentry" => {
                        stack.push(LogEntry {
                            revision: attr_i64(&e, b"revision").unwrap_or(0),
                            author: String::new(),
                            date: String::new(),
                            message: String::new(),
                            paths: Vec::new(),
                            merged_revisions: Vec::new(),
                        });
                    }
                    "path" => {
                        current_path = Some(LogPath {
                            action: attr_str(&e, b"action").unwrap_or_default(),
                            kind: attr_str(&e, b"kind").unwrap_or_default(),
                            path: String::new(),
                            copyfrom_path: attr_str(&e, b"copyfrom-path"),
                            copyfrom_rev: attr_i64(&e, b"copyfrom-rev"),
                        });
                    }
                    _ => {}
                }
                current_tag = name;
                text_buf.clear();
            }
            Ok(Event::Text(t)) => {
                let chunk = t.unescape().map_err(|e| SvnError::ParseError {
                    message: e.to_string(),
                })?;
                text_buf.push_str(&chunk);
            }
            Ok(Event::End(e)) => {
                let name = e.name();
                match name.as_ref() {
                    b"author" => {
                        if let Some(top) = stack.last_mut() {
                            top.author = text_buf.trim().to_string();
                        }
                    }
                    b"date" => {
                        if let Some(top) = stack.last_mut() {
                            top.date = text_buf.trim().to_string();
                        }
                    }
                    b"msg" => {
                        if let Some(top) = stack.last_mut() {
                            top.message = text_buf.trim_end_matches(&['\r', '\n'][..]).to_string();
                        }
                    }
                    b"path" => {
                        if let Some(mut lp) = current_path.take() {
                            lp.path = text_buf.trim().to_string();
                            if let Some(top) = stack.last_mut() {
                                top.paths.push(lp);
                            }
                        }
                    }
                    b"logentry" => {
                        if let Some(entry) = stack.pop() {
                            if let Some(parent) = stack.last_mut() {
                                parent.merged_revisions.push(entry);
                            } else {
                                root_entries.push(entry);
                            }
                        }
                    }
                    _ => {}
                }
                text_buf.clear();
                current_tag.clear();
            }
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(SvnError::ParseError {
                    message: format!("log XML parse error: {}", e),
                })
            }
            _ => {}
        }
        buf.clear();
    }

    Ok(root_entries)
}

pub fn parse_list_xml(xml: &str, base_url: &str) -> Result<Vec<RepoEntry>, SvnError> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    let mut entries = Vec::new();
    let mut cur: Option<RepoEntry> = None;
    let mut current_tag = String::new();
    let mut in_lock = false;
    let mut in_commit = false;
    let mut list_url = base_url.trim_end_matches('/').to_string();
    let mut buf = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_string();
                match name.as_str() {
                    "list" => {
                        if let Some(p) = attr_str(&e, b"path") {
                            list_url = p.trim_end_matches('/').to_string();
                        }
                    }
                    "entry" => {
                        cur = Some(RepoEntry {
                            kind: attr_str(&e, b"kind").unwrap_or_else(|| "file".to_string()),
                            name: String::new(),
                            path: String::new(),
                            full_url: String::new(),
                            size: None,
                            commit_rev: 0,
                            commit_author: String::new(),
                            commit_date: String::new(),
                            lock_owner: None,
                            lock_comment: None,
                        });
                    }
                    "commit" => {
                        in_commit = true;
                        if let Some(entry) = cur.as_mut() {
                            entry.commit_rev = attr_i64(&e, b"revision").unwrap_or(0);
                        }
                    }
                    "lock" => in_lock = true,
                    _ => {}
                }
                current_tag = name;
            }
            Ok(Event::Text(t)) => {
                if let Some(entry) = cur.as_mut() {
                    let text = t.unescape().map_err(|e| SvnError::ParseError {
                        message: e.to_string(),
                    })?;
                    match current_tag.as_str() {
                        "name" => {
                            entry.name = text.to_string();
                            entry.path = text.to_string();
                            entry.full_url = format!("{}/{}", list_url, text);
                        }
                        "size" => entry.size = text.parse::<u64>().ok(),
                        "author" if in_commit => entry.commit_author = text.to_string(),
                        "date" if in_commit => entry.commit_date = text.to_string(),
                        "owner" if in_lock => entry.lock_owner = Some(text.to_string()),
                        "comment" if in_lock => entry.lock_comment = Some(text.to_string()),
                        _ => {}
                    }
                }
            }
            Ok(Event::End(e)) => {
                match e.name().as_ref() {
                    b"entry" => {
                        if let Some(entry) = cur.take() {
                            entries.push(entry);
                        }
                    }
                    b"commit" => in_commit = false,
                    b"lock" => in_lock = false,
                    _ => {}
                }
                current_tag.clear();
            }
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(SvnError::ParseError {
                    message: format!("list XML parse error: {}", e),
                })
            }
            _ => {}
        }
        buf.clear();
    }

    Ok(entries)
}

pub fn parse_blame_xml(xml: &str, content: &str) -> Result<Vec<BlameLine>, SvnError> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    let source_lines: Vec<&str> = content.split('\n').collect();
    let mut lines = Vec::new();
    let mut cur: Option<BlameLine> = None;
    let mut current_tag = String::new();
    let mut buf = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_string();
                match name.as_str() {
                    "entry" => {
                        let ln = attr_u64(&e, b"line-number").unwrap_or(0) as usize;
                        let code = ln
                            .checked_sub(1)
                            .and_then(|i| source_lines.get(i))
                            .map(|s| s.trim_end_matches('\r').to_string())
                            .unwrap_or_default();
                        cur = Some(BlameLine {
                            line_number: ln,
                            revision: None,
                            author: None,
                            date: None,
                            content: code,
                        });
                    }
                    "commit" => {
                        if let Some(bl) = cur.as_mut() {
                            bl.revision = attr_i64(&e, b"revision");
                        }
                    }
                    _ => {}
                }
                current_tag = name;
            }
            Ok(Event::Text(t)) => {
                if let Some(bl) = cur.as_mut() {
                    let text = t.unescape().map_err(|e| SvnError::ParseError {
                        message: e.to_string(),
                    })?;
                    match current_tag.as_str() {
                        "author" => bl.author = Some(text.to_string()),
                        "date" => bl.date = Some(text.to_string()),
                        _ => {}
                    }
                }
            }
            Ok(Event::End(e)) => {
                if e.name().as_ref() == b"entry" {
                    if let Some(bl) = cur.take() {
                        lines.push(bl);
                    }
                }
                current_tag.clear();
            }
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(SvnError::ParseError {
                    message: format!("blame XML parse error: {}", e),
                })
            }
            _ => {}
        }
        buf.clear();
    }

    Ok(lines)
}

pub fn parse_proplist_xml(xml: &str) -> Result<Vec<PropertyItem>, SvnError> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);
    let mut items = Vec::new();
    let mut current_target = String::new();
    let mut current_prop: Option<String> = None;
    let mut text_buf = String::new();
    let mut buf = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => match e.name().as_ref() {
                b"target" => {
                    current_target = attr_str(&e, b"path").unwrap_or_default();
                }
                b"property" => {
                    current_prop = attr_str(&e, b"name");
                    text_buf.clear();
                }
                _ => {}
            },
            Ok(Event::Empty(e)) => {
                if e.name().as_ref() == b"property" {
                    if let Some(name) = attr_str(&e, b"name") {
                        items.push(PropertyItem {
                            target: current_target.clone(),
                            name,
                            value: String::new(),
                        });
                    }
                }
            }
            Ok(Event::Text(t)) => {
                if current_prop.is_some() {
                    let chunk = t.unescape().map_err(|e| SvnError::ParseError {
                        message: e.to_string(),
                    })?;
                    text_buf.push_str(&chunk);
                }
            }
            Ok(Event::End(e)) => {
                if e.name().as_ref() == b"property" {
                    if let Some(name) = current_prop.take() {
                        items.push(PropertyItem {
                            target: current_target.clone(),
                            name,
                            value: text_buf.clone(),
                        });
                        text_buf.clear();
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(SvnError::ParseError {
                    message: format!("proplist XML parse error: {}", e),
                })
            }
            _ => {}
        }
        buf.clear();
    }

    Ok(items)
}

#[derive(Debug, Clone)]
pub struct RawDiffSummaryPath {
    pub path: String,
    pub item_status: String,
    pub props_status: String,
    pub kind: String,
}

pub fn parse_diff_summarize_xml(xml: &str) -> Result<Vec<RawDiffSummaryPath>, SvnError> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    let mut items = Vec::new();
    let mut cur: Option<RawDiffSummaryPath> = None;
    let mut buf = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                if e.name().as_ref() == b"path" {
                    cur = Some(RawDiffSummaryPath {
                        path: String::new(),
                        item_status: attr_str(&e, b"item").unwrap_or_else(|| "none".to_string()),
                        props_status: attr_str(&e, b"props").unwrap_or_else(|| "none".to_string()),
                        kind: attr_str(&e, b"kind").unwrap_or_else(|| "file".to_string()),
                    });
                }
            }
            Ok(Event::Text(t)) => {
                if let Some(entry) = cur.as_mut() {
                    let text = t.unescape().map_err(|e| SvnError::ParseError {
                        message: e.to_string(),
                    })?;
                    entry.path.push_str(text.as_ref());
                }
            }
            Ok(Event::End(e)) => {
                if e.name().as_ref() == b"path" {
                    if let Some(mut entry) = cur.take() {
                        entry.path = entry.path.trim().to_string();
                        if !entry.path.is_empty() {
                            items.push(entry);
                        }
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(SvnError::ParseError {
                    message: format!("diff summarize XML parse error: {}", e),
                })
            }
            _ => {}
        }
        buf.clear();
    }

    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_svn115_info_xml() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<info>
<entry revision="1" kind="dir" path="/tmp/wc32">
<url>file:///tmp/repo</url>
<relative-url>^/</relative-url>
<repository>
<root>file:///tmp/repo</root>
<uuid>23b93cbb-6d26-4761-979d-afaeab025326</uuid>
</repository>
<wc-info>
<wcroot-abspath>/tmp/wc32</wcroot-abspath>
<wc-compatible-version>1.15</wc-compatible-version>
<wc-format>32</wc-format>
<store-pristine>no</store-pristine>
<schedule>normal</schedule>
<depth>infinity</depth>
</wc-info>
<commit revision="1">
<author>hj</author>
<date>2026-12-22T14:43:07.115171Z</date>
</commit>
</entry>
</info>"#;
        let items = parse_info_xml(xml).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].wc_format, Some(32));
        assert_eq!(items[0].wc_compatible_version.as_deref(), Some("1.15"));
        assert_eq!(items[0].store_pristine, Some(false));
        assert_eq!(items[0].last_changed_author, "hj");
    }

    #[test]
    fn parses_nested_merge_log_xml() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<log>
<logentry revision="5">
<author>alice</author>
<date>2026-12-22T10:00:00.000000Z</date>
<paths>
<path action="M" kind="file">/trunk/a.txt</path>
</paths>
<msg>merge branch</msg>
<logentry revision="4">
<author>bob</author>
<date>2026-12-22T09:00:00.000000Z</date>
<msg>branch work</msg>
</logentry>
</logentry>
</log>"#;
        let logs = parse_log_xml(xml).unwrap();
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0].revision, 5);
        assert_eq!(logs[0].merged_revisions.len(), 1);
        assert_eq!(logs[0].merged_revisions[0].revision, 4);
    }

    #[test]
    fn parses_status_xml_with_changelist() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<status>
<target path="/tmp/wc">
<changelist name="feature">
<entry path="/tmp/wc/foo.rs">
<wc-status item="modified" revision="3" props="none">
<commit revision="3"><author>hj</author><date>2026-12-22T10:00:00Z</date></commit>
</wc-status>
</entry>
</changelist>
<entry path="/tmp/wc/new.txt">
<wc-status item="unversioned" props="none"/>
</entry>
</target>
</status>"#;
        let res = parse_status_xml(xml, Path::new("/tmp/wc")).unwrap();
        assert_eq!(res.len(), 2);
        assert_eq!(res[0].changelist.as_deref(), Some("feature"));
        assert_eq!(res[0].rel_path, "foo.rs");
        assert_eq!(res[1].item_status, "unversioned");
    }

    #[test]
    fn parses_diff_summarize_xml() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<diff>
<paths>
<path kind="file" props="none" item="modified">https://svn.example.com/repo/trunk/src/App.tsx</path>
<path kind="file" props="modified" item="added">https://svn.example.com/repo/trunk/src/New.tsx</path>
<path kind="file" props="none" item="deleted">https://svn.example.com/repo/trunk/old.txt</path>
<path kind="dir" props="modified" item="none">https://svn.example.com/repo/trunk</path>
</paths>
</diff>"#;
        let res = parse_diff_summarize_xml(xml).unwrap();
        assert_eq!(res.len(), 4);
        assert_eq!(res[0].item_status, "modified");
        assert_eq!(res[0].kind, "file");
        assert_eq!(res[1].item_status, "added");
        assert_eq!(res[1].props_status, "modified");
        assert_eq!(res[2].item_status, "deleted");
        assert_eq!(res[3].kind, "dir");
    }
}
