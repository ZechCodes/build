//! Shared app handles retain the published owner index outside the state
//! mutex, so discovery and queueing never require a state guard.
use super::{OwnerChain, ScopeLevel, ScopeSet};
use crate::app::{mcp::McpConversationGeneration, runtime::agents, tracker, workspaces};
use crate::app::{read_context::ReadContextSlot, AppGuard, AppState};
use crate::timing::{FrameTimer, LockedFor, ScopedMutex};
use serde_json::Value;
use std::sync::{Arc, TryLockResult};

pub struct AppMutex {
    state: ScopedMutex<AppState>,
    owners: ReadContextSlot,
}

impl AppMutex {
    pub fn new(app: AppState) -> Self {
        Self {
            owners: Arc::clone(&app.read_context),
            state: ScopedMutex::new(app),
        }
    }

    #[cfg(test)]
    pub(in crate::app) fn into_state(self) -> AppState {
        let mut app = self.state.into_inner().unwrap();
        app.self_handle = None;
        app
    }

    /// Every hook must account for all effects of its verb. Unknown ownership
    /// (including a cold read context) keeps the whole-device exclusion.
    pub(in crate::app) fn dispatch_lock<'a>(
        &'a self,
        timer: &'a FrameTimer,
        verb: &str,
        params: &Value,
        caller: Option<&McpConversationGeneration>,
    ) -> Result<LockedFor<'a, AppState>, &'static str> {
        self.reserve_dispatch(timer, || {
            let published = self.owners.load();
            let context = published.as_deref()?;
            agents::scoped::scope(context, verb, params, caller)
                .or_else(|| tracker::scoped::scope(context, verb, params, caller))
                .or_else(|| workspaces::scoped::scope(context, verb, params, caller))
        })
    }

    pub(in crate::app) fn reserve_dispatch<'a>(
        &'a self,
        timer: &'a FrameTimer,
        mut resolve: impl FnMut() -> Option<ScopeSet>,
    ) -> Result<LockedFor<'a, AppState>, &'static str> {
        let Some(initial) = resolve() else {
            return Ok(timer.lock(self));
        };
        let mut grant = self
            .scopes()
            .reserve(timer.family(), initial, None)
            .expect("unbounded reservation");
        for retries in 0..=3 {
            let current = resolve();
            if current.as_ref() == Some(grant.set()) {
                return Ok(timer.lock_reserved(self, grant));
            }
            timer.record_scope_wait(grant.waited());
            let Some(changed) = current else {
                drop(grant);
                return Ok(timer.lock(self));
            };
            if retries == 3 {
                break;
            }
            grant = grant
                .recompute(self.scopes(), changed, None)
                .expect("unbounded reservation");
        }
        Err("scope ownership changed during admission")
    }

    pub(in crate::app) fn try_project_read(&self, project: &str) -> TryLockResult<AppGuard<'_>> {
        let set = ScopeSet::builder()
            .shared(&OwnerChain::project(project), ScopeLevel::Project)
            .build();
        self.try_scoped("project.source.probe", set)
    }
}

impl std::ops::Deref for AppMutex {
    type Target = ScopedMutex<AppState>;
    fn deref(&self) -> &Self::Target {
        &self.state
    }
}

impl AppState {
    /// Boot and direct, single-owner callers have no shared state to exclude.
    pub(in crate::app) fn assert_record_scope(&self, key: impl FnOnce() -> super::ScopeKey) {
        if super::CHECK_ORDER && (self.self_handle.is_some() || super::is_entered()) {
            let key = key();
            super::assert_exclusive(&key);
            // A borrowed record stays in the committed index. A narrower
            // grant must include every alias, even if its record ID is right.
            super::ENTERED.with_borrow(|active| {
                let grant = active.as_ref().expect("record scope");
                if grant.covers(&super::ScopeKey::Device, super::ScopeMode::Exclusive) {
                    return;
                }
                if let Ok(owner) = self.resolve_scope_owner(Some(&key), None) {
                    let required = ScopeSet::builder()
                        .exclusive(&owner, ScopeLevel::Record)
                        .build();
                    for (ancestor, mode) in required.0 {
                        assert!(
                            grant.covers(&ancestor, mode),
                            "missing record ancestor {ancestor:?}"
                        );
                    }
                }
            });
        }
    }
}
