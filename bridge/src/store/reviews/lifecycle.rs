//! Shared lifecycle writes: review facts, task column and activity are atomic.

use super::*;
use crate::reviews::model::ReviewBranchBinding;
use crate::store::task_secret_receipts::{ObservedTaskActivity, TaskSecretMutation};
use crate::store::tracker::append_activity_with_dependency_causes;
use crate::store::{
    ReadTransaction, TaskEditFootprint, TaskSecretAcceptance, TaskSecretRequest,
    TrackerTaskPublication,
};
use crate::thread::MessageSecret;
use crate::tracker::TaskState;

#[cfg(test)]
thread_local! {
    static BEFORE_TASK_ACTIVITY_SAVE: std::cell::RefCell<Option<crate::test_support::off_lock::OffLockGate>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(in crate::store) fn pause_task_activity_save() {
    if let Some(gate) = BEFORE_TASK_ACTIVITY_SAVE.with_borrow_mut(Option::take) {
        gate.arrive();
    }
}

impl Store {
    #[cfg(test)]
    pub(crate) fn pause_next_task_activity_save_for_test(
        gate: crate::test_support::off_lock::OffLockGate,
    ) {
        BEFORE_TASK_ACTIVITY_SAVE.with_borrow_mut(|next| *next = Some(gate));
    }

    /// Reopening and a fresh published snapshot are one compare-and-swap. The
    /// service proves receiver refs and recoverable placement before entry.
    pub(crate) fn reopen_review_received_snapshot(
        &self,
        task_id: &str,
        expected_version: u64,
        mut snapshot: ReviewSnapshot,
        bindings: &[ReviewBranchBinding],
        actor: &Actor,
    ) -> Result<Review, StoreError> {
        self.in_waiting_on_transaction(|tx| {
            let mut header = pull_requests::require_pull_request(tx, task_id)?;
            check_version(&header, expected_version)?;
            let metadata = header.pull_request.as_ref().expect("PR metadata checked");
            if !matches!(metadata.status, PullRequestStatus::Closed | PullRequestStatus::Rejected) {
                return Err(invalid("only Closed or Rejected unmerged PRs can reopen"));
            }
            pull_requests::validate_received_snapshot(metadata, &pull_requests::load_bindings(tx, task_id)?, bindings, &snapshot)?;
            if snapshot.id.is_empty() || snapshot_exists(tx, &snapshot.id)? {
                return Err(StoreError::ReviewSnapshotExists { snapshot_id: snapshot.id });
            }
            snapshot.number = next_snapshot_number(tx, task_id)?;
            header.version += 1;
            header.state = ReviewState::Open;
            header.completion = None;
            let metadata = header.pull_request.as_mut().expect("PR metadata checked");
            metadata.status = PullRequestStatus::Open;
            metadata.latest_published_snapshot_id = Some(snapshot.id.clone());
            write_header(tx, &header)?;
            tx.execute("INSERT INTO review_snapshots (id, task_id, number, record) VALUES (?1, ?2, ?3, ?4)", params![snapshot.id, task_id, snapshot.number as i64, serde_json::to_string(&snapshot).expect("snapshot serializes")])?;
            for binding in bindings {
                tx.execute("UPDATE review_branch_bindings SET record = ?3 WHERE task_id = ?1 AND directory_id = ?2", params![task_id, binding.directory_id, serde_json::to_string(binding).expect("binding serializes")])?;
            }
            reopen_task(tx, task_id, actor, &snapshot.id)?;
            Ok(load_review(tx, task_id)?.expect("PR was reopened"))
        })
    }

    /// Tracker surfaces capture a review version while validating an opinion,
    /// then fence that observation in the transaction that writes its comment.
    pub fn save_review_task_activity(
        &self,
        task: &Task,
        comments: &[TaskComment],
        events: &[TaskEvent],
        actor: &Actor,
        expected_review_version: Option<u64>,
        now: &str,
    ) -> Result<(Task, Vec<TaskEvent>), StoreError> {
        self.in_waiting_on_transaction(|tx| {
            save_activity_in_tx(
                tx,
                task,
                comments,
                events,
                actor,
                expected_review_version,
                now,
            )
        })
    }

    /// Capture the actual saved task and every watched-row input in the write
    /// transaction. Projection failures roll back the write rather than leaving
    /// an acknowledged task absent from the published board.
    pub(crate) fn save_review_task_activity_observed(
        &self,
        task: &Task,
        comments: &[TaskComment],
        events: &[TaskEvent],
        actor: &Actor,
        expected_review_version: Option<u64>,
        now: &str,
    ) -> Result<(crate::store::TrackerTaskPublication, Vec<TaskEvent>), StoreError> {
        #[cfg(test)]
        pause_task_activity_save();
        self.save_review_task_activity_with_receipt(
            None,
            |_| {
                Ok(ObservedTaskActivity {
                    coordinator: None,
                    task: std::borrow::Cow::Borrowed(task),
                    comments: comments.into(),
                    events: events.into(),
                    actor,
                    expected_review_version,
                    now,
                })
            },
            |_, _, _| unreachable!("ordinary task activity has no bindings"),
        )
        .map(TaskSecretMutation::into_ordinary)
    }

    /// The caller owns the task and affected task rows until publication.
    /// Check the affected set alongside the row-version check in the writer.
    pub(crate) fn save_scoped_task_edit(
        &self,
        task: &Task,
        events: &[TaskEvent],
        footprint: &TaskEditFootprint,
        now: &str,
    ) -> Result<(TrackerTaskPublication, Vec<TaskEvent>), StoreError> {
        #[cfg(test)]
        pause_task_activity_save();
        self.in_waiting_on_transaction(|tx| {
            let read = ReadTransaction::new(tx);
            let current = require_task(tx, &task.id)?;
            check_task_row_version(tx, task)?;
            if read.task_edit_footprint(&current, task)?.as_ref() != Some(footprint) {
                return Err(StoreError::TaskRowChanged {
                    task_id: task.id.clone(),
                });
            }
            let (saved, additional) =
                save_activity_in_tx(tx, task, &[], events, &Actor::User, None, now)?;
            let mut parents = Vec::new();
            if current.links.parent_task_id != saved.links.parent_task_id {
                parents.extend(current.links.parent_task_id);
                parents.extend(saved.links.parent_task_id.iter().cloned());
            }
            Ok((read.tracker_task_publication(saved, &parents)?, additional))
        })
    }

    /// A Complete spends authority for one delivery generation. Recheck the
    /// exact delivery and the current dependency and review facts with the move.
    pub(crate) fn save_assigned_task_completion(
        &self,
        task: &Task,
        events: &[TaskEvent],
        actor: &Actor,
        now: &str,
        intent_id: &str,
        generation: u64,
    ) -> Result<(TrackerTaskPublication, Vec<TaskEvent>), StoreError> {
        self.in_waiting_on_transaction(|tx| {
            crate::store::delivery_intents::check_completion_authority(
                tx, &task.id, intent_id, generation,
            )?;
            if load_header(tx, &task.id)?.is_some()
                || crate::store::subtask_events::has_unfinished_required_subtasks(tx, &task.id)?
            {
                return Err(StoreError::TaskEditRejected(
                    "conflict: a review or required subtask now controls completion".into(),
                ));
            }
            let (saved, additional) = save_activity_in_tx(tx, task, &[], events, actor, None, now)?;
            let observation = ReadTransaction::new(tx).tracker_task_publication(saved, &[])?;
            Ok((observation, additional))
        })
    }

    /// Body and review preconditions belong in prepare, after receipt lookup.
    pub(crate) fn save_review_task_activity_with_receipt<'a>(
        &self,
        request: Option<&TaskSecretRequest>,
        prepare: impl FnOnce(&ReadTransaction<'_>) -> Result<ObservedTaskActivity<'a>, StoreError>,
        bind: impl FnOnce(
            &Transaction<'_>,
            &Task,
            Option<&TaskComment>,
        ) -> Result<Vec<MessageSecret>, StoreError>,
    ) -> Result<TaskSecretMutation<(TrackerTaskPublication, Vec<TaskEvent>)>, StoreError> {
        self.observe_task_mutation(request, |tx| {
            let write = prepare(&ReadTransaction::new(tx))?;
            let comment = match request {
                Some(request) => {
                    request.check_write_target(&write.task)?;
                    request.activity_comment(&write.comments)?
                }
                None => None,
            };
            let (task, additional) = save_observed_activity(tx, &write)?;
            let acceptance = if request.is_some() {
                Some(TaskSecretAcceptance {
                    task_id: task.id.clone(),
                    task_number: task.number,
                    comment_id: comment.map(|comment| comment.id.clone()),
                    secrets: bind(tx, &task, comment)?,
                })
            } else {
                None
            };
            let read = ReadTransaction::new(tx);
            let mut observation = read.tracker_task_publication(task, &[])?;
            let ids: Vec<_> = write
                .comments
                .iter()
                .filter(|comment| comment.author == Actor::User)
                .map(|comment| comment.id.as_str())
                .collect();
            observation.current.posted_comment_readers = read.comment_readers(&ids)?;
            Ok(((observation, additional), acceptance))
        })
    }

    /// An explicit current-snapshot opinion has both snapshot and version
    /// preconditions; older-snapshot task comments remain historical context.
    pub fn record_review_opinion(
        &self,
        task_id: &str,
        expected_version: u64,
        comment: &TaskComment,
    ) -> Result<Review, StoreError> {
        self.in_waiting_on_transaction(|tx| {
            let task = require_task(tx, task_id)?;
            let header = pull_requests::require_pull_request(tx, task_id)?;
            check_version(&header, expected_version)?;
            let opinion = comment
                .opinion
                .as_ref()
                .ok_or_else(|| invalid("opinion comment is missing its verdict"))?;
            let metadata = header.pull_request.as_ref().expect("PR metadata checked");
            if comment.task_id != task_id
                || metadata.latest_published_snapshot_id.as_deref() != Some(&opinion.snapshot_id)
            {
                return Err(invalid("opinion requires the latest published PR snapshot"));
            }
            save_activity_in_tx(
                tx,
                &task,
                std::slice::from_ref(comment),
                &[],
                &comment.author,
                Some(expected_version),
                &comment.created_at,
            )?;
            Ok(load_review(tx, task_id)?.expect("review was written"))
        })
    }
}

fn reopen_task(
    tx: &Transaction,
    task_id: &str,
    actor: &Actor,
    snapshot_id: &str,
) -> Result<(), StoreError> {
    let mut task = require_task(tx, task_id)?;
    let now = now_rfc3339();
    let event = TaskEvent::new(
        task_id,
        actor.clone(),
        TaskEventKind::Reopened,
        json!({"by":"review", "snapshot_id":snapshot_id}),
        &now,
    );
    let moved = move_column(&mut task, PullRequestStatus::Open, actor, &now);
    task.state = TaskState::Open;
    task.closed_at = None;
    task.done_at = None;
    task.updated_at = now;
    write_tracker_task(tx, &task)?;
    let mut events = vec![event];
    events.extend(moved);
    append_activity(tx, &[], &events)
}

pub(in crate::store) fn save_activity_in_tx(
    tx: &Transaction,
    task: &Task,
    comments: &[TaskComment],
    events: &[TaskEvent],
    actor: &Actor,
    expected_review_version: Option<u64>,
    now: &str,
) -> Result<(Task, Vec<TaskEvent>), StoreError> {
    save_observed_activity(
        tx,
        &ObservedTaskActivity {
            task: std::borrow::Cow::Borrowed(task),
            comments: comments.into(),
            coordinator: None,
            events: events.into(),
            actor,
            expected_review_version,
            now,
        },
    )
}

fn save_observed_activity(
    tx: &Transaction,
    write: &ObservedTaskActivity<'_>,
) -> Result<(Task, Vec<TaskEvent>), StoreError> {
    let task = write.task.as_ref();
    let comments = write.comments.as_ref();
    let events = write.events.as_ref();
    let actor = write.actor;
    let now = write.now;
    let expected_review_version = write.expected_review_version;
    let before = require_task(tx, &task.id)?;
    guard_terminal_comments(&before, comments)?;
    check_task_row_version(tx, task)?;
    let mut task = preserve_unmoved_lifecycle(&before, task, events);
    if before.is_finished() && !comments.is_empty() {
        task.watched = before.watched;
        task.recorded_level = before.recorded_level;
        task.watch_started_after
            .clone_from(&before.watch_started_after);
        task.dismissed_through.clone_from(&before.dismissed_through);
    }
    let header = load_header(tx, &task.id)?;
    if let Some(header) = &header {
        if let Some(expected) = expected_review_version {
            check_version(header, expected)?;
        }
        guard_terminal_move(header, &before, &task)?;
        if header.mode == ReviewMode::PullRequest && before.status != task.status {
            guard_merge_running(tx, &task.id)?;
        }
        if should_complete(header, events) {
            let description = if task.status == crate::tracker::CLOSED_STATUS {
                "Task closed"
            } else {
                "Marked done"
            };
            let (_, additional) = finish_review_in_tx(
                tx,
                CompletionWrite {
                    task: &task,
                    comments,
                    events,
                    actor,
                    expected_version: expected_review_version,
                    description,
                    now,
                    terminal_status: None,
                },
            )?;
            return Ok((require_task(tx, &task.id)?, additional));
        }
    }
    let mut saved = task.clone();
    let mut additional = apply_opinions(tx, &mut saved, comments, header, now)?;
    additional.extend(saved.end_tracking_on_finish(&before, now));
    write_tracker_task(tx, &saved)?;
    // Terminal-to-terminal metadata and history writes can share a timestamp
    // with a queued release. Only this write's readiness change owns a cause.
    let readiness_changed = before.is_finished() != saved.is_finished();
    append_activity_with_dependency_causes(
        tx,
        comments,
        events,
        readiness_changed,
        write.coordinator.as_ref(),
    )?;
    append_activity_with_dependency_causes(tx, &[], &additional, readiness_changed, None)?;
    Ok((require_task(tx, &saved.id)?, additional))
}

fn preserve_unmoved_lifecycle(current: &Task, task: &Task, events: &[TaskEvent]) -> Task {
    let mut saved = task.clone();
    if !events.iter().any(|event| {
        matches!(
            event.kind,
            TaskEventKind::Moved | TaskEventKind::Closed | TaskEventKind::Reopened
        )
    }) {
        saved.status = current.status.clone();
        saved.done_at = current.done_at.clone();
        saved.state = current.state;
        saved.closed_at = current.closed_at.clone();
    }
    saved.trackers = reconciled_trackers(current, events);
    saved
}

/// Who tracks the task after this write: whoever does now, plus or minus the
/// tracking changes the write itself records.
///
/// Never the list the caller read. That list can predate a write that ended
/// tracking (#444) — an off-lock PR merge finishing the task in between — and
/// writing it back would put those trackers back with no `tracked` event to
/// say so.
fn reconciled_trackers(current: &Task, events: &[TaskEvent]) -> Vec<String> {
    let mut task = current.clone();
    for event in events {
        let Some(agent_id) = event
            .payload
            .get("agent_id")
            .and_then(serde_json::Value::as_str)
        else {
            continue;
        };
        match event.kind {
            // Past the cap, the write that asked was already refused.
            TaskEventKind::Tracked => {
                let _ = task.track(agent_id);
            }
            TaskEventKind::Untracked => {
                task.untrack(agent_id);
            }
            _ => {}
        }
    }
    task.trackers
}

pub(super) fn guard_terminal_comments(
    before: &Task,
    comments: &[TaskComment],
) -> Result<(), StoreError> {
    if comments
        .iter()
        .any(|comment| !matches!(comment.author, Actor::Build))
    {
        before
            .require_commentable()
            .map_err(StoreError::TaskTerminal)?;
    }
    Ok(())
}

pub(super) fn guard_merge_running(tx: &Transaction, task_id: &str) -> Result<(), StoreError> {
    let running: bool = tx.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM review_merge_intents WHERE task_id=?1 AND state='running')",
    )?.query_row([task_id], |row| row.get(0))?;
    if running {
        return Err(StoreError::ReviewAction("busy: PR merge is running".into()));
    }
    Ok(())
}

