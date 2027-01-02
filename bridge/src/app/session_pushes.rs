//! The pushes `session.hello` starts for a greeted session:
//! `bridge.update_status`, `models.changed`, `icons.changed`, `harnesses.changed`,
//! `project.library_changed` and, while webhooks and alerts are offered,
//! `webhooks.changed` and `alerts.changed`. Each follows a service of its own,
//! so registering them needs nothing of `AppState`. The registry is a leaf
//! lock, shared by the app (session close and output cleanup) and the
//! session-control lane (#1549), which greets a reconnecting client while the
//! app mutex is held by someone else.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use tokio::runtime::Handle;
use tokio::task::JoinHandle;

use super::alerts::AlertFeed;
use crate::changes::{harnesses_changed_payload, library_changed_payload, models_changed_payload};
use crate::execution::CallContext as SessionSender;
use crate::harness::installed::Readings;
use crate::harness::inventory::Inventory;
use crate::project_library::ProjectLibrary;
use crate::update::UpdateService;
use crate::webhook_controls::WebhookSettings;

/// The services a greeted session's pushes follow, fixed once the app is
/// shared.
#[derive(Clone)]
pub(in crate::app) struct PushSources {
    pub(in crate::app) updates: Option<Arc<UpdateService>>,
    pub(in crate::app) readings: Arc<Readings>,
    pub(in crate::app) inventory: Arc<Inventory>,
    pub(in crate::app) library: Arc<ProjectLibrary>,
    /// Present only while webhooks are offered on a device with settings.
    pub(in crate::app) webhooks: Option<Arc<dyn WebhookSettings>>,
    /// Present only while alerts are offered.
    pub(in crate::app) alerts: Option<Arc<AlertFeed>>,
}

/// One push per greeted session: the context it pushes through and the task
/// following its service.
type ProducerMap = HashMap<String, (SessionSender, JoinHandle<()>)>;
type Producers = Mutex<ProducerMap>;

// A failed registration cannot disable cleanup or subsequent greetings.
fn registry(producers: &Producers) -> MutexGuard<'_, ProducerMap> {
    producers.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Default)]
pub(in crate::app) struct SessionPushes {
    pub(in crate::app) update: Producers,
    pub(in crate::app) models: Producers,
    spaces: Producers,
    space_changes: tokio::sync::watch::Sender<serde_json::Value>,
    icons: Producers,
    icon_changes: tokio::sync::watch::Sender<()>,
    pub(in crate::app) harnesses: Producers,
    pub(in crate::app) webhooks: Producers,
    pub(in crate::app) library: Producers,
    pub(in crate::app) alerts: Producers,
}

impl SessionPushes {
    /// Start (or restart) every push for `sender`. A greeting answered off
    /// any runtime has no one to watch for it; a real session is always
    /// greeted from one, which the caller names.
    pub(in crate::app) fn subscribe(
        &self,
        sources: &PushSources,
        sender: &SessionSender,
        runtime: Option<&Handle>,
    ) {
        let Some(runtime) = runtime else {
            return;
        };
        if !sender.events_are_live() {
            return;
        }
        if let Some(updates) = &sources.updates {
            self.subscribe_update_status(updates, sender, runtime);
        }
        let mut changes = self.space_changes.subscribe();
        Self::replace(&self.spaces, sender, |sender| {
            runtime.spawn(async move {
                while changes.changed().await.is_ok() {
                    let event = changes.borrow_and_update().clone();
                    if !sender.push(event) {
                        break;
                    }
                }
            })
        });
        self.subscribe_icons_changed(sender, runtime);
        self.subscribe_models_changed(&sources.readings, sender, runtime);
        self.subscribe_harnesses_changed(&sources.inventory, sender, runtime);
        self.subscribe_library_changed(&sources.library, sender, runtime);
        if let Some(settings) = &sources.webhooks {
            self.subscribe_webhooks_changed(settings.as_ref(), sender, runtime);
        }
        if let Some(alerts) = &sources.alerts {
            self.subscribe_alerts_changed(alerts, sender, runtime);
        }
    }

