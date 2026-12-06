//! Discover and prepare only the unregistered alias named by the selector.
use super::{
    AppState, CapturedScope, ProbeKind, ProjectSource, ResolvedScope, ScopeInputs, ScopeUse,
};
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
    pub(super) fn id(&self) -> &str {
        &self.id
    }

    pub(super) fn source_id(&self) -> &str {
        &self.source.id
    }

    pub(super) fn source_is_current(&self, inputs: &impl ScopeInputs, project: &str) -> bool {
        self.source == project_source(inputs, project)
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

fn project_source(inputs: &impl ScopeInputs, id: &str) -> AdoptionSource {
    AdoptionSource::capture(
        inputs
            .terminal_project(id)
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
    fn capture(inputs: &impl ScopeInputs, id: &str, project_id: Option<&str>) -> Self {
        let roots = inputs.terminal_roots();
        let projects = inputs
            .terminal_project_ids()
            .filter_map(|id| {
                let project = inputs.terminal_project(id)?;
                project_id
                    .map_or(project.is_git && project.sources.len() == 1, |wanted| {
                        wanted == id
                    })
                    .then(|| DiscoveryProject {
                        id: id.into(),
                        repo: project.root.to_owned(),
                        legacy_root: roots.worktrees.join(id),
                        source: AdoptionSource::capture(project.sources.first()),
                    })
            })
            .collect();
        let held_paths = inputs
            .terminal_workspaces()
            .flat_map(|workspace| {
                std::iter::once(workspace.root.as_path()).chain(
                    workspace
                        .directories
                        .iter()
                        .map(|directory| directory.path.as_path()),
                )
            })
            .chain(inputs.terminal_run_roots())
            .map(Path::to_owned)
            .collect();
        Self {
            requested_id: id.into(),
            projects,
            held_paths,
            state_root: roots.state.to_owned(),
            registry_root: roots.registry.to_owned(),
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
        inputs: &impl ScopeInputs,
    ) -> bool {
        let project = self.project(&scope.project_id);
        project.is_some()
            && project == current.project(&scope.project_id)
            && self.state_root == current.state_root
            && self.registry_root == current.registry_root
            && !current.held_paths.contains(&scope.raw_root)
            && !inputs.terminal_holds_root(&current.held_paths, &scope.terminal.root)
    }

    pub(super) fn source_is_current(&self, inputs: &impl ScopeInputs, project: &str) -> bool {
        self.project(project)
            .is_some_and(|input| input.source == project_source(inputs, project))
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

pub(super) fn capture_legacy_workspace(
    inputs: &impl ScopeInputs,
    id: &str,
) -> Result<CapturedScope, String> {
    let run = inputs.terminal_run(id);
    let mut captured = if let Some((project_id, project)) = id
        .strip_prefix("legacy-")
        .and_then(|id| inputs.terminal_project(id).map(|project| (id, project)))
        .filter(|(_, project)| project.sources.len() == 1)
    {
        CapturedScope::new(project_id, project.root, ProbeKind::Workspace)
    } else if let Some(run) = &run {
        capture_run_workspace(inputs, run)
    } else if crate::worktree::is_checkout_id(id) {
        let mut captured = CapturedScope::new("", Path::new(""), ProbeKind::Workspace);
        captured.discovery = Some(Discovery::capture(inputs, id, None));
        captured
    } else {
        return Err(format!("unknown workspace_id: {id}"));
    };
    captured.workspace_id = Some(id.into());
    if captured.discovery.is_none() {
        let project = inputs.terminal_project(&captured.project_id);
        let name = run
            .as_ref()
            .map(|run| run.name)
            .or_else(|| project.as_ref().map(|project| project.name))
            .unwrap_or(id);
        captured.adoption = Some(Adoption {
            registry_root: inputs.terminal_roots().registry.to_owned(),
            id: id.into(),
            name: name.into(),
            source: project_source(inputs, &captured.project_id),
            is_git: run.is_some() || project.is_some_and(|project| project.is_git),
        });
    }
    Ok(captured)
}

fn capture_run_workspace(inputs: &impl ScopeInputs, run: &super::ScopeRun<'_>) -> CapturedScope {
    let mut captured = CapturedScope::new(run.project_id, run.root, ProbeKind::Workspace);
    captured
        .denied_roots
        .extend(inputs.terminal_scratch_root(run.project_id));
    if run.base_branch.is_empty() {
        captured.denied_roots.extend(
            inputs
                .terminal_workspaces()
                .map(|workspace| workspace.root.clone()),
        );
    }
    captured
}
