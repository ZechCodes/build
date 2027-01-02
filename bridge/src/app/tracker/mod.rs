//! The per-project task tracker's verbs (spec: Tasks).
//!
//! NOT `app/tasks/`, which is the retired plan-and-stages flow. The two share
//! the English word and nothing else: different tables, different verbs, and
//! neither reads the other.
//!
//! Every verb here is the same three steps — resolve the task (or the
//! project), decide what changed and what the timeline should say about it,
//! then write the record and its events in one store call and tell the project
//! something moved. The deciding is [`edits`]; the shape a client reads is
//! [`views`]; the fencing an agent-supplied reference goes through is
//! [`refs`].

mod activity;
mod agent_files;
mod aggregates;
pub(in crate::app) mod attachments;
mod bounded_detail;
mod bounded_pages;
pub(in crate::app) mod scoped;
mod secret_detail;
pub(crate) mod sync_scopes;
#[cfg(test)]
mod sync_tests;
pub(in crate::app) use attachments::read_task_attachment;
mod closure_context;
mod comment_addressee;
mod comment_audience;
mod comments;
mod completion_authority;
mod create;
mod custody;
pub(in crate::app) use completion_authority::{
    PendingTaskCompletionAuthority, TaskCompletionAuthority,
};
mod deferred_delivery;
mod deferred_resources;
mod delivery_acceptance;
pub(in crate::app) mod delivery_admission;
mod delivery_notices;
mod delivery_reservation;
pub(in crate::app) use delivery_reservation::{TaskDeliveryReservation, TaskDeliveryReservations};
mod delivery_service;
mod delivery_settlement;
#[cfg(test)]
pub(in crate::app) use delivery_service::after_delivery_selection_for_test;
#[cfg(test)]
pub(in crate::app) use delivery_service::{delivery_step, review_delivery_step};
pub(in crate::app) use delivery_settlement::DeliverySettlement;
mod dispatch;
#[cfg(test)]
pub(in crate::app) use deferred_delivery::DeferredDeliveryBoundary;
mod edits;
mod failures;
mod filing;
mod handoff;
mod held_recordings;
mod identities;
mod inbox;
mod notice_words;
mod notices;
mod observed_identities;
mod pages;
mod placement;
mod push;
mod read;
mod read_identities;
mod read_source;
pub(in crate::app) use notices::notice_envelope;
#[cfg(test)]
pub(in crate::app) use push::news_phrase;
pub(in crate::app) use read::{TaskReadContext, TaskReadFence, TaskSyncAdmission};
mod query_selections;
mod refs;
mod reminder;
mod reviews;
mod said;
mod secret_comment;
mod secret_create;
mod secret_receipts;
mod secret_update;
mod selections;
mod snoozed_unread;
mod stall_service;
mod subtask_notices;
mod summaries;
mod tools;
mod tracking;
mod v2_detail;
mod v2_list;
mod views;
mod waiting_on;
mod waiting_on_api;

#[cfg(test)]
pub(in crate::app) use agent_files::between_check_and_copy;
pub use agent_files::AGENT_ATTACHMENT_MAX_BYTES;
pub(in crate::app) use agent_files::{open_regular as open_agent_file, AgentFilePlan, AgentFiles};
pub use attachments::ATTACHMENT_READ_CHUNK_BYTES;

pub(in crate::app) use dispatch::AssignTarget;
#[cfg(test)]
pub(in crate::app) use inbox::unread_since_mark;
pub(in crate::app) use inbox::PreparedWatchedTask;
pub(in crate::app) use views::columns_json;

use self::comment_audience::CommentAudience;
use crate::app::VerbReply;
use crate::app::{require_str, AppState};
use crate::store::{Store, TaskSecretRequest, TrackerTaskPublication};
use crate::tracker::{Actor, Task, TaskComment, TaskEvent, TaskEventKind};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

/// What a verb is about to write: the record as it now stands, and everything
/// the timeline should say about how it got there.
///
/// Carried as one value because the two are one write — a refusal must not
/// leave a timeline claiming a move the record does not show — and because
/// every verb builds the same shape.
pub(in crate::app) struct TaskWrite {
    pub(in crate::app) task: Task,
    pub(in crate::app) comments: Vec<TaskComment>,
    pub(in crate::app) events: Vec<TaskEvent>,
    /// Who is making this change.
    ///
    /// Carried on the write rather than passed beside it: a tracking notice
    /// must not go back to whoever caused it, and that exclusion is the rule
    /// the whole feature rests on. An argument every caller had to remember to
    /// keep in step would be one a caller could get wrong.
    pub(in crate::app) actor: Actor,
    expected_review_version: Option<u64>,
    content_changed: bool,
    title_changed: bool,
    previous_parent_task_id: Option<String>,
}