pub(super) fn guard_terminal_move(
    header: &ReviewHeader,
    before: &Task,
    after: &Task,
) -> Result<(), StoreError> {
    if header.mode == ReviewMode::PullRequest
        && header.state == ReviewState::Completed
        && before.status != after.status
    {
        return Err(invalid("change a terminal PR only through the review lifecycle service; only unmerged Closed or Rejected PRs can reopen"));
    }
    Ok(())
}

fn should_complete(header: &ReviewHeader, events: &[TaskEvent]) -> bool {
    if header.state != ReviewState::Open {
        return false;
    }
    events.iter().any(|event| {
        (event.kind == TaskEventKind::Closed && header.mode == ReviewMode::PullRequest)
            || (event.kind == TaskEventKind::Moved
                && match event.payload.get("to").and_then(serde_json::Value::as_str) {
                    Some(DONE_STATUS) => true,
                    Some(crate::tracker::CLOSED_STATUS) => header.mode == ReviewMode::PullRequest,
                    _ => false,
                })
    })
}

fn apply_opinions(
    tx: &Transaction,
    task: &mut Task,
    comments: &[TaskComment],
    header: Option<ReviewHeader>,
    now: &str,
) -> Result<Vec<TaskEvent>, StoreError> {
    validate_rejects(task, comments, header.as_ref())?;
    let Some(mut header) = header.filter(|header| header.mode == ReviewMode::PullRequest) else {
        return Ok(vec![]);
    };
    let metadata = header.pull_request.as_ref().expect("PR metadata checked");
    let snapshot_id = metadata
        .latest_published_snapshot_id
        .as_deref()
        .ok_or_else(|| invalid("PR has no published snapshot"))?;
    let current = new_current_opinions(tx, &task.id, snapshot_id, comments)?;
    let reassigned = require_task(tx, &task.id)?.assignee != task.assignee;
    if !current && !reassigned {
        return Ok(vec![]);
    }
    if !metadata.status.is_active() {
        return if current {
            Err(invalid("current opinions require an active PR"))
        } else {
            Ok(vec![])
        };
    }
    guard_merge_running(tx, &task.id)?;
    append_activity(tx, comments, &[])?;
    crate::store::reviews::verdict_delivery::enqueue_verdict_deliveries(tx, task, comments)?;
    let opinions = load_opinions(tx, &task.id, snapshot_id)?;
    let status =
        crate::reviews::lifecycle::opinion_status(snapshot_id, &opinions, task.assignee.as_ref());
    if reassigned && status != metadata.status {
        enqueue_reassignment_verdict(tx, task, &opinions, status)?;
    }
    if !current && status == metadata.status {
        return Ok(vec![]);
    }
    if status == PullRequestStatus::Rejected {
        return reject_review(tx, task, comments, snapshot_id, now);
    }
    let status_changed = status != metadata.status;
    header.version += 1;
    header
        .pull_request
        .as_mut()
        .expect("PR metadata checked")
        .status = status;
    write_header(tx, &header)?;
    if !status_changed {
        return Ok(vec![]);
    }
    Ok(move_column(
        task,
        status,
        comments
            .last()
            .map(|comment| &comment.author)
            .unwrap_or(&Actor::Build),
        now,
    )
    .into_iter()
    .collect())
}

