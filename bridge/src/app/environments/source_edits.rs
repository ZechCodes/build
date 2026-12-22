//! Environment source updates share the project's serialized filesystem mutation.
use super::configuration::ConfigurationChecks;
use crate::app::projects::scoped_source_edit::SourceEditOperation;
use crate::app::projects::source_update::{
    checked_source_edit, remote_mutation_paths, source_update_paths, ObservedSourceUpdate,
    SerializedSourceUpdate, SourceEdit, SourceUpdateScope,
};
use crate::app::projects::{resolve_source_move, ProjectSource, SourceMoveClaim};
use crate::app::runtime::lifecycle::{LifecycleClaim, LifecycleSettlement};
use crate::app::{require_str, AppState, VerbReply};
use crate::lifecycle::{PendingState, SourceUpdated, UpdateSource, WorkspaceCheckout};
use crate::workspace::TopologyRevision;
use serde_json::{json, Value};

struct SourceAddress {
    environment: String,
    source: ProjectSource,
    revision: Option<TopologyRevision>,
    projects: Vec<String>,
    edit: SourceEdit,
    repositories: Vec<std::path::PathBuf>,
}

struct SourceSettlement {
    address: SourceAddress,
    held: Vec<SourceMoveClaim>,
}

impl LifecycleSettlement<ObservedSourceUpdate> for SourceSettlement {
    fn settle(
        self,
        app: &mut AppState,
        result: Result<ObservedSourceUpdate, String>,
    ) -> Result<VerbReply, String> {
        self.settle_source(app, result, None)
    }

    fn settle_claimed(
        self,
        app: &mut AppState,
        result: Result<ObservedSourceUpdate, String>,
        claim: &LifecycleClaim,
    ) -> Result<VerbReply, String> {
        self.settle_source(app, result, Some(claim))
    }
}

impl SourceSettlement {
    fn settle_source(
        self,
        app: &mut AppState,
        result: Result<ObservedSourceUpdate, String>,
        predecessor: Option<&LifecycleClaim>,
    ) -> Result<VerbReply, String> {
        match result {
            Ok(updated) => app.settle_environment_source_edit(
                self.address,
                updated.updated,
                self.held,
                predecessor,
            ),
            Err(error) => {
                app.observe_failed_environment_edit(self.address, error, self.held, predecessor)
            }
        }
    }
}

impl AppState {
    pub(super) fn claim_environment_source_moves(
        &self,
        id: &str,
        projects: &[String],
    ) -> Vec<SourceMoveClaim> {
        let mut claims = vec![self.projects.claim_environment_source_move(id)];
        claims.extend(
            projects
                .iter()
                .map(|project| self.projects.claim_project_source_move(project)),
        );
        claims
    }

    pub(crate) fn environment_update_source(
        &mut self,
        params: &Value,
    ) -> Result<crate::app::VerbReply, String> {
        if let Some(reply) =
            self.defer_scoped_source_edit(SourceEditOperation::EnvironmentUpdate, params)
        {
            return Ok(reply);
        }
        self.environment_update_source_claimed(params)
    }

