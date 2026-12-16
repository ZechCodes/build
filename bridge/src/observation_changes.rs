//! Producer dirty keys. Snapshots own no candidate values and survive refusals.
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

#[derive(Debug, Default)]
pub(crate) struct ChangeKeys {
    sequence: AtomicU64,
    pending: Mutex<BTreeMap<String, u64>>,
}

impl ChangeKeys {
    /// Retains the latest producer revision even after its dirty keys are acknowledged.
    pub(crate) fn revision(&self) -> u64 {
        self.sequence.load(Ordering::Relaxed)
    }

    pub(crate) fn mark(&self, key: impl Into<String>) {
        self.mark_many([key.into()]);
    }

    /// A single mutation may invalidate every alias of a conversation.
    /// Never expose a partially marked alias set to another producer.
    pub(crate) fn mark_many(&self, keys: impl IntoIterator<Item = String>) {
        self.extend(&mut self.pending.lock().unwrap(), keys);
    }

    fn extend(&self, pending: &mut BTreeMap<String, u64>, keys: impl IntoIterator<Item = String>) {
        let revision = self.sequence.fetch_add(1, Ordering::Relaxed) + 1;
        for key in keys {
            pending.insert(key, revision);
        }
    }

    /// Full projection refreshes every roster but only the histories already
    /// dirty at the cut. Keep that distinction atomic with marking the rosters.
    pub(crate) fn mark_and_snapshot(&self, keys: Vec<String>) -> (Vec<String>, Vec<(String, u64)>) {
        let mut pending = self.pending.lock().unwrap();
        let dirty = pending.keys().cloned().collect();
        self.extend(&mut pending, keys);
        (
            dirty,
            pending
                .iter()
                .map(|(key, revision)| (key.clone(), *revision))
                .collect(),
        )
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.pending.lock().unwrap().is_empty()
    }

    pub(crate) fn snapshot(&self) -> Vec<(String, u64)> {
        self.pending
            .lock()
            .unwrap()
            .iter()
            .map(|(key, revision)| (key.clone(), *revision))
            .collect()
    }

    pub(crate) fn acknowledge(&self, captured: &[(String, u64)]) {
        let mut pending = self.pending.lock().unwrap();
        for (key, revision) in captured {
            if pending.get(key) == Some(revision) {
                pending.remove(key);
            }
        }
    }
}
