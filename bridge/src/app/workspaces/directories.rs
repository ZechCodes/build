//! `workspace.add_directory` / `workspace.remove_directory`: what a workspace
//! holds, after it was cut.
//!
//! A workspace is cut from the project's sources as they stood that day. These
//! two verbs are how it gains a directory afterwards and how it loses one,
//! without going back to the project — a project edit is forward-looking and
//! rewrites nothing that already exists.
//!
//! Split the way every filesystem verb here is: the decide half runs under the
//! app mutex and does nothing but resolve what is being added or removed and
//! write the record down; the git and the copy run off the mutex through the
//! deferred drain, because a clone waits on a network and walking a tree away
//! is unbounded. The directory is `pending` in the record until it lands, so a
//! reader between the two halves sees a directory being made rather than one
//! that is not there.

use super::{materialize_source, workspace_json};
use crate::app::git::deferred::{acquire_validated, validate_topology, DeferredGitWork};
use crate::app::{
    expand_tilde, require_str, AppMutex, AppState, DeferredGit, DeferredWork, VerbReply,
};
use crate::isolation::Isolation;
use crate::lifecycle::{CloneRepo, WorktreeMutation};
use crate::timing::LoggedAppLock;
use crate::workspace::{
    ManifestPublication, MaterializedDirectory, StorageRoots, TopologyRevision, Workspace,
    WorkspaceDirectory, WorkspaceRegistry, WorkspaceSource, WorkspaceStatus,
};
use crate::worktree::WorktreeManager;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

/// What one added directory is made from.
///
/// A local source — a project's, or a folder the user browsed to — is the
/// per-source work creation already does. A remote has nothing on disk to
/// stand over yet, so it is cloned into the workspace itself and is its own
/// repository from then on.
enum DirectorySeed {
    Local(WorkspaceSource),
    Remote {
        url: String,
        requested_base: Option<String>,
        /// What the directory is recorded as before the clone answers: its
        /// name, its mount, and no path at all.
        source: WorkspaceSource,
    },
}

/// What the drain makes, resolved before the mutex was released.
struct AddWorkspaceDirectory {
    registry_root: PathBuf,
    rift_root: PathBuf,
    workspace_id: String,
    workspace_root: PathBuf,
    workspace_revision: TopologyRevision,
    _manifest_publication: ManifestPublication,
    /// The name the checkout's branch is cut under — the workspace's own
    /// directory name, exactly as creation names it.
    workspace_name: String,
    directory_id: String,
    seed: DirectorySeed,
    isolation: Isolation,
    captured_source: Option<crate::app::projects::ResolvedProjectSource>,
    source_state: Option<std::sync::Weak<AppMutex>>,
    source_topology: Vec<TopologyRevision>,
    secret_sources: super::secret_sources::SecretSourcePolicy,
}

impl DeferredGitWork for AddWorkspaceDirectory {
    fn filesystem_paths(&self) -> Option<Vec<&Path>> {
        let mut paths = vec![self.workspace_root.as_path()];
        if let DirectorySeed::Local(source) = &self.seed {
            paths.push(&source.path);
        }
        Some(paths)
    }

    fn run(&self, _: &Value) -> Result<Value, String> {
        validate_topology(std::slice::from_ref(&self.workspace_revision))?;
        let mut registry = WorkspaceRegistry::empty(self.registry_root.clone());
        registry.reload_workspace(&self.workspace_id, &self.workspace_root)?;
        let workspace = registry.materialize_directory(
            &self.workspace_id,
            &self.directory_id,
            |directory| self.make(directory),
        )?;
        Ok(workspace_json(&workspace))
    }

    /// A failed add removes its own record, so the in-memory index has to
    /// agree with what is left on disk either way.
    fn invalidates_on_error(&self) -> bool {
        true
    }

    fn invalidate(&self, app: &mut AppState) {
        reload_unsettled(
            app,
            &self.workspace_id,
            &self.workspace_root,
            &self.workspace_revision,
        );
    }

    fn settle(&self, app: &mut AppState, _: Value) -> Result<crate::app::VerbReply, String> {
        self.validate_topology()?;
        if let Some(source) = &self.captured_source {
            app.validate_source_location(source)?;
        }
        reload(app, &self.workspace_id, &self.workspace_root)?;
        app.workspace_get(&json!({ "workspace_id": self.workspace_id }))
            .map(Into::into)
    }
}

