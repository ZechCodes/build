//! Where workspaces are stored.
//!
//! The primary root holds every project's workspaces and all sidecar records.
//! A project may also have locations of its own, on another drive. The setting
//! chooses where *new* workspaces go; a workspace never moves, so every
//! location that was ever used stays listed and keeps loading.
//!
//! `buildctl` writes the requested settings beside the primary root's projects
//! and marks each location with an id. The bridge never creates a location: a
//! directory without the matching marker is a missing drive, not a place to
//! put work.

use super::{atomic_write, read_dirs, validate_segment};
use crate::reclaim::containment::StorageAnchor;
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

/// Written by `buildctl`; read only when a bridge starts.
pub(super) const REQUESTED_LOCATIONS_FILE: &str = ".workspace-locations.json";
/// The settings the running bridge started with.
pub(super) const ACTIVE_LOCATIONS_FILE: &str = ".workspace-locations.active.json";
/// Proof, inside a location, that the right drive is present.
pub(super) const LOCATION_MARKER_FILE: &str = ".build-workspace-location";

const SETTINGS_VERSION: u32 = 1;
const MARKER_LIMIT_BYTES: u64 = 256;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    version: u32,
    /// Parsed one by one, so a bad entry refuses only its own project.
    projects: BTreeMap<String, serde_json::Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProjectSettings {
    /// Where new workspaces go. `None` is the primary root.
    active: Option<PathBuf>,
    locations: Vec<LocationSettings>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LocationSettings {
    path: PathBuf,
    id: String,
}

/// Adopt the requested settings for this bridge process.
pub(super) fn activate_locations(primary: &Path) {
    let requested = primary.join(REQUESTED_LOCATIONS_FILE);
    let active = primary.join(ACTIVE_LOCATIONS_FILE);
    let result = match fs::read(&requested) {
        Ok(bytes) => atomic_write(&active, &bytes),
        Err(error) if error.kind() == ErrorKind::NotFound => remove_if_present(&active),
        // The unreadable file must refuse new workspaces, not restore the default.
        Err(error) => atomic_write(&active, format!("unreadable: {error}").as_bytes()),
    };
    if let Err(error) = result {
        eprintln!("adopt workspace locations: {error}");
    }
}

fn remove_if_present(path: &Path) -> std::io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// What a location belongs to, and how its drive is recognised.
#[derive(Debug)]
struct Claim {
    project_id: String,
    marker: String,
}

#[derive(Debug)]
pub(super) struct StorageRoot {
    path: PathBuf,
    anchor: StorageAnchor,
    /// `None` for the primary root, which every project shares.
    claim: Option<Claim>,
}

impl StorageRoot {
    fn primary(path: &Path) -> Self {
        Self {
            path: path.to_path_buf(),
            anchor: StorageAnchor::new(path),
            claim: None,
        }
    }

    fn location(project_id: &str, settings: LocationSettings) -> Self {
        let root = Self {
            anchor: StorageAnchor::unverified(&settings.path),
            path: settings.path,
            claim: Some(Claim {
                project_id: project_id.to_string(),
                marker: settings.id,
            }),
        };
        if let Err(error) = root.verify() {
            eprintln!("open workspace location: {error}");
        }
        root
    }

    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    pub(super) fn anchor(&self) -> StorageAnchor {
        self.anchor.clone()
    }

    pub(super) fn resolve(&self) -> Result<PathBuf, String> {
        fs::canonicalize(&self.path).map_err(|error| {
            format!(
                "resolve workspace registry {}: {error}",
                self.path.display()
            )
        })
    }

    /// Whether there is anything here to read. An absent primary root holds no
    /// workspaces; an absent location holds workspaces nobody can see.
    pub(super) fn present(&self) -> Result<bool, String> {
        self.verify()?;
        Ok(self.path.exists())
    }

    /// Prove the drive behind this root is the one it was set up on, and pin
    /// the directory that proved it.
    pub(super) fn verify(&self) -> Result<(), String> {
        if let Some(claim) = &self.claim {
            verify_marker(&self.path, &claim.marker).map_err(|error| {
                format!(
                    "Workspace location {} for project {} is unavailable: {error}. \
                     Reconnect its drive or change the location",
                    self.path.display(),
                    claim.project_id
                )
            })?;
        }
        self.anchor.capture();
        Ok(())
    }

    fn belongs_to(&self, project_id: &str) -> bool {
        self.claim
            .as_ref()
            .is_some_and(|claim| claim.project_id == project_id)
    }

    pub(super) fn owns(&self, path: &Path) -> bool {
        let Ok(relative) = path.strip_prefix(&self.path) else {
            return false;
        };
        self.claim.as_ref().is_none_or(|claim| {
            relative.components().next() == Some(Component::Normal(claim.project_id.as_ref()))
        })
    }

    pub(super) fn create_project_directory(&self, project_id: &str) -> Result<PathBuf, String> {
        let directory = self.path.join(project_id);
        let created = match self.claim {
            None => fs::create_dir_all(&directory),
            Some(_) => {
                self.verify()?;
                create_plain_directory(&directory)
            }
        };
        created
            .map_err(|error| format!("create workspace parent {}: {error}", directory.display()))?;
        self.anchor.capture();
        Ok(directory)
    }

    pub(super) fn project_directories(&self) -> Result<Vec<PathBuf>, String> {
        let candidates: Vec<PathBuf> = match &self.claim {
            None => read_dirs(&self.path)?
                .into_iter()
                .map(|entry| entry.path())
                .collect(),
            Some(claim) => vec![self.path.join(&claim.project_id)],
        };
        Ok(candidates
            .into_iter()
            .filter(|path| fs::symlink_metadata(path).is_ok_and(|kind| kind.is_dir()))
            .collect())
    }
}

/// Never creates the parent: that would stand in for a missing drive.
fn create_plain_directory(path: &Path) -> std::io::Result<()> {
    match fs::create_dir(path) {
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {
            if fs::symlink_metadata(path)?.is_dir() {
                Ok(())
            } else {
                Err(error)
            }
        }
        result => result,
    }
}

/// What the settings this bridge started with say about a path.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Placement {
    /// In a workspace location whose drive is present.
    Location,
    /// Unusable settings leave open whether this was in a location.
    Unsettled,
    Elsewhere,
}

