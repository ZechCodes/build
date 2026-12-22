//! What a diff-refresh install took out of the cache, or computed and did
//! not keep. The cache hands it back instead of freeing it in place, so the
//! adapter can free it after the app guard is released.
use std::fmt;
use std::path::PathBuf;

use serde_json::Value;

use super::cache::{CachePublication, DiffCacheEntry};
use crate::worktree::ExternalWorktree;

/// How one refresh settled, for the apply's timing line.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(in crate::app) enum RefreshOutcome {
    /// The claim was no longer in flight, so nothing was stored.
    MissingClaim,
    /// The daemon changed the tree while the refresh ran.
    Superseded,
    /// The computation produced no entry.
    NoEntry,
    /// The workspace's repositories changed while its summary was computed.
    MembershipMismatch,
    /// The cache had no previous value.
    Inserted,
    /// The new value equals the cached one.
    Unchanged,
    /// The new value replaced a different cached one.
    Replaced,
}

impl fmt::Display for RefreshOutcome {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::MissingClaim => "missing_claim",
            Self::Superseded => "superseded",
            Self::NoEntry => "no_entry",
            Self::MembershipMismatch => "membership_mismatch",
            Self::Inserted => "inserted",
            Self::Unchanged => "unchanged",
            Self::Replaced => "replaced",
        })
    }
}

/// A cache value on its way out. Freeing it can contend with the compute
/// workers' allocations, so it is returned rather than dropped under the guard.
#[must_use = "free displaced cache values after the app guard is released"]
#[derive(Default)]
pub(in crate::app) struct Displaced(Option<DisplacedValue>);

#[expect(
    dead_code,
    reason = "the values are held only to be freed after the app guard is released"
)]
enum DisplacedValue {
    Entry(DiffCacheEntry),
    Stat(Value),
    Summary(Vec<PathBuf>, Value),
    Worktrees(Vec<ExternalWorktree>),
}

impl Displaced {
    pub(super) fn entry(entry: Option<DiffCacheEntry>) -> Self {
        Self(entry.map(DisplacedValue::Entry))
    }

    pub(super) fn stat(stat: Option<Value>) -> Self {
        Self(stat.map(DisplacedValue::Stat))
    }

    pub(super) fn summary(summary: Option<(Vec<PathBuf>, Value)>) -> Self {
        Self(summary.map(|(repositories, value)| DisplacedValue::Summary(repositories, value)))
    }

    pub(super) fn worktrees(worktrees: Option<Vec<ExternalWorktree>>) -> Self {
        Self(worktrees.map(DisplacedValue::Worktrees))
    }

    /// One apply displaces at most one value: the store's, or the commit's
    /// for a changed run stat. Keep whichever is present.
    pub(in crate::app) fn or(mut self, mut other: Self) -> Self {
        Self(self.0.take().or_else(|| other.0.take()))
    }
}

/// A stored refresh: the adapter's publication, how it settled and what the
/// store displaced.
pub(in crate::app) struct StoredRefresh {
    pub publication: CachePublication,
    pub outcome: Option<RefreshOutcome>,
    pub displaced: Displaced,
}

impl StoredRefresh {
    pub(super) fn new(
        publication: CachePublication,
        outcome: Option<RefreshOutcome>,
        displaced: Displaced,
    ) -> Self {
        Self {
            publication,
            outcome,
            displaced,
        }
    }

    /// A refresh that stored nothing and displaced its own computed entry.
    pub(in crate::app) fn discarded(
        outcome: RefreshOutcome,
        entry: Option<DiffCacheEntry>,
    ) -> Self {
        Self::new(
            CachePublication::settled(Vec::new()),
            Some(outcome),
            Displaced::entry(entry),
        )
    }
}

#[cfg(test)]
pub(in crate::app) use probe::observe_displaced_drops_for_test;

#[cfg(test)]
mod probe {
    use super::{Displaced, DisplacedValue};
    use std::cell::RefCell;

    type Probe = Box<dyn FnMut(String)>;

    thread_local! {
        static PROBE: RefCell<Option<Probe>> = const { RefCell::new(None) };
    }

    /// Call `probe` with a description of each displaced value as this thread
    /// frees it, until the returned guard drops.
    pub(in crate::app) fn observe_displaced_drops_for_test(
        probe: impl FnMut(String) + 'static,
    ) -> impl Drop {
        PROBE.with(|slot| slot.replace(Some(Box::new(probe))));
        ProbeGuard
    }

    struct ProbeGuard;

    impl Drop for ProbeGuard {
        fn drop(&mut self) {
            PROBE.with(|slot| slot.replace(None));
        }
    }

    impl DisplacedValue {
        fn describe(&self) -> String {
            match self {
                Self::Entry(_) => "entry".to_string(),
                Self::Stat(stat) => format!("stat {stat}"),
                Self::Summary(_, summary) => format!("summary {summary}"),
                Self::Worktrees(worktrees) => format!("worktrees {}", worktrees.len()),
            }
        }
    }

    impl Drop for Displaced {
        fn drop(&mut self) {
            let Some(value) = &self.0 else { return };
            let description = value.describe();
            PROBE.with(|slot| {
                if let Some(probe) = slot.borrow_mut().as_mut() {
                    probe(description);
                }
            });
        }
    }
}
