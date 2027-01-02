use crate::app::git::deferred::DeferredGitWork;
use crate::app::scopes::ScopeKey;
use crate::app::workspaces::filesystem_claims::FilesystemLease;
use crate::app::{require_str, AppState, DeferredGit, DeferredWork, VerbReply};
use crate::workspace::{ManifestPublication, StorageRoots};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

struct DeleteProjectFiles {
    project_id: String,
    roots: Vec<PathBuf>,
    storage_roots: Arc<StorageRoots>,
    rift_root: PathBuf,
    retirements: Vec<crate::reaper::Retirement>,
    checkouts: Vec<(PathBuf, PathBuf)>,
    _project_lease: FilesystemLease,
    workspace_manifests: Vec<(String, PathBuf)>,
    _manifest_publications: Vec<ManifestPublication>,
}

impl DeferredGitWork for DeleteProjectFiles {
    fn blocks_unrelated_filesystem(&self) -> bool {
        // Admission already holds the deletion footprint through settlement.
        false
    }

    fn run(&self, _: &Value) -> Result<Value, String> {
        for retirement in &self.retirements {
            if !retirement.wait(crate::orchestrator::CHECKOUT_REAP_WAIT) {
                return Err("Workspace cleanup stopped because a process did not exit; workspace files were preserved. Retry project deletion".into());
            }
        }
        let checkouts = self
            .checkouts
            .iter()
            .map(|(source, path)| (source.as_path(), path.as_path()));
        crate::isolation::location_lock::verify_all_removable(&self.storage_roots, checkouts)
            .map_err(|error| {
                format!("Workspace cleanup refused: {error}. Retry project deletion")
            })?;
        for (source, path) in &self.checkouts {
            if path.exists() {
                crate::worktree::WorktreeManager::new(source, path.parent().unwrap_or(path))
                    .with_rift_registry_root(&self.rift_root)
                    .with_storage_roots(&self.storage_roots)
                    .remove_checkout(path)
                    .map_err(|error| {
                        format!(
                            "Workspace cleanup failed at {}: {error}. Retry project deletion",
                            path.display()
                        )
                    })?;
            }
        }
        for root in &self.roots {
            match std::fs::remove_dir_all(root) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    return Err(format!(
                        "Workspace cleanup failed at {}: {error}. Retry project deletion",
                        root.display()
                    ));
                }
            }
        }
        Ok(json!({"project_id": self.project_id, "deleted": true}))
    }

    fn invalidates_on_error(&self) -> bool {
        true
    }

    fn invalidate(&self, app: &mut AppState) {
        app.project_deletion_in_progress = false;
        for (id, root) in &self.workspace_manifests {
            if app.workspaces.get(id).is_some() {
                if let Err(error) = app.workspaces.reload_workspace(id, root) {
                    eprintln!("reload deleted workspace {id}: {error}");
                }
            }
        }
        app.publish_read_metadata();
    }

    fn settle(&self, app: &mut AppState, result: Value) -> Result<crate::app::VerbReply, String> {
        app.complete_project_delete(&self.project_id)?;
        Ok(result.into())
    }
}

impl AppState {
    /// The opt-in mode owns history deletion; legacy deletion keeps that history.
    fn refuse_unfinished_task_deletion(
        &self,
        project_id: &str,
        params: &Value,
    ) -> Result<(), String> {
        if params["tasks"] != "delete" {
            return Ok(());
        }
        if self
            .project_deletion_workspaces(project_id)?
            .iter()
            .any(|workspace| workspace.status != crate::workspace::WorkspaceStatus::Finished)
        {
            return Err("Finish its workspaces before deleting tasks".into());
        }
        Ok(())
    }

