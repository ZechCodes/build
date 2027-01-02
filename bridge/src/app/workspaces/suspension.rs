//! Admission and settlement for explicit suspension. Only the filesystem
//! worker handles Git and walks the checkouts.
use super::lifecycle_claims::ReclaimLease;
use super::removal_aliases::RemovalAliases;
use crate::app::git::deferred::DeferredGitWork;
use crate::app::{AppState, DeferredGit, DeferredWork, VerbReply};
use crate::reclaim::containment::WorkspaceBoundary;
use crate::reclaim::{ReclaimPolicy, Subject};
use crate::workspace::suspension::{self, Blocker, Prepared};
use crate::workspace::{Workspace, WorkspaceStatus};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::Path;
use std::sync::{atomic::AtomicBool, Arc, Mutex};
use std::time::Duration;

pub(super) const WORKSPACE_NOT_QUIET: &str = "workspace_not_quiet";

fn no_longer_quiet() -> String {
    crate::api::v1::reviews::errors::encode(
        "conflict",
        "The workspace has new activity.",
        json!({ "reason": WORKSPACE_NOT_QUIET }),
    )
}

#[derive(Clone, Copy)]
pub(crate) enum Action {
    Preview,
    Suspend,
    Resume,
}

struct Claim {
    row: Workspace,
    boundary: WorkspaceBoundary,
    lease: ReclaimLease,
    stop: Arc<AtomicBool>,
}

struct Probe {
    claim: Arc<Claim>,
    aliases: Vec<RemovalAliases>,
    shared: HashSet<String>,
    rift_root: std::path::PathBuf,
    action: Action,
    automatic: Option<Automatic>,
    prepared: Mutex<Option<ProbeResult>>,
}

#[derive(Clone)]
pub(super) struct Automatic {
    pub(super) day: String,
    pub(super) now_ms: i64,
    pub(super) policy: ReclaimPolicy,
    pub(super) subject: Subject,
    pub(super) live_policy: ReclaimPolicy,
}

struct ProbeResult {
    prepared: Result<Prepared, String>,
    blockers: Vec<Blocker>,
}

struct Change {
    claim: Arc<Claim>,
    prepared: Mutex<Option<Prepared>>,
    retirements: Vec<crate::reaper::Retirement>,
    automatic: Option<Automatic>,
}

impl DeferredGitWork for Probe {
    fn blocks_unrelated_filesystem(&self) -> bool {
        false
    }

    fn reclaim_probe(&self) -> Option<&str> {
        Some(&self.claim.row.id)
    }

    fn run(&self, _: &Value) -> Result<Value, String> {
        let mut blockers = Vec::new();
        let result = suspension::inspect(
            &self.claim.row,
            &self.claim.boundary,
            &self.shared,
            &self.rift_root,
            &mut blockers,
            self.claim.stop.clone(),
        );
        if self
            .aliases
            .iter()
            .any(|alias| !alias.suspension_physically_current())
        {
            blockers.push(Blocker::workspace(
                "Workspace or source paths overlap another operation. Wait for it to finish or detach shared checkouts.",
            ));
        }
        *self.prepared.lock().unwrap() = Some(ProbeResult {
            prepared: result,
            blockers,
        });
        Ok(Value::Null)
    }

    fn invalidate(&self, _: &mut AppState) {}

    fn wake_delivery_after_refusal(&self, _: &AppState) -> bool {
        true
    }

    fn settle(&self, app: &mut AppState, _: Value) -> Result<VerbReply, String> {
        let ProbeResult {
            prepared,
            mut blockers,
        } = self
            .prepared
            .lock()
            .unwrap()
            .take()
            .expect("probe completed");
        if self.automatic.as_ref().is_some_and(|automatic| {
            app.conversation_activity_of(&self.claim.row)
                .is_some_and(|activity| {
                    automatic.now_ms.saturating_sub(activity) < automatic.policy.idle_after_ms()
                })
        }) {
            self.claim.release(app);
            return Err(no_longer_quiet());
        }
        blockers.extend(self.final_blockers(app));
        if let Err(error) = &prepared {
            blockers.push(Blocker::workspace(error));
        }
        if !blockers.is_empty() {
            self.claim.release(app);
            return Err(suspension::refusal(&self.claim.row, &blockers));
        }
        let prepared = prepared?;
        if matches!(self.action, Action::Preview) {
            self.claim.release(app);
            return Ok(response(&self.claim.row, prepared.space()).into());
        }
        let retirements = if self.automatic.is_some() {
            Vec::new()
        } else {
            app.retire_workspace_subtree_sessions(self.claim.boundary.expected_root())
        };
        Ok(VerbReply::deferred(deferred(
            true,
            Change {
                claim: self.claim.clone(),
                prepared: Mutex::new(Some(prepared)),
                retirements,
                automatic: self.automatic.clone(),
            },
        )))
    }
}

