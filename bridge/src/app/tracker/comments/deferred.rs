//! Commit anchors resolve immutable Git inputs under the app lock, validate
//! off-lock, then write against the task and review metadata that exist now.
use super::{comment_write, AnchorCommitCheck, CommentMetadata};
use crate::app::git::deferred::{DeferredGitWork, TrackerCommentSettlement};
use crate::app::tracker::tools::DeferredCommentPost;
use crate::app::tracker::{refs, TaskWrite};
use crate::app::transactions::AgentWrite;
use crate::app::VerbReply;
use crate::app::{AppState, DeferredGit, DeferredWork};
use crate::store::TaskSecretRequest;
use crate::tracker::TaskComment;
use serde_json::{json, Value};

pub(in crate::app::tracker) struct DeferredCommentWrite {
    pub project_id: String,
    pub comment: TaskComment,
    pub caller: Option<crate::app::mcp::McpConversationGeneration>,
    /// Captured before Git work; a later revision must refuse an old opinion.
    pub expected_review_version: Option<u64>,
    pub check: AnchorCommitCheck,
    pub post: Option<DeferredCommentPost>,
    pub secret_request: Option<TaskSecretRequest>,
    pub device_files: Option<Value>,
    pub agent_files: crate::app::tracker::AgentFiles,
}

impl DeferredGitWork for DeferredCommentWrite {
    fn filesystem_paths(&self) -> Option<Vec<&std::path::Path>> {
        let dir = &self.check.directory;
        Some(
            [dir.path.as_path(), dir.source_path.as_path()]
                .into_iter()
                .chain(dir.common_git_dir.as_deref())
                .collect(),
        )
    }

    fn tracker_comment(&self) -> Option<TrackerCommentSettlement<'_>> {
        self.secret_request
            .is_none()
            .then_some(TrackerCommentSettlement {
                task_id: &self.comment.task_id,
                caller: self.caller.as_ref(),
                may_notify_parent: self.comment.opinion.is_some(),
                has_files: self.device_files.is_some() || !self.agent_files.is_empty(),
            })
    }

    fn settle_tracker_comment(&self, writer: &mut AgentWrite<'_>) -> Result<Value, String> {
        self.revalidate_caller(writer)?;
        let now = crate::store::now_rfc3339();
        let write = self.revalidate_write(writer, &now)?;
        let answer = writer.commit_reserved_comment(&self.project_id, write, &now)?;
        match &self.post {
            Some(post) => writer.finish_reserved_deferred_comment_post(post, answer),
            None => Ok(answer),
        }
    }

    fn run(&self, _: &Value) -> Result<Value, String> {
        crate::reviews::read::validate_commit(&self.check.directory, &self.check.commit)?;
        Ok(Value::Null)
    }

    fn invalidate(&self, _: &mut AppState) {}

    fn settle(&self, app: &mut AppState, _: Value) -> Result<crate::app::VerbReply, String> {
        self.revalidate_caller(app)?;
        if let Some(request) = &self.secret_request {
            app.recheck_task_secret_caller(request)?;
            if let Some(reply) = app.replay_secret_comment(request)? {
                return Ok(reply.into());
            }
        }
        let now = crate::store::now_rfc3339();
        let write = self.revalidate_write(app, &now)?;
        let answer = app.commit_comment_write(
            &self.project_id,
            write,
            &now,
            self.secret_request.as_ref(),
            self.device_files.as_ref(),
            &self.agent_files,
        )?;
        match &self.post {
            Some(post) => app
                .finish_deferred_comment_post(post, answer)
                .map(Into::into),
            None => Ok(answer.into()),
        }
    }
}

impl DeferredCommentWrite {
    fn revalidate_caller(&self, app: &AppState) -> Result<(), String> {
        if let Some(caller) = &self.caller {
            caller.guard(app)?;
            app.refuse_archived_entity(&caller.entity_id)?;
            app.refuse_run_recovery(&caller.entity_id)?;
        }
        if let Some(post) = &self.post {
            app.validate_deferred_comment_caller(post, &self.comment.task_id)?;
        }
        Ok(())
    }

    fn revalidate_write(&self, app: &mut AppState, now: &str) -> Result<TaskWrite, String> {
        let (project_id, task) = app.tracker_task(&self.comment.task_id)?;
        if project_id != self.project_id {
            return Err(format!("unknown task_id: {}", self.comment.task_id));
        }
        task.require_commentable()?;
        self.revalidate_metadata(app)?;
        refs::fenced_refs(
            &json!({"refs": self.comment.refs}),
            &task,
            &app.task_checkout_ids(&task),
        )?;
        let mut comment = self.comment.clone();
        comment.created_at = now.into();
        Ok(comment_write(task, comment, self.expected_review_version))
    }

    fn revalidate_metadata(&self, app: &AppState) -> Result<(), String> {
        let metadata = CommentMetadata::from_params(
            app,
            &self.comment.task_id,
            &json!({
                "anchor":self.comment.anchor,
                "reply_to":self.comment.reply_to,
                "opinion":self.comment.opinion,
            }),
        )?;
        // Snapshot directories are immutable. Check identity again so removal
        // or replacement during validation cannot authorize another range.
        if metadata.commit_check.as_ref() != Some(&self.check) {
            return Err(crate::api::v1::reviews::errors::encode(
                "conflict",
                "The anchored revision changed during validation",
                json!({"task_id":self.comment.task_id}),
            ));
        }
        Ok(())
    }
}

impl AppState {
    pub(in crate::app::tracker) fn defer_task_comment(
        &mut self,
        write: DeferredCommentWrite,
    ) -> Result<VerbReply, String> {
        let work = DeferredWork::Git(Box::new(DeferredGit {
            call: Box::new(write),
            params: Value::Null,
            invalidates: false,
            registry_change: false,
            #[cfg(test)]
            gate: None,
        }));
        Ok(VerbReply::deferred(work))
    }
}
