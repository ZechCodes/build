//! Task reads combine one SQL snapshot with a small, immutable live overlay.
use super::{edits, pages, read_source::TaskReadSource, views, StoredAnswer};
use crate::app::scopes::{owners::OwnerResolveError, OwnerChain};
use crate::app::session_summaries::Presence;
use crate::app::{require_str, AppState};
use crate::store::{TaskFilter, TaskSeek};
use crate::tracker::{Task, TimelineEntry};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Arc;

#[derive(Clone, Default)]
pub(in crate::app) struct TaskReadContext {
    pub(super) project_paths: imbl::OrdMap<String, String>,
    project_ids: Arc<BTreeMap<String, String>>,
    pub(in crate::app) admission_keys: imbl::HashMap<String, String>,
    sync_project_paths: imbl::OrdMap<String, String>,
    pub(super) identities: super::read_identities::TaskIdentityContext,
    user_session: Presence,
    deleting: std::collections::HashSet<String>,
    edits: EditAdmission,
    /// The clock that ends snoozes, shared with the pushes they withhold.
    pub(super) snoozes: crate::snooze::SnoozeGate,
}

/// What an off-lock board move checks before its first save.
#[derive(Clone, Default)]
pub(in crate::app) struct EditAdmission {
    archived: Arc<std::collections::HashSet<String>>,
    workspaces: crate::workspace::WorkspaceRows,
}

#[derive(Clone)]
pub(in crate::app) struct TaskReadFence {
    project_id: String,
    project_path: String,
}

pub(in crate::app) enum TaskSyncAdmission {
    Active(super::sync_scopes::TaskSyncScope, TaskReadFence),
    Removed(super::sync_scopes::TaskSyncScope, String),
    Unavailable(String),
}

impl TaskReadFence {
    pub(in crate::app) fn project_id(&self) -> &str {
        &self.project_id
    }

    pub(in crate::app) fn deletion_pending(
        &self,
        addresses: &std::collections::HashSet<String>,
    ) -> bool {
        addresses.contains(&self.project_id) || addresses.contains(&self.project_path)
    }
}

impl AppState {
    fn task_project_maps(&self) -> (imbl::OrdMap<String, String>, Arc<BTreeMap<String, String>>) {
        let paths: imbl::OrdMap<String, String> = self
            .projects
            .iter()
            .map(|project| (project.id.clone(), project.project_key.clone()))
            .collect();
        let ids = paths
            .iter()
            .map(|(id, path)| (path.clone(), id.clone()))
            .collect();
        (paths, Arc::new(ids))
    }

    fn edit_admission(&self) -> EditAdmission {
        let parked = self.projects.parked().iter().filter_map(|project| {
            project["archived_at"]
                .is_number()
                .then(|| project["id"].as_str().map(str::to_owned))
                .flatten()
        });
        EditAdmission {
            archived: Arc::new(
                self.projects
                    .iter()
                    .filter(|project| project.archived_at.is_some())
                    .map(|project| project.id.clone())
                    .chain(parked)
                    .collect(),
            ),
            workspaces: self.workspaces.snapshot_rows(),
        }
    }

    /// Mixed observations need project admission only, without identity path probes.
    pub(in crate::app) fn task_scope_read_context(&self) -> TaskReadContext {
        let (project_paths, project_ids) = self.task_project_maps();
        TaskReadContext {
            sync_project_paths: project_paths.clone(),
            project_paths,
            project_ids,
            admission_keys: self.task_admission_keys(),
            identities: Default::default(),
            user_session: self.user_session.clone(),
            deleting: self.deletion_pending_addresses(),
            edits: self.edit_admission(),
            snoozes: self.device_signals.snoozes().clone(),
        }
    }
    /// Producer-only capture. Path aliases are resolved here, never by a read.
    pub(in crate::app) fn task_read_context(&self) -> TaskReadContext {
        self.capture_task_read_context(self.task_admission_keys())
    }

    /// A producer rebuild keeps the task ownership of the revision it replaces,
    /// so a retried overlay update never mixes in a sibling's keys.
    pub(in crate::app) fn task_read_context_after(
        &self,
        previous: &TaskReadContext,
    ) -> TaskReadContext {
        self.capture_task_read_context(previous.admission_keys.clone())
    }

