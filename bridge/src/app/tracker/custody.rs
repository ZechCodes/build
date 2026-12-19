//! Client-independent custody. Read bounded SQLite pages away from the app
//! lock, then recheck each delivery at the roster and writer boundaries.
mod notice;
mod policy;

use super::StoredAnswer;
use crate::app::projects::{
    new_project_conversation, recut_project_scratch, scratch_dir_for_project,
};
use crate::app::scopes::{
    ActiveReservation, OwnerChain, Reservation, ScopeKey, ScopeLevel, ScopeSet, ScopeSetBuilder,
};
use crate::app::transactions::AgentWrite;
use crate::app::{off_the_workers, AppMutex, AppState, DeliveryRunner};
use crate::store::task_custody::{
    CustodyDelivery, CustodyFacts, CustodyPass, CustodyReceipt, PAGE,
};
use crate::store::Store;
use crate::timing::{FrameClock, FrameTimer, LockedFor};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::Duration;

const RECOVERY_INTERVAL: Duration = Duration::from_secs(30);

/// Daemon-owned service. The stop flag also fences blocking work already
/// submitted when the async loop is cancelled.
pub struct TaskCustodyService(tokio::task::JoinHandle<()>, Arc<AtomicBool>);

impl Drop for TaskCustodyService {
    fn drop(&mut self) {
        self.1.store(true, Ordering::Release);
        self.0.abort();
    }
}

impl AppState {
    pub async fn spawn_task_custody_service(
        state: Arc<AppMutex>,
        startup_resume: tokio::sync::oneshot::Receiver<()>,
    ) -> Option<TaskCustodyService> {
        let weak = Arc::downgrade(&state);
        let (store, clock) = off_the_workers(move || {
            let app = state.lock().unwrap();
            app.initialize_read_context();
            (app.store.clone(), app.frame_clock.clone())
        })
        .await;
        let store = store?;
        let wake = store.custody_wakeup();
        let stopped = Arc::new(AtomicBool::new(false));
        let stop = stopped.clone();
        let task = tokio::spawn(async move {
            // The startup owner drops its reservation once saved resume
            // work has entered the delivery queue, or when there is none.
            let _ = startup_resume.await;
            loop {
                let Some(state) = weak.upgrade() else { return };
                let store = store.clone();
                let stop = stop.clone();
                let clock = clock.clone();
                off_the_workers(move || sweep(&state, &store, &clock, clock_ms(), &stop)).await;
                tokio::select! {
                    _ = wake.notified() => {},
                    _ = tokio::time::sleep(RECOVERY_INTERVAL) => {},
                }
            }
        });
        Some(TaskCustodyService(task, stopped))
    }

