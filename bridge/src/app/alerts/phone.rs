//! One phone notification for each alert the user is due, carrying the alert's
//! own line. An alert ended, muted or snoozed since is not sent.

use crate::alert::{Alert, AlertKind, AlertSource};
use crate::app::{AppMutex, AppState};
use crate::notify::content::{
    conversation_url, needs_you_url, task_url, ConversationPlace, PushContent,
};
use crate::snooze::{Snooze, SnoozeGate};
use crate::store::{AlertPush, Store, UnsentAlert};
use crate::timing::LoggedAppLock;
use std::collections::BTreeMap;

/// A new alert is always a notification of its own. The alerts that came back
/// to the user when they raised one agent's or task's level share one.
pub(super) fn send_due(state: &AppMutex, store: &Store) -> Result<(), String> {
    loop {
        let unsent = store.alerts_unsent().map_err(|error| error.to_string())?;
        if unsent.is_empty() {
            return Ok(());
        }
        let due = store
            .claim_alert_pushes(unsent)
            .map_err(|error| error.to_string())?;
        let mut app = LoggedAppLock::lock_device_read(state, "alerts.phone");
        for alerts in together(due, app.device_signals.snoozes()) {
            app.notify_of_alerts(&alerts);
        }
    }
}

fn together(due: Vec<UnsentAlert>, snoozes: &SnoozeGate) -> Vec<Vec<Alert>> {
    let mut sends = Vec::new();
    let mut returned = BTreeMap::<String, Vec<Alert>>::new();
    for UnsentAlert { alert, push } in due {
        if snoozes.silences(alert.snooze.as_ref()) {
            continue;
        }
        match push {
            AlertPush::Raised => sends.push(vec![alert]),
            AlertPush::Returned => {
                let from = source_id(&alert.source).to_owned();
                returned.entry(from).or_default().push(alert);
            }
        }
    }
    sends.extend(returned.into_values());
    sends
}

fn source_id(source: &AlertSource) -> &str {
    match source {
        AlertSource::Agent { agent_id, .. } => agent_id,
        AlertSource::Task { task_id, .. } => task_id,
    }
}

/// What a notification is about, as far as sending one goes.
struct Subject {
    /// The row whose own mute silences it.
    entity_id: String,
    kind: &'static str,
    snooze: Option<Snooze>,
}

impl AppState {
    /// Send one notification for `alerts`, all from one source.
    fn notify_of_alerts(&mut self, alerts: &[Alert]) {
        let Some(first) = alerts.first() else {
            return;
        };
        let subject = self.alert_subject(&first.source);
        let snoozes = self.device_signals.snoozes().clone();
        if self.is_muted(&subject.entity_id) || snoozes.silences(subject.snooze.as_ref()) {
            return;
        }
        // Every alert grouped here shares a source and project. Missing
        // placement must fall back to generic wording, even on older workers.
        let content = self.project(&first.place.project_id).and_then(|project| {
            let mut content =
                PushContent::new(&title(first), &body(alerts), self.alert_url(first))?;
            content.space_id = Some(project.space_id.clone());
            content.account_id = self.space_account();
            Some(content)
        });
        let departure = snoozes
            .departure(source_id(&first.source))
            .carrying_alerts(alerts.iter().map(|alert| alert.id.clone()));
        // The claims came from outside the app lock. A snooze can land in between.
        if departure.is_silenced() {
            return;
        }
        self.spawn_notify(
            subject.entity_id,
            subject.kind,
            departure,
            content.map(Into::into),
        );
    }

    fn alert_subject(&self, source: &AlertSource) -> Subject {
        match source {
            AlertSource::Agent {
                entity_id,
                agent_id,
                ..
            } => {
                let owner = self.entity_of_agent(agent_id);
                let snooze = owner.as_ref().and_then(|owner| {
                    let agents = self.entity_agents(owner).ok()?;
                    agents.by_id(agent_id)?.snooze.clone()
                });
                Subject {
                    entity_id: owner.unwrap_or_else(|| entity_id.clone()),
                    kind: crate::notify::AGENT_KIND,
                    snooze,
                }
            }
            AlertSource::Task { task_id, .. } => Subject {
                entity_id: task_id.clone(),
                kind: crate::notify::TASK_KIND,
                snooze: self
                    .tracker_store()
                    .and_then(|store| {
                        store
                            .load_tracker_task(task_id)
                            .map_err(|error| error.to_string())
                    })
                    .ok()
                    .flatten()
                    .and_then(|task| task.snooze),
            },
        }
    }

    /// Where the alert is read: its thread or task, or the project's Needs you
    /// when that can no longer be opened.
    fn alert_url(&self, alert: &Alert) -> String {
        let device_id = self
            .notifier
            .as_ref()
            .map_or("", |notifier| notifier.device_id());
        let project_id = &alert.place.project_id;
        if alert.detached.is_some() {
            return needs_you_url(device_id, project_id);
        }
        match &alert.source {
            AlertSource::Task { task_id, .. } => task_url(task_id),
            AlertSource::Agent { agent_id, .. } => {
                let place = match &alert.place.workspace_id {
                    Some(workspace_id) => ConversationPlace::Workspace {
                        project_id,
                        workspace_id,
                    },
                    None => ConversationPlace::Project { project_id },
                };
                conversation_url(device_id, &place, agent_id)
            }
        }
    }
}

fn title(alert: &Alert) -> String {
    match &alert.source {
        AlertSource::Task { number, .. } => format!("#{number} {}", alert.title),
        AlertSource::Agent { .. } => alert.title.clone(),
    }
}

fn body(alerts: &[Alert]) -> String {
    if let [only] = alerts {
        return only.text.clone();
    }
    let asks = alerts
        .iter()
        .filter(|alert| alert.kind == AlertKind::Ask)
        .count();
    let counted = [(asks, "question"), (alerts.len() - asks, "update")];
    let parts: Vec<_> = counted
        .into_iter()
        .filter(|(count, _)| *count != 0)
        .map(|(count, what)| {
            let plural = if count == 1 { "" } else { "s" };
            format!("{count} {what}{plural}")
        })
        .collect();
    format!("{} waiting for you", parts.join(" and "))
}
