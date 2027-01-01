//! Owned tracker projection inputs, captured before a write can commit.

use super::{
    DeliveryIntent, DependencySummary, DependentsPage, ReadTransaction, Store, StoreError,
    TaskFilter,
};
use crate::reviews::model::ReviewSummary;
use crate::tracker::{Assignee, Task, TaskComment, TimelineEntry, DONE_STATUS};
use rusqlite::{params, OptionalExtension};
use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

/// Only periodic inbox rendering gets this cache. Task detail always reads
/// the canonical comments, including bodies and attachments.
#[derive(Clone, Default)]
pub(crate) struct WatchedCommentCache {
    revision: Option<i64>,
    tasks: Arc<HashMap<String, Arc<[TaskComment]>>>,
}

impl WatchedCommentCache {
    fn comments(
        &self,
        read: &ReadTransaction<'_>,
        task: &str,
        revision: i64,
    ) -> Result<Arc<[TaskComment]>, StoreError> {
        if self.revision == Some(revision) {
            if let Some(comments) = self.tasks.get(task) {
                return Ok(Arc::clone(comments));
            }
        }
        let mut comments = read.load_tracker_comments(task)?;
        for comment in &mut comments {
            comment.body = String::new();
            comment.anchor = None;
            comment.reply_to = None;
            comment.reply_quote = None;
            comment.opinion = None;
            comment.refs = Vec::new();
            comment.attachments = Vec::new();
            comment.author_context = None;
        }
        Ok(comments.into())
    }
}

pub(crate) struct TrackerTaskPublication {
    pub current: TrackerTaskObservation,
    pub related: Vec<TrackerTaskObservation>,
    /// A descendant's activity cleared these markers in the same transaction.
    pub stall_cleared_ancestors: Vec<String>,
}

pub(crate) struct TrackerTaskObservation {
    pub task: Task,
    pub timeline: Vec<TimelineEntry>,
    /// Only entries returned by the current write, read inside its transaction.
    pub posted_comment_readers: super::CommentReaders,
    /// Open alerts the user holds that were raised on it.
    pub open_alerts: u64,
    pub ask_resolution: Option<String>,
    pub review: Option<ReviewSummary>,
    pub dependencies: DependencySummary,
    pub delivery: Option<DeliveryIntent>,
    pub blocks: DependentsPage,
    /// The parent's `{id, number, title}`, for a sub-task's inbox row
    /// (Sub-tasks Plan 3.6.3). Read in the same transaction as the task.
    pub parent: Option<ParentDigest>,
}

pub(crate) struct ParentDigest {
    pub id: String,
    pub number: u64,
    pub title: String,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct TaskEditFootprint {
    pub tasks: BTreeSet<String>,
    pub workspaces: BTreeSet<String>,
    review: Option<(String, i64)>,
}

impl TaskEditFootprint {
    pub(super) fn covers(&self, current: &Self) -> bool {
        current.tasks.is_subset(&self.tasks)
            && current.workspaces.is_subset(&self.workspaces)
            && current.review == self.review
    }
}

/// Why an agent is told of a change to a task.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ToldAs {
    Tracker,
    /// Explicitly addressed by a comment in the same project.
    Mention,
    /// The change that finished the task took it off the list.
    FormerTracker,
    /// The task's level keeps the comment from the user. Tracking has nothing
    /// to do with it.
    Owner,
}

#[derive(Clone)]
pub(crate) enum TrackerNoticeAnchor {
    Event(String),
    Comment(String),
}

