use super::AppState;
use crate::app::scopes::{entered_set, ScopeSet};
use crate::attention::Attention;
use crate::store::StoreError;

pub(super) fn holds_scoped_grant() -> bool {
    entered_set().is_some_and(|scope| !scope.includes(&ScopeSet::legacy_exclusive()))
}

impl AppState {
    pub(super) fn save_device_seen(
        &self,
        owner: &str,
        next: &mut Attention,
        readers: &[(String, u64)],
    ) -> Result<(), StoreError> {
        let Some(store) = &self.store else {
            return Ok(());
        };
        let saved = store.save_device_seen_attention(
            owner,
            next,
            readers,
            &self.live_attention_ids(Some(owner)),
        )?;
        #[cfg(test)]
        crate::app::transactions::save_probe::at_save_boundary();
        for (agent, _) in readers {
            next.read_through(agent, saved.cursor_for(agent));
        }
        next.retain_newer_interaction(&saved);
        Ok(())
    }

    /// The caller holds the mutex through install so a later full-map save
    /// captures the committed cursor.
    pub(super) fn save_scoped_seen(
        &self,
        owner: &str,
        next: &mut Attention,
        reader: Option<&str>,
    ) -> Result<(), StoreError> {
        let Some(store) = &self.store else {
            return Ok(());
        };
        let saved = store.save_seen_attention(owner, next, reader)?;
        // The transaction is committed. Live attention is still the old row.
        #[cfg(test)]
        crate::app::transactions::save_probe::at_save_boundary();
        if let Some(agent) = reader {
            next.read_through(agent, saved.cursor_for(agent));
        }
        next.retain_newer_interaction(&saved);
        Ok(())
    }
}
