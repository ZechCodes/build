//! Filesystem jobs retain a footprint through work and settlement.
use crate::app::{AppState, DeferredGit};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};

enum Footprint {
    Device,
    Project { id: String, paths: Vec<PathBuf> },
    Paths(Vec<PathBuf>),
}

impl Footprint {
    fn conflicts(&self, project: Option<&str>, paths: &[PathBuf]) -> bool {
        let roots = match self {
            Self::Device => return true,
            Self::Project { id, .. } if project == Some(id) => return true,
            Self::Project { paths, .. } | Self::Paths(paths) => paths,
        };
        paths.iter().any(|path| {
            roots
                .iter()
                .any(|root| path.starts_with(root) || root.starts_with(path))
        })
    }
}

// Keeping the token in the work item also releases the claim on unwind and
// when a queued job is discarded. No lock is needed to drop it.
pub(in crate::app) struct FilesystemLease {
    _footprint: Arc<Footprint>,
}

#[derive(Default)]
pub(in crate::app) struct FilesystemClaims {
    active: Vec<Weak<Footprint>>,
    delivery: HashMap<String, FilesystemLease>,
}

impl FilesystemClaims {
    fn claim(&mut self, footprint: Footprint) -> FilesystemLease {
        self.active.retain(|entry| entry.strong_count() != 0);
        let footprint = Arc::new(footprint);
        self.active.push(Arc::downgrade(&footprint));
        FilesystemLease {
            _footprint: footprint,
        }
    }

    fn conflicts(&self, project: Option<&str>, paths: &[PathBuf]) -> bool {
        self.active
            .iter()
            .filter_map(Weak::upgrade)
            .any(|entry| entry.conflicts(project, paths))
    }
}

impl AppState {
    pub(in crate::app) fn claim_device_filesystem(&mut self) -> FilesystemLease {
        self.active_deferred_filesystem_jobs
            .claim(Footprint::Device)
    }

    pub(in crate::app) fn claim_project_filesystem(&mut self, project: &str) -> FilesystemLease {
        let paths = self.project_filesystem_paths(project);
        self.active_deferred_filesystem_jobs
            .claim(Footprint::Project {
                id: project.to_owned(),
                paths,
            })
    }

    pub(in crate::app) fn claim_filesystem_paths<'a>(
        &mut self,
        paths: impl IntoIterator<Item = &'a Path>,
    ) -> FilesystemLease {
        let paths = self.filesystem_paths(paths);
        self.active_deferred_filesystem_jobs
            .claim(Footprint::Paths(paths))
    }

    pub(in crate::app) fn claim_git_filesystem(
        &mut self,
        git: &DeferredGit,
    ) -> Option<FilesystemLease> {
        git.call
            .blocks_unrelated_filesystem()
            .then(|| match git.call.filesystem_paths() {
                Some(paths) => self.claim_filesystem_paths(paths),
                None => self.claim_device_filesystem(),
            })
    }

    pub(in crate::app) fn claim_delivery_filesystem(
        &mut self,
        id: &str,
        git: Option<&DeferredGit>,
    ) {
        if let Some(lease) = git.and_then(|git| self.claim_git_filesystem(git)) {
            self.active_deferred_filesystem_jobs
                .delivery
                .insert(id.to_owned(), lease);
        }
    }

    pub(in crate::app) fn release_delivery_filesystem(&mut self, id: &str) {
        self.active_deferred_filesystem_jobs.delivery.remove(id);
    }

    pub(in crate::app) fn workspace_filesystem_busy(&self, id: &str) -> bool {
        let Some(workspace) = self.workspaces.get(id) else {
            return self.active_deferred_filesystem_jobs.conflicts(None, &[]);
        };
        let paths = self.filesystem_paths(
            std::iter::once(workspace.root.as_path()).chain(
                workspace
                    .directories
                    .iter()
                    .map(|directory| directory.path.as_path()),
            ),
        );
        self.active_deferred_filesystem_jobs
            .conflicts(Some(&workspace.project_id), &paths)
    }

    pub(in crate::app) fn path_filesystem_busy(&self, path: &Path) -> bool {
        let paths = self.filesystem_paths(std::iter::once(path));
        self.active_deferred_filesystem_jobs.conflicts(None, &paths)
    }

    pub(in crate::app) fn project_filesystem_busy(&self, id: &str) -> bool {
        self.active_deferred_filesystem_jobs
            .conflicts(Some(id), &self.project_filesystem_paths(id))
    }

    fn project_filesystem_paths(&self, id: &str) -> Vec<PathBuf> {
        let Some(project) = self.projects.get(id) else {
            return Vec::new();
        };
        let workspaces = self.workspaces.list(Some(id));
        self.filesystem_paths(
            std::iter::once(project.repo_path.as_path())
                .chain(project.sources.iter().map(|source| source.path.as_path()))
                .chain(workspaces.into_iter().flat_map(|workspace| {
                    std::iter::once(workspace.root.as_path()).chain(
                        workspace
                            .directories
                            .iter()
                            .map(|directory| directory.path.as_path()),
                    )
                })),
        )
    }

    pub(super) fn filesystem_paths<'a>(
        &self,
        paths: impl IntoIterator<Item = &'a Path>,
    ) -> Vec<PathBuf> {
        paths
            .into_iter()
            .filter(|path| !path.as_os_str().is_empty())
            .flat_map(|path| {
                let observed = self.cached_snapshot_root(path);
                let alias = (observed != path).then(|| path.to_owned());
                std::iter::once(observed).chain(alias)
            })
            .collect()
    }

    #[cfg(test)]
    pub(in crate::app) fn filesystem_job_count(&self) -> usize {
        self.active_deferred_filesystem_jobs
            .active
            .iter()
            .filter(|entry| entry.strong_count() != 0)
            .count()
    }
}
