//! Resolve saved merge destinations; explicit retries resume one durable plan.
use super::super::StoredAnswer;
use super::lifecycle::version;
use super::observation::ReviewInvalidation;
use crate::api::v1::reviews::{errors, ReviewMergeParams};
use crate::app::git::deferred::DeferredGitWork;
use crate::app::snapshot_projection::WorkspaceReviewObservation;
use crate::app::VerbReply;
use crate::app::{AppMutex, AppState, DeferredGit, DeferredWork};
use crate::reviews::actions::{ActionStatus, StepKind, StepStatus};
use crate::reviews::merge::progress::{publication_settled, unresolved_actions};
use crate::reviews::merge::{agent_merge_approval_refusal, MergeJob};
use crate::reviews::model::{
    ReviewMergeIntent, ReviewMergePush, ReviewMergeRequest, ReviewMergeSource, ReviewMergeState,
};
use crate::reviews::records::Review;
use crate::reviews::sync::{PublicationOutcome, PublicationRetries};
use crate::store::{Store, TrackerTaskPublication};
use crate::tracker::Actor;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::cell::{Cell, RefCell};
use std::sync::{Arc, Weak};

struct MergeWork {
    store: Store,
    project_id: String,
    workspace_id: String,
    job: MergeJob,
    refresh: Option<ReviewMergeRequest>,
    changes: Arc<crate::changes::ChangeBus>,
    state: Option<Weak<AppMutex>>,
    observation: ReviewInvalidation,
    prepared: RefCell<Option<MergePublication>>,
    publication_started: Cell<bool>,
    publication_finished: Cell<bool>,
    pending_publication: Option<Arc<()>>,
    retries: PublicationRetries,
}

struct MergePublication {
    workspace: WorkspaceReviewObservation,
    task: TrackerTaskPublication,
}

impl DeferredGitWork for MergeWork {
    fn run(&self, _: &Value) -> Result<Value, String> {
        if self.state.is_some() {
            crate::app::scopes::assert_no_reserved_wait("review merge fences");
        }
        self.publication_started.set(true);
        let result = crate::reviews::merge::merge_with_refresh(&self.store, &self.job, self.refresh.as_ref(), || {
            self.note_progress();
        }).map_err(|message| errors::service(message, json!({
            "task_id":self.job.request.task_id,"snapshot_id":self.job.request.snapshot_id,
            "recovery":"Read tasks.review.get and retry the saved merge plan after resolving its reported failure."
        }))).and_then(|review| super::projection::result(&self.store, review));
        self.prepare_settlement();
        result
    }

    fn invalidate(&self, app: &mut AppState) {
        if self.publish(app, self.prepared.take()) {
            self.publication_finished.set(true);
        } else {
            self.note_task_progress();
        }
        self.observation
            .invalidate_parent(&self.changes, &self.project_id);
        super::lifecycle::invalidates(app, &self.workspace_id);
    }

    fn invalidates_on_error(&self) -> bool {
        true
    }
}

impl Drop for MergeWork {
    fn drop(&mut self) {
        drop(self.pending_publication.take());
        if self.publication_started.get() && !self.publication_finished.get() {
            // This also runs when merge work unwinds before deferred settlement.
            // Queue the saved review without acquiring the app or a Git lock.
            self.observation.request_retry(&self.retries);
        }
    }
}

impl MergeWork {
    fn prepare_settlement(&self) {
        // The merge and source fences are released before this can reserve
        // the app. If the app is busy, settlement uses the same prepared pair.
        let mut publication = self.load_publication();
        let published = self
            .state
            .as_ref()
            .and_then(Weak::upgrade)
            .is_some_and(|state| {
                state
                    .try_lock()
                    .ok()
                    .is_some_and(|mut app| self.publish(&mut app, publication.take()))
            });
        self.publication_finished.set(published);
        self.prepared.replace(publication);
    }

    fn load_publication(&self) -> Option<MergePublication> {
        let workspace = self.observation.load()?;
        let task = self.load_task_publication()?;
        Some(MergePublication { workspace, task })
    }

