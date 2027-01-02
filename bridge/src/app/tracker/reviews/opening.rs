//! Resolve caller-owned selections under the app lock; publish off it.
mod delivery;
mod validation;

use super::{observation::ReviewPublicationGuard, placement::PlacementRevision};
use crate::api::v1::reviews::{
    errors, ReviewCancelOpeningParams, ReviewOpenParams, ReviewOpenResult, ReviewPushInstruction,
};
use crate::app::git::deferred::DeferredGitWork;
use crate::app::mcp::McpConversationGeneration;
use crate::app::read_view::ReadViewSlot;
use crate::app::snapshot_projection::WorkspaceReviewObservation;
use crate::app::tracker::TaskWrite;
use crate::app::VerbReply;
use crate::app::{AppState, DeferredGit, DeferredWork};
use crate::reviews::model::{ReviewOpeningRequest, ReviewOpeningState};
use crate::reviews::opening::{OpenReviewRequest, OpenedReview};
use crate::timing::workspace_review::{self as profile, Stage};
use crate::tracker::{Actor, Assignee, Task, TaskEvent};
use crate::workspace::ManifestPublication;
use crate::workspace::WorkspaceStatus;
use delivery::SettlementHooks;
use serde_json::{json, Value};
use std::cell::RefCell;
use validation::{selections, validate_actor};
pub(super) use validation::{validate_live_workspace, validate_recorded_workspace};

struct OpeningJob {
    store: crate::store::Store,
    project_id: String,
    request: OpenReviewRequest,
    hooks: LiveOpeningHooks,
    /// Off the app mutex; the synchronous test adapter runs jobs under it.
    off_lock: bool,
    action: OpeningAction,
    read_view: ReadViewSlot,
    invalidation: RefCell<OpeningInvalidation>,
    #[cfg(test)]
    observation_gate: Option<crate::app::OffLockGate>,
}

#[derive(Clone, Copy)]
enum OpeningAction {
    Publish { watch: bool },
    Cancel,
}

#[derive(Default)]
struct OpeningInvalidation {
    task_id: Option<String>,
    parent_task_id: Option<String>,
    review: Option<WorkspaceReviewObservation>,
}

struct LiveOpeningHooks {
    checks: OpeningPlacementChecks,
    off_lock: bool,
    source_generation: std::cell::Cell<Option<i64>>,
    /// Holds the workspace row until settlement installs this job's manifest.
    _manifest_publication: ManifestPublication,
    /// The creator's admitted conversation, retained while Git runs off lock.
    sender: Option<McpConversationGeneration>,
    publication: Option<ReviewPublicationGuard>,
    watch_on_create: bool,
    /// Whether this call published the review, rather than reading back one an
    /// earlier call did.
    published: std::cell::Cell<bool>,
}

struct OpeningPlacementChecks {
    /// Captured at admission; a refusal surfaces where the job checks.
    placement: Result<PlacementRevision, String>,
    registry_root: std::path::PathBuf,
    store: crate::store::Store,
}

impl AppState {
    pub(crate) fn review_open(
        &mut self,
        params: ReviewOpenParams,
        actor: Actor,
    ) -> Result<VerbReply, String> {
        let workspace_id = params.workspace_id.clone();
        self.prepare_review_open(params, actor).map_err(|error| {
            let directories = self
                .workspaces
                .get(&workspace_id)
                .map(|workspace| &workspace.directories);
            let directory_id = directories
                .and_then(|directories| {
                    directories
                        .iter()
                        .find(|directory| error.contains(&directory.id))
                        .or_else(|| (directories.len() == 1).then(|| &directories[0]))
                })
                .map(|directory| directory.id.as_str());
            opening_error(error, &workspace_id, directory_id)
        })
    }

