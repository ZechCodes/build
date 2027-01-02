//! One guard owns fresh render memos and may share validated pure structure.
use super::{AppState, Workspace};
use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::Arc;

mod inputs;
mod roots;
mod structure;
#[cfg(test)]
pub(in crate::app) mod work_counts;
pub(in crate::app) use roots::RootsOwnership;
pub(in crate::app) use structure::ProjectionStructure;

pub(in crate::app) struct ProjectionOwnership {
    pub(in crate::app) rendering: super::projection_rendering::ProjectionRendering,
    pub(in crate::app) elapsed_now: time::OffsetDateTime,
    structure: Arc<ProjectionStructure>,
}

impl ProjectionOwnership {
    pub(in crate::app) fn structure(&self) -> Arc<ProjectionStructure> {
        Arc::clone(&self.structure)
    }

    #[cfg(test)]
    pub(in crate::app) fn structural_identity_for_test(&self) -> usize {
        Arc::as_ptr(&self.structure) as usize
    }

    pub(in crate::app) fn project_list_shape(
        &self,
        project: &str,
    ) -> Option<(usize, Option<&str>)> {
        self.structure.project_list_shape(project)
    }

    pub(in crate::app) fn is_project_owner(&self, owner: &str) -> bool {
        self.structure.is_project_owner(owner)
    }
    pub(in crate::app) fn workspace_owner(&self, workspace: &str) -> Option<Option<&String>> {
        self.structure.workspace_owner(workspace)
    }
    pub(in crate::app) fn workspace_for_owner(
        &self,
        owner: &str,
        project: Option<&str>,
    ) -> Option<&str> {
        self.structure.workspace_for_owner(owner, project)
    }
    pub(super) fn extend_detail_dependencies(
        &self,
        owners: &BTreeSet<String>,
        conversations: &BTreeSet<String>,
        workspaces: &mut BTreeSet<String>,
    ) {
        self.structure
            .extend_detail_dependencies(owners, conversations, workspaces);
    }
    pub(in crate::app) fn surviving_workspace(&self, owner: &str) -> Option<&str> {
        self.structure.surviving_workspace(owner)
    }
    pub(in crate::app) fn compaction_workspace(&self, owner: &str) -> Option<&str> {
        self.structure.compaction_workspace(owner)
    }
    pub(in crate::app) fn task_workspace(&self, owner: &str) -> Option<&str> {
        self.structure.task_workspace(owner)
    }
    pub(in crate::app) fn task_paths(&self) -> &Arc<HashMap<PathBuf, String>> {
        self.structure.task_paths()
    }
}

impl AppState {
    pub(in crate::app) fn snapshot_elapsed_now(&self) -> time::OffsetDateTime {
        self.snapshot_ownership_context()
            .map_or_else(crate::app::board::views::elapsed_now, |context| {
                context.elapsed_now
            })
    }

    fn accepted_projection_structure(&self) -> Option<Arc<ProjectionStructure>> {
        self.read_view
            .load()
            .global
            .as_ref()
            .and_then(|global| global.ownership_structure())
            .filter(|structure| structure.matches(self))
            .cloned()
    }

    pub(in crate::app) fn capture_snapshot_ownership(&self) -> ProjectionOwnership {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.ownership_capture");
        let structure = self
            .accepted_projection_structure()
            .unwrap_or_else(|| Arc::new(ProjectionStructure::capture(self)));
        let rendering =
            super::projection_rendering::ProjectionRendering::new(Arc::clone(&structure.indexes));
        ProjectionOwnership {
            rendering,
            elapsed_now: crate::app::board::views::elapsed_now(),
            structure,
        }
    }
}
