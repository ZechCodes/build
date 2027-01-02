//! Bounded timeline windows and authenticated task-specific older-page cursors.

#[path = "task_history_v2.rs"]
mod v2;
use super::schema;
use crate::store::secrets::TaskSecretDescriptors;
use crate::store::{ReadTransaction, Store, StoreError};
use crate::tracker::TimelineEntry;
use aws_lc_rs::hmac;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rusqlite::{params, OptionalExtension};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;

pub const TASK_TIMELINE_DEFAULT_LIMIT: usize = 50;
pub const TASK_TIMELINE_MAX_LIMIT: usize = 100;
const ROW_BYTES: usize = 65_536;
const PAGE_BYTES: usize = 256 * 1024;
const CURSOR_BYTES: usize = 2048;
const ALERT_FIELD_BYTES: usize = r#","alert":"#.len();
const SECRETS_FIELD_BYTES: usize = r#","secrets":"#.len();
const READERS_FIELD_BYTES: usize = r#","readers":"#.len();

#[derive(Debug)]
pub struct TaskTimelinePage {
    pub timeline: Vec<TimelineEntry>,
    /// The alerts its comments carry, inside the page's byte bound.
    pub(crate) alerts: crate::store::CarriedAlerts,
    pub(crate) readers: crate::store::CommentReaders,
    pub(crate) secrets: Option<TaskSecretDescriptors>,
    pub has_more: bool,
    pub next_cursor: Option<String>,
    pub timeline_incarnation: String,
    pub last_reviewed_snapshot_id: Option<String>,
    /// Highest canonical unread-relevant ULID, including rows outside this
    /// timestamp window. Read marks and unread facts use ULID order.
    pub timeline_read_through: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Position {
    purpose: String,
    incarnation: String,
    task: String,
    at: String,
    id: String,
    kind: String,
    inclusive: bool,
}

fn invalid_cursor() -> StoreError {
    StoreError::TaskTimelineCursorInvalid
}

fn encode(position: &Position, key: &[u8]) -> String {
    sign_cursor(position, key)
}

fn sign_cursor(position: &impl Serialize, key: &[u8]) -> String {
    let bytes = serde_json::to_vec(position).expect("timeline cursor fields serialize");
    let signature = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, key), &bytes);
    format!(
        "{}.{}",
        URL_SAFE_NO_PAD.encode(bytes),
        URL_SAFE_NO_PAD.encode(signature.as_ref())
    )
}

fn decode(raw: &str, task: &str, incarnation: &str, key: &[u8]) -> Result<Position, StoreError> {
    let position: Position = signed_cursor(raw, key)?;
    if position.purpose != "task-timeline-v1"
        || position.incarnation != incarnation
        || position.task != task
        || !matches!(position.kind.as_str(), "comment" | "event")
        || position.at.len() > 128
        || position.id.len() > 256
    {
        return Err(invalid_cursor());
    }
    Ok(position)
}

fn signed_cursor<T: DeserializeOwned>(raw: &str, key: &[u8]) -> Result<T, StoreError> {
    if raw.len() > CURSOR_BYTES {
        return Err(invalid_cursor());
    }
    let (payload, signature) = raw.split_once('.').ok_or_else(invalid_cursor)?;
    let bytes = URL_SAFE_NO_PAD
        .decode(payload)
        .map_err(|_| invalid_cursor())?;
    let signature = URL_SAFE_NO_PAD
        .decode(signature)
        .map_err(|_| invalid_cursor())?;
    hmac::verify(&hmac::Key::new(hmac::HMAC_SHA256, key), &bytes, &signature)
        .map_err(|_| invalid_cursor())?;
    serde_json::from_slice(&bytes).map_err(|_| invalid_cursor())
}

type Row = (String, String, &'static str, usize, Option<String>);

#[derive(Serialize, Deserialize)]
struct HistoryKey {
    at: String,
    id: String,
    kind: String,
}

struct PageProjection<'a> {
    limit: usize,
    incarnation: String,
    secret_project: Option<&'a str>,
    include_task_secrets: bool,
    reverse: bool,
}

impl Store {
    pub(crate) fn timeline_page(
        &self,
        task: &str,
        before: Option<&str>,
        anchor: Option<&str>,
        limit: usize,
        secret_project: Option<&str>,
    ) -> Result<TaskTimelinePage, StoreError> {
        self.with_read(|read| read.timeline_page(task, before, anchor, limit, secret_project))?
    }

