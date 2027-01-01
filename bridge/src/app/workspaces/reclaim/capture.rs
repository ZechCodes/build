//! Initial sweep inputs. Destructive eligibility is checked again under the
//! reservation, using the live registry and store.
use super::{
    link_workspace_tasks, read_workspace_tasks, review_publication_hold, subject_from_workspace,
    tasks_of, workspace_holds,
};
use crate::app::AppState;
use crate::harness::{AgentSession, AgentStatus};
use crate::reclaim::containment::WorkspaceBoundary;
use crate::reclaim::{LifecycleRecord, Subject};
use crate::store::Store;
use crate::workspace::{Workspace, WorkspaceStatus};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub(in crate::app) struct ReclaimCapture {
    workspaces: Vec<CapturedWorkspace>,
    projects: Vec<(String, String)>,
    store: Option<Store>,
    runs: Vec<CapturedRun>,
    runtime: RuntimeInputs,
}

struct CapturedWorkspace {
    row: Arc<Workspace>,
    boundary: Option<WorkspaceBoundary>,
    previous: Option<LifecycleRecord>,
}

struct CapturedRun {
    owner: String,
    project: Option<String>,
    root: PathBuf,
    scratch: Option<PathBuf>,
    terminal: bool,
    activity_ms: Option<i64>,
}

struct RuntimeInputs {
    live: Vec<(PathBuf, Arc<dyn AgentSession>)>,
    agents: Vec<PathBuf>,
    shells: Vec<PathBuf>,
}

impl AppState {
    /// Copy membership, handles and the registered boundaries. The boundary
    /// reads the recorded inode here so a later registration at the same
    /// path cannot be substituted when this sweep opens the directory.
    pub(in crate::app) fn capture_reclaim_subjects(&self) -> ReclaimCapture {
        let workspaces = self
            .workspaces
            .snapshot_rows()
            .into_iter()
            .filter_map(|(_, row)| {
                #[cfg(test)]
                crate::workspace::read_work_counts::scope_candidate();
                if !row.managed
                    || row.suspension.is_some()
                    || row.status == WorkspaceStatus::Finished
                    || self.refuse_archived_project(&row.project_id).is_err()
                {
                    return None;
                }
                let previous = self.workspace_lifecycle.get(&row.id).map(previous_measure);
                let boundary = self.workspace_boundary(&row);
                Some(CapturedWorkspace {
                    row,
                    boundary,
                    previous,
                })
            })
            .collect();
        let projects = self
            .projects
            .iter()
            .map(|project| (project.id.clone(), project.project_key.clone()))
            .collect();
        let runs = self
            .runs
            .iter()
            .map(|(owner, run)| CapturedRun {
                owner: owner.clone(),
                project: self.projects.project_id_of(owner).map(str::to_owned),
                root: run.worktree.path.clone(),
                scratch: self.project_snapshot_scratch_path(owner),
                terminal: run.run.state.is_terminal(),
                activity_ms: self.session_summary(owner).last_activity_ms,
            })
            .collect();
        ReclaimCapture {
            workspaces,
            projects,
            store: self.store.clone(),
            runs,
            runtime: RuntimeInputs {
                live: self.session_registry.live_agent_status_inputs(),
                agents: self
                    .session_registry
                    .pending_agent_roots()
                    .chain(self.delivery_queue.execution_roots().map(Path::to_owned))
                    .collect(),
                shells: self
                    .session_registry
                    .pending_shell_roots()
                    .chain(self.session_registry.shell_tab_roots().map(Path::to_owned))
                    .collect(),
            },
        }
    }
}

