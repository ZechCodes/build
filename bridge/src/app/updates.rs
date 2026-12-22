//! The narrow application adapter for bridge updates. Network work and the
//! independent helper are owned by `UpdateService`, never by the app mutex.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use crate::app::{off_the_workers, AppMutex, AppState};
use crate::execution::CallContext as SessionSender;
use crate::timing::LoggedAppLock;
use crate::update::{AdmissionGate, UpdateService, UpdateState, UpdateStatus};

impl AppState {
    pub fn with_update_service(mut self, updates: Arc<UpdateService>) -> Self {
        self.updates = Some(updates);
        self
    }

    pub fn update_service(&self) -> Option<Arc<UpdateService>> {
        self.updates.clone()
    }

    /// Tick the update service every `interval`, telling it whether an agent
    /// is mid-turn.
    pub fn spawn_update_checks(app: Arc<AppMutex>, interval: Duration) {
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(interval);
            loop {
                interval.tick().await;
                let checking = Arc::clone(&app);
                let (service, working_agents) = off_the_workers(move || {
                    let app = LoggedAppLock::lock_device_read(&checking, "update.check");
                    (app.update_service(), app.update_has_working_agents())
                })
                .await;
                if let Some(service) = service {
                    if let Err(error) = service.tick(working_agents).await {
                        eprintln!("bridge update tick: {error}");
                    }
                }
            }
        });
    }

    pub(in crate::app) fn update_admission(&self) -> Option<Arc<AdmissionGate>> {
        self.updates.as_ref().map(|service| service.admission())
    }

    /// A scheduled install waits for every kind of active agent turn, including
    /// a turn waiting in the dispatch queue and a router that has no tab yet.
    /// This is a snapshot, taken afresh by the update service's periodic tick;
    /// new work remains allowed while an update is scheduled.
    pub fn update_has_working_agents(&self) -> bool {
        if !self.delivery_queue.is_idle()
            || !self.router_sessions.is_empty()
            || self
                .session_registry
                .agent_working_roots()
                .iter()
                .any(|(_, working)| *working)
        {
            return true;
        }
        self.plans.values().any(|plan| {
            plan.agents
                .iter()
                .any(|agent| agent.working_since.is_some())
        }) || self
            .runs
            .values()
            .any(|run| run.agents.iter().any(|agent| agent.working_since.is_some()))
    }
}

pub(super) fn push_status(sender: &SessionSender, status: &UpdateStatus) -> bool {
    // Installing is published immediately before helper handoff. This notice
    // is advisory: the process may exit before a subscriber or carrier runs.
    if status.state == UpdateState::Installing {
        sender.push(json!({"type": "bridge.restarting"}));
    }
    sender.push(status_event(status))
}

pub(super) fn status_event(status: &UpdateStatus) -> Value {
    let mut event = serde_json::to_value(status).expect("update status serializes");
    event
        .as_object_mut()
        .expect("update status is an object")
        .insert("type".into(), json!("bridge.update_status"));
    event
}
