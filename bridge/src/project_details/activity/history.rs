//! The non-merge commits one repository's local branches reach, remembered
//! until a branch tip moves.

use git2::{BranchType, Oid, Repository};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;

/// Repositories remembered at once. Past it, all are forgotten and read again.
const REMEMBERED: usize = 64;
/// How often a walk looks at the clock, in commits.
const CLOCK_EVERY: usize = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Commit {
    /// Author time, in Unix seconds.
    pub authored: i64,
    pub id: Oid,
}

#[derive(Debug)]
pub(super) struct History {
    /// Names the branches and their tips.
    pub tips: String,
    pub branches: u64,
    pub commits: Vec<Commit>,
    /// False when a ref or commit could not be read, or time ran out.
    pub complete: bool,
}

type Slot = Arc<Mutex<Option<Arc<History>>>>;

#[derive(Default)]
pub(super) struct Histories {
    slots: Mutex<HashMap<PathBuf, Slot>>,
}

impl Histories {
    /// Two reads of one repository take turns, so the second finds the first's
    /// answer. Only a complete history is remembered.
    pub fn read(&self, repository: &Path, deadline: Instant) -> Result<Arc<History>, git2::Error> {
        let slot = self.slot(repository);
        let mut remembered = slot.lock().unwrap_or_else(|held| held.into_inner());
        let repo = Repository::open(repository)?;
        let tips = Tips::read(&repo)?;
        if let Some(history) = remembered.as_ref().filter(|kept| kept.tips == tips.key) {
            return Ok(Arc::clone(history));
        }
        let history = Arc::new(tips.walk(&repo, deadline)?);
        *remembered = history.complete.then(|| Arc::clone(&history));
        Ok(history)
    }

    fn slot(&self, repository: &Path) -> Slot {
        let mut slots = self.slots.lock().unwrap_or_else(|held| held.into_inner());
        if slots.len() >= REMEMBERED && !slots.contains_key(repository) {
            slots.clear();
        }
        Arc::clone(slots.entry(repository.to_owned()).or_default())
    }
}

struct Tips {
    key: String,
    commits: Vec<Oid>,
    all_read: bool,
}

impl Tips {
    fn read(repo: &Repository) -> Result<Self, git2::Error> {
        let mut named = Vec::new();
        let mut all_read = true;
        for branch in repo.branches(Some(BranchType::Local))? {
            let tip = branch.and_then(|(branch, _)| {
                let reference = branch.into_reference();
                let commit = reference.peel_to_commit()?;
                Ok((reference.name_bytes().to_vec(), commit.id()))
            });
            match tip {
                Ok(tip) => named.push(tip),
                Err(_) => all_read = false,
            }
        }
        named.sort();
        let mut key = Sha256::new();
        for (name, tip) in &named {
            key.update(name);
            key.update([0]);
            key.update(tip.as_bytes());
        }
        key.update([u8::from(all_read)]);
        Ok(Self {
            key: format!("{:x}", key.finalize()),
            commits: named.into_iter().map(|(_, tip)| tip).collect(),
            all_read,
        })
    }

    fn walk(self, repo: &Repository, deadline: Instant) -> Result<History, git2::Error> {
        let mut history = History {
            tips: self.key,
            branches: self.commits.len() as u64,
            commits: Vec::new(),
            complete: self.all_read,
        };
        let mut walk = repo.revwalk()?;
        for tip in self.commits {
            walk.push(tip)?;
        }
        for (visited, id) in walk.enumerate() {
            if visited % CLOCK_EVERY == 0 && Instant::now() >= deadline {
                history.complete = false;
                break;
            }
            let Ok(commit) = id.and_then(|id| repo.find_commit(id)) else {
                history.complete = false;
                break;
            };
            if commit.parent_count() < 2 {
                history.commits.push(Commit {
                    authored: commit.author().when().seconds(),
                    id: commit.id(),
                });
            }
        }
        Ok(history)
    }
}
