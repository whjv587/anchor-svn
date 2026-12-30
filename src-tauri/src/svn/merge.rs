//! Pure helpers for `svn merge`: revision-range parsing, argument building and output parsing.

use std::path::Path;

use crate::error::SvnError;
use crate::svn::models::{MergeChange, MergeInfoRev, MergeOptions, UpdateResult};

const HEAD: u64 = u64::MAX;

fn invalid(message: impl Into<String>) -> SvnError {
    SvnError::CommandFailed {
        code: None,
        stderr: message.into(),
        command: "svn merge".to_string(),
    }
}

/// An `svn merge -r from:to` pair. `from > to` undoes the revisions in between.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MergeRange {
    pub from: u64,
    pub to: u64,
}

impl MergeRange {
    fn is_reverse(&self) -> bool {
        self.from > self.to
    }

    fn flipped(self) -> Self {
        Self {
            from: self.to,
            to: self.from,
        }
    }

    pub fn to_arg(self) -> String {
        let show = |r: u64| {
            if r == HEAD {
                "HEAD".to_string()
            } else {
                r.to_string()
            }
        };
        format!("{}:{}", show(self.from), show(self.to))
    }
}

fn parse_rev_token(raw: &str) -> Option<u64> {
    let t = raw.trim();
    if t.eq_ignore_ascii_case("HEAD") {
        return Some(HEAD);
    }
    let digits = t.strip_prefix(['r', 'R']).unwrap_or(t);
    if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    digits.parse::<u64>().ok().filter(|n| *n >= 1 && *n < HEAD)
}

/// Parses TortoiseSVN-style revision lists: `4-7, 9, 15-HEAD`. Both ends are inclusive;
/// `-12` and `15-10` mean "undo". `10:15` is rejected because `-r 10:15` would skip r10.
///
/// Ranges are sorted and adjacent ones joined, since svn applies them in the order given and
/// stops at the first range that conflicts.
pub fn parse_merge_ranges(raw: &str, reverse: bool) -> Result<Vec<MergeRange>, SvnError> {
    let mut ranges = Vec::new();
    for token in raw.split([',', ';', '，', '；']) {
        let token: String = token.chars().filter(|c| !c.is_whitespace()).collect();
        if token.is_empty() {
            continue;
        }
        let bad = || {
            invalid(format!(
                "Invalid revision range '{}'. Use a list such as 4-7,9,15-HEAD",
                token
            ))
        };
        let (negated, body) = match token.strip_prefix('-') {
            Some(rest) => (true, rest),
            None => (false, token.as_str()),
        };
        let (a, b) = match body.split_once('-') {
            Some((a, b)) => (
                parse_rev_token(a).ok_or_else(bad)?,
                parse_rev_token(b).ok_or_else(bad)?,
            ),
            None => {
                let r = parse_rev_token(body).ok_or_else(bad)?;
                if r == HEAD {
                    return Err(bad());
                }
                (r, r)
            }
        };
        if a.min(b) == HEAD {
            return Err(bad());
        }
        let mut range = MergeRange {
            from: a.min(b) - 1,
            to: a.max(b),
        };
        if (a > b) != negated {
            range = range.flipped();
        }
        if reverse {
            range = range.flipped();
        }
        ranges.push(range);
    }
    if ranges.is_empty() {
        return Err(invalid("No revisions selected to merge"));
    }

    if ranges.iter().all(|r| !r.is_reverse()) {
        ranges.sort_by_key(|r| (r.from, r.to));
    } else if ranges.iter().all(|r| r.is_reverse()) {
        ranges.sort_by_key(|r| std::cmp::Reverse((r.from, r.to)));
    } else {
        return Ok(ranges);
    }

    let mut joined: Vec<MergeRange> = Vec::new();
    for r in ranges {
        match joined.last_mut() {
            Some(prev) if !r.is_reverse() && r.from <= prev.to => prev.to = prev.to.max(r.to),
            Some(prev) if r.is_reverse() && r.from >= prev.to => prev.to = prev.to.min(r.to),
            _ => joined.push(r),
        }
    }
    Ok(joined)
}

/// `svn` reads the text after the last `@` as a peg revision, so a name such as
/// `branches/v1@beta` needs an explicit one.
pub fn with_peg(target: &str) -> String {
    let t = target.trim();
    let Some((_, tail)) = t.rsplit_once('@') else {
        return t.to_string();
    };
    if tail.is_empty() || parse_rev_token(tail).is_some() {
        t.to_string()
    } else {
        format!("{}@", t)
    }
}