    fn capture_task_read_context(
        &self,
        admission_keys: imbl::HashMap<String, String>,
    ) -> TaskReadContext {
        let (project_paths, project_ids) = self.task_project_maps();
        TaskReadContext {
            sync_project_paths: project_paths.clone(),
            project_paths,
            project_ids,
            admission_keys,
            identities: self.task_identity_context(),
            user_session: self.user_session.clone(),
            deleting: self.deletion_pending_addresses(),
            edits: self.edit_admission(),
            snoozes: self.device_signals.snoozes().clone(),
        }
    }
}

impl TaskReadContext {
    /// The task's project, when nothing published asks for the locked path:
    /// an archived or deletion-pending project, or an unknown task.
    pub(in crate::app) fn editable_task_project(&self, task: &str) -> Option<(String, String)> {
        let key = self.admission_keys.get(task)?;
        let project = self.project_ids.get(key)?;
        let refused = self.edits.archived.contains(project)
            || self.deleting.contains(project)
            || self.deleting.contains(key);
        (!refused).then(|| (project.clone(), key.clone()))
    }

    /// True when a named workspace belongs to another project.
    pub(in crate::app) fn workspace_in_other_project(
        &self,
        workspace: &str,
        project: &str,
    ) -> bool {
        self.edits
            .workspaces
            .get(workspace)
            .is_some_and(|row| row.project_id != project)
    }

    pub(in crate::app) fn task_scope_owner(
        &self,
        task: &str,
    ) -> Result<OwnerChain, OwnerResolveError> {
        let key = self
            .admission_keys
            .get(task)
            .ok_or(OwnerResolveError::UnknownRecord)?;
        let project = self
            .project_ids
            .get(key)
            .ok_or(OwnerResolveError::UnknownProject)?;
        Ok(OwnerChain {
            task: Some(task.to_owned()),
            ..OwnerChain::project(project)
        })
    }

    pub(in crate::app) fn secret_stage_project_key(&self, project: &str) -> Option<&str> {
        self.project_paths.get(project).map(String::as_str)
    }

    pub(in crate::app) fn sync_scope(
        &self,
        source: &impl TaskReadSource,
        asked: &crate::api::v1::sync::Scope,
    ) -> Result<TaskSyncAdmission, String> {
        match asked {
            crate::api::v1::sync::Scope::Device => {
                Err("device sync requires its independent recovery adapter".into())
            }
            crate::api::v1::sync::Scope::ProjectTasks {
                project_id,
                filters,
                order,
            } => {
                self.refuse_deletion_read(source, project_id)?;
                let mut query = serde_json::to_value(filters.clone().unwrap_or_default())
                    .map_err(|error| error.to_string())?;
                if let Some(order) = order {
                    query["order"] = serde_json::to_value(order).map_err(|e| e.to_string())?;
                }
                let project_path = self
                    .sync_project_paths
                    .get(project_id)
                    .cloned()
                    .unwrap_or_default();
                let scope =
                    super::sync_scopes::TaskSyncScope::project(project_id, &project_path, &query)?
                        .with_project_ids(Arc::clone(&self.project_ids));
                if self.project_paths.contains_key(project_id) {
                    Ok(TaskSyncAdmission::Active(
                        scope,
                        TaskReadFence {
                            project_id: project_id.clone(),
                            project_path,
                        },
                    ))
                } else {
                    Ok(TaskSyncAdmission::Removed(
                        scope,
                        format!("unknown project_id: {project_id}"),
                    ))
                }
            }
            crate::api::v1::sync::Scope::Task { task_id } => {
                let Some((project_path, summary_project)) =
                    source.task_project_authority(task_id).stored()?
                else {
                    return Ok(TaskSyncAdmission::Removed(
                        super::sync_scopes::TaskSyncScope::task(task_id, "", "")
                            .with_project_ids(Arc::clone(&self.project_ids)),
                        format!("unknown task_id: {task_id}"),
                    ));
                };
                self.refuse_deletion_read(source, &project_path)?;
                let Some(project_id) = self.project_ids.get(&project_path).cloned() else {
                    return Ok(TaskSyncAdmission::Removed(
                        super::sync_scopes::TaskSyncScope::task(task_id, "", "")
                            .with_project_ids(Arc::clone(&self.project_ids)),
                        format!("unknown task_id: {task_id}"),
                    ));
                };
                let Some(summary_project) = summary_project else {
                    return Ok(TaskSyncAdmission::Unavailable(
                        "task projection is incomplete".into(),
                    ));
                };
                if summary_project != project_path {
                    return Ok(TaskSyncAdmission::Unavailable(
                        "task projection does not match canonical authority".into(),
                    ));
                }
                let scope =
                    super::sync_scopes::TaskSyncScope::task(task_id, &project_id, &project_path)
                        .with_project_ids(Arc::clone(&self.project_ids));
                Ok(TaskSyncAdmission::Active(
                    scope,
                    TaskReadFence {
                        project_id,
                        project_path,
                    },
                ))
            }
        }
    }

