//! The registry identities that a filesystem removal validates off-lock.
use super::{Isolation, Workspace, WorkspaceDirectory, WorkspaceRows};
use arc_swap::ArcSwap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub(crate) type WorkspacePlacementRows = imbl::HashMap<String, Arc<WorkspacePlacement>>;

#[derive(Debug)]
pub(crate) struct WorkspacePlacement {
    pub(crate) root: PathBuf,
    pub(crate) locked: bool,
    directories: Vec<DirectoryPlacement>,
    project: String,
    managed: bool,
}

#[derive(Debug)]
struct DirectoryPlacement {
    path: PathBuf,
    source_path: PathBuf,
    is_git: bool,
    isolation: Option<Isolation>,
}

impl WorkspacePlacement {
    pub(crate) fn checkout_paths(&self) -> impl Iterator<Item = &Path> {
        self.directories
            .iter()
            .map(|directory| directory.path.as_path())
    }

    fn capture(workspace: &Workspace) -> Self {
        Self {
            root: workspace.root.clone(),
            locked: workspace.locked,
            project: workspace.project_id.clone(),
            managed: workspace.managed,
            directories: workspace
                .directories
                .iter()
                .map(DirectoryPlacement::capture)
                .collect(),
        }
    }

    fn matches(&self, workspace: &Workspace) -> bool {
        self.root == workspace.root
            && self.locked == workspace.locked
            && self.project == workspace.project_id
            && self.managed == workspace.managed
            && self.directories.len() == workspace.directories.len()
            && self
                .directories
                .iter()
                .zip(&workspace.directories)
                .all(|(placement, directory)| placement.matches(directory))
    }
}

impl DirectoryPlacement {
    fn capture(directory: &WorkspaceDirectory) -> Self {
        Self {
            path: directory.path.clone(),
            source_path: directory.source_path.clone(),
            is_git: directory.is_git,
            isolation: directory.effective_isolation,
        }
    }

    fn matches(&self, directory: &WorkspaceDirectory) -> bool {
        self.path == directory.path
            && self.source_path == directory.source_path
            && self.is_git == directory.is_git
            && self.isolation == directory.effective_isolation
    }
}

/// Only the live registry writes this view. Workers hold snapshots by reference.
#[derive(Clone, Debug, Default)]
pub(crate) struct WorkspacePlacements(Arc<ArcSwap<WorkspacePlacementRows>>);

impl WorkspacePlacements {
    pub(crate) fn load(&self) -> Arc<WorkspacePlacementRows> {
        self.0.load_full()
    }

    pub(super) fn upsert(&self, workspace: &Workspace) {
        let current = self.load();
        if matches_placement(&current, workspace) {
            return;
        }
        let mut next = current.as_ref().clone();
        insert_placement(&mut next, workspace);
        self.0.store(Arc::new(next));
    }

    pub(super) fn remove(&self, id: &str) {
        let mut next = self.load().as_ref().clone();
        if next.remove(id).is_some() {
            self.0.store(Arc::new(next));
        }
    }

    pub(super) fn reconcile(&self, workspaces: &WorkspaceRows) {
        let current = self.load();
        let mut next = current.as_ref().clone();
        for id in current.keys().filter(|id| !workspaces.contains_key(*id)) {
            next.remove(id);
        }
        for row in workspaces
            .values()
            .filter(|row| !matches_placement(&current, row))
        {
            insert_placement(&mut next, row);
        }
        if !next.ptr_eq(&current) {
            self.0.store(Arc::new(next));
        }
    }
}

fn matches_placement(rows: &WorkspacePlacementRows, workspace: &Workspace) -> bool {
    rows.get(&workspace.id)
        .is_some_and(|existing| existing.matches(workspace))
}

fn insert_placement(rows: &mut WorkspacePlacementRows, workspace: &Workspace) {
    rows.insert(
        workspace.id.clone(),
        Arc::new(WorkspacePlacement::capture(workspace)),
    );
}
