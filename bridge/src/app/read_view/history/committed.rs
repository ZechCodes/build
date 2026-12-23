//! Separately committed historical row edits share the same immutable root as
//! their existing digest rows and bounded push tails.
use super::{insert, SharedHistory};
use crate::app::read_view::shared_json::DigestPatch;
use crate::app::read_view::SnapshotDelta;
use crate::app::scopes::ScopeKey;
use crate::app::AppState;
use crate::store::CommittedThreadItems;
use crate::thread::Thread;
use serde_json::{json, Value};
use std::sync::Arc;

#[cfg(test)]
mod tests;

impl SharedHistory {
    pub fn with_committed_items(&self, delta: &CommittedThreadItems) -> Option<Self> {
        if self.metadata["agent"]["id"].as_str() != Some(delta.conversation_id.as_str())
            || self.thread_id != delta.thread_id
            || self.generation != delta.generation_revision
        {
            return None;
        }
        let mut next = self.clone();
        for item in &delta.items {
            if item.sequence() < next.retained_from {
                continue;
            }
            if next
                .item(item.sequence())
                .is_none_or(|previous| previous.latest_sequence() < item.latest_sequence())
            {
                next.root = Some(insert(&next.root, Arc::new(item.clone())));
            }
        }
        next.last_sequence = next.last_sequence.max(delta.sequence);
        next.publication_sequence = next.publication_sequence.max(delta.sequence);
        next.metadata["thread_last_sequence"] = json!(next.last_sequence);
        Some(next)
    }

    fn matches(&self, thread: &Thread) -> bool {
        self.thread_id == thread.id && self.generation == thread.generation_revision
    }

    /// Only a message-page failure may use the already accepted resident
    /// rows. A stale projection from before reset cannot supply that fallback.
    pub(in crate::app) fn resident_fallback_items(
        &self,
        thread: &Thread,
        floor: u64,
    ) -> Option<Vec<crate::thread::ThreadItem>> {
        self.matches(thread).then(|| {
            self.items()
                .into_iter()
                .filter(|item| item.sequence() >= floor)
                .cloned()
                .collect()
        })
    }
}

impl AppState {
    /// Called synchronously under the existing app guard after the Store row
    /// transaction commits, before the ordinary roster finisher can fail.
    pub(in crate::app) fn apply_committed_thread_items(
        &mut self,
        committed: &CommittedThreadItems,
    ) {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.committed");
        self.committed_entities.apply_thread_items(committed);
        self.apply_committed_to_host(committed);
        self.read_view.publish_current(|previous, version| {
            let history = previous
                .history(&committed.conversation_id)?
                .with_committed_items(committed)?;
            let mut patch = DigestPatch::new(
                &committed.thread_id,
                committed.generation_revision,
                committed.sequence,
            );
            let mut facts = previous.facts.as_ref().clone();
            facts.apply_committed_history_delta_with_patch(committed, &mut patch);
            let mut delta = SnapshotDelta::new(version)
                .put_history(&committed.conversation_id, history)
                .set_facts(Arc::new(facts));
            #[cfg(test)]
            let _phase = crate::timing::phase_samples::phase("publication.committed.chunks");
            for key in previous.keys() {
                let row = previous.get_shared(key.method, &key.owner)?;
                if let Some(row) = patch.apply(row) {
                    #[cfg(test)]
                    tests::record_chunk_copy();
                    delta = delta.put_shared(key.method, &key.owner, row);
                }
            }
            if let Some(global) = &previous.global {
                let next = global
                    .patch_shared(&mut |value| patch.apply(value).unwrap_or_else(|| value.clone()));
                delta = delta.set_global(Arc::new(next));
            }
            Some(delta)
        });
    }

    /// Only the live record hosting the conversation changes, under its own
    /// scope. Plan and run IDs can coincide, so the kind comes from the roster.
    fn apply_committed_to_host(&mut self, committed: &CommittedThreadItems) {
        let conversation = committed.conversation_id.as_str();
        let host = self
            .plans
            .iter()
            .find(|(_, plan)| plan.agents.by_id(conversation).is_some())
            .map(|(id, _)| ScopeKey::Plan(id.clone()))
            .or_else(|| {
                self.runs
                    .iter()
                    .find(|(_, run)| run.agents.by_id(conversation).is_some())
                    .map(|(id, _)| ScopeKey::Run(id.clone()))
            });
        let Some(host) = host else {
            return;
        };
        self.assert_record_scope(|| host.clone());
        let roster = match &host {
            ScopeKey::Plan(id) => self.plans.get_mut(id).map(|plan| &mut plan.agents),
            ScopeKey::Run(id) => self.runs.get_mut(id).map(|run| &mut run.agents),
            _ => None,
        };
        if let Some(agent) = roster.and_then(|roster| roster.by_id_mut(conversation)) {
            committed.apply_to(&mut agent.thread);
        }
    }

    pub(in crate::app) fn snapshot_thread_sequence(&self, thread: &Thread) -> u64 {
        self.read_view
            .load()
            .history(&thread.agent.id)
            .filter(|history| history.matches(thread))
            .map_or(thread.last_sequence(), |history| {
                history.last_sequence.max(thread.last_sequence())
            })
    }

    pub(in crate::app) fn capture_thread_digest(
        &self,
        thread: &Thread,
    ) -> impl FnOnce() -> Value + Send + 'static {
        thread.capture_digest(self.snapshot_thread_sequence(thread))
    }

    pub(in crate::app) fn snapshot_thread_digest(&self, thread: &Thread) -> Value {
        thread.digest_value_at(self.snapshot_thread_sequence(thread))
    }
}
