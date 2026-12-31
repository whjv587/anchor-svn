use std::path::{Path, PathBuf};

use crate::error::SvnError;
use crate::svn::models::{
    AppConfig, AppSettings, BookmarkGroup, RepoBookmark, ShelfItem, WorkingCopyBookmark,
};

const MAX_RECENT_COMMITS: usize = 30;

fn normalize_opt_text(raw: Option<String>) -> Option<String> {
    raw.and_then(|s| {
        let trimmed = s.trim().to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    })
}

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

    pub fn dir(&self) -> &Path {
        self.config_path.parent().unwrap_or_else(|| Path::new("."))
    }

    pub fn save(&self) -> Result<(), SvnError> {
        if let Some(parent) = self.config_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_string_pretty(&self.data)?;
        std::fs::write(&self.config_path, json)?;
        Ok(())
    }

    pub fn upsert_working_copy(&mut self, mut bookmark: WorkingCopyBookmark) -> Result<(), SvnError> {
        bookmark.label = normalize_opt_text(bookmark.label);
        if let Some(existing) = self
            .data
            .working_copies
            .iter_mut()
            .find(|wc| wc.path == bookmark.path)
        {
            existing.name = bookmark.name;
            // Preserve custom label and group assignment during metadata refreshes
            if bookmark.label.is_some() {
                existing.label = bookmark.label;
            }
            if bookmark.group_id.is_some() {
                existing.group_id = bookmark.group_id;
            }
            existing.url = bookmark.url.or_else(|| existing.url.clone());
            existing.wc_format = bookmark.wc_format.or(existing.wc_format);
            existing.store_pristine = bookmark.store_pristine.or(existing.store_pristine);
            existing.last_opened = bookmark.last_opened;
        } else {
            self.data.working_copies.push(bookmark);
        }
        self.save()
    }

    pub fn set_working_copy_label(
        &mut self,
        id: &str,
        label: Option<String>,
    ) -> Result<(), SvnError> {
        let normalized = normalize_opt_text(label);
        if let Some(existing) = self
            .data
            .working_copies
            .iter_mut()
            .find(|wc| wc.id == id || wc.path == id)
        {
            existing.label = normalized;
            self.save()?;
        }
        Ok(())
    }

    pub fn set_working_copy_group(
        &mut self,
        id: &str,
        group_id: Option<String>,
    ) -> Result<(), SvnError> {
        let valid_group_id = normalize_opt_text(group_id).filter(|gid| {
            self.data
                .groups
                .iter()
                .any(|g| g.id == *gid && g.scope == "wc")
        });
        if let Some(existing) = self
            .data
            .working_copies
            .iter_mut()
            .find(|wc| wc.id == id || wc.path == id)
        {
            existing.group_id = valid_group_id;
            self.save()?;
        }
        Ok(())
    }

    pub fn remove_working_copy(&mut self, id: &str) -> Result<(), SvnError> {
        self.data
            .working_copies
            .retain(|wc| wc.id != id && wc.path != id);
        self.save()
    }

    pub fn upsert_repository(&mut self, mut repo: RepoBookmark) -> Result<(), SvnError> {
        repo.label = normalize_opt_text(repo.label);
        if let Some(existing) = self
            .data
            .repositories
            .iter_mut()
            .find(|r| r.id == repo.id || r.url == repo.url)
        {
            existing.name = repo.name;
            if repo.label.is_some() {
                existing.label = repo.label;
            }
            if repo.group_id.is_some() {
                existing.group_id = repo.group_id;
            }
            existing.url = repo.url;
        } else {
            self.data.repositories.push(repo);
        }
        self.save()
    }

    pub fn set_repository_label(
        &mut self,
        id: &str,
        label: Option<String>,
    ) -> Result<(), SvnError> {
        let normalized = normalize_opt_text(label);
        if let Some(existing) = self
            .data
            .repositories
            .iter_mut()
            .find(|r| r.id == id || r.url == id)
        {
            existing.label = normalized;
            self.save()?;
        }
        Ok(())
    }

    pub fn set_repository_group(
        &mut self,
        id: &str,
        group_id: Option<String>,
    ) -> Result<(), SvnError> {
        let valid_group_id = normalize_opt_text(group_id).filter(|gid| {
            self.data
                .groups
                .iter()
                .any(|g| g.id == *gid && g.scope == "repo")
        });
        if let Some(existing) = self
            .data
            .repositories
            .iter_mut()
            .find(|r| r.id == id || r.url == id)
        {
            existing.group_id = valid_group_id;
            self.save()?;
        }
        Ok(())
    }

    pub fn remove_repository(&mut self, id: &str) -> Result<(), SvnError> {
        self.data.repositories.retain(|r| r.id != id);
        self.save()
    }

    pub fn upsert_bookmark_group(&mut self, mut group: BookmarkGroup) -> Result<(), SvnError> {
        let trimmed_name = group.name.trim().to_string();
        if trimmed_name.is_empty() {
            return Ok(());
        }
        group.name = trimmed_name;
        group.scope = if group.scope == "repo" {
            "repo".to_string()
        } else {
            "wc".to_string()
        };
        group.color = normalize_opt_text(group.color);

        if let Some(existing) = self.data.groups.iter_mut().find(|g| g.id == group.id) {
            existing.name = group.name;
            existing.collapsed = group.collapsed;
            existing.color = group.color.or_else(|| existing.color.clone());
        } else {
            self.data.groups.push(group);
        }
        self.save()
    }

    pub fn remove_bookmark_group(&mut self, id: &str) -> Result<(), SvnError> {
        self.data.groups.retain(|g| g.id != id);
        // Deleting a group must NEVER remove working copies or repositories;
        // unassign members so they return to the ungrouped section.
        for wc in &mut self.data.working_copies {
            if wc.group_id.as_deref() == Some(id) {
                wc.group_id = None;
            }
        }
        for repo in &mut self.data.repositories {
            if repo.group_id.as_deref() == Some(id) {
                repo.group_id = None;
            }
        }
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

    /// Automatic backups of a working copy beyond the latest few.
    pub fn expired_auto_shelves(&self, wc_path: &str) -> Vec<ShelfItem> {
        const KEPT: usize = 5;
        let auto = self.data.shelves.iter().filter(|s| s.auto && s.wc_path == wc_path);
        auto.skip(KEPT).cloned().collect()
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
                label: None,
                group_id: None,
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
                label: None,
                group_id: None,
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

    #[test]
    fn persists_labels_and_groups_and_preserves_on_refresh() {
        let tmp = TempDir::new().unwrap();
        let mut store = ConfigStore::load(tmp.path().to_path_buf());

        store
            .upsert_working_copy(WorkingCopyBookmark {
                id: "/tmp/trunk".into(),
                name: "trunk".into(),
                label: None,
                group_id: None,
                path: "/tmp/trunk".into(),
                url: Some("https://svn.example.com/prod/trunk".into()),
                wc_format: Some(32),
                store_pristine: Some(true),
                last_opened: "2026-12-23T00:00:00Z".into(),
            })
            .unwrap();

        store
            .upsert_bookmark_group(BookmarkGroup {
                id: "grp-1".into(),
                name: "生产项目".into(),
                scope: "wc".into(),
                collapsed: false,
                color: Some("blue".into()),
            })
            .unwrap();

        store
            .set_working_copy_label("/tmp/trunk", Some("  trunk-生产环境  ".into()))
            .unwrap();
        store
            .set_working_copy_group("/tmp/trunk", Some("grp-1".into()))
            .unwrap();

        // Simulate metadata refresh via upsert_working_copy with label=None, group_id=None
        store
            .upsert_working_copy(WorkingCopyBookmark {
                id: "/tmp/trunk".into(),
                name: "trunk".into(),
                label: None,
                group_id: None,
                path: "/tmp/trunk".into(),
                url: Some("https://svn.example.com/prod/trunk".into()),
                wc_format: Some(32),
                store_pristine: Some(false),
                last_opened: "2026-12-24T00:00:00Z".into(),
            })
            .unwrap();

        let reloaded = ConfigStore::load(tmp.path().to_path_buf());
        assert_eq!(reloaded.data.groups.len(), 1);
        assert_eq!(reloaded.data.working_copies[0].label.as_deref(), Some("trunk-生产环境"));
        assert_eq!(reloaded.data.working_copies[0].group_id.as_deref(), Some("grp-1"));

        // Reset label to default by passing blank string
        store.set_working_copy_label("/tmp/trunk", Some("   ".into())).unwrap();
        assert_eq!(store.data.working_copies[0].label, None);

        // Removing group unassigns working copy without deleting it
        store.remove_bookmark_group("grp-1").unwrap();
        assert!(store.data.groups.is_empty());
        assert_eq!(store.data.working_copies.len(), 1);
        assert_eq!(store.data.working_copies[0].group_id, None);
    }

    #[test]
    fn loads_legacy_config_without_groups_or_labels() {
        let tmp = TempDir::new().unwrap();
        let legacy_json = r#"{
            "workingCopies": [{
                "id": "/tmp/legacy",
                "name": "legacy",
                "path": "/tmp/legacy",
                "url": "https://svn.example.com/legacy",
                "wcFormat": 31,
                "storePristine": true,
                "lastOpened": "2026-01-01T00:00:00Z"
            }],
            "repositories": [{
                "id": "r1",
                "name": "repo",
                "url": "https://svn.example.com/repo"
            }],
            "settings": {
                "svnBinaryPath": null,
                "language": "zh",
                "theme": "system",
                "defaultStorePristine": null,
                "defaultCompatibleVersion": "1.15",
                "externalEditor": null
            },
            "recentCommitMessages": [],
            "shelves": []
        }"#;
        std::fs::write(tmp.path().join("config.json"), legacy_json).unwrap();

        let store = ConfigStore::load(tmp.path().to_path_buf());
        assert_eq!(store.data.working_copies.len(), 1);
        assert_eq!(store.data.working_copies[0].label, None);
        assert_eq!(store.data.working_copies[0].group_id, None);
        assert_eq!(store.data.repositories.len(), 1);
        assert!(store.data.groups.is_empty());
    }
}
