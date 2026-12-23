//! A single inference slot shared by all voice streams of this bridge.

use std::sync::Arc;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

pub type VoicePermit = OwnedSemaphorePermit;

#[derive(Clone)]
pub struct VoiceSlot(Arc<Semaphore>);

impl Default for VoiceSlot {
    fn default() -> Self {
        Self(Arc::new(Semaphore::new(1)))
    }
}

impl VoiceSlot {
    pub fn try_reserve(&self) -> Option<VoicePermit> {
        Arc::clone(&self.0).try_acquire_owned().ok()
    }

    pub async fn when_idle(&self) {
        let _permit = self.0.acquire().await;
    }

    pub fn is_busy(&self) -> bool {
        self.0.available_permits() == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tokio::sync::Barrier;

    #[tokio::test]
    async fn concurrent_reservations_are_immediate_and_release_on_drop() {
        let slot = VoiceSlot::default();
        assert!(!slot.is_busy());
        let barrier = Arc::new(Barrier::new(2));
        let reserve = |slot: VoiceSlot, barrier: Arc<Barrier>| async move {
            barrier.wait().await;
            slot.try_reserve()
        };
        let (first, second) = tokio::join!(
            reserve(slot.clone(), Arc::clone(&barrier)),
            reserve(slot.clone(), barrier),
        );
        assert_ne!(first.is_some(), second.is_some());
        let permit = first.or(second).unwrap();
        assert!(slot.is_busy());
        assert!(slot.try_reserve().is_none());
        drop(permit);
        assert!(!slot.is_busy());
        assert!(slot.try_reserve().is_some());
    }
}
