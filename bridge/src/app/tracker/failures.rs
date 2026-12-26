//! A failed harness cannot write its own task handoff. Keep the same task
//! comment and unread channel, without waking that failed holder to read it.

use super::{StoredAnswer, TaskWrite};
use crate::app::AppState;
use crate::tracker::{Actor, Task, TaskComment};

/// Something Build says on a task once. The id names what it is about, so
/// saying it again changes nothing.
pub(super) struct BuildComment {
    pub(super) id: String,
    pub(super) body: String,
}

impl AppState {
    pub(in crate::app) fn comment_terminal_agent_failure(
        &mut self,
        task: Task,
        failure_key: &str,
        body: &str,
    ) -> Result<(), String> {
        self.comment_once_as_build(
            task,
            BuildComment {
                id: format!("tc-agent-failure-{failure_key}"),
                body: body.into(),
            },
        )
    }

    /// Put Build's comment on the task and in the user's unread, unless it is
    /// already there. Wakes no agent.
    pub(super) fn comment_once_as_build(
        &mut self,
        mut task: Task,
        BuildComment { id, body }: BuildComment,
    ) -> Result<(), String> {
        let project = self.tracker_task(&task.id)?.0;
        if self
            .tracker_store()?
            .load_tracker_comment(&id)
            .stored()?
            .is_some()
        {
            return Ok(());
        }
        let now = crate::store::now_rfc3339();
        task.updated_at = now.clone();
        let mut write = TaskWrite::by(Actor::Build, task);
        write.comments.push(TaskComment {
            review_notice: None,
            id,
            task_id: write.task.id.clone(),
            author: Actor::Build,
            body,
            refs: Vec::new(),
            attachments: Vec::new(),
            created_at: now.clone(),
            author_context: None,
            anchor: None,
            reply_to: None,
            reply_quote: None,
            opinion: None,
            mentions_user: false,
            ask_pending: false,
            raises: Some(Box::new(crate::alert::AlertDraft::update())),
        });
        let (saved, _) = self
            .tracker_store()?
            .save_review_task_activity(&write.task, &write.comments, &[], &Actor::Build, None, &now)
            .stored()?;
        write.task = saved;
        self.note_tasks_changed(&project, &write.task.id);
        self.push_task_news(&write);
        Ok(())
    }
}
