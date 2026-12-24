//! What an agent may do to its project's tasks (spec: Tasks → The MCP
//! tools).
//!
//! Twelve tools, on the coding and project surfaces alike, each a thin wrapper
//! over the verb of the same shape: the same code path, the same refusals, the
//! same record afterwards. What the wrapper adds is who is calling.
//!
//! Two things are never arguments. **The project** comes from the calling
//! agent's conversation owner binding, so a tool call cannot reach a project
//! this agent does not work on however it is spelled — a call carrying a
//! project id is parsed as though it had not. **The author** is the calling
//! agent, so a comment is signed by whoever wrote it and an event by whoever
//! caused it, rather than by whoever the call claims.

use super::scoped::mutation::{Mutation, TaskAdmission};
use super::{
    edits,
    secret_receipts::{claim_descriptors, task_secret_store_message},
    AssignTarget, StoredAnswer, TaskWrite,
};
use crate::app::conversations::AttachmentAuthor;
use crate::app::mcp::McpConversationGeneration;
use crate::app::VerbReply;
use crate::app::{AppMutex, AppState, DeferredWork};
use crate::mcp::BridgeAction;
use crate::store::{
    task_secret_receipts::{ObservedTaskCreate, TaskSecretMutation},
    StoreError, TaskEditFootprint, TaskSecretRequest,
};
use crate::timing::FrameTimer;
use crate::tracker::{Actor, Placement, Task};
use serde_json::{json, Value};

impl AppState {
    /// The tracker's tools. `None` is "not one of mine", which is every other
    /// action either working surface answers.
    pub(in crate::app) fn task_surface_action(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        action: &BridgeAction,
        secret: Option<TaskSecretRequest>,
        task_admission: &TaskAdmission,
    ) -> Option<Result<VerbReply, String>> {
        // Resolved once, before any arm runs: an agent whose owner is bound to
        // no project has no tasks to reach, and saying so once beats each arm
        // discovering it.
        let (action, waiting_on) = match action {
            BridgeAction::TrackerWithWaitingOn {
                wrapped,
                waiting_on,
            } => {
                if !matches!(
                    wrapped.as_ref(),
                    BridgeAction::TrackerCreateTask { .. } | BridgeAction::TrackerLinkTask { .. }
                ) {
                    return Some(Err(
                        "waiting_on only accompanies create_task or link_task".into()
                    ));
                }
                (wrapped.as_ref(), waiting_on.as_slice())
            }
            action => (action, &[][..]),
        };
        let scope = match self.task_scope(entity_id, agent_id) {
            Ok(scope) => scope,
            Err(refusal) => return is_a_task_tool(action).then_some(Err(refusal)),
        };
        if matches!(action, BridgeAction::TrackerAttachTaskSecrets(_)) {
            let request = secret
                .as_ref()
                .filter(|request| request.project_id() == scope.project_id)
                .ok_or_else(|| task_secret_store_message(StoreError::TaskSecretUnauthorized));
            return Some(
                request
                    .and_then(|request| self.attach_task_secrets_as_agent(request))
                    .map(VerbReply::from),
            );
        }
        match self.replay_agent_task_write(&scope, action, secret.as_ref()) {
            Ok(None) => {}
            Ok(Some(reply)) => return Some(Ok(reply.into())),
            Err(error) => return Some(Err(error)),
        }
        let watch_baseline = match self.watch_baseline_for_action(&scope, action) {
            Ok(baseline) => baseline,
            Err(refusal) => return Some(Err(refusal)),
        };
        let answered = match action {
            BridgeAction::TrackerListTasks {
                state,
                status,
                label,
                limit,
                cursor,
            } => {
                let mut params = scope.params(asked(&[
                    ("state", state),
                    ("status", status),
                    ("label", label),
                    ("cursor", cursor),
                ]));
                if let Some(limit) = limit {
                    params["limit"] = json!(limit);
                }
                self.tracker_store()
                    .and_then(|store| self.task_read_context().mcp_tasks_list(store, &params))
            }
            BridgeAction::TrackerGetTask { task_id } => self.get_task_as_agent(&scope, task_id),
            BridgeAction::TrackerReadComment { comment_id } => {
                self.read_comment_as_agent(&scope, comment_id)
            }
            BridgeAction::TrackerCreateTask {
                title,
                body,
                status,
                labels,
                priority,
                attachments,
                notify_user,
                mention_user,
                placement,
                ..
            } => self.create_task_as_agent(
                &scope,
                title,
                body,
                status,
                labels,
                priority,
                attachments,
                notify_user,
                mention_user,
                placement,
                waiting_on,
                secret.as_ref(),
                task_admission.filing_id(),
            ),
            BridgeAction::TrackerCommentTask {
                task_id,
                body,
                refs,
                attachments,
                mention_user,
                notify_user,
                ..
            } => match split_deferred(self.comment_task_as_agent(
                &scope,
                task_id,
                body,
                refs,
                attachments,
                CommentAsks {
                    mentions_user: mention_user.unwrap_or(false),
                    notifies_user: notify_user.unwrap_or(false),
                    metadata: Value::Null,
                    post: None,
                    secret,
                },
            )) {
                Ok(answered) => answered,
                Err(deferred) => return Some(Ok(deferred)),
            },
            BridgeAction::TrackerReviewCommentTask {
                task_id,
                body,
                refs,
                attachments,
                anchor,
                reply_to,
                opinion,
                mention_user,
                notify_user,
                ..
            } => match split_deferred(self.comment_task_as_agent(
                &scope,
                task_id,
                body,
                refs,
                attachments,
                CommentAsks {
                    mentions_user: mention_user.unwrap_or(false),
                    notifies_user: notify_user.unwrap_or(false),
                    metadata: json!({"anchor": anchor, "reply_to": reply_to, "opinion": opinion}),
                    post: anchor
                        .as_ref()
                        .filter(|anchor| anchor.commit.is_some())
                        .map(|_| DeferredCommentPost {
                            scope: scope.clone(),
                            action: action.clone(),
                            watch_baseline: watch_baseline.clone(),
                        }),
                    secret,
                },
            )) {
                Ok(answered) => answered,
                Err(deferred) => return Some(Ok(deferred)),
            },
            BridgeAction::TrackerAssignTask {
                task_id,
                assignee,
                note,
                ..
            } => match self.assign_task_as_agent(&scope, task_id, assignee, note.clone()) {
                Ok(accepted) => match accepted.reply.into_work() {
                    Ok(work) => {
                        return Some(Ok(self.defer_assignment_tracking(
                            &scope,
                            action,
                            watch_baseline.as_deref(),
                            work,
                            accepted.operation,
                        )))
                    }
                    Err(answer) => Ok(answer),
                },
                Err(error) => Err(error),
            },
            BridgeAction::TrackerRetryTaskDelivery {
                task_id,
                retry_deferred_id,
                ..
            } => self
                .task_of_this_agents_project(&scope, task_id)
                .and_then(|_| self.retry_task_delivery_as(task_id, retry_deferred_id)),
            BridgeAction::TrackerTaskDependents {
                task_id,
                limit,
                cursor,
            } => {
                let mut params = json!({});
                if let Some(limit) = limit {
                    params["limit"] = json!(limit)
                }
                if let Some(cursor) = cursor {
                    params["cursor"] = json!(cursor)
                }
                self.scoped_task_call(&scope, task_id, params, |app, params| {
                    app.tasks_waiting_on_blocks(params)
                })
            }
            BridgeAction::TrackerUnlinkWaitingOn {
                task_id,
                waiting_on,
                ..
            } => self
                .task_of_this_agents_project(&scope, task_id)
                .and_then(|task| {
                    if waiting_on.is_empty() {
                        return Err("waiting_on needs one to 20 ids".into());
                    }
                    self.check_scoped_waiting_ids(&scope, waiting_on.iter().map(String::as_str))?;
                    self.edit_task_waiting_on(
                        &scope.project_id,
                        &task,
                        &[],
                        waiting_on,
                        &scope.actor,
                    )
                }),
            BridgeAction::TrackerMoveTask {
                task_id, status, ..
            } => self.move_task_as_agent(&scope, task_id, status),
            BridgeAction::TrackerLabelTask {
                task_id,
                add,
                remove,
                ..
            } => self.label_task_as_agent(&scope, task_id, add, remove),
            BridgeAction::TrackerCloseTask {
                task_id, reason, ..
            } => self.close_task_as_agent(&scope, task_id, reason.clone()),
            BridgeAction::TrackerTrackTask { task_id } => {
                self.set_tracking_as_agent(&scope, task_id, true)
            }
            BridgeAction::TrackerUntrackTask { task_id } => {
                self.set_tracking_as_agent(&scope, task_id, false)
            }
            BridgeAction::TrackerLinkTask {
                task_id,
                workspace_id,
                branch,
                commit,
                conversation_id,
                parent_task_id,
                ..
            } => self.link_task_as_agent(
                &scope,
                task_id,
                asked(&[
                    ("workspace_id", workspace_id),
                    ("branch", branch),
                    ("commit", commit),
                    ("conversation_id", conversation_id),
                    ("parent_task_id", parent_task_id),
                ]),
                waiting_on,
                task_admission.footprint(),
            ),
            BridgeAction::TrackerPlaceTask {
                task_id, placement, ..
            } => self.place_task_as_agent(&scope, task_id, placement, task_admission.footprint()),
            _ => return None,
        };
        let answered = self.also_track(&scope, action, answered);
        Some(
            self.also_watch(&scope, action, answered, watch_baseline.as_deref())
                .map(VerbReply::from),
        )
    }