    fn prepare_custody<'a>(
        &mut self,
        facts: &'a CustodyFacts,
        now: i64,
    ) -> Result<Option<PreparedNotice<'a>>, String> {
        let Some((project, watch)) = self.observe_custody(facts, now) else {
            return Ok(None);
        };
        let recipient = self.custody_recipient(&project, watch.work, watch.merge)?;
        let Some((owner, agent)) = recipient else {
            return Ok(None);
        };
        Ok(PreparedNotice::address(
            project, owner, agent, watch, facts, now,
        ))
    }

    fn observe_custody<'a>(
        &self,
        facts: &'a CustodyFacts,
        now: i64,
    ) -> Option<(String, policy::Watch<'a>)> {
        let project = self.project_by_key(&facts.project)?;
        if project.archived_at.is_some() {
            return None;
        }
        let watch = self.custody_watch(&project.id, facts, now)?;
        Some((project.id.clone(), watch))
    }

    fn plan_custody<'a>(
        &self,
        facts: &'a CustodyFacts,
        now: i64,
    ) -> Option<(CustodyAction<'a>, ScopeSet)> {
        let (project, watch) = self.observe_custody(facts, now)?;
        let dirty = self.device_lifecycle_dirty.get();
        if let Some((owner, agent)) =
            self.existing_custody_recipient(&project, watch.work, watch.merge)
        {
            let notice = PreparedNotice::address(project, owner, agent, watch, facts, now)?;
            if dirty {
                return Some(legacy_custody());
            }
            return Some(
                self.plan_custody_recipient(facts, notice)
                    .unwrap_or_else(legacy_custody),
            );
        }
        // A restored owner can need rebinding or pin migration. A genuinely
        // new owner uses the same per-project slot as assignment provisioning.
        let existing = if dirty {
            self.project_conversation_run(&project)
        } else {
            self.project_snapshot_conversation_run(&project)
        };
        if existing.is_some() {
            return Some(legacy_custody());
        }
        // A dirty registry or an unresolved legacy alias still needs the
        // atomic first-owner save. Only the admission becomes broader.
        let set = if dirty {
            ScopeSet::legacy_exclusive()
        } else {
            self.cold_custody_scopes(facts, &project, &watch)
                .map_or_else(ScopeSet::legacy_exclusive, ScopeSetBuilder::build)
        };
        Some((CustodyAction::Provision { project, watch }, set))
    }

    fn cold_custody_scopes(
        &self,
        facts: &CustodyFacts,
        project: &str,
        watch: &policy::Watch<'_>,
    ) -> Option<ScopeSetBuilder> {
        Some(self.custody_task_scopes(facts, project, watch)?.exclusive(
            &OwnerChain::project(project),
            ScopeLevel::ProjectConversation,
        ))
    }

    fn plan_custody_recipient<'a>(
        &self,
        facts: &CustodyFacts,
        notice: PreparedNotice<'a>,
    ) -> Option<(CustodyAction<'a>, ScopeSet)> {
        let mut set = self.custody_task_scopes(facts, &notice.project, &notice.watch)?;
        for chain in self.task_notice_owners(&notice.owner, &notice.agent)? {
            set = set
                .exclusive(&chain, ScopeLevel::Record)
                .exclusive(&chain, ScopeLevel::Conversation)
                .exclusive(&chain, ScopeLevel::Agent);
        }
        Some((CustodyAction::Notice(notice), set.build()))
    }

    fn custody_task_scopes(
        &self,
        facts: &CustodyFacts,
        project: &str,
        watch: &policy::Watch<'_>,
    ) -> Option<ScopeSetBuilder> {
        let mut set = ScopeSet::builder();
        for task in std::iter::once(&facts.task).chain(facts.parent.iter()) {
            let key = ScopeKey::Task(task.id.clone());
            let chain = self.resolve_scope_owner(Some(&key), None).ok()?;
            if chain.project.as_deref() != Some(project) {
                return None;
            }
            set = if task.id == facts.task.id {
                set.exclusive(&chain, ScopeLevel::Task)
            } else {
                set.shared(&chain, ScopeLevel::Task)
            };
        }
        if let Some(agent) = watch.activity_agent(facts) {
            let owner = self.live_task_delivery_agent(project, agent).ok()?;
            for chain in self.task_notice_owners(&owner, agent)? {
                set = set.shared(&chain, ScopeLevel::Agent);
            }
        }
        Some(set)
    }
}

enum CustodyAction<'a> {
    Notice(PreparedNotice<'a>),
    Provision {
        project: String,
        watch: policy::Watch<'a>,
    },
    Legacy,
}

struct ClaimedCustody<'state, 'facts> {
    app: LockedFor<'state, AppState>,
    action: CustodyAction<'facts>,
}

fn legacy_custody<'a>() -> (CustodyAction<'a>, ScopeSet) {
    (CustodyAction::Legacy, ScopeSet::legacy_exclusive())
}

struct PreparedNotice<'a> {
    project: String,
    owner: String,
    agent: String,
    watch: policy::Watch<'a>,
    receipt: CustodyReceipt,
}

impl<'a> PreparedNotice<'a> {
    fn address(
        project: String,
        owner: String,
        agent: String,
        watch: policy::Watch<'a>,
        facts: &CustodyFacts,
        now: i64,
    ) -> Option<Self> {
        // A routing change takes effect immediately on observation, without
        // inheriting the retired recipient's backoff.
        let watch = watch.addressed_to(&agent);
        let receipt = watch.next_receipt(facts.receipt.as_ref(), now)?;
        Some(Self {
            project,
            owner,
            agent,
            watch,
            receipt,
        })
    }

    fn quote(mut self, store: &Store) -> Result<Self, String> {
        self.watch = self.watch.quote_holder(store)?;
        Ok(self)
    }