impl ReclaimCapture {
    pub(in crate::app) fn subjects(self) -> Vec<Subject> {
        if self.workspaces.is_empty() {
            return Vec::new();
        }
        let linked = self.store.as_ref().map_or_else(
            || Ok(HashMap::new()),
            |store| {
                link_workspace_tasks(
                    self.projects
                        .iter()
                        .map(|(project, key)| read_workspace_tasks(store, project, key)),
                )
            },
        );
        let activity = ConversationActivity::load(self.runs);
        let (agents, shells) = self.runtime.held_roots();
        let mut workspaces = self.workspaces;
        // Preserve the registry's sweep order, including when shutdown
        // interrupts the pass before every workspace is reached.
        workspaces.sort_by(|left, right| {
            left.row
                .name
                .cmp(&right.row.name)
                .then(left.row.id.cmp(&right.row.id))
        });
        workspaces
            .into_iter()
            .map(
                |CapturedWorkspace {
                     row,
                     boundary,
                     previous,
                 }| {
                    let root = AppState::canonical_root(&row.root);
                    let tasks = tasks_of(&linked, &row.id);
                    let mut holds = workspace_holds(
                        &row,
                        &tasks,
                        held_within(&agents, &root),
                        held_within(&shells, &root),
                    );
                    holds.extend(review_publication_hold(self.store.as_ref(), &row.id));
                    let last_activity = activity.for_workspace(&row, &root);
                    subject_from_workspace(&row, tasks, holds, boundary, last_activity, previous)
                },
            )
            .collect()
    }
}

impl RuntimeInputs {
    fn held_roots(self) -> (Vec<PathBuf>, Vec<PathBuf>) {
        let Self {
            live,
            mut agents,
            mut shells,
        } = self;
        agents.extend(live.into_iter().filter_map(|(root, session)| {
            #[cfg(test)]
            crate::app::snapshot_projection::summary_counts::status_visit();
            if matches!(session.status(), AgentStatus::Working) {
                Some(AppState::canonical_root(&root))
            } else {
                None
            }
        }));
        agents.sort_unstable();
        shells.sort_unstable();
        (agents, shells)
    }
}

fn held_within(roots: &[PathBuf], root: &Path) -> bool {
    // Path ordering compares path components; all descendants are adjacent.
    let first = roots.partition_point(|candidate| candidate.as_path() < root);
    roots
        .get(first)
        .is_some_and(|candidate| candidate.starts_with(root))
}

#[derive(Default)]
struct ConversationActivity {
    by_owner: HashMap<String, Option<i64>>,
    by_project: HashMap<String, HashMap<PathBuf, Option<i64>>>,
}

impl ConversationActivity {
    fn load(runs: Vec<CapturedRun>) -> Self {
        let mut activity = Self::default();
        for run in runs {
            if run
                .scratch
                .as_ref()
                .is_some_and(|scratch| crate::app::workspaces::same_path(&run.root, scratch))
            {
                continue;
            }
            activity.by_owner.insert(run.owner, run.activity_ms);
            if let Some(project) = run.project.filter(|_| !run.terminal) {
                // The first live run in registry order wins a legacy fallback.
                activity
                    .by_project
                    .entry(project)
                    .or_default()
                    .entry(AppState::canonical_root(&run.root))
                    .or_insert(run.activity_ms);
            }
        }
        activity
    }

    fn for_workspace(&self, workspace: &Workspace, canonical_root: &Path) -> Option<i64> {
        // A direct owner may be terminal, and a direct owner without activity
        // still wins over a live legacy owner at the same path.
        self.by_owner
            .get(&workspace.id)
            .copied()
            .or_else(|| {
                self.by_project
                    .get(&workspace.project_id)?
                    .get(canonical_root)
                    .copied()
            })
            .flatten()
    }
}

fn previous_measure(record: &LifecycleRecord) -> LifecycleRecord {
    // Only evidence retained by Subject is needed on the next walk.
    LifecycleRecord {
        noticed_at_ms: record.noticed_at_ms,
        pruned_bytes: record.pruned_bytes,
        pruned_at_ms: record.pruned_at_ms,
        size_bytes: record.size_bytes,
        size_upper_limit: record.size_upper_limit,
        size_measured_at_ms: record.size_measured_at_ms,
        size_retry: record.size_retry,
        held_trash: record.held_trash,
        ..LifecycleRecord::default()
    }
}
