//! Committed, immutable projections for intake reads and push facts.
//!
//! Projection work happens before publication. The CAS shares unchanged ordered
//! map paths, merging independent producers against the latest root.

pub(in crate::app) mod history;
pub(in crate::app) mod shared_json;

pub(in crate::app) use shared_json::SharedJson;

use arc_swap::ArcSwap;
use serde_json::Value;
use std::borrow::Cow;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(in crate::app) struct ReadKey {
    pub method: &'static str,
    pub owner: String,
}

impl ReadKey {
    fn new(method: &'static str, owner: impl Into<String>) -> Self {
        Self {
            method,
            owner: owner.into(),
        }
    }
}

#[cfg_attr(not(test), derive(Clone))]
struct VersionedChunk {
    version: u64,
    value: Option<SharedJson>,
}

#[cfg_attr(not(test), derive(Clone))]
struct VersionedHistory {
    version: u64,
    value: Option<Arc<history::SharedHistory>>,
}

#[cfg(test)]
impl Clone for VersionedChunk {
    fn clone(&self) -> Self {
        map_sharing::record_chunk_clone();
        Self {
            version: self.version,
            value: self.value.clone(),
        }
    }
}

#[cfg(test)]
impl Clone for VersionedHistory {
    fn clone(&self) -> Self {
        map_sharing::record_history_clone();
        Self {
            version: self.version,
            value: self.value.clone(),
        }
    }
}

#[derive(Clone, Default)]
pub(in crate::app) struct ReadView {
    chunks: imbl::OrdMap<ReadKey, VersionedChunk>,
    histories: imbl::OrdMap<String, VersionedHistory>,
    pub workspace_details: super::workspaces::WorkspaceDetailIndex,
    pub facts: Arc<super::facts::PushFacts>,
    pub facts_version: u64,
    pub observations: Option<Arc<super::observation_reads::ObservationContext>>,
    observations_version: u64,
    pub global: Option<Arc<super::snapshot_projection::incremental::GlobalProjection>>,
    global_version: u64,
}

