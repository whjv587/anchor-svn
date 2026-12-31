//! End-to-end checks of everyday working copy tasks against a real `svn`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anchor_svn_lib::svn::client::SvnClient;
use anchor_svn_lib::svn::discovery::discover_svn_binary;
use anchor_svn_lib::error::SvnError;
use anchor_svn_lib::svn::keychain;
use anchor_svn_lib::svn::models::{AuthOptions, CheckoutOptions, ShelfApplyResult};
use anchor_svn_lib::svn::runner::SvnRunner;
use anchor_svn_lib::svn::shelf::SnapshotOptions;
use tempfile::TempDir;

struct Fixture {
    tmp: TempDir,
    client: SvnClient,
    repo: String,
    trunk_url: String,
    wc: PathBuf,
}

fn s(p: &Path) -> String {
    p.to_string_lossy().to_string()
}

fn v(items: &[&str]) -> Vec<String> {
    items.iter().map(|i| i.to_string()).collect()
}

impl Fixture {
    async fn new() -> Self {
        Self::with_wc_name("wc").await
    }

    async fn with_wc_name(wc_name: &str) -> Self {
        let (bin, source) = discover_svn_binary(None).expect("svn should be installed");
        let runner = SvnRunner::new(bin, None, Arc::new(Mutex::new(HashMap::new())));
        let client = SvnClient::with_source(runner, source).unwrap();
        let tmp = TempDir::new().unwrap();
        let repo = client.create_local_repo(&s(&tmp.path().join("repo"))).unwrap();
        let trunk_url = format!("{repo}/trunk");
        client.remote_mkdir(&trunk_url, "trunk", true, None).await.unwrap();
        client.remote_mkdir(&format!("{repo}/branches"), "branches", true, None).await.unwrap();
        let f = Self {
            wc: tmp.path().canonicalize().unwrap().join(wc_name),
            tmp,
            client,
            repo,
            trunk_url,
        };
        f.checkout(&f.wc).await;
        f
    }

