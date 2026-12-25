//! The directories whose drives `device.metrics` reports: committed paths only,
//! never looked at here.

use super::ScopeReadContext;
use crate::device_metrics::{Holds, StorageRoot};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

impl ScopeReadContext {
    pub(in crate::app) fn storage_roots(&self) -> Vec<StorageRoot> {
        let mut roots = vec![
            build_data(&self.state_root, false),
            build_data(&self.registry_root, true),
            build_data(&self.worktrees_root, true),
        ];
        // Checkouts sit side by side, so their parents name every drive.
        let checkouts: BTreeSet<&Path> = self
            .workspace_roots
            .keys()
            .filter_map(|root| root.parent())
            .collect();
        roots.extend(checkouts.into_iter().map(|path| build_data(path, true)));
        let projects: BTreeSet<&Path> = self
            .projects
            .values()
            .flat_map(|project| {
                let sources = project.sources.iter().map(|source| source.path.as_path());
                std::iter::once(project.path.as_path()).chain(sources)
            })
            .collect();
        roots.extend(projects.into_iter().map(|path| StorageRoot {
            path: path.to_owned(),
            holds: Holds::Projects,
            may_be_absent: false,
        }));
        roots
    }

    /// Where the project that answers for the device's Rift is, and where its
    /// checkouts go: the paths behind `AppState::rift_project_reason`.
    pub(in crate::app) fn rift_layout(&self) -> Option<(PathBuf, PathBuf)> {
        let id = self.project_order.first()?;
        let project = self.projects.get(id)?;
        Some((project.path.clone(), self.worktrees_root.join(id)))
    }
}

fn build_data(path: &Path, may_be_absent: bool) -> StorageRoot {
    StorageRoot {
        path: path.to_owned(),
        holds: Holds::BuildData,
        may_be_absent,
    }
}
