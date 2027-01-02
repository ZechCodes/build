use super::{ApiError, AppState, StoreError};
use crate::app::device_signals::DeviceSignals;
use crate::app::runtime::busy_ticks::{BackgroundAdmission, BusySkips};
use crate::app::{off_the_workers, AppMutex};
use crate::attention::Attention;
use crate::store::{AttentionRetry, AttentionRetryWrite, Store};
use std::sync::{Arc, Weak};
use std::time::Duration;

const ATTENTION_RETRIES_PER_TICK: usize = 16;
const CAPTURE: &str = "attention.recovery.capture";
const RETRY_DELAY: Duration = Duration::from_millis(250);
const WRITER_TURN: Duration = Duration::from_millis(100);
const FIRST_ERROR_DELAY: Duration = Duration::from_millis(500);
const MAX_ERROR_DELAY: Duration = Duration::from_secs(8);
const IDLE_CHECK: Duration = Duration::from_secs(10);

enum RetryRequest {
    Owner(String),
    Prune,
    Bulk,
}

#[derive(Default)]
struct AttentionRecovery {
    capture: BackgroundAdmission,
    skips: BusySkips,
    error_delay: Option<Duration>,
}

impl AttentionRecovery {
    fn run(&mut self, state: &Weak<AppMutex>, signals: &DeviceSignals) -> Option<Duration> {
        let (store, work) = {
            let state = state.upgrade()?;
            let store = state.store()?;
            let Some(mut app) = self.capture.device(&state, CAPTURE) else {
                return Some(self.capture.delay(RETRY_DELAY));
            };
            (store, app.pending_attention_work())
        };
        let capture_delay = self.capture.delay(RETRY_DELAY);
        if work.is_empty() {
            *self = Self::default();
            return None;
        }
        // Give overdue work a bounded writer turn outside AppState and its scope.
        let wait = if self.skips.wait() {
            WRITER_TURN
        } else {
            Duration::ZERO
        };
        let mut error = None;
        let mut busy = false;
        for request in &work {
            if signals.is_shutting_down() {
                return None;
            }
            match Self::settle(state, signals, &store, request, wait) {
                Ok(true) => {}
                Ok(false) => {
                    busy = true;
                    break;
                }
                Err(failure) => {
                    error.get_or_insert(failure);
                }
            }
        }
        self.skips.record(!busy);
        Some(self.retry_delay(error, busy, capture_delay))
    }

    fn retry_delay(&mut self, error: Option<StoreError>, busy: bool, normal: Duration) -> Duration {
        if let Some(error) = error {
            if self.error_delay.is_none() {
                eprintln!("attention retry: {error}");
            }
            self.error_delay = Some(
                self.error_delay
                    .map_or(FIRST_ERROR_DELAY, |delay| (delay * 2).min(MAX_ERROR_DELAY)),
            );
        } else if !busy {
            self.error_delay = None;
        }
        self.error_delay.unwrap_or(normal)
    }

    fn settle(
        state: &Weak<AppMutex>,
        signals: &DeviceSignals,
        store: &Store,
        request: &RetryRequest,
        wait: Duration,
    ) -> Result<bool, StoreError> {
        let live = || {
            state
                .upgrade()
                .filter(|state| !state.signals().is_shutting_down())
        };
        let result = store.retry_attention(
            wait,
            || state.strong_count() != 0 && !signals.is_shutting_down(),
            || {
                let Some(state) = live() else {
                    return AttentionRetry::NoWork;
                };
                let Ok(mut app) = state.try_lock() else {
                    return AttentionRetry::Busy;
                };
                let Some(write) = app.capture_attention_retry(store, request) else {
                    return AttentionRetry::NoWork;
                };
                AttentionRetry::Ready((app.attention_retry_revision, write))
            },
            |revision| {
                live().is_some_and(|state| {
                    state
                        .try_lock()
                        .is_ok_and(|app| app.attention_retry_revision == *revision)
                })
            },
        )?;
        Ok(match result {
            AttentionRetry::Busy => false,
            AttentionRetry::NoWork => true,
            AttentionRetry::Ready(revision) => live().is_some_and(|state| {
                state
                    .try_lock()
                    .is_ok_and(|mut app| app.finish_attention_retry(request, revision))
            }),
        })
    }
}

