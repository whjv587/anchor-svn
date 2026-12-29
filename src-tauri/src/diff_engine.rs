use similar::{ChangeTag, DiffOp, TextDiff};

use crate::svn::models::{DiffFile, DiffHunk, DiffLine, DiffResult, InlineSegment};

const MAX_DIFF_BYTES: usize = 4 * 1024 * 1024;
const MAX_INTRALINE_HUNK_LINES: usize = 400;
const MAX_INTRALINE_LINE_CHARS: usize = 2000;

pub fn parse_unified_diff(raw: &str) -> DiffResult {
    let total_bytes = raw.len();
    let truncated = total_bytes > MAX_DIFF_BYTES;
    let slice = if truncated {
        let mut end = MAX_DIFF_BYTES;
        while !raw.is_char_boundary(end) && end > 0 {
            end -= 1;
        }
        &raw[..end]
    } else {
        raw
    };

    let mut files: Vec<DiffFile> = Vec::new();
    let mut current_file: Option<DiffFile> = None;
    let mut current_hunk: Option<DiffHunk> = None;
    let mut old_line: usize = 0;
    let mut new_line: usize = 0;
    let mut in_property_section = false;

    let finalize_hunk = |file: &mut Option<DiffFile>, hunk: &mut Option<DiffHunk>| {
        if let Some(mut h) = hunk.take() {
            apply_intraline_highlights(&mut h);
            if let Some(f) = file.as_mut() {
                f.hunks.push(h);
            }
        }
    };

    let finalize_file = |files: &mut Vec<DiffFile>,
                         file: &mut Option<DiffFile>,
                         hunk: &mut Option<DiffHunk>| {
        finalize_hunk(file, hunk);
        if let Some(f) = file.take() {
            files.push(f);
        }
    };

    for line in slice.lines() {
        if let Some(path) = line.strip_prefix("Index: ") {
            finalize_file(&mut files, &mut current_file, &mut current_hunk);
            in_property_section = false;
            current_file = Some(DiffFile {
                path: path.trim().to_string(),
                old_header: String::new(),
                new_header: String::new(),
                is_binary: false,
                is_property_only: false,
                additions: 0,
                deletions: 0,
                hunks: Vec::new(),
                raw_meta: Vec::new(),
            });
            continue;
        }

        if let Some(path) = line.strip_prefix("Property changes on: ") {
            if let Some(f) = current_file.as_mut() {
                if f.hunks.is_empty() && !f.is_binary {
                    f.is_property_only = true;
                }
                f.raw_meta.push(line.to_string());
            } else {
                current_file = Some(DiffFile {
                    path: path.trim().to_string(),
                    old_header: String::new(),
                    new_header: String::new(),
                    is_binary: false,
                    is_property_only: true,
                    additions: 0,
                    deletions: 0,
                    hunks: Vec::new(),
                    raw_meta: vec![line.to_string()],
                });
            }
            finalize_hunk(&mut current_file, &mut current_hunk);
            in_property_section = true;
            continue;
        }

        if line.starts_with("===================================================================") {
            continue;
        }

        if line.starts_with("Cannot display: file marked as a binary type")
            || line.starts_with("Binary files ")
        {
            if let Some(f) = current_file.as_mut() {
                f.is_binary = true;
                f.raw_meta.push(line.to_string());
            }
            continue;
        }

        if line.starts_with("--- ") && current_hunk.is_none() && !in_property_section {
            if current_file.is_none() {
                let raw_path = line[4..].split('\t').next().unwrap_or("").trim().to_string();
                current_file = Some(DiffFile {
                    path: raw_path,
                    old_header: line[4..].to_string(),
                    new_header: String::new(),
                    is_binary: false,
                    is_property_only: false,
                    additions: 0,
                    deletions: 0,
                    hunks: Vec::new(),
                    raw_meta: Vec::new(),
                });
            } else if let Some(f) = current_file.as_mut() {
                f.old_header = line[4..].to_string();
            }
            continue;
        }

        if line.starts_with("+++ ") && current_hunk.is_none() && !in_property_section {
            if let Some(f) = current_file.as_mut() {
                f.new_header = line[4..].to_string();
                if f.path.is_empty() {
                    f.path = line[4..].split('\t').next().unwrap_or("").trim().to_string();
                }
            }
            continue;
        }

        if line.starts_with("@@ ") {
            in_property_section = false;
            finalize_hunk(&mut current_file, &mut current_hunk);
            let (os, oc, ns, nc) = parse_hunk_header(line);
            old_line = os;
            new_line = ns;
            current_hunk = Some(DiffHunk {
                header: line.to_string(),
                old_start: os,
                old_count: oc,
                new_start: ns,
                new_count: nc,
                lines: Vec::new(),
            });
            continue;
        }

        if in_property_section {
            if let Some(f) = current_file.as_mut() {
                f.raw_meta.push(line.to_string());
            }
            continue;
        }

        if let Some(hunk) = current_hunk.as_mut() {
            if let Some(rest) = line.strip_prefix('+') {
                hunk.lines.push(DiffLine {
                    kind: "add".to_string(),
                    old_line_no: None,
                    new_line_no: Some(new_line),
                    content: rest.to_string(),
                    segments: Vec::new(),
                });
                new_line += 1;
                if let Some(f) = current_file.as_mut() {
                    f.additions += 1;
                }
            } else if let Some(rest) = line.strip_prefix('-') {
                hunk.lines.push(DiffLine {
                    kind: "delete".to_string(),
                    old_line_no: Some(old_line),
                    new_line_no: None,
                    content: rest.to_string(),
                    segments: Vec::new(),
                });
                old_line += 1;
                if let Some(f) = current_file.as_mut() {
                    f.deletions += 1;
                }
            } else if let Some(rest) = line.strip_prefix(' ') {
                hunk.lines.push(DiffLine {
                    kind: "context".to_string(),
                    old_line_no: Some(old_line),
                    new_line_no: Some(new_line),
                    content: rest.to_string(),
                    segments: Vec::new(),
                });
                old_line += 1;
                new_line += 1;
            } else if line.starts_with('\\') {
                hunk.lines.push(DiffLine {
                    kind: "meta".to_string(),
                    old_line_no: None,
                    new_line_no: None,
                    content: line.to_string(),
                    segments: Vec::new(),
                });
            }
        } else if let Some(f) = current_file.as_mut() {
            if !line.trim().is_empty() {
                f.raw_meta.push(line.to_string());
            }
        }
    }

    finalize_file(&mut files, &mut current_file, &mut current_hunk);

    DiffResult {
        files,
        truncated,
        total_bytes,
    }
}