    fn load_task_publication(&self) -> Option<TrackerTaskPublication> {
        let project = &self.job.project_path;
        let task_id = &self.job.request.task_id;
        let publication = self
            .store
            .task_stall_ancestor_ids(project, task_id)
            .and_then(|ancestors| {
                self.store
                    .load_review_sync_task_publication(project, task_id, &ancestors)
            });
        match publication {
            Ok(task) => task,
            Err(error) => {
                eprintln!("review merge task observation {task_id}: {error}");
                None
            }
        }
    }

    fn publish(&self, app: &mut AppState, publication: Option<MergePublication>) -> bool {
        publication.is_some_and(|mut publication| {
            if app
                .project_task_observation_generation(&self.project_id)
                .is_some_and(|generation| generation > publication.workspace.generation())
            {
                // A task write won the race with the off-lock observation.
                // Read its current row under the reservation before installing.
                let Some(task) = self.load_task_publication() else {
                    return false;
                };
                publication.task = task;
            }
            app.install_review_publication(
                &self.project_id,
                &self.workspace_id,
                publication.workspace,
                &publication.task,
            ) == PublicationOutcome::Complete
        })
    }

    fn note_task_progress(&self) {
        self.changes.note_tasks(
            &self.project_id,
            std::slice::from_ref(&self.job.request.task_id),
        );
    }

    /// Progress notices let clients fetch the durable merge journal while the
    /// lease is held. The task and workspace snapshots move as a pair later.
    fn note_progress(&self) {
        self.note_task_progress();
        self.changes
            .note_kind(&self.workspace_id, crate::changes::Kind::State);
        self.changes
            .note_board_lists(crate::changes::BoardLists::WORKSPACES);
        self.observation
            .invalidate_parent(&self.changes, &self.project_id);
    }
}

impl AppState {
    pub(crate) fn review_merge(
        &mut self,
        mut params: ReviewMergeParams,
        actor: Actor,
    ) -> Result<VerbReply, String> {
        params.validate()?;
        params
            .sources
            .sort_by(|left, right| left.directory_id.cmp(&right.directory_id));
        let (project_id, task, review) = self.pull_request(&params.task_id)?;
        let store = self.tracker_store()?.clone();
        let (request_id, request, refresh) = resolve_plan(&store, &review, &params, actor.clone())?;
        let sources = self.review_action_sources(&project_id, &review);
        let pending_publication = self.hold_review_publication(&project_id, &review.workspace_id);
        let work = MergeWork {
            observation: ReviewInvalidation::new(self, &review, &task),
            store,
            project_id,
            workspace_id: review.workspace_id.clone(),
            job: MergeJob {
                caller: actor,
                project_path: task.project_path,
                request_id,
                request,
                sources,
            },
            refresh,
            changes: self.changes.clone(),
            state: self.review_progress_state(),
            prepared: RefCell::default(),
            publication_started: Cell::default(),
            publication_finished: Cell::default(),
            pending_publication: Some(pending_publication),
            retries: self.snapshot_observations.review_publication_retry.clone(),
        };
        let work = DeferredWork::Git(Box::new(DeferredGit {
            call: Box::new(work),
            params: Value::Null,
            invalidates: true,
            registry_change: true,
            #[cfg(test)]
            gate: None,
        }));
        Ok(VerbReply::deferred(work))
    }

    fn review_progress_state(&self) -> Option<Weak<AppMutex>> {
        // The synchronous test adapter drains with its app guard held; its
        // final invalidate publishes without reentering that guard.
        #[cfg(test)]
        if self.inline_deferred {
            return None;
        }
        self.self_handle.clone()
    }
}

