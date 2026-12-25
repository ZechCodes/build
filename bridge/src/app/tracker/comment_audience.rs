//! Who else was told of an agent's comment (#408).
//!
//! An agent's comment reaches every other tracker, and the user when the
//! task's level lets it through: any comment at `messages`, one that carries
//! an alert at `alerts`, none at `muted`. Each notice names the rest of that
//! audience, so no reader passes the comment on to somebody who has it.
//!
//! The agent that wrote it is told the same in its `comment_task` result (#530),
//! from the same audience, so the two cannot disagree.
//!
//! What the level keeps from the user goes to the task's owner instead, which
//! is then one of that audience. Otherwise only the WORDS change: the audience
//! is read from the recipients already chosen for this write.

use super::TaskWrite;
use crate::alert::{AlertDraft, AlertHolder, AttentionLevel, CommentDelivery};
use crate::app::AppState;
use crate::templates::{fill, MESSAGE_TASK_COMMENT_ALREADY_NOTIFIED};
use crate::thread::TaskNotice;
use crate::tracker::Actor;
use serde_json::{json, Value};

/// What a repeated call says: the first one's audience is not kept.
const COMMENT_ALREADY_SAVED: &str =
    "An earlier call saved this comment and notified whoever it was for. \
     Who that was is not kept, so do not message anyone only to announce it.";

/// The agents one write's notices are for.
#[derive(Default)]
pub(super) struct CommentReaders {
    pub told: Vec<String>,
    /// Told because the task's level keeps the comment from the user.
    pub owner: Option<String>,
    /// The agent its alert went to, which hears of the alert and needs no
    /// notice of the comment as well.
    pub by_alert: Option<String>,
    /// How its alert is with the user, when it is with them.
    user_alert: Option<UserAlert>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum UserAlert {
    Announced,
    /// It is in their list, but it counts somewhere muted.
    Silent,
}

impl CommentReaders {
    fn of(delivery: &CommentDelivery) -> Self {
        let told = delivery.agents().into_iter().map(str::to_owned).collect();
        let handed_to = delivery.handed_to().map(str::to_owned);
        let (owner, by_alert) = match delivery.alert_holder {
            Some(_) => (None, handed_to),
            None => (handed_to, None),
        };
        Self {
            told,
            owner,
            by_alert,
            user_alert: UserAlert::of(delivery),
        }
    }

    /// Who has it when the user was not notified. `alert` names what it raised.
    fn instead(&self, alert: &'static str) -> Option<Instead> {
        let holds = |id: &String| Instead::Holds(id.clone(), alert);
        let got = || self.owner.clone().map(Instead::Got);
        let silent = self.user_alert == Some(UserAlert::Silent);
        silent
            .then_some(Instead::UserHolds(alert))
            .or_else(|| self.by_alert.as_ref().map(holds))
            .or_else(got)
    }
}

fn alert_word(raised: Option<&AlertDraft>) -> &'static str {
    if raised.is_some_and(AlertDraft::is_ask) {
        "ask"
    } else {
        "alert"
    }
}

impl UserAlert {
    fn of(delivery: &CommentDelivery) -> Option<Self> {
        let with_user = delivery.alert_holder == Some(AlertHolder::User);
        with_user.then_some(if delivery.alert_announced {
            Self::Announced
        } else {
            Self::Silent
        })
    }
}

/// Everyone one agent comment was sent to.
pub(super) struct CommentAudience {
    user: bool,
    agents: Vec<NotifiedAgent>,
    level: AttentionLevel,
    instead: Option<Instead>,
}

