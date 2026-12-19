//! Resolve each spawn phase separately. The registry's claim, not a scope
//! reservation, protects the interval spent opening the process.
use crate::app::runtime::terminals::Selector;
use crate::app::scopes::{
    self, ActiveReservation, OwnerChain, Reservation, ScopeKey, ScopeLevel, ScopeMode, ScopeSet,
};
use crate::app::{AppMutex, AppState, TabKey};
use crate::delivery::{LaunchDirectoryPins, StartFailure};
use crate::timing::{FrameTimer, LockedFor};
use std::path::{Path, PathBuf};

pub(in crate::app) fn assert_agent(agent: &str) {
    // A registry can also be private to an unshared app during startup.
    if scopes::is_entered() {
        scopes::assert_exclusive(&ScopeKey::Agent(agent.to_owned()));
    }
}

pub(in crate::app) fn device(app: &LockedFor<'_, AppState>) -> bool {
    app.reservation()
        .covers(&ScopeKey::Device, ScopeMode::Exclusive)
}

impl AppState {
    /// Only an already registered workspace can reserve a shell slot without
    /// discovery or adoption. Include all aliases of its physical checkout.
    pub(in crate::app) fn shell_claim_scope(&self, selector: &Selector) -> Option<ScopeSet> {
        let Selector::Workspace(id) = selector else {
            return None;
        };
        if !self.snapshot_projection_initialized()
            || !self.creation_roots.is_empty()
            || !self.pending_rows.is_empty()
            || !self.reclaim_reserved.is_empty()
        {
            return None;
        }
        let workspace = self.workspaces.get(id)?;
        self.projects.get(&workspace.project_id)?;
        let paths = self.snapshot_ownership_paths();
        let root = paths.get(&workspace.root)?;
        let mut owner = OwnerChain::project(&workspace.project_id);
        for row in self.workspaces.iter() {
            if paths.get(&row.root)? == root {
                if row.project_id != workspace.project_id {
                    return None;
                }
                owner.workspaces.push(row.id.clone());
            }
        }
        Some(
            ScopeSet::builder()
                .shared(&owner, ScopeLevel::Workspace)
                .build(),
        )
    }
}

impl AppMutex {
    pub(in crate::app) fn lock_shell_claim<'a>(
        &'a self,
        timer: &'a FrameTimer,
        selector: &Selector,
        initial: Option<&ScopeSet>,
        raw: &Path,
        physical: &Path,
    ) -> Result<LockedFor<'a, AppState>, String> {
        let Some(initial) = initial else {
            return Ok(timer.lock(self));
        };
        let mut grant = self
            .scopes()
            .reserve(timer.family(), initial.clone(), None)
            .expect("unbounded reservation");
        for retries in 0..=3 {
            let app = timer.lock_reserved(self, grant);
            // Compare the off-lock probe to the current observation, then
            // check for aliases that appeared while probing or in the queue.
            let Some(required) = app.shell_claim_scope(selector).filter(|_| {
                app.snapshot_ownership_paths()
                    .get(raw)
                    .is_some_and(|root| root == physical)
            }) else {
                drop(app);
                return Ok(timer.lock(self));
            };
            if app.reservation().set() == &required {
                return Ok(app);
            }
            if retries == 3 {
                break;
            }
            grant = Reservation::from(app)
                .recompute(self.scopes(), required, None)
                .expect("unbounded reservation");
        }
        Err("scope ownership changed during terminal admission".into())
    }

    pub(in crate::app) fn lock_spawn<'a>(
        &'a self,
        timer: &'a FrameTimer,
        key: &TabKey,
        owner: &str,
        agent: &str,
        local: impl FnOnce(&AppState) -> bool,
    ) -> LockedFor<'a, AppState> {
        // Routers have no owner chain. Keep missing-capture admission on
        // the allocation-free legacy path.
        if crate::router::is_router_agent(agent) {
            return timer.lock(self);
        }
        #[cfg(test)]
        after_capture::before_grant();
        let app = self.lock_agent(timer, owner, agent);
        if device(&app) {
            return app;
        }
        let captured = checkout(&app, owner);
        let Some((root, scratch)) = &captured else {
            drop(app);
            return timer.lock(self);
        };
        // Queue before resolving a symlink. Keep this grant across the probe
        // so another same-record wait cannot stale it before the decision.
        let active = ActiveReservation::enter(Reservation::from(app));
        let matches = AppState::canonical_root(root) == key.root
            && !scratch
                .as_ref()
                .is_some_and(|path| crate::app::workspaces::same_path(root, path));
        let app = timer.lock_reserved(self, active.leave());
        if matches
            && app.projects.parked().is_empty()
            && checkout(&app, owner) == captured
            && roster_covered(&app, owner, agent)
            && checkout_covered(&app, owner, key)
            && local(&app)
        {
            return app;
        }
        // Revival and cleanup can reach other owners. No state has changed.
        drop(app);
        timer.lock(self)
    }

    /// Admit and pin the exact checkout a cold spawn will use.
    ///
    /// The directory opens replace the ordinary canonical-path probe while
    /// the scope reservation is active and the app mutex is released. The
    /// returned handles therefore identify the physical admission itself;
    /// there is no later path reopen for a same-user rename to retarget.
    ///
    /// The lock comes back even when pinning failed, so the caller can still
    /// decide whether the spawn's target is gone or its checkout is being
    /// cleaned up, and give its reservation back, before acting on the error.
    pub(in crate::app) fn lock_spawn_pinned<'a>(
        &'a self,
        timer: &'a FrameTimer,
        key: &TabKey,
        owner: &str,
        agent: &str,
    ) -> PinnedSpawnLock<'a> {
        if crate::router::is_router_agent(agent) {
            return self.lock_spawn_pinned_device(timer, key, owner, timer.lock(self));
        }
        #[cfg(test)]
        after_capture::before_grant();
        let app = self.lock_agent(timer, owner, agent);
        if device(&app) {
            return self.lock_spawn_pinned_device(timer, key, owner, app);
        }
        let captured = checkout(&app, owner);
        let Some((root, scratch)) = &captured else {
            drop(app);
            return self.lock_spawn_pinned_device(timer, key, owner, timer.lock(self));
        };
        let cwd = app.agent_process_cwd(owner, &key.root);
        // Queue before opening either directory. The handles are the physical
        // probe; canonicalizing their descriptor paths cannot be separated
        // from the inodes that the caller carries into the spawn.
        let active = ActiveReservation::enter(Reservation::from(app));
        let pins = LaunchDirectoryPins::admit(root, &cwd, &key.root);
        let scratch_aliases_root = scratch
            .as_ref()
            .is_some_and(|path| crate::app::workspaces::same_path(root, path));
        let app = timer.lock_reserved(self, active.leave());
        if !scratch_aliases_root
            && app.projects.parked().is_empty()
            && checkout(&app, owner) == captured
            && app.agent_process_cwd(owner, &key.root) == cwd
            && roster_covered(&app, owner, agent)
            && checkout_covered(&app, owner, key)
        {
            return (app, pins);
        }
        drop(app);
        self.lock_spawn_pinned_device(timer, key, owner, timer.lock(self))
    }

    fn lock_spawn_pinned_device<'a>(
        &'a self,
        timer: &'a FrameTimer,
        key: &TabKey,
        owner: &str,
        mut app: LockedFor<'a, AppState>,
    ) -> PinnedSpawnLock<'a> {
        for _ in 0..=3 {
            let cwd = app.agent_process_cwd(owner, &key.root);
            let active = ActiveReservation::enter(Reservation::from(app));
            let pins = LaunchDirectoryPins::admit(&key.root, &cwd, &key.root);
            app = timer.lock_reserved(self, active.leave());
            if pins.is_err() || app.agent_process_cwd(owner, &key.root) == cwd {
                return (app, pins);
            }
        }
        let moved = StartFailure::Deferred("checkout changed during terminal admission".into());
        (app, Err(moved))
    }
}

