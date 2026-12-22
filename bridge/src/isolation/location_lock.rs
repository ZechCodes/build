//! Git's lock on a checkout in a workspace location.
//!
//! Build locks each worktree it makes there, so no prune drops the record of
//! one on a drive that is away. A user can lock the same worktree to keep it.
//! The reason tells the two apart, and only Build's own lock may be cleared.
//!
//! Git reads the lock only when the record goes, which is after the files. So
//! every removal asks [`verify_removable`] about every checkout first.

use std::io::ErrorKind;
use std::path::Path;

use super::{checkout_name, WorktreeError};
use crate::workspace::in_workspace_location;
use crate::worktree::canonical_planned_path;

const REASON: &str = "Build: in a workspace location that may be disconnected";

/// Lock a new checkout as Build's. Called once it is complete: a creation cut
/// short leaves no lock, never one nobody can account for.
pub(super) fn lock(registered: &git2::Worktree) -> Result<(), git2::Error> {
    registered.lock(Some(REASON))
}

/// Refuse, before anything is removed, when any `(source, checkout)` in a
/// workspace location is locked by someone else or its lock cannot be read.
/// Checkouts elsewhere keep Git's own rule.
pub(crate) fn verify_all_removable<'a>(
    checkouts: impl IntoIterator<Item = (&'a Path, &'a Path)>,
) -> Result<(), WorktreeError> {
    for (source, path) in checkouts {
        let name = checkout_name(path)
            .ok_or_else(|| unverified(path, "the checkout has no registered name"))?;
        verify_removable(source, path, &name)?;
    }
    Ok(())
}

/// [`verify_all_removable`] for one checkout whose registered name is known.
pub(crate) fn verify_removable(
    source: &Path,
    path: &Path,
    name: &str,
) -> Result<(), WorktreeError> {
    if !in_workspace_location(path) {
        return Ok(());
    }
    let repository = match git2::Repository::open(source) {
        Ok(repository) => repository,
        Err(_) if holds_no_worktree(path) => return Ok(()),
        Err(error) => return Err(unverified(path, error)),
    };
    let record = repository.commondir().join("worktrees").join(name);
    match std::fs::symlink_metadata(&record) {
        Ok(_) => {}
        Err(error) if error.kind() == ErrorKind::NotFound && holds_no_worktree(path) => {
            return Ok(())
        }
        Err(error) => return Err(unverified(path, error)),
    }
    if let Ok(registered) = repository.find_worktree(name) {
        if canonical_planned_path(registered.path()) != canonical_planned_path(path) {
            return Err(unverified(path, "its Git record names another path"));
        }
    }
    match std::fs::read(record.join("locked")) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(unverified(path, error)),
        Ok(reason) if is_builds(&String::from_utf8_lossy(&reason)) => Ok(()),
        Ok(_) => Err(WorktreeError::Refused(format!(
            "{path} has a Git lock Build did not make, so nothing was removed. \
             To release it, run: git worktree unlock {path}",
            path = path.display()
        ))),
    }
}

/// Drop a registration, and with it a lock Build made. Checks again whose lock
/// it is: Git refuses anyone else's.
pub(crate) fn prune(
    registered: &git2::Worktree,
    path: &Path,
    working_tree: bool,
) -> Result<(), git2::Error> {
    let clears_lock = in_workspace_location(path)
        && matches!(
            registered.is_locked()?,
            git2::WorktreeLockStatus::Locked(Some(reason)) if is_builds(&reason)
        );
    let mut options = git2::WorktreePruneOptions::new();
    options
        .valid(true)
        .working_tree(working_tree)
        .locked(clears_lock);
    registered.prune(Some(&mut options))
}

fn is_builds(reason: &str) -> bool {
    reason.trim() == REASON
}

/// Whether nothing at `path` is a linked worktree: it is gone, has no Git
/// pointer, or is a repository of its own, as a Rift copy is.
fn holds_no_worktree(path: &Path) -> bool {
    match std::fs::symlink_metadata(path.join(".git")) {
        Ok(metadata) => metadata.is_dir(),
        Err(error) => error.kind() == ErrorKind::NotFound,
    }
}

fn unverified(path: &Path, why: impl std::fmt::Display) -> WorktreeError {
    WorktreeError::Refused(format!(
        "Build cannot tell who locked {}, so nothing was removed: {why}",
        path.display()
    ))
}
