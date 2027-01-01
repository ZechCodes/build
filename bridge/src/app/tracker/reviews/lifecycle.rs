//! Explicit PR lifecycle; observation and Git run with the app lock released.
use super::super::StoredAnswer;
use crate::app::VerbReply;
mod closing;

use super::observation::{ReviewInvalidation, ReviewPublicationGuard};
use super::placement::PlacementRevision;
use super::projection;
use crate::api::v1::reviews::{errors, ReviewVersionParams};
use crate::app::git::deferred::DeferredGitWork;
use crate::app::{AppState, DeferredGit, DeferredWork};
use crate::changes::{BoardLists, Kind};
use crate::reviews::lifecycle::{ReopenHooks, ReopenRequest};
use crate::reviews::model::{PullRequestStatus, ReviewMode};
use crate::reviews::records::Review;
use crate::store::Store;
use crate::tracker::{Actor, Task};
use crate::workspace::{Workspace, MANIFEST_FILE};
use serde_json::{json, Value};

pub(super) fn version(review: &Review, expected: u64) -> Result<(), String> {
    if review.version != expected {
        return Err(errors::encode(
            "stale_version",
            "The review changed; fetch its current version",
            json!({
                "task_id":review.task_id,"expected_version":expected,"current_version":review.version,
                "recovery":"Read tasks.review.get before retrying."
            }),
        ));
    }
    Ok(())
}

pub(super) fn invalidates(app: &mut AppState, workspace: &str) {
    app.changes.note_kind(workspace, Kind::State);
    app.changes.note_kind(workspace, Kind::Git);
    app.changes.note_board_lists(BoardLists::WORKSPACES);
}

enum SyncOperation {
    Refresh {
        task_id: String,
        expected_version: u64,
        actor: Actor,
    },
    Reopen(Box<ReopenRequest>),
}

struct SyncJob {
    publication: ReviewPublicationGuard,
    store: Store,
    project_id: String,
    workspace_id: String,
    operation: SyncOperation,
    hooks: WorkspaceHooks,
    observation: ReviewInvalidation,
}

impl SyncJob {
    fn task_id(&self) -> &str {
        match &self.operation {
            SyncOperation::Refresh { task_id, .. } => task_id,
            SyncOperation::Reopen(request) => &request.task_id,
        }
    }

    fn synchronize(&self) -> Result<Review, String> {
        match &self.operation {
            SyncOperation::Refresh {
                task_id,
                expected_version,
                actor,
            } => {
                let review = self
                    .store
                    .load_review(task_id)
                    .stored()?
                    .ok_or("unknown PR review")?;
                version(&review, *expected_version)?;
                crate::reviews::sync::reconcile::reconcile_as(&self.store, task_id, actor.clone())?;
                self.store
                    .load_review(task_id)
                    .stored()?
                    .ok_or_else(|| "unknown PR review".into())
            }
            SyncOperation::Reopen(request) => {
                let review = self
                    .store
                    .load_review_sync_state(&request.task_id)
                    .stored()?
                    .ok_or("unknown PR review")?;
                version(&review, request.expected_version)?;
                if self.hooks.off_lock {
                    crate::app::scopes::assert_no_reserved_wait("review reopen fences");
                }
                crate::reviews::lifecycle::reopen(&self.store, request, &self.hooks)
            }
        }
    }
}

impl DeferredGitWork for SyncJob {
    fn run(&self, _: &Value) -> Result<Value, String> {
        self.publication.start();
        let result = self.synchronize().and_then(|review| projection::result(&self.store, review))
            .map_err(|message| errors::service(message, json!({
                "task_id":self.task_id(),"workspace_id":self.workspace_id,
                "recovery":"Read tasks.review.get; restore the recorded bindings before reopening."
            })));
        self.observation.prepare();
        result
    }

    fn invalidate(&self, app: &mut AppState) {
        if self
            .observation
            .invalidate(app, &self.project_id, self.task_id())
        {
            self.publication.finish();
        }
    }

    fn invalidates_on_error(&self) -> bool {
        true
    }
}

/// The deferred claim holds registry mutations until this job settles. The
/// live reclaim/placement check runs at admission; every service checkpoint
/// compares the revisions it captured, under the service's Git fences.
struct WorkspaceHooks {
    /// Off the app mutex; the synchronous test adapter runs jobs under it.
    off_lock: bool,
    placement: Option<Result<PlacementRevision, String>>,
}

impl WorkspaceHooks {
    fn unchecked(app: &AppState) -> Self {
        Self {
            off_lock: app.self_handle.is_some(),
            placement: None,
        }
    }

    fn checked(app: &mut AppState, workspace: &Workspace) -> Self {
        let placement = live_checkouts(app, workspace)
            .and_then(|()| PlacementRevision::checkouts(app, workspace));
        Self {
            placement: Some(placement),
            ..Self::unchecked(app)
        }
    }
}

fn live_checkouts(app: &AppState, workspace: &Workspace) -> Result<(), String> {
    app.refuse_writers_while_reserved(&workspace.root)?;
    let current = app
        .workspaces
        .get(&workspace.id)
        .ok_or("restore the original review workspace before reopening")?;
    check_placement(current, workspace)?;
    for directory in &workspace.directories {
        app.refuse_writers_while_reserved(&directory.path)?;
    }
    Ok(())
}

