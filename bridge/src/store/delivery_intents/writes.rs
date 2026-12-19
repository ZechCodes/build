use super::*;
use crate::tracker::{TaskEvent, TaskEventKind};
use rusqlite::Transaction;
use serde_json::json;

impl Store {
    /// Assignment and its authority land together; live graph determines state.
    pub fn accept_delivery_intent(
        &self,
        task: &Task,
        events: &[TaskEvent],
        intent: DeliveryIntent,
    ) -> Result<DeliveryIntent, StoreError> {
        self.accept_delivery_intent_observed(task, events, intent, None)
            .map(|(intent, _, _)| intent)
    }

    pub(crate) fn accept_delivery_intent_observed(
        &self,
        task: &Task,
        events: &[TaskEvent],
        mut intent: DeliveryIntent,
        admitted: Option<&crate::store::TaskEditFootprint>,
    ) -> Result<
        (
            DeliveryIntent,
            crate::store::TrackerTaskPublication,
            Vec<TaskEvent>,
        ),
        StoreError,
    > {
        self.in_waiting_on_transaction(|tx| {
            if task.is_finished() || intent.task_id != task.id || intent.project_path != task.project_path {
                return Err(invalid("delivery requires its open unfinished project task"));
            }
            if matches!(intent.target.get("kind").and_then(Value::as_str), None | Some("user")) {
                return Err(invalid("delivery requires an explicit agent target"));
            }
            check_delivery_footprint(&ReadTransaction::new(tx), task, admitted)?;
            let generation: i64 = tx.query_row("SELECT COALESCE(MAX(generation),0)+1 FROM tracker_delivery_intents WHERE task_id=?1", [&task.id], |r| r.get(0))?;
            if !intent.id.is_empty() && load(tx, &intent.id)?.is_some() {
                return Err(invalid("a new assignment requires a new delivery identity"));
            }
            lifecycle::cancel_task(tx, &task.id)?;
            let (task, additional) = crate::store::reviews::lifecycle::save_activity_in_tx(
                tx, task, &[], events, &intent.actor, None, &task.updated_at,
            )?;
            intent.generation = generation as u64;
            if intent.id.is_empty() { intent.id = format!("td-{}", uuid::Uuid::new_v4().simple()); }
            if intent.operation_id.is_empty() { intent.operation_id = format!("op-{}", uuid::Uuid::new_v4()); }
            intent.state = if is_ready(tx, &intent)? { "queued" } else { "waiting" }.into();
            intent.error = None;
            intent.reservation = Value::Null;
            intent.admitted = None;
            write(tx, &intent)?;
            crate::store::waiting_on::note_assignment_change(tx, &task.id, &task.updated_at)?;
            if intent.state == "waiting" {
                let event = TaskEvent::new(&task.id, intent.actor.clone(), TaskEventKind::DispatchDeferred, json!({"delivery_id":intent.id,"generation":intent.generation,"target":intent.target}), &task.updated_at);
                tracker::append_activity(tx, &[], &[event])?;
            }
            let observation = crate::store::ReadTransaction::new(tx).tracker_task_publication(task, &[])?;
            Ok((intent, observation, additional))
        })
    }

    pub fn claim_delivery_intent(
        &self,
        id: &str,
        generation: u64,
    ) -> Result<Option<DeliveryIntent>, StoreError> {
        match self.claim_delivery_intent_observed(id, generation)? {
            DeliveryClaim::Claimed(intent) => Ok(Some(intent)),
            DeliveryClaim::Reblocked(_) | DeliveryClaim::Unavailable => Ok(None),
        }
    }

    pub(crate) fn claim_delivery_intent_observed(
        &self,
        id: &str,
        generation: u64,
    ) -> Result<DeliveryClaim, StoreError> {
        self.claim_delivery_intent_scoped(id, generation, None)
    }