/// Local paths never carry a revision, so any `@` in them (`icon@2x.png`) belongs to the name.
///
/// Not for arguments svn takes literally: the target of `svn move`, `checkout` and `import`, the
/// working copy given to `switch` and `relocate`, and paths for `svn diff` without `-r`/`-c`.
pub fn escape_local_path(path: &str) -> String {
    if path.contains('@') {
        format!("{}@", path)
    } else {
        path.to_string()
    }
}

/// Makes a URL or local path safe to pass where svn accepts a peg revision.
pub fn svn_target(target: &str) -> String {
    if target.contains("://") {
        with_peg(target)
    } else {
        escape_local_path(target)
    }
}

/// A URL that is about to be created or deleted; `@12` at its end is part of the name.
pub fn new_url(url: &str) -> String {
    let t = url.trim();
    if t.contains('@') && !t.ends_with('@') {
        format!("{}@", t)
    } else {
        t.to_string()
    }
}

fn required<'a>(value: &'a Option<String>, what: &str) -> Result<&'a str, SvnError> {
    value
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| invalid(format!("Missing {}", what)))
}

fn tree_side(url: &Option<String>, rev: &Option<String>, what: &str) -> Result<String, SvnError> {
    let url = required(url, what)?;
    let rev = rev.as_deref().map(str::trim).filter(|r| !r.is_empty());
    let rev = match rev {
        None => "HEAD".to_string(),
        Some(r) => match parse_rev_token(r) {
            Some(HEAD) => "HEAD".to_string(),
            Some(n) => n.to_string(),
            None => return Err(invalid(format!("Invalid revision '{}'", r))),
        },
    };
    Ok(format!("{}@{}", url, rev))
}

pub fn build_merge_args(options: &MergeOptions) -> Result<Vec<String>, SvnError> {
    let mut args = vec!["merge".to_string()];
    let is_range = options.mode == "range";
    let is_two_tree = options.mode == "two-tree";

    if options.dry_run {
        args.push("--dry-run".to_string());
    }
    if options.record_only {
        args.push("--record-only".to_string());
    }
    // svn refuses an automatic merge that ignores mergeinfo (E200004).
    if options.ignore_ancestry && (is_range || is_two_tree) && !options.record_only {
        args.push("--ignore-ancestry".to_string());
    }
    if options.force {
        args.push("--force".to_string());
    }
    if options.allow_mixed_revisions {
        args.push("--allow-mixed-revisions".to_string());
    }
    if let Some(depth) = options.depth.as_deref().map(str::trim) {
        match depth {
            "" => {}
            "infinity" | "immediates" | "files" | "empty" => {
                args.push("--depth".to_string());
                args.push(depth.to_string());
            }
            other => return Err(invalid(format!("Invalid merge depth '{}'", other))),
        }
    }

    let mut extensions: Vec<&str> = Vec::new();
    match options.whitespace.as_deref().map(str::trim) {
        Some("all") => extensions.push("-w"),
        Some("change") => extensions.push("-b"),
        _ => {}
    }
    if options.ignore_eol {
        extensions.push("--ignore-eol-style");
    }
    if !extensions.is_empty() {
        args.push("-x".to_string());
        args.push(extensions.join(" "));
    }

    let accept = options
        .accept
        .as_deref()
        .map(str::trim)
        .filter(|a| !a.is_empty())
        .unwrap_or("postpone");
    args.push("--accept".to_string());
    args.push(accept.to_string());

    if is_two_tree {
        args.push(tree_side(&options.url1, &options.rev1, "start URL")?);
        args.push(tree_side(&options.url2, &options.rev2, "end URL")?);
    } else {
        let source = required(&options.source_url, "source URL")?;
        if is_range {
            let raw = options.source_rev_range.as_deref().unwrap_or("");
            for range in parse_merge_ranges(raw, options.reverse)? {
                args.push("-r".to_string());
                args.push(range.to_arg());
            }
        }
        args.push(with_peg(source));
    }
    args.push(escape_local_path(&options.wc_path));
    Ok(args)
}

fn last_quoted(line: &str) -> Option<&str> {
    let end = line.rfind('\'')?;
    let start = line[..end].rfind('\'')?;
    Some(&line[start + 1..end])
}

fn relative_to_wc(raw: &str, wc_path: &str) -> String {
    let rel = Path::new(raw)
        .strip_prefix(wc_path)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| raw.to_string())
        .replace('\\', "/");
    if rel.is_empty() {
        ".".to_string()
    } else {
        rel
    }
}