impl TaskWrite {
    fn apply_publication(
        &mut self,
        observation: &crate::store::TrackerTaskPublication,
        additional: Vec<TaskEvent>,
    ) {
        self.task = observation.current.task.clone();
        if self.task.status == crate::tracker::CLOSED_STATUS
            && additional
                .iter()
                .any(|event| event.kind == TaskEventKind::ReviewCompleted)
        {
            self.events.retain(|event| {
                event.kind != TaskEventKind::Moved
                    || event.payload["to"] != crate::tracker::DONE_STATUS
            });
        }
        self.events.extend(additional);
    }

    /// A write, and who is making it.
    fn by(actor: Actor, task: Task) -> TaskWrite {
        TaskWrite {
            previous_parent_task_id: task.links.parent_task_id.clone(),
            task,
            comments: Vec::new(),
            events: Vec::new(),
            actor,
            expected_review_version: None,
            content_changed: false,
            title_changed: false,
        }
    }

    /// Whether this write moves a task that links a workspace to Done or
    /// closes it: that workspace may have just become reclaimable.
    fn finishes_a_workspace_task(&self) -> bool {
        !self.task.links.workspace_ids.is_empty() && self.events.iter().any(notices::finishes)
    }

    pub(in crate::app) fn event(
        &mut self,
        actor: &Actor,
        kind: TaskEventKind,
        payload: Value,
        now: &str,
    ) {
        let event = TaskEvent::new(&self.task.id, actor.clone(), kind, payload, now);
        if kind == TaskEventKind::Watched && self.task.watch_started_after.is_none() {
            self.task.watch_started_after = Some(event.id.clone());
        }
        self.events.push(event);
    }
}

impl AppState {
    // ------------------------------------------------------------- reads ---

    /// Legacy synchronous adapters used by mutation answers and MCP. The
    /// application RPC lane calls the same projection on a ReadTransaction.
    pub(crate) fn tasks_list(&self, params: &Value) -> Result<Value, String> {
        if params.get("summary").and_then(Value::as_bool) == Some(true) {
            return self
                .tracker_store()?
                .read_task_projection(|read| self.task_read_context().tasks_list(read, params));
        }
        self.task_read_context()
            .tasks_list(self.tracker_store()?, params)
    }

    pub(crate) fn tasks_filter_choices(&self, params: &Value) -> Result<Value, String> {
        self.task_read_context()
            .tasks_filter_choices(self.tracker_store()?, params)
    }

    pub(crate) fn tasks_get(&self, params: &Value) -> Result<Value, String> {
        self.task_read_context()
            .tasks_get(self.tracker_store()?, params)
    }

    /// Task mutation replies share the timeline with agent callers. Keep the
    /// device user's reader metadata in app detail reads.
    pub(crate) fn task_write_detail(&self, task_id: &str) -> Result<Value, String> {
        self.task_read_context().whole_task(
            self.tracker_store()?,
            &json!({"task_id":task_id}),
            false,
        )
    }

    /// Give a task filed before `done_at` existed the one its timeline
    /// says, and keep it, so the next write carries it too.
    fn backfill_done_at(
        &self,
        mut task: Task,
        timeline: &[crate::tracker::TimelineEntry],
    ) -> Result<Task, String> {
        let done_at = crate::tracker::done_at_from_timeline(&task, timeline);
        if task.done_at.is_none() && done_at.is_some() {
            task.done_at = done_at;
            task = self
                .tracker_store()?
                .backfill_tracker_task(&task)
                .stored()?;
        }
        Ok(task)
    }

    /// `tasks.columns` — the board's columns, in board order.
    ///
    /// Takes a project it does not read, so the verb does not have to change
    /// when columns become per-project. A project that is not registered is
    /// still refused: answering for one is saying it exists.
    pub(crate) fn tasks_columns(&mut self, params: &Value) -> Result<Value, String> {
        let project_id = require_str(params, "project_id")?;
        self.tracker_project_path(&project_id)?;
        Ok(columns_json(&project_id))
    }

    // ------------------------------------------------------------ writes ---

