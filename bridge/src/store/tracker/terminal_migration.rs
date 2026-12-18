//! Repair legacy terminal rows before publishing read handles. Each batch
//! commits its cursor, record, attention and projections in one transaction.
use crate::store::{sync, task_summaries, tracker_asks, StoreError, StoreWriter};
use crate::tracker::{CLOSED_STATUS, DONE_STATUS};
use rusqlite::{params, OptionalExtension, Transaction};

const KEY: &str = "tracker_terminal_status_v1";
const BATCH: &str = "
SELECT t.id,t.status,t.state,
       CASE json_extract(r.record,'$.pull_request.status')
           WHEN 'merged' THEN 'done' WHEN 'closed' THEN 'closed' WHEN 'rejected' THEN 'closed'
           ELSE CASE WHEN t.status='done' THEN 'done' ELSE 'closed' END
       END,
       json_extract(r.record,'$.completion.completed_at')
FROM tracker_tasks t LEFT JOIN reviews r ON r.task_id=t.id
WHERE t.id>?1 AND (t.state='closed' OR t.status IN ('done','closed')
    OR json_extract(r.record,'$.pull_request.status') IN ('merged','closed','rejected'))
ORDER BY t.id LIMIT 128";

pub(in crate::store) fn migrate(writer: &StoreWriter) -> Result<(), StoreError> {
    let mut position: String = writer
        .connection()
        .query_row("SELECT value FROM meta WHERE key=?1", [KEY], |row| {
            row.get(0)
        })
        .optional()?
        .unwrap_or_default();
    while position != "done" {
        position = writer.transaction(|tx| repair_batch(tx, &position))?;
    }
    Ok(())
}

fn repair_batch(tx: &Transaction<'_>, after: &str) -> Result<String, StoreError> {
    let tasks = tx
        .prepare_cached(BATCH)?
        .query_map([after], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, Option<String>>(4)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    for (id, old_status, old_state, status, review_completed_at) in &tasks {
        repair(tx, id, status, review_completed_at.as_deref())?;
        if status != old_status || (status == CLOSED_STATUS) != (old_state == "closed") {
            crate::store::waiting_on::reconcile_repaired_terminal(tx, id)?;
            task_summaries::task_dependents_refresh(tx, id)?;
            task_summaries::task_prerequisites_refresh(tx, id)?;
        }
    }
    let position = tasks.last().map_or("done", |(id, ..)| id.as_str());
    tx.execute(
        "INSERT OR REPLACE INTO meta (key,value) VALUES(?1,?2)",
        params![KEY, position],
    )?;
    Ok(position.into())
}

fn repair(
    tx: &Transaction<'_>,
    id: &str,
    status: &str,
    review_at: Option<&str>,
) -> Result<(), StoreError> {
    if status == DONE_STATUS {
        tx.prepare_cached(
            "UPDATE tracker_tasks SET status='done',state='open',
             record=json_set(record,'$.status','done','$.state','open','$.closed_at',NULL,
                             '$.done_at',COALESCE(?2,json_extract(record,'$.done_at')))
             WHERE id=?1 AND (status<>'done' OR state<>'open' OR json_extract(record,'$.closed_at') IS NOT NULL)",
        )?.execute(params![id, review_at])?;
    } else {
        tx.prepare_cached(
            "UPDATE tracker_tasks SET status='closed',state='closed',
             record=json_set(json_remove(record,'$.done_at'),'$.status','closed','$.state','closed',
                             '$.closed_at',COALESCE(?2,json_extract(record,'$.closed_at'),updated_at))
             WHERE id=?1 AND (status<>'closed' OR state<>'closed' OR json_extract(record,'$.done_at') IS NOT NULL
                             OR json_extract(record,'$.closed_at') IS NULL)",
        )?.execute(params![id, review_at])?;
    }
    // Bypass lifecycle and reconcile hooks. This repairs the stored meaning of
    // a historical outcome without adding events or dispatching old notices.
    sync::touch_task(tx, id, false)?;
    tracker_asks::clear_finished_asks(tx, id)?;
    task_summaries::task_refresh(tx, id)
}
