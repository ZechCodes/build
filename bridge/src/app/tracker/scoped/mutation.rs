//! Resolve a task write's current neighbors and notice owners before dispatch.

use super::super::{AssignTarget, StoredAnswer};
use super::{board::edit_claims, task_project_identity};
use crate::app::scopes::{
    ActiveReservation, Reservation, ScopeKey, ScopeLevel, ScopeMode, ScopeSetBuilder,
};
use crate::app::{mcp::McpConversationGeneration, AppMutex, AppState};
use crate::mcp::BridgeAction;
use crate::store::{Store, TaskEditFootprint};
use crate::timing::{FrameTimer, LockedFor};
use crate::tracker::{Assignee, ParentChange, Task, DONE_STATUS};
use std::collections::BTreeSet;

/// Evidence from the authenticated MCP admission, kept with the action until
/// its writer has checked the task graph or used the preallocated task ID.
pub(in crate::app) enum TaskAdmission {
    Unscoped,
    Filing(String),
    Edit(TaskEditFootprint),
}

impl TaskAdmission {
    pub(in crate::app) fn filing_id(&self) -> Option<&str> {
        match self {
            Self::Filing(id) => Some(id),
            _ => None,
        }
    }

    pub(in crate::app) fn footprint(&self) -> Option<&TaskEditFootprint> {
        match self {
            Self::Edit(footprint) => Some(footprint),
            _ => None,
        }
    }
}

#[derive(Default)]
pub(in crate::app) struct Mutation<'a> {
    task_id: String,
    workspace: Option<&'a str>,
    parent: Option<ParentChange>,
    waiting_on: Vec<&'a str>,
    caller: Option<&'a McpConversationGeneration>,
    may_notify_parent: bool,
    quiet: bool,
    assignment: Option<AssignTarget>,
}

impl<'a> Mutation<'a> {
    pub(super) fn comment(task_id: String) -> Self {
        Self {
            task_id,
            ..Self::default()
        }
    }

    pub(super) fn assignment(task_id: String, assignee: Option<&serde_json::Value>) -> Self {
        let assignment = assignee.and_then(|target| AssignTarget::parse(Some(target)).ok());
        Self {
            task_id,
            quiet: assignment.is_none(),
            assignment,
            ..Self::default()
        }
    }

    pub(in crate::app) fn for_task(
        task_id: &str,
        caller: Option<&'a McpConversationGeneration>,
    ) -> Self {
        Self {
            task_id: task_id.to_owned(),
            caller,
            ..Self::default()
        }
    }

    pub(in crate::app) fn for_comment(
        task_id: &str,
        caller: Option<&'a McpConversationGeneration>,
        may_notify_parent: bool,
    ) -> Self {
        Self {
            may_notify_parent,
            ..Self::for_task(task_id, caller)
        }
    }

    pub(in crate::app::tracker) fn for_assignment_followup(
        task_id: &str,
        caller: &'a McpConversationGeneration,
    ) -> Self {
        Self {
            quiet: true,
            ..Self::for_task(task_id, Some(caller))
        }
    }

