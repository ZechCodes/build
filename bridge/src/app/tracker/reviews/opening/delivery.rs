//! Post-publication reviewer delivery reuses the ordinary task dispatcher.
use super::{validate_live_workspace, validate_recorded_workspace, LiveOpeningHooks, OpeningJob};
use crate::app::mcp::McpConversationGeneration;
use crate::app::AppState;
use crate::reviews::opening::OpeningHooks;
use crate::timing::LoggedAppLock;
use crate::tracker::{Assignee, Task};
use crate::workspace::Workspace;
use std::cell::RefCell;
use std::sync::Weak;

impl OpeningHooks for LiveOpeningHooks {
    fn check_workspace(&self, workspace: &Workspace) -> Result<(), String> {
        if let Some(shared) = &self.shared {
            let app = shared
                .upgrade()
                .ok_or("unavailable: bridge state disappeared")?;
            let app = app.lock().unwrap();
            validate_live_workspace(&app, workspace)?;
            refuse_pending_source_edits(&app, workspace)?;
            let generation = self
                .store
                .device_dirty_generation()
                .map_err(|error| error.to_string())?;
            self.source_generation.set(Some(generation));
            return Ok(());
        }
        validate_recorded_workspace(&self.registry_root, workspace)
    }
    fn source_placement_current(&self) -> Result<bool, String> {
        let Some(expected) = self.source_generation.get() else {
            return Ok(true);
        };
        self.store
            .device_dirty_generation()
            .map(|current| current == expected)
            .map_err(|error| error.to_string())
    }

    fn workspace_changed(&self, _: &Workspace) -> Result<(), String> {
        if let Some(shared) = self.shared.as_ref().and_then(Weak::upgrade) {
            shared.lock().unwrap().workspaces.reload()?;
        }
        Ok(())
    }
    fn dispatch_reviewer(&self, task: &Task, operation_id: &str) -> Result<(), String> {
        if matches!(task.assignee, None | Some(Assignee::User)) {
            return Ok(());
        }
        let shared = self
            .shared
            .as_ref()
            .and_then(Weak::upgrade)
            .ok_or("unavailable: reviewer delivery awaits owning app state")?;
        let mut app = LoggedAppLock::lock(&shared, "review.open.dispatch");
        dispatch(
            &mut app,
            &self.store,
            &self.project_id,
            &self.project_path,
            &self.request_id,
            operation_id,
            self.sender.as_ref(),
        )
    }
}

fn refuse_pending_source_edits(app: &AppState, workspace: &Workspace) -> Result<(), String> {
    use crate::lifecycle::{PendingRow, PendingState};
    use crate::worktree::{canonical_planned_path, external_worktree_id};

    let project = app.project_for(&workspace.project_id)?;
    let environment_home = app
        .projects
        .environment(&project.environment_id)
        .and_then(|environment| environment.sources.first())
        .map(|source| source.path.as_path());
    let workspace_sources = workspace
        .directories
        .iter()
        .map(|directory| directory.source_path.as_path());
    if workspace_sources.chain(environment_home).any(|path| {
        let key = external_worktree_id(&canonical_planned_path(path));
        let row = PendingRow::on_directory(key, String::new(), PendingState::Updating);
        app.row_claiming(&row).is_some()
    }) {
        return Err("busy: review workspace source edit is in progress".into());
    }
    Ok(())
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