    fn prepare_review_open(
        &mut self,
        params: ReviewOpenParams,
        actor: Actor,
    ) -> Result<VerbReply, String> {
        params.validate()?;
        let workspace = self
            .workspaces
            .get(&params.workspace_id)
            .ok_or_else(|| format!("unknown workspace_id: {}", params.workspace_id))?
            .clone();
        if !workspace.managed || workspace.status != WorkspaceStatus::Ready {
            return Err("invalid review params: opening requires a ready managed workspace".into());
        }
        validate_live_workspace(self, &workspace)?;
        let store = self.tracker_store()?.clone();
        let project_path = self.tracker_project_path(&workspace.project_id)?;
        let existing = store
            .load_review_opening(&project_path, &params.request_id)
            .map_err(|error| error.to_string())?;
        validate_actor(
            self,
            &workspace.project_id,
            &actor,
            existing
                .is_none()
                .then_some(params.reviewer.as_ref())
                .flatten(),
        )?;
        if existing.is_none() {
            store
                .validate_review_for_task(&project_path, params.for_task_id.as_deref())
                .map_err(errors::opening_selection)?;
            if let Some(parent_id) = params.for_task_id.as_deref() {
                self.check_new_child_placement(&project_path, &actor, parent_id)?;
            }
        }
        // A lost-response retry keeps the author captured on its first opening.
        let author = match &existing {
            Some(opening) => opening.request.author.clone(),
            None => actor.agent_id().map(str::to_owned).or_else(|| {
                self.workspace_conversation_owner(&workspace)
                    .and_then(|owner| {
                        self.entity_agents(&owner)
                            .ok()?
                            .primary()
                            .map(|agent| agent.id.clone())
                    })
            }),
        };
        let (directories, base_branches) = selections(&workspace, &params)?;
        let watch = matches!(actor, Actor::User) || self.watch_agent_filed_tasks;
        let sender = actor
            .agent_id()
            .map(|agent_id| {
                let entity_id = self.agent_of_this_project(&workspace.project_id, agent_id)?;
                self.mcp_conversation_generation(&entity_id, agent_id)
            })
            .transpose()?;
        let request = OpenReviewRequest {
            project_path,
            request_id: params.request_id,
            receiver_root: self.state_root.join("review-receivers"),
            request: ReviewOpeningRequest {
                author,
                for_task_id: params.for_task_id,
                workspace_id: params.workspace_id,
                title: params.title,
                description: params.description,
                creator: actor,
                reviewer: params.reviewer.map(|reviewer| reviewer.assignee()),
                directories,
                base_branches,
            },
            workspace,
        };
        self.defer_review_opening(store, request, OpeningAction::Publish { watch }, sender)
    }

    pub(in crate::app) fn review_cancel_opening(
        &mut self,
        params: &ReviewCancelOpeningParams,
        agent_id: &str,
    ) -> Result<VerbReply, String> {
        params.validate()?;
        let workspace = self
            .workspaces
            .get(&params.workspace_id)
            .ok_or("unknown workspace for review opening")?
            .clone();
        let store = self.tracker_store()?.clone();
        let project_path = self.tracker_project_path(&workspace.project_id)?;
        let opening = store
            .load_review_opening(&project_path, &params.request_id)
            .map_err(|error| error.to_string())?
            .filter(|opening| opening.request.workspace_id == workspace.id)
            .ok_or("unknown review opening for this workspace and request_id")?;
        if opening.request.creator.agent_id() != Some(agent_id)
            && !self.is_pinned_coordinator(agent_id)
        {
            return Err(
                "conflict: only the creator or Project Builder can cancel this review opening"
                    .into(),
            );
        }
        let request = OpenReviewRequest {
            project_path,
            request_id: params.request_id.clone(),
            receiver_root: self.state_root.join("review-receivers"),
            request: opening.request,
            workspace,
        };
        self.defer_review_opening(store, request, OpeningAction::Cancel, None)
    }

