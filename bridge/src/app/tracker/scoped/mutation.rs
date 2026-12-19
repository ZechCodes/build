//! Resolve a task write's current neighbors and notice owners before dispatch.

use super::super::StoredAnswer;
use super::{board::edit_claims, task_project_identity};
use crate::app::scopes::{
    ActiveReservation, Reservation, ScopeKey, ScopeLevel, ScopeMode, ScopeSetBuilder,
};
use crate::app::{mcp::McpConversationGeneration, AppMutex, AppState};
use crate::mcp::BridgeAction;
use crate::store::{Store, TaskEditFootprint};
use crate::timing::{FrameTimer, LockedFor};
use crate::tracker::{Assignee, ParentChange, Task};
use std::collections::BTreeSet;

#[derive(Default)]
pub(in crate::app) struct Mutation<'a> {
    task_id: String,
    workspace: Option<&'a str>,
    parent: Option<ParentChange>,
    waiting_on: Vec<&'a str>,
    caller: Option<&'a McpConversationGeneration>,
    may_notify_parent: bool,
}

impl<'a> Mutation<'a> {
    pub(super) fn comment(task_id: String) -> Self {
        Self {
            task_id,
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
            BridgeAction::TrackerCommentTask { task_id, .. }
            | BridgeAction::TrackerReviewCommentTask { task_id, .. }
            | BridgeAction::TrackerLabelTask { task_id, .. }
            | BridgeAction::TrackerCloseTask { task_id, .. }
            | BridgeAction::TrackerTrackTask { task_id }
            | BridgeAction::TrackerUntrackTask { task_id } => task_id,
            BridgeAction::TrackerMoveTask { task_id, .. } => {
                mutation.may_notify_parent = true;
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

    /// Release the app guard to read SQLite. A new grant always prompts a
    /// fresh read. Only the final grant and authenticated caller reach the
    /// existing synchronous writer, which retains its own version checks.
    pub(in crate::app) fn claim<'s>(
        &self,
        state: &'s AppMutex,
        timer: &'s FrameTimer,
        mut app: LockedFor<'s, AppState>,
    ) -> Option<LockedFor<'s, AppState>> {
        if app
            .reservation()
            .covers(&ScopeKey::Device, ScopeMode::Exclusive)
        {
            return Some(app);
        }
        let store = app.tracker_store().ok()?.clone();
        for _ in 0..=3 {
            if app.device_lifecycle_dirty.get() {
                return None;
            }
            let (project, project_key) = task_project_identity(&app, &self.task_id).ok()?;
            let active = ActiveReservation::enter(Reservation::from(app));
            let prepared = self.load(&store, &project_key);
            app = timer.lock_reserved(state, active.leave());
            let prepared = prepared?;
            let mut claims = edit_claims(&app, &project, &self.task_id, &prepared.footprint)?;
            for agent in prepared.recipients.iter().map(String::as_str) {
                claims = claim_agent(&app, claims, agent)?;
            }
            if let Some(caller) = self.caller {
                claims = claim_caller(&app, claims, caller, &project)?;
            }
            let required = claims.build();
            if app.reservation().set() == &required {
                return Some(app);
            }
            let next = Reservation::from(app)
                .recompute(state.scopes(), required, None)
                .ok()?;
            app = timer.lock_reserved(state, next);
        }
        None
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
                let parent = if self.may_notify_parent {
                    match task.links.parent_task_id.as_deref() {
                        Some(id) => read.load_tracker_task(id).stored()?,
                        None => None,
                    }
                } else {
                    None
                };
                let recipients = task
                    .trackers
                    .into_iter()
                    .chain(parent.and_then(|row| match row.assignee {
                        Some(Assignee::Agent { agent_id }) => Some(agent_id),
                        _ => None,
                    }))
                    .collect();
                Ok(Some(Prepared {
                    footprint,
                    recipients,
                }))
            })
            .ok()
            .flatten()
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
    footprint: TaskEditFootprint,
    recipients: BTreeSet<String>,
}

fn claim_agent(app: &AppState, claims: ScopeSetBuilder, agent: &str) -> Option<ScopeSetBuilder> {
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
