//! The application adapter for `device.metrics` and its history: which directories matter, and
//! the background samples. Readings themselves never touch [`AppState`].

mod schedule;
mod working_turns;

pub(in crate::app) use working_turns::{NativeTurn, WorkingTurns};

use std::sync::{Arc, Weak};
use std::time::Duration;

use serde_json::Value;

use super::observation_reads::scopes::ScopeReadContext;
use super::{AppMutex, AppState, DeferredWork, VerbReply};
use crate::device_metrics::history::HistoryRange;
#[cfg(target_os = "linux")]
use crate::device_metrics::PROCESSOR_SAMPLE_INTERVAL;
use crate::device_metrics::{DeviceMetricsService, StorageRoot, SAMPLE_INTERVAL};

/// The reply body. Waits on drives, so never call it holding the app mutex.
pub(in crate::app) fn answer(
    metrics: &DeviceMetricsService,
    roots: &[StorageRoot],
) -> Result<Value, String> {
    serde_json::to_value(metrics.read(roots)).map_err(|error| error.to_string())
}

/// The reply body of `device.metrics_history`. Reads the history file, so
/// never call it holding the app mutex.
pub(in crate::app) fn history_answer(
    metrics: &DeviceMetricsService,
    range: HistoryRange,
) -> Result<Value, String> {
    serde_json::to_value(metrics.history(range)).map_err(|error| error.to_string())
}

impl AppState {
    pub(crate) fn defer_device_metrics_history(&mut self, range: HistoryRange) -> VerbReply {
        let metrics = self.device_metrics.clone();
        VerbReply::deferred(DeferredWork::External(Box::new(move || {
            history_answer(&metrics, range)
        })))
    }

    /// Queue the readings for the drain, which takes them with the mutex released.
    pub(crate) fn defer_device_metrics(&mut self) -> VerbReply {
        let metrics = self.device_metrics.clone();
        let roots = self.metric_storage_roots();
        VerbReply::deferred(DeferredWork::External(Box::new(move || {
            answer(&metrics, &roots)
        })))
    }

    fn metric_storage_roots(&self) -> Vec<StorageRoot> {
        match &self.read_view.load().observations {
            Some(published) => published.scopes.storage_roots(),
            None => ScopeReadContext::capture(self).storage_roots(),
        }
    }

    /// Keep past readings beside the bridge's other state.
    pub fn with_device_metric_history(mut self) -> Self {
        let metrics = DeviceMetricsService::this_machine().with_history_in(&self.state_root);
        self.device_metrics = Arc::new(metrics);
        self
    }

    /// Keep sampling with no clients. History writes can wait on storage, so
    /// they run with the slower load sampler away from processor sampling.
    pub fn spawn_device_metrics_sampler(state: &Arc<AppMutex>) {
        let metrics = Arc::downgrade(&state.lock().unwrap().device_metrics);
        #[cfg(target_os = "linux")]
        spawn_sampler(
            metrics.clone(),
            PROCESSOR_SAMPLE_INTERVAL,
            DeviceMetricsService::sample_processor,
        );
        if cfg!(target_os = "linux") {
            schedule::spawn_drive_sampler(state, metrics.clone());
        }
        spawn_sampler(metrics, SAMPLE_INTERVAL, DeviceMetricsService::sample);
    }
}

fn spawn_sampler(
    metrics: Weak<DeviceMetricsService>,
    interval: Duration,
    sample: fn(&DeviceMetricsService),
) {
    tokio::spawn(async move {
        while let Some(metrics) = metrics.upgrade() {
            // A sample that panicked costs its own reading, not the rest.
            let _ = tokio::task::spawn_blocking(move || sample(&metrics)).await;
            tokio::time::sleep(interval).await;
        }
    });
}