    pub fn task_timeline_page(
        &self,
        task: &str,
        before: Option<&str>,
        limit: usize,
    ) -> Result<TaskTimelinePage, StoreError> {
        self.with_read(|read| read.task_timeline_page(task, before, limit))?
    }
    pub fn task_timeline_anchor_page(
        &self,
        task: &str,
        anchor: &str,
        limit: usize,
    ) -> Result<TaskTimelinePage, StoreError> {
        self.with_read(|read| read.task_timeline_anchor_page(task, anchor, limit))?
    }
}

impl ReadTransaction<'_> {
    pub fn task_timeline_page(
        &self,
        task: &str,
        before: Option<&str>,
        limit: usize,
    ) -> Result<TaskTimelinePage, StoreError> {
        self.timeline_page(task, before, None, limit, None)
    }

    pub fn task_timeline_anchor_page(
        &self,
        task: &str,
        anchor: &str,
        limit: usize,
    ) -> Result<TaskTimelinePage, StoreError> {
        self.timeline_page(task, None, Some(anchor), limit, None)
    }

    pub(crate) fn timeline_page(
        &self,
        task: &str,
        before: Option<&str>,
        anchor: Option<&str>,
        limit: usize,
        secret_project: Option<&str>,
    ) -> Result<TaskTimelinePage, StoreError> {
        validate_task(task)?;
        if !(1..=TASK_TIMELINE_MAX_LIMIT).contains(&limit) {
            return Err(StoreError::TaskSummaryInvalid(
                "timeline page limit must be 1 to 100".into(),
            ));
        }
        let (incarnation, key) = schema::identity(self.connection())?;
        let position = match anchor {
            Some(anchor) => Some(self.timeline_anchor(task, anchor, &incarnation)?),
            None => before
                .map(|raw| decode(raw, task, &incarnation, &key))
                .transpose()?,
        };
        self.timeline_window(task, position, limit, incarnation, key, secret_project)
    }

    fn timeline_anchor(
        &self,
        task: &str,
        anchor: &str,
        incarnation: &str,
    ) -> Result<Position, StoreError> {
        if anchor.is_empty() || anchor.len() > 256 {
            return Err(StoreError::TaskSummaryInvalid(
                "invalid timeline_anchor selector".into(),
            ));
        }
        let point: Option<(Option<String>,String)> = self.connection().prepare_cached("SELECT CASE WHEN length(CAST(created_at AS BLOB))<=128 THEN created_at END, 'comment' FROM tracker_comments WHERE id=?1 AND task_id=?2 UNION ALL SELECT CASE WHEN length(CAST(at AS BLOB))<=128 THEN at END, 'event' FROM tracker_events WHERE id=?1 AND task_id=?2 LIMIT 1")?.query_row(params![anchor,task], |row|Ok((row.get(0)?,row.get(1)?))).optional()?;
        let (at, kind) = point.ok_or_else(|| {
            StoreError::TaskSummaryInvalid("unknown timeline_anchor for task".into())
        })?;
        let at = at.ok_or_else(|| {
            StoreError::TaskSummaryInvalid(
                "bounded task timeline ordering key exceeds its byte bound".into(),
            )
        })?;
        Ok(Position {
            purpose: "task-timeline-v1".into(),
            incarnation: incarnation.into(),
            task: task.into(),
            at,
            id: anchor.into(),
            kind,
            inclusive: true,
        })
    }

    fn timeline_window(
        &self,
        task: &str,
        position: Option<Position>,
        limit: usize,
        incarnation: String,
        key: Vec<u8>,
        secret_project: Option<&str>,
    ) -> Result<TaskTimelinePage, StoreError> {
        let rows = self.timeline_candidates(task, position.as_ref(), limit)?;
        let cursor_incarnation = incarnation.clone();
        self.project_timeline(
            task,
            rows,
            PageProjection {
                limit,
                incarnation,
                secret_project,
                include_task_secrets: true,
                reverse: true,
            },
            |last| {
                encode(
                    &Position {
                        purpose: "task-timeline-v1".into(),
                        incarnation: cursor_incarnation,
                        task: task.into(),
                        at: last.at,
                        id: last.id,
                        kind: last.kind,
                        inclusive: false,
                    },
                    &key,
                )
            },
        )
    }

    fn project_timeline(
        &self,
        task: &str,
        mut rows: Vec<Row>,
        view: PageProjection<'_>,
        next: impl FnOnce(HistoryKey) -> String,
    ) -> Result<TaskTimelinePage, StoreError> {
        let available = rows.len();
        rows.truncate(view.limit);
        let comments: Vec<_> = rows
            .iter()
            .filter(|row| row.2 == "comment")
            .map(|row| row.1.as_str())
            .collect();
        let secrets = view
            .secret_project
            .map(|project| {
                self.task_secret_descriptors(project, task, view.include_task_secrets, &comments)
            })
            .transpose()?;
        let mut alerts = self.alerts_carried(task, &comments)?;
        let mut readers = self.comment_readers(&comments)?;
        let mut timeline = Vec::new();
        let mut bytes = 2 + secrets.as_ref().map_or(0, |found| {
            SECRETS_FIELD_BYTES + serialized_bytes(&found.body)
        });
        let mut last = None;
        for (at, id, kind, row_bytes, raw) in rows {
            let beside_bytes = comment_descriptor_bytes(secrets.as_ref(), &id, kind)
                + readers
                    .get(&id)
                    .map_or(0, |agents| READERS_FIELD_BYTES + serialized_bytes(agents))
                + alerts
                    .get(&id)
                    .map_or(0, |alert| ALERT_FIELD_BYTES + serialized_bytes(alert));
            if !timeline.is_empty()
                && (row_bytes > ROW_BYTES || bytes + row_bytes + beside_bytes + 32 > PAGE_BYTES)
            {
                break;
            }
            let raw = raw.ok_or_else(oversized_row)?;
            let entry = decode_entry(&raw, kind)?;
            let entry_bytes = serialized_bytes(&entry);
            if !timeline.is_empty()
                && (entry_bytes > ROW_BYTES || bytes + entry_bytes + beside_bytes + 1 > PAGE_BYTES)
            {
                break;
            }
            if entry_bytes > ROW_BYTES {
                return Err(oversized_row());
            }
            bytes += entry_bytes + beside_bytes + 1;
            timeline.push(entry);
            last = Some(HistoryKey {
                at,
                id,
                kind: kind.into(),
            });
        }
        let has_more = available > timeline.len();
        let next_cursor =
            has_more.then(|| next(last.expect("a nonempty bounded row fits the page")));
        if view.reverse {
            timeline.reverse();
        }
        let included = |id: &str| timeline.iter().any(|entry| entry.ordering_key().1 == id);
        alerts.retain(|id, _| included(id));
        readers.retain(|id, _| included(id));
        let timeline_read_through = self.timeline_read_watermark(task)?;
        let last_reviewed_snapshot_id = self.last_reviewed_snapshot(task)?;
        Ok(TaskTimelinePage {
            timeline,
            alerts,
            readers,
            secrets,
            has_more,
            next_cursor,
            timeline_read_through,
            timeline_incarnation: view.incarnation,
            last_reviewed_snapshot_id,
        })
    }

    fn timeline_candidates(
        &self,
        task: &str,
        position: Option<&Position>,
        limit: usize,
    ) -> Result<Vec<Row>, StoreError> {
        let mut rows = Vec::new();
        for (table, at, kind) in [
            ("tracker_comments", "created_at", "comment"),
            ("tracker_events", "at", "event"),
        ] {
            rows.extend(self.timeline_rows(task, table, at, kind, position, limit + 1)?);
        }
        rows.sort_by(|a, b| (&b.0, &b.1, &b.2).cmp(&(&a.0, &a.1, &a.2)));
        Ok(rows)
    }

    fn timeline_read_watermark(&self, task: &str) -> Result<Option<String>, StoreError> {
        let watermark: Option<Option<String>> = self.connection().prepare_cached("SELECT CASE WHEN length(CAST(id AS BLOB))<=256 THEN id END FROM tracker_task_summary_facts WHERE task_id=?1 AND unread=1 ORDER BY ulid DESC LIMIT 1")?.query_row([task],|row|row.get(0)).optional()?;
        match watermark {
            Some(Some(id)) => Ok(Some(id)),
            None => Ok(None),
            Some(None) => Err(StoreError::TaskSummaryInvalid(
                "bounded task timeline read watermark exceeds its byte bound".into(),
            )),
        }
    }

    pub(crate) fn last_reviewed_snapshot(&self, task: &str) -> Result<Option<String>, StoreError> {
        let opinion: Option<Option<String>> = self.connection().prepare_cached("SELECT CASE WHEN length(CAST(json_extract(record,'$.opinion.snapshot_id') AS BLOB))<=256 THEN json_extract(record,'$.opinion.snapshot_id') END FROM tracker_comments WHERE task_id=?1 AND CASE WHEN json_valid(record) THEN json_extract(record,'$.author.kind')='user' AND json_type(record,'$.opinion.snapshot_id')='text' ELSE 0 END ORDER BY created_at DESC,id DESC LIMIT 1")?.query_row([task],|row|row.get(0)).optional()?;
        match opinion {
            Some(Some(id)) => Ok(Some(id)),
            Some(None) => Err(StoreError::TaskSummaryInvalid(
                "bounded task review snapshot id exceeds 256 bytes".into(),
            )),
            None => Ok(None),
        }
    }

    fn timeline_rows(
        &self,
        task: &str,
        table: &str,
        at: &str,
        kind: &'static str,
        before: Option<&Position>,
        limit: usize,
    ) -> Result<Vec<Row>, StoreError> {
        let fields = format!("CASE WHEN length(CAST({at} AS BLOB))<=128 THEN {at} END,CASE WHEN length(CAST(id AS BLOB))<=256 THEN id END,length(CAST(record AS BLOB)),CASE WHEN length(CAST(record AS BLOB))<={ROW_BYTES} THEN record END");
        let read = |row: &rusqlite::Row<'_>| {
            Ok((
                row.get::<_, Option<String>>(0)?,
                row.get::<_, Option<String>>(1)?,
                kind,
                row.get::<_, i64>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        };
        let rows = if let Some(before) = before {
            let comparison = if kind < before.kind.as_str()
                || before.inclusive && kind == before.kind.as_str()
            {
                "<="
            } else {
                "<"
            };
            let sql = format!("SELECT {fields} FROM {table} WHERE task_id=?1 AND ({at},id){comparison}(?2,?3) ORDER BY {at} DESC,id DESC LIMIT ?4");
            self.connection()
                .prepare_cached(&sql)?
                .query_map(params![task, before.at, before.id, limit as i64], read)?
                .collect::<Result<Vec<_>, _>>()?
        } else {
            let sql = format!(
                "SELECT {fields} FROM {table} WHERE task_id=?1 ORDER BY {at} DESC,id DESC LIMIT ?2"
            );
            self.connection()
                .prepare_cached(&sql)?
                .query_map(params![task, limit as i64], read)?
                .collect::<Result<Vec<_>, _>>()?
        };
        rows.into_iter()
            .map(|(at, id, kind, bytes, raw)| {
                let oversized = || {
                    StoreError::TaskSummaryInvalid(
                        "bounded task timeline ordering key exceeds its byte bound".into(),
                    )
                };
                Ok((
                    at.ok_or_else(oversized)?,
                    id.ok_or_else(oversized)?,
                    kind,
                    usize::try_from(bytes).map_err(|_| {
                        StoreError::TaskSummaryInvalid(
                            "invalid bounded task timeline row length".into(),
                        )
                    })?,
                    raw,
                ))
            })
            .collect()
    }
}