impl ReadTransaction<'_> {
    pub(crate) fn task_edit_footprint(
        &self,
        current: &Task,
        proposed: &Task,
    ) -> Result<Option<TaskEditFootprint>, StoreError> {
        let mut affected = self.tracker_task_neighbors(&current.id)?;
        if current.title != proposed.title {
            // The rename updates these inbox rows. A concurrent publication
            // of one of the children can carry the previous parent digest.
            self.include_watched_children(current, &mut affected)?;
        }
        if let Some(parent) = &current.links.parent_task_id {
            let ancestors = super::task_stalls::task_ancestor_ids(self.connection(), &current.id)?;
            if !ancestors.contains(parent) {
                return Ok(None);
            }
            affected.extend(ancestors);
        }
        if current.links.parent_task_id != proposed.links.parent_task_id {
            if let Some(parent) = &proposed.links.parent_task_id {
                let chain =
                    crate::tracker::placement::checked_parent_chain(current, parent, |id| {
                        self.load_tracker_task(id)
                            .map_err(|error| error.to_string())
                    })
                    .map_err(StoreError::TaskEditRejected)?;
                affected.extend(chain);
            }
        }
        let review = self.review_workspace_version(&current.id)?;
        let workspaces = current
            .links
            .workspace_ids
            .iter()
            .chain(&proposed.links.workspace_ids)
            .chain(review.iter().map(|(workspace, _)| workspace))
            .cloned()
            .collect();
        Ok(Some(TaskEditFootprint {
            tasks: affected,
            workspaces,
            review,
        }))
    }

    fn include_watched_children(
        &self,
        parent: &Task,
        affected: &mut BTreeSet<String>,
    ) -> Result<(), StoreError> {
        let mut statement = self.connection().prepare_cached(
            "SELECT id FROM tracker_tasks WHERE project_key = ?1
               AND CASE WHEN json_valid(record) THEN json_extract(record, '$.links.parent_task_id') END = ?2
               AND json_extract(record, '$.watched') = 1",
        )?;
        for child in
            statement.query_map(params![parent.project_path, parent.id], |row| row.get(0))?
        {
            affected.insert(child?);
        }
        Ok(())
    }

    pub(crate) fn tracker_task_publication(
        &self,
        task: Task,
        extra_related: &[String],
    ) -> Result<TrackerTaskPublication, StoreError> {
        let mut related_ids = self.tracker_task_neighbors(&task.id)?;
        let stall_cleared_ancestors = super::sync::task_stall_clears(self.connection(), &task.id)?;
        related_ids.extend(stall_cleared_ancestors.iter().cloned());
        related_ids.extend(extra_related.iter().cloned());
        related_ids.remove(&task.id);
        let mut related = Vec::new();
        for id in related_ids {
            let Some(neighbor) = self.load_tracker_task(&id)? else {
                continue;
            };
            if neighbor.project_path != task.project_path {
                return Err(StoreError::WaitingOnInvalid(
                    "dependency crosses task project".into(),
                ));
            }
            if self.may_have_an_inbox_row(&neighbor)? {
                related.push(self.tracker_task_observation(neighbor)?);
            }
        }
        Ok(TrackerTaskPublication {
            current: self.tracker_task_observation(task)?,
            related,
            stall_cleared_ancestors,
        })
    }

    /// An unfollowed task can still be pinned or have an unanswered question.
    fn may_have_an_inbox_row(&self, task: &Task) -> Result<bool, StoreError> {
        Ok(task.inbox_pinned_at.is_some()
            || task.watched
            || self.users_alerts_on_task(&task.id)? > 0)
    }

    fn parent_digest(&self, task: &Task) -> Result<Option<ParentDigest>, StoreError> {
        let Some(parent_id) = task.links.parent_task_id.as_deref() else {
            return Ok(None);
        };
        Ok(self
            .load_tracker_task(parent_id)?
            .filter(|parent| parent.project_path == task.project_path)
            .map(|parent| ParentDigest {
                id: parent.id,
                number: parent.number,
                title: parent.title,
            }))
    }

    fn tracker_task_neighbors(&self, task: &str) -> Result<BTreeSet<String>, StoreError> {
        let mut statement = self.connection().prepare(
            "SELECT task_id FROM tracker_task_dependencies WHERE waiting_on_task_id = ?1
             UNION SELECT waiting_on_task_id FROM tracker_task_dependencies WHERE task_id = ?1",
        )?;
        let rows = statement.query_map([task], |row| row.get(0))?;
        rows.collect::<Result<_, _>>().map_err(StoreError::from)
    }

    pub(crate) fn tracker_task_observation(
        &self,
        task: Task,
    ) -> Result<TrackerTaskObservation, StoreError> {
        let timeline = self.load_tracker_timeline(&task.id)?;
        self.tracker_observation_with_timeline(task, timeline)
    }

    fn tracker_observation_with_timeline(
        &self,
        task: Task,
        timeline: Vec<TimelineEntry>,
    ) -> Result<TrackerTaskObservation, StoreError> {
        Ok(TrackerTaskObservation {
            timeline,
            posted_comment_readers: Default::default(),
            open_alerts: self.users_alerts_on_task(&task.id)?,
            ask_resolution: self.task_ask_resolution(&task.id)?,
            review: self.load_review_summary(&task.id)?,
            dependencies: self.waiting_on_summary(&task.project_path, &task.id)?,
            delivery: self.current_delivery_intent(&task.id)?,
            blocks: self.waiting_on_blocks(&task.project_path, &task.id, 20, None)?,
            parent: self.parent_digest(&task)?,
            task,
        })
    }

    pub(crate) fn tracker_task_inbox_observation(
        &self,
        project: &str,
        id: &str,
    ) -> Result<Option<TrackerTaskObservation>, StoreError> {
        let Some(task) = self
            .load_tracker_task(id)?
            .filter(|task| task.project_path == project)
        else {
            return Ok(None);
        };
        if !self.may_have_an_inbox_row(&task)? {
            return Ok(None);
        }
        self.tracker_task_observation(task).map(Some)
    }

    /// A project observation is all-or-nothing. A broken timeline or related
    /// summary cannot masquerade as a deliberately removed watched task.
    pub(crate) fn watched_tracker_task_observations(
        &self,
        project: &str,
    ) -> Result<Vec<TrackerTaskObservation>, StoreError> {
        let mut observations = Vec::new();
        for task in self.list_tracker_tasks(project, TaskFilter::default())? {
            if self.may_have_an_inbox_row(&task)? {
                observations.push(self.tracker_task_observation(task)?);
            }
        }
        Ok(observations)
    }

    /// Read events and related facts again even when the comment revision is
    /// unchanged. This lets maintenance repair any missing publication and
    /// still resolves live actor names when the fresh rows are installed.
    pub(crate) fn watched_tracker_task_refresh(
        &self,
        project: &str,
        prior: &WatchedCommentCache,
    ) -> Result<(Vec<TrackerTaskObservation>, WatchedCommentCache), StoreError> {
        let revision = self.connection().query_row(
            "SELECT COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key='tracker_comment_revision'),0)",
            [],
            |row| row.get(0),
        )?;
        let mut observations = Vec::new();
        let mut tasks = HashMap::new();
        for task in self.list_tracker_tasks(project, TaskFilter::default())? {
            if self.may_have_an_inbox_row(&task)? {
                let comments = prior.comments(self, &task.id, revision)?;
                let timeline =
                    self.load_tracker_timeline_with_comments(&task.id, comments.iter().cloned())?;
                tasks.insert(task.id.clone(), comments);
                observations.push(self.tracker_observation_with_timeline(task, timeline)?);
            }
        }
        Ok((
            observations,
            WatchedCommentCache {
                revision: Some(revision),
                tasks: Arc::new(tasks),
            },
        ))
    }
}