    pub(in crate::app) fn for_mcp(
        action: &'a BridgeAction,
        caller: &'a McpConversationGeneration,
    ) -> Option<Self> {
        let mut mutation = Self {
            caller: Some(caller),
            ..Self::default()
        };
        let action = match action {
            BridgeAction::TrackerWithWaitingOn {
                wrapped,
                waiting_on,
            } if matches!(wrapped.as_ref(), BridgeAction::TrackerLinkTask { .. }) => {
                mutation.waiting_on = waiting_on.iter().map(|edge| edge.task_id()).collect();
                wrapped.as_ref()
            }
            other => other,
        };
        let target = match action {
            BridgeAction::TrackerAssignTask {
                task_id, assignee, ..
            } => {
                let target = super::super::tools::provider_for_harness(assignee);
                mutation.assignment = AssignTarget::parse(Some(&target)).ok();
                mutation.quiet = mutation.assignment.is_none();
                task_id
            }
            BridgeAction::TrackerRetryTaskDelivery { task_id, .. } => {
                mutation.quiet = true;
                task_id
            }
            BridgeAction::TrackerReviewCommentTask {
                task_id, opinion, ..
            } => {
                mutation.may_notify_parent = opinion.is_some();
                task_id
            }
            BridgeAction::TrackerCommentTask { task_id, .. }
            | BridgeAction::TrackerLabelTask { task_id, .. }
            | BridgeAction::TrackerCloseTask { task_id, .. } => task_id,
            BridgeAction::TrackerTrackTask { task_id }
            | BridgeAction::TrackerUntrackTask { task_id } => {
                mutation.quiet = true;
                task_id
            }
            BridgeAction::TrackerMoveTask {
                task_id, status, ..
            } => {
                mutation.may_notify_parent =
                    crate::tracker::normalize_status(status) == Some(DONE_STATUS);
                task_id
            }
            BridgeAction::TrackerPlaceTask {
                task_id, placement, ..
            } => {
                mutation.parent = placement.parent.clone();
                task_id
            }
            BridgeAction::TrackerLinkTask {
                task_id,
                workspace_id,
                parent_task_id,
                ..
            } => {
                mutation.workspace = workspace_id.as_deref().map(str::trim);
                mutation.parent = parent_task_id
                    .as_deref()
                    .map(|id| ParentChange::Under(crate::renamed_ids::current_id(id.trim())));
                task_id
            }
            BridgeAction::TrackerUnlinkWaitingOn {
                task_id,
                waiting_on,
                ..
            } => {
                // Unlink publishes the graph change without posting to trackers.
                mutation.quiet = true;
                mutation.waiting_on = waiting_on.iter().map(String::as_str).collect();
                task_id
            }
            _ => return None,
        };
        mutation.task_id = crate::renamed_ids::current_id(target.trim());
        Some(mutation)
    }

    pub(in crate::app) fn task_id(&self) -> &str {
        &self.task_id
    }

