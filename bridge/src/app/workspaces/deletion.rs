//! `workspace.delete`: stop everything standing in one workspace, hand its
//! checkouts back to the repositories they were cut from, then remove the root
//! and the record.
//!
//! The same three steps `project.delete` takes over a whole project's
//! workspaces at once (`app/projects/deletion.rs`), narrowed to one — and
//! narrowed deliberately rather than shared, because the project verb also
//! rewrites the config, unbinds that project's tasks and captures, and drops
//! the project itself, none of which a single workspace owns.
//!
//! Split the same way every filesystem verb here is: the decide half runs under
//! the app mutex and does nothing but refuse (an adopted checkout, a workspace
//! still provisioning, an agent mid-turn) and gather what the work needs; the
//! removal itself runs off the mutex through the deferred drain, because
//! unregistering worktrees and walking a tree away are both unbounded.

use super::branch_delete::{self, BranchDeleteFailure, BranchDeletion};
use super::reclaim::Reclaiming;
use super::removal_aliases::RemovalAliases;
use crate::app::git::deferred::DeferredGitWork;
use crate::app::runtime::sessions::TerminalCleanupCandidate;
use crate::app::{require_str, AppState, DeferredGit, DeferredWork, VerbReply};
use crate::reclaim::containment::{CheckoutCleanupMarker, ValidatedBoundary, WorkspaceBoundary};
use crate::timing::workspace_review::{self as profile, Stage};
use crate::tracker::{Actor, TaskEventKind};
use crate::workspace::{
    ManifestPublication, StorageRoots, TopologyRevision, Workspace, WorkspaceStatus,
};
use serde_json::{json, Value};
use std::cell::{Cell, RefCell};
use std::io::{self, ErrorKind};
use std::os::fd::OwnedFd;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const CHECKOUT_PATHS_CHANGED: &str = "busy: workspace checkout paths changed before removal";

#[cfg(test)]
type ReclaimCleanupHook = Box<dyn FnOnce(&Path)>;

#[cfg(test)]
thread_local! {
    static BEFORE_RECLAIM_CLEANUP: RefCell<Option<ReclaimCleanupHook>> = const { RefCell::new(None) };
    static BEFORE_RECLAIM_UNLINK: RefCell<Option<Box<dyn FnOnce()>>> = const { RefCell::new(None) };
}

#[cfg(test)]
pub(in crate::app) fn before_reclaim_cleanup_for_test(hook: impl FnOnce(&Path) + 'static) {
    BEFORE_RECLAIM_CLEANUP.set(Some(Box::new(hook)));
}

#[cfg(test)]
pub(in crate::app) fn before_reclaim_unlink_for_test(hook: impl FnOnce() + 'static) {
    BEFORE_RECLAIM_UNLINK.set(Some(Box::new(hook)));
}

/// What the drain removes, resolved before the mutex was released: the
/// checkouts to unregister from their sources, and the root to walk away.
pub(super) struct DeleteWorkspaceFiles {
    workspace_id: String,
    root: PathBuf,
    boundary: WorkspaceBoundary,
    storage_roots: Arc<StorageRoots>,
    rift_root: PathBuf,
    retirements: Vec<crate::reaper::Retirement>,
    terminal_cleanup: Vec<TerminalCleanupCandidate>,
    /// `(source repository, checkout inside the workspace)` per Git directory.
    checkouts: Vec<(PathBuf, PathBuf)>,
    /// The runs whose checkout lived under this root — the conversation the
    /// workspace owned, and anything adopted below it.
    run_ids: Vec<String>,
    /// Aliases whose root and every checkout belong to the removed tree.
    aliases: Vec<(String, TopologyRevision)>,
    physical_aliases: RemovalAliases,
    /// The workspace as it stood when the removal was decided.
    workspace: Workspace,
    removal: Removal,
    cleanup_marker: RefCell<Option<CheckoutCleanupMarker>>,
    rollback_blocked: Cell<bool>,
    _manifest_publications: Vec<ManifestPublication>,
}

/// What a removal does beyond taking the files.
pub(super) enum Removal {
    /// `workspace.delete`, by whoever asked: nothing. A plain delete is not
    /// history and records nothing.
    Delete(Actor),
    /// Done: writes the workspace into the registry's history before its
    /// files go, and deletes the branches it was asked to.
    Finish(Finishing),
    /// `workspace.reclaim`: takes the branch each directory carries once the
    /// checkouts are gone, and records on the tasks how each went.
    Reclaim(Box<Reclaiming>),
}

impl Removal {
    /// Tasks known before settlement. A finish notes the tasks linking its
    /// branches through versioned task writes, which need no claim.
    fn noted_tasks(&self) -> Vec<&str> {
        match self {
            Self::Reclaim(reclaiming) => reclaiming.task_ids().collect(),
            Self::Finish(_) | Self::Delete(_) => Vec::new(),
        }
    }

