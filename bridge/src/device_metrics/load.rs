//! CPU and memory: the last good value of each, and why the latest try failed.

use super::proc::{CpuTimes, MemoryUse};
use super::{CpuReading, Machine, MemoryReading, Unavailable, REUSE_FOR};
use std::time::Instant;

#[derive(Default)]
pub(super) struct Load {
    sampled: Option<Instant>,
    baseline: Option<CpuTimes>,
    cpu: Latest<f64>,
    memory: Latest<MemoryUse>,
}

pub(super) struct Latest<T> {
    pub(super) value: Option<(T, String)>,
    pub(super) unavailable: Option<Unavailable>,
}

impl<T> Default for Latest<T> {
    fn default() -> Self {
        Self {
            value: None,
            unavailable: None,
        }
    }
}

impl<T> Latest<T> {
    pub(super) fn record(&mut self, outcome: Result<T, Unavailable>, at: &str) {
        self.unavailable = outcome.as_ref().err().copied();
        if let Ok(value) = outcome {
            self.value = Some((value, at.to_string()));
        }
    }

    fn sampled_at(&self) -> Option<String> {
        self.value.as_ref().map(|(_, at)| at.clone())
    }
}

impl Load {
    /// Sample unless the last sample is recent. Very short gaps would also
    /// make the CPU share jump.
    pub fn refresh(&mut self, machine: &dyn Machine, now: Instant) {
        let recent = |sampled| now.saturating_duration_since(sampled) < REUSE_FOR;
        if self.sampled.is_some_and(recent) {
            return;
        }
        self.sampled = Some(now);
        let at = crate::store::now_rfc3339();
        let cpu = self.busy_percent(machine.cpu());
        self.cpu.record(cpu, &at);
        let memory = machine.memory().ok_or(Unavailable::ReadFailed);
        self.memory.record(memory, &at);
    }

    fn busy_percent(&mut self, times: Option<CpuTimes>) -> Result<f64, Unavailable> {
        let times = times.ok_or(Unavailable::ReadFailed)?;
        let busy = self
            .baseline
            .as_ref()
            .and_then(|earlier| times.busy_percent_since(earlier));
        self.baseline = Some(times);
        busy.ok_or(Unavailable::WarmingUp)
    }

    pub fn cpu(&self) -> CpuReading {
        CpuReading {
            busy_percent: self.cpu.value.as_ref().map(|(busy, _)| *busy),
            sampled_at: self.cpu.sampled_at(),
            unavailable: self.cpu.unavailable,
        }
    }

    pub fn memory(&self) -> MemoryReading {
        let memory = self.memory.value.as_ref().map(|(memory, _)| memory);
        MemoryReading {
            used_bytes: memory.map(|memory| memory.used),
            total_bytes: memory.map(|memory| memory.total),
            sampled_at: self.memory.sampled_at(),
            unavailable: self.memory.unavailable,
        }
    }
}
