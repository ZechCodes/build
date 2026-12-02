use crate::app::git::deferred::DeferredGitWork;
use crate::app::projects::base_sync::{
    cut_start, cut_warnings, sync_before_cut, SyncSubject, Synced,
};
use crate::app::{model_choice_from, require_str, AppState, DeferredGit, DeferredWork};
use crate::isolation::{remove_directory_with_rift_root, Isolation};
use crate::workspace::{Workspace, WorkspaceDirectory, WorkspaceRegistry, WorkspaceSource};
use crate::worktree::{copy_directory_with_rift_root, Worktree, WorktreeManager};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

mod adoption;
mod branch_delete;
mod deferred_creation;
mod deletion;
mod directories;
pub(in crate::app) mod git_initialization;
pub(in crate::app) mod journal_creation;
mod lock;
mod naming;
mod ownership;
mod projection_rendering;
mod reclaim;
mod secret_sources;
mod sizes;
mod snapshots;

#[cfg(test)]
pub(in crate::app) use ownership::work_counts as ownership_work_counts;
pub(in crate::app) use ownership::{ProjectionOwnership, ProjectionStructure, RootsOwnership};
#[cfg(test)]
pub(in crate::app) use reclaim::probe_reclaim_stop_for_test;
#[cfg(test)]
pub(in crate::app) use reclaim::PrunePhase;
pub(in crate::app) use reclaim::{reserved_holds, ReclaimReservation};

struct WorkspaceCreateWork {
    registry_root: PathBuf,
    rift_root: PathBuf,
    workspace_id: String,
    workspace_name: String,
    workspace: Workspace,
    unpublished: bool,
    recover_existing: bool,
    sources: Vec<WorkspaceSource>,
    secret_sources: secret_sources::SecretSourcePolicy,
    isolation: Isolation,
    /// The sources whose base is brought up to date before the cut (#267).
    base_syncs: Vec<SyncSubject>,
    source_state: Option<std::sync::Weak<std::sync::Mutex<AppState>>>,
    /// What those syncs concluded, for the settlement to write.
    synced: std::sync::Mutex<Vec<Synced>>,
    observer: Option<journal_creation::WorkspaceCreationObserver>,
    /// Durable workspace not_started proof, captured before this worker starts.
    /// This includes replay from not_started; every Git error still needs unwind proof.
    no_prior_workspace_effects: bool,
    checkout_unwind: std::sync::Mutex<crate::worktree::CheckoutUnwind>,
    #[cfg(test)]
    prepared_gate: Option<crate::app::OffLockGate>,
}

impl DeferredGitWork for WorkspaceCreateWork {
    fn invalidates_on_error(&self) -> bool {
        true
    }

    fn run(&self, _params: &Value) -> Result<Value, String> {
        self.creation_event(journal_creation::WorkspaceCreationEvent::Started)?;
        // A journal reservation must prove ownership before any failure path
        // can remove its private root. Legacy callers already prepared theirs.
        if self.unpublished && self.recover_existing {
            WorkspaceRegistry::load(&self.registry_root)?
                .claim_creation_workspace(&self.workspace)?;
        }
        #[cfg(test)]
        if let Some(error) = journal_creation::take_preparation_failure() {
            return self.preparation_failed(error);
        }
        if let Err(error) = self
            .secret_sources
            .path(&self.workspace.root)
            .and_then(|_| self.secret_sources.sources(&self.sources))
        {
            return self.preparation_failed(error);
        }
        let prepared = match sync_before_cut(&self.base_syncs, self.source_state.as_ref()) {
            Ok(prepared) => prepared,
            Err(error) => return self.preparation_failed(error),
        };
        *self
            .synced
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = prepared;
        #[cfg(test)]
        if let Some(gate) = &self.prepared_gate {
            gate.arrive();
        }
        let mut registry = match WorkspaceRegistry::load(&self.registry_root) {
            Ok(registry) => registry,
            Err(error) => return self.preparation_failed(error),
        };
        self.claim_saved_reservation(&mut registry)?;
        if !self.unpublished {
            let workspace = registry.provision(
                &self.workspace_id,
                &self.sources,
                self.isolation,
                |source, destination, isolation| self.materialize(source, destination, isolation),
            )?;
            return Ok(workspace_json(&workspace));
        }
        let result = registry.provision_unpublished_observed(
            self.workspace.clone(),
            &self.sources,
            self.isolation,
            |source, destination, isolation| self.materialize(source, destination, isolation),
            |workspace| {
                self.creation_event(journal_creation::WorkspaceCreationEvent::Checkpoint(
                    workspace.clone(),
                ))
            },
        );
        let workspace = match result {
            Ok(workspace) => workspace,
            Err(failure) => {
                let (error, workspace) = *failure;
                return self.rollback_failed_creation(&workspace, error);
            }
        };
        Ok(workspace_json(&workspace))
    }

    /// Write what the base syncs concluded, and tell whoever asked for the
    /// workspace which bases it may have been cut from behind their remote.
    fn settle(&self, app: &mut AppState, mut result: Value) -> Result<Value, String> {
        let synced = std::mem::take(
            &mut *self
                .synced
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
        );
        let warnings = cut_warnings(&synced);
        app.settle_source_syncs(synced, crate::app::projects::base_sync::now_ms());
        if !warnings.is_empty() {
            result["warnings"] = json!(warnings);
        }
        Ok(result)
    }

    fn invalidate(&self, app: &mut AppState) {
        if let Err(error) = app.workspaces.reload() {
            eprintln!("reload workspaces after creation: {error}");
        }
        if !self.unpublished {
            app.workspaces
                .fail_if_still_provisioning(&self.workspace_id);
        }
        app.refresh_workspace_snapshot_observation(&self.workspace_id);
        app.publish_read_metadata();
    }
}

/// Make one directory from one source: a checkout of the repository on a
/// branch of the workspace's own, cut from the source's base branch (or from
/// `start`, the commit that base is moving to), or a copy of the folder. The one piece of per-source work workspace creation does, so
/// a directory added to a live workspace lands the way the ones cut with it
/// did. The isolation answered is what the volume actually gave, which is not
/// always what was asked for.
pub(super) fn materialize_source(
    source: &WorkspaceSource,
    destination: &Path,
    workspace_name: &str,
    isolation: Isolation,
    rift_root: &Path,
    start: Option<&str>,
) -> Result<(Option<String>, Isolation), String> {
    materialize_source_observed(
        source,
        destination,
        workspace_name,
        isolation,
        rift_root,
        start,
        |_| {},
    )
}

fn materialize_source_observed(
    source: &WorkspaceSource,
    destination: &Path,
    workspace_name: &str,
    isolation: Isolation,
    rift_root: &Path,
    start: Option<&str>,
    report: impl FnOnce(crate::worktree::CheckoutUnwind),
) -> Result<(Option<String>, Isolation), String> {
    if source.is_git {
        let start = start.ok_or_else(|| {
            format!(
                "cannot pin workspace base: no prepared OID for Git source {}",
                source.id
            )
        })?;
        git2::Oid::from_str(start)
            .map_err(|error| format!("cannot pin workspace base: {error}"))?;
        let manager =
            WorktreeManager::new(&source.path, destination.parent().unwrap_or(destination))
                .with_rift_registry_root(rift_root);
        let effective = if manager.availability().lock_reason(isolation).is_some() {
            Isolation::Worktree
        } else {
            isolation
        };
        let checkout = manager
            .create_workspace_checkout_from_observed(
                workspace_name,
                &source.base_branch,
                Some(start),
                destination,
                effective,
                report,
            )
            .map_err(|error| error.to_string())?;
        Ok((Some(checkout.worktree.recorded_branch), effective))
    } else {
        let resolved =
            copy_directory_with_rift_root(&source.path, destination, isolation, rift_root)
                .map_err(|error| error.to_string())?;
        Ok((None, resolved.isolation))
    }
}