/// The app lock a cold spawn decides under, and the checkout it pinned.
pub(in crate::app) type PinnedSpawnLock<'a> = (
    LockedFor<'a, AppState>,
    Result<LaunchDirectoryPins, StartFailure>,
);

fn roster_covered(app: &LockedFor<'_, AppState>, owner: &str, agent: &str) -> bool {
    app.read_context
        .load()
        .as_ref()
        .and_then(|context| context.delivery_owners(owner, Some(agent)))
        .filter(|chains| app.unlinked_rosters(chains))
        .and_then(|chains| super::roster_set(&chains))
        .as_ref()
        == Some(app.reservation().set())
}

fn checkout(app: &AppState, owner: &str) -> Option<(PathBuf, Option<PathBuf>)> {
    if let Some(plan) = app.plans.get(owner) {
        return Some((plan.workspace.as_ref()?.checkout.clone(), None));
    }
    let run = app.runs.get(owner)?;
    Some((
        run.worktree.path.clone(),
        app.project_snapshot_scratch_path(owner),
    ))
}

fn checkout_covered(app: &LockedFor<'_, AppState>, owner: &str, key: &TabKey) -> bool {
    if app.entity_agent_snapshot_root(owner).as_ref() != Some(&key.root) {
        return false;
    }
    // The committed agent chain includes same-project aliases. A shell or
    // another project's checkout can share a physical root as well.
    let paths = app.snapshot_ownership_paths();
    app.workspaces.iter().all(|row| {
        paths.get(&row.root).is_some_and(|root| {
            root != &key.root
                || app
                    .reservation()
                    .covers(&ScopeKey::Workspace(row.id.clone()), ScopeMode::Shared)
        })
    })
}

#[cfg(test)]
pub(in crate::app) mod after_capture {
    use std::cell::RefCell;
    thread_local! {
        static NEXT: RefCell<Option<Box<dyn FnOnce()>>> = const { RefCell::new(None) };
    }

    pub(in crate::app) fn on_next(hook: impl FnOnce() + 'static) {
        NEXT.with(|next| assert!(next.replace(Some(Box::new(hook))).is_none()));
    }

    pub(super) fn before_grant() {
        if let Some(hook) = NEXT.with(RefCell::take) {
            hook();
        }
    }
}
