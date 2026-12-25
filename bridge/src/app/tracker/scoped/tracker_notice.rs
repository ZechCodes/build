//! Deliver a committed task notice under one recipient's grant at a time.
use super::super::notices::finished_untrack;
use super::super::notices::{NoticeRecipient, NoticeWords, TrackerNotices};
use super::super::subtask_notices::{parent_notice_agent, parent_with_finished_children};
use super::super::{StoredAnswer, TaskWrite};
use crate::app::mcp::McpConversationGeneration;
use crate::app::scopes::{ActiveReservation, Reservation, ScopeKey, ScopeLevel, ScopeSet};
use crate::app::transactions::AgentWrite;
use crate::app::{AppMutex, AppState};
use crate::store::{DeliveryIntent, Store, ToldAs, TrackerNoticeAnchor};
use crate::thread::{TaskEnvelope, TaskNotice};
use crate::timing::{FrameTimer, LockedFor};
use crate::tracker::{Task, TaskEventKind};
use std::collections::{hash_map::Entry, HashMap, VecDeque};
use std::sync::{Arc, Mutex};

pub(super) struct PlannedNotices {
    content: NoticeContent,
    recipients: Vec<Recipient>,
}

struct NoticeContent {
    envelope: TaskEnvelope,
    notice: TaskNotice,
    suppress_pending_holder: bool,
}

struct Recipient {
    address: RecipientAddress,
    anchor: TrackerNoticeAnchor,
    told_as: ToldAs,
    words: NoticeWords,
}

struct RecipientAddress {
    generation: McpConversationGeneration,
    scope: Option<ScopeSet>,
}

pub(super) struct PlannedParentNotice {
    address: RecipientAddress,
    parent: Task,
    move_event: String,
}

pub(super) fn prepare(app: &AppState, project: &str, write: &TaskWrite) -> Option<PlannedNotices> {
    let TrackerNotices {
        envelope,
        notice,
        recipients,
        audience: _,
    } = app.prepare_tracker_notices(write)?;
    let anchor = queued_anchor(write, &notice)?;
    let recipients = recipients
        .into_iter()
        .filter_map(|recipient| Recipient::capture(app, project, write, &anchor, recipient))
        .collect();
    Some(PlannedNotices {
        content: NoticeContent {
            envelope,
            notice,
            suppress_pending_holder: write.comments.is_empty(),
        },
        recipients,
    })
}

// Anchor the notice to the timeline entry it describes. For a mixed edit,
// the notice describes just one of the entries written by the edit.
fn queued_anchor(write: &TaskWrite, notice: &TaskNotice) -> Option<TrackerNoticeAnchor> {
    let kind = match notice.action.as_str() {
        "commented" => return notice.comment_id.clone().map(TrackerNoticeAnchor::Comment),
        "edited" => TaskEventKind::Labelled,
        "placed" => TaskEventKind::Placed,
        "moved" => TaskEventKind::Moved,
        "closed" => TaskEventKind::Closed,
        "reopened" => TaskEventKind::Reopened,
        "linked" => TaskEventKind::Linked,
        _ => return None,
    };
    write
        .events
        .iter()
        .find(|event| event.kind == kind)
        .map(|event| TrackerNoticeAnchor::Event(event.id.clone()))
}

