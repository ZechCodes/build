//! Filesystem jobs retain a footprint through work and settlement.
use crate::app::{AppState, DeferredGit};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};

mod git_registrations;
pub(in crate::app) use git_registrations::{GitRegistrations, GitSourceFootprint};

enum Footprint {
    Device,
    Project {
        id: String,
        paths: Vec<PathBuf>,
    },
    Paths(Vec<PathBuf>),
    Removal {
        project: Option<String>,
        paths: Vec<PathBuf>,
        git_sources: Vec<PathBuf>,
        writer_root: Option<PathBuf>,
    },
    SourceSync {
        paths: Vec<PathBuf>,
        git: GitSourceFootprint,
    },
}

impl Footprint {
    fn conflicts(&self, project: Option<&str>, paths: &[PathBuf]) -> bool {
        let roots = match self {
            Self::Device => return true,
            Self::Project { id, .. } if project == Some(id) => return true,
            Self::Removal { project: owner, .. }
                if project.is_some() && project == owner.as_deref() =>
            {
                return true
            }
            Self::Project { paths, .. }
            | Self::Removal { paths, .. }
            | Self::SourceSync { paths, .. }
            | Self::Paths(paths) => paths,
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
#[derive(Clone)]
pub(in crate::app) struct FilesystemLease {
    _footprint: Arc<Footprint>,
}

pub(super) struct RemovalFilesystemClaims(Vec<Weak<Footprint>>);

impl RemovalFilesystemClaims {
    pub(super) fn overlaps(&self, root: &Path, resolve: impl Fn(&Path) -> Option<PathBuf>) -> bool {
        self.0.iter().filter_map(Weak::upgrade).any(|claim| {
            let paths = match claim.as_ref() {
                Footprint::Device => return true,
                Footprint::Project { paths, .. }
                | Footprint::Paths(paths)
                | Footprint::SourceSync { paths, .. }
                | Footprint::Removal { paths, .. } => paths,
            };
            paths.iter().any(|path| {
                resolve(path).is_none_or(|physical| {
                    physical.starts_with(root) || root.starts_with(&physical)
                })
            })
        })
    }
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
        self.active().any(|entry| entry.conflicts(project, paths))
    }

    fn active(&self) -> impl Iterator<Item = Arc<Footprint>> + '_ {
        self.active.iter().filter_map(Weak::upgrade)
    }
}

impl AppState {
    pub(super) fn capture_removal_filesystem_claims(&self) -> RemovalFilesystemClaims {
        RemovalFilesystemClaims(self.active_deferred_filesystem_jobs.active.clone())
    }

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
                Some(paths) => {
                    let git_sources = git.call.git_removal_sources();
                    let writer_root = git.call.checkout_removal_root();
                    if git_sources.is_empty() && writer_root.is_none() {
                        self.claim_filesystem_paths(paths)
                    } else {
                        self.claim_removal_filesystem(None, paths, git_sources, writer_root)
                    }
                }
                None => self.claim_device_filesystem(),
            })
    }

    fn claim_removal_filesystem<'a>(
        &mut self,
        project: Option<String>,
        paths: impl IntoIterator<Item = &'a Path>,
        git_sources: impl IntoIterator<Item = &'a Path>,
        writer_root: Option<&Path>,
    ) -> FilesystemLease {
        let paths = self.filesystem_paths(paths);
        let git_sources = self.filesystem_paths(git_sources);
        self.active_deferred_filesystem_jobs
            .claim(Footprint::Removal {
                project,
                paths,
                git_sources,
                writer_root: writer_root.map(Path::to_owned),
            })
    }

    pub(in crate::app) fn claim_project_removal_filesystem(
        &mut self,
        project: &str,
        paths: &[PathBuf],
        git_sources: &[PathBuf],
    ) -> Option<FilesystemLease> {
        let roots = self.filesystem_paths(paths.iter().map(PathBuf::as_path));
        if self
            .active_deferred_filesystem_jobs
            .conflicts(Some(project), &roots)
            || git_sources
                .iter()
                .any(|path| self.git_registration_filesystem_busy(path))
        {
            return None;
        }
        Some(self.claim_removal_filesystem(
            Some(project.to_owned()),
            paths.iter().map(PathBuf::as_path),
            git_sources.iter().map(PathBuf::as_path),
            None,
        ))
    }

    pub(in crate::app) fn checkout_removal_blocks_writers(&self, path: &Path) -> bool {
        self.active_deferred_filesystem_jobs.active().any(|lease| {
            matches!(lease.as_ref(), Footprint::Removal { writer_root: Some(root), .. }
                if path.starts_with(root))
        })
    }

    pub(in crate::app) fn project_removal_blocks_paths<'a>(
        &self,
        paths: impl IntoIterator<Item = &'a Path>,
    ) -> bool {
        let paths = self.filesystem_paths(paths);
        self.active_deferred_filesystem_jobs.active().any(|lease| {
            matches!(&*lease, Footprint::Removal { project: Some(_), paths: roots, .. }
                if paths.iter().any(|path| roots.iter().any(|root| path.starts_with(root) || root.starts_with(path))))
        })
    }

    pub(in crate::app) fn claim_source_sync_filesystem(
        &mut self,
        git: GitSourceFootprint,
    ) -> FilesystemLease {
        let paths = self.filesystem_paths([git.path()]);
        self.active_deferred_filesystem_jobs
            .claim(Footprint::SourceSync { paths, git })
    }

    pub(in crate::app) fn source_sync_blocked_by_git_removal(
        &self,
        git: &GitSourceFootprint,
    ) -> bool {
        git.overlaps_registrations(self.project_deletion_git_sources())
            || self.active_deferred_filesystem_jobs.active().any(|lease| {
                matches!(&*lease, Footprint::Removal { git_sources, .. }
                    if git.overlaps_registrations(git_sources.iter().map(PathBuf::as_path)))
            })
    }

    pub(in crate::app) fn git_registration_filesystem_busy(&self, path: &Path) -> bool {
        self.path_filesystem_busy(path)
            || self.active_deferred_filesystem_jobs.active().any(|lease| {
                matches!(&*lease, Footprint::SourceSync { git, .. } if git.overlaps_registrations([path]))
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

    pub(in crate::app) fn filesystem_paths<'a>(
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
