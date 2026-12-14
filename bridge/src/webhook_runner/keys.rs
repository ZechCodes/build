//! Dropping retired recipient keys no stored call still needs.

use crate::store::{Store, StoreError};
use crate::webhook_crypto::{KeyStoreError, RecipientKeyStore};

/// Why a prune did not run or did not persist.
#[derive(Debug, thiserror::Error)]
pub enum PruneError {
    /// The retained versions could not be read; nothing was pruned.
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error(transparent)]
    Keys(#[from] KeyStoreError),
}

/// Drop every retired key past its retention that no sealed call in the
/// inbox still needs, reading the inbox and pruning under one hold of the
/// store's writer (lock order: writer → key store). Returns the versions
/// dropped.
pub fn prune_retired_keys(
    store: &Store,
    keys: &RecipientKeyStore,
    now_ms: u64,
) -> Result<Vec<u64>, PruneError> {
    prune_holding_writer(store, keys, now_ms, || {})
}

/// [`prune_retired_keys`], running `interleave` under the writer after the
/// scan and before the prune, so tests can start a receipt that must wait.
pub(super) fn prune_holding_writer(
    store: &Store,
    keys: &RecipientKeyStore,
    now_ms: u64,
    interleave: impl FnOnce(),
) -> Result<Vec<u64>, PruneError> {
    let pruned = store.webhook_with_retained_key_versions(|needed| {
        interleave();
        keys.update(|keyring| Ok(keyring.prune(now_ms, needed)))
    })?;
    Ok(pruned?)
}