/// A later write can commit while a scoped move is between task publication
/// and recipient admission. Join its active queue while still publishing the
/// later write. The existing drainer delivers once it can claim the recipient.
pub(in crate::app::tracker) fn defer_inline_notices(
    app: &AppState,
    project: &str,
    write: &TaskWrite,
    notices: &mut TrackerNotices,
) {
    let anchor = queued_anchor(write, &notices.notice).or_else(|| {
        write
            .events
            .iter()
            .find(|event| {
                matches!(
                    event.kind,
                    TaskEventKind::Moved | TaskEventKind::Closed | TaskEventKind::Reopened
                )
            })
            .map(|event| TrackerNoticeAnchor::Event(event.id.clone()))
    });
    let Some(anchor) = anchor else {
        return;
    };
    let queue = &app.board_notices;
    if queue.pending.lock().unwrap().is_empty() {
        return;
    }
    let context = Arc::new(NoticeContext {
        project: project.to_owned(),
        task: write.task.clone(),
        content: NoticeContent {
            envelope: notices.envelope.clone(),
            notice: notices.notice.clone(),
            suppress_pending_holder: write.comments.is_empty(),
        },
    });
    notices.recipients.retain(|recipient| {
        let Some(recipient) = Recipient::capture(app, project, write, &anchor, recipient.clone())
        else {
            return true;
        };
        !queue.append_if_active(&context, recipient)
    });
}

impl PlannedParentNotice {
    pub(super) fn load_parent(store: &Store, write: &TaskWrite) -> Option<Task> {
        let parent = parent_with_finished_children(store, write).and_then(|parent| {
            parent
                .map(|id| store.load_tracker_task(&id).stored())
                .transpose()
                .map(Option::flatten)
        });
        match parent {
            Ok(parent) => parent,
            Err(error) => {
                eprintln!("read sub-task counts of #{}: {error}", write.task.number);
                None
            }
        }
    }

    pub(super) fn prepare(
        app: &AppState,
        project: &str,
        write: &TaskWrite,
        parent: Task,
    ) -> Option<Self> {
        let agent = parent_notice_agent(&parent, &write.actor)?;
        let address =
            RecipientAddress::capture(app, project, &write.task.id, Some(&parent.id), agent)?;
        let move_event = write
            .events
            .iter()
            .find(|event| event.kind == TaskEventKind::Moved)?
            .id
            .clone();
        Some(Self {
            address,
            parent,
            move_event,
        })
    }

    pub(super) fn deliver(
        self,
        state: &AppMutex,
        timer: &FrameTimer,
        store: &Store,
        project: &str,
        child: &Task,
    ) {
        let generation = &self.address.generation;
        let app = self
            .address
            .claim(state, timer, project, &child.id, Some(&self.parent.id));
        let delivered = self
            .address
            .revalidate(state, timer, app, project, || {
                store.parent_notice_candidate(
                    child,
                    &self.parent.id,
                    &generation.agent_id,
                    &self.move_event,
                )
            })
            .and_then(|app| {
                let Some((app, (parent, pending))) = app else {
                    return Ok(());
                };
                if is_pending_holder(&app, &parent, pending.as_ref(), &generation.agent_id) {
                    return Ok(());
                }
                AgentWrite::reserved(state, timer, app).post_parent_notice(
                    &generation.entity_id,
                    &generation.agent_id,
                    &parent,
                )
            });
        if let Err(error) = delivered {
            eprintln!(
                "tell {} sub-tasks of #{} are done: {error}",
                generation.agent_id, self.parent.number
            );
        }
    }
}

/// Keep committed task notices in order per task and recipient generation.
/// Release the queue lock before admitting or delivering any notice.
#[derive(Default)]
pub(in crate::app) struct BoardNoticeQueue {
    pending: Mutex<HashMap<NoticeKey, VecDeque<QueuedNotice>>>,
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct NoticeKey {
    task_id: String,
    agent_id: String,
    thread_id: String,
}

struct NoticeContext {
    project: String,
    task: Task,
    content: NoticeContent,
}

struct QueuedNotice {
    context: Arc<NoticeContext>,
    recipient: Recipient,
}

pub(super) struct NoticeDrain<'a> {
    queue: &'a BoardNoticeQueue,
    key: NoticeKey,
    finished: bool,
}

impl BoardNoticeQueue {
    fn append_if_active(&self, context: &Arc<NoticeContext>, recipient: Recipient) -> bool {
        let mut pending = self.pending.lock().unwrap();
        let Some(jobs) = pending.get_mut(&recipient.key(&context.task.id)) else {
            return false;
        };
        jobs.push_back(QueuedNotice {
            context: Arc::clone(context),
            recipient,
        });
        true
    }
}

