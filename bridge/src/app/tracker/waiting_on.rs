//! Client-independent dependency reconciliation. Slow SQLite work stays off
//! tokio workers; each app-lock section processes at most one fan-out page.
use super::StoredAnswer;
use crate::app::runtime::agents::scoped::drain::discover;
use crate::app::scopes::{
    ActiveReservation, OwnerChain, Reservation, ScopeKey, ScopeLevel, ScopeSet,
};
use crate::app::{off_the_workers, AppMutex, AppState};
use crate::store::{ReadTransaction, StoreError};
use crate::timing::{FrameClock, LoggedAppLock};
use crate::tracker::Task;
use serde_json::{json, Value};
use std::sync::{Arc, Weak};
use std::time::Duration;

impl AppState {
    #[cfg(test)]
    pub(in crate::app) fn pump_waiting_on_changes_for_test(
        state: &Arc<AppMutex>,
    ) -> Result<bool, String> {
        Self::pump_waiting_on_changes_between_batches_for_test(state, || {})
    }

    #[cfg(test)]
    pub(in crate::app) fn pump_waiting_on_changes_between_batches_for_test(
        state: &Arc<AppMutex>,
        between_batches: impl FnOnce(),
    ) -> Result<bool, String> {
        let clock = Arc::clone(
            &LoggedAppLock::lock_device_read(state, "tasks.waiting_on.test").frame_clock,
        );
        reconcile_page(&Arc::downgrade(state), &clock, between_batches)
            .ok_or("state disappeared".to_string())?
    }

    /// Graph facts and saved delivery state are read from persistence, including
    /// changes reconciled while no browser is connected.
    pub(super) fn extend_task_waiting_summary(
        &self,
        task: &Task,
        row: &mut Value,
    ) -> Result<(), String> {
        let store = self.tracker_store()?;
        let summary = store
            .waiting_on_summary(&task.project_path, &task.id)
            .stored()?;
        row["dependencies"] = serde_json::to_value(summary).map_err(|error| error.to_string())?;
        if let Some(intent) = store
            .current_delivery_intent(&task.id)
            .stored()?
            .filter(|intent| {
                matches!(
                    intent.state.as_str(),
                    "waiting" | "queued" | "provisioning" | "failed"
                )
            })
        {
            let state = match intent.state.as_str() {
                "provisioning" => "queued",
                state => state,
            };
            row["deferred_assignment"] =
                json!({"id":intent.id,"target":intent.target,"state":state,"error":intent.error});
        }
        self.extend_task_blocks_summary(task, row)
    }

    /// All task answers carry the same first bounded reverse page.
    pub(super) fn extend_task_blocks_summary(
        &self,
        task: &Task,
        row: &mut Value,
    ) -> Result<(), String> {
        let page = self
            .tracker_store()?
            .waiting_on_blocks(&task.project_path, &task.id, 20, None)
            .stored()?;
        row["dependencies"]["blocks"] = json!(page.blocks);
        if let Some(cursor) = page.next_cursor {
            row["dependencies"]["blocks_next_cursor"] = json!(cursor);
        }
        Ok(())
    }

    pub(super) fn task_holder_has_actionable_work(&self, task: &Task) -> Result<bool, String> {
        self.tracker_store()?
            .read_task_projection(|snapshot| holder_has_actionable_work(snapshot, task).stored())
    }

    /// Quiet pending holders still receive comments written to their task.
    pub(super) fn pending_task_delivery_holder(
        &self,
        task: &Task,
    ) -> Result<Option<String>, String> {
        let Some(intent) = self
            .tracker_store()?
            .current_delivery_intent(&task.id)
            .stored()?
        else {
            return Ok(None);
        };
        if intent.state == "delivered" || self.operation_receipt(&intent.operation_id)?.is_some() {
            return Ok(None);
        }
        Ok(self.pending_delivery_recipient(task, &intent))
    }