    pub(in crate::app) fn project_ids(&self) -> impl Iterator<Item = &String> {
        self.project_paths.keys()
    }

    pub(in crate::app) fn update_scope_project(&mut self, id: &str, path: Option<String>) {
        match path {
            Some(path) => {
                self.project_paths.insert(id.into(), path.clone());
                self.sync_project_paths.insert(id.into(), path.clone());
                Arc::make_mut(&mut self.project_ids).insert(path, id.into());
            }
            None => {
                if let Some(path) = self.project_paths.remove(id) {
                    Arc::make_mut(&mut self.project_ids).remove(&path);
                }
            }
        }
    }
    /// Only a successful owner save can admit a new live agent. Owners checked
    /// out by a surrounding mutation retain their last published observation.
    pub(in crate::app) fn retain_live_owners(
        &mut self,
        previous: &Self,
        app: &AppState,
        published: Option<(&str, bool)>,
    ) {
        self.retain_sync_projects(previous);
        self.identities
            .retain_live_owners(&previous.identities, app, published);
    }

    pub(in crate::app) fn retain_saved_owners(
        &mut self,
        previous: &Self,
        app: &AppState,
        owners: &std::collections::HashSet<String>,
    ) {
        self.retain_sync_projects(previous);
        self.identities
            .retain_saved_owners(&previous.identities, app, owners);
    }

    pub(in crate::app) fn forget_live_owner(&mut self, owner: &str) {
        self.identities.forget_live_owner(owner);
    }

    fn retain_sync_projects(&mut self, previous: &Self) {
        for (id, path) in &previous.sync_project_paths {
            if !self.sync_project_paths.contains_key(id) {
                self.sync_project_paths.insert(id.clone(), path.clone());
            }
        }
    }

    pub(in crate::app) fn validate_scope(
        &self,
        source: &impl TaskReadSource,
        method: &str,
        params: &Value,
    ) -> Result<TaskReadFence, String> {
        let identity = match params["project_id"].as_str() {
            Some(id) => id.to_string(),
            None => source
                .task_project_authority(params["task_id"].as_str().unwrap_or_default())
                .stored()?
                .map(|(key, _)| key)
                .unwrap_or_default(),
        };
        self.refuse_deletion_read(source, &identity)?;
        let project_id = if matches!(
            method,
            "tasks.list" | "tasks.filterChoices" | "tasks.counts" | "tasks.lookup"
        ) {
            require_str(params, "project_id")?
        } else {
            let id = require_str(params, "task_id")?;
            if method == "tasks.secretDetail"
                || method == "tasks.get" && super::bounded_detail::requested(params)?
            {
                let (path, _) = source
                    .task_project_authority(&id)
                    .stored()?
                    .ok_or_else(|| format!("unknown task_id: {id}"))?;
                self.project_ids
                    .get(&path)
                    .cloned()
                    .ok_or_else(|| format!("unknown task_id: {id}"))?
            } else {
                self.tracker_task(source, &id)?.0
            }
        };
        let project_path = self
            .project_paths
            .get(&project_id)
            .cloned()
            .ok_or_else(|| format!("unknown project_id: {project_id}"))?;
        Ok(TaskReadFence {
            project_id,
            project_path,
        })
    }

