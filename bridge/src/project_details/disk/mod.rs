//! Measured disk usage of one project, walked only when somebody asks.
//!
//! One walk runs at a time, on its own low-priority thread, from inputs taken
//! when it was asked for. Results live in memory. A place that cannot be
//! measured this time keeps its last size and the date of it.

mod places;
#[cfg(test)]
mod tests;
mod walk;

pub use places::Place;

use super::wire::{
    DiskItem, DiskMeasurement, DiskState, DiskStatus, MeasureDisk, ProjectDisk, SharedDiskItem,
};
use crate::api::ApiError;
use crate::reclaim::Budget;
use places::{Owned, Ownership};
use std::collections::{HashMap, VecDeque};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use walk::{Counted, Stopped};

/// What measuring one project needs, captured under the app mutex.
pub struct DiskRequest {
    pub project_id: String,
    /// The places of every project, so shared and nested ones are known.
    pub places: Vec<Place>,
    pub receiver_root: PathBuf,
    /// Some of the project's workspaces may be on a drive that is away.
    pub drive_unavailable: bool,
    /// Makes a fresh budget for each place.
    pub budget: Box<dyn Fn() -> Budget + Send>,
}

#[derive(Default)]
struct Walks {
    running: bool,
    measuring: Option<String>,
    waiting: VecDeque<DiskRequest>,
    finished: HashMap<String, Arc<DiskMeasurement>>,
}

impl Walks {
    fn state(&self, project_id: &str) -> DiskState {
        if self.measuring.as_deref() == Some(project_id) {
            DiskState::Measuring
        } else if self.waiting.iter().any(|it| it.project_id == project_id) {
            DiskState::Queued
        } else {
            DiskState::Idle
        }
    }
}

#[derive(Default)]
pub struct DiskService {
    walks: Mutex<Walks>,
}

impl DiskService {
    /// The last measurement. Never starts a walk.
    pub fn read(&self, project_id: &str) -> ProjectDisk {
        let walks = self.walks();
        ProjectDisk {
            now: crate::store::now_rfc3339(),
            state: walks.state(project_id),
            measurement: walks
                .finished
                .get(project_id)
                .map(|measurement| DiskMeasurement::clone(measurement)),
        }
    }

    /// Queue a walk, or join the one already queued or running.
    pub fn request(self: &Arc<Self>, request: DiskRequest) -> Result<MeasureDisk, ApiError> {
        let mut walks = self.walks();
        let project_id = request.project_id.clone();
        if walks.state(&project_id) == DiskState::Idle {
            if !walks.running {
                self.start()?;
                walks.running = true;
            }
            walks.waiting.push_back(request);
        }
        Ok(MeasureDisk {
            state: walks.state(&project_id),
        })
    }

    /// The new thread waits for the lock its starter holds.
    fn start(self: &Arc<Self>) -> Result<(), ApiError> {
        let service = Arc::clone(self);
        std::thread::Builder::new()
            .name("bridge-disk".into())
            .spawn(move || {
                crate::priority::lower_this_thread(crate::priority::CHILD_NICE);
                while service.measure_next() {}
            })
            .map(|_| ())
            .map_err(|error| ApiError::unavailable(format!("Measuring did not start: {error}")))
    }

    /// `false` once nothing waits, and the thread asking is to end.
    fn measure_next(&self) -> bool {
        let (request, last) = {
            let mut walks = self.walks();
            let Some(request) = walks.waiting.pop_front() else {
                walks.running = false;
                return false;
            };
            walks.measuring = Some(request.project_id.clone());
            let last = walks.finished.get(&request.project_id).cloned();
            (request, last)
        };
        let project_id = request.project_id.clone();
        // A panic must not leave the project measuring for good.
        let measured = catch_unwind(AssertUnwindSafe(|| measure(request, last.as_deref())));
        let mut walks = self.walks();
        walks.measuring = None;
        if let Ok(measurement) = measured {
            walks.finished.insert(project_id, Arc::new(measurement));
        }
        true
    }

    fn walks(&self) -> MutexGuard<'_, Walks> {
        self.walks.lock().unwrap_or_else(|held| held.into_inner())
    }
}

fn measure(request: DiskRequest, last: Option<&DiskMeasurement>) -> DiskMeasurement {
    let ownership = Ownership::resolve(&request.project_id, request.places, &request.receiver_root);
    let mut counted = Counted::new();
    let mut look = |folder: &Owned| {
        let budget = (request.budget)();
        let walked = if folder.place.drive_away {
            Err(Stopped::Unavailable)
        } else {
            walk::measure(
                &folder.place.path,
                &ownership.boundaries,
                &mut counted,
                &budget,
            )
        };
        item(&folder.place, walked, last)
    };
    // Shared folders go first: a file linked into one of them is shared too,
    // and stays out of the project's total.
    let (shared, own): (Vec<_>, Vec<_>) = ownership
        .own
        .iter()
        .filter(|folder| !is_simply_absent(&folder.place))
        .partition(|folder| folder.projects.len() > 1);
    let shared: Vec<SharedDiskItem> = shared
        .into_iter()
        .map(|folder| SharedDiskItem {
            item: look(folder),
            projects: folder.projects.iter().cloned().collect(),
        })
        .collect();
    let items: Vec<DiskItem> = own.into_iter().map(look).collect();
    DiskMeasurement {
        measured_at: crate::store::now_rfc3339(),
        partial: request.drive_unavailable
            || items.iter().any(|item| item.status != DiskStatus::Ok),
        drive_unavailable: request.drive_unavailable,
        total_bytes: items.iter().filter_map(|item| item.bytes).sum(),
        items,
        shared,
    }
}

fn is_simply_absent(place: &Place) -> bool {
    place.may_be_absent
        && !place.drive_away
        && std::fs::symlink_metadata(&place.path)
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
}

fn item(
    place: &Place,
    walked: Result<walk::Walked, Stopped>,
    last: Option<&DiskMeasurement>,
) -> DiskItem {
    let named = |status, bytes, measured_at, unreadable| DiskItem {
        id: place.id.clone(),
        kind: place.kind,
        name: place.name.clone(),
        status,
        bytes,
        measured_at,
        unreadable,
    };
    let status = match walked {
        Ok(walked) => {
            let status = if walked.unreadable == 0 {
                DiskStatus::Ok
            } else {
                DiskStatus::Partial
            };
            let now = crate::store::now_rfc3339();
            return named(status, Some(walked.bytes), Some(now), walked.unreadable);
        }
        Err(_) if place.drive_away => DiskStatus::DriveUnavailable,
        Err(Stopped::Unavailable) => DiskStatus::Unavailable,
        Err(Stopped::Unfinished) => DiskStatus::Unfinished,
    };
    let kept = last.and_then(|last| last.item(&place.id));
    named(
        status,
        kept.and_then(|kept| kept.bytes),
        kept.and_then(|kept| kept.measured_at.clone()),
        0,
    )
}

impl DiskMeasurement {
    fn item(&self, id: &str) -> Option<&DiskItem> {
        self.items
            .iter()
            .chain(self.shared.iter().map(|shared| &shared.item))
            .find(|item| item.id == id)
    }
}
