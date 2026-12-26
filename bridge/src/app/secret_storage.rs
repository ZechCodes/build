//! Startup composition only. No secret methods enter RPC dispatch.
use super::AppState;
use crate::secrets::{SecretError, SecretService, SweeperHandle};
use crate::store::StoreWriter;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

mod revision;
pub(in crate::app) use revision::{MembershipRevision, MembershipWrite};

impl AppState {
    /// Called before sharing AppState. Disk work never runs under its mutex.
    pub fn with_secret_vault(
        self,
        state_root: &Path,
        device_id: &str,
    ) -> Result<Self, SecretError> {
        self.with_secret_vault_using(state_root, device_id, SecretService::open)
    }

    pub(in crate::app) fn with_secret_vault_using(
        mut self,
        state_root: &Path,
        device_id: &str,
        open: impl FnOnce(&Path, &str, StoreWriter) -> Result<SecretService, SecretError>,
    ) -> Result<Self, SecretError> {
        self.secret_state_root = Some(state_root.to_path_buf());
        self.session_registry.set_secret_device(device_id);
        self.secret_service = None;
        let config = self.config_value(&self.projects_dir, self.default_harness, self.isolation);
        if self.reconcile_secret_membership(&config).is_err() {
            eprintln!("secret vault unavailable");
            return Ok(self);
        }
        if let Some(store) = &self.store {
            let changes = Arc::clone(&self.changes);
            store
                .writer()
                .set_secret_change_observer(Arc::new(move |facts| {
                    changes.enqueue_secret_changes(facts);
                }));
            let changes = Arc::clone(&self.changes);
            store
                .writer()
                .set_task_secret_observer(Arc::new(move |project, id, revision| {
                    changes.note_task_secret_change(project, id, revision);
                }));
        }
        if self.validate_secret_storage_layout(state_root).is_err() {
            eprintln!("secret vault unavailable");
            return Ok(self);
        }
        let opened = self
            .store
            .as_ref()
            .ok_or(SecretError::Unavailable)
            .and_then(|store| open(state_root, device_id, store.writer()));
        match opened {
            Ok(service) => self.secret_service = Some(service),
            Err(error @ SecretError::VaultFormatFloor) => {
                eprintln!("secret vault unavailable. {error}")
            }
            Err(_) => eprintln!("secret vault unavailable"),
        }
        Ok(self)
    }

    pub(in crate::app) fn reconcile_secret_membership(
        &self,
        config: &serde_json::Value,
    ) -> Result<(), String> {
        if let Some(store) = &self.store {
            store
                .writer()
                .secrets_reconcile_config(config)
                .map_err(|error| error.to_string())?;
        }

        self.secret_membership_dirty.set(false);
        self.publish_secret_project_routes(config);
        Ok(())
    }

    /// Membership uncertainty is independent of long-running registry jobs.
    pub(in crate::app) fn mark_secret_membership_dirty(&self) -> Result<(), String> {
        if let Some(store) = &self.store {
            store
                .writer()
                .mark_sync_dirty("secrets", "membership", crate::store::sync::now_ms())
                .map_err(|error| error.to_string())?;
        }
        self.secret_membership_dirty.set(true);
        Ok(())
    }

    pub(in crate::app) fn persist_secret_membership_config(
        &self,
        path: Option<&Path>,
        config: &serde_json::Value,
    ) -> Result<(), String> {
        let writes = self.device_signals.config_writes();
        let _slot = writes.claim();
        let mut config = config.clone();
        writes.with_committed_settings(&mut config);
        let config = &config;
        let _revision = self.secret_membership_revision.begin()?;
        self.mark_secret_membership_dirty()?;
        if let Some(path) = path {
            if let Err(error) = self.write_config_file(path, config) {
                // A reported file-write error never replaces current config;
                // the projection has not changed, so only cancel its fence.
                if let Some(store) = &self.store {
                    store
                        .writer()
                        .secrets_cancel_membership_write()
                        .map_err(|e| e.to_string())?;
                }
                self.secret_membership_dirty.set(false);
                self.changes.wake_secret_publications();
                return Err(error);
            }
        }
        self.reconcile_secret_membership(config)
    }

    /// All project admission doors use the same resolved device-vault fence.
    pub(in crate::app) fn validate_secret_source(&self, path: &Path) -> Result<(), String> {
        if let Some(root) = &self.secret_state_root {
            crate::config::vault::validate_tree("project source", path, root)?;
        }
        Ok(())
    }

    pub(in crate::app) fn validate_secret_project(
        &self,
        project: &super::projects::Project,
    ) -> Result<(), String> {
        self.validate_secret_source(&project.repo_path)?;
        for source in &project.sources {
            self.validate_secret_source(&source.path)?;
        }
        Ok(())
    }

    fn validate_secret_storage_layout(&self, state_root: &Path) -> Result<(), String> {
        for path in [&self.projects_dir, &self.worktrees_root] {
            crate::config::vault::validate_tree("project storage root", path, state_root)?;
        }
        for path in self.workspaces.location_paths() {
            crate::config::vault::validate_tree("workspace location", path, state_root)?;
        }
        for project in self.projects.iter() {
            for path in std::iter::once(&project.repo_path)
                .chain(project.sources.iter().map(|source| &source.path))
            {
                crate::config::vault::validate_tree("project source", path, state_root)?;
            }
        }
        for entry in self.projects.parked() {
            validate_parked_sources(entry, state_root)?;
        }
        self.validate_secret_workspace_layout(state_root)
    }

    fn validate_secret_workspace_layout(&self, state_root: &Path) -> Result<(), String> {
        for workspace in self.workspaces.list(None) {
            crate::config::vault::validate_tree("workspace root", &workspace.root, state_root)?;
            for directory in &workspace.directories {
                crate::config::vault::validate_tree(
                    "workspace directory",
                    &directory.path,
                    state_root,
                )?;
            }
        }
        for run in self.runs.values() {
            crate::config::vault::validate_tree("run worktree", &run.worktree.path, state_root)?;
        }
        Ok(())
    }

    /// Internal composition handle for the subsequent authority/audit layer.
    pub fn secret_service(&self) -> Option<SecretService> {
        self.secret_service.clone()
    }

    pub fn spawn_secret_sweeper(&self) -> Option<SweeperHandle> {
        self.secret_service
            .as_ref()
            .map(|service| service.spawn_sweeper(Duration::from_secs(60)))
    }
}

#[cfg(test)]
mod absent_config_tests;
#[cfg(test)]
mod tests;

fn validate_parked_sources(entry: &serde_json::Value, state_root: &Path) -> Result<(), String> {
    if let Some(path) = entry.get("path").and_then(serde_json::Value::as_str) {
        crate::config::vault::validate_tree(
            "parked project",
            &super::expand_tilde(path),
            state_root,
        )?;
    }
    let sources = entry
        .get("sources")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten();
    for source in sources {
        if let Some(path) = source.get("path").and_then(serde_json::Value::as_str) {
            crate::config::vault::validate_tree(
                "parked project source",
                &super::expand_tilde(path),
                state_root,
            )?;
        }
    }
    Ok(())
}