    pub(super) fn v2_project_scope<'a>(
        &'a self,
        read: &crate::store::ReadTransaction<'_>,
        project_id: &str,
    ) -> Result<(&'a str, TaskReadFence), crate::api::v2::Error> {
        use crate::api::v2::Error;
        let project = self.project_paths.get(project_id).ok_or(Error::NotFound)?;
        if self.deleting.contains(project_id)
            || self.deleting.contains(project)
            || read
                .project_deletion_pending(project_id)
                .map_err(Error::store)?
        {
            return Err(Error::Unavailable);
        }
        Ok((
            project,
            TaskReadFence {
                project_id: project_id.into(),
                project_path: project.clone(),
            },
        ))
    }

    pub(super) fn v2_member_scope(
        &self,
        read: &crate::store::ReadTransaction<'_>,
        task_id: &str,
    ) -> Result<TaskReadFence, crate::api::v2::Error> {
        use crate::api::v2::Error;
        let (path, _) = read
            .task_project_authority(task_id)
            .map_err(Error::store)?
            .ok_or(Error::NotFound)?;
        let project = self.project_ids.get(&path).ok_or(Error::NotFound)?;
        self.v2_project_scope(read, project).map(|(_, fence)| fence)
    }

    pub(in crate::app) fn has_project(&self, project_id: &str) -> bool {
        self.project_paths.contains_key(project_id)
    }

    pub(in crate::app) fn event_fence_is_live(&self, fence: &TaskReadFence) -> bool {
        !self.deleting.contains(&fence.project_id)
            && !self.deleting.contains(&fence.project_path)
            && self.validate_fence(fence).is_ok()
    }

    pub(in crate::app) fn validate_fence(&self, fence: &TaskReadFence) -> Result<(), String> {
        if self.project_paths.get(&fence.project_id) == Some(&fence.project_path) {
            Ok(())
        } else {
            Err(format!("unknown project_id: {}", fence.project_id))
        }
    }

    pub(in crate::app) fn tasks_list(
        &self,
        source: &impl TaskReadSource,
        params: &Value,
    ) -> Result<Value, String> {
        if params.get("summary").and_then(Value::as_bool) == Some(true) {
            return self.tasks_list_summary(source, params);
        }
        self.tasks_list_scanned(source, params, None)
    }

    /// MCP bounds candidate decoding as well as returned rows. Sparse filters
    /// can produce an empty page with a cursor; RPC keeps its existing scan policy.
    pub(in crate::app) fn mcp_tasks_list(
        &self,
        source: &impl TaskReadSource,
        params: &Value,
    ) -> Result<Value, String> {
        let limit = match params.get("limit") {
            None | Some(Value::Null) => crate::mcp::MCP_TASK_LIST_MAX,
            Some(value) => value
                .as_u64()
                .filter(|limit| (1..=crate::mcp::MCP_TASK_LIST_MAX).contains(limit))
                .ok_or_else(|| format!("limit must be 1 to {}", crate::mcp::MCP_TASK_LIST_MAX))?,
        };
        let mut params = params.clone();
        params["limit"] = json!(limit);
        self.tasks_list_scanned(source, &params, Some(limit as usize))
    }

    fn tasks_list_scanned(
        &self,
        source: &impl TaskReadSource,
        params: &Value,
        scan: Option<usize>,
    ) -> Result<Value, String> {
        let project_id = require_str(params, "project_id")?;
        let project_path = self
            .project_paths
            .get(&project_id)
            .ok_or_else(|| format!("unknown project_id: {project_id}"))?;
        let state = edits::optional_state(params)?;
        let status = edits::optional_status(params, "status")?;
        let assignee = edits::optional_assignee_filter(params)?;
        let label = crate::app::optional_nonempty_string(params, "label")?;
        let selections = super::selections::has_plural(params)
            .then(|| super::selections::TaskSelections::parse(params))
            .transpose()?;
        let canonical = selections.as_ref().map(|selection| selection.canonical());
        let key = source.tracker_list_key().stored()?;
        let page = pages::PageAsk::parse(
            params,
            &pages::ListOf {
                store_key: &key,
                project_path,
            },
            &pages::ListFilter {
                state,
                status: status.as_deref(),
                assignee: &assignee,
                label,
                selections: canonical.as_ref(),
            },
        )?;
        let stretch = source
            .list_filtered_tasks(
                project_path,
                TaskFilter {
                    state,
                    status: status.as_deref(),
                },
                TaskSeek {
                    below: page.below,
                    take: page.rows_to_keep(),
                    scan: scan.or_else(|| page.rows_to_scan()),
                },
                |task, target| match &selections {
                    Some(selections) => selections.matches_task(task, target),
                    None => {
                        assignee.matches(task, target)
                            && label.is_none_or(|label| {
                                task.labels
                                    .iter()
                                    .any(|one| one.eq_ignore_ascii_case(label))
                            })
                    }
                },
            )
            .stored()?;
        let mut tasks = stretch.tasks;
        let next_cursor = page.cut(&mut tasks, stretch.scanned_to, |task| task.number);
        let rows = self.listed_rows(source, &project_id, tasks)?;
        let mut answer =
            json!({"project_id":project_id,"tasks":rows,"user_session":self.user_session_json()});
        if let Some(cursor) = next_cursor {
            answer["next_cursor"] = json!(cursor);
        }
        Ok(answer)
    }

    fn listed_rows(
        &self,
        source: &impl TaskReadSource,
        project_id: &str,
        tasks: Vec<Task>,
    ) -> Result<Vec<Value>, String> {
        let ids = tasks.iter().map(|task| task.id.clone()).collect::<Vec<_>>();
        let mut timelines = source.load_tracker_timelines(&ids).stored()?;
        let rosters = super::read_identities::ReadRosters::default();
        tasks
            .into_iter()
            .map(|task| {
                #[cfg(test)]
                let _phase = crate::timing::phase_samples::phase("task.row");
                let timeline = timelines.remove(&task.id).unwrap_or_default();
                let task = self.read_task(source, task, &timeline, &rosters);
                let open_alerts = source.users_alerts_on_task(&task.id).stored()?;
                let mut row = views::read_task_json(project_id, &task, &timeline, open_alerts);
                self.extend_task_summary(source, &task, &mut row, Parent::Omit)?;
                Ok(row)
            })
            .collect()
    }

    pub(in crate::app) fn tasks_get(
        &self,
        source: &impl TaskReadSource,
        params: &Value,
    ) -> Result<Value, String> {
        if super::bounded_detail::requested(params)? {
            return self.tasks_get_paged(source, params, false);
        }
        self.whole_task(source, params, true)
    }

    pub(super) fn whole_task(
        &self,
        source: &impl TaskReadSource,
        params: &Value,
        with_reader_metadata: bool,
    ) -> Result<Value, String> {
        let task_id = require_str(params, "task_id")?;
        let (project, task) = self.tracker_task(source, &task_id)?;
        let timeline = source.load_tracker_timeline(&task_id).stored()?;
        let task = self.read_task(source, task, &timeline, &Default::default());
        let ids = views::comment_ids(&timeline);
        let mut alerts = source.alerts_carried(&task.id, &ids).stored()?;
        let readers = if with_reader_metadata {
            source.comment_readers(&ids).stored()?
        } else {
            for alert in alerts.values_mut() {
                alert.snooze = None;
            }
            Default::default()
        };
        let open_alerts = source.users_alerts_on_task(&task.id).stored()?;
        let mut answer = views::task_with_timeline_json(
            &project,
            &task,
            &timeline,
            &alerts,
            &readers,
            open_alerts,
        );
        if let Some(resolution) = source.task_ask_resolution(&task.id).stored()? {
            answer["task"]["ask_resolution"] = json!(resolution);
        }
        self.extend_task_summary(source, &task, &mut answer["task"], Parent::Include)?;
        let (linked_reviews, truncated) = source
            .load_linked_review_summaries(&task.project_path, &task.id)
            .stored()?;
        if !linked_reviews.is_empty() {
            answer["task"]["linked_reviews"] = json!(linked_reviews);
        }
        if truncated {
            answer["task"]["linked_reviews_truncated"] = json!(true);
        }

        Ok(answer)
    }

    fn read_task(
        &self,
        source: &impl TaskReadSource,
        mut task: Task,
        timeline: &[TimelineEntry],
        rosters: &super::read_identities::ReadRosters,
    ) -> Task {
        if task.done_at.is_none() {
            task.done_at = crate::tracker::done_at_from_timeline(&task, timeline);
        }
        self.identities.read_task(source, task, timeline, rosters)
    }

    pub(in crate::app) fn tasks_waiting_on_blocks(
        &self,
        source: &impl TaskReadSource,
        params: &Value,
    ) -> Result<Value, String> {
        let id = require_str(params, "task_id")?;
        let (_, task) = self.tracker_task(source, &id)?;
        let limit = match params.get("limit") {
            None => 20,
            Some(value) => value
                .as_u64()
                .filter(|n| (1..=100).contains(n))
                .ok_or("limit must be 1 to 100")? as usize,
        };
        let cursor = crate::app::optional_nonempty_string(params, "cursor")?;
        let page = source
            .waiting_on_blocks(&task.project_path, &id, limit, cursor)
            .stored()?;
        let mut answer = json!({"blocks":page.blocks});
        if let Some(cursor) = page.next_cursor {
            answer["next_cursor"] = json!(cursor);
        }
        Ok(answer)
    }

    fn tracker_task(
        &self,
        source: &impl TaskReadSource,
        id: &str,
    ) -> Result<(String, Task), String> {
        let task = source
            .load_tracker_task(id)
            .stored()?
            .ok_or_else(|| format!("unknown task_id: {id}"))?;
        let project = self
            .project_paths
            .iter()
            .find(|(_, path)| **path == task.project_path)
            .map(|(id, _)| id.clone())
            .ok_or_else(|| format!("unknown task_id: {id}"))?;
        Ok((project, task))
    }

    pub(super) fn user_session_json(&self) -> Value {
        json!(self.user_session.view())
    }
}

