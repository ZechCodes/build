//! Periodic board refresh. Capture checkout identities, probe without the app
//! guard, then schedule the existing single-flight jobs from current membership.
use super::cache::{
    DiffCacheRefresh, EXTERNAL_SCAN_INTERVAL, TASK_STAT_TTL, WORKSPACE_SUMMARY_TTL,
};
use crate::app::checkout_counts::Reuse;
use crate::app::runtime::deferred::ClaimedJobs;
use crate::app::runtime::recovery::VanishedRunQuery;
use crate::app::workspaces::ProjectionOwnership;
use crate::app::AppState;
use crate::run::RunState;
use crate::worktree::Worktree;
use std::collections::HashMap;
use std::path::Path;
use std::time::Instant;

pub(in crate::app) struct BoardRefresh(Vec<(String, Worktree)>);
pub(in crate::app) struct BoardChanges(Vec<(String, Worktree, Checkout)>);

#[derive(Clone, Copy)]
enum Checkout {
    Missing,
    Present { git: bool },
}

impl BoardRefresh {
    pub(in crate::app) fn load(self) -> BoardChanges {
        let mut roots = HashMap::new();
        let mut changes = Vec::new();
        for (id, tree) in self.0 {
            let status = roots.entry(tree.path.clone()).or_insert_with(|| {
                // An inaccessible directory is not evidence of deletion.
                tree.path.try_exists().ok().map(|exists| {
                    if exists {
                        Checkout::Present {
                            git: tree.path.join(".git").exists(),
                        }
                    } else {
                        Checkout::Missing
                    }
                })
            });
            if let Some(status) = *status {
                changes.push((id, tree, status));
            }
        }
        BoardChanges(changes)
    }
}

impl AppState {
    pub(in crate::app) fn capture_board_refresh(&self) -> BoardRefresh {
        BoardRefresh(
            self.runs
                .iter()
                .filter(|(_, active)| !active.run.state.is_terminal())
                .map(|(id, active)| (id.clone(), active.worktree.clone()))
                .collect(),
        )
    }

    #[cfg(test)]
    pub(in crate::app) fn install_board_refresh(&mut self, changes: BoardChanges) {
        let mut jobs = ClaimedJobs::default();
        self.claim_board_refresh(changes, &mut jobs);
        jobs.dispatch();
    }

    pub(in crate::app) fn claim_board_refresh(
        &mut self,
        changes: BoardChanges,
        jobs: &mut ClaimedJobs,
    ) {
        self.note_agent_checkouts();
        let ownership = self.capture_snapshot_ownership();
        let mut vanished = Vec::new();
        for (id, tree, checkout) in changes.0 {
            if self
                .runs
                .get(&id)
                .is_none_or(|run| run.run.state.is_terminal() || run.worktree != tree)
            {
                continue;
            }
            match checkout {
                Checkout::Missing => vanished.extend(self.missing_checkout(&id, &ownership)),
                Checkout::Present { git } => self.queue_run_stat(id, tree, git, &ownership, jobs),
            }
        }
        if let Some(sweep) = self.claim_vanished_runs(vanished) {
            jobs.push(self, sweep);
        }
        self.queue_workspace_summaries(jobs);
        self.queue_checkout_scans(jobs);
        self.reconcile_crossed_dismissal_lines();
    }

    /// A checkout with an agent in it is watched however long ago its files
    /// last moved.
    fn note_agent_checkouts(&self) {
        let roots = self
            .session_registry
            .live_agent_roots()
            .chain(self.delivery_queue.in_flight_agent_roots())
            .map(Path::to_path_buf)
            .collect();
        self.watchers.counts().set_agent_roots(roots);
    }

    fn missing_checkout(
        &mut self,
        id: &str,
        ownership: &ProjectionOwnership,
    ) -> Option<VanishedRunQuery> {
        if self.vanished_run_sweep_in_flight || self.refuse_archived_entity(id).is_err() {
            return None;
        }
        let active = self.runs.get(id)?;
        if ownership.is_project_owner(id) {
            // Repair is a lifecycle write. It must still own the live project
            // when it creates the directory, unlike the read-only probe.
            if !self.run_recovery_reserved(id) {
                let path = active.worktree.path.clone();
                match crate::app::projects::recut_project_scratch(&path) {
                    Ok(()) => self.record_repaired_scratch(id, path),
                    Err(error) => eprintln!("{id}: {error}"),
                }
            }
            return None;
        }
        if active.run.state == RunState::Created || self.restored_recovery.deferred.contains(id) {
            return None;
        }
        Some(self.vanished_query(id, active))
    }

    fn queue_run_stat(
        &mut self,
        id: String,
        tree: Worktree,
        git: bool,
        ownership: &ProjectionOwnership,
        jobs: &mut ClaimedJobs,
    ) {
        let computed = self.board.diff().run_stat(&id).map(|stat| stat.computed_at);
        let root = if git {
            tree.path
        } else {
            ownership
                .workspace_for_owner(&id, None)
                .and_then(|workspace| self.workspaces.get(workspace))
                .and_then(|workspace| {
                    workspace
                        .directories
                        .iter()
                        .find(|directory| directory.is_git)
                })
                .map(|directory| directory.path.clone())
                .unwrap_or(tree.path)
        };
        let refresh = DiffCacheRefresh::RunStat {
            base_branch: self.run_base_branch(&id, &tree.base_branch),
            run_id: id,
            worktree: root,
        };
        if computed.is_none_or(|at| self.diff_cache_is_stale(at, TASK_STAT_TTL)) {
            self.queue_diff_refresh(refresh, computed, jobs);
        }
    }

    fn queue_diff_refresh(
        &mut self,
        refresh: DiffCacheRefresh,
        computed: Option<Instant>,
        jobs: &mut ClaimedJobs,
    ) {
        if let Some(job) = self.claim_diff_refresh(refresh, Reuse::replacing(computed)) {
            jobs.push(self, job);
        }
    }

    fn queue_workspace_summaries(&mut self, jobs: &mut ClaimedJobs) {
        let memberships = self.workspace_summary_memberships();
        self.sync_workspace_summaries(&memberships);
        for (id, repositories) in memberships {
            let computed = self
                .workspace_summary_of(&id, &repositories)
                .map(|(at, _)| at);
            if computed.is_none_or(|at| self.diff_cache_is_stale(at, WORKSPACE_SUMMARY_TTL)) {
                let refresh = self.workspace_summary_refresh(&id, repositories);
                self.queue_diff_refresh(refresh, computed, jobs);
            }
        }
    }

    fn queue_checkout_scans(&mut self, jobs: &mut ClaimedJobs) {
        let projects = self
            .projects
            .iter()
            .filter(|project| project.is_git)
            .map(|project| project.id.clone())
            .collect::<Vec<_>>();
        let mut keys = Vec::new();
        for id in projects {
            let computed = self.board.diff().external_scan(&id).settled_at;
            if computed.is_none_or(|at| self.diff_cache_is_stale(at, EXTERNAL_SCAN_INTERVAL)) {
                if let Some(refresh) = self.external_scan_refresh(&id) {
                    self.queue_diff_refresh(refresh, computed, jobs);
                }
            }
            // The maintenance pass needs only the attention keys, never the
            // full JSON list that direct board reads produce.
            for checkout in self.board.diff().external_scan(&id).worktrees {
                keys.push(match &checkout.branch {
                    Some(branch) => crate::attention::branch_row_key(&id, branch),
                    None => checkout.id.clone(),
                });
            }
        }
        self.observe_checkout_keys(keys);
    }
}

#[cfg(test)]
mod tests;