impl WorkspaceCreateWork {
    fn claim_saved_reservation(&self, registry: &mut WorkspaceRegistry) -> Result<(), String> {
        if self.recover_existing {
            if self.unpublished {
                registry.claim_creation_workspace(&self.workspace)?;
            } else {
                registry.claim_delivery_workspace(&self.workspace)?;
            }
        }
        Ok(())
    }

    /// Preparation may be replaying saved materialization, so use the same
    /// complete rollback as a failure during the cut.
    fn preparation_failed(&self, error: String) -> Result<Value, String> {
        if !self.unpublished {
            return Err(error);
        }
        self.rollback_failed_creation(&self.workspace, error)
    }

    fn rollback_failed_creation(
        &self,
        workspace: &Workspace,
        error: String,
    ) -> Result<Value, String> {
        let cleanup =
            self.rollback(workspace)
                .and_then(|_| match std::fs::remove_dir_all(&workspace.root) {
                    Ok(()) => Ok(()),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                    Err(error) => Err(error.to_string()),
                });
        match cleanup {
            Ok(()) => {
                self.creation_event(journal_creation::WorkspaceCreationEvent::RolledBack {
                    error: error.clone(),
                })?;
                Err(error)
            }
            Err(cleanup) => {
                let message = format!(
                    "{error}; additionally could not fully roll back workspace creation: {cleanup}"
                );
                self.record_residue(workspace.clone(), &message)?;
                Err(message)
            }
        }
    }

    fn record_residue(&self, mut workspace: Workspace, error: &str) -> Result<(), String> {
        workspace.status = crate::workspace::WorkspaceStatus::Failed;
        self.creation_event(journal_creation::WorkspaceCreationEvent::Residue {
            workspace: workspace.clone(),
            error: error.into(),
        })?;
        if self.observer.is_some() {
            WorkspaceRegistry::load(&self.registry_root)?.retain_creation_residue(workspace)?;
        }
        Ok(())
    }
    fn creation_event(
        &self,
        event: journal_creation::WorkspaceCreationEvent,
    ) -> Result<(), String> {
        match &self.observer {
            Some(observer) => observer(event),
            None => Ok(()),
        }
    }
    fn materialize(
        &self,
        source: &WorkspaceSource,
        destination: &Path,
        isolation: Isolation,
    ) -> Result<(Option<String>, Isolation), String> {
        let step = format!(
            "Copying {}",
            destination
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
        );
        self.creation_event(journal_creation::WorkspaceCreationEvent::Step {
            step: step.clone(),
            state: "running".into(),
            detail: None,
        })?;
        let result = self.materialize_inner(source, destination, isolation);
        #[cfg(test)]
        if result.is_ok() {
            self.creation_event(
                journal_creation::WorkspaceCreationEvent::MaterializedBeforeCheckpoint,
            )?;
        }
        self.creation_event(journal_creation::WorkspaceCreationEvent::Step {
            step,
            state: if result.is_ok() { "done" } else { "failed" }.into(),
            detail: result.as_ref().err().cloned(),
        })?;
        result
    }
    fn materialize_inner(
        &self,
        source: &WorkspaceSource,
        destination: &Path,
        isolation: Isolation,
    ) -> Result<(Option<String>, Isolation), String> {
        self.secret_sources.copying(source, destination)?;
        if self.uncheckpointed_git_replay(source) {
            // Recovery may inspect HEAD for legacy workspaces, but a journal
            // must not promote that guess into authority to later delete a ref.
            return Err("saved Git branch ownership missing; outcome unknown".into());
        }
        if self.recover_existing && std::fs::symlink_metadata(destination).is_ok() {
            return deferred_creation::recover_checkout(source, destination, &self.workspace_name);
        }
        let start = cut_start(
            &self
                .synced
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
            source,
        );
        self.secret_sources.copying(source, destination)?;
        materialize_source_observed(
            source,
            destination,
            &self.workspace_name,
            isolation,
            &self.rift_root,
            start.as_deref(),
            |unwind| *self.checkout_unwind.lock().unwrap() = unwind,
        )
    }

    fn uncheckpointed_git_replay(&self, source: &WorkspaceSource) -> bool {
        source.is_git
            && self.observer.is_some()
            && !self.no_prior_workspace_effects
            && self
                .workspace
                .directories
                .iter()
                .any(|directory| directory.source_id == source.id && directory.branch.is_none())
    }

    fn rollback(&self, workspace: &Workspace) -> Result<(), String> {
        if self.observer.is_some() {
            WorkspaceRegistry::load(&self.registry_root)?.validate_creation_cleanup(workspace)?;
            return journal_creation::cleanup_directories(
                workspace,
                &self.rift_root,
                self.no_prior_workspace_effects
                    && self.checkout_unwind.lock().unwrap().proves_absent(),
            );
        }
        let mut failures = Vec::new();
        for directory in workspace.directories.iter().rev() {
            if directory.status != crate::workspace::DirectoryStatus::Ready {
                continue;
            }
            let Some(source) = self
                .sources
                .iter()
                .find(|source| source.id == directory.source_id)
            else {
                continue;
            };
            let removed = if let Some(branch) = directory.branch.as_ref() {
                let manager = WorktreeManager::new(
                    &source.path,
                    directory.path.parent().unwrap_or(&directory.path),
                )
                .with_rift_registry_root(&self.rift_root);
                manager.remove(&Worktree {
                    name: directory
                        .path
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned(),
                    path: directory.path.clone(),
                    recorded_branch: branch.clone(),
                    base_branch: directory.base_branch.clone(),
                })
            } else {
                remove_directory_with_rift_root(
                    &source.path,
                    &directory.path,
                    directory.effective_isolation.unwrap_or(Isolation::Worktree),
                    &self.rift_root,
                )
            };
            if let Err(error) = removed {
                failures.push(error.to_string());
            }
        }
        if failures.is_empty() {
            Ok(())
        } else {
            Err(failures.join("; "))
        }
    }
}

impl AppState {
    /// Ensure this exact workspace root has an entity for conversations and
    /// agents. Unlike `run.adopt`, this never chooses a source checkout or
    /// writes Git metadata; multi-source and ordinary-directory workspaces are
    /// represented by their container root.
    pub(crate) fn workspace_ensure_conversation(
        &mut self,
        params: &Value,
    ) -> Result<Value, String> {
        let workspace_id = require_str(params, "workspace_id")?;
        let workspace = self
            .workspaces
            .get(&workspace_id)
            .cloned()
            .ok_or_else(|| format!("unknown workspace_id: {workspace_id}"))?;
        if workspace.status != crate::workspace::WorkspaceStatus::Ready {
            return Err(format!(
                "workspace.ensure_conversation: workspace is {:?}",
                workspace.status
            )
            .to_lowercase());
        }
        if let Some(run_id) = self.workspace_conversation_owner(&workspace) {
            return Ok(json!({
                "workspace_id": workspace_id,
                "entity_id": run_id,
                "run_id": run_id,
            }));
        }

        let model_choice = model_choice_from(params, self.default_harness)?;
        let run_id = format!("run-{}", uuid::Uuid::new_v4());
        let active = crate::orchestrator::ActiveRun::workspace_conversation(
            crate::run::RunId::new(&run_id),
            workspace.name,
            workspace.root,
            model_choice,
        );
        self.projects
            .bind_entity(run_id.clone(), workspace.project_id);
        if let Err(error) = self.finish_run_mutation(run_id.clone(), active) {
            self.runs.remove(&run_id);
            self.forget_run(&run_id);
            return Err(error);
        }
        Ok(json!({
            "workspace_id": workspace_id,
            "entity_id": run_id,
            "run_id": run_id,
        }))
    }