/// Parses the per-path notifications printed by `svn merge`. A path touched by several
/// revision ranges is reported once.
pub fn parse_merge_output(stdout: &str, wc_path: &str) -> Vec<MergeChange> {
    let mut changes: Vec<MergeChange> = Vec::new();
    let mut in_mergeinfo = false;

    for raw_line in stdout.split('\n') {
        // svn redraws "Checking r7..." progress in place with carriage returns.
        let line = raw_line.trim_end_matches('\r');
        let line = line.rsplit('\r').next().unwrap_or(line);

        if line.starts_with("--- ") {
            in_mergeinfo =
                line.starts_with("--- Recording") || line.starts_with("--- Eliding");
            continue;
        }
        if line.starts_with("Summary of conflicts") {
            break;
        }
        if line.starts_with("Skipped ") {
            if let Some(path) = last_quoted(line) {
                record(
                    &mut changes,
                    MergeChange {
                        path: relative_to_wc(path, wc_path),
                        action: "skipped".to_string(),
                        text_conflict: false,
                        prop_conflict: false,
                        tree_conflict: false,
                        props_changed: false,
                    },
                );
            }
            continue;
        }

        let cols = line.as_bytes();
        if cols.len() < 6
            || !b" UADGCRE".contains(&cols[0])
            || !b" UADGC".contains(&cols[1])
            || !b" BK".contains(&cols[2])
            || !b" C".contains(&cols[3])
            || cols[4] != b' '
            || cols[5] == b' '
            || cols[..4].iter().all(|c| *c == b' ')
        {
            continue;
        }
        let text_conflict = cols[0] == b'C';
        let prop_conflict = cols[1] == b'C';
        let tree_conflict = cols[3] == b'C';
        let action = if text_conflict || prop_conflict || tree_conflict {
            "conflicted"
        } else {
            match cols[0] {
                b'A' => "added",
                b'D' => "deleted",
                b'R' => "replaced",
                b'G' => "merged",
                b'U' => "updated",
                b'E' => "existed",
                _ if in_mergeinfo => "mergeinfo",
                _ => "props",
            }
        };
        record(
            &mut changes,
            MergeChange {
                path: relative_to_wc(&line[5..], wc_path),
                action: action.to_string(),
                text_conflict,
                prop_conflict,
                tree_conflict,
                props_changed: cols[1] != b' ',
            },
        );
    }
    changes
}

/// Summarizes `svn update` / `svn switch`, which exit with 0 even when files conflict.
pub fn parse_update_output(stdout: String, stderr: String, wc_path: &str) -> UpdateResult {
    let changes = parse_merge_output(&stdout, wc_path);
    let revision = stdout.lines().rev().find_map(|line| {
        let line = line.trim();
        ["Updated to revision ", "At revision "]
            .iter()
            .find_map(|prefix| line.strip_prefix(prefix)?.trim_end_matches('.').parse().ok())
    });
    let count = |action: &str| changes.iter().filter(|c| c.action == action).count();
    UpdateResult {
        conflicts: count("conflicted"),
        skipped: count("skipped"),
        revision,
        changes,
        stdout,
        stderr,
    }
}

fn record(changes: &mut Vec<MergeChange>, next: MergeChange) {
    let Some(prev) = changes.iter_mut().find(|c| c.path == next.path) else {
        changes.push(next);
        return;
    };
    prev.text_conflict |= next.text_conflict;
    prev.prop_conflict |= next.prop_conflict;
    prev.tree_conflict |= next.tree_conflict;
    prev.props_changed |= next.props_changed;
    let keep_previous = prev.action == "conflicted"
        || matches!(next.action.as_str(), "mergeinfo" | "props")
            && prev.action != "mergeinfo"
        || prev.action == "added" && matches!(next.action.as_str(), "updated" | "merged");
    if !keep_previous {
        prev.action = next.action;
    }
}

