use crate::app::git::deferred::DeferredGitWork;
use crate::app::projects::base_sync::{
    cut_start, cut_warnings, sync_before_cut, SyncSubject, Synced,
};
use crate::app::{
    model_choice_from, require_str, AppMutex, AppState, DeferredGit, DeferredWork, VerbReply,
};
use crate::isolation::{remove_directory_with_rift_root, Isolation};
use crate::timing::workspace_review::{self as profile, Stage};
use crate::workspace::{
    ManifestPublication, StorageRoots, Workspace, WorkspaceDirectory, WorkspaceRegistry,
    WorkspaceSource,
};
use crate::worktree::{copy_directory_with_rift_root, Worktree, WorktreeManager};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

mod adoption;
mod branch_delete;
mod deferred_creation;
mod deletion;
mod directories;
mod discovery;
pub(in crate::app) mod filesystem_claims;
pub(in crate::app) mod git_initialization;
pub(in crate::app) mod journal_creation;
pub(in crate::app) mod lifecycle_claims;
mod lock;
mod maintenance;
mod naming;
mod ownership;
mod projection_rendering;
mod reclaim;
#[cfg(test)]
pub(in crate::app) use reclaim::{before_auto_suspend_inspection, before_idle_digest_for_test};
pub(crate) mod suspension;
pub(crate) use branch_delete::checkouts::held_elsewhere as suspension_branch_hold;
mod removal_aliases;
pub(in crate::app) mod removal_scope;
pub(in crate::app) mod scoped;
mod secret_sources;
mod sizes;
mod snapshot_base;
mod snapshots;
pub(in crate::app) use snapshots::WorkspaceDetailIndex;
pub(in crate::app) mod writer_revisions;

#[cfg(test)]
pub(in crate::app) use deletion::{
    before_reclaim_cleanup_for_test, before_reclaim_unlink_for_test,
};
pub(in crate::app) use maintenance::{WorkspaceChanges, WorkspaceSnapshotRefresh};
#[cfg(test)]
pub(in crate::app) use ownership::work_counts as ownership_work_counts;
pub(in crate::app) use ownership::{ProjectionOwnership, ProjectionStructure, RootsOwnership};
pub(in crate::app) use projection_rendering::AgentDigestKey;
#[cfg(test)]
pub(in crate::app) use reclaim::probe_reclaim_stop_for_test;
#[cfg(test)]
pub(in crate::app) use reclaim::PrunePhase;

struct WorkspaceCreateWork {
    registry_root: PathBuf,
    storage_roots: Arc<StorageRoots>,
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
    source_state: Option<std::sync::Weak<AppMutex>>,
    /// What those syncs concluded, for the settlement to write.
    synced: std::sync::Mutex<Vec<Synced>>,
    observer: Option<journal_creation::WorkspaceCreationObserver>,
    /// Durable workspace not_started proof, captured before this worker starts.
    /// This includes replay from not_started; every Git error still needs unwind proof.
    no_prior_workspace_effects: bool,
    checkout_unwind: std::sync::Mutex<crate::worktree::CheckoutUnwind>,
    _manifest_publication: ManifestPublication,
    #[cfg(test)]
    prepared_gate: Option<crate::app::OffLockGate>,
}

impl DeferredGitWork for WorkspaceCreateWork {
    fn filesystem_paths(&self) -> Option<Vec<&Path>> {
        Some(
            std::iter::once(self.workspace.root.as_path())
                .chain(self.sources.iter().map(|source| source.path.as_path()))
                .collect(),
        )
    }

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
    fn settle(
        &self,
        app: &mut AppState,
        mut result: Value,
    ) -> Result<crate::app::VerbReply, String> {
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
        Ok(result.into())
    }

    fn invalidate(&self, app: &mut AppState) {
        if let Err(error) = app
            .workspaces
            .reload_workspace(&self.workspace_id, &self.workspace.root)
        {
            eprintln!("reload workspace after creation: {error}");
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
        let _journal = profile::stage(Stage::CreationJournal);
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
        let result = {
            let _materialize = profile::stage(if source.is_git {
                Stage::Checkout
            } else {
                Stage::DirectoryCopy
            });
            self.materialize_inner(source, destination, isolation)
        };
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
                &self.storage_roots,
                workspace,
                &self.rift_root,
                self.no_prior_workspace_effects
                    && self.checkout_unwind.lock().unwrap().proves_absent(),
            );
        }
        journal_creation::verify_locks(&self.storage_roots, workspace)?;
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
                .with_rift_registry_root(&self.rift_root)
                .with_storage_roots(&self.storage_roots);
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
        if let Some(run_id) = self.workspace_conversation_owner(&workspace).filter(|_| {
            workspace.status == crate::workspace::WorkspaceStatus::Ready
                || workspace.suspension.is_some()
        }) {
            return Ok(json!({
                "workspace_id": workspace_id,
                "entity_id": run_id,
                "run_id": run_id,
            }));
        }

