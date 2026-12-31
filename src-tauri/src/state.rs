use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use tauri::AppHandle;

use crate::config::ConfigStore;
use crate::error::SvnError;
use crate::svn::client::SvnClient;
use crate::svn::discovery::discover_svn_binary;
use crate::svn::runner::{ActiveTasks, SvnRunner};
use crate::watcher::WcWatcher;

pub struct AppState {
    pub config: Mutex<ConfigStore>,
    pub active_tasks: ActiveTasks,
    pub watcher: Mutex<WcWatcher>,
}

impl AppState {
    pub fn new(config_store: ConfigStore) -> Self {
        crate::svn::keychain::set_store_dir(config_store.dir().to_path_buf());
        Self {
            config: Mutex::new(config_store),
            active_tasks: Arc::new(Mutex::new(HashMap::new())),
            watcher: Mutex::new(WcWatcher::default()),
        }
    }

    pub fn client(&self, app: &AppHandle) -> Result<SvnClient, SvnError> {
        let custom_path = self
            .config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .data
            .settings
            .svn_binary_path
            .clone();

        let (bin, source) = discover_svn_binary(custom_path.as_deref())?;
        let runner = SvnRunner::new(bin, Some(app.clone()), Arc::clone(&self.active_tasks));
        SvnClient::with_source(runner, source)
    }
}
