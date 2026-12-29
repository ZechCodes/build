//! Tells an agent how its ask ended. An answer given on a thread is posted
//! there as the user's reply; everything else is one notice from Build. Either
//! way the agent is told at once: it stopped to wait for this.

use super::courier::{Due, Outcome};
use super::holder_notice::AlertNames;
use crate::agent_message::MessageKind;
use crate::alert::{Alert, AlertSource, AlertState};
use crate::app::tracker::notice_envelope;
use crate::app::transactions::AgentWrite;
use crate::store::{message_alert_id, AlertNotice, Store, StoreError};
use crate::templates::{
    fill, ALERT_REASON_SUFFIX, ALERT_STILL_HELD, ALERT_UNANSWERED, MESSAGE_ALERT_ANSWERED,
    MESSAGE_ALERT_DISMISSED, MESSAGE_ALERT_DISMISSED_FOR_OWNER, NOTE_ALERTS_STILL_HELD,
    NOTE_ALERT_BUILDS_OWN, NOTE_ALERT_COMMENTED_SINCE, NOTE_ALERT_RAISER_GONE,
    NOTE_ALERT_TASK_FINISHED,
};
use crate::thread::{TaskAskAnswer, Thread, ThreadItem};
use crate::tracker::{Actor, Task};

/// How one ask ended, for one agent.
pub(super) struct Ending(pub AlertNotice);

impl Due for Ending {
    fn agent_id(&self) -> &str {
        &self.0.agent_id
    }

    fn project_id(&self) -> &str {
        &self.0.alert.place.project_id
    }

    fn undeliverable(&self, store: &Store) -> Result<Outcome, StoreError> {
        store.alert_notice_unread(self.0.seq)?;
        Ok(Outcome::Settled)
    }

    fn post(&self, write: &mut AgentWrite<'_>, entity: &str) -> Result<(), String> {
        write.post_alert_ending(entity, &self.0)
    }
}