    /// `tasks.update` — title, body, labels, priority, status, state.
    ///
    /// Only the fields present are applied, and each one that actually changes
    /// something writes its own event. A title, a body or a priority writes
    /// no visible event: their activity checkpoint retains the inbox streak.
    pub(crate) fn tasks_update(&mut self, params: &Value) -> Result<Value, String> {
        self.update_task_at(params, &crate::store::now_rfc3339())
    }

    pub(in crate::app) fn update_task_at(
        &mut self,
        params: &Value,
        now: &str,
    ) -> Result<Value, String> {
        let task_id = require_str(params, "task_id")?;
        let (project_id, task) = self.tracker_task(&task_id)?;
        let write = Self::prepare_task_update(task, params, now, |id| {
            self.tracker_store()?.load_tracker_task(id).stored()
        })?;
        self.commit_task_write(&project_id, write, now)
    }

    fn prepare_task_update(
        task: Task,
        params: &Value,
        now: &str,
        load_parent: impl FnMut(&str) -> Result<Option<Task>, String>,
    ) -> Result<TaskWrite, String> {
        edits::check_body_precondition(&task.body, params)?;
        let mut write = TaskWrite::by(Actor::User, task);
        edits::apply_update(&mut write, params, &Actor::User, now)?;
        let placement = crate::tracker::Placement::from_params(params)?;
        Self::apply_placement_with(&mut write, &placement, now, load_parent)?;
        Ok(write)
    }

    /// `tasks.comment` — say something, with typed references fenced twice.
    pub(crate) fn tasks_comment(&mut self, params: &Value) -> Result<VerbReply, String> {
        if crate::execution::dispatch::has_task_secret_write_fields(params) {
            return Err("unauthorized".into());
        }
        self.write_user_comment(params, None)
    }

    fn write_user_comment(
        &mut self,
        params: &Value,
        secret_request: Option<TaskSecretRequest>,
    ) -> Result<VerbReply, String> {
        let task_id = require_str(params, "task_id")?;
        let (project_id, task) = self.tracker_task(&task_id)?;
        task.require_commentable()?;
        let carries_files = params["attachments"]
            .as_array()
            .is_some_and(|files| !files.is_empty());
        let body = edits::comment_body(params, secret_request.is_some() || carries_files)?;
        let refs = refs::fenced_refs(params, &task, &self.task_checkout_ids(&task))?;
        let device_files = params
            .get("attachments")
            .filter(|files| !files.is_null())
            .map(|files| json!({"attachments": files}));
        let metadata = comments::CommentMetadata::from_params(self, &task.id, params)?;
        let now = crate::store::now_rfc3339();
        let comment = TaskComment {
            review_notice: None,
            id: crate::tracker::new_comment_id(),
            task_id: task.id.clone(),
            author: Actor::User,
            body,
            anchor: metadata.anchor.map(Box::new),
            reply_to: metadata.reply_to,
            reply_quote: metadata.reply_quote,
            opinion: metadata.opinion.map(Box::new),
            mentions_user: false,
            ask_pending: false,
            raises: None,
            refs,
            attachments: Vec::new(),
            created_at: now.clone(),
            author_context: None,
        };
        if let Some(check) = metadata.commit_check {
            return self.defer_task_comment(comments::DeferredCommentWrite {
                project_id,
                comment,
                caller: None,
                expected_review_version: metadata.expected_review_version,
                check,
                post: None,
                secret_request,
                device_files,
                agent_files: AgentFiles::default(),
            });
        }
        let write = comments::comment_write(task, comment, metadata.expected_review_version);
        self.commit_comment_write(
            &project_id,
            write,
            &now,
            secret_request.as_ref(),
            device_files.as_ref(),
            &AgentFiles::default(),
        )
        .map(VerbReply::from)
    }

    /// What the retired `tasks.link` did (#207), for the tests that link a
    /// task by hand: the links asked for, through the checks the MCP
    /// `link_task` runs, signed by the user.
    #[cfg(test)]
    pub(in crate::app) fn link_task_as_user(&mut self, params: &Value) -> Result<Value, String> {
        let task_id = require_str(params, "task_id")?;
        let (project_id, task) = self.tracker_task(&task_id)?;
        let asked = edits::asked_links(params)?;
        let mut write = TaskWrite::by(Actor::User, task);
        let now = crate::store::now_rfc3339();
        self.apply_links(&project_id, &mut write, &asked, &Actor::User, &now)?;
        self.commit_task_write(&project_id, write, &now)
    }

