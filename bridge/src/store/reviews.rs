//! Review metadata and task completion in SQLite. Git refs are pinned by the
//! review service before `save_review_snapshot` commits their identities here.

use super::tracker::{
    append_activity, check_task_row_version, require_tracker_task as require_task,
    write_tracker_task,
};
use super::{now_rfc3339, ReadTransaction, Store, StoreError};
use crate::reviews::model::ReviewSnapshot;
use crate::reviews::records::{
    PullRequestMetadata, PullRequestStatus, Review, ReviewCompletion, ReviewMode, ReviewState,
};
use crate::tracker::{Actor, Task, TaskComment, TaskEvent, TaskEventKind, DONE_STATUS};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::PathBuf;

mod actions;
pub(crate) mod lifecycle;
mod maintenance;
mod pull_requests;
pub(crate) mod verdict_delivery;
pub(super) use pull_requests::clear_tracking_expectations;
pub(crate) use pull_requests::revision_dispatch::{RevisionDispatch, RevisionFailureNotice};
pub(crate) use pull_requests::TrackingExpectation;

#[derive(Clone, Serialize, Deserialize)]
struct ReviewHeader {
    task_id: String,
    workspace_id: String,
    version: u64,
    state: ReviewState,
    completion: Option<ReviewCompletion>,
    #[serde(default, skip_serializing_if = "ReviewMode::is_snapshot")]
    mode: ReviewMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pull_request: Option<PullRequestMetadata>,
}

struct CompletionWrite<'a> {
    task: &'a Task,
    comments: &'a [TaskComment],
    events: &'a [TaskEvent],
    actor: &'a Actor,
    expected_version: Option<u64>,
    description: &'a str,
    now: &'a str,
    terminal_status: Option<PullRequestStatus>,
}