fn parse_hunk_header(header: &str) -> (usize, usize, usize, usize) {
    // Format: @@ -1,4 +1,6 @@ optional context
    let inner = header
        .strip_prefix("@@ ")
        .and_then(|s| s.split(" @@").next())
        .unwrap_or("");
    let mut parts = inner.split_whitespace();
    let (os, oc) = parse_range(parts.next().unwrap_or("-0,0").trim_start_matches('-'));
    let (ns, nc) = parse_range(parts.next().unwrap_or("+0,0").trim_start_matches('+'));
    (os, oc, ns, nc)
}

fn parse_range(raw: &str) -> (usize, usize) {
    let mut it = raw.split(',');
    let start = it.next().and_then(|v| v.parse().ok()).unwrap_or(0);
    let count = it.next().and_then(|v| v.parse().ok()).unwrap_or(1);
    (start, count)
}

fn apply_intraline_highlights(hunk: &mut DiffHunk) {
    let len = hunk.lines.len();
    let mut i = 0;
    let mut highlighted_pairs = 0usize;
    while i < len && highlighted_pairs < MAX_INTRALINE_HUNK_LINES {
        if hunk.lines[i].kind != "delete" {
            i += 1;
            continue;
        }
        let del_start = i;
        while i < len && hunk.lines[i].kind == "delete" {
            i += 1;
        }
        let del_end = i;
        let add_start = i;
        while i < len && hunk.lines[i].kind == "add" {
            i += 1;
        }
        let add_end = i;

        let pair_count = (del_end - del_start).min(add_end - add_start);
        for offset in 0..pair_count {
            if highlighted_pairs >= MAX_INTRALINE_HUNK_LINES {
                break;
            }
            let old_text = hunk.lines[del_start + offset].content.clone();
            let new_text = hunk.lines[add_start + offset].content.clone();
            if old_text.chars().count() > MAX_INTRALINE_LINE_CHARS
                || new_text.chars().count() > MAX_INTRALINE_LINE_CHARS
            {
                continue;
            }
            let (old_segs, new_segs) = compute_inline_segments(&old_text, &new_text);
            hunk.lines[del_start + offset].segments = old_segs;
            hunk.lines[add_start + offset].segments = new_segs;
            highlighted_pairs += 1;
        }
    }
}

