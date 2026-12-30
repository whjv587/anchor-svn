use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use anchor_svn_lib::svn::client::SvnClient;
use anchor_svn_lib::svn::discovery::discover_svn_binary;
use anchor_svn_lib::svn::models::{CheckoutOptions, CleanupOptions, MergeOptions};
use anchor_svn_lib::svn::runner::SvnRunner;
use tempfile::TempDir;

fn make_client() -> SvnClient {
    let (bin, source) = discover_svn_binary(None).expect("svn 1.15 should be installed");
    let runner = SvnRunner::new(bin, None, Arc::new(Mutex::new(HashMap::new())));
    SvnClient::with_source(runner, source).expect("probe svn version")
}

#[tokio::test]
async fn end_to_end_svn_1_15_features() {
    let client = make_client();
    assert!(
        client.version_info.supports_1_15,
        "Expected SVN >= 1.15, got {}",
        client.version_info.version
    );

    let tmp = TempDir::new().unwrap();
    let repo_dir = tmp.path().join("repo");
    let repo_url = client
        .create_local_repo(&repo_dir.to_string_lossy())
        .expect("svnadmin create");

    // Create trunk/branches/tags layout remotely
    client
        .remote_mkdir(&format!("{}/trunk", repo_url), "init trunk", true, None)
        .await
        .expect("remote mkdir trunk");
    client
        .remote_mkdir(&format!("{}/branches", repo_url), "init branches", true, None)
        .await
        .expect("remote mkdir branches");
    client
        .remote_mkdir(&format!("{}/tags", repo_url), "init tags", true, None)
        .await
        .expect("remote mkdir tags");

    // 1. Checkout wc32 with --store-pristine=no --compatible-version=1.15
    let wc32 = tmp.path().join("wc32");
    client
        .checkout(
            &CheckoutOptions {
                url: format!("{}/trunk", repo_url),
                target_dir: wc32.to_string_lossy().to_string(),
                revision: None,
                depth: None,
                ignore_externals: false,
                store_pristine: Some(false),
                compatible_version: Some("1.15".to_string()),
                auth: None,
            },
            None,
        )
        .await
        .expect("checkout wc32");

    let info32 = client
        .info(&wc32.to_string_lossy(), None, None)
        .await
        .expect("info wc32");
    assert_eq!(info32.wc_format, Some(32));
    assert_eq!(info32.wc_compatible_version.as_deref(), Some("1.15"));
    assert_eq!(info32.store_pristine, Some(false));

    // 2. Checkout wc31 with --store-pristine=yes --compatible-version=1.14, then upgrade to 1.15
    let wc31 = tmp.path().join("wc31");
    client
        .checkout(
            &CheckoutOptions {
                url: format!("{}/trunk", repo_url),
                target_dir: wc31.to_string_lossy().to_string(),
                revision: None,
                depth: None,
                ignore_externals: false,
                store_pristine: Some(true),
                compatible_version: Some("1.14".to_string()),
                auth: None,
            },
            None,
        )
        .await
        .expect("checkout wc31");

    let info31 = client
        .info(&wc31.to_string_lossy(), None, None)
        .await
        .expect("info wc31");
    assert_eq!(info31.wc_format, Some(31));
    assert_eq!(info31.store_pristine, Some(true));

    let upgrade_res = client
        .upgrade(&wc31.to_string_lossy(), Some("1.15"), true, None, None)
        .await
        .expect("upgrade wc31 to 1.15 with no-pristine");
    assert_eq!(upgrade_res.wc_format, Some(32));
    assert_eq!(upgrade_res.store_pristine, Some(false));
    assert!(upgrade_res.upgraded_format);
    assert!(upgrade_res.enabled_no_pristine);

    let info31_upgraded = client
        .info(&wc31.to_string_lossy(), None, None)
        .await
        .expect("info wc31 upgraded");
    assert_eq!(info31_upgraded.wc_format, Some(32));
    assert_eq!(info31_upgraded.store_pristine, Some(false));

    // Idempotent second call should succeed cleanly without error.
    let upgrade_again = client
        .upgrade(&wc31.to_string_lossy(), Some("1.15"), true, None, None)
        .await
        .expect("idempotent second upgrade");
    assert_eq!(upgrade_again.wc_format, Some(32));
    assert_eq!(upgrade_again.store_pristine, Some(false));
    assert!(!upgrade_again.upgraded_format);
    assert!(!upgrade_again.enabled_no_pristine);
    assert_eq!(upgrade_again.upgrade_path, "noop");

    // 3. Add & commit files including Chinese filename and multiline Chinese message
    let wc32_s = wc32.to_string_lossy().to_string();
    let zh_file = wc32.join("中文测试.txt");
    let code_file = wc32.join("hello.rs");
    std::fs::write(&zh_file, "第一行\n第二行\n第三行\n").unwrap();
    std::fs::write(&code_file, "fn main() {\n    println!(\"hello world\");\n}\n").unwrap();

    client
        .add(&wc32_s, &["中文测试.txt".into(), "hello.rs".into()], false, false)
        .await
        .expect("svn add");

    let statuses_pre = client
        .status(&wc32_s, false, true, false, None)
        .await
        .expect("status pre commit");
    assert!(statuses_pre.iter().any(|s| s.rel_path == "中文测试.txt" && s.item_status == "added"));
    assert!(statuses_pre.iter().any(|s| s.rel_path == "hello.rs" && s.item_status == "added"));

    client
        .commit(&wc32_s, &[], "初始化项目\n包含中文文件与代码", false, None, None, None)
        .await
        .expect("svn commit");

    // Update wc32 so its BASE revision advances to include the newly committed revision
    client
        .update(&wc32_s, &[], None, None, false, None, None)
        .await
        .expect("svn update wc32 after commit");

    // Verify log, blame, cat
    let logs = client
        .log(&wc32_s, 10, None, None, false, false, None, None)
        .await
        .expect("svn log");
    assert!(
        logs[0].message.contains("初始化项目"),
        "Expected Chinese commit message in logs[0], got: {:?}",
        logs.first().map(|l| (l.revision, &l.message))
    );
    assert!(logs[0].message.contains("包含中文文件与代码"));

    let blame = client
        .blame(&code_file.to_string_lossy(), None, false, None)
        .await
        .expect("svn blame");
    assert_eq!(blame.len(), 3);
    assert!(blame[1].content.contains("hello world"));

    let cat_txt = client
        .cat(&zh_file.to_string_lossy(), None, None)
        .await
        .expect("svn cat");
    assert!(cat_txt.contains("第二行"));

    // 4. Modify file & check intraline diff + remote incoming updates via wc31
    std::fs::write(
        &code_file,
        "fn main() {\n    println!(\"hello svn 1.15\");\n}\n",
    )
    .unwrap();
    let diff = client
        .diff_working(&wc32_s, &["hello.rs".into()], false, false, None)
        .await
        .expect("diff working");
    assert_eq!(diff.files.len(), 1);
    assert_eq!(diff.files[0].additions, 1);
    assert_eq!(diff.files[0].deletions, 1);

    let wc31_s = wc31.to_string_lossy().to_string();
    let incoming = client
        .status(&wc31_s, true, true, false, None)
        .await
        .expect("status -u on wc31");
    assert!(
        incoming.iter().any(|s| s.repo_item_status.is_some()),
        "Expected wc31 to detect incoming server changes"
    );

    // 5. Disk stats
    let stats32 = client.wc_disk_stats(wc32_s.clone()).await.expect("disk stats");
    assert!(stats32.wc_bytes > 0);

    // 6. Properties + svn:ignore + changelist + lock/unlock
    client
        .add_to_ignore(&wc32_s, "*.log", false)
        .await
        .expect("add_to_ignore");
    let props = client.proplist(&wc32_s, false, None).await.expect("proplist");
    assert!(props
        .iter()
        .any(|p| p.name == "svn:ignore" && p.value.contains("*.log")));

    client
        .changelist_add(&wc32_s, "feat-115", &["hello.rs".into()])
        .await
        .expect("changelist add");
    let st_cl = client.status(&wc32_s, false, true, false, None).await.unwrap();
    assert!(st_cl
        .iter()
        .any(|s| s.rel_path == "hello.rs" && s.changelist.as_deref() == Some("feat-115")));
    client
        .changelist_remove(&wc32_s, &["hello.rs".into()])
        .await
        .expect("changelist remove");

    client
        .lock(&wc32_s, &["hello.rs".into()], "editing", false, None)
        .await
        .expect("lock");
    client
        .unlock(&wc32_s, &["hello.rs".into()], false, None)
        .await
        .expect("unlock");

    // 7. Create & apply patch (simulates Shelf flow)
    let patch_file = tmp.path().join("test.patch");
    client
        .create_patch(&wc32_s, &["hello.rs".into()], &patch_file.to_string_lossy(), None)
        .await
        .expect("create patch");
    client
        .revert(&wc32_s, &["hello.rs".into()], false, None)
        .await
        .expect("revert");
    assert!(std::fs::read_to_string(&code_file).unwrap().contains("hello world"));

    client
        .apply_patch(&wc32_s, &patch_file.to_string_lossy(), false)
        .await
        .expect("apply patch");
    assert!(std::fs::read_to_string(&code_file).unwrap().contains("hello svn 1.15"));

    // Commit hello.rs update
    client
        .commit(&wc32_s, &["hello.rs".into()], "update to svn 1.15", false, None, None, None)
        .await
        .expect("commit hello.rs");

    // 8. Branch copy, switch, commit on branch, merge dry-run & merge on trunk
    let branch_url = format!("{}/branches/dev", repo_url);
    client
        .copy_path(
            &format!("{}/trunk", repo_url),
            &branch_url,
            "create dev branch",
            None,
            true,
            None,
        )
        .await
        .expect("branch copy");

    client
        .update(&wc31_s, &[], None, None, false, None, None)
        .await
        .expect("update wc31");
    client
        .switch(&wc31_s, &branch_url, None, false, None, None)
        .await
        .expect("switch wc31 to dev");

    let br_file = wc31.join("branch_note.txt");
    std::fs::write(&br_file, "from dev branch\n").unwrap();
    client
        .add(&wc31_s, &["branch_note.txt".into()], false, false)
        .await
        .unwrap();
    client
        .commit(&wc31_s, &[], "branch commit", false, None, None, None)
        .await
        .unwrap();

    client
        .update(&wc32_s, &[], None, None, false, None, None)
        .await
        .unwrap();
    let dry = client
        .merge(
            &MergeOptions {
                wc_path: wc32_s.clone(),
                mode: "reintegrate".to_string(),
                source_url: Some(branch_url.clone()),
                dry_run: true,
                ..Default::default()
            },
            None,
        )
        .await
        .expect("merge dry-run");
    assert!(dry.stdout.contains("branch_note.txt"));

    client
        .merge(
            &MergeOptions {
                wc_path: wc32_s.clone(),
                mode: "reintegrate".to_string(),
                source_url: Some(branch_url.clone()),
                dry_run: false,
                ..Default::default()
            },
            None,
        )
        .await
        .expect("merge execute");
    assert!(wc32.join("branch_note.txt").exists());
    client
        .commit(&wc32_s, &[], "merge dev into trunk", false, None, None, None)
        .await
        .unwrap();

    // 9. Conflict creation & resolve("mine-full")
    client
        .switch(&wc31_s, &format!("{}/trunk", repo_url), None, false, None, None)
        .await
        .unwrap();
    client
        .update(&wc31_s, &[], None, None, false, None, None)
        .await
        .unwrap();

    let wc32_hello = wc32.join("hello.rs");
    let wc31_hello = wc31.join("hello.rs");
    std::fs::write(&wc32_hello, "fn main() { println!(\"from wc32\"); }\n").unwrap();
    client
        .commit(&wc32_s, &["hello.rs".into()], "wc32 change", false, None, None, None)
        .await
        .unwrap();

    std::fs::write(&wc31_hello, "fn main() { println!(\"from wc31\"); }\n").unwrap();
    let _ = client
        .update(&wc31_s, &[], None, None, false, None, None)
        .await;
    let st_conf = client.status(&wc31_s, false, true, false, None).await.unwrap();
    assert!(st_conf.iter().any(|s| s.item_status == "conflicted"));
    client
        .resolve(&wc31_s, &["hello.rs".into()], "mine-full", None)
        .await
        .expect("resolve mine-full");
    assert!(std::fs::read_to_string(&wc31_hello).unwrap().contains("from wc31"));

    // 10. Cleanup --vacuum-pristines, Export, Repo Browser list
    client
        .cleanup(&CleanupOptions {
            wc_path: wc32_s.clone(),
            remove_unversioned: false,
            remove_ignored: false,
            vacuum_pristines: true,
            include_externals: false,
        })
        .await
        .expect("cleanup vacuum pristines");

    let export_dir = tmp.path().join("exported");
    client
        .export(
            &format!("{}/trunk", repo_url),
            &export_dir.to_string_lossy(),
            None,
            true,
            None,
            None,
        )
        .await
        .expect("export");
    assert!(PathBuf::from(&export_dir).join("hello.rs").exists());
    assert!(!PathBuf::from(&export_dir).join(".svn").exists());

    let listed = client
        .list(&format!("{}/trunk", repo_url), None, None)
        .await
        .expect("list");
    assert!(listed.iter().any(|e| e.name == "hello.rs"));
    assert!(listed.iter().any(|e| e.name == "中文测试.txt"));
}

