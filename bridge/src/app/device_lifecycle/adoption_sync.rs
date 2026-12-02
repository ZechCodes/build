//! The durable dirty marker precedes a legacy alias install. Snapshot and
//! settlement guards never wait on SQLite, including on a failed install.
use crate::app::AppState;
use crate::store::{sync, StoreWriter};
use crate::timing::FrameTimer;
use std::sync::{Arc, Mutex};

type RegistryFence = (i64, Vec<(String, String, i64)>);

pub(in crate::app) struct AdoptionSync<'a> {
    state: &'a Arc<Mutex<AppState>>,
    timer: &'a FrameTimer,
    writer: StoreWriter,
    active: bool,
}

impl<'a> AdoptionSync<'a> {
    pub(in crate::app) fn prepare(
        state: &'a Arc<Mutex<AppState>>,
        timer: &'a FrameTimer,
    ) -> Result<Option<Self>, String> {
        let writer = {
            let mut app = timer.lock(state);
            let Some(store) = &app.store else {
                return Ok(None);
            };
            let writer = store.writer();
            app.active_device_registry_jobs += 1;
            writer
        };
        let sync = Self {
            state,
            timer,
            writer,
            active: true,
        };
        sync.mark()?;
        Ok(Some(sync))
    }

    fn mark(&self) -> Result<i64, String> {
        self.writer
            .mark_sync_dirty("registry", "lifecycle", sync::now_ms())
            .map_err(|error| format!("could not persist sync marker: {error}"))
    }

    pub(in crate::app) fn finish(mut self) {
        {
            let mut app = self.timer.lock(self.state);
            app.note_device_lifecycle_dirty();
            if !self.can_publish(&app) {
                self.release(&mut app);
                return;
            }
        }
        if let Err(error) = self.reconcile() {
            eprintln!("device sync reconciliation: {error}");
        }
    }

    fn reconcile(&mut self) -> Result<(), String> {
        loop {
            let Some((generation, markers)) = self.writer_fence()? else {
                self.mark()?;
                continue;
            };
            let (snapshot, revision) = {
                let mut app = self.timer.lock(self.state);
                if !self.can_publish(&app) {
                    self.release(&mut app);
                    return Ok(());
                }
                (
                    app.capture_device_lifecycle()?,
                    app.device_lifecycle_revision.get(),
                )
            };
            let result = snapshot.reconcile_at(&self.writer, generation, &markers);
            let published = match result {
                Ok(()) => true,
                Err(error) => {
                    if self
                        .writer
                        .device_registry_generation()
                        .map_err(|e| e.to_string())?
                        == Some(generation)
                    {
                        return Err(error);
                    }
                    false
                }
            };
            if self.settle(published, revision) {
                return Ok(());
            }
        }
    }

    fn writer_fence(&self) -> Result<Option<RegistryFence>, String> {
        let generation = self
            .writer
            .device_registry_generation()
            .map_err(|e| e.to_string())?;
        generation
            .map(|generation| {
                self.writer
                    .device_registry_markers()
                    .map(|markers| (generation, markers))
                    .map_err(|e| e.to_string())
            })
            .transpose()
    }

    fn can_publish(&self, app: &AppState) -> bool {
        app.can_reconcile_device_lifecycle(1) && !app.secret_membership_dirty.get()
    }

    fn settle(&mut self, published: bool, revision: u64) -> bool {
        let mut app = self.timer.lock(self.state);
        if published && app.device_lifecycle_revision.get() == revision {
            app.device_lifecycle_dirty.set(false);
        } else if self.can_publish(&app) {
            return false;
        }
        self.release(&mut app);
        true
    }

    fn release(&mut self, app: &mut AppState) {
        app.active_device_registry_jobs -= 1;
        self.active = false;
    }
}

impl Drop for AdoptionSync<'_> {
    fn drop(&mut self) {
        if self.active {
            let mut app = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            self.release(&mut app);
        }
    }
}
