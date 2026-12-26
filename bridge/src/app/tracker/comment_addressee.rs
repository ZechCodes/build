//! Who a user comment is for (Sub-tasks Plan 3.7).
//!
//! Zech, 2026-11-30: "if there's an assigned agent only it gets the full
//! notification with all other watching agents being notified that there's a
//! new comment that isn't directed to them."
//!
//! The user's comment on a task an agent holds is that agent's to answer. A
//! `reply_to` naming a comment a tracker wrote makes it that tracker's. With no
//! agent holding the task there is nobody to answer for the others, so every
//! tracker keeps the full notice, and an agent's comment is unchanged. A
//! holder that stopped tracking hears nothing, so it cannot be the one the
//! others are told the comment is for.
//!
//! Only the WORDS differ per recipient. Who is told, the actor exclusion and
//! the session-generation check stay in `notify_trackers` and
//! `post_from_build_and_wake`.

use super::TaskWrite;
use crate::app::AppState;
use crate::tracker::Actor;

/// The one agent a user comment is for, and how the others are told its name.
pub(in crate::app) struct CommentAddressee {
    pub(in crate::app) agent_id: String,
    pub(in crate::app) said_as: String,
}

impl AppState {
    /// The agent this write's user comment is for, when one is.
    pub(super) fn comment_addressee(
        &self,
        write: &TaskWrite,
        replied_author: Option<&Actor>,
    ) -> Option<CommentAddressee> {
        if write.actor != Actor::User {
            return None;
        }
        let holder = write
            .task
            .assignee
            .as_ref()?
            .agent_id()
            .filter(|holder| write.task.trackers.iter().any(|tracker| tracker == holder))?;
        let agent_id = replied_author
            .and_then(Actor::agent_id)
            .filter(|author| write.task.trackers.iter().any(|tracker| tracker == author))
            .unwrap_or(holder)
            .to_string();
        let said_as = self.actor_words(&Actor::Agent {
            agent_id: agent_id.clone(),
        });
        Some(CommentAddressee {
            agent_id,
            said_as: said_as.to_agent,
        })
    }
}
