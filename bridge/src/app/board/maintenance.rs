//! Periodic board refresh. Capture checkout identities, probe without the app
//! guard, then schedule the existing single-flight jobs from current membership.
use super::cache::{
    DiffCacheRefresh, EXTERNAL_SCAN_INTERVAL, TASK_STAT_TTL, WORKSPACE_SUMMARY_TTL,
};
use crate::app::runtime::recovery::StagePublicationQuery;
use crate::app::workspaces::ProjectionOwnership;
use crate::app::AppState;
use crate::run::RunState;
use crate::worktree::Worktree;
use std::collections::HashMap;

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

    pub(in crate::app) fn install_board_refresh(&mut self, changes: BoardChanges) {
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
                Checkout::Present { git } => self.queue_run_stat(id, tree, git, &ownership),
            }
        }
        self.schedule_vanished_runs(vanished);
        self.queue_workspace_summaries();
        self.queue_checkout_scans();
        self.reconcile_crossed_dismissal_lines();
    }

    fn missing_checkout(
        &self,
        id: &str,
        ownership: &ProjectionOwnership,
    ) -> Option<StagePublicationQuery> {
        if self.vanished_run_sweep_in_flight || self.refuse_archived_entity(id).is_err() {
            return None;
        }
        let active = self.runs.get(id)?;
        if ownership.is_project_owner(id) {
            // Repair is a lifecycle write. It must still own the live project
            // when it creates the directory, unlike the read-only probe.
            if !self.run_recovery_reserved(id) {
                if let Err(error) =
                    crate::app::projects::recut_project_scratch(&active.worktree.path)
                {
                    eprintln!("{id}: {error}");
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
        self.refresh_if_stale(computed, TASK_STAT_TTL, refresh);
    }

    fn queue_workspace_summaries(&mut self) {
        let memberships = self.workspace_summary_memberships();
        self.sync_workspace_summaries(&memberships);
        for (id, repositories) in memberships {
            let computed = self
                .workspace_summary_of(&id, &repositories)
                .map(|(at, _)| at);
            let refresh = self.workspace_summary_refresh(&id, repositories);
            self.refresh_if_stale(computed, WORKSPACE_SUMMARY_TTL, refresh);
        }
    }

    fn queue_checkout_scans(&mut self) {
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
                    self.refresh_now(refresh);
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

    pub(super) fn observe_checkout_keys(&mut self, keys: impl IntoIterator<Item = String>) {
        let now = crate::store::now_rfc3339();
        let mut changed = false;
        for key in keys {
            changed |= self.board.attention_mut().observe_row(&key, &now);
        }
        if changed {
            self.persist_attention();
        }
    }
}

#[cfg(test)]
mod tests;