    /// Whether the user asked for it, which takes the alerts in its agents'
    /// threads along. Only the user can press Done.
    fn is_the_users(&self) -> bool {
        match self {
            Self::Delete(actor) => matches!(actor, Actor::User),
            Self::Finish(_) => true,
            Self::Reclaim(reclaiming) => matches!(reclaiming.actor, Actor::User),
        }
    }
}

/// What a Done does beyond a delete: where it writes the record of what it
/// finished, and the local branches it deletes once the checkouts are gone.
pub(super) struct Finishing {
    pub(super) registry_root: PathBuf,
    pub(super) branches: Vec<BranchDeletion>,
    pub(super) merged: bool,
}

struct CheckoutRegistration<'a> {
    source: &'a Path,
    path: &'a Path,
    name: String,
    repository: git2::Repository,
}

impl DeferredGitWork for DeleteWorkspaceFiles {
    fn removal_scope(&self) -> Option<super::removal_scope::RemovalScope<'_>> {
        Some(super::removal_scope::RemovalScope {
            workspaces: std::iter::once(self.workspace_id.as_str())
                .chain(self.aliases.iter().map(|(id, _)| id.as_str()))
                .collect(),
            runs: &self.run_ids,
            tasks: self.removal.noted_tasks(),
        })
    }

    fn filesystem_paths(&self) -> Option<Vec<&Path>> {
        Some(
            std::iter::once(self.root.as_path())
                .chain(self.workspace.directories.iter().flat_map(|directory| {
                    [directory.path.as_path(), directory.source_path.as_path()]
                }))
                .collect(),
        )
    }

    fn git_removal_sources(&self) -> Vec<&Path> {
        self.workspace
            .directories
            .iter()
            .filter(|directory| directory.is_git)
            .map(|directory| directory.source_path.as_path())
            .collect()
    }

    fn checkout_removal_root(&self) -> Option<&Path> {
        Some(self.boundary.expected_root())
    }

    fn run(&self, _: &Value) -> Result<Value, String> {
        {
            let _preflight = profile::stage(Stage::RemovalPreflight);
            self.validate_physical_aliases()?;
            self.cleanup_boundary()?;
            self.verify_locks()?;
        }
        // Done writes down what it finished before it removes anything: a
        // removal that fails halfway must not lose the record of where the
        // work was left. It measures the Git work once more here, off the
        // mutex, so nothing that landed since the click is deleted unseen.
        let finished = match &self.removal {
            Removal::Finish(finishing) => {
                let mut workspace = self.workspace.clone();
                let registry = crate::workspace::WorkspaceRegistry::load(&finishing.registry_root)?;
                Some(registry.record_finished(&mut workspace)?)
            }
            Removal::Delete(_) | Removal::Reclaim(_) => None,
        };
        for retirement in &self.retirements {
            let _wait = profile::stage(Stage::ProcessRetirement);
            if !retirement.wait(crate::orchestrator::CHECKOUT_REAP_WAIT) {
                return Err("Workspace cleanup stopped because a process did not exit; workspace files were preserved. Retry the deletion".into());
            }
        }
        if !self.retirements.is_empty() {
            self.validate_physical_aliases()?;
        }
        let registrations = self.checkout_registrations()?;
        // A lock taken while the processes were stopping still counts.
        self.verify_locks()?;
        let budget = crate::reclaim::Budget::new(
            u64::MAX,
            std::time::Duration::from_secs(24 * 60 * 60),
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        );
        let files = profile::stage(Stage::RemoveFiles);
        if let Removal::Reclaim(reclaiming) = &self.removal {
            self.remove_reclaimed_files(reclaiming, &registrations, &budget)?;
        } else {
            let guard = self.cleanup_boundary()?;
            let marker = guard.mark_cleanup_started().map_err(|error| {
                format!(
                    "Workspace cleanup could not mark {}: {error}. Retry the deletion",
                    self.root.display()
                )
            })?;
            *self.cleanup_marker.borrow_mut() = Some(marker);
            self.remove_files(&guard, &registrations, &budget, &[])?;
        }
        drop(files);
        Ok(self.take_branches(finished))
    }

    fn wake_delivery_after_refusal(&self, app: &AppState) -> bool {
        self.cleanup_marker.borrow().is_none()
            && matches!(
                app.workspaces
                    .storage_anchor_for(self.boundary.expected_root())
                    .checkout_cleanup_started(self.boundary.expected_root()),
                Ok(false)
            )
    }

    /// A partial removal still invalidates reads. Keep the workspace row
    /// if rollback was blocked and its manifest is in the staging directory.
    fn invalidates_on_error(&self) -> bool {
        !self.rollback_blocked.get()
    }

    fn invalidate(&self, app: &mut AppState) {
        if app.workspaces.get(&self.workspace_id).is_some() {
            if let Err(error) = app
                .workspaces
                .reload_workspace(&self.workspace_id, &self.root)
            {
                eprintln!("reload workspace after delete: {error}");
            }
        }
        app.refresh_workspace_snapshot_observation(&self.workspace_id);
        app.publish_read_metadata();
    }

    fn settle(&self, app: &mut AppState, result: Value) -> Result<crate::app::VerbReply, String> {
        for candidate in &self.terminal_cleanup {
            app.reap_terminal_candidate(candidate);
        }
        let removed_by = if self.removal.is_the_users() {
            crate::tracker::Actor::User
        } else {
            crate::tracker::Actor::Build
        };
        let _cleanup = app.complete_workspace_delete(
            &self.workspace,
            &self.run_ids,
            &self.aliases,
            &removed_by,
        )?;
        // A failed durable delete leaves its owner's checkout held even
        // after the filesystem worker has removed the root.
        if let Some(marker) = self.cleanup_marker.take() {
            if let Err(error) = marker.clear() {
                eprintln!(
                    "clear workspace cleanup marker at {}: {error}",
                    self.root.display()
                );
            }
        }
        match &self.removal {
            Removal::Finish(finishing) if result["branch_deleted"] == true => {
                for branch in finishing.branches.iter().map(BranchDeletion::branch) {
                    app.note_branch_deleted(
                        &self.workspace.project_id,
                        &self.workspace_id,
                        branch,
                        result["branch_reason"].as_str(),
                    );
                }
            }
            Removal::Reclaim(reclaiming) => {
                app.note_workspace_reclaimed(&self.workspace, reclaiming);
                let branches = result["branches"].as_array().cloned().unwrap_or_default();
                app.note_reclaimed_branches(&self.workspace, &reclaiming.actor, &branches);
            }
            Removal::Finish(_) | Removal::Delete(_) => {}
        }
        Ok(result.into())
    }
}

