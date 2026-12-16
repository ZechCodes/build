//! Revisions captured under app state can be checked while holding a Git lock.
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[derive(Clone, Debug)]
pub(crate) struct TopologyRevision(Arc<AtomicBool>);

impl TopologyRevision {
    pub(crate) fn is_current(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }
}

impl PartialEq for TopologyRevision {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl Eq for TopologyRevision {}

/// The registry drops the registration when a row changes or disappears.
/// Captured revisions keep their original identity so an ABA cannot revive one.
#[derive(Debug)]
pub(crate) struct TopologyRegistration(TopologyRevision);

impl Default for TopologyRegistration {
    fn default() -> Self {
        Self(TopologyRevision(Arc::new(AtomicBool::new(true))))
    }
}

impl TopologyRegistration {
    pub(crate) fn revision(&self) -> TopologyRevision {
        self.0.clone()
    }

    pub(crate) fn has_observers(&self) -> bool {
        let TopologyRevision(current) = &self.0;
        Arc::strong_count(current) > 1
    }
}

impl Drop for TopologyRegistration {
    fn drop(&mut self) {
        let TopologyRevision(current) = &self.0;
        current.store(false, Ordering::Release);
    }
}
