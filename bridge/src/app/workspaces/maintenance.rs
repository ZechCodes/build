//! Snapshot lifecycle discovery, staged on immutable workspace inputs.
use super::discovery::{Aliases, Discovery};
use super::{AppState, Value, Workspace};
use std::sync::Arc;

pub(in crate::app) struct WorkspaceSnapshotRefresh {
    discovery: Discovery,
    parked: Vec<Value>,
}

pub(in crate::app) struct WorkspaceChanges {
    aliases: Aliases,
    pub(in crate::app) returned: Vec<Value>,
    observations: Vec<Observation>,
}

struct Observation {
    source: Arc<Workspace>,
    registration: Option<u64>,
    capabilities: Option<Workspace>,
    reopen: bool,
}

impl WorkspaceSnapshotRefresh {
    pub(in crate::app) fn load(self) -> WorkspaceChanges {
        let returned = AppState::probe_parked_projects(self.parked);
        let aliases = self.discovery.load();
        let observations = aliases
            .rows
            .values()
            .filter_map(|row| Observation::load(row, aliases.registration(&row.project_id)))
            .collect();
        WorkspaceChanges {
            aliases,
            returned,
            observations,
        }
    }
}

impl Observation {
    fn load(source: &Arc<Workspace>, registration: Option<u64>) -> Option<Self> {
        if source.suspension.is_some() {
            return None;
        }
        let capabilities = source.observe_capabilities();
        // Capability discovery can reveal a repository in a finished directory.
        let reopen = capabilities.as_ref().unwrap_or(source).needs_reopen();
        (capabilities.is_some() || reopen).then(|| Self {
            source: Arc::clone(source),
            registration,
            capabilities,
            reopen,
        })
    }

    fn install(self, app: &mut AppState) -> Result<(), String> {
        if let Some(workspace) = self.capabilities {
            app.workspaces.apply_local_capabilities(workspace)?;
        }
        if self.reopen {
            app.workspaces.reopen(&self.source.id)?;
        }
        Ok(())
    }
}

impl AppState {
    pub(in crate::app) fn capture_workspace_snapshot_refresh(&self) -> WorkspaceSnapshotRefresh {
        WorkspaceSnapshotRefresh {
            discovery: Discovery::capture(self),
            parked: self.projects.parked().to_vec(),
        }
    }

    pub(in crate::app) fn install_workspace_snapshot_refresh(
        &mut self,
        changes: WorkspaceChanges,
    ) -> Vec<String> {
        // A deferred manifest writer owns its settlement. Leave those probes
        // for the next periodic pass rather than writing over its work.
        if self.device_registry_job_count() != 0 || self.project_deletion_in_progress {
            return Vec::new();
        }
        self.apply_workspace_refresh(changes, false)
    }

    /// Direct list calls and startup keep their immediate publication.
    pub(in crate::app) fn refresh_workspace_snapshot_observations(&mut self) {
        let mut refresh = self.capture_workspace_snapshot_refresh();
        refresh.parked.clear();
        self.apply_workspace_refresh(refresh.load(), true);
    }

    fn apply_workspace_refresh(&mut self, changes: WorkspaceChanges, publish: bool) -> Vec<String> {
        let version = changes.aliases.version();
        if !self.workspaces.accept_probe(version) {
            return Vec::new();
        }
        self.device_lifecycle_holds += 1;
        let revived = self.revive_observed_projects(changes.returned);
        let result = changes
            .aliases
            .install(self)
            .and_then(|_| self.install_workspace_observations(changes.observations, version));
        if let Err(error) = result {
            eprintln!("device sync workspace refresh: {error}");
        }
        if publish {
            self.publish_read_metadata();
        }
        self.device_lifecycle_holds -= 1;
        self.settle_device_lifecycle();
        revived
    }

    fn install_workspace_observations(
        &mut self,
        observations: Vec<Observation>,
        version: u64,
    ) -> Result<(), String> {
        let current = self.workspaces.snapshot_rows();
        let observations = observations
            .into_iter()
            .filter(|observation| {
                let source = &observation.source;
                current
                    .get(&source.id)
                    .is_some_and(|row| Arc::ptr_eq(row, source))
                    && self.workspaces.git_probe_is_current(source, version)
                    && self
                        .projects
                        .get(&source.project_id)
                        .map(|p| p.registration_generation)
                        == observation.registration
                    && !self.workspace_reserved(&source.id)
                    && !self.workspaces.manifest_publication_held(&source.id)
                    && self.refuse_archived_project(&source.project_id).is_ok()
            })
            .collect::<Vec<_>>();
        if observations.is_empty() {
            return Ok(());
        }
        self.mark_device_lifecycle_dirty()?;
        for observation in observations {
            let id = observation.source.id.clone();
            if let Err(error) = observation.install(self) {
                eprintln!("device sync workspace refresh {id}: {error}");
            }
        }
        Ok(())
    }
}