    pub(crate) fn claim_delivery_intent_scoped(
        &self,
        id: &str,
        generation: u64,
        admitted: Option<(&Task, &crate::store::TaskEditFootprint)>,
    ) -> Result<DeliveryClaim, StoreError> {
        self.in_waiting_on_transaction(|tx| {
            let Some(mut intent) = load(tx, id)? else {
                return Ok(DeliveryClaim::Unavailable);
            };
            if intent.generation != generation
                || !authority(tx, &intent)?
                || !can_claim_delivery(tx, &intent)?
            {
                return Ok(DeliveryClaim::Unavailable);
            }
            if let Some((admitted, footprint)) = admitted {
                let read = ReadTransaction::new(tx);
                let current = read
                    .load_tracker_task(&intent.task_id)?
                    .expect("authority checked");
                if current.row_version != admitted.row_version
                    || !read
                        .task_edit_footprint(&current, &current)?
                        .is_some_and(|actual| footprint.covers(&actual))
                {
                    return Ok(DeliveryClaim::Unavailable);
                }
            }
            if !is_ready(tx, &intent)? && !has_receipt(tx, &intent)? {
                intent.state = "waiting".into();
                write(tx, &intent)?;
                return Ok(DeliveryClaim::Reblocked(intent));
            }
            intent.state = "provisioning".into();
            write(tx, &intent)?;
            Ok(DeliveryClaim::Claimed(intent))
        })
    }

    /// Stable reservation identities may acquire additional recovery snapshots.
    /// An admitted request is completely immutable for the operation's lifetime.
    pub fn checkpoint_delivery_intent(
        &self,
        id: &str,
        generation: u64,
        reservation: Value,
        admitted: Option<Value>,
    ) -> Result<DeliveryIntent, StoreError> {
        self.in_waiting_on_transaction(|tx| {
            let mut intent = require(tx, id, generation)?;
            if intent.state == "delivered" {
                return Err(invalid("delivery already consumed"));
            }
            if !extends_reservation(&intent.reservation, &reservation)
                || (intent.admitted.is_some() && admitted != intent.admitted)
            {
                return Err(StoreError::OperationConflict {
                    operation_id: intent.operation_id,
                });
            }
            if let Some(frozen) = &admitted {
                if let Some(recipient) = intent.reservation.get("frozen_recipient") {
                    if *recipient != frozen_recipient(frozen) {
                        return Err(invalid("task delivery recipient conversation was reset"));
                    }
                }
                if intent.admitted.is_none() && !is_ready(tx, &intent)? {
                    return Err(StoreError::WaitingOnConflict);
                }
            }
            intent.reservation = reservation;
            intent.admitted = admitted;
            write(tx, &intent)?;
            Ok(intent)
        })
    }

    /// A change to required closure assessments invalidates an unadmitted brief. Keep its
    /// resources and operation identity, and never replace an admitted receipt.
    pub(crate) fn reset_stale_assessment(
        &self,
        id: &str,
        generation: u64,
    ) -> Result<Option<DeliveryIntent>, StoreError> {
        self.in_waiting_on_transaction(|tx| {
            let Some(mut intent) = load(tx, id)? else {
                return Ok(None);
            };
            if intent.generation != generation || !authority(tx, &intent)? {
                return Ok(None);
            }
            Ok(clear_stale_assessment(tx, &mut intent)?.then_some(intent))
        })
    }

    pub fn fail_delivery_intent(
        &self,
        id: &str,
        generation: u64,
        error: &str,
    ) -> Result<bool, StoreError> {
        self.fail_delivery_intent_observed(id, generation, error)
            .map(|observation| observation.is_some())
    }

