use crate::app::AppState;
use crate::workspace::TopologyRevision;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Default)]
pub(in crate::app) struct GitRegistrationInputs(HashMap<PathBuf, Vec<TopologyRevision>>);

struct GitRegistration {
    common_dir: PathBuf,
    revisions: Vec<TopologyRevision>,
}

pub(in crate::app) struct GitRegistrations(HashMap<PathBuf, GitRegistration>);

impl GitRegistrationInputs {
    /// A retry can use a source retained in the workspace's manifest after it
    /// leaves the project registry. Include that path in the same observation.
    pub(in crate::app) fn include_saved_source(&mut self, path: &Path) {
        self.0.entry(path.to_owned()).or_default();
    }

    pub(in crate::app) fn observe(self) -> Arc<GitRegistrations> {
        let observed = self
            .0
            .into_iter()
            .filter_map(|(path, revisions)| {
                let common_dir = crate::source_sync::observed_git_common_dir(&path)?;
                Some((
                    path,
                    GitRegistration {
                        common_dir,
                        revisions,
                    },
                ))
            })
            .collect();
        Arc::new(GitRegistrations(observed))
    }

    fn insert(&mut self, app: &AppState, path: &Path, revision: Option<TopologyRevision>) {
        for path in app.filesystem_paths([path]) {
            self.0.entry(path).or_default().extend(revision.clone());
        }
    }
}

pub(in crate::app) struct GitSourceFootprint {
    path: PathBuf,
    registrations: Arc<GitRegistrations>,
}

impl GitSourceFootprint {
    pub(in crate::app) fn new(path: PathBuf, registrations: Arc<GitRegistrations>) -> Self {
        Self {
            path,
            registrations,
        }
    }

    pub(in crate::app) fn path(&self) -> &Path {
        &self.path
    }

    pub(in crate::app) fn common_dir(&self) -> Option<&Path> {
        self.observed_common_dir(&self.path)
    }

    fn observed_common_dir(&self, path: &Path) -> Option<&Path> {
        let registration = self.registrations.0.get(path)?;
        (registration.revisions.is_empty()
            || registration
                .revisions
                .iter()
                .any(TopologyRevision::is_current))
        .then_some(registration.common_dir.as_path())
    }

    pub(in crate::app) fn overlaps_registrations<'a>(
        &self,
        paths: impl IntoIterator<Item = &'a Path>,
    ) -> bool {
        let common = self.common_dir();
        paths.into_iter().any(|path| {
            !path.as_os_str().is_empty()
                && common
                    .zip(self.observed_common_dir(path))
                    .is_none_or(|(source, other)| source == other)
        })
    }
}

impl AppState {
    /// Capture registration names and revisions only. A source-sync pass opens
    /// the repositories after releasing AppState.
    pub(in crate::app) fn capture_git_registrations(&self) -> GitRegistrationInputs {
        let mut inputs = GitRegistrationInputs::default();
        for project in self.projects.iter() {
            if project.is_git {
                inputs.insert(
                    self,
                    &project.repo_path,
                    self.projects.project_topology_revision(&project.id),
                );
            }
            for source in project.sources.iter().filter(|source| source.is_git) {
                inputs.insert(
                    self,
                    &source.path,
                    self.projects
                        .source_topology_revision(&project.id, &source.id),
                );
            }
        }
        for environment in self.projects.environments() {
            for source in environment.sources.iter().filter(|source| source.is_git) {
                inputs.insert(
                    self,
                    &source.path,
                    self.projects
                        .environment_source_topology_revision(&environment.id, &source.id),
                );
            }
        }
        for workspace in self.workspaces.iter() {
            let revision = self.workspaces.topology_revision(&workspace.id);
            for directory in workspace
                .directories
                .iter()
                .filter(|directory| directory.is_git)
            {
                inputs.insert(self, &directory.source_path, revision.clone());
            }
        }
        for source in self.project_deletion_git_sources() {
            inputs.insert(self, source, None);
        }
        inputs
    }
}