    fn deliver(
        self,
        app: &mut AgentWrite<'_>,
        facts: &CustodyFacts,
        now: i64,
    ) -> Result<bool, String> {
        let recipient =
            app.existing_custody_recipient(&self.project, self.watch.work, self.watch.merge);
        if recipient
            .as_ref()
            .is_none_or(|(owner, agent)| owner != &self.owner || agent != &self.agent)
        {
            return Ok(false);
        }
        let body = notice::body(facts, &self.watch, now);
        app.deliver_custody(
            &self.owner,
            &self.agent,
            body,
            &CustodyDelivery {
                facts,
                receipt: self.receipt,
            },
        )?;
        Ok(true)
    }
}

fn settle_candidate(
    state: &AppMutex,
    store: &Store,
    timer: &FrameTimer,
    facts: &CustodyFacts,
    stop: &AtomicBool,
    now: i64,
) -> Result<bool, String> {
    CustodyAttempt {
        state,
        store,
        timer,
        facts,
        stop,
        now,
    }
    .settle()
}

struct CustodyAttempt<'state, 'facts> {
    state: &'state AppMutex,
    store: &'state Store,
    timer: &'state FrameTimer,
    facts: &'facts CustodyFacts,
    stop: &'state AtomicBool,
    now: i64,
}

impl<'state, 'facts> CustodyAttempt<'state, 'facts> {
    fn settle(self) -> Result<bool, String> {
        let Some(ClaimedCustody { app, action }) = self.claim()? else {
            return Ok(false);
        };
        if self.stop.load(Ordering::Acquire) {
            return Ok(false);
        }
        match action {
            CustodyAction::Notice(notice) => self.send(app, notice),
            CustodyAction::Provision { project, watch } => self.provision(app, project, watch),
            CustodyAction::Legacy => self.send_legacy(app),
        }
    }

    fn claim(&self) -> Result<Option<ClaimedCustody<'state, 'facts>>, String> {
        let mut app = discover_custody(self.state, self.timer);
        for retries in 0..=3 {
            let Some((action, required)) = app.plan_custody(self.facts, self.now) else {
                return Ok(None);
            };
            if app.reservation().set() == &required {
                return Ok(Some(ClaimedCustody { app, action }));
            }
            if retries == 3 {
                break;
            }
            drop(app);
            #[cfg(test)]
            probe_cold_custody_admission(&action);
            let grant = self
                .state
                .scopes()
                .reserve(self.timer.family(), required, None)
                .expect("unbounded custody reservation");
            app = self.timer.lock_reserved(self.state, grant);
        }
        Err("scope ownership changed during task custody admission".into())
    }

    fn send(
        &self,
        app: LockedFor<'state, AppState>,
        notice: PreparedNotice<'facts>,
    ) -> Result<bool, String> {
        let active = ActiveReservation::enter(Reservation::from(app));
        let notice = notice.quote(self.store)?;
        let app = self.timer.lock_reserved(self.state, active.leave());
        if self.stop.load(Ordering::Acquire) {
            return Ok(false);
        }
        notice.deliver(
            &mut AgentWrite::reserved(self.state, self.timer, app),
            self.facts,
            self.now,
        )
    }

    fn send_legacy(&self, app: LockedFor<'state, AppState>) -> Result<bool, String> {
        let active = ActiveReservation::enter(Reservation::from(app));
        if !self.observation_is_live()? {
            return Ok(false);
        }
        let mut app = self.timer.lock_reserved(self.state, active.leave());
        if self.stop.load(Ordering::Acquire) {
            return Ok(false);
        }
        match app.prepare_custody(self.facts, self.now)? {
            Some(notice) => self.send(app, notice),
            None => Ok(false),
        }
    }