    pub(crate) fn fail_delivery_intent_observed(
        &self,
        id: &str,
        generation: u64,
        error: &str,
    ) -> Result<Option<crate::store::TrackerTaskObservation>, StoreError> {
        self.in_waiting_on_transaction(|tx| {
            let Some(mut intent) = load(tx, id)? else {
                return Ok(None);
            };
            if intent.generation != generation
                || matches!(intent.state.as_str(), "failed" | "delivered")
                || !authority(tx, &intent)?
            {
                return Ok(None);
            }
            // Rebuild an outdated assessment on the next delivery pass.
            // Check it in this transaction so a newly closed prerequisite
            // cannot turn an otherwise ready delivery into a stale failure.
            if clear_stale_assessment(tx, &mut intent)? {
                return Ok(None);
            }
            let ready = matches!(intent.state.as_str(), "queued" | "provisioning")
                && is_ready(tx, &intent)?;
            // An accepted delivery is recoverable even if it has reblocked.
            if !ready && !has_receipt(tx, &intent)? {
                return Ok(None);
            }
            intent.state = "failed".into();
            intent.error = Some(error.into());
            write(tx, &intent)?;
            let event = TaskEvent::new(
                &intent.task_id,
                Actor::Build,
                TaskEventKind::DispatchFailed,
                json!({"delivery_id":id,"generation":generation,"error":error}),
                &super::super::now_rfc3339(),
            );
            tracker::append_activity(tx, &[], std::slice::from_ref(&event))?;
            notices::enqueue(tx, &intent.project_path, &event)?;
            let current = task(tx, &intent)?.expect("authority checked");
            ReadTransaction::new(tx)
                .tracker_task_observation(current)
                .map(Some)
        })
    }

    pub fn retry_delivery_intent(&self, id: &str) -> Result<DeliveryIntent, StoreError> {
        self.retry_saved_delivery(id, None)
    }

    pub(crate) fn retry_delivery_intent_checked(
        &self,
        expected: &DeliveryIntent,
    ) -> Result<DeliveryIntent, StoreError> {
        self.retry_saved_delivery(&expected.id, Some(expected))
    }

    fn retry_saved_delivery(
        &self,
        id: &str,
        expected: Option<&DeliveryIntent>,
    ) -> Result<DeliveryIntent, StoreError> {
        self.in_waiting_on_transaction(|tx| {
            let mut intent = load(tx, id)?.ok_or_else(|| invalid("delivery intent not found"))?;
            if !authority(tx, &intent)?
                || expected.is_some_and(|expected| {
                    intent.generation != expected.generation
                        || intent.task_id != expected.task_id
                        || intent.project_path != expected.project_path
                        || intent.target != expected.target
                })
            {
                return Err(invalid("stale delivery intent"));
            }
            if intent.state != "failed" {
                return Err(invalid("only the current failed delivery can be retried"));
            }
            intent.state = if is_ready(tx, &intent)? || has_receipt(tx, &intent)? {
                "queued"
            } else {
                "waiting"
            }
            .into();
            intent.error = None;
            write(tx, &intent)?;
            Ok(intent)
        })
    }

    pub fn settle_delivery_intent(
        &self,
        id: &str,
        generation: u64,
        task: &Task,
        events: &[TaskEvent],
    ) -> Result<bool, StoreError> {
        self.settle_delivery_intent_observed(id, generation, task, events)
            .map(|settled| settled.is_some())
    }

    pub(crate) fn settle_delivery_intent_observed(
        &self,
        id: &str,
        generation: u64,
        task: &Task,
        events: &[TaskEvent],
    ) -> Result<Option<(crate::store::TrackerTaskPublication, Vec<TaskEvent>)>, StoreError> {
        self.settle_delivery_intent_scoped(id, generation, task, events, None)
    }

