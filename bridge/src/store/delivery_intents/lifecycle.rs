use super::*;
use crate::tracker::{Assignee, TaskEvent, TaskEventKind};
use rusqlite::Transaction;

pub(in crate::store) fn cancel_task(tx: &Transaction, task_id: &str) -> Result<(), StoreError> {
    if let Some(mut intent) = current(tx, task_id)? {
        intent.state = "cancelled".into();
        write(tx, &intent)?;
        crate::store::waiting_on::note_assignment_change(
            tx,
            task_id,
            &crate::store::now_rfc3339(),
        )?;
    }
    Ok(())
}

pub(in crate::store) fn note_task_write(tx: &Transaction, after: &Task) -> Result<(), StoreError> {
    let Some(intent) = current(tx, &after.id)? else {
        return Ok(());
    };
    let Some(before) = task(tx, &intent)? else {
        return Ok(());
    };
    let returned_to_ready =
        after.status == "ready" && matches!(before.status.as_str(), "in_progress" | "in_review");
    if after.is_finished() || after.assignee != before.assignee || returned_to_ready {
        cancel_task(tx, &after.id)?;
    }
    Ok(())
}

/// Assignment events retire authority but can never create it. The explicit
/// assignment API appends its events before inserting the replacement intent.
pub(in crate::store) fn note_activity(
    tx: &Transaction,
    events: &[TaskEvent],
) -> Result<(), StoreError> {
    for event in events
        .iter()
        .filter(|e| matches!(e.kind, TaskEventKind::Assigned | TaskEventKind::Unassigned))
    {
        cancel_task(tx, &event.task_id)?;
    }
    Ok(())
}

pub(in crate::store) fn reconcile_task(
    tx: &Transaction,
    task: &Task,
    blocked: bool,
    transition: Option<&TaskEvent>,
) -> Result<(), StoreError> {
    let current = current(tx, &task.id)?;
    if let Some(mut intent) = current.as_ref().cloned() {
        if task.is_finished() {
            cancel_task(tx, &task.id)?;
        } else if matches!(intent.state.as_str(), "waiting" | "queued" | "provisioning") {
            // Once admitted, only receipt recovery may consume this generation.
            intent.state = if blocked && !has_receipt(tx, &intent)? {
                "waiting"
            } else if intent.state == "provisioning" {
                "provisioning"
            } else {
                "queued"
            }
            .into();
            write(tx, &intent)?;
        }
    }
    if let Some(event) = transition {
        let unassigned_release =
            event.kind == TaskEventKind::Unblocked && task.assignee.is_none() && current.is_none();
        let tracker_release = event.kind == TaskEventKind::Unblocked && !task.trackers.is_empty();
        let consumed_holder = has_admitted_holder(tx, current.as_ref())?;
        let blocked_notice =
            event.kind == TaskEventKind::Blocked && (consumed_holder || !task.trackers.is_empty());
        let stopped_holder_release = event.kind == TaskEventKind::Unblocked
            && current.is_none()
            && holder_stopped_on_a_blocker(task);
        if blocked_notice || unassigned_release || tracker_release || stopped_holder_release {
            notices::enqueue(tx, &task.project_path, event)?;
        }
    }
    Ok(())
}

/// An agent holder of a Ready task with no live assignment stopped on its
/// waits: its earlier assignment was cancelled when it moved back to Ready.
/// The release is the one turn that tells it to resume.
pub(crate) fn holder_stopped_on_a_blocker(task: &Task) -> bool {
    task.status == "ready"
        && matches!(
            task.assignee,
            Some(Assignee::Agent { .. } | Assignee::ProjectAgent)
        )
}

fn has_admitted_holder(
    tx: &Transaction,
    intent: Option<&DeliveryIntent>,
) -> Result<bool, StoreError> {
    let Some(intent) = intent else {
        return Ok(false);
    };
    Ok(intent.state == "delivered" || has_receipt(tx, intent)?)
}

/// Retirement and project history deletion share one transaction, so neither
/// startup nor an off-lock completion can recover an orphaned assignment.
pub(in crate::store) fn cancel_project(tx: &Transaction, project: &str) -> Result<(), StoreError> {
    let affected = tx.prepare("SELECT DISTINCT task_id FROM tracker_delivery_intents WHERE project_key=?1 AND state<>'cancelled'")?
        .query_map([project], |row| row.get::<_,String>(0))?.collect::<Result<Vec<_>,_>>()?;
    tx.execute("UPDATE tracker_delivery_intents SET state='cancelled', record=json_set(record, '$.state', 'cancelled') WHERE project_key=?1 AND state <> 'cancelled'", [project])?;
    tx.execute("UPDATE tracker_delivery_notices SET state='cancelled', record=json_set(record, '$.state', 'cancelled') WHERE project_key=?1 AND state IN ('queued','waiting')", [project])?;
    for task in affected {
        crate::store::task_summaries::metadata_refresh(tx, &task)?;
    }
    Ok(())
}
