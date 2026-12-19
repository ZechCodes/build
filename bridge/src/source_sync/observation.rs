//! Repository inputs that can change the published Git view without a new tip.
use super::RefTip;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

type TrackingConfig = Vec<(Vec<u8>, Option<Vec<u8>>)>;

#[derive(PartialEq, Eq)]
pub(crate) struct GitSyncInputs {
    git_dir: PathBuf,
    head: RefTip,
    refs: BTreeMap<Vec<u8>, RefTip>,
    // Keep order for multi-valued refspecs. URLs belong to the separately
    // versioned repository observation and may contain credentials.
    tracking: TrackingConfig,
    remotes: Vec<Vec<u8>>,
    state: git2::RepositoryState,
    stash_count: usize,
}

pub(crate) struct GitSyncObservation {
    sampled_at: Instant,
    before: Option<Arc<GitSyncInputs>>,
    after: Option<Arc<GitSyncInputs>>,
    baseline: Option<Arc<GitSyncInputs>>,
    changed_from_baseline: bool,
    may_have_mutated: bool,
}

impl GitSyncObservation {
    pub(super) fn new(
        path: &Path,
        before: Option<GitSyncInputs>,
        baseline: Option<Arc<GitSyncInputs>>,
        checkout_attempted: bool,
    ) -> Self {
        let after = GitSyncInputs::read(path).ok();
        let sampled_at = Instant::now();
        // A failing checkout can write files or the index without moving a
        // ref. Unreadable inputs cannot establish that a fetch left it intact.
        let unchanged_during_sync = before == after;
        let may_have_mutated = checkout_attempted || before.is_none() || !unchanged_during_sync;
        let changed_from_baseline = before.as_ref() != baseline.as_deref();

        // Reuse the accepted inputs for an unchanged source. Release the
        // duplicate ref maps here, before the service takes the app mutex.
        let before = if changed_from_baseline {
            before.map(Arc::new)
        } else {
            baseline.clone()
        };
        let after = if unchanged_during_sync {
            before.clone()
        } else if after.as_ref() == baseline.as_deref() {
            baseline.clone()
        } else {
            after.map(Arc::new)
        };
        Self {
            sampled_at,
            before,
            after,
            baseline,
            changed_from_baseline,
            may_have_mutated,
        }
    }

    pub(crate) fn may_have_mutated(&self) -> bool {
        self.may_have_mutated
    }

    pub(crate) fn differs_from(&self, previous: Option<&Arc<GitSyncInputs>>) -> bool {
        // Steady-state comparisons run under the Git lock. Another source in
        // this settlement may have accepted newer inputs for the same checkout.
        let same_baseline = match (previous, &self.baseline) {
            (Some(previous), Some(baseline)) => Arc::ptr_eq(previous, baseline),
            (None, None) => true,
            _ => false,
        };
        self.may_have_mutated
            || if same_baseline {
                self.changed_from_baseline
            } else {
                self.before.as_deref() != previous.map(Arc::as_ref)
            }
    }

    pub(crate) fn sampled_at(&self) -> Instant {
        self.sampled_at
    }

    pub(crate) fn accepted_inputs(&self) -> Option<Arc<GitSyncInputs>> {
        self.after.clone()
    }
}

impl GitSyncInputs {
    pub(crate) fn matches_checkout_head(&self, branch: Option<&str>, head: Option<&str>) -> bool {
        let (Some(branch), Some(head)) =
            (branch, head.and_then(|head| git2::Oid::from_str(head).ok()))
        else {
            return false;
        };
        match &self.head {
            RefTip::Object(oid) => branch == "HEAD" && *oid == head,
            RefTip::Symbolic(name) => {
                name.strip_prefix(b"refs/heads/") == Some(branch.as_bytes())
                    && self.refs.get(name) == Some(&RefTip::Object(head))
            }
        }
    }

    pub(crate) fn read(path: &Path) -> Result<Self, git2::Error> {
        let mut repo = git2::Repository::open(path)?;
        let refs = repo
            .references()?
            .map(|reference| {
                let reference = reference?;
                Ok((reference.name_bytes().to_vec(), RefTip::of(&reference)?))
            })
            .collect::<Result<_, git2::Error>>()?;
        let head = RefTip::of(&repo.find_reference("HEAD")?)?;
        let mut stash_count = 0;
        repo.stash_foreach(|_, _, _| {
            stash_count += 1;
            true
        })?;
        Ok(Self {
            git_dir: repo.path().to_path_buf(),
            head,
            refs,
            tracking: tracking_config(&repo)?,
            remotes: repo.remotes()?.iter_bytes().map(<[u8]>::to_vec).collect(),
            state: repo.state(),
            stash_count,
        })
    }
}

fn tracking_config(repo: &git2::Repository) -> Result<TrackingConfig, git2::Error> {
    let config = repo.config()?.snapshot()?;
    let mut entries = config.entries(None)?;
    let mut tracking = Vec::new();
    while let Some(entry) = entries.next() {
        let entry = entry?;
        let name = entry.name_bytes();
        if tracks_checkout(name) {
            let value = entry.has_value().then(|| entry.value_bytes().to_vec());
            tracking.push((name.to_vec(), value));
        }
    }
    Ok(tracking)
}

fn tracks_checkout(name: &[u8]) -> bool {
    (name.starts_with(b"branch.")
        && (name.ends_with(b".remote")
            || name.ends_with(b".merge")
            || name.ends_with(b".pushremote")))
        || (name.starts_with(b"remote.") && name.ends_with(b".fetch"))
        || matches!(
            name,
            b"init.defaultbranch" | b"checkout.defaultremote" | b"remote.pushdefault"
        )
}
