use super::*;
use crate::operation::DEPENDENCY_NOTICE_OPERATION_PREFIX;
use crate::store::waiting_on::release_standing;
use crate::store::ReadTransaction;
use crate::store::{DependencyDigest, ReleaseStanding};
use crate::tracker::TaskEvent;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeliveryNotice {
    pub id: String,
    pub task_id: String,
    pub project_path: String,
    pub operation_id: String,
    pub payload: Value,
    pub admitted: Option<Value>,
    pub state: String,
}

/// One queued notice and the task and assignment facts it depends on.
pub(crate) struct DeliveryNoticeObservation {
    pub(crate) notice: DeliveryNotice,
    pub(crate) task: Option<crate::tracker::Task>,
    pub(crate) intent: Option<DeliveryIntent>,
    pub(crate) holder_pending: bool,
    pub(crate) generation: u64,
    pub(crate) standing: ReleaseStanding,
    pub(crate) facts: ReleaseFacts,
}

pub(super) fn enqueue(
    conn: &Connection,
    project: &str,
    event: &TaskEvent,
) -> Result<(), StoreError> {
    let notice = DeliveryNotice {
        id: event.id.clone(),
        task_id: event.task_id.clone(),
        project_path: project.into(),
        operation_id: format!("{DEPENDENCY_NOTICE_OPERATION_PREFIX}{}", event.id),
        payload: serde_json::to_value(event).expect("event serializes"),
        admitted: None,
        state: "queued".into(),
    };
    conn.execute("INSERT OR IGNORE INTO tracker_delivery_notices(id,task_id,project_key,state,record) VALUES (?1,?2,?3,?4,?5)", params![notice.id,notice.task_id,project,notice.state,serde_json::to_string(&notice).expect("notice serializes")])?;
    Ok(())
}

fn load_notice(conn: &Connection, id: &str) -> Result<Option<DeliveryNotice>, StoreError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT record FROM tracker_delivery_notices WHERE id=?1",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    raw.map(|raw| tracker::decode(&raw, "tracker_delivery_notices", id))
        .transpose()
}

fn write_notice(conn: &Connection, notice: &DeliveryNotice) -> Result<(), StoreError> {
    conn.execute(
        "UPDATE tracker_delivery_notices SET state=?2,record=?3 WHERE id=?1",
        params![
            notice.id,
            notice.state,
            serde_json::to_string(notice).expect("notice serializes")
        ],
    )?;
    Ok(())
}

fn ready_notices(
    conn: &Connection,
    limit: usize,
    excluded_projects: &[String],
) -> Result<Vec<DeliveryNotice>, StoreError> {
    let excluded = serde_json::to_string(excluded_projects).expect("project keys serialize");
    let mut statement = conn.prepare_cached("SELECT id,record FROM tracker_delivery_notices WHERE state='queued' AND project_key NOT IN (SELECT value FROM json_each(?2)) ORDER BY rowid LIMIT ?1")?;
    let notices = statement
        .query_map(params![limit.clamp(1, 100) as i64, excluded], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?
        .map(|r| {
            let (id, raw) = r?;
            tracker::decode(&raw, "tracker_delivery_notices", &id)
        })
        .collect();
    notices
}

// Use the same head predicate for discovery and readmission by ID.
macro_rules! ready_head {
    () => {
        "notice.state='queued' AND NOT EXISTS (
            SELECT 1 FROM tracker_delivery_notices AS earlier
            WHERE earlier.task_id=notice.task_id AND earlier.rowid<notice.rowid
                AND earlier.state IN ('queued','waiting')
        )"
    };
}

impl Store {
    pub(crate) fn delivery_notice_end(&self) -> Result<i64, StoreError> {
        self.read_notice(|tx| {
            Ok(tx.connection().query_row(
                "SELECT COALESCE(MAX(rowid), 0) FROM tracker_delivery_notices WHERE state='queued'",
                [],
                |row| row.get(0),
            )?)
        })
    }

