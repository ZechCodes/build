//! One reading per drive, however many mounts or directories share it.
//!
//! Resolving a path and reading a drive's size can both block for good on a
//! drive that stopped answering. Each runs on its own thread, never more than
//! one per drive and one for paths, so requests cannot pile up behind it.

use super::mounts::{DriveKey, Mount, MountTable};
use super::{
    DiskReadings, DriveReading, DriveStatus, Holds, Machine, Space, StorageRoot, Unavailable,
    DRIVE_SAMPLE_INTERVAL, REUSE_FOR,
};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// How long a reply waits for paths, then for drives, before it uses what it
/// already knows.
const PATHS_WAIT: Duration = Duration::from_millis(200);
const DRIVES_WAIT: Duration = Duration::from_millis(300);

pub(super) struct DriveMonitor {
    shared: Arc<Shared>,
    paths_wait: Duration,
    drives_wait: Duration,
}

struct Shared {
    machine: Arc<dyn Machine>,
    state: Mutex<State>,
    changed: Condvar,
}

#[derive(Default)]
struct State {
    started: Option<Instant>,
    refreshing: Option<Refresh>,
    resolving: bool,
    paths: HashMap<PathBuf, Resolved>,
    homes: HashMap<PathBuf, Home>,
    drives: HashMap<DriveKey, Drive>,
    listed: Vec<DriveKey>,
    partial: bool,
    unavailable: Option<Unavailable>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Refresh {
    OnDemand,
    Background,
}

/// What a storage root's path led to.
enum Resolved {
    At(PathBuf),
    Missing,
    /// It could not be told, so any link in it is unknown.
    Unclear,
}

/// The drive a root was last seen on.
#[derive(Clone)]
struct Home {
    drive: DriveKey,
    mount_point: PathBuf,
}

#[derive(Default)]
struct Drive {
    label: String,
    mounted: bool,
    probing: bool,
    failed: bool,
    last: Option<(Space, String)>,
}

impl Drive {
    fn status(&self) -> DriveStatus {
        if !self.mounted {
            DriveStatus::Unavailable
        } else if self.probing {
            DriveStatus::Slow
        } else if self.failed {
            DriveStatus::Unavailable
        } else {
            DriveStatus::Ok
        }
    }

    fn reading(&self, drive: &DriveKey) -> DriveReading {
        let space = self.last.as_ref().map(|(space, _)| space);
        DriveReading {
            id: drive.id(),
            label: self.label.clone(),
            status: self.status(),
            used_bytes: space.map(|space| space.used),
            available_bytes: space.map(|space| space.available),
            total_bytes: space.map(|space| space.total),
            sampled_at: self.last.as_ref().map(|(_, at)| at.clone()),
        }
    }
}

impl DriveMonitor {
    pub fn new(machine: Arc<dyn Machine>) -> Self {
        Self::with_waits(machine, PATHS_WAIT, DRIVES_WAIT)
    }

    pub fn with_waits(
        machine: Arc<dyn Machine>,
        paths_wait: Duration,
        drives_wait: Duration,
    ) -> Self {
        Self {
            shared: Arc::new(Shared {
                machine,
                state: Mutex::default(),
                changed: Condvar::new(),
            }),
            paths_wait,
            drives_wait,
        }
    }

    pub fn read(&self, roots: &[StorageRoot], now: Instant) -> DiskReadings {
        let mut state = self.shared.state.lock().unwrap();
        let recent = |started| now.saturating_duration_since(started) < REUSE_FOR;
        match state.refreshing {
            // A background refresh must never make a live request wait.
            Some(Refresh::Background) => {}
            Some(Refresh::OnDemand) => {
                let wait = self.paths_wait + self.drives_wait;
                state = self.wait_while(state, wait, |state| {
                    state.refreshing == Some(Refresh::OnDemand)
                });
            }
            None if !state.started.is_some_and(recent) => {
                state = self.refresh_from(state, roots, now, Refresh::OnDemand);
            }
            None => {}
        }
        state.readings()
    }

