//! This machine's CPU, memory, drive and processor readings: now (`device.metrics`) and
//! over a past range (`device.metrics_history`).
//!
//! The handlers defer: a drive may not answer, so the readings are taken on
//! the off-lock drain and what these return is the placeholder [`Answer`]
//! documents.

use super::{answer, Answer, Handler, NoParams};
use crate::api::ApiError;
use crate::app::AppState;
use crate::device_metrics::history::{HistoryRange, MetricHistoryReply};
use crate::device_metrics::DeviceMetrics;
use crate::{v1_method, v1_methods};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub struct MetricsHistoryParams {
    /// How far back from now: `1h`, `24h`, `7d` or `30d`.
    pub range: HistoryRange,
}

pub fn methods() -> &'static [(&'static str, Handler)] {
    v1_methods![
        v1_method!("device.metrics", metrics, NoParams, DeviceMetrics),
        v1_method!(
            "device.metrics_history",
            metrics_history,
            MetricsHistoryParams,
            MetricHistoryReply
        ),
    ]
}

fn metrics(app: &mut AppState, _params: NoParams) -> Result<Answer<DeviceMetrics>, ApiError> {
    answer(Ok(app.defer_device_metrics()))
}

fn metrics_history(
    app: &mut AppState,
    params: MetricsHistoryParams,
) -> Result<Answer<MetricHistoryReply>, ApiError> {
    answer(Ok(app.defer_device_metrics_history(params.range)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_device_metrics_fixture_round_trips() {
        crate::api::v1::testing::fixture_round_trips(methods(), "device.metrics");
    }

    #[test]
    fn the_device_metrics_history_fixture_round_trips() {
        crate::api::v1::testing::fixture_round_trips(methods(), "device.metrics_history");
    }
}