    /// The assignment's returned delivery, wrapped so that tracking and the
    /// watch apply once it lands. Work it cannot follow up goes back as is.
    fn defer_assignment_tracking(
        &mut self,
        scope: &TaskScope,
        action: &BridgeAction,
        baseline: Option<&str>,
        work: DeferredWork,
        operation: Option<String>,
    ) -> VerbReply {
        let DeferredWork::TaskDelivery(deliver) = work else {
            return VerbReply::deferred(work);
        };
        let followup = (|| {
            if !(wants_tracking(action) || wants_the_user_told(action)) {
                return None;
            }
            let operation = operation?;
            let state = self
                .self_handle
                .as_ref()
                .and_then(std::sync::Weak::upgrade)?;
            let agent = scope.actor.agent_id()?;
            let sender = self
                .mcp_conversation_generation(&scope.entity_id, agent)
                .ok()?;
            Some((
                state,
                AssignmentFollowup {
                    scope: scope.clone(),
                    sender,
                    action: action.clone(),
                    baseline: baseline.map(str::to_owned),
                    operation,
                },
            ))
        })();
        let Some((state, followup)) = followup else {
            return VerbReply::deferred(DeferredWork::TaskDelivery(deliver));
        };
        let clock = self.frame_clock.clone();
        VerbReply::deferred(DeferredWork::TaskDelivery(Box::new(move || {
            let answer = deliver()?;
            followup.apply(&state, &clock.frame("tasks.delivery.followup"), answer)
        })))
    }

    /// Honour `track` on a write that carried it (spec: Tasks → Tracking).
    ///
    /// Once, here, rather than threaded through six handlers: the task a
    /// create tracks is one that did not exist when the call was made, so the
    /// only place every write can name its task is its answer. Each of them
    /// answers `{"task": …}`, and the tracked task replaces it so the caller
    /// reads its own `trackers` back without a second call.
    ///
    /// Quiet about its own failure, which can only be the tracker cap: the
    /// write landed and is durable before this runs, and reporting the call as
    /// failed would invite the agent to make it twice.
    fn also_track(
        &mut self,
        scope: &TaskScope,
        action: &BridgeAction,
        answered: Result<Value, String>,
    ) -> Result<Value, String> {
        let mut answered = answered?;
        if !wants_tracking(action) || finished_by(action, &answered["task"]) {
            return Ok(answered);
        }
        let Some(task_id) = answered["task"]["id"].as_str().map(str::to_string) else {
            return Ok(answered);
        };
        match self.set_tracking_as_agent(scope, &task_id, true) {
            Ok(tracked) => replace_task_reply(&mut answered, tracked),
            Err(why) => eprintln!("track {task_id} alongside the write: {why}"),
        }
        Ok(answered)
    }