/// Parses `svn mergeinfo --show-revs` output; `r12*` marks a partially merged revision.
pub fn parse_mergeinfo_revs(stdout: &str) -> Vec<MergeInfoRev> {
    stdout
        .lines()
        .filter_map(|line| {
            let t = line.trim();
            let (body, partial) = match t.strip_suffix('*') {
                Some(b) => (b, true),
                None => (t, false),
            };
            let revision = body.strip_prefix('r')?.parse::<i64>().ok()?;
            Some(MergeInfoRev { revision, partial })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ranges(raw: &str, reverse: bool) -> Vec<String> {
        parse_merge_ranges(raw, reverse)
            .unwrap()
            .into_iter()
            .map(|r| r.to_arg())
            .collect()
    }

    #[test]
    fn parses_tortoise_style_ranges() {
        assert_eq!(ranges("12", false), ["11:12"]);
        assert_eq!(ranges("r4-r7, 9, 15-HEAD", false), ["3:7", "8:9", "14:HEAD"]);
        assert_eq!(ranges("4-7，9", false), ["3:7", "8:9"]);
        assert_eq!(ranges("1", false), ["0:1"]);
    }

    #[test]
    fn sorts_and_joins_ranges() {
        assert_eq!(ranges("7,4", false), ["3:4", "6:7"]);
        assert_eq!(ranges("6,5,4,9", false), ["3:6", "8:9"]);
        assert_eq!(ranges("4,5,9", true), ["9:8", "5:3"]);
        assert_eq!(ranges("4-9,6", false), ["3:9"]);
    }

    #[test]
    fn parses_reverse_ranges() {
        assert_eq!(ranges("-12", false), ["12:11"]);
        assert_eq!(ranges("12", true), ["12:11"]);
        assert_eq!(ranges("-12", true), ["11:12"]);
        assert_eq!(ranges("15-10", false), ["15:9"]);
        assert_eq!(ranges("10-HEAD", true), ["HEAD:9"]);
    }

    #[test]
    fn rejects_ambiguous_or_invalid_ranges() {
        for raw in ["", " , ", "10:15", "abc", "0", "HEAD", "HEAD-HEAD", "4-", "--force"] {
            assert!(parse_merge_ranges(raw, false).is_err(), "accepted {raw:?}");
        }
    }

    #[test]
    fn protects_at_signs_in_targets() {
        assert_eq!(with_peg("file:///r/branches/dev"), "file:///r/branches/dev");
        assert_eq!(with_peg("file:///r/branches/v1@beta"), "file:///r/branches/v1@beta@");
        assert_eq!(with_peg("file:///r/branches/dev@12"), "file:///r/branches/dev@12");
    }

    fn options(mode: &str) -> MergeOptions {
        MergeOptions {
            wc_path: "/wc".into(),
            mode: mode.into(),
            source_url: Some("file:///r/branches/dev".into()),
            ..Default::default()
        }
    }

    #[test]
    fn builds_automatic_merge_without_ignore_ancestry() {
        let args = build_merge_args(&MergeOptions {
            ignore_ancestry: true,
            ..options("reintegrate")
        })
        .unwrap();
        assert_eq!(
            args,
            ["merge", "--accept", "postpone", "file:///r/branches/dev", "/wc"]
        );
    }

    #[test]
    fn builds_range_merge_with_all_options() {
        let args = build_merge_args(&MergeOptions {
            source_rev_range: Some("7,4".into()),
            dry_run: true,
            ignore_ancestry: true,
            force: true,
            allow_mixed_revisions: true,
            depth: Some("files".into()),
            whitespace: Some("all".into()),
            ignore_eol: true,
            accept: Some("theirs-conflict".into()),
            ..options("range")
        })
        .unwrap();
        assert_eq!(
            args.join(" "),
            "merge --dry-run --ignore-ancestry --force --allow-mixed-revisions --depth files \
             -x -w --ignore-eol-style --accept theirs-conflict -r 3:4 -r 6:7 \
             file:///r/branches/dev /wc"
        );
    }

    #[test]
    fn range_merge_requires_revisions() {
        assert!(build_merge_args(&options("range")).is_err());
    }

    #[test]
    fn parses_merge_notifications() {
        let out = "--- Merging r3 through r8 into '.':\n   C d\nC    f.txt\nU    g.txt\nA    dir/新 文件.txt\nSkipped missing target: 'gone.txt'\n--- Merging r9 into '.':\nU    f.txt\nU    dir/新 文件.txt\n--- Recording mergeinfo for merge of r3 through r9 into '.':\n U   .\nSearching tree conflict details for 'd' in repository:\n\rChecking r7...\rChecking r6... done\nSummary of conflicts:\n  Text conflicts: 1\n";
        let got: Vec<(String, String)> = parse_merge_output(out, "/wc")
            .into_iter()
            .map(|c| (c.path, c.action))
            .collect();
        let want = [
            ("d", "conflicted"),
            ("f.txt", "conflicted"),
            ("g.txt", "updated"),
            ("dir/新 文件.txt", "added"),
            ("gone.txt", "skipped"),
            (".", "mergeinfo"),
        ];
        assert_eq!(got.len(), want.len());
        for ((p, a), (wp, wa)) in got.iter().zip(want) {
            assert_eq!((p.as_str(), a.as_str()), (wp, wa));
        }
    }

    #[test]
    fn strips_absolute_wc_prefix() {
        let got = parse_merge_output("U    /tmp/wc/a/b.txt\n U   /tmp/wc\n", "/tmp/wc");
        assert_eq!(got[0].path, "a/b.txt");
        assert_eq!(got[1].path, ".");
        assert_eq!(got[1].action, "props");
    }

    #[test]
    fn parses_mergeinfo_revisions() {
        let revs = parse_mergeinfo_revs("r4\nr12*\n\nnoise\n");
        assert_eq!(revs.len(), 2);
        assert_eq!((revs[0].revision, revs[0].partial), (4, false));
        assert_eq!((revs[1].revision, revs[1].partial), (12, true));
    }
}
