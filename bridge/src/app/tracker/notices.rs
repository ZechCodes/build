//! Telling the agents watching a task that it moved (spec: Tasks →
//! Tracking).
//!
//! What tracking is FOR. A change to a tracked task puts one message on each
//! tracker's conversation and starts its turn, so an agent collaborating on a
//! task neither polls for it nor has to stay awake.
//!
//! The turn waits out a short settle window first (#67). Every turn re-reads
//! the agent's whole context, so a burst of changes wakes it once: each line is
//! on the thread the moment it happens, and one turn carries them all.
//!
//! Three rules hold the whole thing up, and each is a test:
//!
//! 1. **Never to the actor.** An agent woken to be told what it just did would
//!    answer its own message, and two agents tracking each other's tasks would
//!    do it forever.
//! 2. **One notice per write**, however many events the write carried. A call
//!    that relabels and moves is one thing that happened to the task, and two
//!    messages about it would be two interruptions for one change.
//! 3. **Quiet about its own failure.** The change succeeded and is durable
//!    before any of this runs; a conversation that could not be written must
//!    not turn a landed change into a refused one.

use super::comment_addressee::CommentAddressee;
use super::comment_audience::CommentAudience;
use super::comments::{noticed_comment, reply_source};
use super::TaskWrite;
use crate::app::runtime::agents::endpoints::AddressedAgent;
use crate::app::transactions::AgentWrite;
use crate::app::{AppState, PendingAgentTurn, TurnText};
use crate::store::ToldAs;
use crate::templates::{
    fill, MESSAGE_TASK_CHANGED, MESSAGE_TASK_COMMENT, MESSAGE_TASK_COMMENT_NOT_FOR_YOU,
    MESSAGE_TASK_COMMENT_ON_YOURS, MESSAGE_TASK_COMMENT_QUOTE,
};
use crate::thread::{MessageAttachment, NoticeWake, TaskEnvelope, TaskNotice};
use crate::tracker::{Actor, Task, TaskComment, TaskEvent, TaskEventKind, FINISHED_UNTRACK};

pub(super) struct TrackerNotices {
    pub(super) envelope: TaskEnvelope,
    pub(super) notice: TaskNotice,
    pub(super) recipients: Vec<NoticeRecipient>,
    /// Everyone told, when the write is an agent's comment.
    pub(super) audience: Option<CommentAudience>,
}

/// One agent told of a write.
#[derive(Clone)]
pub(super) struct NoticeRecipient {
    pub(super) agent_id: String,
    pub(super) words: NoticeWords,
    pub(super) told_as: ToldAs,
}

/// What one recipient is told: a line, and the recordings of a comment that is
/// theirs to answer. A recording is the comment's words, and the line only
/// names the comment, so an agent that can listen is handed the sound itself.
#[derive(Clone)]
pub(super) struct NoticeWords {
    line: String,
    recordings: Vec<MessageAttachment>,
    quoted: Option<(String, std::ops::Range<usize>)>,
    resume_workspace: bool,
}

#[cfg(test)]
struct TrackerNoticeSaveProbe {
    recipient: String,
    before_save: Box<dyn FnOnce()>,
}

#[cfg(test)]
thread_local! {
    static TRACKER_NOTICE_SAVE: std::cell::RefCell<Option<TrackerNoticeSaveProbe>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn probe_tracker_notice_save(recipient: &str) {
    let probe = TRACKER_NOTICE_SAVE.with_borrow_mut(|slot| {
        if slot
            .as_ref()
            .is_some_and(|probe| probe.recipient == recipient)
        {
            slot.take()
        } else {
            None
        }
    });
    if let Some(probe) = probe {
        (probe.before_save)();
    }
}

impl AppState {
    #[cfg(test)]
    pub(in crate::app) fn before_tracker_notice_save_for_test(
        &self,
        recipient: &str,
        before_save: impl FnOnce() + 'static,
    ) {
        TRACKER_NOTICE_SAVE.with(|slot| {
            slot.replace(Some(TrackerNoticeSaveProbe {
                recipient: recipient.to_string(),
                before_save: Box::new(before_save),
            }))
        });
    }

    /// A service accepting new work under the app lock addresses the current
    /// generation. Observations carried across an unlocked stage must retain
    /// their original generation instead.
    pub(in crate::app) fn current_service_agent(
        &mut self,
        entity_id: &str,
        agent_id: &str,
    ) -> Result<AddressedAgent, String> {
        self.refuse_archived_entity(entity_id)?;
        self.refuse_run_recovery(entity_id)?;
        let mut params = self.current_thread_params(&serde_json::json!({
            "entity_id": entity_id, "agent_id": agent_id,
        }))?;
        params["id"] = entity_id.into();
        self.addressed_agent(&params)
    }

    /// Tell everyone watching, except whoever did it. Answers who was told of
    /// an agent's comment.
    pub(super) fn notify_trackers(
        &mut self,
        project: &str,
        write: &TaskWrite,
    ) -> Option<CommentAudience> {
        AgentWrite::inline(self).notify_scoped_trackers(project, write)
    }
}

impl AgentWrite<'_> {
    pub(super) fn notify_scoped_trackers(
        &mut self,
        project: &str,
        write: &TaskWrite,
    ) -> Option<CommentAudience> {
        let mut notices = self.prepare_tracker_notices(write)?;
        super::scoped::defer_inline_notices(self, project, write, &mut notices);
        for NoticeRecipient {
            agent_id, words, ..
        } in notices.recipients
        {
            let delivered = self
                .entity_of_agent(&agent_id)
                .ok_or_else(|| format!("unknown agent_id: {agent_id}"))
                .and_then(|entity| {
                    self.deliver_tracker_notice(
                        &entity,
                        &agent_id,
                        notices.envelope.clone(),
                        notices.notice.clone(),
                        words,
                    )
                });
            if let Err(why) = delivered {
                eprintln!("notify {agent_id} about task #{}: {why}", write.task.number);
                if let Some(audience) = &mut notices.audience {
                    audience.leave_out(&agent_id);
                }
            }
        }
        notices.audience
    }
}

