//! Rebuild a private checkout's fetched-ref cache from its local source.
use super::{display, run, Budget, Result, SHORT_GIT};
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
    for reference in references(checkout)? {
        run(
            path,
            &[
                OsStr::new("update-ref"),
                OsStr::new("--no-deref"),
                OsStr::new("-d"),
                OsStr::from_bytes(reference.name_bytes()),
            ],
            Some(budget),
            SHORT_GIT,
        )?;
    }

    let refs = references(source)?;
    let objects = checkout.odb().map_err(display)?;
    let mut restored = BTreeSet::new();
    for reference in &refs {
        // A source that fetched after the local clone was made can have a
        // newer cache tip. Leave that entry for the workspace's next fetch.
        let Some(oid) = reference.target().filter(|oid| objects.exists(*oid)) else {
            continue;
        };
        run(
            path,
            &[
                OsStr::new("update-ref"),
                OsStr::new("--no-deref"),
                OsStr::from_bytes(reference.name_bytes()),
                OsStr::new(&oid.to_string()),
            ],
            Some(budget),
            SHORT_GIT,
        )?;
        restored.insert(reference.name_bytes());
    }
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

fn references(repo: &Repository) -> Result<Vec<git2::Reference<'_>>> {
    repo.references_glob(REFS_GLOB)
        .map_err(display)?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(display)
}
