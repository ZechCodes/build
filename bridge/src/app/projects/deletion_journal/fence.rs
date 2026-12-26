use super::*;
use crate::api::ApiError;

impl AppState {
    pub(in crate::app) fn project_deletion_git_sources(&self) -> impl Iterator<Item = &Path> {
        self.project_deletion_fences.iter().flat_map(|plan| {
            plan.checkouts
                .iter()
                .map(|checkout| checkout.source.as_path())
        })
    }

    /// A read can find a checkout through an address outside the deleting
    /// project. Check captured paths even when the project's row is gone.
    pub(in crate::app) fn project_deletion_blocks_filesystem_paths(&self, paths: &[&Path]) -> bool {
        if self.project_removal_blocks_paths(paths.iter().copied()) {
            return true;
        }
        if self.project_deletion_fences.is_empty() {
            return false;
        }
        let paths = self.filesystem_paths(paths.iter().copied());
        self.project_deletion_fences.iter().any(|plan| {
            let roots = self.filesystem_paths(
                plan.roots.iter().map(PathBuf::as_path).chain(
                    plan.checkouts
                        .iter()
                        .map(|checkout| checkout.path.as_path()),
                ),
            );
            roots.iter().any(|root| {
                paths
                    .iter()
                    .any(|path| super::super::source_directory_claims::paths_overlap(path, root))
            })
        })
    }

    pub(in crate::app) fn refuse_deleting_identity(
        &self,
        id: &str,
        key: &str,
    ) -> Result<(), String> {
        if let Some(plan) = self
            .project_deletion_fences
            .iter()
            .find(|p| p.project_id == id || p.project_key == key)
        {
            return Err(format!(
                "Project {} is deletion-pending; retry project.delete with confirm:true{}",
                plan.project_id,
                if plan.delete_tasks {
                    ", tasks:delete"
                } else {
                    ""
                }
            ));
        }
        Ok(())
    }

    pub(in crate::app) fn deletion_pending_addresses(&self) -> std::collections::HashSet<String> {
        self.project_deletion_fences
            .iter()
            .flat_map(|p| {
                std::iter::once(p.project_id.clone())
                    .chain(std::iter::once(p.project_key.clone()))
                    .chain(p.run_ids.iter().cloned())
                    .chain(p.plan_ids.iter().cloned())
                    .chain(p.workspace_ids.iter().cloned())
            })
            .collect()
    }

    pub(in crate::app) fn guard_deleting_rpc(
        &self,
        method: &str,
        params: &Value,
    ) -> Result<(), ApiError> {
        if self.project_deletion_fences.is_empty()
            || matches!(method, "project.delete" | "project.delete_preview")
        {
            return Ok(());
        }
        for field in [
            "project_id",
            "workspace_id",
            "entity_id",
            "run_id",
            "plan_id",
            "id",
        ] {
            if let Some(id) = params[field].as_str() {
                self.refuse_deleting_address(id)
                    .map_err(ApiError::classify)?;
            }
        }
        let task = params["task_id"]
            .as_str()
            .and_then(|task| self.task_admission_key(task));
        for key in task
            .into_iter()
            .chain(self.alert_param_project_key(params)?)
        {
            self.refuse_deleting_identity("", &key)
                .map_err(ApiError::classify)?;
        }
        Ok(())
    }

    pub(in crate::app) fn refuse_deleting_address(&self, id: &str) -> Result<(), String> {
        for plan in &self.project_deletion_fences {
            if plan.project_id == id
                || plan.workspace_ids.iter().any(|x| x == id)
                || plan.run_ids.iter().any(|x| x == id)
                || plan.plan_ids.iter().any(|x| x == id)
            {
                return self.refuse_deleting_identity(&plan.project_id, &plan.project_key);
            }
        }
        Ok(())
    }
}
