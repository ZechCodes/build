//! Workspace lifecycle claims survive admission and settlement. Reclaim
//! claims carry the workspace's physical paths and common Git registrations.
use super::filesystem_claims::GitSourceFootprint;
use crate::app::AppState;
use crate::workspace::{TopologyRegistration, TopologyRevision};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use std::time::{Duration, Instant};

// Normal work is bounded well inside this interval. An abandoned reservation
// stops blocking the workspace even if its worker never returns to settle.
const RESERVATION_LIMIT: Duration = Duration::from_secs(15 * 60);

#[derive(Default)]
pub(in crate::app) struct WorkspaceLifecycleClaims(RwLock<HashMap<String, WorkspaceClaims>>);

#[derive(Default)]
struct WorkspaceClaims {
    creation: Option<PathBuf>,
    reclaim: Option<ReclaimReservation>,
}

struct ReclaimReservation {
    root: PathBuf,
    paths: Vec<PathBuf>,
    sources: Vec<PathBuf>,
    suspension: bool,
    deadline: Instant,
    registration: TopologyRegistration,
}

#[derive(Clone)]
pub(super) struct ReclaimLease {
    deadline: Instant,
    generation: TopologyRevision,
}

impl ReclaimLease {
    pub(super) fn live(&self) -> bool {
        self.generation.is_current() && Instant::now() < self.deadline
    }
}

impl ReclaimReservation {
    fn lease(&self) -> ReclaimLease {
        ReclaimLease {
            deadline: self.deadline,
            generation: self.registration.revision(),
        }
    }

    fn observation(&self) -> (PathBuf, Instant) {
        (self.root.clone(), self.deadline)
    }
}

impl WorkspaceLifecycleClaims {
    pub(in crate::app) fn track_creation(&self, id: &str, root: &Path) {
        self.0
            .write()
            .unwrap()
            .entry(id.to_owned())
            .or_default()
            .creation = Some(root.to_owned());
    }

    pub(in crate::app) fn release_creation(&self, id: &str) {
        let mut rows = self.0.write().unwrap();
        if let Some(row) = rows.get_mut(id) {
            row.creation = None;
            if row.reclaim.is_none() {
                rows.remove(id);
            }
        }
    }

    pub(super) fn is_creating(&self, id: &str) -> bool {
        self.0
            .read()
            .unwrap()
            .get(id)
            .is_some_and(|row| row.creation.is_some())
    }

    pub(super) fn creation_contains(&self, root: &Path) -> bool {
        let roots: Vec<_> = self
            .0
            .read()
            .unwrap()
            .values()
            .filter_map(|row| row.creation.clone())
            .collect();
        roots
            .iter()
            .any(|candidate| root.starts_with(AppState::canonical_root(candidate)))
    }

    pub(super) fn reserve_reclaim(
        &self,
        id: &str,
        root: PathBuf,
        paths: Vec<PathBuf>,
        sources: Vec<PathBuf>,
        suspension: bool,
    ) -> ReclaimLease {
        let reservation = ReclaimReservation {
            root,
            paths,
            sources,
            suspension,
            deadline: Instant::now() + RESERVATION_LIMIT,
            registration: TopologyRegistration::default(),
        };
        let lease = reservation.lease();
        self.0
            .write()
            .unwrap()
            .entry(id.to_owned())
            .or_default()
            .reclaim = Some(reservation);
        lease
    }

    pub(super) fn reclaim_lease(&self, id: &str) -> Option<ReclaimLease> {
        Some(self.0.read().unwrap().get(id)?.reclaim.as_ref()?.lease())
    }

    pub(super) fn release_reclaim(&self, id: &str, lease: &ReclaimLease) -> bool {
        let mut rows = self.0.write().unwrap();
        let Some(row) = rows.get_mut(id) else {
            return false;
        };
        let matches = row
            .reclaim
            .as_ref()
            .is_some_and(|reservation| reservation.registration.revision() == lease.generation);
        if matches {
            row.reclaim = None;
            if row.creation.is_none() {
                rows.remove(id);
            }
        }
        matches
    }

    fn any_reclaim(&self, test: impl Fn(&ReclaimReservation) -> bool) -> bool {
        let now = Instant::now();
        self.0
            .read()
            .unwrap()
            .values()
            .filter_map(|row| row.reclaim.as_ref())
            .any(|row| now < row.deadline && test(row))
    }

    pub(super) fn has_live_reclaim(&self) -> bool {
        self.any_reclaim(|_| true)
    }

    pub(in crate::app) fn reclaim_contains(&self, root: &Path) -> bool {
        self.any_reclaim(|row| row.paths.iter().any(|path| root.starts_with(path)))
    }

    pub(in crate::app) fn suspension_contains(&self, path: &Path) -> bool {
        self.any_reclaim(|row| {
            row.suspension && row.paths.iter().any(|root| path.starts_with(root))
        })
    }

    pub(super) fn reclaim_overlaps(&self, paths: &[PathBuf]) -> bool {
        self.any_reclaim(|row| paths_overlap(paths, &row.paths))
    }

    pub(super) fn reclaim_blocks_source(
        &self,
        paths: &[PathBuf],
        git: &GitSourceFootprint,
    ) -> bool {
        self.any_reclaim(|row| {
            git.overlaps_registrations(row.sources.iter().map(PathBuf::as_path))
                || paths_overlap(paths, &row.paths)
        })
    }

    pub(super) fn reclaim_observations(&self) -> Vec<(String, (PathBuf, Instant))> {
        self.0
            .read()
            .unwrap()
            .iter()
            .filter_map(|(id, row)| Some((id.clone(), row.reclaim.as_ref()?.observation())))
            .collect()
    }

    pub(super) fn reclaim_observation(&self, id: &str) -> Option<(PathBuf, Instant)> {
        Some(
            self.0
                .read()
                .unwrap()
                .get(id)?
                .reclaim
                .as_ref()?
                .observation(),
        )
    }
}

pub(super) fn paths_overlap(paths: &[PathBuf], other: &[PathBuf]) -> bool {
    paths.iter().any(|path| {
        other
            .iter()
            .any(|candidate| path.starts_with(candidate) || candidate.starts_with(path))
    })
}
