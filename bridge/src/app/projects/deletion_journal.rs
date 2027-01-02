//! Deletion is admitted under the app lock; evidence and durable work run on
//! the existing deferred lane. Every continuation checks its per-project claim.
use crate::app::scopes::ScopeKey;
use crate::app::workspaces::filesystem_claims::FilesystemLease;
use crate::app::{AppState, DeferredGit, DeferredWork, VerbReply};
use crate::store::{ProjectDeletion, ProjectDeletionPlan, Store};
use crate::workspace::{ManifestPublication, StorageRoots};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

mod admission;
mod agents;
mod creations;
mod execution;
mod fence;
mod inventory;
mod loss;
mod preparation;
mod preview;
mod reconciliation;
mod recovery;
mod registration;
mod retirement;
use inventory::{capture_plan_inventory, inventory_unchanged};

#[derive(Clone)]
struct DeletionOperation {
    id: String,
    progress: Arc<std::sync::Mutex<&'static str>>,
    _filesystem: Option<FilesystemLease>,
    _manifest_publications: Vec<ManifestPublication>,
}
impl DeletionOperation {
    fn report(&self, phase: &'static str) {
        *self.progress.lock().unwrap() = phase;
    }
    fn check(&self, app: &AppState) -> Result<(), String> {
        if !app
            .project_deletion_operations
            .get(&self.id)
            .is_some_and(|owner| Arc::ptr_eq(owner, &self.progress))
        {
            return Err("project deletion claim changed; cleanup refused".into());
        }
        Ok(())
    }
    fn finish(&self, app: &mut AppState) {
        if self.check(app).is_ok() {
            app.project_deletion_operations.remove(&self.id);
            app.project_deletion_provisional.remove(&self.id);
            app.refresh_deletion_fences();
            app.publish_read_metadata();
        }
    }
}
impl AppState {
    pub(super) fn project_deletion_workspaces(
        &self,
        id: &str,
    ) -> Result<Vec<&crate::workspace::Workspace>, String> {
        let key = &self.projects.get(id).ok_or("unknown project")?.project_key;
        let prior: Vec<_> = self
            .project_deletion_cache
            .iter()
            .filter(|r| r.tombstone.as_deref() == Some("abandoned") && r.plan.project_key == *key)
            .map(|r| &r.plan)
            .collect();
        Ok(self
            .workspaces
            .list(None)
            .into_iter()
            .filter(|w| {
                w.project_id == id
                    || prior.iter().any(|p| {
                        p.workspace_ids.contains(&w.id)
                            && w.project_id == p.project_id
                            && self.projects.get(&w.project_id).is_none()
                            && !self
                                .projects
                                .parked()
                                .iter()
                                .any(|entry| entry["id"] == w.project_id)
                    })
            })
            .collect())
    }
    #[cfg(test)]
    pub(in crate::app) fn project_deletion_records(&self) -> Result<Vec<ProjectDeletion>, String> {
        Ok(self.project_deletion_cache.clone())
    }
    pub(super) fn deletion_record(&self, id: &str) -> Result<Option<ProjectDeletion>, String> {
        Ok(self
            .project_deletion_cache
            .iter()
            .rev()
            .find(|r| r.plan.project_id == id)
            .cloned())
    }
    fn claim_deletion_operation(&mut self, id: &str) -> Result<DeletionOperation, String> {
        if self.project_deletion_operations.contains_key(id) {
            return Err("project deletion is already running; retry after it finishes".into());
        }
        let operation = DeletionOperation {
            id: id.into(),
            progress: Arc::new(std::sync::Mutex::new("checking")),
            _filesystem: None,
            _manifest_publications: Vec::new(),
        };
        self.project_deletion_operations
            .insert(operation.id.clone(), operation.progress.clone());
        Ok(operation)
    }
    fn claim_deletion<'a>(
        &mut self,
        plan: &ProjectDeletionPlan,
        checkouts: impl IntoIterator<Item = (&'a Path, &'a Path)>,
    ) -> Result<DeletionOperation, String> {
        if self.workspace_reclaim_overlaps(&plan.roots) {
            return Err(crate::reclaim::RESERVED.into());
        }
        let (sources, paths): (Vec<_>, Vec<_>) = checkouts
            .into_iter()
            .map(|(source, checkout)| (source.to_owned(), checkout.to_owned()))
            .unzip();
        let mut roots = plan.roots.clone();
        roots.extend(paths);
        let filesystem = self
            .claim_project_removal_filesystem(&plan.project_id, &roots, &sources)
            .ok_or(crate::reclaim::BUSY)?;
        let mut operation = self.claim_deletion_operation(&plan.project_id)?;
        operation._filesystem = Some(filesystem);
        operation._manifest_publications = plan
            .workspace_ids
            .iter()
            .map(|id| self.workspaces.hold_manifest_publication(id))
            .collect();
        self.project_deletion_provisional
            .insert(plan.project_id.clone(), plan.clone());
        self.refresh_deletion_fences();
        self.publish_read_metadata();
        Ok(operation)
    }
    fn project_deletion_work(
        call: impl crate::app::git::deferred::DeferredGitWork + 'static,
    ) -> DeferredWork {
        DeferredWork::Git(Box::new(DeferredGit {
            call: Box::new(ScopedDeletion(call)),
            params: json!({}),
            invalidates: true,
            registry_change: true,
            #[cfg(test)]
            gate: None,
        }))
    }
    pub(super) fn retry_recorded_project_delete(
        &mut self,
        id: &str,
        params: &Value,
    ) -> Result<Option<VerbReply>, String> {
        let Some(deletion) = self.deletion_record(id)? else {
            return Ok(None);
        };
        if deletion.tombstone.as_deref() == Some("abandoned") {
            return Ok(None);
        }
        if self
            .projects
            .get(id)
            .is_some_and(|p| p.project_key != deletion.plan.project_key)
        {
            return Err("project deletion identity mismatch; no cleanup was performed".into());
        }
        if deletion.plan.delete_tasks != (params["tasks"] == "delete") {
            return Err("project deletion mode mismatch; retry the same delete".into());
        }
        if deletion.tombstone.is_some() {
            if self.projects.get(id).is_some() {
                return Err("project deletion identity has been registered again".into());
            }
            let store = self.store.clone().ok_or("missing deletion store")?;
            let operation = self.claim_deletion_operation(id)?;
            let reply = json!({"project_id":id,"deleted":true});
            return match self.deletion_reconciliation(store, operation.clone(), Ok(reply)) {
                Ok(work) => Ok(Some(VerbReply::deferred(work))),
                Err(error) => {
                    operation.finish(self);
                    Err(error)
                }
            };
        }
        let operation = self.claim_deletion(
            &deletion.plan,
            deletion
                .plan
                .checkouts
                .iter()
                .map(|checkout| (checkout.source.as_path(), checkout.path.as_path())),
        )?;
        let work = preparation::PrepareDeletion::resume(self, deletion, operation)?;
        Ok(Some(VerbReply::deferred(Self::project_deletion_work(work))))
    }
    fn project_source_paths(&self) -> Vec<PathBuf> {
        self.projects
            .iter()
            .flat_map(|p| {
                [p.home_path.clone(), p.repo_path.clone()]
                    .into_iter()
                    .chain(p.sources.iter().map(|s| s.path.clone()))
            })
            .collect()
    }
    /// Startup also exposes Build-cut legacy runs as unmanaged workspaces.
    /// Only the matching run ID and its recorded private root confer ownership.
    /// A sibling alias for that path must still prevent removal.
    fn deletion_sources(&self, plan: &ProjectDeletionPlan) -> Vec<PathBuf> {
        let mut paths = self.project_source_paths();
        paths.extend(
            self.workspaces
                .iter()
                .filter(|w| {
                    !plan.workspace_ids.contains(&w.id) || (!w.managed && !owned_run_alias(plan, w))
                })
                .map(|w| w.root.clone()),
        );
        paths
    }
    fn publish_deletion_records(&mut self, id: &str, records: Vec<ProjectDeletion>) {
        // Concurrent projects settle independently. An older off-lock snapshot
        // must not overwrite another project's more recent phase or tombstone.
        let newest = records.iter().map(|r| r.command_id).max().unwrap_or(0);
        self.project_deletion_cache.retain(|cached| {
            cached.plan.project_id != id
                && (cached.tombstone.is_none()
                    || cached.command_id > newest
                    || records.iter().any(|r| r.command_id == cached.command_id))
        });
        self.project_deletion_cache
            .extend(records.into_iter().filter(|r| r.plan.project_id == id));
        self.refresh_deletion_fences();
        self.publish_read_metadata();
    }
    fn apply_removed_registration(&mut self, plan: &ProjectDeletionPlan) {
        self.compaction_policies.forget_project(&plan.project_id);
        self.compaction_policies
            .forget_workspaces(&plan.workspace_ids);
        self.retain_environment_snapshot_observation(&plan.project_id);
        self.projects.remove(&plan.project_id);
        self.schedule_attention_prune();
        self.board.diff_mut().remove_project(&plan.project_id);
        for id in &plan.workspace_ids {
            self.workspaces.forget_memory(id);
        }
        self.note_board_lists_changed(crate::changes::BoardLists {
            projects: true,
            environments: true,
            workspaces: true,
            usage_limits: false,
        });
    }
    fn apply_finished_project(&mut self, plan: &ProjectDeletionPlan) {
        if plan.delete_tasks {
            self.retire_task_admission_project(&plan.project_key);
        }
        for id in &plan.run_ids {
            self.runs.remove(id);
            self.forget_session_owner(id);
            self.forget_run(id);
        }
        for id in &plan.plan_ids {
            self.plans.remove(id);
            self.retire_entity_hooks(id);
            self.retire_record(ScopeKey::Plan(id.clone()));
        }
        for id in &plan.capture_ids {
            self.captures.remove(id);
            self.publish_capture_snapshot(id);
        }
        self.notify_icons_changed();
        self.forget_session_owner(&plan.project_id);
        for id in &plan.workspace_ids {
            self.workspaces.forget_memory(id);
        }
        self.project_deletion_retirements.remove(&plan.project_id);
    }
}