    pub(crate) fn workspace_list(&mut self, params: &Value) -> Result<Value, String> {
        self.refresh_workspace_snapshot_observations();
        self.workspace_list_snapshot(params)
    }

    pub(in crate::app) fn refresh_workspace_snapshot_observations(&mut self) {
        self.device_lifecycle_holds += 1;
        let result = self
            .adopt_legacy_workspaces()
            .and_then(|_| self.apply_workspace_snapshot_observations());
        if let Err(error) = result {
            eprintln!("device sync workspace refresh: {error}");
        }
        self.publish_read_metadata();
        self.device_lifecycle_holds -= 1;
        self.settle_device_lifecycle();
    }

    fn apply_workspace_snapshot_observations(&mut self) -> Result<(), String> {
        let capabilities = self.workspaces.observe_local_capabilities();
        let finished = self.workspaces.observe_finished_local();
        if capabilities.is_empty() && finished.is_empty() {
            return Ok(());
        }
        self.mark_device_lifecycle_dirty()?;
        for workspace in capabilities
            .into_iter()
            .filter(|workspace| self.refuse_archived_project(&workspace.project_id).is_ok())
            .collect::<Vec<_>>()
        {
            let id = workspace.id.clone();
            if let Err(error) = self.workspaces.apply_local_capabilities(workspace) {
                eprintln!("device sync workspace refresh {id}: {error}");
            }
        }
        // Capabilities can reveal a new repository in a finished directory.
        // Re-observe after applying them; the marker already covers this pass.
        for id in self.workspaces.observe_finished_local() {
            if self.workspaces.get(&id).is_some_and(|workspace| {
                self.refuse_archived_project(&workspace.project_id).is_err()
            }) {
                continue;
            }
            if let Err(error) = self.workspaces.reopen(&id) {
                eprintln!("device sync workspace reopen {id}: {error}");
            }
        }
        Ok(())
    }

    fn workspace_json(&self, workspace: &Workspace) -> Value {
        let mut row = workspace_json(workspace);
        row["environment_id"] = json!(self
            .projects
            .get(&workspace.project_id)
            .map(|p| p.environment_id.as_str())
            .unwrap_or_default());
        row
    }

    pub(in crate::app) fn project_workspace_counts(
        &self,
    ) -> std::collections::HashMap<&str, usize> {
        let mut counts = std::collections::HashMap::new();
        for workspace in self
            .workspaces
            .iter()
            .filter(|w| !self.is_projects_own_checkout(w))
        {
            *counts.entry(workspace.project_id.as_str()).or_default() += 1;
        }
        counts
    }

    pub(in crate::app) fn workspace_list_snapshot(&self, params: &Value) -> Result<Value, String> {
        let project_id = params.get("project_id").and_then(Value::as_str);
        let rows = self
            .workspaces
            .list(project_id)
            .into_iter()
            .filter(|workspace| self.refuse_deleting_address(&workspace.project_id).is_ok())
            .filter(|workspace| !self.is_projects_own_checkout(workspace))
            .map(|workspace| self.workspace_list_snapshot_row(workspace))
            .collect::<Result<Vec<_>, String>>()?;
        Ok(Value::Object(serde_json::Map::from_iter([(
            "workspaces".into(),
            Value::Array(rows),
        )])))
    }

    pub(in crate::app) fn workspace_list_snapshot_row(
        &self,
        workspace: &Workspace,
    ) -> Result<Value, String> {
        // The conversation entity, as `workspace.get` names it: a
        // client standing on the list files the workspace's git
        // under it without asking for the row.
        let owner = self.workspace_snapshot_conversation_owner(workspace);
        let mut value = self.workspace_json(workspace);
        self.add_scope_compaction(
            &mut value,
            &crate::compaction::CompactionScope::Workspace(workspace.id.clone()),
        );
        let summary = owner
            .as_deref()
            .map(|id| self.session_summary(id))
            .unwrap_or_default();
        value["session_started_ms"] = json!(summary.session_started_ms);
        value["last_activity_ms"] = json!(summary.last_activity_ms);
        value["conversations"] = Value::Array(
            owner
                .as_deref()
                .map(|id| self.conversation_activity_rows(id))
                .unwrap_or_default(),
        );
        value["entity_id"] = owner.map(Value::String).unwrap_or(Value::Null);
        value["lifecycle"] = self.workspace_lifecycle_json(&workspace.id);
        self.extend_workspace_review_summary(&workspace.id, &mut value)?;
        Ok(value)
    }

    fn workspace_paths_match(&self, left: &Path, right: &Path, observed: bool) -> bool {
        if observed {
            self.observed_same_path(left, right)
        } else {
            same_path(left, right)
        }
    }

    fn workspace_owner_is_project(&self, owner: &str, observed: bool) -> bool {
        if observed {
            self.is_project_snapshot_conversation_owner(owner)
        } else {
            self.is_project_conversation_owner(owner)
        }
    }

    /// Whether this workspace stands on the project's own checkout — the
    /// repository the project was registered at, which every workspace is cut
    /// FROM. It is adopted like any other checkout so the verbs that need a
    /// root (terminals, git init) can still name it, but it is never listed:
    /// a template is not a place to work, and nothing in the client opens it.
    /// The same root under a run's id (a primary adoption) is the same answer.
    fn is_projects_own_checkout(&self, workspace: &Workspace) -> bool {
        if workspace.managed {
            return false;
        }
        self.projects
            .get(&workspace.project_id)
            .is_some_and(|project| self.observed_same_path(&project.repo_path, &workspace.root))
    }

    pub(crate) fn workspace_get(&mut self, params: &Value) -> Result<Value, String> {
        self.refresh_workspace_snapshot_observations();
        let id = require_str(params, "workspace_id")?;
        let workspace = self
            .workspaces
            .get(&id)
            .cloned()
            .ok_or_else(|| format!("unknown workspace_id: {id}"))?;
        let owner = self.workspace_conversation_owner(&workspace);
        let mut value = self.workspace_json(&workspace);
        self.add_scope_compaction(
            &mut value,
            &crate::compaction::CompactionScope::Workspace(workspace.id.clone()),
        );
        self.extend_workspace_review_summary(&workspace.id, &mut value)?;
        let summary = owner
            .as_deref()
            .map(|id| self.session_summary(id))
            .unwrap_or_default();
        value["session_started_ms"] = json!(summary.session_started_ms);
        value["last_activity_ms"] = json!(summary.last_activity_ms);
        value["conversations"] = json!(owner
            .as_deref()
            .map(|id| self.conversation_activity_rows(id))
            .unwrap_or_default());
        let Some(run_id) = owner else {
            if let Some(agent_id) = params.get("agent_id").and_then(Value::as_str) {
                return Err(format!("unknown agent_id: {agent_id}"));
            }
            value["entity_id"] = Value::Null;
            value["run_id"] = Value::Null;
            value["agents"] = json!([]);
            value["thread"] = Value::Null;
            value["run"] = Value::Null;
            return Ok(value);
        };

        let mut run_params = params.clone();
        run_params["run_id"] = json!(run_id);
        let run = self.run_get(&run_params)?;
        value["entity_id"] = json!(run_id);
        value["run_id"] = json!(run_id);
        value["agents"] = run["agents"].clone();
        value["thread"] = run["thread"].clone();
        value["run"] = run;
        Ok(value)
    }

