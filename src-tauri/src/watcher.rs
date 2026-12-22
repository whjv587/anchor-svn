use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use tauri::{AppHandle, Emitter};

pub struct WcWatcher {
    watcher: Option<RecommendedWatcher>,
    watched_path: Option<PathBuf>,
    last_emit: Arc<Mutex<Instant>>,
}

impl Default for WcWatcher {
    fn default() -> Self {
        Self {
            watcher: None,
            watched_path: None,
            last_emit: Arc::new(Mutex::new(Instant::now() - Duration::from_secs(10))),
        }
    }
}

impl WcWatcher {
    pub fn watch(&mut self, app: AppHandle, path: &Path) -> notify::Result<()> {
        if self.watched_path.as_deref() == Some(path) {
            return Ok(());
        }

        // Drop previous watcher
        self.watcher = None;
        self.watched_path = None;

        let last_emit = Arc::clone(&self.last_emit);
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

        watcher.watch(path, RecursiveMode::Recursive)?;
        self.watcher = Some(watcher);
        self.watched_path = Some(path.to_path_buf());
        Ok(())
    }

    pub fn stop(&mut self) {
        self.watcher = None;
        self.watched_path = None;
    }
}
