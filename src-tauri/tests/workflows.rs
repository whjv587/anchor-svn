//! End-to-end checks of everyday working copy tasks against a real `svn`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anchor_svn_lib::svn::client::SvnClient;
use anchor_svn_lib::svn::discovery::discover_svn_binary;
use anchor_svn_lib::svn::models::CheckoutOptions;
use anchor_svn_lib::svn::runner::SvnRunner;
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