    pub(in crate::app) fn environment_update_source_claimed(
        &mut self,
        params: &Value,
    ) -> Result<crate::app::VerbReply, String> {
        self.mark_device_lifecycle_dirty()?;
        let id = require_str(params, "environment_id")?;
        let source_id = require_str(params, "source_id")?;
        let source = self.environment_source(&id, &source_id)?.clone();
        let revision = self
            .projects
            .environment_source_topology_revision(&id, &source_id);
        let projects = self.environment_project_ids(&id);
        let path = params
            .get("path")
            .and_then(Value::as_str)
            .map(|path| self.environment_source_move(&id, &source, path))
            .transpose()?;
        let edit = checked_source_edit(params, &source, path)?;
        if !edit.needs_git() {
            let claims = self.claim_environment_source_moves(&id, &projects);
            return self.settle_environment_source_edit(
                SourceAddress {
                    environment: id,
                    source: source.clone(),
                    revision,
                    projects,
                    edit,
                    repositories: vec![],
                },
                SourceUpdated {
                    path: source.path,
                    is_git: source.is_git,
                    base_branch: source.base_branch,
                    checkouts_updated: 0,
                    checkouts_failed: vec![],
                },
                claims,
                None,
            );
        }
        let workspace_checkouts = if edit.remote.is_some() {
            self.environment_checkouts_cut_from(&id, &source)
        } else {
            Vec::new()
        };
        let mutation = UpdateSource {
            path: source.path.clone(),
            is_git: source.is_git,
            base_branch: source.base_branch.clone(),
            new_path: edit.path.clone(),
            new_base_branch: edit.base_branch.clone(),
            new_remote: edit.remote.clone(),
            workspace_checkouts,
        };
        let repositories = remote_mutation_paths(&mutation);
        let filesystem_paths = source_update_paths(&mutation);
        let origin_clock = mutation
            .new_remote
            .is_some()
            .then(|| self.projects.source_origin_clock());
        let mutation = SerializedSourceUpdate {
            mutation,
            captured: SourceUpdateScope::Environment {
                id: id.clone(),
                source: source.clone(),
            },
            revision: revision.clone(),
            state: self.source_validation_handle(),
            environments: None,
            configuration_probe: None,
            origin_clock,
        };
        let title = self.projects.environment(&id).unwrap().name.clone();
        let address = SourceAddress {
            environment: id,
            source: source.clone(),
            revision,
            projects,
            edit,
            repositories,
        };
        let deferred =
            self.defer_project_holding(source.path, title, PendingState::Updating, |app| {
                let held =
                    app.claim_environment_source_moves(&address.environment, &address.projects);
                (mutation, SourceSettlement { address, held })
            })?;
        Ok(deferred.with_filesystem_paths(filesystem_paths))
    }
    fn environment_source_move(
        &self,
        id: &str,
        source: &ProjectSource,
        path: &str,
    ) -> Result<std::path::PathBuf, String> {
        let candidate = resolve_source_move(path)?;
        self.validate_environment_source_path(id, Some(&source.id), &candidate)?;
        if candidate == source.path {
            return Ok(candidate);
        }
        if self
            .projects
            .environment(id)
            .unwrap()
            .sources
            .first()
            .is_some_and(|s| s.id == source.id)
        {
            return Err("The first folder is the environment's home and cannot move. Add the other folder as a source instead.".into());
        }
        self.refuse_environment_source_move(id, source)?;
        Ok(candidate)
    }
    fn environment_checkouts_cut_from(
        &self,
        id: &str,
        source: &ProjectSource,
    ) -> Vec<WorkspaceCheckout> {
        let projects = self.environment_project_ids(id);
        self.workspaces
            .list(None)
            .into_iter()
            .filter(|w| projects.contains(&w.project_id))
            .flat_map(|w| w.directories.iter().map(move |d| (&w.id, d)))
            .filter(|(_, d)| {
                d.source_id == source.id && d.source_path == source.path && d.path != source.path
            })
            .map(|(id, d)| WorkspaceCheckout {
                workspace_id: id.clone(),
                path: d.path.clone(),
            })
            .collect()
    }
    fn settle_environment_source_edit(
        &mut self,
        address: SourceAddress,
        updated: SourceUpdated,
        held: Vec<SourceMoveClaim>,
        predecessor: Option<&LifecycleClaim>,
    ) -> Result<crate::app::VerbReply, String> {
        let validation = (|| {
            self.validate_environment_source_path(
                &address.environment,
                Some(&address.source.id),
                &updated.path,
            )?;
            let current = self.environment_source(&address.environment, &address.source.id)?;
            if current.path != address.source.path
                || self
                    .projects
                    .environment_source_topology_revision(&address.environment, &address.source.id)
                    != address.revision
                || self.environment_project_ids(&address.environment) != address.projects
            {
                return Err("source changed while it was being edited".into());
            }
            Ok::<_, String>(())
        })();
        if let Err(error) = validation {
            return self.observe_failed_environment_edit(address, error, held, predecessor);
        }
        let moves = address
            .edit
            .path
            .as_ref()
            .is_some_and(|path| *path != address.source.path);
        let check_id = address.environment.clone();
        let check_source = address.source.id.clone();
        let revision = address.revision;
        let id = address.environment.clone();
        let source_id = address.source.id.clone();
        let sync_base = address.edit.sync_base;
        let checkouts_updated = updated.checkouts_updated;
        let failed = updated.checkouts_failed.iter().map(|f| json!({"workspace_id":f.workspace_id,"path":f.path.display().to_string(),"reason":f.reason})).collect::<Vec<_>>();
        self.defer_environment_configuration(
            &address.environment,
            |projects| {
                let source = projects
                    .environment_mut(&address.environment)
                    .ok_or("unknown environment")?
                    .sources
                    .iter_mut()
                    .find(|s| s.id == address.source.id)
                    .ok_or("source changed while it was being edited")?;
                source.path = updated.path;
                source.is_git = updated.is_git;
                source.base_branch = updated.base_branch;
                if let Some(name) = address.edit.name {
                    source.name = name;
                }
                if let Some(sync) = sync_base {
                    source.sync_base = Some(sync);
                }
                Ok(())
            },
            None,
            address.repositories,
            move |app, result| {
                drop(held);
                let mut row = result?;
                if sync_base == Some(true) {
                    app.request_environment_source_sync(&id, &source_id);
                }
                row["checkouts_updated"] = checkouts_updated.into();
                row["checkouts_failed"] = json!(failed);
                Ok(row)
            },
            ConfigurationChecks::checked(predecessor, move |app| {
                if app
                    .projects
                    .environment_source_topology_revision(&check_id, &check_source)
                    != revision
                {
                    return Err("source changed while it was being edited".into());
                }
                if moves {
                    app.refuse_environment_source_move(
                        &check_id,
                        app.environment_source(&check_id, &check_source)?,
                    )?;
                }
                Ok(())
            }),
        )
    }
    fn observe_failed_environment_edit(
        &mut self,
        address: SourceAddress,
        error: String,
        held: Vec<SourceMoveClaim>,
        predecessor: Option<&LifecycleClaim>,
    ) -> Result<crate::app::VerbReply, String> {
        self.defer_environment_configuration(
            &address.environment,
            |_| Ok(()),
            None,
            address.repositories,
            move |_, _| {
                drop(held);
                Err(error)
            },
            ConfigurationChecks::checked(predecessor, |_| Ok(())),
        )
    }
    pub(crate) fn environment_sync_source(
        &mut self,
        params: &Value,
    ) -> Result<crate::app::VerbReply, String> {
        if let Some(reply) =
            self.defer_scoped_source_edit(SourceEditOperation::EnvironmentSync, params)
        {
            return Ok(reply);
        }
        self.environment_sync_source_claimed(params)
    }

    pub(in crate::app) fn environment_sync_source_claimed(
        &mut self,
        params: &Value,
    ) -> Result<crate::app::VerbReply, String> {
        let id = require_str(params, "environment_id")?;
        let source_id = require_str(params, "source_id")?;
        let source = self.environment_source(&id, &source_id)?;
        if !source.is_git {
            return Err(
                "Build cannot sync a folder that is not a Git repository: it has no base branch."
                    .into(),
            );
        }
        if params
            .get("source_path")
            .and_then(Value::as_str)
            .is_some_and(|p| p != source.path.to_string_lossy())
        {
            return Err(crate::app::projects::MOVED_GIT_SOURCE.into());
        }
        self.request_environment_source_sync(&id, &source_id);
        Ok(json!({"pending":true}).into())
    }
}
