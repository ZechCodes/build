//! Saved creation reservations use the ordinary unpublished workspace worker.
use super::*;

#[cfg(test)]
thread_local! {
    static PREPARATION_FAILURE: std::cell::RefCell<Option<Box<dyn FnOnce() -> String>>> = const { std::cell::RefCell::new(None) };
}
#[cfg(test)]
pub(in crate::app) fn fail_next_preparation_for_test(error: &str) {
    let error = error.to_string();
    fail_next_preparation_with_for_test(move || error);
}
#[cfg(test)]
pub(in crate::app) fn fail_next_preparation_with_for_test(fail: impl FnOnce() -> String + 'static) {
    PREPARATION_FAILURE.with_borrow_mut(|saved| *saved = Some(Box::new(fail)));
}
#[cfg(test)]
pub(super) fn take_preparation_failure() -> Option<String> {
    let fail = PREPARATION_FAILURE.with_borrow_mut(Option::take)?;
    Some(fail())
}

pub(in crate::app) enum WorkspaceCreationEvent {
    #[cfg(test)]
    MaterializedBeforeCheckpoint,
    Started,
    RolledBack {
        error: String,
    },
    Step {
        step: String,
        state: String,
        detail: Option<String>,
    },
    Checkpoint(Workspace),
    Residue {
        workspace: Workspace,
        error: String,
    },
}
pub(in crate::app) type WorkspaceCreationObserver =
    Arc<dyn Fn(WorkspaceCreationEvent) -> Result<(), String> + Send + Sync>;

impl AppState {
    pub(in crate::app) fn reserve_creation_workspace(
        &self,
        project_id: &str,
        params: &Value,
    ) -> Result<Workspace, String> {
        let sources = self
            .sources_for(project_id)?
            .into_iter()
            .map(|s| WorkspaceSource {
                id: s.id,
                name: s.name,
                mount: s.mount,
                path: s.path,
                is_git: s.is_git,
                base_branch: s.base_branch,
            })
            .collect::<Vec<_>>();
        if sources.is_empty() {
            return Err("workspace.create: project has no sources".into());
        }
        for source in &sources {
            self.refuse_creation_recovery_path(&source.path)?;
        }
        self.workspace_secret_source_policy().sources(&sources)?;
        let isolation = params
            .get("isolation")
            .and_then(Value::as_str)
            .map(|v| Isolation::from_wire(v).ok_or_else(|| format!("unknown isolation: {v}")))
            .transpose()?
            .unwrap_or_else(|| {
                self.project_isolation(self.projects.get(project_id).expect("resolved project"))
            });
        let mut workspace = self.workspaces.reserve_delivery_workspace(
            project_id,
            params["name"].as_str().unwrap_or_default(),
            &sources,
            isolation,
        )?;
        self.refuse_creation_recovery_path(&workspace.root)?;
        workspace.created_by_agent = params["made_by_agent"].as_bool().unwrap_or(false);
        workspace.remember_creation_name(params["name"].as_str().unwrap_or_default());
        Ok(workspace)
    }
    pub(in crate::app) fn prepare_creation_workspace(
        &mut self,
        reserved: &Workspace,
        observer: Option<WorkspaceCreationObserver>,
        no_prior_workspace_effects: bool,
    ) -> Result<DeferredGit, String> {
        self.mark_device_lifecycle_dirty()?;
        self.project_for(&reserved.project_id)?;
        if self.workspace_reclaim_reserved(&reserved.id) {
            return Err(crate::reclaim::BUSY.into());
        }
        let pending = WorkspaceRegistry::retry_sources(reserved);
        let sources = reserved
            .directories
            .iter()
            .map(|d| WorkspaceSource {
                id: d.source_id.clone(),
                name: d.name.clone(),
                mount: d
                    .path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
                path: d.source_path.clone(),
                is_git: d.is_git,
                base_branch: d.base_branch.clone(),
            })
            .collect::<Vec<_>>();
        let secret_sources = self.workspace_secret_source_policy();
        secret_sources.workspace(reserved)?;
        Ok(DeferredGit {
            call: Box::new(WorkspaceCreateWork {
                registry_root: self.workspaces.root().to_path_buf(),
                storage_roots: self.workspaces.storage_roots(),
                rift_root: self.project_worktrees_root(&reserved.project_id),
                workspace_id: reserved.id.clone(),
                workspace_name: reserved
                    .root
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
                workspace: reserved.clone(),
                unpublished: true,
                recover_existing: true,
                base_syncs: self.retry_sync_subjects(&reserved.project_id, &pending),
                sources,
                secret_sources,
                isolation: reserved.isolation,
                source_state: self.source_validation_handle(),
                synced: Default::default(),
                observer,
                no_prior_workspace_effects,
                checkout_unwind: Default::default(),
                _manifest_publication: self.workspaces.hold_manifest_publication(&reserved.id),
                #[cfg(test)]
                prepared_gate: None,
            }),
            params: Value::Null,
            invalidates: true,
            registry_change: true,
            #[cfg(test)]
            gate: None,
        })
    }
    pub(in crate::app) fn prepare_creation_cleanup(
        &mut self,
        reserved: &Workspace,
    ) -> Result<DeferredGit, String> {
        let mut work = self.prepare_creation_workspace(reserved, None, false)?;
        work.call = Box::new(CleanupCreation {
            work: work.call,
            registry_root: self.workspaces.root().to_path_buf(),
            storage_roots: self.workspaces.storage_roots(),
            reserved: reserved.clone(),
            rift_root: self.project_worktrees_root(&reserved.project_id),
        });
        Ok(work)
    }
}