    /// `tasks.close` — closing an already closed task is a conflict, not a
    /// silent no-op: the caller believed something that was not true.
    pub(crate) fn tasks_close(&mut self, params: &Value) -> Result<Value, String> {
        let task_id = require_str(params, "task_id")?;
        let (project_id, task) = self.tracker_task(&task_id)?;
        if !task.is_open() {
            return Err(format!("task #{} is already closed", task.number));
        }
        let reason = crate::app::optional_nonempty_string(params, "reason")?.map(str::to_string);
        let now = crate::store::now_rfc3339();
        let mut write = TaskWrite::by(Actor::User, task);
        edits::close(&mut write, &Actor::User, reason, &now);
        self.commit_task_write(&project_id, write, &now)
    }

    /// `tasks.reopen` — the same rule the other way.
    pub(crate) fn tasks_reopen(&mut self, params: &Value) -> Result<Value, String> {
        let task_id = require_str(params, "task_id")?;
        let (project_id, task) = self.tracker_task(&task_id)?;
        if task.is_open() {
            return Err(format!("task #{} is already open", task.number));
        }
        let now = crate::store::now_rfc3339();
        let mut write = TaskWrite::by(Actor::User, task);
        edits::reopen(&mut write, &Actor::User, &now);
        self.commit_task_write(&project_id, write, &now)
    }

    // ------------------------------------------------------------ shared ---

    /// Write a record and everything its timeline says about the change, then
    /// tell the project it moved.
    ///
    /// The one place a tracker write lands, so `updated_at`, the store call and
    /// the push note cannot be done three different ways by ten verbs.
    pub(in crate::app) fn commit_task_write(
        &mut self,
        project_id: &str,
        mut write: TaskWrite,
        now: &str,
    ) -> Result<Value, String> {
        self.prepare_task_write(&mut write, now)?;
        let (observation, additional) = self
            .tracker_store()?
            .save_review_task_activity_observed(
                &write.task,
                &write.comments,
                &write.events,
                &write.actor,
                write.expected_review_version,
                now,
            )
            .stored()?;
        Ok(self.finish_task_write(project_id, write, observation, additional))
    }

    fn prepare_task_write(&self, write: &mut TaskWrite, now: &str) -> Result<(), String> {
        let mut timeline = self
            .tracker_store()?
            .load_tracker_timeline(&write.task.id)
            .stored()?;
        Self::prepare_task_activity(write, &mut timeline, now);
        self.capture_task_identities(&mut write.task, &timeline);
        Ok(())
    }

    fn prepare_task_activity(
        write: &mut TaskWrite,
        timeline: &mut Vec<crate::tracker::TimelineEntry>,
        now: &str,
    ) {
        write.task.updated_at = now.to_string();
        timeline.extend(
            write
                .comments
                .iter()
                .cloned()
                .map(crate::tracker::TimelineEntry::Comment)
                .chain(
                    write
                        .events
                        .iter()
                        .cloned()
                        .map(crate::tracker::TimelineEntry::Event),
                )
                .collect::<Vec<_>>(),
        );
        if write.content_changed {
            let session = inbox::task_activity_session(&write.task, timeline);
            write.task.activity_session =
                crate::session_summary::message_millis(now).map(|ts| session.updated(ts));
        }
    }

    fn finish_task_write(
        &mut self,
        project_id: &str,
        write: TaskWrite,
        observation: crate::store::TrackerTaskPublication,
        additional: Vec<TaskEvent>,
    ) -> Value {
        self.finish_comment_write(project_id, write, observation, additional)
            .0
    }

    /// The same, with who was told of the agent's comment it carries.
    fn finish_comment_write(
        &mut self,
        project_id: &str,
        mut write: TaskWrite,
        observation: crate::store::TrackerTaskPublication,
        additional: Vec<TaskEvent>,
    ) -> (Value, Option<CommentAudience>) {
        write.apply_publication(&observation, additional);
        let audience = self.publish_observed_task_write(project_id, &write, &observation);
        let task = self.observed_task_json(project_id, &observation.current);
        (json!({ "task": task }), audience)
    }

    pub(in crate::app) fn observed_task_json(
        &self,
        project: &str,
        observation: &crate::store::TrackerTaskObservation,
    ) -> Value {
        let task =
            self.task_with_observed_identities(observation.task.clone(), &observation.timeline);
        let mut row = views::read_task_json(
            project,
            &task,
            &observation.timeline,
            observation.open_alerts,
        );
        if let Some(resolution) = &observation.ask_resolution {
            row["ask_resolution"] = json!(resolution);
        }
        inbox::extend_observed_waiting_summary(observation, &mut row);
        self.project_observed_dependency_owners(project, observation, &mut row);
        if let Some(review) = &observation.review {
            row["review_summary"] = json!(review);
        }
        row
    }