    pub(in crate::app) fn extend_workspace_review_summary(
        &self,
        workspace_id: &str,
        row: &mut Value,
    ) -> Result<(), String> {
        if self.snapshot_projection_initialized() {
            self.snapshot_workspace_review(workspace_id, row);
            return Ok(());
        }
        self.load_workspace_review_summary(workspace_id, row)
    }

    pub(in crate::app) fn load_workspace_review_summary(
        &self,
        workspace_id: &str,
        row: &mut Value,
    ) -> Result<(), String> {
        let Some(store) = &self.store else {
            return Ok(());
        };
        if let Some(summary) = store
            .load_workspace_review_summary(workspace_id)
            .map_err(|error| error.to_string())?
        {
            row["active_review"] = json!(summary);
        }
        if store
            .workspace_has_legacy_review(workspace_id)
            .map_err(|error| error.to_string())?
        {
            row["legacy_review"] = json!(true);
        }
        Ok(())
    }

    /// The existing run that owns this workspace's root. Adopted run
    /// workspaces retain the run id directly; external-worktree workspaces
    /// need the path fallback because their stable workspace id predates the
    /// run that adopted them. Only a live run may win that fallback: a
    /// historical terminal run must never steal a newly adopted checkout's
    /// conversation.
    pub(in crate::app) fn workspace_conversation_owner(
        &self,
        workspace: &Workspace,
    ) -> Option<String> {
        self.workspace_conversation_owner_using(workspace, false)
    }

    pub(in crate::app) fn workspace_snapshot_conversation_owner(
        &self,
        workspace: &Workspace,
    ) -> Option<String> {
        if let Some(context) = self.snapshot_ownership_context() {
            if let Some(owner) = context.workspace_owner(&workspace.id) {
                return owner.cloned();
            }
        }
        self.workspace_conversation_owner_using(workspace, true)
    }

    fn workspace_conversation_owner_using(
        &self,
        workspace: &Workspace,
        observed: bool,
    ) -> Option<String> {
        if self.runs.contains_key(&workspace.id)
            && !self.workspace_owner_is_project(&workspace.id, observed)
        {
            return Some(workspace.id.clone());
        }
        self.runs
            .iter()
            .find(|(run_id, active)| {
                !active.run.state.is_terminal()
                    && !self.workspace_owner_is_project(run_id, observed)
                    && self.projects.project_id_of(run_id) == Some(workspace.project_id.as_str())
                    && self.workspace_paths_match(&active.worktree.path, &workspace.root, observed)
            })
            .map(|(run_id, _)| run_id.clone())
    }

    /// The workspace a conversation belongs to, if it belongs to one.
    ///
    /// The other direction of [`Self::workspace_conversation_owner`], asked by
    /// assignment: handing a task to an agent names a conversation, and what
    /// the task wants recorded is the checkout that conversation works in.
    /// `None` for the project's own conversation, which has no workspace.
    pub(in crate::app) fn workspace_of_conversation(&self, entity_id: &str) -> Option<String> {
        self.workspace_of_conversation_in_project(entity_id, None)
    }

    /// Thread pushes keep their existing project scope, including for direct
    /// workspace-id owners. Other reverse reads leave the scope unrestricted.
    pub(in crate::app) fn workspace_of_conversation_in_project(
        &self,
        entity_id: &str,
        workspace_project: Option<&str>,
    ) -> Option<String> {
        self.workspace_for_conversation(entity_id, workspace_project)
            .map(|workspace| workspace.id.clone())
    }

    /// Find the queried run's workspace before resolving a legacy owner.
    /// Looking up every workspace's owner first nests a complete run scan
    /// inside this scan, and a roots snapshot repeats both for every run.
    /// Keep the name-ordered workspace precedence and resolve the fallback
    /// winner only once for all aliases of this run's root.
    pub(in crate::app) fn workspace_for_conversation(
        &self,
        entity_id: &str,
        workspace_project: Option<&str>,
    ) -> Option<&Workspace> {
        self.workspace_for_conversation_using(entity_id, workspace_project, false)
    }

    pub(in crate::app) fn workspace_snapshot_for_conversation(
        &self,
        entity_id: &str,
        workspace_project: Option<&str>,
    ) -> Option<&Workspace> {
        if let Some(context) = self.snapshot_ownership_context() {
            return context
                .workspace_for_owner(entity_id, workspace_project)
                .and_then(|id| self.workspaces.get(id));
        }
        self.workspace_for_conversation_using(entity_id, workspace_project, true)
    }

    fn workspace_for_conversation_using(
        &self,
        entity_id: &str,
        workspace_project: Option<&str>,
        observed: bool,
    ) -> Option<&Workspace> {
        let active = self.runs.get(entity_id)?;
        if self.workspace_owner_is_project(entity_id, observed) {
            return None;
        }
        let project_id = self.projects.project_id_of(entity_id);
        let fallback_owner = std::cell::OnceCell::new();
        self.workspaces
            .list(workspace_project)
            .into_iter()
            .find(|workspace| {
                if workspace.id == entity_id {
                    return true;
                }
                if active.run.state.is_terminal()
                    || project_id != Some(workspace.project_id.as_str())
                    || !self.workspace_paths_match(&active.worktree.path, &workspace.root, observed)
                {
                    return false;
                }
                // A different direct owner takes precedence over the shared
                // root's fallback, even when an earlier alias used it.
                if self.runs.contains_key(&workspace.id)
                    && !self.workspace_owner_is_project(&workspace.id, observed)
                {
                    return false;
                }
                fallback_owner
                    .get_or_init(|| self.workspace_conversation_owner_using(workspace, observed))
                    .as_deref()
                    == Some(entity_id)
            })
    }

    /// A run about to lose its durable record must not leave an existing
    /// workspace with a conversation id that can no longer be replayed. The
    /// ordinary owner lookup deliberately ignores terminal runs in its path
    /// fallback; deletion still needs to recognize one on that root.
    pub(in crate::app) fn surviving_workspace_of_run(&self, run_id: &str) -> Option<String> {
        self.surviving_workspace_of_run_using(run_id, false)
    }

    pub(in crate::app) fn surviving_workspace_snapshot_of_run(
        &self,
        run_id: &str,
    ) -> Option<String> {
        if let Some(context) = self.snapshot_ownership_context() {
            return context.surviving_workspace(run_id).map(str::to_owned);
        }
        self.surviving_workspace_of_run_using(run_id, true)
    }

    fn surviving_workspace_of_run_using(&self, run_id: &str, observed: bool) -> Option<String> {
        let active = self.runs.get(run_id)?;
        let project_id = self.projects.project_id_of(run_id)?;
        self.workspaces
            .list(None)
            .into_iter()
            .find(|workspace| {
                workspace.project_id == project_id
                    && (workspace.id == run_id
                        || self.workspace_paths_match(
                            &workspace.root,
                            &active.worktree.path,
                            observed,
                        ))
            })
            .map(|workspace| workspace.id.clone())
    }

    /// Where a run's git is read: its checkout, unless the run is a workspace
    /// conversation. That run stands on the workspace root, which is a folder of
    /// sources and no repository, so its git is the workspace's git directory —
    /// the first one, where a workspace has several. Every run-scoped read and
    /// the facts a push carries for the run answer from there, which is the
    /// entity the client files the workspace's git under.
    pub(in crate::app) fn run_git_root(&self, run_id: &str, checkout: &Path) -> PathBuf {
        if checkout.join(".git").exists() {
            return checkout.to_path_buf();
        }
        self.workspace_for_conversation(run_id, None)
            .and_then(|workspace| {
                workspace
                    .directories
                    .iter()
                    .find(|directory| directory.is_git)
                    .map(|directory| directory.path.clone())
            })
            .unwrap_or_else(|| checkout.to_path_buf())
    }

