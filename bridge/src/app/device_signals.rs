//! Small device-wide state that never needed the app mutex: the notify
//! debounce windows, the snooze gate, the stall sweep's wakeup, the review
//! verdict poll cursor and shared config's write service. One shared handle
//! sits on [`AppState`](super::AppState) and a clone sits on
//! [`AppMutex`](super::AppMutex) outside its lock, so a caller can reach any
//! of them without queueing for the device.
use crate::app::config::ConfigWrites;
use crate::notify::NotifyThrottle;
use crate::snooze::SnoozeGate;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, TryLockError};

pub(in crate::app) const DEPENDENCY_RECONCILIATION_BUSY: &str =
    "Task dependency changes are being saved. Retry shortly.";

#[derive(Clone, Default)]
pub(crate) struct DeviceSignals(Arc<Signals>);

#[derive(Default)]
struct Signals {
    notify_throttle: Mutex<NotifyThrottle>,
    stall_sweep_wakeup: Arc<tokio::sync::Notify>,
    attention_recovery_wakeup: Arc<tokio::sync::Notify>,
    review_verdict_poll_after: AtomicI64,
    dependency_reconciliation: Mutex<()>,
    lifecycle_settle_deferred: AtomicBool,
    shutting_down: AtomicBool,
    config_writes: ConfigWrites,
    snoozes: SnoozeGate,
}

impl DeviceSignals {
    pub(crate) fn begin_shutdown(&self) {
        self.0.shutting_down.store(true, Ordering::Release);
        self.nudge_attention_recovery();
    }

    pub(crate) fn is_shutting_down(&self) -> bool {
        self.0.shutting_down.load(Ordering::Acquire)
    }

    /// Whether `entity_id` may push at `now`, spending its window when it may.
    pub(crate) fn should_notify(&self, entity_id: &str, now: i64) -> bool {
        self.0
            .notify_throttle
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .should_notify(entity_id, now)
    }

    pub(crate) fn nudge_stall_sweep(&self) {
        self.0.stall_sweep_wakeup.notify_one();
    }

    pub(crate) fn stall_sweep_wakeup(&self) -> Arc<tokio::sync::Notify> {
        Arc::clone(&self.0.stall_sweep_wakeup)
    }

    pub(in crate::app) fn nudge_attention_recovery(&self) {
        self.0.attention_recovery_wakeup.notify_one();
    }

    pub(in crate::app) fn attention_recovery_wakeup(&self) -> Arc<tokio::sync::Notify> {
        Arc::clone(&self.0.attention_recovery_wakeup)
    }

    /// The last verdict delivery the poll has read past.
    pub(crate) fn review_verdict_poll_after(&self) -> i64 {
        self.0.review_verdict_poll_after.load(Ordering::Acquire)
    }

    pub(crate) fn advance_review_verdict_poll(&self, next: i64) {
        self.0
            .review_verdict_poll_after
            .store(next, Ordering::Release);
    }

    /// Archive and deletion share this fence with a dependency transaction.
    /// They try it under admission so they never park AppState behind SQLite.
    pub(in crate::app) fn try_dependency_reconciliation(&self) -> Option<MutexGuard<'_, ()>> {
        match self.0.dependency_reconciliation.try_lock() {
            Ok(guard) => Some(guard),
            Err(TryLockError::Poisoned(error)) => Some(error.into_inner()),
            Err(TryLockError::WouldBlock) => None,
        }
    }

    /// A narrow grant left the device lifecycle dirty for a Device settle.
    pub(crate) fn defer_lifecycle_settle(&self) {
        self.0
            .lifecycle_settle_deferred
            .store(true, Ordering::Release);
    }

    pub(crate) fn take_deferred_lifecycle_settle(&self) -> bool {
        self.0
            .lifecycle_settle_deferred
            .swap(false, Ordering::AcqRel)
    }

    /// Shared config's serialization service.
    pub(crate) fn config_writes(&self) -> &ConfigWrites {
        &self.0.config_writes
    }

    /// Which items are snoozed, as a push about to leave asks it.
    pub(crate) fn snoozes(&self) -> &SnoozeGate {
        &self.0.snoozes
    }
}

#[cfg(test)]
impl DeviceSignals {
    /// Forget every debounce window, in place: the mutex's clone forgets too.
    pub(crate) fn forget_notify_windows(&self) {
        *self.0.notify_throttle.lock().unwrap() = NotifyThrottle::default();
    }
}

#[cfg(test)]
mod tests {
    use crate::app::{AppMutex, AppState};
    use std::sync::mpsc;
    use std::time::Duration;

    /// Hold the app mutex on another thread for as long as `work` runs.
    fn while_app_is_held<R: Send>(state: &AppMutex, work: impl FnOnce() -> R + Send) -> R {
        let (held, hold) = mpsc::channel();
        let (release, released) = mpsc::channel::<()>();
        std::thread::scope(|scope| {
            let holder = scope.spawn(move || {
                let _app = state.lock().unwrap();
                held.send(()).unwrap();
                let _ = released.recv();
            });
            hold.recv().unwrap();
            let (done, finished) = mpsc::channel();
            let worker = scope.spawn(move || {
                let _ = done.send(work());
            });
            let answer = finished.recv_timeout(Duration::from_secs(5));
            release.send(()).unwrap();
            holder.join().unwrap();
            worker.join().unwrap();
            answer.expect("device signals answer while the app mutex is held")
        })
    }

    #[test]
    fn device_signals_answer_while_the_app_mutex_is_held() {
        let root = tempfile::tempdir().unwrap();
        let state = AppMutex::new(AppState::new_unrooted(
            root.path().join("wt"),
            "main",
            true,
            "unused.sock",
        ));
        let signals = state.signals().clone();
        let (fresh, repeat) = while_app_is_held(&state, || {
            signals.nudge_stall_sweep();
            signals.advance_review_verdict_poll(7);
            (
                signals.should_notify("task-1", 100),
                signals.should_notify("task-1", 101),
            )
        });
        assert!(fresh && !repeat);
        let app = state.lock().unwrap();
        // The mutex's clone and the state's handle are one set of signals.
        assert_eq!(app.device_signals.review_verdict_poll_after(), 7);
        assert!(!app.device_signals.should_notify("task-1", 102));
        let wake = app.device_signals.stall_sweep_wakeup();
        drop(app);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        runtime.block_on(async {
            tokio::time::timeout(Duration::from_secs(1), wake.notified())
                .await
                .expect("the nudge made off the lock wakes the stall sweep");
        });
    }
}