struct CleanupCreation {
    work: Box<dyn DeferredGitWork>,
    registry_root: PathBuf,
    storage_roots: Arc<StorageRoots>,
    reserved: Workspace,
    rift_root: PathBuf,
}
impl DeferredGitWork for CleanupCreation {
    fn filesystem_paths(&self) -> Option<Vec<&std::path::Path>> {
        self.work.filesystem_paths()
    }

    fn run(&self, _: &Value) -> Result<Value, String> {
        let registry = WorkspaceRegistry::load(&self.registry_root)?;
        registry.validate_creation_cleanup(&self.reserved)?;
        cleanup_directories(&self.storage_roots, &self.reserved, &self.rift_root, false)?;
        match std::fs::remove_dir_all(&self.reserved.root) {
            Ok(()) => Ok(Value::Null),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Value::Null),
            Err(e) => Err(e.to_string()),
        }
    }
    fn invalidate(&self, app: &mut AppState) {
        self.work.invalidate(app);
    }
    fn invalidates_on_error(&self) -> bool {
        true
    }
}
/// A replay cannot prove an unrecorded Git ref was removed. Absence of its
/// checkout does not help: ref creation precedes checkout materialization.
/// The exemption requires durable not_started evidence excluding earlier
/// processes' effects and a positive typed report for every Git unwind in this
/// process. Replay from not_started may qualify; path absence alone never does.
pub(super) fn cleanup_directories(
    roots: &Arc<StorageRoots>,
    workspace: &Workspace,
    rift_root: &Path,
    unrecorded_refs_proven_absent: bool,
) -> Result<(), String> {
    if !unrecorded_refs_proven_absent
        && workspace.directories.iter().any(|directory| {
            directory.is_git
                && directory.status != crate::workspace::DirectoryStatus::Ready
                && directory.branch.is_none()
        })
    {
        return Err("Git rollback not proven: an uncheckpointed branch may remain".into());
    }
    verify_locks(roots, workspace)?;
    // All Git removals must succeed before removing any materialized directory.
    for directory in workspace
        .directories
        .iter()
        .rev()
        .filter(|d| d.is_git || d.branch.is_some())
    {
        cleanup_git_directory(directory, roots, rift_root)?;
    }
    for directory in workspace
        .directories
        .iter()
        .rev()
        .filter(|d| !d.is_git && d.branch.is_none())
    {
        if directory.path.exists() {
            remove_directory_with_rift_root(
                &directory.source_path,
                &directory.path,
                directory.effective_isolation.unwrap_or(workspace.isolation),
                rift_root,
            )
            .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Every way a failed creation is cleaned up asks this about all its checkouts
/// before it removes the first.
pub(super) fn verify_locks(roots: &StorageRoots, workspace: &Workspace) -> Result<(), String> {
    let checkouts = workspace.directories.iter().filter(|d| d.is_git);
    crate::isolation::location_lock::verify_all_removable(
        roots,
        checkouts.map(|d| (d.source_path.as_path(), d.path.as_path())),
    )
    .map_err(|e| e.to_string())
}

fn cleanup_git_directory(
    directory: &WorkspaceDirectory,
    storage_roots: &Arc<StorageRoots>,
    rift_root: &Path,
) -> Result<(), String> {
    let manager = WorktreeManager::new(
        &directory.source_path,
        directory.path.parent().unwrap_or(&directory.path),
    )
    .with_rift_registry_root(rift_root)
    .with_storage_roots(storage_roots);
    if let Some(branch) = &directory.branch {
        manager
            .remove(&Worktree {
                name: directory
                    .path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
                path: directory.path.clone(),
                recorded_branch: branch.clone(),
                base_branch: directory.base_branch.clone(),
            })
            .map_err(|e| e.to_string())?;
    } else if directory.path.exists() {
        manager
            .remove_checkout(&directory.path)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[test]
    fn journal_workspace_reservation_is_pure_and_reports_directory_progress() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        std::fs::create_dir(&source).unwrap();
        std::fs::write(source.join("data"), b"saved").unwrap();
        let mut app = AppState::new_unrooted(
            temp.path().join("workspaces"),
            "main",
            true,
            temp.path().join("mcp.sock").display().to_string(),
        );
        let project = app.add_project(source, "main".into());
        let reserved = app
            .reserve_creation_workspace(&project, &json!({"name":"first"}))
            .unwrap();
        assert!(!reserved.root.exists());
        let events = Arc::new(Mutex::new(Vec::new()));
        let saved_events = events.clone();
        let observer: WorkspaceCreationObserver = Arc::new(move |event| {
            saved_events.lock().unwrap().push(event);
            Ok(())
        });
        let work = app
            .prepare_creation_workspace(&reserved, Some(observer), true)
            .unwrap();
        let result = work.run().unwrap();
        assert_eq!(result["workspace_id"], reserved.id);
        let events = events.lock().unwrap();
        assert!(events.iter().any(|event| matches!(event, WorkspaceCreationEvent::Step { state, .. } if state == "running")));
        assert!(events.iter().any(
            |event| matches!(event, WorkspaceCreationEvent::Step { state, .. } if state == "done")
        ));
        assert!(events.iter().any(|event| matches!(event, WorkspaceCreationEvent::Checkpoint(workspace) if workspace.directories[0].status == crate::workspace::DirectoryStatus::Ready)));
    }

    #[test]
    fn creation_cleanup_refuses_unowned_root() {
        let temp = tempfile::tempdir().unwrap();
        let registry = WorkspaceRegistry::empty(temp.path().join("workspaces"));
        let reserved = registry
            .reserve_delivery_workspace("project", "first", &[], Isolation::Worktree)
            .unwrap();
        std::fs::create_dir_all(&reserved.root).unwrap();
        std::fs::write(reserved.root.join("foreign"), b"keep").unwrap();
        assert!(registry.validate_creation_cleanup(&reserved).is_err());
        assert!(reserved.root.join("foreign").exists());
    }
}