    /// Stop every push for `session_id`.
    pub(in crate::app) fn unsubscribe(&self, session_id: &str) {
        for producers in self.all() {
            if let Some((_, task)) = registry(producers).remove(session_id) {
                task.abort();
            }
        }
    }

    /// Stop the pushes whose event binding has ended.
    pub(in crate::app) fn prune_closed(&self) {
        for producers in self.all() {
            registry(producers).retain(|_, (context, task)| {
                if context.events_are_live() {
                    true
                } else {
                    task.abort();
                    false
                }
            });
        }
    }

    fn all(&self) -> [&Producers; 8] {
        [
            &self.update,
            &self.models,
            &self.spaces,
            &self.icons,
            &self.harnesses,
            &self.webhooks,
            &self.library,
            &self.alerts,
        ]
    }

    /// A single outstanding notification suffices. Every listener reads the
    /// current descriptor set, even after several changes in quick succession.
    fn subscribe_icons_changed(&self, sender: &SessionSender, runtime: &Handle) {
        let mut changes = self.icon_changes.subscribe();
        Self::replace(&self.icons, sender, |sender| {
            runtime.spawn(async move {
                while changes.changed().await.is_ok() {
                    if !sender
                        .push(serde_json::json!({"type": crate::changes::ICONS_CHANGED_EVENT}))
                    {
                        break;
                    }
                }
            })
        });
    }

    fn subscribe_update_status(
        &self,
        service: &Arc<UpdateService>,
        sender: &SessionSender,
        runtime: &Handle,
    ) {
        let mut updates = service.subscribe();
        Self::replace(&self.update, sender, |sender| {
            runtime.spawn(async move {
                let first = updates.borrow_and_update().clone();
                if !super::updates::push_status(&sender, &first) {
                    return;
                }
                while updates.changed().await.is_ok() {
                    let next = updates.borrow_and_update().clone();
                    if !super::updates::push_status(&sender, &next) {
                        break;
                    }
                }
            })
        });
    }

    /// What the client already holds is the catalog it asked for, so the
    /// answer standing now is not news.
    fn subscribe_models_changed(
        &self,
        readings: &Readings,
        sender: &SessionSender,
        runtime: &Handle,
    ) {
        let mut changes = readings.changes();
        changes.mark_unchanged();
        Self::replace(&self.models, sender, |sender| {
            runtime.spawn(async move {
                while changes.changed().await.is_ok() {
                    if !sender.push(models_changed_payload()) {
                        break;
                    }
                }
            })
        });
    }

    /// The snapshot standing now is the one the client will ask for.
    fn subscribe_harnesses_changed(
        &self,
        inventory: &Inventory,
        sender: &SessionSender,
        runtime: &Handle,
    ) {
        let mut changes = inventory.changes();
        changes.mark_unchanged();
        Self::replace(&self.harnesses, sender, |sender| {
            runtime.spawn(async move {
                while changes.changed().await.is_ok() {
                    let revision = *changes.borrow_and_update();
                    if !sender.push(harnesses_changed_payload(revision)) {
                        break;
                    }
                }
            })
        });
    }

    /// Each publish and removal from here on, in any project.
    fn subscribe_library_changed(
        &self,
        library: &ProjectLibrary,
        sender: &SessionSender,
        runtime: &Handle,
    ) {
        let mut changes = library.changes();
        Self::replace(&self.library, sender, |sender| {
            runtime.spawn(async move {
                while let Some(change) = changes.next().await {
                    if !sender.push(library_changed_payload(&change)) {
                        break;
                    }
                }
            })
        });
    }

