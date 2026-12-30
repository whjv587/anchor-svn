use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use walkdir::WalkDir;

use crate::error::SvnError;

/// Summary of Format 32 metadata and pristine hydration state read from `.svn/wc.db`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WcDbPristineSummary {
    pub wc_format: u32,
    pub store_pristine: Option<bool>,
    pub hydrated_count: u64,
    pub dehydrated_count: u64,
}

/// Result of toggling `SETTINGS.store_pristine = 0` inside a Format 32 `.svn/wc.db`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnableNoPristineOutcome {
    pub changed: bool,
    pub previous_store_pristine: Option<bool>,
    pub hydrated_before: u64,
}

fn wc_db_file(wc_root: &Path) -> PathBuf {
    wc_root.join(".svn").join("wc.db")
}

/// Discover the main working copy root and all nested working copy roots (such as
/// directory `svn:externals`) under `wc_root` that contain a `.svn/wc.db`.
///
/// Never descends into `.svn` directories, keeping traversal fast even when `.svn/pristine`
/// holds hundreds of thousands of cached pristine files. The main `wc_root` is always
/// returned first when present, followed by nested externals in deterministic sorted order.
pub fn discover_wc_roots(wc_root: &Path) -> Vec<PathBuf> {
    let mut seen = HashSet::<PathBuf>::new();
    let mut nested = Vec::<PathBuf>::new();
    let mut has_main = false;

    let walker = WalkDir::new(wc_root).follow_links(false).into_iter();
    for entry in walker
        .filter_entry(|e| {
            // Never recurse inside `.svn` administrative directories.
            if e.depth() > 0 && e.file_type().is_dir() && e.file_name() == ".svn" {
                return false;
            }
            true
        })
        .flatten()
    {
        if !entry.file_type().is_dir() {
            continue;
        }
        let dir = entry.path();
        if wc_db_file(dir).is_file() {
            let owned = dir.to_path_buf();
            if seen.insert(owned.clone()) {
                if entry.depth() == 0 {
                    has_main = true;
                } else {
                    nested.push(owned);
                }
            }
        }
    }

    nested.sort();
    let mut result = Vec::with_capacity(nested.len() + usize::from(has_main));
    if has_main {
        result.push(wc_root.to_path_buf());
    }
    result.extend(nested);
    result
}

fn map_sqlite_err(context: &str, err: rusqlite::Error) -> SvnError {
    let msg = err.to_string();
    let lower = msg.to_lowercase();
    if lower.contains("database is locked") || lower.contains("database table is locked") {
        return SvnError::WorkingCopyLocked {
            path: None,
            message: format!("{}: {}", context, msg),
        };
    }
    SvnError::CommandFailed {
        code: None,
        stderr: format!("{}: {}", context, msg),
        command: "wc.db".to_string(),
    }
}

fn table_exists(conn: &Connection, name: &str) -> Result<bool, rusqlite::Error> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND UPPER(name) = UPPER(?1) LIMIT 1",
            [name],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

fn read_user_version(conn: &Connection) -> Result<u32, rusqlite::Error> {
    let v: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    Ok(v.max(0) as u32)
}

