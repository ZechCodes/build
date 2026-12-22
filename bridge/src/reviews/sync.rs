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
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc::UnboundedSender;

/// Dropping the daemon's handle stops admission of further reconciliation work.
pub struct ReviewSyncHandle {
    stopped: Arc<AtomicBool>,
    #[cfg(test)]
    completed_turn: tokio::sync::watch::Receiver<()>,
}

#[cfg(test)]
impl ReviewSyncHandle {
    pub(crate) async fn wait_for_completed_turn(&mut self) {
        self.completed_turn.mark_unchanged();
        self.completed_turn
            .changed()
            .await
            .expect("review sync worker stopped before completing a turn");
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
    let (turn_finished, completed_turn) = tokio::sync::watch::channel(());
    tokio::spawn(async move {
        let mut worker = worker::Worker::new_admitted(store, publish, admission);
        let mut interval = tokio::time::interval(Duration::from_millis(100));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            if stop.load(Ordering::Acquire) || !alive() {
                break;
            }
            let stopping = stop.clone();
            let result = tokio::task::spawn_blocking(move || {
                worker.turn(&stopping, &mut retry_requests);
                (worker, retry_requests)
            })
            .await;
            match result {
                Ok((returned, requests)) => {
                    worker = returned;
                    retry_requests = requests;
                    #[cfg(test)]
                    turn_finished.send_replace(());
                }
                Err(error) => {
                    eprintln!("review sync: worker failed: {error}");
                    break;
                }
            }
        }
    });
    ReviewSyncHandle {
        stopped,
        #[cfg(test)]
        completed_turn,
    }
}

#[cfg(test)]
mod multi_repository_tests;
