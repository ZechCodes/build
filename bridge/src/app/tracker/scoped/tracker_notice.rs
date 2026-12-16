//! Deliver a committed move under one recipient's grant at a time.
use super::super::notices::finished_untrack;
use super::super::{notices::TrackerNotices, TaskWrite};
use crate::app::mcp::McpConversationGeneration;
use crate::app::scopes::{ActiveReservation, Reservation, ScopeKey, ScopeLevel, ScopeSet};
use crate::app::transactions::AgentWrite;
use crate::app::{AppMutex, AppState};
use crate::store::Store;
use crate::thread::{TaskEnvelope, TaskNotice};
use crate::timing::{FrameTimer, LockedFor};
use crate::tracker::{Task, TaskEvent};

pub(super) struct PlannedNotices {
    content: NoticeContent,
    recipients: Vec<Recipient>,
}

struct NoticeContent {
    envelope: TaskEnvelope,
    notice: TaskNotice,
}

struct Recipient {
    generation: McpConversationGeneration,
    scope: Option<ScopeSet>,
    event: TaskEvent,
    finishing: bool,
    body: String,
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
            let owner = app.agent_of_this_project(project, &agent).ok()?;
            let generation = app.mcp_conversation_generation(&owner, &agent).ok()?;
            let finished = write
                .events
                .iter()
                .find(|event| finished_untrack(event) == Some(&agent));
            Some(Recipient {
                scope: recipient_scope(app, project, &write.task.id, &generation),
                generation,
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
            let agent = recipient.generation.agent_id.clone();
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
        let app = self.claim(state, timer, project, &task.id);
        self.guard(&app, project)?;
        let grant = ActiveReservation::enter(Reservation::from(app));
        let current = store
            .tracker_notice_is_current(task, &self.event, &self.generation.agent_id, self.finishing)
            .map_err(|error| error.to_string())?;
        if !current {
            return Ok(());
        }
        let app = timer.lock_reserved(state, grant.leave());
        self.guard(&app, project)?;
        AgentWrite::reserved(state, timer, app).deliver_tracker_notice(
            &self.generation.entity_id,
            &self.generation.agent_id,
            content.envelope.clone(),
            content.notice.clone(),
            self.body,
        )
    }

    fn guard(&self, app: &AppState, project: &str) -> Result<(), String> {
        let owner = app.agent_of_this_project(project, &self.generation.agent_id)?;
        if owner != self.generation.entity_id {
            return Err("task tracker changed owners before notice delivery".into());
        }
        self.generation.guard(app)
    }

    fn claim<'a>(
        &self,
        state: &'a AppMutex,
        timer: &'a FrameTimer,
        project: &str,
        task: &str,
    ) -> LockedFor<'a, AppState> {
        if let Some(scope) = &self.scope {
            let grant = state
                .scopes()
                .reserve(timer.family(), scope.clone(), None)
                .expect("unbounded tracker notice admission");
            let app = timer.lock_reserved(state, grant);
            if recipient_scope(&app, project, task, &self.generation).as_ref() == Some(scope) {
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
    generation: &McpConversationGeneration,
) -> Option<ScopeSet> {
    if app.device_lifecycle_dirty.get() {
        return None;
    }
    let task = app
        .resolve_scope_owner(Some(&ScopeKey::Task(task.into())), None)
        .ok()?;
    if task.project.as_deref() != Some(project) {
        return None;
    }
    let context = app.read_context.load();
    let members = context
        .as_deref()?
        .delivery_owners(&generation.entity_id, Some(&generation.agent_id))?;
    let mut scope = ScopeSet::builder().shared(&task, ScopeLevel::Task);
    for member in &members {
        if !matches!(member.record, Some(ScopeKey::Run(_)))
            || app
                .resolve_scope_owner(None, Some(member.agent.as_deref()?))
                .ok()
                .as_ref()
                != Some(member)
        {
            return None;
        }
        scope = scope
            .exclusive(member, ScopeLevel::Record)
            .exclusive(member, ScopeLevel::Conversation)
            .exclusive(member, ScopeLevel::Agent);
    }
    Some(scope.build())
}
