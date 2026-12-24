//! Who else was told of an agent's comment (#408).
//!
//! An agent's comment reaches every other tracker, and the user when the
//! task's level lets it through: any comment at `messages`, one that carries
//! an alert at `alerts`, none at `muted`. Each notice names the rest of that
//! audience, so no reader passes the comment on to somebody who has it.
//!
//! What the level keeps from the user goes to the task's owner instead, which
//! is then one of that audience. Otherwise only the WORDS change: the audience
//! is read from the recipients already chosen for this write.

use super::TaskWrite;
use crate::alert::CommentDelivery;
use crate::app::AppState;
use crate::templates::{fill, MESSAGE_TASK_COMMENT_ALREADY_NOTIFIED};
use crate::thread::TaskNotice;
use crate::tracker::Actor;

/// The agents one write's notices are for.
#[derive(Default)]
pub(super) struct CommentReaders {
    pub told: Vec<String>,
    /// Told because the task's level keeps the comment from the user.
    pub owner: Option<String>,
    /// The agent its alert went to, which hears of the alert and needs no
    /// notice of the comment as well.
    pub by_alert: Option<String>,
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
        }
    }
}

/// Everyone one agent comment was sent to.
pub(super) struct CommentAudience {
    user: bool,
    agents: Vec<NotifiedAgent>,
}

struct NotifiedAgent {
    id: String,
    said_as: String,
}

impl CommentAudience {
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
    /// one. `told` is who the write's notices go to.
    pub(super) fn comment_audience(
        &self,
        write: &TaskWrite,
        notice: &TaskNotice,
        told: &[String],
    ) -> Option<CommentAudience> {
        let comment = write
            .comments
            .iter()
            .find(|comment| notice.comment_id.as_ref() == Some(&comment.id))?;
        let author = comment.author.agent_id()?;
        Some(CommentAudience {
            user: write.shows_the_user(comment),
            agents: self.notified_agents(told, author),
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