fn owned_run_alias(plan: &ProjectDeletionPlan, w: &crate::workspace::Workspace) -> bool {
    !w.managed && plan.run_ids.contains(&w.id) && plan.roots.contains(&w.root)
}

/// Evidence uses captured addresses, never app callbacks. Startup calls this
/// only during owned-state construction, before AppState::shared creates a mutex.
fn validate_plan(
    store: &Store,
    deletion: &ProjectDeletion,
    sources: &[PathBuf],
) -> Result<(), String> {
    for checkout in &deletion.plan.checkouts {
        if checkout.git_evidence.is_some()
            && checkout.path.exists()
            && (deletion.phase != "config_removed"
                || checkout
                    .path
                    .join(".git")
                    .try_exists()
                    .map_err(|e| e.to_string())?)
            && loss::checkout_digest(&checkout.path, &checkout.source) != checkout.git_evidence
        {
            return Err("Project deletion-pending checkout changed; restart to preserve it and review again".into());
        }
        crate::isolation::WorktreeBackend::default()
            .verify_recorded(&checkout.source, &checkout.path, &checkout.registered_name)
            .map_err(|e| e.to_string())?;
    }
    for source in sources {
        let path = AppState::canonical_root(source);
        if deletion
            .plan
            .roots
            .iter()
            .any(|root| path.starts_with(AppState::canonical_root(root)))
        {
            return Err(
                "Project deletion-pending root now contains a registered source; cleanup refused"
                    .into(),
            );
        }
    }
    if !store
        .writer()
        .project_deletion_history_unchanged(deletion)
        .map_err(|e| e.to_string())?
        || !inventory_unchanged(&deletion.plan)?
    {
        return Err("Project deletion-pending state changed; restart to abandon the stale plan, then delete again".into());
    }
    Ok(())
}
#[derive(Clone, Copy, Default)]
struct DeletionFailure {
    #[cfg(test)]
    phase: Option<&'static str>,
}
impl DeletionFailure {
    fn capture(app: &AppState) -> Self {
        let _ = app;
        Self {
            #[cfg(test)]
            phase: app.project_deletion_failure,
        }
    }
    fn check(&self, phase: &str) -> Result<(), String> {
        #[cfg(test)]
        if self.phase == Some(phase) {
            return Err(format!("injected project deletion {phase} failure"));
        }
        let _ = phase;
        Ok(())
    }
}