impl PlannedNotices {
    /// Register notices before releasing exclusive task admission. An active
    /// drainer picks up later commits while the later request can return.
    pub(super) fn stage<'a>(
        self,
        queue: &'a BoardNoticeQueue,
        project: &str,
        task: &Task,
    ) -> Vec<NoticeDrain<'a>> {
        let context = Arc::new(NoticeContext {
            project: project.to_owned(),
            task: task.clone(),
            content: self.content,
        });
        let mut pending = queue.pending.lock().unwrap();
        self.recipients
            .into_iter()
            .filter_map(|recipient| {
                let key = recipient.key(&task.id);
                let job = QueuedNotice {
                    context: Arc::clone(&context),
                    recipient,
                };
                match pending.entry(key) {
                    Entry::Occupied(mut entry) => {
                        entry.get_mut().push_back(job);
                        None
                    }
                    Entry::Vacant(entry) => {
                        let key = entry.key().clone();
                        entry.insert(VecDeque::from([job]));
                        Some(NoticeDrain {
                            queue,
                            key,
                            finished: false,
                        })
                    }
                }
            })
            .collect()
    }
}

impl NoticeDrain<'_> {
    pub(super) fn deliver(mut self, state: &AppMutex, timer: &FrameTimer, store: &Store) {
        while let Some(QueuedNotice { context, recipient }) = self.next() {
            if let Err(error) = recipient.deliver(
                state,
                timer,
                store,
                &context.project,
                &context.task,
                &context.content,
            ) {
                eprintln!(
                    "notify {} about task #{}: {error}",
                    self.key.agent_id, context.task.number
                );
            }
        }
    }

    fn next(&mut self) -> Option<QueuedNotice> {
        let mut pending = self.queue.pending.lock().unwrap();
        let next = pending.get_mut(&self.key).and_then(VecDeque::pop_front);
        // Keep the entry until its last notice completes so a concurrent
        // writer can append while the deque is empty and that notice is in flight.
        if next.is_none() {
            pending.remove(&self.key);
            self.finished = true;
        }
        next
    }
}

impl Drop for NoticeDrain<'_> {
    fn drop(&mut self) {
        if !self.finished {
            self.queue.pending.lock().unwrap().remove(&self.key);
        }
    }
}

impl Recipient {
    fn capture(
        app: &AppState,
        project: &str,
        write: &TaskWrite,
        anchor: &TrackerNoticeAnchor,
        recipient: NoticeRecipient,
    ) -> Option<Self> {
        let agent = recipient.agent_id.as_str();
        let finished = write
            .events
            .iter()
            .find(|event| finished_untrack(event) == Some(agent));
        Some(Self {
            address: RecipientAddress::capture(app, project, &write.task.id, None, agent)?,
            anchor: finished
                .map(|event| TrackerNoticeAnchor::Event(event.id.clone()))
                .unwrap_or_else(|| anchor.clone()),
            told_as: match finished {
                Some(_) => ToldAs::FormerTracker,
                None => recipient.told_as,
            },
            words: recipient.words,
        })
    }

    fn key(&self, task: &str) -> NoticeKey {
        NoticeKey {
            task_id: task.to_owned(),
            agent_id: self.address.generation.agent_id.clone(),
            thread_id: self.address.generation.thread_id.clone(),
        }
    }