impl AddWorkspaceDirectory {
    fn validate_topology(&self) -> Result<(), String> {
        validate_topology(std::slice::from_ref(&self.workspace_revision))?;
        validate_topology(&self.source_topology)
    }

    fn validate_source(&self) -> Result<(), String> {
        if let (Some(captured), Some(state)) = (
            &self.captured_source,
            self.source_state
                .as_ref()
                .and_then(std::sync::Weak::upgrade),
        ) {
            let app =
                LoggedAppLock::lock_device_read(&state, "workspace.directory.validate_source");
            app.validate_source_location(captured)?;
        }
        self.validate_topology()
    }

    /// An added local directory is another cut. Resolve its base OID once,
    /// while source Git and settings updates cannot change the captured root.
    fn pin_local_base(&self, source: &WorkspaceSource) -> Result<Option<String>, String> {
        if !source.is_git {
            self.validate_source()?;
            return Ok(None);
        }
        let _held = acquire_validated(
            &source.path,
            Instant::now() + crate::source_sync::CUT_FETCH_DEADLINE,
            "Another source operation is still running; try adding the directory again.",
            || self.validate_source(),
        )?;
        self.validate_topology()?;
        git2::Repository::open(&source.path)
            .and_then(|repo| {
                repo.revparse_single(&source.base_branch)?
                    .peel_to_commit()
                    .map(|commit| Some(commit.id().to_string()))
            })
            .map_err(|error| format!("cannot pin workspace base: {error}"))
    }

    fn make(&self, directory: &WorkspaceDirectory) -> Result<MaterializedDirectory, String> {
        self.validate_topology()?;
        self.secret_sources.path(&directory.path)?;
        match &self.seed {
            DirectorySeed::Local(source) => {
                self.secret_sources.copying(source, &directory.path)?;
                let start = self.pin_local_base(source)?;
                self.secret_sources.copying(source, &directory.path)?;
                self.validate_topology()?;
                let (branch, isolation) = materialize_source(
                    source,
                    &directory.path,
                    &self.workspace_name,
                    self.isolation,
                    &self.rift_root,
                    start.as_deref(),
                )?;
                Ok(MaterializedDirectory {
                    branch,
                    isolation,
                    source_path: None,
                    base_branch: None,
                })
            }
            DirectorySeed::Remote {
                url,
                requested_base,
                ..
            } => {
                let root = directory
                    .path
                    .parent()
                    .unwrap_or(&directory.path)
                    .to_path_buf();
                let mount = directory
                    .path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned();
                let opened = CloneRepo {
                    url: url.clone(),
                    name: mount,
                    dest: directory.path.clone(),
                    projects_dir: root,
                    requested_base: requested_base.clone(),
                }
                .perform()?
                .output;
                // The clone is its own repository: it was cut from nowhere on
                // this device, so it is what it was made from.
                Ok(MaterializedDirectory {
                    branch: Some(opened.base.clone()),
                    isolation: Isolation::Worktree,
                    source_path: Some(opened.path),
                    base_branch: Some(opened.base),
                })
            }
        }
    }
}

/// What the drain removes, resolved before the mutex was released.
struct RemoveWorkspaceDirectory {
    registry_root: PathBuf,
    storage_roots: Arc<StorageRoots>,
    rift_root: PathBuf,
    workspace_id: String,
    workspace_root: PathBuf,
    workspace_revision: TopologyRevision,
    _manifest_publication: ManifestPublication,
    directory: WorkspaceDirectory,
    retirements: Vec<crate::reaper::Retirement>,
}

impl DeferredGitWork for RemoveWorkspaceDirectory {
    fn filesystem_paths(&self) -> Option<Vec<&Path>> {
        Some(vec![&self.workspace_root, &self.directory.source_path])
    }

    fn git_removal_sources(&self) -> Vec<&Path> {
        self.directory
            .is_git
            .then_some(self.directory.source_path.as_path())
            .into_iter()
            .collect()
    }

