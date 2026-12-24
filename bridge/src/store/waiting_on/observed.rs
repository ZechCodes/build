//! Caller-owned board inputs prepared in the transaction changing the graph.

use super::*;
use crate::store::task_receipts::{ObservedTaskMutation, TaskReceipt};
use crate::store::task_secret_receipts::{ObservedTaskCreate, TaskSecretMutation};
use crate::store::{
    ReadTransaction, TaskEditFootprint, TaskSecretAcceptance, TaskSecretRequest,
    TrackerTaskPublication,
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
        self.create_observed_task_with_receipt(request, prepare, |tx, task| {
            Ok(TaskSecretAcceptance {
                task_id: task.id.clone(),
                task_number: task.number,
                comment_id: None,
                secrets: bind(tx, task)?,
            })
        })
    }

    pub(crate) fn create_observed_task_with_receipt<'a, R: TaskReceipt>(
        &self,
        request: Option<&R>,
        prepare: impl FnOnce(&ReadTransaction<'_>) -> Result<ObservedTaskCreate<'a>, StoreError>,
        accept: impl FnOnce(&Transaction<'_>, &Task) -> Result<R::Acceptance, StoreError>,
    ) -> Result<ObservedTaskMutation<TrackerTaskPublication, R::Acceptance>, StoreError> {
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
            let acceptance = request.map(|_| accept(tx, &task)).transpose()?;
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

    pub(crate) fn save_task_placement_observed(
        &self,
        task: &Task,
        events: &[TaskEvent],
        prerequisites: &[WaitingOnEdge],
        actor: &Actor,
        admitted: Option<&TaskEditFootprint>,
    ) -> Result<(TrackerTaskPublication, Vec<TaskEvent>), StoreError> {
        #[cfg(test)]
        crate::store::reviews::lifecycle::pause_task_activity_save();
        self.in_waiting_on_transaction(|tx| {
            let read = ReadTransaction::new(tx);
            let current = require_task(tx, &task.project_path, &task.id)?;
            crate::store::tracker::check_task_row_version(tx, task)?;
            check_placement_footprint(&read, &current, task, prerequisites, admitted)?;
            let (saved, additional) = crate::store::reviews::lifecycle::save_activity_in_tx(
                tx,
                task,
                &[],
                events,
                actor,
                None,
                &task.updated_at,
            )?;
            let saved = if prerequisites.is_empty() {
                saved
            } else {
                graph::edit(tx, &saved, prerequisites, &[], actor, &task.updated_at)?;
                require_task(tx, &task.project_path, &task.id)?
            };
            let publication = read.tracker_task_publication(saved, &[])?;
            Ok((publication, additional))
        })
    }
}

fn check_placement_footprint(
    read: &ReadTransaction<'_>,
    current: &Task,
    proposed: &Task,
    prerequisites: &[WaitingOnEdge],
    admitted: Option<&TaskEditFootprint>,
) -> Result<(), StoreError> {
    if let Some(admitted) = admitted {
        let Some(mut footprint) = read.task_edit_footprint(current, proposed)? else {
            return Err(StoreError::TaskRowChanged {
                task_id: current.id.clone(),
            });
        };
        footprint.tasks.extend(
            prerequisites
                .iter()
                .map(|edge| crate::renamed_ids::current_id(edge.task_id().trim())),
        );
        if !admitted.covers(&footprint) {
            return Err(StoreError::TaskRowChanged {
                task_id: current.id.clone(),
            });
        }
    } else if let Some(parent) = proposed
        .links
        .parent_task_id
        .as_deref()
        .filter(|parent| current.links.parent_task_id.as_deref() != Some(*parent))
    {
        // Device admission still does not serialize a separate Store writer.
        crate::tracker::placement::checked_parent_chain(current, parent, |id| {
            read.load_tracker_task(id)
                .map_err(|error| error.to_string())
        })
        .map_err(StoreError::TaskEditRejected)?;
    }
    Ok(())
}
