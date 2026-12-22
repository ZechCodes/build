//! What the device can isolate with while no project answers for the account.
use super::*;
use crate::isolation::IsolationAvailability;

#[derive(Default)]
pub(super) struct DeviceIsolation(Mutex<Option<DeviceIsolationObservation>>);

pub(in crate::app) struct DeviceIsolationObservation {
    version: u64,
    available: IsolationAvailability,
}

/// Inputs copied under the app lock; `observe` then probes without it.
pub(in crate::app) struct DeviceIsolationRefresh {
    worktrees_root: PathBuf,
    clock: crate::app::read_view::ReadViewSlot,
}

impl DeviceIsolationRefresh {
    /// Stamped when the read starts, so a delayed result cannot replace a
    /// newer one.
    pub(in crate::app) fn observe(self) -> DeviceIsolationObservation {
        DeviceIsolationObservation {
            version: self.clock.next_version(),
            available: IsolationAvailability::of_device(&self.worktrees_root),
        }
    }
}

impl AppState {
    pub(in crate::app) fn capture_device_isolation_refresh(&self) -> DeviceIsolationRefresh {
        DeviceIsolationRefresh {
            worktrees_root: self.worktrees_root.clone(),
            clock: self.read_view.clone(),
        }
    }

    pub(in crate::app) fn install_device_isolation(&self, observed: DeviceIsolationObservation) {
        let mut current = self
            .snapshot_observations
            .device_isolation
            .0
            .lock()
            .unwrap();
        if current
            .as_ref()
            .is_none_or(|current| current.version < observed.version)
        {
            *current = Some(observed);
        }
    }

    /// Probe now and keep the answer, so the settings published after a save
    /// say what the save was judged by.
    pub(in crate::app) fn observe_device_isolation(&self) -> IsolationAvailability {
        let observed = self.capture_device_isolation_refresh().observe();
        let available = observed.available.clone();
        self.install_device_isolation(observed);
        available
    }

    pub(super) fn snapshot_device_isolation(&self) -> IsolationAvailability {
        self.snapshot_observations
            .device_isolation
            .0
            .lock()
            .unwrap()
            .as_ref()
            .map(|observed| observed.available.clone())
            .unwrap_or_else(|| IsolationAvailability::unavailable("device observation pending"))
    }
}