    fn run(&self, _: &Value) -> Result<Value, String> {
        for retirement in &self.retirements {
            if !retirement.wait(crate::orchestrator::CHECKOUT_REAP_WAIT) {
                return Err("Removing the directory stopped because a process did not exit; its files were preserved. Retry the removal".into());
            }
        }
        validate_topology(std::slice::from_ref(&self.workspace_revision))?;
        self.verify_lock()?;
        unmaterialize_directory(&self.directory, &self.storage_roots, &self.rift_root)?;
        let mut registry = WorkspaceRegistry::empty(self.registry_root.clone());
        registry.reload_workspace(&self.workspace_id, &self.workspace_root)?;
        let workspace = registry.forget_directory(&self.workspace_id, &self.directory.id)?;
        Ok(workspace_json(&workspace))
    }

    /// A partial removal is still a move: the index has to agree with what is
    /// left on disk before the next read is answered.
    fn invalidates_on_error(&self) -> bool {
        true
    }

    fn invalidate(&self, app: &mut AppState) {
        reload_unsettled(
            app,
            &self.workspace_id,
            &self.workspace_root,
            &self.workspace_revision,
        );
    }

    fn settle(&self, app: &mut AppState, _: Value) -> Result<crate::app::VerbReply, String> {
        validate_topology(std::slice::from_ref(&self.workspace_revision))?;
        reload(app, &self.workspace_id, &self.workspace_root)?;
        app.workspace_get(&json!({ "workspace_id": self.workspace_id }))
            .map(Into::into)
    }
}

impl RemoveWorkspaceDirectory {
    fn verify_lock(&self) -> Result<(), String> {
        let directory = &self.directory;
        let checkout = directory
            .is_git
            .then_some((directory.source_path.as_path(), directory.path.as_path()));
        crate::isolation::location_lock::verify_all_removable(&self.storage_roots, checkout)
            .map_err(|error| {
                format!(
                    "Removing the directory was refused at {}: {error}. Retry the removal",
                    directory.path.display()
                )
            })
    }
}

/// Hand one directory back to what it was made from and take the folder.
///
/// The same two steps `workspace.delete` takes over a whole root, narrowed to
/// one: unregister first, because a worktree walked away without telling its
/// repository leaves an administrative record pointing at nothing, and that
/// makes the same name unusable next time. A copy and a clone are nobody's
/// worktree and only have the folder to lose. The branch is left standing —
/// what a checkout put on it is the user's, and Delete leaves it too.
fn unmaterialize_directory(
    directory: &WorkspaceDirectory,
    storage_roots: &Arc<StorageRoots>,
    rift_root: &Path,
) -> Result<(), String> {
    let path = &directory.path;
    if directory.is_git && Isolation::of(path).is_some() {
        WorktreeManager::new(&directory.source_path, path.parent().unwrap_or(path))
            .with_rift_registry_root(rift_root)
            .with_storage_roots(storage_roots)
            .remove_checkout(path)
            .map_err(|error| {
                format!(
                    "Removing the directory failed at {}: {error}. Retry the removal",
                    path.display()
                )
            })?;
    }
    match std::fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!(
            "Removing the directory failed at {}: {error}. Retry the removal",
            path.display()
        )),
    }
}

/// Install only the manifest this job finished writing. Another worker may
/// have written a sibling's manifest but still owe its own settlement.
fn reload(app: &mut AppState, workspace_id: &str, root: &Path) -> Result<(), String> {
    app.workspaces.reload_workspace(workspace_id, root)?;
    app.refresh_workspace_snapshot_observation(workspace_id);
    app.publish_read_metadata();
    Ok(())
}

fn reload_unsettled(
    app: &mut AppState,
    workspace_id: &str,
    root: &Path,
    revision: &TopologyRevision,
) {
    // The successful settle has already replaced this revision. A failed job
    // can still have persisted its rollback or part of the requested change.
    if revision.is_current() {
        if let Err(error) = reload(app, workspace_id, root) {
            eprintln!("reload workspace after a directory change: {error}");
        }
    }
}

impl AppState {
    fn capture_directory_source_topology(
        &mut self,
        source: Option<&crate::app::projects::ResolvedProjectSource>,
    ) -> Result<Vec<TopologyRevision>, String> {
        let Some(source) = source else {
            return Ok(Vec::new());
        };
        let idle = self
            .projects
            .project_source_move_revision(&source.project_id)
            .ok_or_else(|| crate::app::projects::MOVED_GIT_SOURCE.to_string())?;
        Ok(self
            .projects
            .source_topology_revision(&source.project_id, &source.source_id)
            .into_iter()
            .chain(std::iter::once(idle))
            .collect())
    }