fn enqueue_reassignment_verdict(
    tx: &Transaction,
    task: &Task,
    opinions: &[TaskComment],
    status: PullRequestStatus,
) -> Result<(), StoreError> {
    let verdict = match status {
        PullRequestStatus::Approved => crate::tracker::ReviewVerdict::Approve,
        PullRequestStatus::ChangesRequested => crate::tracker::ReviewVerdict::RequestChanges,
        _ => return Ok(()),
    };
    let mut seen = Vec::new();
    for comment in opinions.iter().rev() {
        if !crate::reviews::lifecycle::is_deciding_reviewer(&comment.author, task.assignee.as_ref())
            || seen.contains(&comment.author)
        {
            continue;
        }
        seen.push(comment.author.clone());
        if comment
            .opinion
            .as_ref()
            .is_some_and(|opinion| opinion.verdict == verdict)
        {
            return crate::store::reviews::verdict_delivery::enqueue_verdict_deliveries(
                tx,
                task,
                std::slice::from_ref(comment),
            );
        }
    }
    Ok(())
}

fn validate_rejects(
    task: &Task,
    comments: &[TaskComment],
    header: Option<&ReviewHeader>,
) -> Result<(), StoreError> {
    for comment in comments.iter().filter(|comment| {
        comment
            .opinion
            .as_ref()
            .is_some_and(|opinion| opinion.verdict == crate::tracker::ReviewVerdict::Reject)
    }) {
        if header.is_none_or(|header| header.mode != ReviewMode::PullRequest)
            || !crate::reviews::lifecycle::is_deciding_reviewer(
                &comment.author,
                task.assignee.as_ref(),
            )
        {
            return Err(invalid(
                "only the assigned reviewer or user may reject a PR",
            ));
        }
        if comment.body.trim().is_empty() {
            return Err(invalid("reject requires a nonempty reason"));
        }
    }
    Ok(())
}