/// Whether a stage's settle handed a next stage on. Its `invalidate` runs
/// after `settle` under the same guard, and ends the operation only when no
/// stage follows: the stage that answers or refuses is the last.
#[derive(Default)]
struct HandedOn(std::sync::atomic::AtomicBool);
impl HandedOn {
    fn hand_on(&self, next: DeferredWork) -> VerbReply {
        self.0.store(true, std::sync::atomic::Ordering::Relaxed);
        VerbReply::deferred(next)
    }
    fn get(&self) -> bool {
        self.0.load(std::sync::atomic::Ordering::Relaxed)
    }
}

/// Each operation owns its planned filesystem footprint and retains its
/// project fence. Individual stages need no additional generic lease.
struct ScopedDeletion<T>(T);
impl<T: crate::app::git::deferred::DeferredGitWork> crate::app::git::deferred::DeferredGitWork
    for ScopedDeletion<T>
{
    fn run(&self, params: &Value) -> Result<Value, String> {
        self.0.run(params)
    }
    fn settle(&self, app: &mut AppState, result: Value) -> Result<VerbReply, String> {
        self.0.settle(app, result)
    }
    fn invalidate(&self, app: &mut AppState) {
        self.0.invalidate(app);
    }
    fn invalidates_on_error(&self) -> bool {
        self.0.invalidates_on_error()
    }
    fn blocks_unrelated_filesystem(&self) -> bool {
        false
    }
}