    /// `workspace.add_directory` — one more directory in a workspace that is
    /// already standing.
    ///
    /// The directory is named three ways: a project source this workspace was
    /// not cut with, a path on the device, or a remote to clone. Whichever it
    /// is, what lands is the per-source work creation does, so an added Git
    /// directory is a checkout on a branch of the workspace's own cut from
    /// that source's base branch.
    ///
    /// Answers `workspace.get`'s shape from the drain: one read repaints every
    /// surface that names the workspace's directories.
    pub(crate) fn workspace_add_directory(&mut self, params: &Value) -> Result<VerbReply, String> {
        self.mark_device_lifecycle_dirty()?;
        let workspace = self.workspace_to_change(params)?;
        let seed = self.directory_seed(&workspace, params)?;
        let secret_sources = self.workspace_secret_source_policy();
        secret_sources.path(&workspace.root.join(&seed.source().mount))?;
        let captured_source = match &seed {
            DirectorySeed::Local(source)
                if self
                    .projects
                    .get(&workspace.project_id)
                    .is_some_and(|project| {
                        project.sources.iter().any(|registered| {
                            registered.id == source.id && registered.path == source.path
                        })
                    }) =>
            {
                Some(self.resolve_project_source(
                    &workspace.project_id,
                    &source.id,
                    None,
                    crate::app::projects::MOVED_GIT_SOURCE,
                )?)
            }
            _ => None,
        };
        let source_topology = self.capture_directory_source_topology(captured_source.as_ref())?;
        let directory = self
            .workspaces
            .begin_directory(&workspace.id, seed.source())?;
        let workspace_revision = self
            .workspaces
            .topology_revision(&workspace.id)
            .ok_or_else(|| format!("unknown workspace_id: {}", workspace.id))?;
        let manifest_publication = self.workspaces.hold_manifest_publication(&workspace.id);
        Ok(VerbReply::deferred(DeferredWork::Git(Box::new(
            DeferredGit {
                call: Box::new(AddWorkspaceDirectory {
                    registry_root: self.workspaces.root().to_path_buf(),
                    rift_root: self.project_worktrees_root(&workspace.project_id),
                    workspace_id: workspace.id.clone(),
                    workspace_root: workspace.root.clone(),
                    workspace_revision,
                    _manifest_publication: manifest_publication,
                    workspace_name: workspace
                        .root
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned(),
                    directory_id: directory.id,
                    isolation: workspace.isolation,
                    seed,
                    captured_source,
                    source_state: self.source_validation_handle(),
                    source_topology,
                    secret_sources,
                }),
                params: params.clone(),
                invalidates: true,
                registry_change: true,
                #[cfg(test)]
                gate: None,
            },
        ))))
    }

    /// `workspace.remove_directory` — one directory leaves a workspace.
    ///
    /// Everything standing IN that directory stops first; a terminal whose cwd
    /// is elsewhere in the workspace is left working. The refusals are the ones
    /// removing a whole workspace applies, narrowed to one directory:
    /// [`AppState::refuse_removing_a_directory_that_is_not_builds`], and an
    /// agent working at the workspace root — its session is keyed at the root,
    /// so it is working in every directory of the workspace at once and the
    /// files being removed are the ones it is writing.
    pub(crate) fn workspace_remove_directory(
        &mut self,
        params: &Value,
    ) -> Result<VerbReply, String> {
        let workspace = self.workspace_to_change(params)?;
        self.refuse_recovery_directory_removal(&workspace)?;
        self.mark_device_lifecycle_dirty()?;
        let directory_id = require_str(params, "directory_id")?;
        let directory = workspace
            .directories
            .iter()
            .find(|directory| directory.id == directory_id || directory.source_id == directory_id)
            .cloned()
            .ok_or_else(|| format!("unknown directory_id: {directory_id}"))?;
        if directory.is_git && self.git_registration_filesystem_busy(&directory.source_path) {
            return Err(crate::reclaim::BUSY.into());
        }
        let path = Self::canonical_root(&directory.path);
        self.refuse_removing_a_directory_that_is_not_builds(&workspace, &path)?;
        if self.agent_working_at_root(&Self::canonical_root(&workspace.root)) {
            return Err("Stop running agents before removing the directory".to_string());
        }
        let workspace_revision = self
            .workspaces
            .topology_revision(&workspace.id)
            .ok_or_else(|| format!("unknown workspace_id: {}", workspace.id))?;
        let manifest_publication = self.workspaces.hold_manifest_publication(&workspace.id);
        let retirements = self.retire_everything_at(&path);
        Ok(VerbReply::deferred(DeferredWork::Git(Box::new(
            DeferredGit {
                call: Box::new(RemoveWorkspaceDirectory {
                    registry_root: self.workspaces.root().to_path_buf(),
                    storage_roots: self.workspaces.storage_roots(),
                    rift_root: self.project_worktrees_root(&workspace.project_id),
                    workspace_id: workspace.id.clone(),
                    workspace_root: workspace.root.clone(),
                    workspace_revision,
                    _manifest_publication: manifest_publication,
                    directory,
                    retirements,
                }),
                params: params.clone(),
                invalidates: true,
                registry_change: true,
                #[cfg(test)]
                gate: None,
            },
        ))))
    }