/// Whether a read carries the parent digest. Task detail does, so the page
/// paints its breadcrumb from its own cache; list rows do not.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Parent {
    Include,
    Omit,
}

impl TaskReadContext {
    pub(super) fn extend_task_summary(
        &self,
        source: &impl TaskReadSource,
        task: &Task,
        row: &mut Value,
        parent: Parent,
    ) -> Result<(), String> {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("task.summary");
        if let Some(review) = source.load_review_summary(&task.id).stored()? {
            row["review_summary"] = json!(review);
        }
        let mut dependencies = source
            .waiting_on_summary(&task.project_path, &task.id)
            .stored()?;
        let project = self
            .project_ids
            .get(&task.project_path)
            .map(String::as_str)
            .unwrap_or_default();
        self.identities
            .project_dependency_owners(source, project, &mut dependencies, row)?;
        row["dependencies"] = json!(dependencies);
        let page = source
            .waiting_on_blocks(&task.project_path, &task.id, 20, None)
            .stored()?;
        row["dependencies"]["blocks"] = json!(page.blocks);
        if let Some(cursor) = page.next_cursor {
            row["dependencies"]["blocks_next_cursor"] = json!(cursor);
        }
        extend_subtasks(source, task, row, parent)?;
        extend_assignment(source, &task.id, row)
    }
}

