//! Sends on what a commit changed about alerts: to the apps, to the phone and
//! to the agents owed a notice. It works from what the store saved, so it needs
//! no client and a restart picks up where it stopped.

use super::feed::AlertFeed;
use super::{courier, phone};
use crate::alert::{Alert, AlertSource};
use crate::app::scopes::{ScopeKey, ScopeLevel, ScopeSet};
use crate::app::{off_the_workers, AppMutex, AppState, DeliveryRunner};
use crate::store::Store;
use crate::timing::{FrameClock, LoggedAppLock};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

const RECOVERY_INTERVAL: Duration = Duration::from_secs(30);
/// How soon a notice is tried again when its agent was busy.
const RETRY: Duration = Duration::from_secs(1);
const CHANGES_PER_READ: usize = 256;

/// Daemon-owned. The flag also stops blocking work already handed over when
/// the loop is cancelled.
pub struct AlertService {
    task: tokio::task::JoinHandle<()>,
    stopped: Arc<AtomicBool>,
}

impl Drop for AlertService {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
        self.task.abort();
    }
}

impl AppState {
    pub async fn spawn_alert_service(state: Arc<AppMutex>) -> Option<AlertService> {
        let weak = Arc::downgrade(&state);
        let mut sender = off_the_workers(move || AlertSender::new(&state)).await?;
        let wake = sender.store.alert_wakeup();
        let stopped = Arc::clone(&sender.stopped);
        let task = tokio::spawn(async move {
            loop {
                let Some(state) = weak.upgrade() else { return };
                let (returned, waiting) = off_the_workers(move || {
                    let waiting = sender.step(&state);
                    (sender, waiting)
                })
                .await;
                sender = returned;
                let pause = if waiting { RETRY } else { RECOVERY_INTERVAL };
                tokio::select! {
                    _ = wake.notified() => {},
                    _ = tokio::time::sleep(pause) => {},
                }
            }
        });
        Some(AlertService { task, stopped })
    }
}

pub(in crate::app) struct AlertSender {
    store: Store,
    clock: Arc<FrameClock>,
    feed: Arc<AlertFeed>,
    /// The last change the apps were sent. A new process starts at the newest:
    /// a session lists what is there when it connects.
    sent: u64,
    stopped: Arc<AtomicBool>,
}

impl AlertSender {
    pub(in crate::app) fn new(state: &AppMutex) -> Option<Self> {
        let app = LoggedAppLock::lock_device_read(state, "alerts.start");
        app.initialize_read_context();
        let store = app.store.clone()?;
        let sent = store.alert_revision().unwrap_or_else(|error| {
            eprintln!("read the alert revision: {error}");
            0
        });
        let sender = Self {
            store,
            clock: app.frame_clock.clone(),
            feed: Arc::clone(&app.alert_feed),
            sent,
            stopped: Arc::default(),
        };
        if let Err(error) = sender.recount() {
            eprintln!("count open alerts: {error}");
        }
        Some(sender)
    }

    /// Send everything due. Whether something has to wait for a busy agent.
    pub(in crate::app) fn step(&mut self, state: &Arc<AppMutex>) -> bool {
        if let Err(error) = self.publish_changes(state) {
            eprintln!("publish alert changes: {error}");
        }
        if self.is_stopped() {
            return false;
        }
        if let Err(error) = phone::send_due(state, &self.store) {
            eprintln!("send alert notifications: {error}");
        }
        let timer = self.clock.frame("alerts.notices");
        let waiting = courier::Courier {
            state,
            timer: &timer,
            store: &self.store,
            stopped: &self.stopped,
        }
        .run();
        DeliveryRunner::drain(state, &timer);
        state.settle_deferred_device_lifecycle(&timer);
        waiting
    }

    fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }

    /// Bring the counts agent rows show in step with the store.
    fn recount(&self) -> Result<Vec<String>, String> {
        let open = self.store.read_task_projection(|read| {
            read.alerts_open_by_agent()
                .map_err(|error| error.to_string())
        })?;
        Ok(self.feed.recount(open))
    }

    fn publish_changes(&mut self, state: &AppMutex) -> Result<(), String> {
        while !self.is_stopped() {
            let since = self.sent;
            let changed = self.store.read_task_projection(|read| {
                read.alerts_changed_since(since, CHANGES_PER_READ)
                    .map_err(|error| error.to_string())
            })?;
            let Some(newest) = changed.iter().map(|alert| alert.revision).max() else {
                return Ok(());
            };
            let recounted = self.recount()?;
            refresh_rows(state, &changed, recounted);
            for (project, alerts) in by_project(changed) {
                self.feed.publish(&project, newest, &alerts);
            }
            self.sent = newest;
        }
        Ok(())
    }
}

fn by_project(alerts: Vec<Alert>) -> BTreeMap<String, Vec<Alert>> {
    let mut projects = BTreeMap::<String, Vec<Alert>>::new();
    for alert in alerts {
        let of_project = projects.entry(alert.place.project_id.clone());
        of_project.or_default().push(alert);
    }
    projects
}

/// Have clients read again the rows these alerts show on. An app that knows
/// nothing of alerts sees them only there, as pending asks and unread counts.
fn refresh_rows(state: &AppMutex, alerts: &[Alert], recounted: Vec<String>) {
    let mut tasks = BTreeSet::new();
    let mut agents = BTreeSet::from_iter(recounted);
    for alert in alerts {
        match &alert.source {
            AlertSource::Task { task_id, .. } => {
                tasks.insert((&alert.place.project_id, task_id));
            }
            AlertSource::Agent { agent_id, .. } => {
                agents.insert(agent_id.clone());
            }
        }
    }
    for (project_id, task_id) in tasks {
        let app = LoggedAppLock::lock_planned(state, "alerts.task_row", |app: &AppState| {
            let key = ScopeKey::Task(task_id.clone());
            let owner = app.resolve_scope_owner(Some(&key), None).ok()?;
            Some(
                ScopeSet::builder()
                    .exclusive(&owner, ScopeLevel::Task)
                    .build(),
            )
        });
        app.note_tasks_changed(project_id, task_id);
    }
    if !agents.is_empty() {
        let app = LoggedAppLock::lock_device_read(state, "alerts.agent_rows");
        for agent_id in agents {
            if let Some(entity) = app.entity_of_agent(&agent_id) {
                app.changes.note_kind(&entity, crate::changes::Kind::State);
            }
        }
    }
}