impl ReopenHooks for WorkspaceHooks {
    fn check_workspace(&self, workspace: &Workspace) -> Result<(), String> {
        if let Some(placement) = &self.placement {
            placement.as_ref().map_err(Clone::clone)?.check()?;
        }
        let bytes =
            std::fs::read(workspace.root.join(MANIFEST_FILE)).map_err(|error| error.to_string())?;
        let saved: Workspace = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
        check_placement(&saved, workspace)
    }
}

fn check_placement(current: &Workspace, expected: &Workspace) -> Result<(), String> {
    if current.id != expected.id
        || current.root != expected.root
        || current.project_id != expected.project_id
        || current.directories != expected.directories
        || !current.managed
    {
        return Err("conflict: original PR workspace identity or placement changed".into());
    }
    Ok(())
}

impl AppState {
    /// Services call this only after their SQL completion. Task invalidation
    /// publishes both observations before any subscriber can refetch them.
    pub(in crate::app) fn publish_review_observation(
        &mut self,
        project: &str,
        task: &str,
        workspace: &str,
        observed: Option<crate::app::snapshot_projection::WorkspaceReviewObservation>,
    ) {
        let parent = observed
            .as_ref()
            .and_then(|observation| observation.parent_task_id(task))
            .map(str::to_owned);
        if let Some(observed) = observed {
            self.install_workspace_review_observation(workspace, observed);
        }
        self.note_tasks_changed(project, task);
        if let Some(parent) = parent {
            self.changes.note_tasks(project, &[parent]);
        }
    }

    pub(super) fn pull_request(&mut self, task_id: &str) -> Result<(String, Task, Review), String> {
        let (project_id, task) = self.tracker_task(task_id)?;
        let review = self
            .tracker_store()?
            .load_review(task_id)
            .stored()?
            .ok_or_else(|| format!("unknown review for task_id: {task_id}"))?;
        if review.mode != ReviewMode::PullRequest || review.pull_request.is_none() {
            return Err(errors::encode(
                "invalid_params",
                "This operation needs a PR-mode review",
                json!({
                    "task_id":task_id,"recovery":"Use snapshot/act/complete for snapshot reviews."
                }),
            ));
        }
        Ok((project_id, task, review))
    }

    pub(crate) fn review_reopen(
        &mut self,
        params: ReviewVersionParams,
        actor: Actor,
    ) -> Result<VerbReply, String> {
        params.validate()?;
        let (project_id, task, review) = self.pull_request(&params.task_id)?;
        version(&review, params.expected_version)?;
        if !matches!(
            review.pull_request.as_ref().expect("PR checked").status,
            PullRequestStatus::Closed | PullRequestStatus::Rejected
        ) {
            return Err(errors::encode(
                "conflict",
                "Only Closed or Rejected unmerged PRs can reopen",
                json!({
                    "task_id":params.task_id,"recovery":"Open a new PR after merge."
                }),
            ));
        }
        let workspace = self.workspaces.get(&review.workspace_id).filter(|workspace| workspace.project_id == project_id)
            .cloned().ok_or_else(|| errors::encode("unavailable", "Original review workspace is unavailable", json!({
                "workspace_id":review.workspace_id,"recovery":"Restore the original managed workspace before reopening."
            })))?;
        self.refuse_writers_while_reserved(&workspace.root)?;
        let hooks = WorkspaceHooks::checked(self, &workspace);
        let request = ReopenRequest {
            task_id: params.task_id,
            expected_version: params.expected_version,
            actor,
            workspace,
            sources: self
                .sources_for(&project_id)?
                .into_iter()
                .map(|source| crate::workspace::WorkspaceSource {
                    id: source.id,
                    name: source.name,
                    mount: source.mount,
                    path: source.path,
                    is_git: source.is_git,
                    base_branch: source.base_branch,
                })
                .collect(),
        };
        let observation = ReviewInvalidation::new(self, &review, &task);
        Ok(Self::defer_review_sync(SyncJob {
            publication: observation.hold_publication(self, &project_id),
            observation,
            store: self.tracker_store()?.clone(),
            project_id,
            workspace_id: review.workspace_id,
            operation: SyncOperation::Reopen(Box::new(request)),
            hooks,
        }))
    }

    pub(crate) fn review_refresh(
        &mut self,
        params: ReviewVersionParams,
        actor: Actor,
    ) -> Result<VerbReply, String> {
        params.validate()?;
        let (project_id, task, review) = self.pull_request(&params.task_id)?;
        version(&review, params.expected_version)?;
        let observation = ReviewInvalidation::new(self, &review, &task);
        Ok(Self::defer_review_sync(SyncJob {
            publication: observation.hold_publication(self, &project_id),
            observation,
            store: self.tracker_store()?.clone(),
            project_id,
            workspace_id: review.workspace_id,
            operation: SyncOperation::Refresh {
                task_id: params.task_id,
                expected_version: params.expected_version,
                actor,
            },
            hooks: WorkspaceHooks::unchecked(self),
        }))
    }

    fn defer_review_sync(job: SyncJob) -> VerbReply {
        VerbReply::deferred(DeferredWork::Git(Box::new(DeferredGit {
            call: Box::new(job),
            params: Value::Null,
            invalidates: true,
            registry_change: true,
            #[cfg(test)]
            gate: None,
        })))
    }
}
