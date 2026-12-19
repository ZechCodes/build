//! Durable explicit assignment authority. Task history and reads never arm work.
mod lifecycle;
pub(in crate::store) mod notices;
mod writes;

use super::{tracker, Store, StoreError};
use crate::store::ReadTransaction;
use crate::tracker::{Actor, Task};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub(crate) use lifecycle::holder_stopped_on_a_blocker;
pub(super) use lifecycle::{cancel_project, note_activity, note_task_write, reconcile_task};
pub use notices::DeliveryNotice;
pub(super) use writes::check_operation_admission;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeliveryIntent {
    pub id: String,
    pub task_id: String,
    pub project_path: String,
    pub generation: u64,
    pub target: Value,
    pub actor: Actor,
    pub sender: Option<Value>,
    pub note: Option<String>,
    pub operation_id: String,
    pub state: String,
    pub reservation: Value,
    pub admitted: Option<Value>,
    pub error: Option<String>,
}

pub(crate) enum DeliveryClaim {
    Claimed(DeliveryIntent),
    Reblocked(DeliveryIntent),
    Unavailable,
}

impl Store {
    pub(crate) fn retire_task_deliveries_of_project(
        &self,
        project: &str,
    ) -> Result<(), StoreError> {
        self.in_waiting_on_transaction(|tx| cancel_project(tx, project))
    }

    pub fn load_delivery_intent(&self, id: &str) -> Result<Option<DeliveryIntent>, StoreError> {
        load(&self.connection(), id)
    }

    pub fn delivery_intent_for_operation(
        &self,
        operation_id: &str,
    ) -> Result<Option<DeliveryIntent>, StoreError> {
        let conn = self.connection();
        let id: Option<String> = conn
            .query_row(
                "SELECT id FROM tracker_delivery_intents WHERE operation_id=?1",
                [operation_id],
                |r| r.get(0),
            )
            .optional()?;
        id.map(|id| load(&conn, &id))
            .transpose()
            .map(Option::flatten)
    }

    pub fn current_delivery_intent(
        &self,
        task_id: &str,
    ) -> Result<Option<DeliveryIntent>, StoreError> {
        ReadTransaction::new(&self.connection()).current_delivery_intent(task_id)
    }

    /// Saved intents only. Admitted work remains discoverable when reblocked,
    /// so startup can reconcile its receipt without admitting another message.
    pub fn delivery_intents_ready(&self, limit: usize) -> Result<Vec<DeliveryIntent>, StoreError> {
        self.read_delivery(|conn| {
            let mut ready = Vec::new();
            for (_, intent) in candidate_page(conn, 0, i64::MAX, limit, &[])? {
                if authority(conn, &intent)?
                    && (is_ready(conn, &intent)? || has_receipt(conn, &intent)?)
                {
                    ready.push(intent);
                }
            }
            Ok(ready)
        })
    }

    /// A page is only a hint. The writer reconciles the current state of
    /// each candidate after the service acquires that task's reservation.
    pub(crate) fn delivery_candidate_page(
        &self,
        after: i64,
        through: i64,
        limit: usize,
        excluded_projects: &[String],
    ) -> Result<Vec<(i64, DeliveryIntent)>, StoreError> {
        self.read_delivery(|conn| candidate_page(conn, after, through, limit, excluded_projects))
    }

    pub(crate) fn delivery_candidate_end(&self) -> Result<i64, StoreError> {
        self.read_delivery(|conn| {
            conn.query_row(
                "SELECT COALESCE(MAX(rowid), 0) FROM tracker_delivery_intents",
                [],
                |row| row.get(0),
            )
            .map_err(Into::into)
        })
    }

    fn read_delivery<T>(
        &self,
        read: impl FnOnce(&Connection) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        if let Some(mut connection) = self.read_pool().try_acquire() {
            return connection.read(|tx| read(tx.connection()))?;
        }
        let mut conn = self.connection();
        let tx = conn.transaction()?;
        let result = read(&tx)?;
        tx.commit()?;
        Ok(result)
    }

    pub fn delivery_authority_current(
        &self,
        id: &str,
        generation: u64,
    ) -> Result<bool, StoreError> {
        let conn = self.connection();
        let Some(intent) = load(&conn, id)? else {
            return Ok(false);
        };
        Ok(intent.generation == generation && authority(&conn, &intent)?)
    }

    pub fn delivery_intent_is_current(
        &self,
        id: &str,
        generation: u64,
    ) -> Result<bool, StoreError> {
        let conn = self.connection();
        let Some(intent) = load(&conn, id)? else {
            return Ok(false);
        };
        Ok(intent.generation == generation
            && matches!(intent.state.as_str(), "queued" | "provisioning")
            && authority(&conn, &intent)?
            && is_ready(&conn, &intent)?)
    }
}

