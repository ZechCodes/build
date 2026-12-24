//! Tells an agent what one it owns posted, when the level keeps the post from
//! the user or the post says its author is blocked.

use super::courier::{Due, Outcome};
use crate::agent_message::MessageKind;
use crate::alert::AlertNoticeReceipt;
use crate::app::transactions::AgentWrite;
use crate::store::{HandedPost, Store, StoreError};
use crate::templates::{fill, MESSAGE_REROUTED_BLOCKED, MESSAGE_REROUTED_MESSAGE};
use crate::tracker::Actor;

pub(super) struct OwnerNews(pub HandedPost);

impl Due for OwnerNews {
    fn agent_id(&self) -> &str {
        &self.0.owner_id
    }

    fn project_id(&self) -> &str {
        &self.0.project_id
    }

    /// The store finds the post another owner once it sees this one is gone.
    fn undeliverable(&self, _store: &Store) -> Result<Outcome, StoreError> {
        Ok(Outcome::Held)
    }

    fn post(&self, write: &mut AgentWrite<'_>, entity: &str) -> Result<(), String> {
        let author = Actor::Agent {
            agent_id: self.0.author_id.clone(),
        };
        let sender = write.actor_words(&author).to_agent;
        let template = match self.0.blocked {
            true => MESSAGE_REROUTED_BLOCKED,
            false => MESSAGE_REROUTED_MESSAGE,
        };
        let body = fill(template, &[("sender", &sender), ("body", &self.0.body)]);
        let kind = ("alert", Some(MessageKind::AlertsHeld));
        write.write_build_notice(entity, self.agent_id(), kind, |thread, now| {
            thread.post_user_from_build(body, now);
            thread.settle_alert_notices(vec![AlertNoticeReceipt::Post { seq: self.0.seq }]);
        })
    }
}