    fn provision(
        &self,
        app: LockedFor<'state, AppState>,
        project: String,
        watch: policy::Watch<'facts>,
    ) -> Result<bool, String> {
        let row = app
            .projects
            .get(&project)
            .ok_or("custody project was removed")?;
        let scratch = scratch_dir_for_project(&app.state_root, row);
        let name = row.name.clone();
        let choice = app.project_agent_choice_job();
        let active = ActiveReservation::enter(Reservation::from(app));
        if !self.observation_is_live()? {
            return Ok(false);
        }
        recut_project_scratch(&scratch)?;
        let root = AppState::canonical_root(&scratch);
        let run = new_project_conversation(name, scratch, choice());
        let agent = run.pinned_agent_id.clone().expect("new coordinator");
        let Some(notice) = PreparedNotice::address(
            project,
            run.run.id.0.clone(),
            agent,
            watch,
            self.facts,
            self.now,
        ) else {
            return Ok(false);
        };
        let notice = notice.quote(self.store)?;
        let body = notice::body(self.facts, &notice.watch, self.now);
        let owner = notice::NewOwner::prepare(run, root, body)?;
        let app = self.timer.lock_reserved(self.state, active.leave());
        let Some(app) = self.claim_new_owner(app, &notice, &owner)? else {
            return Ok(false);
        };
        let mut app = AgentWrite::reserved(self.state, self.timer, app);
        owner.save_and_wake(
            &mut app,
            &notice.project,
            &CustodyDelivery {
                facts: self.facts,
                receipt: notice.receipt,
            },
        )?;
        Ok(true)
    }

    fn claim_new_owner(
        &self,
        app: LockedFor<'state, AppState>,
        notice: &PreparedNotice<'_>,
        owner: &notice::NewOwner,
    ) -> Result<Option<LockedFor<'state, AppState>>, String> {
        // The owner is still private. Reacquire the complete set with its
        // actual conversation before any store save can publish or wake it.
        let grant = self.new_owner_grant(app, notice, owner);
        let active = ActiveReservation::enter(grant);
        if !self.observation_is_live()? {
            return Ok(None);
        }
        let app = self.timer.lock_reserved(self.state, active.leave());
        if self.stop.load(Ordering::Acquire) || !self.still_provisions(&app, notice) {
            return Ok(None);
        }
        Ok(Some(app))
    }

    fn new_owner_grant(
        &self,
        app: LockedFor<'state, AppState>,
        notice: &PreparedNotice<'_>,
        owner: &notice::NewOwner,
    ) -> Reservation {
        let device = ScopeSet::legacy_exclusive();
        if app.reservation().set().includes(&device) {
            return Reservation::from(app);
        }
        let required = if app.device_lifecycle_dirty.get() {
            device
        } else {
            app.cold_custody_scopes(self.facts, &notice.project, &notice.watch)
                .map_or(device, |base| owner.claims(base, &notice.project))
        };
        Reservation::from(app)
            .recompute(self.state.scopes(), required, None)
            .expect("unbounded custody owner reservation")
    }

    fn still_provisions(&self, app: &LockedFor<'_, AppState>, notice: &PreparedNotice<'_>) -> bool {
        let Some((CustodyAction::Provision { project, watch }, required)) =
            app.plan_custody(self.facts, self.now)
        else {
            return false;
        };
        let grant = app.reservation().set();
        grant.includes(&required)
            && (!grant.includes(&ScopeSet::legacy_exclusive())
                || app.project_conversation_run(&project).is_none())
            && project == notice.project
            && watch.since == notice.watch.since
            && watch
                .addressed_to(&notice.agent)
                .next_receipt(self.facts.receipt.as_ref(), self.now)
                .as_ref()
                == Some(&notice.receipt)
    }

    fn observation_is_live(&self) -> Result<bool, String> {
        if self.stop.load(Ordering::Acquire) {
            return Ok(false);
        }
        self.store
            .custody_observation_is_current(self.facts)
            .stored()
    }
}

#[cfg(test)]
fn probe_cold_custody_admission(action: &CustodyAction<'_>) {
    if !matches!(action, CustodyAction::Notice(_)) {
        if let Some(before) = BEFORE_COLD_CUSTODY.with_borrow_mut(Option::take) {
            before();
        }
    }
}

fn discover_custody<'a>(state: &'a AppMutex, timer: &'a FrameTimer) -> LockedFor<'a, AppState> {
    let set = ScopeSet::builder()
        .shared(&OwnerChain::default(), ScopeLevel::Device)
        .build();
    let grant = state
        .scopes()
        .reserve(timer.family(), set, None)
        .expect("unbounded custody observation");
    timer.lock_reserved(state, grant)
}

