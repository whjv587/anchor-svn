use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use anchor_svn_lib::svn::client::SvnClient;
use anchor_svn_lib::svn::discovery::discover_svn_binary;
use anchor_svn_lib::svn::models::{CheckoutOptions, MergeOptions};
use anchor_svn_lib::svn::runner::SvnRunner;
use tempfile::TempDir;

/// A repository with `trunk` and one branch, each checked out into its own working copy.
struct Fixture {
    _tmp: TempDir,
    client: SvnClient,
    trunk_url: String,
    branch_url: String,
    trunk: PathBuf,
    branch: PathBuf,
}

fn s(p: &std::path::Path) -> String {
    p.to_string_lossy().to_string()
}

impl Fixture {
    async fn new(branch_name: &str) -> Self {
        let (bin, source) = discover_svn_binary(None).expect("svn should be installed");
        let runner = SvnRunner::new(bin, None, Arc::new(Mutex::new(HashMap::new())));
        let client = SvnClient::with_source(runner, source).unwrap();

        let tmp = TempDir::new().unwrap();
        let repo = client.create_local_repo(&s(&tmp.path().join("repo"))).unwrap();
        let trunk_url = format!("{repo}/trunk");
        let branch_url = format!("{repo}/branches/{branch_name}");
        client.remote_mkdir(&trunk_url, "trunk", true, None).await.unwrap();

        let f = Self {
            trunk: tmp.path().join("trunk"),
            branch: tmp.path().join("branch"),
            _tmp: tmp,
            client,
            trunk_url,
            branch_url,
        };
        f.checkout(&f.trunk_url, &f.trunk).await;
        std::fs::create_dir(f.trunk.join("d")).unwrap();
        std::fs::write(f.trunk.join("d/h.txt"), "1\n").unwrap();
        std::fs::write(f.trunk.join("a.txt"), "1\n2\n3\n").unwrap();
        std::fs::write(f.trunk.join("b.txt"), "x\n").unwrap();
        f.client
            .add(&s(&f.trunk), &["d".into(), "a.txt".into(), "b.txt".into()], false, false)
            .await
            .unwrap();
        f.commit(&f.trunk, "base").await;
        let peg_safe = format!("{}@", f.branch_url);
        f.client
            .copy_path(&f.trunk_url, &peg_safe, "branch", None, true, None)
            .await
            .unwrap();
        f.checkout(&peg_safe, &f.branch).await;
        f.update(&f.trunk).await;
        f
    }

    async fn checkout(&self, url: &str, dir: &std::path::Path) {
        self.client
            .checkout(
                &CheckoutOptions {
                    url: url.into(),
                    target_dir: s(dir),
                    revision: None,
                    depth: None,
                    ignore_externals: false,
                    store_pristine: None,
                    compatible_version: None,
                    auth: None,
                },
                None,
            )
            .await
            .unwrap();
    }

    async fn commit(&self, wc: &std::path::Path, message: &str) {
        self.client
            .commit(&s(wc), &[], message, false, None, None, None)
            .await
            .unwrap();
    }

    async fn write_and_commit(&self, wc: &std::path::Path, file: &str, text: &str) {
        std::fs::write(wc.join(file), text).unwrap();
        self.commit(wc, &format!("edit {file}")).await;
    }

    async fn update(&self, wc: &std::path::Path) {
        self.client
            .update(&s(wc), &[], None, None, false, None, None)
            .await
            .unwrap();
    }

    fn options(&self, mode: &str) -> MergeOptions {
        MergeOptions {
            wc_path: s(&self.trunk),
            mode: mode.into(),
            source_url: Some(self.branch_url.clone()),
            ..Default::default()
        }
    }

    async fn changed_paths(&self) -> Vec<String> {
        self.client
            .status(&s(&self.trunk), false, false, false, None)
            .await
            .unwrap()
            .into_iter()
            .map(|e| e.rel_path)
            .collect()
    }

    async fn eligible(&self) -> Vec<i64> {
        self.client
            .mergeinfo(&self.branch_url, &s(&self.trunk), None)
            .await
            .unwrap()
            .eligible
            .into_iter()
            .map(|r| r.revision)
            .collect()
    }
}

