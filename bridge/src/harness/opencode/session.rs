//! Build's nonblocking session handle and the private server's lifetime.

use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use tokio::sync::{broadcast, mpsc, watch};

use crate::harness::opencode_harness::Launch;
use crate::harness::surfaces::{AgentSurfaces, SurfaceActivity, SurfaceAgent, SurfaceRevision};
use crate::harness::{
    ActivityReport, AgentSession, AgentStatus, HarnessError, OpenedSession, SessionOpenRequest,
    SessionOutput, SessionStatusSnapshot, Turn, TurnChoiceSupport, TurnReceiptSnapshot,
    TurnReceiptSupport,
};
use crate::models::ModelChoice;
use crate::provider_recovery::RecoveryScope;

use super::chat::Model;
use super::worker;
use super::{Error, OpenCode};

const START_LIMIT: Duration = Duration::from_secs(70);
const QUEUE_LIMIT: usize = 32;

pub(super) struct QueuedTurn {
    pub turn: Turn,
    pub stop_generation: u64,
}

pub(super) struct Shared {
    pub status: watch::Sender<SessionStatusSnapshot>,
    pub receipts: watch::Sender<TurnReceiptSnapshot>,
    pub activity: Mutex<Option<broadcast::Sender<ActivityReport>>>,
    pub model: Mutex<Option<Model>>,
    pub epitaph: Mutex<Option<String>>,
    pub last_work: Mutex<Instant>,
    surfaces: Mutex<PublishedSurfaces>,
    pub surface_revision: SurfaceRevision,
    exited: Mutex<bool>,
    reaped: Condvar,
}

#[derive(Default)]
struct PublishedSurfaces {
    rows: AgentSurfaces,
    activity: SurfaceActivity,
    children_running: bool,
}

impl Shared {
    pub(super) fn new(model: Option<Model>, activity: broadcast::Sender<ActivityReport>) -> Self {
        Self {
            status: watch::channel(SessionStatusSnapshot::new(AgentStatus::Starting)).0,
            receipts: watch::channel(TurnReceiptSnapshot::default()).0,
            activity: Mutex::new(Some(activity)),
            model: Mutex::new(model),
            epitaph: Mutex::new(None),
            last_work: Mutex::new(Instant::now()),
            surfaces: Mutex::default(),
            surface_revision: SurfaceRevision::default(),
            exited: Mutex::new(false),
            reaped: Condvar::new(),
        }
    }

    pub(super) fn observe(&self, activity: ActivityReport) {
        *self.last_work.lock().unwrap() = Instant::now();
        if let Some(sender) = self.activity.lock().unwrap().as_ref() {
            let _ = sender.send(activity);
        }
    }

    pub(super) fn active(&self, open: bool) {
        let state = self.work_status(open);
        self.status
            .send_if_modified(|status| status.observe_turn(state, open));
    }

    pub(super) fn work_status(&self, open: bool) -> AgentStatus {
        if open || self.surfaces.lock().unwrap().children_running {
            AgentStatus::Working
        } else {
            AgentStatus::Waiting
        }
    }

    pub(super) fn publish_children(&self, children: Vec<SurfaceAgent>) {
        {
            let mut held = self.surfaces.lock().unwrap();
            if held.rows.subagents == children {
                return;
            }
            held.activity = SurfaceActivity::from_execution(children.iter(), &[], &[]);
            held.children_running = children
                .iter()
                .any(|child| child.state.as_deref() == Some("running"));
            held.rows.subagents = children;
        }
        *self.last_work.lock().unwrap() = Instant::now();
        let open = self.status.borrow().turn_open == Some(true);
        self.active(open);
        self.surface_revision.bump();
    }

    fn ended(&self, error: Option<Error>) {
        if let Some(error) = error {
            *self.epitaph.lock().unwrap() = Some(error.to_string());
        }
        self.status.send_modify(|status| {
            status.observe_turn(AgentStatus::Ended { code: None }, false);
        });
        self.activity.lock().unwrap().take();
        *self.exited.lock().unwrap() = true;
        self.reaped.notify_all();
    }
}