fn sweep(
    state: &Arc<AppMutex>,
    store: &Store,
    clock: &Arc<FrameClock>,
    now: i64,
    stop: &AtomicBool,
) {
    let projects = {
        let timer = clock.frame("tasks.custody.scan");
        let app = discover_custody(state, &timer);
        app.projects
            .iter()
            .filter(|project| project.archived_at.is_none())
            .map(|project| project.project_key.clone())
            .collect::<Vec<_>>()
    };
    let mut sent = false;
    for project in projects {
        if stop.load(Ordering::Acquire) {
            return;
        }
        if let Err(error) = sweep_project(store, &project, |facts| {
            if stop.load(Ordering::Acquire) {
                return Ok(false);
            }
            let timer = clock.frame("tasks.custody.settle");
            sent |= settle_candidate(state, store, &timer, facts, stop, now)?;
            Ok(!stop.load(Ordering::Acquire))
        }) {
            eprintln!("task custody: {error}");
        }
    }
    if sent && !stop.load(Ordering::Acquire) {
        DeliveryRunner::drain(state, &clock.frame("tasks.custody"));
    }
}

fn sweep_project(
    store: &Store,
    project: &str,
    mut settle: impl FnMut(&CustodyFacts) -> Result<bool, String>,
) -> Result<(), String> {
    store.end_parked_custody(project).stored()?;
    for pass in [CustodyPass::Active, CustodyPass::Parked] {
        if !sweep_pass(store, project, pass, &mut settle)? {
            return Ok(());
        }
    }
    Ok(())
}

/// One kind of candidate, paged on its own cursor. False when settling
/// stopped the sweep.
fn sweep_pass(
    store: &Store,
    project: &str,
    pass: CustodyPass,
    settle: &mut impl FnMut(&CustodyFacts) -> Result<bool, String>,
) -> Result<bool, String> {
    let mut after = String::new();
    loop {
        let facts = store.custody_pass_page(project, pass, &after).stored()?;
        for task in &facts {
            match settle(task) {
                Ok(true) => {}
                Ok(false) => return Ok(false),
                Err(error) => eprintln!("task custody {}: {error}", task.task.id),
            }
        }
        if facts.len() < PAGE {
            return Ok(true);
        }
        after.clone_from(&facts.last().expect("full page").task.id);
    }
}

fn clock_ms() -> i64 {
    i64::try_from(crate::agent::now_ms()).unwrap_or(i64::MAX)
}

#[cfg(test)]
thread_local! {
    static BEFORE_COLD_CUSTODY: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
impl AppMutex {
    pub(in crate::app) fn before_cold_custody_for_test(before: impl FnOnce() + 'static) {
        BEFORE_COLD_CUSTODY.with_borrow_mut(|slot| {
            assert!(slot.is_none());
            *slot = Some(Box::new(before));
        });
    }

    pub(in crate::app) fn settle_custody_candidate_for_test(
        &self,
        store: &Store,
        timer: &FrameTimer,
        facts: &CustodyFacts,
        now: i64,
    ) -> Result<bool, String> {
        settle_candidate(self, store, timer, facts, &AtomicBool::new(false), now)
    }

    pub(in crate::app) fn sweep_custody_for_test(
        self: &Arc<Self>,
        store: &Store,
        clock: &Arc<FrameClock>,
        now: i64,
        stop: &AtomicBool,
    ) {
        sweep(self, store, clock, now, stop);
    }
}

#[cfg(test)]
impl AppState {
    pub(in crate::app) fn settle_custody_for_test(
        &mut self,
        facts: &CustodyFacts,
        now: i64,
    ) -> Result<bool, String> {
        let Some(notice) = self.prepare_custody(facts, now)? else {
            return Ok(false);
        };
        notice
            .quote(self.tracker_store()?)?
            .deliver(&mut AgentWrite::inline(self), facts, now)
    }

    pub(in crate::app) fn scan_task_custody_at(&mut self, now: i64) {
        let store = self.store.clone().unwrap();
        let keys = self
            .projects
            .iter()
            .map(|p| p.project_key.clone())
            .collect::<Vec<_>>();
        for key in keys {
            sweep_project(&store, &key, |facts| {
                self.settle_custody_for_test(facts, now).map(|_| true)
            })
            .unwrap();
        }
    }
}
