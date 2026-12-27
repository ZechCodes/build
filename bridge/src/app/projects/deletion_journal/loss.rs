//! Fresh, read-only Git evidence for project deletion. The file inventory
//! covers working files, but a linked checkout's index and HEAD live elsewhere.
use crate::workspace::{Workspace, MANIFEST_FILE};
use git2::Repository;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

mod commits;

#[derive(serde::Serialize)]
pub(super) struct KeptCommits {
    branch: String,
    count: usize,
}

#[derive(Default)]
pub(super) struct Loss {
    pub(super) unsaved_files: usize,
    pub(super) unique_commits: usize,
    pub(super) stashes: usize,
    pub(super) kept_commits: Vec<KeptCommits>,
    pub(super) ignored_files: bool,
    pub(super) unchecked: bool,
    /// Bound to the confirmation only. A retry can legitimately see deleted
    /// files after an interrupted cleanup.
    pub(super) status_evidence: String,
}

pub(super) fn inspect(
    workspaces: &[Workspace],
) -> (BTreeMap<String, Loss>, BTreeMap<PathBuf, String>) {
    let mut losses = BTreeMap::new();
    let mut evidence = BTreeMap::new();
    for workspace in workspaces {
        let mut loss = Loss::default();
        if workspace.managed {
            let mut status = Sha256::new();
            match loose_files(workspace) {
                Ok(count) => loss.unsaved_files = count,
                Err(_) => loss.unchecked = true,
            }
            for directory in &workspace.directories {
                // A plain copy has no published baseline, just as for Done.
                let reading = directory
                    .is_git
                    .then(|| checkout(&directory.path, &directory.source_path, Some(&mut status)))
                    .flatten();
                if let Some((counts, digest)) = reading {
                    loss.unsaved_files += counts.unsaved_files;
                    loss.unique_commits += counts.unique_commits;
                    loss.stashes += counts.stashes;
                    loss.kept_commits.extend(counts.kept_commits);
                    loss.ignored_files |= counts.ignored_files;
                    loss.unchecked |= counts.unchecked;
                    evidence.insert(directory.path.clone(), digest);
                } else {
                    loss.unchecked = true;
                }
            }
            loss.status_evidence = format!("{:x}", status.finalize());
        }
        losses.insert(workspace.id.clone(), loss);
    }
    (losses, evidence)
}

/// Agents can also leave files beside the source checkouts. Skip Build's
/// generated metadata, but count user files like .build/plan.md.
fn loose_files(workspace: &Workspace) -> std::io::Result<usize> {
    let mut count = 0;
    let mut pending = vec![workspace.root.clone()];
    while let Some(parent) = pending.pop() {
        for entry in std::fs::read_dir(parent)? {
            let entry = entry?;
            let path = entry.path();
            if workspace.directories.iter().any(|d| d.path == path) {
                continue;
            }
            if entry.file_type()?.is_dir() {
                pending.push(path);
            } else if !generated(&workspace.root, &path) {
                count += 1;
            }
        }
    }
    Ok(count)
}

fn generated(root: &Path, path: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(root) else {
        return false;
    };
    matches!(relative.to_str(), Some(MANIFEST_FILE | ".build/.gitignore"))
        || relative.to_str().is_some_and(crate::diff::is_mcp_config)
}

pub(super) fn checkout_digest(path: &Path, source: &Path) -> Option<String> {
    checkout(path, source, None).map(|(_, digest)| digest)
}

pub(super) fn run_checkout(path: &Path, source: &Path) -> (Loss, Option<String>) {
    let mut status = Sha256::new();
    if let Some((mut risk, evidence)) = checkout(path, source, Some(&mut status)) {
        risk.status_evidence = format!("{:x}", status.finalize());
        return (risk, Some(evidence));
    }
    (
        Loss {
            unchecked: true,
            ..Loss::default()
        },
        None,
    )
}

fn checkout(path: &Path, source: &Path, status: Option<&mut Sha256>) -> Option<(Loss, String)> {
    let repo = Repository::open(path).ok()?;
    if repo.workdir()?.canonicalize().ok()? != path.canonicalize().ok()? {
        return None;
    }
    let mut hash = Sha256::new();
    let state = repo.state();
    hash.update(format!("{state:?}"));
    let mut loss = Loss {
        unchecked: state != git2::RepositoryState::Clean,
        ..Loss::default()
    };
    if commits::inspect(&repo, source, &mut hash, &mut loss).is_err() {
        loss.unchecked = true;
    }
    if staged(&repo, &mut hash).is_err() {
        loss.unchecked = true;
    }
    hash.update([loss.unchecked as u8]);
    if let Some(status) = status {
        status.update(path.as_os_str().as_encoded_bytes());
        status.update([0]);
        if changes(&repo, status, &mut loss).is_err() {
            loss.unchecked = true;
        }
    }
    Some((loss, format!("{:x}", hash.finalize())))
}

fn staged(repo: &Repository, hash: &mut Sha256) -> Result<(), git2::Error> {
    // The status can stay "modified" with identical files and a different
    // staged version. Hash logical entries, excluding incidental stat refreshes.
    let index = repo.index()?;
    hash.update((index.len() as u64).to_be_bytes());
    for entry in index.iter() {
        hash.update(entry.path);
        hash.update([0]);
        hash.update(entry.mode.to_be_bytes());
        hash.update(entry.flags.to_be_bytes());
        hash.update(entry.id.as_bytes());
    }
    Ok(())
}

fn changes(repo: &Repository, hash: &mut Sha256, loss: &mut Loss) -> Result<(), git2::Error> {
    let mut options = git2::StatusOptions::new();
    options
        .include_untracked(true)
        .recurse_untracked_dirs(true)
        .include_ignored(true)
        .recurse_ignored_dirs(false)
        .include_unreadable(true)
        .update_index(false);
    let statuses = repo.statuses(Some(&mut options))?;
    hash.update((statuses.len() as u64).to_be_bytes());
    for entry in statuses.iter() {
        if entry.status().contains(git2::Status::IGNORED) {
            loss.ignored_files = true;
        } else {
            loss.unsaved_files += 1;
        }
        loss.unchecked |= entry.status().contains(git2::Status::WT_UNREADABLE);
        hash.update(entry.path_bytes());
        hash.update([0]);
        hash.update(entry.status().bits().to_be_bytes());
    }
    Ok(())
}

#[cfg(test)]
mod tests;
