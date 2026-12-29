use super::*;
use crate::app::AppMutex;
use crate::execution::CallContext;
use crate::timing::LoggedAppLock;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Weak};
use std::time::{Duration, Instant};

/// Tracks settlement only for operations with an admission in flight.
#[derive(Default)]
pub(in crate::app) struct CreationDispatches(Mutex<HashMap<String, Weak<AtomicBool>>>);

impl CreationDispatches {
    fn watch(&self, operation_id: &str) -> Arc<AtomicBool> {
        let mut watches = self.0.lock().unwrap();
        watches.retain(|_, watch| watch.strong_count() != 0);
        let watch = watches.entry(operation_id.to_owned()).or_default();
        if let Some(settled) = watch.upgrade() {
            return settled;
        }
        let settled = Arc::new(AtomicBool::new(false));
        *watch = Arc::downgrade(&settled);
        settled
    }

    pub(super) fn settle(&self, operation_id: &str) {
        let watch = self.0.lock().unwrap().remove(operation_id);
        if let Some(settled) = watch.and_then(|watch| watch.upgrade()) {
            settled.store(true, Ordering::Release);
        }
    }
}

pub(in crate::app) fn dispatch(
    state: &Arc<AppMutex>,
    sender: &CallContext,
    id: Value,
    method: &str,
    params: Value,
    metadata: Value,
) -> Value {
    start(state);
    if !sender.execution_is_live() {
        return ApiError::unavailable("request authorization has ended").into_reply(id);
    }
    if !worker_running(state) {
        return ApiError::unavailable("creation executor could not start").into_reply(id);
    }
    let metadata = match serde_json::from_value::<WriteMetadata>(metadata) {
        Ok(metadata) => metadata,
        Err(error) => return ApiError::invalid_params(error.to_string()).into_reply(id),
    };
    // Observe before reading the journal. The worker signals under the same
    // state guard it uses to release the claims.
    let settled = state.creation_dispatches.watch(&metadata.operation_id);
    match admit(state, method, params, metadata) {
        Err(error) => error.into_reply(id),
        Ok(record) => {
            #[cfg(test)]
            tests::at_boundary(tests::Boundary::DispatchAdmitted);
            let wakeup = {
                let mut app = super::claims::lock(state, "creation.dispatch", &record.execution);
                if !settled.load(Ordering::Acquire)
                    && !matches!(record.state.as_str(), "succeeded" | "failed")
                {
                    app.track_creation_workspace(&record.execution);
                    if let Err(error) = app.hold_creation_sources(&record.execution) {
                        eprintln!("restore creation sources: {error}");
                    }
                }
                app.creation_wakeup.clone()
            };
            if let Some(wakeup) = wakeup {
                let _ = wakeup.try_send(());
            }
            let outcome = if record.expired {
                Some(crate::app::mutations::expired_outcome(&record))
            } else {
                record.outcome
            };
            json!({
                "id":id, "ok":true, "bridge_epoch":crate::bridge_epoch::current(),
                "write":{"phase":"ack","state":"accepted","operation_id":record.operation_id,
                    "revision":1,"accepted_epoch":record.accepted_epoch,"owners":record.owners},
                "result":record.acceptance, "outcome":outcome
            })
        }
    }
}
/// Read under shared Device, so a running worker costs a request no wait
/// behind work elsewhere on the device.
fn worker_running(state: &AppMutex) -> bool {
    LoggedAppLock::lock_device_read(state, "creation.worker_running")
        .creation_wakeup
        .is_some()
}
pub(in crate::app) fn start(state: &Arc<AppMutex>) {
    if worker_running(state) {
        return;
    }
    let mut app = state.lock().unwrap();
    if app.creation_wakeup.is_some() || app.store.is_none() {
        return;
    }
    let writer = app.store.as_ref().expect("store checked").writer();
    let (sender, receiver) = mpsc::sync_channel(1);
    app.creation_wakeup = Some(sender);
    let witness = SweepWitness::take(&mut app);
    drop(app);
    if let Err(error) = writer.recover_mutations() {
        eprintln!("classify interrupted writes: {error}");
    }
    match writer.pending_creations() {
        Ok(records) => {
            let mut app = state.lock().unwrap();
            for record in records {
                app.track_creation_workspace(&record.execution);
                if let Err(error) = app.hold_creation_sources(&record.execution) {
                    eprintln!("restore creation sources: {error}");
                }
            }
        }
        Err(error) => eprintln!("restore creation reservations: {error}"),
    }
    let weak = Arc::downgrade(state);
    if let Err(error) = std::thread::Builder::new()
        .name("bridge-creation".into())
        .spawn(move || worker(weak, writer, receiver, witness))
    {
        eprintln!("start creation executor: {error}");
        state.lock().unwrap().creation_wakeup = None;
    }
}
/// Sweeps through the writer handle taken at startup, so an empty sweep or one
/// whose retries are all backing off never queues for the device.
fn worker(
    state: Weak<AppMutex>,
    writer: StoreWriter,
    receiver: mpsc::Receiver<()>,
    witness: SweepWitness,
) {
    let mut retries = RetryBackoff::default();
    loop {
        let Some(app) = state.upgrade() else {
            return;
        };
        witness.before_sweep();
        if let Err(error) = reconcile_pending(&app, &writer, &mut retries, Instant::now()) {
            eprintln!("read pending creations: {error}");
        }
        drop(app);
        witness.after_sweep();
        if matches!(
            receiver.recv_timeout(Duration::from_secs(30)),
            Err(mpsc::RecvTimeoutError::Disconnected)
        ) {
            return;
        }
    }
}

