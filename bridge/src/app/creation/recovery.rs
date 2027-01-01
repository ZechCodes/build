use super::*;
use crate::workspace::{Workspace, WorkspaceRegistry};
use std::path::{Component, Path, PathBuf};

pub(super) const DESTINATION_REFUSAL: &str = "Creation recovery is blocking this destination. If its drive is disconnected, reconnect the drive and restart the bridge.";
const GLOBAL_REFUSAL: &str =
    "Creation recovery could not determine an earlier destination. New creations are blocked.";
const MISSING_DESTINATION: &str = "a previously prepared creation destination is missing";
const UNREADABLE_DESTINATION: &str = "a previously prepared creation destination is unreadable";
const UNPROVEN_WORKSPACE: &str = "the ready workspace ownership proof could not be restored";

#[derive(Default)]
pub(in crate::app) struct RecoveryDestination {
    project_key: Option<String>,
    environment_id: Option<String>,
    paths: Vec<PathBuf>,
}

impl RecoveryDestination {
    fn from_record(record: &MutationRecord) -> Self {
        let evidence = &record.execution;
        let paths = [&evidence["workspace"]["root"], &evidence["source_root"]]
            .into_iter()
            .chain(managed_sources(evidence).map(|entry| &entry["source"]["path"]))
            .filter_map(path_binding)
            .map(Path::to_path_buf)
            .collect();
        Self {
            project_key: binding(&evidence["project_key"]).map(str::to_owned),
            environment_id: binding(&evidence["environment_id"])
                .or_else(|| binding(&record.scope["environment_id"]))
                .map(str::to_owned),
            paths,
        }
    }

    fn is_indeterminate(&self) -> bool {
        self.project_key.is_none() && self.environment_id.is_none() && self.paths.is_empty()
    }

    fn overlaps_path(&self, path: &Path) -> bool {
        self.paths
            .iter()
            .any(|blocked| path.starts_with(blocked) || blocked.starts_with(path))
    }

    fn refusal(
        &self,
        project_key: Option<&str>,
        environment_id: Option<&str>,
    ) -> Option<&'static str> {
        if self.is_indeterminate() {
            return Some(GLOBAL_REFUSAL);
        }
        ((project_key.is_some() && self.project_key.as_deref() == project_key)
            || (environment_id.is_some() && self.environment_id.as_deref() == environment_id))
            .then_some(DESTINATION_REFUSAL)
    }
}

pub(super) fn restore(
    state: &AppMutex,
    writer: &StoreWriter,
    record: MutationRecord,
) -> Result<(), String> {
    let mut destination = RecoveryDestination::from_record(&record);
    let reason = if let Some(reason) = record.creation_recovery_refusal.as_deref() {
        if matches!(
            reason,
            MISSING_DESTINATION | UNREADABLE_DESTINATION | UNPROVEN_WORKSPACE
        ) && finish_if_restored(state, writer, &record, &destination)?
        {
            return Ok(());
        }
        reason
    } else {
        let reason = recovery_failure(&record, &destination)
            .or_else(|| {
                ready_workspace(state, &record)
                    .err()
                    .map(|_| UNPROVEN_WORKSPACE)
            })
            .or_else(|| {
                let mut app = state.lock().unwrap();
                if app.hold_creation_sources(&record.execution).is_err() {
                    return Some("the managed source destination fence could not be restored");
                }
                app.hold_creation_agent(&record);
                app.track_creation_workspace(&record.execution);
                None
            });
        let Some(reason) = reason else {
            return Ok(());
        };
        writer
            .refuse_creation_recovery(&record, reason)
            .map_err(|error| format!("persist creation recovery refusal: {error}"))?;
        reason
    };
    eprintln!(
        "creation recovery blocked {} operation {}: {reason}",
        record.method, record.operation_id
    );
    let resolved = destination
        .paths
        .iter()
        .filter_map(|path| {
            let resolved = crate::worktree::canonical_planned_path(path);
            (resolved != *path).then_some(resolved)
        })
        .collect::<Vec<_>>();
    destination.paths.extend(resolved);
    let mut app = state.lock().unwrap();
    if path_binding(&record.execution["workspace"]["root"]).is_some() {
        app.track_creation_workspace(&record.execution);
    }
    app.creation_recovery_blocks
        .insert(record.command_id, destination);
    Ok(())
}

fn finish_if_restored(
    state: &AppMutex,
    writer: &StoreWriter,
    record: &MutationRecord,
    destination: &RecoveryDestination,
) -> Result<bool, String> {
    if record.state != "unknown" || recovery_failure(record, destination).is_some() {
        return Ok(false);
    }
    let Ok(Some(workspace)) = ready_workspace(state, record) else {
        return Ok(false);
    };
    if record.method != "workspace.create"
        && !sources::restored_sources_have_ownership(&record.execution)
    {
        return Ok(false);
    }
    let result = {
        let app = state.lock().unwrap();
        execution::restored_creation_result(&app, record, &workspace)
    };
    let Ok(result) = result else {
        return Ok(false);
    };
    writer
        .finish_restored_creation(record, result)
        .map_err(|error| format!("publish restored creation: {error}"))?;
    let mut app = state.lock().unwrap();
    app.creation_recovery_blocks.remove(&record.command_id);
    app.release_creation_workspace(&record.execution);
    eprintln!(
        "creation recovery confirmed restored {} operation {}",
        record.method, record.operation_id
    );
    Ok(true)
}