impl Probe {
    fn final_blockers(&self, app: &AppState) -> Vec<Blocker> {
        let mut blockers = app.suspension_blockers(&self.claim.row);
        if let Some(automatic) = &self.automatic {
            if app.terminal_open_within(self.claim.boundary.expected_root()) {
                blockers.push(Blocker::workspace(
                    "A terminal is open. Close it to allow automatic suspension.",
                ));
            }
            if app.reclaim_policy_now() != automatic.live_policy
                || self.claim.row.auto_suspend_disabled()
            {
                blockers.push(Blocker::workspace(
                    "The quiet-workspace settings changed during inspection.",
                ));
            }
        }
        if !self.claim.lease.live()
            || self
                .aliases
                .iter()
                .any(|alias| !alias.registry_current(app))
            || app.workspaces.get(&self.claim.row.id) != Some(&self.claim.row)
        {
            blockers.push(Blocker::workspace(
                "The workspace changed during inspection. Try again.",
            ));
        }
        blockers
    }
}

impl DeferredGitWork for Change {
    fn filesystem_paths(&self) -> Option<Vec<&Path>> {
        Some(
            std::iter::once(self.claim.row.root.as_path())
                .chain(
                    self.claim
                        .row
                        .directories
                        .iter()
                        .map(|directory| directory.path.as_path()),
                )
                .chain(self.git_removal_sources())
                .collect(),
        )
    }

    fn git_removal_sources(&self) -> Vec<&Path> {
        self.claim
            .row
            .directories
            .iter()
            .filter(|directory| directory.is_git)
            .map(|directory| directory.source_path.as_path())
            .collect()
    }

    fn checkout_removal_root(&self) -> Option<&Path> {
        Some(self.claim.boundary.expected_root())
    }

    fn reclaim_probe(&self) -> Option<&str> {
        Some(&self.claim.row.id)
    }

    fn run(&self, _: &Value) -> Result<Value, String> {
        if !self.claim.lease.live() {
            return Err("Workspace reservation expired. Try again.".into());
        }
        if self
            .retirements
            .iter()
            .any(|item| !item.wait(Duration::from_secs(5)))
        {
            return Err("A workspace process could not be stopped. Close it and try again.".into());
        }
        let row = match self.prepared.lock().unwrap().take() {
            Some(prepared) => self.suspend(prepared),
            None => suspension::resume(
                &self.claim.row,
                &self.claim.boundary,
                self.claim.stop.clone(),
                #[cfg(test)]
                None,
            ),
        }?;
        let space = row
            .suspension
            .as_ref()
            .map(|record| record.space)
            .unwrap_or_default();
        Ok(response(&row, space))
    }

    fn invalidates_on_error(&self) -> bool {
        true
    }

    fn invalidate(&self, app: &mut AppState) {
        self.claim.install(app);
    }

    fn wake_delivery_after_refusal(&self, _: &AppState) -> bool {
        true
    }
}

impl Change {
    fn suspend(&self, mut prepared: Prepared) -> Result<Workspace, String> {
        if let Some(automatic) = &self.automatic {
            let budget = automatic.policy.budget(self.claim.stop.clone());
            let fresh = automatic
                .subject
                .measure(automatic.now_ms, &automatic.policy, &budget);
            if !fresh.idle {
                if fresh.last_activity_ms.is_some_and(|activity| {
                    automatic.now_ms.saturating_sub(activity) < automatic.policy.idle_after_ms()
                }) {
                    return Err(no_longer_quiet());
                }
                return Err("The workspace's quiet status could not be verified.".into());
            }
            prepared.mark_automatic(automatic.day.clone());
        }
        prepared.suspend(
            &self.claim.row,
            &self.claim.boundary,
            self.claim.stop.clone(),
        )
    }
}

impl Claim {
    fn release(&self, app: &mut AppState) {
        app.release_reservation(&self.row.id, &self.lease);
    }

    fn install(&self, app: &mut AppState) {
        app.workspaces.install_suspension_manifest(&self.row);
        app.workspace_lifecycle.remove(&self.row.id);
        app.note_board_lists_changed(crate::changes::BoardLists::WORKSPACES);
        self.release(app);
    }
}

