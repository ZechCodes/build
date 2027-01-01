//! The task tracker's persistence (spec: Tasks).
//!
//! Mutable snapshots carry the version read with their record. Timeline-only
//! bookkeeping can append independently of a task snapshot.
//!
//! Every write is one transaction, for the reason every other write here is:
//! a task and the events that explain it land together or not at all. A
//! timeline that says a task was moved by a task that did not move is worse
//! than either half missing.

use super::{Store, StoreError};

mod comment_readers;
pub(crate) use comment_readers::CommentReaders;
mod terminal_migration;
use crate::store::ReadTransaction;
use crate::tracker::{Actor, Assignee, Task, TaskComment, TaskEvent};
use crate::tracker::{TaskRowVersion, TaskState, TimelineEntry};
use rusqlite::{OptionalExtension, Transaction};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
pub(super) use terminal_migration::migrate as migrate_terminal_status;

/// The most task ids one timeline read binds. SQLite refuses a statement with
/// more parameters than its build allows (999 before 3.32), so a long list is
/// read in chunks well under any of them.
const TIMELINE_IDS_PER_READ: usize = 500;

/// What a list read narrows to, answered in SQL off the hoisted columns.
///
/// Only the two that are columns. An assignee and a label live inside the
/// record — hoisting a label list would mean a join table, which phase 1 does
/// not need — so those two filters are the caller's, applied to what this
/// answers.
#[derive(Debug, Default, Clone, Copy)]
pub struct TaskFilter<'a> {
    pub state: Option<TaskState>,
    /// A column slug, already normalized by the boundary that took it.
    pub status: Option<&'a str>,
}

/// The `meta` key under which this store keeps the key its list cursors are
/// made under (#85). A `proj-N` id is minted per boot and a repository path
/// can be tracked by two stores, so neither says which store a cursor came
/// from; this key does.
const LIST_KEY: &str = "tracker_list_key";

/// Set once [`Store::end_tracking_on_finished_tasks`] has run (#444).
const ENDED_TRACKING_KEY: &str = "tracker_tracking_ended_on_finished";

/// Set once [`Store::triage_parentless_into_later`] has run (#1217 S8).
const TRIAGED_KEY: &str = "tracker_triaged_parentless_into_later";

/// Set once [`Store::follow_work_for_the_user`] has run (#533).
const FOLLOWED_USER_WORK_KEY: &str = "tracker_followed_work_for_the_user";

/// Where a list read starts and how much of it to read: the tasks numbered
/// below `below`, at most `take` of them, out of at most `scan` rows read.
/// The default is the whole list.
#[derive(Debug, Default, Clone, Copy)]
pub struct TaskSeek {
    pub below: Option<u64>,
    pub take: Option<usize>,
    pub scan: Option<usize>,
}

/// One stretch of a list, newest first. `scanned_to` is set when the read
/// stopped at its `scan` bound with rows still below: the number of the last
/// row it read, which the next stretch starts below. What it kept may then
/// be short of `take`, or nothing.
#[derive(Debug, Default)]
pub struct TaskStretch {
    pub tasks: Vec<Task>,
    pub scanned_to: Option<u64>,
}

impl TaskFilter<'_> {
    /// The `WHERE` tail this filter adds, and the values it binds after the
    /// project key. Built together so a clause can never outnumber its binds.
    fn clause(&self) -> (String, Vec<String>) {
        let mut sql = String::new();
        let mut binds = Vec::new();
        if let Some(state) = self.state {
            binds.push(state.as_str().to_string());
            sql.push_str(&format!(" AND state = ?{}", binds.len() + 1));
        }
        if let Some(status) = self.status {
            binds.push(status.to_string());
            sql.push_str(&format!(" AND status = ?{}", binds.len() + 1));
        }
        (sql, binds)
    }
}

/// The list read's statement and what it binds: one project's tasks, those
/// `filter` narrows to and numbered below `below`, newest first (#85).
///
/// Every column it narrows by is an equality in front of `number` in one of
/// the list indexes (`schema.rs`), so SQLite seeks straight to the rows that
/// qualify and reads none it throws away: the scan bound in
/// `list_tracker_tasks_below` then bounds the whole read, not only the rows
/// it decodes.
pub(crate) fn stretch_query(
    project_path: &str,
    filter: TaskFilter<'_>,
    below: Option<u64>,
) -> (String, Vec<Box<dyn rusqlite::ToSql>>) {
    let (tail, binds) = filter.clause();
    let mut values: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(project_path.to_string())];
    values.extend(
        binds
            .into_iter()
            .map(|bind| Box::new(bind) as Box<dyn rusqlite::ToSql>),
    );
    let below = match below {
        Some(number) => {
            values.push(Box::new(i64::try_from(number).unwrap_or(i64::MAX)));
            format!(" AND number < ?{}", values.len())
        }
        None => String::new(),
    };
    let sql = format!(
        "SELECT id, number, record, row_version FROM tracker_tasks WHERE project_key = ?1{tail}{below} \
         ORDER BY number DESC"
    );
    (sql, values)
}

impl Store {
    /// File a new task, minting its per-project number inside the same
    /// transaction as the insert, and write the events that explain it.
    ///
    /// The number is `MAX(number) + 1` over tasks and durable PR reservations
    /// under the `IMMEDIATE`
    /// transaction every store write already takes, so two writers cannot read
    /// the same maximum; the unique index is the backstop if one ever does.
    /// Answers the task as it was stored — the draft handed in carries no
    /// number to be trusted.
    pub fn create_tracker_task(
        &self,
        draft: Task,
        events: &[TaskEvent],
    ) -> Result<Task, StoreError> {
        self.in_waiting_on_transaction(|tx| {
            let number = next_task_number(tx, &draft.project_path)?;
            let task = canonical_task_status(&Task { number, ..draft }).into_owned();
            write_tracker_task(tx, &task)?;
            append_activity(tx, &[], events)?;
            require_tracker_task(tx, &task.id)
        })
    }

    /// Build a pre-existing task corpus while publishing its projections once.
    #[cfg(any(test, feature = "testing"))]
    pub fn seed_tracker_tasks_for_test(
        &self,
        drafts: impl IntoIterator<Item = Task>,
    ) -> Result<Vec<Task>, StoreError> {
        self.in_waiting_on_transaction(|tx| {
            drafts
                .into_iter()
                .map(|draft| {
                    let number = next_task_number(tx, &draft.project_path)?;
                    let task = Task { number, ..draft };
                    write_tracker_task(tx, &task)?;
                    require_tracker_task(tx, &task.id)
                })
                .collect()
        })
    }

