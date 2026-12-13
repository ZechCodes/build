//! Which settled outcomes to send on this connection, and which are already
//! on their way.

use std::collections::HashMap;
use std::time::Duration;

use tokio::time::Instant;

use crate::store::webhook_inbox::{WebhookCallId, WebhookOutcome};

/// Most outcomes fetched (and so in flight) at once.
pub const OUTCOME_BATCH: usize = 32;
/// An outcome unanswered this long is sent again.
pub const OUTCOME_RESEND_AFTER: Duration = Duration::from_secs(30);

/// Outcomes sent on this connection and not yet acknowledged, by delivery
/// id. A new connection starts empty, so every unreported outcome is sent
/// again after a reconnect.
#[derive(Debug, Default)]
pub(super) struct OutcomeReporter {
    in_flight: HashMap<String, (WebhookCallId, Instant)>,
}

impl OutcomeReporter {
    /// Of `outcomes` (the oldest to report), those to send now: not in
    /// flight, or in flight longer than [`OUTCOME_RESEND_AFTER`].
    pub(super) fn due(
        &mut self,
        outcomes: Vec<WebhookOutcome>,
        now: Instant,
    ) -> Vec<WebhookOutcome> {
        self.in_flight
            .retain(|_, (id, _)| outcomes.iter().any(|outcome| &outcome.id == id));
        outcomes
            .into_iter()
            .filter(|outcome| self.take_slot(&outcome.id, now))
            .collect()
    }

    fn take_slot(&mut self, id: &WebhookCallId, now: Instant) -> bool {
        let free = match self.in_flight.get(&id.delivery_id) {
            None => true,
            Some((held, sent)) => held == id && now.duration_since(*sent) >= OUTCOME_RESEND_AFTER,
        };
        if free {
            self.in_flight
                .insert(id.delivery_id.clone(), (id.clone(), now));
        }
        free
    }

    /// Forget a sent outcome to stop resending it if a send was dropped.
    pub(super) fn release(&mut self, id: &WebhookCallId) {
        self.in_flight.remove(&id.delivery_id);
    }

    /// The call an `outcome_ack` answers, if it was sent on this connection.
    pub(super) fn acked(&mut self, delivery_id: &str) -> Option<WebhookCallId> {
        self.in_flight.remove(delivery_id).map(|(id, _)| id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::webhook_inbox::WebhookCallState;

    fn outcome(delivery_id: &str, epoch: u64) -> WebhookOutcome {
        WebhookOutcome {
            id: WebhookCallId {
                device_id: "d".into(),
                device_epoch: epoch,
                delivery_id: delivery_id.into(),
            },
            hook_id: "h".into(),
            handler_revision: "r".into(),
            state: WebhookCallState::Delivered,
            failure_code: None,
            settled_at_ms: 1,
            operation_id: None,
        }
    }

    fn ids(outcomes: &[WebhookOutcome]) -> Vec<&str> {
        outcomes.iter().map(|o| o.id.delivery_id.as_str()).collect()
    }

    #[test]
    fn in_flight_outcomes_wait_thirty_seconds_and_acks_free_them() {
        let mut reporter = OutcomeReporter::default();
        let start = Instant::now();
        let batch = || vec![outcome("a", 1), outcome("b", 1)];
        assert_eq!(ids(&reporter.due(batch(), start)), ["a", "b"]);
        assert!(reporter
            .due(batch(), start + Duration::from_secs(29))
            .is_empty());
        assert_eq!(reporter.acked("a").unwrap().delivery_id, "a");
        assert_eq!(reporter.acked("a"), None);
        assert_eq!(
            ids(&reporter.due(batch(), start + Duration::from_secs(29))),
            ["a"]
        );
        assert_eq!(
            ids(&reporter.due(batch(), start + OUTCOME_RESEND_AFTER)),
            ["b"]
        );
    }

    #[test]
    fn one_delivery_id_from_two_epochs_is_in_flight_once() {
        let mut reporter = OutcomeReporter::default();
        let now = Instant::now();
        let sent = reporter.due(vec![outcome("a", 1), outcome("a", 2)], now);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].id.device_epoch, 1);
        assert_eq!(reporter.acked("a").unwrap().device_epoch, 1);
        let sent = reporter.due(vec![outcome("a", 2)], now);
        assert_eq!(sent[0].id.device_epoch, 2);
    }
}
