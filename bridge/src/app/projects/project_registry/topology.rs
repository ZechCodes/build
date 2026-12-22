//! Only committed source and project-home edits retire a captured revision.
use super::super::source_holds::{assert_source_project_scope, SourceMoveClaim, SourceMoveOwner};
use super::{Project, ProjectConfiguration, ProjectRegistry, ProjectSource};
use crate::workspace::{TopologyRegistration, TopologyRevision};
use std::collections::HashMap;
use std::path::PathBuf;

#[derive(Default)]
pub(super) struct SourceTopology {
    home: HashMap<String, Registered<ProjectHome>>,
    projects: HashMap<String, SourceRevisions>,
    environments: HashMap<String, SourceRevisions>,
    staged: bool,
}

#[derive(Default)]
struct SourceRevisions {
    sources: HashMap<String, Registered<ProjectSource>>,
    moves: SourceMoveOwner,
}

struct Registered<T> {
    value: T,
    registration: TopologyRegistration,
}

impl<T> Registered<T> {
    fn new(value: T) -> Self {
        Self {
            value,
            registration: TopologyRegistration::default(),
        }
    }

    fn revision(&self) -> TopologyRevision {
        self.registration.revision()
    }
}

#[derive(PartialEq, Eq)]
struct ProjectHome {
    home: PathBuf,
    repository: PathBuf,
    base_branch: String,
    is_git: bool,
    registration: u64,
}

impl From<&Project> for ProjectHome {
    fn from(project: &Project) -> Self {
        Self {
            home: project.home_path.clone(),
            repository: project.repo_path.clone(),
            base_branch: project.base_branch.clone(),
            is_git: project.is_git,
            registration: project.registration_generation,
        }
    }
}

impl SourceTopology {
    pub(super) fn publish_project(&mut self, project: &Project) {
        let home = ProjectHome::from(project);
        if self
            .home
            .get(&project.id)
            .is_none_or(|entry| entry.value != home)
        {
            self.home.insert(project.id.clone(), Registered::new(home));
        }
        refresh_sources(&mut self.projects, &project.id, &project.sources);
    }

    pub(super) fn forget_project(&mut self, project: &str) {
        self.home.remove(project);
        self.projects.remove(project);
    }

    pub(super) fn forget_environment(&mut self, environment: &str) {
        self.environments.remove(environment);
    }
}

fn refresh_sources(
    owners: &mut HashMap<String, SourceRevisions>,
    owner: &str,
    sources: &[ProjectSource],
) {
    let revisions = &mut owners.entry(owner.to_owned()).or_default().sources;
    revisions.retain(|id, _| sources.iter().any(|source| source.id == *id));
    for source in sources {
        if revisions
            .get(&source.id)
            .is_none_or(|entry| !same_source_topology(&entry.value, source))
        {
            let mut value = source.clone();
            value.sync_status = None;
            revisions.insert(source.id.clone(), Registered::new(value));
        }
    }
}

fn same_source_topology(before: &ProjectSource, after: &ProjectSource) -> bool {
    // Runtime sync conclusions never change which checkout a job found.
    before.name == after.name
        && before.mount == after.mount
        && before.path == after.path
        && before.is_git == after.is_git
        && before.base_branch == after.base_branch
        && before.sync_base == after.sync_base
}

impl ProjectRegistry {
    pub(in crate::app) fn source_topology_revision(
        &self,
        project: &str,
        source: &str,
    ) -> Option<TopologyRevision> {
        self.source_topology
            .projects
            .get(project)?
            .sources
            .get(source)
            .map(Registered::revision)
    }

    pub(in crate::app) fn environment_source_topology_revision(
        &self,
        environment: &str,
        source: &str,
    ) -> Option<TopologyRevision> {
        self.source_topology
            .environments
            .get(environment)?
            .sources
            .get(source)
            .map(Registered::revision)
    }

    pub(in crate::app) fn project_source_move_owner(&self, id: &str) -> Option<&SourceMoveOwner> {
        self.source_topology
            .projects
            .get(id)
            .map(|owner| &owner.moves)
    }

    pub(in crate::app) fn environment_source_move_owner(
        &self,
        id: &str,
    ) -> Option<&SourceMoveOwner> {
        self.source_topology
            .environments
            .get(id)
            .map(|owner| &owner.moves)
    }

    pub(in crate::app) fn claim_project_source_move(&self, id: &str) -> SourceMoveClaim {
        assert_source_project_scope(id);
        self.project_source_move_owner(id)
            .expect("registered project")
            .claim()
    }

    pub(in crate::app) fn claim_environment_source_move(&self, id: &str) -> SourceMoveClaim {
        self.environment_source_move_owner(id)
            .expect("registered environment")
            .claim()
    }

    pub(in crate::app) fn project_source_move_revision(
        &self,
        id: &str,
    ) -> Option<TopologyRevision> {
        self.project_source_move_owner(id)?.idle_revision()
    }

    pub(in crate::app) fn environment_source_move_revision(
        &self,
        id: &str,
    ) -> Option<TopologyRevision> {
        self.environment_source_move_owner(id)?.idle_revision()
    }

    pub(in crate::app) fn project_topology_revision(
        &self,
        project: &str,
    ) -> Option<TopologyRevision> {
        self.source_topology
            .home
            .get(project)
            .map(Registered::revision)
    }

    pub(in crate::app) fn without_source_topology_publication<T>(
        &mut self,
        stage: impl FnOnce(&mut Self) -> T,
    ) -> T {
        let previous = std::mem::replace(&mut self.source_topology.staged, true);
        let result = stage(self);
        self.source_topology.staged = previous;
        result
    }

    pub(super) fn publish_environment_topology(&mut self, id: &str) {
        if self.source_topology.staged {
            return;
        }
        if let Some(environment) = self.environments.iter().find(|e| e.id == id) {
            refresh_sources(
                &mut self.source_topology.environments,
                id,
                &environment.sources,
            );
        }
        for project in self.projects.iter().filter(|p| p.environment_id == id) {
            self.source_topology.publish_project(project);
        }
    }

    pub(super) fn publish_project_source_topology(&mut self, id: &str) {
        if self.source_topology.staged {
            return;
        }
        if let Some(project) = self.projects.iter().find(|p| p.id == id) {
            self.source_topology.publish_project(project);
        }
    }
}

impl ProjectConfiguration {
    pub(in crate::app) fn publish_source_topology_changes(&self, projects: &mut ProjectRegistry) {
        if self.environments.is_empty() {
            for (project, _) in &self.records {
                projects.publish_project_source_topology(project);
            }
        }
        for environment in &self.environments {
            projects.publish_environment_topology(&environment.id);
        }
    }
}
