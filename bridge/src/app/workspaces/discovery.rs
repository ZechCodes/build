//! Legacy alias discovery. Only immutable inputs cross the Git and path probes.
//! No alias is installed if its owner or the set of occupied roots changed.
use super::{external_checkouts, same_path, AppState, PathBuf, Workspace, WorkspaceRegistry};
use crate::workspace::WorkspaceRows;
use std::collections::HashMap;
use std::sync::Arc;

#[derive(PartialEq)]
struct Root {
    project: String,
    id: String,
    name: String,
    path: PathBuf,
    source: String,
    is_git: bool,
}

#[derive(PartialEq)]
struct Run {
    root: Root,
    scratch: Option<PathBuf>,
    has_base: bool,
}

#[derive(PartialEq)]
struct Owners {
    // Restoring a project can reuse its ID, source and path. Include all
    // registrations because runs and managed workspaces can span sources.
    registrations: HashMap<String, u64>,
    projects: Vec<Root>,
    runs: Vec<Run>,
    registry: PathBuf,
    state: PathBuf,
    worktrees: PathBuf,
}

impl Owners {
    fn capture(app: &AppState) -> Self {
        let projects = app
            .projects
            .iter()
            .filter(|project| project.sources.len() == 1)
            .map(|project| Root {
                project: project.id.clone(),
                id: format!("legacy-{}", project.id),
                name: project.name.clone(),
                path: project.repo_path.clone(),
                source: project.sources[0].id.clone(),
                is_git: project.is_git,
            })
            .collect();
        let runs = app
            .runs
            .values()
            .filter(|run| app.workspaces.get(&run.run.id.0).is_none())
            .map(|run| {
                let id = &run.run.id.0;
                let project = app.projects.project_id_of(id).unwrap_or_default();
                let source = app
                    .projects
                    .get(project)
                    .and_then(|project| project.sources.first())
                    .map_or_else(|| "root".into(), |source| source.id.clone());
                Run {
                    root: Root {
                        project: project.to_string(),
                        id: id.clone(),
                        source,
                        name: run.worktree.name.clone(),
                        path: run.worktree.path.clone(),
                        is_git: true,
                    },
                    scratch: app.project_snapshot_scratch_path(id),
                    has_base: !run.worktree.base_branch.is_empty(),
                }
            })
            .collect();
        Self {
            registrations: app
                .projects
                .iter()
                .map(|p| (p.id.clone(), p.registration_generation))
                .collect(),
            projects,
            runs,
            registry: app.workspaces.root().to_owned(),
            state: app.state_root.clone(),
            worktrees: app.worktrees_root.clone(),
        }
    }
}

pub(super) struct Discovery {
    version: u64,
    owners: Owners,
    before: WorkspaceRows,
}

pub(super) struct Aliases {
    source: Discovery,
    pub(super) rows: WorkspaceRows,
    added: Vec<Arc<Workspace>>,
    removed: Vec<String>,
}

impl Discovery {
    pub(super) fn capture(app: &AppState) -> Self {
        Self {
            version: app.read_view.next_version(),
            owners: Owners::capture(app),
            before: app.workspaces.snapshot_rows(),
        }
    }

    pub(super) fn load(self) -> Aliases {
        let mut edits = Edits {
            rows: self.before.clone(),
            ..Default::default()
        };
        for project in &self.owners.projects {
            edits.adopt(&self.owners.registry, project);
        }
        // Conversation-only runs don't own another workspace. Preserve the
        // historical comparison against roots after project adoption.
        let roots = edits.rows.clone();
        for run in &self.owners.runs {
            if !run.owns_workspace(&roots) {
                continue;
            }
            edits.adopt(&self.owners.registry, &run.root);
        }
        let held = edits.rows.clone();
        for project in self.owners.projects.iter().filter(|project| project.is_git) {
            edits.discover_checkouts(&self.owners, project, &held);
        }
        Aliases {
            source: self,
            rows: edits.rows,
            added: edits.added,
            removed: edits.removed,
        }
    }
}