    fn refuse_recovery_directory_removal(&self, workspace: &Workspace) -> Result<(), String> {
        if workspace.status == WorkspaceStatus::RecoveryBlocked
            || self
                .workspaces
                .storage_anchor_for(&workspace.root)
                .checkout_cleanup_started(&workspace.root)
                .map_err(|error| {
                    format!(
                        "check workspace cleanup marker at {}: {error}",
                        workspace.root.display()
                    )
                })?
        {
            return Err(format!(
                "workspace {} is staged for manual recovery; directory removal is blocked",
                workspace.id
            ));
        }
        Ok(())
    }

    /// Everything that makes one directory not Build's to remove: the guards
    /// [`AppState::refuse_removing_what_is_not_builds`] reads over a whole
    /// root, narrowed to the one folder that is going.
    ///
    /// An adopted workspace is somebody else's working copy — Build found it,
    /// it did not make it — and the workspace Build adopts for a legacy
    /// project stands ON that project's repository, so its one directory is
    /// the source itself. A directory that resolves outside the root, or that
    /// holds a registered source repository, would take work with it that was
    /// never the workspace's.
    fn refuse_removing_a_directory_that_is_not_builds(
        &self,
        workspace: &Workspace,
        path: &Path,
    ) -> Result<(), String> {
        if !workspace.managed {
            return Err(
                "workspace.remove_directory: adopted checkouts are not Build's to remove"
                    .to_string(),
            );
        }
        let root = Self::canonical_root(&workspace.root);
        if !path.starts_with(&root) {
            return Err(
                "Cannot remove a workspace directory that resolves outside its workspace root"
                    .to_string(),
            );
        }
        if path == root {
            return Err(
                "Cannot remove a workspace directory that is the workspace root".to_string(),
            );
        }
        if self
            .projects
            .iter()
            .flat_map(|project| {
                std::iter::once(&project.repo_path)
                    .chain(project.sources.iter().map(|source| &source.path))
            })
            .any(|source| Self::canonical_root(source).starts_with(path))
        {
            return Err(
                "Cannot remove a workspace directory containing a source repository".to_string(),
            );
        }
        Ok(())
    }

    /// The workspace a directory verb was pointed at, with the filesystem free
    /// to change it.
    fn workspace_to_change(&mut self, params: &Value) -> Result<Workspace, String> {
        let workspace_id = require_str(params, "workspace_id")?;
        if self.workspace_manifest_busy(&workspace_id)
            || self.workspace_contains_pending_shell(&workspace_id)
        {
            return Err(crate::reclaim::BUSY.to_string());
        }
        if self.workspaces.get(&workspace_id).is_none() {
            self.adopt_legacy_workspaces()?;
        }
        self.workspaces
            .get(&workspace_id)
            .cloned()
            .ok_or_else(|| format!("unknown workspace_id: {workspace_id}"))
    }

