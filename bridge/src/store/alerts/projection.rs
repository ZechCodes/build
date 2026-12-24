//! What clients that know only mentions read, kept in step with each alert:
//! `ask_pending` on the comment that asked, and the rows an alert counts on.

use super::super::{task_summaries, tracker_asks, StoreError};
use super::is_users_open_ask;
use crate::alert::{Alert, AlertPlace, AlertSource};
use rusqlite::{params, OptionalExtension, Transaction};

pub(super) fn sync_comment(tx: &Transaction<'_>, alert: &Alert) -> Result<(), StoreError> {
    let AlertSource::Task {
        task_id,
        comment_id: Some(comment_id),
        ..
    } = &alert.source
    else {
        return Ok(());
    };
    let pending = is_users_open_ask(alert);
    let stored: Option<bool> = tx
        .prepare_cached(
            "SELECT COALESCE(json_extract(record,'$.ask_pending'),0) FROM tracker_comments WHERE id=?1",
        )?
        .query_row([comment_id], |row| row.get(0))
        .optional()?;
    if stored.is_none_or(|stored| stored == pending) {
        return Ok(());
    }
    super::super::sync::touch_task(tx, task_id, true)?;
    let update = if pending {
        "UPDATE tracker_comments SET record=json_set(record,'$.ask_pending',json('true')) WHERE id=?1"
    } else {
        "UPDATE tracker_comments SET record=json_remove(record,'$.ask_pending') WHERE id=?1"
    };
    tx.prepare_cached(update)?.execute(params![comment_id])?;
    if !pending {
        tracker_asks::advance_resolution(tx, task_id)?;
    }
    task_summaries::ask_resolution_changed(tx, task_id)
}

/// Recount the task an alert was raised on.
pub(super) fn recount_task(tx: &Transaction<'_>, alert: &Alert) -> Result<(), StoreError> {
    let AlertSource::Task {
        task_id,
        comment_id,
        ..
    } = &alert.source
    else {
        return Ok(());
    };
    // The comment is read with its alert, so an open copy of the task is out of
    // date even when the task's own row did not change.
    super::super::sync::touch_task(tx, task_id, comment_id.is_some())?;
    task_summaries::alerts_changed(tx, task_id)
}

/// Publish the rows a bubble moved on or off.
pub(super) fn touch_place(tx: &Transaction<'_>, place: &AlertPlace) -> Result<(), StoreError> {
    if let Some(agent_id) = &place.agent_id {
        super::super::sync::touch_device_agent(tx, agent_id)?;
    }
    if let Some(task_id) = place.task_ids.first() {
        super::super::sync::touch_task(tx, task_id, false)?;
    }
    Ok(())
}