    fn publish_observed_task_write(
        &mut self,
        project: &str,
        write: &TaskWrite,
        publication: &crate::store::TrackerTaskPublication,
    ) -> Option<CommentAudience> {
        self.publish_task_write_observation(project, write, publication);
        self.deliver_task_write(project, write)
    }

    fn publish_task_write_observation(
        &mut self,
        project: &str,
        write: &TaskWrite,
        publication: &crate::store::TrackerTaskPublication,
    ) {
        let workspace_changed = publication
            .current
            .review
            .as_ref()
            .is_some_and(|summary| self.install_workspace_review_parent(summary));
        // Child inbox rows carry this committed title even without a child write.
        let child_parent_changed = write.title_changed
            && self.install_snapshot_task_parent_title(project, &publication.current.task);
        self.publish_observed_task_action(project, write, publication);
        if child_parent_changed {
            self.changes.note_board();
        }
        self.invalidate_task_parents(project, write);
        if workspace_changed {
            let workspace = &publication
                .current
                .review
                .as_ref()
                .expect("review observed")
                .workspace_id;
            self.changes
                .note_kind(workspace, crate::changes::Kind::State);
            self.changes
                .note_board_lists(crate::changes::BoardLists::WORKSPACES);
        }
    }

    fn note_observed_tasks_changed(&self, project: &str, publication: &TrackerTaskPublication) {
        let (changed, counts_changed) = self.install_observed_task_changes(project, publication);
        self.publish_task_snapshot_projection();
        self.changes.note_tasks(project, &changed);
        self.note_project_list_counts(counts_changed);
    }

    fn publish_observed_task_action(
        &mut self,
        project: &str,
        write: &TaskWrite,
        publication: &TrackerTaskPublication,
    ) {
        let (changed, counts_changed) = self.install_observed_task_changes(project, publication);
        self.publish_task_with_actor_message(write, counts_changed);
        self.changes.note_tasks(project, &changed);
        self.note_project_list_counts(counts_changed);
    }

    fn install_observed_task_changes(
        &self,
        project: &str,
        publication: &TrackerTaskPublication,
    ) -> (Vec<String>, bool) {
        let counts_changed = self.refresh_project_list_counts(project);
        let changed = self.install_observed_task_rows(project, publication);
        (changed, counts_changed)
    }

    fn publish_observed_task_rows(
        &self,
        project: &str,
        publication: &crate::store::TrackerTaskPublication,
    ) {
        let changed = self.install_observed_task_rows(project, publication);
        if self.snapshot_projection_initialized() {
            self.publish_task_snapshot_projection();
        }
        self.changes.note_tasks(project, &changed);
    }

    pub(in crate::app) fn publish_review_sync_tasks(
        &self,
        project: &str,
        publication: &crate::store::TrackerTaskPublication,
    ) {
        let counts_changed = self.refresh_project_list_counts(project);
        let changed = self.install_observed_task_rows(project, publication);
        // The task and its review workspace use the same published root.
        self.publish_snapshot_projection();
        self.changes.note_tasks(project, &changed);
        self.note_project_list_counts(counts_changed);
    }

    fn install_observed_task_rows(
        &self,
        project: &str,
        publication: &crate::store::TrackerTaskPublication,
    ) -> Vec<String> {
        let observations = std::iter::once(&publication.current).chain(publication.related.iter());
        self.note_task_admission_keys(observations.clone().map(|observation| {
            (
                observation.task.id.as_str(),
                observation.task.project_path.as_str(),
            )
        }));
        let mut changed = publication.stall_cleared_ancestors.clone();
        for observation in observations {
            changed.push(observation.task.id.clone());
            if let Some(parent) = observation
                .review
                .as_ref()
                .and_then(|review| review.parent_task_id.as_ref())
            {
                changed.push(parent.clone());
            }

            if self.snapshot_projection_initialized() {
                let row = self.watched_task_observation_row(project, observation);
                self.install_snapshot_watched_task(project, &observation.task.id, row);
            }
        }
        changed
    }