    fn defer_review_opening(
        &mut self,
        store: crate::store::Store,
        request: OpenReviewRequest,
        action: OpeningAction,
        sender: Option<McpConversationGeneration>,
    ) -> Result<VerbReply, String> {
        let project_id = request.workspace.project_id.clone();
        let publication = matches!(action, OpeningAction::Publish { .. })
            .then(|| ReviewPublicationGuard::new(self, &project_id, &request.workspace.id, None));
        let off_lock = self.self_handle.is_some();
        let hooks = LiveOpeningHooks {
            checks: OpeningPlacementChecks {
                placement: PlacementRevision::opening(self, &request.workspace),
                registry_root: self.workspaces.root().into(),
                store: store.clone(),
            },
            off_lock,
            source_generation: Default::default(),
            _manifest_publication: self
                .workspaces
                .hold_manifest_publication(&request.workspace.id),
            sender,
            publication,
            watch_on_create: matches!(action, OpeningAction::Publish { watch: true }),
            published: std::cell::Cell::default(),
        };
        let job = OpeningJob {
            store,
            project_id,
            off_lock,
            hooks,
            action,
            read_view: self.read_view.clone(),
            invalidation: RefCell::default(),
            #[cfg(test)]
            observation_gate: self.off_lock_review_open_observation_gate.clone(),
            request,
        };
        self.mark_device_lifecycle_dirty()?;
        let work = DeferredWork::Git(Box::new(DeferredGit {
            call: Box::new(job),
            params: Value::Null,
            invalidates: true,
            registry_change: true,
            #[cfg(test)]
            gate: self.off_lock_gate.clone(),
        }));
        Ok(VerbReply::deferred(work))
    }
}

impl DeferredGitWork for OpeningJob {
    fn run(&self, _: &Value) -> Result<Value, String> {
        // The journal stays locked through workspace checks, which compare
        // revisions captured at admission and never wait for the app.
        if self.off_lock {
            crate::app::scopes::assert_no_reserved_wait("review opening journal");
        }
        let result = match self.action {
            OpeningAction::Publish { .. } => self.publish().and_then(opened_value),
            OpeningAction::Cancel => self.cancel(),
        }
        .map_err(|error| self.error(error));
        // The publication is already durable. Cache maintenance must not turn
        // success into a refusal or prevent watch/reviewer settlement.
        if let Err(error) = self.observe_invalidation(&result) {
            eprintln!(
                "workspace review observation {}: {error}",
                self.request.workspace.id
            );
        }
        result
    }
    fn settle(&self, app: &mut AppState, result: Value) -> Result<crate::app::VerbReply, String> {
        let OpeningAction::Publish { .. } = self.action else {
            return Ok(result.into());
        };
        let task_id = result["task"]["id"]
            .as_str()
            .ok_or("published task has no identity")?
            .to_owned();
        self.install_manifest(app)
            .map_err(|error| self.error(error))?;
        // Reviewer delivery calls the app, so it waits for settlement,
        // after the journal is released.
        let hooks = SettlementHooks {
            app: RefCell::new(&mut *app),
            job: self,
        };
        let dispatch = {
            let _reviewer = profile::stage(Stage::ReviewerSettlement);
            crate::reviews::opening::settle_reviewer_dispatch(&self.store, &self.request, &hooks)
                .map_err(|error| self.error(error))?
        };
        let mut result = result;
        result["reviewer_dispatch"] =
            serde_json::to_value(dispatch).map_err(|error| self.error(error.to_string()))?;
        let task = self
            .store
            .load_tracker_task(&task_id)
            .map_err(|error| self.error(error.to_string()))?
            .ok_or("published task disappeared")?;
        result["task"] =
            serde_json::to_value(&task).map_err(|error| self.error(error.to_string()))?;
        if self.hooks.published.get() {
            self.push_to_the_user(app, task);
        }
        Ok(result.into())
    }
    fn invalidate(&self, app: &mut AppState) {
        let _ = self.install_manifest(app);
        let observed = self.invalidation.take();
        let committed = self
            .hooks
            .publication
            .as_ref()
            .is_some_and(ReviewPublicationGuard::needs_retry);
        if committed && observed.review.is_none() {
            // The retry publishes the watch and workspace summary together once SQL is readable.
            return;
        }
        if let Some(review) = observed.review {
            app.install_workspace_review_observation(&self.request.workspace.id, review);
        }
        match observed.task_id {
            Some(task_id) => app.note_review_opening_changed(
                &self.project_id,
                &self.request.workspace.id,
                &task_id,
                observed.parent_task_id,
            ),
            None => app.note_board_changed(),
        }
        if let Some(publication) = &self.hooks.publication {
            publication.finish();
        }
    }
    fn invalidates_on_error(&self) -> bool {
        true
    }

    fn publishes_changes(&self) -> bool {
        true
    }
}

