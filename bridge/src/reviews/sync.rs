//! Always-on review synchronization, independent of subscriptions.
#[cfg(test)]
mod rebase_tests;
pub(crate) mod reconcile;
mod scheduler;
#[cfg(test)]
mod service_tests;
mod worker;

use crate::store::Store;
use reconcile::SyncResult;
use std::cell::Cell;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Once};
use std::time::Duration;
use tokio::sync::mpsc::UnboundedSender;

/// Dropping the daemon's handle stops admission of further reconciliation work.
pub struct ReviewSyncHandle {
    stopped: Arc<AtomicBool>,
    #[cfg(test)]
    completed_turn: tokio::sync::watch::Receiver<bool>,
    #[cfg(test)]
    worker_task: Option<tokio::task::JoinHandle<()>>,
}

#[cfg(test)]
impl ReviewSyncHandle {
    pub(crate) async fn wait_for_completed_turn(&mut self) {
        self.completed_turn.mark_unchanged();
        self.completed_turn
            .changed()
            .await
            .expect("review sync worker stopped before completing a turn");
        assert!(
            !*self.completed_turn.borrow(),
            "review sync worker panicked"
        );
    }
}

impl Drop for ReviewSyncHandle {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
    }
}

pub(crate) type SyncAdmission = Arc<dyn Fn(&str) -> Option<Box<dyn Send>> + Send + Sync>;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PublicationOutcome {
    Complete,
    Retry,
    SqlError,
}

pub(crate) type SyncPublication = Arc<dyn Fn(&SyncResult) -> PublicationOutcome + Send + Sync>;

enum PanicRetry {
    Item,
    Turn,
}

/// A handle to the daemon's retry input that can be used without app state.
#[derive(Clone, Default)]
pub(crate) struct PublicationRetries(Arc<Mutex<Option<UnboundedSender<SyncResult>>>>);

impl PublicationRetries {
    pub(crate) fn attach(&self, sender: UnboundedSender<SyncResult>) {
        *self.0.lock().unwrap() = Some(sender);
    }

    /// Retry a publication left unfinished by explicit review work.
    pub(crate) fn request(&self, result: SyncResult) {
        if let Some(sender) = self.0.lock().unwrap().as_ref() {
            let _ = sender.send(result);
        }
    }
}

pub(crate) fn spawn_admitted(
    store: Store,
    alive: Arc<dyn Fn() -> bool + Send + Sync>,
    publish: SyncPublication,
    admission: SyncAdmission,
    mut retry_requests: tokio::sync::mpsc::UnboundedReceiver<SyncResult>,
) -> ReviewSyncHandle {
    let stopped = Arc::new(AtomicBool::new(false));
    let stop = stopped.clone();
    #[cfg(test)]
    let (turn_finished, completed_turn) = tokio::sync::watch::channel(false);
    let worker_task = tokio::spawn(async move {
        let mut worker = worker::Worker::new_admitted(store, publish, admission);
        let mut interval = tokio::time::interval(Duration::from_millis(100));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut failures = 0u32;
        let mut retry_after = tokio::time::Instant::now();
        loop {
            interval.tick().await;
            if stop.load(Ordering::Acquire) || !alive() {
                break;
            }
            if tokio::time::Instant::now() < retry_after {
                continue;
            }
            let stopping = stop.clone();
            let result = tokio::task::spawn_blocking(move || {
                let mut metadata_panicked = false;
                let retry = if catch_turn_panic(|| {
                    metadata_panicked = worker.turn(&stopping, &mut retry_requests);
                }) {
                    Some(worker.recover_after_panic(std::time::Instant::now()))
                } else {
                    metadata_panicked.then_some(PanicRetry::Item)
                };
                (worker, retry_requests, retry)
            })
            .await;
            match result {
                Ok((returned, requests, retry)) => {
                    worker = returned;
                    retry_requests = requests;
                    if matches!(retry, Some(PanicRetry::Turn)) {
                        failures = failures.saturating_add(1);
                        retry_after =
                            tokio::time::Instant::now() + scheduler::retry_delay(failures);
                    } else {
                        failures = 0;
                    }
                    #[cfg(test)]
                    turn_finished.send_modify(|saw_panic| *saw_panic |= retry.is_some());
                }
                Err(_) => {
                    eprintln!("review sync: stopped after its blocking worker failed");
                    #[cfg(test)]
                    turn_finished.send_replace(true);
                    break;
                }
            }
        }
    });
    #[cfg(not(test))]
    drop(worker_task);
    ReviewSyncHandle {
        stopped,
        #[cfg(test)]
        completed_turn,
        #[cfg(test)]
        worker_task: Some(worker_task),
    }
}

thread_local! {
    static IN_SYNC_TURN: Cell<bool> = const { Cell::new(false) };
}

fn catch_turn_panic(turn: impl FnOnce()) -> bool {
    static INSTALL_HOOK: Once = Once::new();
    INSTALL_HOOK.call_once(|| {
        let original = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            // The default hook prints the payload and source location before
            // catch_unwind sees them. Preserve it outside review sync turns.
            if !IN_SYNC_TURN.get() {
                original(info);
            }
        }));
    });
    let previous = IN_SYNC_TURN.replace(true);
    let panicked = catch_unwind(AssertUnwindSafe(turn)).is_err();
    IN_SYNC_TURN.set(previous);
    if panicked {
        eprintln!("review sync: turn panicked");
    }
    panicked
}

#[cfg(test)]
mod multi_repository_tests;