    /// Deliver side effects only after the task and its activity are durable.
    /// Explicit review completion uses this path too, including workspace
    /// reclaim when completion moved a linked task into Done.
    fn publish_task_write(&mut self, project_id: &str, write: &TaskWrite) {
        self.note_tasks_changed(project_id, &write.task.id);
        self.invalidate_task_parents(project_id, write);
        self.deliver_task_write(project_id, write);
        self.say_what_the_agent_did(write);
    }

    fn invalidate_task_parents(&self, project: &str, write: &TaskWrite) {
        let parents = write
            .previous_parent_task_id
            .iter()
            .chain(write.task.links.parent_task_id.iter())
            .cloned()
            .collect::<Vec<_>>();
        if !parents.is_empty() {
            self.changes.note_tasks(project, &parents);
        }
    }

    fn deliver_task_write(&mut self, project: &str, write: &TaskWrite) -> Option<CommentAudience> {
        if write.finishes_a_workspace_task() {
            self.nudge_workspace_reclaim();
        }
        // A failed conversation write cannot turn a durable task change into
        // a refusal.
        let audience = self.notify_trackers(project, write);
        self.tell_parent_when_required_done(write);
        self.push_task_news(write);
        audience
    }

    /// One timeline entry about a linked workspace, without waking anybody.
    ///
    /// What happens to a task's workspace (#135) — Build noticing it went
    /// quiet, Build dropping its build output, somebody reclaiming it — is
    /// bookkeeping about the workspace. The append leaves the task in its
    /// place in every list, and
    /// its watchers are not told: the project agent hears about quiet
    /// workspaces in one notice for the whole sweep, and whoever reclaimed one
    /// already knows.
    pub(in crate::app) fn record_quiet_event(
        &mut self,
        task_id: &str,
        actor: &Actor,
        kind: TaskEventKind,
        payload: Value,
    ) -> Result<(), String> {
        let now = crate::store::now_rfc3339();
        let event = TaskEvent::new(task_id, actor.clone(), kind, payload, &now);
        self.record_quiet_events(&[event])
    }

    /// Quiet events can update the last event on an inbox row. They leave
    /// task counts, ownership and ancestor stall markers alone.
    pub(in crate::app) fn record_quiet_events(
        &mut self,
        events: &[TaskEvent],
    ) -> Result<(), String> {
        let mut targets = BTreeMap::<_, BTreeSet<_>>::new();
        for event in events {
            let (project_id, task) = self.tracker_task(&event.task_id)?;
            targets
                .entry((project_id, task.project_path))
                .or_default()
                .insert(event.task_id.clone());
        }
        let store = self.tracker_store()?;
        store.append_tracker_task_events(events).stored()?;
        self.note_task_admission_keys(targets.iter().flat_map(|((_, key), tasks)| {
            tasks.iter().map(move |task| (task.as_str(), key.as_str()))
        }));
        if self.snapshot_projection_initialized() {
            for ((project, key), tasks) in &targets {
                self.refresh_quiet_task_rows(store, project, key, tasks);
            }
            self.publish_task_snapshot_projection();
        }
        for ((project, _), tasks) in targets {
            self.changes
                .note_tasks(&project, &tasks.into_iter().collect::<Vec<_>>());
        }
        Ok(())
    }

    fn refresh_quiet_task_rows(
        &self,
        store: &Store,
        project: &str,
        key: &str,
        tasks: &BTreeSet<String>,
    ) {
        let rows = store.read_task_projection(|read| {
            tasks
                .iter()
                .map(|task| {
                    Ok(read
                        .tracker_task_inbox_observation(key, task)
                        .stored()?
                        .as_ref()
                        .and_then(|observation| {
                            self.watched_task_observation_row(project, observation)
                        }))
                })
                .collect::<Result<Vec<_>, _>>()
        });
        match rows {
            Ok(rows) => {
                for (task, row) in tasks.iter().zip(rows) {
                    self.install_snapshot_watched_task(project, task, row);
                }
            }
            Err(error) => {
                self.fence_snapshot_watched_tasks(project);
                eprintln!("quiet task observation {project}: {error}");
            }
        }
    }

