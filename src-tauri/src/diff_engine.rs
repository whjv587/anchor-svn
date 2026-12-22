use similar::{ChangeTag, TextDiff};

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
    if hunk.lines.len() > MAX_INTRALINE_HUNK_LINES {
        return;
    }

    let len = hunk.lines.len();
    let mut i = 0;
    while i < len {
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
        }
    }
}

fn compute_inline_segments(old_text: &str, new_text: &str) -> (Vec<InlineSegment>, Vec<InlineSegment>) {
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
}