    /// Write a task back, with whatever it said and whatever happened to it
    /// in the same breath.
    ///
    /// One method rather than three, because every mutating verb is this shape:
    /// the record moved, and the timeline has to say why. Passing empty slices
    /// is a plain save.
    pub fn save_tracker_task_activity(
        &self,
        task: &Task,
        comments: &[TaskComment],
        events: &[TaskEvent],
    ) -> Result<(), StoreError> {
        self.in_waiting_on_transaction(|tx| {
            if comments.is_empty() && events.is_empty() {
                check_task_row_version(tx, task)?;
                return write_tracker_task(tx, task);
            }
            let actor = comments
                .first()
                .map(|comment| &comment.author)
                .or_else(|| events.first().map(|event| &event.actor))
                .unwrap_or(&crate::tracker::Actor::User);
            super::reviews::lifecycle::save_activity_in_tx(
                tx,
                task,
                comments,
                events,
                actor,
                None,
                &task.updated_at,
            )
            .map(|_| ())
        })
    }

    /// Save the user's placement without preparing activity, updating the
    /// timestamp or delivering a notice. Capture the same version for the board.
    pub(crate) fn save_task_inbox_pin(
        &self,
        mut task: Task,
        pinned: bool,
    ) -> Result<super::TrackerTaskPublication, StoreError> {
        self.in_waiting_on_transaction(|tx| {
            check_task_row_version(tx, &task)?;
            if task.inbox_pinned_at.is_some() != pinned {
                task.inbox_pinned_at = pinned.then(super::inbox_pin_time);
                write_tracker_task(tx, &task)?;
            }
            let saved = require_tracker_task(tx, &task.id)?;
            Ok(super::TrackerTaskPublication {
                current: ReadTransaction::new(tx).tracker_task_observation(saved)?,
                related: Vec::new(),
                stall_cleared_ancestors: Vec::new(),
            })
        })
    }

    /// Append quiet bookkeeping without resaving the task or moving it on the board.
    pub fn append_tracker_task_event(&self, event: &TaskEvent) -> Result<(), StoreError> {
        self.append_tracker_task_events(std::slice::from_ref(event))
    }

    pub(crate) fn append_tracker_task_events(
        &self,
        events: &[TaskEvent],
    ) -> Result<(), StoreError> {
        self.in_waiting_on_transaction(|tx| {
            for event in events {
                if task_row_version(tx, &event.task_id)?.is_none() {
                    return Err(StoreError::ReviewTaskNotFound {
                        task_id: event.task_id.clone(),
                    });
                }
                append_event(tx, event)?;
            }
            Ok(())
        })
    }

    /// Take the trackers off every task that finished before tracking ended
    /// with the work (#444), once per store: an `untracked` event each, by
    /// Build, `by: "finished"`. Run at boot; the marker in `meta` makes every
    /// later run a no-op, so a finished task an agent tracks on purpose after
    /// this keeps its tracker. Answers how many tasks it changed.
    ///
    /// `updated_at` stays where it was: this is bookkeeping, not a change to
    /// the task, and must not reorder anybody's list.
    pub fn end_tracking_on_finished_tasks(&self) -> Result<usize, StoreError> {
        self.once_per_store(ENDED_TRACKING_KEY, |tx, now| {
            let tasks = finished_tracked_tasks(tx)?;
            for mut task in tasks.iter().cloned() {
                let events = task.end_tracking(now);
                write_tracker_task(tx, &task)?;
                append_activity(tx, &[], &events)?;
            }
            Ok(tasks.len())
        })
    }

    /// Move every open parentless task an agent other than the project's
    /// coordinator filed, that nobody is waiting on, into Later (#1217 S8,
    /// Sub-tasks Plan 3.8.3): what filing does for such a task now, done once
    /// for the ones filed before it did. Each gets `later` and one `placed`
    /// event, by Build, `by: "triage"`, so Promote undoes it. Run at boot;
    /// the marker in `meta` makes every later run a no-op, so a task an agent
    /// files top-level on purpose afterwards stays there.
    ///
    /// "Backlog" is not in progress or in review and with no unfinished
    /// sub-task. "Nobody is waiting on" is the user not holding or watching
    /// it and no unread ask on it (`attention_asked`, the fact a parent's `asks_open`
    /// counts). The coordinator is known from the stored pins and from the
    /// identity the task recorded, so this needs nothing from the app.
    ///
    /// `updated_at` stays where it was, as for the pass above.
    pub fn triage_parentless_into_later(&self) -> Result<usize, StoreError> {
        self.once_per_store(TRIAGED_KEY, |tx, now| {
            let tasks = stray_agent_filings(tx)?;
            for mut task in tasks.iter().cloned() {
                let event = task.triage_into_later(now);
                write_tracker_task(tx, &task)?;
                append_activity(tx, &[], &[event])?;
            }
            Ok(tasks.len())
        })
    }

    /// Follow the unfinished work the user was given before an assignment did
    /// that itself (#533), with the same exception for a level they picked. An
    /// assignment they have not read comes up unread, because the ask Build
    /// used to raise about it is gone. Run at boot, once per store.
    ///
    /// An unwatch from before levels is written down as their pick first, on
    /// every task, so a later assignment leaves those alone as well (#559).
    ///
    /// `updated_at` stays where it was, as for the passes above.
    pub fn follow_work_for_the_user(&self) -> Result<usize, StoreError> {
        self.once_per_store(FOLLOWED_USER_WORK_KEY, |tx, now| {
            for mut task in unwatched_by_the_user(tx)? {
                if task.keep_unwatched_by_the_user() {
                    write_tracker_task(tx, &task)?;
                }
            }
            let tasks = unfollowed_work_for_the_user(tx)?;
            for mut task in tasks.iter().cloned() {
                let mut events: Vec<_> = task.follow_work_for_the_user(now).into_iter().collect();
                match last_assigned(tx, &task.id)? {
                    Some(assigned) => {
                        task.watch_started_after = entry_before(tx, &task.id, &assigned)?;
                    }
                    // A review opened for the user recorded no assignment.
                    None => events.push(TaskEvent::assigned(
                        &task.id,
                        &Actor::Build,
                        &Assignee::User,
                        now,
                    )),
                }
                write_tracker_task(tx, &task)?;
                append_activity(tx, &[], &events)?;
            }
            Ok(tasks.len())
        })
    }

    /// Run `pass` once per store, in one transaction with the `meta` marker
    /// `key` that records it ran; every later call answers 0.
    fn once_per_store(
        &self,
        key: &str,
        pass: impl FnOnce(&Transaction, &str) -> Result<usize, StoreError>,
    ) -> Result<usize, StoreError> {
        self.in_waiting_on_transaction(|tx| {
            let ran: Option<String> = tx
                .query_row("SELECT value FROM meta WHERE key = ?1", [key], |row| {
                    row.get(0)
                })
                .optional()?;
            if ran.is_some() {
                return Ok(0);
            }
            let now = super::now_rfc3339();
            let changed = pass(tx, &now)?;
            tx.execute(
                "INSERT INTO meta (key, value) VALUES (?1, ?2)",
                rusqlite::params![key, now],
            )?;
            Ok(changed)
        })
    }