impl OpeningJob {
    fn cancel(&self) -> Result<Value, String> {
        let opening = crate::reviews::opening::cancel(&self.store, &self.request, &self.hooks)?;
        Ok(json!({
            "workspace_id": opening.request.workspace_id,
            "request_id": opening.request_id,
            "opening_state": opening.state,
        }))
    }

    fn observe_invalidation(&self, result: &Result<Value, String>) -> Result<(), String> {
        let mut observed = self.invalidation.borrow_mut();
        // Failed publication may still have reserved or committed a task. Its
        // invalidation remains necessary even if the summary query also fails.
        observed.task_id = result
            .as_ref()
            .ok()
            .and_then(|value| value["task"]["id"].as_str())
            .map(str::to_owned)
            .or_else(|| {
                self.store
                    .load_review_opening(&self.request.project_path, &self.request.request_id)
                    .ok()
                    .flatten()
                    .map(|opening| opening.task.id)
            });
        observed.parent_task_id = observed
            .task_id
            .as_deref()
            .map(|task_id| self.store.load_tracker_task(task_id))
            .transpose()
            .map_err(|error| error.to_string())?
            .flatten()
            .and_then(|task| task.links.parent_task_id);
        #[cfg(test)]
        if let Some(gate) = &self.observation_gate {
            gate.arrive();
        }
        observed.review = Some(WorkspaceReviewObservation::load(
            &self.read_view,
            Some(&self.store),
            &self.request.workspace.id,
        )?);
        Ok(())
    }

    fn publish(&self) -> Result<OpenedReview, String> {
        crate::reviews::opening::open(&self.store, &self.request, &self.hooks)
    }

    /// Tell the user's phone about a review opened for them. A published
    /// opening is not a task write, so nothing else sends this.
    fn push_to_the_user(&self, app: &mut AppState, task: Task) {
        let creator = &self.request.request.creator;
        if task.assignee != Some(Assignee::User) {
            return;
        }
        let now = crate::store::now_rfc3339();
        let assigned = TaskEvent::assigned(&task.id, creator, &Assignee::User, &now);
        let mut write = TaskWrite::by(creator.clone(), task);
        write.events.push(assigned);
        app.push_task_news(&write);
    }

    /// The manifest publication hold keeps reloads from installing the
    /// manifest this job wrote; settlement installs only that one.
    fn install_manifest(&self, app: &mut AppState) -> Result<(), String> {
        let workspace = &self.request.workspace;
        app.workspaces
            .reload_workspace(&workspace.id, &workspace.root)
    }

    fn error(&self, message: String) -> String {
        let directories = &self.request.workspace.directories;
        let directory = directories
            .iter()
            .find(|directory| message.contains(&directory.id))
            .or_else(|| (directories.len() == 1).then(|| &directories[0]));
        opening_error(
            message,
            &self.request.workspace.id,
            directory.map(|directory| directory.id.as_str()),
        )
    }
}

fn opening_error(message: String, workspace_id: &str, directory_id: Option<&str>) -> String {
    let mut details = json!({"workspace_id":workspace_id,"recovery":"Restore the selected workspace and source placement, then retry the same request_id to resume or read its published result. Use cancel_review_opening with the original workspace_id and request_id to abandon an unpublished opening."});
    if let Some(directory_id) = directory_id {
        details["directory_id"] = json!(directory_id);
    }
    errors::service(message, details)
}

fn opened_value(opened: OpenedReview) -> Result<Value, String> {
    let push_instructions = opened
        .review
        .bindings
        .iter()
        .map(|binding| ReviewPushInstruction {
            directory_id: binding.directory_id.clone(),
            remote: binding.remote_name.clone(),
            branch: binding
                .dedicated_branch_ref
                .strip_prefix("refs/heads/")
                .unwrap_or(&binding.dedicated_branch_ref)
                .to_owned(),
            refspec: format!("HEAD:{}", binding.receiving_ref),
        })
        .collect();
    serde_json::to_value(ReviewOpenResult {
        task: opened.task,
        review: opened.review,
        opening_state: ReviewOpeningState::Published,
        reviewer_dispatch: opened.reviewer_dispatch,
        push_instructions,
    })
    .map_err(|error| error.to_string())
}