    /// Share the live reader's probe and rate limit background refreshes even
    /// when a client has just taken a sample. Return when another is due.
    pub fn sample(&self, roots: &[StorageRoot], now: Instant) -> (Instant, Option<DiskReadings>) {
        let state = self.shared.state.lock().unwrap();
        if let Some(next) = state.started.map(|start| start + DRIVE_SAMPLE_INTERVAL) {
            if now < next {
                return (next, None);
            }
        }
        let next = now + DRIVE_SAMPLE_INTERVAL;
        if state.refreshing.is_some() {
            return (next, None);
        }
        let state = self.refresh_from(state, roots, now, Refresh::Background);
        (next, Some(state.readings()))
    }

    fn refresh_from<'a>(
        &'a self,
        mut state: MutexGuard<'a, State>,
        roots: &[StorageRoot],
        now: Instant,
        source: Refresh,
    ) -> MutexGuard<'a, State> {
        state.started = Some(now);
        state.refreshing = Some(source);
        state = self.refresh(state, roots);
        state.refreshing = None;
        self.shared.changed.notify_all();
        state
    }

    fn refresh<'a>(
        &'a self,
        mut state: MutexGuard<'a, State>,
        roots: &[StorageRoot],
    ) -> MutexGuard<'a, State> {
        // A thread still stuck from an earlier request is not waited for again.
        if !state.resolving {
            self.shared.resolve_paths(&mut state, roots);
            state = self.wait_while(state, self.paths_wait, |state| state.resolving);
        }
        drop(state);
        let table = self.shared.machine.mounts();
        let mut state = self.shared.state.lock().unwrap();
        let Some(table) = table else {
            state.unavailable = Some(Unavailable::ReadFailed);
            return state;
        };
        state.unavailable = None;
        let probes = state.place(roots, &table);
        let started: HashSet<DriveKey> = probes.iter().map(|probe| probe.drive.clone()).collect();
        for mount in probes {
            self.shared.probe(&mut state, mount);
        }
        self.wait_while(state, self.drives_wait, |state| {
            started.iter().any(|drive| state.drives[drive].probing)
        })
    }

    fn wait_while<'a>(
        &'a self,
        state: MutexGuard<'a, State>,
        limit: Duration,
        pending: impl Fn(&State) -> bool,
    ) -> MutexGuard<'a, State> {
        let waited = self
            .shared
            .changed
            .wait_timeout_while(state, limit, |state| pending(state));
        waited.unwrap().0
    }
}

impl Shared {
    fn resolve_paths(self: &Arc<Self>, state: &mut State, roots: &[StorageRoot]) {
        let paths: Vec<PathBuf> = roots.iter().map(|root| root.path.clone()).collect();
        state.paths.retain(|path, _| paths.contains(path));
        state.homes.retain(|path, _| paths.contains(path));
        let shared = self.clone();
        state.resolving = spawn("metrics-paths", move || {
            for path in paths {
                let resolved = resolved(shared.machine.canonicalize(&path));
                shared.state.lock().unwrap().paths.insert(path, resolved);
            }
            shared.state.lock().unwrap().resolving = false;
            shared.changed.notify_all();
        });
    }

    fn probe(self: &Arc<Self>, state: &mut State, mount: Mount) {
        let shared = self.clone();
        let key = mount.drive.clone();
        let probing = spawn("metrics-drive", move || {
            let space = shared.space(&mount);
            let mut state = shared.state.lock().unwrap();
            if let Some(drive) = state.drives.get_mut(&mount.drive) {
                drive.probing = false;
                drive.failed = space.is_none();
                if let Some(space) = space {
                    drive.last = Some((space, crate::store::now_rfc3339()));
                }
            }
            drop(state);
            shared.changed.notify_all();
        });
        if let Some(drive) = state.drives.get_mut(&key) {
            drive.probing = probing;
            drive.failed = !probing;
        }
    }

    /// The sizes, unless the drive was unmounted or covered meanwhile: its
    /// mount point would then answer for another drive.
    fn space(&self, mount: &Mount) -> Option<Space> {
        let space = self.machine.space(&mount.point).ok()?;
        self.machine.mounts()?.shows(mount).then_some(space)
    }
}

fn spawn(name: &str, work: impl FnOnce() + Send + 'static) -> bool {
    let thread = std::thread::Builder::new().name(name.into());
    thread.spawn(work).is_ok()
}

