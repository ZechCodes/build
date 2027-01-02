//! Durable multi-directory workspace records.
//!
//! A workspace owns a container directory and snapshots the project sources
//! materialized beneath it.  The manifest lives with the workspace so a bridge
//! restart can recover a fully-created or interrupted workspace without
//! guessing from directory names.

use crate::isolation::Isolation;
use crate::timing::workspace_review::{self as profile, Stage};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
#[cfg(test)]
pub(crate) mod read_work_counts;
#[cfg(test)]
pub(crate) mod warm_work_counts;

#[cfg(test)]
thread_local! { static LISTING_VISITS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) }; }

#[cfg(test)]
pub(crate) fn take_workspace_listing_visits() -> usize {
    LISTING_VISITS.with(|count| count.replace(0))
}
mod changes;
mod file_reopen;
mod loading;
mod manifest_publication;
mod observations;
pub(crate) use file_reopen::FileReopen;
pub(crate) use manifest_publication::ManifestPublication;
#[cfg(test)]
mod changes_tests;
mod naming;
mod placement;
pub(crate) use placement::{WorkspacePlacement, WorkspacePlacementRows, WorkspacePlacements};
mod reservation;
mod storage;
pub(crate) mod suspension;
pub(crate) use storage::{in_workspace_location, Placement, StorageRoots};
#[cfg(test)]
mod storage_tests;
mod topology;
pub(crate) use topology::{TopologyRegistration, TopologyRevision};

pub const LOCKED_REFUSAL: &str = "Workspace is locked. Unlock it to delete it.";
pub(crate) const SUSPENDED_REMOVAL_REFUSAL: &str = "Resume the workspace before deleting it.";

pub const MANIFEST_FILE: &str = ".build-workspace.json";
pub(crate) const PENDING_MARKER_FILE: &str = ".build-workspace.pending";