    /// The base a run's git is measured against: its checkout's own, or — for a
    /// workspace conversation, whose checkout names none — the base branch of
    /// the project the workspace was cut from.
    pub(in crate::app) fn run_base_branch(&self, run_id: &str, own: &str) -> String {
        if !own.is_empty() {
            return own.to_string();
        }
        self.projects
            .project_id_of(run_id)
            .and_then(|project_id| self.base_for(project_id).ok())
            .unwrap_or_default()
    }

    /// The workspace a conversation's run stands on, as its work summary is
    /// keyed: the workspace id and its repositories, in the order the board
    /// reads them. `None` for a run that is no workspace conversation.
    #[cfg(test)]
    pub(in crate::app) fn workspace_summary_subject_of_run(
        &self,
        run_id: &str,
    ) -> Option<(String, Vec<PathBuf>)> {
        self.workspace_for_conversation(run_id, None)
            .map(|workspace| {
                let repositories = workspace
                    .directories
                    .iter()
                    .filter(|directory| directory.is_git)
                    .map(|directory| directory.path.clone())
                    .collect();
                (workspace.id.clone(), repositories)
            })
    }

    /// Every workspace's summary membership — its id and repositories, as the
    /// board keys summaries — so a summary stored outside a board read lands
    /// under a membership the cache recognises.
    pub(in crate::app) fn workspace_summary_memberships(&self) -> Vec<(String, Vec<PathBuf>)> {
        self.workspaces
            .list(None)
            .into_iter()
            .map(|workspace| {
                let repositories = workspace
                    .directories
                    .iter()
                    .filter(|directory| directory.is_git)
                    .map(|directory| directory.path.clone())
                    .collect();
                (workspace.id.clone(), repositories)
            })
            .collect()
    }

    pub(crate) fn workspace_create(&mut self, params: &Value) -> Result<Value, String> {
        self.mark_device_lifecycle_dirty()?;
        if self.deferred_work.is_some() {
            return Err("another filesystem operation is still running".to_string());
        }
        let project_id = require_str(params, "project_id")?;
        self.refuse_pending_creation(&project_id)?;
        let requested_name = params
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let sources = self
            .sources_for(&project_id)?
            .into_iter()
            .map(|source| WorkspaceSource {
                id: source.id,
                name: source.name,
                mount: source.mount,
                path: source.path,
                is_git: source.is_git,
                base_branch: source.base_branch,
            })
            .collect::<Vec<_>>();
        if sources.is_empty() {
            return Err("workspace.create: project has no sources".to_string());
        }
        let secret_sources = self.workspace_secret_source_policy();
        secret_sources.sources(&sources)?;
        let isolation = params
            .get("isolation")
            .and_then(Value::as_str)
            .map(|value| {
                Isolation::from_wire(value).ok_or_else(|| format!("unknown isolation: {value}"))
            })
            .transpose()?
            .unwrap_or_else(|| {
                self.project(&project_id)
                    .map(|project| self.project_isolation(project))
                    .unwrap_or(self.isolation)
            });
        let mut workspace = self.workspaces.prepare_with_isolation(
            &project_id,
            requested_name,
            &sources,
            isolation,
        )?;
        workspace.created_by_agent = params
            .get("made_by_agent")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        workspace.remember_creation_name(requested_name);
        self.deferred_work = Some(DeferredWork::Git(Box::new(DeferredGit {
            call: Box::new(WorkspaceCreateWork {
                registry_root: self.workspaces.root().to_path_buf(),
                rift_root: self.project_worktrees_root(&project_id),
                workspace_id: workspace.id.clone(),
                workspace_name: workspace
                    .root
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
                workspace: workspace.clone(),
                unpublished: true,
                recover_existing: false,
                sources,
                secret_sources,
                isolation,
                base_syncs: self.cut_sync_subjects(&project_id),
                source_state: self.source_validation_handle(),
                synced: Default::default(),
                observer: None,
                no_prior_workspace_effects: false,
                checkout_unwind: Default::default(),
                #[cfg(test)]
                prepared_gate: self.off_lock_workspace_prepared_gate.take(),
            }),
            params: params.clone(),
            invalidates: true,
            registry_change: true,
            #[cfg(test)]
            gate: None,
        })));
        // The record exists from here, provisioning, and the list names it.
        self.refresh_workspace_snapshot_observation(&workspace.id);
        self.note_board_lists_changed(crate::changes::BoardLists::WORKSPACES);
        Ok(json!({ "workspace_id": workspace.id, "pending": true }))
    }

    /// Whether an agent is working in this workspace right now: a turn the
    /// bridge is carrying for it, or a live session at that root still saying
    /// it is working. The row and the verb read the same fact, so what Done
    /// offers and what Done does cannot disagree.
    pub(in crate::app) fn agent_working_at_root(&self, root: &Path) -> bool {
        self.delivery_queue.has_in_flight_at_root(root)
            || self
                .session_registry
                .agent_working_roots()
                .into_iter()
                .any(|(candidate, working)| working && Self::canonical_root(&candidate) == root)
    }

    /// Observe once for all rows in a board candidate. Delivery keys already
    /// have their comparison roots; only session roots use the path observation.
    pub(in crate::app) fn snapshot_working_roots(&self) -> HashSet<PathBuf> {
        let mut roots = self
            .delivery_queue
            .in_flight_agent_roots()
            .map(Path::to_path_buf)
            .collect::<HashSet<_>>();
        roots.extend(
            self.session_registry
                .agent_working_roots()
                .into_iter()
                .filter(|(_, working)| *working)
                .map(|(root, _)| self.snapshot_root(&root)),
        );
        roots
    }

    /// Done: the workspace's work is somewhere else, so the workspace goes.
    ///
    /// Eligibility is re-measured here under the app mutex rather than trusted
    /// from the row the click came from, every agent and terminal standing in
    /// the workspace is closed, and the removal itself is the one
    /// `workspace.delete` uses — unregistering checkouts and walking a root
    /// away are both unbounded, and neither may hold the mutex. The record of
    /// what was finished is written on the way out; the live record and the
    /// files do not come back. Recovery is pulling the remote.
    pub(crate) fn workspace_finish(&mut self, params: &Value) -> Result<Value, String> {
        self.mark_device_lifecycle_dirty()?;
        self.finish_workspace(params, None)
    }

    /// Done, taking the local branch `delete_branch` with it when named. A
    /// branch that cannot go refuses the whole Done before anything is
    /// touched, so the user never loses the workspace and keeps the branch
    /// they asked to lose.
    fn finish_workspace(
        &mut self,
        params: &Value,
        delete_branch: Option<&str>,
    ) -> Result<Value, String> {
        let workspace = self.workspace_to_remove(params)?;
        if workspace.status != crate::workspace::WorkspaceStatus::Ready {
            return Err(
                "workspace must finish provisioning successfully before it can be finished"
                    .to_string(),
            );
        }
        let boundary = self.refuse_removing_what_is_not_builds(&workspace)?;
        let blockers = self.workspace_finish_blockers(&workspace);
        if !blockers.is_empty() {
            return Err(crate::workspace::finish_refusal(&blockers));
        }
        let defaults = self.default_branches(&workspace.project_id);
        let branches = delete_branch
            .map(|branch| branch_delete::BranchDeletion::of(&workspace, branch, &defaults))
            .unwrap_or_default();
        if let Some(refusal) = branch_delete::first_refusal(&branches) {
            return Err(refusal);
        }
        let finishing = deletion::Finishing {
            registry_root: self.workspaces.root().to_path_buf(),
            branches,
            merged: self.workspace_finished_after_merge(&workspace),
        };
        self.remove_workspace(
            &workspace,
            params,
            deletion::Removal::Finish(finishing),
            boundary,
        )?;
        Ok(json!({ "workspace_id": workspace.id, "pending": true }))
    }