    pub(crate) fn settle_delivery_intent_scoped(
        &self,
        id: &str,
        generation: u64,
        task: &Task,
        events: &[TaskEvent],
        admitted: Option<&crate::store::TaskEditFootprint>,
    ) -> Result<Option<(crate::store::TrackerTaskPublication, Vec<TaskEvent>)>, StoreError> {
        self.in_waiting_on_transaction(|tx| {
            let Some(mut intent) = load(tx, id)? else {
                return Ok(None);
            };
            if intent.generation != generation || !authority(tx, &intent)? {
                return Ok(None);
            }
            if intent.state == "delivered" {
                return Ok(None);
            }
            let Some(frozen) = intent
                .admitted
                .as_ref()
                .filter(|_| task.id == intent.task_id && task.project_path == intent.project_path)
            else {
                return Err(invalid("settlement requires its admitted task delivery"));
            };
            let read = crate::store::ReadTransaction::new(tx);
            check_delivery_footprint(&read, task, admitted)?;
            let receipt = read
                .operation(&intent.operation_id)?
                .ok_or_else(|| invalid("settlement requires its accepted delivery receipt"))?;
            check_frozen_request(frozen, &receipt)?;
            // Already admitted work may acquire a new blocker before receipt
            // recovery. Preserve the task column in that case; never repost.
            let mut saved = task.clone();
            if !is_ready(tx, &intent)? {
                saved.status = super::task(tx, &intent)?.expect("authority checked").status;
            }
            let settled_events: Vec<_> = events
                .iter()
                .filter(|event| event.kind != TaskEventKind::Moved || saved.status == task.status)
                .cloned()
                .collect();
            let (saved, additional) = crate::store::reviews::lifecycle::save_activity_in_tx(
                tx,
                &saved,
                &[],
                &settled_events,
                &intent.actor,
                None,
                &task.updated_at,
            )?;
            intent.state = "delivered".into();
            intent.error = None;
            write(tx, &intent)?;
            let observation = read.tracker_task_publication(saved, &[])?;
            Ok(Some((observation, additional)))
        })
    }
}

fn check_delivery_footprint(
    read: &ReadTransaction<'_>,
    proposed: &Task,
    admitted: Option<&crate::store::TaskEditFootprint>,
) -> Result<(), StoreError> {
    let Some(admitted) = admitted else {
        return Ok(());
    };
    let current = read
        .load_tracker_task(&proposed.id)?
        .ok_or_else(|| invalid("assignment task was removed"))?;
    if !read
        .task_edit_footprint(&current, proposed)?
        .is_some_and(|actual| admitted.covers(&actual))
    {
        return Err(StoreError::TaskEditRejected(
            "conflict: assignment owners changed during save".into(),
        ));
    }
    Ok(())
}

fn can_claim_delivery(tx: &Transaction, intent: &DeliveryIntent) -> Result<bool, StoreError> {
    match intent.state.as_str() {
        "queued" | "provisioning" => Ok(true),
        // Older explicit retries could park an intent with a saved receipt.
        "waiting" => has_receipt(tx, intent),
        _ => Ok(false),
    }
}

fn extends_reservation(before: &Value, after: &Value) -> bool {
    match (before, after) {
        (Value::Null, _) => true,
        (Value::Object(before), Value::Object(after)) => before.iter().all(|(key, value)| {
            after
                .get(key)
                .is_some_and(|next| extends_reservation(value, next))
        }),
        _ => before == after,
    }
}

