//! Tells an agent which alerts it was given, and which it no longer has. One
//! message lists everything of a kind that is due, so muting a busy agent wakes
//! its owner once.

use super::courier::{Due, Outcome};
use crate::agent_message::MessageKind;
use crate::alert::{Alert, AlertKind, AlertState, WithdrawReason};
use crate::app::tracker::notice_envelope;
use crate::app::transactions::AgentWrite;
use crate::store::{AlertNotice, AlertNoticeKind, Store, StoreError};
use crate::templates::{
    fill, ALERT_NO_LONGER_HELD, ALERT_REASON_SUFFIX, ALERT_TAKEN_AGENT_REMOVED,
    ALERT_TAKEN_ANSWERED, ALERT_TAKEN_BY_RAISER, ALERT_TAKEN_CLEARED, ALERT_TAKEN_CONDITION_ENDED,
    ALERT_TAKEN_RETURNED, MESSAGE_ALERTS_NO_LONGER_HELD, MESSAGE_ALERT_REROUTED_ASK,
    MESSAGE_ALERT_REROUTED_UPDATE,
};

/// Alerts of one kind due to one agent, never empty.
pub(super) struct HolderNews(Vec<AlertNotice>);

impl HolderNews {
    pub(super) fn grouped(notices: Vec<AlertNotice>) -> Vec<Box<dyn Due>> {
        let mut groups: Vec<Vec<AlertNotice>> = Vec::new();
        for notice in notices {
            let group = groups
                .iter_mut()
                .find(|group| group[0].agent_id == notice.agent_id);
            match group {
                Some(group) => group.push(notice),
                None => groups.push(vec![notice]),
            }
        }
        let news = groups.into_iter().map(Self);
        news.map(|news| Box::new(news) as Box<dyn Due>).collect()
    }

    fn kind(&self) -> AlertNoticeKind {
        self.0[0].kind
    }

    fn body(&self, names: &[AlertNames]) -> String {
        let alerts = self.0.iter().map(|notice| &notice.alert).zip(names);
        if self.kind() == AlertNoticeKind::Handed {
            let given: Vec<_> = alerts.map(|(alert, names)| given(alert, names)).collect();
            return given.join("\n\n");
        }
        let taken: Vec<_> = alerts.map(|(alert, names)| taken(alert, names)).collect();
        fill(
            MESSAGE_ALERTS_NO_LONGER_HELD,
            &[("alerts", &taken.join("; "))],
        )
    }
}

impl Due for HolderNews {
    fn agent_id(&self) -> &str {
        &self.0[0].agent_id
    }

    fn project_id(&self) -> &str {
        &self.0[0].alert.place.project_id
    }

    /// What it was given stays due until the store finds the alert another
    /// holder, which takes the notice with it.
    fn undeliverable(&self, store: &Store) -> Result<Outcome, StoreError> {
        if self.kind() == AlertNoticeKind::Handed {
            return Ok(Outcome::Held);
        }
        for notice in &self.0 {
            store.alert_notice_settled(notice.seq)?;
        }
        Ok(Outcome::Settled)
    }

    fn post(&self, write: &mut AgentWrite<'_>, entity: &str) -> Result<(), String> {
        let reader = self.agent_id();
        let alerts = self.0.iter().map(|notice| &notice.alert);
        let names: Vec<_> = alerts
            .map(|alert| write.alert_names(alert, reader))
            .collect();
        let body = self.body(&names);
        let task = match self.0.as_slice() {
            [only] => write.alert_task(&only.alert),
            _ => None,
        };
        let kind = ("alert", Some(MessageKind::AlertsHeld));
        write.write_build_notice(entity, reader, kind, |thread, now| {
            thread.post_user_from_build(body, now);
            if let Some(task) = &task {
                thread.wear_task(notice_envelope(task));
            }
            thread.settle_alert_notices(self.0.iter().map(AlertNotice::receipt).collect());
        })
    }
}

