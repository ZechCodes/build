//! Recoverable, internal-only PR creation. Call off the app mutex.

mod delivery;
pub mod git;
mod journal;
mod preparation;
#[cfg(test)]
pub(crate) use preparation::before_source_lock_for_test;
mod recovery;

use crate::timing::workspace_review::{self as profile, Stage};
use delivery::{deliver_reviewer, initialize_dispatch};
pub use delivery::{retry_reviewer_dispatch, reviewer_dispatch, settle_reviewer_dispatch};
pub use preparation::preview_branches;
use preparation::{prepare, validate_request};
pub use recovery::{cancel, interrupt_unfinished};

use super::model::{
    ReviewOpening, ReviewOpeningRequest, ReviewOpeningState, ReviewPreparationState,
    ReviewPublicationState, ReviewSnapshot,
};
use super::records::Review;
use super::{publication, receivers};
use crate::api::v1::reviews::errors;
use crate::store::{Store, StoreError};
use crate::tracker::{Actor, Assignee, Task, TaskEvent, TaskEventKind};
use crate::workspace::Workspace;
use std::path::PathBuf;

pub struct OpenReviewRequest {
    pub project_path: String,
    pub request_id: String,
    pub receiver_root: PathBuf,
    pub workspace: Workspace,
    pub request: ReviewOpeningRequest,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpeningStep {
    Reserved,
    Planned,
    ReceiverCreated,
    BranchCreated,
    RemoteConfigured,
    RefReceived,
    SnapshotPinned,
    WorkspaceRecorded,
    #[cfg(test)]
    BeforeMetadataWrite,
    #[cfg(test)]
    MetadataRefsChecked,
    Published,
}

/// The adapter holds its workspace mutation lease for the entire call. Its
/// checks consult live reclaim reservations and placement under the app lock;
/// Git and file work run off that lock. Dispatch must deduplicate operation_id.
pub trait OpeningHooks {
    fn check_workspace(&self, workspace: &Workspace) -> Result<(), String>;
    /// Check the captured registry generation through a fresh read-only
    /// snapshot while the source lock is held.
    fn source_placement_current(&self) -> Result<bool, String> {
        Ok(true)
    }
    /// Opt in only when the directory checks can run off the app lock.
    fn parallel_preparation_checks(&self) -> Option<&dyn OpeningPreparationChecks> {
        None
    }
    fn workspace_changed(&self, workspace: &Workspace) -> Result<(), String>;
    fn watch_on_create(&self) -> bool {
        false
    }
    /// Records the successful commit while the receiver locks still protect it.
    /// The hook cannot take the app mutex or wait for another review or Git lock.
    fn review_published(&self, _project_path: &str, _review: &Review) {}
    /// Adapters whose dispatch calls back into the app deliver after the
    /// journal is released, through [`settle_reviewer_dispatch`].
    fn delivers_at_settlement(&self) -> bool {
        false
    }
    fn dispatch_reviewer(&self, task: &Task, operation_id: &str) -> Result<(), String>;
    fn checkpoint(&self, _step: OpeningStep) -> Result<(), String> {
        Ok(())
    }
}

/// Off-lock placement checks used by directory workers. The generation is
/// carried by each lock attempt so a sibling cannot replace its witness.
pub trait OpeningPreparationChecks: Sync {
    fn check(&self, workspace: &Workspace) -> Result<i64, String>;
    fn source_current(&self, generation: i64) -> Result<bool, String>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenedReview {
    pub task: Task,
    pub review: Review,
    pub reviewer_dispatch: ReviewerDispatch,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum ReviewerDispatch {
    NotRequested,
    Pending,
    Delivered,
    Failed { error: String },
}

pub fn open(
    store: &Store,
    request: &OpenReviewRequest,
    hooks: &dyn OpeningHooks,
) -> Result<OpenedReview, String> {
    let _lock = {
        let _wait = profile::stage(Stage::OpeningLock);
        journal::lock(request)?
    };
    if let Some(existing) = store
        .load_review_opening(&request.project_path, &request.request_id)
        .map_err(|error| error.to_string())?
    {
        if existing.request != request.request {
            return Err("conflict: request_id already names a different review opening".into());
        }
        if existing.state == ReviewOpeningState::Published {
            return result(store, request, &existing.task.id);
        }
    }
    hooks.check_workspace(&request.workspace)?;
    validate_request(request)?;
    let mut opening = {
        let _reserve = profile::stage(Stage::OpeningReserve);
        store
            .reserve_review_opening(
                &request.project_path,
                &request.request_id,
                request.request.clone(),
            )
            .map_err(|error| opening_claim_error(error, &request.request))?
    };
    if opening.state == ReviewOpeningState::Cancelled {
        return Err("conflict: review opening was cancelled; use a new request_id".into());
    }
    let prepared = prepare(store, request, hooks, &mut opening);
    match prepared {
        Ok(review) => {
            hooks.checkpoint(OpeningStep::Published)?;
            if !hooks.delivers_at_settlement() {
                deliver_reviewer(store, request, hooks, &review.task_id, false)?;
            }
            result(store, request, &review.task_id)
        }
        Err(error) => {
            record_failure(store, &mut opening, &error);
            Err(error)
        }
    }
}

fn save(store: &Store, opening: &mut ReviewOpening) -> Result<(), String> {
    let _save = profile::stage(Stage::OpeningSave);
    *opening = store
        .save_review_opening(opening, opening.version)
        .map_err(|error| opening_claim_error(error, &opening.request))?;
    Ok(())
}

fn opening_claim_error(error: StoreError, request: &ReviewOpeningRequest) -> String {
    let StoreError::ReviewWorkspaceBusy {
        workspace_id,
        request_id: Some(request_id),
        ..
    } = &error
    else {
        return errors::opening_selection(error);
    };
    let mut details = serde_json::json!({
        "reason": "active_workspace_review",
        "workspace_id": workspace_id,
        "request_id": request_id,
        "recovery": "Use cancel_review_opening with this workspace_id and request_id to abandon the unpublished opening.",
    });
    if let [directory] = request.directories.as_slice() {
        details["directory_id"] = serde_json::json!(directory.directory_id);
    }
    errors::encode("conflict", error.to_string(), details)
}

fn validate_opening_workspace(
    request: &OpenReviewRequest,
    opening: &ReviewOpening,
) -> Result<(), String> {
    if request.workspace.id != opening.request.workspace_id
        || request.project_path != opening.project_path
    {
        return Err("review opening belongs to a different workspace or project".into());
    }
    for binding in &opening.bindings {
        let directory = request
            .workspace
            .directories
            .iter()
            .find(|directory| {
                directory.id == binding.directory_id && directory.source_id == binding.source_id
            })
            .ok_or("review opening directory identity changed")?;
        if directory
            .path
            .canonicalize()
            .map_err(|error| error.to_string())?
            != binding.working_repository
            || directory
                .source_path
                .canonicalize()
                .map_err(|error| error.to_string())?
                != binding.source_repository
        {
            return Err("review opening directory placement changed; restore its recorded placement before retrying or cancelling".into());
        }
    }
    Ok(())
}

fn record_failure(store: &Store, opening: &mut ReviewOpening, error: &str) {
    // Publication may have committed before a lost response. Its task must
    // never be relabelled as a failed preparation or unwound.
    if let Ok(Some(saved)) = store.load_review_opening(&opening.project_path, &opening.request_id) {
        if saved.state == ReviewOpeningState::Published {
            return;
        }
        // Preparation journals its plan before any Git writes. A plan that
        // failed to save cannot own setup or require a workspace claim.
        if saved.bindings.is_empty() {
            opening.bindings.clear();
        }
    }
    opening.state = ReviewOpeningState::Failed;
    opening.error = Some(error.into());
    for binding in &mut opening.bindings {
        binding.recovery = Some(error.into());
    }
    if let Err(saved) = save(store, opening) {
        eprintln!(
            "record review opening failure {}: {saved}",
            opening.request_id
        );
    }
}

fn result(
    store: &Store,
    request: &OpenReviewRequest,
    task_id: &str,
) -> Result<OpenedReview, String> {
    let task = store
        .load_tracker_task(task_id)
        .map_err(|error| error.to_string())?
        .ok_or("published review task is unavailable")?;
    let review = store
        .load_review(task_id)
        .map_err(|error| error.to_string())?
        .ok_or("published review is unavailable")?;
    Ok(OpenedReview {
        task,
        review,
        reviewer_dispatch: journal::dispatch(&request.receiver_root, task_id)?,
    })
}

#[cfg(test)]
mod tests;
