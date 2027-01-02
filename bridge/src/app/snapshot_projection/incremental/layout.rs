use super::*;
use crate::app::runtime::sessions::ProjectionRegistration;
use crate::workspace::WorkspaceRows;
use std::time::Instant;

mod owners;
use owners::{OwnerIndexes, OwnerLayouts};

/// Only structural inputs belong here. Message contents and active session
/// observations are refreshed through the owner closure instead.
#[derive(Clone, PartialEq, Eq)]
pub(super) struct Layout {
    state_root: PathBuf,
    owners: Arc<OwnerLayouts>,
    projects: Vec<Value>,
    parked_projects: Vec<Value>,
    project_paths: Vec<(PathBuf, PathBuf)>,
    project_sources: Vec<Vec<crate::app::projects::ProjectSource>>,
    workspaces: WorkspaceRows,
    paths: imbl::OrdMap<PathBuf, PathBuf>,
    existing_paths: BTreeSet<PathBuf>,
    branches: BTreeMap<String, String>,
    reviews: BTreeMap<String, Arc<Value>>,
    lifecycle: HashMap<String, crate::reclaim::LifecycleRecord>,
    registrations: Vec<ProjectionRegistration>,
    pub(super) settings: Value,
    render_mode: (bool, String),
    external_versions: Vec<Option<Instant>>,
    // Probe generations advance on every tick, including identical results.
    // Keep the effective values for the worker. Installation still fences
    // stale loads with the live observation generations.
    pub(super) project_observations: BTreeMap<String, Value>,
    deleting: std::collections::HashSet<String>,
    compaction_policies: crate::app::config::CompactionPolicies,
}

impl Layout {
    pub fn capture(app: &AppState) -> Self {
        Self::capture_with_projects(app, None, None)
    }

    pub fn capture_with_projects(
        app: &AppState,
        projects: Option<&[crate::app::ProjectListRow]>,
        previous: Option<&Layout>,
    ) -> Self {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.incremental.layout_capture");
        #[cfg(test)]
        let _workspace_shape_phase =
            crate::timing::phase_samples::phase("publication.incremental.layout_workspaces");
        // The registry is persistent. Its values include the name and ID
        // that determine list order, so equality needs no sort or deep copy.
        let workspaces = app.workspaces.snapshot_rows();
        #[cfg(test)]
        drop(_workspace_shape_phase);
        Self {
            state_root: app.state_root.clone(),
            owners: OwnerLayouts::capture(app, previous.map(|layout| &layout.owners)),
            projects: project_layouts(app, projects),
            parked_projects: app.projects.parked().to_vec(),
            project_paths: app
                .projects
                .iter()
                .map(|project| {
                    (
                        project.home_path.clone(),
                        app.project_worktrees_root(&project.id),
                    )
                })
                .collect(),
            project_sources: app
                .projects
                .iter()
                .map(|project| project.sources.clone())
                .collect(),
            workspaces,
            paths: app.snapshot_observations.paths.clone(),
            existing_paths: app.snapshot_observations.existing_paths.clone(),
            branches: app.snapshot_observations.branches.clone(),
            reviews: app
                .snapshot_observations
                .workspace_reviews
                .iter()
                // The first empty SQL observation after adoption contributes
                // the same wire fields as no observation at all.
                .filter(|(_, review)| {
                    review.value.get("active_review").is_some()
                        || review.value.get("legacy_review").is_some()
                })
                .map(|(id, observed)| (id.clone(), observed.value.clone()))
                .collect(),
            lifecycle: app.workspace_lifecycle.clone(),
            registrations: app.session_registry.projection_layout(),
            settings: app.settings_get_observed(app.snapshot_account_availability()),
            render_mode: (app.qa_agent, app.harness.as_str().to_owned()),
            external_versions: app
                .projects
                .iter()
                .map(|project| {
                    app.board
                        .diff()
                        .external_scan_cache(&project.id)
                        .map(|scan| scan.changed_at)
                })
                .collect(),
            deleting: app.deletion_pending_addresses(),
            project_observations: app
                .snapshot_observations
                .projects
                .lock()
                .unwrap()
                .iter()
                .map(|(id, observed)| (id.clone(), observed.value.clone()))
                .collect(),
            compaction_policies: app.compaction_policies.clone(),
        }
    }

    /// Keep a status-only publication compatible with the next incremental
    /// build. Every other captured layout input keeps its original fence.
    pub(super) fn refresh_source_sync_statuses(&mut self, app: &AppState) {
        for (row, sources) in self.projects.iter_mut().zip(&mut self.project_sources) {
            let Some(project) = row["id"].as_str().and_then(|id| app.projects.get(id)) else {
                continue;
            };
            if let Some(next) = super::source_sync::patch_status_row(row, &project.sources) {
                *row = next;
            }
            for source in sources {
                if let Some(current) = project.sources.iter().find(|current| {
                    current.id == source.id
                        && current.path == source.path
                        && current.base_branch == source.base_branch
                        && current.is_git == source.is_git
                }) {
                    source.sync_status.clone_from(&current.sync_status);
                }
            }
        }
    }

    pub(super) fn with_active_owners<T>(
        &self,
        app: &AppState,
        capture: impl FnOnce(&OwnerIndexes<'_>, BTreeSet<String>) -> T,
    ) -> T {
        self.owners.with_active_owners(app, capture)
    }
}

fn project_layouts(app: &AppState, projects: Option<&[crate::app::ProjectListRow]>) -> Vec<Value> {
    #[cfg(test)]
    let _phase = crate::timing::phase_samples::phase("publication.incremental.layout_projects");
    let captured;
    let projects = match projects {
        Some(projects) => projects,
        None => {
            captured = app.project_list_rows();
            &captured
        }
    };
    projects.iter().map(|row| json!({
        "id": row.project_id, "archived_at":row.archived_at, "name": row.name, "base": row.base_branch, "git": row.is_git,
        "environment_id":row.environment_id, "environment_name":row.environment_name,
        "project_key":row.project_key, "diverged":row.diverged, "device":row.device,
        "sources": row.sources.iter().map(|source| source.wire_observed(Value::Null)).collect::<Vec<_>>(),
        "isolation": row.isolation, "default": row.isolation_default,
        "compaction": row.compaction, "thresholds": row.compaction_thresholds, "owner": row.conversation,
        "space_id": row.space_id,
        "task_stall_thresholds": row.task_stall_thresholds,
    })).collect()
}