fn resolve_plan(
    store: &Store,
    review: &Review,
    params: &ReviewMergeParams,
    actor: Actor,
) -> Result<(String, ReviewMergeRequest, Option<ReviewMergeRequest>), String> {
    let identity = merge_identity(params, &actor)?;
    let prefix = format!("{identity}-");
    let existing = store
        .load_review_merge_intents(&params.task_id)
        .stored()?
        .into_iter()
        .filter(|intent| matching_plan(intent, params))
        // Retry the exact saved vector before considering a confirmed refresh.
        .max_by_key(|intent| {
            (
                matching_targets(intent, params),
                pending_work(review, intent),
                retained_plan_order(review, intent),
            )
        });
    if let Some(intent) = existing {
        if params.expected_version != intent.request.expected_version {
            version(review, params.expected_version)?;
        }
        if !can_refresh_plan(review, &intent) {
            let refresh = refreshed_request(review, params, &intent)?;
            return Ok((intent.request_id, intent.request, refresh));
        }
    }
    refuse_changed_obligations(store, review, params)?;
    version(review, params.expected_version)?;
    let status = review.pull_request.as_ref().expect("PR checked").status;
    if !status.is_active() {
        if matches!(actor, Actor::Agent { .. }) {
            return Err(agent_merge_approval_refusal(
                &params.task_id,
                &params.snapshot_id,
                Some(status),
            ));
        }
        return Err(errors::encode(
            "conflict",
            "Merge requires an active unmerged PR",
            json!({
                "task_id":params.task_id,"recovery":"Retry a retained merge plan, or open a new PR after merge."
            }),
        ));
    }
    let request_id = format!("{prefix}{}", params.expected_version);
    Ok((request_id, merge_request(review, params, actor)?, None))
}

fn refreshed_request(
    review: &Review,
    params: &ReviewMergeParams,
    intent: &ReviewMergeIntent,
) -> Result<Option<ReviewMergeRequest>, String> {
    let metadata = review.pull_request.as_ref().expect("PR checked");
    if !metadata.status.is_active()
        || metadata.latest_published_snapshot_id.as_deref() != Some(&intent.request.snapshot_id)
        || intent.state == ReviewMergeState::Succeeded
    {
        return Ok(None);
    }
    let changed_targets = intent.request.sources.iter().any(|source| {
        params.sources.iter().any(|selection| {
            selection.directory_id == source.directory_id
                && selection.expected_base_head != source.expected_base_head
        })
    });
    let execution = intent
        .execution_version
        .unwrap_or(intent.request.expected_version);
    if execution == review.version && !changed_targets {
        return Ok(None);
    }
    version(review, params.expected_version)?;
    Ok(Some(merge_request(
        review,
        params,
        intent.request.actor.clone(),
    )?))
}

/// A saved plan belongs to its task, not to the authenticated actor retrying it.
/// Match the immutable selection so actor-hashed identities from older clients
/// remain usable; refreshed target preconditions do not create duplicate merges.
fn matching_plan(intent: &ReviewMergeIntent, params: &ReviewMergeParams) -> bool {
    matching_directories(intent, params)
        && intent.request.sources.iter().all(|source| {
            params.sources.iter().any(|selection| {
                source.directory_id == selection.directory_id
                    && source
                        .push
                        .as_ref()
                        .map(|push| (&push.remote, &push.branch))
                        == selection
                            .push
                            .as_ref()
                            .map(|push| (&push.remote, &push.branch))
            })
        })
}

fn matching_directories(intent: &ReviewMergeIntent, params: &ReviewMergeParams) -> bool {
    intent.request.snapshot_id == params.snapshot_id
        && intent.request.sources.len() == params.sources.len()
        && intent.request.sources.iter().all(|source| {
            params
                .sources
                .iter()
                .any(|selection| source.directory_id == selection.directory_id)
        })
}

fn matching_targets(intent: &ReviewMergeIntent, params: &ReviewMergeParams) -> bool {
    intent.request.sources.iter().all(|source| {
        params.sources.iter().any(|selection| {
            source.directory_id == selection.directory_id
                && source.expected_base_head == selection.expected_base_head
        })
    })
}

fn refuse_changed_obligations(
    store: &Store,
    review: &Review,
    params: &ReviewMergeParams,
) -> Result<(), String> {
    let retained = store
        .load_review_merge_intents(&params.task_id)
        .stored()?
        .iter()
        .any(|intent| {
            matching_directories(intent, params) && retained_plan_order(review, intent).0
        });
    if retained {
        return Err(errors::encode(
            "conflict",
            "Retained merge publication obligations must be preserved",
            json!({
                "task_id":params.task_id,"snapshot_id":params.snapshot_id,
                "recovery":"Refresh the saved plan using its original Push destinations."
            }),
        ));
    }
    Ok(())
}