    /// The lifecycle outcome selected from all runs on this root, including runs
    /// hidden from the inbox because nobody watches their agents. The direct
    /// workspace-id owner keeps its established precedence.
    pub(in crate::app) fn preferred_workspace_run_state(
        &self,
        project_id: &str,
        root: &Path,
        workspace_id: Option<&str>,
    ) -> Option<crate::run::RunState> {
        self.preferred_workspace_run_state_using(project_id, root, workspace_id, false)
    }

    pub(in crate::app) fn preferred_workspace_snapshot_run_state(
        &self,
        project_id: &str,
        root: &Path,
        workspace_id: Option<&str>,
    ) -> Option<crate::run::RunState> {
        if let Some(context) = self.snapshot_ownership_context() {
            return context.rendering.preferred_run_state(
                project_id,
                &self.snapshot_root(root),
                workspace_id,
            );
        }
        self.preferred_workspace_run_state_using(project_id, root, workspace_id, true)
    }

    fn preferred_workspace_run_state_using(
        &self,
        project_id: &str,
        root: &Path,
        workspace_id: Option<&str>,
        observed: bool,
    ) -> Option<crate::run::RunState> {
        crate::branch::preferred_run_state(self.runs.iter().filter_map(|(run_id, active)| {
            let direct_owner = workspace_id == Some(run_id.as_str());
            let shares_root = self.projects.project_id_of(run_id) == Some(project_id)
                && self.workspace_paths_match(&active.worktree.path, root, observed);
            (direct_owner || shares_root).then_some((direct_owner, active.run.state))
        }))
    }

    /// Done uses the same outcome the branch row projects, including a
    /// terminal run whose workspace still exists.
    fn workspace_finished_after_merge(&self, workspace: &Workspace) -> bool {
        self.preferred_workspace_run_state(
            &workspace.project_id,
            &workspace.root,
            Some(&workspace.id),
        ) == Some(crate::run::RunState::Merged)
    }