    pub(crate) fn project_delete(&mut self, params: &Value) -> Result<VerbReply, String> {
        let project_id = require_str(params, "project_id")?;
        if params.get("confirm").and_then(Value::as_bool) != Some(true) {
            return Err("project.delete requires confirm: true".into());
        }
        let signals = self.device_signals.clone();
        let _reconciliation = signals.try_dependency_reconciliation().ok_or_else(|| {
            crate::api::v1::reviews::errors::encode(
                "busy",
                crate::app::device_signals::DEPENDENCY_RECONCILIATION_BUSY,
                Value::Null,
            )
        })?;
        if self.project_deletion_in_progress
            || self.project_filesystem_busy(&project_id)
            || self.session_registry.pending_shell_for_project(&project_id)
        {
            return Err("another filesystem operation is still running".into());
        }
        if let Some(result) = self.retry_recorded_project_delete(&project_id, params)? {
            return Ok(result);
        }
        self.workspaces.verify_project_storage(&project_id)?;
        if self.store.is_some() {
            return self.prepare_recorded_project_delete(&project_id, params);
        }
        let project = self
            .projects
            .get(&project_id)
            .ok_or_else(|| format!("unknown project: {project_id}"))?;
        self.refuse_unfinished_task_deletion(&project_id, params)?;
        let mut source_paths: Vec<_> = project
            .sources
            .iter()
            .map(|source| source.path.clone())
            .collect();
        source_paths.push(project.repo_path.clone());
        let workspaces = self.project_deletion_workspaces(&project_id)?;
        if workspaces.iter().any(|workspace| workspace.locked) {
            return Err(crate::workspace::LOCKED_REFUSAL.into());
        }
        if workspaces
            .iter()
            .any(|workspace| workspace.status == crate::workspace::WorkspaceStatus::Provisioning)
        {
            return Err(
                "Wait for workspace provisioning to finish before deleting the project".into(),
            );
        }
        let run_ids: Vec<_> = self
            .runs
            .keys()
            .filter(|id| self.projects.project_id_of(id) == Some(project_id.as_str()))
            .cloned()
            .collect();
        let mut session_roots: Vec<_> = workspaces
            .iter()
            .map(|workspace| Self::canonical_root(&workspace.root))
            .collect();
        session_roots.extend(source_paths.iter().map(|path| Self::canonical_root(path)));
        session_roots.extend(
            run_ids
                .iter()
                .map(|id| Self::canonical_root(&self.runs[id].worktree.path)),
        );
        if session_roots
            .iter()
            .any(|root| self.session_registry.pending_shell_within(root))
        {
            return Err(crate::reclaim::BUSY.into());
        }
        if session_roots
            .iter()
            .any(|root| self.delivery_queue.has_in_flight_at_root(root))
        {
            return Err("Stop running agents before deleting the project".into());
        }
        let roots = self.owned_project_roots(&project_id, &run_ids, &workspaces);
        validate_deletion_paths(self, &roots, &workspaces)?;
        let mut checkouts: Vec<_> = workspaces
            .iter()
            .filter(|workspace| workspace.managed)
            .flat_map(|workspace| workspace.directories.iter())
            .filter(|directory| {
                directory.is_git && crate::isolation::Isolation::of(&directory.path).is_some()
            })
            .map(|directory| (directory.source_path.clone(), directory.path.clone()))
            .collect();
        checkouts.extend(run_ids.iter().filter_map(|id| {
            let path = &self.runs[id].worktree.path;
            (roots.contains(path) && crate::isolation::Isolation::of(path).is_some()).then(|| {
                (
                    source_paths.last().expect("primary source").clone(),
                    path.clone(),
                )
            })
        }));
        if params["tasks"] == "delete" {
            return Err("project deletion needs a durable store".into());
        }
        let workspace_manifests: Vec<_> = workspaces
            .into_iter()
            .filter(|workspace| workspace.managed)
            .map(|workspace| (workspace.id.clone(), workspace.root.clone()))
            .collect();
        let checkout_sources: Vec<_> = checkouts.iter().map(|(source, _)| source.clone()).collect();
        let project_lease = self
            .claim_project_removal_filesystem(&project_id, &roots, &checkout_sources)
            .ok_or(crate::reclaim::BUSY)?;
        // Store-free legacy projects retain their file-backed config lifecycle.
        // Fail before touching files if the configuration is not writable.
        self.preserve_project_task_identities(&project_id)?;
        let config = self.config_value(&self.projects_dir, self.default_harness, self.isolation);
        self.persist_config(&config)?;
        self.retire_project_task_deliveries(&project_id)?;
        let retirements = self.retire_project_roots(&session_roots);
        self.revoke_project_agents(&run_ids);
        self.project_deletion_in_progress = true;
        let manifest_publications = workspace_manifests
            .iter()
            .map(|(id, _)| self.workspaces.hold_manifest_publication(id))
            .collect();
        self.publish_read_metadata();
        Ok(VerbReply::deferred(DeferredWork::Git(Box::new(
            DeferredGit {
                call: Box::new(DeleteProjectFiles {
                    project_id: project_id.clone(),
                    roots,
                    storage_roots: self.workspaces.storage_roots(),
                    rift_root: self.project_worktrees_root(&project_id),
                    retirements,
                    checkouts,
                    _project_lease: project_lease,
                    workspace_manifests,
                    _manifest_publications: manifest_publications,
                }),
                params: params.clone(),
                invalidates: true,
                registry_change: true,
                #[cfg(test)]
                gate: None,
            },
        ))))
    }