    /// Each committed registry change from here on, with the session's
    /// bridge epoch.
    fn subscribe_webhooks_changed(
        &self,
        settings: &dyn WebhookSettings,
        sender: &SessionSender,
        runtime: &Handle,
    ) {
        let mut changes = settings.changes();
        Self::replace(&self.webhooks, sender, |sender| {
            runtime.spawn(async move {
                while let Some(change) = changes.next().await {
                    if !sender.push(change.payload(sender.bridge_epoch())) {
                        break;
                    }
                }
            })
        });
    }

    /// Each committed alert change from here on, in any project.
    fn subscribe_alerts_changed(&self, feed: &AlertFeed, sender: &SessionSender, runtime: &Handle) {
        let mut changes = feed.subscribe();
        Self::replace(&self.alerts, sender, |sender| {
            runtime.spawn(async move {
                while let Some(change) = changes.next().await {
                    if !sender.push(change) {
                        break;
                    }
                }
            })
        });
    }

    /// Idempotent: a client may greet again after a reconnect, and its newer
    /// binding retires the older push.
    fn replace(
        producers: &Producers,
        sender: &SessionSender,
        spawn: impl FnOnce(SessionSender) -> JoinHandle<()>,
    ) {
        let context = sender.event_context();
        let task = spawn(context.clone());
        // Close removes entries under this lock. If it already ran while
        // spawning, discard this task without displacing a newer binding.
        let mut entries = registry(producers);
        if !context.events_are_live() {
            task.abort();
            return;
        }
        let previous = entries.insert(sender.session_id().to_string(), (context, task));
        drop(entries);
        if let Some((_, previous)) = previous {
            previous.abort();
        }
    }
}

impl super::AppState {
    pub(in crate::app) fn notify_project_space(&self, id: &str, space: &str) {
        self.session_pushes
            .space_changes
            .send_replace(serde_json::json!({
                "type": crate::changes::SPACE_CHANGED_EVENT, "project_id":id, "space_id":space,
            }));
    }

    pub(crate) fn notify_icons_changed(&self) {
        self.session_pushes.icon_changes.send_replace(());
    }

    /// The services a greeted session's pushes follow.
    pub(in crate::app) fn push_sources(&self) -> PushSources {
        PushSources {
            updates: self.updates.clone(),
            readings: Arc::clone(&self.cli_readings),
            inventory: Arc::clone(&self.harness_inventory),
            library: Arc::clone(&self.project_library),
            webhooks: self.offered_webhook_settings(),
            alerts: crate::api::v1::alerts::enabled().then(|| Arc::clone(&self.alert_feed)),
        }
    }

    /// Start `sender`'s pushes on the runtime this is called from.
    pub(in crate::app) fn subscribe_session_pushes(&self, sender: &SessionSender) {
        let runtime = Handle::try_current().ok();
        self.session_pushes
            .subscribe(&self.push_sources(), sender, runtime.as_ref());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::execution::session::Opening;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[tokio::test]
    async fn close_during_spawn_leaves_no_producer() {
        let pushes = SessionPushes::default();
        let live = Arc::new(AtomicBool::new(true));
        let check = Arc::clone(&live);
        let sender = SessionSender::legacy("client", Opening::new(), Arc::new(|_| true)).bound(
            1,
            Arc::new(move || check.load(Ordering::Acquire)),
            Arc::new(Mutex::new(())),
        );
        assert!(sender.events_are_live());
        SessionPushes::replace(&pushes.models, &sender, |_| {
            live.store(false, Ordering::Release);
            pushes.unsubscribe("client");
            tokio::spawn(std::future::pending())
        });
        assert!(pushes.models.lock().unwrap().is_empty());
    }

    #[test]
    fn producer_cleanup_recovers_from_poisoned_maps() {
        let pushes = SessionPushes::default();
        for producers in pushes.all() {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _guard = producers.lock().unwrap();
                panic!("interrupted producer");
            }));
        }
        pushes.prune_closed();
        pushes.unsubscribe("client");
    }
}