    async fn checkout(&self, dir: &Path) {
        self.client
            .checkout(
                &CheckoutOptions {
                    url: self.trunk_url.clone(),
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

    fn write(&self, rel: &str, content: impl AsRef<[u8]>) {
        let p = self.wc.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, content).unwrap();
    }

    fn read(&self, rel: &str) -> Vec<u8> {
        std::fs::read(self.wc.join(rel)).unwrap()
    }

    async fn add(&self, paths: &[&str]) {
        self.client.add(&s(&self.wc), &v(paths), false, true).await.unwrap();
    }

    async fn commit(&self, wc: &Path, message: &str) {
        self.client
            .commit(&s(wc), &[], message, false, None, None, None)
            .await
            .unwrap();
        self.client
            .update(&s(wc), &[], None, None, false, None, None)
            .await
            .unwrap();
    }

    /// Shelves `paths` (everything when empty) and reverts them.
    async fn shelve(&self, name: &str, paths: &[&str]) -> PathBuf {
        let (wc, dir) = (s(&self.wc), self.tmp.path().join(name));
        let options = SnapshotOptions::default();
        let snap = self.client.save_snapshot(&wc, &v(paths), &dir, options, None).await.unwrap();
        self.client.revert_snapshot(&wc, &snap, None).await.unwrap();
        dir
    }

    async fn apply(&self, dir: &Path) -> ShelfApplyResult {
        self.client.apply_snapshot(&s(&self.wc), dir, None).await.unwrap()
    }

    /// Commits a change from a second working copy.
    async fn commit_elsewhere(&self, rel: &str, content: &str) {
        let other = self.tmp.path().join("other");
        if !other.exists() {
            self.checkout(&other).await;
        }
        self.client.update(&s(&other), &[], None, None, false, None, None).await.unwrap();
        std::fs::write(other.join(rel), content).unwrap();
        self.commit(&other, "elsewhere").await;
    }

    /// `path -> status`, e.g. `("a.txt", "modified")`
    async fn status(&self) -> Vec<(String, String)> {
        let mut items: Vec<_> = self
            .client
            .status(&s(&self.wc), false, true, false, None)
            .await
            .unwrap()
            .into_iter()
            .map(|e| (e.rel_path, e.item_status))
            .collect();
        items.sort();
        items
    }
}

fn st(items: &[(&str, &str)]) -> Vec<(String, String)> {
    items.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
}

#[tokio::test]
async fn handles_at_signs_in_file_and_folder_names() {
    let f = Fixture::with_wc_name("wc@work").await;
    let wc = s(&f.wc);
    let c = &f.client;
    let icon = v(&["icon@2x.txt"]);
    let icon_abs = s(&f.wc.join("icon@2x.txt"));

    f.write("icon@2x.txt", "1\n");
    f.add(&["icon@2x.txt"]).await;
    c.commit(&wc, &icon, "add", false, None, None, None).await.unwrap();
    c.update(&wc, &icon, None, None, false, None, None).await.unwrap();
    assert!(f.status().await.is_empty());

    f.write("icon@2x.txt", "2\n");
    let diff = c.diff_working(&wc, &icon, false, false, None).await.unwrap();
    assert_eq!((diff.files.len(), diff.files[0].additions), (1, 1));
    let cmp = c
        .compare_file_revision(&wc, "icon@2x.txt", "BASE", None, None, false, false, None)
        .await
        .unwrap();
    assert_eq!(cmp.status, "ok");
    c.changelist_add(&wc, "ui", &icon).await.unwrap();
    c.changelist_remove(&wc, &icon).await.unwrap();
    c.lock(&wc, &icon, "mine", false, None).await.unwrap();
    c.unlock(&wc, &icon, false, None).await.unwrap();
    c.propset(&icon_abs, "note", "x").await.unwrap();
    assert_eq!(c.proplist(&icon_abs, false, None).await.unwrap().len(), 1);
    c.propdel(&icon_abs, "note").await.unwrap();
    assert_eq!(c.blame(&icon_abs, None, false, None).await.unwrap().len(), 1);
    assert_eq!(c.info(&icon_abs, None, None).await.unwrap().revision, 3);
    assert_eq!(c.log(&icon_abs, 10, None, None, false, false, None, None).await.unwrap().len(), 1);
    c.revert(&wc, &icon, true, None).await.unwrap();
    assert_eq!(f.read("icon@2x.txt"), b"1\n");

    c.move_path(&wc, "icon@2x.txt", "icon@3x.txt").await.unwrap();
    assert_eq!(f.status().await, st(&[("icon@2x.txt", "deleted"), ("icon@3x.txt", "added")]));
    f.commit(&f.wc, "rename").await;
    c.delete(&wc, &v(&["icon@3x.txt"]), false, false).await.unwrap();
    c.revert(&wc, &[], true, None).await.unwrap();
    assert!(f.status().await.is_empty());

    let tag = format!("{}/branches/v1@2", f.repo);
    c.copy_path(&f.trunk_url, &tag, "tag", None, false, None).await.unwrap();
    let names: Vec<String> = c
        .list(&format!("{}/branches", f.repo), None, None)
        .await
        .unwrap()
        .into_iter()
        .map(|e| e.name)
        .collect();
    assert_eq!(names, ["v1@2"]);
    c.remote_delete(&tag, "drop", None).await.unwrap();
}

fn failed(r: &ShelfApplyResult) -> Vec<(&str, &str)> {
    r.conflicts.iter().map(|c| (c.path.as_str(), c.reason.as_str())).collect()
}

const BIN1: &[u8] = &[0x89, b'P', 0, 1, 2, 255];
const BIN2: &[u8] = &[0x89, b'P', 0, 9, 9, 254, 0];

#[tokio::test]
async fn shelving_restores_every_kind_of_change() {
    let f = Fixture::new().await;
    let c = &f.client;
    let wc = s(&f.wc);
    f.write("text.txt", "a\nb\n");
    f.write("img@2x.bin", BIN1);
    f.write("gone.txt", "bye\n");
    f.write("old.txt", "one\ntwo\n");
    f.write("lib/x.txt", "x\n");
    f.write("lib/y.txt", "y\n");
    f.write("pkg/p.txt", "p\n");
    f.write("pkg/q.txt", "q\n");
    f.write("rep.txt", "before\n");
    f.write("olddir/z.txt", "z\n");
    f.add(&["text.txt", "img@2x.bin", "gone.txt", "old.txt", "lib", "pkg", "rep.txt", "olddir"]).await;
    f.commit(&f.wc, "base").await;

    f.write("text.txt", "a\nB\n");
    f.write("img@2x.bin", BIN2);
    c.propset(&s(&f.wc.join("text.txt")), "note", "多行\n值").await.unwrap();
    c.propset(&wc, "svn:ignore", "*.log\n").await.unwrap();
    c.delete(&wc, &v(&["gone.txt", "olddir"]), false, false).await.unwrap();
    c.move_path(&wc, "old.txt", "new.txt").await.unwrap();
    f.write("new.txt", "one\ntwo\nthree\n");
    f.write("fresh/deep/新文件.txt", "hi\n");
    f.write("fresh/deep/blob.bin", BIN2);
    f.add(&["fresh"]).await;
    c.copy_path(&s(&f.wc.join("lib")), &s(&f.wc.join("lib2")), "", None, false, None).await.unwrap();
    f.write("lib2/x.txt", "x2\n");
    c.move_path(&wc, "pkg", "pkg2").await.unwrap();
    f.write("pkg2/p.txt", "p2\n");
    c.delete(&wc, &v(&["rep.txt"]), false, false).await.unwrap();
    f.write("rep.txt", "after\n");
    f.add(&["rep.txt"]).await;
    f.write("untracked.txt", "mine\n");
    let before = f.status().await;

    let dir = f.shelve("s1", &[]).await;
    assert_eq!(f.status().await, st(&[("untracked.txt", "unversioned")]));
    assert_eq!(f.read("img@2x.bin"), BIN1);

    let r = f.apply(&dir).await;
    assert_eq!(failed(&r), []);
    assert_eq!(f.status().await, before);
    assert_eq!(f.read("text.txt"), b"a\nB\n");
    assert_eq!(f.read("img@2x.bin"), BIN2);
    assert_eq!(f.read("new.txt"), b"one\ntwo\nthree\n");
    assert_eq!(f.read("fresh/deep/blob.bin"), BIN2);
    assert_eq!(f.read("lib2/x.txt"), b"x2\n");
    assert_eq!(f.read("lib2/y.txt"), b"y\n");
    assert_eq!(f.read("pkg2/p.txt"), b"p2\n");
    assert_eq!(f.read("pkg2/q.txt"), b"q\n");
    assert_eq!(f.read("rep.txt"), b"after\n");
    let props = c.proplist(&s(&f.wc.join("text.txt")), false, None).await.unwrap();
    assert_eq!(props[0].value, "多行\n值");

    // Applying twice changes nothing.
    assert_eq!(failed(&f.apply(&dir).await), []);
    assert_eq!(f.status().await, before);

    // The same snapshot undoes a plain revert, which leaves added files behind.
    c.revert(&wc, &[], true, None).await.unwrap();
    assert_eq!(failed(&f.apply(&dir).await), []);
    assert_eq!(f.status().await, before);
    f.commit(&f.wc, "all").await;
    let log = c.log(&s(&f.wc.join("new.txt")), 10, None, None, false, false, None, None).await.unwrap();
    assert_eq!(log.len(), 2, "history follows the move");
}

#[tokio::test]
async fn shelving_a_selection_leaves_the_rest_alone() {
    let f = Fixture::new().await;
    f.write("a.txt", "a\n");
    f.write("b.txt", "b\n");
    f.add(&["a.txt", "b.txt"]).await;
    f.commit(&f.wc, "base").await;
    f.write("a.txt", "a2\n");
    f.write("b.txt", "b2\n");
    f.write("new/c.txt", "c\n");
    f.add(&["new"]).await;

    let dir = f.shelve("s1", &["a.txt", "new/c.txt"]).await;
    assert_eq!(f.status().await, st(&[("b.txt", "modified")]));
    assert!(!f.wc.join("new").exists());
    assert_eq!(f.apply(&dir).await.applied, ["a.txt", "new", "new/c.txt"]);
    assert_eq!(f.read("a.txt"), b"a2\n");

    f.client.revert(&s(&f.wc), &v(&["a.txt", "new", "new/c.txt"]), true, None).await.unwrap();
    assert_eq!(f.status().await, st(&[("b.txt", "modified"), ("new", "unversioned")]));
}

#[tokio::test]
async fn applying_a_shelf_merges_or_reports_newer_changes() {
    let f = Fixture::new().await;
    let wc = s(&f.wc);
    let lines = "1\n2\n3\n4\n5\n6\n7\n8\n9\n";
    for name in ["merge.txt", "clash.txt", "del.txt", "from.txt"] {
        f.write(name, lines);
    }
    f.write("img.bin", BIN1);
    f.add(&["merge.txt", "clash.txt", "del.txt", "from.txt", "img.bin"]).await;
    f.commit(&f.wc, "base").await;

    f.write("merge.txt", lines.replace('9', "mine"));
    f.write("clash.txt", lines.replace('1', "mine"));
    f.write("img.bin", BIN2);
    f.write("add.txt", "mine\n");
    f.add(&["add.txt"]).await;
    f.client.delete(&wc, &v(&["del.txt"]), false, false).await.unwrap();
    f.client.move_path(&wc, "from.txt", "to.txt").await.unwrap();
    f.write("to.txt", lines.replace('9', "mine"));
    let dir = f.shelve("s1", &[]).await;

    for name in ["merge.txt", "clash.txt", "del.txt", "from.txt"] {
        f.commit_elsewhere(name, &lines.replace('1', "theirs")).await;
    }
    f.client.update(&wc, &[], None, None, false, None, None).await.unwrap();
    f.write("img.bin", b"\0other");
    f.write("add.txt", "other\n");

    let r = f.apply(&dir).await;
    assert_eq!(
        failed(&r),
        [("add.txt", "exists"), ("clash.txt", "changed"), ("del.txt", "changed"), ("img.bin", "changed")]
    );
    let both = lines.replace('1', "theirs").replace('9', "mine");
    assert_eq!(f.read("merge.txt"), both.as_bytes());
    assert_eq!(f.read("to.txt"), both.as_bytes());
    assert_eq!(f.read("clash.txt"), lines.replace('1', "theirs").as_bytes());
    assert_eq!(f.read("img.bin"), b"\0other");
    assert_eq!(f.read("add.txt"), b"other\n");
}

#[tokio::test]
async fn update_and_switch_report_conflicts() {
    let f = Fixture::new().await;
    let wc = s(&f.wc);
    f.write("a.txt", "1\n");
    f.write("b.txt", "1\n");
    f.add(&["a.txt", "b.txt"]).await;
    f.commit(&f.wc, "base").await;
    let branch = format!("{}/branches/b1", f.repo);
    f.client.copy_path(&f.trunk_url, &branch, "branch", None, false, None).await.unwrap();
    f.commit_elsewhere("a.txt", "theirs\n").await;
    f.commit_elsewhere("b.txt", "theirs\n").await;
    f.write("a.txt", "mine\n");

    let r = f.client.update(&wc, &[], None, None, false, None, None).await.unwrap();
    assert_eq!((r.changes.len(), r.conflicts, r.revision), (2, 1, Some(6)));
    assert_eq!(r.changes.iter().find(|c| c.text_conflict).unwrap().path, "a.txt");

    f.client.revert(&wc, &[], true, None).await.unwrap();
    f.write("a.txt", "mine\n");
    let r = f.client.switch(&wc, &branch, None, false, None, None).await.unwrap();
    assert_eq!((r.changes.len(), r.conflicts), (2, 1));
}

#[tokio::test]
async fn refuses_to_copy_onto_an_existing_branch() {
    let f = Fixture::new().await;
    let b1 = format!("{}/branches/b@1", f.repo);
    f.client.copy_path(&f.trunk_url, &b1, "b1", None, false, None).await.unwrap();
    let again = f.client.copy_path(&f.trunk_url, &b1, "b1", None, false, None).await;
    assert!(matches!(again, Err(SvnError::AlreadyExists { .. })));
    assert!(f.client.list(&format!("{b1}@"), None, None).await.unwrap().is_empty());
}

#[tokio::test]
async fn cleanup_preview_lists_what_would_be_deleted() {
    let f = Fixture::new().await;
    let wc = s(&f.wc);
    f.write("keep.txt", "k\n");
    f.add(&["keep.txt"]).await;
    f.client.propset(&wc, "svn:ignore", "*.log\n").await.unwrap();
    f.commit(&f.wc, "base").await;
    f.write("new.txt", "n\n");
    f.write("run.log", "l\n");
    assert_eq!(f.client.cleanup_preview(&wc, true, false).await.unwrap(), ["new.txt"]);
    assert_eq!(f.client.cleanup_preview(&wc, false, true).await.unwrap(), ["run.log"]);
}

#[tokio::test]
async fn commit_reports_out_of_date_and_works_after_updating() {
    let f = Fixture::new().await;
    let wc = s(&f.wc);
    f.write("a.txt", "1\n2\n3\n4\n5\n");
    f.add(&["a.txt"]).await;
    f.commit(&f.wc, "base").await;
    f.commit_elsewhere("a.txt", "1\n2\n3\n4\ntheirs\n").await;
    f.write("a.txt", "mine\n2\n3\n4\n5\n");
    let paths = v(&["a.txt"]);
    let first = f.client.commit(&wc, &paths, "m", false, None, None, None).await;
    assert!(matches!(first, Err(SvnError::OutOfDate { .. })), "{first:?}");
    let up = f.client.update(&wc, &[], None, None, false, None, None).await.unwrap();
    assert_eq!(up.conflicts, 0);
    let done = f.client.commit(&wc, &paths, "m", false, None, None, None).await.unwrap();
    assert!(done.stdout.contains("Committed revision 5."));
}

#[tokio::test]
async fn search_covers_history_and_a_file_can_go_back_to_a_revision() {
    let f = Fixture::new().await;
    let wc = s(&f.wc);
    f.write("a.txt", "v1\n");
    f.add(&["a.txt"]).await;
    f.commit(&f.wc, "needle").await;
    for i in 2..5 {
        f.write("a.txt", format!("v{i}\n"));
        f.commit(&f.wc, "other").await;
    }
    let found = f.client.log(&wc, 2, None, None, false, false, Some("needle"), None).await.unwrap();
    assert_eq!(found.iter().map(|e| e.revision).collect::<Vec<_>>(), [3]);
    let many = f.client.log(&wc, 2, None, None, false, false, Some("other"), None).await.unwrap();
    assert_eq!(many.len(), 2);

    let r = f.client.revert_to_revision(&wc, "a.txt", 3, None, None).await.unwrap();
    assert_eq!((r.changes.len(), r.conflicts), (1, 0));
    assert_eq!(f.read("a.txt"), b"v1\n");
    assert_eq!(f.status().await, st(&[("a.txt", "modified")]));

    // Right after a commit the working copy has mixed revisions.
    f.write("a.txt", "v5\n");
    f.client.commit(&wc, &v(&["a.txt"]), "v5", false, None, None, None).await.unwrap();
    f.client.revert_to_revision(&wc, &wc, 3, None, None).await.unwrap();
    assert_eq!(f.read("a.txt"), b"v1\n");
}

#[tokio::test]
async fn repairs_renames_and_ignores_recursively() {
    let f = Fixture::new().await;
    let wc = s(&f.wc);
    f.write("old/a.txt", "a\n");
    f.add(&["old"]).await;
    f.commit(&f.wc, "base").await;
    std::fs::rename(f.wc.join("old/a.txt"), f.wc.join("b@2.txt")).unwrap();
    f.write("b@2.txt", "a\nb\n");
    f.client.repair_move(&wc, "old/a.txt", "b@2.txt").await.unwrap();
    assert_eq!(f.read("b@2.txt"), b"a\nb\n");
    assert_eq!(f.status().await, st(&[("b@2.txt", "added"), ("old/a.txt", "deleted")]));
    f.commit(&f.wc, "rename").await;

    f.write("x.log", "");
    f.write("old/y.log", "");
    f.client.add_to_ignore(&wc, "*.log", true).await.unwrap();
    assert_eq!(f.status().await, st(&[(".", "normal")]));
}

#[tokio::test]
async fn repository_import_and_rename_refuse_existing_targets() {
    let f = Fixture::new().await;
    let src = f.tmp.path().join("src@1");
    std::fs::create_dir_all(src.join("sub")).unwrap();
    std::fs::write(src.join("sub/a.txt"), "a\n").unwrap();
    let (one, two) = (format!("{}/one@1", f.repo), format!("{}/two", f.repo));
    f.client.import(&s(&src), &one, "导入", None).await.unwrap();
    let again = f.client.import(&s(&src), &one, "again", None).await;
    assert!(matches!(again, Err(SvnError::AlreadyExists { .. })), "{again:?}");
    f.client.remote_move(&format!("{one}@"), &two, "rename", None).await.unwrap();
    assert_eq!(f.client.list(&two, None, None).await.unwrap()[0].name, "sub");
    let clash = f.client.remote_move(&two, &f.trunk_url, "clash", None).await;
    assert!(matches!(clash, Err(SvnError::AlreadyExists { .. })));
}

#[tokio::test]
async fn saved_login_is_reused_before_asking_again() {
    let f = Fixture::new().await;
    keychain::set_store_dir(f.tmp.path().join("login-store"));

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);

    let repo = f.tmp.path().join("auth-repo");
    let status = std::process::Command::new("svnadmin")
        .args(["create", repo.to_str().unwrap()])
        .status()
        .unwrap();
    assert!(status.success());
    std::fs::write(
        repo.join("conf/svnserve.conf"),
        "[general]\nanon-access = none\nauth-access = write\npassword-db = passwd\nrealm = anchor-test\n",
    )
    .unwrap();
    std::fs::write(repo.join("conf/passwd"), "[users]\nalice = secret\n").unwrap();

    let pid_file = f.tmp.path().join("svnserve.pid");
    let status = std::process::Command::new("svnserve")
        .args([
            "-d",
            "--listen-host",
            "127.0.0.1",
            "--listen-port",
            &port.to_string(),
            "--pid-file",
            pid_file.to_str().unwrap(),
            "-r",
            repo.to_str().unwrap(),
        ])
        .status()
        .unwrap();
    assert!(status.success(), "svnserve failed to start");
    struct KillOnDrop(PathBuf);
    impl Drop for KillOnDrop {
        fn drop(&mut self) {
            if let Ok(pid) = std::fs::read_to_string(&self.0) {
                let _ = std::process::Command::new("kill").arg(pid.trim()).status();
            }
        }
    }
    let _server = KillOnDrop(pid_file);

    let url = format!("svn://127.0.0.1:{port}");
    let wc = f.tmp.path().join("auth-wc");
    let auth = AuthOptions {
        username: Some("alice".into()),
        password: Some("secret".into()),
        ..AuthOptions::default()
    };

    let mut ready = false;
    for _ in 0..30 {
        if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
            ready = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(ready, "svnserve did not start");

    f.client
        .checkout(
            &CheckoutOptions {
                url: url.clone(),
                target_dir: s(&wc),
                revision: None,
                depth: None,
                ignore_externals: false,
                store_pristine: None,
                compatible_version: None,
                auth: Some(auth),
            },
            None,
        )
        .await
        .unwrap();

    let saved = keychain::list_saved_logins();
    assert!(
        saved.iter().any(|item| item.username == "alice" && item.label.contains(&port.to_string())),
        "{saved:?}"
    );

    // Drop Subversion's own cache so the next update can only succeed from the saved login.
    if let Some(home) = std::env::var_os("HOME") {
        let cache = PathBuf::from(home).join(".subversion/auth");
        let parked = f.tmp.path().join("svn-auth-cache");
        if cache.exists() {
            std::fs::rename(&cache, &parked).unwrap();
        }
        let updated = f
            .client
            .update(&s(&wc), &[], None, None, false, None, None)
            .await;
        if parked.exists() {
            let _ = std::fs::rename(&parked, &cache);
        }
        updated.expect("saved login should be attached before the update");
    } else {
        f.client
            .update(&s(&wc), &[], None, None, false, None, None)
            .await
            .expect("saved login should be attached before the update");
    }
}
