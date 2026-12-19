//! A filing reserves its new ID before inserting it. Existing parent and
//! prerequisite rows are resolved again after a wait.

use super::mutation::add_agent_claims;
use crate::app::mcp::McpConversationGeneration;
use crate::app::scopes::{
    ActiveReservation, OwnerChain, Reservation, ScopeKey, ScopeLevel, ScopeSet,
};
use crate::app::{AppMutex, AppState};
use crate::mcp::BridgeAction;
use crate::store::{Store, WaitingOnEdge};
use crate::timing::{FrameTimer, LockedFor};
use crate::tracker::{Actor, ParentChange, Placement, Task};
use std::collections::BTreeSet;

pub(in crate::app) struct Filing<'a> {
    pub(in crate::app) task_id: String,
    placement: &'a Placement,
    waiting_on: &'a [WaitingOnEdge],
}

impl<'a> Filing<'a> {
    pub(in crate::app) fn for_action(action: &'a BridgeAction) -> Option<Self> {
        let (action, waiting_on) = match action {
            BridgeAction::TrackerWithWaitingOn {
                wrapped,
                waiting_on,
            } => (wrapped.as_ref(), waiting_on.as_slice()),
            action => (action, &[][..]),
        };
        let BridgeAction::TrackerCreateTask { placement, .. } = action else {
            return None;
        };
        Some(Self {
            task_id: crate::tracker::new_task_id(),
            placement,
            waiting_on,
        })
    }

    pub(in crate::app) fn claim<'s>(
        &self,
        state: &'s AppMutex,
        timer: &'s FrameTimer,
        caller: &McpConversationGeneration,
    ) -> Option<LockedFor<'s, AppState>> {
        let mut app = state.lock_agent(timer, &caller.entity_id, &caller.agent_id);
        if crate::app::runtime::agents::scoped::spawn::device(&app) {
            return Some(app);
        }
        let store = app.tracker_store().ok()?.clone();
        for _ in 0..=3 {
            let project = app.projects.project_id_of(&caller.entity_id)?.to_owned();
            let project_key = app.tracker_project_path(&project).ok()?;
            let active = ActiveReservation::enter(Reservation::from(app));
            let related = self.related_tasks(&store, &project_key);
            app = timer.lock_reserved(state, active.leave());
            let required = self.scope(&app, caller, &project, related?)?;
            if app.reservation().set() == &required {
                return Some(app);
            }
            let grant = Reservation::from(app)
                .recompute(state.scopes(), required, None)
                .ok()?;
            app = timer.lock_reserved(state, grant);
        }
        None
    }

    fn related_tasks(&self, store: &Store, project: &str) -> Option<BTreeSet<String>> {
        store
            .read_task_projection(|read| {
                let mut tasks: BTreeSet<_> = self
                    .waiting_on
                    .iter()
                    .map(|edge| edge.task_id().to_owned())
                    .collect();
                if let Some(ParentChange::Under(parent)) = &self.placement.parent {
                    let mut draft = Task::drafted(project, "", Actor::Build, "");
                    draft.id.clone_from(&self.task_id);
                    tasks.extend(crate::tracker::placement::checked_parent_chain(
                        &draft,
                        parent,
                        |id| {
                            read.load_tracker_task(id)
                                .map_err(|error| error.to_string())
                        },
                    )?);
                }
                Ok(tasks)
            })
            .ok()
    }

    fn scope(
        &self,
        app: &AppState,
        caller: &McpConversationGeneration,
        project: &str,
        related: BTreeSet<String>,
    ) -> Option<ScopeSet> {
        if app.device_lifecycle_dirty.get()
            || app.projects.project_id_of(&caller.entity_id) != Some(project)
        {
            return None;
        }
        let draft = OwnerChain {
            task: Some(self.task_id.clone()),
            ..OwnerChain::project(project)
        };
        let mut claims = ScopeSet::builder().exclusive(&draft, ScopeLevel::Task);
        for id in related {
            let owner = app
                .resolve_scope_owner(Some(&ScopeKey::Task(id)), None)
                .ok()?;
            if owner.project.as_deref() != Some(project) {
                return None;
            }
            claims = claims.exclusive(&owner, ScopeLevel::Task);
        }
        Some(add_agent_claims(app, claims, &caller.entity_id, &caller.agent_id)?.build())
    }
}
