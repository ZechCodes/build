//! Client-independent assignment recovery. Resource work never holds the app lock.
use crate::app::{off_the_workers, AppMutex, AppState, DeliveryRunner};
use crate::timing::LoggedAppLock;
use std::sync::{Arc, Weak};
use std::time::Duration;

impl AppState {
    pub(in crate::app) fn spawn_task_delivery_service(state: &Arc<AppMutex>) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let Some(wakeup) = state
            .lock()
            .unwrap()
            .store
            .as_ref()
            .map(|store| Arc::clone(&store.waiting_on_wakeup))
        else {
            return;
        };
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

pub(in crate::app) fn delivery_step(weak: &Weak<AppMutex>, _page_size: usize) -> Option<Result<bool, String>> {
    let state = weak.upgrade()?;
    let result = (|| {
        let screened = screen_next_release(&state)?;
        let (work, notices) = {
            let mut app = LoggedAppLock::lock(&state, "tasks.delivery.prepare");
            app.drain_review_verdict_deliveries()?;
            app.drain_review_revision_dispatches()?;
            let notices = app.pump_task_delivery_notices(screened)?;
            (app.prepare_task_delivery()?, notices)
        };
        let Some(work) = work else {
            return Ok(notices);
        };
        let result = work.git.as_ref().map(crate::app::DeferredGit::run);
        LoggedAppLock::lock(&state, "tasks.delivery.finish")
            .finish_prepared_task_delivery(work, result)?;
        Ok(true)
    })();
    let clock = Arc::clone(&state.lock().unwrap().frame_clock);
    DeliveryRunner::drain(&state, &clock.frame("tasks.delivery_service"));
    Some(result)
}

/// Screens the next ready release on the store outside the app lock (#681).
fn screen_next_release(state: &AppMutex) -> Result<Option<crate::store::ScreenedRelease>, String> {
    let (store, excluded) = {
        let app = state.lock().unwrap();
        let Ok(store) = app.tracker_store() else {
            return Ok(None);
        };
        (store.clone(), app.archived_project_keys())
    };
    store
        .screen_next_release(&excluded)
        .map_err(|error| error.to_string())
}
