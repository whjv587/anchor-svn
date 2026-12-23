use std::path::{Path, PathBuf};

use crate::error::SvnError;
use crate::svn::models::{AppConfig, AppSettings, RepoBookmark, ShelfItem, WorkingCopyBookmark};

const MAX_RECENT_COMMITS: usize = 30;

pub struct ConfigStore {
    config_path: PathBuf,
    shelves_dir: PathBuf,
    pub data: AppConfig,
}

impl ConfigStore {
    pub fn load(app_config_dir: PathBuf) -> Self {
        let config_path = app_config_dir.join("config.json");
        let shelves_dir = app_config_dir.join("shelves");
        let _ = std::fs::create_dir_all(&app_config_dir);
        let _ = std::fs::create_dir_all(&shelves_dir);

        let data = if config_path.is_file() {
            std::fs::read_to_string(&config_path)
                .ok()
                .and_then(|s| serde_json::from_str::<AppConfig>(&s).ok())
                .unwrap_or_default()
        } else {
            AppConfig::default()
        };

        Self {
            config_path,
            shelves_dir,
            data,
        }
    }

    pub fn shelves_dir(&self) -> &Path {
        &self.shelves_dir
    }

    pub fn save(&self) -> Result<(), SvnError> {
        if let Some(parent) = self.config_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_string_pretty(&self.data)?;
        std::fs::write(&self.config_path, json)?;
        Ok(())
    }

    pub fn upsert_working_copy(&mut self, bookmark: WorkingCopyBookmark) -> Result<(), SvnError> {
        if let Some(existing) = self
            .data
            .working_copies
            .iter_mut()
            .find(|wc| wc.path == bookmark.path)
        {
            existing.name = bookmark.name;
            existing.url = bookmark.url.or_else(|| existing.url.clone());
            existing.wc_format = bookmark.wc_format.or(existing.wc_format);
            existing.store_pristine = bookmark.store_pristine.or(existing.store_pristine);
            existing.last_opened = bookmark.last_opened;
        } else {
            self.data.working_copies.push(bookmark);
        }
        self.save()
    }

    pub fn remove_working_copy(&mut self, id: &str) -> Result<(), SvnError> {
        self.data
            .working_copies
            .retain(|wc| wc.id != id && wc.path != id);
        self.save()
    }

    pub fn upsert_repository(&mut self, repo: RepoBookmark) -> Result<(), SvnError> {
        if let Some(existing) = self
            .data
            .repositories
            .iter_mut()
            .find(|r| r.id == repo.id || r.url == repo.url)
        {
            existing.name = repo.name;
            existing.url = repo.url;
        } else {
            self.data.repositories.push(repo);
        }
        self.save()
    }

    pub fn remove_repository(&mut self, id: &str) -> Result<(), SvnError> {
        self.data.repositories.retain(|r| r.id != id);
        self.save()
    }

    pub fn update_settings(&mut self, settings: AppSettings) -> Result<(), SvnError> {
        self.data.settings = settings;
        self.save()
    }

    pub fn push_commit_message(&mut self, msg: &str) -> Result<(), SvnError> {
        let trimmed = msg.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        self.data.recent_commit_messages.retain(|m| m != trimmed);
        self.data
            .recent_commit_messages
            .insert(0, trimmed.to_string());
        if self.data.recent_commit_messages.len() > MAX_RECENT_COMMITS {
            self.data
                .recent_commit_messages
                .truncate(MAX_RECENT_COMMITS);
        }
        self.save()
    }

    pub fn add_shelf(&mut self, item: ShelfItem) -> Result<(), SvnError> {
        self.data.shelves.insert(0, item);
        self.save()
    }

    pub fn remove_shelf(&mut self, id: &str) -> Result<Option<ShelfItem>, SvnError> {
        let idx = self.data.shelves.iter().position(|s| s.id == id);
        let removed = idx.map(|i| self.data.shelves.remove(i));
        self.save()?;
        Ok(removed)
    }

    pub fn get_shelf(&self, id: &str) -> Option<&ShelfItem> {
        self.data.shelves.iter().find(|s| s.id == id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn upserts_and_removes_working_copy_and_repository() {
        let tmp = TempDir::new().unwrap();
        let mut store = ConfigStore::load(tmp.path().to_path_buf());

        store
            .upsert_working_copy(WorkingCopyBookmark {
                id: "/tmp/wc1".into(),
                name: "wc1".into(),
                path: "/tmp/wc1".into(),
                url: Some("https://svn.example.com/repo/branches/feat".into()),
                wc_format: Some(32),
                store_pristine: Some(false),
                last_opened: "2026-12-23T00:00:00Z".into(),
            })
            .unwrap();
        assert_eq!(store.data.working_copies.len(), 1);

        store.remove_working_copy("/tmp/wc1").unwrap();
        assert!(store.data.working_copies.is_empty());

        store
            .upsert_repository(RepoBookmark {
                id: "repo-1".into(),
                name: "feat".into(),
                url: "https://svn.example.com/repo/branches/feat".into(),
            })
            .unwrap();
        assert_eq!(store.data.repositories.len(), 1);

        store.remove_repository("repo-1").unwrap();
        assert!(store.data.repositories.is_empty());

        let reloaded = ConfigStore::load(tmp.path().to_path_buf());
        assert!(reloaded.data.working_copies.is_empty());
        assert!(reloaded.data.repositories.is_empty());
    }
}
