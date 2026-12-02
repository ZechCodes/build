//! The durable dirty marker precedes a legacy alias install. Snapshot and
//! settlement guards never wait on SQLite, including on a failed install.
use crate::app::AppState;
use crate::store::{sync, StoreWriter};
use crate::timing::FrameTimer;
use std::sync::{Arc, Mutex};

#[cfg(test)]
#[derive(Debug, PartialEq, Eq)]
pub(in crate::app) enum AdoptionPhase {
    Marker,
    Reconcile,
    Settled,
}

#[cfg(test)]
pub(in crate::app) type AdoptionObserver = Arc<dyn Fn(AdoptionPhase) + Send + Sync>;

type RegistryFence = (i64, Vec<(String, String, i64)>);

pub(in crate::app) struct AdoptionSync {
    state: Arc<Mutex<AppState>>,
    clock: Arc<crate::timing::FrameClock>,
    writer: StoreWriter,
    active: bool,
    #[cfg(test)]
    observer: Option<AdoptionObserver>,
}

impl AdoptionSync {
    pub(in crate::app) fn prepare(
        state: &Arc<Mutex<AppState>>,
        timer: &FrameTimer,
    ) -> Result<Option<Self>, String> {
        let sync = {
            let mut app = timer.lock(state);
            let Some(store) = &app.store else {
                return Ok(None);
            };
            let writer = store.writer();
            app.active_device_registry_jobs += 1;
            Self {
                state: Arc::clone(state),
                clock: Arc::clone(timer.clock()),
                writer,
                active: true,
                #[cfg(test)]
                observer: app.terminal_adoption_observer.clone(),
            }
        };
        #[cfg(test)]
        sync.observe(AdoptionPhase::Marker);
        sync.mark()?;
        Ok(Some(sync))
    }

    fn mark(&self) -> Result<i64, String> {
        self.writer
            .mark_sync_dirty("registry", "lifecycle", sync::now_ms())
            .map_err(|error| format!("could not persist sync marker: {error}"))
    }

    pub(in crate::app) fn note_dirty(&self, app: &AppState) {
        app.note_device_lifecycle_dirty();
    }

    pub(in crate::app) fn finish(mut self) {
        let timer = self.clock.frame("device.registry_adoption");
        let state = Arc::clone(&self.state);
        {
            let mut app = timer.lock(&state);
            if !self.can_publish(&app) {
                self.release(&mut app);
                return;
            }
        }
        #[cfg(test)]
        self.observe(AdoptionPhase::Reconcile);
        if let Err(error) = self.reconcile(&state, &timer) {
            eprintln!("device sync reconciliation: {error}");
        }
        #[cfg(test)]
        self.observe(AdoptionPhase::Settled);
    }

    #[cfg(test)]
    fn observe(&self, phase: AdoptionPhase) {
        if let Some(observer) = &self.observer {
            observer(phase);
        }
    }

    fn reconcile(
        &mut self,
        state: &Arc<Mutex<AppState>>,
        timer: &FrameTimer,
    ) -> Result<(), String> {
        loop {
            let Some((generation, markers)) = self.writer_fence()? else {
                self.mark()?;
                continue;
            };
            let (snapshot, revision) = {
                let mut app = timer.lock(state);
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
            if self.settle(&mut timer.lock(state), published, revision) {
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

    fn settle(&mut self, app: &mut AppState, published: bool, revision: u64) -> bool {
        if published && app.device_lifecycle_revision.get() == revision {
            app.device_lifecycle_dirty.set(false);
        } else if self.can_publish(app) {
            return false;
        }
        self.release(app);
        true
    }

    fn release(&mut self, app: &mut AppState) {
        app.active_device_registry_jobs -= 1;
        self.active = false;
    }
}

impl Drop for AdoptionSync {
    fn drop(&mut self) {
        if self.active {
            let state = Arc::clone(&self.state);
            let mut app = state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            self.release(&mut app);
        }
    }
}
