//! Client-independent custody. Read bounded SQLite pages away from the app
//! lock, then recheck each delivery at the roster and writer boundaries.
mod notice;
mod policy;

use super::StoredAnswer;
use crate::app::scopes::{
    ActiveReservation, OwnerChain, Reservation, ScopeKey, ScopeLevel, ScopeSet,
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
    ) -> Result<Option<(PreparedNotice<'a>, ScopeSet)>, NeedsDevice> {
        let Some((project, watch)) = self.observe_custody(facts, now) else {
            return Ok(None);
        };
        if self.device_lifecycle_dirty.get() {
            return Err(NeedsDevice);
        }
        let (owner, agent) = self
            .existing_custody_recipient(&project, watch.work, watch.merge)
            .ok_or(NeedsDevice)?;
        let Some(notice) = PreparedNotice::address(project, owner, agent, watch, facts, now) else {
            return Ok(None);
        };
        let set = self.custody_scope(facts, &notice).ok_or(NeedsDevice)?;
        Ok(Some((notice, set)))
    }

    fn custody_scope(&self, facts: &CustodyFacts, notice: &PreparedNotice<'_>) -> Option<ScopeSet> {
        let mut set = ScopeSet::builder();
        for task in std::iter::once(&facts.task).chain(facts.parent.iter()) {
            let key = ScopeKey::Task(task.id.clone());
            let chain = self.resolve_scope_owner(Some(&key), None).ok()?;
            if chain.project.as_deref() != Some(notice.project.as_str()) {
                return None;
            }
            set = if task.id == facts.task.id {
                set.exclusive(&chain, ScopeLevel::Task)
            } else {
                set.shared(&chain, ScopeLevel::Task)
            };
        }
        for chain in self.task_notice_owners(&notice.owner, &notice.agent)? {
            set = set
                .exclusive(&chain, ScopeLevel::Record)
                .exclusive(&chain, ScopeLevel::Conversation)
                .exclusive(&chain, ScopeLevel::Agent);
        }
        if let Some(agent) = notice.watch.activity_agent(facts) {
            let owner = self.live_task_delivery_agent(&notice.project, agent).ok()?;
            for chain in self.task_notice_owners(&owner, agent)? {
                set = set.shared(&chain, ScopeLevel::Agent);
            }
        }
        Some(set.build())
    }
}

/// Cold placement or uncertain roster ownership requires the legacy entry.
struct NeedsDevice;

struct PreparedNotice<'a> {
    project: String,
    owner: String,
    agent: String,
    watch: policy::Watch<'a>,
    receipt: CustodyReceipt,
}

struct ClaimedNotice<'state, 'facts> {
    app: LockedFor<'state, AppState>,
    notice: PreparedNotice<'facts>,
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
    let Some(ClaimedNotice { app, notice }) = claim_custody(state, store, timer, facts, stop, now)?
    else {
        return Ok(false);
    };
    let active = ActiveReservation::enter(Reservation::from(app));
    let notice = notice.quote(store)?;
    let app = timer.lock_reserved(state, active.leave());
    if stop.load(Ordering::Acquire) {
        return Ok(false);
    }
    notice.deliver(&mut AgentWrite::reserved(state, timer, app), facts, now)
}

fn claim_custody<'state, 'facts>(
    state: &'state AppMutex,
    store: &Store,
    timer: &'state FrameTimer,
    facts: &'facts CustodyFacts,
    stop: &AtomicBool,
    now: i64,
) -> Result<Option<ClaimedNotice<'state, 'facts>>, String> {
    let mut app = discover_custody(state, timer);
    for retries in 0..=3 {
        let (notice, required) = match app.plan_custody(facts, now) {
            Ok(Some(plan)) => plan,
            Ok(None) => return Ok(None),
            Err(NeedsDevice) => {
                drop(app);
                return claim_cold_custody(state, store, timer, facts, stop, now);
            }
        };
        if app.reservation().set() == &required {
            return Ok(Some(ClaimedNotice { app, notice }));
        }
        if retries == 3 {
            break;
        }
        let grant = Reservation::from(app)
            .recompute(state.scopes(), required, None)
            .expect("unbounded custody reservation");
        app = timer.lock_reserved(state, grant);
    }
    Err("scope ownership changed during task custody admission".into())
}

fn claim_cold_custody<'state, 'facts>(
    state: &'state AppMutex,
    store: &Store,
    timer: &'state FrameTimer,
    facts: &'facts CustodyFacts,
    stop: &AtomicBool,
    now: i64,
) -> Result<Option<ClaimedNotice<'state, 'facts>>, String> {
    #[cfg(test)]
    if let Some(before) = BEFORE_COLD_CUSTODY.with_borrow_mut(Option::take) {
        before();
    }
    let app = timer.lock(state);
    if stop.load(Ordering::Acquire) {
        return Ok(None);
    }
    // Keep Device admission through provisioning, but release the app mutex
    // for the same keyed observation check used by receipt settlement.
    let active = ActiveReservation::enter(Reservation::from(app));
    if !store.custody_observation_is_current(facts).stored()? {
        return Ok(None);
    }
    let mut app = timer.lock_reserved(state, active.leave());
    if stop.load(Ordering::Acquire) {
        return Ok(None);
    }
    Ok(app
        .prepare_custody(facts, now)?
        .map(|notice| ClaimedNotice { app, notice }))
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