impl AgentWrite<'_> {
    fn post_alert_ending(&mut self, entity: &str, notice: &AlertNotice) -> Result<(), String> {
        let AlertNotice {
            agent_id, alert, ..
        } = notice;
        let task = self.alert_task(alert);
        let words = Words {
            alert,
            recipient: agent_id,
            names: self.alert_names(alert, agent_id),
            finished: task.as_ref().is_some_and(Task::is_finished),
            commented_since: self.user_commented_since(alert),
            still_held: self.still_held(alert, agent_id),
        };
        let reply = self.reply_target(entity, agent_id, alert);
        let kind = reply.is_none().then_some(MessageKind::AlertEnded);
        self.write_awaited_notice(entity, agent_id, ("alert", kind), |thread, now| {
            match &reply {
                Some(message_id) => {
                    let chosen = alert.resolution.as_ref().map(|it| it.option_ids.as_slice());
                    let chosen = chosen.unwrap_or_default();
                    thread.post_alert_answer(message_id, chosen, alert.answer_words(), now);
                    // Build's words are never put in the user's mouth.
                    if let Some(still_held) = &words.still_held {
                        thread.post_user_from_build(still_held.clone(), now);
                    }
                }
                None => words.post(thread, task.as_ref(), now),
            }
            thread.settle_alert_notices(vec![notice.receipt()]);
        })
    }

    pub(super) fn alert_task(&mut self, alert: &Alert) -> Option<Task> {
        let AlertSource::Task { task_id, .. } = &alert.source else {
            return None;
        };
        self.with_store(|store| store.load_tracker_task(task_id))?
            .ok()?
    }

    /// Whether the user said something on the task after the alert was raised.
    fn user_commented_since(&mut self, alert: &Alert) -> bool {
        let AlertSource::Task { task_id, .. } = &alert.source else {
            return false;
        };
        self.with_store(|store| store.user_commented_since(task_id, &alert.created_at))
            .is_some_and(|found| found.unwrap_or_default())
    }

    /// The message the user answered, when it is still in this agent's own
    /// conversation: only there does an answer read as a reply.
    fn reply_target(&self, entity: &str, agent_id: &str, alert: &Alert) -> Option<String> {
        let AlertSource::Agent {
            message_id: Some(message_id),
            agent_id: raised_in,
            ..
        } = &alert.source
        else {
            return None;
        };
        let by_user = alert.resolution.as_ref()?.by == Actor::User;
        let own = raised_in == agent_id && alert.raised_by.agent_id() == Some(agent_id);
        if alert.state != AlertState::Answered || !by_user || !own {
            return None;
        }
        let agents = self.entity_agents(entity).ok()?;
        let thread = &agents.by_id(agent_id)?.thread;
        (message_alert_id(&thread.id, message_id) == alert.id).then(|| message_id.clone())
    }

    /// Names the alerts of others this agent has yet to deal with, once it has
    /// the answer to its own ask: Build never passes an answer down itself.
    fn still_held(&mut self, answered: &Alert, agent_id: &str) -> Option<String> {
        let own = answered.raised_by.agent_id() == Some(agent_id);
        if !own || answered.state != AlertState::Answered {
            return None;
        }
        let held = match self.with_store(|store| store.alerts_held_by(agent_id))? {
            Ok(held) => held,
            Err(error) => {
                eprintln!("read the alerts {agent_id} holds: {error}");
                return None;
            }
        };
        let held: Vec<_> = held
            .iter()
            .map(|alert| {
                self.alert_names(alert, agent_id)
                    .fill(ALERT_STILL_HELD, alert, &[])
            })
            .collect();
        (!held.is_empty())
            .then(|| fill(NOTE_ALERTS_STILL_HELD, &[("held_alerts", &held.join(", "))]))
    }

    pub(super) fn alert_names(&self, alert: &Alert, reader: &str) -> AlertNames {
        let source = match &alert.source {
            AlertSource::Task { number, .. } => format!("#{number} {}", alert.title),
            AlertSource::Agent { agent_id, .. } if agent_id == reader => "your thread".to_owned(),
            AlertSource::Agent { .. } => format!("{}'s thread", alert.title),
        };
        AlertNames {
            raiser: self.raiser_name(alert),
            source,
            resolver: alert
                .resolution
                .as_ref()
                .map(|it| self.actor_words(&it.by).to_agent)
                .unwrap_or_default(),
        }
    }

    fn raiser_name(&self, alert: &Alert) -> String {
        // A thread's alert is titled with its agent's name, which outlives it.
        match (&alert.source, &alert.raised_by) {
            (AlertSource::Agent { agent_id, .. }, Actor::Agent { agent_id: raiser })
                if agent_id == raiser =>
            {
                alert.title.clone()
            }
            (_, raiser) => self.actor_words(raiser).to_agent,
        }
    }
}

struct Words<'a> {
    alert: &'a Alert,
    recipient: &'a str,
    names: AlertNames,
    finished: bool,
    commented_since: bool,
    still_held: Option<String>,
}