impl ReadTransaction<'_> {
    pub(crate) fn review_delivery_pending(
        &self,
        now_ms: i64,
        excluded_projects: &[String],
    ) -> Result<bool, StoreError> {
        let excluded = serde_json::to_string(excluded_projects).expect("project keys serialize");
        Ok(self.connection().query_row(
            "WITH excluded AS (SELECT value FROM json_each(?1))
             SELECT EXISTS (
                 SELECT 1 FROM review_verdict_deliveries d
                 LEFT JOIN tracker_tasks t ON t.id=d.task_id
                 WHERE d.state='pending'
                   AND (t.project_key IS NULL OR t.project_key NOT IN excluded)
             ) OR EXISTS (
                 SELECT 1 FROM review_revision_dispatches d
                 LEFT JOIN tracker_tasks t ON t.id=d.task_id
                 WHERE ((d.state='pending' AND d.retry_after_ms<=?2) OR
                        (d.state='failed' AND d.failure_notice_posted=0 AND d.failure_comment_id IS NOT NULL))
                   AND (t.project_key IS NULL OR t.project_key NOT IN excluded)
             )",
            rusqlite::params![excluded, now_ms],
            |row| row.get(0),
        )?)
    }

    /// Legacy snapshot reviews and pull requests share this header.
    pub(super) fn review_workspace_version(
        &self,
        task_id: &str,
    ) -> Result<Option<(String, i64)>, StoreError> {
        Ok(self
            .connection()
            .query_row(
                "SELECT workspace_id, version FROM reviews WHERE task_id = ?1",
                [task_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?)
    }

    /// Complete review metadata from this request's SQLite snapshot.
    pub fn load_review(&self, task_id: &str) -> Result<Option<Review>, StoreError> {
        load_review(self.connection(), task_id)
    }
}

impl Store {
    /// The review on a task, if one was created. Its metadata remains after
    /// completion and ordinary task closure.
    pub fn load_review(&self, task_id: &str) -> Result<Option<Review>, StoreError> {
        self.with_read(|read| load_review(read.connection(), task_id))?
    }

    /// Retained legacy identity belongs to the saved review's workspace,
    /// independently of optional work-task links or completion state.
    pub fn workspace_has_legacy_review(&self, workspace_id: &str) -> Result<bool, StoreError> {
        self.with_read(|read| {
            read.connection()
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM reviews WHERE workspace_id=?1
                AND COALESCE(json_extract(record,'$.mode'),'snapshot')='snapshot')",
                    [workspace_id],
                    |row| row.get(0),
                )
                .map_err(StoreError::from)
        })?
    }

    /// Append one already-captured snapshot. The caller minted its unique ID
    /// before pinning Git refs; this transaction alone assigns its display
    /// number and checks the version. A losing caller can clean only its refs.
    /// Return replaced snapshots so the service releases their pins after commit.
    pub fn save_review_snapshot(
        &self,
        task_id: &str,
        workspace_id: &str,
        expected_version: u64,
        mut snapshot: ReviewSnapshot,
    ) -> Result<(Review, Vec<ReviewSnapshot>), StoreError> {
        self.in_transaction(|tx| {
            require_task(tx, task_id)?;
            let mut header = match load_header(tx, task_id)? {
                Some(header) => {
                    check_version(&header, expected_version)?;
                    header
                }
                None if expected_version == 0 => ReviewHeader {
                    task_id: task_id.into(),
                    workspace_id: workspace_id.into(),
                    version: 0,
                    state: ReviewState::Open,
                    completion: None,
                    mode: ReviewMode::Snapshot,
                    pull_request: None,
                },
                None => return Err(version_conflict(task_id, expected_version, 0)),
            };
            if header.mode == ReviewMode::PullRequest {
                return Err(StoreError::ReviewPullRequestInvalid(
                    "publish PR snapshots through the bound receiving refs".into(),
                ));
            }
            if snapshot_exists(tx, &snapshot.id)? {
                return Err(StoreError::ReviewSnapshotExists {
                    snapshot_id: snapshot.id,
                });
            }
            snapshot.number = next_snapshot_number(tx, task_id)?;
            let replaced = if header.workspace_id != workspace_id {
                let previous = load_review(tx, task_id)?.expect("review header exists");
                tx.execute("DELETE FROM review_snapshots WHERE task_id = ?1", [task_id])?;
                header.workspace_id = workspace_id.into();
                previous.snapshots
            } else {
                Vec::new()
            };
            header.version += 1;
            header.state = ReviewState::Open;
            header.completion = None;
            write_header(tx, &header)?;
            tx.execute(
                "INSERT INTO review_snapshots (id, task_id, number, record) VALUES (?1, ?2, ?3, ?4)",
                params![
                    snapshot.id,
                    task_id,
                    snapshot.number as i64,
                    serde_json::to_string(&snapshot).expect("snapshot serializes")
                ],
            )?;
            Ok((load_review(tx, task_id)?.expect("review was written"), replaced))
        })
    }

    /// Finish the review and move its task to Done in one metadata commit.
    /// Task closure stays independent; the task remains open unless it was
    /// already explicitly closed.
    pub fn finish_review(
        &self,
        task_id: &str,
        expected_version: u64,
        actor: &Actor,
        description: &str,
    ) -> Result<Review, StoreError> {
        self.finish_review_with_events(task_id, expected_version, actor, description)
            .map(|(review, _)| review)
    }

    /// Return the activity written in the completion transaction so the app
    /// can deliver the same post-write notices as an ordinary task move.
    pub fn finish_review_with_events(
        &self,
        task_id: &str,
        expected_version: u64,
        actor: &Actor,
        description: &str,
    ) -> Result<(Review, Vec<TaskEvent>), StoreError> {
        let description = validate_description(description)?;
        self.in_waiting_on_transaction(|tx| {
            finish_review_requested(tx, task_id, expected_version, actor, description)
        })
    }

    /// Capture the completed task and events in the completion transaction.
    /// A failed capture rolls back the review and its task activity together.
    pub(crate) fn finish_review_with_task(
        &self,
        task_id: &str,
        expected_version: u64,
        actor: &Actor,
        description: &str,
    ) -> Result<(Review, Task, Vec<TaskEvent>), StoreError> {
        let description = validate_description(description)?;
        self.in_waiting_on_transaction(|tx| {
            let (review, events) =
                finish_review_requested(tx, task_id, expected_version, actor, description)?;
            let task = require_task(tx, task_id)?;
            Ok((review, task, events))
        })
    }

    /// A task move to Done completes a review if it is open at the moment of
    /// the write. The check and all task activity share one transaction, so a
    /// snapshot reopening the review cannot slip between them.
    pub fn finish_review_with_task_activity(
        &self,
        task: &Task,
        comments: &[TaskComment],
        events: &[TaskEvent],
        actor: &Actor,
        now: &str,
    ) -> Result<Option<TaskEvent>, StoreError> {
        self.in_waiting_on_transaction(|tx| {
            let before = require_task(tx, &task.id)?;
            lifecycle::guard_terminal_comments(&before, comments)?;
            check_task_row_version(tx, task)?;
            let header = load_header(tx, &task.id)?;
            if let Some(header) = &header {
                lifecycle::guard_terminal_move(header, &before, task)?;
            }
            if header.is_some_and(|review| review.state == ReviewState::Open) {
                return finish_review_in_tx(
                    tx,
                    CompletionWrite {
                        task,
                        comments,
                        events,
                        actor,
                        expected_version: None,
                        description: "Marked done",
                        now,
                        terminal_status: None,
                    },
                )
                .map(|(_, mut events)| events.pop());
            }
            write_tracker_task(tx, task)?;
            append_activity(tx, comments, events)?;
            Ok(None)
        })
    }

    /// Histories belonging to tasks of one project, for an explicit future
    /// history-deletion flow to release their Git refs before deleting rows.
    pub fn load_reviews_of_project(&self, project_path: &str) -> Result<Vec<Review>, StoreError> {
        self.with_read(|read| load_reviews_of_project(read.connection(), project_path))?
    }
}

