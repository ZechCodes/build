//! Typed native inputs. Hits borrow live rows; only cold capture owns copies.
use super::{inputs, AppState, Workspace};
use crate::agent::AgentRoster;
use crate::{run::RunState, workspace::WorkspaceRows};
use std::collections::HashMap;
use std::path::PathBuf;

pub(super) struct Witness {
    state_root: PathBuf,
    paths: imbl::OrdMap<PathBuf, PathBuf>,
    projects: Vec<ProjectInput>,
    parked: Vec<(Option<String>, Option<String>)>,
    plans: Vec<Roster>,
    runs: Vec<Run>,
    workspaces: Workspaces,
}

struct ProjectInput {
    id: String,
    home: PathBuf,
    repository: PathBuf,
    key: String,
}

struct Roster {
    owner: String,
    agents: Vec<(String, Option<String>)>,
}

struct Run {
    roster: Roster,
    root: PathBuf,
    project: Option<String>,
    state: RunState,
    recovery_path: Option<String>,
}

struct Workspaces {
    rows: WorkspaceRows,
    // This is the original name/id-sorted registry order. Validating every
    // member's exact name and id proves this order still holds without sorting.
    ordered: Vec<WorkspaceInput>,
    positions: HashMap<String, usize>,
}

struct WorkspaceInput {
    id: String,
    name: String,
    project: String,
    root: PathBuf,
    managed: bool,
}

impl Witness {
    pub(super) fn capture(app: &AppState, inputs: &inputs::Inputs<'_>) -> Option<Self> {
        if !app.snapshot_projection_initialized() {
            return None;
        }
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.ownership_witness_capture");
        Some(Self {
            state_root: app.state_root.clone(),
            paths: app.snapshot_ownership_paths().clone(),
            projects: app
                .projects
                .iter()
                .map(|project| {
                    source_row();
                    ProjectInput {
                        id: project.id.clone(),
                        home: project.home_path.clone(),
                        repository: project.repo_path.clone(),
                        key: project.project_key.clone(),
                    }
                })
                .collect(),
            parked: app
                .projects
                .parked()
                .iter()
                .map(|entry| {
                    source_row();
                    (
                        crate::app::projects::configured_project_key(entry).map(str::to_owned),
                        entry["id"].as_str().map(str::to_owned),
                    )
                })
                .collect(),
            plans: app
                .plans
                .iter()
                .map(|(owner, plan)| Roster::capture(owner, &plan.agents))
                .collect(),
            runs: app
                .runs
                .iter()
                .map(|(owner, active)| Run::capture(app, owner, active))
                .collect(),
            workspaces: Workspaces::capture(app, &inputs.workspaces),
        })
    }

    pub(super) fn matches(&self, app: &AppState) -> bool {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.ownership_validate");
        #[cfg(test)]
        super::super::work_counts::validate();
        app.snapshot_projection_initialized()
            && self.state_root == app.state_root
            && self.paths == *app.snapshot_ownership_paths()
            && self
                .projects
                .iter()
                .map(|input| {
                    (
                        input.id.as_str(),
                        input.home.as_path(),
                        input.repository.as_path(),
                        input.key.as_str(),
                    )
                })
                .eq(app.projects.iter().map(|project| {
                    source_row();
                    (
                        project.id.as_str(),
                        project.home_path.as_path(),
                        project.repo_path.as_path(),
                        project.project_key.as_str(),
                    )
                }))
            && self
                .parked
                .iter()
                .map(|(path, id)| (path.as_deref(), id.as_deref()))
                .eq(app.projects.parked().iter().map(|entry| {
                    source_row();
                    (
                        crate::app::projects::configured_project_key(entry),
                        entry["id"].as_str(),
                    )
                }))
            && self.plans.len() == app.plans.len()
            && self
                .plans
                .iter()
                .zip(app.plans.iter())
                .all(|(before, (owner, plan))| before.matches(owner, &plan.agents))
            && self.runs.len() == app.runs.len()
            && self
                .runs
                .iter()
                .zip(app.runs.iter())
                .all(|(before, (owner, active))| before.matches(app, owner, active))
            && self.workspaces.matches(app)
    }
}

