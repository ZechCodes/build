//! Who hears of an agent's comment that the task's level keeps from the user.

use super::super::{Store, StoreError};
use super::raising::comment_alert_id;
use super::{load, venue, AlertRow};
use crate::alert::{AlertHolder, AlertState, AttentionLevel, CommentDelivery};
use crate::tracker::TaskComment;

impl Store {
    /// The agent a comment on this task would be handed to, if the level keeps
    /// it from the user. Nobody until agents can be handed anything.
    pub(crate) fn comment_owner(&self, task_id: &str) -> Result<Option<String>, StoreError> {
        self.with_read(|read| {
            if !self.writer.alerts.rerouting() {
                return Ok(None);
            }
            let venue = venue::venue_of(read.connection(), task_id)?;
            Ok(venue
                .filter(|venue| venue.level != AttentionLevel::Messages)
                .and_then(|venue| venue.owner))
        })?
    }

    /// Who a stored comment goes to, given the agents told at any level.
    /// `None` when its task is gone, or nothing can be handed on.
    pub(crate) fn comment_delivery(
        &self,
        comment: &TaskComment,
        audience: Vec<String>,
    ) -> Result<Option<CommentDelivery>, StoreError> {
        self.with_read(|read| {
            if !self.writer.alerts.rerouting() {
                return Ok(None);
            }
            let connection = read.connection();
            let Some(task) = venue::venue_of(connection, &comment.task_id)? else {
                return Ok(None);
            };
            let row = load(connection, &comment_alert_id(&comment.id))?;
            let alert_announced = row.as_ref().is_some_and(AlertRow::announced_to_the_user);
            let alert_holder = match row.map(|row| row.alert) {
                Some(alert) if alert.state == AlertState::Open => Some(alert.holder),
                // One that has ended is with nobody, and is still no plain comment.
                Some(_) => Some(AlertHolder::User),
                None => comment.raises_an_alert().then_some(AlertHolder::User),
            };
            Ok(Some(CommentDelivery {
                task,
                author: comment.author.clone(),
                audience,
                alert_holder,
                alert_announced,
            }))
        })?
    }
}

impl AlertRow {
    /// Open, with the user, and counted where they are not muted.
    fn announced_to_the_user(&self) -> bool {
        let unmuted = self.context.basis.is_some_and(|basis| !basis.muted);
        unmuted && self.alert.state == AlertState::Open && self.alert.holder == AlertHolder::User
    }
}
