//! Reference-bearing comments share the ordinary tracker writer and the task claim receipt.
use super::comment_audience::CommentAudience;
use super::secret_receipts::{claim_descriptors, task_secret_store_message};
use super::TaskWrite;
use crate::api::{
    v1::{
        tasks::{refine, TasksCommentParams},
        WireParams,
    },
    ApiError,
};
use crate::app::conversations::AttachmentAuthor;
use crate::app::transactions::AgentWrite;
use crate::app::AppState;
use crate::app::VerbReply;
use crate::execution::CallContext;
use crate::store::task_secret_receipts::{ObservedTaskActivity, TaskSecretMutation};
use crate::store::{
    ReadTransaction, StoreError, TaskSecretAcceptance, TaskSecretMethod, TaskSecretRequest,
};
use crate::tracker::{Actor, Task, TaskComment};
use serde_json::{json, Value};

impl AppState {
    pub(crate) fn tasks_comment_with_secrets(
        &mut self,
        context: Option<&CallContext>,
        params: TasksCommentParams,
    ) -> Result<VerbReply, ApiError> {
        let caller = context.ok_or_else(|| ApiError::unavailable("unauthorized"))?;
        let params = params.wire();
        let request =
            self.prepare_task_secret_write(caller, TaskSecretMethod::Comment, params.clone())?;
        if let Some(reply) = self
            .replay_secret_comment(&request)
            .map_err(ApiError::classify)?
        {
            return Ok(reply.into());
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
        let advisory = is_advisory_opinion(&comment, &task);
        let observation = snapshot.tracker_task_observation(task)?;
        let task = self.observed_task_json(request.project_id(), &observation);
        let mut reply = json!({"task":task, "comment":comment});
        if comment.author.agent_id().is_some() {
            reply["already_notified"] = CommentAudience::repeated_reply();
        } else if let Some(readers) = snapshot.comment_readers(&[id])?.get(id) {
            reply["comment"]["readers"] = json!(readers);
        }
        reply["comment"]["secrets"] = json!(acceptance.secrets);
        Ok(with_opinion_guidance(reply, advisory))
    }

    // Freeze the displayed name in this comment's audience only. The task
    // identity must remain free to follow later project renames.
    fn comment_coordinator(&self, project: &str) -> Option<(String, String)> {
        let owner = self.project_snapshot_conversation_run(project)?;
        let agent = self.project_pin(&owner)?;
        Some((agent.to_owned(), self.agent_name(&owner, agent)?))
    }

    pub(super) fn commit_comment_write(
        &mut self,
        project_id: &str,
        mut write: TaskWrite,
        now: &str,
        request: Option<&TaskSecretRequest>,
        device_files: Option<&Value>,
        agent_files: &super::AgentFiles,
    ) -> Result<Value, String> {
        #[cfg(test)]
        if !agent_files.is_empty() {
            super::between_check_and_copy::run();
        }
        self.prepare_task_write(&mut write, now)?;
        // The comment is still in the composer, recording and all.
        let unheard = self.comment_recording_refusal(&write);
        let mut records = Vec::new();
        let result = self
            .tracker_store()?
            .save_review_task_activity_with_receipt(
                request,
                |snapshot| {
                    let mut comments = std::borrow::Cow::Borrowed(write.comments.as_slice());
                    recheck_reply(snapshot, &comments[0])?;
                    if device_files.is_some() || !agent_files.is_empty() {
                        recheck_attachment_task(snapshot, &write.task)?;
                        let files = match device_files {
                            Some(params) => {
                                self.parse_task_attachments(params, AttachmentAuthor::User)
                            }
                            None => agent_files.publish(self),
                        }
                        .map_err(StoreError::TaskEditRejected)?;
                        refuse_unheard(&files, unheard)?;
                        comments.to_mut()[0].attachments = files;
                    }
                    Ok(ObservedTaskActivity {
                        task: std::borrow::Cow::Borrowed(&write.task),
                        comments,
                        coordinator: self.comment_coordinator(project_id),
                        events: write.events.as_slice().into(),
                        actor: &write.actor,
                        expected_review_version: write.expected_review_version,
                        now,
                    })
                },
                |tx, task, comment| {
                    let comment = comment.ok_or(StoreError::TaskSecretInvalid)?;
                    let request = request.ok_or(StoreError::TaskSecretInvalid)?;
                    records = request.claim_comment(tx, task, comment)?;
                    claim_descriptors(&records)
                },
            )
            .map_err(|error| match request {
                Some(_) => task_secret_store_message(error),
                None => error.to_string(),
            })?;
        let TaskSecretMutation::Applied {
            observed: (observation, events),
            acceptance,
        } = result
        else {
            let request = request.expect("comment replay requires a receipt request");
            return self
                .replay_secret_comment(request)?
                .ok_or_else(|| task_secret_store_message(StoreError::TaskSecretUnavailable));
        };
        let (comment, advisory) = apply_saved_comment(&mut write, &observation);
        let (mut reply, audience) =
            self.finish_comment_write(project_id, write, observation, events);
        if let Some(audience) = audience {
            reply["already_notified"] = audience.reply();
        }
        reply["comment"] = comment;
        if let Some(accepted) = acceptance {
            reply["comment"]["secrets"] = json!(accepted.secrets);
            self.publish_task_secret_claims(project_id, records);
        }
        Ok(with_opinion_guidance(reply, advisory))
    }
}

impl AgentWrite<'_> {
    pub(super) fn commit_reserved_comment(
        &mut self,
        project: &str,
        mut write: TaskWrite,
        now: &str,
    ) -> Result<Value, String> {
        self.prepare_task_write(&mut write, now)?;
        let coordinator = self.comment_coordinator(project);
        let result = self
            .with_store(|store| {
                store.save_review_task_activity_with_receipt(
                    None,
                    |snapshot| {
                        recheck_reply(snapshot, &write.comments[0])?;
                        Ok(ObservedTaskActivity {
                            task: std::borrow::Cow::Borrowed(&write.task),
                            comments: write.comments.as_slice().into(),
                            coordinator,
                            events: write.events.as_slice().into(),
                            actor: &write.actor,
                            expected_review_version: write.expected_review_version,
                            now,
                        })
                    },
                    |_, _, _| unreachable!("ordinary comments have no secret bindings"),
                )
            })
            .ok_or("tasks need a durable store")?
            .map_err(|error| error.to_string())?;
        let TaskSecretMutation::Applied {
            observed: (observation, events),
            ..
        } = result
        else {
            unreachable!("ordinary comments have no secret receipt to replay");
        };
        let (comment, advisory) = apply_saved_comment(&mut write, &observation);
        write.apply_publication(&observation, events);
        let audience = self.publish_mcp_task_write(project, &write, &observation);
        let task = self.observed_task_json(project, &observation.current);
        let mut reply = json!({"task": task, "comment": comment});
        if let Some(audience) = audience {
            reply["already_notified"] = audience.reply();
        }
        Ok(with_opinion_guidance(reply, advisory))
    }

