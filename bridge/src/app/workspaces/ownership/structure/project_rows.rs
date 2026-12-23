//! Workspace counts and scratch bindings for project rows.
use super::{inputs::Inputs, AppState};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Default)]
pub(super) struct ProjectRows(HashMap<String, ProjectShape>);

struct ProjectShape {
    workspaces: usize,
    conversation: Option<String>,
}

struct ProjectRoots<'a> {
    id: &'a str,
    checkout: PathBuf,
    scratch: PathBuf,
}

#[derive(Default)]
struct ScratchCandidates<'a> {
    unbound: Option<usize>,
    bound: HashMap<&'a str, usize>,
}

impl ScratchCandidates<'_> {
    fn first_for(&self, project: &str) -> Option<usize> {
        self.unbound
            .into_iter()
            .chain(self.bound.get(project).copied())
            .min()
    }
}

impl ProjectRows {
    pub(super) fn capture(app: &AppState, inputs: &Inputs<'_>) -> Self {
        if !app.snapshot_projection_initialized() {
            // Before path observations warm, filesystem path comparison has a
            // different fallback and must stay with the producer.
            return Self::default();
        }
        let projects = app
            .projects
            .iter()
            .map(|project| {
                let scratch =
                    crate::app::projects::scratch_dir_for_project(&app.state_root, project);
                ProjectRoots {
                    id: &project.id,
                    checkout: app.snapshot_root(&project.repo_path),
                    scratch: app.snapshot_root(&scratch),
                }
            })
            .collect::<Vec<_>>();
        let checkout_roots = projects
            .iter()
            .map(|project| (project.id, &project.checkout))
            .collect::<HashMap<_, _>>();
        let mut counts = HashMap::new();
        for (workspace, root) in inputs.workspaces.iter().zip(&inputs.workspace_roots) {
            let project = workspace.project_id.as_str();
            if workspace.managed || checkout_roots.get(project).copied() != Some(root) {
                *counts.entry(project).or_insert(0) += 1;
            }
        }

        // Keep each candidate's position in the native run traversal.
        // The earlier eligible run wins across bound and recovered owners.
        let mut candidates = projects
            .iter()
            .map(|project| (project.scratch.as_path(), ScratchCandidates::default()))
            .collect::<HashMap<&Path, _>>();
        for (position, run) in inputs
            .runs
            .iter()
            .enumerate()
            .filter(|(_, run)| !run.terminal)
        {
            if let Some(candidates) = candidates.get_mut(run.root.as_path()) {
                match run.project {
                    Some(project) => candidates.bound.entry(project).or_insert(position),
                    None => candidates.unbound.get_or_insert(position),
                };
            }
        }
        Self(
            projects
                .iter()
                .map(|project| {
                    let conversation = candidates[project.scratch.as_path()]
                        .first_for(project.id)
                        .map(|position| inputs.runs[position].owner.to_owned());
                    (
                        project.id.to_owned(),
                        ProjectShape {
                            workspaces: counts.get(project.id).copied().unwrap_or(0),
                            conversation,
                        },
                    )
                })
                .collect(),
        )
    }

    pub(super) fn get(&self, id: &str) -> Option<(usize, Option<&str>)> {
        self.0
            .get(id)
            .map(|row| (row.workspaces, row.conversation.as_deref()))
    }
}
