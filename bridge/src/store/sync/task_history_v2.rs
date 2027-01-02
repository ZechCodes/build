//! Seek bounded history windows over the existing comment and event indexes.

use super::{
    schema, sign_cursor, signed_cursor, HistoryKey, PageProjection, Row, TaskTimelinePage,
    ROW_BYTES,
};
use crate::api::v2::{
    tasks::{HistoryCollection, HistoryStart, HistoryView, TaskHistory},
    Error,
};
use crate::store::{ReadTransaction, StoreError};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

const PURPOSE: &str = "task-history-v2";

#[derive(Serialize, Deserialize)]
struct HistoryFence {
    comments: i64,
    events: i64,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
enum Direction {
    Older,
    Forward,
}

#[derive(Serialize, Deserialize)]
struct Cursor {
    purpose: String,
    incarnation: String,
    principal: String,
    project: String,
    task: String,
    view: HistoryView,
    fence: HistoryFence,
    direction: Direction,
    last: HistoryKey,
}

struct HistoryTable {
    table: &'static str,
    at: &'static str,
    kind: &'static str,
}

const COMMENTS: HistoryTable = HistoryTable {
    table: "tracker_comments",
    at: "created_at",
    kind: "comment",
};
const EVENTS: HistoryTable = HistoryTable {
    table: "tracker_events",
    at: "at",
    kind: "event",
};

struct Seek<'a> {
    fence: &'a HistoryFence,
    direction: Direction,
    position: Option<&'a HistoryKey>,
    inclusive: bool,
}