/// Whether a location's marker is visible above `path` now. Only settings can
/// show that a path is *not* in a location: see [`StorageRoots::placement`].
pub(crate) fn in_workspace_location(path: &Path) -> bool {
    path.ancestors()
        .any(|parent| parent.join(LOCATION_MARKER_FILE).is_file())
}

fn verify_marker(root: &Path, expected: &str) -> Result<(), String> {
    let resolved = fs::canonicalize(root).map_err(|error| error.to_string())?;
    if resolved != root {
        return Err("its path goes through a symlink".into());
    }
    let marker = root.join(LOCATION_MARKER_FILE);
    let metadata = fs::symlink_metadata(&marker)
        .map_err(|error| format!("its marker cannot be read ({error})"))?;
    if !metadata.is_file() || metadata.len() > MARKER_LIMIT_BYTES {
        return Err("its marker is not valid".into());
    }
    let found = fs::read_to_string(&marker).map_err(|error| error.to_string())?;
    if found.trim_end() != expected {
        return Err("its marker belongs to another location".into());
    }
    Ok(())
}

#[derive(Debug)]
pub(crate) struct StorageRoots {
    primary: StorageRoot,
    locations: Vec<StorageRoot>,
    /// Each configured project's place for new workspaces, or why it has none.
    placements: HashMap<String, Result<PathBuf, String>>,
    /// Settings nobody can read leave no project with a known placement.
    unreadable: Option<String>,
}

impl StorageRoots {
    pub(super) fn open(primary: &Path) -> Self {
        let mut roots = Self {
            primary: StorageRoot::primary(primary),
            locations: Vec::new(),
            placements: HashMap::new(),
            unreadable: None,
        };
        match read_settings(&primary.join(ACTIVE_LOCATIONS_FILE)) {
            Ok(projects) => {
                for (project_id, settings) in projects {
                    let placement = roots.add_project(&project_id, settings);
                    if let Err(error) = &placement {
                        eprintln!("workspace locations for {project_id}: {error}");
                    }
                    roots.placements.insert(project_id, placement);
                }
            }
            Err(error) => {
                eprintln!("read workspace locations: {error}");
                roots.unreadable = Some(error);
            }
        }
        roots
    }

    fn add_project(
        &mut self,
        project_id: &str,
        settings: serde_json::Value,
    ) -> Result<PathBuf, String> {
        validate_segment("project id", project_id)?;
        let settings: ProjectSettings =
            serde_json::from_value(settings).map_err(|error| error.to_string())?;
        let mut paths: Vec<PathBuf> = Vec::new();
        for location in &settings.locations {
            self.validate_location(location)?;
            if paths.iter().any(|path| overlaps(path, &location.path)) {
                return Err(format!("{} is listed twice", location.path.display()));
            }
            paths.push(location.path.clone());
        }
        let active = match settings.active {
            None => self.primary.path.clone(),
            Some(path) if paths.contains(&path) => path,
            Some(path) => return Err(format!("{} is not a listed location", path.display())),
        };
        self.locations.extend(
            settings
                .locations
                .into_iter()
                .map(|location| StorageRoot::location(project_id, location)),
        );
        Ok(active)
    }

