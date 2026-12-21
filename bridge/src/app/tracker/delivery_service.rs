//! Client-independent assignment recovery. Resource work never holds the app lock.
use super::deferred_delivery::TaskDeliveryWork;
use super::delivery_admission::{
    covers, discovery_set, DeliveryPhase, DeliveryTask, SettlementAdmission,
};
use super::delivery_settlement::DeliverySettlement;
use super::StoredAnswer;
use crate::app::scopes::{ActiveReservation, Reservation, ScopeSet};
use crate::app::{off_the_workers, AppMutex, AppState, DeliveryRunner};
use crate::store::{DeliveryClaim, DeliveryIntent, Store};
use crate::timing::{FrameClock, FrameTimer, LoggedAppLock};
use std::collections::VecDeque;
use std::sync::{Arc, Weak};
use std::time::Duration;

const IDLE_POLL: Duration = Duration::from_secs(1);
const INITIAL_SETTLEMENT_RETRY: Duration = Duration::from_millis(100);

impl AppState {
    pub(in crate::app) fn spawn_task_delivery_service(state: &Arc<AppMutex>) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let (store, clock) = {
            let app = LoggedAppLock::lock_device_read(state, "tasks.delivery.start");
            let Some(store) = app.store.clone() else {
                return;
            };
            (store, app.frame_clock.clone())
        };
        let wakeup = store.waiting_on_wakeup.clone();
        spawn_review_delivery_service(&runtime, Arc::downgrade(state), store, clock);
        let weak = Arc::downgrade(state);
        runtime.spawn(async move {
            let mut retry = INITIAL_SETTLEMENT_RETRY;
            loop {
                let current = weak.clone();
                let (delivery, settling) = off_the_workers(move || poll_delivery(&current)).await;
                match delivery {
                    None => return,
                    Some(Ok(true)) => {
                        retry = INITIAL_SETTLEMENT_RETRY;
                        tokio::task::yield_now().await;
                        continue;
                    }
                    Some(Ok(false)) => {}
                    Some(Err(error)) => eprintln!("deliver saved task assignment: {error}"),
                }
                // A missed try-admission after a checkpoint can be just one
                // short app operation. Retry promptly, then back off if held.
                let delay = if settling {
                    let delay = retry;
                    retry = (retry * 2).min(IDLE_POLL);
                    delay
                } else {
                    retry = INITIAL_SETTLEMENT_RETRY;
                    IDLE_POLL
                };
                tokio::select! {
                    _ = wakeup.notified() => {},
                    _ = tokio::time::sleep(delay) => {},
                }
            }
        });
    }
}

fn poll_delivery(weak: &Weak<AppMutex>) -> (Option<Result<bool, String>>, bool) {
    let delivery = delivery_step(weak, 100);
    let settling = weak.upgrade().is_some_and(|state| {
        state
            .delivery_settlements
            .try_lock()
            .is_ok_and(|pending| !pending.is_empty())
    });
    (delivery, settling)
}

pub(in crate::app) fn delivery_step(
    weak: &Weak<AppMutex>,
    page_size: usize,
) -> Option<Result<bool, String>> {
    let state = weak.upgrade()?;
    let (store, clock, excluded) = {
        let Ok(app) = state.try_scoped("tasks.delivery.discover", discovery_set()) else {
            return Some(Ok(false));
        };
        // Startup can recover assignments before the first RPC handler is built.
        app.initialize_read_context();
        let store = app.tracker_store().ok()?.clone();
        (store, app.frame_clock.clone(), app.archived_project_keys())
    };
    let timer = clock.frame("tasks.delivery_service");
    let notice = super::delivery_notices::pump_scoped_delivery_notice(
        &state, &timer, &store, page_size, &excluded,
    );
    let delivery = DeliverySweep {
        state: &state,
        timer: &timer,
        store: &store,
    }
    .run(page_size, &excluded);
    DeliveryRunner::drain(&state, &timer);
    // A settlement under a narrow grant leaves the lifecycle dirty; the
    // sweep queues its Device settle once nothing is held, as `routed` does.
    state.settle_deferred_device_lifecycle(&timer);
    Some(delivery.and_then(|delivered| notice.map(|notified| delivered || notified)))
}

