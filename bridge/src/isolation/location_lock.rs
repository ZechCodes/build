//! Git's lock on a checkout in a workspace location.
//!
//! Build locks each worktree it makes there, so no prune drops the record of
//! one on a drive that is away. A user can lock the same worktree to keep it.
//! The reason tells the two apart, and only Build's own lock may be cleared.
//!
//! Git reads the lock only when the record goes, which is after the files. So
//! every removal asks [`verify_all_removable`] about every checkout first.

use std::io::ErrorKind;
use std::path::Path;

use super::{checkout_name, WorktreeError};
use crate::workspace::{in_workspace_location, Placement, StorageRoots};
use crate::worktree::canonical_planned_path;

const REASON: &str = "Build: in a workspace location that may be disconnected";

/// Lock a new checkout as Build's. Called once it is complete: a creation cut
/// short leaves no lock, never one nobody can account for.
pub(super) fn lock(registered: &git2::Worktree) -> Result<(), git2::Error> {
    registered.lock(Some(REASON))
}

/// Refuse, before anything is removed, when any `(source, checkout)` in a
/// workspace location is locked by someone else, its lock cannot be read, or
/// the location cannot prove its drive. `roots` are the ones the bridge loaded:
/// a marker lost since then does not make a location an ordinary directory.
/// Checkouts elsewhere keep Git's own rule.
pub(crate) fn verify_all_removable<'a>(
    roots: &StorageRoots,
    checkouts: impl IntoIterator<Item = (&'a Path, &'a Path)>,
) -> Result<(), WorktreeError> {
    for (source, path) in checkouts {
        let name = checkout_name(path)
            .ok_or_else(|| unverified(path, "the checkout has no registered name"))?;
        verify_removable(roots, source, path, &name)?;
    }
    Ok(())
}

/// [`verify_all_removable`] for one checkout whose registered name is known.
pub(crate) fn verify_removable(
    roots: &StorageRoots,
    source: &Path,
    path: &Path,
    name: &str,
) -> Result<(), WorktreeError> {
    let placement = roots
        .placement(path)
        .map_err(|error| unverified(path, error))?;
    verify_lock(placement, source, path, name)
}

#[cfg(test)]
type FinalCheckHook = (std::path::PathBuf, Box<dyn FnOnce()>);
#[cfg(test)]
thread_local! {
    static BEFORE_FINAL_CHECK: std::cell::RefCell<Option<FinalCheckHook>> =
        const { std::cell::RefCell::new(None) };
}

/// Run `hook` once every check but the last has passed for the checkout at `path`.
#[cfg(test)]
pub(crate) fn before_final_check_for_test(path: &Path, hook: impl FnOnce() + 'static) {
    BEFORE_FINAL_CHECK.set(Some((path.to_path_buf(), Box::new(hook))));
}

#[cfg(test)]
fn reach_final_check(path: &Path) {
    let due = |hook: &mut FinalCheckHook| hook.0 == path;
    if let Some((_, hook)) = BEFORE_FINAL_CHECK.with_borrow_mut(|hook| hook.take_if(due)) {
        hook();
    }
}

/// A second look at one checkout, just before its files go. With the bridge's
/// `roots` it is [`verify_removable`] again, so a marker lost since the first
/// look refuses. Without them the caller is taking back a checkout it has just
/// made, or one kept outside every location, and the marker alone decides.
pub(super) fn verify_still_removable(
    roots: Option<&StorageRoots>,
    source: &Path,
    path: &Path,
    name: &str,
) -> Result<(), WorktreeError> {
    #[cfg(test)]
    reach_final_check(path);
    if let Some(roots) = roots {
        return verify_removable(roots, source, path, name);
    }
    let placement = if in_workspace_location(path) {
        Placement::Location
    } else {
        Placement::Elsewhere
    };
    verify_lock(placement, source, path, name)
}

/// A project confirmation overrides the Build workspace setting only.
/// Check independent Git locks even on the primary drive, before the
/// journal removes the registration or any of the checkout's files.
pub(crate) fn verify_project_checkout(
    roots: &StorageRoots,
    source: &Path,
    path: &Path,
    name: &str,
) -> Result<(), WorktreeError> {
    let placement = roots
        .placement(path)
        .map_err(|error| unverified(path, error))?;
    match lock_owner(source, path, name)? {
        LockOwner::Other => Err(external_lock(path)),
        LockOwner::Build if !matches!(placement, Placement::Location) => Err(unverified(
            path,
            "its workspace location is unavailable. Reconnect its drive",
        )),
        _ => Ok(()),
    }
}

fn external_lock(path: &Path) -> WorktreeError {
    WorktreeError::Refused(format!(
        "{path} has a Git lock Build did not make, so nothing was removed. \
         To release it, run: git worktree unlock {path}",
        path = path.display()
    ))
}

fn verify_lock(
    placement: Placement,
    source: &Path,
    path: &Path,
    name: &str,
) -> Result<(), WorktreeError> {
    match (placement, lock_owner(source, path, name)) {
        (Placement::Location, Ok(LockOwner::Build)) => Ok(()),
        // Build locks only what it places, whatever can be seen there now.
        (_, Ok(LockOwner::Build)) => Err(unverified(
            path,
            "its workspace location is unavailable. Reconnect its drive",
        )),
        (Placement::Elsewhere, _) | (_, Ok(LockOwner::Nobody)) => Ok(()),
        (_, Ok(LockOwner::Other)) => Err(external_lock(path)),
        (_, Err(error)) => Err(error),
    }
}

enum LockOwner {
    Nobody,
    Build,
    Other,
}

fn lock_owner(source: &Path, path: &Path, name: &str) -> Result<LockOwner, WorktreeError> {
    let repository = match git2::Repository::open(source) {
        Ok(repository) => repository,
        Err(_) if holds_no_worktree(path) => return Ok(LockOwner::Nobody),
        Err(error) => return Err(unverified(path, error)),
    };
    let record = repository.commondir().join("worktrees").join(name);
    match std::fs::symlink_metadata(&record) {
        Ok(_) => {}
        Err(error) if error.kind() == ErrorKind::NotFound && holds_no_worktree(path) => {
            return Ok(LockOwner::Nobody)
        }
        Err(error) => return Err(unverified(path, error)),
    }
    if let Ok(registered) = repository.find_worktree(name) {
        if canonical_planned_path(registered.path()) != canonical_planned_path(path) {
            return Err(unverified(path, "its Git record names another path"));
        }
    }
    match std::fs::read(record.join("locked")) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(LockOwner::Nobody),
        Err(error) => Err(unverified(path, error)),
        Ok(reason) if is_builds(&String::from_utf8_lossy(&reason)) => Ok(LockOwner::Build),
        Ok(_) => Ok(LockOwner::Other),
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

pub(crate) fn is_builds(reason: &str) -> bool {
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
