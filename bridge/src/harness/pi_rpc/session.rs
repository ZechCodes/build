//! Build's nonblocking handle for one private Pi process.

use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use tokio::sync::{broadcast, mpsc, watch};

use crate::harness::pi_rpc_harness::Launch;
use crate::harness::{
    ActivityReport, AgentSession, AgentStatus, HarnessError, OpenedSession, SessionOpenRequest,
    SessionOutput, SessionStatusSnapshot, Turn, TurnChoiceSupport, TurnReceiptSnapshot,
    TurnReceiptSupport,
};
use crate::models::{AgentProvider, ModelChoice};
use crate::provider_recovery::RecoveryScope;

use super::{worker, Error, PiBinary, PiRpc};

const START_LIMIT: Duration = Duration::from_secs(55);
const QUEUE_LIMIT: usize = 32;

pub(super) struct QueuedTurn {
    pub turn: Turn,
    pub stop_generation: u64,
}

pub(super) struct Shared {
    pub status: watch::Sender<SessionStatusSnapshot>,
    pub receipts: watch::Sender<TurnReceiptSnapshot>,
    pub model: Mutex<Option<ModelChoice>>,
    rejected_model: Mutex<Option<String>>,
    pub last_work: Mutex<Instant>,
    activity: Mutex<Option<broadcast::Sender<ActivityReport>>>,
    epitaph: Mutex<Option<String>>,
    exited: Mutex<bool>,
    reaped: Condvar,
}

impl Shared {
    pub(super) fn new(activity: broadcast::Sender<ActivityReport>) -> Self {
        Self {
            status: watch::channel(SessionStatusSnapshot::new(AgentStatus::Starting)).0,
            receipts: watch::channel(TurnReceiptSnapshot::default()).0,
            model: Mutex::default(),
            rejected_model: Mutex::default(),
            last_work: Mutex::new(Instant::now()),
            activity: Mutex::new(Some(activity)),
            epitaph: Mutex::default(),
            exited: Mutex::default(),
            reaped: Condvar::new(),
        }
    }

    pub(super) fn observe(&self, report: ActivityReport) {
        *self.last_work.lock().unwrap() = Instant::now();
        if let Some(sender) = self.activity.lock().unwrap().as_ref() {
            let _ = sender.send(report);
        }
    }

    pub(super) fn active(&self, open: bool) {
        self.status.send_if_modified(|state| {
            let status = if open {
                AgentStatus::Working
            } else {
                AgentStatus::Waiting
            };
            state.observe_turn(status, open)
        });
    }

    fn ended(&self, error: Option<Error>) {
        if let Some(error) = error {
            *self.epitaph.lock().unwrap() = Some(error.to_string());
        }
        self.status.send_modify(|state| {
            state.observe_turn(AgentStatus::Ended { code: None }, false);
        });
        self.activity.lock().unwrap().take();
        *self.exited.lock().unwrap() = true;
        self.reaped.notify_all();
    }

    pub(super) fn record_model_outcome(&self, rejected: bool) {
        let model = self.model.lock().unwrap();
        let Some(id) = model.as_ref().and_then(|choice| choice.model.as_ref()) else {
            return;
        };
        let mut warning = self.rejected_model.lock().unwrap();
        if rejected {
            *warning = Some(id.clone());
        } else if warning.as_ref() == Some(id) {
            *warning = None;
        }
    }
}

pub(super) struct PiRpcSession {
    id: String,
    shared: Arc<Shared>,
    commands: mpsc::Sender<QueuedTurn>,
    interrupt: watch::Sender<u64>,
    close: watch::Sender<bool>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

struct Startup {
    launch: Launch,
    scope: RecoveryScope,
    resume_id: Option<String>,
    choice: ModelChoice,
    pins: Vec<crate::delivery::PinnedDirectory>,
}

impl Startup {
    fn from_request(mut request: SessionOpenRequest) -> Result<Self, HarnessError> {
        let mut launch = request
            .spec
            .pi_rpc
            .take()
            .ok_or_else(|| setup(Error::Startup))?;
        let scope = request
            .recovery_context
            .take()
            .ok_or_else(|| setup(Error::Startup))?
            .scope;
        launch.options.cwd = request.spawn_root.take().unwrap_or(request.root);
        Ok(Self {
            launch: *launch,
            scope,
            resume_id: request.resume_session_id,
            choice: request.choice,
            pins: request.directory_pins,
        })
    }

