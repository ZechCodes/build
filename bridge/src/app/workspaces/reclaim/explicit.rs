//! `workspace.reclaim`: remove a workspace whose work is somewhere else and
//! whose tasks are finished, logged on each of those tasks.
//!
//! The app checks the live holds and reserves the workspace before either Git
//! probe runs. Both the initial probe and the short final probe run in the
//! drain with the app mutex released. Their settlements recheck the holds and
//! workspace identity. After the final check, the same guarded section ends
//! the reservation and hands removal to the drain, where agents and terminals
//! stop and Git is checked again before files are removed. Once the checkouts
//! are gone, the drain takes their branches under Done's branch rules
//! (`branch_delete`) and records the outcome on each linked task (#167).

use crate::app::git::deferred::DeferredGitWork;
use crate::app::workspaces::branch_delete::BranchDeletion;
use crate::app::workspaces::deletion::Removal;
use crate::app::workspaces::removal_aliases::RemovalAliases;
use crate::app::{AppState, DeferredGit, DeferredWork, VerbReply};
use crate::reclaim::containment::{ValidatedBoundary, WorkspaceBoundary};
use crate::reclaim::{Budget, LinkedTask, ReclaimPolicy};
use crate::tracker::{Actor, TaskEventKind};
use crate::workspace::{TopologyRevision, Workspace};
use serde_json::{json, Value};
use std::os::fd::OwnedFd;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

struct ReclaimClaim {
    workspace: Workspace,
    boundary: WorkspaceBoundary,
    revision: TopologyRevision,
    reserved_since: Instant,
    actor: Actor,
    params: Value,
    policy: ReclaimPolicy,
    stop: Arc<AtomicBool>,
}

pub(in crate::app::workspaces) struct Reclaiming {
    pub(in crate::app::workspaces) actor: Actor,
    pub(in crate::app::workspaces) branches: Vec<BranchDeletion>,
    tasks: Vec<LinkedTask>,
    policy: ReclaimPolicy,
    stop: Arc<AtomicBool>,
}

impl Reclaiming {
    pub(in crate::app::workspaces) fn task_ids(&self) -> impl Iterator<Item = &str> {
        self.tasks.iter().map(|task| task.task_id.as_str())
    }