fn reject_review(
    tx: &Transaction,
    task: &mut Task,
    comments: &[TaskComment],
    snapshot_id: &str,
    now: &str,
) -> Result<Vec<TaskEvent>, StoreError> {
    let rejection = comments
        .iter()
        .rev()
        .find(|comment| {
            comment.opinion.as_ref().is_some_and(|opinion| {
                opinion.verdict == crate::tracker::ReviewVerdict::Reject
                    && opinion.snapshot_id == snapshot_id
            })
        })
        .ok_or_else(|| invalid("rejection requires a new deciding verdict comment"))?;
    let (_, events) = finish_review_in_tx(
        tx,
        CompletionWrite {
            task,
            comments: &[],
            events: &[],
            actor: &rejection.author,
            expected_version: None,
            description: rejection.body.trim(),
            now,
            terminal_status: Some(PullRequestStatus::Rejected),
        },
    )?;
    *task = require_task(tx, &task.id)?;
    Ok(events)
}

fn new_current_opinions(
    tx: &Transaction,
    task_id: &str,
    current: &str,
    comments: &[TaskComment],
) -> Result<bool, StoreError> {
    let mut found = false;
    for comment in comments {
        let Some(opinion) = &comment.opinion else {
            continue;
        };
        let snapshot: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM review_snapshots WHERE task_id = ?1 AND id = ?2)",
            params![task_id, opinion.snapshot_id],
            |row| row.get(0),
        )?;
        if comment.task_id != task_id || !snapshot {
            return Err(invalid("opinion must name a snapshot of its task"));
        }
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM tracker_comments WHERE id = ?1)",
            [&comment.id],
            |row| row.get(0),
        )?;
        found |= opinion.snapshot_id == current && !exists;
    }
    Ok(found)
}