impl AppState {
    fn notice_assignee(
        &self,
        task: &Task,
        notice: &TaskNotice,
    ) -> Option<crate::tracker::TaskAgentIdentity> {
        let assignee = notice.assignee.as_ref()?;
        if let Some(id) = assignee.agent_id() {
            return task.identities.get(id).cloned();
        }
        if !matches!(assignee, crate::tracker::Assignee::ProjectAgent) {
            return None;
        }
        let project = self.project_by_key(&task.project_path)?;
        let owner = self.project_snapshot_conversation_run(&project.id)?;
        let pin = self.project_pin(&owner)?;
        let mut identity = self.live_task_identity(pin)?;
        identity.name = self.agent_name(&owner, pin);
        Some(identity)
    }

    pub(super) fn prepare_tracker_notices(&self, write: &TaskWrite) -> Option<TrackerNotices> {
        let mut readers = self.comment_readers(write, trackers_to_tell(write));
        self.suppress_author_verdict_notice(write, &mut readers.told);
        if write.comments.is_empty() {
            match self.pending_task_delivery_holder(&write.task) {
                Ok(Some(holder)) => readers.told.retain(|tracker| tracker != &holder),
                Ok(None) => {}
                Err(error) => {
                    eprintln!("read pending task holder: {error}");
                    return None;
                }
            }
        }
        // A comment nobody else hears still answers its author.
        if readers.told.is_empty() && write.comments.is_empty() {
            return None;
        }
        let called = self.agent_display_name(&write.actor);
        let mut notice = notice_of(write, called)?;
        notice.actor.identity = write
            .actor
            .agent_id()
            .and_then(|id| write.task.identities.get(id))
            .cloned();
        notice.assignee_identity = self.notice_assignee(&write.task, &notice);
        let who = self.actor_words(&write.actor);
        let envelope = notice_envelope(&write.task);
        let holder = write
            .task
            .assignee
            .as_ref()
            .and_then(crate::tracker::Assignee::agent_id)
            .map(str::to_string);
        let comment = noticed_comment(write, &notice);
        let replied = comment.and_then(|comment| reply_source(self, comment));
        let replied_author = replied.as_ref().map(|source| &source.author);
        let addressee = comment.and_then(|_| self.comment_addressee(write, replied_author));
        let quote = comment.and_then(|comment| self.quoted_reply(comment, replied.as_ref()));
        let addressing = Addressing {
            holder: holder.as_deref(),
            addressee: addressee.as_ref(),
        };
        let mentions = self.addressed_comment_mentions(write, comment, &mut readers.told);
        let audience = self.comment_audience(write, &notice, &readers);
        let recipients = readers
            .told
            .into_iter()
            .filter(|agent_id| readers.by_alert.as_ref() != Some(agent_id))
            .map(|agent_id| {
                let mentioned = mentions.contains(&agent_id);
                let line = if mentioned {
                    notice_line(
                        &notice,
                        &write.task,
                        &who,
                        NoticeVoice::Agent {
                            holds_it: holder.as_deref() == Some(&agent_id),
                        },
                    )
                } else {
                    recipient_line(&notice, &write.task, &who, &agent_id, addressing)
                };
                let line = match &audience {
                    Some(audience) => audience.said_after(line, &agent_id),
                    None => line,
                };
                let quote = quote
                    .as_deref()
                    .filter(|_| addressing.includes_quote(&agent_id));
                let line = Addressing::with_quote(line, quote);
                let quoted = quote.and_then(|_| {
                    let excerpt = &comment?.reply_quote.as_ref()?.excerpt;
                    let start = line.strip_suffix(excerpt.as_str())?.len();
                    Some((replied.as_ref()?.id.clone(), start..line.len()))
                });
                let recordings = if addressing.is_for(&agent_id) {
                    comment_recordings(write)
                } else {
                    Vec::new()
                };
                NoticeRecipient {
                    told_as: if mentioned {
                        ToldAs::Mention
                    } else if readers.owner.as_ref() == Some(&agent_id) {
                        ToldAs::Owner
                    } else {
                        ToldAs::Tracker
                    },
                    words: NoticeWords {
                        resume_workspace: comment.is_some()
                            && (addressing.is_for(&agent_id) || mentioned),
                        line,
                        recordings,
                        quoted,
                    },
                    agent_id,
                }
            })
            .collect();
        Some(TrackerNotices {
            envelope,
            notice,
            recipients,
            audience,
        })
    }

    fn addressed_comment_mentions(
        &self,
        write: &TaskWrite,
        comment: Option<&TaskComment>,
        recipients: &mut Vec<String>,
    ) -> std::collections::BTreeSet<String> {
        let Some((comment, project)) = comment.zip(self.project_by_key(&write.task.project_path))
        else {
            return std::collections::BTreeSet::new();
        };
        let mut mentions = super::identities::comment_mentions(&comment.body);
        mentions.retain(|id| {
            write.actor.agent_id() != Some(id)
                && self.agent_of_this_project(&project.id, id).is_ok()
        });
        for id in &mentions {
            if !recipients.contains(id) {
                recipients.push(id.clone());
            }
        }
        mentions
    }

    fn quoted_reply(&self, comment: &TaskComment, source: Option<&TaskComment>) -> Option<String> {
        let quote = comment.reply_quote.as_deref()?;
        let source = source?;
        let author = self.actor_words(&source.author);
        Some(fill(
            MESSAGE_TASK_COMMENT_QUOTE,
            &[
                ("comment_id", &source.id),
                ("author", &crate::thread::reply_excerpt(&author.to_agent)),
                ("excerpt", &quote.excerpt),
            ],
        ))
    }

    fn suppress_author_verdict_notice(&self, write: &TaskWrite, told: &mut Vec<String>) {
        // The durable handoff carries the whole batch. A generic notice must
        // not start the author before that handoff arrives.
        for comment in write
            .comments
            .iter()
            .filter(|comment| comment.opinion.is_some())
        {
            let delivery = self.tracker_store().ok().and_then(|store| {
                store
                    .load_review_verdict_delivery(&comment.id)
                    .ok()
                    .flatten()
            });
            if let Some(delivery) = delivery {
                if let Ok(Some((_, author))) = self.review_verdict_recipient(&delivery) {
                    told.retain(|agent| agent != &author);
                }
            }
        }
        if write
            .events
            .iter()
            .any(|event| event.kind == TaskEventKind::Assigned)
        {
            self.suppress_pending_verdict_authors(&write.task, told);
        }
    }