    /// Honour `notify_user` on a write that carried it (spec: Tasks →
    /// Watching).
    ///
    /// Beside `also_track` and for the same reason: the task a create
    /// concerns does not exist until its answer names it. Where tracking puts
    /// the AGENT on the task, this puts the task in the USER's inbox — the
    /// agent saying "you asked for this, so you should see it".
    ///
    /// Quiet about its own failure. The write landed and is durable; reporting
    /// the call as failed would invite the agent to make it twice.
    fn also_watch(
        &mut self,
        scope: &TaskScope,
        action: &BridgeAction,
        answered: Result<Value, String>,
        baseline: Option<&str>,
    ) -> Result<Value, String> {
        let mut answered = answered?;
        let to_the_top = watches_the_top(action);
        if finished_by(action, &answered["task"]) || (!to_the_top && !wants_the_user_told(action)) {
            return Ok(answered);
        }
        let Some(task_id) = answered["task"]["id"].as_str().map(str::to_string) else {
            return Ok(answered);
        };
        let Ok((project_id, task)) = self.tracker_task(&task_id) else {
            return Ok(answered);
        };
        let mut watch_the_piece = wants_the_user_told(action);
        if to_the_top && task.links.parent_task_id.is_some() {
            let watched_the_top =
                self.watch_the_top_instead(scope, &project_id, task.clone(), &mut answered);
            watch_the_piece = !watched_the_top || asks_on_the_piece(action);
        }
        if !watch_the_piece {
            return Ok(answered);
        }
        match self.set_watching_after(&project_id, task, true, scope.actor.clone(), baseline) {
            Ok(watched) => replace_task_reply(&mut answered, watched),
            Err(why) => eprintln!("show {task_id} to the user alongside the write: {why}"),
        }
        Ok(answered)
    }

    /// Watch the top-level task a sub-task is part of, rather than the piece
    /// (#1217): the user follows their ask, and the piece's news reaches them
    /// from there. The answer names the task watched, because it is not the
    /// one the call was about.
    ///
    /// The watch starts after the ancestor's latest entry: the write that
    /// asked landed on the piece, so nothing on the ancestor is news yet.
    ///
    /// A finished ask (Done or closed) the user is not already watching is
    /// not reopened in their inbox for a piece's news: the answer is `false`
    /// and the caller watches the piece itself.
    fn watch_the_top_instead(
        &mut self,
        scope: &TaskScope,
        project_id: &str,
        task: Task,
        answered: &mut Value,
    ) -> bool {
        let watched = self.ancestor_to_watch(task).and_then(|top| {
            let Some(top) = top else {
                return Ok(None);
            };
            let baseline = self.latest_timeline_entry(&top)?;
            let top_id = top.id.clone();
            self.watch_ancestor_after(project_id, top, scope.actor.clone(), baseline.as_deref())
                .map(|_| Some(top_id))
        });
        match watched {
            Ok(Some(top_id)) => {
                answered["watched_task_id"] = json!(top_id);
                true
            }
            Ok(None) => false,
            Err(why) => {
                eprintln!("show the top-level task to the user alongside the write: {why}");
                true
            }
        }
    }

    /// The top-level task a sub-task's `notify_user` watches, or `None` when
    /// that ask is finished and unwatched, so the piece is watched itself.
    fn ancestor_to_watch(&self, task: Task) -> Result<Option<Task>, String> {
        let top = self.top_level_ancestor(task)?;
        Ok((top.watched || !is_finished(&top)).then_some(top))
    }

    /// Whether `notify_user` alone, on a comment on `task`, starts the user
    /// watching `task` itself. On a sub-task it watches the ask from after
    /// the comment, which does not show them the comment.
    pub(super) fn notifying_watches_the_task(&self, task: &Task) -> bool {
        task.links.parent_task_id.is_none()
            || matches!(self.ancestor_to_watch(task.clone()), Ok(None))
    }

    /// The newest entry on an unwatched task's timeline: where a watch that
    /// starts now begins counting news. `None` for a task already watched.
    fn latest_timeline_entry(&mut self, task: &Task) -> Result<Option<String>, String> {
        if task.watched {
            return Ok(None);
        }
        let timeline = self
            .tracker_store()?
            .load_tracker_timeline(&task.id)
            .stored()?;
        Ok(timeline
            .iter()
            .map(super::inbox::entry_id)
            .max_by_key(|id| super::inbox::when(id))
            .map(str::to_string))
    }

    /// Capture the actual timeline cursor before a notifying write lands.
    /// This is under the same app lock as the write and its resulting watch.
    fn watch_baseline_for_action(
        &mut self,
        scope: &TaskScope,
        action: &BridgeAction,
    ) -> Result<Option<String>, String> {
        if !wants_the_user_told(action) {
            return Ok(None);
        }
        let task_id = match action {
            BridgeAction::TrackerCommentTask { task_id, .. }
            | BridgeAction::TrackerReviewCommentTask { task_id, .. }
            | BridgeAction::TrackerAssignTask { task_id, .. }
            | BridgeAction::TrackerRetryTaskDelivery { task_id, .. }
            | BridgeAction::TrackerPlaceTask { task_id, .. } => task_id,
            _ => return Ok(None),
        };
        let task = self.task_of_this_agents_project(scope, task_id)?;
        if matches!(
            action,
            BridgeAction::TrackerCommentTask { .. } | BridgeAction::TrackerReviewCommentTask { .. }
        ) {
            task.require_commentable()?;
        }
        self.latest_timeline_entry(&task)
    }

    /// Which project's tasks this agent reaches, and whose name goes on what
    /// it does.
    fn task_scope(&self, entity_id: &str, agent_id: &str) -> Result<TaskScope, String> {
        let project_id = self
            .projects
            .project_id_of(entity_id)
            .map(str::to_string)
            .ok_or_else(|| format!("{entity_id} belongs to no project"))?;
        Ok(TaskScope {
            project_id,
            entity_id: entity_id.to_string(),
            actor: Actor::Agent {
                agent_id: agent_id.to_string(),
            },
        })
    }