    fn validate_location(&self, location: &LocationSettings) -> Result<(), String> {
        let path = &location.path;
        let mut parts = path.components();
        let plain = parts.next() == Some(Component::RootDir)
            && parts.clone().next().is_some()
            && parts.all(|part| matches!(part, Component::Normal(_)));
        if !plain || location.id.trim().is_empty() {
            return Err(format!("{} is not a valid location", path.display()));
        }
        let primary = crate::worktree::canonical_planned_path(&self.primary.path);
        if overlaps(path, &self.primary.path) || overlaps(path, &primary) {
            return Err(format!(
                "{} overlaps the main workspace directory",
                path.display()
            ));
        }
        // Projects may share a location, each in its own directory there.
        if self
            .locations
            .iter()
            .any(|other| other.path != *path && overlaps(path, &other.path))
        {
            return Err(format!("{} overlaps another location", path.display()));
        }
        Ok(())
    }

    pub(super) fn primary(&self) -> &StorageRoot {
        &self.primary
    }

    pub(super) fn locations(&self) -> &[StorageRoot] {
        &self.locations
    }

    pub(super) fn location_paths(&self) -> impl Iterator<Item = &Path> {
        self.locations.iter().map(StorageRoot::path)
    }

    /// The root holding `path`, or the primary root when no location does.
    pub(super) fn owner(&self, path: &Path) -> &StorageRoot {
        self.locations
            .iter()
            .find(|location| location.owns(path))
            .unwrap_or(&self.primary)
    }

    pub(crate) fn anchor_for(&self, path: &Path) -> StorageAnchor {
        self.owner(path).anchor()
    }

    /// Whether every place this project's workspaces may be can be read.
    pub(super) fn verify_project(&self, project_id: &str) -> Result<(), String> {
        if let Some(error) = &self.unreadable {
            return Err(format!("Workspace locations cannot be read: {error}"));
        }
        if let Some(Err(error)) = self.placements.get(project_id) {
            return Err(format!(
                "Workspace location for {project_id} is invalid: {error}"
            ));
        }
        self.locations
            .iter()
            .filter(|root| root.belongs_to(project_id))
            .try_for_each(StorageRoot::verify)
    }

    /// Whether `path` may be on a drive that is not connected. Settings that
    /// cannot be used leave every path outside the primary root in doubt.
    pub(super) fn away(&self, path: &Path) -> bool {
        let owner = self.owner(path);
        if owner.claim.is_some() {
            return owner.verify().is_err();
        }
        self.in_doubt(path)
    }

    fn in_doubt(&self, path: &Path) -> bool {
        let unusable = self.unreadable.is_some() || self.placements.values().any(Result::is_err);
        unusable && !path.starts_with(&self.primary.path)
    }

    /// Where `path` was placed. The settings decide, so a location that lost
    /// its marker is an error here, never an ordinary directory.
    pub(crate) fn placement(&self, path: &Path) -> Result<Placement, String> {
        let owner = self.owner(path);
        if owner.claim.is_some() {
            owner.verify()?;
            return Ok(Placement::Location);
        }
        Ok(if in_workspace_location(path) {
            Placement::Location
        } else if self.in_doubt(path) {
            Placement::Unsettled
        } else {
            Placement::Elsewhere
        })
    }

    pub(super) fn is_primary(&self, path: &Path) -> bool {
        self.owner(path).claim.is_none()
    }

    /// Where a new workspace of this project goes. There is no fallback: a
    /// project whose location cannot be used gets no new workspace.
    pub(super) fn for_new_workspace(&self, project_id: &str) -> Result<&StorageRoot, String> {
        if let Some(error) = &self.unreadable {
            return Err(format!("Workspace locations cannot be read: {error}"));
        }
        let Some(placement) = self.placements.get(project_id) else {
            return Ok(&self.primary);
        };
        let path = placement
            .as_ref()
            .map_err(|error| format!("Workspace location for {project_id} is invalid: {error}"))?;
        let root = self.owner(&path.join(project_id));
        root.verify()?;
        Ok(root)
    }
}

fn overlaps(left: &Path, right: &Path) -> bool {
    left.starts_with(right) || right.starts_with(left)
}

fn read_settings(path: &Path) -> Result<BTreeMap<String, serde_json::Value>, String> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(error) => return Err(error.to_string()),
    };
    let settings: Settings = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
    if settings.version != SETTINGS_VERSION {
        return Err(format!("unsupported version {}", settings.version));
    }
    Ok(settings.projects)
}
