//! Client-independent custody. Read bounded SQLite pages away from the app
//! lock, then recheck each delivery at the roster and writer boundaries.
mod notice;
mod policy;

use super::StoredAnswer;
use crate::app::scopes::{ActiveReservation, Reservation};
use crate::app::{off_the_workers, AppMutex, AppState, DeliveryRunner};
use crate::store::task_custody::{
    CustodyDelivery, CustodyFacts, CustodyPass, CustodyReceipt, PAGE,
};
use crate::store::Store;
use crate::timing::FrameTimer;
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
        let store = off_the_workers(move || state.lock().unwrap().store.clone()).await?;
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
                off_the_workers(move || sweep(&state, &store, clock_ms(), &stop)).await;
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
        let Some(project) = self
            .project_by_key(&facts.project)
            .filter(|project| project.archived_at.is_none())
            .map(|project| project.id.clone())
        else {
            return Ok(None);
        };
        let Some(watch) = self.custody_watch(&project, facts, now) else {
            return Ok(None);
        };
        let recipient = self.custody_recipient(&project, watch.work, watch.merge)?;
        let Some((owner, agent)) = recipient else {
            return Ok(None);
        };
        // A routing change takes effect immediately on observation, without
        // inheriting the retired recipient's backoff.
        let watch = watch.addressed_to(&agent);
        let Some(receipt) = watch.next_receipt(facts.receipt.as_ref(), now) else {
            return Ok(None);
        };
        Ok(Some(PreparedNotice {
            project,
            owner,
            agent,
            watch,
            receipt,
        }))
    }
}

struct PreparedNotice<'a> {
    project: String,
    owner: String,
    agent: String,
    watch: policy::Watch<'a>,
    receipt: CustodyReceipt,
}

impl PreparedNotice<'_> {
    fn quote(mut self, store: &Store) -> Result<Self, String> {
        self.watch = self.watch.quote_holder(store)?;
        Ok(self)
    }

    fn deliver(self, app: &mut AppState, facts: &CustodyFacts, now: i64) -> Result<bool, String> {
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
    let mut app = timer.lock(state);
    let Some(notice) = app.prepare_custody(facts, now)? else {
        return Ok(false);
    };
    let active = ActiveReservation::enter(Reservation::from(app));
    let notice = notice.quote(store)?;
    let mut app = timer.lock_reserved(state, active.leave());
    if stop.load(Ordering::Acquire) {
        return Ok(false);
    }
    notice.deliver(&mut app, facts, now)
}

fn sweep(state: &Arc<AppMutex>, store: &Store, now: i64, stop: &AtomicBool) {
    let (projects, clock) = {
        let app = state.lock().unwrap();
        let projects = app
            .projects
            .iter()
            .filter(|project| project.archived_at.is_none())
            .map(|project| project.project_key.clone())
            .collect::<Vec<_>>();
        (projects, Arc::clone(&app.frame_clock))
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
impl AppMutex {
    pub(in crate::app) fn settle_custody_candidate_for_test(
        &self,
        store: &Store,
        timer: &FrameTimer,
        facts: &CustodyFacts,
        now: i64,
    ) -> Result<bool, String> {
        settle_candidate(self, store, timer, facts, &AtomicBool::new(false), now)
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
            .deliver(self, facts, now)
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