impl DeleteWorkspaceFiles {
    fn cleanup_boundary(&self) -> Result<ValidatedBoundary, String> {
        self.boundary
            .validate_removal()
            .map_err(|error| self.cleanup_refusal(error))
    }

    /// Every checkout before any file: one locked by the user keeps them all.
    fn verify_locks(&self) -> Result<(), String> {
        let checkouts = self
            .checkouts
            .iter()
            .map(|(source, path)| (source.as_path(), path.as_path()));
        crate::isolation::location_lock::verify_all_removable(&self.storage_roots, checkouts)
            .map_err(|error| self.cleanup_refusal(error))
    }

    fn cleanup_refusal(&self, error: impl std::fmt::Display) -> String {
        format!(
            "Workspace cleanup refused at {}: {error}. Retry the deletion",
            self.root.display()
        )
    }

    fn remove_reclaimed_files(
        &self,
        reclaiming: &Reclaiming,
        registrations: &[CheckoutRegistration<'_>],
        budget: &crate::reclaim::Budget,
    ) -> Result<(), String> {
        let original = self
            .boundary
            .validate()
            .map_err(|error| self.cleanup_refusal(error))?;
        let checkouts = self
            .boundary
            .pin_reclaim_checkouts(&original)
            .map_err(|error| self.cleanup_refusal(error))?;
        if !self.physical_aliases.reclaim_physically_current() {
            return Err(CHECKOUT_PATHS_CHANGED.into());
        }
        let (staged, marker) = original
            .stage_reclaim(&checkouts)
            .map_err(|error| self.cleanup_refusal(error))?;
        if let Err(refusal) = self.check_staged_reclaim(reclaiming, &original, &staged, &checkouts)
        {
            return Err(self.rollback_reclaim_refusal(&original, &staged, marker, &refusal));
        }

        if let Err(error) = staged.check_pinned_checkouts(&checkouts) {
            let refusal = self.cleanup_failure(error);
            return Err(self.rollback_reclaim_refusal(&original, &staged, marker, &refusal));
        }
        #[cfg(test)]
        if let Some(hook) = BEFORE_RECLAIM_UNLINK.take() {
            hook();
        }
        if let Err(error) = staged.remove_pinned_contents_tracked(budget, &checkouts) {
            let unlinked = error.unlinked();
            let refusal = self.cleanup_failure(error.into_inner());
            if !unlinked {
                return Err(self.rollback_reclaim_refusal(&original, &staged, marker, &refusal));
            }
            *self.cleanup_marker.borrow_mut() = Some(marker);
            return Err(self.rollback_reclaim_failure(&original, &staged, &refusal));
        }
        *self.cleanup_marker.borrow_mut() = Some(marker);
        self.finish_removed_files(&staged, registrations, budget)
            .map_err(|failure| self.rollback_reclaim_failure(&original, &staged, &failure))
    }

    fn rollback_reclaim_refusal(
        &self,
        original: &ValidatedBoundary,
        staged: &ValidatedBoundary,
        marker: CheckoutCleanupMarker,
        refusal: &str,
    ) -> String {
        if let Err(error) = original.restore_reclaim(staged) {
            return self.rollback_failure(staged, refusal, error);
        }
        match marker.clear() {
            Ok(()) => refusal.to_owned(),
            Err(error) => format!("{refusal}. Could not clear the cleanup marker: {error}"),
        }
    }

    fn rollback_failure(
        &self,
        staged: &ValidatedBoundary,
        refusal: &str,
        error: io::Error,
    ) -> String {
        self.rollback_blocked.set(true);
        format!(
            "{refusal}. Could not restore the workspace without replacing its path: {error}. Staged workspace: {}",
            staged.expected_root().display()
        )
    }

    fn rollback_reclaim_failure(
        &self,
        original: &ValidatedBoundary,
        staged: &ValidatedBoundary,
        failure: &str,
    ) -> String {
        match original.restore_reclaim(staged) {
            Ok(()) => failure.to_owned(),
            Err(error) => self.rollback_failure(staged, failure, error),
        }
    }

    fn check_staged_reclaim(
        &self,
        reclaiming: &Reclaiming,
        original: &ValidatedBoundary,
        staged: &ValidatedBoundary,
        checkouts: &[(PathBuf, OwnedFd)],
    ) -> Result<(), String> {
        staged
            .check_pinned_checkouts(checkouts)
            .map_err(|error| self.cleanup_refusal(error))?;
        reclaiming.validate_git(&self.workspace, checkouts)?;
        #[cfg(test)]
        if let Some(hook) = BEFORE_RECLAIM_CLEANUP.take() {
            hook(staged.expected_root());
        }
        if !self.physical_aliases.reclaim_physically_current() {
            return Err(CHECKOUT_PATHS_CHANGED.into());
        }
        original
            .check_reclaim_destination()
            .map_err(|error| self.cleanup_refusal(error))?;
        staged
            .check_pinned_checkouts(checkouts)
            .map_err(|error| self.cleanup_refusal(error))
    }

    fn remove_files(
        &self,
        guard: &ValidatedBoundary,
        registrations: &[CheckoutRegistration<'_>],
        budget: &crate::reclaim::Budget,
        checkouts: &[(PathBuf, OwnedFd)],
    ) -> Result<(), String> {
        guard
            .remove_pinned_contents(budget, checkouts)
            .map_err(|error| self.cleanup_failure(error))?;
        self.finish_removed_files(guard, registrations, budget)
    }

    fn finish_removed_files(
        &self,
        guard: &ValidatedBoundary,
        registrations: &[CheckoutRegistration<'_>],
        budget: &crate::reclaim::Budget,
    ) -> Result<(), String> {
        // The working trees are already gone through pinned descriptors. Let
        // libgit2 remove only its own administrative files, then ask Rift to
        // collect records whose directories have disappeared.
        for registration in registrations {
            let path = registration.path;
            match registration.repository.find_worktree(&registration.name) {
                Ok(worktree) => {
                    crate::isolation::location_lock::prune(&worktree, path, false).map_err(
                        |error| {
                            format!(
                                "Workspace cleanup failed at {}: {error}. Retry the deletion",
                                path.display()
                            )
                        },
                    )?;
                }
                Err(error) if error.code() == git2::ErrorCode::NotFound => {}
                Err(error) => {
                    return Err(format!(
                        "Workspace cleanup failed at {}: {error}. Retry the deletion",
                        path.display()
                    ))
                }
            }
        }
        for registration in registrations {
            let path = registration.path;
            crate::worktree::WorktreeManager::new(
                registration.source,
                path.parent().unwrap_or(path),
            )
            .with_rift_registry_root(&self.rift_root)
            .prune();
        }
        guard.finish_remove_workspace(budget).map_err(|error| {
            format!(
                "Workspace cleanup failed at {}: {error}. Retry the deletion",
                self.root.display()
            )
        })?;
        Ok(())
    }

    fn cleanup_failure(&self, error: io::Error) -> String {
        format!(
            "Workspace cleanup failed at {}: {error}. Retry the deletion",
            self.root.display()
        )
    }

    fn validate_physical_aliases(&self) -> Result<(), String> {
        if !self.physical_aliases.physically_current() {
            return Err(CHECKOUT_PATHS_CHANGED.into());
        }
        Ok(())
    }

    /// Open sources before removing any files. Managed mounts include the
    /// workspace name in their registered key, so read it with the manifest
    /// still present.
    fn checkout_registrations(&self) -> Result<Vec<CheckoutRegistration<'_>>, String> {
        let mut registrations = Vec::new();
        for (source, path) in &self.checkouts {
            self.boundary.validate_removal().map_err(|error| {
                format!(
                    "Workspace cleanup refused at {}: {error}. Retry the deletion",
                    self.root.display()
                )
            })?;
            let name = crate::isolation::checkout_name(path)
                .ok_or_else(|| "Workspace checkout has no registered name".to_string())?;
            if let Some(repository) = open_checkout_source(source)? {
                registrations.push(CheckoutRegistration {
                    source,
                    path,
                    name,
                    repository,
                });
            }
        }
        Ok(registrations)
    }

    /// The files are gone: take the branches the removal was asked to, and
    /// answer. Done says how its branch went beside the record of what it
    /// finished; a reclaim answers as a delete does, with what became of each
    /// branch in each repository beside it (`reclaimed_branch`).
    fn take_branches(&self, finished: Option<crate::workspace::WorkspaceFinish>) -> Value {
        match (&self.removal, finished) {
            (Removal::Finish(finishing), Some(finished)) => {
                let mut answer = json!({
                    "complete": finished.complete,
                    "repositories": finished.repositories,
                    "deleted": true,
                });
                note_branch_outcome(&mut answer, &finishing.branches);
                answer
            }
            (Removal::Reclaim(reclaiming), _) => {
                let branches: Vec<Value> = branch_delete::delete_each(&reclaiming.branches)
                    .iter()
                    .map(|(deletion, outcome)| reclaimed_branch(deletion, outcome))
                    .collect();
                json!({ "workspace_id": self.workspace_id, "deleted": true, "branches": branches })
            }
            _ => json!({ "workspace_id": self.workspace_id, "deleted": true }),
        }
    }
}

fn open_checkout_source(source: &Path) -> Result<Option<git2::Repository>, String> {
    // The filesystem distinguishes a vanished source from an existing
    // directory whose Git metadata libgit2 may also report as NotFound.
    let repository = match std::fs::metadata(source) {
        Ok(metadata) if metadata.is_dir() => {
            git2::Repository::open(source).map_err(|error| error.to_string())
        }
        Ok(_) => return Ok(None),
        Err(error) if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            return Ok(None);
        }
        Err(error) => Err(error.to_string()),
    };
    repository.map(Some).map_err(|error| {
        format!(
            "Workspace cleanup cannot open source {}: {error}. Retry the deletion",
            source.display()
        )
    })
}

/// Delete the branches a Done was asked to take, now the checkouts holding
/// them are gone, and say how that went beside the rest of the answer. Only a
/// Done that was asked says anything about a branch.
fn note_branch_outcome(answer: &mut Value, branches: &[BranchDeletion]) {
    if branches.is_empty() {
        return;
    }
    match branch_delete::delete_all(branches) {
        Ok(()) => answer["branch_deleted"] = json!(true),
        Err(failure) => {
            answer["branch_deleted"] = json!(failure.recovery_failed());
            answer["branch_reason"] = json!(failure.reason());
        }
    }
}

impl AppState {
    /// Delete one workspace: its agents and terminals stop, its checkouts are
    /// unregistered, its root is removed, and its record leaves the listing.
    ///
    /// Answers the completion shape straight away, exactly as `project.delete`
    /// does — the acknowledgement and the drain's real answer are one type, so
    /// a client reads the same value whichever half it sees.
    pub(crate) fn workspace_delete(
        &mut self,
        params: &Value,
        by: &Actor,
    ) -> Result<VerbReply, String> {
        self.mark_device_lifecycle_dirty()?;
        let workspace = self.workspace_to_remove(params)?;
        let boundary = self.refuse_removing_what_is_not_builds(&workspace)?;
        if workspace.status == WorkspaceStatus::Provisioning {
            return Err(
                "Wait for workspace provisioning to finish before deleting the workspace"
                    .to_string(),
            );
        }
        self.remove_workspace(&workspace, params, Removal::Delete(by.clone()), boundary)
            .map(VerbReply::deferred)
    }