    /// Test-only: forget that the boot pass ran, so a test can stage the
    /// shape it found and run it again.
    #[cfg(test)]
    pub fn forget_ended_tracking(&self) {
        self.connection()
            .execute("DELETE FROM meta WHERE key = ?1", [ENDED_TRACKING_KEY])
            .expect("the marker is cleared");
    }

    /// Test-only: forget that the triage ran, as for the pass above.
    #[cfg(test)]
    pub fn forget_triage(&self) {
        self.connection()
            .execute("DELETE FROM meta WHERE key = ?1", [TRIAGED_KEY])
            .expect("the marker is cleared");
    }

    /// Test-only: forget that work given to the user was followed, as above.
    #[cfg(test)]
    pub fn forget_followed_user_work(&self) {
        self.connection()
            .execute("DELETE FROM meta WHERE key = ?1", [FOLLOWED_USER_WORK_KEY])
            .expect("the marker is cleared");
    }

    /// Test-only: set whether a task has an unread ask apart from the watch
    /// or assignment that carries one in practice, so each of the triage's
    /// checks can be held on its own.
    #[cfg(test)]
    pub fn set_asked_for_test(&self, task_id: &str, asked: bool) {
        let changed = self
            .connection()
            .execute(
                "UPDATE tracker_task_query_facts SET attention_asked = ?2 WHERE task_id = ?1",
                rusqlite::params![task_id, asked],
            )
            .expect("the fact is written");
        assert_eq!(changed, 1, "the task has query facts");
    }

    /// Migrate read-time identity and completion metadata without overwriting
    /// concurrent task lifecycle writes.
    pub fn backfill_tracker_task(&self, task: &Task) -> Result<Task, StoreError> {
        self.in_waiting_on_transaction(|tx| {
            let mut current = require_tracker_task(tx, &task.id)?;
            current.identities.extend(task.identities.clone());
            if current.status == crate::tracker::DONE_STATUS && current.done_at.is_none() {
                current.done_at = task.done_at.clone();
            }
            write_tracker_task(tx, &current)?;
            require_tracker_task(tx, &task.id)
        })
    }

    /// One task, or `None` for an id nothing answers to.
    pub fn load_tracker_task(&self, task_id: &str) -> Result<Option<Task>, StoreError> {
        self.with_read(|read| read.load_tracker_task(task_id))?
    }

    pub fn load_tracker_task_bounded(&self, task_id: &str) -> Result<Option<Task>, StoreError> {
        self.with_read(|read| read.load_tracker_task_bounded(task_id))?
    }

    /// Boot-owned admission projection, before AppState is shared. Task keys
    /// cannot move between projects; live publications append new identities.
    pub(crate) fn task_admission_snapshot(
        &self,
    ) -> Result<imbl::HashMap<String, String>, StoreError> {
        self.with_read(|read| {
            let connection = read.connection();
            let mut statement = connection.prepare("SELECT id,project_key FROM tracker_tasks")?;
            let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
            Ok(rows.collect::<Result<_, _>>()?)
        })?
    }

    pub fn task_project_authority(
        &self,
        task_id: &str,
    ) -> Result<Option<(String, Option<String>)>, StoreError> {
        self.with_read(|read| {
            #[cfg(test)]
            self.task_authority_queries
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            read.task_project_authority(task_id)
        })?
    }

    pub fn tracker_project_counts(&self, project_key: &str) -> Result<(u64, u64), StoreError> {
        self.with_read(|read| read.tracker_project_counts(project_key))?
    }

    /// One project's tasks, newest first, in descending number order.
    pub fn list_tracker_tasks(
        &self,
        project_path: &str,
        filter: TaskFilter<'_>,
    ) -> Result<Vec<Task>, StoreError> {
        self.with_read(|read| read.list_tracker_tasks(project_path, filter))?
    }