/// The review outboxes have legacy Device writes. Put their wait on a
/// separate worker so busy review work cannot stall the assignment sweep.
fn spawn_review_delivery_service(
    runtime: &tokio::runtime::Handle,
    weak: Weak<AppMutex>,
    store: Store,
    clock: Arc<FrameClock>,
) {
    runtime.spawn(async move {
        loop {
            let current = weak.clone();
            let store = store.clone();
            let clock = clock.clone();
            match off_the_workers(move || review_delivery_step(&current, &store, &clock)).await {
                None => return,
                Some(Ok(())) => {}
                Some(Err(error)) => eprintln!("deliver saved review notices: {error}"),
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    });
}

pub(in crate::app) fn review_delivery_step(
    weak: &Weak<AppMutex>,
    store: &Store,
    clock: &Arc<FrameClock>,
) -> Option<Result<(), String>> {
    let state = weak.upgrade()?;
    Some((|| {
        let timer = clock.frame("reviews.delivery_service");
        let excluded = crate::app::runtime::agents::scoped::drain::discover(&state, &timer)
            .archived_project_keys();
        if !review_outbox_is_pending(store, &excluded)? {
            return Ok(());
        }
        {
            // Legacy Device: review outboxes write device state; review fences stay out of scope until S9.
            let mut app = timer.lock(&state);
            app.drain_review_verdict_deliveries()?;
            app.drain_review_revision_dispatches()?;
        }
        DeliveryRunner::drain(&state, &timer);
        Ok(())
    })())
}

fn review_outbox_is_pending(store: &Store, excluded: &[String]) -> Result<bool, String> {
    if !store
        .review_verdict_delivery_page(1, 0, excluded)
        .stored()?
        .0
        .is_empty()
    {
        return Ok(true);
    }
    let due = store
        .pending_review_revision_dispatches_at(crate::agent::now_ms() as i64, excluded)
        .stored()?;
    if !due.is_empty() {
        return Ok(true);
    }
    let failure_notices = store
        .failed_review_revision_notices_excluding_projects(excluded)
        .stored()?;
    Ok(!failure_notices.is_empty())
}

struct DeliverySweep<'a> {
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    store: &'a Store,
}

enum Preparation {
    Skipped,
    Changed,
    Work(Box<TaskDeliveryWork>),
}

impl DeliverySweep<'_> {
    fn run(&self, page_size: usize, excluded: &[String]) -> Result<bool, String> {
        let Ok(mut pending) = self.state.delivery_settlements.try_lock() else {
            return Ok(false);
        };
        let resumed = self.resume(&mut pending)?;
        self.scan(page_size, excluded, &mut pending)
            .map(|changed| changed || resumed)
    }

    fn resume(&self, pending: &mut VecDeque<DeliverySettlement>) -> Result<bool, String> {
        let mut changed = false;
        for _ in 0..pending.len() {
            let work = pending
                .pop_front()
                .expect("one resume per parked settlement");
            changed |= self.settle(work, pending)?;
        }
        Ok(changed)
    }

    fn scan(
        &self,
        page_size: usize,
        excluded: &[String],
        pending: &mut VecDeque<DeliverySettlement>,
    ) -> Result<bool, String> {
        let end = self.store.delivery_candidate_end().stored()?;
        let mut cursor = 0;
        let mut changed = false;
        while cursor < end {
            let page = self
                .store
                .delivery_candidate_page(cursor, end, page_size, excluded)
                .stored()?;
            if page.is_empty() {
                break;
            }
            for (next, candidate) in page {
                cursor = next;
                match self.prepare(&candidate)? {
                    Preparation::Skipped => {}
                    Preparation::Changed => changed = true,
                    Preparation::Work(work) => {
                        if self.settle_selected(*work, pending)? {
                            return Ok(true);
                        }
                    }
                }
            }
        }
        Ok(changed)
    }

    fn prepare(&self, candidate: &DeliveryIntent) -> Result<Preparation, String> {
        let Some(task) = DeliveryTask::load(self.store, candidate)? else {
            return Ok(Preparation::Skipped);
        };
        let claims = {
            let Ok(app) = self
                .state
                .try_scoped("tasks.delivery.discovery", discovery_set())
            else {
                return Ok(Preparation::Skipped);
            };
            task.claims(&app, candidate, DeliveryPhase::Resources)
                .unwrap_or_else(ScopeSet::legacy_exclusive)
        };
        let Some(grant) = self.state.scopes().try_reserve(self.timer.family(), claims) else {
            return Ok(Preparation::Skipped);
        };
        self.prepare_admitted(candidate, grant)
    }

    fn prepare_admitted(
        &self,
        candidate: &DeliveryIntent,
        grant: Reservation,
    ) -> Result<Preparation, String> {
        let Some(reservation) = self.state.task_deliveries.try_reserve(&candidate.id) else {
            return Ok(Preparation::Skipped);
        };
        let Some(actual) = DeliveryTask::load(self.store, candidate)? else {
            return Ok(Preparation::Skipped);
        };
        let app = self.timer.lock_reserved(self.state, grant);
        let required = actual
            .claims(&app, candidate, DeliveryPhase::Resources)
            .unwrap_or_else(ScopeSet::legacy_exclusive);
        if !covers(app.reservation(), &required)
            || app
                .archived_project_keys()
                .contains(&candidate.project_path)
        {
            return Ok(Preparation::Skipped);
        }
        let active = ActiveReservation::enter(Reservation::from(app));
        let claimed = self
            .store
            .claim_delivery_intent_scoped(&candidate.id, candidate.generation, actual.admission())
            .stored()?;
        let mut app = self.timer.lock_reserved(self.state, active.leave());
        match claimed {
            DeliveryClaim::Reblocked(intent) => {
                app.publish_task_delivery_state(&intent);
                Ok(Preparation::Changed)
            }
            DeliveryClaim::Claimed(intent) => {
                // Claim returns the writer's current reservation. A checkpoint
                // made after discovery can add a workspace or recipient.
                let required = actual
                    .claims(&app, &intent, DeliveryPhase::Resources)
                    .unwrap_or_else(ScopeSet::legacy_exclusive);
                if !covers(app.reservation(), &required) {
                    return Ok(Preparation::Skipped);
                }
                Ok(match app.prepare_claimed_delivery(intent, reservation)? {
                    Some(work) => Preparation::Work(Box::new(work)),
                    None => Preparation::Changed,
                })
            }
            DeliveryClaim::Unavailable => Ok(Preparation::Skipped),
        }
    }

    fn settle_selected(
        &self,
        work: TaskDeliveryWork,
        pending: &mut VecDeque<DeliverySettlement>,
    ) -> Result<bool, String> {
        #[cfg(test)]
        if let Some(hook) = AFTER_SELECTION.with(|slot| slot.borrow_mut().take()) {
            hook();
        }
        self.settle(DeliverySettlement::start(work), pending)
    }

    fn settle(
        &self,
        mut work: DeliverySettlement,
        pending: &mut VecDeque<DeliverySettlement>,
    ) -> Result<bool, String> {
        if work.advance(self.state, self.timer, SettlementAdmission::Try)? {
            return Ok(true);
        }
        pending.push_back(work);
        Ok(false)
    }
}

#[cfg(test)]
thread_local! {
    static AFTER_SELECTION: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        std::cell::RefCell::new(None);
}

#[cfg(test)]
pub(in crate::app) fn after_delivery_selection_for_test(f: impl FnOnce() + 'static) {
    AFTER_SELECTION.with(|hook| *hook.borrow_mut() = Some(Box::new(f)));
}