impl ReadView {
    pub(in crate::app) fn memory_counts(&self) -> [(&'static str, usize); 4] {
        let items = self
            .histories
            .values()
            .filter_map(|history| history.value.as_deref())
            .map(history::SharedHistory::item_count)
            .sum::<usize>();
        [
            ("published_chunk_keys", self.chunks.len()),
            ("published_history_keys", self.histories.len()),
            ("published_history_items", items),
            (
                "published_history_inline_bytes",
                items.saturating_mul(history::HISTORY_ITEM_INLINE_BYTES),
            ),
        ]
    }

    pub fn get_shared(&self, method: &'static str, owner: &str) -> Option<&SharedJson> {
        self.chunks
            .get(&ReadKey::new(method, owner))?
            .value
            .as_ref()
    }

    /// Compatibility reader. Producers use shared chunks without assembling
    /// aggregate JSON; consumers own and drop any materialized response.
    pub fn get(&self, method: &'static str, owner: &str) -> Option<Cow<'_, Value>> {
        let value = self.get_shared(method, owner)?;
        Some(match value.leaf() {
            Some(value) => Cow::Borrowed(value),
            None => Cow::Owned(value.materialize()),
        })
    }

    pub fn get_owned(&self, method: &'static str, owner: &str) -> Option<Value> {
        self.get_shared(method, owner).map(SharedJson::materialize)
    }

    pub fn history(&self, agent_id: &str) -> Option<&history::SharedHistory> {
        self.histories.get(agent_id)?.value.as_deref()
    }

    pub fn history_keys(&self) -> impl Iterator<Item = &str> {
        self.histories
            .iter()
            .filter(|(_, value)| value.value.is_some())
            .map(|(key, _)| key.as_str())
    }

    pub fn keys(&self) -> impl Iterator<Item = &ReadKey> {
        self.chunks
            .iter()
            .filter(|(_, chunk)| chunk.value.is_some())
            .map(|(key, _)| key)
    }

    #[cfg(test)]
    pub(super) fn applied_for_test(&self, delta: &SnapshotDelta) -> Self {
        assert!(self.accepts(delta));
        let mut reference = self.clone();
        reference.apply(delta);
        reference
    }

    fn accepts(&self, delta: &SnapshotDelta) -> bool {
        if delta
            .projection_base
            .is_some_and(|base| base != self.projection_base())
        {
            return false;
        }
        self.accepts_updates(delta)
    }

    fn projection_base(&self) -> ProjectionBase {
        ProjectionBase {
            global: self.global_version,
            has_cache: self.global.is_some(),
            facts: self.facts_version,
        }
    }

    fn accepts_updates(&self, delta: &SnapshotDelta) -> bool {
        delta.updates.keys().all(|key| {
            self.chunks
                .get(key)
                .is_none_or(|chunk| chunk.version < delta.version)
        }) && delta.histories.keys().all(|key| {
            self.histories
                .get(key)
                .is_none_or(|chunk| chunk.version < delta.version)
        }) && (delta.facts.is_none() || self.facts_version < delta.version)
            && (delta.observations.is_none() || self.observations_version < delta.version)
            && delta.observation_patch.as_ref().is_none_or(|patch| {
                self.observations
                    .as_ref()
                    .is_some_and(|context| patch.accepts(context, delta.version))
            })
            && (delta.global.as_ref().is_none_or(Option::is_none)
                || self.global_version < delta.version)
    }

    fn apply(&mut self, delta: &SnapshotDelta) {
        for (key, value) in &delta.updates {
            if key.method == "workspace.get" {
                let before = self.chunks.get(key).and_then(|chunk| chunk.value.as_ref());
                self.workspace_details
                    .update(&key.owner, before, value.as_ref());
            }
            self.chunks.insert(
                key.clone(),
                VersionedChunk {
                    version: delta.version,
                    value: value.clone(),
                },
            );
        }
        for (key, value) in &delta.histories {
            self.histories.insert(
                key.clone(),
                VersionedHistory {
                    version: delta.version,
                    value: value.clone(),
                },
            );
        }
        if let Some(observations) = &delta.observations {
            self.observations = Some(Arc::new(observations.with_base_version(delta.version)));
            self.observations_version = delta.version;
        }
        if let Some(patch) = &delta.observation_patch {
            if let Some(context) = &self.observations {
                self.observations = Some(Arc::new(patch.apply(context, delta.version)));
                self.observations_version = self.observations_version.max(delta.version);
            }
        }
        if let Some(facts) = &delta.facts {
            self.facts = Arc::clone(facts);
            self.facts_version = delta.version;
        }
        if let Some(global) = &delta.global {
            self.global = global.clone();
            self.global_version = self.global_version.max(delta.version);
        }
    }
}

/// Aggregates reuse unchanged siblings. A newer sequence alone does not
/// establish that the builder saw the last installed sibling or facts patch.
/// A disjoint older list write can also invalidate a cache at the same version.
#[derive(Clone, Copy, PartialEq, Eq)]
struct ProjectionBase {
    global: u64,
    has_cache: bool,
    facts: u64,
}

pub(in crate::app) struct SnapshotDelta {
    projection_base: Option<ProjectionBase>,
    version: u64,
    updates: BTreeMap<ReadKey, Option<SharedJson>>,
    facts: Option<Arc<super::facts::PushFacts>>,
    histories: BTreeMap<String, Option<Arc<history::SharedHistory>>>,
    observations: Option<Arc<super::observation_reads::ObservationContext>>,
    observation_patch: Option<super::observation_reads::ObservationPatch>,
    pub(super) observation_receipts: Option<super::observation_reads::ObservationReceipts>,
    pub(super) owner_receipts: Vec<(String, u64)>,
    pub(super) maintenance_notice: Option<u64>,
    pub(super) attention_notice_receipts: Vec<(String, u64)>,
    global: Option<Option<Arc<super::snapshot_projection::incremental::GlobalProjection>>>,
}

impl SnapshotDelta {
    pub fn new(version: u64) -> Self {
        Self {
            version,
            projection_base: None,
            updates: BTreeMap::new(),
            facts: None,
            histories: BTreeMap::new(),
            observations: None,
            observation_patch: None,
            observation_receipts: None,
            owner_receipts: Vec::new(),
            maintenance_notice: None,
            attention_notice_receipts: Vec::new(),
            global: None,
        }
    }

    pub(super) fn based_on_projection(mut self, previous: &ReadView) -> Self {
        self.projection_base = Some(previous.projection_base());
        self
    }

    pub(super) fn with_owner_receipts(mut self, receipts: Vec<(String, u64)>) -> Self {
        self.owner_receipts = receipts;
        self
    }

    pub fn put(self, method: &'static str, owner: impl Into<String>, value: Value) -> Self {
        self.put_shared(method, owner, SharedJson::value(value))
    }

    pub fn put_shared(
        mut self,
        method: &'static str,
        owner: impl Into<String>,
        value: SharedJson,
    ) -> Self {
        self.invalidate_global(method);
        self.updates
            .insert(ReadKey::new(method, owner), Some(value));
        self
    }

    pub fn remove(mut self, method: &'static str, owner: impl Into<String>) -> Self {
        self.invalidate_global(method);
        self.updates.insert(ReadKey::new(method, owner), None);
        self
    }

    pub fn put_history(self, agent_id: impl Into<String>, value: history::SharedHistory) -> Self {
        self.put_shared_history(agent_id, Arc::new(value))
    }

    pub fn put_shared_history(
        mut self,
        agent_id: impl Into<String>,
        value: Arc<history::SharedHistory>,
    ) -> Self {
        self.histories.insert(agent_id.into(), Some(value));
        self
    }

    pub fn remove_history(mut self, agent_id: impl Into<String>) -> Self {
        self.histories.insert(agent_id.into(), None);
        self
    }

    pub fn set_observations(
        mut self,
        observations: Arc<super::observation_reads::ObservationContext>,
    ) -> Self {
        self.observations = Some(observations);
        self
    }

    pub(in crate::app) fn patch_observations(
        mut self,
        patch: super::observation_reads::ObservationPatch,
    ) -> Self {
        if !patch.is_empty() {
            self.observation_patch = Some(patch);
        }
        self
    }
    pub(in crate::app) fn set_observation_receipts(
        mut self,
        receipts: super::observation_reads::ObservationReceipts,
    ) -> Self {
        self.observation_receipts = Some(receipts);
        self
    }

    pub(in crate::app) fn set_attention_notice_receipts(
        mut self,
        receipts: Vec<(String, u64)>,
    ) -> Self {
        self.attention_notice_receipts = receipts;
        self
    }

    pub fn set_facts(mut self, facts: Arc<super::facts::PushFacts>) -> Self {
        self.facts = Some(facts);
        self
    }

    pub fn set_global(
        mut self,
        global: Arc<super::snapshot_projection::incremental::GlobalProjection>,
    ) -> Self {
        self.global = Some(Some(global));
        self
    }

    fn invalidate_global(&mut self, method: &str) {
        if matches!(method, "board.list" | "project.list" | "workspace.list") {
            self.global = Some(None);
        }
    }
}

/// Boundaries in one delta publication, including retries after a lost swap.
pub(super) enum DeltaStep {
    Checks,
    Swap,
    Retire(Arc<ReadView>),
}

#[derive(Clone, Default)]
pub(in crate::app) struct ReadViewSlot {
    root: Arc<ArcSwap<ReadView>>,
    sequence: Arc<AtomicU64>,
}

impl ReadViewSlot {
    pub fn next_version(&self) -> u64 {
        self.sequence.fetch_add(1, Ordering::Relaxed) + 1
    }

    pub fn load(&self) -> Arc<ReadView> {
        self.root.load_full()
    }

    /// Rebuild an incremental committed update if another producer publishes
    /// while the candidate is being prepared. Builders must have no effects.
    pub fn publish_current(&self, builder: impl Fn(&ReadView, u64) -> Option<SnapshotDelta>) {
        loop {
            let current = self.root.load_full();
            let Some(delta) = builder(&current, self.next_version()) else {
                return;
            };
            if !current.accepts(&delta) {
                return;
            }
            let mut next = (*current).clone();
            next.apply(&delta);
            let replaced = self.root.compare_and_swap(&current, Arc::new(next));
            if Arc::ptr_eq(&current, &replaced) {
                return;
            }
        }
    }

    /// Publish every owner together or reject the entire stale candidate.
    /// Tombstones retain their versions, so old refreshes cannot resurrect rows.
    pub fn publish_delta(&self, delta: SnapshotDelta) -> bool {
        self.publish_delta_observed(&delta, |_| {})
    }

    pub(super) fn publish_delta_observed(
        &self,
        delta: &SnapshotDelta,
        mut finished: impl FnMut(DeltaStep),
    ) -> bool {
        loop {
            let previous = self.root.load_full();
            let valid = previous.accepts(delta);
            finished(DeltaStep::Checks);
            if !valid {
                finished(DeltaStep::Retire(previous));
                return false;
            }
            let mut next = (*previous).clone();
            next.apply(delta);
            // Keep the attempted root alive even when the CAS loses. Maintenance
            // retains the roots until unlock, synchronous callers drop inline.
            let next = Arc::new(next);
            let replaced = self.root.compare_and_swap(&previous, Arc::clone(&next));
            let won = Arc::ptr_eq(&previous, &replaced);
            finished(DeltaStep::Swap);
            if won {
                // The guard refers to the same allocation as previous.
                drop(replaced);
            } else {
                finished(DeltaStep::Retire(arc_swap::Guard::into_inner(replaced)));
            }
            finished(DeltaStep::Retire(previous));
            finished(DeltaStep::Retire(next));
            if won {
                return true;
            }
        }
    }
}

mod service;
pub(in crate::app) use service::filter_project_workers;

#[cfg(test)]
mod map_sharing;
#[cfg(test)]
mod tests;
