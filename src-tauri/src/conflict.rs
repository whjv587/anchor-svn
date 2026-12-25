use std::path::{Path, PathBuf};

use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;
use similar::{DiffOp, TextDiff};

use crate::diff_engine::{compute_inline_segments, is_likely_binary};
use crate::svn::models::{
    ConflictFileInspection, ConflictLine, ConflictSegment, ConflictSidecarInfo,
};

const MAX_CONFLICT_FILE_BYTES: usize = 8 * 1024 * 1024;
const MAX_INTRALINE_BLOCK_LINES: usize = 250;
const MAX_INTRALINE_CHARS: usize = 2000;

#[derive(Debug, Default, Clone)]
pub struct ParsedInfoConflicts {
    pub has_text_conflict: bool,
    pub has_prop_conflict: bool,
    pub has_tree_conflict: bool,
    pub tree_conflict_detail: Option<String>,
    pub prev_base_file: Option<String>,
    pub prev_wc_file: Option<String>,
    pub cur_base_file: Option<String>,
    pub prop_reject_file: Option<String>,
}

fn attr_str(e: &BytesStart<'_>, name: &[u8]) -> Option<String> {
    for attr in e.attributes().flatten() {
        if attr.key.as_ref() == name {
            return attr.unescape_value().ok().map(|s| s.to_string());
        }
    }
    None
}