impl Words<'_> {
    fn post(&self, thread: &mut Thread, task: Option<&Task>, now: &str) {
        let (body, bytes) = self.body();
        thread.post_user_from_build(body, now);
        if let Some(ThreadItem::Message(notice)) = thread.items.last_mut() {
            notice.task_ask_answer = self.task_ask_answer().map(Box::new);
        }
        thread.quoted_alert(self.alert, bytes);
        if let Some(task) = task {
            thread.wear_task(notice_envelope(task));
        }
    }

    // An option can have a longer instruction for the agent. Keep the
    // labels the user saw, as a chat ask does, and only their custom text.
    fn task_ask_answer(&self) -> Option<TaskAskAnswer> {
        let AlertSource::Task {
            task_id,
            number,
            comment_id,
        } = &self.alert.source
        else {
            return None;
        };
        let resolution = self.alert.resolution.as_ref()?;
        if !self.is_own()
            || self.alert.state != AlertState::Answered
            || resolution.by != Actor::User
        {
            return None;
        }
        let labels = self
            .alert
            .options
            .iter()
            .filter(|option| resolution.option_ids.contains(&option.id))
            .map(|option| option.label.clone())
            .collect();
        Some(TaskAskAnswer {
            id: self.alert.id.clone(),
            task_id: task_id.clone(),
            number: *number,
            comment_id: comment_id.clone(),
            question: self.alert.text.clone(),
            labels,
            text: resolution.text.clone(),
            at: resolution.at.clone(),
        })
    }

    fn is_own(&self) -> bool {
        self.alert.raised_by.agent_id() == Some(self.recipient)
    }

    fn body(&self) -> (String, std::ops::Range<usize>) {
        let resolution = self.alert.resolution.as_ref();
        let whose = if self.is_own() {
            "Your".to_owned()
        } else {
            format!("{}'s", self.names.raiser)
        };
        let reason = resolution
            .filter(|_| self.alert.state == AlertState::Cleared)
            .and_then(|it| it.text.as_deref())
            .map(|reason| fill(ALERT_REASON_SUFFIX, &[("reason", reason)]))
            .unwrap_or_default();
        let template = match (self.alert.state, self.is_own()) {
            (AlertState::Answered, _) => MESSAGE_ALERT_ANSWERED,
            (_, true) => MESSAGE_ALERT_DISMISSED,
            (_, false) => MESSAGE_ALERT_DISMISSED_FOR_OWNER,
        };
        let note = self.note();
        let answer = self.alert.answer_words();
        super::holder_notice::with_text(template, self.alert, |part| {
            fill(
                part,
                &[
                    ("whose", &whose),
                    ("raiser", &self.names.raiser),
                    ("source", &self.names.source),
                    ("resolver", &self.names.resolver),
                    ("unanswered", self.unanswered()),
                    ("answer", &answer),
                    ("reason", &reason),
                    ("note", &note),
                ],
            )
        })
    }

    fn unanswered(&self) -> &'static str {
        if self.commented_since {
            ""
        } else {
            ALERT_UNANSWERED
        }
    }

    /// What the reader has to know to act on it, each a paragraph of its own.
    fn note(&self) -> String {
        let mut note = String::new();
        if self.alert.raised_by == Actor::Build {
            note.push_str("\n\n");
            note.push_str(NOTE_ALERT_BUILDS_OWN);
        } else if !self.is_own() {
            note.push_str("\n\n");
            note.push_str(&fill(
                NOTE_ALERT_RAISER_GONE,
                &[("raiser", &self.names.raiser)],
            ));
        }
        if self.finished && self.alert.state == AlertState::Answered {
            note.push_str("\n\n");
            note.push_str(NOTE_ALERT_TASK_FINISHED);
        }
        if self.commented_since && self.alert.state != AlertState::Answered {
            note.push_str("\n\n");
            note.push_str(NOTE_ALERT_COMMENTED_SINCE);
        }
        if let Some(still_held) = &self.still_held {
            note.push_str("\n\n");
            note.push_str(still_held);
        }
        note
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::alert::{Alert, AlertResolution};
    use serde_json::{json, Value};

    /// The contract's own example of an answered ask, on a task or a thread.
    fn ended(state: AlertState, text: Option<&str>) -> Alert {
        let listed: Value =
            serde_json::from_str(include_str!("../../../../fixtures/api/v1/alerts.list.json"))
                .unwrap();
        let mut alert: Alert =
            serde_json::from_value(listed["result"]["alerts"][0].clone()).unwrap();
        alert.source = AlertSource::Task {
            task_id: "task-1".into(),
            number: 7,
            comment_id: Some("tc-1".into()),
        };
        alert.title = "Pick a region".into();
        alert.text = "Which region?".into();
        alert.options.clear();
        alert.raised_by = Actor::Agent {
            agent_id: "agent-1".into(),
        };
        alert.state = state;
        alert.resolution = Some(AlertResolution {
            by: Actor::User,
            at: "2026-12-23T09:00:00Z".into(),
            option_ids: Vec::new(),
            text: text.map(Into::into),
            reason: None,
        });
        alert
    }

    fn words<'a>(alert: &'a Alert, recipient: &'a str, finished: bool) -> Words<'a> {
        Words {
            alert,
            recipient,
            names: AlertNames {
                raiser: "Parser".into(),
                source: "#7 Pick a region".into(),
                resolver: "the user".into(),
            },
            finished,
            commented_since: false,
            still_held: None,
        }
    }

    fn said(alert: &Alert, recipient: &str, finished: bool) -> String {
        words(alert, recipient, finished).body().0
    }

    fn saved_notice(alert: &Alert, recipient: &str) -> Value {
        let mut thread = Thread::for_agent(recipient);
        words(alert, recipient, true).post(&mut thread, None, "2026-12-23T09:00:01Z");
        thread.wire_value()["items"][0]["data"].take()
    }

    #[test]
    fn task_ask_answer_separates_the_users_choices_and_text_from_the_notice() {
        let mut alert = ended(AlertState::Answered, Some("After lunch.\n\nAnswer: yes"));
        alert.options.push(crate::thread::MessageOption {
            id: "eu".into(),
            label: "Europe".into(),
            message: Some("Use the European region.".into()),
        });
        alert
            .resolution
            .as_mut()
            .unwrap()
            .option_ids
            .push("eu".into());
        let message = saved_notice(&alert, "agent-1");
        assert_eq!(message["from_build"], true);
        assert_eq!(message["body"], said(&alert, "agent-1", true));
        assert_eq!(
            message["task_ask_answer"],
            json!({
                "id": alert.id, "task_id": "task-1", "number": 7, "comment_id": "tc-1",
                "question": "Which region?", "at": "2026-12-23T09:00:00Z",
                "labels": ["Europe"], "text": "After lunch.\n\nAnswer: yes"
            })
        );
    }

    #[test]
    fn task_ask_answer_is_only_for_the_user_answering_the_recipients_own_task_ask() {
        let mut alert = ended(AlertState::Answered, Some("Europe"));
        assert!(saved_notice(&alert, "agent-9")
            .get("task_ask_answer")
            .is_none());
        alert.resolution.as_mut().unwrap().by = Actor::Agent {
            agent_id: "other".into(),
        };
        assert!(saved_notice(&alert, "agent-1")
            .get("task_ask_answer")
            .is_none());
        let dismissed = ended(AlertState::Cleared, Some("Later"));
        assert!(saved_notice(&dismissed, "agent-1")
            .get("task_ask_answer")
            .is_none());
    }

    #[test]
    fn the_raiser_reads_its_ask_the_answer_and_who_gave_it() {
        let alert = ended(AlertState::Answered, Some("Europe"));
        assert_eq!(
            said(&alert, "agent-1", false),
            "Your ask on #7 Pick a region was answered by the user.\n\n\
             Ask: Which region?\n\nAnswer: Europe"
        );
        assert!(said(&alert, "agent-1", true).contains("does not reopen it"));
    }

    #[test]
    fn a_dismissed_ask_says_so_with_the_reason_when_there_is_one() {
        for (reason, end) in [(None, "Which region?"), (Some("Too early"), "Too early")] {
            let words = said(&ended(AlertState::Cleared, reason), "agent-1", false);
            assert!(
                words.starts_with(
                    "Your ask on #7 Pick a region was dismissed by the user without an answer: \
                     Which region?"
                ),
                "{words}"
            );
            assert!(words.contains(end), "{words}");
            assert!(!words.contains('{'), "{words}");
        }
    }

    #[test]
    fn an_ask_dismissed_after_the_user_commented_points_to_the_comments() {
        let alert = ended(AlertState::Cleared, None);
        for recipient in ["agent-1", "agent-9"] {
            let words = Words {
                commented_since: true,
                ..words(&alert, recipient, false)
            }
            .body()
            .0;
            assert!(!words.contains("without an answer"), "{words}");
            assert!(words.contains("Read the later comments"), "{words}");
            assert!(!words.contains('{'), "{words}");
        }
    }

    #[test]
    fn an_owner_reads_whose_ask_it_was_and_why_it_comes_to_them() {
        for (state, text) in [
            (AlertState::Answered, Some("Europe")),
            (AlertState::Cleared, None),
        ] {
            let words = said(&ended(state, text), "agent-9", false);
            assert!(words.starts_with("Parser's ask on #7"), "{words}");
            assert!(words.contains("Parser is no longer here"), "{words}");
        }
    }

    #[test]
    fn a_reply_to_builds_own_ask_says_it_decides_nothing() {
        let mut alert = ended(AlertState::Answered, Some("Looks good"));
        alert.raised_by = serde_json::from_value(json!({ "kind": "build" })).unwrap();
        let words = said(&alert, "agent-9", false);
        assert!(words.contains("does not decide a review"), "{words}");
        assert!(!words.contains("no longer here"), "{words}");
    }
}