impl Roster {
    fn capture(owner: &str, agents: &AgentRoster) -> Self {
        source_row();
        Self {
            owner: owner.into(),
            agents: agents
                .iter()
                .map(|agent| {
                    source_row();
                    (agent.id.clone(), agent.conversation_id.clone())
                })
                .collect(),
        }
    }

    fn matches(&self, owner: &str, agents: &AgentRoster) -> bool {
        source_row();
        self.owner == owner
            && self
                .agents
                .iter()
                .map(|(id, conversation)| (id.as_str(), conversation.as_deref()))
                .eq(agents.iter().map(|agent| {
                    source_row();
                    (agent.id.as_str(), agent.conversation_id.as_deref())
                }))
    }
}

impl Run {
    fn capture(app: &AppState, owner: &str, active: &crate::orchestrator::ActiveRun) -> Self {
        let project = app.projects.project_id_of(owner);
        // For registered projects, native home paths and keys above already cover the
        // scratch input. Only an absent project needs retained recovery text.
        let recovery_path = project
            .and_then(|id| app.projects.get(id))
            .is_none()
            .then(|| app.projects.project_key_for(owner));
        Self {
            roster: Roster::capture(owner, &active.agents),
            root: active.worktree.path.clone(),
            project: project.map(str::to_owned),
            state: active.run.state,
            recovery_path,
        }
    }

    fn matches(
        &self,
        app: &AppState,
        owner: &str,
        active: &crate::orchestrator::ActiveRun,
    ) -> bool {
        self.roster.matches(owner, &active.agents)
            && self.root == active.worktree.path
            && self.project.as_deref() == app.projects.project_id_of(owner)
            && self.state == active.run.state
            && self
                .recovery_path
                .as_ref()
                .is_none_or(|path| *path == app.projects.project_key_for(owner))
    }
}

impl Workspaces {
    fn capture(app: &AppState, workspaces: &[&Workspace]) -> Self {
        let ordered = workspaces
            .iter()
            .map(|workspace| {
                source_row();
                WorkspaceInput {
                    id: workspace.id.clone(),
                    name: workspace.name.clone(),
                    project: workspace.project_id.clone(),
                    root: workspace.root.clone(),
                    managed: workspace.managed,
                }
            })
            .collect::<Vec<_>>();
        let positions = ordered
            .iter()
            .enumerate()
            .map(|(index, workspace)| (workspace.id.clone(), index))
            .collect();
        Self {
            rows: app.workspaces.snapshot_rows(),
            ordered,
            positions,
        }
    }

    fn matches(&self, app: &AppState) -> bool {
        if self.rows.ptr_eq(&app.workspaces.snapshot_rows()) {
            return true;
        }
        let mut current = app.workspaces.iter();
        self.ordered.len() == current.len()
            && current.all(|workspace| {
                source_row();
                self.positions.get(&workspace.id).is_some_and(|index| {
                    let before = &self.ordered[*index];
                    before.id == workspace.id
                        && before.name == workspace.name
                        && before.project == workspace.project_id
                        && before.root == workspace.root
                        && before.managed == workspace.managed
                })
            })
    }
}

fn source_row() {
    #[cfg(test)]
    super::super::work_counts::source_row();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn environments_extra_identity_ownership_witness_tracks_project_keys() {
        let dir = tempfile::tempdir().unwrap();
        let context = crate::harness::HarnessContext::resolved(
            dir.path().join("mcp.sock"),
            dir.path().to_path_buf(),
        )
        .unwrap();
        let mut app =
            AppState::new_unrooted_configured(dir.path().join("worktrees"), "main", true, context);
        app.add_project(dir.path().to_path_buf(), "main".into());
        app.initialize_snapshot_projection();
        let witness = Witness::capture(&app, &inputs::Inputs::capture(&app)).unwrap();
        assert!(witness.matches(&app));
        app.projects.at_mut(0).project_key = format!("project:{}", uuid::Uuid::new_v4());
        assert!(
            !witness.matches(&app),
            "a new identity changes scratch ownership even at the same home"
        );
    }
}