/// Parses conflict metadata emitted by `svn info --xml <target>` across SVN 1.8–1.15.
pub fn parse_info_conflicts_xml(xml: &str) -> ParsedInfoConflicts {
    let mut out = ParsedInfoConflicts::default();
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();
    let mut current_tag = String::new();
    let mut in_conflict = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_string();
                match name.as_str() {
                    "conflict" => {
                        in_conflict = true;
                        match attr_str(&e, b"type").as_deref() {
                            Some("text") => out.has_text_conflict = true,
                            Some("property") => out.has_prop_conflict = true,
                            Some("tree") => {
                                out.has_tree_conflict = true;
                                if out.tree_conflict_detail.is_none() {
                                    let detail = format_tree_conflict_attrs(&e);
                                    if !detail.is_empty() {
                                        out.tree_conflict_detail = Some(detail);
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                    "tree-conflict" => {
                        out.has_tree_conflict = true;
                        let detail = format_tree_conflict_attrs(&e);
                        if !detail.is_empty() {
                            out.tree_conflict_detail = Some(detail);
                        }
                    }
                    _ => {}
                }
                current_tag = name;
            }
            Ok(Event::Empty(e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_string();
                if name == "tree-conflict"
                    || (name == "conflict" && attr_str(&e, b"type").as_deref() == Some("tree"))
                {
                    out.has_tree_conflict = true;
                    let detail = format_tree_conflict_attrs(&e);
                    if !detail.is_empty() {
                        out.tree_conflict_detail = Some(detail);
                    }
                }
            }
            Ok(Event::Text(t)) => {
                if let Ok(unescaped) = t.unescape() {
                    let val = unescaped.trim().to_string();
                    if val.is_empty() {
                        buf.clear();
                        continue;
                    }
                    match current_tag.as_str() {
                        "prev-base-file" => {
                            out.has_text_conflict = true;
                            out.prev_base_file = Some(val);
                        }
                        "prev-wc-file" => {
                            out.has_text_conflict = true;
                            out.prev_wc_file = Some(val);
                        }
                        "cur-base-file" => {
                            out.has_text_conflict = true;
                            out.cur_base_file = Some(val);
                        }
                        "prop-file" => {
                            out.has_prop_conflict = true;
                            out.prop_reject_file = Some(val);
                        }
                        "operation" | "action" | "reason" if in_conflict => {
                            // Some SVN versions place tree conflict details as child text tags
                            if out.has_tree_conflict {
                                let part = format!("{}={}", current_tag, val);
                                out.tree_conflict_detail = Some(match out.tree_conflict_detail.take() {
                                    Some(existing) if !existing.contains(&part) => {
                                        format!("{}, {}", existing, part)
                                    }
                                    Some(existing) => existing,
                                    None => part,
                                });
                            }
                        }
                        _ => {}
                    }
                }
            }
            Ok(Event::End(e)) => {
                if e.name().as_ref() == b"conflict" {
                    in_conflict = false;
                }
                current_tag.clear();
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    out
}

fn format_tree_conflict_attrs(e: &BytesStart<'_>) -> String {
    let mut parts = Vec::new();
    for (attr, label) in [
        (&b"operation"[..], "operation"),
        (&b"action"[..], "action"),
        (&b"reason"[..], "reason"),
        (&b"victim"[..], "victim"),
    ] {
        if let Some(v) = attr_str(e, attr) {
            if !v.is_empty() {
                parts.push(format!("{}: {}", label, v));
            }
        }
    }
    parts.join(" · ")
}

fn strip_cr(line: &str) -> &str {
    line.strip_suffix('\r').unwrap_or(line)
}

fn parse_marker_label(line: &str, prefix: &str) -> Option<String> {
    let rest = line.strip_prefix(prefix)?;
    let trimmed = rest.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn build_conflict_lines_with_highlights(
    mine_raw: &[String],
    theirs_raw: &[String],
) -> (Vec<ConflictLine>, Vec<ConflictLine>) {
    let mut mine_out: Vec<ConflictLine> = mine_raw
        .iter()
        .enumerate()
        .map(|(idx, text)| ConflictLine {
            line_no: idx + 1,
            text: text.clone(),
            segments: Vec::new(),
        })
        .collect();
    let mut theirs_out: Vec<ConflictLine> = theirs_raw
        .iter()
        .enumerate()
        .map(|(idx, text)| ConflictLine {
            line_no: idx + 1,
            text: text.clone(),
            segments: Vec::new(),
        })
        .collect();

    if mine_out.is_empty()
        || theirs_out.is_empty()
        || mine_out.len() > MAX_INTRALINE_BLOCK_LINES
        || theirs_out.len() > MAX_INTRALINE_BLOCK_LINES
    {
        return (mine_out, theirs_out);
    }

    let mine_refs: Vec<&str> = mine_raw.iter().map(|s| s.as_str()).collect();
    let theirs_refs: Vec<&str> = theirs_raw.iter().map(|s| s.as_str()).collect();
    let diff = TextDiff::from_slices(&mine_refs, &theirs_refs);

    for op in diff.ops() {
        if let DiffOp::Replace {
            old_index,
            old_len,
            new_index,
            new_len,
        } = *op
        {
            let pairs = old_len.min(new_len);
            for offset in 0..pairs {
                let m = &mine_raw[old_index + offset];
                let t = &theirs_raw[new_index + offset];
                if m.chars().count() > MAX_INTRALINE_CHARS
                    || t.chars().count() > MAX_INTRALINE_CHARS
                {
                    continue;
                }
                let (m_segs, t_segs) = compute_inline_segments(m, t);
                mine_out[old_index + offset].segments = m_segs;
                theirs_out[new_index + offset].segments = t_segs;
            }
        }
    }

    (mine_out, theirs_out)
}

pub struct ParsedConflictText {
    pub eol: String,
    pub trailing_newline: bool,
    pub conflict_count: usize,
    pub mine_label: Option<String>,
    pub base_label: Option<String>,
    pub theirs_label: Option<String>,
    pub segments: Vec<ConflictSegment>,
}

/// Parses SVN text conflict markers (`<<<<<<<`, optional `|||||||`, `=======`, `>>>>>>>`)
/// into ordered common/conflict segments while preserving EOL and trailing-newline fidelity.
pub fn parse_conflict_markers(text: &str) -> ParsedConflictText {
    let eol = if text.contains("\r\n") { "\r\n" } else { "\n" }.to_string();
    let trailing_newline = text.ends_with('\n');

    let lines: Vec<&str> = if text.is_empty() {
        Vec::new()
    } else {
        text.lines().map(strip_cr).collect()
    };

    let mut segments: Vec<ConflictSegment> = Vec::new();
    let mut common_buf: Vec<String> = Vec::new();
    let mut common_start: usize = 1;
    let mut conflict_count: usize = 0;
    let mut first_mine_label: Option<String> = None;
    let mut first_base_label: Option<String> = None;
    let mut first_theirs_label: Option<String> = None;

    let flush_common = |segments: &mut Vec<ConflictSegment>,
                        common_buf: &mut Vec<String>,
                        common_start: usize| {
        if !common_buf.is_empty() {
            segments.push(ConflictSegment {
                kind: "common".to_string(),
                conflict_index: None,
                common_lines: std::mem::take(common_buf),
                common_start_line: common_start,
                mine_label: None,
                base_label: None,
                theirs_label: None,
                mine_lines: Vec::new(),
                base_lines: Vec::new(),
                theirs_lines: Vec::new(),
                raw_lines: Vec::new(),
                start_line: common_start,
            });
        }
    };

    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        if line.starts_with("<<<<<<<") && (line.len() == 7 || line.as_bytes()[7] == b' ') {
            // Try scanning forward for matching ======= and >>>>>>>
            let block_start = i;
            let mine_lbl = parse_marker_label(line, "<<<<<<<");
            let mut base_lbl: Option<String> = None;
            let mut theirs_lbl: Option<String> = None;
            let mut mine_raw: Vec<String> = Vec::new();
            let mut base_raw: Vec<String> = Vec::new();
            let mut theirs_raw: Vec<String> = Vec::new();

            #[derive(PartialEq)]
            enum Section {
                Mine,
                Base,
                Theirs,
            }
            let mut sec = Section::Mine;
            let mut found_sep = false;
            let mut closed_at: Option<usize> = None;

            let mut j = i + 1;
            while j < lines.len() {
                let l = lines[j];
                if sec == Section::Mine
                    && l.starts_with("|||||||")
                    && (l.len() == 7 || l.as_bytes()[7] == b' ')
                {
                    base_lbl = parse_marker_label(l, "|||||||");
                    sec = Section::Base;
                    j += 1;
                    continue;
                }
                if (sec == Section::Mine || sec == Section::Base) && l.trim_end() == "=======" {
                    found_sep = true;
                    sec = Section::Theirs;
                    j += 1;
                    continue;
                }
                if found_sep
                    && l.starts_with(">>>>>>>")
                    && (l.len() == 7 || l.as_bytes()[7] == b' ')
                {
                    theirs_lbl = parse_marker_label(l, ">>>>>>>");
                    closed_at = Some(j);
                    break;
                }
                match sec {
                    Section::Mine => mine_raw.push(l.to_string()),
                    Section::Base => base_raw.push(l.to_string()),
                    Section::Theirs => theirs_raw.push(l.to_string()),
                }
                j += 1;
            }

            if let Some(end_idx) = closed_at {
                flush_common(&mut segments, &mut common_buf, common_start);
                if first_mine_label.is_none() {
                    first_mine_label = mine_lbl.clone();
                }
                if first_base_label.is_none() {
                    first_base_label = base_lbl.clone();
                }
                if first_theirs_label.is_none() {
                    first_theirs_label = theirs_lbl.clone();
                }
                let (mine_lines, theirs_lines) =
                    build_conflict_lines_with_highlights(&mine_raw, &theirs_raw);
                let raw_lines: Vec<String> = lines[block_start..=end_idx]
                    .iter()
                    .map(|s| s.to_string())
                    .collect();

                segments.push(ConflictSegment {
                    kind: "conflict".to_string(),
                    conflict_index: Some(conflict_count),
                    common_lines: Vec::new(),
                    common_start_line: 0,
                    mine_label: mine_lbl,
                    base_label: base_lbl,
                    theirs_label: theirs_lbl,
                    mine_lines,
                    base_lines: base_raw,
                    theirs_lines,
                    raw_lines,
                    start_line: block_start + 1,
                });
                conflict_count += 1;
                i = end_idx + 1;
                common_start = i + 1;
                continue;
            }
        }

        if common_buf.is_empty() {
            common_start = i + 1;
        }
        common_buf.push(line.to_string());
        i += 1;
    }

    flush_common(&mut segments, &mut common_buf, common_start);

    ParsedConflictText {
        eol,
        trailing_newline,
        conflict_count,
        mine_label: first_mine_label,
        base_label: first_base_label,
        theirs_label: first_theirs_label,
        segments,
    }
}

fn resolve_sidecar_path(parent_dir: &Path, name_or_path: &str) -> PathBuf {
    let p = Path::new(name_or_path);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        parent_dir.join(p)
    }
}

/// Scans sibling files (`.mine`, `.r<rev>`, `.prej`) as fallback if `svn info --xml` omitted them.
fn discover_sidecars(
    abs_path: &Path,
    info: &ParsedInfoConflicts,
) -> (ConflictSidecarInfo, Option<String>) {
    let parent = abs_path.parent().unwrap_or_else(|| Path::new("."));
    let file_name = abs_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");

    let mut mine_path = info
        .prev_wc_file
        .as_deref()
        .map(|s| resolve_sidecar_path(parent, s));
    let mut base_path = info
        .prev_base_file
        .as_deref()
        .map(|s| resolve_sidecar_path(parent, s));
    let mut theirs_path = info
        .cur_base_file
        .as_deref()
        .map(|s| resolve_sidecar_path(parent, s));
    let mut prej_path = info
        .prop_reject_file
        .as_deref()
        .map(|s| resolve_sidecar_path(parent, s));

    if !file_name.is_empty() {
        if mine_path.is_none() {
            let candidate = parent.join(format!("{}.mine", file_name));
            if candidate.is_file() {
                mine_path = Some(candidate);
            }
        }
        if prej_path.is_none() {
            let candidate = parent.join(format!("{}.prej", file_name));
            if candidate.is_file() {
                prej_path = Some(candidate);
            }
        }
        if base_path.is_none() || theirs_path.is_none() {
            let prefix = format!("{}.r", file_name);
            let mut revs: Vec<(u64, PathBuf)> = Vec::new();
            if let Ok(entries) = std::fs::read_dir(parent) {
                for entry in entries.flatten() {
                    if let Some(name) = entry.file_name().to_str() {
                        if let Some(rest) = name.strip_prefix(&prefix) {
                            if let Ok(rev_num) = rest.parse::<u64>() {
                                revs.push((rev_num, entry.path()));
                            }
                        }
                    }
                }
            }
            revs.sort_by_key(|(r, _)| *r);
            if revs.len() >= 2 {
                if base_path.is_none() {
                    base_path = Some(revs[0].1.clone());
                }
                if theirs_path.is_none() {
                    theirs_path = Some(revs[revs.len() - 1].1.clone());
                }
            } else if revs.len() == 1 && theirs_path.is_none() {
                theirs_path = Some(revs[0].1.clone());
            }
        }
    }

    let file_size = |p: &Option<PathBuf>| -> Option<u64> {
        p.as_ref()
            .and_then(|path| std::fs::metadata(path).ok())
            .map(|m| m.len())
    };
    let display_name = |p: &Option<PathBuf>| -> Option<String> {
        p.as_ref()
            .and_then(|path| path.file_name())
            .and_then(|s| s.to_str())
            .map(|s| s.to_string())
    };

    let prop_reject_content = prej_path
        .as_ref()
        .and_then(|p| std::fs::read(p).ok())
        .map(|bytes| String::from_utf8_lossy(&bytes).to_string());

    let sidecars = ConflictSidecarInfo {
        mine_file: display_name(&mine_path),
        base_file: display_name(&base_path),
        theirs_file: display_name(&theirs_path),
        prop_reject_file: display_name(&prej_path),
        mine_bytes: file_size(&mine_path),
        base_bytes: file_size(&base_path),
        theirs_bytes: file_size(&theirs_path),
    };

    (sidecars, prop_reject_content)
}

fn extract_rev_suffix(filename: Option<&str>, fallback: &str) -> String {
    if let Some(name) = filename {
        if let Some(idx) = name.rfind(".r") {
            let suffix = &name[idx + 1..];
            if suffix.len() > 1 && suffix[1..].chars().all(|c| c.is_ascii_digit()) {
                return suffix.to_string();
            }
        }
        if name.ends_with(".mine") {
            return ".mine".to_string();
        }
    }
    fallback.to_string()
}

/// Inspects a conflicted working copy file from disk + `svn info --xml` output.
pub fn inspect_conflict_file(
    rel_path: &str,
    abs_path: &Path,
    info_xml: Option<&str>,
) -> ConflictFileInspection {
    let parsed_info = info_xml
        .map(parse_info_conflicts_xml)
        .unwrap_or_default();
    let (sidecars, prop_reject_content) = discover_sidecars(abs_path, &parsed_info);

    let has_prop_conflict = parsed_info.has_prop_conflict || sidecars.prop_reject_file.is_some();
    let has_tree_conflict = parsed_info.has_tree_conflict;
    let mut has_text_conflict = parsed_info.has_text_conflict
        || sidecars.mine_file.is_some()
        || sidecars.theirs_file.is_some();

    let default_mine_label = extract_rev_suffix(sidecars.mine_file.as_deref(), ".mine");
    let default_base_label = sidecars
        .base_file
        .as_deref()
        .map(|f| extract_rev_suffix(Some(f), "BASE"));
    let default_theirs_label = extract_rev_suffix(sidecars.theirs_file.as_deref(), "theirs");

    let bytes = match std::fs::read(abs_path) {
        Ok(b) => b,
        Err(_) => {
            let mode = if has_tree_conflict {
                "tree_only"
            } else {
                "missing"
            };
            return ConflictFileInspection {
                rel_path: rel_path.to_string(),
                abs_path: abs_path.to_string_lossy().to_string(),
                mode: mode.to_string(),
                has_text_conflict,
                has_prop_conflict,
                has_tree_conflict,
                tree_conflict_detail: parsed_info.tree_conflict_detail,
                prop_reject_content,
                eol: "\n".to_string(),
                trailing_newline: true,
                conflict_count: 0,
                mine_label: default_mine_label,
                base_label: default_base_label,
                theirs_label: default_theirs_label,
                segments: Vec::new(),
                working_text: None,
                sidecars,
            };
        }
    };

    if bytes.len() > MAX_CONFLICT_FILE_BYTES || is_likely_binary(&bytes) {
        return ConflictFileInspection {
            rel_path: rel_path.to_string(),
            abs_path: abs_path.to_string_lossy().to_string(),
            mode: "binary".to_string(),
            has_text_conflict: has_text_conflict || !has_tree_conflict && !has_prop_conflict,
            has_prop_conflict,
            has_tree_conflict,
            tree_conflict_detail: parsed_info.tree_conflict_detail,
            prop_reject_content,
            eol: "\n".to_string(),
            trailing_newline: true,
            conflict_count: 0,
            mine_label: default_mine_label,
            base_label: default_base_label,
            theirs_label: default_theirs_label,
            segments: Vec::new(),
            working_text: None,
            sidecars,
        };
    }

    let text = String::from_utf8_lossy(&bytes).to_string();
    let parsed = parse_conflict_markers(&text);
    if parsed.conflict_count > 0 {
        has_text_conflict = true;
    }

    let mode = if parsed.conflict_count > 0 {
        "markers"
    } else if has_tree_conflict && !has_text_conflict && !has_prop_conflict {
        "tree_only"
    } else if has_prop_conflict && !has_text_conflict {
        "prop_only"
    } else {
        "no_markers_text"
    };

    ConflictFileInspection {
        rel_path: rel_path.to_string(),
        abs_path: abs_path.to_string_lossy().to_string(),
        mode: mode.to_string(),
        has_text_conflict,
        has_prop_conflict,
        has_tree_conflict,
        tree_conflict_detail: parsed_info.tree_conflict_detail,
        prop_reject_content,
        eol: parsed.eol,
        trailing_newline: parsed.trailing_newline,
        conflict_count: parsed.conflict_count,
        mine_label: parsed.mine_label.unwrap_or(default_mine_label),
        base_label: parsed.base_label.or(default_base_label),
        theirs_label: parsed.theirs_label.unwrap_or(default_theirs_label),
        segments: parsed.segments,
        working_text: Some(text),
        sidecars,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_svn_conflict_markers_with_intraline() {
        let content = "\
line 1
<<<<<<< .mine
let timeout = 30;
let retries = 3;
=======
let timeout = 60;
let retries = 5;
>>>>>>> .r42
line 2
<<<<<<< .mine
=======
added remotely
>>>>>>> .r42
end
";
        let parsed = parse_conflict_markers(content);
        assert_eq!(parsed.conflict_count, 2);
        assert_eq!(parsed.eol, "\n");
        assert!(parsed.trailing_newline);
        assert_eq!(parsed.mine_label.as_deref(), Some(".mine"));
        assert_eq!(parsed.theirs_label.as_deref(), Some(".r42"));
        assert_eq!(parsed.segments.len(), 5);

        assert_eq!(parsed.segments[0].kind, "common");
        assert_eq!(parsed.segments[0].common_lines, vec!["line 1"]);

        let c0 = &parsed.segments[1];
        assert_eq!(c0.kind, "conflict");
        assert_eq!(c0.conflict_index, Some(0));
        assert_eq!(c0.mine_lines.len(), 2);
        assert_eq!(c0.theirs_lines.len(), 2);
        assert!(c0.mine_lines[0]
            .segments
            .iter()
            .any(|s| s.emphasized && s.text.contains("30")));
        assert!(c0.theirs_lines[0]
            .segments
            .iter()
            .any(|s| s.emphasized && s.text.contains("60")));

        let c1 = &parsed.segments[3];
        assert_eq!(c1.kind, "conflict");
        assert_eq!(c1.conflict_index, Some(1));
        assert!(c1.mine_lines.is_empty());
        assert_eq!(c1.theirs_lines.len(), 1);
        assert_eq!(c1.theirs_lines[0].text, "added remotely");
    }

    #[test]
    fn parses_diff3_conflict_markers_and_crlf() {
        let content = "header\r\n<<<<<<< .working\r\nfoo = 1\r\n||||||| .merge-left.r10\r\nfoo = 0\r\n=======\r\nfoo = 2\r\n>>>>>>> .merge-right.r12\r\nfooter";
        let parsed = parse_conflict_markers(content);
        assert_eq!(parsed.conflict_count, 1);
        assert_eq!(parsed.eol, "\r\n");
        assert!(!parsed.trailing_newline);
        assert_eq!(parsed.mine_label.as_deref(), Some(".working"));
        assert_eq!(parsed.base_label.as_deref(), Some(".merge-left.r10"));
        assert_eq!(parsed.theirs_label.as_deref(), Some(".merge-right.r12"));
        let c = &parsed.segments[1];
        assert_eq!(c.base_lines, vec!["foo = 0"]);
        assert_eq!(c.mine_lines[0].text, "foo = 1");
        assert_eq!(c.theirs_lines[0].text, "foo = 2");
    }

    #[test]
    fn ignores_stray_separator_and_unclosed_markers() {
        let content = "title\n=======\n<<<<<<< .mine\nnot closed\n";
        let parsed = parse_conflict_markers(content);
        assert_eq!(parsed.conflict_count, 0);
        assert_eq!(parsed.segments.len(), 1);
        assert_eq!(parsed.segments[0].kind, "common");
        assert_eq!(parsed.segments[0].common_lines.len(), 4);
    }

    #[test]
    fn parses_svn_info_conflicts_xml() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<info>
  <entry kind="file" path="src/app.ts" revision="42">
    <wc-info>
      <conflict type="text">
        <prev-base-file>app.ts.r40</prev-base-file>
        <prev-wc-file>app.ts.mine</prev-wc-file>
        <cur-base-file>app.ts.r42</cur-base-file>
      </conflict>
      <conflict type="property">
        <prop-file>app.ts.prej</prop-file>
      </conflict>
      <tree-conflict victim="app.ts" kind="file" operation="update" action="delete" reason="edited"/>
    </wc-info>
  </entry>
</info>"#;
        let parsed = parse_info_conflicts_xml(xml);
        assert!(parsed.has_text_conflict);
        assert!(parsed.has_prop_conflict);
        assert!(parsed.has_tree_conflict);
        assert_eq!(parsed.prev_base_file.as_deref(), Some("app.ts.r40"));
        assert_eq!(parsed.prev_wc_file.as_deref(), Some("app.ts.mine"));
        assert_eq!(parsed.cur_base_file.as_deref(), Some("app.ts.r42"));
        assert_eq!(parsed.prop_reject_file.as_deref(), Some("app.ts.prej"));
        assert!(parsed
            .tree_conflict_detail
            .as_deref()
            .unwrap_or("")
            .contains("operation: update"));
    }
}