    fn deliver(
        self,
        state: &AppMutex,
        timer: &FrameTimer,
        store: &Store,
        project: &str,
        task: &Task,
        content: &NoticeContent,
    ) -> Result<(), String> {
        let generation = &self.address.generation;
        let app = self.address.claim(state, timer, project, &task.id, None);
        let Some((app, (current, pending))) =
            self.address.revalidate(state, timer, app, project, || {
                store.tracker_notice_candidate(
                    task,
                    &self.anchor,
                    &generation.agent_id,
                    self.told_as,
                )
            })?
        else {
            return Ok(());
        };
        if content.suppress_pending_holder
            && is_pending_holder(&app, &current, pending.as_ref(), &generation.agent_id)
        {
            return Ok(());
        }
        AgentWrite::reserved(state, timer, app).deliver_tracker_notice(
            &generation.entity_id,
            &generation.agent_id,
            content.envelope.clone(),
            content.notice.clone(),
            self.words,
        )
    }
}

fn is_pending_holder(
    app: &AppState,
    task: &Task,
    pending: Option<&DeliveryIntent>,
    agent: &str,
) -> bool {
    pending.is_some_and(|intent| {
        app.pending_delivery_recipient(task, intent).as_deref() == Some(agent)
    })
}

impl RecipientAddress {
    fn capture(
        app: &AppState,
        project: &str,
        task: &str,
        parent: Option<&str>,
        agent: &str,
    ) -> Option<Self> {
        let owner = app.agent_of_this_project(project, agent).ok()?;
        let generation = app.mcp_conversation_generation(&owner, agent).ok()?;
        let scope = recipient_scope(app, project, task, parent, &generation);
        Some(Self { generation, scope })
    }

    fn revalidate<'a, T>(
        &self,
        state: &'a AppMutex,
        timer: &'a FrameTimer,
        app: LockedFor<'a, AppState>,
        project: &str,
        current: impl FnOnce() -> Result<Option<T>, crate::store::StoreError>,
    ) -> Result<Option<(LockedFor<'a, AppState>, T)>, String> {
        self.guard(&app, project)?;
        let grant = ActiveReservation::enter(Reservation::from(app));
        let Some(current) = current().map_err(|error| error.to_string())? else {
            return Ok(None);
        };
        let app = timer.lock_reserved(state, grant.leave());
        self.guard(&app, project)?;
        Ok(Some((app, current)))
    }

    fn guard(&self, app: &AppState, project: &str) -> Result<(), String> {
        let owner = app.agent_of_this_project(project, &self.generation.agent_id)?;
        if owner != self.generation.entity_id {
            return Err("task notice recipient changed owners before delivery".into());
        }
        self.generation.guard(app)
    }

    fn claim<'a>(
        &self,
        state: &'a AppMutex,
        timer: &'a FrameTimer,
        project: &str,
        task: &str,
        parent: Option<&str>,
    ) -> LockedFor<'a, AppState> {
        if let Some(scope) = &self.scope {
            let grant = state
                .scopes()
                .reserve(timer.family(), scope.clone(), None)
                .expect("unbounded tracker notice admission");
            let app = timer.lock_reserved(state, grant);
            if recipient_scope(&app, project, task, parent, &self.generation).as_ref()
                == Some(scope)
            {
                return app;
            }
        }
        timer.lock(state)
    }
}

fn recipient_scope(
    app: &AppState,
    project: &str,
    task: &str,
    parent: Option<&str>,
    generation: &McpConversationGeneration,
) -> Option<ScopeSet> {
    // Task and recipient ownership are checked against the live scope index.
    // Pending registry and secret reconciliation does not change those checks.
    let mut scope = ScopeSet::builder();
    for id in std::iter::once(task).chain(parent) {
        let owner = app
            .resolve_scope_owner(Some(&ScopeKey::Task(id.into())), None)
            .ok()?;
        if owner.project.as_deref() != Some(project) {
            return None;
        }
        scope = scope.shared(&owner, ScopeLevel::Task);
    }
    for member in &app.task_notice_owners(&generation.entity_id, &generation.agent_id)? {
        scope = scope
            .exclusive(member, ScopeLevel::Record)
            .exclusive(member, ScopeLevel::Conversation)
            .exclusive(member, ScopeLevel::Agent);
    }
    Some(scope.build())
}