pub(super) struct OpenCodeSession {
    id: String,
    shared: Arc<Shared>,
    commands: mpsc::Sender<QueuedTurn>,
    interrupt: watch::Sender<u64>,
    close: watch::Sender<bool>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl OpenCodeSession {
    #[cfg(test)]
    pub(super) fn fixture(
        id: String,
        shared: Arc<Shared>,
    ) -> (
        Self,
        mpsc::Receiver<QueuedTurn>,
        watch::Receiver<u64>,
        watch::Receiver<bool>,
    ) {
        let (commands, inbox) = mpsc::channel(QUEUE_LIMIT);
        let (interrupt, stop) = watch::channel(0);
        let (close, closing) = watch::channel(false);
        let handle = Self {
            id,
            shared,
            commands,
            interrupt,
            close,
            worker: Mutex::new(None),
        };
        (handle, inbox, stop, closing)
    }

    pub(crate) fn open(mut request: SessionOpenRequest) -> Result<OpenedSession, HarnessError> {
        let mut launch = request
            .spec
            .opencode
            .take()
            .ok_or_else(|| setup(Error::Session))?;
        let scope = request
            .recovery_context
            .take()
            .ok_or_else(|| setup(Error::Session))?
            .scope;
        let binary = launch.binary.clone();
        launch.options.cwd = request.spawn_root.take().unwrap_or(request.root);
        let model = Model::from_choice(&request.choice).map_err(setup)?;
        let (activity, reports) = broadcast::channel(1024);
        let shared = Arc::new(Shared::new(None, activity));
        let (commands, inbox) = mpsc::channel(QUEUE_LIMIT);
        let (interrupt, stop) = watch::channel(0);
        let (close, closing) = watch::channel(false);
        let (ready, readiness) = std::sync::mpsc::sync_channel(1);
        let shared_worker = Arc::clone(&shared);
        let saved_id = request.resume_session_id.take();
        let pins = request.directory_pins;
        let worker = std::thread::Builder::new()
            .name("build-opencode".into())
            .spawn(move || {
                let _pins = pins;
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build();
                let terminal = match runtime {
                    Ok(runtime) => crate::timing::driving_runtime(|| {
                        runtime.block_on(async {
                            match start(binary, *launch, &scope, saved_id.as_deref(), model).await {
                                Ok((server, id, events, confirmed)) => {
                                    let _version =
                                        crate::harness::inventory::report_running_version(
                                            crate::models::AgentProvider::OpenCode,
                                            &server.version,
                                        );
                                    *shared_worker.model.lock().unwrap() = Some(confirmed);
                                    shared_worker.active(false);
                                    if ready.send(Ok(id.clone())).is_err() {
                                        let _ = server.shutdown().await;
                                        return None;
                                    }
                                    worker::run(
                                        server,
                                        id,
                                        events,
                                        &shared_worker,
                                        inbox,
                                        stop,
                                        closing,
                                    )
                                    .await
                                    .err()
                                }
                                Err(error) => {
                                    let _ = ready.send(Err(error));
                                    Some(error)
                                }
                            }
                        })
                    }),
                    Err(_) => {
                        let _ = ready.send(Err(Error::Startup));
                        Some(Error::Startup)
                    }
                };
                shared_worker.ended(terminal);
            })?;
        let id = match readiness.recv_timeout(START_LIMIT) {
            Ok(Ok(id)) => id,
            Ok(Err(error)) => return Err(setup(error)),
            Err(_) => {
                close.send_replace(true);
                return Err(setup(Error::Startup));
            }
        };
        let surfaces = shared.surface_revision.subscribe();
        Ok(OpenedSession {
            session: Arc::new(Self {
                id,
                shared,
                commands,
                interrupt,
                close,
                worker: Mutex::new(Some(worker)),
            }),
            output: SessionOutput::reporting(reports, Some(surfaces)),
        })
    }
}

async fn start(
    binary: PathBuf,
    launch: Launch,
    scope: &RecoveryScope,
    saved_id: Option<&str>,
    model: Option<Model>,
) -> Result<(OpenCode, String, super::events::Events, Model), Error> {
    if launch.options.owner_id != scope.agent_id {
        return Err(Error::Session);
    }
    let mut server = OpenCode::start_owned(&binary, &launch.context, &launch.options).await?;
    let initialized = async {
        let model = match model {
            Some(model) => model,
            None => server.client.default_model().await?,
        };
        worker::validate_model(&server, &model).await?;
        let id = server.verify_or_create(scope, saved_id, &model).await?;
        if server.client.active(&id).await? {
            return Err(Error::SessionBusy);
        }
        server.client.set_model(&id, &model).await?;
        let events = super::events::Events::subscribe(&server.client).await?;
        Ok((id, events, model))
    }
    .await;
    match initialized {
        Ok((id, events, model)) => Ok((server, id, events, model)),
        Err(error) => {
            let _ = server.shutdown().await;
            Err(error)
        }
    }
}

fn setup(error: Error) -> HarnessError {
    HarnessError::Setup(error.to_string())
}

impl Drop for OpenCodeSession {
    fn drop(&mut self) {
        self.close.send_replace(true);
    }
}

impl AgentSession for OpenCodeSession {
    fn send_turn(&self, turn: &Turn) -> Result<(), HarnessError> {
        // Hold the watch read guard through queue admission so a concurrent
        // Stop is ordered entirely before or after this turn.
        let stop_generation = self.interrupt.borrow();
        self.commands
            .try_send(QueuedTurn {
                turn: turn.clone(),
                stop_generation: *stop_generation,
            })
            .map_err(|_| {
                HarnessError::Session("OpenCode cannot accept another turn right now.".into())
            })
    }