    /// The workspace a removing verb was pointed at, with the filesystem free
    /// to remove it. Both `workspace.delete` and Done start here.
    pub(super) fn workspace_to_remove(&mut self, params: &Value) -> Result<Workspace, String> {
        let workspace_id = require_str(params, "workspace_id")?;
        // A workspace `workspace.reclaim` or the reclaim service is measuring
        // is theirs until they are done with it.
        if self.workspace_removal_busy(&workspace_id)
            || self.workspace_reserved(&workspace_id)
            || self.workspace_contains_pending_shell(&workspace_id)
        {
            return Err(crate::reclaim::BUSY.to_string());
        }
        if self.workspaces.get(&workspace_id).is_none() {
            self.adopt_legacy_workspaces()?;
            if self.workspace_removal_busy(&workspace_id) || self.workspace_reserved(&workspace_id)
            {
                return Err(crate::reclaim::BUSY.into());
            }
        }
        let workspace = self
            .workspaces
            .get(&workspace_id)
            .cloned()
            .ok_or_else(|| format!("unknown workspace_id: {workspace_id}"))?;
        if workspace.suspension.is_some() {
            return Err(crate::workspace::SUSPENDED_REMOVAL_REFUSAL.into());
        }
        if workspace.locked {
            return Err(crate::workspace::LOCKED_REFUSAL.to_string());
        }
        Ok(workspace)
    }

