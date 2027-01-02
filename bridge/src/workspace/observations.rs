//! Read-only local repository checks shared by direct and periodic refresh.
use super::{git_output, Workspace, WorkspaceStatus};
use std::path::Path;

impl Workspace {
    pub(crate) fn observe_capabilities(&self) -> Option<Self> {
        if self.suspension.is_some() {
            return None;
        }
        let mut observed = None;
        for (index, directory) in self.directories.iter().enumerate() {
            let Ok(repository) = git2::Repository::open_ext(
                &directory.path,
                git2::RepositoryOpenFlags::NO_SEARCH,
                std::iter::empty::<&Path>(),
            ) else {
                continue;
            };
            let branch = repository
                .head()
                .ok()
                .and_then(|head| head.shorthand().map(str::to_string));
            if !directory.is_git || directory.branch != branch {
                let row = observed.get_or_insert_with(|| self.clone());
                row.directories[index].is_git = true;
                row.directories[index].branch = branch;
            }
        }
        observed
    }

    pub(crate) fn needs_reopen(&self) -> bool {
        self.status == WorkspaceStatus::Finished
            && self.directories.iter().any(|directory| {
                if !directory.path.is_dir() {
                    return true;
                }
                if !directory.is_git {
                    return false;
                }
                let head = git_output(&directory.path, &["rev-parse", "HEAD"]);
                let dirty = git_output(&directory.path, &["status", "--porcelain"]);
                head.ok().as_ref() != directory.finished_head.as_ref()
                    || dirty.is_err()
                    || dirty.is_ok_and(|status| !status.is_empty())
            })
    }
}