    fn status(&self) -> AgentStatus {
        self.shared.status.borrow().status
    }

    fn work_state(&self) -> (AgentStatus, bool) {
        let state = self.shared.status.borrow();
        (state.status, state.turn_open == Some(true))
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
        if Model::from_choice(choice).is_ok() {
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
        let worker = self.worker.lock().unwrap().take();
        if let Some(worker) = worker {
            let _ = worker.join();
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
        self.status() == AgentStatus::Working
    }

    fn interrupt(&self) -> Result<(), HarnessError> {
        self.interrupt
            .send_modify(|revision| *revision = revision.wrapping_add(1));
        Ok(())
    }

    fn session_id(&self) -> Option<String> {
        Some(self.id.clone())
    }

    fn active_choice(&self) -> (Option<String>, Option<String>) {
        let model = self.shared.model.lock().unwrap();
        model.as_ref().map_or((None, None), |model| {
            (Some(model.exact_id()), model.variant.clone())
        })
    }

    fn active_model(&self) -> Option<String> {
        self.active_choice().0
    }

    fn active_effort(&self) -> Option<String> {
        self.active_choice().1
    }

    fn surfaces(&self) -> Option<AgentSurfaces> {
        Some(self.shared.surfaces.lock().unwrap().rows.clone())
    }

    fn surface_activity(&self) -> SurfaceActivity {
        self.shared.surfaces.lock().unwrap().activity
    }

    fn surfaces_with_activity(&self) -> (Option<AgentSurfaces>, SurfaceActivity) {
        let held = self.shared.surfaces.lock().unwrap();
        (Some(held.rows.clone()), held.activity)
    }

    fn surfaces_changed(&self) -> Option<watch::Receiver<u64>> {
        Some(self.shared.surface_revision.subscribe())
    }

    #[cfg(test)]
    fn backdate_last_output(&self, ago: Duration) {
        *self.shared.last_work.lock().unwrap() = Instant::now() - ago;
    }
}
