//! Capture registry commits under app; enqueue and deliver through the off-lock flusher.
use super::AppState;
use crate::app::AppGuard;
use crate::app::AppMutex;
use crate::changes::SecretPublication;
use crate::secrets::MAX_RETAINED_BLOBS;
use crate::timing::LoggedAppLock;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

impl AppState {
    pub(in crate::app) fn publish_secret_project_routes(&self, config: &serde_json::Value) {
        self.secret_membership_publication
            .borrow_mut()
            .capture(config);
        self.changes.wake_secret_publications();
    }

    pub(in crate::app) fn attach_secret_publication_source(state: &Arc<AppMutex>) {
        let (bus, writer) = {
            let app = LoggedAppLock::lock_device_read(state, "secret.publication.attach");
            (
                Arc::clone(&app.changes),
                app.store.as_ref().map(|store| store.writer()),
            )
        };
        if let Some(writer) = &writer {
            let weak = Arc::downgrade(&bus);
            writer.secret_read_retries.set_wake(Arc::new(move || {
                if let Some(bus) = weak.upgrade() {
                    bus.wake_secret_publications();
                }
            }));
        }
        let weak = Arc::downgrade(state);
        let weak_bus = Arc::downgrade(&bus);
        bus.set_secret_publication_source(Arc::new(move || {
            let state = weak.upgrade()?;
            let writer = {
                let app = secret_publication_lock(&state, &weak_bus)?;
                if app.secret_membership_dirty.get() {
                    return None;
                }
                let writer = app.store.as_ref().map(|store| store.writer());
                if app
                    .secret_membership_publication
                    .borrow()
                    .pending
                    .routes
                    .is_none()
                    && writer
                        .as_ref()
                        .is_none_or(|w| w.secret_read_retries.is_empty())
                {
                    return None;
                }
                writer
            };
            // No writer lifetime is retained by the bus; no SQL runs under app.
            if writer
                .as_ref()
                .is_some_and(|w| w.secret_membership_clean().ok() != Some(true))
            {
                return None;
            }
            let app = secret_publication_lock(&state, &weak_bus)?;
            app.take_secret_publication()
        }));
    }

    fn take_secret_publication(&self) -> Option<crate::changes::SecretPublication> {
        if self.secret_membership_dirty.get() {
            return None;
        }
        let mut batch =
            std::mem::take(&mut self.secret_membership_publication.borrow_mut().pending);
        if let Some(store) = &self.store {
            for scope in store.writer().secret_read_retries.take() {
                match scope {
                    Some(project) => bounded_refresh(&mut batch.projects, &mut batch.all, project),
                    None => batch.all = true,
                }
            }
        }
        Some(batch)
    }
}

/// Plain committed data only; recording it never enters the subscriptions mutex.
#[derive(Default)]
pub(in crate::app) struct SecretMembershipPublication {
    routes: BTreeMap<String, Option<String>>,
    environments: BTreeSet<String>,
    pending: SecretPublication,
}

impl SecretMembershipPublication {
    fn capture(&mut self, config: &serde_json::Value) {
        let environments: BTreeSet<String> = config["environments"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|environment| environment["id"].as_str().map(str::to_owned))
            .collect();
        let routes = member_routes(config, &environments);
        self.capture_membership_changes(&routes);
        for environment in self.environments.symmetric_difference(&environments) {
            bounded_refresh(
                &mut self.pending.environments,
                &mut self.pending.all,
                environment.clone(),
            );
        }
        self.pending.routes = Some(
            routes
                .iter()
                .filter_map(|(project, environment)| {
                    Some((project.clone(), environment.as_ref()?.clone()))
                })
                .collect(),
        );
        self.routes = routes;
        self.environments = environments;
    }

    fn capture_membership_changes(&mut self, routes: &BTreeMap<String, Option<String>>) {
        for project in self.routes.keys().chain(routes.keys()) {
            let previous = self.routes.get(project);
            let current = routes.get(project);
            if previous != current {
                bounded_refresh(
                    &mut self.pending.projects,
                    &mut self.pending.all,
                    project.clone(),
                );
                for environment in previous.into_iter().chain(current).flatten() {
                    bounded_refresh(
                        &mut self.pending.environments,
                        &mut self.pending.all,
                        environment.clone(),
                    );
                }
            }
        }
    }
}

fn member_routes(
    config: &serde_json::Value,
    environments: &BTreeSet<String>,
) -> BTreeMap<String, Option<String>> {
    config["projects"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|project| {
            let id = project["id"].as_str()?;
            let environment = project["environment_id"].as_str().filter(|environment| {
                project["archived_at"].is_null() && environments.contains(*environment)
            });
            Some((id.to_owned(), environment.map(str::to_owned)))
        })
        .collect()
}

fn bounded_refresh(scopes: &mut BTreeSet<String>, all: &mut bool, scope: String) {
    if !*all {
        scopes.insert(scope);
        *all = scopes.len() > MAX_RETAINED_BLOBS;
    }
}

fn secret_publication_lock<'a>(
    state: &'a AppMutex,
    bus: &std::sync::Weak<crate::changes::ChangeBus>,
) -> Option<AppGuard<'a>> {
    // The flusher can drain changes for any project. Keep the immediate
    // Device guard and re-wake on contention to avoid queueing the flusher.
    match state.try_lock() {
        Ok(app) => Some(app),
        Err(_) => {
            if let Some(bus) = bus.upgrade() {
                bus.wake_secret_publications();
            }
            None
        }
    }
}
