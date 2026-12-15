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
    pub(crate) fn mark(&self, key: impl Into<String>) {
        let mut pending = self.pending.lock().unwrap();
        let revision = self.sequence.fetch_add(1, Ordering::Relaxed) + 1;
        pending.insert(key.into(), revision);
    }

    /// Full projection refreshes every roster but only the histories already
    /// dirty at the cut. Keep that distinction atomic with marking the rosters.
    pub(crate) fn mark_and_snapshot(&self, keys: Vec<String>) -> (Vec<String>, Vec<(String, u64)>) {
        let mut pending = self.pending.lock().unwrap();
        let dirty = pending.keys().cloned().collect();
        for key in keys {
            let revision = self.sequence.fetch_add(1, Ordering::Relaxed) + 1;
            pending.insert(key, revision);
        }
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
