//! Tells an agent how its ask ended. An answer given on a thread is posted
//! there as the user's reply; everything else is one notice from Build. The
//! message and the queue row it settles are stored together, so an agent hears
//! once whatever restarts in between.

use crate::agent_message::MessageKind;
use crate::alert::{Alert, AlertSource, AlertState};
use crate::app::scopes::{ScopeSet, ScopeSetBuilder};
use crate::app::tracker::delivery_admission::{covers, discovery_set};
use crate::app::tracker::notice_envelope;
use crate::app::tracker::scoped::mutation::add_agent_claims;
use crate::app::transactions::AgentWrite;
use crate::app::{AppMutex, AppState};
use crate::store::{message_alert_id, AlertNotice, AlertNoticeKind, Store};
use crate::templates::{
    fill, ALERT_REASON_SUFFIX, ALERT_UNANSWERED, MESSAGE_ALERT_ANSWERED, MESSAGE_ALERT_DISMISSED,
    MESSAGE_ALERT_DISMISSED_FOR_OWNER, NOTE_ALERT_BUILDS_OWN, NOTE_ALERT_COMMENTED_SINCE,
    NOTE_ALERT_RAISER_GONE, NOTE_ALERT_TASK_FINISHED,
};
use crate::thread::Thread;
use crate::timing::FrameTimer;
use crate::tracker::{Actor, Task};
use std::sync::atomic::{AtomicBool, Ordering};

/// What became of one notice on this pass.
enum Outcome {
    /// It is stored, or nobody is left to read it.
    Settled,
    /// Its agent is busy with another write for a moment.
    Busy,
    /// Its project is archived, or its agent is being recovered.
    Held,
}

pub(super) struct Pump<'a> {
    pub state: &'a AppMutex,
    pub timer: &'a FrameTimer,
    pub store: &'a Store,
    pub stopped: &'a AtomicBool,
}

impl Pump<'_> {
    /// Deliver every notice due. Whether one waits for a busy agent.
    pub(super) fn run(&self) -> bool {
        let mut waiting = false;
        let mut after = 0;
        loop {
            let due = match self.store.alert_notices(AlertNoticeKind::Resolved, after) {
                Ok(due) => due,
                Err(error) => {
                    eprintln!("read alert notices: {error}");
                    return waiting;
                }
            };
            let Some(last) = due.last() else {
                return waiting;
            };
            after = last.seq;
            for notice in due {
                if self.stopped.load(Ordering::Acquire) {
                    return false;
                }
                match self.deliver(&notice) {
                    Ok(Outcome::Busy) => waiting = true,
                    Ok(Outcome::Settled | Outcome::Held) => {}
                    Err(error) => eprintln!("deliver alert notice {}: {error}", notice.seq),
                }
            }
        }
    }

    fn deliver(&self, notice: &AlertNotice) -> Result<Outcome, String> {
        let Ok(app) = self.state.try_scoped(self.timer.family(), discovery_set()) else {
            return Ok(Outcome::Busy);
        };
        let claims = claims(&app, notice);
        drop(app);
        let Some(grant) = self.state.scopes().try_reserve(self.timer.family(), claims) else {
            return Ok(Outcome::Busy);
        };
        let app = self.timer.lock_reserved(self.state, grant);
        if !covers(app.reservation(), &self::claims(&app, notice)) {
            return Ok(Outcome::Busy);
        }
        let Some(entity) = app.alert_recipient(notice) else {
            self.store
                .alert_notice_unread(notice.seq)
                .map_err(|error| error.to_string())?;
            return Ok(Outcome::Settled);
        };
        if app.refuse_archived_entity(&entity).is_err() || app.refuse_run_recovery(&entity).is_err()
        {
            return Ok(Outcome::Held);
        }
        AgentWrite::reserved(self.state, self.timer, app).post_alert_ending(&entity, notice)?;
        Ok(Outcome::Settled)
    }
}

