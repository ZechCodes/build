//! Shared app handles retain the published owner index outside the state
//! mutex, so discovery and queueing never require a state guard.
use super::{OwnerChain, Reservation, ScopeKey, ScopeLevel, ScopeMode, ScopeSet};
use crate::app::read_context::{ReadContext, ReadContextSlot};
use crate::app::{mcp::McpConversationGeneration, runtime::agents, tracker, workspaces};
use crate::app::{AppGuard, AppState};
use crate::timing::{FrameTimer, LockedFor, ScopedMutex};
use serde_json::Value;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, TryLockResult};

pub struct AppMutex {
    state: ScopedMutex<AppState>,
    owners: ReadContextSlot,
    signals: crate::app::device_signals::DeviceSignals,
    // Only the delivery sweep uses this queue. RPC delivery owns its
    // settlement separately and continues to wait for its result.
    pub(in crate::app) delivery_settlements: Mutex<VecDeque<tracker::DeliverySettlement>>,
    // The same registry as `AppState::task_deliveries`, reached off-lock.
    pub(in crate::app) task_deliveries: tracker::TaskDeliveryReservations,
    pub(in crate::app) lifecycle_dirty: crate::app::device_lifecycle::DirtyFlag,
    // Installed before the state is shared, so admission never needs a guard.
    update_admission: arc_swap::ArcSwapOption<crate::update::AdmissionGate>,
    // Attached at startup before sharing. Without it, writers that admit
    // off-lock take their locked route instead. A copy taken at
    // construction: later changes to `AppState::store` do not reach it.
    store: Option<crate::store::Store>,
}

impl AppMutex {
    pub fn new(app: AppState) -> Self {
        Self {
            owners: Arc::clone(&app.read_context),
            signals: app.device_signals.clone(),
            lifecycle_dirty: app.device_lifecycle_dirty.clone(),
            update_admission: arc_swap::ArcSwapOption::new(app.update_admission()),
            store: app.store.clone(),
            task_deliveries: app.task_deliveries.clone(),
            state: ScopedMutex::new(app),
            delivery_settlements: Mutex::default(),
        }
    }

    /// Device-wide signals that need no admission: reachable while any
    /// request holds the app mutex or waits for the device.
    pub(in crate::app) fn signals(&self) -> &crate::app::device_signals::DeviceSignals {
        &self.signals
    }

    pub(in crate::app) fn update_admission(&self) -> Option<Arc<crate::update::AdmissionGate>> {
        self.update_admission.load_full()
    }

    /// Fixtures that share their state before installing the update service.
    #[cfg(test)]
    pub(in crate::app) fn install_update_service(
        &self,
        updates: Arc<crate::update::UpdateService>,
    ) {
        self.update_admission.store(Some(updates.admission()));
        self.lock().unwrap().updates = Some(updates);
    }

    pub(in crate::app) fn store(&self) -> Option<crate::store::Store> {
        self.store.clone()
    }

    pub(in crate::app) fn read_context(
        &self,
    ) -> Option<Arc<crate::app::read_context::ReadContext>> {
        self.owners.load_full()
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
        self.reserve_published(timer, |context| {
            agents::scoped::scope(context, verb, params, caller)
                .or_else(|| tracker::scoped::scope(context, verb, params, caller))
                .or_else(|| workspaces::scoped::scope(context, verb, params, caller))
        })
    }

    /// Reserve what `resolve` reads from the latest published owner index,
    /// resolving again under the guard. A cold index keeps the device.
    pub(in crate::app) fn reserve_published<'a>(
        &'a self,
        timer: &'a FrameTimer,
        resolve: impl Fn(&ReadContext) -> Option<ScopeSet>,
    ) -> Result<LockedFor<'a, AppState>, &'static str> {
        self.reserve_dispatch(timer, || resolve(self.owners.load().as_deref()?))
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
            // Publication can race the wait for state, even after admission.
            // Only expose a guard whose actual grant covers the latest claims.
            let guard = timer.lock_reserved(self, grant);
            let Some(required) = resolve().filter(|set| guard.has_record_ancestors(set)) else {
                drop(guard);
                return Ok(timer.lock(self));
            };
            if required
                .0
                .iter()
                .all(|(key, mode)| guard.reservation().covers(key, *mode))
            {
                return Ok(guard);
            }
            if retries == 3 {
                break;
            }
            // End the timed hold before releasing the stale keys. Each new
            // grant charges its admission exactly once in lock_reserved.
            grant = Reservation::from(guard)
                .recompute(self.scopes(), required, None)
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
    // A hook must never turn a missing record or an incomplete chain into
    // permission to mutate it. Fail closed while the scope can still be retried.
    fn has_record_ancestors(&self, set: &ScopeSet) -> bool {
        set.0.iter().all(|(key, _)| match key {
            ScopeKey::Plan(_) | ScopeKey::Run(_) => {
                self.snapshot_projection_initialized() && self.record_ancestors_covered(key, set)
            }
            _ => true,
        })
    }

    fn record_ancestors_covered(&self, key: &ScopeKey, set: &ScopeSet) -> bool {
        let Ok(owner) = self.resolve_scope_owner(Some(key), None) else {
            return false;
        };
        let required = ScopeSet::builder()
            .shared(&owner, ScopeLevel::Record)
            .build();
        required.0.iter().all(|(key, mode)| set.covers(key, *mode))
    }

    /// Boot and direct, single-owner callers have no shared state to exclude.
    pub(in crate::app) fn assert_record_scope(&self, key: impl FnOnce() -> super::ScopeKey) {
        if super::CHECK_ORDER && (self.self_handle.is_some() || super::is_entered()) {
            let key = key();
            super::assert_exclusive(&key);
            // A borrowed record stays in the committed index. A narrower
            // grant must include every alias, even if its record ID is right.
            super::ENTERED.with_borrow(|active| {
                let grant = active.current.as_ref().expect("record scope");
                assert!(
                    grant.covers(&ScopeKey::Device, ScopeMode::Exclusive)
                        || self.record_ancestors_covered(&key, grant),
                    "missing or unresolved record ancestor for {key:?}"
                );
            });
        }
    }
}