impl ReadTransaction<'_> {
    pub(crate) fn v2_task_history(
        &self,
        request: &TaskHistory,
        project: &str,
        principal: &str,
    ) -> Result<TaskTimelinePage, Error> {
        let (incarnation, key) = schema::identity(self.connection()).map_err(Error::store)?;
        let (fence, direction, position, inclusive) = match &request.start {
            HistoryStart::Cursor(cursor) => {
                let saved: Cursor =
                    signed_cursor(cursor, &key).map_err(|_| Error::InvalidCursor)?;
                if saved.purpose != PURPOSE
                    || saved.principal != principal
                    || saved.project != project
                    || saved.task != request.task
                    || saved.view != request.view
                {
                    return Err(Error::InvalidCursor);
                }
                if saved.incarnation != incarnation {
                    return Err(Error::CursorExpired);
                }
                (saved.fence, saved.direction, Some(saved.last), false)
            }
            start => {
                let fence = self.history_fence().map_err(Error::store)?;
                match start {
                    HistoryStart::Newest => (fence, Direction::Older, None, false),
                    HistoryStart::Anchor(anchor) => {
                        let position = self.history_point(&request.task, anchor, false)?;
                        (fence, Direction::Older, Some(position), true)
                    }
                    HistoryStart::After(after) => {
                        let allow_events = request.view.collection == HistoryCollection::Timeline;
                        let position = self.history_point(&request.task, after, allow_events)?;
                        (fence, Direction::Forward, Some(position), false)
                    }
                    HistoryStart::Cursor(_) => unreachable!("handled above"),
                }
            }
        };
        let seek = Seek {
            fence: &fence,
            direction,
            position: position.as_ref(),
            inclusive,
        };
        let mut rows = self
            .v2_history_rows(&COMMENTS, request, &seek)
            .map_err(Error::store)?;
        if request.view.collection == HistoryCollection::Timeline {
            rows.extend(
                self.v2_history_rows(&EVENTS, request, &seek)
                    .map_err(Error::store)?,
            );
        }
        let forward = matches!(direction, Direction::Forward);
        rows.sort_by(|left, right| {
            let order = (&left.0, &left.1, left.2).cmp(&(&right.0, &right.1, right.2));
            if forward {
                order
            } else {
                order.reverse()
            }
        });
        let cursor_incarnation = incarnation.clone();
        self.project_timeline(
            &request.task,
            rows,
            PageProjection {
                limit: request.limit,
                incarnation,
                secret_project: request.view.include_secret_refs.then_some(project),
                include_task_secrets: request.view.include_task,
                reverse: forward,
            },
            |last| {
                sign_cursor(
                    &Cursor {
                        purpose: PURPOSE.into(),
                        incarnation: cursor_incarnation,
                        principal: principal.into(),
                        project: project.into(),
                        task: request.task.clone(),
                        view: request.view,
                        fence,
                        direction,
                        last,
                    },
                    &key,
                )
            },
        )
        .map_err(Error::store)
    }

    fn history_fence(&self) -> Result<HistoryFence, StoreError> {
        // Each maximum is a rowid index lookup. Keep both insert bounds so a
        // backdated append cannot slip into a continuation page.
        Ok(self.connection().query_row(
            "SELECT (SELECT COALESCE(MAX(rowid),0) FROM tracker_comments),
                    (SELECT COALESCE(MAX(rowid),0) FROM tracker_events)",
            [],
            |row| {
                Ok(HistoryFence {
                    comments: row.get(0)?,
                    events: row.get(1)?,
                })
            },
        )?)
    }

    fn history_point(&self, task: &str, id: &str, allow_events: bool) -> Result<HistoryKey, Error> {
        let point = self.connection().prepare_cached(
            "SELECT created_at,'comment' FROM tracker_comments WHERE id=?1 AND task_id=?2
             UNION ALL SELECT at,'event' FROM tracker_events WHERE ?3 AND id=?1 AND task_id=?2 LIMIT 1",
        ).and_then(|mut statement| {
            statement.query_row(params![id, task, allow_events], |row| {
                Ok(HistoryKey { at: row.get(0)?, id: id.into(), kind: row.get(1)? })
            }).optional()
        }).map_err(|error| Error::store(error.into()))?.ok_or(Error::NotFound)?;
        if point.at.len() > 128 {
            return Err(Error::UnsupportedData);
        }
        Ok(point)
    }

    fn v2_history_rows(
        &self,
        source: &HistoryTable,
        request: &TaskHistory,
        seek: &Seek<'_>,
    ) -> Result<Vec<Row>, StoreError> {
        let HistoryTable { table, at, kind } = *source;
        let order = match seek.direction {
            Direction::Older => "DESC",
            Direction::Forward => "ASC",
        };
        let comparison = seek.position.map_or(String::new(), |position| {
            let cmp = match seek.direction {
                Direction::Older
                    if kind < position.kind.as_str()
                        || (seek.inclusive && kind == position.kind.as_str()) =>
                {
                    "<="
                }
                Direction::Older => "<",
                Direction::Forward if kind > position.kind.as_str() => ">=",
                Direction::Forward => ">",
            };
            format!("AND ({at},id){cmp}(?3,?4)")
        });
        let sql = format!(
            "SELECT CASE WHEN length(CAST({at} AS BLOB))<=128 THEN {at} END,
                    CASE WHEN length(CAST(id AS BLOB))<=256 THEN id END,
                    length(CAST(record AS BLOB)),
                    CASE WHEN length(CAST(record AS BLOB))<={ROW_BYTES} THEN record END
             FROM {table} WHERE task_id=?1 AND rowid<=?2 {comparison}
             ORDER BY {at} {order},id {order} LIMIT ?5"
        );
        let max_rowid = if kind == "comment" {
            seek.fence.comments
        } else {
            seek.fence.events
        };
        let mut statement = self.connection().prepare_cached(&sql)?;
        let rows = statement.query_map(
            params![
                request.task,
                max_rowid,
                seek.position.map(|key| key.at.as_str()),
                seek.position.map(|key| key.id.as_str()),
                (request.limit + 1) as i64,
            ],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get(3)?,
                ))
            },
        )?;
        rows.map(|row| {
            let (at, id, size, raw) = row?;
            let oversized = || {
                StoreError::TaskSummaryInvalid("task history ordering key exceeds its limit".into())
            };
            Ok((
                at.ok_or_else(oversized)?,
                id.ok_or_else(oversized)?,
                kind,
                usize::try_from(size).map_err(|_| oversized())?,
                raw,
            ))
        })
        .collect()
    }
}