/// Who has what the task's level kept from the user.
enum Instead {
    /// An agent got the comment.
    Got(String),
    /// An agent holds its alert, called by this word.
    Holds(String, &'static str),
    /// The user holds its alert and was not notified.
    UserHolds(&'static str),
}

struct NotifiedAgent {
    id: String,
    said_as: String,
}

impl CommentAudience {
    /// What `comment_task` answers its caller. Notified means the notice was
    /// accepted for delivery, not that anyone has read it.
    pub(super) fn reply(&self) -> Value {
        let agents = self.agents.iter();
        json!({
            "summary": self.summary(),
            "user": self.user,
            "agents": agents
                .map(|agent| json!({ "id": agent.id, "name": agent.said_as }))
                .collect::<Vec<_>>(),
        })
    }

    /// The same for a call that finds its comment already saved.
    pub(super) fn repeated_reply() -> Value {
        json!({ "summary": COMMENT_ALREADY_SAVED })
    }

    /// Forget an agent whose notice was refused.
    pub(super) fn leave_out(&mut self, agent_id: &str) {
        self.agents.retain(|agent| agent.id != agent_id);
    }

    fn summary(&self) -> String {
        if self.user {
            return "The user was notified.".into();
        }
        let why = match self.level {
            AttentionLevel::Alerts => "this task sends them alerts only",
            _ => "this task is muted",
        };
        let not_notified = format!("The user was not notified: {why}.");
        match self.instead() {
            Some(instead) => format!("{not_notified} {instead}"),
            None => not_notified,
        }
    }

    fn instead(&self) -> Option<String> {
        let notified = |id: &String| self.agents.iter().find(|agent| &agent.id == id);
        let instead = self.instead.as_ref().and_then(|instead| match instead {
            Instead::Got(id) => {
                notified(id).map(|agent| format!("{} got the comment instead.", agent.said_as))
            }
            Instead::Holds(id, alert) => {
                notified(id).map(|agent| format!("{} holds its {alert} instead.", agent.said_as))
            }
            Instead::UserHolds(alert) => {
                Some(format!("They hold its {alert}, and nothing announced it."))
            }
        });
        instead.or_else(|| {
            let nobody = self.agents.is_empty();
            nobody.then(|| "No agent was notified either.".into())
        })
    }

    /// `line`, followed by who besides `reader` was told, when anyone was.
    pub(super) fn said_after(&self, line: String, reader: &str) -> String {
        let others = self
            .agents
            .iter()
            .filter(|agent| agent.id != reader)
            .map(|agent| agent.said_as.as_str())
            .collect::<Vec<_>>();
        let user = self.user.then(|| "user notified".to_string());
        let agents =
            (!others.is_empty()).then(|| format!("agents notified: {}", others.join(", ")));
        let notified = user.into_iter().chain(agents).collect::<Vec<_>>();
        if notified.is_empty() {
            return line;
        }
        fill(
            MESSAGE_TASK_COMMENT_ALREADY_NOTIFIED,
            &[("notice", &line), ("notified", &notified.join("; "))],
        )
    }
}

impl AppState {
    /// `trackers`, and whoever is handed the agent's comment in the user's
    /// place.
    pub(super) fn comment_readers(
        &self,
        write: &TaskWrite,
        trackers: Vec<String>,
    ) -> CommentReaders {
        let delivery = write
            .comments
            .first()
            .filter(|comment| comment.author.agent_id().is_some())
            .and_then(|comment| {
                let store = self.tracker_store().ok()?;
                match store.comment_delivery(comment, trackers.clone()) {
                    Ok(delivery) => delivery,
                    Err(error) => {
                        eprintln!("read who hears of {}: {error}", comment.id);
                        None
                    }
                }
            });
        match delivery {
            Some(delivery) => CommentReaders::of(&delivery),
            None => CommentReaders {
                told: trackers,
                ..CommentReaders::default()
            },
        }
    }

    /// The audience of the agent's comment this notice names, when it names
    /// one. `readers` is who the write's notices go to.
    pub(super) fn comment_audience(
        &self,
        write: &TaskWrite,
        notice: &TaskNotice,
        readers: &CommentReaders,
    ) -> Option<CommentAudience> {
        let comment = write
            .comments
            .iter()
            .find(|comment| notice.comment_id.as_ref() == Some(&comment.id))?;
        let author = comment.author.agent_id()?;
        Some(CommentAudience {
            user: write.shows_the_user(comment) || readers.user_alert == Some(UserAlert::Announced),
            agents: self.notified_agents(&readers.told, author),
            level: write.task.level(),
            instead: readers.instead(alert_word(comment.raises.as_deref())),
        })
    }

    /// The agents a notice can reach, each once. Two that go by the same words
    /// carry their ids as well, and so does one that shares the author's.
    fn notified_agents(&self, told: &[String], author: &str) -> Vec<NotifiedAgent> {
        let mut agents: Vec<NotifiedAgent> = Vec::new();
        for id in told.iter().filter(|id| self.a_notice_can_reach(id)) {
            if !agents.iter().any(|agent| &agent.id == id) {
                agents.push(NotifiedAgent {
                    said_as: self.agent_said_as(id),
                    id: id.clone(),
                });
            }
        }
        let mut names = agents
            .iter()
            .map(|agent| agent.said_as.clone())
            .collect::<Vec<_>>();
        names.push(self.agent_said_as(author));
        for agent in &mut agents {
            if names.iter().filter(|name| **name == agent.said_as).count() > 1 {
                agent.said_as = format!("{} ({})", agent.said_as, agent.id);
            }
        }
        agents
    }

    fn agent_said_as(&self, agent_id: &str) -> String {
        let actor = Actor::Agent {
            agent_id: agent_id.to_string(),
        };
        self.actor_words(&actor).to_agent
    }

    /// Whether delivery would accept a notice for this agent. A tracker that
    /// was removed, archived or is recovering is told nothing.
    fn a_notice_can_reach(&self, agent_id: &str) -> bool {
        self.entity_of_agent(agent_id).is_some_and(|entity| {
            self.refuse_archived_entity(&entity).is_ok()
                && self.refuse_run_recovery(&entity).is_ok()
        })
    }
}
