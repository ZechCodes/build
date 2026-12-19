//! Client-independent assignment recovery. Resource work never holds the app lock.
use super::deferred_delivery::TaskDeliveryWork;
use super::delivery_admission::{covers, discovery_set, DeliveryPhase, DeliveryTask};
use super::StoredAnswer;
use crate::app::scopes::{ActiveReservation, Reservation, ScopeSet};
use crate::app::{off_the_workers, AppMutex, AppState, DeliveryRunner};
use crate::store::{DeliveryClaim, DeliveryIntent, Store};
use crate::timing::{FrameClock, FrameTimer};
use std::sync::{Arc, Weak};
use std::time::Duration;

impl AppState {
    pub(in crate::app) fn spawn_task_delivery_service(state: &Arc<AppMutex>) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let (store, clock) = {
            let app = state.lock().unwrap();
            let Some(store) = app.store.clone() else {
                return;
            };
            (store, app.frame_clock.clone())
        };
        let wakeup = store.waiting_on_wakeup.clone();
        spawn_review_delivery_service(&runtime, Arc::downgrade(state), store, clock);
        let weak = Arc::downgrade(state);
        runtime.spawn(async move {
            loop {
                let current = weak.clone();
                match off_the_workers(move || delivery_step(&current, 100)).await {
                    None => return,
                    Some(Ok(true)) => {
                        tokio::task::yield_now().await;
                        continue;
                    }
                    Some(Ok(false)) => {}
                    Some(Err(error)) => eprintln!("deliver saved task assignment: {error}"),
                }
                tokio::select! {
                    _ = wakeup.notified() => {},
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {},
                }
            }
        });
    }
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
    let notice =
        super::delivery_notices::pump_scoped_delivery_notice(&state, &timer, &store, &excluded);
    let delivery = DeliverySweep {
        state: &state,
        timer: &timer,
        store: &store,
    }
    .run(page_size, &excluded);
    DeliveryRunner::drain(&state, &timer);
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
                        self.finish(*work)?;
                        return Ok(true);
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
        let Some(actual) = DeliveryTask::load(self.store, candidate)? else {
            return Ok(Preparation::Skipped);
        };
        let app = self.timer.lock_reserved(self.state, grant);
        let required = actual
            .claims(&app, candidate, DeliveryPhase::Resources)
            .unwrap_or_else(ScopeSet::legacy_exclusive);
        if !covers(app.reservation(), &required)
            || app.task_delivery_in_flight.contains(&candidate.id)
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
                Ok(match app.prepare_claimed_delivery(intent)? {
                    Some(work) => Preparation::Work(Box::new(work)),
                    None => Preparation::Changed,
                })
            }
            DeliveryClaim::Unavailable => Ok(Preparation::Skipped),
        }
    }

    fn finish(&self, work: TaskDeliveryWork) -> Result<(), String> {
        super::delivery_settlement::run_delivery_work(self.state, self.timer, work)
    }
}
