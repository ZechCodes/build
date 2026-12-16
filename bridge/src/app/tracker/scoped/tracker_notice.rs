//! Deliver a committed move under one recipient's grant at a time.
use super::super::notices::finished_untrack;
use super::super::subtask_notices::{parent_notice_agent, parent_with_finished_children};
use super::super::{notices::TrackerNotices, StoredAnswer, TaskWrite};
use crate::app::mcp::McpConversationGeneration;
use crate::app::scopes::{ActiveReservation, Reservation, ScopeKey, ScopeLevel, ScopeSet};
use crate::app::transactions::AgentWrite;
use crate::app::{AppMutex, AppState};
use crate::store::Store;
use crate::thread::{TaskEnvelope, TaskNotice};
use crate::timing::{FrameTimer, LockedFor};
use crate::tracker::{Task, TaskEvent, TaskEventKind};

pub(super) struct PlannedNotices {
    content: NoticeContent,
    recipients: Vec<Recipient>,
}

struct NoticeContent {
    envelope: TaskEnvelope,
    notice: TaskNotice,
}

struct Recipient {
    address: RecipientAddress,
    event: TaskEvent,
    finishing: bool,
    body: String,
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
    let last = write.events.last()?;
    let TrackerNotices {
        envelope,
        notice,
        recipients,
    } = app.prepare_tracker_notices(write)?;
    let recipients = recipients
        .into_iter()
        .filter_map(|(agent, body)| {
            let finished = write
                .events
                .iter()
                .find(|event| finished_untrack(event) == Some(&agent));
            Some(Recipient {
                address: RecipientAddress::capture(app, project, &write.task.id, None, &agent)?,
                event: finished.unwrap_or(last).clone(),
                finishing: finished.is_some(),
                body,
            })
        })
        .collect();
    Some(PlannedNotices {
        content: NoticeContent { envelope, notice },
        recipients,
    })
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
                store.parent_notice_is_current(
                    child,
                    &self.parent.id,
                    &generation.agent_id,
                    &self.move_event,
                )
            })
            .and_then(|app| {
                if let Some(app) = app {
                    AgentWrite::reserved(state, timer, app).post_parent_notice(
                        &generation.entity_id,
                        &generation.agent_id,
                        &self.parent,
                    )?;
                }
                Ok(())
            });
        if let Err(error) = delivered {
            eprintln!(
                "tell {} sub-tasks of #{} are done: {error}",
                generation.agent_id, self.parent.number
            );
        }
    }
}

impl PlannedNotices {
    pub(super) fn deliver(
        self,
        state: &AppMutex,
        timer: &FrameTimer,
        store: &Store,
        project: &str,
        task: &Task,
    ) {
        for recipient in self.recipients {
            let agent = recipient.address.generation.agent_id.clone();
            if let Err(error) = recipient.deliver(state, timer, store, project, task, &self.content)
            {
                eprintln!("notify {agent} about task #{}: {error}", task.number);
            }
        }
    }
}

impl Recipient {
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
        let Some(app) = self.address.revalidate(state, timer, app, project, || {
            store.tracker_notice_is_current(task, &self.event, &generation.agent_id, self.finishing)
        })?
        else {
            return Ok(());
        };
        AgentWrite::reserved(state, timer, app).deliver_tracker_notice(
            &generation.entity_id,
            &generation.agent_id,
            content.envelope.clone(),
            content.notice.clone(),
            self.body,
        )
    }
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

    fn revalidate<'a>(
        &self,
        state: &'a AppMutex,
        timer: &'a FrameTimer,
        app: LockedFor<'a, AppState>,
        project: &str,
        current: impl FnOnce() -> Result<bool, crate::store::StoreError>,
    ) -> Result<Option<LockedFor<'a, AppState>>, String> {
        self.guard(&app, project)?;
        let grant = ActiveReservation::enter(Reservation::from(app));
        if !current().map_err(|error| error.to_string())? {
            return Ok(None);
        }
        let app = timer.lock_reserved(state, grant.leave());
        self.guard(&app, project)?;
        Ok(Some(app))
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
    if app.device_lifecycle_dirty.get() {
        return None;
    }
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
