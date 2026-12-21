//! One attempt per saved assignment. The service sweep reserves through
//! `AppMutex` without the app lock; the inline sweeper and RPC delivery reserve
//! through `AppState`. Both hold the same registry, so an intent claimed by one
//! is skipped by the other until the attempt's work is dropped.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError};

#[derive(Clone, Default)]
pub(in crate::app) struct TaskDeliveryReservations(Arc<Mutex<HashSet<String>>>);

impl TaskDeliveryReservations {
    /// None while another attempt holds the intent.
    pub(in crate::app) fn try_reserve(&self, intent_id: &str) -> Option<TaskDeliveryReservation> {
        self.held()
            .insert(intent_id.to_owned())
            .then(|| TaskDeliveryReservation {
                registry: self.clone(),
                intent_id: intent_id.to_owned(),
            })
    }

    fn held(&self) -> std::sync::MutexGuard<'_, HashSet<String>> {
        // The set holds no invariant a panicking holder could break halfway.
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Held by an attempt's work from before its claim until the attempt ends.
/// Dropping it, on any path including a panic, frees the intent.
pub(in crate::app) struct TaskDeliveryReservation {
    registry: TaskDeliveryReservations,
    intent_id: String,
}

impl Drop for TaskDeliveryReservation {
    fn drop(&mut self) {
        self.registry.held().remove(&self.intent_id);
    }
}
