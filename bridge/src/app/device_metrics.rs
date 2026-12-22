//! The application adapter for `device.metrics`: which directories matter, and
//! the background samples. Readings themselves never touch [`AppState`].

use std::sync::Arc;

use serde_json::Value;

use super::observation_reads::scopes::ScopeReadContext;
use super::{AppMutex, AppState, DeferredWork, VerbReply};
use crate::device_metrics::{DeviceMetricsService, StorageRoot, SAMPLE_INTERVAL};

/// The reply body. Waits on drives, so never call it holding the app mutex.
pub(in crate::app) fn answer(
    metrics: &DeviceMetricsService,
    roots: &[StorageRoot],
) -> Result<Value, String> {
    serde_json::to_value(metrics.read(roots)).map_err(|error| error.to_string())
}

impl AppState {
    /// Queue the readings for the drain, which takes them with the mutex released.
    pub(crate) fn defer_device_metrics(&mut self) -> VerbReply {
        let metrics = self.device_metrics.clone();
        let roots = match &self.read_view.load().observations {
            Some(published) => published.scopes.storage_roots(),
            None => ScopeReadContext::capture(self).storage_roots(),
        };
        VerbReply::deferred(DeferredWork::External(Box::new(move || {
            answer(&metrics, &roots)
        })))
    }

    /// Keep CPU and memory sampled for as long as the app lives, so the first
    /// request after a quiet spell already has a CPU value.
    pub fn spawn_device_metrics_sampler(state: &Arc<AppMutex>) {
        let metrics = Arc::downgrade(&state.lock().unwrap().device_metrics);
        tokio::spawn(async move {
            while let Some(metrics) = metrics.upgrade() {
                metrics.sample();
                drop(metrics);
                tokio::time::sleep(SAMPLE_INTERVAL).await;
            }
        });
    }
}