fn response(row: &Workspace, space: suspension::Space) -> Value {
    json!({
        "workspace_id": row.id,
        "status": row.suspension.as_ref().map_or("ready", |record| record.wire_status()),
        "before_bytes": space.before_bytes,
        "retained_bytes": space.retained_bytes,
        "freed_bytes": space.freed_bytes,
        "upper_limit": space.upper_limit,
    })
}

fn deferred(invalidates: bool, call: impl DeferredGitWork + 'static) -> DeferredWork {
    DeferredWork::Git(Box::new(DeferredGit {
        call: Box::new(call),
        params: Value::Null,
        invalidates,
        registry_change: false,
        #[cfg(test)]
        gate: None,
    }))
}

impl AppState {
    pub(crate) fn workspace_set_auto_suspend(
        &mut self,
        id: &str,
        enabled: bool,
    ) -> Result<Value, String> {
        self.mark_device_lifecycle_dirty()?;
        let row = self
            .workspaces
            .get(id)
            .ok_or_else(|| format!("unknown workspace_id: {id}"))?;
        self.refuse_archived_project(&row.project_id)
            .map_err(|error| {
                crate::api::v1::reviews::errors::encode(error.code(), error.message(), Value::Null)
            })?;
        if self.workspace_metadata_busy(id) {
            return Err(crate::reclaim::BUSY.into());
        }
        let row = self.workspaces.set_auto_suspend(id, enabled)?;
        self.note_board_lists_changed(crate::changes::BoardLists::WORKSPACES);
        Ok(super::workspace_json(&row))
    }

    pub(crate) fn workspace_suspension(
        &mut self,
        id: &str,
        action: Action,
    ) -> Result<VerbReply, String> {
        self.begin_workspace_suspension(id, action, None)
    }

    pub(super) fn begin_workspace_suspension(
        &mut self,
        id: &str,
        action: Action,
        automatic: Option<Automatic>,
    ) -> Result<VerbReply, String> {
        let row = self
            .workspaces
            .get(id)
            .ok_or_else(|| format!("unknown workspace_id: {id}"))?
            .clone();
        self.refuse_archived_project(&row.project_id)
            .map_err(|error| {
                crate::api::v1::reviews::errors::encode(error.code(), error.message(), Value::Null)
            })?;
        if matches!(action, Action::Resume) {
            return self.workspace_resume(row);
        }
        if !row.managed || row.suspension.is_some() {
            let error = if row.managed {
                "Workspace is already suspended. Resume it before suspending again."
            } else {
                "Build did not create this workspace. Create a managed workspace to use suspension."
            };
            return Err(suspension::refusal(&row, &[Blocker::workspace(error)]));
        }
        if self.workspace_reserved(id)
            || self.workspace_removal_busy(id)
            || self.workspace_has_moving_source(&row)
        {
            return Err(suspension::refusal(
                &row,
                &[Blocker::workspace(
                    "Another checkout operation is in progress. Wait for it to finish.",
                )],
            ));
        }
        let shared = self.shared_suspension_directories(&row);
        let aliases = row
            .directories
            .iter()
            .filter(|directory| directory.is_git && !shared.contains(&directory.id))
            .map(|directory| RemovalAliases::capture(self, id, &directory.path))
            .collect();
        let rift_root = self.project_worktrees_root(&row.project_id);
        let claim = self.claim_suspension(row)?;
        Ok(VerbReply::deferred(deferred(
            false,
            Probe {
                claim,
                aliases,
                shared,
                rift_root,
                action,
                automatic,
                prepared: Mutex::new(None),
            },
        )))
    }

    fn workspace_resume(&mut self, row: Workspace) -> Result<VerbReply, String> {
        if row.suspension.is_none() {
            if row.status == WorkspaceStatus::Ready {
                return Ok(response(&row, suspension::Space::default()).into());
            }
            return Err("Workspace must be ready or suspended before resuming.".into());
        }
        if self.workspace_reserved(&row.id)
            || self.workspace_removal_busy(&row.id)
            || self.workspace_has_moving_source(&row)
        {
            return Err(crate::reclaim::BUSY.into());
        }
        let claim = self.claim_suspension(row)?;
        Ok(VerbReply::deferred(deferred(
            true,
            Change {
                claim,
                prepared: Mutex::new(None),
                retirements: Vec::new(),
                automatic: None,
            },
        )))
    }

    fn claim_suspension(&mut self, row: Workspace) -> Result<Arc<Claim>, String> {
        let boundary = suspension::boundary(&row, self.workspaces.storage_anchor_for(&row.root))?;
        let lease = self.reserve_checkout_lifecycle(&row.id, true);
        Ok(Arc::new(Claim {
            row,
            boundary,
            lease,
            stop: self.reclaim_stop.clone(),
        }))
    }

