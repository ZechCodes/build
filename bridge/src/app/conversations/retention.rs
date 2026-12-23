use super::AppState;
use crate::app::scopes::ScopeKey;
use crate::store::RetentionBoundary;

impl AppState {
    /// Publish only after the off-lock pruning transaction has committed.
    pub(in crate::app) fn publish_retention_boundary(
        &mut self,
        conversation_id: &str,
        boundary: RetentionBoundary,
        deleted: usize,
    ) {
        let Some(owner) = self.entity_of_agent(conversation_id) else {
            return;
        };
        let Some((agent, _)) = self.agent_and_store_for_update(&owner, conversation_id) else {
            return;
        };
        // A reset may have committed between pruning and this publication.
        if agent.thread.id != boundary.thread_id {
            return;
        }
        agent.thread.apply_retention_boundary(
            boundary.history_start_sequence,
            boundary.high_watermark,
            deleted,
        );
        let key = if self.plans.contains_key(&owner) {
            ScopeKey::Plan(owner.clone())
        } else {
            ScopeKey::Run(owner.clone())
        };
        self.committed_entities
            .apply_retention_boundary(&key, conversation_id, &boundary, deleted);
        self.publish_owner_snapshot_projection(&owner);
        self.changes.note_entity(&owner);
    }
}