impl Run {
    fn owns_workspace(&self, roots: &WorkspaceRows) -> bool {
        if self
            .scratch
            .as_ref()
            .is_some_and(|scratch| same_path(scratch, &self.root.path))
        {
            return false;
        }
        self.has_base
            || !roots
                .values()
                .any(|row| same_path(&row.root, &self.root.path))
    }
}

#[derive(Default)]
struct Edits {
    rows: WorkspaceRows,
    added: Vec<Arc<Workspace>>,
    removed: Vec<String>,
}

impl Edits {
    fn adopt(&mut self, registry: &std::path::Path, root: &Root) {
        if self.rows.contains_key(&root.id) {
            return;
        }
        let row = Arc::new(WorkspaceRegistry::prepare_root_adoption(
            registry,
            &root.project,
            root.id.clone(),
            root.name.clone(),
            root.path.clone(),
            root.source.clone(),
            root.is_git,
        ));
        self.rows.insert(root.id.clone(), row.clone());
        self.added.push(row);
    }

    fn discover_checkouts(&mut self, owners: &Owners, project: &Root, held: &WorkspaceRows) {
        let legacy_root = owners.worktrees.join(&project.project);
        let Some(checkouts) = external_checkouts(&project.path, &legacy_root, &owners.state) else {
            return;
        };
        for (name, path) in &checkouts {
            if !path.is_dir()
                || crate::workspace::is_managed_workspace_mount(path)
                || held.values().any(|row| holds(row, path))
            {
                continue;
            }
            self.adopt(
                &owners.registry,
                &Root {
                    project: project.project.clone(),
                    source: project.source.clone(),
                    is_git: true,
                    id: crate::worktree::external_worktree_id(path),
                    name: name.clone(),
                    path: path.clone(),
                },
            );
        }
        // Only external checkout aliases are disposable. A failed repository
        // probe (above) deliberately leaves its existing aliases alone.
        self.prune(&project.project, &checkouts);
    }

    fn prune(&mut self, project: &str, live: &[(String, PathBuf)]) {
        let stale = self
            .rows
            .values()
            .filter(|row| {
                !row.managed
                    && row.project_id == project
                    && crate::worktree::is_checkout_id(&row.id)
            })
            .filter(|row| {
                !row.root.is_dir() || !live.iter().any(|(_, path)| same_path(path, &row.root))
            })
            .map(|row| row.id.clone())
            .collect::<Vec<_>>();
        for id in stale {
            self.rows.remove(&id);
            self.removed.push(id);
        }
    }
}

fn holds(row: &Workspace, path: &std::path::Path) -> bool {
    same_path(&row.root, path) || row.directories.iter().any(|dir| same_path(&dir.path, path))
}

impl Aliases {
    pub(super) fn version(&self) -> u64 {
        self.source.version
    }

    fn git_inputs_are_current(&self, registry: &WorkspaceRegistry) -> bool {
        let removed = self
            .removed
            .iter()
            .filter_map(|id| self.source.before.get(id));
        self.added
            .iter()
            .chain(removed)
            .all(|row| registry.git_probe_is_current(row, self.version()))
    }

    pub(super) fn registration(&self, project: &str) -> Option<u64> {
        self.source.owners.registrations.get(project).copied()
    }

    pub(super) fn install(self, app: &mut AppState) -> Result<(), String> {
        if self.added.is_empty() && self.removed.is_empty() {
            return Ok(());
        }
        if !self.source.before.ptr_eq(&app.workspaces.snapshot_rows())
            || self.source.owners != Owners::capture(app)
            || !self.git_inputs_are_current(&app.workspaces)
            || self
                .removed
                .iter()
                .chain(self.added.iter().map(|row| &row.id))
                .any(|id| {
                    app.workspace_reserved(id) || app.workspaces.manifest_publication_held(id)
                })
        {
            return Ok(());
        }
        app.mark_device_lifecycle_dirty()?;
        for row in self.added {
            app.workspaces.install_shared_workspace(row);
        }
        for id in self.removed {
            app.workspaces.forget(&id);
        }
        Ok(())
    }
}
