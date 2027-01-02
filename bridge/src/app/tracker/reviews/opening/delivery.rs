//! Post-publication reviewer delivery reuses the ordinary task dispatcher.
use super::{validate_recorded_workspace, LiveOpeningHooks, OpeningJob, OpeningPlacementChecks};
use crate::app::mcp::McpConversationGeneration;
use crate::app::AppState;
use crate::reviews::opening::{OpeningHooks, OpeningPreparationChecks};
use crate::reviews::{records::Review, sync::reconcile::SyncResult};
use crate::tracker::Task;
use crate::workspace::Workspace;
use std::cell::RefCell;

impl OpeningPlacementChecks {
    fn device_generation(&self) -> Result<i64, String> {
        self.store
            .device_dirty_generation()
            .map_err(|error| error.to_string())
    }
}

impl OpeningPreparationChecks for OpeningPlacementChecks {
    fn check(&self, workspace: &Workspace) -> Result<i64, String> {
        self.placement.as_ref().map_err(Clone::clone)?.check()?;
        validate_recorded_workspace(&self.registry_root, workspace)?;
        self.device_generation()
    }

    fn source_current(&self, generation: i64) -> Result<bool, String> {
        self.source_current_since(Some(generation))
    }
}

impl OpeningPlacementChecks {
    fn source_current_since(&self, generation: Option<i64>) -> Result<bool, String> {
        let placement = self.placement.as_ref().map_err(Clone::clone)?;
        if !placement.placement_current() {
            return Ok(false);
        }
        match generation {
            Some(seen) => Ok(self.device_generation()? == seen),
            None => Ok(true),
        }
    }
}

impl OpeningHooks for LiveOpeningHooks {
    fn check_workspace(&self, workspace: &Workspace) -> Result<(), String> {
        self.source_generation
            .set(Some(self.checks.check(workspace)?));
        Ok(())
    }

    fn source_placement_current(&self) -> Result<bool, String> {
        self.checks
            .source_current_since(self.source_generation.get())
    }

    fn parallel_preparation_checks(&self) -> Option<&dyn OpeningPreparationChecks> {
        self.off_lock.then_some(&self.checks)
    }

    /// Settlement installs the manifest this job wrote.
    fn workspace_changed(&self, _: &Workspace) -> Result<(), String> {
        Ok(())
    }
    fn review_published(&self, project_path: &str, review: &Review) {
        self.published.set(true);
        if let Some(publication) = &self.publication {
            publication.saved(SyncResult {
                project_path: project_path.to_owned(),
                task_id: review.task_id.clone(),
                workspace_id: review.workspace_id.clone(),
                persisted: true,
                retry: false,
            });
        }
    }
    fn watch_on_create(&self) -> bool {
        self.watch_on_create
    }
    fn delivers_at_settlement(&self) -> bool {
        true
    }
    fn dispatch_reviewer(&self, _: &Task, _: &str) -> Result<(), String> {
        Err("unavailable: reviewer delivery runs when the opening settles".into())
    }
}

pub(super) struct SettlementHooks<'a> {
    pub(super) app: RefCell<&'a mut AppState>,
    pub(super) job: &'a OpeningJob,
}

impl OpeningHooks for SettlementHooks<'_> {
    fn check_workspace(&self, _: &Workspace) -> Result<(), String> {
        Ok(())
    }
    fn workspace_changed(&self, _: &Workspace) -> Result<(), String> {
        Ok(())
    }
    fn dispatch_reviewer(&self, _: &Task, operation_id: &str) -> Result<(), String> {
        dispatch(
            &mut self.app.borrow_mut(),
            &self.job.store,
            &self.job.project_id,
            &self.job.request.project_path,
            &self.job.request.request_id,
            operation_id,
            self.job.hooks.sender.as_ref(),
        )
    }
}

fn dispatch(
    app: &mut AppState,
    store: &crate::store::Store,
    project_id: &str,
    project_path: &str,
    request_id: &str,
    operation_id: &str,
    sender: Option<&McpConversationGeneration>,
) -> Result<(), String> {
    let opening = store
        .load_review_opening(project_path, request_id)
        .map_err(|error| error.to_string())?
        .ok_or("unavailable: review opening is unavailable")?;
    let review = store
        .load_review(&opening.task.id)
        .map_err(|error| error.to_string())?
        .ok_or("unavailable: published review is unavailable")?;
    let snapshot = review
        .snapshots
        .first()
        .ok_or("unavailable: published snapshot is unavailable")?;
    let note = format!("Review the published PR snapshot {}. Read the task with get_task and the pinned snapshot with get_review/read_review before acting. Later pushes create separate snapshots.", snapshot.id);
    app.dispatch_review_reviewer(
        project_id,
        &opening.task,
        &note,
        operation_id,
        &opening.request.creator,
        sender,
    )
}