/// Who raised an alert and where, as one reader is told it.
pub(super) struct AlertNames {
    pub raiser: String,
    pub source: String,
}

impl AlertNames {
    /// Fill a template that names an alert, with whatever else it says.
    pub(super) fn fill(&self, template: &str, alert: &Alert, more: &[(&str, &str)]) -> String {
        let mut values = vec![
            ("alert_id", alert.id.as_str()),
            ("raiser", self.raiser.as_str()),
            ("source", self.source.as_str()),
        ];
        values.extend(more);
        fill(template, &values)
    }
}

fn given(alert: &Alert, names: &AlertNames) -> String {
    let template = match alert.kind {
        AlertKind::Ask => MESSAGE_ALERT_REROUTED_ASK,
        AlertKind::Update => MESSAGE_ALERT_REROUTED_UPDATE,
    };
    names.fill(template, alert, &[("text", &alert.text)])
}

fn taken(alert: &Alert, names: &AlertNames) -> String {
    let happened = what_happened(alert, names);
    names.fill(ALERT_NO_LONGER_HELD, alert, &[("what_happened", &happened)])
}

fn what_happened(alert: &Alert, names: &AlertNames) -> String {
    let resolution = alert.resolution.as_ref();
    let reason = resolution
        .and_then(|it| it.text.as_deref())
        .map(|reason| fill(ALERT_REASON_SUFFIX, &[("reason", reason)]))
        .unwrap_or_default();
    let template = match (alert.state, resolution.and_then(|it| it.reason)) {
        (AlertState::Open, _) => ALERT_TAKEN_RETURNED,
        (AlertState::Answered, _) => ALERT_TAKEN_ANSWERED,
        (AlertState::Cleared, _) => ALERT_TAKEN_CLEARED,
        (AlertState::Withdrawn, Some(WithdrawReason::AgentRemoved)) => ALERT_TAKEN_AGENT_REMOVED,
        (AlertState::Withdrawn, Some(WithdrawReason::ConditionEnded)) => {
            ALERT_TAKEN_CONDITION_ENDED
        }
        (AlertState::Withdrawn, _) => ALERT_TAKEN_BY_RAISER,
    };
    let answer = alert.answer_words();
    names.fill(template, alert, &[("answer", &answer), ("reason", &reason)])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::templates::{ALERT_STILL_HELD, NOTE_ALERTS_STILL_HELD};
    use serde_json::Value;

    #[test]
    fn the_words_are_the_ones_the_contract_shares() {
        let tools: Value = serde_json::from_str(include_str!(
            "../../../../fixtures/api/alerts/agent-tools.json"
        ))
        .unwrap();
        let shared = &tools["notices"];
        let because = &shared["no_longer_held_because"];
        for (ours, theirs) in [
            (MESSAGE_ALERT_REROUTED_ASK, &shared["rerouted_ask"]),
            (MESSAGE_ALERT_REROUTED_UPDATE, &shared["rerouted_update"]),
            (NOTE_ALERTS_STILL_HELD, &shared["own_ask_answered_suffix"]),
            (ALERT_REASON_SUFFIX, &shared["reason_suffix"]),
            (MESSAGE_ALERTS_NO_LONGER_HELD, &shared["no_longer_held"]),
            (ALERT_NO_LONGER_HELD, &shared["no_longer_held_alert"]),
            (ALERT_TAKEN_ANSWERED, &because["answered"]),
            (ALERT_TAKEN_CLEARED, &because["cleared"]),
            (ALERT_TAKEN_BY_RAISER, &because["by_raiser"]),
            (ALERT_TAKEN_AGENT_REMOVED, &because["agent_removed"]),
            (ALERT_TAKEN_CONDITION_ENDED, &because["condition_ended"]),
            (ALERT_TAKEN_RETURNED, &because["returned_to_user"]),
        ] {
            assert_eq!(ours, theirs.as_str().unwrap());
        }
        assert!(ALERT_NO_LONGER_HELD.starts_with(ALERT_STILL_HELD));
    }
}