    fn suppress_pending_verdict_authors(&self, task: &Task, told: &mut Vec<String>) {
        let review = self
            .tracker_store()
            .ok()
            .and_then(|store| store.load_review(&task.id).ok().flatten());
        let Some(review) = review else {
            return;
        };
        for delivery in review
            .verdict_deliveries
            .into_iter()
            .filter(|delivery| delivery.state == crate::store::ReviewVerdictDeliveryState::Pending)
        {
            if let Ok(Some((_, author))) = self.review_verdict_recipient_for_task(
                &task.id,
                &review.workspace_id,
                &task.project_path,
                delivery.recipient_agent_id.as_deref(),
            ) {
                told.retain(|agent| agent != &author);
            }
        }
    }

    /// What an acting agent is CALLED, when it has been named. `None` for the
    /// user and for an agent nobody has named.
    pub(in crate::app) fn agent_display_name(&self, actor: &Actor) -> Option<String> {
        let Actor::Agent { agent_id } = actor else {
            return None;
        };
        let entity_id = self.entity_of_agent(agent_id)?;
        self.agent_name(&entity_id, agent_id)
    }

    /// Who a notice says did it, in the words the conversation uses, and
    /// phrased to sit mid-sentence: "…by the user", "…from Rail scroll".
    ///
    /// An agent is named the way its conversation is named — by the name it
    /// was given, else the workspace it works in — because the reader wants to
    /// know which of its colleagues it was and an id is something to go and
    /// look up.
    pub(in crate::app) fn actor_words(&self, actor: &Actor) -> ActorWords {
        ActorWords {
            to_agent: self.actor_said_as(actor),
            // To the person reading their own inbox, the user is "you".
            to_reader: match actor {
                Actor::User => "you".to_string(),
                _ => self.actor_said_as(actor),
            },
        }
    }

    fn actor_said_as(&self, actor: &Actor) -> String {
        let agent_id = match actor {
            Actor::User => return "the user".to_string(),
            Actor::Build => return "Build".to_string(),
            Actor::Agent { agent_id } => agent_id,
        };
        if let Some(name) = self.agent_display_name(actor) {
            return name;
        }
        let Some(entity_id) = self.entity_of_agent(agent_id) else {
            return format!("agent {agent_id}");
        };
        match self.agent_identity(&entity_id, agent_id).owner {
            Some(owner) if owner.kind == crate::thread::AgentOwnerKind::Project => {
                format!("the {} project's agent", owner.name)
            }
            Some(owner) => format!("the {} agent", owner.name),
            None => format!("agent {agent_id}"),
        }
    }
}