async fn attention_attempt_due(
    wake: &tokio::sync::Notify,
    signals: &DeviceSignals,
    delay: Option<Duration>,
) -> bool {
    let timeout = tokio::time::sleep(delay.unwrap_or(IDLE_CHECK));
    tokio::pin!(timeout);
    loop {
        tokio::select! {
            _ = &mut timeout => return delay.is_some(),
            _ = wake.notified() => {
                if signals.is_shutting_down() {
                    return false;
                }
                if delay.is_none() {
                    return true;
                }
            }
        }
    }
}

impl AppState {
    pub(in crate::app) fn spawn_attention_recovery(
        state: &Arc<AppMutex>,
    ) -> Option<tokio::task::JoinHandle<()>> {
        let runtime = tokio::runtime::Handle::try_current().ok()?;
        state.store()?;
        let signals = state.signals().clone();
        let wake = signals.attention_recovery_wakeup();
        let state = Arc::downgrade(state);
        Some(runtime.spawn(async move {
            let mut recovery = AttentionRecovery::default();
            let mut delay = None;
            loop {
                let due = attention_attempt_due(&wake, &signals, delay).await;
                if signals.is_shutting_down() || state.strong_count() == 0 {
                    return;
                }
                if !due {
                    continue;
                }
                let state = state.clone();
                let signals = signals.clone();
                (recovery, delay) = off_the_workers(move || {
                    let delay = recovery.run(&state, &signals);
                    (recovery, delay)
                })
                .await;
            }
        }))
    }

    pub(super) fn save_attention_map(&mut self) {
        self.attention_retry_revision += 1;
        match self.write_attention_map() {
            Ok(()) => {
                self.retry_attention_map = false;
                self.attention_prune_pending = false;
                self.pending_attention_saves.clear();
            }
            Err(error) => {
                self.retry_attention_map = true;
                self.device_signals.nudge_attention_recovery();
                eprintln!("attention: {error}");
            }
        }
    }

    /// A committed message or status update cannot be retried as a whole.
    /// Retain the owner ID so retries use the latest attention and liveness.
    pub(super) fn save_attention_owner_or_retry(&mut self, owner: &str) {
        let live = self.plans.contains_key(owner) || self.runs.contains_key(owner);
        if !live && self.committed_entities.has_attention_owner(owner) {
            self.queue_attention_save(owner);
            return;
        }
        if live || self.live_attention_ids(None).contains(owner) {
            if let Some(record) = self.board.attention().attention(owner).cloned() {
                self.try_attention_save(owner, record);
            }
        }
    }

    fn try_attention_save(&mut self, owner: &str, record: Attention) {
        if let Err(error) = self.install_attention_after_save(owner, record) {
            eprintln!("attention: {error}");
            self.queue_attention_save(owner);
        }
    }

    pub(in crate::app) fn queue_attention_save(&mut self, owner: &str) {
        self.attention_retry_revision += 1;
        if !self
            .pending_attention_saves
            .iter()
            .any(|pending| owner == pending)
        {
            self.pending_attention_saves.push_back(owner.to_owned());
        }
        self.device_signals.nudge_attention_recovery();
    }

    pub(in crate::app) fn schedule_attention_prune(&mut self) {
        self.attention_retry_revision += 1;
        self.attention_prune_pending = true;
        self.device_signals.nudge_attention_recovery();
    }

    fn pending_attention_work(&mut self) -> Vec<RetryRequest> {
        let mut requests = Vec::new();
        if self.retry_attention_map {
            requests.push(RetryRequest::Bulk);
        } else if self.attention_prune_pending {
            requests.push(RetryRequest::Prune);
        }
        let count = self
            .pending_attention_saves
            .len()
            .min(ATTENTION_RETRIES_PER_TICK);
        requests.extend(
            self.pending_attention_saves
                .iter()
                .take(count)
                .cloned()
                .map(RetryRequest::Owner),
        );
        self.pending_attention_saves.rotate_left(count.min(1));
        requests
    }