    /// Every directory deleting the project removes: its managed
    /// workspaces, the run checkouts Build cut for it, the scratch its own
    /// conversation stood in, and what was published to it. Never a source:
    /// what the project was made from is the user's, and stays.
    pub(super) fn owned_project_roots(
        &self,
        project_id: &str,
        run_ids: &[String],
        workspaces: &[&crate::workspace::Workspace],
    ) -> Vec<PathBuf> {
        let mut roots: Vec<_> = workspaces
            .iter()
            .filter(|workspace| workspace.managed)
            .map(|workspace| workspace.root.clone())
            .collect();
        roots.extend(run_ids.iter().filter_map(|id| {
            let run = &self.runs[id];
            let cut_here = !run.adopted
                && run
                    .worktree
                    .path
                    .starts_with(self.project_worktrees_root(project_id));
            (cut_here || self.is_project_conversation_owner(id)).then(|| run.worktree.path.clone())
        }));
        let library = self.project_library.project_home(project_id);
        roots.extend(library.exists().then_some(library));
        roots.sort();
        roots.dedup();
        roots
    }

    pub(super) fn retire_project_roots(
        &mut self,
        session_roots: &[PathBuf],
    ) -> Vec<crate::reaper::Retirement> {
        let mut retirements = Vec::new();
        for root in session_roots {
            retirements.extend(self.retire_workspace_agents(root));
            let keys: Vec<_> = self
                .session_registry
                .tab_keys()
                .into_iter()
                .filter(|key| key.root == *root)
                .collect();
            for key in keys {
                if let Some(retirement) = self.retire_tab(&key, "closed") {
                    retirements.push(retirement);
                }
            }
        }
        retirements
    }

    /// Take every agent of the project's runs off the control plane: the
    /// token its harness authenticates with, and any turn still queued for
    /// it. Their sessions are retired with their roots; this is what could
    /// still reach them after.
    pub(super) fn revoke_project_agents(&mut self, run_ids: &[String]) {
        let agent_ids: Vec<String> = run_ids
            .iter()
            .filter_map(|id| self.entity_agents(id).ok())
            .flat_map(|roster| roster.iter().map(|agent| agent.id.clone()))
            .collect();
        for agent_id in &agent_ids {
            self.session_registry.revoke_mcp_token(agent_id);
        }
        self.delivery_queue
            .retain_queued(|turn| !agent_ids.contains(&turn.agent_id));
    }

