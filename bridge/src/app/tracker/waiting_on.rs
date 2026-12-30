//! Client-independent dependency reconciliation. Slow SQLite work stays off
//! tokio workers; each app-lock section processes at most one fan-out page.
use super::{PreparedWatchedTask, StoredAnswer};
use crate::app::read_context::ReadContext;
use crate::app::scopes::{OwnerChain, Reservation, ScopeKey, ScopeLevel, ScopeSet};
use crate::app::{off_the_workers, AppMutex, AppState};
use crate::store::{ReadConnection, ReadTransaction, StoreError};
use crate::timing::{FrameClock, LoggedAppLock};
use crate::tracker::Task;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Weak};
use std::time::Duration;

const PAGE_SIZE: usize = 100;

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
    let _timer = clock.frame("tasks.waiting_on.reconcile");
    Some((|| {
        let store = state.store().ok_or("tasks need a durable store")?;
        let pool = store.read_pool();
        let Some(mut reader) = pool.try_acquire() else {
            return Ok(false);
        };
        let (reconcile, publish) = reader
            .read(|read| read.waiting_on_work())
            .stored()?
            .stored()?;
        drop(reader);
        let pending = if reconcile {
            let mut lifecycle = None;
            let page = store
                .try_reconcile_waiting_on(PAGE_SIZE, || {
                    let discovery = ScopeSet::builder()
                        .shared(&OwnerChain::default(), ScopeLevel::Device)
                        .build();
                    let app = state
                        .try_scoped("tasks.waiting_on.capture", discovery)
                        .ok()?;
                    lifecycle = Some(state.signals().try_dependency_reconciliation()?);
                    Some(app.archived_project_keys())
                })
                .stored()?;
            // Only archive and deletion were fenced through SQLite commit.
            drop(lifecycle);
            let Some(page) = page else { return Ok(false) };
            page.pending
        } else {
            false
        };
        between_batches();
        if !reconcile && !publish {
            return Ok(false);
        }

        // Borrow a reader before consuming durable invalidations. Under read
        // pool pressure the next service tick can still publish the whole page.
        let Some(mut reader) = pool.try_acquire() else {
            return Ok(false);
        };
        let Some(changes) = store.try_take_waiting_on_changes(PAGE_SIZE).stored()? else {
            return Ok(false);
        };
        let pending = pending || changes.len() == PAGE_SIZE;
        if !changes.is_empty() {
            let targets = with_cleared_ancestors(&mut reader, changes);
            let timer = clock.frame("tasks.waiting_on.publish");
            for batch in targets.chunks(PAGE_SIZE) {
                publish_batch(&state, &timer, &mut reader, batch);
            }
        }
        Ok(pending)
    })())
}

/// Shared Device and every changed task. A task with no resolvable owner
/// falls back to the whole device.
fn publish_claims(context: &ReadContext, changes: &[(String, String)]) -> Option<ScopeSet> {
    let mut set = ScopeSet::builder().shared(&OwnerChain::default(), ScopeLevel::Device);
    for (_, task) in changes {
        let owner = context
            .resolve_scope_owner(Some(&ScopeKey::Task(task.clone())), None)
            .ok()?;
        set = set.exclusive(&owner, ScopeLevel::Task);
    }
    Some(set.build())
}

fn with_cleared_ancestors(
    reader: &mut ReadConnection,
    changes: Vec<(String, String)>,
) -> Vec<(String, String)> {
    let loaded = reader.read(|read| {
        let mut affected = BTreeSet::new();
        for (key, task) in &changes {
            affected.insert((key.clone(), task.clone()));
            for ancestor in read.task_stall_ancestor_ids(key, task)? {
                affected.insert((key.clone(), ancestor));
            }
        }
        Ok::<_, StoreError>(affected.into_iter().collect())
    });
    match loaded.and_then(std::convert::identity) {
        Ok(affected) => affected,
        Err(error) => {
            eprintln!("dependency publication ancestors: {error}");
            changes
        }
    }
}

fn publish_batch(
    state: &AppMutex,
    timer: &crate::timing::FrameTimer,
    reader: &mut ReadConnection,
    batch: &[(String, String)],
) {
    // Claim affected tasks before loading their rows, so a competing task
    // writer cannot publish newer rows between this read and installation.
    let app = state
        .reserve_published(timer, |context| publish_claims(context, batch))
        .unwrap_or_else(|_| timer.lock(state));
    let targets: Vec<_> = batch
        .iter()
        .filter_map(|(key, task)| Some((key, app.project_by_key(key)?.id.clone(), task)))
        .collect();
    let initialized = app.snapshot_projection_initialized();
    let grant = Reservation::from(app);
    let watched = initialized.then(|| {
        reader
            .read(|read| {
                targets
                    .iter()
                    .map(|(key, project, task)| {
                        Ok(read
                            .tracker_task_inbox_observation(key, task)?
                            .as_ref()
                            .and_then(|observation| {
                                PreparedWatchedTask::render(project, observation, None)
                            }))
                    })
                    .collect::<Result<Vec<_>, StoreError>>()
            })
            .and_then(std::convert::identity)
    });
    let app = timer.lock_reserved(state, grant);
    app.note_task_admission_keys(
        targets
            .iter()
            .map(|(key, _, task)| (task.as_str(), key.as_str())),
    );
    match watched {
        Some(Ok(rows)) => {
            for ((_, project, task), row) in targets.iter().zip(rows) {
                app.install_snapshot_watched_task_row(
                    project,
                    task,
                    row.map(|row| row.install(&app)),
                );
            }
            app.publish_task_snapshot_projection();
        }
        Some(Err(error)) => eprintln!("dependency publication task observations: {error}"),
        None => {}
    }
    let mut notices = BTreeMap::<_, Vec<_>>::new();
    for (_, project, task) in targets {
        notices.entry(project).or_default().push(task.clone());
    }
    for (project, tasks) in notices {
        app.changes.note_tasks(&project, &tasks);
    }
}
