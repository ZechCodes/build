//! Discover and prepare only the unregistered alias named by the selector.
use super::{AppState, CapturedScope, ProbeKind, ProjectSource, ResolvedScope, ScopeUse};
use std::path::{Path, PathBuf};

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Discovery {
    requested_id: String,
    projects: Vec<DiscoveryProject>,
    held_paths: Vec<PathBuf>,
    state_root: PathBuf,
    registry_root: PathBuf,
}

#[derive(Clone, PartialEq, Eq)]
struct DiscoveryProject {
    id: String,
    repo: PathBuf,
    legacy_root: PathBuf,
    source: AdoptionSource,
}

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Adoption {
    registry_root: PathBuf,
    id: String,
    name: String,
    source: AdoptionSource,
    is_git: bool,
}

#[derive(Clone, PartialEq, Eq)]
struct AdoptionSource {
    id: String,
    path: PathBuf,
    is_git: bool,
}

impl AdoptionSource {
    fn capture(source: Option<&ProjectSource>) -> Self {
        Self {
            id: source.map_or_else(|| "root".into(), |source| source.id.clone()),
            path: source.map_or_else(PathBuf::new, |source| source.path.clone()),
            is_git: source.is_some_and(|source| source.is_git),
        }
    }
}

impl Adoption {
    pub(super) fn source_is_current(&self, app: &AppState, project: &str) -> bool {
        self.source == project_source(app, project)
    }

    pub(super) fn prepare(&self, project: &str, root: &Path) -> crate::workspace::Workspace {
        crate::workspace::WorkspaceRegistry::prepare_root_adoption(
            &self.registry_root,
            project,
            self.id.clone(),
            self.name.clone(),
            root.to_path_buf(),
            self.source.id.clone(),
            self.is_git,
        )
    }
}

fn project_source(app: &AppState, id: &str) -> AdoptionSource {
    AdoptionSource::capture(
        app.projects
            .get(id)
            .and_then(|project| project.sources.first()),
    )
}

pub(super) fn capture_external_discovery(
    app: &AppState,
    project_id: &str,
    worktree_id: &str,
) -> Result<CapturedScope, String> {
    let project = app.projects.get(project_id).ok_or("unknown project_id")?;
    let mut captured = CapturedScope::new(project_id, Path::new(""), ProbeKind::Checkout);
    captured.discovery = Some(Discovery::capture(app, worktree_id, Some(&project.id)));
    Ok(captured)
}

impl Discovery {
    fn capture(app: &AppState, id: &str, project_id: Option<&str>) -> Self {
        let projects = app
            .projects
            .iter()
            .filter(|project| {
                project_id.map_or(project.is_git && project.sources.len() == 1, |id| {
                    id == project.id
                })
            })
            .map(|project| DiscoveryProject {
                id: project.id.clone(),
                repo: project.repo_path.clone(),
                legacy_root: app.project_worktrees_root(&project.id),
                source: AdoptionSource::capture(project.sources.first()),
            })
            .collect();
        let held_paths = app
            .workspaces
            .list(None)
            .into_iter()
            .flat_map(|workspace| {
                std::iter::once(workspace.root.clone()).chain(
                    workspace
                        .directories
                        .iter()
                        .map(|directory| directory.path.clone()),
                )
            })
            .chain(app.runs.values().map(|run| run.worktree.path.clone()))
            .collect();
        Self {
            requested_id: id.into(),
            projects,
            held_paths,
            state_root: app.state_root.clone(),
            registry_root: app.workspaces.root().to_path_buf(),
        }
    }

    pub(super) fn prepare(
        &self,
        scope_use: ScopeUse,
    ) -> Result<(String, PathBuf, Adoption), String> {
        let (project, name, path) = self.resolve(scope_use)?;
        let adoption = Adoption {
            registry_root: self.registry_root.clone(),
            id: self.requested_id.clone(),
            name,
            source: project.source,
            is_git: true,
        };
        Ok((project.id, path, adoption))
    }