    /// What stands between this workspace and Done right now: an agent still
    /// working at its root, and whatever its Git directories have not put
    /// anywhere else. The same list the feed's row carries, measured again
    /// rather than read out of the last poll's cache.
    pub(in crate::app) fn workspace_finish_blockers(
        &self,
        workspace: &Workspace,
    ) -> Vec<&'static str> {
        let mut blockers = Vec::new();
        if self.agent_working_at_root(&Self::canonical_root(&workspace.root)) {
            blockers.push(crate::workspace::FINISH_BLOCKER_AGENT_WORKING);
        }
        blockers.extend(crate::workspace::workspace_directory_blockers(workspace));
        blockers
    }

    /// Rename a workspace's human-facing name.
    ///
    /// Nothing on disk moves: the root directory and the branches inside it are
    /// what terminals, worktree registrations and running agents already hold,
    /// so the only thing this touches is the label a reader sees. Answers the
    /// same detail `workspace.get` does, so the caller that renamed repaints
    /// from one read rather than guessing what the record now says.
    ///
    /// It still waits for filesystem work in flight, as every other change to a
    /// workspace does. The manifest is the one record: a job that was handed a
    /// workspace before the rename writes that workspace back when it lands,
    /// and the new name would be gone from memory and disk with no error
    /// anywhere.
    pub(crate) fn workspace_rename(&mut self, params: &Value) -> Result<Value, String> {
        self.mark_device_lifecycle_dirty()?;
        let workspace_id = require_str(params, "workspace_id")?;
        let name = require_str(params, "name")?;
        if self.workspace_metadata_busy(&workspace_id) {
            return Err(crate::reclaim::BUSY.to_string());
        }
        if self.workspaces.get(&workspace_id).is_none() {
            self.adopt_legacy_workspaces()?;
        }
        self.workspaces.rename(&workspace_id, &name)?;
        // The feed names workspaces, so every browser standing in one is
        // showing the name that just changed — and so is the list.
        self.note_board_lists_changed(crate::changes::BoardLists::WORKSPACES);
        self.workspace_get(&json!({ "workspace_id": workspace_id }))
    }

    pub(crate) fn workspace_retry(&mut self, params: &Value) -> Result<Value, String> {
        self.mark_device_lifecycle_dirty()?;
        if self.deferred_work.is_some() {
            return Err("another filesystem operation is still running".to_string());
        }
        let workspace_id = require_str(params, "workspace_id")?;
        if self.workspace_reserved(&workspace_id)
            || self.workspace_contains_pending_shell(&workspace_id)
        {
            return Err(crate::reclaim::BUSY.to_string());
        }
        let secret_sources = self.workspace_secret_source_policy();
        let saved = self
            .workspaces
            .get(&workspace_id)
            .ok_or_else(|| format!("unknown workspace_id: {workspace_id}"))?;
        secret_sources.workspace(saved)?;
        let workspace = self.workspaces.claim_retry(&workspace_id)?;
        if !workspace.managed {
            return Err("workspace.retry: adopted workspaces require no provisioning".to_string());
        }
        let sources = WorkspaceRegistry::retry_sources(&workspace);
        let base_syncs = self.retry_sync_subjects(&workspace.project_id, &sources);
        self.deferred_work = Some(DeferredWork::Git(Box::new(DeferredGit {
            call: Box::new(WorkspaceCreateWork {
                registry_root: self.workspaces.root().to_path_buf(),
                rift_root: self.project_worktrees_root(&workspace.project_id),
                workspace_id: workspace.id.clone(),
                workspace_name: workspace
                    .root
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
                workspace: workspace.clone(),
                unpublished: false,
                recover_existing: false,
                sources,
                secret_sources,
                isolation: workspace.isolation,
                base_syncs,
                source_state: self.source_validation_handle(),
                synced: Default::default(),
                observer: None,
                no_prior_workspace_effects: false,
                checkout_unwind: Default::default(),
                #[cfg(test)]
                prepared_gate: self.off_lock_workspace_prepared_gate.take(),
            }),
            params: params.clone(),
            invalidates: true,
            registry_change: true,
            #[cfg(test)]
            gate: None,
        })));
        Ok(json!({ "workspace_id": workspace_id, "pending": true }))
    }

    /// The branches a project is configured to build on: its own base and
    /// each source's. Done never deletes one.
    fn default_branches(&self, project_id: &str) -> Vec<String> {
        self.project(project_id)
            .map(|project| {
                std::iter::once(&project.base_branch)
                    .chain(project.sources.iter().map(|source| &source.base_branch))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }

    /// `branch.finish`: resolve the branch to the workspace whose directory
    /// is on it and run that workspace's non-destructive push completion.
    ///
    /// With `action: "delete"` it also deletes the local branch it resolved
    /// the workspace by (`branch_delete`); any other action, or none, keeps
    /// it.
    pub(crate) fn workspace_finish_legacy(&mut self, params: &Value) -> Result<Value, String> {
        self.mark_device_lifecycle_dirty()?;
        self.adopt_legacy_workspaces()?;
        let branch = params.get("branch").and_then(Value::as_str);
        let project_id = params.get("project_id").and_then(Value::as_str);
        let workspace_id = self
            .workspaces
            .list(project_id)
            .into_iter()
            .find(|workspace| {
                branch.is_some_and(|branch| {
                    workspace
                        .directories
                        .iter()
                        .any(|directory| directory.branch.as_deref() == Some(branch))
                })
            })
            .map(|workspace| workspace.id.clone())
            .ok_or_else(|| "finish: no matching workspace".to_string())?;
        let deleting =
            params.get("action").and_then(Value::as_str) == Some(branch_delete::DELETE_ACTION);
        self.finish_workspace(
            &json!({ "workspace_id": workspace_id }),
            branch.filter(|_| deleting),
        )
    }

    /// Resolve a directory selected in a workspace. Both ids are stable and
    /// the returned record contains the path and Git capability consumers need.
    pub(crate) fn resolve_workspace_directory(
        &mut self,
        workspace_id: &str,
        source_id: &str,
    ) -> Result<WorkspaceDirectory, String> {
        if self.workspaces.get(workspace_id).is_none() {
            self.adopt_legacy_workspaces()?;
        }
        let workspace = self
            .workspaces
            .get(workspace_id)
            .ok_or_else(|| format!("unknown workspace_id: {workspace_id}"))?;
        workspace
            .directories
            .iter()
            .find(|directory| directory.source_id == source_id || directory.id == source_id)
            .cloned()
            .ok_or_else(|| format!("unknown source_id {source_id} in workspace {workspace_id}"))
    }

    pub(crate) fn resolve_workspace_source(
        &mut self,
        workspace_id: &str,
        source_id: &str,
    ) -> Result<PathBuf, String> {
        let directory = self.resolve_workspace_directory(workspace_id, source_id)?;
        canonical_or_existing(&directory.path)
    }

    pub(crate) fn workspace_root(&mut self, workspace_id: &str) -> Result<PathBuf, String> {
        if self.workspaces.get(workspace_id).is_none() {
            self.adopt_legacy_workspaces()?;
        }
        let workspace = self
            .workspaces
            .get(workspace_id)
            .ok_or_else(|| format!("unknown workspace_id: {workspace_id}"))?;
        canonical_or_existing(&workspace.root)
    }

    pub(crate) fn reopen_workspace(&mut self, workspace_id: &str) -> Result<(), String> {
        self.mark_device_lifecycle_dirty()?;
        let result = self.workspaces.reopen(workspace_id);
        self.settle_device_lifecycle();
        result
    }

    fn adopt_legacy_workspaces(&mut self) -> Result<(), String> {
        self.device_lifecycle_holds += 1;
        let result = self.adopt_legacy_workspace_rows();
        self.device_lifecycle_holds -= 1;
        self.settle_device_lifecycle();
        result
    }

    fn adopt_legacy_workspace_rows(&mut self) -> Result<(), String> {
        let primary = self
            .projects
            .iter()
            .filter(|project| project.sources.len() == 1)
            .map(|project| {
                let source_id = project
                    .sources
                    .first()
                    .map(|source| source.id.clone())
                    .unwrap_or_else(|| "root".to_string());
                (
                    project.id.clone(),
                    project.name.clone(),
                    project.repo_path.clone(),
                    source_id,
                    project.is_git,
                )
            })
            .collect::<Vec<_>>();
        for (project_id, name, path, source_id, is_git) in primary {
            let id = format!("legacy-{project_id}");
            self.adopt_observed_root(&project_id, id, name, path, source_id, is_git)?;
        }
        // A durable workspace may use a run-shaped entity solely as its
        // conversation owner. Such owners deliberately have no Git base branch;
        // their root is already represented by the manifest, so do not also
        // import them as legacy one-directory workspaces. Real Git adoptions
        // retain their base branch and their run-id workspace compatibility.
        //
        // A project's conversation owner is the same shape and no workspace at
        // all: it stands in Build's own scratch directory, which no manifest
        // names, so the root test above would import it. A project is not one
        // of its own workspaces — adopting it put the project agent in its own
        // `list_workspaces`, where it found itself and sent itself work.
        let workspace_roots = self
            .workspaces
            .list(None)
            .into_iter()
            .map(|workspace| workspace.root.clone())
            .collect::<Vec<_>>();
        let runs = self
            .runs
            .values()
            .filter(|run| !self.is_project_conversation_owner(&run.run.id.0))
            .filter(|run| {
                !run.worktree.base_branch.is_empty()
                    || !workspace_roots
                        .iter()
                        .any(|root| same_path(root, &run.worktree.path))
            })
            .map(|run| {
                let project_id = self
                    .projects
                    .project_id_of(&run.run.id.0)
                    .unwrap_or_default()
                    .to_string();
                let source_id = self
                    .projects
                    .get(&project_id)
                    .and_then(|project| project.sources.first())
                    .map(|source| source.id.clone())
                    .unwrap_or_else(|| "root".to_string());
                (
                    project_id,
                    run.run.id.0.clone(),
                    run.worktree.name.clone(),
                    run.worktree.path.clone(),
                    source_id,
                )
            })
            .collect::<Vec<_>>();
        for (project_id, id, name, path, source_id) in runs {
            self.adopt_observed_root(&project_id, id, name, path, source_id, true)?;
        }
        self.adopt_external_git_worktrees()
    }

    fn adopt_observed_root(
        &mut self,
        project_id: &str,
        id: String,
        name: String,
        path: PathBuf,
        source_id: String,
        is_git: bool,
    ) -> Result<(), String> {
        if self.workspaces.get(&id).is_some() {
            return Ok(());
        }
        let workspace = WorkspaceRegistry::prepare_root_adoption(
            self.workspaces.root(),
            project_id,
            id,
            name,
            path,
            source_id,
            is_git,
        );
        self.mark_device_lifecycle_dirty()?;
        self.workspaces.install_prepared_root_adoption(workspace);
        Ok(())
    }

    /// Read only Git's local worktree registry. This deliberately avoids the
    /// existing discovery scan because that synchronizes refs and computes
    /// diffs; legacy adoption needs identity and paths only.
    ///
    /// The same pass takes rows away: a checkout Build does not own is only
    /// ever a window onto a folder somebody else made, so the window closes
    /// when the folder does ([`Self::prune_adopted_checkouts`]).
    fn adopt_external_git_worktrees(&mut self) -> Result<(), String> {
        let projects = self
            .projects
            .iter()
            .filter(|project| project.is_git && project.sources.len() == 1)
            .map(|project| {
                (
                    project.id.clone(),
                    project.repo_path.clone(),
                    project.sources[0].id.clone(),
                    self.project_worktrees_root(&project.id),
                )
            })
            .collect::<Vec<_>>();
        let held_paths = self
            .workspaces
            .list(None)
            .into_iter()
            .flat_map(|workspace| {
                std::iter::once(workspace.root.clone()).chain(
                    workspace
                        .directories
                        .iter()
                        .map(|directory| directory.path.clone()),
                )
            })
            .collect::<Vec<_>>();
        for (project_id, repo_path, source_id, legacy_root) in projects {
            let Some(checkouts) = external_checkouts(&repo_path, &legacy_root, &self.state_root)
            else {
                continue;
            };
            for (name, path) in &checkouts {
                if !path.is_dir()
                    || crate::workspace::is_managed_workspace_mount(path)
                    || held_paths.iter().any(|held| same_path(held, path))
                {
                    continue;
                }
                let id = crate::worktree::external_worktree_id(path);
                self.adopt_observed_root(
                    &project_id,
                    id,
                    name.clone(),
                    path.clone(),
                    source_id.clone(),
                    true,
                )?;
            }
            let live = checkouts
                .into_iter()
                .map(|(_, path)| path)
                .collect::<Vec<_>>();
            self.prune_adopted_checkouts(&project_id, &live)?;
        }
        Ok(())
    }

    /// Take away the rows of checkouts that are no longer there.
    ///
    /// An adopted row holds no record of its own: it is minted from the
    /// folder every time the list is read, so when the folder goes, or when
    /// Git stops calling it a worktree, what is left is a name with nothing
    /// behind it — no conversation, no work summary, and a Done that cannot
    /// be pressed. Those rows outlived the worktrees they were cut for, so
    /// the pass that adopts is also the pass that forgets.
    ///
    /// Only ids minted by checkout adoption are ever forgotten here: a
    /// project's own repository and a run's worktree are adopted under their
    /// own ids from records that are still live, and neither is this pass's
    /// to remove.
    fn prune_adopted_checkouts(
        &mut self,
        project_id: &str,
        live: &[PathBuf],
    ) -> Result<(), String> {
        let stale = self
            .workspaces
            .list(Some(project_id))
            .into_iter()
            .filter(|workspace| {
                !workspace.managed && crate::worktree::is_checkout_id(&workspace.id)
            })
            .filter(|workspace| {
                !workspace.root.is_dir()
                    || !live.iter().any(|path| same_path(path, &workspace.root))
            })
            .map(|workspace| workspace.id.clone())
            .collect::<Vec<_>>();
        for id in stale {
            // Absence or an inspection error is not confirmed deletion;
            // keep durable policy for a checkout that may return.
            self.mark_device_lifecycle_dirty()?;
            self.workspaces.forget(&id);
        }
        Ok(())
    }
}

/// Every checkout this project offers to adoption, as the name it wears and
/// the path it stands at: what Git's own worktree registry lists, and what
/// Build's legacy worktrees root holds beside it.
///
/// `None` when the repository cannot be read at all. That is not the same
/// answer as "no checkouts" — a project whose repository is briefly
/// unreadable must not have the rows it already has taken away.
pub(in crate::app) fn external_checkouts(
    repo_path: &Path,
    legacy_root: &Path,
    state_root: &Path,
) -> Option<Vec<(String, PathBuf)>> {
    let repository = git2::Repository::open(repo_path).ok()?;
    let names = repository.worktrees().ok()?;
    let mut checkouts = names
        .iter()
        .flatten()
        .filter_map(|name| {
            let worktree = repository.find_worktree(name).ok()?;
            Some((name.to_string(), worktree.path().to_path_buf()))
        })
        .collect::<Vec<_>>();
    if let Ok(entries) = std::fs::read_dir(legacy_root) {
        checkouts.extend(entries.flatten().filter_map(|entry| {
            let path = entry.path();
            (crate::isolation::Isolation::of(&path) == Some(Isolation::Rift))
                .then(|| (entry.file_name().to_string_lossy().into_owned(), path))
        }));
    }
    checkouts.retain(|(_, path)| {
        !is_scratch_checkout(path, repo_path, state_root, &std::env::temp_dir())
    });
    Some(checkouts)
}

/// Whether a checkout stands somewhere that is not a place to work, and so is
/// never offered to the user as a workspace.
///
/// Build's own state directory is where Build cuts the checkouts it needs for
/// itself — a project's conversation owner, an agent's scratch worktree — and
/// the system temp directory is where a tool puts what it means to throw
/// away. Neither is anybody's workspace; a row for one is a row the user did
/// not ask for and cannot use.
///
/// A repository that itself lives in temp is the exception that proves it:
/// temp is then simply where this whole checkout lives, and its worktrees are
/// as real as it is.
pub(in crate::app) fn is_scratch_checkout(
    path: &Path,
    repo_path: &Path,
    state_root: &Path,
    temp_root: &Path,
) -> bool {
    path_within(path, state_root)
        || (path_within(path, temp_root) && !path_within(repo_path, temp_root))
}

#[cfg(test)]
thread_local! {
    static PATH_COMPARISONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static PATH_CANONICALIZATIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(in crate::app) fn count_path_comparisons<T>(read: impl FnOnce() -> T) -> (T, usize) {
    let previous = PATH_COMPARISONS.replace(0);
    let value = read();
    (value, PATH_COMPARISONS.replace(previous))
}

#[cfg(test)]
pub(in crate::app) fn record_path_comparison() {
    PATH_COMPARISONS.with(|count| count.set(count.get() + 1));
}

#[cfg(test)]
pub(in crate::app) fn count_path_canonicalizations<T>(read: impl FnOnce() -> T) -> (T, usize) {
    let previous = PATH_CANONICALIZATIONS.replace(0);
    let value = read();
    (value, PATH_CANONICALIZATIONS.replace(previous))
}

#[cfg(test)]
pub(in crate::app) fn record_path_canonicalizations(count: usize) {
    PATH_CANONICALIZATIONS.with(|held| held.set(held.get() + count));
}

pub(in crate::app) fn same_path(left: &Path, right: &Path) -> bool {
    #[cfg(test)]
    record_path_comparison();
    #[cfg(test)]
    record_path_canonicalizations(2);
    #[cfg(test)]
    {
        crate::workspace::warm_work_counts::canonicalize(left);
        crate::workspace::warm_work_counts::canonicalize(right);
    }
    match (std::fs::canonicalize(left), std::fs::canonicalize(right)) {
        (Ok(left), Ok(right)) => left == right,
        _ => left == right,
    }
}

/// Whether `inner` IS `outer` or sits beneath it.
///
/// Resolved through symlinks the way [`same_path`] resolves, and with the same
/// fallback to the literal paths when either side cannot be: a workspace
/// reached through a linked root has to read as the ground it is.
pub(in crate::app) fn path_within(inner: &Path, outer: &Path) -> bool {
    let resolve = |path: &Path| {
        #[cfg(test)]
        record_path_canonicalizations(1);
        std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
    };
    resolve(inner).starts_with(resolve(outer))
}

fn canonical_or_existing(path: &Path) -> Result<PathBuf, String> {
    #[cfg(test)]
    crate::test_support::off_lock::inside_terminal_probe(path);
    std::fs::canonicalize(path)
        .map_err(|error| format!("resolve workspace root {}: {error}", path.display()))
}

pub(in crate::app) fn workspace_json(workspace: &Workspace) -> Value {
    let mut value = json!({
        "id": workspace.id,
        "workspace_id": workspace.id,
        "project_id": workspace.project_id,
        "name": workspace.name,
        "root": workspace.root.display().to_string(),
        "status": workspace.status,
        "finished_at": workspace.archived_at,
        // False for a checkout Build only adopted. A row with no conversation
        // has no work summary and no Done to offer, and saying which of the
        // two it is lets the client name it an adopted checkout rather than
        // report a summary as missing.
        "managed": workspace.managed,
        "created_by_agent": workspace.created_by_agent,
        "locked": workspace.locked,
        "directories": workspace.directories.iter().map(|directory| json!({
            "id": directory.id,
            "source_id": directory.source_id,
            "name": directory.name,
            "path": directory.path.display().to_string(),
            "is_git": directory.is_git,
            "branch": directory.branch,
            "isolation": directory.effective_isolation,
            "status": directory.status,
            "error": directory.error,
        })).collect::<Vec<_>>()
    });
    if workspace.archived_at.is_none() {
        value
            .as_object_mut()
            .expect("workspace_json builds an object")
            .remove("finished_at");
    }
    value
}

#[cfg(test)]
mod secrets_tests;
