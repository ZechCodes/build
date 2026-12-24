//! Who else was told of an agent's comment (#408).
//!
//! An agent's comment reaches every other tracker, and the user when it
//! mentions them or they watch the task. Each notice names the rest of that
//! audience, so no reader passes the comment on to somebody who has it.
//!
//! Only the WORDS change. The audience is read from the recipients already
//! chosen for this write, and nobody is told because of it.

use super::TaskWrite;
use crate::app::AppState;
use crate::templates::{fill, MESSAGE_TASK_COMMENT_ALREADY_NOTIFIED};
use crate::thread::TaskNotice;
use crate::tracker::{Actor, TaskComment};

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
            user: self.user_is_told_of(comment, write),
            agents: self.notified_agents(told, author),
        })
    }

    /// Whether the user is told of this comment: it mentions them, they watch
    /// the task, or its `notify_user` is about to start them watching it. The
    /// notices go out before that watch is written, so the flag is read here.
    fn user_is_told_of(&self, comment: &TaskComment, write: &TaskWrite) -> bool {
        comment.mentions_user
            || write.reaches_a_watching_user()
            || (comment.notifies_user && self.notifying_watches_the_task(&write.task))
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