    fn retire_project_task_deliveries(&self, project_id: &str) -> Result<(), String> {
        if let Some(store) = &self.store {
            let path = self.tracker_project_path(project_id)?;
            store
                .retire_task_deliveries_of_project(&path)
                .map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    fn complete_project_delete(&mut self, project_id: &str) -> Result<(), String> {
        self.projects.get(project_id).ok_or("unknown project")?;
        let run_ids: Vec<_> = self
            .runs
            .keys()
            .filter(|id| self.projects.project_id_of(id) == Some(project_id))
            .cloned()
            .collect();
        let plan_ids: Vec<_> = self
            .plans
            .keys()
            .filter(|id| self.projects.project_id_of(id) == Some(project_id))
            .cloned()
            .collect();
        for id in run_ids {
            if let Some(store) = &self.store {
                store
                    .delete_run_retaining_inbox_messages(
                        &id,
                        project_id,
                        &crate::tracker::Actor::User,
                    )
                    .map_err(|error| {
                        format!("delete project run: {error}; retry project deletion")
                    })?;
            }
            self.runs.remove(&id);
            self.forget_session_owner(&id);
            self.forget_run(&id);
        }
        for id in plan_ids {
            if let Some(store) = &self.store {
                store.delete_plan(&id).map_err(|error| {
                    format!("delete project task: {error}; retry project deletion")
                })?;
            }
            self.plans.remove(&id);
            self.retire_entity_hooks(&id);
            self.retire_record(ScopeKey::Plan(id));
        }
        let capture_ids: Vec<_> = self
            .captures
            .values()
            .filter(|capture| {
                capture
                    .routing
                    .as_ref()
                    .is_some_and(|routing| routing.project_id == project_id)
            })
            .map(|capture| capture.id.clone())
            .collect();
        for id in capture_ids {
            if let Some(store) = &self.store {
                store.delete_capture(&id).map_err(|error| {
                    format!("delete project capture: {error}; retry project deletion")
                })?;
            }
            self.captures.remove(&id);
            self.publish_capture_snapshot(&id);
        }
        let mut config =
            self.config_value(&self.projects_dir, self.default_harness, self.isolation);
        config["projects"]
            .as_array_mut()
            .expect("project config array")
            .retain(|entry| entry["id"].as_str() != Some(project_id));
        let workspace_ids: Vec<_> = self
            .workspaces
            .list(Some(project_id))
            .iter()
            .map(|workspace| workspace.id.clone())
            .collect();
        let mut policies = self.compaction_policies.clone();
        policies.forget_project(project_id);
        policies.forget_workspaces(&workspace_ids);
        policies.write_config(&mut config);
        // Denial is durable before removing the external project config. A
        // crash between these two stores must never leave live project grants.
        if let Some(store) = &self.store {
            store
                .writer()
                .secrets_retire_project(project_id)
                .map_err(|error| {
                    format!("retire project secrets: {error}; retry project deletion")
                })?;
        }
        self.persist_config(&config)?;
        if let Some(store) = &self.store {
            store
                .clear_retained_project_messages(project_id)
                .map_err(|error| {
                    format!("delete project history: {error}; retry project deletion")
                })?;
        }
        self.notify_icons_changed();
        self.forget_session_owner(project_id);
        self.compaction_policies = policies;
        self.workspaces.forget_project(project_id);
        self.retain_environment_snapshot_observation(project_id);
        self.projects.remove(project_id);
        self.schedule_attention_prune();
        self.board.diff_mut().remove_project(project_id);
        // Both lists: the project is gone from one, and every workspace that
        // stood in it from the other.
        self.note_board_lists_changed(crate::changes::BoardLists {
            projects: true,
            environments: true,
            workspaces: true,
            usage_limits: false,
        });
        Ok(())
    }
}

fn validate_deletion_paths(
    app: &AppState,
    roots: &[PathBuf],
    workspaces: &[&crate::workspace::Workspace],
) -> Result<(), String> {
    let protected_sources: Vec<_> = app
        .projects
        .iter()
        .flat_map(|project| {
            std::iter::once(&project.repo_path)
                .chain(project.sources.iter().map(|source| &source.path))
        })
        .map(|path| AppState::canonical_root(path))
        .collect();
    for root in roots {
        let root = AppState::canonical_root(root);
        if app.workspace_reclaim_overlaps(std::slice::from_ref(&root)) {
            return Err(crate::reclaim::RESERVED.into());
        }
        if protected_sources
            .iter()
            .any(|source| source.starts_with(&root))
        {
            return Err("Cannot delete a workspace containing a source repository".into());
        }
    }
    for workspace in workspaces.iter().filter(|workspace| workspace.managed) {
        let root = AppState::canonical_root(&workspace.root);
        if workspace
            .directories
            .iter()
            .any(|directory| !AppState::canonical_root(&directory.path).starts_with(&root))
        {
            return Err(
                "Cannot delete a workspace whose source checkout resolves outside its managed root"
                    .into(),
            );
        }
    }
    Ok(())
}