#[tokio::test]
async fn committing_selected_paths_keeps_merge_history() {
    let f = Fixture::new("dev").await;
    f.write_and_commit(&f.branch, "a.txt", "1\nDEV\n3\n").await;
    assert_eq!(f.eligible().await, [4]);

    let res = f.client.merge(&f.options("reintegrate"), None).await.unwrap();
    assert!(res.conflicts.is_empty() && !res.interrupted);
    assert!(res.changes.iter().any(|c| c.path == "a.txt" && c.action == "updated"));
    assert!(res.changes.iter().any(|c| c.path == "." && c.action == "mergeinfo"));

    // The root carries svn:mergeinfo and must be offered for commit like any other change.
    std::fs::write(f.trunk.join("b.txt"), "unrelated\n").unwrap();
    assert_eq!(f.changed_paths().await, [".", "a.txt", "b.txt"]);

    f.client
        .commit(
            &s(&f.trunk),
            &[".".into(), "a.txt".into()],
            "merge dev",
            false,
            None,
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(f.changed_paths().await, ["b.txt"], "unselected file must stay local");

    f.client.revert(&s(&f.trunk), &["b.txt".into()], true, None).await.unwrap();
    f.update(&f.trunk).await;
    assert!(f.eligible().await.is_empty(), "merge must be recorded in the repository");
}

#[tokio::test]
async fn commits_added_directory_next_to_root_when_something_is_left_out() {
    let f = Fixture::new("dev").await;
    let wc = s(&f.trunk);
    f.client.propset(&wc, "note", "v").await.unwrap();
    std::fs::create_dir_all(f.trunk.join("new/sub")).unwrap();
    std::fs::write(f.trunk.join("new/sub/n.txt"), "n\n").unwrap();
    f.client.add(&wc, &["new".into()], false, false).await.unwrap();
    std::fs::write(f.trunk.join("b.txt"), "local\n").unwrap();
    f.client
        .commit(&wc, &[".".into(), "new".into()], "msg", false, None, None, None)
        .await
        .unwrap();
    assert_eq!(f.changed_paths().await, ["b.txt"]);
}

#[tokio::test]
async fn reverting_root_leaves_other_files_alone() {
    let f = Fixture::new("dev").await;
    let wc = s(&f.trunk);
    f.client.propset(&wc, "note", "v").await.unwrap();
    std::fs::write(f.trunk.join("a.txt"), "keep me\n").unwrap();
    std::fs::write(f.trunk.join("b.txt"), "drop me\n").unwrap();

    let patch = f
        .client
        .raw_diff_text(&wc, &[".".into(), "b.txt".into()], None)
        .await
        .unwrap();
    assert!(patch.contains("Added: note") && patch.contains("drop me"));
    assert!(!patch.contains("keep me"));
    let root_only = f.client.diff_working(&wc, &[".".into()], false, false, None).await.unwrap();
    assert_eq!(root_only.files.len(), 1);
    assert!(root_only.files[0].is_property_only);

    f.client
        .revert(&wc, &[".".into(), "b.txt".into()], true, None)
        .await
        .unwrap();
    assert_eq!(f.changed_paths().await, ["a.txt"]);
}

#[tokio::test]
async fn preflight_reports_mixed_revisions_and_local_changes() {
    let f = Fixture::new("dev").await;
    f.write_and_commit(&f.branch, "a.txt", "1\nDEV\n3\n").await;
    f.write_and_commit(&f.trunk, "b.txt", "y\n").await;
    std::fs::write(f.trunk.join("b.txt"), "z\n").unwrap();

    let wc = s(&f.trunk);
    let pre = f.client.merge_preflight(&wc, None).await.unwrap();
    assert!(pre.mixed_revisions && pre.behind_head);
    assert_eq!((pre.modified_count, pre.conflicted_count), (1, 0));
    assert_eq!(pre.wc_url, f.trunk_url);
    assert!(f.client.merge(&f.options("reintegrate"), None).await.is_err());

    f.update(&f.trunk).await;
    let pre = f.client.merge_preflight(&wc, None).await.unwrap();
    assert!(!pre.mixed_revisions && !pre.behind_head);
    f.client.merge(&f.options("reintegrate"), None).await.unwrap();
}

#[tokio::test]
async fn interrupted_merge_reports_conflicts_and_can_be_resumed() {
    let f = Fixture::new("dev").await;
    f.write_and_commit(&f.branch, "a.txt", "1\nDEV\n3\n").await; // r4
    f.write_and_commit(&f.branch, "d/h.txt", "2\n").await; // r5
    f.write_and_commit(&f.branch, "b.txt", "dev\n").await; // r6
    f.write_and_commit(&f.trunk, "a.txt", "1\nTRUNK\n3\n").await; // r7
    f.update(&f.trunk).await;

    let opts = MergeOptions {
        source_rev_range: Some("6,4".into()),
        ..f.options("range")
    };
    let preview = f
        .client
        .merge(&MergeOptions { dry_run: true, ..opts.clone() }, None)
        .await
        .unwrap();
    assert!(preview.interrupted);
    assert_eq!(preview.conflicts, ["a.txt"]);
    assert!(f.changed_paths().await.is_empty(), "dry run must not touch files");

    let res = f.client.merge(&opts, None).await.unwrap();
    assert!(res.interrupted);
    assert_eq!(res.conflicts, ["a.txt"]);

    let wc = s(&f.trunk);
    f.client.resolve(&wc, &["a.txt".into()], "theirs-full", None).await.unwrap();
    let res = f.client.merge(&opts, None).await.unwrap();
    assert!(!res.interrupted && res.conflicts.is_empty());
    assert_eq!(std::fs::read_to_string(f.trunk.join("b.txt")).unwrap(), "dev\n");
    assert_eq!(f.eligible().await, [5]);
}

#[tokio::test]
async fn accept_strategy_leaves_tree_conflicts_for_the_user() {
    let f = Fixture::new("dev").await;
    f.write_and_commit(&f.branch, "a.txt", "1\nDEV\n3\n").await;
    f.client.delete(&s(&f.branch), &["d".into()], false, false).await.unwrap();
    f.commit(&f.branch, "remove d").await;
    std::fs::write(f.trunk.join("d/h.txt"), "2\n").unwrap();
    f.write_and_commit(&f.trunk, "a.txt", "1\nTRUNK\n3\n").await;
    f.update(&f.trunk).await;

    let res = f
        .client
        .merge(
            &MergeOptions { accept: Some("theirs-full".into()), ..f.options("reintegrate") },
            None,
        )
        .await
        .unwrap();
    assert_eq!(res.conflicts, ["d"]);
    assert!(!res.interrupted);
    assert_eq!(std::fs::read_to_string(f.trunk.join("a.txt")).unwrap(), "1\nDEV\n3\n");
}

#[tokio::test]
async fn reverse_and_record_only_merges() {
    let f = Fixture::new("dev").await;
    f.write_and_commit(&f.trunk, "a.txt", "1\nOOPS\n3\n").await; // r4
    f.write_and_commit(&f.branch, "b.txt", "dev\n").await; // r5
    f.update(&f.trunk).await;

    f.client
        .merge(
            &MergeOptions {
                source_url: Some(f.trunk_url.clone()),
                source_rev_range: Some("4".into()),
                reverse: true,
                ..f.options("range")
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(std::fs::read_to_string(f.trunk.join("a.txt")).unwrap(), "1\n2\n3\n");

    f.client
        .merge(
            &MergeOptions {
                source_rev_range: Some("5".into()),
                record_only: true,
                ..f.options("range")
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(std::fs::read_to_string(f.trunk.join("b.txt")).unwrap(), "x\n");
    assert!(f.eligible().await.is_empty());
}

#[tokio::test]
async fn merges_two_trees_and_branch_names_with_at_sign() {
    let f = Fixture::new("v1@beta").await;
    f.write_and_commit(&f.branch, "a.txt", "1\nDEV\n3\n").await;
    assert_eq!(f.eligible().await, [4]);
    let log = f
        .client
        .log(&f.branch_url, 10, None, None, true, false, None, None)
        .await
        .unwrap();
    assert_eq!(log[0].revision, 4);
    assert_eq!(f.client.list(&f.branch_url, None, None).await.unwrap().len(), 3);

    let two_tree = MergeOptions {
        mode: "two-tree".into(),
        source_url: None,
        url1: Some(f.trunk_url.clone()),
        url2: Some(f.branch_url.clone()),
        dry_run: true,
        ..f.options("two-tree")
    };
    let res = f.client.merge(&two_tree, None).await.unwrap();
    assert!(res.changes.iter().any(|c| c.path == "a.txt" && c.action == "updated"));

    f.client
        .merge(
            &MergeOptions {
                depth: Some("infinity".into()),
                whitespace: Some("all".into()),
                ignore_eol: true,
                force: true,
                ..f.options("reintegrate")
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(std::fs::read_to_string(f.trunk.join("a.txt")).unwrap(), "1\nDEV\n3\n");
}