fn claims(app: &AppState, notice: &AlertNotice) -> ScopeSet {
    if app.device_lifecycle_dirty.get() {
        return ScopeSet::legacy_exclusive();
    }
    let Some(entity) = app.alert_recipient(notice) else {
        return discovery_set();
    };
    add_agent_claims(app, ScopeSet::builder(), &entity, &notice.agent_id)
        .map_or_else(ScopeSet::legacy_exclusive, ScopeSetBuilder::build)
}

impl AppState {
    /// The owner of the agent a notice is for, or `None` once it is gone.
    fn alert_recipient(&self, notice: &AlertNotice) -> Option<String> {
        self.live_task_delivery_agent(&notice.alert.place.project_id, &notice.agent_id)
            .ok()
    }
}

impl AgentWrite<'_> {
    fn post_alert_ending(&mut self, entity: &str, notice: &AlertNotice) -> Result<(), String> {
        let AlertNotice {
            seq,
            agent_id,
            alert,
        } = notice;
        let task = self.alert_task(alert);
        let words = Words {
            alert,
            recipient: agent_id,
            raiser: self.raiser_name(alert),
            resolver: alert
                .resolution
                .as_ref()
                .map(|it| self.actor_words(&it.by).to_agent)
                .unwrap_or_default(),
            finished: task.as_ref().is_some_and(Task::is_finished),
            commented_since: self.user_commented_since(alert),
        };
        let reply = self.reply_target(entity, agent_id, alert);
        let kind = reply.is_none().then_some(MessageKind::AlertEnded);
        self.write_build_notice(entity, agent_id, ("alert", kind), |thread, now| {
            match &reply {
                Some(message_id) => {
                    let chosen = alert.resolution.as_ref().map(|it| it.option_ids.as_slice());
                    let chosen = chosen.unwrap_or_default();
                    thread.post_alert_answer(message_id, chosen, alert.answer_words(), now);
                }
                None => words.post(thread, task.as_ref(), now),
            }
            thread.settle_alert_notice(*seq);
        })
    }

    fn alert_task(&mut self, alert: &Alert) -> Option<Task> {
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
    raiser: String,
    resolver: String,
    finished: bool,
    commented_since: bool,
}

impl Words<'_> {
    fn post(&self, thread: &mut Thread, task: Option<&Task>, now: &str) {
        thread.post_user_from_build(self.body(), now);
        if let Some(task) = task {
            thread.wear_task(notice_envelope(task));
        }
    }

    fn is_own(&self) -> bool {
        self.alert.raised_by.agent_id() == Some(self.recipient)
    }

    fn body(&self) -> String {
        let resolution = self.alert.resolution.as_ref();
        let whose = if self.is_own() {
            "Your".to_owned()
        } else {
            format!("{}'s", self.raiser)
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
        fill(
            template,
            &[
                ("whose", &whose),
                ("raiser", &self.raiser),
                ("source", &self.source()),
                ("resolver", &self.resolver),
                ("unanswered", self.unanswered()),
                ("text", &self.alert.text),
                ("answer", &self.alert.answer_words()),
                ("reason", &reason),
                ("note", &self.note()),
            ],
        )
    }

    fn source(&self) -> String {
        match &self.alert.source {
            AlertSource::Task { number, .. } => format!("#{number} {}", self.alert.title),
            AlertSource::Agent { .. } if self.is_own() => "your thread".to_owned(),
            AlertSource::Agent { .. } => format!("{}'s thread", self.alert.title),
        }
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
            note.push_str(&fill(NOTE_ALERT_RAISER_GONE, &[("raiser", &self.raiser)]));
        }
        if self.finished && self.alert.state == AlertState::Answered {
            note.push_str("\n\n");
            note.push_str(NOTE_ALERT_TASK_FINISHED);
        }
        if self.commented_since && self.alert.state != AlertState::Answered {
            note.push_str("\n\n");
            note.push_str(NOTE_ALERT_COMMENTED_SINCE);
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
            raiser: "Parser".into(),
            resolver: "the user".into(),
            finished,
            commented_since: false,
        }
    }

    fn said(alert: &Alert, recipient: &str, finished: bool) -> String {
        words(alert, recipient, finished).body()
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
            .body();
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