#[tokio::test]
async fn upgrade_to_1_15_no_pristine_including_format32_and_externals() {
    let client = make_client();
    assert!(
        client.version_info.supports_1_15,
        "Expected SVN >= 1.15, got {}",
        client.version_info.version
    );

    let tmp = TempDir::new().unwrap();
    let repo_dir = tmp.path().join("repo");
    let repo_url = client
        .create_local_repo(&repo_dir.to_string_lossy())
        .expect("svnadmin create");

    client
        .remote_mkdir(&format!("{}/main", repo_url), "init main", true, None)
        .await
        .expect("mkdir main");
    client
        .remote_mkdir(&format!("{}/shared", repo_url), "init shared", true, None)
        .await
        .expect("mkdir shared");

    // Seed files in /shared and /main, and attach /shared as an svn:externals dir under /main.
    let seed_shared = tmp.path().join("seed_shared");
    client
        .checkout(
            &CheckoutOptions {
                url: format!("{}/shared", repo_url),
                target_dir: seed_shared.to_string_lossy().to_string(),
                revision: None,
                depth: None,
                ignore_externals: false,
                store_pristine: Some(true),
                compatible_version: Some("1.14".to_string()),
                auth: None,
            },
            None,
        )
        .await
        .expect("checkout seed_shared");
    std::fs::write(seed_shared.join("lib.txt"), "shared external payload\n".repeat(200)).unwrap();
    client
        .add(&seed_shared.to_string_lossy(), &["lib.txt".into()], false, false)
        .await
        .expect("add lib.txt");
    client
        .commit(
            &seed_shared.to_string_lossy(),
            &[],
            "add external file",
            false,
            None,
            None,
            None,
        )
        .await
        .expect("commit external file");

    let seed_main = tmp.path().join("seed_main");
    client
        .checkout(
            &CheckoutOptions {
                url: format!("{}/main", repo_url),
                target_dir: seed_main.to_string_lossy().to_string(),
                revision: None,
                depth: None,
                ignore_externals: false,
                store_pristine: Some(true),
                compatible_version: Some("1.14".to_string()),
                auth: None,
            },
            None,
        )
        .await
        .expect("checkout seed_main");
    std::fs::write(seed_main.join("app.txt"), "main payload content\n".repeat(300)).unwrap();
    client
        .add(&seed_main.to_string_lossy(), &["app.txt".into()], false, false)
        .await
        .expect("add app.txt");
    client
        .propset(
            &seed_main.to_string_lossy(),
            "svn:externals",
            &format!("{}/shared ext_shared", repo_url),
        )
        .await
        .expect("set svn:externals");
    client
        .commit(
            &seed_main.to_string_lossy(),
            &[],
            "add main file and directory external",
            false,
            None,
            None,
            None,
        )
        .await
        .expect("commit main with external");

    // Case 1: Format 31 full-cache WC with directory external -> upgrade to 1.15 + No Pristine.
    let wc31_ext = tmp.path().join("wc31_ext");
    client
        .checkout(
            &CheckoutOptions {
                url: format!("{}/main", repo_url),
                target_dir: wc31_ext.to_string_lossy().to_string(),
                revision: None,
                depth: None,
                ignore_externals: false,
                store_pristine: Some(true),
                compatible_version: Some("1.14".to_string()),
                auth: None,
            },
            None,
        )
        .await
        .expect("checkout wc31_ext");

    let ext_dir = wc31_ext.join("ext_shared");
    assert!(ext_dir.join(".svn").join("wc.db").is_file());

    let pre_main = client.info(&wc31_ext.to_string_lossy(), None, None).await.unwrap();
    assert_eq!(pre_main.wc_format, Some(31));
    assert_eq!(pre_main.store_pristine, Some(true));

    let pre_ext = client.info(&ext_dir.to_string_lossy(), None, None).await.unwrap();
    assert_eq!(pre_ext.wc_format, Some(31));
    assert_eq!(pre_ext.store_pristine, Some(true));

    let res31 = client
        .upgrade(&wc31_ext.to_string_lossy(), Some("1.15"), true, None, None)
        .await
        .expect("upgrade wc31_ext to 1.15 + no-pristine");
    assert_eq!(res31.wc_format, Some(32));
    assert_eq!(res31.store_pristine, Some(false));
    assert!(res31.upgraded_format);
    assert!(res31.enabled_no_pristine);
    assert!(res31.externals_updated_count >= 1, "external wc.db should be updated");
    assert!(res31.pristine_bytes_before > 0);
    assert_eq!(res31.pristine_bytes_after, 0, "unmodified pristines should be cleared by svn update");
    assert!(res31.dehydrated_count >= 2);

    let post_main = client.info(&wc31_ext.to_string_lossy(), None, None).await.unwrap();
    assert_eq!(post_main.wc_format, Some(32));
    assert_eq!(post_main.store_pristine, Some(false));

    let post_ext = client.info(&ext_dir.to_string_lossy(), None, None).await.unwrap();
    assert_eq!(post_ext.wc_format, Some(32));
    assert_eq!(post_ext.store_pristine, Some(false));

    let ext_db = anchor_svn_lib::svn::wc_db::inspect_wc_db(&ext_dir).unwrap();
    assert_eq!(ext_db.wc_format, 32);
    assert_eq!(ext_db.store_pristine, Some(false));
    assert_eq!(ext_db.hydrated_count, 0);
    assert!(ext_db.dehydrated_count >= 1);

    // Case 2: Already Format 32 with store_pristine=yes -> switch to store_pristine=no.
    let wc32_cached = tmp.path().join("wc32_cached");
    client
        .checkout(
            &CheckoutOptions {
                url: format!("{}/main", repo_url),
                target_dir: wc32_cached.to_string_lossy().to_string(),
                revision: None,
                depth: None,
                ignore_externals: false,
                store_pristine: Some(true),
                compatible_version: Some("1.15".to_string()),
                auth: None,
            },
            None,
        )
        .await
        .expect("checkout wc32_cached");

    let pre32 = client.info(&wc32_cached.to_string_lossy(), None, None).await.unwrap();
    assert_eq!(pre32.wc_format, Some(32));
    assert_eq!(pre32.store_pristine, Some(true));

    let res32 = client
        .upgrade(&wc32_cached.to_string_lossy(), Some("1.15"), true, None, None)
        .await
        .expect("switch Format 32 store-pristine=yes to no");
    assert_eq!(res32.wc_format, Some(32));
    assert_eq!(res32.store_pristine, Some(false));
    assert!(res32.enabled_no_pristine);
    assert!(res32.pristine_bytes_before > 0);
    assert_eq!(res32.pristine_bytes_after, 0);

    let post32_ext = client
        .info(&wc32_cached.join("ext_shared").to_string_lossy(), None, None)
        .await
        .unwrap();
    assert_eq!(post32_ext.wc_format, Some(32));
    assert_eq!(post32_ext.store_pristine, Some(false));

    // Case 3: Format-only upgrade to 1.14 must NOT flip store-pristine.
    let wc31_stay = tmp.path().join("wc31_stay");
    client
        .checkout(
            &CheckoutOptions {
                url: format!("{}/shared", repo_url),
                target_dir: wc31_stay.to_string_lossy().to_string(),
                revision: None,
                depth: None,
                ignore_externals: false,
                store_pristine: Some(true),
                compatible_version: Some("1.14".to_string()),
                auth: None,
            },
            None,
        )
        .await
        .expect("checkout wc31_stay");

    let res14 = client
        .upgrade(&wc31_stay.to_string_lossy(), Some("1.14"), false, None, None)
        .await
        .expect("upgrade 1.14 format-only");
    assert_eq!(res14.upgrade_path, "format-only");
    assert_eq!(res14.wc_format, Some(31));
    assert_eq!(res14.store_pristine, Some(true));
    assert!(!res14.enabled_no_pristine);
}