        if workspace.status != crate::workspace::WorkspaceStatus::Ready {
            return Err(format!(
                "workspace.ensure_conversation: workspace is {:?}",
                workspace.status
            )
            .to_lowercase());
        }
        self.refuse_conversation_in_removing_checkout(&workspace.root)?;
        let model_choice = model_choice_from(params, self.default_harness.for_new_agent())?;
        self.cli_readings.admit_choice(&model_choice)?;
        let run_id = format!("run-{}", uuid::Uuid::new_v4());
        let level = crate::app::asked_level(params);
        let active = crate::orchestrator::ActiveRun {
            agents: crate::agent::AgentRoster::empty().starting_at(level),
            ..crate::orchestrator::ActiveRun::workspace_conversation(
                crate::run::RunId::new(&run_id),
                workspace.name,
                workspace.root,
                model_choice,
            )
        };
        self.projects
            .bind_entity(run_id.clone(), workspace.project_id);
        if let Err(error) = self.finish_workspace_conversation(&workspace_id, active) {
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

    fn refuse_conversation_in_removing_checkout(&self, root: &Path) -> Result<(), String> {
        if self.checkout_removal_blocks_writers(root) {
            return Err(crate::reclaim::BUSY.into());
        }
        // Cached workspace observations can predate an adopted alias retarget.
        let physical = std::fs::canonicalize(root)
            .map_err(|error| format!("workspace is unavailable: {error}"))?;
        if self.checkout_removal_blocks_writers(&physical)
            || !matches!(
                self.workspaces
                    .storage_anchor_for(&physical)
                    .checkout_cleanup_started(&physical),
                Ok(false)
            )
        {
            return Err(crate::reclaim::BUSY.into());
        }
        Ok(())
    }

    pub(crate) fn workspace_list(&mut self, params: &Value) -> Result<Value, String> {
        self.refresh_workspace_snapshot_observations();
        self.workspace_list_snapshot(params)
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
        for workspace in self.workspaces.iter().filter(|w| {
            #[cfg(test)]
            crate::app::snapshot_projection::work_counts::project_capture::workspace_candidate();
            !self.is_projects_own_checkout(w)
        }) {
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
    pub(in crate::app) fn is_projects_own_checkout(&self, workspace: &Workspace) -> bool {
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

    #[cfg(test)]
    pub(in crate::app) fn workspace_of_conversation(&self, entity_id: &str) -> Option<String> {
        self.workspace_of_conversation_in_project(entity_id, None)
    }

    /// The reverse lookup for a conversation's workspace, when it has one.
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

    pub(crate) fn workspace_create(&mut self, params: &Value) -> Result<VerbReply, String> {
        self.refuse_creation_recovery("workspace.create", params)?;
        self.mark_device_lifecycle_dirty()?;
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
        for source in &sources {
            self.refuse_creation_recovery_path(&source.path)?;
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
        let work = DeferredWork::Git(Box::new(DeferredGit {
            call: Box::new(WorkspaceCreateWork {
                registry_root: self.workspaces.root().to_path_buf(),
                storage_roots: self.workspaces.storage_roots(),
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
                _manifest_publication: self.workspaces.hold_manifest_publication(&workspace.id),
                #[cfg(test)]
                prepared_gate: self.off_lock_workspace_prepared_gate.take(),
            }),
            params: params.clone(),
            invalidates: true,
            registry_change: true,
            #[cfg(test)]
            gate: None,
        }));
        // The record exists from here, provisioning, and the list names it.
        self.refresh_workspace_snapshot_observation(&workspace.id);
        self.note_board_lists_changed(crate::changes::BoardLists::WORKSPACES);
        Ok(VerbReply::deferred(work))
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
    pub(crate) fn workspace_finish(&mut self, params: &Value) -> Result<VerbReply, String> {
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
    ) -> Result<VerbReply, String> {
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
        )
        .map(VerbReply::deferred)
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

    pub(crate) fn workspace_retry(&mut self, params: &Value) -> Result<VerbReply, String> {
        self.mark_device_lifecycle_dirty()?;
        let workspace_id = require_str(params, "workspace_id")?;
        if self.workspace_manifest_busy(&workspace_id)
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
        Ok(VerbReply::deferred(DeferredWork::Git(Box::new(
            DeferredGit {
                call: Box::new(WorkspaceCreateWork {
                    registry_root: self.workspaces.root().to_path_buf(),
                    storage_roots: self.workspaces.storage_roots(),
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
                    _manifest_publication: self.workspaces.hold_manifest_publication(&workspace.id),
                    #[cfg(test)]
                    prepared_gate: self.off_lock_workspace_prepared_gate.take(),
                }),
                params: params.clone(),
                invalidates: true,
                registry_change: true,
                #[cfg(test)]
                gate: None,
            },
        ))))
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
    pub(crate) fn workspace_finish_legacy(&mut self, params: &Value) -> Result<VerbReply, String> {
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
        let result = discovery::Discovery::capture(self).load().install(self);
        self.device_lifecycle_holds -= 1;
        self.settle_device_lifecycle();
        result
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
    apply_suspension_projection(workspace, &mut value);
    if workspace.archived_at.is_none() {
        value
            .as_object_mut()
            .expect("workspace_json builds an object")
            .remove("finished_at");
    }
    value
}

pub(in crate::app) fn apply_suspension_projection(workspace: &Workspace, row: &mut Value) {
    if workspace.managed {
        row["auto_suspend"] = json!(!workspace.auto_suspend_disabled());
    }
    if let Some(suspension) = &workspace.suspension {
        row["status"] = json!(suspension.wire_status());
        row["suspension_size"] = json!(suspension.space);
        row["locked"] = json!(workspace.user_locked());
    }
}

#[cfg(test)]
mod secrets_tests;

#[cfg(test)]
mod maintenance_tests;
