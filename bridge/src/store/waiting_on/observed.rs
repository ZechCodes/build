//! Caller-owned board inputs prepared in the transaction changing the graph.

use super::*;
use crate::store::task_secret_receipts::{ObservedTaskCreate, TaskSecretMutation};
use crate::store::{
    ReadTransaction, TaskSecretAcceptance, TaskSecretRequest, TrackerTaskPublication,
};
use crate::thread::MessageSecret;
use rusqlite::Transaction;

impl Store {
    pub(crate) fn create_tracker_task_waiting_on_observed(
        &self,
        draft: Task,
        events: &[TaskEvent],
        waiting_on: &[WaitingOnEdge],
    ) -> Result<TrackerTaskPublication, StoreError> {
        self.create_tracker_task_waiting_on_with_receipt(
            None,
            |_| {
                Ok(ObservedTaskCreate {
                    draft,
                    events: events.into(),
                    waiting_on: waiting_on.into(),
                })
            },
            |_, _| unreachable!("ordinary task creation has no bindings"),
        )
        .map(TaskSecretMutation::into_ordinary)
    }

    /// Prepare under the writer snapshot after receipt admission.
    pub(crate) fn create_tracker_task_waiting_on_with_receipt<'a>(
        &self,
        request: Option<&TaskSecretRequest>,
        prepare: impl FnOnce(&ReadTransaction<'_>) -> Result<ObservedTaskCreate<'a>, StoreError>,
        bind: impl FnOnce(&Transaction<'_>, &Task) -> Result<Vec<MessageSecret>, StoreError>,
    ) -> Result<TaskSecretMutation<TrackerTaskPublication>, StoreError> {
        if let Some(request) = request {
            request.require_create()?;
        }
        self.observe_task_mutation(request, |tx| {
            let ObservedTaskCreate {
                draft,
                events,
                waiting_on,
            } = prepare(&ReadTransaction::new(tx))?;
            if let Some(request) = request {
                request.check_write_target(&draft)?;
            }
            let task = create_task_in_tx(tx, draft, &events, &waiting_on)?;
            let acceptance = if request.is_some() {
                Some(TaskSecretAcceptance {
                    task_id: task.id.clone(),
                    task_number: task.number,
                    comment_id: None,
                    secrets: bind(tx, &task)?,
                })
            } else {
                None
            };
            let observed = ReadTransaction::new(tx).tracker_task_publication(task, &[])?;
            Ok((observed, acceptance))
        })
    }

    pub(crate) fn edit_waiting_on_observed(
        &self,
        prepared: &Task,
        add: &[WaitingOnEdge],
        remove: &[String],
        actor: &Actor,
        now: &str,
    ) -> Result<TrackerTaskPublication, StoreError> {
        self.in_waiting_on_transaction(|tx| {
            let mut task = require_task(tx, &prepared.project_path, &prepared.id)?;
            task.identities.extend(prepared.identities.clone());
            super::super::tracker::write_tracker_task(tx, &task)?;
            graph::edit(tx, &task, add, remove, actor, now)?;
            let task = require_task(tx, &prepared.project_path, &prepared.id)?;
            ReadTransaction::new(tx).tracker_task_publication(task, remove)
        })
    }

    pub(crate) fn save_tracker_task_waiting_on_observed(
        &self,
        task: &Task,
        comments: &[TaskComment],
        events: &[TaskEvent],
        add: &[WaitingOnEdge],
        remove: &[String],
        actor: &Actor,
    ) -> Result<(TrackerTaskPublication, Vec<TaskEvent>), StoreError> {
        #[cfg(test)]
        crate::store::reviews::lifecycle::pause_task_activity_save();
        self.in_waiting_on_transaction(|tx| {
            let (task, additional) =
                save_activity_and_dependencies(tx, task, comments, events, add, remove, actor)?;
            let publication = ReadTransaction::new(tx).tracker_task_publication(task, remove)?;
            Ok((publication, additional))
        })
    }
}