    async fn start(&self, shared: &Shared) -> Result<(PiRpc, String, String), Error> {
        let pi = PiBinary::probe_program(&self.launch.binary).await?;
        let (mut rpc, id) = pi
            .start_session(
                &self.launch.context,
                &self.launch.options,
                &self.scope,
                self.resume_id.as_deref(),
            )
            .await?;
        match worker::initialize(&mut rpc, shared, &self.choice).await {
            Ok(choice) => {
                *shared.model.lock().unwrap() = Some(choice);
                Ok((rpc, id, pi.version().to_string()))
            }
            Err(error) => {
                let _ = rpc.shutdown().await;
                Err(error)
            }
        }
    }
}

impl PiRpcSession {
    pub(super) fn open(request: SessionOpenRequest) -> Result<OpenedSession, HarnessError> {
        let startup = Startup::from_request(request)?;
        let (activity, reports) = broadcast::channel(1024);
        let shared = Arc::new(Shared::new(activity));
        let (commands, inbox) = mpsc::channel(QUEUE_LIMIT);
        let (interrupt, stop) = watch::channel(0);
        let (close, closing) = watch::channel(false);
        let (ready, readiness) = std::sync::mpsc::sync_channel(1);
        let worker_shared = Arc::clone(&shared);
        let thread = std::thread::Builder::new()
            .name("build-pi-rpc".into())
            .spawn(move || {
                let ended = drive(startup, &worker_shared, ready, inbox, stop, closing).err();
                worker_shared.ended(ended);
            })?;
        let id = match readiness.recv_timeout(START_LIMIT) {
            Ok(Ok(id)) => id,
            Ok(Err(error)) => return Err(setup(error)),
            Err(_) => {
                close.send_replace(true);
                return Err(setup(Error::TimedOut));
            }
        };
        Ok(OpenedSession {
            session: Arc::new(Self {
                id,
                shared,
                commands,
                interrupt,
                close,
                thread: Mutex::new(Some(thread)),
            }),
            output: SessionOutput::reporting(reports, None),
        })
    }
}

fn drive(
    startup: Startup,
    shared: &Shared,
    ready: std::sync::mpsc::SyncSender<Result<String, Error>>,
    inbox: mpsc::Receiver<QueuedTurn>,
    stop: watch::Receiver<u64>,
    closing: watch::Receiver<bool>,
) -> Result<(), Error> {
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(_) => {
            let _ = ready.send(Err(Error::Startup));
            return Err(Error::Startup);
        }
    };
    crate::timing::driving_runtime(|| {
        runtime.block_on(async {
            let _pins = &startup.pins;
            let (rpc, id, version) = match startup.start(shared).await {
                Ok(started) => started,
                Err(error) => {
                    let _ = ready.send(Err(error));
                    return Err(error);
                }
            };
            shared.active(false);
            if ready.send(Ok(id)).is_err() {
                return rpc.shutdown().await;
            }
            let _version =
                crate::harness::inventory::report_running_version(AgentProvider::PiRpc, &version);
            worker::run(rpc, shared, inbox, stop, closing).await
        })
    })
}

fn setup(error: Error) -> HarnessError {
    match error {
        Error::ModelUnavailable => HarnessError::StartRefused(super::MODEL_SELECTION_UNAVAILABLE),
        error => HarnessError::Setup(error.to_string()),
    }
}

impl Drop for PiRpcSession {
    fn drop(&mut self) {
        self.close.send_replace(true);
    }
}

impl AgentSession for PiRpcSession {
    fn verified_opening_id(&self) -> Option<&str> {
        Some(&self.id)
    }

    fn send_turn(&self, turn: &Turn) -> Result<(), HarnessError> {
        // Serialize admission relative to Stop without waiting for Pi's stdin.
        let generation = self.interrupt.borrow();
        self.commands
            .try_send(QueuedTurn {
                turn: turn.clone(),
                stop_generation: *generation,
            })
            .map_err(|_| HarnessError::Session("Pi cannot accept another turn right now.".into()))
    }

    fn status(&self) -> AgentStatus {
        self.shared.status.borrow().status
    }

    fn work_state(&self) -> (AgentStatus, bool) {
        let status = self.shared.status.borrow();
        (status.status, status.turn_open == Some(true))
    }

    fn status_changed(&self) -> Option<watch::Receiver<SessionStatusSnapshot>> {
        Some(self.shared.status.subscribe())
    }

    fn turn_receipt_support(&self) -> TurnReceiptSupport {
        TurnReceiptSupport::Seen
    }

    fn turn_receipts(&self) -> Option<watch::Receiver<TurnReceiptSnapshot>> {
        Some(self.shared.receipts.subscribe())
    }

    fn accepts_turn_choice(&self) -> bool {
        true
    }

    fn turn_choice_support(&self, choice: &ModelChoice) -> TurnChoiceSupport {
        if choice.provider == AgentProvider::PiRpc && choice.validate().is_ok() {
            TurnChoiceSupport::Native
        } else {
            TurnChoiceSupport::RestartRequired
        }
    }

    fn observes_compaction_start(&self) -> bool {
        true
    }

    fn quiet_for(&self) -> Duration {
        self.shared.last_work.lock().unwrap().elapsed()
    }

    fn exited_within(&self, timeout: Duration) -> bool {
        let result = self
            .shared
            .reaped
            .wait_timeout_while(self.shared.exited.lock().unwrap(), timeout, |ended| !*ended)
            .unwrap();
        *result.0
    }

    fn end(&self) {
        self.close.send_replace(true);
        if let Some(thread) = self.thread.lock().unwrap().take() {
            let _ = thread.join();
        }
    }

    fn epitaph(&self) -> Option<String> {
        self.shared.epitaph.lock().unwrap().clone()
    }

    fn activity(&self) -> Option<broadcast::Receiver<ActivityReport>> {
        self.shared
            .activity
            .lock()
            .unwrap()
            .as_ref()
            .map(broadcast::Sender::subscribe)
    }

    fn can_interrupt(&self) -> bool {
        self.work_state().1
    }

    fn interrupt(&self) -> Result<(), HarnessError> {
        self.interrupt
            .send_modify(|generation| *generation = generation.wrapping_add(1));
        Ok(())
    }

    fn session_id(&self) -> Option<String> {
        Some(self.id.clone())
    }

    fn active_choice(&self) -> (Option<String>, Option<String>) {
        self.shared
            .model
            .lock()
            .unwrap()
            .as_ref()
            .map_or((None, None), |choice| {
                (choice.model.clone(), choice.effort.clone())
            })
    }

    fn active_model(&self) -> Option<String> {
        self.active_choice().0
    }

    fn active_effort(&self) -> Option<String> {
        self.active_choice().1
    }

    fn rejected_model(&self) -> Option<String> {
        self.shared.rejected_model.lock().unwrap().clone()
    }

    #[cfg(test)]
    fn backdate_last_output(&self, ago: Duration) {
        *self.shared.last_work.lock().unwrap() = Instant::now() - ago;
    }
}