    fn suspension_blockers(&self, row: &Workspace) -> Vec<Blocker> {
        let root = self.cached_snapshot_root(&row.root);
        [
            (
                row.status != WorkspaceStatus::Ready,
                "Workspace is not ready. Finish provisioning it first.",
            ),
            (
                self.workspace_removal_busy(&row.id) || self.workspace_has_moving_source(row),
                "Another checkout operation is in progress. Wait for it to finish.",
            ),
            (
                self.agent_working_within(&root),
                "An agent is working. Wait for it to finish or stop the turn.",
            ),
            (
                self.workspace_contains_pending_shell(&row.id),
                "A terminal is starting. Wait for it to open and retry.",
            ),
        ]
        .into_iter()
        .filter(|(blocked, _)| *blocked)
        .map(|(_, reason)| Blocker::workspace(reason))
        .collect()
    }

    fn shared_suspension_directories(&self, row: &Workspace) -> HashSet<String> {
        row.directories
            .iter()
            .filter(|directory| {
                let checkout = Self::canonical_root(&directory.path);
                self.workspaces
                    .iter()
                    .filter(|other| other.id != row.id)
                    .any(|other| {
                        std::iter::once(&other.root)
                            .chain(other.directories.iter().map(|candidate| &candidate.path))
                            .any(|path| paths_overlap(path, &checkout))
                    })
                    || self.projects.iter().any(|project| {
                        std::iter::once(&project.repo_path)
                            .chain(project.sources.iter().map(|source| &source.path))
                            .any(|source| paths_overlap(source, &checkout))
                    })
            })
            .map(|directory| directory.id.clone())
            .collect()
    }

    pub(in crate::app) fn suspended_workspace_at(&self, path: &Path) -> Option<&Workspace> {
        self.workspaces
            .iter()
            .find(|row| row.suspension.is_some() && path.starts_with(&row.root))
    }
}

fn paths_overlap(left: &Path, right: &Path) -> bool {
    super::path_within(left, right) || super::path_within(right, left)
}

impl crate::app::transactions::AgentWrite<'_> {
    pub(in crate::app) fn resume_workspace_for_comment(
        &mut self,
        turn: &crate::app::PendingAgentTurn,
    ) {
        if self
            .resolve_conversation_address(&turn.owner, Some(&turn.agent_id))
            .ok()
            .is_none_or(|address| address.conversation_id != turn.conversation_id)
            || self
                .runs
                .get(&turn.owner)
                .is_none_or(|run| run.worktree.path != turn.root)
        {
            return;
        }
        if let Some(check) = self
            .with_store(|store| store.comment_resume_waiting(&turn.conversation_id, &turn.agent_id))
        {
            match check {
                Ok(true) => {}
                Ok(false) => return,
                Err(error) => {
                    self.record_agent_delivery_failure(
                        turn,
                        &format!(
                            "Could not check the queued task comment before resuming. {error}"
                        ),
                    );
                    return;
                }
            }
        }
        if let Err(error) = self.resume_workspace_for(&turn.owner) {
            let message = crate::api::v1::reviews::errors::decode(&error)
                .map_or(error, |error| error.message().to_owned());
            self.record_agent_delivery_failure(
                turn,
                &format!("Could not resume the workspace for the task comment. {message}"),
            );
        }
    }

    /// Direct posts, assignment delivery and addressed task comments share
    /// one restore path. Passive task notices do not request a restore.
    pub(in crate::app) fn resume_workspace_for(&mut self, owner: &str) -> Result<(), String> {
        let Some(run) = self.runs.get(owner) else {
            return Ok(());
        };
        if self
            .workspace_claims
            .suspension_contains(&run.worktree.path)
        {
            return Err(crate::reclaim::BUSY.into());
        }
        let Some(row) = self.suspended_workspace_at(&run.worktree.path).cloned() else {
            return Ok(());
        };
        self.refuse_archived_project(&row.project_id)
            .map_err(|error| {
                crate::api::v1::reviews::errors::encode(error.code(), error.message(), Value::Null)
            })?;
        let reply = self.workspace_resume(row)?;
        let (_, work) = reply.into_parts();
        let Some(work) = work else { return Ok(()) };
        let job = self.claim_deferred(work, None);
        let finished = self.during_workspace_io(|| job.run());
        let outcome = self.apply_deferred_stage("workspace.resume", &Value::Null, finished);
        match outcome {
            crate::app::DeferredNext::Answered(result) => result.map(drop),
            crate::app::DeferredNext::Again(_) => unreachable!("workspace resume has one stage"),
        }
    }
}