    /// What the caller asked for one added directory to be made from, and the
    /// folder it mounts under — unique among the ones the workspace already
    /// has, so two directories named the same land beside each other.
    fn directory_seed(
        &self,
        workspace: &Workspace,
        params: &Value,
    ) -> Result<DirectorySeed, String> {
        let requested_name = params
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty());
        let base_branch = crate::app::projects::requested_base_branch(params);
        if let Some(source_id) = params.get("source_id").and_then(Value::as_str) {
            let source = self
                .sources_for(&workspace.project_id)?
                .into_iter()
                .find(|source| source.id == source_id)
                .ok_or_else(|| {
                    format!(
                        "unknown source_id {source_id} in project {}",
                        workspace.project_id
                    )
                })?;
            self.validate_secret_source(&source.path)?;
            self.refuse_source_directory_claim(&source.path)?;
            let name = requested_name.unwrap_or(&source.name).to_string();
            return Ok(DirectorySeed::Local(WorkspaceSource {
                mount: self.free_mount(workspace, &name),
                id: source.id,
                name,
                path: source.path,
                is_git: source.is_git,
                base_branch: base_branch.unwrap_or(source.base_branch),
            }));
        }
        if let Some(path) = params
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|path| !path.is_empty())
        {
            let path = crate::app::projects::canonical_source_path(&expand_tilde(path))?;
            self.validate_secret_source(&path)?;
            self.refuse_source_directory_claim(&path)?;
            self.refuse_another_projects_source(&workspace.project_id, &path)?;
            let inferred = path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_else(|| "directory".to_string());
            let name = requested_name.unwrap_or(&inferred).to_string();
            let mount = self.free_mount(workspace, &name);
            let is_git = path.join(".git").exists();
            return Ok(DirectorySeed::Local(WorkspaceSource {
                id: format!("dir-{mount}"),
                mount,
                name,
                is_git,
                base_branch: base_branch
                    .or_else(|| crate::worktree::git_default_branch(&path))
                    .unwrap_or_else(|| "main".to_string()),
                path,
            }));
        }
        let url = params
            .get("remote")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|url| !url.is_empty())
            .ok_or_else(|| {
                "workspace.add_directory: name a source_id, a path or a remote".to_string()
            })?;
        let url = &crate::remote_url::usable_remote_url(url)?;
        let inferred = crate::app::projects::repo_name_from_url(url);
        let name = requested_name.unwrap_or(&inferred).to_string();
        let mount = self.free_mount(workspace, &name);
        Ok(DirectorySeed::Remote {
            url: url.to_string(),
            requested_base: base_branch,
            source: WorkspaceSource {
                id: format!("dir-{mount}"),
                mount,
                name,
                path: PathBuf::new(),
                is_git: true,
                base_branch: String::new(),
            },
        })
    }

    /// A directory named by path must not be another project's source. A
    /// Git source becomes a checkout, which cuts a branch and writes a worktree
    /// registration into the repository it was cut from: a workspace has no
    /// claim to do that in a project it was not cut in. `project.add_source`
    /// refuses the same shape in the same words, so both doors into the
    /// capability agree.
    fn refuse_another_projects_source(&self, project_id: &str, path: &Path) -> Result<(), String> {
        let overlaps = self
            .projects
            .iter()
            .filter(|project| project.id != project_id)
            .flat_map(|project| {
                std::iter::once(&project.repo_path)
                    .chain(project.sources.iter().map(|source| &source.path))
            })
            .any(|source| {
                let source = Self::canonical_root(source);
                path.starts_with(&source) || source.starts_with(path)
            });
        if overlaps {
            return Err(format!(
                "source overlaps a registered project source: {}",
                path.display()
            ));
        }
        Ok(())
    }

    /// A folder name inside this workspace root that nothing is standing on.
    fn free_mount(&self, workspace: &Workspace, name: &str) -> String {
        let base = crate::app::projects::safe_mount_name(name);
        let taken = |candidate: &str| {
            workspace
                .directories
                .iter()
                .any(|directory| directory.path == workspace.root.join(candidate))
        };
        let mut mount = base.clone();
        let mut suffix = 2;
        while taken(&mount) {
            mount = format!("{base}-{suffix}");
            suffix += 1;
        }
        mount
    }
}

impl DirectorySeed {
    /// The source record the directory is registered from, whichever door it
    /// came in by. A remote's path is empty until the clone answers.
    fn source(&self) -> &WorkspaceSource {
        match self {
            DirectorySeed::Local(source) | DirectorySeed::Remote { source, .. } => source,
        }
    }
}