    pub(super) fn pending_delivery_recipient(
        &self,
        task: &Task,
        intent: &crate::store::DeliveryIntent,
    ) -> Option<String> {
        if let Some(agent) = intent.reservation["agent_id"].as_str().or_else(|| {
            task.assignee
                .as_ref()
                .and_then(crate::tracker::Assignee::agent_id)
        }) {
            return Some(agent.to_string());
        }
        if intent.target["kind"] == "project_agent" {
            let project = self.project_by_key(&task.project_path);
            return project
                .and_then(|project| self.project_conversation_run(&project.id))
                .and_then(|entity| self.project_pin(&entity))
                .map(str::to_string);
        }
        None
    }

    pub(in crate::app) fn spawn_waiting_on_service(state: &Arc<AppMutex>) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let (wakeup, clock) = {
            let app = LoggedAppLock::lock_device_read(state, "tasks.waiting_on.start");
            let Some(store) = &app.store else {
                return;
            };
            (
                Arc::clone(&store.waiting_on_wakeup),
                Arc::clone(&app.frame_clock),
            )
        };
        let weak = Arc::downgrade(state);
        runtime.spawn(async move {
            loop {
                let work = weak.clone();
                let clock = Arc::clone(&clock);
                match off_the_workers(move || reconcile_page(&work, &clock, || {})).await {
                    None => return,
                    Some(Ok(true)) => {
                        tokio::task::yield_now().await;
                        continue;
                    }
                    Some(Ok(false)) => {}
                    Some(Err(error)) => eprintln!("reconcile task dependencies: {error}"),
                }
                tokio::select! {
                    _ = wakeup.notified() => {},
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {},
                }
            }
        });
    }
}

/// Pending assignments and reblocked delivered tasks are not work the
/// holder can finish. Legacy assignments without intents remain actionable.
pub(super) fn holder_has_actionable_work(
    snapshot: &ReadTransaction<'_>,
    task: &Task,
) -> Result<bool, StoreError> {
    if snapshot
        .waiting_on_summary(&task.project_path, &task.id)?
        .blocked
    {
        return Ok(false);
    }
    let Some(intent) = snapshot.current_delivery_intent(&task.id)? else {
        return Ok(true);
    };
    Ok(intent.state == "delivered" || snapshot.operation(&intent.operation_id)?.is_some())
}

fn reconcile_page(
    weak: &Weak<AppMutex>,
    clock: &Arc<FrameClock>,
    between_batches: impl FnOnce(),
) -> Option<Result<bool, String>> {
    let state = weak.upgrade()?;
    let timer = clock.frame("tasks.waiting_on.reconcile");
    Some((|| {
        // Shared Device keeps archive and deletion out; project grants pass.
        let app = discover(&state, &timer);
        let store = app.tracker_store()?.clone();
        let excluded = app.archived_project_keys();
        // Keep archive and deletion stable through the page transaction.
        let active = ActiveReservation::enter(Reservation::from(app));
        let page = store
            .reconcile_waiting_on_excluding_projects(100, &excluded)
            .stored()?;
        drop(active);
        between_batches();

        let changes = store.take_waiting_on_changes(100).stored()?;
        if changes.is_empty() {
            return Ok(page.pending);
        }
        // Each notice claims its task, as a tracker write does.
        let app = LoggedAppLock::lock_planned(&state, "tasks.waiting_on.publish", |app| {
            publish_claims(app, &changes)
        });
        for (path, task_id) in &changes {
            if let Some(project) = app.project_by_key(path) {
                app.note_tasks_changed(&project.id, task_id);
            }
        }
        Ok(page.pending || changes.len() == 100)
    })())
}

/// Shared Device and every changed task. A task with no resolvable owner
/// falls back to the whole device.
fn publish_claims(app: &AppState, changes: &[(String, String)]) -> Option<ScopeSet> {
    let mut set = ScopeSet::builder().shared(&OwnerChain::default(), ScopeLevel::Device);
    for (_, task) in changes {
        let owner = app
            .resolve_scope_owner(Some(&ScopeKey::Task(task.clone())), None)
            .ok()?;
        set = set.exclusive(&owner, ScopeLevel::Task);
    }
    Some(set.build())
}