impl AgentWrite<'_> {
    /// Put one notice on one agent's conversation and start its turn.
    pub(super) fn deliver_tracker_notice(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        envelope: TaskEnvelope,
        notice: TaskNotice,
        NoticeWords {
            line,
            recordings,
            quoted,
            resume_workspace,
        }: NoticeWords,
    ) -> Result<(), String> {
        let addressed = self.store_build_notice(
            entity_id,
            agent_id,
            |agent| NoticeWake {
                resume_workspace,
                ..NoticeWake::settled(agent)
            },
            |thread, now| {
                #[cfg(test)]
                probe_tracker_notice_save(agent_id);
                thread.post_user_from_build(line, now);
                if let Some((id, bytes)) = quoted {
                    thread.quoted_comment(&envelope.task_id, &id, bytes);
                }
                thread.wear_attachments(recordings);
                // Both: the envelope says WHICH task, the notice says what
                // happened to it, and one line that links the right thing needs
                // the two together.
                thread.wear_task(envelope);
                thread.wear_task_notice(notice);
            },
        )?;
        if resume_workspace {
            self.enqueue_comment_notice(addressed, false);
        } else {
            self.enqueue_build_notice(addressed, "task_notice", None);
        }
        Ok(())
    }

    pub(in crate::app) fn write_build_notice(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        (phase, kind): (&'static str, Option<crate::agent_message::MessageKind>),
        write: impl FnOnce(&mut crate::thread::Thread, &str),
    ) -> Result<(), String> {
        let addressed = self.store_build_notice(entity_id, agent_id, NoticeWake::settled, write)?;
        self.enqueue_build_notice(addressed, phase, kind);
        Ok(())
    }

    /// [`Self::write_build_notice`] for what the agent is waiting to hear: its
    /// turn starts now, and takes the notices still settling with it.
    pub(in crate::app) fn write_awaited_notice(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        (phase, kind): (&'static str, Option<crate::agent_message::MessageKind>),
        write: impl FnOnce(&mut crate::thread::Thread, &str),
    ) -> Result<(), String> {
        let addressed = self.store_build_notice(entity_id, agent_id, NoticeWake::at_once, write)?;
        self.enqueue_awaited_notice(addressed, phase, kind);
        Ok(())
    }

    /// Put a notice on the thread, with the wake it is owed stored beside it.
    fn store_build_notice(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        wake: impl FnOnce(&str) -> NoticeWake,
        write: impl FnOnce(&mut crate::thread::Thread, &str),
    ) -> Result<AddressedAgent, String> {
        self.refuse_run_recovery(entity_id)?;
        let addressed = self.current_service_agent(entity_id, agent_id)?;
        let now = crate::store::now_rfc3339();
        self.edit_agent_conversation(entity_id, agent_id, |thread, _| {
            write(thread, &now);
            thread.wake_for_last_message(wake(&addressed.agent_id));
            Ok(serde_json::Value::Null)
        })?;
        Ok(addressed)
    }
}

impl AppState {
    /// Write something Build has to say on one agent's conversation, then
    /// start its turn once the settle window ends — or join the turn already
    /// waiting to.
    ///
    /// The message goes on the thread BEFORE the turn is queued, so a cold
    /// session's catch-up packet already contains it and the agent reads it as
    /// the newest thing said.
    pub(in crate::app) fn post_from_build_and_wake(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        phase: &'static str,
        write: impl FnOnce(&mut crate::thread::Thread, &str),
    ) -> Result<(), String> {
        self.post_from_build_and_wake_as(entity_id, agent_id, (phase, None), write)
    }

    /// [`Self::post_from_build_and_wake`], the turn sent as `kind` rather
    /// than as a delivery of the thread it reads. A turn already waiting to
    /// go to the agent keeps its own kind.
    pub(in crate::app) fn post_from_build_and_wake_as(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        (phase, kind): (&'static str, Option<crate::agent_message::MessageKind>),
        write: impl FnOnce(&mut crate::thread::Thread, &str),
    ) -> Result<(), String> {
        AgentWrite::inline(self).write_build_notice(entity_id, agent_id, (phase, kind), write)
    }

    pub(in crate::app) fn enqueue_build_notice(
        &mut self,
        addressed: AddressedAgent,
        phase: &'static str,
        kind: Option<crate::agent_message::MessageKind>,
    ) {
        self.delivery_queue
            .enqueue_after_settle_window(build_notice_turn(&addressed, phase, kind));
    }

    /// The notice is durable. A separate request runs the explicit resume
    /// path after this frame returns, even if the wake itself coalesces.
    pub(in crate::app) fn enqueue_comment_notice(
        &mut self,
        addressed: AddressedAgent,
        at_once: bool,
    ) {
        let turn = build_notice_turn(&addressed, "task_notice", None);
        if self.suspended_workspace_at(&turn.root).is_some()
            || self.workspace_claims.suspension_contains(&turn.root)
        {
            self.delivery_queue.queue_comment_resume(turn);
        }
        if at_once {
            self.enqueue_awaited_notice(addressed, "task_notice", None);
        } else {
            self.enqueue_build_notice(addressed, "task_notice", None);
        }
    }

    pub(in crate::app) fn enqueue_awaited_notice(
        &mut self,
        addressed: AddressedAgent,
        phase: &'static str,
        kind: Option<crate::agent_message::MessageKind>,
    ) {
        self.delivery_queue
            .enqueue_with_what_waits(build_notice_turn(&addressed, phase, kind));
    }
}

fn build_notice_turn(
    addressed: &AddressedAgent,
    phase: &'static str,
    kind: Option<crate::agent_message::MessageKind>,
) -> PendingAgentTurn {
    // The message is already on the thread, so the turn says what every other
    // unread message says: go and read it.
    let say = TurnText {
        kind,
        ..TurnText::reading_unread(addressed.model_choice.provider)
    };
    PendingAgentTurn {
        operation_id: None,
        root: addressed.root.clone(),
        owner: addressed.entity_id.clone(),
        agent_id: addressed.agent_id.clone(),
        conversation_id: addressed.conversation_id.clone(),
        model_choice: addressed.model_choice.clone(),
        choice_revision: addressed.choice_revision,
        interrupt: false,
        say: Some(say),
        phase,
        wants_catch_up: true,
        survives_refusal: false,
    }
}

/// The task as a notice wears it: enough to recognise it and link it, and not
/// the body.
///
/// A dispatched task carries its whole body because the agent is being handed
/// the work and has to read it. A tracker is being told something moved; it
/// has the task already, and thirty notices each carrying a body is thirty
/// copies of a thing that has not changed.
/// Everyone watching, and everyone this write's finishing took off the list
/// (#444): the move to Done or the close is the last thing a tracker hears,
/// so it is told even though it is no longer tracking by the time it is.
/// Never the actor, either way.
fn trackers_to_tell(write: &TaskWrite) -> Vec<String> {
    let mut told = write.task.trackers_to_notify(&write.actor);
    let acted = write.actor.agent_id();
    for agent_id in write.events.iter().filter_map(finished_untrack) {
        if Some(agent_id) != acted && !told.iter().any(|told| told == agent_id) {
            told.push(agent_id.to_string());
        }
    }
    told
}

/// The agent an event took off the task because it finished, if it is one.
pub(super) fn finished_untrack(event: &TaskEvent) -> Option<&str> {
    let payload = &event.payload;
    (event.kind == TaskEventKind::Untracked
        && payload.get("by").and_then(serde_json::Value::as_str) == Some(FINISHED_UNTRACK))
    .then(|| payload.get("agent_id").and_then(serde_json::Value::as_str))
    .flatten()
}

/// A lifecycle event that records a terminal board status.
pub(super) fn finishes(event: &TaskEvent) -> bool {
    event.kind == TaskEventKind::Closed
        || (event.kind == TaskEventKind::Moved
            && matches!(
                event.payload.get("to").and_then(serde_json::Value::as_str),
                Some(crate::tracker::DONE_STATUS | crate::tracker::CLOSED_STATUS)
            ))
}

pub(in crate::app) fn notice_envelope(task: &Task) -> TaskEnvelope {
    TaskEnvelope {
        task_id: task.id.clone(),
        number: task.number,
        title: task.title.clone(),
        links: task.links.clone(),
    }
}

/// What changed, as a client reads it: the actor, the action and whatever
/// detail that action has.
///
/// Derived from the events the write carried rather than from the verb that
/// made it, so the notice and the timeline cannot disagree about what
/// happened: they are reading the same record. `None` is a write the timeline
/// records nothing for — which is not news.
pub(super) fn notice_of(write: &TaskWrite, actor_name: Option<String>) -> Option<TaskNotice> {
    let plain = |action: &str| TaskNotice {
        actor: crate::thread::NoticeActor {
            who: write.actor.clone(),
            name: actor_name.clone(),
            identity: None,
        },
        action: action.to_string(),
        comment_id: None,
        mentions_user: false,
        from: None,
        to: None,
        assignee: None,
        assignee_identity: None,
    };
    let named = |payload: &serde_json::Value, key: &str| {
        payload
            .get(key)
            .and_then(serde_json::Value::as_str)
            .map(str::to_string)
    };
    let news = |event: &TaskEvent| match event.kind {
        TaskEventKind::Created => Some(plain("created")),
        TaskEventKind::Moved => Some(TaskNotice {
            from: named(&event.payload, "from"),
            to: named(&event.payload, "to"),
            ..plain("moved")
        }),
        TaskEventKind::Assigned => Some(TaskNotice {
            assignee: event
                .payload
                .get("assignee")
                .and_then(|value| serde_json::from_value(value.clone()).ok()),
            ..plain("assigned")
        }),
        TaskEventKind::Unassigned => Some(plain("unassigned")),
        TaskEventKind::Labelled => Some(plain("edited")),
        TaskEventKind::Linked => Some(plain("linked")),
        TaskEventKind::Placed => Some(plain("placed")),
        TaskEventKind::Closed => Some(plain("closed")),
        TaskEventKind::Reopened => Some(plain("reopened")),
        TaskEventKind::Dispatched => Some(plain("assigned")),
        // Who else is watching is not a change to the task — including the
        // user starting to watch it, which is the user's own doing. What
        // happens to a linked workspace is not one either: the project agent
        // hears about quiet workspaces in one notice of its own, and nobody
        // watching the task is woken for it.
        TaskEventKind::Blocked
        | TaskEventKind::DispatchDeferred
        | TaskEventKind::DispatchFailed
        | TaskEventKind::Unblocked
        | TaskEventKind::Unlinked
        | TaskEventKind::Tracked
        | TaskEventKind::Untracked
        | TaskEventKind::Watched
        | TaskEventKind::Unwatched
        | TaskEventKind::BranchDeleted
        | TaskEventKind::BranchKept
        | TaskEventKind::WorkspaceIdle
        | TaskEventKind::WorkspacePruned
        | TaskEventKind::WorkspaceReclaimed
        | TaskEventKind::Stalled
        | TaskEventKind::StallCleared
        | TaskEventKind::SubtaskAdded
        | TaskEventKind::SubtaskFinished => None,
        TaskEventKind::ReviewCompleted => Some(plain("completed the review")),
    };
    // A write that ended tracking is the last thing its former trackers
    // hear, so it says the task finished — whatever else changed with it.
    if write
        .events
        .iter()
        .any(|event| finished_untrack(event).is_some())
    {
        if let Some(notice) = write.events.iter().filter(|e| finishes(e)).find_map(news) {
            return Some(notice);
        }
    }
    if let Some(comment) = write.comments.first() {
        return Some(TaskNotice {
            comment_id: Some(comment.id.clone()),
            mentions_user: comment.mentions_user,
            ..plain("commented")
        });
    }
    write.events.iter().find_map(news)
}

/// One timeline entry as a notice, for a reader looking at a row rather than
/// an agent being told about a write.
///
/// The same vocabulary `notice_of` derives from a write, reached from the
/// stored record instead — which is what the inbox has. `None` for an entry
/// the vocabulary has no word for, which is a tracking change.
pub(in crate::app) fn notice_of_entry(entry: &crate::tracker::TimelineEntry) -> Option<TaskNotice> {
    let actor = match entry {
        crate::tracker::TimelineEntry::Comment(comment) => comment.author.clone(),
        crate::tracker::TimelineEntry::Event(event) => event.actor.clone(),
    };
    let plain = |action: &str| TaskNotice {
        actor: crate::thread::NoticeActor {
            who: actor.clone(),
            name: None,
            identity: None,
        },
        action: action.to_string(),
        comment_id: None,
        mentions_user: false,
        from: None,
        to: None,
        assignee: None,
        assignee_identity: None,
    };
    match entry {
        crate::tracker::TimelineEntry::Comment(comment) => Some(TaskNotice {
            comment_id: Some(comment.id.clone()),
            mentions_user: comment.mentions_user,
            ..plain("commented")
        }),
        crate::tracker::TimelineEntry::Event(event) => {
            let named = |key: &str| {
                event
                    .payload
                    .get(key)
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string)
            };
            match event.kind {
                TaskEventKind::Created => Some(plain("created")),
                TaskEventKind::Moved => Some(TaskNotice {
                    from: named("from"),
                    to: named("to"),
                    ..plain("moved")
                }),
                TaskEventKind::Assigned | TaskEventKind::Dispatched => Some(TaskNotice {
                    assignee: event
                        .payload
                        .get("assignee")
                        .and_then(|value| serde_json::from_value(value.clone()).ok()),
                    ..plain("assigned")
                }),
                TaskEventKind::Unassigned => Some(plain("unassigned")),
                TaskEventKind::Labelled => Some(plain("edited")),
                TaskEventKind::Linked => Some(plain("linked")),
                TaskEventKind::Placed => Some(plain("placed")),
                TaskEventKind::Closed => Some(plain("closed")),
                TaskEventKind::Reopened => Some(plain("reopened")),
                TaskEventKind::Blocked
                | TaskEventKind::DispatchDeferred
                | TaskEventKind::DispatchFailed
                | TaskEventKind::Unblocked
                | TaskEventKind::Unlinked
                | TaskEventKind::Tracked
                | TaskEventKind::Untracked
                | TaskEventKind::Watched
                | TaskEventKind::Unwatched
                | TaskEventKind::BranchDeleted
                | TaskEventKind::BranchKept
                | TaskEventKind::WorkspaceIdle
                | TaskEventKind::WorkspacePruned
                | TaskEventKind::WorkspaceReclaimed
                | TaskEventKind::Stalled
                | TaskEventKind::StallCleared
                | TaskEventKind::SubtaskAdded
                | TaskEventKind::SubtaskFinished => None,
                TaskEventKind::ReviewCompleted => Some(plain("completed the review")),
            }
        }
    }
}

/// Who to say did it, in each of the two voices.
///
/// An agent reading about its colleague wants that colleague named; the user
/// reading their own inbox wants to be called "you". Same fact, two audiences.
#[derive(Debug, Clone)]
pub(in crate::app) struct ActorWords {
    pub to_agent: String,
    pub to_reader: String,
}

/// Who a write's notice is addressed to: the task's holder, and the one
/// agent a user comment is for (3.7).
#[derive(Clone, Copy)]
struct Addressing<'a> {
    holder: Option<&'a str>,
    addressee: Option<&'a CommentAddressee>,
}