impl Store {
    pub(crate) fn parent_notice_candidate(
        &self,
        child: &Task,
        parent: &str,
        agent: &str,
        move_event: &str,
    ) -> Result<Option<(Task, Option<DeliveryIntent>)>, StoreError> {
        self.with_read(|read| {
            let Some(current) = read.load_tracker_task(&child.id)? else {
                return Ok(None);
            };
            if current.project_path != child.project_path
                || current.status != DONE_STATUS
                || current.links.parent_task_id.as_deref() != Some(parent)
            {
                return Ok(None);
            }
            let Some(holder) = read.load_tracker_task(parent)? else {
                return Ok(None);
            };
            if holder.project_path != child.project_path
                || holder.assignee.as_ref().and_then(Assignee::agent_id) != Some(agent)
                || super::subtask_events::parent_with_all_required_done(
                    read.connection(),
                    &child.id,
                )?
                .as_deref()
                    != Some(parent)
            {
                return Ok(None);
            }
            let latest: Option<String> = read
                .connection()
                .query_row(
                    "SELECT event_id FROM tracker_notice_events WHERE task_id = ?1
                     AND kind = 'moved' ORDER BY sequence DESC LIMIT 1",
                    [&child.id],
                    |row| row.get(0),
                )
                .optional()?;
            if latest.as_deref() != Some(move_event) {
                return Ok(None);
            }
            let pending = pending_notice_intent(read, &holder.id)?;
            Ok(Some((holder, pending)))
        })?
    }

