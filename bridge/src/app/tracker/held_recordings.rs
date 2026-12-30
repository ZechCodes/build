//! A recording in a task comment that its agent was not given.
//!
//! The comment is saved before the agent is told, so a recording can fail to
//! reach the agent after the user has moved on. Build says so on the task, once
//! per comment. A held recording stays queued in the conversation it was
//! addressed to and goes out by itself when that agent can take it. One whose
//! handoff nobody confirmed is never sent again by itself.

use super::failures::BuildComment;
use crate::app::runtime::agents::endpoints::AddressedAgent;
use crate::app::transactions::AgentWrite;
use crate::app::AppState;
use crate::harness::installed::{held_recording_refusal, recording_refusal};
use crate::thread::{MessageDeliveryStatus, ThreadMessage};
use crate::voice_message::must_be_heard;

impl AppState {
    /// Say that the voice messages waiting for this agent were not handed
    /// over. One posted in the conversation without a receipt has no task to
    /// say it on, so its message is marked as failed and keeps its files.
    pub(in crate::app) fn tell_held_recordings(&mut self, entity_id: &str, agent_id: &str) {
        for message in self.held_recordings(entity_id, agent_id) {
            let told = if message.task_notice.is_some() {
                self.comment_held_recording(entity_id, agent_id, &message)
            } else {
                self.record_legacy_native_receipt(
                    entity_id,
                    agent_id,
                    &format!("@legacy/{}", message.sequence),
                    MessageDeliveryStatus::Failed,
                )
                .map(|_| ())
            };
            if let Err(error) = told {
                eprintln!("held recording {}: {error}", message.id);
            }
        }
    }

    fn held_recordings(&self, entity_id: &str, agent_id: &str) -> Vec<ThreadMessage> {
        self.freeze_legacy_delivery(entity_id, agent_id)
            .ok()
            .flatten()
            .map(|frozen| frozen.withholding_voice_messages().1)
            .unwrap_or_default()
    }

    fn comment_held_recording(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        message: &ThreadMessage,
    ) -> Result<(), String> {
        let reason = recording_refusal(&self.entity_agents(entity_id)?.turn_choice(agent_id)?);
        self.comment_on_recording(message, "held", |comment| {
            format!(
                "The recording in {comment} hasn\u{2019}t been handed over. {reason} It stays \
                 with your comment. Build will hand it over if you switch this agent to a model \
                 that accepts recordings, so you don\u{2019}t need to comment again."
            )
        })
    }

    /// Say that nobody confirmed receiving a recording. Reads what is stored,
    /// so a restart finds the ones an earlier run left without a word. `None`
    /// looks in every conversation.
    pub(in crate::app) fn tell_unconfirmed_recordings(&mut self, conversation_id: Option<&str>) {
        let stored = self
            .store
            .as_ref()
            .map(|store| store.unconfirmed_task_notices(conversation_id));
        let messages = match stored {
            Some(Ok(messages)) => messages,
            Some(Err(error)) => {
                eprintln!("read unconfirmed recordings: {error}");
                return;
            }
            None => return,
        };
        for message in messages.iter().filter(|message| must_be_heard(message)) {
            let told = self.comment_on_recording(message, "unconfirmed", |comment| {
                format!(
                    "Build can\u{2019}t confirm that the agent received the recording in \
                     {comment}. It may have heard it already, so Build won\u{2019}t send it \
                     again by itself. The recording stays with your comment. If the agent \
                     hasn\u{2019}t answered, send it again in a new comment."
                )
            });
            if let Err(error) = told {
                eprintln!("unconfirmed recording {}: {error}", message.id);
            }
        }
    }

    fn comment_on_recording(
        &mut self,
        message: &ThreadMessage,
        state: &str,
        body: impl FnOnce(&str) -> String,
    ) -> Result<(), String> {
        let (Some(envelope), Some(comment_id)) = (
            message.from_task.as_deref(),
            message
                .task_notice
                .as_deref()
                .and_then(|notice| notice.comment_id.as_deref()),
        ) else {
            return Ok(());
        };
        let (_, task) = self.tracker_task(&envelope.task_id)?;
        let body = body(&format!("#{}/c/{comment_id}", task.number));
        self.comment_once_as_build(
            task,
            BuildComment {
                id: format!("tc-recording-{state}-{comment_id}"),
                body,
            },
        )
    }

    /// Why the agent a user comment is for could not be given a recording.
    /// `None` when it may, or when the comment is for no agent.
    pub(super) fn comment_recording_refusal(&self, write: &super::TaskWrite) -> Option<String> {
        if write.actor != crate::tracker::Actor::User {
            return None;
        }
        let notice = super::notices::notice_of(write, None)?;
        let comment = super::comments::noticed_comment(write, &notice)?;
        let replied = super::comments::reply_source(self, comment);
        let addressee =
            self.comment_addressee(write, replied.as_ref().map(|source| &source.author))?;
        let entity_id = self.entity_of_agent(&addressee.agent_id)?;
        let choice = self
            .entity_agents(&entity_id)
            .and_then(|agents| agents.turn_choice(&addressee.agent_id))
            .ok()?;
        held_recording_refusal(&self.cli_readings, &choice)
    }
}

impl AgentWrite<'_> {
    /// Wake recordings only after the choice has committed. Delivery rechecks
    /// the model against the queued recording before its handoff.
    pub(in crate::app) fn wake_held_recordings(&mut self, entity_id: &str, agent_id: &str) {
        let may_listen = self
            .entity_agents(entity_id)
            .and_then(|agents| agents.turn_choice(agent_id))
            .is_ok_and(|choice| held_recording_refusal(&self.cli_readings, &choice).is_none());
        if !may_listen {
            return;
        }
        // The recording check does not need attachment paths. A nonresident
        // history read goes through AgentWrite so a scoped choice drops the
        // app mutex here as well as during the save.
        let has_recording = self
            .freeze_legacy_input(entity_id, agent_id)
            .ok()
            .flatten()
            .is_some_and(|input| input.payload.messages.iter().any(must_be_heard));
        if !has_recording {
            return;
        }
        match self.held_recording_recipient(entity_id, agent_id) {
            Ok(addressed) => self.enqueue_build_notice(addressed, "task_notice", None),
            Err(error) => eprintln!("wake held recordings {entity_id}/{agent_id}: {error}"),
        }
    }

    fn held_recording_recipient(
        &mut self,
        entity_id: &str,
        agent_id: &str,
    ) -> Result<AddressedAgent, String> {
        if !self.uses_candidate() {
            return self.current_service_agent(entity_id, agent_id);
        }
        self.refuse_archived_entity(entity_id)?;
        self.refuse_run_recovery(entity_id)?;
        let raw = self
            .runs
            .get(entity_id)
            .ok_or("unknown run_id")?
            .worktree
            .path
            .clone();
        let root = self.delivery_root(&raw);
        self.addressed_agent_at_root(entity_id.to_owned(), agent_id.to_owned(), root)
    }
}