impl Addressing<'_> {
    fn includes_quote(&self, agent_id: &str) -> bool {
        self.addressee.is_none() || self.is_for(agent_id)
    }

    fn with_quote(mut line: String, quote: Option<&str>) -> String {
        if let Some(quote) = quote {
            line.push_str("\n\n");
            line.push_str(quote);
        }
        line
    }

    /// Whether `agent_id` is the one to answer.
    fn is_for(&self, agent_id: &str) -> bool {
        self.addressee
            .map(|addressee| addressee.agent_id.as_str())
            .or(self.holder)
            == Some(agent_id)
    }
}

/// The recordings the comments of `write` carry.
fn comment_recordings(write: &TaskWrite) -> Vec<MessageAttachment> {
    write
        .comments
        .iter()
        .flat_map(|comment| &comment.attachments)
        .filter(|attachment| crate::voice_message::is_audio_attachment(attachment))
        .cloned()
        .collect()
}

/// One recipient's words. The line differs for the agent a comment is FOR:
/// a comment on your own task is a question, and a comment on one you are
/// watching is news. A user comment some other agent is to answer tells
/// everyone else so, and that it is not theirs to answer.
fn recipient_line(
    notice: &TaskNotice,
    task: &Task,
    who: &ActorWords,
    agent_id: &str,
    addressing: Addressing,
) -> String {
    match addressing.addressee {
        Some(addressee) if addressee.agent_id != agent_id => {
            not_for_you_line(notice, task, &addressee.said_as)
        }
        Some(_) => notice_line(notice, task, who, NoticeVoice::Agent { holds_it: true }),
        None => notice_line(
            notice,
            task,
            who,
            NoticeVoice::Agent {
                holds_it: addressing.holder == Some(agent_id),
            },
        ),
    }
}