    /// A read or write about one task, refused unless that task is this
    /// agent's project's.
    ///
    /// A task of another project reads as unknown rather than as forbidden:
    /// the agent cannot list it, cannot have been handed it, and telling it
    /// that an id it guessed exists somewhere else says more than it asked.
    fn scoped_task_call(
        &mut self,
        scope: &TaskScope,
        task_id: &str,
        mut params: Value,
        call: fn(&mut AppState, &Value) -> Result<Value, String>,
    ) -> Result<Value, String> {
        self.task_of_this_agents_project(scope, task_id)?;
        params["task_id"] = json!(task_id);
        call(self, &params)
    }

    /// The task, when it is one this agent may act on.
    fn task_of_this_agents_project(
        &mut self,
        scope: &TaskScope,
        task_id: &str,
    ) -> Result<crate::tracker::Task, String> {
        let (project_id, task) = self.tracker_task(task_id)?;
        if project_id != scope.project_id {
            return Err(format!("unknown task_id: {task_id}"));
        }
        Ok(task)
    }

    fn get_task_as_agent(&self, scope: &TaskScope, task_id: &str) -> Result<Value, String> {
        let context = self.task_read_context();
        let params = json!({"task_id":task_id});
        self.tracker_store()?.read_task_projection(|read| {
            let fence = context.validate_scope(read, "tasks.secretDetail", &params)?;
            if fence.project_id() != scope.project_id {
                return Err(format!("unknown task_id: {task_id}"));
            }
            context.mcp_task_detail(read, &scope.project_id, &params)
        })
    }

    /// One comment, with enough of its task to know what it is about.
    ///
    /// Scoped like every other read here: a comment on another project's task
    /// is refused by the same words an unknown id gets, because to this agent
    /// those are the same thing.
    fn read_comment_as_agent(
        &mut self,
        scope: &TaskScope,
        comment_id: &str,
    ) -> Result<Value, String> {
        let context = self.task_read_context();
        let (mut read, comment, _) = self.tracker_store()?.read_task_projection(|read| {
            context.mcp_comment(read, &scope.project_id, comment_id)
        })?;
        self.decorate_comment_read(
            scope.actor.agent_id().unwrap_or_default(),
            &comment,
            &mut read,
        );
        Ok(read)
    }

    pub(in crate::app) fn comment_read_value(
        task: &crate::tracker::Task,
        comment: &crate::tracker::TaskComment,
    ) -> Value {
        let mut read = json!({
            "comment_id": comment.id,
            "task_id": task.id,
            // The number and title, because the notice gave a number and the
            // reader is about to answer about it.
            "number": task.number,
            "title": task.title,
            "author": comment.author,
            "created_at": comment.created_at,
            "body": comment.body,
            "refs": comment.refs,
        });
        if comment.mentions_user {
            read["mentions_user"] = json!(true);
        }
        if let Some(notice) = comment.review_notice {
            read["review_notice"] = json!(notice);
        }
        if comment.notifies_user {
            read["notifies_user"] = json!(true);
        }
        if let Some(reading) = &comment.author_context {
            read["author_context"] = json!(reading);
        }
        read
    }

    pub(in crate::app) fn decorate_comment_read(
        &self,
        reader: &str,
        comment: &crate::tracker::TaskComment,
        read: &mut Value,
    ) {
        if let Some(line) = self.comment_author_context_line(reader, comment) {
            read["author_context_line"] = json!(line);
        }
    }

    /// The sentence the PROJECT agent reads about a comment's author: how full
    /// its context was as it wrote (#68). A comment reaches the project agent
    /// as a one-line notice naming only its id, so this is where the line
    /// lands. `None` for any other reader, and for a comment with no reading.
    fn comment_author_context_line(
        &self,
        reader: &str,
        comment: &crate::tracker::TaskComment,
    ) -> Option<String> {
        if !self.is_pinned_coordinator(reader) {
            return None;
        }
        let reading = comment.author_context.as_ref()?;
        let author = self
            .agent_display_name(&comment.author)
            .unwrap_or_else(|| format!("Agent {}", comment.author.agent_id().unwrap_or_default()));
        Some(reading.sentence(&author))
    }

    #[allow(clippy::too_many_arguments)]
    fn create_task_as_agent(
        &mut self,
        scope: &TaskScope,
        title: &str,
        body: &Option<String>,
        status: &Option<String>,
        labels: &[String],
        priority: &Option<String>,
        attachments: &[Value],
        notify_user: &Option<bool>,
        mention_user: &Option<bool>,
        placement: &Placement,
        waiting_on: &[crate::store::WaitingOnEdge],
        secret: Option<&TaskSecretRequest>,
        new_task_id: Option<&str>,
    ) -> Result<Value, String> {
        self.check_scoped_waiting_ids(
            scope,
            waiting_on.iter().map(crate::store::WaitingOnEdge::task_id),
        )?;
        let placement = self.agent_placement(scope, placement);
        let project_path = self.tracker_project_path(&scope.project_id)?;
        let now = crate::store::now_rfc3339();
        let mut params = asked(&[("body", body), ("status", status), ("priority", priority)]);
        params["title"] = json!(title);
        params["labels"] = json!(labels);
        if let Some(asked) = notify_user {
            params["notify_user"] = json!(asked);
        }
        let mut draft = edits::drafted_task(&params, &project_path, scope.actor.clone(), &now)?;
        if let Some(id) = new_task_id {
            draft.id = id.to_owned();
        }
        // Taken in only once the rest of the filing has been read: a refused
        // title should not leave a copied recording behind it.
        params["attachments"] = json!(self.take_in_agent_files(attachments)?);
        draft.attachments = self.parse_task_attachments(&params, AttachmentAuthor::Agent)?;
        // Whether the user hears about a task an AGENT filed. Two ways to
        // say yes: the agent asked for it with `notify_user`, because the user
        // asked for the task; or the device says every agent-filed task is
        // worth seeing, which is the default. An agent filing for another
        // agent, on a device that has turned that off, is not the user's
        // business until somebody says it is.
        //
        // A sub-task is part of an ask the user is already on: `notify_user`
        // there watches the top-level task instead (#1217, `also_watch`), so
        // the piece itself is watched only when it asks the user something.
        let notify_here = notify_user_asked(&params) && !placement.names_a_parent();
        draft.watched =
            mention_user.unwrap_or(false) || notify_here || self.watch_agent_filed_tasks;
        let mut created = crate::tracker::TaskEvent::new(
            &draft.id,
            scope.actor.clone(),
            crate::tracker::TaskEventKind::Created,
            json!({ "title": draft.title }),
            &now,
        );
        created.mentions_user = mention_user.unwrap_or(false);
        let (draft, events) = self.placed_draft(draft, created, &placement, &now)?;
        let mut records = Vec::new();
        let result = self
            .tracker_store()?
            .create_tracker_task_waiting_on_with_receipt(
                secret,
                |_| {
                    Ok(ObservedTaskCreate {
                        draft,
                        events: events.as_slice().into(),
                        waiting_on: waiting_on.into(),
                    })
                },
                |tx, task| {
                    let request = secret.ok_or(StoreError::TaskSecretInvalid)?;
                    records = request.claim_new_body(tx, task)?;
                    claim_descriptors(&records)
                },
            )
            .map_err(|error| match secret {
                Some(_) => task_secret_store_message(error),
                None => error.to_string(),
            })?;
        let TaskSecretMutation::Applied {
            observed: publication,
            acceptance,
        } = result
        else {
            let request = secret.expect("ordinary filings do not replay");
            return self
                .replay_agent_create(request)?
                .ok_or_else(|| task_secret_store_message(StoreError::TaskSecretUnavailable));
        };
        // The insert mints the number in its own transaction. Settle the
        // created row and the agent's account before sending filing notices.
        let mut write = TaskWrite::by(scope.actor.clone(), publication.current.task.clone());
        write.events = events;
        self.publish_observed_task_action(&scope.project_id, &write, &publication);
        self.publish_task_secret_claims(&scope.project_id, records);
        self.push_task_news(&write);
        let mut row = self.observed_task_json(&scope.project_id, &publication.current);
        if let Some(accepted) = acceptance {
            row["secrets"] = json!(accepted.secrets);
        }
        Ok(json!({"task": row, "placed": placed_word(&publication.current.task)}))
    }