fn candidate_page(
    conn: &Connection,
    after: i64,
    through: i64,
    limit: usize,
    excluded_projects: &[String],
) -> Result<Vec<(i64, DeliveryIntent)>, StoreError> {
    let excluded = serde_json::to_string(excluded_projects).expect("project keys serialize");
    let mut statement = conn.prepare_cached(
        "SELECT rowid, id, record FROM tracker_delivery_intents AS intent
           WHERE rowid > ?1 AND rowid <= ?2
             AND (state IN ('queued', 'provisioning') OR (state = 'waiting' AND EXISTS (
                 SELECT 1 FROM operations WHERE operation_id = intent.operation_id
             )))
             AND project_key NOT IN (SELECT value FROM json_each(?4))
           ORDER BY rowid LIMIT ?3",
    )?;
    let rows = statement.query_map(
        params![after, through, limit.clamp(1, 100) as i64, excluded],
        |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        },
    )?;
    rows.map(|row| {
        let (cursor, id, raw) = row?;
        Ok((
            cursor,
            tracker::decode(&raw, "tracker_delivery_intents", &id)?,
        ))
    })
    .collect()
}

fn invalid(message: &str) -> StoreError {
    StoreError::WaitingOnInvalid(message.into())
}

fn load(conn: &Connection, id: &str) -> Result<Option<DeliveryIntent>, StoreError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT record FROM tracker_delivery_intents WHERE id = ?1",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    raw.map(|raw| tracker::decode(&raw, "tracker_delivery_intents", id))
        .transpose()
}

pub(super) fn current(
    conn: &Connection,
    task_id: &str,
) -> Result<Option<DeliveryIntent>, StoreError> {
    let raw: Option<(String, String)> = conn.query_row("SELECT id, record FROM tracker_delivery_intents WHERE task_id = ?1 AND state <> 'cancelled' ORDER BY generation DESC LIMIT 1", [task_id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    raw.map(|(id, raw)| tracker::decode(&raw, "tracker_delivery_intents", &id))
        .transpose()
}

fn require(conn: &Connection, id: &str, generation: u64) -> Result<DeliveryIntent, StoreError> {
    let intent = load(conn, id)?.ok_or_else(|| invalid("delivery intent not found"))?;
    if intent.generation != generation || !authority(conn, &intent)? {
        return Err(invalid("stale delivery intent"));
    }
    Ok(intent)
}

pub(super) fn check_completion_authority(
    conn: &Connection,
    task_id: &str,
    id: &str,
    generation: u64,
) -> Result<(), StoreError> {
    let intent = require(conn, id, generation)?;
    if task_id != intent.task_id
        || !is_ready(conn, &intent)?
        || (intent.state != "delivered" && !has_receipt(conn, &intent)?)
    {
        return Err(StoreError::TaskEditRejected(
            "conflict: task delivery is no longer actionable".into(),
        ));
    }
    Ok(())
}

fn task(conn: &Connection, intent: &DeliveryIntent) -> Result<Option<Task>, StoreError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT record FROM tracker_tasks WHERE id = ?1 AND project_key = ?2",
            params![intent.task_id, intent.project_path],
            |r| r.get(0),
        )
        .optional()?;
    raw.map(|raw| tracker::decode(&raw, "tracker_tasks", &intent.task_id))
        .transpose()
}

fn authority(conn: &Connection, intent: &DeliveryIntent) -> Result<bool, StoreError> {
    if intent.state == "cancelled" {
        return Ok(false);
    }
    let Some(task) = task(conn, intent)? else {
        return Ok(false);
    };
    if task.is_finished() {
        return Ok(false);
    }
    let newer: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM tracker_delivery_intents WHERE task_id = ?1 AND generation > ?2)", params![intent.task_id, intent.generation as i64], |r| r.get(0))?;
    Ok(!newer)
}

fn has_receipt(conn: &Connection, intent: &DeliveryIntent) -> Result<bool, StoreError> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM operations WHERE operation_id=?1)",
        [&intent.operation_id],
        |r| r.get(0),
    )
    .map_err(Into::into)
}

fn is_ready(conn: &Connection, intent: &DeliveryIntent) -> Result<bool, StoreError> {
    Ok(!super::waiting_on::is_blocked(
        conn,
        &intent.task_id,
        &intent.project_path,
    )?)
}

fn write(conn: &Connection, intent: &DeliveryIntent) -> Result<(), StoreError> {
    conn.execute("INSERT INTO tracker_delivery_intents(id,task_id,project_key,generation,operation_id,state,record) VALUES (?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(id) DO UPDATE SET state = ?6, record = ?7", params![intent.id,intent.task_id,intent.project_path,intent.generation as i64,intent.operation_id,intent.state,serde_json::to_string(intent).expect("delivery serializes")])?;
    super::task_summaries::metadata_refresh(conn, &intent.task_id)
}

impl ReadTransaction<'_> {
    pub fn current_delivery_intent(
        &self,
        task_id: &str,
    ) -> Result<Option<DeliveryIntent>, StoreError> {
        current(self.connection(), task_id)
    }
}
