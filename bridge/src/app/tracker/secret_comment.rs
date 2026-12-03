//! Reference-bearing comments share the ordinary tracker writer and the task claim receipt.
use super::secret_receipts::{claim_descriptors, task_secret_store_message};
use super::TaskWrite;
use crate::api::{
    v1::{
        tasks::{refine, TasksCommentParams},
        WireParams,
    },
    ApiError,
};
use crate::app::AppState;
use crate::execution::CallContext;
use crate::store::task_secret_receipts::{ObservedTaskActivity, TaskSecretMutation};
use crate::store::{
    ReadTransaction, StoreError, TaskSecretAcceptance, TaskSecretMethod, TaskSecretRequest,
};
use crate::tracker::TaskComment;
use serde_json::{json, Value};

impl AppState {
    pub(crate) fn tasks_comment_with_secrets(
        &mut self,
        context: Option<&CallContext>,
        params: TasksCommentParams,
    ) -> Result<Value, ApiError> {
        let caller = context.ok_or_else(|| ApiError::unavailable("unauthorized"))?;
        let params = params.wire();
        let request =
            self.prepare_task_secret_write(caller, TaskSecretMethod::Comment, params.clone())?;
        if let Some(reply) = self
            .replay_secret_comment(&request)
            .map_err(ApiError::classify)?
        {
            return Ok(reply);
        }
        self.write_user_comment(&params, Some(request))
            .map_err(|error| refine(ApiError::classify(error)))
    }

    pub(super) fn replay_secret_comment(
        &self,
        request: &TaskSecretRequest,
    ) -> Result<Option<Value>, String> {
        self.tracker_store()?
            .task_secret_reader()
            .and_then(|mut reader| {
                reader.read(|snapshot| {
                    snapshot
                        .replay_task_secret_write(request)?
                        .map(|acceptance| self.replay_comment_reply(request, snapshot, acceptance))
                        .transpose()
                })?
            })
            .map_err(task_secret_store_message)
    }

    fn replay_comment_reply(
        &self,
        request: &TaskSecretRequest,
        snapshot: &ReadTransaction<'_>,
        acceptance: TaskSecretAcceptance,
    ) -> Result<Value, StoreError> {
        let task = snapshot
            .load_tracker_task_bounded(&acceptance.task_id)?
            .ok_or(StoreError::TaskSecretUnavailable)?;
        let id = acceptance
            .comment_id
            .as_deref()
            .ok_or(StoreError::TaskSecretUnavailable)?;
        let comment = snapshot
            .load_tracker_comment(id)?
            .filter(|comment| comment.task_id == task.id)
            .ok_or(StoreError::TaskSecretUnavailable)?;
        let observation = snapshot.tracker_task_observation(task)?;
        let task = self.observed_task_json(request.project_id(), &observation);
        let mut reply = json!({"task":task, "comment":comment});
        reply["comment"]["secrets"] = json!(acceptance.secrets);
        Ok(reply)
    }

    pub(super) fn commit_comment_write(
        &mut self,
        project_id: &str,
        write: TaskWrite,
        now: &str,
        request: Option<&TaskSecretRequest>,
    ) -> Result<Value, String> {
        let comment = json!(&write.comments[0]);
        let Some(request) = request else {
            let mut reply = self.commit_task_write(project_id, write, now)?;
            reply["comment"] = comment;
            return Ok(reply);
        };
        self.commit_secret_comment(write, now, request, comment)
    }

    fn commit_secret_comment(
        &mut self,
        mut write: TaskWrite,
        now: &str,
        request: &TaskSecretRequest,
        comment_json: Value,
    ) -> Result<Value, String> {
        self.prepare_task_write(&mut write, now)?;
        let mut records = Vec::new();
        let result = self
            .tracker_store()?
            .save_review_task_activity_with_receipt(
                Some(request),
                |snapshot| {
                    recheck_reply(snapshot, &write.comments[0])?;
                    Ok(ObservedTaskActivity {
                        task: std::borrow::Cow::Borrowed(&write.task),
                        comments: write.comments.as_slice().into(),
                        events: write.events.as_slice().into(),
                        actor: &write.actor,
                        expected_review_version: write.expected_review_version,
                        now,
                    })
                },
                |tx, task, comment| {
                    let comment = comment.ok_or(StoreError::TaskSecretInvalid)?;
                    records = request.claim_comment(tx, task, comment)?;
                    claim_descriptors(&records)
                },
            )
            .map_err(task_secret_store_message)?;
        let TaskSecretMutation::Applied {
            observed: (observation, events),
            acceptance,
        } = result
        else {
            return self
                .replay_secret_comment(request)?
                .ok_or_else(|| task_secret_store_message(StoreError::TaskSecretUnavailable));
        };
        let accepted = acceptance.expect("secret-bearing comment has a receipt");
        let mut reply = self.finish_task_write(request.project_id(), write, observation, events);
        reply["comment"] = comment_json;
        reply["comment"]["secrets"] = json!(accepted.secrets);
        self.publish_task_secret_claims(request.project_id(), records);
        Ok(reply)
    }
}

fn recheck_reply(snapshot: &ReadTransaction<'_>, comment: &TaskComment) -> Result<(), StoreError> {
    if let Some(id) = &comment.reply_to {
        snapshot
            .load_tracker_comment(id)?
            .filter(|reply| reply.task_id == comment.task_id)
            .ok_or(StoreError::TaskSecretUnavailable)?;
    }
    Ok(())
}