    /// The queued head of each task, bounded by the initial rowid horizon.
    /// A waiting predecessor remains ahead of every younger notice for its task.
    pub(crate) fn delivery_notice_page(
        &self,
        after: i64,
        through: i64,
        limit: usize,
        excluded_projects: &[String],
    ) -> Result<Vec<(i64, String)>, StoreError> {
        let excluded = serde_json::to_string(excluded_projects).expect("project keys serialize");
        self.read_notice(|tx| {
            let mut statement = tx.connection().prepare_cached(concat!(
                "SELECT notice.rowid,notice.id FROM tracker_delivery_notices AS notice WHERE ",
                ready_head!(),
                " AND notice.rowid>?1 AND notice.rowid<=?2",
                " AND notice.project_key NOT IN (SELECT value FROM json_each(?3))",
                " ORDER BY notice.rowid LIMIT ?4",
            ))?;
            let page = statement
                .query_map(
                    params![after, through, excluded, limit.clamp(1, 100) as i64],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?
                .collect::<Result<_, _>>()?;
            Ok(page)
        })
    }

    pub(crate) fn observe_delivery_notice(
        &self,
        id: &str,
    ) -> Result<Option<DeliveryNoticeObservation>, StoreError> {
        let generation = self.task_write_generation();
        self.read_notice(|tx| observe_notice(tx, id, generation))
    }

    fn read_notice<T>(
        &self,
        read: impl FnOnce(&ReadTransaction<'_>) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        let mut reader = self
            .read_pool()
            .try_acquire()
            .ok_or(StoreError::TaskStallReadBusy)?;
        reader.read(read)?
    }

    pub(crate) fn hold_delivery_notice(&self, id: &str) -> Result<bool, StoreError> {
        self.in_waiting_on_transaction(|tx| hold_awaiting_release(tx, id))
    }

    pub fn delivery_notices_ready(&self, limit: usize) -> Result<Vec<DeliveryNotice>, StoreError> {
        self.delivery_notices_ready_excluding_projects(limit, &[])
    }

    pub(crate) fn delivery_notices_ready_excluding_projects(
        &self,
        limit: usize,
        excluded_projects: &[String],
    ) -> Result<Vec<DeliveryNotice>, StoreError> {
        self.with_read(|read| ready_notices(read.connection(), limit, excluded_projects))?
    }

    pub fn checkpoint_delivery_notice(
        &self,
        id: &str,
        admitted: Value,
    ) -> Result<DeliveryNotice, StoreError> {
        self.in_waiting_on_transaction(|tx| {
            let mut notice =
                load_notice(tx, id)?.ok_or_else(|| invalid("delivery notice not found"))?;
            if notice
                .admitted
                .as_ref()
                .is_some_and(|previous| previous != &admitted)
            {
                return Err(StoreError::OperationConflict {
                    operation_id: notice.operation_id,
                });
            }
            notice.admitted = Some(admitted);
            write_notice(tx, &notice)?;
            Ok(notice)
        })
    }

    /// Where the next ready notice stands when it is a release, screened
    /// before delivery takes the app lock (#681): read on a reader, and a
    /// release that waits for reconciliation is held by a conditional write
    /// that rechecks it in the writer, so it never races reconciliation.
    /// A current release also carries the facts its message names. Delivery
    /// acts only on a notice screened this way, and only while no task write
    /// has committed since the screen began.
    #[cfg(test)]
    pub(crate) fn screen_next_release(
        &self,
        excluded_projects: &[String],
    ) -> Result<Option<ScreenedRelease>, StoreError> {
        let generation = self.task_write_generation();
        let screened = {
            let mut reader = self
                .read_pool()
                .try_acquire()
                .ok_or(StoreError::TaskStallReadBusy)?;
            reader.read(|tx| screen_release(tx, excluded_projects, generation))??
        };
        if let Some(release) = &screened {
            if release.standing == ReleaseStanding::AwaitingReconciliation {
                self.hold_delivery_notice(&release.id)?;
            }
        }
        Ok(screened)
    }

    /// Changes whenever a committed write touched a task.
    pub(crate) fn task_write_generation(&self) -> u64 {
        self.writer
            .task_commits
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    pub fn settle_delivery_notice(&self, id: &str) -> Result<(), StoreError> {
        self.in_waiting_on_transaction(|tx| {
            let mut notice =
                load_notice(tx, id)?.ok_or_else(|| invalid("delivery notice not found"))?;
            notice.state = "delivered".into();
            write_notice(tx, &notice)
        })
    }
}

fn observe_notice(
    tx: &ReadTransaction<'_>,
    id: &str,
    generation: u64,
) -> Result<Option<DeliveryNoticeObservation>, StoreError> {
    let raw: Option<String> = tx
        .connection()
        .prepare_cached(concat!(
            "SELECT notice.record FROM tracker_delivery_notices AS notice WHERE notice.id=?1 AND ",
            ready_head!(),
        ))?
        .query_row([id], |row| row.get(0))
        .optional()?;
    let Some(raw) = raw else {
        return Ok(None);
    };
    let notice: DeliveryNotice = tracker::decode(&raw, "tracker_delivery_notices", id)?;
    let task = tx.load_tracker_task(&notice.task_id)?;
    let intent = tx.current_delivery_intent(&notice.task_id)?;
    let holder_pending = match &intent {
        Some(intent) if intent.state != "delivered" => {
            tx.operation(&intent.operation_id)?.is_none()
        }
        _ => false,
    };
    let (standing, facts) = if notice.payload["kind"] == "unblocked" {
        release_observation(tx, &notice)?
    } else {
        (ReleaseStanding::Current, ReleaseFacts::default())
    };
    Ok(Some(DeliveryNoticeObservation {
        notice,
        task,
        intent,
        holder_pending,
        generation,
        standing,
        facts,
    }))
}

fn release_observation(
    tx: &ReadTransaction<'_>,
    notice: &DeliveryNotice,
) -> Result<(ReleaseStanding, ReleaseFacts), StoreError> {
    let standing = release_standing(
        tx.connection(),
        &notice.project_path,
        &notice.task_id,
        &notice.id,
    )?;
    let facts = match standing {
        ReleaseStanding::Current => release_facts(tx, notice)?,
        _ => ReleaseFacts::default(),
    };
    Ok((standing, facts))
}

/// A release as screened outside the app lock: its standing, the task write
/// generation the screen started from, and, when current, the facts its
/// message names.
#[cfg(test)]
pub(crate) struct ScreenedRelease {
    pub(crate) id: String,
    pub(crate) standing: ReleaseStanding,
    pub(crate) generation: u64,
    pub(crate) facts: ReleaseFacts,
}

/// What a release message names besides its task: prerequisites that were
/// closed without Done, and prerequisites removed by the edit that released
/// it (with their number and title while they still exist).
#[derive(Default)]
pub(crate) struct ReleaseFacts {
    pub(crate) prerequisites: Vec<String>,
    pub(crate) closed: Vec<DependencyDigest>,
    pub(crate) removed: Vec<(String, Option<(u64, String)>)>,
}

#[cfg(test)]
fn screen_release(
    tx: &ReadTransaction<'_>,
    excluded_projects: &[String],
    generation: u64,
) -> Result<Option<ScreenedRelease>, StoreError> {
    let Some((notice, standing)) = next_release_standing(tx.connection(), excluded_projects)?
    else {
        return Ok(None);
    };
    let facts = match standing {
        ReleaseStanding::Current => release_facts(tx, &notice)?,
        _ => ReleaseFacts::default(),
    };
    Ok(Some(ScreenedRelease {
        id: notice.id,
        standing,
        generation,
        facts,
    }))
}

pub(crate) fn release_facts(
    tx: &ReadTransaction<'_>,
    notice: &DeliveryNotice,
) -> Result<ReleaseFacts, StoreError> {
    let mut closed = tx
        .waiting_on_summary(&notice.project_path, &notice.task_id)?
        .waiting_on;
    let prerequisites = closed.iter().map(|edge| edge.task_id.clone()).collect();
    closed.retain(|edge| edge.resolved_by.as_deref() == Some("close"));
    let mut removed = Vec::new();
    for id in notice.payload["payload"]["removed_task_ids"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        let task = tx.load_tracker_task(id)?.map(|t| (t.number, t.title));
        removed.push((id.to_string(), task));
    }
    Ok(ReleaseFacts {
        prerequisites,
        closed,
        removed,
    })
}

#[cfg(test)]
fn next_release_standing(
    conn: &Connection,
    excluded_projects: &[String],
) -> Result<Option<(DeliveryNotice, ReleaseStanding)>, StoreError> {
    let Some(notice) = ready_notices(conn, 1, excluded_projects)?
        .into_iter()
        .next()
    else {
        return Ok(None);
    };
    if notice.payload["kind"] != "unblocked" {
        return Ok(None);
    }
    let standing = release_standing(conn, &notice.project_path, &notice.task_id, &notice.id)?;
    Ok(Some((notice, standing)))
}

/// Holds a queued release only if it still waits for reconciliation.
fn hold_awaiting_release(tx: &Connection, id: &str) -> Result<bool, StoreError> {
    let Some(mut notice) = load_notice(tx, id)? else {
        return Ok(false);
    };
    if notice.state != "queued"
        || release_standing(tx, &notice.project_path, &notice.task_id, &notice.id)?
            != ReleaseStanding::AwaitingReconciliation
    {
        return Ok(false);
    }
    notice.state = "waiting".into();
    write_notice(tx, &notice)?;
    Ok(true)
}

/// A reconciliation of `task_id` settles what its held notices waited on.
pub(in crate::store) fn requeue_held(tx: &Connection, task_id: &str) -> Result<(), StoreError> {
    tx.prepare_cached(
        "UPDATE tracker_delivery_notices INDEXED BY tracker_delivery_notices_waiting SET state='queued', record=json_set(record,'$.state','queued')
         WHERE state='waiting' AND task_id=?1",
    )?
    .execute([task_id])?;
    Ok(())
}

#[cfg(test)]
impl Store {
    pub(crate) fn review6_screen_then(&self, between: impl FnOnce()) -> Option<ScreenedRelease> {
        let generation = self.task_write_generation();
        let screened = {
            let mut reader = self.read_pool().try_acquire().unwrap();
            reader
                .read(|tx| screen_release(tx, &[], generation))
                .unwrap()
                .unwrap()
        };
        let release = screened.as_ref().unwrap();
        assert_eq!(release.standing, ReleaseStanding::AwaitingReconciliation);
        between();
        self.in_waiting_on_transaction(|tx| hold_awaiting_release(tx, &release.id))
            .unwrap();
        screened
    }

    /// The facts a release would name, read on a reader as the screen does.
    pub(crate) fn release_facts_for_test(&self, notice: &DeliveryNotice) -> ReleaseFacts {
        let mut reader = self.read_pool().try_acquire().unwrap();
        reader
            .read(|tx| release_facts(tx, notice))
            .unwrap()
            .unwrap()
    }
}

#[cfg(test)]
impl Store {
    pub(crate) fn enqueue_delivery_notice_for_test(
        &self,
        project: &str,
        event: &TaskEvent,
    ) -> Result<(), StoreError> {
        self.in_waiting_on_transaction(|tx| enqueue(tx, project, event))
    }

    pub(crate) fn delivery_notice_states_for_test<const N: usize>(
        &self,
        ids: [&str; N],
    ) -> [String; N] {
        let mut reader = self.read_pool().try_acquire().unwrap();
        reader
            .read(|tx| ids.map(|id| load_notice(tx.connection(), id).unwrap().unwrap().state))
            .unwrap()
    }
}