pub(crate) fn compute_inline_segments(old_text: &str, new_text: &str) -> (Vec<InlineSegment>, Vec<InlineSegment>) {
    let diff = TextDiff::from_words(old_text, new_text);
    let mut old_segs: Vec<InlineSegment> = Vec::new();
    let mut new_segs: Vec<InlineSegment> = Vec::new();

    for change in diff.iter_all_changes() {
        let val = change.value();
        match change.tag() {
            ChangeTag::Equal => {
                push_segment(&mut old_segs, val, false);
                push_segment(&mut new_segs, val, false);
            }
            ChangeTag::Delete => {
                push_segment(&mut old_segs, val, true);
            }
            ChangeTag::Insert => {
                push_segment(&mut new_segs, val, true);
            }
        }
    }

    (old_segs, new_segs)
}

fn push_segment(segs: &mut Vec<InlineSegment>, text: &str, emphasized: bool) {
    if text.is_empty() {
        return;
    }
    if let Some(last) = segs.last_mut() {
        if last.emphasized == emphasized {
            last.text.push_str(text);
            return;
        }
    }
    segs.push(InlineSegment {
        text: text.to_string(),
        emphasized,
    });
}

pub fn image_mime_type(path: &str) -> Option<&'static str> {
    let lower = path.to_lowercase();
    if lower.ends_with(".png") {
        Some("image/png")
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        Some("image/jpeg")
    } else if lower.ends_with(".gif") {
        Some("image/gif")
    } else if lower.ends_with(".webp") {
        Some("image/webp")
    } else if lower.ends_with(".svg") {
        Some("image/svg+xml")
    } else if lower.ends_with(".bmp") {
        Some("image/bmp")
    } else if lower.ends_with(".ico") {
        Some("image/x-icon")
    } else {
        None
    }
}

pub fn count_diff_stats(raw: &str) -> (usize, usize) {
    let mut additions = 0;
    let mut deletions = 0;
    for line in raw.lines() {
        if line.starts_with("+++") || line.starts_with("---") {
            continue;
        }
        if line.starts_with('+') {
            additions += 1;
        } else if line.starts_with('-') {
            deletions += 1;
        }
    }
    (additions, deletions)
}

/// Heuristic binary detection that avoids false positives on UTF-8/CJK text files.
pub fn is_likely_binary(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return false;
    }
    let sample_len = bytes.len().min(8192);
    let sample = &bytes[..sample_len];
    if sample.contains(&0) {
        return true;
    }

    let valid_utf8 = match std::str::from_utf8(sample) {
        Ok(_) => true,
        Err(e) => e.error_len().is_none() && e.valid_up_to() > 0,
    };

    let control_count = sample
        .iter()
        .filter(|&&b| b < 0x09 || (b > 0x0D && b < 0x20) || b == 0x7F)
        .count();

    if valid_utf8 {
        control_count * 20 > sample_len
    } else {
        let non_ascii = sample.iter().filter(|&&b| b >= 0x80).count();
        control_count * 10 > sample_len
            || (non_ascii * 10 > sample_len * 3 && control_count * 33 > sample_len)
    }
}