pub(in crate::store) fn check_operation_admission(
    tx: &Transaction,
    receipt: &crate::operation::OperationReceipt,
) -> Result<(), StoreError> {
    let operation_id = &receipt.operation_id;
    let id: Option<String> = tx
        .query_row(
            "SELECT id FROM tracker_delivery_intents WHERE operation_id=?1",
            [operation_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(id) = id else {
        return Ok(());
    };
    let intent = load(tx, &id)?.expect("delivery selected");
    if !matches!(intent.state.as_str(), "queued" | "provisioning")
        || intent.admitted.is_none()
        || !authority(tx, &intent)?
        || !is_ready(tx, &intent)?
    {
        return Err(invalid("delivery no longer authorized for admission"));
    }
    if !assesses_current_closures(tx, &intent)? {
        return Err(StoreError::WaitingOnConflict);
    }
    check_frozen_receipt(&intent, receipt)
}

fn clear_stale_assessment(
    tx: &Transaction,
    intent: &mut DeliveryIntent,
) -> Result<bool, StoreError> {
    let Some(admitted) = &intent.admitted else {
        return Ok(false);
    };
    if has_receipt(tx, intent)? || assesses_current_closures(tx, intent)? {
        return Ok(false);
    }
    // Reset deletes the acceptance receipt. Clearing the brief must retain
    // the original address even if another worker refreezes it after restart.
    if intent.reservation.is_null() {
        intent.reservation = json!({});
    }
    intent
        .reservation
        .as_object_mut()
        .ok_or_else(|| invalid("invalid saved delivery reservation"))?
        .insert("frozen_recipient".into(), frozen_recipient(admitted));
    intent.admitted = None;
    write(tx, intent)?;
    Ok(true)
}

fn frozen_recipient(frozen: &Value) -> Value {
    let params = &frozen["params"];
    json!([
        params["entity_id"],
        params["agent_id"],
        params["conversation_id"],
        params["thread_id"]
    ])
}

fn assesses_current_closures(
    tx: &Transaction,
    intent: &DeliveryIntent,
) -> Result<bool, StoreError> {
    let assessed = intent
        .admitted
        .as_ref()
        .and_then(|frozen| frozen["assessed_prerequisite_ids"].as_array());
    let closed = crate::store::waiting_on::closed_approval_prerequisite_ids(tx, &intent.task_id)?;
    let Some(assessed) = assessed else {
        return Ok(closed.is_empty());
    };
    Ok(assessed.len() == closed.len()
        && closed.iter().all(|id| {
            assessed
                .iter()
                .any(|value| value.as_str() == Some(id.as_str()))
        }))
}

fn check_frozen_receipt(
    intent: &DeliveryIntent,
    receipt: &crate::operation::OperationReceipt,
) -> Result<(), StoreError> {
    let frozen = intent.admitted.as_ref().expect("admission checked");
    check_frozen_request(frozen, receipt)?;
    check_frozen_origin(frozen, receipt)
}

fn check_frozen_request(
    frozen: &Value,
    receipt: &crate::operation::OperationReceipt,
) -> Result<(), StoreError> {
    let params = &frozen["params"];
    if receipt.method != crate::operation::THREAD_POST_METHOD
        || params["entity_id"].as_str() != Some(&receipt.entity_id)
        || params["agent_id"].as_str() != Some(&receipt.agent_id)
        || params["conversation_id"].as_str() != Some(&receipt.conversation_id)
        || receipt.request_hash
            != crate::operation::thread_post_request_hash(
                params,
                &receipt.entity_id,
                &receipt.agent_id,
                &receipt.conversation_id,
            )
        || json!(receipt.requested_by) != frozen["requester"]
    {
        return Err(invalid("delivery receipt differs from frozen request"));
    }
    Ok(())
}

fn check_frozen_origin(
    frozen: &Value,
    receipt: &crate::operation::OperationReceipt,
) -> Result<(), StoreError> {
    let delivery = receipt
        .delivery
        .as_ref()
        .ok_or_else(|| invalid("delivery receipt lacks its payload"))?;
    let payload = delivery
        .payload
        .as_ref()
        .ok_or_else(|| invalid("delivery receipt lacks its messages"))?;
    if delivery.owner_id != receipt.entity_id
        || delivery.agent_id != receipt.agent_id
        || payload.messages.len() != 1
    {
        return Err(invalid("delivery payload differs from frozen target"));
    }
    let message = &payload.messages[0];
    if frozen["params"]["body"].as_str() != Some(&message.body)
        || json!(message.from_task) != frozen["envelope"]
        || json!(message.from_agent) != frozen["sender"]
    {
        return Err(invalid("delivery message differs from frozen origin"));
    }
    Ok(())
}