    /// Explicit untracking retires earlier notices even after re-tracking.
    /// Automatic end of tracking preserves earlier notices queued for that watch.
    pub(crate) fn tracker_notice_candidate(
        &self,
        task: &Task,
        anchor: &TrackerNoticeAnchor,
        agent: &str,
        told_as: ToldAs,
    ) -> Result<Option<(Task, Option<DeliveryIntent>)>, StoreError> {
        self.with_read(|read| {
            let Some(current) = read.load_tracker_task(&task.id)? else {
                return Ok(None);
            };
            if current.project_path != task.project_path {
                return Ok(None);
            }
            let owner = matches!(told_as, ToldAs::Owner | ToldAs::Mention);
            let still_tracking =
                told_as != ToldAs::Tracker || current.trackers.iter().any(|tracker| tracker == agent);
            let (id, comment) = match anchor {
                TrackerNoticeAnchor::Event(id) => (id, false),
                TrackerNoticeAnchor::Comment(id) => (id, true),
            };
            let eligible: bool = read.connection()
                .query_row(
                    "WITH planned(sequence) AS (
                         SELECT sequence FROM tracker_notice_events
                         WHERE task_id = ?1 AND event_id = ?2 AND NOT ?5
                         UNION ALL
                         SELECT preceding_event_sequence FROM tracker_notice_comments
                         WHERE task_id = ?1 AND comment_id = ?2 AND ?5
                     )
                     SELECT (?6 OR NOT EXISTS (
                         SELECT 1 FROM tracker_notice_events AS newer
                         WHERE newer.task_id = ?1 AND newer.sequence > planned.sequence
                           AND newer.kind = 'untracked' AND newer.agent_id = ?3 AND newer.finished = 0
                     )) AND (?4 OR EXISTS (
                         SELECT 1 FROM tracker_notice_events AS newer
                         WHERE newer.task_id = ?1 AND newer.sequence > planned.sequence
                           AND newer.kind = 'untracked' AND newer.agent_id = ?3 AND newer.finished = 1
                     ))
                     FROM planned",
                    params![task.id, id, agent, still_tracking, comment, owner],
                    |row| row.get(0),
                )
                .optional()?
                .unwrap_or(false);
            if !eligible {
                return Ok(None);
            }
            let pending = pending_notice_intent(read, &task.id)?;
            Ok(Some((current, pending)))
        })?
    }

    pub(crate) fn load_review_sync_task_publication(
        &self,
        project: &str,
        task_id: &str,
        ancestors: &[String],
    ) -> Result<Option<TrackerTaskPublication>, StoreError> {
        self.with_read(|read| {
            let Some(task) = read
                .load_tracker_task(task_id)?
                .filter(|task| task.project_path == project)
            else {
                return Ok(None);
            };
            let current = read.tracker_task_observation(task)?;
            let mut related = Vec::new();
            for id in ancestors {
                if let Some(ancestor) = read
                    .load_tracker_task(id)?
                    .filter(|task| task.project_path == project)
                {
                    related.push(read.tracker_task_observation(ancestor)?);
                }
            }
            Ok(Some(TrackerTaskPublication {
                current,
                related,
                stall_cleared_ancestors: Vec::new(),
            }))
        })?
    }

    pub(crate) fn watched_tracker_task_observations(
        &self,
        project: &str,
    ) -> Result<Vec<TrackerTaskObservation>, StoreError> {
        self.with_read(|read| {
            let observations = read.watched_tracker_task_observations(project)?;
            Ok(observations)
        })?
    }
}