fn ready_workspace(state: &AppMutex, record: &MutationRecord) -> Result<Option<Workspace>, String> {
    if record.execution["workspace"]["status"] != "ready" || cleanup_pending(record) {
        return Ok(None);
    }
    let reserved: Workspace = serde_json::from_value(record.execution["workspace"].clone())
        .map_err(|error| error.to_string())?;
    let registry_root = state.lock().unwrap().workspaces.root().to_path_buf();
    WorkspaceRegistry::prove_published_creation(&registry_root, &reserved)?;
    let app = state.lock().unwrap();
    let workspace = app
        .workspaces
        .recovered_creation_workspace(&reserved)?
        .ok_or("ready workspace is not in the canonical registry")?;
    Ok(Some(workspace))
}

fn recovery_failure(
    record: &MutationRecord,
    destination: &RecoveryDestination,
) -> Option<&'static str> {
    if record.state == "committed" {
        return Some("the committed result has no creation publication adapter");
    }
    let evidence = &record.execution;
    if destination.is_indeterminate() || !has_destination_evidence(record) {
        return Some("the saved creation destination is incomplete");
    }
    if cleanup_pending(record) {
        return None;
    }
    workspace_failure(&evidence["workspace"]).or_else(|| {
        if evidence["sources_prepared"] == true {
            return managed_sources(evidence)
                .find_map(|entry| directory_failure(&entry["source"]["path"]));
        }
        None
    })
}

fn cleanup_pending(record: &MutationRecord) -> bool {
    let evidence = &record.execution;
    record.state == "reconciling"
        || evidence["effect_state"] == "settled"
        || !evidence["residue"].is_null()
        || !evidence["failure_intent"].is_null()
}

fn has_destination_evidence(record: &MutationRecord) -> bool {
    let evidence = &record.execution;
    let workspace = &evidence["workspace"];
    let workspace_present =
        binding(&workspace["id"]).is_some() && path_binding(&workspace["root"]).is_some();
    if record.method == "workspace.create" {
        return workspace_present;
    }
    (workspace.is_null() || workspace_present)
        && managed_sources(evidence).all(|entry| {
            binding(&evidence["source_owner"]).is_some()
                && path_binding(&entry["source"]["path"]).is_some()
        })
}

fn workspace_failure(workspace: &Value) -> Option<&'static str> {
    let mut ready_directories = workspace["directories"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|directory| directory["status"] == "ready");
    if workspace["status"] == "ready" || ready_directories.clone().next().is_some() {
        return directory_failure(&workspace["root"]).or_else(|| {
            ready_directories.find_map(|directory| directory_failure(&directory["path"]))
        });
    }
    None
}

fn directory_failure(path: &Value) -> Option<&'static str> {
    let Some(path) = path_binding(path) else {
        return Some("the saved creation destination is incomplete");
    };
    if path.is_symlink() {
        return Some("a previously prepared creation destination has been replaced by a symlink");
    }
    match std::fs::read_dir(path) {
        Ok(_) => None,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(MISSING_DESTINATION),
        Err(_) => Some(UNREADABLE_DESTINATION),
    }
}

fn managed_sources(evidence: &Value) -> impl Iterator<Item = &Value> {
    evidence["source_plan"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|entry| entry["remote"].is_string())
}

fn binding(value: &Value) -> Option<&str> {
    value.as_str().filter(|binding| !binding.is_empty())
}

fn path_binding(value: &Value) -> Option<&Path> {
    binding(value).map(Path::new).filter(|path| {
        path.is_absolute()
            && !path
                .components()
                .any(|component| component == Component::ParentDir)
    })
}

impl AppState {
    pub(in crate::app) fn refuse_creation_recovery(
        &self,
        method: &str,
        params: &Value,
    ) -> Result<(), String> {
        if self.creation_recovery_blocks.is_empty() {
            return Ok(());
        }
        let project = params["project_id"]
            .as_str()
            .and_then(|id| self.projects.get(id));
        let project_key = project.map(|project| project.project_key.as_str());
        let environment_id = if method == "environment.create_project" {
            params["environment_id"].as_str()
        } else {
            None
        };
        for blocked in self.creation_recovery_blocks.values() {
            if let Some(refusal) = blocked.refusal(project_key, environment_id) {
                return Err(refusal.into());
            }
        }
        if method == "workspace.create" {
            if let Some(id) = params["project_id"].as_str() {
                self.refuse_creation_recovery_path(&self.workspaces.creation_directory(id)?)?;
            }
        }
        Ok(())
    }

    pub(in crate::app) fn refuse_creation_recovery_path(&self, path: &Path) -> Result<(), String> {
        if self
            .creation_recovery_blocks
            .values()
            .any(|block| block.overlaps_path(path))
        {
            return Err(DESTINATION_REFUSAL.into());
        }
        Ok(())
    }

    pub(super) fn creation_recovery_blocks_record(&self, record: &MutationRecord) -> bool {
        if self.creation_recovery_blocks.is_empty() {
            return false;
        }
        let destination = RecoveryDestination::from_record(record);
        self.creation_recovery_blocks.values().any(|block| {
            block
                .refusal(
                    destination.project_key.as_deref(),
                    destination.environment_id.as_deref(),
                )
                .is_some()
                || destination
                    .paths
                    .iter()
                    .any(|path| block.overlaps_path(path))
        })
    }
}