fn resolved(outcome: io::Result<PathBuf>) -> Resolved {
    match outcome {
        Ok(path) => Resolved::At(path),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Resolved::Missing,
        Err(_) => Resolved::Unclear,
    }
}

impl State {
    /// Put every root on its drive, and answer which drives to read now.
    fn place(&mut self, roots: &[StorageRoot], table: &MountTable) -> Vec<Mount> {
        self.partial = false;
        let mut held: BTreeMap<String, (DriveKey, Holds)> = BTreeMap::new();
        for root in roots {
            match self.home(&root.path, table) {
                Some(home) => {
                    let (_, holds) = held
                        .entry(home.drive.id())
                        .or_insert((home.drive, root.holds));
                    if root.holds == Holds::Projects {
                        *holds = Holds::Projects;
                    }
                }
                None => self.partial |= !root.may_be_absent,
            }
        }
        self.listed = held.values().map(|(drive, _)| drive.clone()).collect();
        let listed = &self.listed;
        // A stuck reader's drive is remembered so that it gets no second one.
        self.drives
            .retain(|key, drive| drive.probing || listed.contains(key));
        held.into_values()
            .filter_map(|(key, holds)| {
                self.drives
                    .entry(key.clone())
                    .or_default()
                    .see(&key, holds, table)
            })
            .collect()
    }

    /// The drive a root is on. The list becomes partial if that is a guess.
    fn home(&mut self, path: &Path, table: &MountTable) -> Option<Home> {
        let known = self.homes.get(path);
        let found = match self.paths.get(path) {
            Some(Resolved::At(real)) => home_at(real, table),
            Some(Resolved::Missing) => return known.cloned(),
            Some(Resolved::Unclear) | None if known.is_some() => return known.cloned(),
            Some(Resolved::Unclear) | None => {
                // Through a link the storage may be on a drive not listed.
                self.partial = true;
                return home_at(path, table);
            }
        };
        // With its drive unplugged, a mount point is a plain directory on the
        // drive underneath. The storage did not move there.
        let uncovered = |known: &&Home| {
            !table.has_drive(&known.drive)
                && found.as_ref().is_some_and(|found| {
                    found.mount_point != known.mount_point
                        && known.mount_point.starts_with(&found.mount_point)
                })
        };
        if let Some(known) = known.filter(uncovered) {
            return Some(known.clone());
        }
        if let Some(found) = &found {
            self.homes.insert(path.to_path_buf(), found.clone());
        }
        found
    }

    fn readings(&self) -> DiskReadings {
        let mut drives: Vec<DriveReading> = self
            .listed
            .iter()
            .filter_map(|key| Some(self.drives.get(key)?.reading(key)))
            .collect();
        drives.sort_by(|one, other| (&one.label, &one.id).cmp(&(&other.label, &other.id)));
        number_repeated_labels(&mut drives);
        DiskReadings {
            drives,
            partial: self.partial,
            unavailable: self.unavailable,
        }
    }
}

impl Drive {
    /// Note what the mount table says, and answer the mount to read if no
    /// reader is at work on this drive.
    fn see(&mut self, key: &DriveKey, holds: Holds, table: &MountTable) -> Option<Mount> {
        let mount = table.mount_of(key).cloned();
        self.mounted = mount.is_some();
        let mount = mount?;
        self.label = label(&mount, holds, table);
        (!self.probing).then_some(mount)
    }
}

fn home_at(path: &Path, table: &MountTable) -> Option<Home> {
    table.holding(path).map(|mount| Home {
        drive: mount.drive.clone(),
        mount_point: mount.point.clone(),
    })
}

fn label(mount: &Mount, holds: Holds, table: &MountTable) -> String {
    if table.is_system(&mount.drive) {
        return "System drive".into();
    }
    mount.label.clone().unwrap_or_else(|| match holds {
        Holds::Projects => "Projects drive".into(),
        Holds::BuildData => "Build data drive".into(),
    })
}

/// "Projects drive", "Projects drive 2". Expects equal labels side by side.
fn number_repeated_labels(drives: &mut [DriveReading]) {
    let mut seen: HashMap<String, u32> = HashMap::new();
    for drive in drives {
        let count = seen.entry(drive.label.clone()).or_default();
        *count += 1;
        if *count > 1 {
            drive.label = format!("{} {count}", drive.label);
        }
    }
}