pub(super) fn load_reviews_of_project(
    conn: &Connection,
    project_path: &str,
) -> Result<Vec<Review>, StoreError> {
    let mut statement = conn.prepare(
            "SELECT reviews.task_id FROM reviews JOIN tracker_tasks ON tracker_tasks.id = reviews.task_id \
             WHERE tracker_tasks.project_key = ?1 ORDER BY tracker_tasks.number",
        )?;
    let ids = statement
        .query_map([project_path], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    ids.iter()
        .map(|id| {
            load_review(conn, id)?.ok_or_else(|| StoreError::ReviewNotFound {
                task_id: id.clone(),
            })
        })
        .collect()
}

fn finish_review_requested(
    tx: &Transaction,
    task_id: &str,
    expected_version: u64,
    actor: &Actor,
    description: &str,
) -> Result<(Review, Vec<TaskEvent>), StoreError> {
    let task = require_task(tx, task_id)?;
    let now = now_rfc3339();
    finish_review_in_tx(
        tx,
        CompletionWrite {
            task: &task,
            comments: &[],
            events: &[],
            actor,
            expected_version: Some(expected_version),
            description,
            now: &now,
            terminal_status: None,
        },
    )
}

fn finish_review_in_tx(
    tx: &Transaction,
    write: CompletionWrite<'_>,
) -> Result<(Review, Vec<TaskEvent>), StoreError> {
    let task_id = &write.task.id;
    let before = require_task(tx, task_id)?;
    let mut header = load_header(tx, task_id)?.ok_or_else(|| StoreError::ReviewNotFound {
        task_id: task_id.clone(),
    })?;
    if let Some(expected) = write.expected_version {
        check_version(&header, expected)?;
    }
    if header.state == ReviewState::Completed {
        return Err(StoreError::ReviewCompleted {
            task_id: task_id.clone(),
        });
    }
    if header.mode == ReviewMode::PullRequest
        && write.terminal_status != Some(PullRequestStatus::Merged)
    {
        lifecycle::guard_merge_running(tx, task_id)?;
    }
    let latest = latest_snapshot_id(tx, task_id)?;
    header.version += 1;
    header.state = ReviewState::Completed;
    if let Some(metadata) = &mut header.pull_request {
        if metadata.status.is_active() {
            metadata.status = write.terminal_status.unwrap_or(PullRequestStatus::Closed);
        }
    }
    header.completion = Some(ReviewCompletion {
        actor: write.actor.clone(),
        description: write.description.into(),
        completed_at: write.now.into(),
    });
    let mut task = write.task.clone();
    let status = match &header.pull_request {
        Some(metadata) => crate::reviews::lifecycle::column(metadata.status),
        None => DONE_STATUS,
    };
    let kept = completion_events(write.events, status);
    let moved = before.status != status
        && !kept
            .iter()
            .any(|event| matches!(event.kind, TaskEventKind::Moved | TaskEventKind::Closed));
    if before.status == status {
        task.status.clone_from(&before.status);
        task.state = before.state;
        task.done_at.clone_from(&before.done_at);
        task.closed_at.clone_from(&before.closed_at);
    } else {
        task.set_status(status, write.now);
    }
    task.updated_at = write.now.into();
    let untracked = task.end_tracking_on_finish(&before, write.now);
    let moved_event = moved.then(|| {
        TaskEvent::new(
            task_id,
            write.actor.clone(),
            TaskEventKind::Moved,
            json!({ "from": before.status, "to": status }),
            write.now,
        )
    });
    let event = TaskEvent::new(
        task_id,
        write.actor.clone(),
        TaskEventKind::ReviewCompleted,
        json!({
            "workspace_id": header.workspace_id,
            "snapshot_id": latest,
            "description": write.description,
        }),
        write.now,
    );
    write_header(tx, &header)?;
    write_tracker_task(tx, &task)?;
    append_activity(tx, write.comments, &kept)?;
    let mut events = Vec::with_capacity(2 + untracked.len());
    events.extend(moved_event);
    events.extend(untracked);
    events.push(event);
    append_activity(tx, &[], &events)?;
    Ok((
        load_review(tx, task_id)?.expect("review was written"),
        events,
    ))
}

fn completion_events(events: &[TaskEvent], status: &str) -> Vec<TaskEvent> {
    events
        .iter()
        .filter(|event| event.kind != TaskEventKind::Moved || event.payload["to"] == status)
        .cloned()
        .collect()
}

fn validate_description(description: &str) -> Result<&str, StoreError> {
    crate::reviews::records::review_description(description)
        .ok_or(StoreError::ReviewDescriptionInvalid)
}

fn load_review(conn: &Connection, task_id: &str) -> Result<Option<Review>, StoreError> {
    let Some(header) = load_header(conn, task_id)? else {
        return Ok(None);
    };
    let mut statement =
        conn.prepare("SELECT id, record FROM review_snapshots WHERE task_id = ?1 ORDER BY number")?;
    let snapshots = statement
        .query_map([task_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .map(|row| {
            let (id, raw) = row?;
            decode(&raw, "review_snapshots", &id)
        })
        .collect::<Result<Vec<ReviewSnapshot>, StoreError>>()?;
    Ok(Some(Review {
        task_id: header.task_id,
        workspace_id: header.workspace_id,
        version: header.version,
        state: header.state,
        snapshots,
        completion: header.completion,
        actions: actions::load_actions(conn, task_id)?,
        destinations: Vec::new(),
        mode: header.mode,
        pull_request: header.pull_request,
        bindings: pull_requests::load_bindings(conn, task_id)?,
        verdict_deliveries: verdict_delivery::load_deliveries(conn, task_id)?,
    }))
}

fn load_header(conn: &Connection, task_id: &str) -> Result<Option<ReviewHeader>, StoreError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT record FROM reviews WHERE task_id = ?1",
            [task_id],
            |row| row.get(0),
        )
        .optional()?;
    raw.map(|raw| decode(&raw, "reviews", task_id)).transpose()
}

fn write_header(tx: &Transaction, header: &ReviewHeader) -> Result<(), StoreError> {
    super::sync::touch_task(tx, &header.task_id, true)?;
    pull_requests::sync_workspace_claim(tx, header)?;
    tx.execute(
        "INSERT INTO reviews (task_id, workspace_id, version, record) VALUES (?1, ?2, ?3, ?4) \
         ON CONFLICT(task_id) DO UPDATE SET workspace_id = ?2, version = ?3, record = ?4",
        params![
            header.task_id,
            header.workspace_id,
            header.version as i64,
            serde_json::to_string(header).expect("review header serializes")
        ],
    )?;
    super::waiting_on::note_review_change(tx, &header.task_id, &now_rfc3339())?;
    super::task_summaries::metadata_refresh(tx, &header.task_id)
}

fn check_version(header: &ReviewHeader, expected: u64) -> Result<(), StoreError> {
    if header.version != expected {
        return Err(version_conflict(&header.task_id, expected, header.version));
    }
    Ok(())
}

fn version_conflict(task_id: &str, expected: u64, found: u64) -> StoreError {
    StoreError::ReviewVersionConflict {
        task_id: task_id.into(),
        expected,
        found,
    }
}

fn snapshot_exists(tx: &Transaction, snapshot_id: &str) -> Result<bool, StoreError> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM review_snapshots WHERE id = ?1)",
        [snapshot_id],
        |row| row.get(0),
    )?)
}

fn next_snapshot_number(tx: &Transaction, task_id: &str) -> Result<u64, StoreError> {
    let number: i64 = tx.query_row(
        "SELECT COALESCE(MAX(number), 0) + 1 FROM review_snapshots WHERE task_id = ?1",
        [task_id],
        |row| row.get(0),
    )?;
    Ok(number as u64)
}

fn latest_snapshot_id(tx: &Transaction, task_id: &str) -> Result<Option<String>, StoreError> {
    Ok(tx
        .query_row(
            "SELECT id FROM review_snapshots WHERE task_id = ?1 ORDER BY number DESC LIMIT 1",
            [task_id],
            |row| row.get(0),
        )
        .optional()?)
}

fn decode<T: serde::de::DeserializeOwned>(
    raw: &str,
    table: &str,
    id: &str,
) -> Result<T, StoreError> {
    serde_json::from_str(raw).map_err(|source| StoreError::Corrupt {
        path: PathBuf::from(format!("{table}/{id}")),
        source,
    })
}