    /// Add the links asked for, each checked against the task's own project
    /// and each writing one `linked` event.
    pub(in crate::app) fn apply_links(
        &mut self,
        project_id: &str,
        write: &mut TaskWrite,
        asked: &edits::AskedLinks,
        actor: &Actor,
        now: &str,
    ) -> Result<(), String> {
        for (kind, value) in asked.entries() {
            // A parent is a placement, and says so with the event every
            // other way of placing a task writes (#1217).
            if kind == "parent_task_id" {
                self.apply_placement(write, &crate::tracker::Placement::under(value), now)?;
                continue;
            }
            self.refuse_foreign_link(project_id, kind, value)?;
            let added = match kind {
                "workspace_id" => {
                    crate::tracker::TaskLinks::add(&mut write.task.links.workspace_ids, value)
                }
                "branch" => crate::tracker::TaskLinks::add(&mut write.task.links.branches, value),
                "commit" => crate::tracker::TaskLinks::add(&mut write.task.links.commits, value),
                _ => crate::tracker::TaskLinks::add(&mut write.task.links.conversation_ids, value),
            };
            if added {
                write.event(actor, TaskEventKind::Linked, json!({ kind: value }), now);
            }
        }
        Ok(())
    }

    /// A parent is one task of the same project, never the task itself and
    /// never a link that closes a loop: a cycle makes "the tasks under this
    /// one" a question with no answer.
    fn link_parent(
        write: &mut TaskWrite,
        parent_id: &str,
        load_parent: impl FnMut(&str) -> Result<Option<Task>, String>,
    ) -> Result<bool, String> {
        if parent_id == write.task.id {
            return Err("a task cannot be its own parent".to_string());
        }
        if write.task.links.parent_task_id.as_deref() == Some(parent_id) {
            return Ok(false);
        }
        crate::tracker::placement::checked_parent_chain(&write.task, parent_id, load_parent)?;
        write.task.links.parent_task_id = Some(parent_id.to_string());
        Ok(true)
    }

    /// Refuse a link that names something of another project. A link is what
    /// a task is about, and a task is about its own project.
    fn refuse_foreign_link(&self, project_id: &str, kind: &str, value: &str) -> Result<(), String> {
        match kind {
            "workspace_id" => {
                let workspace = self
                    .workspaces
                    .get(value)
                    .ok_or_else(|| format!("unknown workspace_id: {value}"))?;
                if workspace.project_id != project_id {
                    return Err(format!("workspace {value} is not in project {project_id}"));
                }
                self.assert_tracker_scope(|| crate::app::scopes::ScopeKey::Workspace(value.into()));
                // The registry retains the workspace and its aliases until
                // deletion settles. A probe can still lose to a link, but
                // the checkout removal lease already owns this boundary.
                if self.checkout_removal_blocks_writers(&self.cached_snapshot_root(&workspace.root))
                {
                    return Err(crate::reclaim::BUSY.into());
                }
            }
            "conversation_id" => {
                if self.projects.project_id_of(value) != Some(project_id) {
                    return Err(format!(
                        "conversation {value} is not in project {project_id}"
                    ));
                }
            }
            // A branch and a commit are words about a repository Build may not
            // have fetched yet. Shape is all there is to check — a commit is
            // held to being a sha — and the checkout is what settles the rest.
            "commit" if !is_commit_sha(value) => {
                return Err(format!("commit link is invalid: {value}"));
            }
            _ => {}
        }
        Ok(())
    }

    /// The checkout ids every workspace this task links derives, for the one
    /// reference kind that names a checkout rather than a record.
    ///
    /// Derived from each directory's PATH, the way `external_worktree_id`
    /// mints them everywhere else, so two directories called `bridge` in two
    /// workspaces are two ids and a reference cannot cross between them.
    fn task_checkout_ids(&self, task: &Task) -> std::collections::BTreeSet<String> {
        task.links
            .workspace_ids
            .iter()
            .filter_map(|workspace_id| self.workspaces.get(workspace_id))
            .flat_map(|workspace| {
                workspace
                    .directories
                    .iter()
                    .map(|directory| crate::worktree::external_worktree_id(&directory.path))
                    .collect::<Vec<_>>()
            })
            .collect()
    }

    /// One task and the project id it belongs to.
    ///
    /// The record holds an opaque key; the wire holds an id. Resolving here means no
    /// verb above ever sees the key, and a task whose project has been
    /// removed reads as unknown rather than as a task nobody can act on.
    pub(in crate::app) fn tracker_task(&mut self, task_id: &str) -> Result<(String, Task), String> {
        let task = self
            .tracker_store()?
            .load_tracker_task(task_id)
            .stored()?
            .ok_or_else(|| format!("unknown task_id: {task_id}"))?;
        let project_id = self
            .project_by_key(&task.project_path)
            .map(|project| project.id.clone())
            .ok_or_else(|| format!("unknown task_id: {task_id}"))?;
        Ok((project_id, task))
    }