#[derive(Default)]
pub(super) struct RetryBackoff {
    records: HashMap<i64, Retry>,
}

struct Retry {
    delay: Duration,
    next: Instant,
}

impl RetryBackoff {
    fn ready(&self, record: &MutationRecord, now: Instant) -> bool {
        record.state != "unknown"
            || self
                .records
                .get(&record.command_id)
                .is_none_or(|retry| now >= retry.next)
    }

    fn observe(&mut self, record: &MutationRecord, now: Instant) {
        if record.state != "unknown" {
            self.records.remove(&record.command_id);
            return;
        }
        let delay = self
            .records
            .get(&record.command_id)
            .map(|retry| (retry.delay * 2).min(Duration::from_secs(1800)))
            .unwrap_or(Duration::from_secs(30));
        self.records.insert(
            record.command_id,
            Retry {
                delay,
                next: now + delay,
            },
        );
    }
}

pub(super) fn reconcile_pending(
    app: &Arc<AppMutex>,
    writer: &StoreWriter,
    retries: &mut RetryBackoff,
    now: Instant,
) -> Result<(), String> {
    let records = writer
        .pending_creations()
        .map_err(|error| error.to_string())?;
    let pending: HashSet<_> = records.iter().map(|record| record.command_id).collect();
    retries.records.retain(|id, _| pending.contains(id));
    for record in records {
        // Backoff first: only eligible work pays for the archive check's lock.
        if !retries.ready(&record, now)
            || guard_archived_creation_record(
                &super::claims::lock(app, "creation.sweep", &record.execution),
                &record,
            )
            .is_err()
        {
            continue;
        }
        let id = record.operation_id.clone();
        if let Err(error) = execute(app, record) {
            eprintln!("creation reconciliation: {error}");
        }
        if let Some(record) = writer
            .creation_record(PRINCIPAL, &id)
            .map_err(|error| error.to_string())?
        {
            retries.observe(&record, now);
        }
    }
    Ok(())
}

/// Tests learn when a sweep queues for admission or finishes, whichever
/// comes first, so a sweep that no longer queues cannot hang them.
#[derive(Default)]
struct SweepWitness {
    #[cfg(test)]
    signal: Option<mpsc::Sender<()>>,
}

impl SweepWitness {
    fn take(_app: &mut AppState) -> Self {
        Self {
            #[cfg(test)]
            signal: _app.creation_sweep_witness.take(),
        }
    }

    fn before_sweep(&self) {
        #[cfg(test)]
        if let Some(signal) = &self.signal {
            crate::timing::install_test_lock_witness(signal.clone());
        }
    }

    fn after_sweep(&self) {
        #[cfg(test)]
        if self.signal.is_some() {
            // Fires only if the sweep never queued: one signal per sweep.
            crate::timing::witness_scope_wait();
        }
    }
}