    /// Stop everything standing in this workspace and hand its removal to the
    /// drain. `removal` says what else goes with it: a Done writes the record
    /// of what was finished on the way out and deletes the branches it was
    /// asked to; a reclaim takes the workspace's branches.
    pub(super) fn remove_workspace(
        &mut self,
        workspace: &Workspace,
        params: &Value,
        removal: Removal,
        boundary: WorkspaceBoundary,
    ) -> Result<DeferredWork, String> {
        let root = boundary
            .validate_removal()
            .map_err(|error| format!("Workspace root is outside managed storage: {error}"))?
            .expected_root()
            .to_path_buf();
        if self.agent_working_within(&root) {
            return Err("Stop running agents before deleting the workspace".to_string());
        }
        // Refuse a known config failure before stopping processes or deleting
        // files. Keep the current policy until the removal actually succeeds.
        self.persist_config(&self.config_value(
            &self.projects_dir,
            self.default_harness,
            self.isolation,
        ))?;
        self.preserve_project_task_identities(&workspace.project_id)?;
        // A merged Done closes linked open tasks only after identity
        // preservation succeeds. Keep the close notices queued until the
        // corresponding owner is durably deleted. A later disk failure
        // does not undo the completed work or reopen its tasks.
        if matches!(&removal, Removal::Finish(finishing) if finishing.merged) {
            self.complete_tasks_of_finished_workspace(&workspace.project_id, &workspace.id);
        }
        let run_ids = self.runs_under(&root);
        let aliases: Vec<_> = self
            .workspace_aliases_within(&workspace.id, &root)
            .filter_map(|alias| {
                self.workspaces
                    .topology_revision(&alias.id)
                    .map(|revision| (alias.id.clone(), revision))
            })
            .collect();
        let manifest_publications = std::iter::once(workspace.id.as_str())
            .chain(aliases.iter().map(|(id, _)| id.as_str()))
            .map(|id| self.workspaces.hold_manifest_publication(id))
            .collect();
        let terminal_cleanup = self
            .session_registry
            .terminal_cleanup_candidates()
            .into_iter()
            .filter(|candidate| candidate.key().root.starts_with(&root))
            .collect();
        let retirements = self.retire_workspace_subtree_sessions(&root);
        Ok(DeferredWork::Git(Box::new(DeferredGit {
            call: Box::new(DeleteWorkspaceFiles {
                workspace_id: workspace.id.clone(),
                root: workspace.root.clone(),
                boundary,
                storage_roots: self.workspaces.storage_roots(),
                rift_root: self.project_worktrees_root(&workspace.project_id),
                retirements,
                terminal_cleanup,
                checkouts: checkouts_of(workspace),
                run_ids,
                aliases,
                physical_aliases: RemovalAliases::capture(self, &workspace.id, &root),
                workspace: workspace.clone(),
                removal,
                cleanup_marker: RefCell::new(None),
                rollback_blocked: Cell::new(false),
                _manifest_publications: manifest_publications,
            }),
            params: params.clone(),
            invalidates: true,
            registry_change: true,
            #[cfg(test)]
            gate: self.off_lock_gate.clone(),
        })))
    }