    /// The opaque identity used by task storage, under its legacy path name.
    pub(in crate::app) fn tracker_project_path(&self, project_id: &str) -> Result<String, String> {
        self.projects
            .get(project_id)
            .map(|project| project.project_key.clone())
            .ok_or_else(|| format!("unknown project_id: {project_id}"))
    }

    /// Tell every `changes` subscriber that this project's tasks moved.
    ///
    /// Called after the write lands, never before: a subscriber told to refetch
    /// ahead of the commit would read the state the write is about to replace.
    pub(in crate::app) fn note_tasks_changed(&self, project_id: &str, task_id: &str) {
        let (changed, counts_changed) = self.prepare_tasks_changed(project_id, task_id);
        if self.snapshot_projection_initialized() {
            self.publish_snapshot_projection();
        }
        self.changes.note_tasks(project_id, &changed);
        self.note_project_list_counts(counts_changed);
    }

    fn note_review_opening_changed(
        &self,
        project: &str,
        workspace: &str,
        task: &str,
        parent: Option<String>,
    ) {
        let (mut changed, _) = self.prepare_tasks_changed(project, task);
        changed.extend(parent);
        self.note_board_lists_while_reconciling(crate::changes::BoardLists::WORKSPACES);
        self.changes.note_tasks(project, &changed);
        self.changes
            .note_kind(workspace, crate::changes::Kind::State);
    }

    fn prepare_tasks_changed(&self, project_id: &str, task_id: &str) -> (Vec<String>, bool) {
        let mut changed = vec![task_id.to_string()];
        if let Some(project) = self.projects.get(project_id) {
            self.note_task_admission_keys([(task_id, project.project_key.as_str())]);
            if let Some(store) = &self.store {
                match store.task_stall_ancestor_ids(&project.project_key, task_id) {
                    Ok(ancestors) => changed.extend(ancestors),
                    Err(error) => eprintln!("stalled task ancestors {project_id}: {error}"),
                }
            }
        }
        let counts_changed = self.refresh_project_list_counts(project_id);
        if self.snapshot_projection_initialized() {
            if let Err(error) = self.refresh_project_snapshot_task_observations(project_id) {
                eprintln!("watched task observation {project_id}: {error}");
            }
        }
        (changed, counts_changed)
    }

    fn note_task_admission_keys<'a>(&self, entries: impl IntoIterator<Item = (&'a str, &'a str)>) {
        let published = self.task_admission_keys();
        let changed: Vec<(String, String)> = entries
            .into_iter()
            .filter(|(task, project)| published.get(*task).map(String::as_str) != Some(*project))
            .map(|(task, project)| {
                self.assert_tracker_scope(|| crate::app::scopes::ScopeKey::Task(task.to_owned()));
                (task.to_owned(), project.to_owned())
            })
            .collect();
        if !changed.is_empty() {
            self.publish_task_admission(&changed);
        }
    }

    fn refresh_project_list_counts(&self, project: &str) -> bool {
        let previous = self.project_task_counts(project);
        if let Err(error) = self.refresh_project_task_counts(project) {
            eprintln!("project task counts {project}: {error}");
            return false;
        }
        self.project_task_counts(project) != previous
    }

    fn note_project_list_counts(&self, changed: bool) {
        if changed {
            self.changes.note_board_lists(crate::changes::BoardLists {
                projects: true,
                ..crate::changes::BoardLists::default()
            });
        }
    }

    /// The store, or why there is none.
    ///
    /// A bridge running without persistence has no tracker: a task that
    /// vanishes on restart is worse than a tracker that says it is not
    /// available, because the user would file work into it and lose it.
    pub(in crate::app) fn tracker_store(&self) -> Result<&Store, String> {
        self.store
            .as_ref()
            .ok_or_else(|| "tasks need a durable store; this bridge has none".to_string())
    }
}

/// Whether a word is a full commit sha: forty lowercase hex digits, the same
/// shape a thread link's commit is held to.
pub(in crate::app) fn is_commit_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

/// A store call's answer as a verb's refusal.
///
/// Exists so the verbs above can say `.stored()?` rather than repeating the
/// same `map_err` at every store call, without an `impl From<StoreError> for
/// String` that would quietly change how every other module in the crate
/// converts one.
pub(in crate::app) trait StoredAnswer<T> {
    fn stored(self) -> Result<T, String>;
}

impl<T> StoredAnswer<T> for Result<T, crate::store::StoreError> {
    fn stored(self) -> Result<T, String> {
        self.map_err(|error| error.to_string())
    }
}