    pub(in crate::app) fn claim<'s>(
        &self,
        state: &'s AppMutex,
        timer: &'s FrameTimer,
        app: LockedFor<'s, AppState>,
    ) -> Option<LockedFor<'s, AppState>> {
        self.claim_for_write(state, timer, app)
            .map(|(guard, _)| guard)
    }

    /// Release the app guard to read SQLite. A new grant always prompts a
    /// fresh read. Keep the admitted footprint for the transaction that
    /// validates it alongside the task version.
    pub(in crate::app) fn claim_for_write<'s>(
        &self,
        state: &'s AppMutex,
        timer: &'s FrameTimer,
        mut app: LockedFor<'s, AppState>,
    ) -> Option<(LockedFor<'s, AppState>, TaskAdmission)> {
        if app
            .reservation()
            .covers(&ScopeKey::Device, ScopeMode::Exclusive)
        {
            return Some((app, TaskAdmission::Unscoped));
        }
        let store = app.tracker_store().ok()?.clone();
        for _ in 0..=3 {
            if app.device_lifecycle_dirty.get() {
                return None;
            }
            let (project, project_key) = task_project_identity(&app, &self.task_id).ok()?;
            let active = ActiveReservation::enter(Reservation::from(app));
            let prepared = self
                .load(&store, &project_key)
                .and_then(|prepared| self.with_owner(&store, prepared));
            app = timer.lock_reserved(state, active.leave());
            let prepared = prepared?;
            let mut claims = self.claims(&app, &project, &prepared)?;
            if let Some(caller) = self.caller {
                claims = claim_caller(&app, claims, caller, &project)?;
            }
            let required = claims.build();
            if app.reservation().set() == &required {
                return Some((app, TaskAdmission::Edit(prepared.footprint)));
            }
            let next = Reservation::from(app)
                .recompute(state.scopes(), required, None)
                .ok()?;
            app = timer.lock_reserved(state, next);
        }
        None
    }

    fn claims(
        &self,
        app: &AppState,
        project: &str,
        prepared: &Prepared,
    ) -> Option<ScopeSetBuilder> {
        if let Some(target) = &self.assignment {
            // An exact operation replay remains read-only after the previous
            // target retires. Other requests will refuse before writing.
            if app.validate_task_delivery_target(project, target).is_err() {
                return edit_claims(app, project, &self.task_id, &prepared.footprint);
            }
            return app.task_delivery_claims(
                &prepared.task,
                target,
                &serde_json::Value::Null,
                self.caller.map(|caller| caller.agent_id.as_str()),
                &prepared.footprint,
            );
        }
        let mut claims = edit_claims(app, project, &self.task_id, &prepared.footprint)?;
        for agent in prepared.recipients.iter().map(String::as_str) {
            claims = claim_agent(app, claims, agent)?;
        }
        Some(claims)
    }

    fn load(&self, store: &Store, project: &str) -> Option<Prepared> {
        store
            .read_task_projection(|read| {
                let Some(task) = read.load_tracker_task(&self.task_id).stored()? else {
                    return Ok(None);
                };
                if task.project_path != project {
                    return Ok(None);
                }
                let proposed = self.proposed_task(&task);
                let Some(mut footprint) = read.task_edit_footprint(&task, &proposed).stored()?
                else {
                    return Ok(None);
                };
                // Claim even the first proposed link, and do so when the
                // task's bounded list would make the add a no-op.
                footprint
                    .workspaces
                    .extend(self.workspace.map(str::to_owned));
                footprint.tasks.extend(
                    self.waiting_on
                        .iter()
                        .map(|id| crate::renamed_ids::current_id(id.trim())),
                );
                let parent = if self.may_notify_parent && task.status != DONE_STATUS {
                    match task.links.parent_task_id.as_deref() {
                        Some(id) => read.load_tracker_task(id).stored()?,
                        None => None,
                    }
                } else {
                    None
                };
                let caller = self.caller.map(|caller| caller.agent_id.as_str());
                let recipients = task
                    .trackers
                    .iter()
                    .filter(|agent| !self.quiet && Some(agent.as_str()) != caller)
                    .cloned()
                    .chain(parent.and_then(|row| match row.assignee {
                        Some(Assignee::Agent { agent_id }) => Some(agent_id),
                        _ => None,
                    }))
                    .collect();
                Ok(Some(Prepared {
                    task,
                    footprint,
                    recipients,
                }))
            })
            .ok()
            .flatten()
    }

    /// An agent's comment may be handed to the task's owner, which need not
    /// track it.
    fn with_owner(&self, store: &Store, mut prepared: Prepared) -> Option<Prepared> {
        if self.caller.is_some() && !self.quiet {
            let owner = store.comment_owner(&self.task_id).ok()?;
            prepared.recipients.extend(owner);
        }
        Some(prepared)
    }

    fn proposed_task(&self, task: &Task) -> Task {
        let mut proposed = task.clone();
        match &self.parent {
            Some(ParentChange::TopLevel) => proposed.links.parent_task_id = None,
            Some(ParentChange::Under(id)) => proposed.links.parent_task_id = Some(id.clone()),
            None => {}
        }
        proposed
    }
}

struct Prepared {
    task: Task,
    footprint: TaskEditFootprint,
    recipients: BTreeSet<String>,
}

pub(in crate::app::tracker) fn claim_agent(
    app: &AppState,
    claims: ScopeSetBuilder,
    agent: &str,
) -> Option<ScopeSetBuilder> {
    let Some(owner) = app.entity_of_agent(agent) else {
        // An unavailable recipient is skipped by the existing notice writer.
        return Some(claims);
    };
    add_agent_claims(app, claims, &owner, agent)
}

fn claim_caller(
    app: &AppState,
    claims: ScopeSetBuilder,
    caller: &McpConversationGeneration,
    project: &str,
) -> Option<ScopeSetBuilder> {
    (app.projects.project_id_of(&caller.entity_id) == Some(project)).then_some(())?;
    add_agent_claims(app, claims, &caller.entity_id, &caller.agent_id)
}

pub(in crate::app) fn add_agent_claims(
    app: &AppState,
    mut claims: ScopeSetBuilder,
    owner: &str,
    agent: &str,
) -> Option<ScopeSetBuilder> {
    for member in app.task_notice_owners(owner, agent)? {
        claims = claims
            .exclusive(&member, ScopeLevel::Record)
            .exclusive(&member, ScopeLevel::Conversation)
            .exclusive(&member, ScopeLevel::Agent);
    }
    Some(claims)
}
