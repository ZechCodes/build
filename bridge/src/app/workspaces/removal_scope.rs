//! A removal settles under its own rows: the removed workspace and its
//! aliases exclusively, the runs it deletes and the tasks it notes. Anything
//! the published owners cannot resolve falls back to the device.
use crate::app::read_context::ReadContext;
use crate::app::scopes::{ScopeKey, ScopeLevel, ScopeSet};
use crate::app::{AppMutex, AppState};
use crate::timing::{FrameTimer, LockedFor};

pub(in crate::app) struct RemovalScope<'a> {
    pub(in crate::app) workspaces: Vec<&'a str>,
    pub(in crate::app) runs: &'a [String],
    pub(in crate::app) tasks: Vec<&'a str>,
}

impl RemovalScope<'_> {
    pub(in crate::app) fn lock_settlement<'s>(
        &self,
        state: &'s AppMutex,
        timer: &'s FrameTimer,
    ) -> LockedFor<'s, AppState> {
        state
            .reserve_published(timer, |context| self.claims(context))
            .unwrap_or_else(|_| timer.lock(state))
    }

    fn claims(&self, context: &ReadContext) -> Option<ScopeSet> {
        let mut claims = ScopeSet::builder();
        for workspace in &self.workspaces {
            let owner = context.workspace_scope_owner(workspace)?;
            claims = claims.exclusive(&owner, ScopeLevel::Workspace);
        }
        for run in self.runs {
            let owner = context
                .resolve_scope_owner(Some(&ScopeKey::Run(run.clone())), None)
                .ok()?;
            claims = claims.exclusive(&owner, ScopeLevel::Record);
        }
        for task in &self.tasks {
            let owner = context
                .resolve_scope_owner(Some(&ScopeKey::Task((*task).to_owned())), None)
                .ok()?;
            claims = claims.exclusive(&owner, ScopeLevel::Task);
        }
        Some(claims.build())
    }
}