    /// Read the original records linking a quiet workspace. Legacy links
    /// and titles are neither capped nor dependent on a derived projection.
    pub(crate) fn workspace_digest_tasks(
        &self,
        project: &str,
        workspace_ids: &[&str],
    ) -> Result<Vec<Task>, StoreError> {
        let ids = serde_json::to_string(workspace_ids).expect("workspace ids serialize");
        self.with_read(|read| {
            let mut statement = read.connection().prepare_cached(
                "SELECT id, record, row_version FROM tracker_tasks
                 WHERE project_key = ?1
                   AND (EXISTS (
                            SELECT 1 FROM json_each(record, '$.links.workspace_ids') AS link
                            WHERE link.value IN (SELECT value FROM json_each(?2))
                        )
                        OR json_type(record, '$.links.workspace_ids') <> 'array')
                 ORDER BY number DESC",
            )?;
            let mut rows = statement.query(rusqlite::params![project, ids])?;
            let mut tasks = Vec::new();
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                let raw: String = row.get(1)?;
                tasks.push(decode_task(&raw, &id, row.get(2)?)?);
            }
            Ok(tasks)
        })?
    }

    /// One stretch of a project's list, newest first: the tasks numbered
    /// below `seek.below` that `keep` keeps, no more than `seek.take` of them,
    /// out of no more than `seek.scan` rows read (#85).
    ///
    /// Read down the `(project, number)` index and stopped as soon as the
    /// stretch is full or the scan bound is reached, so a page costs the rows
    /// it answers and a bounded number `keep` passed over on the way, never
    /// the whole project: a label nobody carries costs one bound's worth of
    /// rows, not every task. `keep` is the caller's half of the filter — an
    /// assignee, a label — applied here so the stretch counts only what it
    /// keeps.
    pub fn list_tracker_tasks_below(
        &self,
        project_path: &str,
        filter: TaskFilter<'_>,
        seek: TaskSeek,
        keep: impl FnMut(&Task) -> bool,
    ) -> Result<TaskStretch, StoreError> {
        self.with_read(|read| read.list_tracker_tasks_below(project_path, filter, seek, keep))?
    }

    /// The saved target participates in filtering before the bounded page is
    /// counted. Read it through this same connection rather than relocking
    /// the store from a callback, and never load tasks outside the scan bound.
    pub fn list_tracker_tasks_with_assignment_below(
        &self,
        project_path: &str,
        filter: TaskFilter<'_>,
        seek: TaskSeek,
        keep: impl FnMut(&Task, Option<&serde_json::Value>) -> bool,
    ) -> Result<TaskStretch, StoreError> {
        self.with_read(|read| {
            read.list_tracker_tasks_with_assignment_below(project_path, filter, seek, keep)
        })?
    }

    /// The key this store's list cursors are made under, minted at startup
    /// and kept for the life of the store (#85).
    pub fn tracker_list_key(&self) -> Result<String, StoreError> {
        self.with_read(|read| read.tracker_list_key())?
    }

    /// One comment by its id, and the task it is on.
    ///
    /// A read of its own because a notice names one comment: an agent told
    /// "new comment tc-… on #53" that had to load the whole timeline to find
    /// it would be paying for the thing the notice exists to avoid.
    pub fn load_tracker_comment(
        &self,
        comment_id: &str,
    ) -> Result<Option<TaskComment>, StoreError> {
        self.with_read(|read| read.load_tracker_comment(comment_id))?
    }

    /// One task's comments and events as a single ascending timeline.
    ///
    /// Merged here rather than by the caller because the ordering rule is a
    /// property of the record — when it happened, then the id, which is
    /// time-ordered itself so two things stamped in the same second still have
    /// one order every reader agrees on.
    pub fn load_tracker_timeline(&self, task_id: &str) -> Result<Vec<TimelineEntry>, StoreError> {
        self.with_read(|read| read.load_tracker_timeline(task_id))?
    }

    /// Many tasks' timelines, each exactly what [`Store::load_tracker_timeline`]
    /// answers for it, in two reads per [`TIMELINE_IDS_PER_READ`] tasks rather
    /// than two per task.
    ///
    /// What a list reads: a timeline read per listed task held the app lock
    /// for as long as the project's history was long (#128). Every id asked
    /// for has an entry, empty when nothing answers to it.
    pub fn load_tracker_timelines(
        &self,
        task_ids: &[String],
    ) -> Result<HashMap<String, Vec<TimelineEntry>>, StoreError> {
        self.with_read(|read| read.load_tracker_timelines(task_ids))?
    }

    /// Pure pin planning is allowed in this transaction; releases run only
    /// after its history/phase/receipt commit. No external effect can roll back.
    #[cfg(test)]
    pub(crate) fn delete_tracker_tasks_of_project(
        &self,
        project_path: &str,
        validate: impl Fn(&crate::reviews::records::Review) -> Result<(), StoreError>,
    ) -> Result<(), StoreError> {
        self.delete_tracker_tasks_with_checkpoint(
            project_path,
            |review| {
                validate(review)?;
                Ok(crate::reviews::history_pins::HistoryPins::default())
            },
            None,
        )
        .map(|_| ())
    }

    pub(crate) fn delete_tracker_tasks_with_checkpoint(
        &self,
        project_path: &str,
        plan_pins: impl Fn(
            &crate::reviews::records::Review,
        ) -> Result<crate::reviews::history_pins::HistoryPins, StoreError>,
        deletion: Option<&super::ProjectDeletion>,
    ) -> Result<Vec<crate::reviews::history_pins::HistoryPins>, StoreError> {
        let (pins, retired) = self.in_waiting_on_transaction_with_durability(true, |tx| {
            if let Some(deletion)=deletion {
                super::mutations::project_deletion::verify_history(tx,deletion)?;
                super::task_secret_receipts::retire_project_in(tx, &deletion.plan.project_id)?;
            }
            if let Some(deletion) = deletion.filter(|d| !d.plan.delete_tasks) {
                super::delivery_intents::cancel_project(tx, project_path)?;
                super::mutations::project_deletion::checkpoint(tx, deletion)?;
                return Ok((Vec::new(), Vec::new()));
            }
            // Capture endpoints before FK cascades remove their edge rows.
            let deleted = tx.prepare("SELECT id FROM tracker_tasks WHERE project_key=?1")?
                .query_map([project_path], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            let neighbors = tx.prepare("SELECT task_id FROM tracker_task_dependencies WHERE waiting_on_task_id IN
                    (SELECT id FROM tracker_tasks WHERE project_key=?1)
                UNION SELECT waiting_on_task_id FROM tracker_task_dependencies WHERE task_id IN
                    (SELECT id FROM tracker_tasks WHERE project_key=?1)")?
                .query_map([project_path], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            if super::mutations::project_deletion::review_recovery_pending(tx, project_path)? {
                return Err(StoreError::ReviewPullRequestInvalid(
                    "recover unfinished PR openings, running merges and pending sync captures before deleting project history"
                        .into(),
                ));
            }
            let mut pins = Vec::new();
            for review in super::reviews::load_reviews_of_project(tx, project_path)? {
                pins.push(plan_pins(&review)?);
                super::reviews::clear_tracking_expectations(tx, &review.task_id)?;
            }
            let retired = super::secrets::retire_project_task_bindings_in(tx, project_path)
                .map_err(super::secrets::store_error)?;
            for table in [
                "tracker_comments",
                "tracker_events",
                "review_snapshots",
                "review_revision_dispatches",
                "review_verdict_deliveries",
                "review_actions",
                "review_branch_bindings",
                "review_sync_observations",
                "review_workspace_claims",
                "review_merge_intents",
                "reviews",
            ] {
                tx.execute(
                    &format!(
                        "DELETE FROM {table} WHERE task_id IN \
                         (SELECT id FROM tracker_tasks WHERE project_key = ?1)"
                    ),
                    [project_path],
                )?;
            }
            // Cancelled openings have no tracker task. Once their Git cleanup
            // is verified, their remaining journals can be deleted by project.
            tx.execute("DELETE FROM review_branch_bindings WHERE task_id IN (SELECT task_id FROM review_openings WHERE project_key = ?1)", [project_path])?;
            for table in ["review_workspace_claims", "review_openings", "review_merge_intents"] {
                tx.execute(&format!("DELETE FROM {table} WHERE project_key = ?1"), [project_path])?;
            }
            super::delivery_intents::cancel_project(tx, project_path)?;
            tx.execute(
                "DELETE FROM tracker_tasks WHERE project_key = ?1",
                [project_path],
            )?;
            for id in deleted {
                super::task_summaries::task_remove(tx, &id)?;
            }
            for id in neighbors {
                super::task_summaries::dependency_refresh(tx, &id)?;
            }
            if let Some(deletion) = deletion {
                let mut deletion = deletion.clone();
                deletion.pending_pins = pins.clone();
                super::mutations::project_deletion::checkpoint(tx, &deletion)?;
            }
            Ok((pins, retired))
        })?;
        self.writer.finish_task_secret_retirements(&retired);
        Ok(pins)
    }
}

/// The next number this project hands out. Read inside the caller's write
/// transaction, never before it.
pub(super) fn next_task_number(tx: &Transaction, project_path: &str) -> Result<u64, StoreError> {
    let highest: i64 = tx.query_row(
        "SELECT MAX(number) FROM (
             SELECT COALESCE(MAX(number), 0) AS number FROM tracker_tasks WHERE project_key = ?1
             UNION ALL SELECT COALESCE(MAX(number), 0) FROM review_openings WHERE project_key = ?1
         )",
        [project_path],
        |row| row.get(0),
    )?;
    Ok(highest as u64 + 1)
}

/// Every task that is Done or closed and still has somebody tracking it.
fn finished_tracked_tasks(tx: &Transaction) -> Result<Vec<Task>, StoreError> {
    let mut statement = tx.prepare(
        "SELECT id, record FROM tracker_tasks \
         WHERE (state = 'closed' OR status = ?1) \
         AND json_array_length(record, '$.trackers') > 0",
    )?;
    let rows = statement.query_map([crate::tracker::DONE_STATUS], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    rows.map(|row| {
        let (id, raw) = row?;
        decode(&raw, "tracker_tasks", &id)
    })
    .collect()
}

/// The unwatched tasks whose latest `watched` or `unwatched` entry is the user
/// unwatching them.
fn unwatched_by_the_user(tx: &Transaction) -> Result<Vec<Task>, StoreError> {
    let mut statement = tx.prepare(
        "SELECT id, record FROM tracker_tasks AS task \
         WHERE json_extract(record, '$.watched') IS NOT 1 \
         AND (SELECT json_extract(record, '$.kind') || ' by ' || json_extract(record, '$.actor.kind') \
             FROM tracker_events WHERE task_id = task.id \
             AND json_extract(record, '$.kind') IN ('watched', 'unwatched') \
             ORDER BY id DESC LIMIT 1) = 'unwatched by user'",
    )?;
    let rows = statement.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    rows.map(|row| {
        let (id, raw) = row?;
        decode(&raw, "tracker_tasks", &id)
    })
    .collect()
}

/// The tasks [`Store::follow_work_for_the_user`] moves.
fn unfollowed_work_for_the_user(tx: &Transaction) -> Result<Vec<Task>, StoreError> {
    let mut statement = tx.prepare(
        "SELECT id, record FROM tracker_tasks \
         WHERE state = 'open' AND status <> ?1 \
         AND json_extract(record, '$.assignee.kind') = 'user'",
    )?;
    let rows = statement.query_map([crate::tracker::DONE_STATUS], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut tasks = Vec::new();
    for row in rows {
        let (id, raw) = row?;
        let task: Task = decode(&raw, "tracker_tasks", &id)?;
        if task.is_unfollowed_work_for_the_user() {
            tasks.push(task);
        }
    }
    Ok(tasks)
}

/// The newest `assigned` entry on a task's timeline.
fn last_assigned(tx: &Transaction, task_id: &str) -> Result<Option<String>, StoreError> {
    Ok(tx.query_row(
        "SELECT MAX(id) FROM tracker_events \
         WHERE task_id = ?1 AND json_extract(record, '$.kind') = 'assigned'",
        [task_id],
        |row| row.get(0),
    )?)
}

/// The newest entry older than `entry_id`, compared as
/// [`crate::tracker::summary::when`] does: without the kind in front.
fn entry_before(
    tx: &Transaction,
    task_id: &str,
    entry_id: &str,
) -> Result<Option<String>, StoreError> {
    let found = tx.query_row(
        "SELECT id FROM (SELECT id FROM tracker_events WHERE task_id = ?1 \
             UNION ALL SELECT id FROM tracker_comments WHERE task_id = ?1) \
         WHERE substr(id, instr(id, '-') + 1) < ?2 \
         ORDER BY substr(id, instr(id, '-') + 1) DESC LIMIT 1",
        [task_id, crate::tracker::summary::when(entry_id)],
        |row| row.get(0),
    );
    Ok(found.optional()?)
}

/// The tasks [`Store::triage_parentless_into_later`] moves: open ones with
/// no unread ask and no unfinished sub-task, kept when
/// [`Task::is_stray_agent_filing`] says so.
fn stray_agent_filings(tx: &Transaction) -> Result<Vec<Task>, StoreError> {
    let coordinators = pinned_coordinators(tx)?;
    let parents = parents_of_unfinished_tasks(tx)?;
    let mut statement = tx.prepare(
        "SELECT id, record FROM tracker_tasks t \
         WHERE state = 'open' AND status <> ?1 \
         AND NOT EXISTS (SELECT 1 FROM tracker_task_query_facts f \
             WHERE f.task_id = t.id AND f.attention_asked = 1)",
    )?;
    let rows = statement.query_map([crate::tracker::DONE_STATUS], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut tasks = Vec::new();
    for row in rows {
        let (id, raw) = row?;
        let task: Task = decode(&raw, "tracker_tasks", &id)?;
        if !parents.contains(&task.id)
            && task.is_stray_agent_filing(|agent| coordinators.contains(agent))
        {
            tasks.push(task);
        }
    }
    Ok(tasks)
}

/// The parents of every unfinished task: a parent with open sub-tasks is
/// work under way, not backlog.
fn parents_of_unfinished_tasks(tx: &Transaction) -> Result<HashSet<String>, StoreError> {
    let mut statement = tx.prepare(
        "SELECT DISTINCT json_extract(record, '$.links.parent_task_id') FROM tracker_tasks \
         WHERE state = 'open' AND status <> ?1 \
         AND json_extract(record, '$.links.parent_task_id') IS NOT NULL",
    )?;
    let parents =
        statement.query_map([crate::tracker::DONE_STATUS], |row| row.get::<_, String>(0))?;
    Ok(parents.collect::<Result<_, _>>()?)
}

/// Every project's pinned coordinator, by agent id, from the stored owners.
fn pinned_coordinators(tx: &Transaction) -> Result<HashSet<String>, StoreError> {
    let mut statement = tx.prepare(
        "SELECT json_extract(record, '$.pinned_agent_id') FROM implementations \
         WHERE json_extract(record, '$.pinned_agent_id') IS NOT NULL",
    )?;
    let pins = statement.query_map([], |row| row.get::<_, String>(0))?;
    Ok(pins.collect::<Result<_, _>>()?)
}

const INSERT_TASK: &str = "INSERT INTO tracker_tasks
    (id, project_key, number, state, status, created_at, updated_at, record)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)";
const UPDATE_TASK: &str = "UPDATE tracker_tasks SET
    project_key = ?2, number = ?3, state = ?4, status = ?5,
    created_at = ?6, updated_at = ?7, record = ?8
    WHERE id = ?1 AND (project_key IS NOT ?2 OR number IS NOT ?3 OR state IS NOT ?4
        OR status IS NOT ?5 OR created_at IS NOT ?6 OR updated_at IS NOT ?7 OR record IS NOT ?8)";
const APPEND_COMMENT: &str =
    "INSERT OR IGNORE INTO tracker_comments (id, task_id, created_at, record)
    VALUES (?1, ?2, ?3, ?4)";
const APPEND_EVENT: &str = "INSERT OR IGNORE INTO tracker_events (id, task_id, at, record)
    VALUES (?1, ?2, ?3, ?4)";

fn canonical_task_status(task: &Task) -> std::borrow::Cow<'_, Task> {
    use crate::tracker::{CLOSED_STATUS, DONE_STATUS};
    let mut task = std::borrow::Cow::Borrowed(task);
    match task.terminal_status() {
        Some(DONE_STATUS) if task.state != TaskState::Open || task.closed_at.is_some() => {
            task.to_mut().state = TaskState::Open;
            task.to_mut().closed_at = None;
        }
        Some(CLOSED_STATUS)
            if task.status != CLOSED_STATUS
                || task.state != TaskState::Closed
                || task.done_at.is_some()
                || task.closed_at.is_none() =>
        {
            let at = task.closed_at.as_ref().unwrap_or(&task.updated_at).clone();
            task.to_mut().set_status(CLOSED_STATUS, &at);
        }
        _ => {}
    }
    task
}

fn reconcile_ask_attention(
    tx: &Transaction<'_>,
    before: Option<&Task>,
    after: &mut std::borrow::Cow<'_, Task>,
) -> Result<(), StoreError> {
    let Some(before) = before else { return Ok(()) };
    let floor = if before.is_finished() && !after.is_finished() {
        super::tracker_asks::latest_transient_mention(tx, &after.id)?
    } else {
        before.ask_attention_after.clone()
    };
    if after.ask_attention_after != floor {
        after.to_mut().ask_attention_after = floor;
    }
    Ok(())
}

pub(super) fn require_tracker_task(tx: &Transaction, task_id: &str) -> Result<Task, StoreError> {
    ReadTransaction::new(tx)
        .load_tracker_task(task_id)?
        .ok_or_else(|| StoreError::ReviewTaskNotFound {
            task_id: task_id.into(),
        })
}

fn task_row_version(tx: &Transaction, task_id: &str) -> Result<Option<TaskRowVersion>, StoreError> {
    Ok(tx
        .prepare_cached("SELECT row_version FROM tracker_tasks WHERE id=?1")?
        .query_row([task_id], |row| row.get(0).map(TaskRowVersion))
        .optional()?)
}

pub(super) fn check_task_row_version(tx: &Transaction, task: &Task) -> Result<(), StoreError> {
    match task_row_version(tx, &task.id)? {
        Some(version) if Some(version) == task.row_version => Ok(()),
        Some(_) => Err(StoreError::TaskRowChanged {
            task_id: task.id.clone(),
        }),
        None => Err(StoreError::ReviewTaskNotFound {
            task_id: task.id.clone(),
        }),
    }
}

/// Apply a draft, a transaction-local edit, or an edit whose snapshot was
/// checked earlier in this immediate writer transaction.
pub(super) fn write_tracker_task(tx: &Transaction, task: &Task) -> Result<(), StoreError> {
    let mut normalized = canonical_task_status(task);
    let task = normalized.as_ref();
    super::waiting_on::note_task_write(tx, task)?;
    super::delivery_intents::note_task_write(tx, task)?;
    let before: Option<Task> = tx
        .prepare_cached("SELECT record FROM tracker_tasks WHERE id=?1")?
        .query_row([&task.id], |row| row.get::<_, String>(0))
        .optional()?
        .map(|raw| decode(&raw, "tracker_tasks", &task.id))
        .transpose()?;
    reconcile_ask_attention(tx, before.as_ref(), &mut normalized)?;
    let task = normalized.as_ref();
    // Only the stall transition owns this marker. A prepared task write can
    // have read the record before a background sweep or a descendant's comment.
    let mut preserved;
    let task = match &before {
        Some(current) if current.stalled != task.stalled => {
            preserved = task.clone();
            preserved.stalled.clone_from(&current.stalled);
            if crate::session_summary::message_millis(&preserved.updated_at)
                < crate::session_summary::message_millis(&current.updated_at)
            {
                preserved.updated_at.clone_from(&current.updated_at);
            }
            &preserved
        }
        _ => task,
    };
    let record = serde_json::to_string(task).expect("a task always serializes");
    let fields = rusqlite::params![
        task.id,
        task.project_path,
        task.number as i64,
        task.state.as_str(),
        task.status,
        task.created_at,
        task.updated_at,
        record,
    ];
    // An activity append often carries the same task. Compare once before an
    // UPDATE materializes OLD and runs its programs; retain that statement in
    // the bounded cache without compiling the INSERT branch on every reopen.
    let updated = tx.prepare_cached(UPDATE_TASK)?.execute(fields)?;
    if updated == 0 && before.is_none() {
        // UPDATE has already acquired the transaction's write lock, so a raw
        // second writer cannot insert this id between the check and INSERT.
        tx.prepare_cached(INSERT_TASK)?.execute(fields)?;
    }
    if updated != 0 || before.is_none() {
        super::sync::touch_task(
            tx,
            &task.id,
            sync_visible_task_changed(before.as_ref(), task),
        )?;
        super::task_summaries::task_written(tx, task)?;
        super::subtask_events::note_child_write(tx, before.as_ref(), task)?;
        note_dependency_custody(tx, before.as_ref(), task)?;
        let after = (task.state.as_str(), task.status.as_str());
        if before
            .as_ref()
            .map(|task| (task.state.as_str(), task.status.as_str()))
            != Some(after)
        {
            super::task_summaries::task_dependents_refresh(tx, &task.id)?;
            super::task_summaries::task_prerequisites_refresh(tx, &task.id)?;
        }
    }
    Ok(())
}

pub(super) fn decode_task(raw: &str, id: &str, version: i64) -> Result<Task, StoreError> {
    let mut task: Task = decode(raw, "tracker_tasks", id)?;
    task.row_version = Some(TaskRowVersion(version));
    Ok(task)
}

fn note_dependency_custody(
    tx: &Transaction,
    before: Option<&Task>,
    task: &Task,
) -> Result<(), StoreError> {
    let Some(before) = before else { return Ok(()) };
    if before.assignee != task.assignee {
        super::waiting_on::note_assignment_change(tx, &task.id, &task.updated_at)?;
    }
    if before.state != task.state
        || before.status != task.status
        || before.links.parent_task_id != task.links.parent_task_id
    {
        super::waiting_on::note_review_change(tx, &task.id, &task.updated_at)?;
    }
    if before.links.parent_task_id != task.links.parent_task_id {
        if let Some(parent) = &before.links.parent_task_id {
            super::waiting_on::note_assignment_change(tx, parent, &task.updated_at)?;
        }
    }
    Ok(())
}

/// Availability is a process-lifetime observation retained for legacy task
/// readers. It must not force a durable sync invalidation by itself.
fn sync_visible_task_changed(before: Option<&Task>, after: &Task) -> bool {
    let Some(before) = before else {
        return true;
    };
    let mut before = before.clone();
    let mut after = after.clone();
    after.row_version = before.row_version;
    for identity in before.identities.values_mut() {
        identity.available = false;
    }
    for identity in after.identities.values_mut() {
        identity.available = false;
    }
    before != after
}

/// Append what was said and what happened. Both are inserts that ignore a
/// repeat of the same id: an append is idempotent, so a retry of a write whose
/// answer was lost adds nothing a second time.
pub(super) fn append_activity(
    tx: &Transaction,
    comments: &[TaskComment],
    events: &[TaskEvent],
) -> Result<(), StoreError> {
    append_activity_with_dependency_causes(tx, comments, events, true, None)
}

pub(super) fn append_activity_with_dependency_causes(
    tx: &Transaction,
    comments: &[TaskComment],
    events: &[TaskEvent],
    readiness_changed: bool,
    coordinator: Option<&(String, String)>,
) -> Result<(), StoreError> {
    let mut audience = comment_readers::Audience::default();
    let mut stall_activity = super::task_stalls::TaskStallTouches::default();
    for comment in comments {
        let inserted = tx
            .prepare_cached(APPEND_COMMENT)?
            .execute(rusqlite::params![
                comment.id,
                comment.task_id,
                comment.created_at,
                serde_json::to_string(comment).expect("a comment always serializes"),
            ])?;
        if inserted != 0 {
            audience.capture(tx, comment, coordinator)?;
            super::alerts::comment_inserted(tx, comment)?;
            if comment.opinion.is_some() {
                super::waiting_on::note_review_change(tx, &comment.task_id, &comment.created_at)?;
            }
            stall_activity.comment(comment);
            super::task_summaries::history_append(
                tx,
                super::task_summaries::HistoryKind::Comment,
                &comment.task_id,
                &comment.id,
            )?;
        }
    }
    for event in events {
        if append_event(tx, event)? {
            stall_activity.event(event);
        }
    }
    if readiness_changed {
        super::waiting_on::note_activity(tx, events)?;
    }
    super::delivery_intents::note_activity(tx, events)?;
    stall_activity.clear(tx)
}

fn append_event(tx: &Transaction, event: &TaskEvent) -> Result<bool, StoreError> {
    let inserted = tx.prepare_cached(APPEND_EVENT)?.execute(rusqlite::params![
        event.id,
        event.task_id,
        event.at,
        serde_json::to_string(event).expect("an event always serializes"),
    ])?;
    if inserted == 0 {
        return Ok(false);
    }
    super::task_summaries::history_append(
        tx,
        super::task_summaries::HistoryKind::Event,
        &event.task_id,
        &event.id,
    )?;
    Ok(true)
}

/// Every record of one task's from one table, in the table's own order.
fn read_records<T: serde::de::DeserializeOwned>(
    conn: &rusqlite::Connection,
    sql: &str,
    task_id: &str,
    table: &str,
) -> Result<Vec<T>, StoreError> {
    let mut statement = conn.prepare(sql)?;
    let rows: Vec<(String, String)> = statement
        .query_map([task_id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;
    drop(statement);
    rows.into_iter()
        .map(|(id, raw)| decode(&raw, table, &id))
        .collect()
}

/// Every record of several tasks' from one table, each with the task it is
/// on, in the table's own order.
fn read_records_of_tasks<T: serde::de::DeserializeOwned>(
    conn: &rusqlite::Connection,
    table: &str,
    task_ids: &[&str],
) -> Result<Vec<(String, T)>, StoreError> {
    let marks = vec!["?"; task_ids.len()].join(", ");
    let sql = format!("SELECT task_id, id, record FROM {table} WHERE task_id IN ({marks})");
    let mut statement = conn.prepare(&sql)?;
    let rows: Vec<(String, String, String)> = statement
        .query_map(rusqlite::params_from_iter(task_ids), |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?
        .collect::<Result<_, _>>()?;
    drop(statement);
    rows.into_iter()
        .map(|(task_id, id, raw)| Ok((task_id, decode(&raw, table, &id)?)))
        .collect()
}

/// File each record under the timeline of the task it is on.
fn gather<T>(
    timelines: &mut HashMap<String, Vec<TimelineEntry>>,
    records: Vec<(String, T)>,
    entry: fn(T) -> TimelineEntry,
) {
    for (task_id, record) in records {
        timelines.entry(task_id).or_default().push(entry(record));
    }
}

/// A timeline's one ascending order: when it happened, then the id, which is
/// time-ordered itself so two things stamped in the same second still have one
/// order every reader agrees on. Stable, so the order entries arrive in only
/// decides between two with the same time and the same id.
fn in_timeline_order(entries: &mut [TimelineEntry]) {
    entries.sort_by(|left, right| left.ordering_key().cmp(&right.ordering_key()));
}

/// A stored record, or a corruption that names the row it came from.
///
/// Fail fast, the way every other record here does: a silently dropped task
/// is work the user filed that Build would then say does not exist.
pub(super) fn decode<T: serde::de::DeserializeOwned>(
    raw: &str,
    table: &str,
    id: &str,
) -> Result<T, StoreError> {
    #[cfg(test)]
    if table == "tracker_tasks" {
        let _decoded = crate::timing::phase_samples::phase("task.record_decoded");
    }
    serde_json::from_str(raw).map_err(|source| StoreError::Corrupt {
        path: PathBuf::from(format!("{table}/{id}")),
        source,
    })
}

impl ReadTransaction<'_> {
    /// Counts for project-list publication, without loading task bodies/history.
    pub(crate) fn tracker_project_counts(
        &self,
        project_key: &str,
    ) -> Result<(u64, u64), StoreError> {
        Ok(self.connection().query_row(
            "SELECT COUNT(*) FILTER (WHERE state='open' AND status!='done'), COUNT(*) FROM tracker_tasks WHERE project_key=?1",
            [project_key], |row| Ok((row.get::<_, i64>(0)? as u64, row.get::<_, i64>(1)? as u64)),
        )?)
    }

    /// Refuse oversized imported records before copying or decoding their body.
    /// Normal task body writes already enforce MAX_BODY_BYTES (32,000 bytes).
    pub fn load_tracker_task_bounded(&self, task_id: &str) -> Result<Option<Task>, StoreError> {
        let raw: Option<(Option<String>, i64)> = self
            .connection()
            .query_row(
                "SELECT CASE WHEN length(CAST(record AS BLOB))<=524288 THEN record END, row_version
             FROM tracker_tasks WHERE id=?1",
                [task_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        match raw {
            Some((Some(raw), version)) => decode_task(&raw, task_id, version).map(Some),
            Some((None, _)) => Err(StoreError::TaskSummaryInvalid(
                "bounded task record exceeds 524288 bytes".into(),
            )),
            None => Ok(None),
        }
    }

    pub fn load_tracker_task(&self, task_id: &str) -> Result<Option<Task>, StoreError> {
        let conn = self.connection();
        let raw: Option<(String, i64)> = conn
            .query_row(
                "SELECT record, row_version FROM tracker_tasks WHERE id = ?1",
                [task_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        raw.map(|(raw, version)| decode_task(&raw, task_id, version))
            .transpose()
    }
    pub fn list_tracker_tasks(
        &self,
        project_path: &str,
        filter: TaskFilter<'_>,
    ) -> Result<Vec<Task>, StoreError> {
        self.list_tracker_tasks_below(project_path, filter, TaskSeek::default(), |_| true)
            .map(|stretch| stretch.tasks)
    }
    pub fn list_tracker_tasks_below(
        &self,
        project_path: &str,
        filter: TaskFilter<'_>,
        seek: TaskSeek,
        mut keep: impl FnMut(&Task) -> bool,
    ) -> Result<TaskStretch, StoreError> {
        self.list_tracker_tasks_below_using(project_path, filter, seek, |_, task| Ok(keep(task)))
    }
    pub fn list_tracker_tasks_with_assignment_below(
        &self,
        project_path: &str,
        filter: TaskFilter<'_>,
        seek: TaskSeek,
        mut keep: impl FnMut(&Task, Option<&serde_json::Value>) -> bool,
    ) -> Result<TaskStretch, StoreError> {
        self.list_tracker_tasks_below_using(project_path, filter, seek, |conn, task| {
            let intent = super::delivery_intents::current(conn, &task.id)?;
            let target = intent
                .as_ref()
                .filter(|intent| {
                    matches!(
                        intent.state.as_str(),
                        "waiting" | "queued" | "provisioning" | "failed"
                    )
                })
                .map(|intent| &intent.target);
            Ok(keep(task, target))
        })
    }
    fn list_tracker_tasks_below_using(
        &self,
        project_path: &str,
        filter: TaskFilter<'_>,
        seek: TaskSeek,
        mut keep: impl FnMut(&rusqlite::Connection, &Task) -> Result<bool, StoreError>,
    ) -> Result<TaskStretch, StoreError> {
        let (sql, values) = stretch_query(project_path, filter, seek.below);
        let conn = self.connection();
        let mut statement = conn.prepare(&sql)?;
        let mut rows = statement.query(rusqlite::params_from_iter(values.iter()))?;
        let mut stretch = TaskStretch::default();
        let mut scanned = 0;
        let mut last_read = None;
        while seek.take.is_none_or(|take| stretch.tasks.len() < take) {
            let Some(row) = rows.next()? else { break };
            #[cfg(test)]
            {
                let _fetched = crate::timing::phase_samples::phase("task.fetched");
            }
            // A row past the bound is only fetched, never decoded: it says
            // there is more below, which is what the next stretch is for.
            if seek.scan.is_some_and(|scan| scanned >= scan) {
                stretch.scanned_to = last_read;
                break;
            }
            scanned += 1;
            let (id, number, raw, version): (String, i64, String, i64) =
                (row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?);
            last_read = u64::try_from(number).ok();
            let task = {
                #[cfg(test)]
                let _phase = crate::timing::phase_samples::phase("task.decoded");
                decode_task(&raw, &id, version)?
            };
            if keep(conn, &task)? {
                stretch.tasks.push(task);
            }
        }
        Ok(stretch)
    }
    pub fn tracker_list_key(&self) -> Result<String, StoreError> {
        self.connection()
            .query_row("SELECT value FROM meta WHERE key = ?1", [LIST_KEY], |row| {
                row.get(0)
            })
            .map_err(StoreError::from)
    }
    pub fn load_tracker_timeline(&self, task_id: &str) -> Result<Vec<TimelineEntry>, StoreError> {
        self.load_tracker_timeline_with_comments(task_id, self.load_tracker_comments(task_id)?)
    }

    pub(super) fn load_tracker_comments(
        &self,
        task_id: &str,
    ) -> Result<Vec<TaskComment>, StoreError> {
        read_records(
            self.connection(),
            "SELECT id, record FROM tracker_comments WHERE task_id = ?1",
            task_id,
            "tracker_comments",
        )
    }

    pub(super) fn load_tracker_timeline_with_comments(
        &self,
        task_id: &str,
        comments: impl IntoIterator<Item = TaskComment>,
    ) -> Result<Vec<TimelineEntry>, StoreError> {
        let mut entries: Vec<_> = comments.into_iter().map(TimelineEntry::Comment).collect();
        entries.extend(
            read_records(
                self.connection(),
                "SELECT id, record FROM tracker_events WHERE task_id = ?1",
                task_id,
                "tracker_events",
            )?
            .into_iter()
            .map(TimelineEntry::Event),
        );
        in_timeline_order(&mut entries);
        Ok(entries)
    }
    pub fn load_tracker_timelines(
        &self,
        task_ids: &[String],
    ) -> Result<HashMap<String, Vec<TimelineEntry>>, StoreError> {
        let mut timelines: HashMap<String, Vec<TimelineEntry>> = HashMap::new();
        let mut unique = Vec::with_capacity(task_ids.len());
        for id in task_ids {
            #[cfg(test)]
            let _phase = crate::timing::phase_samples::phase("task.timeline_id");
            if timelines.insert(id.clone(), Vec::new()).is_none() {
                unique.push(id.as_str());
            }
        }
        let conn = self.connection();
        for chunk in unique.chunks(TIMELINE_IDS_PER_READ) {
            // Comments before events, the way the one-task read gathers
            // them, so the stable sort breaks any tie the same way.
            let comments = read_records_of_tasks(conn, "tracker_comments", chunk)?;
            gather(&mut timelines, comments, TimelineEntry::Comment);
            let events = read_records_of_tasks(conn, "tracker_events", chunk)?;
            gather(&mut timelines, events, TimelineEntry::Event);
        }
        for timeline in timelines.values_mut() {
            in_timeline_order(timeline);
        }
        Ok(timelines)
    }
}

/// Make cursor identity durable at startup; a read never creates it.
pub(super) fn initialize_list_key(conn: &rusqlite::Connection) -> Result<(), StoreError> {
    conn.execute(
        "INSERT OR IGNORE INTO meta (key, value) VALUES (?1, ?2)",
        rusqlite::params![LIST_KEY, uuid::Uuid::new_v4().simple().to_string()],
    )?;
    Ok(())
}

impl ReadTransaction<'_> {
    pub fn load_tracker_comment(
        &self,
        comment_id: &str,
    ) -> Result<Option<TaskComment>, StoreError> {
        let conn = self.connection();
        let mut statement =
            conn.prepare("SELECT id, record FROM tracker_comments WHERE id = ?1")?;
        let mut rows = statement.query([comment_id])?;
        let Some(row) = rows.next()? else {
            return Ok(None);
        };
        let id: String = row.get(0)?;
        let raw: String = row.get(1)?;
        decode(&raw, "tracker_comments", &id).map(Some)
    }
}