pub(crate) fn is_managed_workspace_mount(path: &Path) -> bool {
    path.parent().is_some_and(|parent| {
        parent.join(PENDING_MARKER_FILE).is_file() || parent.join(MANIFEST_FILE).is_file()
    })
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceStatus {
    Provisioning,
    Ready,
    Finished,
    Failed,
    RecoveryBlocked,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DirectoryStatus {
    Pending,
    Ready,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceDirectory {
    pub id: String,
    pub source_id: String,
    pub name: String,
    pub path: PathBuf,
    pub is_git: bool,
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_isolation: Option<Isolation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_head: Option<String>,
    /// Unknown on older manifests. Only an explicit add is eligible to stay in place.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) added: Option<bool>,
    pub status: DirectoryStatus,
    /// Immutable provisioning inputs retained for restart retry.
    pub source_path: PathBuf,
    pub base_branch: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Workspace {
    pub id: String,
    pub project_id: String,
    pub name: String,
    /// A client left the name blank. Older and adopted records are named.
    #[serde(default)]
    pub waiting_for_name: bool,
    pub root: PathBuf,
    pub status: WorkspaceStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<String>,
    pub directories: Vec<WorkspaceDirectory>,
    #[serde(default)]
    pub isolation: Isolation,
    /// False for adopted Git-root checkouts, which are never written into.
    #[serde(default)]
    pub managed: bool,
    /// True when an agent asked Build to create this workspace. Persisted so
    /// an agentless workspace stays muted across board pulls and restarts.
    #[serde(default)]
    pub created_by_agent: bool,
    /// Only the user can change this removal guard. Older manifests are unlocked.
    #[serde(default)]
    pub locked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) quiet_state: Option<Box<QuietState>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) suspension: Option<Box<suspension::Suspension>>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct QuietState {
    /// A workspace-specific opt-out from the daily check.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    auto_suspend_disabled: bool,
    /// Restoring a checkout starts a new quiet period without a new turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) resumed_at_ms: Option<i64>,
    /// The workspace can resume before its daily report lands.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) last_automatic_suspension: Option<suspension::AutomaticReport>,
}

impl Workspace {
    pub(crate) fn auto_suspend_disabled(&self) -> bool {
        self.quiet_state
            .as_ref()
            .is_some_and(|state| state.auto_suspend_disabled)
    }

    pub(crate) fn resumed_at_ms(&self) -> Option<i64> {
        self.quiet_state.as_ref()?.resumed_at_ms
    }
    pub(crate) fn user_locked(&self) -> bool {
        self.suspension
            .as_ref()
            .map_or(self.locked, |record| record.user_locked)
    }

    pub(crate) fn remember_creation_name(&mut self, requested: &str) {
        let unnamed = requested.trim().is_empty();
        self.waiting_for_name = unnamed && !self.created_by_agent;
        if unnamed {
            self.name = format!("Workspace {}", &self.id[..8]);
        }
    }
}

/// Source snapshot used while provisioning. Remote sources have already been
/// localized by project creation; workspace creation never mutates a source.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkspaceSource {
    pub id: String,
    pub name: String,
    pub mount: String,
    pub path: PathBuf,
    pub is_git: bool,
    pub base_branch: String,
}

/// What materializing one directory settled. `source_path` and `base_branch`
/// are written back only by a directory that learned them while it was being
/// made — a clone knows neither until the remote has answered.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MaterializedDirectory {
    pub branch: Option<String>,
    pub isolation: Isolation,
    pub source_path: Option<PathBuf>,
    pub base_branch: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct RepositoryFinish {
    pub directory_id: String,
    pub pushed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct WorkspaceFinish {
    pub complete: bool,
    pub repositories: Vec<RepositoryFinish>,
}

/// Maintenance captures one persistent root. A mutation replaces only the
/// touched row's identity, even when restored to the same value later.
pub(crate) type WorkspaceRows = imbl::HashMap<String, Arc<Workspace>>;

/// In-memory index over manifests stored beneath a configured workspace root.
#[derive(Debug)]
pub struct WorkspaceRegistry {
    root: PathBuf,
    storage: Arc<StorageRoots>,
    workspaces: WorkspaceRows,
    placements: WorkspacePlacements,
    topology: HashMap<String, TopologyRegistration>,
    manifest_publications: HashMap<String, Weak<()>>,
    latest_probe: u64,
    git_mutations: HashMap<PathBuf, u64>,
    /// Once per process across the workspace's agents; restart asks again if
    /// the creator's missing name has still not been supplied.
    name_requests: HashSet<String>,
    observation_changes: crate::observation_changes::ChangeKeys,
}

impl WorkspaceRegistry {
    pub fn load(root: impl Into<PathBuf>) -> Result<Self, String> {
        let mut registry = Self::empty(root);
        registry.reload()?;
        Ok(registry)
    }

    /// Startup-only load. A provisioning record at process boot has no live
    /// worker behind it, so it becomes a retryable interrupted workspace.
    pub fn recover(root: impl Into<PathBuf>) -> Result<Self, String> {
        let root = root.into();
        // Only a bridge start adopts a changed setting. Every off-lock load
        // then agrees with the registry this process is running on.
        storage::activate_locations(&root);
        let mut registry = Self::load(root)?;
        registry.recover_interrupted()?;
        registry.recover_suspensions();
        Ok(registry)
    }

    fn recover_suspensions(&mut self) {
        let suspended: Vec<_> = self
            .workspaces
            .values()
            .filter(|row| row.managed && row.suspension.is_some())
            .cloned()
            .collect();
        for row in suspended {
            let result = suspension::boundary(&row, self.storage_anchor_for(&row.root))
                .and_then(|boundary| suspension::recover_at_boot(row.as_ref().clone(), &boundary));
            match result {
                Ok(recovered) => self.install_workspace(recovered),
                Err(error) => eprintln!("recover suspended workspace {}: {error}", row.id),
            }
        }
    }

    pub(crate) fn install_suspension_manifest(&mut self, expected: &Workspace) {
        match fs::read(expected.root.join(MANIFEST_FILE))
            .map_err(|error| error.to_string())
            .and_then(|bytes| {
                serde_json::from_slice::<Workspace>(&bytes).map_err(|error| error.to_string())
            }) {
            Ok(row) if row.id == expected.id && row.root == expected.root => {
                self.install_workspace(row)
            }
            Ok(_) => eprintln!(
                "workspace suspension: manifest identity changed for {}",
                expected.id
            ),
            Err(error) => eprintln!(
                "workspace suspension: cannot reload {}: {error}",
                expected.id
            ),
        }
    }

    pub fn empty(root: impl Into<PathBuf>) -> Self {
        let root = root.into();
        Self {
            storage: Arc::new(StorageRoots::open(&root)),
            root,
            workspaces: WorkspaceRows::new(),
            placements: WorkspacePlacements::default(),
            topology: HashMap::new(),
            manifest_publications: HashMap::new(),
            latest_probe: 0,
            git_mutations: HashMap::new(),
            name_requests: HashSet::new(),
            observation_changes: Default::default(),
        }
    }

    pub fn reload(&mut self) -> Result<(), String> {
        // Stage the fallible disk walk before moving any installed rows. This
        // preserves rollback without cloning the complete in-memory registry.
        self.clear_released_manifest_publications();
        let loaded = self.load_workspace_records()?;
        self.install_reloaded_workspaces(loaded);
        Ok(())
    }

    fn recover_interrupted(&mut self) -> Result<(), String> {
        for (_, workspace) in self
            .workspaces
            .iter_mut()
            .filter(|(_, workspace)| workspace.status == WorkspaceStatus::Provisioning)
        {
            let workspace = Arc::make_mut(workspace);
            workspace.status = WorkspaceStatus::Failed;
            self.observation_changes.mark(workspace.id.clone());
            self.topology
                .insert(workspace.id.clone(), TopologyRegistration::default());
            for directory in workspace
                .directories
                .iter_mut()
                .filter(|directory| directory.status == DirectoryStatus::Pending)
            {
                directory.error = Some(if directory.path.exists() {
                    "creation was interrupted after this path appeared; inspect it and move it aside before retrying".to_string()
                } else {
                    "creation was interrupted; retry the workspace".to_string()
                });
            }
            if let Err(error) = persist(workspace) {
                // A project drive that went read-only must not take every
                // other workspace down with it.
                if self.storage.is_primary(&workspace.root) {
                    return Err(error);
                }
                eprintln!("record interrupted workspace {}: {error}", workspace.id);
            }
        }
        Ok(())
    }

    pub fn claim_retry(&mut self, id: &str) -> Result<Workspace, String> {
        let mut workspace = self.observed_workspace_mut(id)?;
        match workspace.status {
            WorkspaceStatus::Failed => {}
            WorkspaceStatus::Provisioning => {
                return Err("workspace provisioning is already running".to_string())
            }
            _ => return Err("workspace has no failed provisioning to retry".to_string()),
        }
        let previous = workspace.clone();
        workspace.status = WorkspaceStatus::Provisioning;
        if let Err(error) = persist(&workspace) {
            *workspace = previous;
            return Err(error);
        }
        Ok(workspace.clone())
    }

    pub fn fail_if_still_provisioning(&mut self, id: &str) {
        let Ok(mut workspace) = self.observed_workspace_mut(id) else {
            return;
        };
        if workspace.status != WorkspaceStatus::Provisioning {
            return;
        }
        workspace.status = WorkspaceStatus::Failed;
        for directory in workspace
            .directories
            .iter_mut()
            .filter(|directory| directory.status == DirectoryStatus::Pending)
        {
            directory.error =
                Some("workspace provisioning failed; retry the workspace".to_string());
        }
        if let Err(error) = persist(&workspace) {
            eprintln!("record failed workspace {id}: {error}");
        }
    }

    pub(crate) fn forget_project(&mut self, project_id: &str) {
        let ids: Vec<String> = self
            .workspaces
            .values()
            .filter(|workspace| workspace.project_id == project_id)
            .map(|workspace| workspace.id.clone())
            .collect();
        for id in ids {
            self.forget(&id);
        }
    }

    /// Give a workspace a new human-facing name.
    ///
    /// Only the label moves. The directory on disk and the branches inside it
    /// are what every terminal, worktree registration and running agent is
    /// already holding open, and the manifest is validated against its own
    /// containing directory on every reload — so renaming the folder would
    /// mean rebuilding the workspace, while renaming the record is a one-field
    /// write that survives the next load exactly as it was made.
    ///
    /// Adopted checkouts are named by the directory Build found them in and
    /// have no manifest to write, so there is nothing here to rename.
    pub fn rename(&mut self, id: &str, name: &str) -> Result<Workspace, String> {
        let name = name.trim();
        if name.is_empty() {
            return Err("workspace.rename: name cannot be empty".to_string());
        }
        let mut workspace = self
            .get(id)
            .cloned()
            .ok_or_else(|| format!("unknown workspace_id: {id}"))?;
        if !workspace.managed {
            return Err(
                "workspace.rename: adopted workspaces are named by their own checkout".to_string(),
            );
        }
        workspace.name = name.to_string();
        workspace.waiting_for_name = false;
        persist(&workspace)?;
        self.install_workspace(workspace.clone());
        Ok(workspace)
    }

    /// Persist the user's removal guard before publishing it in memory. Adopted
    /// checkouts keep metadata here so their working copies remain untouched.
    pub fn set_locked(&mut self, id: &str, locked: bool) -> Result<Workspace, String> {
        let mut workspace = self
            .get(id)
            .cloned()
            .ok_or_else(|| format!("unknown workspace_id: {id}"))?;
        if let Some(suspension) = workspace.suspension.as_mut() {
            if suspension.wire_status() != "suspended" {
                return Err(crate::reclaim::BUSY.into());
            }
            suspension.user_locked = locked;
        } else {
            workspace.locked = locked;
        }
        if workspace.managed {
            persist(&workspace)?;
        } else {
            validate_segment("workspace id", id)?;
            let directory = self.root.join(".locks");
            let path = directory.join(id);
            if locked {
                fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
                atomic_write(&path, b"locked").map_err(|error| error.to_string())?;
            } else if path.exists() {
                fs::remove_file(path).map_err(|error| error.to_string())?;
            }
        }
        self.install_workspace(workspace.clone());
        Ok(workspace)
    }

    pub(crate) fn set_auto_suspend(
        &mut self,
        id: &str,
        enabled: bool,
    ) -> Result<Workspace, String> {
        let mut workspace = self
            .get(id)
            .cloned()
            .ok_or_else(|| format!("unknown workspace_id: {id}"))?;
        if !workspace.managed {
            return Err("Automatic suspension settings belong to managed workspaces.".into());
        }
        if workspace
            .suspension
            .as_ref()
            .is_some_and(|record| record.wire_status() != "suspended")
        {
            return Err(crate::reclaim::BUSY.into());
        }
        let disabled = !enabled;
        if workspace.auto_suspend_disabled() == disabled {
            return Ok(workspace);
        }
        workspace
            .quiet_state
            .get_or_insert_with(Default::default)
            .auto_suspend_disabled = disabled;
        persist(&workspace)?;
        self.install_workspace(workspace.clone());
        Ok(workspace)
    }

    /// Apply an externally completed cleanup to the index without filesystem IO.
    /// The caller owns the durable plan for any private marker removal.
    pub(crate) fn forget_memory(&mut self, id: &str) {
        self.name_requests.remove(id);
        if self.workspaces.remove(id).is_some() {
            self.placements.remove(id);
            self.topology.remove(id);
            self.observation_changes.mark(id.to_string());
        }
    }

    /// Drop the index row and its private marker, so re-adoption starts unlocked.
    pub(crate) fn forget(&mut self, id: &str) {
        self.forget_memory(id);
        if validate_segment("workspace id", id).is_err() {
            return;
        }
        if let Err(error) = fs::remove_file(self.root.join(".locks").join(id)) {
            if error.kind() != std::io::ErrorKind::NotFound {
                eprintln!("remove workspace lock marker {id}: {error}");
            }
        }
    }

    /// Roll back a memory-only adoption staged before its owner was saved.
    /// The checkout's lock marker belongs to the existing checkout and survives.
    pub(crate) fn remove_staged_adoption(&mut self, id: &str) {
        if self.workspaces.remove(id).is_some() {
            self.placements.remove(id);
            self.topology.remove(id);
            self.observation_changes.mark(id.to_string());
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub(crate) fn creation_directory(&self, project_id: &str) -> Result<PathBuf, String> {
        Ok(self
            .storage
            .for_new_workspace(project_id)?
            .path()
            .join(project_id))
    }

    /// The anchor of the storage root that owns `path`. A path no project
    /// location owns is judged against the primary root, which refuses it.
    pub fn storage_anchor_for(&self, path: &Path) -> crate::reclaim::containment::StorageAnchor {
        self.storage.anchor_for(path)
    }

    /// The roots this registry loaded, for work that runs off its lock.
    pub(crate) fn storage_roots(&self) -> Arc<StorageRoots> {
        self.storage.clone()
    }

    /// Every configured project location, whether or not its drive is present.
    pub(crate) fn location_paths(&self) -> impl Iterator<Item = &Path> {
        self.storage.location_paths()
    }

    /// Refuse work that must see all of a project's workspaces, such as
    /// deleting it, while a drive holding some of them is away.
    pub(crate) fn verify_project_storage(&self, project_id: &str) -> Result<(), String> {
        self.storage.verify_project(project_id)
    }

    /// Whether a checkout nobody can see may only be on a disconnected drive.
    pub(crate) fn storage_away(&self, path: &Path) -> bool {
        self.storage.away(path)
    }

    pub fn get(&self, id: &str) -> Option<&Workspace> {
        self.workspaces.get(id).map(Arc::as_ref)
    }

    pub(crate) fn topology_revision(&self, id: &str) -> Option<TopologyRevision> {
        self.topology.get(id).map(TopologyRegistration::revision)
    }

    pub fn record_git_repository(
        &mut self,
        workspace_id: &str,
        source_id: &str,
        branch: &str,
    ) -> Result<Workspace, String> {
        let mut workspace = self.observed_workspace_mut(workspace_id)?;
        let directory = workspace
            .directories
            .iter_mut()
            .find(|directory| directory.source_id == source_id)
            .ok_or_else(|| format!("unknown source_id {source_id} in workspace {workspace_id}"))?;
        directory.is_git = true;
        directory.branch = Some(branch.to_string());
        directory.base_branch = branch.to_string();
        if workspace.managed {
            persist(&workspace)?;
        }
        Ok(workspace.clone())
    }

    pub fn reopen(&mut self, id: &str) -> Result<(), String> {
        let mut workspace = self
            .get(id)
            .cloned()
            .ok_or_else(|| format!("unknown workspace_id: {id}"))?;
        if workspace.status == WorkspaceStatus::Finished {
            workspace.status = WorkspaceStatus::Ready;
            workspace.archived_at = None;
            if workspace.managed {
                persist(&workspace)?;
            } else {
                let sidecar = self.root.join(".legacy").join(id);
                match fs::remove_file(sidecar) {
                    Ok(()) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => return Err(format!("reopen legacy workspace {id}: {error}")),
                }
            }
            self.install_workspace(workspace);
        }
        Ok(())
    }

    /// Borrowed membership for exact structural validation; callers preserve
    /// their separately captured name/id ordering rather than using this order.
    pub(crate) fn iter(&self) -> impl ExactSizeIterator<Item = &Workspace> {
        self.workspaces.values().map(Arc::as_ref)
    }

    pub fn list(&self, project_id: Option<&str>) -> Vec<&Workspace> {
        #[cfg(test)]
        read_work_counts::workspace_list(self.workspaces.len());
        #[cfg(test)]
        warm_work_counts::workspace_list(self.workspaces.len());
        let mut workspaces = self
            .iter()
            .filter(|workspace| {
                #[cfg(test)]
                LISTING_VISITS.with(|count| count.set(count.get() + 1));
                project_id.is_none_or(|id| workspace.project_id == id)
            })
            .collect::<Vec<_>>();
        workspaces.sort_by(|left, right| left.name.cmp(&right.name).then(left.id.cmp(&right.id)));
        workspaces
    }

    pub fn refresh_local_capabilities(&mut self) {
        for workspace in self.observe_local_capabilities() {
            if let Err(error) = self.apply_local_capabilities(workspace) {
                eprintln!("refresh workspace: {error}");
            }
        }
    }

    /// Capture local observations without changing memory or manifests.
    pub(crate) fn observe_local_capabilities(&self) -> Vec<Workspace> {
        self.iter()
            .filter_map(Workspace::observe_capabilities)
            .collect()
    }

    pub(crate) fn apply_local_capabilities(&mut self, workspace: Workspace) -> Result<(), String> {
        if workspace.managed {
            persist(&workspace)?;
        }
        self.install_workspace(workspace);
        Ok(())
    }

    /// Reopen a finished workspace when local state no longer matches the
    /// commit proof captured by Finish. No network access is performed here.
    pub fn refresh_finished_local(&mut self) {
        for id in self.observe_finished_local() {
            if let Err(error) = self.reopen(&id) {
                eprintln!("refresh finished workspace {id}: {error}");
            }
        }
    }

    pub(crate) fn observe_finished_local(&self) -> Vec<String> {
        self.iter()
            .filter(|row| row.needs_reopen())
            .map(|row| row.id.clone())
            .collect()
    }

    pub(crate) fn snapshot_rows(&self) -> WorkspaceRows {
        self.workspaces.clone()
    }

    pub(crate) fn workspace_placements(&self) -> WorkspacePlacements {
        self.placements.clone()
    }

    /// A checkout can change HEAD without replacing its Ready workspace row.
    /// Include every alias resolved by the off-lock repository worker.
    pub(crate) fn record_git_mutations(&mut self, roots: &[PathBuf], version: u64) {
        for root in roots {
            self.git_mutations.insert(root.clone(), version);
        }
    }

    pub(crate) fn git_probe_is_current(&self, row: &Workspace, version: u64) -> bool {
        row.directories.iter().all(|directory| {
            self.git_mutations
                .get(&directory.path)
                .is_none_or(|mutation| *mutation <= version)
        })
    }

    /// A newer completed pass supersedes earlier sightings even if the
    /// newer pass did not need to change any rows.
    pub(crate) fn accept_probe(&mut self, version: u64) -> bool {
        if version <= self.latest_probe {
            return false;
        }
        self.latest_probe = version;
        // The probe watermark now rejects every read older than these writes.
        self.git_mutations.retain(|_, mutation| *mutation > version);
        true
    }

    /// Reserve and persist a workspace before any expensive copy starts.
    pub fn begin(
        &mut self,
        project_id: &str,
        name: &str,
        sources: &[WorkspaceSource],
    ) -> Result<Workspace, String> {
        self.begin_with_isolation(project_id, name, sources, Isolation::default())
    }

    pub fn begin_with_isolation(
        &mut self,
        project_id: &str,
        name: &str,
        sources: &[WorkspaceSource],
        isolation: Isolation,
    ) -> Result<Workspace, String> {
        let workspace = self.prepare_with_isolation(project_id, name, sources, isolation)?;
        if let Err(error) = persist(&workspace) {
            let _ = fs::remove_dir_all(&workspace.root);
            return Err(error);
        }
        self.install_workspace(workspace.clone());
        Ok(workspace)
    }

    /// Reserve an unpublished workspace container. New workspace creation
    /// uses this so list/get cannot observe a half-built record.
    pub fn prepare_with_isolation(
        &self,
        project_id: &str,
        name: &str,
        sources: &[WorkspaceSource],
        isolation: Isolation,
    ) -> Result<Workspace, String> {
        let mut mounts = std::collections::HashSet::new();
        for source in sources {
            validate_segment("source mount", &source.mount)?;
            if !mounts.insert(source.mount.as_str()) {
                return Err(format!("duplicate source mount: {:?}", source.mount));
            }
        }
        let storage = self.storage.for_new_workspace(project_id)?;
        let project_root = storage.create_project_directory(project_id)?;
        let anchor = storage.anchor();
        // The name is user-facing text.  It must survive byte-for-byte in the
        // record, while only a bounded, portable derivative reaches a path.
        let root = create_unique_dir(
            &anchor,
            &project_root,
            &crate::worktree::slugify(name),
            |path| fs::create_dir(path),
        )?;
        if let Err(error) = fs::write(root.join(PENDING_MARKER_FILE), b"") {
            let _ = fs::remove_dir_all(&root);
            return Err(format!(
                "mark pending workspace {}: {error}",
                root.display()
            ));
        }
        if let Err(error) = anchor.register_workspace(&root) {
            let _ = fs::remove_dir_all(&root);
            return Err(format!(
                "remember new workspace root {}: {error}",
                root.display()
            ));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let directories = sources
            .iter()
            .map(|source| WorkspaceDirectory {
                id: format!("{id}:{}", source.id),
                source_id: source.id.clone(),
                name: source.name.clone(),
                path: root.join(&source.mount),
                is_git: source.is_git,
                branch: None,
                effective_isolation: None,
                finished_head: None,
                added: None,
                status: DirectoryStatus::Pending,
                source_path: source.path.clone(),
                base_branch: source.base_branch.clone(),
                error: None,
            })
            .collect::<Vec<_>>();
        let workspace = Workspace {
            id: id.clone(),
            project_id: project_id.to_string(),
            name: name.to_string(),
            root,
            status: WorkspaceStatus::Provisioning,
            archived_at: None,
            directories,
            isolation,
            managed: true,
            created_by_agent: false,
            waiting_for_name: false,
            locked: false,
            quiet_state: None,
            suspension: None,
        };
        Ok(workspace)
    }

    /// Materialize and publish a workspace as one externally visible action.
    /// The error carries the updated private record so callers can unwind
    /// every checkout that succeeded before the failure.
    pub fn provision_unpublished<F>(
        &mut self,
        workspace: Workspace,
        sources: &[WorkspaceSource],
        isolation: Isolation,
        materialize: F,
    ) -> Result<Workspace, Box<(String, Workspace)>>
    where
        F: FnMut(&WorkspaceSource, &Path, Isolation) -> Result<(Option<String>, Isolation), String>,
    {
        self.provision_unpublished_observed(workspace, sources, isolation, materialize, |_| Ok(()))
    }

    pub fn provision_unpublished_observed<F, C>(
        &mut self,
        mut workspace: Workspace,
        sources: &[WorkspaceSource],
        isolation: Isolation,
        mut materialize: F,
        mut checkpoint: C,
    ) -> Result<Workspace, Box<(String, Workspace)>>
    where
        F: FnMut(&WorkspaceSource, &Path, Isolation) -> Result<(Option<String>, Isolation), String>,
        C: FnMut(&Workspace) -> Result<(), String>,
    {
        for source in sources {
            let Some(directory) = workspace
                .directories
                .iter_mut()
                .find(|directory| directory.source_id == source.id)
            else {
                continue;
            };
            if directory.status == DirectoryStatus::Ready {
                continue;
            }
            match materialize(source, &directory.path, isolation) {
                Ok((branch, effective_isolation)) => {
                    directory.branch = branch;
                    directory.effective_isolation = Some(effective_isolation);
                    directory.status = DirectoryStatus::Ready;
                }
                Err(error) => return Err(Box::new((error, workspace))),
            }
            if let Err(error) = checkpoint(&workspace) {
                return Err(Box::new((error, workspace)));
            }
        }
        if workspace
            .directories
            .iter()
            .any(|directory| directory.status != DirectoryStatus::Ready)
        {
            return Err(Box::new((
                "workspace creation did not materialize every source".to_string(),
                workspace,
            )));
        }
        workspace.status = WorkspaceStatus::Ready;
        if let Err(error) = persist(&workspace) {
            return Err(Box::new((error, workspace)));
        }
        self.install_workspace(workspace.clone());
        Ok(workspace)
    }

    /// Provision pending directories and checkpoint after every source. A
    /// failed directory stays retryable across process restarts.
    pub fn provision<F>(
        &mut self,
        id: &str,
        sources: &[WorkspaceSource],
        isolation: Isolation,
        mut materialize: F,
    ) -> Result<Workspace, String>
    where
        F: FnMut(&WorkspaceSource, &Path, Isolation) -> Result<(Option<String>, Isolation), String>,
    {
        let mut workspace = self.observed_workspace_mut(id)?;
        for source in sources {
            let Some(directory) = workspace
                .directories
                .iter_mut()
                .find(|directory| directory.source_id == source.id)
            else {
                continue;
            };
            if directory.status == DirectoryStatus::Ready {
                continue;
            }
            match materialize(source, &directory.path, isolation) {
                Ok((branch, effective_isolation)) => {
                    directory.branch = branch;
                    directory.effective_isolation = Some(effective_isolation);
                    directory.status = DirectoryStatus::Ready;
                    directory.error = None;
                }
                Err(error) => {
                    directory.status = DirectoryStatus::Failed;
                    directory.error = Some(error.clone());
                    workspace.status = WorkspaceStatus::Failed;
                    persist(&workspace)?;
                    return Err(error);
                }
            }
            persist(&workspace)?;
        }
        workspace.status = if workspace
            .directories
            .iter()
            .all(|directory| directory.status == DirectoryStatus::Ready)
        {
            WorkspaceStatus::Ready
        } else {
            WorkspaceStatus::Failed
        };
        persist(&workspace)?;
        Ok(workspace.clone())
    }

    /// Record one more directory on a workspace, pending what makes it.
    ///
    /// The record is written before anything is on disk, exactly as creation
    /// writes the whole snapshot first: the manifest is what a restart reads,
    /// so a directory that is half-made must already be named in it.
    ///
    /// An adopted checkout has no manifest to write and was never Build's to
    /// lay out, so it has no directories to gain.
    pub fn begin_directory(
        &mut self,
        workspace_id: &str,
        source: &WorkspaceSource,
    ) -> Result<WorkspaceDirectory, String> {
        validate_segment("source mount", &source.mount)?;
        let mut workspace = self.observed_workspace_mut(workspace_id)?;
        if !workspace.managed {
            return Err(
                "workspace.add_directory: adopted checkouts are not Build's to change".to_string(),
            );
        }
        if workspace
            .directories
            .iter()
            .any(|directory| directory.source_id == source.id)
        {
            return Err(format!(
                "source {} is already a directory in workspace {workspace_id}",
                source.id
            ));
        }
        let path = workspace.root.join(&source.mount);
        if workspace
            .directories
            .iter()
            .any(|directory| directory.path == path)
        {
            return Err(format!("duplicate source mount: {:?}", source.mount));
        }
        let directory = WorkspaceDirectory {
            id: format!("{workspace_id}:{}", source.id),
            source_id: source.id.clone(),
            name: source.name.clone(),
            path,
            is_git: source.is_git,
            branch: None,
            effective_isolation: None,
            finished_head: None,
            added: Some(true),
            status: DirectoryStatus::Pending,
            source_path: source.path.clone(),
            base_branch: source.base_branch.clone(),
            error: None,
        };
        workspace.directories.push(directory.clone());
        if let Err(error) = persist(&workspace) {
            workspace.directories.pop();
            return Err(error);
        }
        Ok(directory)
    }

    /// Make one pending directory and write down what it became.
    ///
    /// An add that fails leaves no half-directory behind: the record goes back
    /// out and the error is the caller's. That is the difference from
    /// [`Self::provision`], which is retrying a workspace whose directories are
    /// all promised and must stay promised.
    pub fn materialize_directory<F>(
        &mut self,
        workspace_id: &str,
        directory_id: &str,
        materialize: F,
    ) -> Result<Workspace, String>
    where
        F: FnOnce(&WorkspaceDirectory) -> Result<MaterializedDirectory, String>,
    {
        let mut workspace = self.observed_workspace_mut(workspace_id)?;
        let pending = workspace
            .directories
            .iter()
            .find(|directory| directory.id == directory_id)
            .cloned()
            .ok_or_else(|| format!("unknown directory_id: {directory_id}"))?;
        let made = match materialize(&pending) {
            Ok(made) => made,
            Err(error) => {
                workspace
                    .directories
                    .retain(|directory| directory.id != directory_id);
                let _ = persist(&workspace);
                return Err(error);
            }
        };
        let directory = workspace
            .directories
            .iter_mut()
            .find(|directory| directory.id == directory_id)
            .expect("the directory was just read");
        directory.branch = made.branch;
        directory.effective_isolation = Some(made.isolation);
        if let Some(path) = made.source_path {
            directory.source_path = path;
        }
        if let Some(base_branch) = made.base_branch {
            directory.base_branch = base_branch;
        }
        directory.status = DirectoryStatus::Ready;
        directory.error = None;
        persist(&workspace)?;
        Ok(workspace.clone())
    }

    /// Drop one directory from a workspace's snapshot, its files having been
    /// removed and its checkout handed back.
    pub fn forget_directory(
        &mut self,
        workspace_id: &str,
        directory_id: &str,
    ) -> Result<Workspace, String> {
        let mut workspace = self.observed_workspace_mut(workspace_id)?;
        let before = workspace.directories.len();
        workspace
            .directories
            .retain(|directory| directory.id != directory_id);
        if workspace.directories.len() == before {
            return Err(format!("unknown directory_id: {directory_id}"));
        }
        persist(&workspace)?;
        Ok(workspace.clone())
    }

    /// Write down that this workspace was finished, and what each of its
    /// repositories ended on.
    ///
    /// Done removes the workspace, so this record is all that is left of it:
    /// it goes beside the registry rather than inside the root that is about
    /// to be walked away. The Git work is measured once more first — the
    /// eligibility the caller checked was checked under the app mutex, and
    /// this runs after it was let go.
    pub fn record_finished(&self, workspace: &mut Workspace) -> Result<WorkspaceFinish, String> {
        let blockers = workspace_directory_blockers(workspace);
        if !blockers.is_empty() {
            return Err(finish_refusal(&blockers));
        }
        let repositories = workspace
            .directories
            .iter_mut()
            .filter(|directory| directory.is_git)
            .map(|directory| {
                let head = git_output(&directory.path, &["rev-parse", "HEAD"])?;
                directory.finished_head = Some(head);
                Ok(RepositoryFinish {
                    directory_id: directory.id.clone(),
                    pushed: true,
                    reason: None,
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        workspace.status = WorkspaceStatus::Finished;
        workspace.archived_at = Some(crate::store::now_rfc3339());
        self.persist_finished_record(workspace)?;
        self.observation_changes.mark(workspace.id.clone());
        Ok(WorkspaceFinish {
            complete: true,
            repositories,
        })
    }

    /// Every workspace this registry has finished, read off the records kept
    /// outside the roots themselves. The files are gone, so these are the
    /// history of what was finished and where each source was left.
    pub fn finished_records(&self) -> Vec<Workspace> {
        Self::finished_records_at(&self.root)
    }

    pub(crate) fn finished_records_at(root: &Path) -> Vec<Workspace> {
        let directory = root.join(".legacy");
        let Ok(entries) = fs::read_dir(&directory) else {
            return Vec::new();
        };
        entries
            .filter_map(Result::ok)
            .filter_map(|entry| fs::read(entry.path()).ok())
            .filter_map(|bytes| serde_json::from_slice::<Workspace>(&bytes).ok())
            .collect()
    }

    /// Only unfinished directories need their saved inputs on retry. Ready
    /// directories retain their checkouts even if the original source is gone.
    pub fn retry_sources(workspace: &Workspace) -> Vec<WorkspaceSource> {
        workspace
            .directories
            .iter()
            .filter(|directory| directory.status != DirectoryStatus::Ready)
            .map(|directory| WorkspaceSource {
                id: directory.source_id.clone(),
                name: directory.name.clone(),
                mount: directory
                    .path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
                path: directory.source_path.clone(),
                is_git: directory.is_git,
                base_branch: directory.base_branch.clone(),
            })
            .collect()
    }

    /// Register an existing Git-root checkout without moving or rewriting it.
    /// Legacy records are memory-only because the checkout is not owned by this
    /// registry and must remain untouched.
    pub fn adopt_root(
        &mut self,
        project_id: &str,
        id: String,
        name: String,
        path: PathBuf,
        source_id: String,
        is_git: bool,
    ) -> Workspace {
        if let Some(existing) = self.get(&id) {
            return existing.clone();
        }
        let workspace =
            Self::prepare_root_adoption(&self.root, project_id, id, name, path, source_id, is_git);
        self.install_prepared_root_adoption(workspace)
    }

    /// Read the metadata for one legacy checkout outside the application lock.
    /// Preparing does not alter the checkout or publish a registry row.
    pub(crate) fn prepare_root_adoption(
        registry_root: &Path,
        project_id: &str,
        id: String,
        name: String,
        path: PathBuf,
        source_id: String,
        is_git: bool,
    ) -> Workspace {
        let branch = is_git
            .then(|| git_output(&path, &["branch", "--show-current"]).ok())
            .flatten()
            .filter(|branch| !branch.is_empty());
        let proof = fs::read(registry_root.join(".legacy").join(&id))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Workspace>(&bytes).ok());
        let status = if proof.is_some() {
            WorkspaceStatus::Finished
        } else {
            WorkspaceStatus::Ready
        };
        let mut workspace = Workspace {
            id: id.clone(),
            project_id: project_id.to_string(),
            name: name.clone(),
            root: path.clone(),
            status,
            archived_at: proof.as_ref().and_then(|proof| proof.archived_at.clone()),
            directories: vec![WorkspaceDirectory {
                id: format!("{id}:root"),
                source_id,
                name,
                path,
                is_git,
                branch,
                effective_isolation: None,
                finished_head: None,
                added: None,
                status: DirectoryStatus::Ready,
                source_path: PathBuf::new(),
                base_branch: String::new(),
                error: None,
            }],
            isolation: Isolation::default(),
            managed: false,
            created_by_agent: false,
            waiting_for_name: false,
            locked: registry_root.join(".locks").join(&id).is_file(),
            quiet_state: None,
            suspension: None,
        };
        if let Some(proof) = proof {
            workspace.directories[0].finished_head = proof
                .directories
                .first()
                .and_then(|directory| directory.finished_head.clone());
        }
        workspace
    }

    /// Install a validated memory-only adoption without filesystem work.
    pub(crate) fn install_prepared_root_adoption(&mut self, workspace: Workspace) -> Workspace {
        if let Some(existing) = self.get(&workspace.id) {
            return existing.clone();
        }
        self.install_workspace(workspace.clone());
        workspace
    }

    /// The one record of a finished workspace that survives it: a copy of the
    /// manifest under the registry root, where removing the workspace's own
    /// directory cannot take it.
    fn persist_finished_record(&self, workspace: &Workspace) -> Result<(), String> {
        let directory = self.root.join(".legacy");
        fs::create_dir_all(&directory).map_err(|error| {
            format!(
                "create finished workspace records {}: {error}",
                directory.display()
            )
        })?;
        let path = directory.join(&workspace.id);
        let bytes = serde_json::to_vec(workspace)
            .map_err(|error| format!("serialize finished workspace {}: {error}", workspace.id))?;
        atomic_write(&path, &bytes).map_err(|error| {
            format!(
                "write finished workspace record {}: {error}",
                path.display()
            )
        })
    }

    /// Compatibility spelling for callers that only adopt Git roots.
    pub fn adopt_git_root(
        &mut self,
        project_id: &str,
        id: String,
        name: String,
        path: PathBuf,
        source_id: String,
    ) -> Workspace {
        self.adopt_root(project_id, id, name, path, source_id, true)
    }
}

/// Why Done is not offered on a workspace. A row spells these as its
/// `finish_blockers`, and the verb refuses in the same words, so what the
/// button says and what the bridge does cannot drift.
pub const FINISH_BLOCKER_AGENT_WORKING: &str = "agent_working";
pub const FINISH_BLOCKER_DIRTY: &str = "dirty";
pub const FINISH_BLOCKER_UNPUSHED: &str = "unpushed";
/// Nothing has managed to read this workspace's Git state, so Done cannot say
/// the work is safe anywhere else.
pub const FINISH_BLOCKER_UNKNOWN: &str = "unknown";
/// The workspace holds an ordinary directory. It has no published baseline, so
/// nothing can say its files are anywhere else — and Done removes them.
pub const FINISH_BLOCKER_PLAIN_DIRECTORY: &str = "plain_directory";

/// What a Git directory's work summary says about Done, in the order a reader
/// meets them. Empty means this directory has nothing left to lose: every
/// commit is in its push destination and the tree is clean.
pub fn summary_finish_blockers(summary: &crate::gitgui::WorkSummary) -> Vec<&'static str> {
    let mut blockers = Vec::new();
    if summary.dirty {
        blockers.push(FINISH_BLOCKER_DIRTY);
    }
    if summary.pushes > 0 {
        blockers.push(FINISH_BLOCKER_UNPUSHED);
    }
    blockers
}

/// What stands between this workspace's directories and Done, measured now
/// rather than read off the feed's cache.
///
/// An ordinary directory is a blocker in itself: no remote holds a copy of it
/// and nothing measures whether it was edited, so Done — which removes the
/// workspace — cannot say its files are anywhere else. A Git directory is
/// measured, and a workspace holding no directory at all has nothing to lose.
pub fn workspace_directory_blockers(workspace: &Workspace) -> Vec<&'static str> {
    let mut blockers = Vec::new();
    if workspace.directories.iter().any(|d| !d.is_git) {
        blockers.push(FINISH_BLOCKER_PLAIN_DIRECTORY);
    }
    for directory in workspace.directories.iter().filter(|d| d.is_git) {
        let measured = crate::gitgui::work_summary(&directory.path)
            .map(|summary| summary_finish_blockers(&summary))
            .unwrap_or_else(|_| vec![FINISH_BLOCKER_UNKNOWN]);
        for blocker in measured {
            if !blockers.contains(&blocker) {
                blockers.push(blocker);
            }
        }
    }
    blockers.sort_unstable_by_key(|blocker| blocker_order(blocker));
    blockers
}

/// One order for the whole list, whoever assembled it: the live reason first,
/// then what is on disk, then what is only local, then not knowing.
pub fn blocker_order(blocker: &str) -> usize {
    match blocker {
        FINISH_BLOCKER_AGENT_WORKING => 0,
        FINISH_BLOCKER_DIRTY => 1,
        FINISH_BLOCKER_UNPUSHED => 2,
        FINISH_BLOCKER_PLAIN_DIRECTORY => 3,
        _ => 4,
    }
}

/// How a blocker reads in a sentence, for the one refusal Done ever gives.
pub fn blocker_sentence(blocker: &str) -> &'static str {
    match blocker {
        FINISH_BLOCKER_AGENT_WORKING => "an agent is working in it",
        FINISH_BLOCKER_DIRTY => "it has uncommitted changes",
        FINISH_BLOCKER_UNPUSHED => "it has commits no remote has",
        FINISH_BLOCKER_PLAIN_DIRECTORY => "it holds a directory that is not a repository",
        _ => "its Git state could not be read",
    }
}

/// Done's refusal, in the words the row's blockers are spelled in and a
/// sentence saying each one. Done removes the workspace, so a refusal is the
/// whole of what protects work that is nowhere else yet.
pub fn finish_refusal(blockers: &[&str]) -> String {
    format!(
        "workspace.finish is not available yet: {}",
        blockers
            .iter()
            .map(|blocker| blocker_sentence(blocker))
            .collect::<Vec<_>>()
            .join("; ")
    )
}

fn validate_loaded_workspace(
    workspace: &Workspace,
    manifest_parent: &Path,
    project_parent: &Path,
    registry_root: &Path,
) -> Result<(), String> {
    let actual_root = fs::canonicalize(manifest_parent).map_err(|error| {
        format!(
            "resolve workspace root {}: {error}",
            manifest_parent.display()
        )
    })?;
    let recorded_root = fs::canonicalize(&workspace.root).map_err(|error| {
        format!(
            "resolve recorded workspace root {}: {error}",
            workspace.root.display()
        )
    })?;
    if !actual_root.starts_with(registry_root)
        || actual_root != recorded_root
        || workspace.project_id
            != project_parent
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
    {
        return Err(format!(
            "workspace manifest {} does not describe its containing directory",
            manifest_parent.display()
        ));
    }
    let mut ids = std::collections::HashSet::new();
    for directory in &workspace.directories {
        if !ids.insert(&directory.id)
            || directory.path.parent() != Some(actual_root.as_path())
            || directory
                .path
                .file_name()
                .and_then(|name| name.to_str())
                .is_none_or(|name| validate_segment("source mount", name).is_err())
        {
            return Err(format!(
                "workspace {} contains an invalid directory record",
                workspace.id
            ));
        }
        if directory.path.exists() {
            let resolved = fs::canonicalize(&directory.path).map_err(|error| {
                format!(
                    "resolve workspace directory {}: {error}",
                    directory.path.display()
                )
            })?;
            if !resolved.starts_with(&actual_root) {
                return Err(format!(
                    "workspace directory {} escapes its root",
                    directory.path.display()
                ));
            }
        }
    }
    Ok(())
}

fn recover_staged_workspace(
    workspace: &mut Workspace,
    staged_root: &Path,
    marker: &Path,
    project_parent: &Path,
    registry_root: &Path,
) -> Result<(), String> {
    let actual_staged = validate_staged_workspace_header(
        workspace,
        staged_root,
        marker,
        project_parent,
        registry_root,
    )?;
    rebase_staged_directories(workspace, staged_root, &actual_staged)?;
    workspace.root = staged_root.to_path_buf();
    workspace.status = WorkspaceStatus::RecoveryBlocked;
    Ok(())
}

fn validate_staged_workspace_header(
    workspace: &Workspace,
    staged_root: &Path,
    marker: &Path,
    project_parent: &Path,
    registry_root: &Path,
) -> Result<PathBuf, String> {
    let actual_staged = fs::canonicalize(staged_root).map_err(|error| {
        format!(
            "resolve staged workspace root {}: {error}",
            staged_root.display()
        )
    })?;
    let actual_project = fs::canonicalize(project_parent).map_err(|error| {
        format!(
            "resolve staged workspace project {}: {error}",
            project_parent.display()
        )
    })?;
    let recorded_parent = workspace
        .root
        .parent()
        .ok_or_else(|| staged_manifest_error(marker))?;
    let recorded_project =
        fs::canonicalize(recorded_parent).map_err(|_| staged_manifest_error(marker))?;
    let root_name = workspace
        .root
        .file_name()
        .ok_or_else(|| staged_manifest_error(marker))?;
    let marker_name = marker
        .file_name()
        .ok_or_else(|| staged_manifest_error(marker))?;
    if actual_project != recorded_project
        || !actual_staged.starts_with(registry_root)
        || workspace.project_id
            != project_parent
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
        || !crate::reclaim::containment::cleanup_marker_matches(marker_name, root_name)
    {
        return Err(staged_manifest_error(marker));
    }
    Ok(actual_staged)
}

fn rebase_staged_directories(
    workspace: &mut Workspace,
    staged_root: &Path,
    actual_staged: &Path,
) -> Result<(), String> {
    let original_root = workspace.root.clone();
    let workspace_id = workspace.id.clone();
    let mut ids = HashSet::new();
    for directory in &mut workspace.directories {
        let name = directory
            .path
            .file_name()
            .ok_or_else(|| staged_workspace_directory_error(&workspace_id))?
            .to_owned();
        if !ids.insert(directory.id.clone())
            || directory.path.parent() != Some(original_root.as_path())
            || name
                .to_str()
                .is_none_or(|name| validate_segment("source mount", name).is_err())
        {
            return Err(staged_workspace_directory_error(&workspace_id));
        }
        directory.path = staged_root.join(&name);
        if directory.path.exists()
            && !fs::canonicalize(&directory.path)
                .map_err(|_| staged_workspace_directory_error(&workspace_id))?
                .starts_with(actual_staged)
        {
            return Err(staged_workspace_directory_error(&workspace_id));
        }
    }
    Ok(())
}

fn staged_manifest_error(marker: &Path) -> String {
    format!(
        "workspace cleanup marker {} does not contain its recorded workspace",
        marker.display()
    )
}

fn staged_workspace_directory_error(id: &str) -> String {
    format!("staged workspace {id} contains an invalid directory record")
}

fn git_output(path: &Path, args: &[&str]) -> Result<String, String> {
    crate::git_process::run_git(path, args)
        .map(|output| output.trim().to_string())
        .map_err(|error| error.to_string())
}

fn persist(workspace: &Workspace) -> Result<(), String> {
    let _manifest = profile::stage(Stage::ManifestSave);
    if workspace.status == WorkspaceStatus::RecoveryBlocked {
        return Err(format!(
            "workspace {} is staged for manual recovery; normal workspace changes are blocked",
            workspace.id
        ));
    }
    let manifest = workspace.root.join(MANIFEST_FILE);
    let bytes = serde_json::to_vec_pretty(workspace)
        .map_err(|error| format!("serialize workspace {}: {error}", workspace.id))?;
    atomic_write(&manifest, &bytes)
        .map_err(|error| format!("publish workspace manifest {}: {error}", manifest.display()))?;
    // Once the durable manifest exists it carries the same checkout identity.
    // Marker cleanup is cosmetic and must not turn a published success into a
    // reported failure.
    let _ = fs::remove_file(workspace.root.join(PENDING_MARKER_FILE));
    Ok(())
}

/// Publish review branch names without replacing concurrent workspace settings.
/// The caller holds the workspace mutation lease across preparation and this write.
pub fn publish_review_branches(
    expected: &Workspace,
    bindings: &[crate::reviews::model::ReviewBranchBinding],
) -> Result<Workspace, String> {
    let _record = profile::stage(Stage::WorkspaceRecord);
    record_review_branches(expected, bindings, false)
}

/// Restore the branch record only after the opening service safely unwinds Git.
pub fn restore_review_branches(
    expected: &Workspace,
    bindings: &[crate::reviews::model::ReviewBranchBinding],
) -> Result<Workspace, String> {
    record_review_branches(expected, bindings, true)
}

fn record_review_branches(
    expected: &Workspace,
    bindings: &[crate::reviews::model::ReviewBranchBinding],
    restore: bool,
) -> Result<Workspace, String> {
    let manifest = expected.root.join(MANIFEST_FILE);
    let bytes = fs::read(&manifest).map_err(|error| error.to_string())?;
    let mut workspace: Workspace =
        serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
    if !workspace.managed || workspace.id != expected.id || workspace.root != expected.root {
        return Err("workspace identity changed while opening the review".into());
    }
    for binding in bindings {
        let directory = workspace
            .directories
            .iter_mut()
            .find(|directory| {
                directory.id == binding.directory_id && directory.source_id == binding.source_id
            })
            .ok_or("review directory no longer belongs to this workspace")?;
        if directory
            .path
            .canonicalize()
            .map_err(|error| error.to_string())?
            != binding.working_repository
        {
            return Err("review directory placement changed".into());
        }
        let repository =
            git2::Repository::open(&directory.path).map_err(|error| error.to_string())?;
        let head = repository.head().map_err(|error| error.to_string())?;
        let actual = head
            .is_branch()
            .then(|| head.name().map(str::to_owned))
            .flatten();
        let expected_ref = if restore {
            binding.original_branch_ref.clone()
        } else {
            Some(binding.dedicated_branch_ref.clone())
        };
        if actual != expected_ref {
            return Err("review checkout changed branches before manifest publication".into());
        }
        directory.branch = expected_ref
            .as_deref()
            .and_then(|name| name.strip_prefix("refs/heads/"))
            .map(str::to_owned);
    }
    persist(&workspace)?;
    Ok(workspace)
}

#[cfg(test)]
pub(crate) fn persist_review_workspace(workspace: &Workspace) -> Result<(), String> {
    persist(workspace)
}

fn atomic_write(destination: &Path, bytes: &[u8]) -> Result<(), std::io::Error> {
    let parent = destination.parent().unwrap_or_else(|| Path::new("."));
    let name = destination
        .file_name()
        .unwrap_or_default()
        .to_string_lossy();
    let temporary = parent.join(format!(".{name}.tmp-{}", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut file = fs::File::create(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(&temporary, destination)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

fn read_dirs(path: &Path) -> Result<Vec<fs::DirEntry>, String> {
    fs::read_dir(path)
        .map_err(|error| format!("read workspaces {}: {error}", path.display()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("read workspaces {}: {error}", path.display()))
}

fn validate_segment(kind: &str, segment: &str) -> Result<(), String> {
    let path = Path::new(segment);
    if segment.trim().is_empty() || path.components().count() != 1 || matches!(segment, "." | "..")
    {
        return Err(format!("invalid {kind}: {segment:?}"));
    }
    Ok(())
}

fn create_unique_dir(
    storage: &crate::reclaim::containment::StorageAnchor,
    parent: &Path,
    requested: &str,
    mkdir: impl Fn(&Path) -> std::io::Result<()>,
) -> Result<PathBuf, String> {
    for suffix in 1_u64.. {
        let candidate = if suffix == 1 {
            parent.join(requested)
        } else {
            parent.join(format!("{requested}-{suffix}"))
        };
        if check_workspace_cleanup(storage, &candidate)? {
            continue;
        }
        match mkdir(&candidate) {
            Ok(()) => {
                if !check_workspace_cleanup_after_mkdir(storage, &candidate, true)? {
                    return Ok(candidate);
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("create workspace {}: {error}", candidate.display())),
        }
    }
    unreachable!("an unbounded suffix sequence has an unused path")
}

fn check_workspace_cleanup(
    storage: &crate::reclaim::containment::StorageAnchor,
    root: &Path,
) -> Result<bool, String> {
    storage.checkout_cleanup_started(root).map_err(|error| {
        format!(
            "check workspace cleanup marker at {}: {error}",
            root.display()
        )
    })
}

fn check_workspace_cleanup_after_mkdir(
    storage: &crate::reclaim::containment::StorageAnchor,
    root: &Path,
    created: bool,
) -> Result<bool, String> {
    // Cleanup can mark and remove the old root between the first check and
    // mkdir. Release our empty candidate when the second check cannot clear it.
    let held = check_workspace_cleanup(storage, root);
    if created && !matches!(held, Ok(false)) {
        fs::remove_dir(root)
            .map_err(|error| format!("release workspace candidate {}: {error}", root.display()))?;
    }
    held
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_allocator_rechecks_cleanup_after_mkdir() {
        use crate::reclaim::containment::{StorageAnchor, WorkspaceBoundary};

        let temp = tempfile::tempdir().unwrap();
        let storage = temp.path().join("workspaces");
        let project = storage.join("project");
        let previous = project.join("quiet");
        fs::create_dir_all(&previous).unwrap();
        let anchor = StorageAnchor::new(&storage);
        anchor.capture_workspace(&previous).unwrap();
        let boundary = WorkspaceBoundary::new(anchor.clone(), &previous, Vec::new()).unwrap();
        let created = create_unique_dir(&anchor, &project, "quiet", |candidate| {
            if candidate == previous {
                let guard = boundary.validate_removal().unwrap();
                guard.mark_cleanup_started().unwrap();
                guard
                    .remove_workspace(&crate::reclaim::Budget::new(
                        100,
                        std::time::Duration::from_secs(30),
                        Default::default(),
                    ))
                    .unwrap();
            }
            fs::create_dir(candidate)
        })
        .unwrap();
        assert_eq!(created, project.join("quiet-2"));
        assert!(created.is_dir());
        assert!(!previous.exists());
        assert!(anchor.checkout_cleanup_started(&previous).unwrap());
    }

    #[test]
    fn workspace_allocator_stops_when_cleanup_lookup_fails() {
        let temp = tempfile::tempdir().unwrap();
        let project = temp.path().join("project");
        fs::write(&project, b"not a directory").unwrap();
        let anchor = crate::reclaim::containment::StorageAnchor::new(temp.path());
        let error = create_unique_dir(&anchor, &project, "quiet", |_| {
            panic!("must confirm the cleanup marker is absent before mkdir")
        })
        .unwrap_err();
        assert!(error.contains("check workspace cleanup marker"), "{error}");
    }

    fn source(root: &Path, id: &str, mount: &str) -> WorkspaceSource {
        WorkspaceSource {
            id: id.to_string(),
            name: mount.to_string(),
            mount: mount.to_string(),
            path: root.join(format!("source-{id}")),
            is_git: false,
            base_branch: "main".to_string(),
        }
    }

    #[test]
    fn failed_workspace_rename_keeps_the_committed_label_in_memory() {
        let temp = tempfile::tempdir().unwrap();
        let sources = vec![source(temp.path(), "one", "one")];
        let mut registry = WorkspaceRegistry::load(temp.path().join("workspaces")).unwrap();
        let workspace = registry.begin("project", "committed", &sources).unwrap();
        let manifest = workspace.root.join(MANIFEST_FILE);
        let backup = workspace.root.join("manifest-backup");
        fs::rename(&manifest, &backup).unwrap();
        fs::create_dir(&manifest).unwrap();

        assert!(registry.rename(&workspace.id, "failed candidate").is_err());
        assert_eq!(registry.get(&workspace.id).unwrap().name, "committed");

        fs::remove_dir(&manifest).unwrap();
        fs::rename(&backup, &manifest).unwrap();
        registry.reload().unwrap();
        assert_eq!(registry.get(&workspace.id).unwrap().name, "committed");
    }

    #[test]
    fn failed_workspace_reopen_keeps_the_committed_status_in_memory() {
        let temp = tempfile::tempdir().unwrap();
        let sources = vec![source(temp.path(), "one", "one")];
        let mut registry = WorkspaceRegistry::load(temp.path().join("workspaces")).unwrap();
        let workspace = registry.begin("project", "finished", &sources).unwrap();
        let finished = Arc::make_mut(registry.workspaces.get_mut(&workspace.id).unwrap());
        finished.status = WorkspaceStatus::Finished;
        persist(finished).unwrap();
        let manifest = workspace.root.join(MANIFEST_FILE);
        fs::remove_file(&manifest).unwrap();
        fs::create_dir(&manifest).unwrap();

        assert!(registry.reopen(&workspace.id).is_err());
        assert_eq!(
            registry.get(&workspace.id).unwrap().status,
            WorkspaceStatus::Finished
        );
    }

    #[test]
    fn free_form_workspace_name_is_preserved_while_its_path_is_safe_and_bounded() {
        let temp = tempfile::tempdir().unwrap();
        let sources = vec![source(temp.path(), "one", "one")];
        let mut registry = WorkspaceRegistry::load(temp.path().join("workspaces")).unwrap();
        let name = format!("  A / surprising 🦀 workspace .. {}  ", "x".repeat(200));

        let workspace = registry.begin("project", &name, &sources).unwrap();

        assert_eq!(workspace.name, name);
        let directory_name = workspace.root.file_name().unwrap().to_string_lossy();
        assert!(directory_name.len() <= 50, "{directory_name}");
        assert!(directory_name
            .chars()
            .all(|character| character.is_ascii_lowercase()
                || character.is_ascii_digit()
                || character == '-'));
        assert!(workspace
            .root
            .starts_with(temp.path().join("workspaces/project")));
    }

    #[test]
    fn empty_and_whitespace_workspace_names_are_preserved() {
        let temp = tempfile::tempdir().unwrap();
        let sources = vec![source(temp.path(), "one", "one")];
        let mut registry = WorkspaceRegistry::load(temp.path().join("workspaces")).unwrap();

        let empty = registry.begin("project", "", &sources).unwrap();
        let spaces = registry.begin("project", "   ", &sources).unwrap();

        assert_eq!(empty.name, "");
        assert_eq!(spaces.name, "   ");
        assert_eq!(empty.root.file_name().unwrap(), "task");
        assert_eq!(spaces.root.file_name().unwrap(), "task-2");
    }

    #[test]
    fn interrupted_provisioning_recovers_and_resumes_only_unfinished_sources() {
        let temp = tempfile::tempdir().unwrap();
        let sources = vec![
            source(temp.path(), "one", "one"),
            source(temp.path(), "two", "two"),
        ];
        let mut registry = WorkspaceRegistry::load(temp.path().join("workspaces")).unwrap();
        let workspace = registry.begin("project", "feature", &sources).unwrap();
        let error = registry
            .provision(
                &workspace.id,
                &sources,
                Isolation::Worktree,
                |source, path, _| {
                    if source.id == "two" {
                        return Err("injected copy failure".to_string());
                    }
                    fs::create_dir(path).map_err(|error| error.to_string())?;
                    Ok((None, Isolation::Worktree))
                },
            )
            .unwrap_err();
        assert_eq!(error, "injected copy failure");

        let mut recovered = WorkspaceRegistry::load(temp.path().join("workspaces")).unwrap();
        let mut copied = Vec::new();
        let resumed = recovered
            .provision(
                &workspace.id,
                &sources,
                Isolation::Worktree,
                |source, path, _| {
                    copied.push(source.id.clone());
                    fs::create_dir(path).map_err(|error| error.to_string())?;
                    Ok((None, Isolation::Worktree))
                },
            )
            .unwrap();
        assert_eq!(copied, vec!["two"]);
        assert_eq!(resumed.status, WorkspaceStatus::Ready);
    }

    #[test]
    fn adopts_git_root_without_writing_a_manifest() {
        let temp = tempfile::tempdir().unwrap();
        crate::core_dump::command("git")
            .args(["init", "-q"])
            .arg(temp.path())
            .status()
            .unwrap();
        let mut registry = WorkspaceRegistry::empty(temp.path().join("managed"));
        let workspace = registry.adopt_root(
            "project",
            "legacy".to_string(),
            "repo".to_string(),
            temp.path().to_path_buf(),
            "source".to_string(),
            true,
        );
        assert_eq!(workspace.directories[0].path, temp.path());
        assert!(!temp.path().join(MANIFEST_FILE).exists());
    }

    #[test]
    fn workspace_forget_clears_an_adopted_lock_before_re_adoption() {
        let temp = tempfile::tempdir().unwrap();
        let mut registry = WorkspaceRegistry::empty(temp.path().join("managed"));
        let workspace = registry.adopt_root(
            "project",
            "adopted".to_string(),
            "repo".to_string(),
            temp.path().to_path_buf(),
            "source".to_string(),
            false,
        );
        registry.set_locked(&workspace.id, true).unwrap();
        let marker = registry.root().join(".locks").join(&workspace.id);
        assert!(marker.is_file());

        registry.forget(&workspace.id);
        assert!(registry.get(&workspace.id).is_none());
        assert!(!marker.exists());
        let adopted = registry.adopt_root(
            "project",
            workspace.id,
            workspace.name,
            workspace.root,
            "source".to_string(),
            false,
        );
        assert!(!adopted.locked);
        assert!(!temp.path().join(MANIFEST_FILE).exists());
    }

    #[test]
    fn workspace_forget_project_clears_only_its_adopted_lock_markers() {
        let temp = tempfile::tempdir().unwrap();
        let mut registry = WorkspaceRegistry::empty(temp.path().join("managed"));
        for project in ["removed", "kept"] {
            registry.adopt_root(
                project,
                project.to_string(),
                project.to_string(),
                temp.path().join(project),
                "source".to_string(),
                false,
            );
            registry.set_locked(project, true).unwrap();
        }

        registry.forget_project("removed");
        assert!(registry.get("removed").is_none());
        assert!(!registry.root().join(".locks/removed").exists());
        assert!(registry.get("kept").unwrap().locked);
        assert!(registry.root().join(".locks/kept").is_file());
    }

    #[test]
    fn live_reload_does_not_interrupt_an_active_provisioning_workspace() {
        let temp = tempfile::tempdir().unwrap();
        let sources = vec![source(temp.path(), "one", "one")];
        let root = temp.path().join("workspaces");
        let mut registry = WorkspaceRegistry::load(&root).unwrap();
        let workspace = registry.begin("project", "active", &sources).unwrap();

        let reloaded = WorkspaceRegistry::load(&root).unwrap();
        assert_eq!(
            reloaded.get(&workspace.id).unwrap().status,
            WorkspaceStatus::Provisioning
        );
        assert_eq!(
            reloaded.get(&workspace.id).unwrap().directories[0].status,
            DirectoryStatus::Pending
        );
    }

    #[test]
    fn startup_recovery_marks_orphaned_provisioning_as_retryable() {
        let temp = tempfile::tempdir().unwrap();
        let sources = vec![source(temp.path(), "one", "one")];
        let root = temp.path().join("workspaces");
        let mut registry = WorkspaceRegistry::load(&root).unwrap();
        let workspace = registry.begin("project", "interrupted", &sources).unwrap();

        let recovered = WorkspaceRegistry::recover(&root).unwrap();
        let recovered = recovered.get(&workspace.id).unwrap();
        assert_eq!(recovered.status, WorkspaceStatus::Failed);
        assert_eq!(recovered.directories[0].status, DirectoryStatus::Pending);
        assert!(recovered.directories[0]
            .error
            .as_deref()
            .unwrap()
            .contains("retry"));
    }

    #[test]
    fn retry_claim_is_persisted_and_rejects_a_concurrent_retry() {
        let temp = tempfile::tempdir().unwrap();
        let sources = vec![source(temp.path(), "one", "one")];
        let root = temp.path().join("workspaces");
        let mut registry = WorkspaceRegistry::load(&root).unwrap();
        let workspace = registry.begin("project", "failed", &sources).unwrap();
        let failed = Arc::make_mut(registry.workspaces.get_mut(&workspace.id).unwrap());
        failed.status = WorkspaceStatus::Failed;
        persist(failed).unwrap();

        let claimed = registry.claim_retry(&workspace.id).unwrap();
        assert_eq!(claimed.status, WorkspaceStatus::Provisioning);
        assert!(registry
            .claim_retry(&workspace.id)
            .unwrap_err()
            .contains("already running"));
        assert_eq!(
            WorkspaceRegistry::load(&root)
                .unwrap()
                .get(&workspace.id)
                .unwrap()
                .status,
            WorkspaceStatus::Provisioning
        );
    }
}
