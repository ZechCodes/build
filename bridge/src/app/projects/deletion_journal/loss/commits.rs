//! Project deletion prunes a worktree registration but retains shared
//! branches. An independent checkout loses its entire private Git directory.
use super::{KeptCommits, Loss};
use git2::{Error, Oid, Repository};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

type Tips = BTreeMap<Vec<u8>, Oid>;

pub(super) fn inspect(
    repo: &Repository,
    source_path: &Path,
    hash: &mut Sha256,
    loss: &mut Loss,
) -> Result<(), Error> {
    let head = repo.head()?;
    let tip = head.peel_to_commit()?.id();
    hash.update(head.name_bytes());
    hash.update([0]);
    hash.update(tip.as_bytes());
    let source = Repository::open(source_path)?;
    let commits = if repo.is_worktree() {
        linked(repo, &source, &head, tip, loss)?
    } else {
        independent(repo, &source, tip, hash, loss)?
    };
    hash.update((commits.len() as u64).to_be_bytes());
    for commit in commits {
        hash.update(commit.as_bytes());
    }
    Ok(())
}

/// These refs remain after project history and its temporary review pins go.
fn retained_refs(repo: &Repository) -> Result<Tips, Error> {
    let mut tips = Tips::new();
    for reference in repo.references()? {
        let reference = reference?;
        let name = reference.name_bytes();
        if [
            b"refs/build/reviews/".as_slice(),
            b"refs/worktree/",
            b"refs/bisect/",
            b"refs/rewritten/",
        ]
        .iter()
        .any(|prefix| name.starts_with(prefix))
        {
            continue;
        }
        // A default-branch rename can leave origin/HEAD pointing nowhere.
        // Only a missing ref is harmless. A missing object still fails below.
        let name = name.to_vec();
        let direct = if reference.symbolic_target_bytes().is_some() {
            match reference.resolve() {
                Ok(target) => target,
                Err(e) if e.code() == git2::ErrorCode::NotFound => continue,
                Err(e) => return Err(e),
            }
        } else {
            reference
        };
        // Tags can also point to trees and blobs.
        let object = direct.peel(git2::ObjectType::Any)?;
        if let Some(commit) = object.as_commit() {
            tips.insert(name, commit.id());
        }
    }
    Ok(tips)
}

fn stashes(repo: &Repository) -> Result<Vec<Oid>, Error> {
    if repo.reference_has_log("refs/stash")? {
        return Ok(repo
            .reflog("refs/stash")?
            .iter()
            .map(|e| e.id_new())
            .collect());
    }
    match repo.find_reference("refs/stash") {
        Ok(reference) => Ok(vec![reference.peel_to_commit()?.id()]),
        Err(e) if e.code() == git2::ErrorCode::NotFound => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

fn linked(
    repo: &Repository,
    source: &Repository,
    head: &git2::Reference<'_>,
    tip: Oid,
    loss: &mut Loss,
) -> Result<BTreeSet<Oid>, Error> {
    let mut walk = repo.revwalk()?;
    walk.push(tip)?;
    for (name, oid) in retained_refs(source)? {
        if name != head.name_bytes() {
            walk.hide(oid)?;
        }
    }
    if source.head_detached()? {
        walk.hide(source.head()?.peel_to_commit()?.id())?;
    }
    for oid in stashes(source)? {
        walk.hide(oid)?;
    }
    let commits = walk.collect::<Result<BTreeSet<_>, _>>()?;
    if head.is_branch() {
        if !commits.is_empty() {
            loss.kept_commits.push(KeptCommits {
                branch: String::from_utf8_lossy(head.shorthand_bytes()).into_owned(),
                count: commits.len(),
            });
        }
    } else {
        loss.unique_commits = commits.len();
    }
    Ok(commits)
}

fn independent(
    repo: &Repository,
    source: &Repository,
    tip: Oid,
    hash: &mut Sha256,
    loss: &mut Loss,
) -> Result<BTreeSet<Oid>, Error> {
    let mut walk = repo.revwalk()?;
    walk.push(tip)?;
    let mut remotes = BTreeSet::new();
    for (name, oid) in retained_refs(repo)? {
        hash.update(name.as_slice());
        hash.update([0]);
        hash.update(oid.as_bytes());
        if name.starts_with(b"refs/heads/") {
            walk.push(oid)?;
        } else if name.starts_with(b"refs/remotes/") {
            remotes.insert(oid);
        }
    }
    for oid in &remotes {
        walk.hide(*oid)?;
    }
    // Walk HEAD and branches only. A stash's private parents are part of
    // the stash and must never inflate the user's count of lost commits.
    let mut commits = walk.collect::<Result<BTreeSet<_>, _>>()?;
    let saved = stashes(source)?;
    let entries = stashes(repo)?;
    hash.update((entries.len() as u64).to_be_bytes());
    for entry in entries {
        hash.update(entry.as_bytes());
        if !saved.contains(&entry) {
            loss.stashes += 1;
        }
    }
    hash.update((loss.stashes as u64).to_be_bytes());
    exclude_source(source, &saved, &remotes, &mut commits)?;
    loss.unique_commits = commits.len();
    Ok(commits)
}

/// The source may have advanced past the clone's last fetch. Walk it in
/// its own object database. Neither the presence of an unreachable object
/// nor the absence of a new source tip in the clone proves reachability.
fn exclude_source(
    source: &Repository,
    saved: &[Oid],
    remotes: &BTreeSet<Oid>,
    commits: &mut BTreeSet<Oid>,
) -> Result<(), Error> {
    if commits.is_empty() {
        return Ok(());
    }
    let mut walk = source.revwalk()?;
    walk.push_head()?;
    for oid in retained_refs(source)?.values().chain(saved) {
        walk.push(*oid)?;
    }
    // All ancestors of these tips have already been excluded above.
    for oid in remotes {
        if source.odb()?.exists(*oid) {
            walk.hide(*oid)?;
        }
    }
    for oid in walk {
        if commits.remove(&oid?) && commits.is_empty() {
            break;
        }
    }
    Ok(())
}