    /// Everything that makes this workspace not Build's to remove, whether the
    /// removal is a delete or a Done. Read before a single file is touched, so
    /// a refusal costs nothing.
    ///
    /// An adopted checkout is somebody else's working copy: Build found it, it
    /// did not make it, and it does not have the record of what it was cut
    /// from to hand it back. The other two are the guards `project.delete`
    /// applies, for the same reason — a root that contains somebody's source
    /// repository, or a checkout that resolves out of the root through a link,
    /// would take work with it that was never the workspace's.
    pub(super) fn refuse_removing_what_is_not_builds(
        &self,
        workspace: &Workspace,
    ) -> Result<WorkspaceBoundary, String> {
        if workspace.locked {
            return Err(crate::workspace::LOCKED_REFUSAL.to_string());
        }
        if !workspace.managed {
            return Err(
                "Build cannot remove an adopted checkout. Only workspaces Build created can be deleted."
                    .to_string(),
            );
        }
        let boundary = WorkspaceBoundary::new(
            self.workspaces.storage_anchor_for(&workspace.root),
            &workspace.root,
            workspace
                .directories
                .iter()
                .map(|directory| directory.path.clone())
                .collect(),
        )
        .ok_or_else(|| "Cannot delete a workspace outside its managed storage".to_string())?;
        let root = boundary
            .validate_removal()
            .map_err(|error| {
                format!("Cannot delete a workspace outside its managed storage: {error}")
            })?
            .expected_root()
            .to_path_buf();
        if self
            .workspace_aliases_within(&workspace.id, &root)
            .any(|alias| alias.locked)
        {
            return Err(crate::workspace::LOCKED_REFUSAL.into());
        }
        if self
            .projects
            .iter()
            .flat_map(|project| {
                std::iter::once(&project.repo_path)
                    .chain(project.sources.iter().map(|source| &source.path))
            })
            .any(|path| Self::canonical_root(path).starts_with(&root))
        {
            return Err("Cannot delete a workspace containing a source repository".to_string());
        }
        if workspace
            .directories
            .iter()
            .any(|directory| !Self::canonical_root(&directory.path).starts_with(&root))
        {
            return Err(
                "Cannot delete a workspace whose source checkout resolves outside its managed root"
                    .to_string(),
            );
        }
        Ok(boundary)
    }