fn serialized_bytes(value: &impl Serialize) -> usize {
    serde_json::to_vec(value)
        .expect("timeline entries and descriptors serialize")
        .len()
}

fn comment_descriptor_bytes(
    secrets: Option<&TaskSecretDescriptors>,
    id: &str,
    kind: &str,
) -> usize {
    match (secrets, kind) {
        (Some(found), "comment") => {
            let array_bytes = found.comments.get(id).map_or(2, serialized_bytes);
            SECRETS_FIELD_BYTES + array_bytes
        }
        _ => 0,
    }
}

fn oversized_row() -> StoreError {
    StoreError::TaskSummaryInvalid("bounded task timeline row exceeds 65536 bytes".into())
}

fn decode_entry(raw: &str, kind: &str) -> Result<TimelineEntry, StoreError> {
    let invalid = || StoreError::TaskSummaryInvalid("invalid bounded task timeline row".into());
    let mut value: Value = serde_json::from_str(raw).map_err(|_| invalid())?;
    value
        .as_object_mut()
        .ok_or_else(invalid)?
        .insert("type".into(), Value::String(kind.into()));
    serde_json::from_value(value).map_err(|_| invalid())
}

fn validate_task(task: &str) -> Result<(), StoreError> {
    if task.is_empty() || task.len() > 256 {
        return Err(StoreError::TaskSummaryInvalid(
            "invalid task timeline selector".into(),
        ));
    }
    Ok(())
}
