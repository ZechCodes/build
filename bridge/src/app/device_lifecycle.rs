//! Non-SQL owners mark before effects and reconcile only authoritative fields.
use super::{AppMutex, AppState};
use crate::app::scopes::ScopeSet;
use crate::store::sync::Entity;
use crate::timing::FrameTimer;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Arc;

mod adoption_sync;
pub(in crate::app) use adoption_sync::AdoptionSync;
#[cfg(test)]
pub(in crate::app) use adoption_sync::{AdoptionObserver, AdoptionPhase};

/// Shared with `AppMutex`, so dispatch can see pending reconciliation
/// without waiting for the app mutex.
#[derive(Clone, Default)]
pub(in crate::app) struct DirtyFlag(std::sync::Arc<std::sync::atomic::AtomicBool>);

/// One reference per owned job, released even when its work never settles.
pub(in crate::app) struct RegistryJobLease {
    _active: Arc<()>,
}

impl DirtyFlag {
    pub(in crate::app) fn get(&self) -> bool {
        self.0.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub(in crate::app) fn set(&self, dirty: bool) {
        self.0.store(dirty, std::sync::atomic::Ordering::SeqCst);
    }
}

impl AppState {
    pub(in crate::app) fn claim_device_registry_job(&self) -> RegistryJobLease {
        RegistryJobLease {
            _active: Arc::clone(&self.leased_device_registry_jobs),
        }
    }

    pub(in crate::app) fn device_registry_job_count(&self) -> usize {
        let leased = Arc::strong_count(&self.leased_device_registry_jobs) - 1;
        self.active_device_registry_jobs + leased
    }

    pub(in crate::app) fn mark_device_lifecycle_dirty(&self) -> Result<(), String> {
        self.deletion_reconciliation_failed.set(false);
        if let Some(store) = &self.store {
            store
                .writer()
                .mark_sync_dirty("registry", "lifecycle", crate::store::sync::now_ms())
                .map_err(|error| format!("could not persist sync marker: {error}"))?;
        }
        self.note_device_lifecycle_dirty();
        Ok(())
    }

    fn note_device_lifecycle_dirty(&self) {
        self.device_lifecycle_dirty.set(true);
        self.device_lifecycle_revision
            .set(self.device_lifecycle_revision.get() + 1);
    }

    fn can_reconcile_device_lifecycle(&self, own_jobs: usize) -> bool {
        self.device_lifecycle_dirty.get()
            && !self.deletion_reconciliation_failed.get()
            && self.device_lifecycle_holds == 0
            && self.device_registry_job_count() == own_jobs
            && !self.project_deletion_in_progress
            && self.project_deletion_operations.is_empty()
    }

    pub(in crate::app) fn reconcile_device_lifecycle(&self) -> Result<(), String> {
        self.reconcile_device_lifecycle_with(|| {})
    }

    fn reconcile_device_lifecycle_with(&self, started: impl FnOnce()) -> Result<(), String> {
        if !self.can_reconcile_device_lifecycle(0) {
            return Ok(());
        }
        // The reconcile reads and rewrites every registry row. Under a narrow
        // grant it stays dirty for a Device settle once that grant is gone.
        if crate::app::scopes::entered_set()
            .is_some_and(|set| !set.includes(&ScopeSet::legacy_exclusive()))
        {
            self.device_signals.defer_lifecycle_settle();
            return Ok(());
        }
        let Some(store) = &self.store else {
            return Ok(());
        };
        let writer = store.writer();
        let Some(generation) = writer
            .device_registry_generation()
            .map_err(|error| error.to_string())?
        else {
            return Ok(());
        };
        started();
        #[cfg(test)]
        note_registry_reconcile_grant();
        let markers = writer
            .device_registry_markers()
            .map_err(|error| error.to_string())?;
        let config = self.config_value(&self.projects_dir, self.default_harness, self.isolation);
        self.reconcile_secret_membership(&config)?;
        let (rows, projects) = self.device_registry_rows()?;
        writer
            .reconcile_device_registry(generation, &rows, &projects, &markers)
            .map_err(|error| error.to_string())?;
        self.device_lifecycle_dirty.set(false);
        Ok(())
    }
    pub(in crate::app) fn settle_device_lifecycle(&self) {
        if let Err(error) = self.reconcile_device_lifecycle() {
            eprintln!("device sync reconciliation: {error}");
        }
    }

