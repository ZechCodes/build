//! This machine's CPU, memory and drive readings (`device.metrics`).
//!
//! The handler defers: a drive may not answer, so the readings are taken on
//! the off-lock drain and what this returns is the placeholder [`Answer`]
//! documents.

use super::{answer, Answer, Handler, NoParams};
use crate::api::ApiError;
use crate::app::AppState;
use crate::device_metrics::DeviceMetrics;
use crate::{v1_method, v1_methods};

pub fn methods() -> &'static [(&'static str, Handler)] {
    v1_methods![v1_method!(
        "device.metrics",
        metrics,
        NoParams,
        DeviceMetrics
    )]
}

fn metrics(app: &mut AppState, _params: NoParams) -> Result<Answer<DeviceMetrics>, ApiError> {
    answer(Ok(app.defer_device_metrics()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_device_metrics_fixture_round_trips() {
        crate::api::v1::testing::fixture_round_trips(methods(), "device.metrics");
    }
}