fn pending_notice_intent(
    read: &ReadTransaction<'_>,
    task_id: &str,
) -> Result<Option<DeliveryIntent>, StoreError> {
    match read.current_delivery_intent(task_id)? {
        Some(intent)
            if intent.state != "delivered" && read.operation(&intent.operation_id)?.is_none() =>
        {
            Ok(Some(intent))
        }
        _ => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tracker::{Actor, TaskEvent, TaskEventKind};
    use serde_json::json;

    const EARLIER: &str = "2026-12-16T21:31:12.1Z";
    const LATER: &str = "2026-12-16T21:31:12.12Z";
    const AGENT: &str = "parent-and-tracker";

    #[test]
    fn watched_refresh_reuses_comments_until_their_committed_revision_changes() {
        use rusqlite::trace::{TraceEvent, TraceEventCodes};
        thread_local! {
            static BODY_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
        }

        fn read(
            store: &Store,
            cache: &WatchedCommentCache,
            expected_queries: usize,
        ) -> (Vec<TrackerTaskObservation>, WatchedCommentCache) {
            store
                .with_read(|tx| {
                    BODY_READS.set(0);
                    let connection = tx.connection();
                    connection.trace_v2(
                        TraceEventCodes::SQLITE_TRACE_STMT,
                        Some(|event| {
                            if let TraceEvent::Stmt(_, sql) = event {
                                if sql.contains("SELECT id, record FROM tracker_comments") {
                                    BODY_READS.set(BODY_READS.get() + 1);
                                }
                            }
                        }),
                    );
                    let rows = tx.watched_tracker_task_refresh("/repo", cache);
                    connection.trace_v2(TraceEventCodes::empty(), None);
                    assert_eq!(BODY_READS.get(), expected_queries);
                    rows
                })
                .unwrap()
                .unwrap()
        }

        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path()).unwrap();
        let mut draft = Task::drafted("/repo", "Watched", Actor::User, EARLIER);
        draft.watched = true;
        let task = store.create_tracker_task(draft, &[]).unwrap();
        let id = crate::tracker::new_comment_id();
        let body = "large comment body".repeat(1024);
        let raw = json!({
            "id": id, "task_id": task.id, "author": Actor::User,
            "body": body, "created_at": EARLIER
        });
        let conn = store.connection();
        conn.execute(
            "INSERT INTO tracker_comments(id,task_id,created_at,record) VALUES(?1,?2,?3,?4)",
            params![id, task.id, EARLIER, raw.to_string()],
        )
        .unwrap();
        drop(conn);

        let (_, cache) = read(&store, &WatchedCommentCache::default(), 1);
        let (same, cache) = read(&store, &cache, 0);
        assert!(matches!(&same[0].timeline[0], TimelineEntry::Comment(row) if row.body.is_empty()));
        assert_eq!(store.load_tracker_comment(&id).unwrap().unwrap().body, body);

        let conn = store.connection();
        conn.execute(
            "UPDATE tracker_comments SET record=json_set(record,'$.ask_pending',json('true')) WHERE id=?1",
            [&id],
        )
        .unwrap();
        drop(conn);
        let (after, cache) = read(&store, &cache, 1);
        assert!(matches!(&after[0].timeline[0], TimelineEntry::Comment(row) if row.ask_pending));
        let (same, _) = read(&store, &cache, 0);
        assert!(matches!(&same[0].timeline[0], TimelineEntry::Comment(row) if row.ask_pending));
    }

    fn move_task(store: &Store, mut task: Task, to: &str, at: &str) -> TaskEvent {
        let event = TaskEvent::new(
            &task.id,
            Actor::User,
            TaskEventKind::Moved,
            json!({"from": task.status, "to": to}),
            at,
        );
        task.status = to.into();
        task.updated_at = at.into();
        store
            .save_tracker_task_activity(&task, &[], std::slice::from_ref(&event))
            .unwrap();
        event
    }

    #[test]
    fn parent_notice_uses_committed_move_order_with_mixed_fractional_precision() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path()).unwrap();
        let mut parent = Task::drafted("/repo", "Parent", Actor::User, EARLIER);
        parent.assignee = Some(Assignee::Agent {
            agent_id: AGENT.into(),
        });
        let parent = store.create_tracker_task(parent, &[]).unwrap();
        let mut child = Task::drafted("/repo", "Required child", Actor::User, EARLIER);
        child.links.parent_task_id = Some(parent.id.clone());
        let child = store.create_tracker_task(child, &[]).unwrap();

        move_task(&store, child.clone(), "ready", EARLIER);
        let ready = store.load_tracker_task(&child.id).unwrap().unwrap();
        let done = move_task(&store, ready, DONE_STATUS, LATER);

        assert!(store
            .parent_notice_candidate(&child, &parent.id, AGENT, &done.id)
            .unwrap()
            .is_some());
    }

    #[test]
    fn tracker_notice_uses_committed_untrack_order_with_mixed_fractional_precision() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path()).unwrap();
        let mut task = Task::drafted("/repo", "Tracked task", Actor::User, EARLIER);
        task.track(AGENT).unwrap();
        let task = store.create_tracker_task(task, &[]).unwrap();
        let untrack = |at| {
            TaskEvent::new(
                &task.id,
                Actor::User,
                TaskEventKind::Untracked,
                json!({"agent_id": AGENT}),
                at,
            )
        };
        // The current row contains the tracker again after each untrack.
        store.append_tracker_task_event(&untrack(EARLIER)).unwrap();
        let moved = move_task(&store, task.clone(), "ready", LATER);
        let anchor = TrackerNoticeAnchor::Event(moved.id);
        assert!(store
            .tracker_notice_candidate(&task, &anchor, AGENT, ToldAs::Tracker)
            .unwrap()
            .is_some());

        store
            .append_tracker_task_event(&untrack("2026-12-16T21:31:12.125Z"))
            .unwrap();
        assert!(store
            .tracker_notice_candidate(&task, &anchor, AGENT, ToldAs::Tracker)
            .unwrap()
            .is_none());
    }
}