    fn replay_agent_task_write(
        &self,
        scope: &TaskScope,
        action: &BridgeAction,
        request: Option<&TaskSecretRequest>,
    ) -> Result<Option<Value>, String> {
        let Some(request) = request else {
            return Ok(None);
        };
        if request.project_id() != scope.project_id {
            return Err(task_secret_store_message(StoreError::TaskSecretUnavailable));
        }
        if matches!(action, BridgeAction::TrackerCreateTask { .. }) {
            self.replay_agent_create(request)
        } else {
            self.replay_secret_comment(request)
        }
    }

    fn replay_agent_create(&self, request: &TaskSecretRequest) -> Result<Option<Value>, String> {
        self.tracker_store()?
            .task_secret_reader()
            .and_then(|mut reader| {
                reader.read(|snapshot| {
                    let Some(accepted) = snapshot.replay_task_secret_write(request)? else {
                        return Ok(None);
                    };
                    let task = snapshot
                        .load_tracker_task_bounded(&accepted.task_id)?
                        .ok_or(StoreError::TaskSecretUnavailable)?;
                    let placed = placed_word(&task);
                    let observation = snapshot.tracker_task_observation(task)?;
                    let mut row = self.observed_task_json(request.project_id(), &observation);
                    row["secrets"] = json!(accepted.secrets);
                    Ok(Some(json!({"task":row, "placed":placed})))
                })?
            })
            .map_err(task_secret_store_message)
    }

    /// Where an agent's filing goes when it did not say (#1217): under the
    /// parent it named; otherwise top-level when the project's coordinator
    /// filed it, because the coordinator files the user's asks; otherwise
    /// Later, because a task an agent noticed for itself is backlog until
    /// somebody says it is not.
    fn agent_placement(&self, scope: &TaskScope, asked: &Placement) -> Placement {
        let mut placement = asked.clone();
        if placement.later.is_none() && !placement.names_a_parent() {
            let coordinator = match &scope.actor {
                Actor::Agent { agent_id } => {
                    self.is_project_coordinator(&scope.entity_id, agent_id)
                }
                _ => false,
            };
            placement.later = Some(!coordinator);
        }
        placement
    }

    /// `place_task` — put a task under another, back at the top, or in or out
    /// of Later.
    fn place_task_as_agent(
        &mut self,
        scope: &TaskScope,
        task_id: &str,
        placement: &Placement,
        footprint: Option<&TaskEditFootprint>,
    ) -> Result<Value, String> {
        let task = self.task_of_this_agents_project(scope, task_id)?;
        if placement.is_empty() {
            return Err("place_task: Name at least one of parent_task_id or later".to_string());
        }
        let now = crate::store::now_rfc3339();
        let mut write = TaskWrite::by(scope.actor.clone(), task);
        self.apply_placement(&mut write, placement, &now)?;
        let mut answered =
            self.commit_task_placement_write(&scope.project_id, write, &[], footprint, &now)?;
        if let Ok((_, task)) = self.tracker_task(task_id) {
            answered["placed"] = json!(placed_word(&task));
        }
        Ok(answered)
    }