fn load_opinions(
    tx: &Transaction,
    task_id: &str,
    snapshot_id: &str,
) -> Result<Vec<TaskComment>, StoreError> {
    let mut statement = tx.prepare("SELECT id, record FROM tracker_comments WHERE task_id = ?1 AND json_extract(record, '$.opinion.snapshot_id') = ?2 ORDER BY created_at, id")?;
    let rows = statement.query_map(params![task_id, snapshot_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    rows.map(|row| {
        let (id, raw) = row?;
        decode(&raw, "tracker_comments", &id)
    })
    .collect()
}

fn move_column(
    task: &mut Task,
    status: PullRequestStatus,
    actor: &Actor,
    now: &str,
) -> Option<TaskEvent> {
    let column = crate::reviews::lifecycle::column(status);
    if task.status == column {
        return None;
    }
    let from = task.status.clone();
    task.set_status(column, now);
    task.updated_at = now.into();
    Some(TaskEvent::new(
        &task.id,
        actor.clone(),
        TaskEventKind::Moved,
        json!({"from": from, "to": column, "by": "review"}),
        now,
    ))
}

/// The merge writer validates its intent, recorded results and version in the
/// same transaction before entering this terminal writer under receiver locks.
pub(crate) fn transition_in_tx(
    tx: &Transaction,
    task_id: &str,
    status: PullRequestStatus,
    actor: &Actor,
    description: &str,
) -> Result<(Review, Vec<TaskEvent>), StoreError> {
    if !matches!(
        status,
        PullRequestStatus::Merged | PullRequestStatus::Closed | PullRequestStatus::Rejected
    ) {
        return Err(invalid(
            "terminal transition requires Merged, Closed or Rejected",
        ));
    }
    pull_requests::require_pull_request(tx, task_id)?;
    let task = require_task(tx, task_id)?;
    let now = now_rfc3339();
    finish_review_in_tx(
        tx,
        CompletionWrite {
            task: &task,
            comments: &[],
            events: &[],
            actor,
            expected_version: None,
            description: validate_description(description)?,
            now: &now,
            terminal_status: Some(status),
        },
    )
}

fn invalid(message: &str) -> StoreError {
    StoreError::ReviewPullRequestInvalid(message.into())
}