    pub(in crate::app::workspaces) fn validate_git(
        &self,
        workspace: &Workspace,
        checkouts: &[(PathBuf, OwnedFd)],
    ) -> Result<(), String> {
        let repositories = workspace
            .directories
            .iter()
            .zip(checkouts)
            .filter(|(directory, _)| directory.is_git)
            .map(|(_, (path, fd))| fd.try_clone().map(|fd| (path.clone(), fd)))
            .collect::<std::io::Result<Vec<_>>>()
            .map_err(|_| reclaim_refusal(&workspace.name, &[crate::reclaim::HOLD_UNMEASURED]))?;
        let budget = self.policy.final_check_budget(Arc::clone(&self.stop));
        let holds = pinned_git_holds(
            &repositories,
            &self.policy.git.for_staged_workdir(),
            &budget,
        );
        if holds.is_empty() {
            Ok(())
        } else {
            Err(reclaim_refusal(&workspace.name, &holds))
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ProbePhase {
    Initial,
    Final,
}

struct MeasureBeforeReclaim {
    claim: Arc<ReclaimClaim>,
    phase: ProbePhase,
    aliases: RemovalAliases,
    measured: Mutex<Vec<&'static str>>,
}

impl DeferredGitWork for MeasureBeforeReclaim {
    fn blocks_unrelated_filesystem(&self) -> bool {
        false
    }

    fn reclaim_probe(&self) -> Option<&str> {
        Some(self.claim.workspace.id.as_str())
    }

    fn run(&self, _: &Value) -> Result<Value, String> {
        let claim = &self.claim;
        let stop = Arc::clone(&claim.stop);
        let budget = match self.phase {
            ProbePhase::Initial => claim.policy.budget(stop),
            ProbePhase::Final => claim.policy.final_check_budget(stop),
        };
        let mut blockers = git_holds(&claim.workspace, &claim.boundary, &claim.policy, &budget);
        if !self.aliases.physically_current() {
            blockers.push(crate::reclaim::HOLD_UNMEASURED);
        }
        *self
            .measured
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = blockers;
        // Always an answer: the decision is what ends the reservation.
        Ok(Value::Null)
    }

    fn invalidate(&self, _: &mut AppState) {}

    fn wake_delivery_after_refusal(&self, app: &AppState) -> bool {
        self.claim.reservation(app).is_none()
    }

    fn settle(&self, app: &mut AppState, _: Value) -> Result<Value, String> {
        let mut measured = self
            .measured
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if !self.aliases.registry_current(app) {
            measured.push(crate::reclaim::HOLD_UNMEASURED);
        }
        let result = self.claim.checked_workspace(app, &measured);
        if result.is_err() {
            self.claim.release(app);
        }
        let (workspace, tasks) = result?;
        if self.phase == ProbePhase::Final {
            let removal = app.remove_reclaimed_workspace(&workspace, tasks, &self.claim);
            // The deferred drain claims the removal under this same app guard.
            self.claim.release(app);
            // A settle stage still hands its next stage on by the slot.
            app.deferred_work = Some(removal?);
        } else {
            app.deferred_work = Some(self.claim.probe(app, ProbePhase::Final));
        }
        Ok(json!({ "workspace_id": workspace.id, "deleted": true }))
    }
}

impl ReclaimClaim {
    fn probe(self: &Arc<Self>, app: &AppState, phase: ProbePhase) -> DeferredWork {
        DeferredWork::Git(Box::new(DeferredGit {
            call: Box::new(MeasureBeforeReclaim {
                claim: Arc::clone(self),
                phase,
                aliases: RemovalAliases::capture(
                    app,
                    &self.workspace.id,
                    self.boundary.expected_root(),
                ),
                measured: Mutex::new(Vec::new()),
            }),
            params: self.params.clone(),
            invalidates: false,
            registry_change: false,
            #[cfg(test)]
            gate: app.reclaim_probe_gate.clone(),
        }))
    }

    fn reservation<'a>(&self, app: &'a AppState) -> Option<&'a super::ReclaimReservation> {
        app.reclaim_reserved
            .get(&self.workspace.id)
            .filter(|reservation| reservation.since == self.reserved_since)
    }

    fn release(&self, app: &mut AppState) {
        if self.reservation(app).is_some() {
            app.release_reservation(&self.workspace.id);
        }
    }

    fn checked_workspace(
        &self,
        app: &AppState,
        measured: &[&'static str],
    ) -> Result<(Workspace, Vec<LinkedTask>), String> {
        let workspace = app
            .workspaces
            .get(&self.workspace.id)
            .ok_or_else(|| format!("unknown workspace_id: {}", self.workspace.id))?;
        if !self
            .reservation(app)
            .is_some_and(super::ReclaimReservation::live)
            || app.deferred_work.is_some()
            || app.workspace_removal_busy(&workspace.id)
            || app.workspace_has_moving_source(workspace)
            || app.workspace_contains_pending_shell(&workspace.id)
        {
            return Err(crate::reclaim::BUSY.to_string());
        }
        app.refuse_removing_what_is_not_builds(workspace)?;
        if self.stop.load(Ordering::Relaxed)
            || !self.revision.is_current()
            || self.boundary.validate().is_err()
        {
            return Err(reclaim_refusal(
                &workspace.name,
                &[crate::reclaim::HOLD_UNMEASURED],
            ));
        }
        let tasks = app.tasks_of_reclaim_root(&workspace.id, self.boundary.expected_root());
        let mut holds = app.live_holds(workspace, &tasks);
        for blocker in measured {
            if !holds.contains(blocker) {
                holds.push(blocker);
            }
        }
        if !holds.is_empty() {
            return Err(reclaim_refusal(&workspace.name, &holds));
        }
        Ok((workspace.clone(), tasks.unwrap_or_default()))
    }
}

impl AppState {
    /// `workspace.reclaim`, called by the user or, through `reclaim_workspace`,
    /// the project agent. Refuses at once on what the app state already knows,
    /// then hands the Git measurement to the drain.
    pub(crate) fn workspace_reclaim(
        &mut self,
        params: &Value,
        actor: &Actor,
    ) -> Result<VerbReply, String> {
        let workspace = self.workspace_to_remove(params)?;
        if self.workspace_has_moving_source(&workspace) {
            return Err(crate::reclaim::BUSY.into());
        }
        let boundary = self.refuse_removing_what_is_not_builds(&workspace)?;
        let tasks = self.tasks_of_reclaim_root(&workspace.id, boundary.expected_root());
        let holds = self.live_holds(&workspace, &tasks);
        if !holds.is_empty() {
            return Err(reclaim_refusal(&workspace.name, &holds));
        }
        let revision = self
            .workspaces
            .topology_revision(&workspace.id)
            .ok_or_else(|| format!("unknown workspace_id: {}", workspace.id))?;
        self.reserve_workspace(&workspace.id);
        let claim = Arc::new(ReclaimClaim {
            reserved_since: self.reclaim_reserved[&workspace.id].since,
            workspace,
            boundary,
            revision,
            actor: actor.clone(),
            params: params.clone(),
            policy: self.reclaim_policy.clone(),
            stop: Arc::clone(&self.reclaim_stop),
        });
        Ok(VerbReply::deferred(claim.probe(self, ProbePhase::Initial)))
    }

    fn remove_reclaimed_workspace(
        &mut self,
        workspace: &Workspace,
        tasks: Vec<LinkedTask>,
        claim: &ReclaimClaim,
    ) -> Result<DeferredWork, String> {
        self.mark_device_lifecycle_dirty()?;
        let reclaiming = Reclaiming {
            actor: claim.actor.clone(),
            branches: BranchDeletion::every_branch_of(
                workspace,
                &self.default_branches(&workspace.project_id),
            ),
            tasks,
            policy: claim.policy.clone(),
            stop: Arc::clone(&claim.stop),
        };
        self.remove_workspace(
            workspace,
            &claim.params,
            Removal::Reclaim(Box::new(reclaiming)),
            claim.boundary.clone(),
        )
    }

    /// Each linked task records a successful reclaim without waking watchers.
    pub(in crate::app::workspaces) fn note_workspace_reclaimed(
        &mut self,
        workspace: &Workspace,
        reclaiming: &Reclaiming,
    ) {
        let payload = json!({
            "workspace_id": workspace.id,
            "workspace_name": workspace.name,
            "size_bytes": self
                .workspace_lifecycle
                .get(&workspace.id)
                .and_then(|record| record.size_bytes),
            "branches": workspace
                .directories
                .iter()
                .filter_map(|directory| directory.branch.clone())
                .collect::<Vec<_>>(),
        });
        for task in &reclaiming.tasks {
            if let Err(error) = self.record_quiet_event(
                &task.task_id,
                &reclaiming.actor,
                TaskEventKind::WorkspaceReclaimed,
                payload.clone(),
            ) {
                eprintln!("workspace reclaim: log on #{}: {error}", task.number);
            }
        }
        self.workspace_lifecycle.remove(&workspace.id);
        self.persist_workspace_lifecycle();
    }
}

/// What the workspace's Git directories hold it for, read within `budget`:
/// `dirty`, `unpushed`, `unknown`, or `unmeasured` when the budget ran out or
/// the daemon stopped before every one was read. The same reading the
/// service's sweep takes.
fn git_holds(
    workspace: &Workspace,
    boundary: &WorkspaceBoundary,
    policy: &ReclaimPolicy,
    budget: &Budget,
) -> Vec<&'static str> {
    let Ok(guard) = boundary.validate() else {
        return vec![crate::reclaim::HOLD_UNMEASURED];
    };
    let Some(repositories) = pin_git_checkouts(workspace, &guard) else {
        return vec![crate::reclaim::HOLD_UNMEASURED];
    };
    pinned_git_holds(&repositories, &policy.git, budget)
}

fn pin_git_checkouts(
    workspace: &Workspace,
    guard: &ValidatedBoundary,
) -> Option<Vec<(PathBuf, OwnedFd)>> {
    workspace
        .directories
        .iter()
        .filter(|directory| directory.is_git)
        .map(|directory| {
            let relative = directory.path.strip_prefix(&workspace.root).ok()?;
            let path = guard.expected_root().join(relative);
            Some((relative.to_path_buf(), guard.open_checkout(&path).ok()?))
        })
        .collect()
}

fn pinned_git_holds(
    repositories: &[(PathBuf, OwnedFd)],
    probe: &crate::reclaim::GitProbe,
    budget: &Budget,
) -> Vec<&'static str> {
    let git = crate::reclaim::measure_repositories_pinned(repositories, budget, probe);
    let mut found = git.holds;
    if git.unfinished {
        found.push(crate::reclaim::HOLD_UNMEASURED);
    }
    found
}

/// The refusal, as a sentence the user can read.
fn reclaim_refusal(name: &str, holds: &[&str]) -> String {
    let mut holds = holds.to_vec();
    holds.sort_by_key(|hold| crate::reclaim::hold_order(hold));
    format!(
        "{}{name} yet: {}.",
        crate::reclaim::REFUSAL,
        holds
            .iter()
            .map(|hold| crate::reclaim::hold_sentence(hold))
            .collect::<Vec<_>>()
            .join("; ")
    )
}