fn normalize_whitespace_key(line: &str) -> String {
    line.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn build_hunks_from_groups(
    groups: Vec<Vec<DiffOp>>,
    old_lines: &[&str],
    new_lines: &[&str],
) -> (Vec<DiffHunk>, usize, usize, usize, bool) {
    let mut hunks = Vec::new();
    let mut additions = 0usize;
    let mut deletions = 0usize;
    let mut total_bytes = 0usize;
    let mut truncated = false;

    for group in groups {
        if group.is_empty() {
            continue;
        }
        let old_start_0 = group[0].old_range().start;
        let new_start_0 = group[0].new_range().start;
        let old_end_0 = group[group.len() - 1].old_range().end;
        let new_end_0 = group[group.len() - 1].new_range().end;
        let old_count = old_end_0.saturating_sub(old_start_0);
        let new_count = new_end_0.saturating_sub(new_start_0);
        let old_start = if old_count == 0 {
            old_start_0
        } else {
            old_start_0 + 1
        };
        let new_start = if new_count == 0 {
            new_start_0
        } else {
            new_start_0 + 1
        };

        let header = format!("@@ -{},{} +{},{} @@", old_start, old_count, new_start, new_count);
        let mut lines = Vec::new();

        for op in group {
            match op {
                DiffOp::Equal {
                    old_index,
                    new_index,
                    len,
                } => {
                    for k in 0..len {
                        let content = new_lines
                            .get(new_index + k)
                            .copied()
                            .or_else(|| old_lines.get(old_index + k).copied())
                            .unwrap_or("");
                        total_bytes += content.len() + 2;
                        if total_bytes > MAX_DIFF_BYTES {
                            truncated = true;
                            break;
                        }
                        lines.push(DiffLine {
                            kind: "context".to_string(),
                            old_line_no: Some(old_index + k + 1),
                            new_line_no: Some(new_index + k + 1),
                            content: content.to_string(),
                            segments: Vec::new(),
                        });
                    }
                }
                DiffOp::Delete {
                    old_index,
                    old_len,
                    ..
                } => {
                    for k in 0..old_len {
                        let content = old_lines.get(old_index + k).copied().unwrap_or("");
                        total_bytes += content.len() + 2;
                        if total_bytes > MAX_DIFF_BYTES {
                            truncated = true;
                            break;
                        }
                        deletions += 1;
                        lines.push(DiffLine {
                            kind: "delete".to_string(),
                            old_line_no: Some(old_index + k + 1),
                            new_line_no: None,
                            content: content.to_string(),
                            segments: Vec::new(),
                        });
                    }
                }
                DiffOp::Insert {
                    new_index,
                    new_len,
                    ..
                } => {
                    for k in 0..new_len {
                        let content = new_lines.get(new_index + k).copied().unwrap_or("");
                        total_bytes += content.len() + 2;
                        if total_bytes > MAX_DIFF_BYTES {
                            truncated = true;
                            break;
                        }
                        additions += 1;
                        lines.push(DiffLine {
                            kind: "add".to_string(),
                            old_line_no: None,
                            new_line_no: Some(new_index + k + 1),
                            content: content.to_string(),
                            segments: Vec::new(),
                        });
                    }
                }
                DiffOp::Replace {
                    old_index,
                    old_len,
                    new_index,
                    new_len,
                } => {
                    for k in 0..old_len {
                        let content = old_lines.get(old_index + k).copied().unwrap_or("");
                        total_bytes += content.len() + 2;
                        if total_bytes > MAX_DIFF_BYTES {
                            truncated = true;
                            break;
                        }
                        deletions += 1;
                        lines.push(DiffLine {
                            kind: "delete".to_string(),
                            old_line_no: Some(old_index + k + 1),
                            new_line_no: None,
                            content: content.to_string(),
                            segments: Vec::new(),
                        });
                    }
                    if !truncated {
                        for k in 0..new_len {
                            let content = new_lines.get(new_index + k).copied().unwrap_or("");
                            total_bytes += content.len() + 2;
                            if total_bytes > MAX_DIFF_BYTES {
                                truncated = true;
                                break;
                            }
                            additions += 1;
                            lines.push(DiffLine {
                                kind: "add".to_string(),
                                old_line_no: None,
                                new_line_no: Some(new_index + k + 1),
                                content: content.to_string(),
                                segments: Vec::new(),
                            });
                        }
                    }
                }
            }
            if truncated {
                break;
            }
        }

        if !lines.is_empty() {
            let mut hunk = DiffHunk {
                header,
                old_start,
                old_count,
                new_start,
                new_count,
                lines,
            };
            apply_intraline_highlights(&mut hunk);
            hunks.push(hunk);
        }
        if truncated {
            break;
        }
    }

    (hunks, additions, deletions, total_bytes, truncated)
}

/// Computes a structured `DiffResult` with hunks and intraline word highlights directly from two
/// in-memory text buffers (e.g. `svn cat -r REV` output vs. current working copy file).
/// When `full_context` is true, returns the entire file from line 1 to EOF whenever there is at least one change.
pub fn diff_text_buffers(
    path: &str,
    old_text: &str,
    new_text: &str,
    old_header: &str,
    new_header: &str,
    ignore_whitespace: bool,
    full_context: bool,
) -> DiffResult {
    let old_lines: Vec<&str> = old_text
        .lines()
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    let new_lines: Vec<&str> = new_text
        .lines()
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();

    let collect_groups = |ops: &[DiffOp], grouped: Vec<Vec<DiffOp>>| -> Vec<Vec<DiffOp>> {
        if !full_context {
            return grouped;
        }
        let has_change = ops.iter().any(|op| !matches!(op, DiffOp::Equal { .. }));
        if !has_change {
            Vec::new()
        } else {
            vec![ops.to_vec()]
        }
    };

    let (hunks, additions, deletions, total_bytes, truncated) = if ignore_whitespace {
        let old_keys: Vec<String> = old_lines
            .iter()
            .map(|l| normalize_whitespace_key(l))
            .collect();
        let new_keys: Vec<String> = new_lines
            .iter()
            .map(|l| normalize_whitespace_key(l))
            .collect();
        let old_key_refs: Vec<&str> = old_keys.iter().map(|s| s.as_str()).collect();
        let new_key_refs: Vec<&str> = new_keys.iter().map(|s| s.as_str()).collect();
        let diff = TextDiff::from_slices(&old_key_refs, &new_key_refs);
        let groups = collect_groups(diff.ops(), diff.grouped_ops(3));
        build_hunks_from_groups(groups, &old_lines, &new_lines)
    } else {
        let diff = TextDiff::from_slices(&old_lines, &new_lines);
        let groups = collect_groups(diff.ops(), diff.grouped_ops(3));
        build_hunks_from_groups(groups, &old_lines, &new_lines)
    };

    if hunks.is_empty() {
        return DiffResult {
            files: Vec::new(),
            truncated: false,
            total_bytes: 0,
        };
    }

    DiffResult {
        files: vec![DiffFile {
            path: path.to_string(),
            old_header: old_header.to_string(),
            new_header: new_header.to_string(),
            is_binary: false,
            is_property_only: false,
            additions,
            deletions,
            hunks,
            raw_meta: Vec::new(),
        }],
        truncated,
        total_bytes,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_diff_with_intraline_highlights() {
        let raw = r#"Index: src/main.rs
===================================================================
--- src/main.rs	(revision 1)
+++ src/main.rs	(working copy)
@@ -1,3 +1,3 @@
 fn main() {
-    println!("hello world");
+    println!("hello svn 1.15");
 }
"#;
        let res = parse_unified_diff(raw);
        assert_eq!(res.files.len(), 1);
        assert_eq!(res.files[0].path, "src/main.rs");
        assert_eq!(res.files[0].additions, 1);
        assert_eq!(res.files[0].deletions, 1);
        let hunk = &res.files[0].hunks[0];
        assert_eq!(hunk.lines.len(), 4);
        assert!(hunk.lines[1].segments.iter().any(|s| s.emphasized && s.text.contains("world")));
        assert!(hunk.lines[2].segments.iter().any(|s| s.emphasized && s.text.contains("svn")));
    }

    #[test]
    fn detects_binary_diff() {
        let raw = r#"Index: logo.png
===================================================================
Cannot display: file marked as a binary type.
svn:mime-type = application/octet-stream
"#;
        let res = parse_unified_diff(raw);
        assert_eq!(res.files.len(), 1);
        assert!(res.files[0].is_binary);
    }

    #[test]
    fn detects_image_extensions() {
        assert_eq!(image_mime_type("assets/icon.PNG"), Some("image/png"));
        assert_eq!(image_mime_type("docs/a.svg"), Some("image/svg+xml"));
        assert_eq!(image_mime_type("src/main.rs"), None);
    }

    #[test]
    fn diffs_two_text_buffers_with_hunks_and_intraline() {
        let old = "fn main() {\n    println!(\"hello world\");\n}\n";
        let new = "fn main() {\n    println!(\"hello anchor\");\n    return;\n}\n";
        let res = diff_text_buffers(
            "src/main.rs",
            old,
            new,
            "src/main.rs (r10)",
            "src/main.rs (working copy)",
            false,
            false,
        );
        assert_eq!(res.files.len(), 1);
        let f = &res.files[0];
        assert_eq!(f.path, "src/main.rs");
        assert_eq!(f.deletions, 1);
        assert_eq!(f.additions, 2);
        assert_eq!(f.hunks.len(), 1);
        assert!(f.hunks[0]
            .lines
            .iter()
            .any(|l| l.kind == "delete" && l.segments.iter().any(|s| s.emphasized && s.text.contains("world"))));
        assert!(f.hunks[0]
            .lines
            .iter()
            .any(|l| l.kind == "add" && l.segments.iter().any(|s| s.emphasized && s.text.contains("anchor"))));
    }

    #[test]
    fn diffs_text_buffers_ignoring_whitespace() {
        let old = "let a = 1;\n    let b = 2;\n";
        let new = "let   a = 1;\n  let b   = 2;\n";
        let normal = diff_text_buffers("a.rs", old, new, "r1", "wc", false, false);
        assert_eq!(normal.files.len(), 1);
        let ignored = diff_text_buffers("a.rs", old, new, "r1", "wc", true, false);
        assert!(ignored.files.is_empty());
    }

    #[test]
    fn diffs_identical_buffers_returns_empty_files() {
        let text = "line 1\nline 2\n";
        let res = diff_text_buffers("a.txt", text, text, "r5", "wc", false, true);
        assert!(res.files.is_empty());
        assert!(!res.truncated);
    }

    #[test]
    fn full_context_diff_includes_entire_file_and_preserves_intraline_highlights() {
        let mut old_lines: Vec<String> = (1..=500).map(|i| format!("line {}", i)).collect();
        let mut new_lines = old_lines.clone();
        old_lines[250] = "let status = \"old_value\";".to_string();
        new_lines[250] = "let status = \"new_value\";".to_string();
        let old = old_lines.join("\n");
        let new = new_lines.join("\n");

        let compact = diff_text_buffers("big.rs", &old, &new, "r1", "wc", false, false);
        assert_eq!(compact.files.len(), 1);
        assert!(compact.files[0].hunks[0].lines.len() < 20);

        let full = diff_text_buffers("big.rs", &old, &new, "r1", "wc", false, true);
        assert_eq!(full.files.len(), 1);
        assert_eq!(full.files[0].hunks.len(), 1);
        assert_eq!(full.files[0].hunks[0].lines.len(), 501);
        assert_eq!(full.files[0].hunks[0].lines[0].content, "line 1");
        assert_eq!(full.files[0].hunks[0].lines.last().unwrap().content, "line 500");
        assert!(full.files[0].hunks[0]
            .lines
            .iter()
            .any(|l| l.kind == "delete" && l.segments.iter().any(|s| s.emphasized && s.text.contains("old_value"))));
    }

    #[test]
    fn detects_binary_vs_utf8_text_bytes() {
        assert!(!is_likely_binary("你好，AnchorSVN 🚀\nfn main() {}\n".as_bytes()));
        assert!(!is_likely_binary(b""));
        assert!(is_likely_binary(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00]));
    }
}
