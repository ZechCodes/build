//! Rebuild a private checkout's fetched-ref cache from its local source.
use super::{display, run, run_with_input, Budget, Result, LONG_GIT, SHORT_GIT};
use git2::Repository;
use std::collections::BTreeSet;
use std::ffi::OsStr;
use std::fs;
use std::io::ErrorKind;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;

pub(super) const REF_DIRECTORY: &str = "refs/remotes";
const REFS_GLOB: &str = "refs/remotes/*";

pub(super) fn is_remote_tracking(name: &[u8]) -> bool {
    name.starts_with(b"refs/remotes/")
}

/// Resume replaces cache entries with contained Git metadata.
pub(super) fn validate_layout(git_dir: &Path) -> Result<()> {
    for relative in ["refs", "logs", "logs/refs"] {
        let path = git_dir.join(relative);
        match fs::symlink_metadata(&path) {
            Ok(info) if info.is_dir() => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Ok(_) => {
                return Err(format!(
                "{} is not a local directory. Restore the Git metadata layout before suspending.",
                path.display()
            ))
            }
            Err(error) => return Err(display(error)),
        }
    }
    Ok(())
}

/// The caller has discarded the loose remote refs and their reflogs. Git
/// handles packed entries so other refs in the same file keep their values.
pub(super) fn restore(
    source: &Repository,
    checkout: &Repository,
    path: &Path,
    budget: &Budget,
) -> Result<()> {
    let mut deletes = Vec::new();
    for reference in references(checkout)? {
        budget
            .spend()
            .map_err(|_| "Tracking ref cleanup exceeded its budget.")?;
        deletes.extend_from_slice(b"delete ");
        deletes.extend_from_slice(reference.name_bytes());
        deletes.extend_from_slice(b"\0\0");
    }
    let refs = references(source)?;
    let objects = checkout.odb().map_err(display)?;
    let mut restored = BTreeSet::new();
    let mut creates = Vec::new();
    for reference in &refs {
        budget
            .spend()
            .map_err(|_| "Tracking ref restoration exceeded its budget.")?;
        // A source that fetched after the local clone was made can have a
        // newer cache tip. Leave that entry for the workspace's next fetch.
        let Some(oid) = reference.target().filter(|oid| objects.exists(*oid)) else {
            continue;
        };
        creates.extend_from_slice(b"create ");
        creates.extend_from_slice(reference.name_bytes());
        creates.push(0);
        creates.extend_from_slice(oid.to_string().as_bytes());
        creates.push(0);
        restored.insert(reference.name_bytes());
    }
    // Use one Git process and rewrite packed-refs only once. Git requires
    // separate transactions when a packed parent ref becomes a loose subref
    // or vice versa. The creation transaction only writes loose refs.
    replace_refs(path, budget, &deletes, &creates)?;
    for reference in &refs {
        let Some(target) = reference
            .symbolic_target_bytes()
            .filter(|target| restored.contains(target))
        else {
            continue;
        };
        run(
            path,
            &[
                OsStr::new("symbolic-ref"),
                OsStr::from_bytes(reference.name_bytes()),
                OsStr::from_bytes(target),
            ],
            Some(budget),
            SHORT_GIT,
        )?;
    }
    Ok(())
}

fn replace_refs(path: &Path, budget: &Budget, deletes: &[u8], creates: &[u8]) -> Result<()> {
    let mut input = Vec::new();
    for changes in [deletes, creates] {
        if !changes.is_empty() {
            input.extend_from_slice(b"start\0");
            input.extend_from_slice(changes);
            input.extend_from_slice(b"commit\0");
        }
    }
    if input.is_empty() {
        return Ok(());
    }
    run_with_input(
        path,
        &["update-ref", "--no-deref", "--stdin", "-z"].map(OsStr::new),
        budget,
        LONG_GIT,
        &input,
    )?;
    Ok(())
}

fn references(repo: &Repository) -> Result<Vec<git2::Reference<'_>>> {
    repo.references_glob(REFS_GLOB)
        .map_err(display)?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(display)
}