    fn comment_task_as_agent(
        &mut self,
        scope: &TaskScope,
        task_id: &str,
        body: &str,
        refs: &[crate::thread::ThreadLink],
        attachments: &[Value],
        asks: CommentAsks,
    ) -> Result<VerbReply, String> {
        let task = self.task_of_this_agents_project(scope, task_id)?;
        task.require_commentable()?;
        let params = json!({ "body": body, "refs": refs });
        let body = edits::comment_body(&params, asks.secret.is_some())?;
        let refs = super::refs::fenced_refs(&params, &task, &self.task_checkout_ids(&task))?;
        let metadata =
            super::comments::CommentMetadata::from_params(self, &task.id, &asks.metadata)?;
        let now = crate::store::now_rfc3339();
        let comment = crate::tracker::TaskComment {
            review_notice: None,
            id: crate::tracker::new_comment_id(),
            task_id: task.id.clone(),
            author: scope.actor.clone(),
            body,
            anchor: metadata.anchor.map(Box::new),
            reply_to: metadata.reply_to,
            opinion: metadata.opinion.map(Box::new),
            mentions_user: asks.mentions_user,
            ask_pending: false,
            notifies_user: asks.notifies_user,
            refs,
            attachments: Vec::new(),
            created_at: now.clone(),
            author_context: scope
                .actor
                .agent_id()
                .and_then(|agent_id| self.agent_context_reading(&scope.entity_id, agent_id)),
        };
        if let Some(check) = metadata.commit_check {
            let caller = self.mcp_conversation_generation(
                &scope.entity_id,
                scope.actor.agent_id().ok_or("comment has no agent")?,
            )?;
            return self.defer_task_comment(super::comments::DeferredCommentWrite {
                project_id: scope.project_id.clone(),
                comment,
                caller: Some(caller),
                expected_review_version: metadata.expected_review_version,
                check,
                post: asks.post,
                secret_request: asks.secret,
                device_files: None,
                agent_files: attachments.to_vec(),
            });
        }
        let write =
            super::comments::comment_write(task, comment, metadata.expected_review_version, &now);
        self.commit_comment_write(
            &scope.project_id,
            write,
            &now,
            asks.secret.as_ref(),
            None,
            attachments,
        )
        .map(VerbReply::from)
    }

    fn assign_task_as_agent(
        &mut self,
        scope: &TaskScope,
        task_id: &str,
        assignee: &Value,
        note: Option<String>,
    ) -> Result<super::delivery_acceptance::Accepted, String> {
        let task = self.task_of_this_agents_project(scope, task_id)?;
        // A TOOL spells the agent's choice `harness`; the daemon's parse reads
        // `provider`, which is what the wire and `agent.add` call it. Mapped
        // here, at the one boundary where the two words meet.
        let target = AssignTarget::parse(Some(&provider_for_harness(assignee)))?;
        let sender = crate::app::AgentSender {
            entity_id: &scope.entity_id,
            agent_id: scope.actor.agent_id().unwrap_or_default(),
        };
        self.assign_task_to(
            &scope.project_id,
            task,
            target,
            super::handoff::Handoff::noted(note),
            scope.actor.clone(),
            Some(sender),
        )
    }

    fn move_task_as_agent(
        &mut self,
        scope: &TaskScope,
        task_id: &str,
        status: &str,
    ) -> Result<Value, String> {
        let task = self.task_of_this_agents_project(scope, task_id)?;
        let params = json!({ "status": status });
        let status = edits::optional_status(&params, "status")?
            .ok_or_else(|| "status is required".to_string())?;
        let now = crate::store::now_rfc3339();
        let mut write = TaskWrite::by(scope.actor.clone(), task);
        edits::move_to(&mut write, &status, &scope.actor, json!({}), &now);
        self.commit_task_write(&scope.project_id, write, &now)
    }

    fn label_task_as_agent(
        &mut self,
        scope: &TaskScope,
        task_id: &str,
        add: &[String],
        remove: &[String],
    ) -> Result<Value, String> {
        use crate::tracker::normalize_labels;

        let task = self.task_of_this_agents_project(scope, task_id)?;
        // Validate both requested lists even when the requested change would
        // leave the stored set alone. This is the create_task validator.
        let add = normalize_labels(add)?;
        let remove = normalize_labels(remove)?;
        let mut labels: Vec<String> = task
            .labels
            .iter()
            .filter(|label| !remove.iter().any(|word| word.eq_ignore_ascii_case(label)))
            .cloned()
            .collect();
        for label in add {
            if !labels.iter().any(|word| word.eq_ignore_ascii_case(&label)) {
                labels.push(label);
            }
        }
        let labels = normalize_labels(&labels)?;
        if labels == task.labels {
            let mut answer = self.task_dependency_answer(&task.id)?;
            answer["labels"] = json!(task.labels);
            return Ok(answer);
        }
        let now = crate::store::now_rfc3339();
        let mut write = TaskWrite::by(scope.actor.clone(), task);
        edits::apply_update(&mut write, &json!({ "labels": labels }), &scope.actor, &now)?;
        let mut answer = self.commit_task_write(&scope.project_id, write, &now)?;
        answer["labels"] = answer["task"]["labels"].clone();
        Ok(answer)
    }

    fn close_task_as_agent(
        &mut self,
        scope: &TaskScope,
        task_id: &str,
        reason: Option<String>,
    ) -> Result<Value, String> {
        let task = self.task_of_this_agents_project(scope, task_id)?;
        if !task.is_open() {
            return Err(format!("task #{} is already closed", task.number));
        }
        let now = crate::store::now_rfc3339();
        let mut write = TaskWrite::by(scope.actor.clone(), task);
        edits::close(&mut write, &scope.actor, reason, &now);
        self.commit_task_write(&scope.project_id, write, &now)
    }

    /// `track_task` / `untrack_task` — the CALLER starts or stops watching.
    ///
    /// The agent is the caller and never an argument: a tool that could
    /// subscribe somebody else would be one agent deciding what another is
    /// woken for, which is not its to decide.
    fn set_tracking_as_agent(
        &mut self,
        scope: &TaskScope,
        task_id: &str,
        tracking: bool,
    ) -> Result<Value, String> {
        let task = self.task_of_this_agents_project(scope, task_id)?;
        let Some(agent_id) = scope.actor.agent_id().map(str::to_string) else {
            return Err("only an agent can track a task".to_string());
        };
        self.set_tracking(
            &scope.project_id,
            task,
            &agent_id,
            tracking,
            scope.actor.clone(),
            None,
        )
    }

    fn link_task_as_agent(
        &mut self,
        scope: &TaskScope,
        task_id: &str,
        mut params: Value,
        waiting_on: &[crate::store::WaitingOnEdge],
        footprint: Option<&TaskEditFootprint>,
    ) -> Result<Value, String> {
        let task = self.task_of_this_agents_project(scope, task_id)?;
        self.check_scoped_waiting_ids(
            scope,
            waiting_on.iter().map(crate::store::WaitingOnEdge::task_id),
        )?;
        if !waiting_on.is_empty() {
            params["waiting_on"] = json!(waiting_on)
        }
        let asked = edits::asked_links(&params)?;
        let now = crate::store::now_rfc3339();
        let mut write = TaskWrite::by(scope.actor.clone(), task);
        self.apply_links(&scope.project_id, &mut write, &asked, &scope.actor, &now)?;
        self.commit_task_placement_write(&scope.project_id, write, waiting_on, footprint, &now)
    }

