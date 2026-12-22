use super::AppState;
use crate::app::scopes::{entered_set, ScopeSet};

pub(super) fn holds_scoped_grant() -> bool {
    entered_set().is_some_and(|scope| !scope.includes(&ScopeSet::legacy_exclusive()))
}

impl AppState {
    /// Keep the mutex through commit and install. A full-map save takes its
    /// inputs from live attention under the same mutex.
    pub(super) fn persist_scoped_seen(
        &mut self,
        owner: &str,
        state_changed_at: &str,
        read_through: &[(String, u64)],
    ) {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("finisher.attention");
        let mut next = self
            .board
            .attention()
            .attention(owner)
            .cloned()
            .unwrap_or_default();
        next.mark_seen(Some(state_changed_at), read_through);
        if let Some(store) = &self.store {
            // The window guard can omit even the named agent's cursor.
            let reader = read_through.first().map(|(agent, _)| agent.as_str());
            let saved = match store.save_seen_attention(owner, &next, reader) {
                Ok(saved) => saved,
                Err(error) => {
                    eprintln!("attention: {error}");
                    return;
                }
            };
            // The transaction is committed. Live attention is still the old row.
            #[cfg(test)]
            crate::app::transactions::save_probe::at_save_boundary();
            if let Some(agent) = reader {
                next.read_through(agent, saved.cursor_for(agent));
            }
            next.retain_newer_interaction(&saved);
        }
        self.board.attention_mut().replace_entry(owner, next);
        self.mark_snapshot_owner_pending(owner);
        self.note_owner_board_changed(owner);
    }
}
