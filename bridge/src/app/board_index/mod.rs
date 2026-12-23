mod attention;
mod cache;
mod displaced;

#[cfg(test)]
mod tests;

use std::collections::HashMap;

use crate::attention::Attention;
use crate::store::PersistedArchivedWorktree;

#[cfg(test)]
thread_local! { static ARCHIVE_VISITS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) }; }

#[cfg(test)]
pub(in crate::app) fn take_archive_visits() -> usize {
    ARCHIVE_VISITS.with(|count| count.replace(0))
}

pub(in crate::app) use attention::AttentionIndex;
pub(in crate::app) use attention::EntityClock;
pub(in crate::app) use cache::{
    CacheEffect, CachePublication, DiffCache, DiffCacheEntry, DiffCacheKey, ExternalScanCache,
    RefreshClaim, RunStatFill, ScanResult, ScanTotals,
};
#[cfg(test)]
pub(in crate::app) use displaced::observe_displaced_drops_for_test;
pub(in crate::app) use displaced::{Displaced, RefreshOutcome, StoredRefresh};

/// Board-owned indexes and caches. Callers supply already-resolved domain facts;
/// filesystem work, persistence, notifications, and ChangeBus publication stay
/// in the application/runtime adapters.
pub(in crate::app) struct BoardIndex {
    attention: AttentionIndex,
    diff: DiffCache,
    archived_worktrees: HashMap<String, PersistedArchivedWorktree>,
    observation_archives: crate::observation_changes::ChangeKeys,
}

impl BoardIndex {
    pub(in crate::app) fn archived_count(&self) -> usize {
        self.archived_worktrees.len()
    }

    pub(in crate::app) fn new(
        attention: HashMap<String, Attention>,
        archived_worktrees: HashMap<String, PersistedArchivedWorktree>,
    ) -> Self {
        Self {
            attention: AttentionIndex::new(attention),
            diff: DiffCache::default(),
            archived_worktrees,
            observation_archives: Default::default(),
        }
    }

    pub(in crate::app) fn observation_changes(&self) -> &crate::observation_changes::ChangeKeys {
        &self.observation_archives
    }

    pub(in crate::app) fn attention(&self) -> &AttentionIndex {
        &self.attention
    }

    pub(in crate::app) fn attention_mut(&mut self) -> &mut AttentionIndex {
        &mut self.attention
    }

    pub(in crate::app) fn diff(&self) -> &DiffCache {
        &self.diff
    }

    pub(in crate::app) fn diff_mut(&mut self) -> &mut DiffCache {
        &mut self.diff
    }

    #[cfg(test)]
    pub(in crate::app) fn archived(&self, worktree_id: &str) -> Option<&PersistedArchivedWorktree> {
        self.archived_worktrees.get(worktree_id)
    }

    pub(in crate::app) fn archived_values(
        &self,
    ) -> impl Iterator<Item = &PersistedArchivedWorktree> {
        #[cfg(test)]
        {
            self.archived_worktrees
                .values()
                .inspect(|_| ARCHIVE_VISITS.with(|count| count.set(count.get() + 1)))
        }
        #[cfg(not(test))]
        {
            self.archived_worktrees.values()
        }
    }

    /// Boot hydration replaces only the durable archive index, after Store has
    /// been installed. Attention clocks, caches, and refresh claims are untouched.
    pub(in crate::app) fn replace_archived(
        &mut self,
        archived: HashMap<String, PersistedArchivedWorktree>,
    ) {
        self.observation_archives.mark("retained");
        self.archived_worktrees = archived;
    }
}