    fn check_scoped_waiting_ids<'a>(
        &mut self,
        scope: &TaskScope,
        ids: impl IntoIterator<Item = &'a str>,
    ) -> Result<(), String> {
        for id in ids {
            self.task_of_this_agents_project(scope, id)?;
        }
        Ok(())
    }
}

/// The params a tool asked for: the keys it named, and no key at all for the
/// ones it did not.
///
/// An absent argument is absent, never `null`. The verbs underneath read the
/// PRESENCE of a key to tell "narrow by this" from "do not narrow", and a
/// `null` is a value that says neither — `json!` would write one for every
/// `None`, which is how a tool that filtered nothing would be refused for
/// sending a status that is not a string.
/// What an agent's comment asked of the user, kept on the comment: a mention
/// (`mention_user`) and a notice (`notify_user`). Either one also watches the
/// task ([`wants_the_user_told`]).
struct CommentAsks {
    mentions_user: bool,
    notifies_user: bool,
    metadata: Value,
    post: Option<DeferredCommentPost>,
    secret: Option<TaskSecretRequest>,
}

/// Original caller and post-write hooks carried across commit validation.
pub(super) struct DeferredCommentPost {
    scope: TaskScope,
    action: BridgeAction,
    watch_baseline: Option<String>,
}

impl AppState {
    pub(super) fn validate_deferred_comment_caller(
        &self,
        post: &DeferredCommentPost,
        task_id: &str,
    ) -> Result<(), String> {
        let agent = post.scope.actor.agent_id().ok_or("comment has no agent")?;
        let current = self.task_scope(&post.scope.entity_id, agent)?;
        if current.project_id != post.scope.project_id {
            return Err(format!("unknown task_id: {task_id}"));
        }
        Ok(())
    }

    pub(super) fn finish_deferred_comment_post(
        &mut self,
        post: &DeferredCommentPost,
        result: Value,
    ) -> Result<Value, String> {
        let tracked = self.also_track(&post.scope, &post.action, Ok(result));
        self.also_watch(
            &post.scope,
            &post.action,
            tracked,
            post.watch_baseline.as_deref(),
        )
    }
}

/// Whether a tool call asked for the user to be told. Absent is no.
pub(in crate::app) fn notify_user_asked(params: &Value) -> bool {
    params
        .get("notify_user")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// Where a task now sits, in the one word an agent's answer carries.
fn placed_word(task: &Task) -> &'static str {
    if task.links.parent_task_id.is_some() {
        "sub_task"
    } else if task.later {
        "later"
    } else {
        "top_level"
    }
}

fn asked(fields: &[(&str, &Option<String>)]) -> Value {
    let mut params = json!({});
    for (key, value) in fields {
        if let Some(value) = value {
            params[*key] = json!(value);
        }
    }
    params
}

// Tracking and watching can refresh the ordinary row after the accepted write.
fn replace_task_reply(answer: &mut Value, mut updated: Value) {
    let secrets = answer["task"]
        .as_object_mut()
        .and_then(|task| task.remove("secrets"));
    answer["task"] = updated["task"].take();
    if let Some(secrets) = secrets {
        answer["task"]["secrets"] = secrets;
    }
}

/// Whether this write asked for the user to be told about the task.
///
/// A create answers for itself — the draft is already marked watched or not,
/// by the flag or the device setting — so only the writes that touch a task
/// that already exists are here.
fn wants_the_user_told(action: &BridgeAction) -> bool {
    match action {
        BridgeAction::TrackerCommentTask {
            notify_user,
            mention_user,
            ..
        }
        | BridgeAction::TrackerReviewCommentTask {
            notify_user,
            mention_user,
            ..
        } => notify_user.unwrap_or(false) || mention_user.unwrap_or(false),
        BridgeAction::TrackerAssignTask { notify_user, .. }
        | BridgeAction::TrackerRetryTaskDelivery { notify_user, .. }
        | BridgeAction::TrackerPlaceTask { notify_user, .. } => notify_user.unwrap_or(false),
        _ => false,
    }
}

/// A Done or closed task: an ask the user has seen finish.
fn is_finished(task: &Task) -> bool {
    task.is_finished()
}

/// Whether this write also asks the user something on the piece itself: a
/// comment's `mention_user`. That watch stays on the piece beside the ask's.
fn asks_on_the_piece(action: &BridgeAction) -> bool {
    match action {
        BridgeAction::TrackerCommentTask { mention_user, .. }
        | BridgeAction::TrackerReviewCommentTask { mention_user, .. } => {
            mention_user.unwrap_or(false)
        }
        _ => false,
    }
}

/// Whether this write's `notify_user` is about the ask rather than the piece
/// (#1217): on a sub-task it watches the top-level task instead. A question
/// (`mention_user` on a comment) stays on the task it asks about, and a
/// comment that both tells and asks watches both (`asks_on_the_piece`); a
/// filing that asks either way watches its top-level task too.
fn watches_the_top(action: &BridgeAction) -> bool {
    match action {
        BridgeAction::TrackerCreateTask {
            notify_user,
            mention_user,
            ..
        } => notify_user.unwrap_or(false) || mention_user.unwrap_or(false),
        BridgeAction::TrackerCommentTask { notify_user, .. }
        | BridgeAction::TrackerReviewCommentTask { notify_user, .. } => {
            notify_user.unwrap_or(false)
        }
        action => wants_the_user_told(action),
    }
}