    pub(super) fn revalidates(
        &self,
        current: &Self,
        scope: &ResolvedScope,
        app: &AppState,
    ) -> bool {
        let project = self.project(&scope.project_id);
        project.is_some()
            && project == current.project(&scope.project_id)
            && self.state_root == current.state_root
            && self.registry_root == current.registry_root
            && !current.held_paths.iter().any(|path| {
                *path == scope.raw_root || app.cached_snapshot_root(path) == scope.terminal.root
            })
    }

    pub(super) fn source_is_current(&self, app: &AppState, project: &str) -> bool {
        self.project(project)
            .is_some_and(|input| input.source == project_source(app, project))
    }

    fn project(&self, id: &str) -> Option<&DiscoveryProject> {
        self.projects.iter().find(|project| project.id == id)
    }

    fn resolve(&self, scope_use: ScopeUse) -> Result<(DiscoveryProject, String, PathBuf), String> {
        for project in &self.projects {
            let Some(checkouts) = crate::app::workspaces::external_checkouts(
                &project.repo,
                &project.legacy_root,
                &self.state_root,
            ) else {
                continue;
            };
            for (name, path) in checkouts {
                if crate::worktree::external_worktree_id(&path) == self.requested_id
                    && self.accepts(&path)
                {
                    return Ok((project.clone(), name, path));
                }
            }
        }
        let kind = match scope_use {
            ScopeUse::Create => "workspace_id or worktree_id",
            ScopeUse::Existing => "workspace_id",
        };
        Err(format!("unknown {kind}: {}", self.requested_id))
    }

    fn accepts(&self, path: &Path) -> bool {
        path.is_dir()
            && !crate::workspace::is_managed_workspace_mount(path)
            && !self
                .held_paths
                .iter()
                .any(|held| crate::app::workspaces::same_path(held, path))
    }
}

pub(super) fn capture_legacy_workspace(app: &AppState, id: &str) -> Result<CapturedScope, String> {
    let mut captured = if let Some(project) = id
        .strip_prefix("legacy-")
        .and_then(|id| app.projects.get(id))
        .filter(|project| project.sources.len() == 1)
    {
        CapturedScope::new(&project.id, &project.repo_path, ProbeKind::Workspace)
    } else if let Some(run) = app.runs.get(id) {
        let project = app.projects.project_id_of(id).unwrap_or_default();
        let mut captured = CapturedScope::new(project, &run.worktree.path, ProbeKind::Workspace);
        if let Some(project) = app.projects.get(project) {
            captured
                .denied_roots
                .push(crate::app::projects::scratch_dir_for_project(
                    &app.state_root,
                    project,
                ));
        }
        if run.worktree.base_branch.is_empty() {
            captured.denied_roots.extend(
                app.workspaces
                    .list(None)
                    .into_iter()
                    .map(|workspace| workspace.root.clone()),
            );
        }
        captured
    } else if crate::worktree::is_checkout_id(id) {
        let mut captured = CapturedScope::new("", Path::new(""), ProbeKind::Workspace);
        captured.discovery = Some(Discovery::capture(app, id, None));
        captured
    } else {
        return Err(format!("unknown workspace_id: {id}"));
    };
    captured.workspace_id = Some(id.into());
    if captured.discovery.is_none() {
        let project = app.projects.get(&captured.project_id);
        let name = app
            .runs
            .get(id)
            .map(|run| run.worktree.name.clone())
            .or_else(|| project.map(|project| project.name.clone()))
            .unwrap_or_else(|| id.into());
        captured.adoption = Some(Adoption {
            registry_root: app.workspaces.root().to_path_buf(),
            id: id.into(),
            name,
            source: project_source(app, &captured.project_id),
            is_git: app.runs.contains_key(id) || project.is_some_and(|project| project.is_git),
        });
    }
    Ok(captured)
}