fn retained_plan_order(review: &Review, intent: &ReviewMergeIntent) -> (bool, u64, String, String) {
    let retained = review.actions.iter().any(|action| {
        intent.action_ids.contains(&action.id)
            && (matches!(
                action.status,
                ActionStatus::Running | ActionStatus::Interrupted
            ) || action.steps.iter().any(|step| {
                matches!(step.status, StepStatus::Running | StepStatus::Interrupted)
                    || (step.kind == StepKind::Merge && step.status == StepStatus::Succeeded)
            }))
    });
    (
        retained,
        intent.request.expected_version,
        intent.created_at.clone(),
        intent.request_id.clone(),
    )
}

fn pending_work(review: &Review, intent: &ReviewMergeIntent) -> bool {
    intent.state == ReviewMergeState::Running
        || !publication_settled(review, intent)
        || unresolved_actions(review, intent)
}

/// A fresh version may replace a failed plan only before any integration.
/// Successful and uncertain Git work retains its original recovery identity.
fn can_refresh_plan(review: &Review, intent: &ReviewMergeIntent) -> bool {
    if intent.state != ReviewMergeState::Failed
        || intent
            .execution_version
            .unwrap_or(intent.request.expected_version)
            == review.version
    {
        return false;
    }
    review
        .actions
        .iter()
        .filter(|action| intent.action_ids.contains(&action.id))
        .all(|action| {
            !matches!(
                action.status,
                ActionStatus::Running | ActionStatus::Interrupted
            ) && action.steps.iter().all(|step| {
                !matches!(step.status, StepStatus::Running | StepStatus::Interrupted)
                    && (step.kind != StepKind::Merge || step.status != StepStatus::Succeeded)
            })
        })
}

fn merge_identity(params: &ReviewMergeParams, actor: &Actor) -> Result<String, String> {
    let encoded =
        serde_json::to_vec(&(&params.task_id, &params.snapshot_id, actor, &params.sources))
            .map_err(|error| error.to_string())?;
    Ok(format!("pr-merge-{:x}", Sha256::digest(encoded)))
}

fn merge_request(
    review: &Review,
    params: &ReviewMergeParams,
    actor: Actor,
) -> Result<ReviewMergeRequest, String> {
    let snapshot = review
        .snapshots
        .iter()
        .find(|snapshot| snapshot.id == params.snapshot_id)
        .ok_or_else(|| format!("unknown snapshot_id: {}", params.snapshot_id))?;
    if review
        .pull_request
        .as_ref()
        .and_then(|metadata| metadata.latest_published_snapshot_id.as_deref())
        != Some(&params.snapshot_id)
    {
        return Err(errors::encode(
            "stale_version",
            "Merge needs the current published snapshot",
            json!({
                "task_id":params.task_id,"recovery":"Read tasks.review.get and select its latest snapshot."
            }),
        ));
    }
    if params.sources.len() != review.bindings.len() {
        return Err(errors::encode(
            "invalid_params",
            "Merge must select every included Git directory",
            json!({
                "task_id":params.task_id,"recovery":"Select all bindings from tasks.review.get."
            }),
        ));
    }
    let sources = params
        .sources
        .iter()
        .map(|source| {
            let binding = review
                .bindings
                .iter()
                .find(|binding| binding.directory_id == source.directory_id)
                .ok_or_else(|| format!("unknown directory_id: {}", source.directory_id))?;
            let directory = snapshot
                .directories
                .iter()
                .find(|directory| directory.id == source.directory_id)
                .ok_or_else(|| format!("unknown directory_id: {}", source.directory_id))?;
            Ok(ReviewMergeSource {
                directory_id: source.directory_id.clone(),
                repository_id: binding.repository_id.clone(),
                base_branch_ref: binding.base_branch_ref.clone(),
                head: directory
                    .head
                    .clone()
                    .ok_or("PR directory has no saved head")?,
                expected_base_head: source.expected_base_head.clone(),
                push: source.push.as_ref().map(|push| ReviewMergePush {
                    remote: push.remote.clone(),
                    branch: push.branch.clone(),
                }),
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    Ok(ReviewMergeRequest {
        task_id: params.task_id.clone(),
        expected_version: params.expected_version,
        snapshot_id: params.snapshot_id.clone(),
        actor,
        sources,
    })
}