    pub(super) fn workspace_aliases_within<'a>(
        &'a self,
        workspace_id: &'a str,
        root: &'a Path,
    ) -> impl Iterator<Item = &'a Workspace> + 'a {
        self.workspaces.iter().filter(move |alias| {
            alias.id != workspace_id
                && self.cached_snapshot_root(&alias.root).starts_with(root)
                && alias
                    .directories
                    .iter()
                    .all(|directory| self.cached_snapshot_root(&directory.path).starts_with(root))
        })
    }

    /// Every other workspace with its root or a checkout inside `root`, or
    /// around it: what it links to depends on these files too, whether or
    /// not deletion could retire it.
    pub(super) fn workspaces_sharing<'a>(
        &'a self,
        workspace_id: &'a str,
        root: &'a Path,
    ) -> impl Iterator<Item = &'a Workspace> + 'a {
        self.workspaces.iter().filter(move |other| {
            other.id != workspace_id
                && std::iter::once(&other.root)
                    .chain(other.directories.iter().map(|directory| &directory.path))
                    .map(|path| self.cached_snapshot_root(path))
                    .any(|path| path.starts_with(root) || root.starts_with(&path))
        })
    }

    /// The runs whose checkout stands inside `root`: the conversation the
    /// workspace owns, and anything adopted below it. Resolved now, because
    /// once the tree is gone there is no path left to match on.
    fn runs_under(&self, root: &Path) -> Vec<String> {
        self.runs
            .iter()
            .filter(|(_, active)| Self::canonical_root(&active.worktree.path).starts_with(root))
            .map(|(run_id, _)| run_id.clone())
            .collect()
    }

    /// Directory removal retires the whole subtree's sessions and queued work.
    pub(super) fn retire_everything_at(&mut self, root: &Path) -> Vec<crate::reaper::Retirement> {
        self.delivery_queue
            .retain_queued(|turn| !turn.root.starts_with(root));
        self.retire_workspace_subtree_sessions(root)
    }

    /// Stop agent and shell processes without changing their queued turns.
    /// The workspace deletion settles each owner's queue after its store delete.
    pub(super) fn retire_workspace_subtree_sessions(
        &mut self,
        root: &Path,
    ) -> Vec<crate::reaper::Retirement> {
        let mut roots: Vec<PathBuf> = self
            .session_registry
            .tab_keys()
            .into_iter()
            .map(|key| key.root)
            .filter(|tab_root| tab_root.starts_with(root) && tab_root != root)
            .collect();
        roots.sort();
        roots.dedup();
        roots.insert(0, root.to_path_buf());
        let mut retirements = Vec::new();
        for agents_root in &roots {
            retirements.extend(self.retire_workspace_agent_sessions(agents_root));
        }
        let keys: Vec<_> = self
            .session_registry
            .tab_keys()
            .into_iter()
            .filter(|key| key.root.starts_with(root))
            .collect();
        for key in keys {
            if let Some(retirement) = self.retire_tab(&key, "closed") {
                retirements.push(retirement);
            }
        }
        retirements
    }

    /// What a reclaim did with each branch the workspace carried, on every
    /// task linking the workspace or that branch, quietly and under whoever
    /// reclaimed, like the reclaim itself: the answer's own entry for that
    /// branch and repository, as `branch_deleted` or `branch_kept`.
    fn note_reclaimed_branches(
        &mut self,
        workspace: &Workspace,
        actor: &Actor,
        branches: &[Value],
    ) {
        for entry in branches {
            let (kind, payload) = reclaimed_branch_event(workspace, entry);
            let branch = entry["branch"].as_str().unwrap_or_default();
            let tasks = self.tasks_linking_workspace_or_branch(
                &workspace.project_id,
                &workspace.id,
                branch,
            );
            for task in tasks {
                if let Err(error) = self.record_quiet_event(&task.id, actor, kind, payload.clone())
                {
                    eprintln!(
                        "note reclaimed branch {branch} on #{}: {error}",
                        task.number
                    );
                }
            }
        }
    }

    /// The files are gone: drop the runs that lived in them and the record
    /// that listed them, so `workspace.list` stops naming it.
    fn complete_workspace_delete(
        &mut self,
        workspace: &Workspace,
        run_ids: &[String],
        aliases: &[(String, TopologyRevision)],
        removed_by: &crate::tracker::Actor,
    ) -> Result<crate::compaction::CompactionCleanup, String> {
        for run_id in run_ids {
            if let Some(store) = &self.store {
                store
                    .delete_run_retaining_inbox_messages(run_id, &workspace.project_id, removed_by)
                    .map_err(|error| {
                        format!("delete workspace conversation: {error}; retry the deletion")
                    })?;
            }
            self.runs.remove(run_id);
            self.forget_session_owner(run_id);
            self.forget_run(run_id);
        }
        let mut removed_workspaces = vec![workspace.id.clone()];
        removed_workspaces.extend(
            aliases
                .iter()
                .filter(|(id, revision)| {
                    self.workspaces.topology_revision(id).as_ref() == Some(revision)
                })
                .map(|(id, _)| id.clone()),
        );
        let cleanup = self.cleanup_deleted_workspace_compaction(&removed_workspaces);
        for id in removed_workspaces {
            self.workspaces.forget(&id);
        }
        self.notify_icons_changed();
        self.note_board_lists_changed(crate::changes::BoardLists::WORKSPACES);
        Ok(cleanup)
    }
}

