//! Prepare workspace SQL once off lock, then publish its owned observation.
use crate::app::snapshot_projection::{WorkspaceReviewObservation, WorkspaceReviewReader};
use crate::app::AppState;
use crate::reviews::sync::{reconcile::SyncResult, PublicationRetries};
use std::cell::{Cell, RefCell};
use std::sync::Arc;

/// Keeps both projections held until explicit review work settles.
pub(super) struct ReviewPublicationGuard {
    hold: Option<Arc<()>>,
    needs_retry: Cell<bool>,
    receipt: SyncResult,
    retries: PublicationRetries,
}

impl ReviewPublicationGuard {
    pub(super) fn start(&self) {
        self.needs_retry.set(true);
    }

    pub(super) fn finish(&self) {
        self.needs_retry.set(false);
    }
}

impl Drop for ReviewPublicationGuard {
    fn drop(&mut self) {
        drop(self.hold.take());
        if self.needs_retry.get() {
            // The service may have saved before unwinding or losing its
            // observation. Recover without taking the app or a Git lock.
            self.retries.request(self.receipt.clone());
        }
    }
}

pub(super) struct ReviewInvalidation {
    retry: SyncResult,
    parent_task_id: Option<String>,
    reader: WorkspaceReviewReader,
    observed: RefCell<Option<WorkspaceReviewObservation>>,
}

impl ReviewInvalidation {
    pub(super) fn new(
        app: &AppState,
        review: &crate::reviews::records::Review,
        task: &crate::tracker::Task,
    ) -> Self {
        Self {
            retry: SyncResult {
                project_path: task.project_path.clone(),
                task_id: task.id.clone(),
                workspace_id: review.workspace_id.clone(),
                persisted: true,
                retry: false,
            },
            parent_task_id: task.links.parent_task_id.clone(),
            reader: app.workspace_review_reader(),
            observed: RefCell::default(),
        }
    }

    /// Called after the service has persisted, including partial failures.
    pub(super) fn prepare(&self) {
        *self.observed.borrow_mut() = self.load();
    }

    pub(super) fn load(&self) -> Option<WorkspaceReviewObservation> {
        self.reader.load(self.workspace())
    }

    pub(super) fn workspace(&self) -> &str {
        &self.retry.workspace_id
    }

    pub(super) fn hold_publication(
        &self,
        app: &mut AppState,
        project: &str,
    ) -> ReviewPublicationGuard {
        ReviewPublicationGuard {
            hold: Some(app.hold_review_publication(project, self.workspace())),
            needs_retry: Cell::default(),
            receipt: self.retry.clone(),
            retries: app.snapshot_observations.review_publication_retry.clone(),
        }
    }

    pub(super) fn invalidate_parent(&self, changes: &crate::changes::ChangeBus, project: &str) {
        if let Some(parent) = &self.parent_task_id {
            changes.note_tasks(project, std::slice::from_ref(parent));
        }
    }

    pub(super) fn install(&self, app: &mut AppState) -> bool {
        let Some(observed) = self.observed.take() else {
            return false;
        };
        app.install_workspace_review_observation(self.workspace(), observed);
        true
    }

    pub(super) fn invalidate(&self, app: &mut AppState, project: &str, task: &str) -> bool {
        let observed = self.observed.take();
        let has_observation = observed.is_some();
        app.publish_review_observation(project, task, self.workspace(), observed);
        self.invalidate_parent(&app.changes, project);
        super::lifecycle::invalidates(app, self.workspace());
        has_observation
    }

    pub(super) fn request_retry(&self, app: &AppState) {
        app.request_review_publication_retry(self.retry.clone());
    }
}
