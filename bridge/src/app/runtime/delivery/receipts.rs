//! Correlate native input receipts with their durable reviewer operations.

use crate::app::{off_the_workers, AppMutex};
use crate::harness::{AgentSession, TurnReceiptSnapshot};
use crate::thread::{MessageDeliveryStatus, SessionInstance};
use crate::timing::LoggedAppLock;
use std::collections::HashSet;
use std::sync::{Arc, Weak};

pub(in crate::app) fn spawn_receipt_pump(
    state: &Arc<AppMutex>,
    session: &Arc<dyn AgentSession>,
    instance: Option<SessionInstance>,
) {
    let (Some(mut receipts), Some(instance)) = (session.turn_receipts(), instance) else {
        return;
    };
    if tokio::runtime::Handle::try_current().is_err() {
        return;
    }
    let mut pump = ReceiptPump {
        state: Arc::downgrade(state),
        instance,
        acknowledged: HashSet::new(),
    };
    tokio::spawn(async move {
        loop {
            // The cumulative snapshot retains receipts emitted before this
            // pump started and across coalesced watch notifications.
            let snapshot = receipts.borrow_and_update().clone();
            let still_bound;
            (pump, still_bound) = off_the_workers(move || {
                let still_bound = pump.record(snapshot);
                (pump, still_bound)
            })
            .await;
            if !still_bound || receipts.changed().await.is_err() {
                return;
            }
        }
    });
}

#[cfg(test)]
pub(in crate::app) fn record_receipts_for_test(
    state: &Arc<AppMutex>,
    instance: SessionInstance,
    snapshot: TurnReceiptSnapshot,
) -> bool {
    ReceiptPump {
        state: Arc::downgrade(state),
        instance,
        acknowledged: HashSet::new(),
    }
    .record(snapshot)
}

/// What the receipt pump carries from one snapshot to the next. It travels to
/// the blocking pool and back with each snapshot, because recording a receipt
/// takes the app mutex.
struct ReceiptPump {
    state: Weak<AppMutex>,
    instance: SessionInstance,
    acknowledged: HashSet<(String, MessageDeliveryStatus)>,
}

impl ReceiptPump {
    /// Record every receipt in `snapshot` not yet recorded. Whether the
    /// instance is still bound to the conversation it was captured on.
    fn record(&mut self, snapshot: TurnReceiptSnapshot) -> bool {
        let Some(state) = self.state.upgrade() else {
            return false;
        };
        let instance = &self.instance;
        let mut app = LoggedAppLock::lock(&state, "agent.delivery.receipts");
        // Receipts describe immutable messages, so replacing a process must
        // not discard its final acknowledgement. A changed conversation binding
        // still invalidates the captured address.
        if !app
            .resolve_conversation_address(&instance.entity_id, Some(&instance.agent_id))
            .is_ok_and(|address| address.conversation_id == instance.conversation_id)
        {
            return false;
        }
        let updates = snapshot
            .seen_operation_ids
            .into_iter()
            .map(|id| (id, MessageDeliveryStatus::Seen, None))
            .chain(
                snapshot
                    .uncertain_operation_ids
                    .into_iter()
                    .map(|id| (id, MessageDeliveryStatus::Uncertain, None)),
            )
            .chain(
                snapshot
                    .refused_operations
                    .into_iter()
                    .map(|(id, reason)| (id, MessageDeliveryStatus::Failed, Some(reason))),
            );
        let mut unconfirmed = false;
        for (id, status, reason) in updates {
            if self.acknowledged.contains(&(id.clone(), status)) {
                continue;
            }
            let result = match reason {
                Some(reason) => app.record_native_delivery_refusal(
                    &instance.entity_id,
                    &instance.agent_id,
                    &id,
                    reason,
                ),
                None => app.record_native_delivery_receipt(
                    &instance.entity_id,
                    &instance.agent_id,
                    &id,
                    status,
                ),
            };
            match result {
                Ok(()) => {
                    unconfirmed |= status == MessageDeliveryStatus::Uncertain;
                    self.acknowledged.insert((id, status));
                }
                Err(error) => eprintln!("native message receipt {id}: {error}"),
            }
        }
        if unconfirmed {
            app.tell_unconfirmed_recordings(Some(&instance.conversation_id));
        }
        true
    }
}