    pub(in crate::app) fn settle_device_lifecycle_observed(&self, started: impl FnOnce()) {
        if let Err(error) = self.reconcile_device_lifecycle_with(|| {
            #[cfg(test)]
            REGISTRY_OBSERVER_CALLS.with(|calls| calls.set(calls.get() + 1));
            started();
        }) {
            eprintln!("device sync reconciliation: {error}");
        }
    }
    pub(in crate::app) fn initialize_device_lifecycle(&self) -> Result<(), String> {
        self.mark_device_lifecycle_dirty()?;
        self.settle_device_lifecycle();
        Ok(())
    }
    fn device_registry_rows(&self) -> Result<RegistryRows, String> {
        let config = self.config_value(&self.projects_dir, self.default_harness, self.isolation);
        let mut rows = BTreeMap::new();
        let mut projects = BTreeMap::new();
        for project in config["projects"].as_array().into_iter().flatten() {
            project_rows(project, &mut rows, &mut projects);
        }
        for workspace in self.workspaces.iter() {
            let mut row = serde_json::to_value(workspace).map_err(|error| error.to_string())?;
            let fields = row.as_object_mut().expect("workspace object");
            fields.remove("directories");
            // The private restore journal names every branch, so it can outgrow a sync row, and
            // one row that is refused stops the whole registry from syncing.
            fields.remove("suspension");
            fields.remove("auto_suspend_disabled");
            fields.remove("resumed_at_ms");
            fields.remove("last_automatic_suspension");
            super::workspaces::apply_suspension_projection(workspace, &mut row);
            rows.insert(Entity::new("workspace", &workspace.id), row);
            for directory in &workspace.directories {
                let mut row = serde_json::to_value(directory).map_err(|error| error.to_string())?;
                row["workspace_id"] = json!(workspace.id);
                row["project_id"] = json!(workspace.project_id);
                rows.insert(
                    Entity::new(
                        "workspace_directory",
                        &format!("{}/{}", workspace.id, directory.id),
                    ),
                    row,
                );
            }
        }
        let badge = json!({"projects":projects.len(),"workspaces":self.workspaces.iter().len(),
            "locked_workspaces":self.workspaces.iter().filter(|workspace|workspace.user_locked()).count()});
        rows.insert(Entity::new("badge", "device"), badge);
        Ok((rows, projects))
    }
}

#[cfg(test)]
thread_local! {
    pub(in crate::app) static REGISTRY_OBSERVER_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    /// Registry reconciles this thread ran under a grant narrower than
    /// exclusive Device.
    pub(in crate::app) static NARROW_REGISTRY_RECONCILES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
fn note_registry_reconcile_grant() {
    let narrow = crate::app::scopes::entered_set()
        .is_some_and(|set| !set.includes(&crate::app::scopes::ScopeSet::legacy_exclusive()));
    if narrow {
        NARROW_REGISTRY_RECONCILES.with(|calls| calls.set(calls.get() + 1));
    }
}

type RegistryRows = (BTreeMap<Entity, Value>, BTreeMap<String, String>);

fn project_rows(
    project: &Value,
    rows: &mut BTreeMap<Entity, Value>,
    projects: &mut BTreeMap<String, String>,
) {
    let (Some(id), Some(path)) = (project["id"].as_str(), project["path"].as_str()) else {
        return;
    };
    let Some(key) = crate::app::projects::configured_project_key(project) else {
        return;
    };
    projects.insert(key.to_owned(), id.to_owned());
    let mut row = project.clone();
    row.as_object_mut()
        .expect("project object")
        .remove("sources");
    row["project_id"] = json!(id);
    if project["name"]
        .as_str()
        .is_none_or(|name| name.trim().is_empty())
    {
        row["name"] = json!(std::path::Path::new(path)
            .file_name()
            .map(|name| name.to_string_lossy()));
    }
    rows.insert(Entity::new("project", id), row);
    for source in project["sources"].as_array().into_iter().flatten() {
        let Some(source_id) = source["id"].as_str() else {
            continue;
        };
        let mut row = source.clone();
        row["project_id"] = json!(id);
        rows.insert(
            Entity::new("project_source", &format!("{id}/{source_id}")),
            row,
        );
    }
}

/// Memory-only capture for deletion's final deferred stage. Reconciliation
/// reads/writes SQLite only after the app mutex is released.
pub(in crate::app) struct DeviceLifecycleSnapshot(RegistryRows);
impl AppState {
    pub(in crate::app) fn capture_device_lifecycle(
        &self,
    ) -> Result<DeviceLifecycleSnapshot, String> {
        self.device_registry_rows().map(DeviceLifecycleSnapshot)
    }
}
impl DeviceLifecycleSnapshot {
    pub(in crate::app) fn reconcile(
        &self,
        writer: &crate::store::StoreWriter,
    ) -> Result<(), String> {
        let Some(generation) = writer
            .device_registry_generation()
            .map_err(|e| e.to_string())?
        else {
            return Ok(());
        };
        let markers = writer
            .device_registry_markers()
            .map_err(|e| e.to_string())?;
        self.reconcile_at(writer, generation, &markers)
    }

    fn reconcile_at(
        &self,
        writer: &crate::store::StoreWriter,
        generation: i64,
        markers: &[(String, String, i64)],
    ) -> Result<(), String> {
        let (rows, projects) = &self.0;
        writer
            .reconcile_device_registry(generation, rows, projects, markers)
            .map_err(|e| e.to_string())
    }
    pub(in crate::app) fn is_current(&self, app: &AppState) -> Result<bool, String> {
        Ok(self.0 == app.device_registry_rows()?)
    }
}

impl AppMutex {
    /// Called after a settlement's guard is released: a lifecycle a narrow
    /// grant left dirty is reconciled as its own Device dispatch, which waits
    /// for any sibling grant without delaying the answer.
    pub(in crate::app) fn settle_deferred_device_lifecycle(self: &Arc<Self>, timer: &FrameTimer) {
        if !self.signals().take_deferred_lifecycle_settle() {
            return;
        }
        let state = Arc::clone(self);
        let clock = Arc::clone(timer.clock());
        std::thread::spawn(move || {
            let timer = clock.frame("device.lifecycle_settle");
            timer.lock(&state).settle_device_lifecycle();
        });
    }
}

#[cfg(test)]
mod identity_tests {
    use super::*;

    #[test]
    fn device_project_rows_preserve_distinct_names_and_legacy_basename() {
        let mut rows = BTreeMap::new();
        let mut projects = BTreeMap::new();
        for (id, name) in [
            ("proj-1", Some("Payments")),
            ("proj-2", Some("Billing")),
            ("proj-3", None),
            ("proj-4", Some("")),
        ] {
            let mut project =
                json!({"id":id,"path":"/checkout/shared","project_key":format!("project:{id}")});
            if let Some(name) = name {
                project["name"] = json!(name);
            }
            project_rows(&project, &mut rows, &mut projects);
        }
        assert_eq!(rows[&Entity::new("project", "proj-1")]["name"], "Payments");
        assert_eq!(rows[&Entity::new("project", "proj-2")]["name"], "Billing");
        assert_eq!(rows[&Entity::new("project", "proj-3")]["name"], "shared");
        assert_eq!(rows[&Entity::new("project", "proj-4")]["name"], "shared");
    }

    #[test]
    fn device_project_ids_keep_sibling_keys_distinct() {
        let mut rows = BTreeMap::new();
        let mut projects = BTreeMap::new();
        for (id, key) in [("proj-1", "/checkout"), ("proj-2", "project:opaque")] {
            project_rows(
                &json!({"id":id,"path":"/checkout","project_key":key}),
                &mut rows,
                &mut projects,
            );
        }
        assert_eq!(projects.len(), 2);
        assert_eq!(projects["/checkout"], "proj-1");
        assert_eq!(projects["project:opaque"], "proj-2");
        assert_eq!(rows[&Entity::new("project", "proj-2")]["path"], "/checkout");
    }
}
