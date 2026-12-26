//! Bounded in-memory capture; no filesystem or store access at admission.
use super::*;

pub(super) struct CapturedDeletion {
    pub(super) preview: Option<Box<preview::Inputs>>,
    pub(super) plan: ProjectDeletionPlan,
    pub(super) sources: Vec<PathBuf>,
    pub(super) workspaces: Vec<crate::workspace::Workspace>,
    pub(super) candidates: Vec<(PathBuf, PathBuf, PathBuf)>,
    pub(super) library: PathBuf,
    pub(super) storage_roots: Arc<StorageRoots>,
}
impl AppState {
    pub(in crate::app::projects) fn prepare_recorded_project_delete(
        &mut self,
        id: &str,
        params: &Value,
    ) -> Result<VerbReply, String> {
        let mut captured = self.capture_deletion(
            id,
            params["tasks"] == "delete",
            params["confirmation"].is_string(),
        )?;
        if let Some(inputs) = &mut captured.preview {
            if let Some(reason) = inputs.blockers.first() {
                return Err(reason.clone());
            }
            inputs.confirmation = params["confirmation"].as_str().map(str::to_owned);
        }
        let operation = self.claim_deletion(
            &captured.plan,
            captured
                .candidates
                .iter()
                .map(|(source, checkout, _)| (source.as_path(), checkout.as_path())),
        )?;
        let job = super::preparation::PrepareDeletion::new(self, captured, operation)?;
        Ok(VerbReply::deferred(Self::project_deletion_work(job)))
    }
    pub(super) fn capture_deletion(
        &self,
        id: &str,
        delete_tasks: bool,
        with_preview: bool,
    ) -> Result<CapturedDeletion, String> {
        let project = self.projects.get(id).ok_or("unknown project")?;
        let mut workspaces: Vec<_> = self
            .project_deletion_workspaces(id)?
            .into_iter()
            .cloned()
            .collect();
        if with_preview && !delete_tasks {
            return Err("Project deletion confirmation requires tasks: delete".into());
        }
        if !with_preview {
            validate_workspaces(&workspaces, delete_tasks)?;
        }
        workspaces.sort_by(|a, b| a.id.cmp(&b.id));
        let mut run_ids: Vec<_> = self
            .runs
            .keys()
            .filter(|run| self.projects.project_id_of(run) == Some(id))
            .cloned()
            .collect();
        run_ids.sort();
        let refs = workspaces.iter().collect::<Vec<_>>();
        let roots = self.owned_project_roots(id, &run_ids, &refs);
        let session_paths: Vec<_> = workspaces
            .iter()
            .map(|w| w.root.clone())
            .chain(run_ids.iter().map(|id| self.runs[id].worktree.path.clone()))
            .collect();
        let shell_pending = session_paths
            .iter()
            .any(|root| self.session_registry.pending_shell_within(root));
        if !with_preview && shell_pending {
            return Err(crate::reclaim::BUSY.into());
        }
        if !with_preview
            && session_paths
                .iter()
                .any(|root| self.delivery_queue.has_in_flight_at_root(root))
        {
            return Err("Stop running agents before deleting the project".into());
        }
        let config = self.config_value(&self.projects_dir, self.default_harness, self.isolation);
        let mut plan = ProjectDeletionPlan {
            project_id: id.into(),
            project_key: project.project_key.clone(),
            project_config: config["projects"]
                .as_array()
                .expect("project array")
                .iter()
                .find(|p| p["id"] == id)
                .cloned()
                .ok_or("project config missing")?,
            environment_config: config["environments"]
                .as_array()
                .expect("environment array")
                .iter()
                .find(|e| e["id"] == project.environment_id)
                .cloned()
                .ok_or("project environment missing")?,
            delete_tasks,
            roots,
            lock_markers: workspaces
                .iter()
                .map(|w| self.workspaces.root().join(".locks").join(&w.id))
                .collect(),
            checkouts: vec![],
            rift_root: self.project_worktrees_root(id),
            run_ids,
            plan_ids: self
                .plans
                .keys()
                .filter(|owner| self.projects.project_id_of(owner) == Some(id))
                .cloned()
                .collect(),
            capture_ids: self
                .captures
                .values()
                .filter(|c| c.routing.as_ref().is_some_and(|r| r.project_id == id))
                .map(|c| c.id.clone())
                .collect(),
            workspace_ids: workspaces.iter().map(|w| w.id.clone()).collect(),
            inventory: Default::default(),
        };
        let candidates = self.checkout_candidates(&plan, &workspaces);
        plan.plan_ids.sort();
        plan.capture_ids.sort();
        // Legacy requests first record their claim to fence late recovery.
        // Every path is checked again before cleanup. The preview needs that
        // full check up front, before issuing a confirmation.
        let sources = if with_preview {
            self.deletion_sources(&plan)
        } else {
            self.project_source_paths()
        };
        let mut captured = CapturedDeletion {
            preview: None,
            plan,
            workspaces,
            sources,
            candidates,
            library: self.project_library.project_home(id),
            storage_roots: self.workspaces.storage_roots(),
        };
        if with_preview {
            captured.preview = Some(Box::new(preview::Inputs::capture(
                self,
                &captured,
                shell_pending,
            )));
        }
        Ok(captured)
    }
    fn checkout_candidates(
        &self,
        plan: &ProjectDeletionPlan,
        workspaces: &[crate::workspace::Workspace],
    ) -> Vec<(PathBuf, PathBuf, PathBuf)> {
        let mut candidates: Vec<_> = workspaces
            .iter()
            .filter(|w| w.managed)
            .flat_map(|w| {
                w.directories.iter().filter(|d| d.is_git).map(|d| {
                    (
                        d.source_path.clone(),
                        d.path.clone(),
                        self.project_worktrees_root(&w.project_id),
                    )
                })
            })
            .collect();
        candidates.extend(plan.run_ids.iter().filter_map(|id| {
            let path = &self.runs[id].worktree.path;
            plan.roots.contains(path).then(|| {
                (
                    self.projects
                        .get(&plan.project_id)
                        .expect("project")
                        .repo_path
                        .clone(),
                    path.clone(),
                    plan.rift_root.clone(),
                )
            })
        }));
        candidates
    }
}
fn validate_workspaces(
    workspaces: &[crate::workspace::Workspace],
    delete_tasks: bool,
) -> Result<(), String> {
    use crate::workspace::WorkspaceStatus;
    if delete_tasks
        && workspaces
            .iter()
            .any(|w| w.status != WorkspaceStatus::Finished)
    {
        return Err("Finish its workspaces before deleting tasks".into());
    }
    if workspaces.iter().any(|w| w.locked) {
        return Err(crate::workspace::LOCKED_REFUSAL.into());
    }
    if workspaces
        .iter()
        .any(|w| w.status == WorkspaceStatus::Provisioning)
    {
        return Err("Wait for workspace provisioning to finish before deleting the project".into());
    }
    Ok(())
}