/// The relationship progress, child counts and, on detail, the same-project
/// parent digest (Tasks Spec §3.7).
fn extend_subtasks(
    source: &impl TaskReadSource,
    task: &Task,
    row: &mut Value,
    parent: Parent,
) -> Result<(), String> {
    let digest = source
        .task_subtask_digest(&task.project_path, &task.id)
        .stored()?;
    if let Some(subtasks) = digest.subtasks {
        row["subtasks"] = subtasks;
    }
    if let Some(progress) = digest.progress {
        row["progress"] = progress;
    }
    if let Some(digest) = digest.parent.filter(|_| parent == Parent::Include) {
        row["parent"] = digest;
    }
    Ok(())
}

pub(super) fn extend_assignment(
    source: &impl TaskReadSource,
    id: &str,
    row: &mut Value,
) -> Result<(), String> {
    let Some(intent) = source
        .current_delivery_intent(id)
        .stored()?
        .filter(|intent| {
            matches!(
                intent.state.as_str(),
                "waiting" | "queued" | "provisioning" | "failed"
            )
        })
    else {
        return Ok(());
    };
    let state = match intent.state.as_str() {
        "provisioning" => "queued",
        state => state,
    };
    row["deferred_assignment"] =
        json!({"id":intent.id,"target":intent.target,"state":state,"error":intent.error});
    Ok(())
}

impl TaskReadContext {
    fn refuse_deletion_read(
        &self,
        source: &impl TaskReadSource,
        identity: &str,
    ) -> Result<(), String> {
        if self.deleting.contains(identity) || source.project_deletion_pending(identity).stored()? {
            return Err("Project is deletion-pending; retry project.delete with the original project_id and deletion mode".into());
        }
        Ok(())
    }
}