    fn capture_attention_retry(
        &mut self,
        store: &Store,
        request: &RetryRequest,
    ) -> Option<AttentionRetryWrite> {
        match request {
            RetryRequest::Owner(id) => {
                if !self.pending_attention_saves.contains(id) {
                    return None;
                }
                let live = self.runs.contains_key(id) || self.plans.contains_key(id);
                if !live && self.committed_entities.has_attention_owner(id) {
                    return None;
                }
                if !live && !self.live_attention_ids(None).contains(id) {
                    self.forget_attention_retry(id);
                    return None;
                }
                let Some(record) = self.board.attention().attention(id).cloned() else {
                    self.forget_attention_retry(id);
                    return None;
                };
                Some(AttentionRetryWrite::Owner {
                    id: id.clone(),
                    record: Box::new(record),
                })
            }
            RetryRequest::Prune if self.attention_prune_pending => {
                Some(AttentionRetryWrite::Prune {
                    live: self.live_attention_ids(None),
                    through: store.terminal_attention_cutoff(),
                })
            }
            RetryRequest::Bulk if self.retry_attention_map => Some(AttentionRetryWrite::Bulk {
                records: self.attention_map_for_save(),
                live: self.live_attention_ids(None),
                through: store.terminal_attention_cutoff(),
            }),
            _ => None,
        }
    }

    fn finish_attention_retry(&mut self, request: &RetryRequest, revision: u64) -> bool {
        if self.attention_retry_revision != revision {
            return false;
        }
        match request {
            RetryRequest::Owner(id) => self.forget_attention_retry(id),
            RetryRequest::Prune => self.attention_prune_pending = false,
            RetryRequest::Bulk => {
                self.retry_attention_map = false;
                self.attention_prune_pending = false;
                self.pending_attention_saves.clear();
            }
        }
        true
    }

    fn forget_attention_retry(&mut self, owner: &str) {
        let before = self.pending_attention_saves.len();
        self.pending_attention_saves
            .retain(|pending| owner != pending);
        self.attention_retry_revision += u64::from(self.pending_attention_saves.len() != before);
    }

    pub(super) fn commit_attention_candidate(
        &mut self,
        owner: &str,
        record: Attention,
    ) -> Result<(), ApiError> {
        self.install_attention_after_save(owner, record)
            .map_err(|error| {
                eprintln!("attention: {error}");
                ApiError::busy("Could not save attention. Try again.")
            })
    }

    fn install_attention_after_save(
        &mut self,
        owner: &str,
        record: Attention,
    ) -> Result<(), StoreError> {
        let saved = if let Some(store) = &self.store {
            store.save_owner_attention(owner, &record)?
        } else {
            record
        };
        self.board.attention_mut().replace_entry(owner, saved);
        self.pending_attention_saves
            .retain(|pending| owner != pending);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn storage_errors_back_off_to_the_cap_and_reset_after_recovery() {
        let mut recovery = AttentionRecovery::default();
        for millis in [500, 1_000, 2_000, 4_000, 8_000, 8_000] {
            let error = std::io::Error::other("attention store refused").into();
            assert_eq!(
                recovery.retry_delay(Some(error), false, RETRY_DELAY),
                Duration::from_millis(millis)
            );
        }
        assert_eq!(
            recovery.retry_delay(None, true, RETRY_DELAY),
            MAX_ERROR_DELAY
        );
        assert_eq!(recovery.retry_delay(None, false, RETRY_DELAY), RETRY_DELAY);
        let error = std::io::Error::other("attention store refused").into();
        assert_eq!(
            recovery.retry_delay(Some(error), false, RETRY_DELAY),
            FIRST_ERROR_DELAY
        );
    }
}