/// Whether this write was asked to follow the task it touched.
///
/// Absent means NO everywhere but `create_task`, where it means yes. An agent
/// that moves somebody else's card in passing has not asked to hear about it
/// ever again; an agent that files a task almost always wants to know how it
/// goes, and the one that filed and assigned twelve in an afternoon heard
/// nothing about any of them.
fn wants_tracking(action: &BridgeAction) -> bool {
    match action {
        BridgeAction::TrackerCreateTask { track, .. } => track.unwrap_or(true),
        BridgeAction::TrackerCommentTask { track, .. }
        | BridgeAction::TrackerReviewCommentTask { track, .. }
        | BridgeAction::TrackerAssignTask { track, .. }
        | BridgeAction::TrackerMoveTask { track, .. }
        | BridgeAction::TrackerLabelTask { track, .. }
        | BridgeAction::TrackerCloseTask { track, .. }
        | BridgeAction::TrackerLinkTask { track, .. }
        | BridgeAction::TrackerUnlinkWaitingOn { track, .. }
        | BridgeAction::TrackerPlaceTask { track, .. }
        | BridgeAction::TrackerRetryTaskDelivery { track, .. } => track.unwrap_or(false),
        _ => false,
    }
}

/// A deferred write has no answer yet, so the follow-ups that read one
/// (tracking, watching, assignment delivery) have nothing to act on: the
/// deferral goes straight back to the caller, as its null placeholder did.
fn split_deferred(reply: Result<VerbReply, String>) -> Result<Result<Value, String>, VerbReply> {
    match reply.map(VerbReply::into_work) {
        Ok(Ok(work)) => Err(VerbReply::deferred(work)),
        Ok(Err(answer)) => Ok(Ok(answer)),
        Err(refusal) => Ok(Err(refusal)),
    }
}

/// Whether this write left the task finished, by being the move, the close or
/// the filing that put it there. Tracking ends with the work (#444), so `track`
/// on such a write is not honoured: following starts again only on a task
/// somebody acts on later.
fn finished_by(action: &BridgeAction, task: &Value) -> bool {
    let finishing = matches!(
        action,
        BridgeAction::TrackerCreateTask { .. }
            | BridgeAction::TrackerMoveTask { .. }
            | BridgeAction::TrackerCloseTask { .. }
            | BridgeAction::TrackerCommentTask { .. }
            | BridgeAction::TrackerReviewCommentTask { .. }
    );
    finishing && terminal_reply(task)
}

fn terminal_reply(task: &Value) -> bool {
    matches!(
        task["status"].as_str(),
        Some(crate::tracker::DONE_STATUS | crate::tracker::CLOSED_STATUS)
    )
}

fn is_a_task_tool(action: &BridgeAction) -> bool {
    matches!(
        action,
        BridgeAction::TrackerListTasks { .. }
            | BridgeAction::TrackerGetTask { .. }
            | BridgeAction::TrackerReadComment { .. }
            | BridgeAction::TrackerCreateTask { .. }
            | BridgeAction::TrackerAttachTaskSecrets(_)
            | BridgeAction::TrackerCommentTask { .. }
            | BridgeAction::TrackerReviewCommentTask { .. }
            | BridgeAction::TrackerAssignTask { .. }
            | BridgeAction::TrackerMoveTask { .. }
            | BridgeAction::TrackerLabelTask { .. }
            | BridgeAction::TrackerCloseTask { .. }
            | BridgeAction::TrackerLinkTask { .. }
            | BridgeAction::TrackerTrackTask { .. }
            | BridgeAction::TrackerUntrackTask { .. }
            | BridgeAction::TrackerRetryTaskDelivery { .. }
            | BridgeAction::TrackerTaskDependents { .. }
            | BridgeAction::TrackerUnlinkWaitingOn { .. }
            | BridgeAction::TrackerPlaceTask { .. }
    )
}

/// Who is calling, and what that lets them reach.
#[derive(Clone)]
struct TaskScope {
    project_id: String,
    /// The calling agent's conversation owner, for a delivery it asks for.
    entity_id: String,
    actor: Actor,
}

impl TaskScope {
    /// The agent's own project, written onto params it did not carry one in.
    fn params(&self, mut params: Value) -> Value {
        params["project_id"] = json!(self.project_id);
        params
    }
}

/// A failed assignment never changes the requester's tracking or watch state.
/// A successful delivery can apply those effects while its owner is current.
struct AssignmentFollowup {
    scope: TaskScope,
    sender: McpConversationGeneration,
    action: BridgeAction,
    baseline: Option<String>,
    operation: String,
}

impl AssignmentFollowup {
    fn apply(self, state: &AppMutex, timer: &FrameTimer, answer: Value) -> Result<Value, String> {
        let Some(task_id) = answer["task"]["id"].as_str() else {
            return Ok(answer);
        };
        let params = serde_json::to_value(&self.action).expect("assignment serializes");
        let Ok(app) =
            state.dispatch_lock(timer, self.action.tool_name(), &params, Some(&self.sender))
        else {
            return Ok(answer);
        };
        let mut app = Mutation::for_assignment_followup(task_id, &self.sender)
            .claim(state, timer, app)
            .unwrap_or_else(|| timer.lock(state));
        if !self.is_current(&mut app, task_id) {
            return Ok(answer);
        }
        let tracked = app.also_track(&self.scope, &self.action, Ok(answer));
        app.also_watch(&self.scope, &self.action, tracked, self.baseline.as_deref())
    }

    fn is_current(&self, app: &mut AppState, task_id: &str) -> bool {
        if self.sender.guard(app).is_err()
            || app.projects.project_id_of(&self.scope.entity_id)
                != Some(self.scope.project_id.as_str())
            || app.refuse_archived_project(&self.scope.project_id).is_err()
        {
            return false;
        }
        let Ok(task) = app.task_of_this_agents_project(&self.scope, task_id) else {
            return false;
        };
        !task.is_finished()
            && app
                .tracker_store()
                .ok()
                .and_then(|store| store.current_delivery_intent(task_id).ok().flatten())
                .is_some_and(|intent| intent.operation_id == self.operation)
    }
}

/// A tool's `harness` as the daemon's `provider`.
///
/// The one place the two words meet. Everything above this speaks the tool's
/// word and everything below it speaks the wire's, so neither surface has to
/// know about the other's spelling.
pub(super) fn provider_for_harness(assignee: &Value) -> Value {
    let mut assignee = assignee.clone();
    let Some(object) = assignee.as_object_mut() else {
        return assignee;
    };
    if let Some(harness) = object.remove("harness") {
        object.entry("provider").or_insert(harness);
    }
    assignee
}