    fn publish_mcp_task_write(
        &mut self,
        project: &str,
        write: &TaskWrite,
        observation: &crate::store::TrackerTaskPublication,
    ) -> Option<CommentAudience> {
        let review_workspace = observation
            .current
            .review
            .as_ref()
            .filter(|summary| self.install_workspace_review_parent(summary));
        self.publish_task_action_reserved(project, write, observation);
        self.invalidate_task_parents(project, write);
        if let Some(summary) = review_workspace {
            self.changes
                .note_kind(&summary.workspace_id, crate::changes::Kind::State);
            self.changes
                .note_board_lists(crate::changes::BoardLists::WORKSPACES);
        }
        if write.finishes_a_workspace_task() {
            self.nudge_workspace_reclaim();
        }
        let audience = self.notify_scoped_trackers(project, write);
        self.tell_parent_when_required_done_reserved(write);
        self.push_task_news(write);
        audience
    }

    pub(super) fn commit_mcp_task_write(
        &mut self,
        project: &str,
        mut write: TaskWrite,
        now: &str,
    ) -> Result<Value, String> {
        if !self.uses_candidate() {
            return self.commit_task_write(project, write, now);
        }
        self.prepare_task_write(&mut write, now)?;
        let (observation, events) = self
            .with_store(|store| {
                store.save_review_task_activity_observed(
                    &write.task,
                    &write.comments,
                    &write.events,
                    &write.actor,
                    write.expected_review_version,
                    now,
                )
            })
            .ok_or("tasks need a durable store")?
            .map_err(|error| error.to_string())?;
        write.apply_publication(&observation, events);
        self.publish_mcp_task_write(project, &write, &observation);
        Ok(json!({"task": self.observed_task_json(project, &observation.current)}))
    }
}

fn apply_saved_comment(
    write: &mut TaskWrite,
    observation: &crate::store::TrackerTaskPublication,
) -> (Value, bool) {
    let saved = observation
        .current
        .timeline
        .iter()
        .find_map(|entry| match entry {
            crate::tracker::TimelineEntry::Comment(comment)
                if comment.id == write.comments[0].id =>
            {
                Some(comment)
            }
            _ => None,
        })
        .expect("accepted comment appears in the observed timeline");
    let advisory = is_advisory_opinion(saved, &observation.current.task);
    // The alert is absent from the saved record but still routes its notice.
    let raises = write.comments[0].raises.take();
    write.comments[0] = TaskComment {
        raises,
        ..saved.clone()
    };
    let mut comment = json!(saved);
    if let Some(readers) = observation.current.posted_comment_readers.get(&saved.id) {
        comment["readers"] = json!(readers);
    }
    (comment, advisory)
}

/// A voice message is not saved for an agent that could not be given it.
fn refuse_unheard(
    files: &[crate::thread::MessageAttachment],
    refusal: Option<String>,
) -> Result<(), StoreError> {
    match refusal {
        Some(why) if files.iter().any(crate::voice_message::is_voice_message) => {
            Err(StoreError::TaskEditRejected(why))
        }
        _ => Ok(()),
    }
}

fn is_advisory_opinion(comment: &TaskComment, task: &Task) -> bool {
    comment.opinion.is_some()
        && matches!(comment.author, Actor::Agent { .. })
        && !crate::reviews::lifecycle::is_deciding_reviewer(&comment.author, task.assignee.as_ref())
}

fn with_opinion_guidance(mut reply: Value, advisory: bool) -> Value {
    if advisory && reply["task"]["review_summary"].is_object() {
        reply["guidance"] = json!(
            "Your opinion was saved as advisory. Use assign_task to become the review task's assignee \
             so your latest verdict on the current revision counts."
        );
    }
    reply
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

fn recheck_attachment_task(
    snapshot: &ReadTransaction<'_>,
    prepared: &Task,
) -> Result<(), StoreError> {
    let current = snapshot
        .load_tracker_task_bounded(&prepared.id)?
        .ok_or(StoreError::TaskSecretUnavailable)?;
    current
        .require_commentable()
        .map_err(StoreError::TaskTerminal)?;
    if current.row_version != prepared.row_version {
        return Err(StoreError::TaskRowChanged {
            task_id: prepared.id.clone(),
        });
    }
    Ok(())
}