/// A user comment told to a tracker it is not for: still woken, told who
/// answers it.
fn not_for_you_line(notice: &TaskNotice, task: &Task, addressee: &str) -> String {
    let number = task.number.to_string();
    fill(
        MESSAGE_TASK_COMMENT_NOT_FOR_YOU,
        &[
            ("comment_id", notice.comment_id.as_deref().unwrap_or("")),
            ("number", number.as_str()),
            ("holder", addressee),
        ],
    )
}

/// Who the line is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::app) enum NoticeVoice {
    /// An agent's conversation. Carries the comment id and the tool that reads
    /// it, and tells the agent HOLDING the task where to answer.
    Agent { holds_it: bool },
    /// The user's inbox. The same facts with none of the tooling: a person
    /// does not call `read_comment`, they click the row.
    Reader,
}

/// The notice, as one line and nothing else.
///
/// A notification, not the thing itself (2026-09-20: "Least context
/// necessary so if the agent is watching for a status change not a comment it
/// knows to ignore"). The comment's words are NOT here: an agent watching a
/// task for a column move paid for every comment anybody wrote on it, and the
/// one that cares reads it with `read_comment` for the same cost it used to
/// pay whether it cared or not.
///
/// One function and two voices, so the agent's line and the inbox's cannot
/// drift apart about what happened. What differs between them is only who is
/// being spoken to: the agent's keeps the comment id and the tool hint and
/// leads with `#N`, the reader's drops both — their row already says which
/// task it is.
pub(in crate::app) fn notice_line(
    notice: &TaskNotice,
    task: &Task,
    who: &ActorWords,
    voice: NoticeVoice,
) -> String {
    match voice {
        NoticeVoice::Agent { holds_it } => agent_line(notice, task, &who.to_agent, holds_it),
        NoticeVoice::Reader => reader_line(notice, &who.to_reader),
    }
}

fn agent_line(notice: &TaskNotice, task: &Task, who: &str, holds_it: bool) -> String {
    let number = task.number.to_string();
    if notice.action == "commented" {
        let template = if holds_it {
            MESSAGE_TASK_COMMENT_ON_YOURS
        } else {
            MESSAGE_TASK_COMMENT
        };
        let comment = notice.comment_id.as_deref().unwrap_or("");
        return fill(
            template,
            &[
                ("comment_id", comment),
                ("number", number.as_str()),
                ("who", who),
            ],
        );
    }
    let change = change_phrase(notice, holds_it);
    fill(
        MESSAGE_TASK_CHANGED,
        &[
            ("number", number.as_str()),
            ("change", change.as_str()),
            ("who", who),
        ],
    )
}

/// What happened to the task, as the agent line says it between the number
/// and who did it.
fn change_phrase(notice: &TaskNotice, holds_it: bool) -> String {
    match notice.action.as_str() {
        "moved" => match notice.to.as_deref() {
            Some(to) => format!("moved to {}", column_name(to)),
            None => "moved".into(),
        },
        "assigned" if holds_it => "assigned to you".into(),
        "assigned" => match assignee_name(notice, "the user") {
            Some(to) => format!("assigned to {to}"),
            None => "assigned".into(),
        },
        action @ ("unassigned" | "created" | "closed" | "reopened" | "linked" | "placed") => {
            action.into()
        }
        _ => "edited".into(),
    }
}

/// The same facts for the person whose inbox it is.
///
/// No number and no title: the row carries both already, and repeating them in
/// the subtitle is the line saying nothing twice. No comment id and no tool
/// name: a reader clicks the row.
pub(super) fn reader_line(notice: &TaskNotice, who: &str) -> String {
    match notice.action.as_str() {
        "commented" => format!("New comment from {who}"),
        "moved" => match notice.to.as_deref() {
            Some(to) => format!("Moved to {} by {who}", column_name(to)),
            None => format!("Moved by {who}"),
        },
        "assigned" => match assignee_name(notice, "you") {
            Some(to) => format!("Assigned to {to} by {who}"),
            None => format!("Assigned by {who}"),
        },
        "unassigned" => format!("Unassigned by {who}"),
        "created" => format!("Filed by {who}"),
        "closed" => format!("Closed by {who}"),
        "reopened" => format!("Reopened by {who}"),
        "linked" => format!("Linked by {who}"),
        "placed" => format!("Placed by {who}"),
        _ => format!("Edited by {who}"),
    }
}