fn count_pristine_hydration(conn: &Connection) -> Result<(u64, u64), rusqlite::Error> {
    if !table_exists(conn, "PRISTINE")? {
        return Ok((0, 0));
    }
    let has_hydrated_col: bool = conn
        .prepare("PRAGMA table_info(PRISTINE)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .filter_map(Result::ok)
        .any(|col| col.eq_ignore_ascii_case("hydrated"));

    if !has_hydrated_col {
        let total: i64 = conn.query_row("SELECT COUNT(*) FROM PRISTINE", [], |r| r.get(0))?;
        return Ok((total.max(0) as u64, 0));
    }

    let hydrated: i64 = conn.query_row(
        "SELECT COUNT(*) FROM PRISTINE WHERE hydrated != 0",
        [],
        |r| r.get(0),
    )?;
    let dehydrated: i64 = conn.query_row(
        "SELECT COUNT(*) FROM PRISTINE WHERE hydrated = 0",
        [],
        |r| r.get(0),
    )?;
    Ok((hydrated.max(0) as u64, dehydrated.max(0) as u64))
}

/// Inspect `.svn/wc.db` in read-only mode to read schema format, `SETTINGS.store_pristine`,
/// and hydrated/dehydrated pristine counts.
pub fn inspect_wc_db(wc_root: &Path) -> Result<WcDbPristineSummary, SvnError> {
    let db_path = wc_db_file(wc_root);
    if !db_path.is_file() {
        return Err(SvnError::Io {
            message: format!(
                "Working copy metadata database not found at '{}'",
                db_path.display()
            ),
        });
    }

    let conn = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| map_sqlite_err("Failed to open .svn/wc.db", e))?;
    conn.busy_timeout(Duration::from_secs(5))
        .map_err(|e| map_sqlite_err("Failed to set busy_timeout on .svn/wc.db", e))?;

    let wc_format = read_user_version(&conn)
        .map_err(|e| map_sqlite_err("Failed to read PRAGMA user_version", e))?;

    let store_pristine = if table_exists(&conn, "SETTINGS")
        .map_err(|e| map_sqlite_err("Failed to inspect SETTINGS table", e))?
    {
        let raw: Option<i64> = conn
            .query_row(
                "SELECT store_pristine FROM SETTINGS ORDER BY wc_id ASC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| map_sqlite_err("Failed to read SETTINGS.store_pristine", e))?;
        raw.map(|v| v != 0)
    } else if wc_format >= 12 {
        // Pre-Format-32 WC-NG databases always store full pristines.
        Some(true)
    } else {
        None
    };

    let (hydrated_count, dehydrated_count) = count_pristine_hydration(&conn)
        .map_err(|e| map_sqlite_err("Failed to count PRISTINE hydration state", e))?;

    let _ = conn.close();
    Ok(WcDbPristineSummary {
        wc_format,
        store_pristine,
        hydrated_count,
        dehydrated_count,
    })
}

/// Safely enable Subversion 1.15 Pristines on Demand (`store_pristine = 0`) in a Format 32
/// working copy's `.svn/wc.db`.
///
/// Updates `SETTINGS.store_pristine = 0` for every `id` present in `WCROOT` (never hardcoding
/// `wc_id = 1`), and NEVER modifies `PRISTINE.hydrated` or deletes `.svn/pristine` files.
/// A subsequent `svn update` lets Subversion 1.15 itself safely dehydrate unmodified pristines.
///
/// Safety invariants enforced inside an `IMMEDIATE` SQLite transaction before writing:
/// 1. `PRAGMA user_version` MUST be >= 32 (Format 32).
/// 2. `WC_LOCK` MUST be empty (no active working copy locks).
/// 3. `WORK_QUEUE` MUST be empty (no pending incomplete SVN operations).
/// 4. `SETTINGS` and `WCROOT` tables MUST exist and at least one `WCROOT` row must be updated.
pub fn enable_no_pristine_in_wc_db(wc_root: &Path) -> Result<EnableNoPristineOutcome, SvnError> {
    let db_path = wc_db_file(wc_root);
    if !db_path.is_file() {
        return Err(SvnError::Io {
            message: format!(
                "Working copy metadata database not found at '{}'",
                db_path.display()
            ),
        });
    }

    let mut conn = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .map_err(|e| map_sqlite_err("Failed to open .svn/wc.db for writing", e))?;
    conn.busy_timeout(Duration::from_secs(5))
        .map_err(|e| map_sqlite_err("Failed to set busy_timeout on .svn/wc.db", e))?;

    let outcome = {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| map_sqlite_err("Failed to start SQLite transaction on .svn/wc.db", e))?;

        let user_version = read_user_version(&tx)
            .map_err(|e| map_sqlite_err("Failed to read PRAGMA user_version", e))?;
        if user_version < 32 {
            return Err(SvnError::CommandFailed {
                code: None,
                stderr: format!(
                    "Working copy '{}' is at Format {} (expected Format 32 for SVN 1.15 Pristines on Demand).",
                    wc_root.display(),
                    user_version
                ),
                command: "wc.db".to_string(),
            });
        }

        // Refuse to mutate metadata if active locks or pending work items exist.
        if table_exists(&tx, "WC_LOCK")
            .map_err(|e| map_sqlite_err("Failed to inspect WC_LOCK table", e))?
        {
            let lock_count: i64 = tx
                .query_row("SELECT COUNT(*) FROM WC_LOCK", [], |r| r.get(0))
                .map_err(|e| map_sqlite_err("Failed to check WC_LOCK", e))?;
            if lock_count > 0 {
                return Err(SvnError::WorkingCopyLocked {
                    path: Some(wc_root.to_string_lossy().to_string()),
                    message: format!(
                        "Working copy '{}' has {} active lock(s) in WC_LOCK. Run Cleanup before enabling Pristines on Demand.",
                        wc_root.display(),
                        lock_count
                    ),
                });
            }
        }

        if table_exists(&tx, "WORK_QUEUE")
            .map_err(|e| map_sqlite_err("Failed to inspect WORK_QUEUE table", e))?
        {
            let wq_count: i64 = tx
                .query_row("SELECT COUNT(*) FROM WORK_QUEUE", [], |r| r.get(0))
                .map_err(|e| map_sqlite_err("Failed to check WORK_QUEUE", e))?;
            if wq_count > 0 {
                return Err(SvnError::WorkingCopyLocked {
                    path: Some(wc_root.to_string_lossy().to_string()),
                    message: format!(
                        "Working copy '{}' has {} pending item(s) in WORK_QUEUE. Run Cleanup before enabling Pristines on Demand.",
                        wc_root.display(),
                        wq_count
                    ),
                });
            }
        }

        if !table_exists(&tx, "SETTINGS")
            .map_err(|e| map_sqlite_err("Failed to inspect SETTINGS table", e))?
            || !table_exists(&tx, "WCROOT")
                .map_err(|e| map_sqlite_err("Failed to inspect WCROOT table", e))?
        {
            return Err(SvnError::CommandFailed {
                code: None,
                stderr: format!(
                    "Working copy '{}' is missing Format 32 SETTINGS/WCROOT tables in .svn/wc.db.",
                    wc_root.display()
                ),
                command: "wc.db".to_string(),
            });
        }

        let wcroot_count: i64 = tx
            .query_row("SELECT COUNT(*) FROM WCROOT", [], |r| r.get(0))
            .map_err(|e| map_sqlite_err("Failed to read WCROOT table", e))?;
        if wcroot_count == 0 {
            return Err(SvnError::CommandFailed {
                code: None,
                stderr: format!(
                    "No WCROOT row found in '{}' to enable store_pristine = 0.",
                    db_path.display()
                ),
                command: "wc.db".to_string(),
            });
        }

        let previous_store_pristine: Option<bool> = tx
            .query_row(
                "SELECT store_pristine FROM SETTINGS ORDER BY wc_id ASC LIMIT 1",
                [],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(|e| map_sqlite_err("Failed to read existing SETTINGS.store_pristine", e))?
            .map(|v| v != 0);

        let non_zero_or_missing: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM WCROOT w \
                 LEFT JOIN SETTINGS s ON s.wc_id = w.id \
                 WHERE s.store_pristine IS NULL OR s.store_pristine != 0",
                [],
                |r| r.get(0),
            )
            .map_err(|e| map_sqlite_err("Failed to inspect SETTINGS rows", e))?;

        let (hydrated_before, _) = count_pristine_hydration(&tx)
            .map_err(|e| map_sqlite_err("Failed to inspect PRISTINE table", e))?;

        let changed = non_zero_or_missing > 0;
        if changed {
            // Insert missing SETTINGS rows for all WCROOT ids, then set store_pristine = 0
            // for every WCROOT id (never hardcoding wc_id = 1).
            tx.execute(
                "INSERT OR IGNORE INTO SETTINGS (wc_id, store_pristine) SELECT id, 0 FROM WCROOT",
                [],
            )
            .map_err(|e| map_sqlite_err("Failed to insert missing SETTINGS rows", e))?;

            tx.execute(
                "UPDATE SETTINGS SET store_pristine = 0 WHERE wc_id IN (SELECT id FROM WCROOT)",
                [],
            )
            .map_err(|e| map_sqlite_err("Failed to update SETTINGS.store_pristine = 0", e))?;

            let zero_rows: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM SETTINGS WHERE store_pristine = 0 AND wc_id IN (SELECT id FROM WCROOT)",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| map_sqlite_err("Failed to verify SETTINGS.store_pristine = 0", e))?;
            if zero_rows < wcroot_count {
                return Err(SvnError::CommandFailed {
                    code: None,
                    stderr: format!(
                        "Failed to set store_pristine = 0 for all {} WCROOT row(s) in '{}'.",
                        wcroot_count,
                        db_path.display()
                    ),
                    command: "wc.db".to_string(),
                });
            }
        }

        tx.commit()
            .map_err(|e| map_sqlite_err("Failed to commit SETTINGS.store_pristine update", e))?;

        EnableNoPristineOutcome {
            changed,
            previous_store_pristine,
            hydrated_before,
        }
    };

    // Explicitly close the connection so SQLite releases all locks before `svn` opens wc.db.
    conn.close()
        .map_err(|(_, e)| map_sqlite_err("Failed to close .svn/wc.db cleanly", e))?;

    Ok(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    /// Build a minimal Format 32 `.svn/wc.db` matching Apache Subversion 1.15's
    /// `STMT_UPGRADE_TO_32` schema with custom WCROOT ids.
    fn create_mock_wc_db_with_ids(
        dir: &Path,
        user_version: u32,
        wc_ids: &[i64],
        store_pristine: Option<i64>,
        hydrated_rows: usize,
        dehydrated_rows: usize,
    ) -> Connection {
        let svn_dir = dir.join(".svn");
        std::fs::create_dir_all(&svn_dir).unwrap();
        let db_path = svn_dir.join("wc.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(&format!(
            "PRAGMA user_version = {};
             CREATE TABLE WCROOT (id INTEGER PRIMARY KEY AUTOINCREMENT, local_abspath TEXT UNIQUE);
             CREATE TABLE WC_LOCK (wc_id INTEGER NOT NULL, local_dir_relpath TEXT NOT NULL, locked_levels INTEGER NOT NULL DEFAULT -1, PRIMARY KEY (wc_id, local_dir_relpath));
             CREATE TABLE WORK_QUEUE (id INTEGER PRIMARY KEY AUTOINCREMENT, work BLOB NOT NULL);",
            user_version
        ))
        .unwrap();

        for (idx, id) in wc_ids.iter().enumerate() {
            let abspath = if idx == 0 {
                None
            } else {
                Some(format!("/wc/{}", id))
            };
            conn.execute(
                "INSERT INTO WCROOT (id, local_abspath) VALUES (?1, ?2)",
                rusqlite::params![id, abspath],
            )
            .unwrap();
        }

        if user_version >= 32 {
            conn.execute_batch(
                "CREATE TABLE PRISTINE (
                    checksum TEXT NOT NULL PRIMARY KEY,
                    compression INTEGER,
                    size INTEGER NOT NULL,
                    refcount INTEGER NOT NULL,
                    md5_checksum TEXT NOT NULL,
                    hydrated INTEGER NOT NULL DEFAULT 1
                 );
                 CREATE TABLE SETTINGS (
                    wc_id INTEGER NOT NULL REFERENCES WCROOT (id) PRIMARY KEY,
                    store_pristine INTEGER
                 );",
            )
            .unwrap();
            if let Some(sp) = store_pristine {
                for id in wc_ids {
                    conn.execute(
                        "INSERT INTO SETTINGS (wc_id, store_pristine) VALUES (?1, ?2)",
                        rusqlite::params![id, sp],
                    )
                    .unwrap();
                }
            }
            for i in 0..hydrated_rows {
                conn.execute(
                    "INSERT INTO PRISTINE (checksum, size, refcount, md5_checksum, hydrated) VALUES (?1, 100, 1, ?2, 1)",
                    [format!("$sha1$h{:039}", i), format!("$md5$h{:031}", i)],
                )
                .unwrap();
            }
            for i in 0..dehydrated_rows {
                conn.execute(
                    "INSERT INTO PRISTINE (checksum, size, refcount, md5_checksum, hydrated) VALUES (?1, 100, 1, ?2, 0)",
                    [format!("$sha1$d{:039}", i), format!("$md5$d{:031}", i)],
                )
                .unwrap();
            }
        } else {
            conn.execute_batch(
                "CREATE TABLE PRISTINE (
                    checksum TEXT NOT NULL PRIMARY KEY,
                    compression INTEGER,
                    size INTEGER NOT NULL,
                    refcount INTEGER NOT NULL,
                    md5_checksum TEXT NOT NULL
                 );",
            )
            .unwrap();
        }
        conn
    }

    fn create_mock_wc_db(
        dir: &Path,
        user_version: u32,
        store_pristine: Option<i64>,
        hydrated_rows: usize,
        dehydrated_rows: usize,
    ) -> Connection {
        create_mock_wc_db_with_ids(dir, user_version, &[1], store_pristine, hydrated_rows, dehydrated_rows)
    }

    #[test]
    fn enables_no_pristine_on_format_32_db() {
        let tmp = TempDir::new().unwrap();
        let conn = create_mock_wc_db(tmp.path(), 32, Some(1), 5, 0);
        drop(conn);

        let before = inspect_wc_db(tmp.path()).unwrap();
        assert_eq!(before.wc_format, 32);
        assert_eq!(before.store_pristine, Some(true));
        assert_eq!(before.hydrated_count, 5);
        assert_eq!(before.dehydrated_count, 0);

        let outcome = enable_no_pristine_in_wc_db(tmp.path()).unwrap();
        assert!(outcome.changed);
        assert_eq!(outcome.previous_store_pristine, Some(true));
        assert_eq!(outcome.hydrated_before, 5);

        // Must NOT manually alter PRISTINE.hydrated!
        let after = inspect_wc_db(tmp.path()).unwrap();
        assert_eq!(after.wc_format, 32);
        assert_eq!(after.store_pristine, Some(false));
        assert_eq!(after.hydrated_count, 5);
        assert_eq!(after.dehydrated_count, 0);

        // Second call is cleanly idempotent.
        let second = enable_no_pristine_in_wc_db(tmp.path()).unwrap();
        assert!(!second.changed);
        assert_eq!(second.previous_store_pristine, Some(false));
    }

    #[test]
    fn updates_actual_wcroot_ids_without_hardcoding_one() {
        let tmp = TempDir::new().unwrap();
        let conn = create_mock_wc_db_with_ids(tmp.path(), 32, &[7, 11], Some(1), 2, 0);
        drop(conn);

        let outcome = enable_no_pristine_in_wc_db(tmp.path()).unwrap();
        assert!(outcome.changed);

        let conn = Connection::open(tmp.path().join(".svn").join("wc.db")).unwrap();
        let vals: Vec<(i64, i64)> = conn
            .prepare("SELECT wc_id, store_pristine FROM SETTINGS ORDER BY wc_id ASC")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(vals, vec![(7, 0), (11, 0)]);
    }

    #[test]
    fn upserts_settings_row_when_table_empty() {
        let tmp = TempDir::new().unwrap();
        let conn = create_mock_wc_db_with_ids(tmp.path(), 32, &[4], None, 2, 1);
        drop(conn);

        let outcome = enable_no_pristine_in_wc_db(tmp.path()).unwrap();
        assert!(outcome.changed);
        assert_eq!(outcome.previous_store_pristine, None);
        assert_eq!(outcome.hydrated_before, 2);

        let after = inspect_wc_db(tmp.path()).unwrap();
        assert_eq!(after.store_pristine, Some(false));
        assert_eq!(after.hydrated_count, 2);
        assert_eq!(after.dehydrated_count, 1);
    }

    #[test]
    fn discovers_main_wc_and_nested_externals_ignoring_dot_svn_subtrees() {
        let tmp = TempDir::new().unwrap();
        let main_root = tmp.path().join("project");
        let ext_a = main_root.join("libs").join("ext-a");
        let ext_b = main_root.join("libs").join("ext-a").join("sub-ext");
        let fake_inside_svn = main_root.join(".svn").join("tmp").join("ghost");

        drop(create_mock_wc_db(&main_root, 32, Some(1), 1, 0));
        drop(create_mock_wc_db(&ext_a, 32, Some(1), 1, 0));
        drop(create_mock_wc_db(&ext_b, 32, Some(1), 1, 0));
        drop(create_mock_wc_db(&fake_inside_svn, 32, Some(1), 1, 0));

        let roots = discover_wc_roots(&main_root);
        assert_eq!(roots, vec![main_root, ext_a, ext_b]);
    }

    #[test]
    fn rejects_format_31_database() {
        let tmp = TempDir::new().unwrap();
        let conn = create_mock_wc_db(tmp.path(), 31, None, 0, 0);
        drop(conn);

        let err = enable_no_pristine_in_wc_db(tmp.path()).unwrap_err();
        match err {
            SvnError::CommandFailed { stderr, .. } => {
                assert!(stderr.contains("Format 31"), "unexpected stderr: {}", stderr);
            }
            other => panic!("Expected CommandFailed, got {:?}", other),
        }
    }

    #[test]
    fn rejects_locked_wc_db() {
        let tmp = TempDir::new().unwrap();
        let conn = create_mock_wc_db(tmp.path(), 32, Some(1), 3, 0);
        conn.execute(
            "INSERT INTO WC_LOCK (wc_id, local_dir_relpath, locked_levels) VALUES (1, '', -1)",
            [],
        )
        .unwrap();
        drop(conn);

        let err = enable_no_pristine_in_wc_db(tmp.path()).unwrap_err();
        assert!(
            matches!(err, SvnError::WorkingCopyLocked { .. }),
            "expected WorkingCopyLocked, got {:?}",
            err
        );

        let summary = inspect_wc_db(tmp.path()).unwrap();
        assert_eq!(summary.store_pristine, Some(true));
    }

    #[test]
    fn rejects_non_empty_work_queue() {
        let tmp = TempDir::new().unwrap();
        let conn = create_mock_wc_db(tmp.path(), 32, Some(1), 3, 0);
        conn.execute("INSERT INTO WORK_QUEUE (work) VALUES (X'0102')", [])
            .unwrap();
        drop(conn);

        let err = enable_no_pristine_in_wc_db(tmp.path()).unwrap_err();
        assert!(
            matches!(err, SvnError::WorkingCopyLocked { .. }),
            "expected WorkingCopyLocked, got {:?}",
            err
        );

        let summary = inspect_wc_db(tmp.path()).unwrap();
        assert_eq!(summary.store_pristine, Some(true));
    }
}