/// A reclaim deleted the branch.
const BRANCH_DELETED: &str = "deleted";
/// A reclaim left the branch where it was, and says why.
const BRANCH_KEPT: &str = "kept";
/// A checkout moved onto the branch while it was deleted, and putting it back
/// failed: the ref is gone, and the reason names the commit to restore.
const BRANCH_RESTORE_FAILED: &str = "restore_failed";

/// What became of one branch in one repository, as the reclaim answers it:
/// `{ source_id, repository, branch, outcome, reason? }`.
fn reclaimed_branch(deletion: &BranchDeletion, outcome: &Result<(), BranchDeleteFailure>) -> Value {
    let word = match outcome {
        Ok(()) => BRANCH_DELETED,
        Err(failure) if failure.recovery_failed() => BRANCH_RESTORE_FAILED,
        Err(_) => BRANCH_KEPT,
    };
    let mut entry = json!({
        "source_id": deletion.source_id(),
        "repository": deletion.repo().display().to_string(),
        "branch": deletion.branch(),
        "outcome": word,
    });
    if let Err(failure) = outcome {
        entry["reason"] = json!(failure.reason());
    }
    entry
}

/// The timeline entry for one of those: the same fields, and the workspace.
/// A branch whose restoration failed is gone, so it reads as deleted, with
/// the reason.
fn reclaimed_branch_event(workspace: &Workspace, entry: &Value) -> (TaskEventKind, Value) {
    let mut payload = entry.clone();
    payload["workspace_id"] = json!(workspace.id);
    payload["workspace_name"] = json!(workspace.name);
    payload["reclaimed"] = json!(true);
    let kind = if entry["outcome"] == BRANCH_KEPT {
        TaskEventKind::BranchKept
    } else {
        TaskEventKind::BranchDeleted
    };
    (kind, payload)
}

/// Every Git directory of the workspace that is a real isolated checkout, as
/// `(what it was cut from, where it landed)`. A directory that is only a copy
/// has nothing to unregister and is removed with the root.
fn checkouts_of(workspace: &Workspace) -> Vec<(PathBuf, PathBuf)> {
    workspace
        .directories
        .iter()
        .filter(|directory| {
            directory.is_git
                && (directory.effective_isolation.is_some()
                    || crate::isolation::Isolation::of(&directory.path).is_some())
        })
        .map(|directory| (directory.source_path.clone(), directory.path.clone()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn said(outcome: Result<(), BranchDeleteFailure>) -> Value {
        let deletion = BranchDeletion::for_tests(Path::new("/repos/second"), "source-2", "build/x");
        reclaimed_branch(&deletion, &outcome)
    }

    /// Each outcome, by its word, naming the repository it happened in.
    #[test]
    fn a_reclaimed_branch_says_its_repository_and_what_became_of_it() {
        assert_eq!(
            said(Ok(())),
            json!({
                "source_id": "source-2",
                "repository": "/repos/second",
                "branch": "build/x",
                "outcome": "deleted",
            })
        );
        let kept = said(Err(BranchDeleteFailure::Refused(
            "Build cannot delete the branch build/x: it has commits no remote has.".to_string(),
        )));
        assert_eq!(kept["outcome"], "kept");
        assert_eq!(
            kept["reason"],
            "Build cannot delete the branch build/x: it has commits no remote has."
        );
    }

    /// Restoration that failed left the ref gone: the answer says so, and the
    /// task reads it as deleted, with the reason naming what to restore.
    #[test]
    fn a_failed_restoration_is_reported_as_such_and_logged_as_deleted() {
        let failed = said(Err(BranchDeleteFailure::RecoveryFailed(
            "Build could not restore the deleted branch build/x at abc123".to_string(),
        )));
        assert_eq!(failed["outcome"], "restore_failed");
        assert!(failed["reason"].as_str().unwrap().contains("abc123"));

        let workspace: Workspace = serde_json::from_value(json!({
            "id": "ws-1", "project_id": "proj-1", "name": "pair",
            "root": "/ws/pair", "status": "ready", "directories": [],
        }))
        .unwrap();
        let (kind, payload) = reclaimed_branch_event(&workspace, &failed);
        assert_eq!(kind, TaskEventKind::BranchDeleted);
        assert_eq!(payload["outcome"], "restore_failed");
        assert_eq!(payload["repository"], "/repos/second");
        assert_eq!(payload["workspace_name"], "pair");
        assert_eq!(payload["reclaimed"], true);

        let (kind, _) = reclaimed_branch_event(
            &workspace,
            &said(Err(BranchDeleteFailure::Refused("no".into()))),
        );
        assert_eq!(kind, TaskEventKind::BranchKept);
    }
}
