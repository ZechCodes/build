//! The processor snapshots have their own sampling cadence and last-good values.

use super::{load::Latest, Machine, Unavailable};
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

pub(super) const SAMPLE_INTERVAL: Duration = Duration::from_secs(2);

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct TemperatureReading {
    pub celsius: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit_celsius: Option<f64>,
    pub sampled_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable: Option<Unavailable>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ClockReading {
    pub fastest_mhz: f64,
    pub average_mhz: f64,
    pub sampled_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable: Option<Unavailable>,
}

#[derive(Debug, PartialEq)]
pub(super) struct Temperature {
    pub celsius: f64,
    pub limit_celsius: Option<f64>,
}

#[derive(Debug, PartialEq)]
pub(super) struct ClockSpeed {
    pub fastest_mhz: f64,
    pub average_mhz: f64,
}

#[derive(Default)]
pub(super) struct Processor {
    sampled: Option<Instant>,
    temperature: Latest<Temperature>,
    clock: Latest<ClockSpeed>,
}

impl Processor {
    /// Whether this call actually went to the kernel.
    pub(super) fn refresh(&mut self, machine: &dyn Machine, now: Instant) -> bool {
        if self
            .sampled
            .is_some_and(|last| now.saturating_duration_since(last) < SAMPLE_INTERVAL)
        {
            return false;
        }
        self.sampled = Some(now);
        let at = crate::store::now_rfc3339();
        self.temperature
            .record(machine.temperature(now).ok_or(Unavailable::ReadFailed), &at);
        self.clock
            .record(machine.clock_speed().ok_or(Unavailable::ReadFailed), &at);
        true
    }

    pub(super) fn temperature(&self) -> Option<TemperatureReading> {
        let (value, sampled_at) = self.temperature.value.as_ref()?;
        Some(TemperatureReading {
            celsius: value.celsius,
            limit_celsius: value.limit_celsius,
            sampled_at: sampled_at.clone(),
            unavailable: self.temperature.unavailable,
        })
    }

    pub(super) fn clock(&self) -> Option<ClockReading> {
        let (value, sampled_at) = self.clock.value.as_ref()?;
        Some(ClockReading {
            fastest_mhz: value.fastest_mhz,
            average_mhz: value.average_mhz,
            sampled_at: sampled_at.clone(),
            unavailable: self.clock.unavailable,
        })
    }
}