/// A column's display name, so a notice reads "moved to In review" rather than
/// naming the slug a client is supposed to render.
fn column_name(slug: &str) -> &str {
    crate::tracker::COLUMNS
        .iter()
        .find(|column| column.id == slug)
        .map(|column| column.name)
        .unwrap_or(slug)
}

fn assignee_name<'a>(notice: &'a TaskNotice, user: &'a str) -> Option<&'a str> {
    Some(match notice.assignee.as_ref()? {
        crate::tracker::Assignee::User => user,
        crate::tracker::Assignee::ProjectAgent => notice
            .assignee_identity
            .as_ref()
            .and_then(|pin| pin.name.as_deref())
            .unwrap_or("the project's agent"),
        crate::tracker::Assignee::Agent { agent_id } => agent_id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn task() -> Task {
        let mut task = Task::drafted("/repo", "Kanban drag", Actor::User, "2026-09-20T15:00:00Z");
        task.number = 13;
        task
    }

    fn write_by(actor: Actor) -> TaskWrite {
        TaskWrite::by(actor, task())
    }

    fn words(who: &str) -> ActorWords {
        ActorWords {
            to_agent: who.to_string(),
            to_reader: who.to_string(),
        }
    }

    #[test]
    fn a_comment_is_for_its_addressee_and_else_for_the_holder() {
        let addressee = CommentAddressee {
            agent_id: "mentioned".to_string(),
            said_as: "Mentioned".to_string(),
        };
        let mentioned = Addressing {
            holder: Some("holder"),
            addressee: Some(&addressee),
        };
        assert!(mentioned.is_for("mentioned"));
        assert!(!mentioned.is_for("holder"));

        let held = Addressing {
            holder: Some("holder"),
            addressee: None,
        };
        assert!(held.is_for("holder"));
        assert!(!held.is_for("watcher"));

        let unheld = Addressing {
            holder: None,
            addressee: None,
        };
        assert!(!unheld.is_for("watcher"));
    }

    /// The line a watching AGENT gets.
    fn body_of(write: &TaskWrite, who: &str) -> String {
        let notice = notice_of(write, None).unwrap();
        notice_line(
            &notice,
            &write.task,
            &words(who),
            NoticeVoice::Agent { holds_it: false },
        )
    }

    /// And the line the agent HOLDING it gets.
    fn body_for_holder(write: &TaskWrite, who: &str) -> String {
        let notice = notice_of(write, None).unwrap();
        notice_line(
            &notice,
            &write.task,
            &words(who),
            NoticeVoice::Agent { holds_it: true },
        )
    }

    /// And the line the USER reads off their inbox row.
    fn reader_body_of(write: &TaskWrite, who: &str) -> String {
        let notice = notice_of(write, None).unwrap();
        notice_line(&notice, &write.task, &words(who), NoticeVoice::Reader)
    }

    /// A move carries both columns as slugs for a client to render, and reads
    /// as one line naming the column it landed in.
    #[test]
    fn a_move_is_one_line_naming_the_column_it_landed_in() {
        let mut write = write_by(Actor::User);
        write.event(
            &Actor::User,
            TaskEventKind::Moved,
            json!({ "from": "backlog", "to": "in_review" }),
            "2026-09-20T15:01:00Z",
        );
        let notice = notice_of(&write, None).unwrap();
        assert_eq!(notice.action, "moved");
        assert_eq!(notice.from.as_deref(), Some("backlog"));
        assert_eq!(notice.to.as_deref(), Some("in_review"));
        assert_eq!(
            body_of(&write, "the user"),
            "#13 moved to In review by the user."
        );
    }

    /// A comment notice carries the comment's ID and NOT its words.
    ///
    /// The whole point of #61: an agent watching a task for a column move
    /// paid for every comment anybody wrote on it. Now it pays for a line, and
    /// reads the words with `read_comment` only if it decides it cares.
    #[test]
    fn a_comment_notice_names_the_comment_and_carries_none_of_it() {
        let mut write = write_by(Actor::Agent {
            agent_id: "agent-1".into(),
        });
        write.comments.push(crate::tracker::TaskComment {
            review_notice: None,
            id: "tc-1".into(),
            task_id: write.task.id.clone(),
            author: Actor::Agent {
                agent_id: "agent-1".into(),
            },
            body: "Reproduced it on the compose stack.".into(),
            refs: Vec::new(),
            attachments: Vec::new(),
            created_at: "2026-09-20T15:01:00Z".into(),
            author_context: None,
            anchor: None,
            reply_to: None,
            reply_quote: None,
            opinion: None,
            mentions_user: false,
            ask_pending: false,
            raises: None,
        });
        let notice = notice_of(&write, None).unwrap();
        assert_eq!(notice.action, "commented");
        assert_eq!(notice.comment_id.as_deref(), Some("tc-1"));

        let plain = serde_json::to_value(&notice).unwrap();
        assert!(plain.get("mentions_user").is_none());
        let legacy: TaskNotice = serde_json::from_value(plain.clone()).unwrap();
        assert!(!legacy.mentions_user);
        write.comments[0].mentions_user = true;
        let mut mention = serde_json::to_value(notice_of(&write, None).unwrap()).unwrap();
        assert_eq!(
            mention.as_object_mut().unwrap().remove("mentions_user"),
            Some(json!(true))
        );
        assert_eq!(mention, plain);
        write.comments[0].mentions_user = false;

        let watching = body_of(&write, "Rail scroll");
        assert_eq!(
            watching,
            "New comment tc-1 on #13 from Rail scroll — read_comment for their message."
        );
        assert!(
            !watching.contains("Reproduced it"),
            "the comment's words are not in the notice: {watching}"
        );

        // The agent that HOLDS the task is being asked something, and the
        // line says where to answer.
        let holding = body_for_holder(&write, "the user");
        assert_eq!(
            holding,
            "New comment tc-1 on #13 from the user — read_comment for their message, answer \
             on the task with comment_task."
        );
        assert!(!holding.contains("Reproduced it"), "{holding}");
    }

    /// The same event, said to a person: the facts are the notice's, and the
    /// comment id and the tool to call are not — the reader clicks the row.
    #[test]
    fn the_readers_voice_keeps_the_facts_and_drops_the_machinery() {
        let mut write = write_by(Actor::Agent {
            agent_id: "agent-1".into(),
        });
        write.comments.push(crate::tracker::TaskComment {
            review_notice: None,
            id: "tc-1".into(),
            task_id: write.task.id.clone(),
            author: Actor::Agent {
                agent_id: "agent-1".into(),
            },
            body: "Reproduced it on the compose stack.".into(),
            refs: Vec::new(),
            attachments: Vec::new(),
            created_at: "2026-09-20T15:01:00Z".into(),
            author_context: None,
            anchor: None,
            reply_to: None,
            reply_quote: None,
            opinion: None,
            mentions_user: false,
            ask_pending: false,
            raises: None,
        });
        let reading = reader_body_of(&write, "Rail scroll");
        assert_eq!(reading, "New comment from Rail scroll");
        assert!(
            !reading.contains("tc-1") && !reading.contains("read_comment"),
            "{reading}"
        );

        let mut moved = write_by(Actor::User);
        moved.event(
            &Actor::User,
            TaskEventKind::Moved,
            json!({ "from": "backlog", "to": "in_review" }),
            "2026-09-20T15:01:00Z",
        );
        assert_eq!(
            reader_body_of(&moved, "you"),
            "Moved to In review by you",
            "the same column the agent's line names"
        );
    }

    /// Somebody else starting to watch is not a change to the task, so it is
    /// not news and no notice goes out for it.
    #[test]
    fn a_tracking_change_alone_is_not_news() {
        let mut write = write_by(Actor::User);
        write.event(
            &Actor::User,
            TaskEventKind::Tracked,
            json!({ "agent_id": "agent-2" }),
            "2026-09-20T15:01:00Z",
        );
        assert!(notice_of(&write, None).is_none());
    }

    #[test]
    fn a_project_assignment_names_the_coordinator_to_other_readers() {
        let mut write = write_by(Actor::User);
        write.task.assignee = Some(crate::tracker::Assignee::ProjectAgent);
        write.event(
            &Actor::User,
            TaskEventKind::Assigned,
            json!({ "assignee": { "kind": "project_agent" } }),
            "2026-09-20T15:01:00Z",
        );
        let mut notice = notice_of(&write, None).unwrap();
        let mut pin = super::super::read_identities::unknown_identity("project-pin");
        pin.project_role = Some(crate::project_roster::ProjectRole::Coordinator);
        pin.name = Some("Build Bot".into());
        notice.assignee_identity = Some(pin);
        assert_eq!(reader_line(&notice, "you"), "Assigned to Build Bot by you");
        assert_eq!(change_phrase(&notice, false), "assigned to Build Bot");
        assert_eq!(change_phrase(&notice, true), "assigned to you");
    }

    /// An assignment names who got it — and tells the one who got it that they
    /// got it, which is the fact they most need off that line.
    #[test]
    fn an_assignment_names_whoever_got_it_and_says_when_it_is_you() {
        for (assignee, expected) in [
            (json!({ "kind": "user" }), "the user"),
            (json!({ "kind": "project_agent" }), "the project's agent"),
            (json!({ "kind": "agent", "agent_id": "agent-9" }), "agent-9"),
        ] {
            let mut write = write_by(Actor::User);
            write.task.assignee = serde_json::from_value(assignee.clone()).ok();
            write.event(
                &Actor::User,
                TaskEventKind::Assigned,
                json!({ "assignee": assignee }),
                "2026-09-20T15:01:00Z",
            );
            assert_eq!(
                body_of(&write, "the user"),
                format!("#13 assigned to {expected} by the user.")
            );
            assert_eq!(
                body_for_holder(&write, "the user"),
                "#13 assigned to you by the user."
            );
        }
    }

    /// Every other kind is one line, and none of them carries a title: the
    /// number is what a task is called between agents, and the envelope
    /// carries the title for a client drawing a card.
    #[test]
    fn every_other_kind_is_one_line_with_no_title() {
        for (kind, expected) in [
            (TaskEventKind::Closed, "#13 closed by the user."),
            (TaskEventKind::Reopened, "#13 reopened by the user."),
            (TaskEventKind::Linked, "#13 linked by the user."),
            (TaskEventKind::Labelled, "#13 edited by the user."),
            (TaskEventKind::Unassigned, "#13 unassigned by the user."),
            (TaskEventKind::Created, "#13 created by the user."),
        ] {
            let mut write = write_by(Actor::User);
            write.event(&Actor::User, kind, json!({}), "2026-09-20T15:01:00Z");
            let said = body_of(&write, "the user");
            assert_eq!(said, expected, "{kind:?}");
            assert!(
                !said.contains("Kanban drag"),
                "no title on the line: {said}"
            );
            assert_eq!(said.lines().count(), 1, "one line: {said}");
        }
    }

    /// A move or an assignment whose event names no column or assignee still
    /// says what happened and who did it.
    #[test]
    fn a_change_with_no_target_still_says_what_happened() {
        for (kind, expected) in [
            (TaskEventKind::Moved, "#13 moved by the user."),
            (TaskEventKind::Assigned, "#13 assigned by the user."),
        ] {
            let mut write = write_by(Actor::User);
            write.event(&Actor::User, kind, json!({}), "2026-09-20T15:01:00Z");
            assert_eq!(body_of(&write, "the user"), expected, "{kind:?}");
        }
    }

    /// The envelope names the task and does not repeat it: a tracker has the
    /// task already, and thirty notices each carrying a copy is thirty copies
    /// of what did not change.
    #[test]
    fn a_notice_envelope_identifies_the_task_without_repeating_it() {
        let mut task = task();
        task.body = "a long description".into();
        let envelope = notice_envelope(&task);
        assert_eq!(envelope.number, 13);
        assert_eq!(envelope.title, "Kanban drag");
        assert!(
            !serde_json::to_string(&envelope)
                .unwrap()
                .contains("a long description"),
            "the body is not carried"
        );
    }
}
