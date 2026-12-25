use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use tauri::{AppHandle, Emitter};

/// Maximum number of working copies kept simultaneously watched in the LRU pool.
/// Keeping recently visited working copies watched avoids tearing down and
/// recursively re-registering OS watchers on every switch, while allowing
/// background file edits to invalidate inactive working copy caches.
pub const MAX_WATCHED_WCS: usize = 6;

struct WatchedEntry {
    _watcher: RecommendedWatcher,
    last_used: Instant,
}

pub struct WcWatcher {
    entries: HashMap<PathBuf, WatchedEntry>,
    max_entries: usize,
}

impl Default for WcWatcher {
    fn default() -> Self {
        Self::with_capacity(MAX_WATCHED_WCS)
    }
}

impl WcWatcher {
    pub fn with_capacity(max_entries: usize) -> Self {
        Self {
            entries: HashMap::new(),
            max_entries: max_entries.max(1),
        }
    }

    /// Marks `path` as most-recently-used if already watched.
    /// Returns `true` on cache hit (O(1), zero OS watcher churn).
    pub fn touch_if_watched(&mut self, path: &Path) -> bool {
        if let Some(entry) = self.entries.get_mut(path) {
            entry.last_used = Instant::now();
            return true;
        }
        false
    }

    /// Inserts a newly created watcher into the pool, evicting the
    /// least-recently-used watcher if the pool is at capacity.
    pub fn insert_watcher(&mut self, path: PathBuf, watcher: RecommendedWatcher) {
        if self.entries.contains_key(&path) {
            self.entries.insert(
                path,
                WatchedEntry {
                    _watcher: watcher,
                    last_used: Instant::now(),
                },
            );
            return;
        }

        while self.entries.len() >= self.max_entries {
            if let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, v)| v.last_used)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&oldest_key);
            } else {
                break;
            }
        }

        self.entries.insert(
            path,
            WatchedEntry {
                _watcher: watcher,
                last_used: Instant::now(),
            },
        );
    }

    /// Removes a specific working copy from the watcher pool (e.g. when removed).
    pub fn unwatch(&mut self, path: &Path) -> bool {
        self.entries.remove(path).is_some()
    }

    pub fn stop(&mut self) {
        self.entries.clear();
    }

    pub fn is_watched(&self, path: &Path) -> bool {
        self.entries.contains_key(path)
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }
}

/// Creates and registers a recursive OS file watcher for `path`.
/// Designed to run inside `tokio::task::spawn_blocking` outside any mutex lock
/// so large directory trees never stall the Tauri IPC thread.
pub fn create_watcher(app: AppHandle, path: PathBuf) -> notify::Result<RecommendedWatcher> {
    let last_emit = Arc::new(Mutex::new(Instant::now() - Duration::from_secs(10)));
    let wc_str = path.to_string_lossy().to_string();

    let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
        if let Ok(event) = res {
            let all_noisy_svn = event.paths.iter().all(|p| {
                let s = p.to_string_lossy();
                s.contains("/.svn/tmp")
                    || s.contains("/.svn/pristine")
                    || s.contains("\\.svn\\tmp")
                    || s.contains("\\.svn\\pristine")
                    || s.ends_with(".svn/wc.db-journal")
                    || s.ends_with(".svn/wc.db-wal")
                    || s.ends_with(".svn/wc.db-shm")
            });
            if all_noisy_svn || event.paths.is_empty() {
                return;
            }

            let should_emit = {
                let mut guard = last_emit.lock().unwrap_or_else(|e| e.into_inner());
                if guard.elapsed() >= Duration::from_millis(350) {
                    *guard = Instant::now();
                    true
                } else {
                    false
                }
            };

            if should_emit {
                let _ = app.emit("wc:fs-changed", &wc_str);
            }
        }
    })?;

    watcher.watch(&path, RecursiveMode::Recursive)?;
    Ok(watcher)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dummy_watcher() -> RecommendedWatcher {
        notify::recommended_watcher(|_| {}).expect("create recommended watcher")
    }

    #[test]
    fn lru_pool_reuses_and_evicts_oldest_watcher() {
        let mut pool = WcWatcher::with_capacity(2);
        let a = PathBuf::from("/tmp/wc-a");
        let b = PathBuf::from("/tmp/wc-b");
        let c = PathBuf::from("/tmp/wc-c");

        pool.insert_watcher(a.clone(), dummy_watcher());
        std::thread::sleep(Duration::from_millis(5));
        pool.insert_watcher(b.clone(), dummy_watcher());
        assert_eq!(pool.len(), 2);

        // Touch A so B becomes least-recently-used
        std::thread::sleep(Duration::from_millis(5));
        assert!(pool.touch_if_watched(&a));
        assert!(!pool.touch_if_watched(&c));

        pool.insert_watcher(c.clone(), dummy_watcher());
        assert_eq!(pool.len(), 2);
        assert!(pool.is_watched(&a));
        assert!(!pool.is_watched(&b));
        assert!(pool.is_watched(&c));

        assert!(pool.unwatch(&a));
        assert!(!pool.is_watched(&a));
        assert_eq!(pool.len(), 1);
    }
}
