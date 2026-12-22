use std::collections::VecDeque;
use std::path::PathBuf;
use std::time::Duration;

use super::limits::StateLimits;
use super::protocol::{
    ConnectionEvent, ErrorNotification, InitializeResult, NotificationError, OperationResult,
    PendingOperation, RpcError, ThreadOpenResult, TurnCompletion, TurnStartResult, TurnSteerResult,
    CLIENT_NAME,
};
use super::protocol_failure::DiagnosticPhase;
use crate::harness::{ActivityReport, AgentStatus, Harness, Turn, TurnChoiceSupport};
use crate::models::{AgentProvider, ModelChoice};
use semver::Version;

const MINIMUM_VERSION: &str = "0.153.0";

/// How many completed turns a session remembers, so a late notification for
/// one of them is recognised as late rather than as a turn of its own.
const REMEMBERED_TURNS: usize = 32;

/// Codex has already exhausted its own quick retries before Build steps in.
pub(super) const PROVIDER_RETRY_BACKOFF: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, PartialEq)]
pub enum SessionEffect {
    Request(PendingOperation),
    NotifyInitialized,
    ThreadReady(String),
    CloseTurn(String),
    Report(ActivityReport),
    RequireVersionEvidence,
    Close,
}

#[derive(Debug, Clone, PartialEq)]
pub enum SessionEvent {
    Start,
    SendTurn(String),
    SendChosenTurn(Turn),
    Interrupt,
    Connection(ConnectionEvent),
    ThreadStarted(String),
    TurnStarted(String),
    /// An item notification names its turn. Codex announces a turn before
    /// any of its items, so an item is never a turn's first word.
    ItemObserved(String),
    ObservedCompletion(TurnCompletion),
    ObservedError(ErrorNotification),
    VersionEvidence(Result<String, String>),
    CheckTimeouts,
    FailTurn(String),
    FailSession(String),
    Eof,
}

#[derive(Debug, thiserror::Error)]
#[error("Codex app-server protocol error: {0}")]
pub struct StateError(pub String);

#[derive(Debug, Clone)]
pub struct StateTransition {
    pub state: CodexSessionState,
    pub effects: Vec<SessionEffect>,
}

#[derive(Debug, Clone)]
pub struct CodexSessionState {
    root: PathBuf,
    selected_model: Option<String>,
    resume_id: Option<String>,
    phase: Phase,
    thread_id: Option<String>,
    active_model: Option<String>,
    active_effort: Option<String>,
    requested_choice: ModelChoice,
    /// The last choice Codex was given and took, in a request's own terms
    /// (`None` keeps Codex's default): what the session spawned with, then
    /// each accepted `turn/start`'s. A compaction's choice never reaches
    /// Codex, so it never lands here.
    applied_choice: ModelChoice,
    queued_turns: VecDeque<AcceptedTurn>,
    queued_bytes: usize,
    last_completion: Option<TurnCompletion>,
    completed_turns: VecDeque<String>,
    reported_error: Option<String>,
    pending_failure: Option<ProviderFailure>,
    recovery: Option<ProviderFailure>,
    retry_taken: bool,
    failed_notification_turns: VecDeque<String>,
    active_operation_id: Option<String>,
    /// The CLI version this session said it runs, held for the harness
    /// inventory until the session ends. Shared by every copy of the state.
    running_version: Option<crate::harness::inventory::ReportedVersion>,
}

#[derive(Debug, Clone)]
enum Phase {
    Starting,
    Initializing,
    AwaitingVersion,
    OpeningThread {
        observed_id: Option<String>,
        reconcile_since: Option<Duration>,
    },
    Waiting,
    StartingTurn {
        turn: AcceptedTurn,
        observed_id: Option<String>,
        completion: Option<TurnCompletion>,
        interrupt_after_start: bool,
        reconcile_since: Option<Duration>,
        /// A compaction's answer names no turn, so once it is in, the turn
        /// Codex announces next is the one to work in.
        compaction_answered: bool,
    },
    Working(WorkingTurn),
    Ending,
    Ended,
}

#[derive(Debug, Clone)]
struct WorkingTurn {
    id: String,
    steer: Option<PendingSteer>,
    interrupt: Option<PendingInterrupt>,
    completion: Option<TurnCompletion>,
    /// A compaction turn takes no steer input; Codex refuses it (#421), so
    /// messages sent meanwhile wait for a turn of their own.
    compaction: bool,
    /// The choice this turn was started with. A message frozen to the same
    /// choice can be steered into it — the way a claude child absorbs a
    /// message into its running turn — and only a message that chooses
    /// differently has to wait for a `turn/start` of its own.
    choice: ModelChoice,
}

#[derive(Debug, Clone)]
struct AcceptedTurn {
    turn: Turn,
    applied_choice: ModelChoice,
}

#[derive(Debug, Clone)]
struct ProviderFailure {
    turn_id: String,
    error: NotificationError,
    retry_at: Duration,
    choice: ModelChoice,
    operation_id: Option<String>,
}

pub(super) struct RecoveryCheckpoint {
    pub source: String,
    pub operation_id: Option<String>,
    pub summary: String,
    pub retry_at: Duration,
}

impl AcceptedTurn {
    fn is_compaction(&self) -> bool {
        super::CodexAppServerHarness.starts_compaction(&self.turn.text)
    }
}

#[derive(Debug, Clone)]
enum PendingSteer {
    Response { turn: AcceptedTurn },
    NoActiveTurn { turn: AcceptedTurn, since: Duration },
    ActiveTurnNotSteerable { turn: AcceptedTurn },
    ReplayAfterInterrupt { turn: AcceptedTurn },
}

#[derive(Debug, Clone)]
enum PendingInterrupt {
    Response,
    AwaitingCompletion,
}

impl CodexSessionState {
    pub fn new(
        root: PathBuf,
        selected_model: Option<String>,
        selected_effort: Option<String>,
        resume_id: Option<String>,
    ) -> CodexSessionState {
        let requested_choice = ModelChoice {
            provider: AgentProvider::CodexAppServer,
            model: selected_model.clone(),
            effort: selected_effort.clone(),
        };
        CodexSessionState {
            root,
            selected_model,
            resume_id,
            phase: Phase::Starting,
            applied_choice: requested_choice.clone(),
            thread_id: None,
            active_model: None,
            active_effort: None,
            requested_choice,
            queued_turns: VecDeque::new(),
            queued_bytes: 0,
            last_completion: None,
            completed_turns: VecDeque::new(),
            reported_error: None,
            pending_failure: None,
            recovery: None,
            retry_taken: false,
            failed_notification_turns: VecDeque::new(),
            active_operation_id: None,
            running_version: None,
        }
    }

    pub fn transition(
        &self,
        event: SessionEvent,
        now: Duration,
        limits: StateLimits,
    ) -> Result<StateTransition, StateError> {
        let mut state = self.clone();
        let effects = state.apply(event, now, limits)?;
        Ok(StateTransition { state, effects })
    }

    fn apply(
        &mut self,
        event: SessionEvent,
        now: Duration,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        match event {
            command @ (SessionEvent::Start
            | SessionEvent::SendTurn(_)
            | SessionEvent::SendChosenTurn(_)
            | SessionEvent::Interrupt) => self.apply_command(command, limits),
            SessionEvent::Connection(event) => self.apply_connection(event, now, limits),
            lifecycle @ (SessionEvent::ThreadStarted(_)
            | SessionEvent::TurnStarted(_)
            | SessionEvent::ItemObserved(_)
            | SessionEvent::ObservedCompletion(_)
            | SessionEvent::ObservedError(_)
            | SessionEvent::Eof) => self.apply_lifecycle(lifecycle, now, limits),
            reconciliation @ (SessionEvent::VersionEvidence(_) | SessionEvent::CheckTimeouts) => {
                self.apply_reconciliation(reconciliation, now, limits)
            }
            failure @ (SessionEvent::FailTurn(_) | SessionEvent::FailSession(_)) => {
                self.apply_failure(failure)
            }
        }
    }

    fn apply_command(
        &mut self,
        command: SessionEvent,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        match command {
            SessionEvent::Start => self.start(),
            SessionEvent::SendTurn(input) => self.send_turn(Turn::new(input), limits),
            SessionEvent::SendChosenTurn(turn) => self.send_turn(turn, limits),
            SessionEvent::Interrupt => self.interrupt(),
            _ => unreachable!(),
        }
    }

    fn apply_lifecycle(
        &mut self,
        event: SessionEvent,
        now: Duration,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        match event {
            SessionEvent::ThreadStarted(id) => self.thread_started(id, now),
            SessionEvent::TurnStarted(id) => self.turn_started(id, now),
            SessionEvent::ItemObserved(id) => self.item_observed(id, now),
            SessionEvent::ObservedCompletion(completion) => {
                self.complete_turn(completion, now, limits)
            }
            SessionEvent::ObservedError(notification) => {
                self.observe_error(notification, now, limits)
            }
            SessionEvent::Eof => {
                self.phase = Phase::Ended;
                self.running_version = None;
                Ok(vec![SessionEffect::Close])
            }
            _ => unreachable!(),
        }
    }

    fn apply_connection(
        &mut self,
        event: ConnectionEvent,
        now: Duration,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        match event {
            ConnectionEvent::Response { operation, result } => {
                self.response(operation, *result, now, limits)
            }
            _ => Err(StateError(
                "state received a non-response connection event".to_string(),
            )),
        }
    }

    fn apply_reconciliation(
        &mut self,
        event: SessionEvent,
        now: Duration,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        match event {
            SessionEvent::VersionEvidence(version) => self.version_evidence(version),
            SessionEvent::CheckTimeouts => self.check_timeouts(now, limits),
            _ => unreachable!(),
        }
    }

    fn apply_failure(&mut self, event: SessionEvent) -> Result<Vec<SessionEffect>, StateError> {
        match event {
            SessionEvent::FailTurn(reason) => self.fail_turn(reason),
            SessionEvent::FailSession(reason) => self.fail_session(reason),
            _ => unreachable!(),
        }
    }

    fn observe_error(
        &mut self,
        notification: ErrorNotification,
        now: Duration,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        if self.completed_turn(&notification.turn_id)
            || self
                .failed_notification_turns
                .contains(&notification.turn_id)
        {
            return Ok(Vec::new());
        }
        ensure_optional_id(&self.thread_id, &notification.thread_id, "error thread")?;
        let message = notification.error.failure_summary();
        // A sign-in failure's guidance belongs on the failure card.
        let mut effects: Vec<_> = notification
            .error
            .sign_in_failure_summary()
            .is_none()
            .then(|| operational_report(message.clone()))
            .into_iter()
            .collect();
        if !notification.will_retry {
            let mut completion = TurnCompletion::observed(
                notification.turn_id.clone(),
                "failed".into(),
                Some(message),
            );
            completion.details = Some(notification.error);
            effects.extend(self.complete_turn(completion, now, limits)?);
            if self.failed_notification_turns.len() == REMEMBERED_TURNS {
                self.failed_notification_turns.pop_front();
            }
            self.failed_notification_turns
                .push_back(notification.turn_id);
        }
        Ok(effects)
    }

    fn fail_session(&mut self, reason: String) -> Result<Vec<SessionEffect>, StateError> {
        self.reported_error = Some(reason.clone());
        self.phase = Phase::Ending;
        Ok(vec![operational_report(reason), SessionEffect::Close])
    }

    fn start(&mut self) -> Result<Vec<SessionEffect>, StateError> {
        if !matches!(self.phase, Phase::Starting) {
            return Err(StateError(
                "initialize was started more than once".to_string(),
            ));
        }
        self.phase = Phase::Initializing;
        Ok(vec![SessionEffect::Request(PendingOperation::Initialize)])
    }

    fn send_turn(
        &mut self,
        turn: Turn,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        let turn = self.accept_turn(turn)?;
        if self.recovery.is_some() {
            self.queue(turn, limits)?;
            return Ok(Vec::new());
        }
        let thread_id = self.thread_id.clone();
        match &mut self.phase {
            Phase::Waiting => Ok(vec![self.begin_start_turn(turn)]),
            Phase::Working(working)
                if working.interrupt.is_none()
                    && working.steer.is_none()
                    && steers_into(&turn, working) =>
            {
                let input = turn.turn.text.clone();
                let audio = turn.turn.audio.clone();
                working.steer = Some(PendingSteer::Response { turn });
                Ok(vec![SessionEffect::Request(PendingOperation::SteerTurn {
                    thread_id: thread_id.expect("an active turn has a thread"),
                    turn_id: working.id.clone(),
                    input,
                    audio,
                })])
            }
            Phase::Starting
            | Phase::Initializing
            | Phase::AwaitingVersion
            | Phase::OpeningThread { .. }
            | Phase::StartingTurn { .. }
            | Phase::Working(_) => {
                self.queue(turn, limits)?;
                Ok(Vec::new())
            }
            Phase::Ending | Phase::Ended => Err(StateError(
                "session has ended and accepts no more turns".to_string(),
            )),
        }
    }

    fn accept_turn(&mut self, turn: Turn) -> Result<AcceptedTurn, StateError> {
        let applied_choice = match &turn.choice {
            Some(frozen) => {
                if self.turn_choice_support(&frozen.model_choice) != TurnChoiceSupport::Native {
                    return Err(StateError(
                        "frozen turn choice requires a fresh session".to_string(),
                    ));
                }
                self.requested_choice = frozen.model_choice.clone();
                frozen.model_choice.clone()
            }
            None => self.requested_choice.clone(),
        };
        Ok(AcceptedTurn {
            turn,
            applied_choice,
        })
    }

    fn queue(&mut self, turn: AcceptedTurn, limits: StateLimits) -> Result<(), StateError> {
        let bytes = turn.turn.text.len();
        if self.queued_turns.len() >= limits.queued_turns {
            return Err(StateError(format!(
                "queued turn count exceeds {}",
                limits.queued_turns
            )));
        }
        if self.queued_bytes.saturating_add(bytes) > limits.queued_turn_bytes {
            return Err(StateError(format!(
                "queued turn bytes exceed {}",
                limits.queued_turn_bytes
            )));
        }
        self.queued_turns.push_back(turn);
        self.queued_bytes += bytes;
        Ok(())
    }

    fn interrupt(&mut self) -> Result<Vec<SessionEffect>, StateError> {
        if let Some(failure) = self.recovery.take() {
            let mut effects = vec![failed_report(
                format!(
                    "{} (automatic retry cancelled)",
                    failure.error.safe_message()
                ),
                failure.operation_id,
            )];
            self.retry_taken = false;
            if let Some(turn) = self.pop_queue() {
                effects.push(self.begin_start_turn(turn));
            }
            return Ok(effects);
        }
        let thread_id = self.thread_id.clone();
        let Phase::Working(working) = &mut self.phase else {
            return Ok(Vec::new());
        };
        if working.completion.is_some() || working.interrupt.is_some() {
            return Ok(Vec::new());
        }
        working.interrupt = Some(PendingInterrupt::Response);
        Ok(vec![SessionEffect::Request(
            PendingOperation::InterruptTurn {
                thread_id: thread_id.expect("an active turn has a thread"),
                turn_id: working.id.clone(),
            },
        )])
    }

    fn response(
        &mut self,
        operation: PendingOperation,
        result: Result<OperationResult, RpcError>,
        now: Duration,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        match operation {
            PendingOperation::Initialize => self.initialize_response(expect_initialize(result)?),
            PendingOperation::StartThread { .. } | PendingOperation::ResumeThread { .. } => {
                self.thread_response(operation, result, limits)
            }
            PendingOperation::StartTurn { input, .. } => {
                self.start_turn_response(input, result, limits)
            }
            PendingOperation::SteerTurn { turn_id, input, .. } => {
                self.steer_response(turn_id, input, result, now, limits)
            }
            PendingOperation::InterruptTurn { turn_id, .. } => {
                self.interrupt_response(turn_id, expect_interrupted(result)?, limits)
            }
            PendingOperation::ReadThread { .. } => Err(StateError(
                "thread/read metadata response reached session state".to_string(),
            )),
            PendingOperation::ReadGoal { .. } => Err(StateError(
                "thread/goal/get observation response reached session state".to_string(),
            )),
            PendingOperation::CompactThread { .. } => self.compact_response(result, limits),
        }
    }

    fn initialize_response(
        &mut self,
        result: Result<InitializeResult, RpcError>,
    ) -> Result<Vec<SessionEffect>, StateError> {
        if !matches!(self.phase, Phase::Initializing) {
            return Err(StateError(
                "initialize response arrived out of order".to_string(),
            ));
        }
        let result = result.map_err(rpc_failure)?;
        let Some(user_agent) = result.user_agent else {
            self.phase = Phase::AwaitingVersion;
            return Ok(vec![SessionEffect::RequireVersionEvidence]);
        };
        match leading_user_agent_version(&user_agent) {
            Some(version) => {
                accept_version(version.clone())?;
                self.report_running_version(&version);
                self.finish_initialize()
            }
            None => {
                self.phase = Phase::AwaitingVersion;
                Ok(vec![SessionEffect::RequireVersionEvidence])
            }
        }
    }

    fn version_evidence(
        &mut self,
        evidence: Result<String, String>,
    ) -> Result<Vec<SessionEffect>, StateError> {
        if !matches!(self.phase, Phase::AwaitingVersion) {
            return Err(StateError(
                "version evidence arrived out of order".to_string(),
            ));
        }
        let observed = evidence.map_err(|failure| {
            version_rejection(format!(
                "could not obtain Codex version evidence: {failure}"
            ))
        })?;
        let version = observed
            .strip_prefix("codex-cli ")
            .and_then(parse_version)
            .ok_or_else(|| {
                version_rejection(format!("could not parse Codex version from {observed:?}"))
            })?;
        accept_version(version.clone())?;
        self.report_running_version(&version);
        self.finish_initialize()
    }

    fn report_running_version(&mut self, version: &Version) {
        self.running_version = crate::harness::inventory::report_running_version(
            AgentProvider::CodexAppServer,
            &version.to_string(),
        );
    }

    fn finish_initialize(&mut self) -> Result<Vec<SessionEffect>, StateError> {
        self.phase = Phase::OpeningThread {
            observed_id: None,
            reconcile_since: None,
        };
        let cwd = self.root.to_string_lossy().into_owned();
        let open = match &self.resume_id {
            Some(thread_id) => PendingOperation::ResumeThread {
                thread_id: thread_id.clone(),
                cwd,
                model: self.selected_model.clone(),
            },
            None => PendingOperation::StartThread {
                cwd,
                model: self.selected_model.clone(),
            },
        };
        Ok(vec![
            SessionEffect::NotifyInitialized,
            SessionEffect::Request(open),
        ])
    }

    fn thread_started(
        &mut self,
        id: String,
        now: Duration,
    ) -> Result<Vec<SessionEffect>, StateError> {
        match &mut self.phase {
            Phase::OpeningThread {
                observed_id,
                reconcile_since,
            } => {
                establish_id(observed_id, &id, "thread")?;
                reconcile_since.get_or_insert(now);
                Ok(Vec::new())
            }
            Phase::Waiting | Phase::StartingTurn { .. } | Phase::Working(_)
                if self.thread_id.as_deref() == Some(id.as_str()) =>
            {
                Ok(Vec::new())
            }
            _ => Err(StateError(format!(
                "thread/started named unexpected thread {id}"
            ))),
        }
    }

    fn thread_response(
        &mut self,
        operation: PendingOperation,
        result: Result<OperationResult, RpcError>,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        let expected_resume = matches!(operation, PendingOperation::ResumeThread { .. });
        if expected_resume != self.resume_id.is_some() {
            return Err(StateError(
                "wrong thread-open response operation".to_string(),
            ));
        }
        let Phase::OpeningThread { observed_id, .. } = &self.phase else {
            return Err(StateError(
                "thread-open response arrived out of order".to_string(),
            ));
        };
        let observed = observed_id.clone();
        let typed_result = expect_thread_opened(result)?;
        let result = typed_result.map_err(|error| {
            if observed.is_some() {
                StateError(format!(
                    "thread was announced and then open failed: {}",
                    error.message
                ))
            } else {
                rpc_failure(error)
            }
        })?;
        self.verify_thread_settings(&result)?;
        let id = result.thread.id;
        if observed.as_deref().is_some_and(|candidate| candidate != id) {
            return Err(StateError(format!(
                "thread id mismatch: notification named {:?}, response named {id:?}",
                observed.unwrap()
            )));
        }
        self.thread_id = Some(id.clone());
        self.active_model = Some(result.model);
        self.active_effort = result.reasoning_effort;
        self.phase = Phase::Waiting;
        let mut effects = vec![SessionEffect::ThreadReady(id)];
        effects.extend(self.start_next_queued(limits));
        Ok(effects)
    }

    fn verify_thread_settings(&self, result: &ThreadOpenResult) -> Result<(), StateError> {
        let expected_cwd = self.root.to_string_lossy();
        let actual_cwd = &result.cwd;
        if actual_cwd != expected_cwd.as_ref() {
            return Err(StateError(format!(
                "thread cwd mismatch: expected {expected_cwd:?}, got {actual_cwd:?}"
            )));
        }
        if result.approval_policy != "never" {
            return Err(StateError(
                "Codex did not apply approvalPolicy=never".to_string(),
            ));
        }
        if result.sandbox.kind != "dangerFullAccess" {
            return Err(StateError(
                "Codex did not apply danger-full-access sandbox".to_string(),
            ));
        }
        if let Some(selected) = &self.selected_model {
            if result.model != *selected {
                return Err(StateError(format!(
                    "Codex opened model {:?}, expected {selected:?}",
                    result.model
                )));
            }
        }
        Ok(())
    }

    fn begin_start_turn(&mut self, turn: AcceptedTurn) -> SessionEffect {
        self.retry_taken = false;
        self.reported_error = None;
        self.active_operation_id = turn.turn.operation_id.clone();
        let thread_id = self
            .thread_id
            .clone()
            .expect("a turn starts only after its thread is ready");
        let operation = if turn.is_compaction() {
            PendingOperation::CompactThread { thread_id }
        } else {
            PendingOperation::StartTurn {
                thread_id,
                input: turn.turn.text.clone(),
                audio: turn.turn.audio.clone(),
                model: turn.applied_choice.model.clone(),
                effort: turn.applied_choice.effort.clone(),
            }
        };
        self.phase = Phase::StartingTurn {
            turn,
            observed_id: None,
            completion: None,
            interrupt_after_start: false,
            reconcile_since: None,
            compaction_answered: false,
        };
        SessionEffect::Request(operation)
    }

    fn start_turn_response(
        &mut self,
        input: String,
        result: Result<OperationResult, RpcError>,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        let Phase::StartingTurn {
            turn,
            observed_id,
            completion,
            interrupt_after_start,
            ..
        } = &self.phase
        else {
            return Err(StateError(
                "turn/start response arrived out of order".to_string(),
            ));
        };
        if turn.turn.text != input {
            return Err(StateError(
                "turn/start response input did not match".to_string(),
            ));
        }
        let accepted = turn.clone();
        let accepted_choice = turn.applied_choice.clone();
        let observed = observed_id.clone();
        let completed = completion.clone();
        let interrupt_after_start = *interrupt_after_start;
        let typed_result = expect_turn_started(result)?;
        let result = typed_result.map_err(|error| {
            if observed.is_some() || completed.is_some() {
                StateError(format!(
                    "turn was observed and then turn/start failed: {}",
                    error.message
                ))
            } else {
                rpc_failure(error)
            }
        })?;
        let id = result.turn.id;
        ensure_optional_id(&observed, &id, "turn/start")?;
        self.applied_choice = accepted_choice.clone();
        if let Some(model) = accepted_choice.model {
            self.active_model = Some(model);
        }
        if let Some(effort) = accepted_choice.effort {
            self.active_effort = Some(effort);
        }
        if let Some(completion) = completed {
            ensure_id(&completion.turn_id, &id, "completed turn")?;
            self.finish_turn(completion, limits)
        } else {
            Ok(self.enter_working(id, &accepted, interrupt_after_start))
        }
    }

    fn enter_working(
        &mut self,
        id: String,
        turn: &AcceptedTurn,
        interrupt_after_start: bool,
    ) -> Vec<SessionEffect> {
        self.phase = Phase::Working(WorkingTurn {
            id: id.clone(),
            steer: None,
            interrupt: interrupt_after_start.then_some(PendingInterrupt::Response),
            completion: None,
            compaction: turn.is_compaction(),
            choice: turn.applied_choice.clone(),
        });
        interrupt_after_start
            .then(|| {
                SessionEffect::Request(PendingOperation::InterruptTurn {
                    thread_id: self.thread_id.clone().expect("an active turn has a thread"),
                    turn_id: id,
                })
            })
            .into_iter()
            .collect()
    }

    /// Codex took the `/compact`. Its answer names no turn, so the turn is
    /// whichever one Codex has announced — or will announce next.
    fn compact_response(
        &mut self,
        result: Result<OperationResult, RpcError>,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        let Phase::StartingTurn {
            turn,
            observed_id,
            completion,
            interrupt_after_start,
            compaction_answered,
            ..
        } = &mut self.phase
        else {
            return Err(StateError(
                "thread/compact/start response arrived out of order".to_string(),
            ));
        };
        if let Err(error) = expect_compaction_started(result)? {
            return self.refuse_compaction(error, limits);
        }
        if let Some(completion) = completion.take() {
            return self.finish_turn(completion, limits);
        }
        let Some(id) = observed_id.clone() else {
            *compaction_answered = true;
            return Ok(Vec::new());
        };
        let turn = turn.clone();
        let interrupt_after_start = *interrupt_after_start;
        Ok(self.enter_working(id, &turn, interrupt_after_start))
    }

    /// A refused `/compact` is the agent's news, not the session's end: the
    /// reason is reported and the session goes back to waiting.
    fn refuse_compaction(
        &mut self,
        error: RpcError,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        let reason = format!(
            "Codex could not compact the thread because {}",
            error.message
        );
        self.reported_error = Some(reason.clone());
        self.phase = Phase::Waiting;
        let mut effects = vec![operational_report(reason)];
        effects.extend(self.start_next_queued(limits));
        Ok(effects)
    }

    fn turn_started(
        &mut self,
        id: String,
        now: Duration,
    ) -> Result<Vec<SessionEffect>, StateError> {
        match &mut self.phase {
            Phase::StartingTurn {
                turn,
                interrupt_after_start,
                compaction_answered: true,
                ..
            } => {
                let turn = turn.clone();
                let interrupt_after_start = *interrupt_after_start;
                Ok(self.enter_working(id, &turn, interrupt_after_start))
            }
            Phase::StartingTurn {
                observed_id,
                reconcile_since,
                ..
            } => {
                establish_id(observed_id, &id, "turn")?;
                reconcile_since.get_or_insert(now);
                Ok(Vec::new())
            }
            Phase::Working(working) if working.id == id => Ok(Vec::new()),
            Phase::Waiting if self.completed_turns.contains(&id) => Ok(Vec::new()),
            Phase::Waiting => Ok(self.adopt_codex_turn(id)),
            _ => Err(StateError(format!(
                "turn/started named unexpected turn {id}"
            ))),
        }
    }

    /// Codex starts turns of its own too — after a compaction, say (#421) —
    /// and the session works it like one it asked for. Such a turn runs on
    /// what Codex last applied, not on what was last requested: a
    /// compaction's frozen choice never reaches Codex.
    fn adopt_codex_turn(&mut self, id: String) -> Vec<SessionEffect> {
        self.recovery = None;
        let turn = AcceptedTurn {
            turn: Turn::new(String::new()),
            applied_choice: self.applied_choice.clone(),
        };
        self.enter_working(id, &turn, false)
    }

    /// An item is a turn's announcement only while the session awaits one.
    /// One for a turn already completed, or arriving while nothing runs, is
    /// late news of a turn that is over.
    fn item_observed(
        &mut self,
        id: String,
        now: Duration,
    ) -> Result<Vec<SessionEffect>, StateError> {
        if self.completed_turn(&id) || matches!(self.phase, Phase::Waiting) {
            return Ok(Vec::new());
        }
        self.turn_started(id, now)
    }

    fn completed_turn(&self, id: &str) -> bool {
        self.completed_turns.iter().any(|completed| completed == id)
    }

    fn complete_turn(
        &mut self,
        completion: TurnCompletion,
        now: Duration,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        if self.failed_notification_turns.contains(&completion.turn_id) {
            return Ok(Vec::new());
        }
        self.retain_provider_failure(&completion, now);
        if matches!(self.phase, Phase::StartingTurn { .. }) {
            return self.complete_starting_turn(completion, now, limits);
        }
        if matches!(self.phase, Phase::Working(_)) {
            return self.complete_working_turn(completion, limits);
        }
        if matches!(self.phase, Phase::Waiting) {
            return self.check_waiting_duplicate(completion);
        }
        Err(unexpected_completion(&completion))
    }

    fn retain_provider_failure(&mut self, completion: &TurnCompletion, now: Duration) {
        let choice = match &self.phase {
            Phase::StartingTurn { turn, .. } => turn.applied_choice.clone(),
            Phase::Working(working) => working.choice.clone(),
            _ => return,
        };
        if completion.status != "failed"
            || self
                .pending_failure
                .as_ref()
                .is_some_and(|failure| failure.turn_id == completion.turn_id)
        {
            return;
        }
        let error = completion
            .details
            .clone()
            .unwrap_or_else(|| NotificationError {
                message: completion
                    .error
                    .clone()
                    .unwrap_or_else(|| "Codex turn failed without error details".into()),
                codex_error_info: None,
                additional_details: None,
            });
        self.pending_failure = Some(ProviderFailure {
            turn_id: completion.turn_id.clone(),
            error,
            retry_at: now + PROVIDER_RETRY_BACKOFF,
            choice,
            operation_id: self.active_operation_id.clone(),
        });
    }

    fn complete_starting_turn(
        &mut self,
        completion: TurnCompletion,
        now: Duration,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        let Phase::StartingTurn {
            observed_id,
            completion: held,
            reconcile_since,
            compaction_answered,
            ..
        } = &mut self.phase
        else {
            unreachable!()
        };
        establish_id(observed_id, &completion.turn_id, "turn")?;
        if *compaction_answered {
            let mut effects = vec![SessionEffect::CloseTurn(completion.turn_id.clone())];
            effects.extend(self.finish_turn(completion, limits)?);
            return Ok(effects);
        }
        if let Some(existing) = held {
            return duplicate_completion(existing, &completion);
        }
        *held = Some(completion);
        reconcile_since.get_or_insert(now);
        Ok(vec![SessionEffect::CloseTurn(
            observed_id.clone().expect("completion established an id"),
        )])
    }

    fn complete_working_turn(
        &mut self,
        completion: TurnCompletion,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        let Phase::Working(working) = &mut self.phase else {
            unreachable!()
        };
        ensure_id(&working.id, &completion.turn_id, "turn/completed")?;
        if let Some(existing) = &working.completion {
            return duplicate_completion(existing, &completion);
        }
        let mut effects = vec![SessionEffect::CloseTurn(completion.turn_id.clone())];
        working.completion = Some(completion.clone());
        if pending_response(working) {
            return Ok(effects);
        }
        if let Some(steer) = working.steer.take() {
            let turn = retained_steer_turn(steer);
            self.queued_bytes += turn.turn.text.len();
            self.queued_turns.push_front(turn);
        }
        effects.extend(self.finish_turn(completion, limits)?);
        Ok(effects)
    }

    fn check_waiting_duplicate(
        &self,
        completion: TurnCompletion,
    ) -> Result<Vec<SessionEffect>, StateError> {
        match &self.last_completion {
            Some(existing) if existing.turn_id == completion.turn_id => {
                duplicate_completion(existing, &completion)
            }
            None => Err(unexpected_completion(&completion)),
            Some(_) => Err(unexpected_completion(&completion)),
        }
    }

    fn steer_response(
        &mut self,
        operation_turn_id: String,
        operation_input: String,
        result: Result<OperationResult, RpcError>,
        now: Duration,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        let (turn, completion) = self.take_pending_steer(&operation_turn_id, &operation_input)?;
        match result {
            Ok(OperationResult::TurnSteered(TurnSteerResult { turn_id })) => {
                self.accept_operation(&turn);
                self.accept_steer(turn_id, completion, limits)
            }
            Err(error) if error.is_no_active_turn() => {
                self.reconcile_no_active_turn(turn, completion, now, limits)
            }
            Err(error) if error.is_active_turn_not_steerable() => {
                self.reconcile_non_steerable(turn, completion, limits)
            }
            Ok(_) => Err(StateError(
                "turn/steer response body was mistyped".to_string(),
            )),
            Err(error) => Err(StateError(format!(
                "Codex did not deliver steer input: {}",
                error.message
            ))),
        }
    }

    fn take_pending_steer(
        &mut self,
        operation_turn_id: &str,
        operation_input: &str,
    ) -> Result<(AcceptedTurn, Option<TurnCompletion>), StateError> {
        let Phase::Working(working) = &mut self.phase else {
            return Err(StateError(
                "turn/steer response arrived out of order".to_string(),
            ));
        };
        ensure_id(&working.id, operation_turn_id, "steer operation")?;
        let Some(PendingSteer::Response { turn }) = working.steer.take() else {
            return Err(StateError(
                "turn/steer response had no pending steer".to_string(),
            ));
        };
        if turn.turn.text != operation_input {
            return Err(StateError(
                "turn/steer response input did not match".to_string(),
            ));
        }
        Ok((turn, working.completion.clone()))
    }

    fn accept_operation(&mut self, turn: &AcceptedTurn) {
        if let Some(operation_id) = &turn.turn.operation_id {
            self.active_operation_id = Some(operation_id.clone());
            if let Some(failure) = &mut self.pending_failure {
                failure.operation_id = Some(operation_id.clone());
            }
        }
    }

    fn accept_steer(
        &mut self,
        returned_turn_id: String,
        completion: Option<TurnCompletion>,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        let Phase::Working(working) = &self.phase else {
            unreachable!()
        };
        ensure_id(&working.id, &returned_turn_id, "turn/steer response")?;
        if completion.is_some() && working.interrupt.is_some() {
            return Ok(Vec::new());
        }
        match completion {
            Some(completion) => self.finish_turn(completion, limits),
            None => self.release_next_steer(limits),
        }
    }

    fn reconcile_no_active_turn(
        &mut self,
        turn: AcceptedTurn,
        completion: Option<TurnCompletion>,
        now: Duration,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        let Phase::Working(working) = &mut self.phase else {
            unreachable!()
        };
        let Some(completion) = completion else {
            working.steer = Some(PendingSteer::NoActiveTurn { turn, since: now });
            return Ok(Vec::new());
        };
        if working.interrupt.is_some() {
            working.steer = Some(PendingSteer::ReplayAfterInterrupt { turn });
            return Ok(Vec::new());
        }
        self.finish_with_replay(completion, turn, limits)
    }

    fn reconcile_non_steerable(
        &mut self,
        turn: AcceptedTurn,
        completion: Option<TurnCompletion>,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        let Phase::Working(working) = &mut self.phase else {
            unreachable!()
        };
        let Some(completion) = completion else {
            working.steer = Some(PendingSteer::ActiveTurnNotSteerable { turn });
            return Ok(Vec::new());
        };
        if working.interrupt.is_some() {
            working.steer = Some(PendingSteer::ReplayAfterInterrupt { turn });
            return Ok(Vec::new());
        }
        self.finish_with_replay(completion, turn, limits)
    }

    fn release_next_steer(
        &mut self,
        _limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        let Some(turn) = self.pop_queue() else {
            return Ok(Vec::new());
        };
        let input = turn.turn.text.clone();
        let audio = turn.turn.audio.clone();
        let thread_id = self.thread_id.clone().expect("an active turn has a thread");
        let Phase::Working(working) = &mut self.phase else {
            return Err(StateError(
                "cannot release steer without active turn".to_string(),
            ));
        };
        if working.interrupt.is_some() || !steers_into(&turn, working) {
            self.queued_bytes += input.len();
            self.queued_turns.push_front(turn);
            return Ok(Vec::new());
        }
        working.steer = Some(PendingSteer::Response { turn });
        Ok(vec![SessionEffect::Request(PendingOperation::SteerTurn {
            thread_id,
            turn_id: working.id.clone(),
            input,
            audio,
        })])
    }

    fn interrupt_response(
        &mut self,
        operation_turn_id: String,
        result: Result<(), RpcError>,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        let Phase::Working(working) = &mut self.phase else {
            return Err(StateError(
                "turn/interrupt response arrived out of order".to_string(),
            ));
        };
        ensure_id(&working.id, &operation_turn_id, "interrupt operation")?;
        if !matches!(working.interrupt, Some(PendingInterrupt::Response)) {
            return Err(StateError(
                "turn/interrupt response had no pending interrupt".to_string(),
            ));
        }
        let completion = working.completion.clone();
        if let Some(completion) = completion {
            return self.interrupt_after_completion(completion, result, limits);
        }
        self.interrupt_before_completion(result)
    }

    fn interrupt_before_completion(
        &mut self,
        result: Result<(), RpcError>,
    ) -> Result<Vec<SessionEffect>, StateError> {
        let Phase::Working(working) = &mut self.phase else {
            unreachable!()
        };
        let accepted = result.is_ok()
            || result
                .as_ref()
                .is_err_and(|error| error.is_no_active_turn());
        if accepted {
            working.interrupt = Some(PendingInterrupt::AwaitingCompletion);
            return Ok(Vec::new());
        }
        let error = result.expect_err("unaccepted result is an error");
        working.interrupt = None;
        self.reported_error = Some(error.message.clone());
        Ok(vec![operational_report(error.message)])
    }

    fn interrupt_after_completion(
        &mut self,
        completion: TurnCompletion,
        result: Result<(), RpcError>,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        let Phase::Working(working) = &mut self.phase else {
            unreachable!()
        };
        if matches!(working.steer, Some(PendingSteer::Response { .. })) {
            working.interrupt = None;
            return self.report_late_interrupt_error(result);
        }
        if let Some(steer) = working.steer.take() {
            let turn = retained_steer_turn(steer);
            return self.finish_with_replay(completion, turn, limits);
        }
        let report = match result {
            Err(error) if !error.is_no_active_turn() => {
                self.reported_error = Some(error.message.clone());
                Some(operational_report(error.message))
            }
            _ => None,
        };
        let mut effects = self.finish_turn(completion, limits)?;
        effects.splice(0..0, report);
        Ok(effects)
    }

    fn report_late_interrupt_error(
        &mut self,
        result: Result<(), RpcError>,
    ) -> Result<Vec<SessionEffect>, StateError> {
        match result {
            Err(error) if !error.is_no_active_turn() => {
                self.reported_error = Some(error.message.clone());
                Ok(vec![operational_report(error.message)])
            }
            _ => Ok(Vec::new()),
        }
    }

    fn finish_turn(
        &mut self,
        completion: TurnCompletion,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        let interrupted_retry = self.retry_taken
            && completion.status == "interrupted"
            && self.pending_failure.is_none();
        if completion_succeeded(&completion) {
            self.retry_taken = false;
        }
        self.remember_completion(completion.clone());
        if completion.error.is_some() {
            self.reported_error = completion.error;
        }
        self.phase = Phase::Waiting;
        let mut effects = self.finish_provider_failure();
        if interrupted_retry {
            let summary = "The automatic provider retry was interrupted".to_string();
            self.reported_error = Some(summary.clone());
            effects.push(failed_report(summary, self.active_operation_id.clone()));
        }
        if self.recovery.is_none() {
            effects.extend(self.start_next_queued(limits));
        }
        Ok(effects)
    }

    fn finish_with_replay(
        &mut self,
        completion: TurnCompletion,
        turn: AcceptedTurn,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        self.queued_bytes += turn.turn.text.len();
        self.queued_turns.push_front(turn);
        self.finish_turn(completion, limits)
    }

    fn finish_provider_failure(&mut self) -> Vec<SessionEffect> {
        let Some(failure) = self.pending_failure.take() else {
            return Vec::new();
        };
        let message = failure.error.failure_summary();
        self.reported_error = Some(message.clone());
        if !self.retry_taken && failure.error.is_transient() {
            self.retry_taken = true;
            self.recovery = Some(failure);
            Vec::new()
        } else {
            vec![failed_report(message, failure.operation_id)]
        }
    }

    fn remember_completion(&mut self, completion: TurnCompletion) {
        if !self.completed_turn(&completion.turn_id) {
            if self.completed_turns.len() == REMEMBERED_TURNS {
                self.completed_turns.pop_front();
            }
            self.completed_turns.push_back(completion.turn_id.clone());
        }
        self.last_completion = Some(completion);
    }

    fn start_next_queued(&mut self, _limits: StateLimits) -> Vec<SessionEffect> {
        self.pop_queue()
            .map(|turn| vec![self.begin_start_turn(turn)])
            .unwrap_or_default()
    }

    fn pop_queue(&mut self) -> Option<AcceptedTurn> {
        let turn = self.queued_turns.pop_front()?;
        self.queued_bytes -= turn.turn.text.len();
        Some(turn)
    }

    fn check_timeouts(
        &mut self,
        now: Duration,
        limits: StateLimits,
    ) -> Result<Vec<SessionEffect>, StateError> {
        if self
            .recovery
            .as_ref()
            .is_some_and(|failure| now >= failure.retry_at)
            && matches!(self.phase, Phase::Waiting)
        {
            let failure = self.recovery.take().expect("the retry is due");
            let error = format!("{:?}", failure.error.safe_message());
            let input = crate::templates::fill(
                crate::templates::MESSAGE_PROVIDER_RETRY,
                &[("error", error.as_str())],
            );
            let mut turn = Turn::new(input);
            turn.operation_id = failure.operation_id;
            let effect = self.begin_start_turn(AcceptedTurn {
                turn,
                applied_choice: failure.choice,
            });
            self.retry_taken = true;
            return Ok(vec![effect]);
        }
        let since = match &self.phase {
            Phase::OpeningThread {
                reconcile_since, ..
            }
            | Phase::StartingTurn {
                reconcile_since, ..
            } => *reconcile_since,
            Phase::Working(WorkingTurn {
                steer: Some(PendingSteer::NoActiveTurn { since, .. }),
                ..
            }) => Some(*since),
            _ => None,
        };
        if since.is_some_and(|started| now.saturating_sub(started) >= limits.reconciliation) {
            return Err(StateError(
                "notification/response reconciliation timed out".to_string(),
            ));
        }
        Ok(Vec::new())
    }

    fn fail_turn(&mut self, reason: String) -> Result<Vec<SessionEffect>, StateError> {
        self.reported_error = Some(reason.clone());
        let mut effects = vec![operational_report(reason)];
        if let Phase::StartingTurn {
            completion,
            interrupt_after_start,
            ..
        } = &mut self.phase
        {
            if completion.is_none() {
                *interrupt_after_start = true;
            }
            return Ok(effects);
        }
        effects.extend(self.interrupt()?);
        Ok(effects)
    }

    pub fn reconciliation_pending(&self) -> bool {
        matches!(
            &self.phase,
            Phase::OpeningThread {
                reconcile_since: Some(_),
                ..
            } | Phase::StartingTurn {
                reconcile_since: Some(_),
                ..
            } | Phase::Working(WorkingTurn {
                steer: Some(PendingSteer::NoActiveTurn { .. }),
                ..
            })
        )
    }

    pub fn timeout_delay(&self, now: Duration, limits: StateLimits) -> Option<Duration> {
        if self.reconciliation_pending() {
            Some(limits.reconciliation)
        } else {
            self.recovery
                .as_ref()
                .map(|failure| failure.retry_at.saturating_sub(now))
        }
    }

    /// The status of a session that has not reached its terminal phase, and
    /// `None` once it has. A terminal phase never reports
    /// [`AgentStatus::Ended`]: only the coordinator's published terminal
    /// outcome, which waits for the stdout, process, and stderr sources to
    /// settle, carries an ending and its exit code.
    pub fn live_status(&self) -> Option<AgentStatus> {
        match self.phase {
            Phase::Starting
            | Phase::Initializing
            | Phase::AwaitingVersion
            | Phase::OpeningThread { .. } => Some(AgentStatus::Starting),
            Phase::Waiting if self.recovery.is_some() => Some(AgentStatus::Working),
            Phase::Waiting => Some(AgentStatus::Waiting),
            Phase::StartingTurn { .. } | Phase::Working(_) => Some(AgentStatus::Working),
            Phase::Ending | Phase::Ended => None,
        }
    }

    pub(super) fn turn_open(&self) -> bool {
        match &self.phase {
            Phase::Waiting => self.recovery.is_some(),
            Phase::StartingTurn { .. } => true,
            Phase::Working(working) => working.completion.is_none(),
            _ => false,
        }
    }

    pub fn can_interrupt(&self) -> bool {
        self.recovery.is_some()
            || matches!(
                &self.phase,
                Phase::Working(working)
                    if working.completion.is_none() && working.interrupt.is_none()
            )
    }

    pub fn turn_choice_support(&self, choice: &ModelChoice) -> TurnChoiceSupport {
        let native_provider = choice.provider == AgentProvider::CodexAppServer;
        let model_supported = choice.model.is_some() || self.requested_choice.model.is_none();
        let effort_supported = choice.effort.is_some() || self.requested_choice.effort.is_none();
        if native_provider && model_supported && effort_supported {
            TurnChoiceSupport::Native
        } else {
            TurnChoiceSupport::RestartRequired
        }
    }

    pub fn session_id(&self) -> Option<String> {
        self.thread_id.clone()
    }

    pub fn failure_operation_id(&self) -> Option<String> {
        self.active_operation_id.clone()
    }

    pub(super) fn recovery_checkpoint(&self) -> Option<RecoveryCheckpoint> {
        self.pending_failure
            .as_ref()
            .or(self.recovery.as_ref())
            .map(|failure| RecoveryCheckpoint {
                source: format!(
                    "{}:{}",
                    self.thread_id.as_deref().unwrap_or("unopened"),
                    failure.turn_id
                ),
                operation_id: failure.operation_id.clone(),
                summary: failure.error.failure_summary(),
                retry_at: failure.retry_at,
            })
    }

    pub(super) fn automatic_retry_in_flight(&self) -> bool {
        self.retry_taken && matches!(self.phase, Phase::StartingTurn { .. } | Phase::Working(_))
    }

    pub(super) fn failure_source(&self) -> Option<String> {
        self.last_completion.as_ref().map(|completion| {
            format!(
                "{}:{}",
                self.thread_id.as_deref().unwrap_or("unopened"),
                completion.turn_id
            )
        })
    }

    pub(super) fn closed_turn_succeeded(&self, turn_id: &str) -> bool {
        let held = match &self.phase {
            Phase::StartingTurn { completion, .. } => completion.as_ref(),
            Phase::Working(working) => working.completion.as_ref(),
            _ => None,
        };
        held.or(self.last_completion.as_ref())
            .is_some_and(|completion| {
                completion.turn_id == turn_id && completion_succeeded(completion)
            })
    }

    pub fn diagnostic_phase(&self) -> &'static str {
        self.diagnostic_phase_kind().as_str()
    }

    pub(super) fn diagnostic_phase_kind(&self) -> DiagnosticPhase {
        match self.phase {
            Phase::Starting => DiagnosticPhase::Starting,
            Phase::Initializing => DiagnosticPhase::Initializing,
            Phase::AwaitingVersion => DiagnosticPhase::AwaitingVersion,
            Phase::OpeningThread { .. } => DiagnosticPhase::OpeningThread,
            Phase::Waiting => DiagnosticPhase::Waiting,
            Phase::StartingTurn { .. } => DiagnosticPhase::StartingTurn,
            Phase::Working(_) => DiagnosticPhase::Working,
            Phase::Ending => DiagnosticPhase::Ending,
            Phase::Ended => DiagnosticPhase::Ended,
        }
    }

    pub fn expected_parent_thread(&self) -> Option<String> {
        self.thread_id.clone().or_else(|| match &self.phase {
            Phase::OpeningThread {
                observed_id: Some(observed),
                ..
            } => Some(observed.clone()),
            _ => None,
        })
    }

    #[cfg(test)]
    pub fn parent_thread_matches(&self, thread_id: &str) -> bool {
        self.expected_parent_thread().as_deref() == Some(thread_id)
    }

    pub fn active_model(&self) -> Option<String> {
        self.active_model.clone()
    }

    pub fn active_effort(&self) -> Option<String> {
        self.active_effort.clone()
    }

    pub fn active_choice(&self) -> (Option<String>, Option<String>) {
        (self.active_model.clone(), self.active_effort.clone())
    }

    pub fn epitaph(&self) -> Option<String> {
        self.reported_error.clone()
    }

    #[cfg(test)]
    pub fn resume_id(&self) -> Option<&str> {
        self.resume_id.as_deref()
    }

    #[cfg(test)]
    pub fn queued_turn_count(&self) -> usize {
        self.queued_turns.len()
    }
}

fn establish_id(held: &mut Option<String>, id: &str, label: &str) -> Result<(), StateError> {
    match held {
        Some(existing) => ensure_id(existing, id, label),
        None => {
            *held = Some(id.to_string());
            Ok(())
        }
    }
}

fn ensure_optional_id(held: &Option<String>, id: &str, label: &str) -> Result<(), StateError> {
    match held {
        Some(existing) => ensure_id(existing, id, label),
        None => Ok(()),
    }
}

fn ensure_id(expected: &str, actual: &str, label: &str) -> Result<(), StateError> {
    if expected == actual {
        Ok(())
    } else {
        Err(StateError(format!(
            "{label} id mismatch: expected {expected:?}, got {actual:?}"
        )))
    }
}

fn duplicate_completion(
    existing: &TurnCompletion,
    duplicate: &TurnCompletion,
) -> Result<Vec<SessionEffect>, StateError> {
    if existing == duplicate {
        Ok(Vec::new())
    } else {
        Err(StateError(format!(
            "conflicting duplicate completion for turn {:?}",
            duplicate.turn_id
        )))
    }
}

fn unexpected_completion(completion: &TurnCompletion) -> StateError {
    StateError(format!(
        "turn/completed named unexpected turn {}",
        completion.turn_id
    ))
}

fn pending_response(working: &WorkingTurn) -> bool {
    matches!(working.steer, Some(PendingSteer::Response { .. }))
        || matches!(working.interrupt, Some(PendingInterrupt::Response))
}

fn rpc_failure(error: RpcError) -> StateError {
    StateError(format!("JSON-RPC {}: {}", error.code, error.message))
}

fn expect_initialize(
    result: Result<OperationResult, RpcError>,
) -> Result<Result<InitializeResult, RpcError>, StateError> {
    match result {
        Ok(OperationResult::Initialize(result)) => Ok(Ok(result)),
        Ok(_) => Err(StateError(
            "initialize response body was mistyped".to_string(),
        )),
        Err(error) => Ok(Err(error)),
    }
}

fn expect_thread_opened(
    result: Result<OperationResult, RpcError>,
) -> Result<Result<ThreadOpenResult, RpcError>, StateError> {
    match result {
        Ok(OperationResult::ThreadOpened(result)) => Ok(Ok(result)),
        Ok(_) => Err(StateError(
            "thread-open response body was mistyped".to_string(),
        )),
        Err(error) => Ok(Err(error)),
    }
}

fn expect_turn_started(
    result: Result<OperationResult, RpcError>,
) -> Result<Result<TurnStartResult, RpcError>, StateError> {
    match result {
        Ok(OperationResult::TurnStarted(result)) => Ok(Ok(result)),
        Ok(_) => Err(StateError(
            "turn/start response body was mistyped".to_string(),
        )),
        Err(error) => Ok(Err(error)),
    }
}

fn expect_compaction_started(
    result: Result<OperationResult, RpcError>,
) -> Result<Result<(), RpcError>, StateError> {
    match result {
        Ok(OperationResult::CompactionStarted) => Ok(Ok(())),
        Ok(_) => Err(StateError(
            "thread/compact/start response body was mistyped".to_string(),
        )),
        Err(error) => Ok(Err(error)),
    }
}

fn expect_interrupted(
    result: Result<OperationResult, RpcError>,
) -> Result<Result<(), RpcError>, StateError> {
    match result {
        Ok(OperationResult::TurnInterrupted) => Ok(Ok(())),
        Ok(_) => Err(StateError(
            "turn/interrupt response body was mistyped".to_string(),
        )),
        Err(error) => Ok(Err(error)),
    }
}

/// Whether `turn` can be handed to the running turn as steer input rather than
/// waiting for a `turn/start` of its own: an unchosen turn always can, and a
/// chosen one can when it chooses what the running turn already runs. Every
/// production turn is chosen — delivery freezes the agent's settings onto each
/// one — so without the second half no message ever reached a working Codex
/// agent mid-turn, while the same message reaches a working claude agent at
/// its next step boundary.
///
/// A `/compact` never steers: it is an operation of its own, not words for the
/// running turn. Nor does anything steer into a compaction's turn.
fn steers_into(turn: &AcceptedTurn, working: &WorkingTurn) -> bool {
    !turn.is_compaction()
        && !working.compaction
        && (turn.turn.choice.is_none() || turn.applied_choice == working.choice)
}

fn retained_steer_turn(steer: PendingSteer) -> AcceptedTurn {
    match steer {
        PendingSteer::Response { turn }
        | PendingSteer::NoActiveTurn { turn, .. }
        | PendingSteer::ActiveTurnNotSteerable { turn }
        | PendingSteer::ReplayAfterInterrupt { turn } => turn,
    }
}

fn operational_report(summary: String) -> SessionEffect {
    SessionEffect::Report(ActivityReport::bounded_task_update(
        &super::errors::sanitize_error(&summary),
    ))
}

fn failed_report(summary: String, operation_id: Option<String>) -> SessionEffect {
    SessionEffect::Report(ActivityReport::own_work(
        crate::harness::AgentActivity::TurnFailed {
            summary,
            operation_id,
            episode_id: None,
        },
    ))
}

fn completion_succeeded(completion: &TurnCompletion) -> bool {
    completion.status == "completed" && completion.error.is_none() && completion.details.is_none()
}

fn leading_user_agent_version(user_agent: &str) -> Option<Version> {
    let leading = user_agent.split_whitespace().next()?;
    let (name, raw_version) = leading.split_once('/')?;
    if name != CLIENT_NAME || raw_version.contains('/') {
        return None;
    }
    parse_version(raw_version)
}

fn accept_version(observed: Version) -> Result<(), StateError> {
    if observed < minimum_version() {
        return Err(version_rejection(format!(
            "Codex {observed} is unsupported"
        )));
    }
    Ok(())
}

fn parse_version(raw: &str) -> Option<Version> {
    Version::parse(raw).ok()
}

fn version_rejection(problem: String) -> StateError {
    StateError(format!(
        "{problem}; version {MINIMUM_VERSION} or newer is required"
    ))
}

fn minimum_version() -> Version {
    Version::parse(MINIMUM_VERSION).expect("the supported Codex version is valid")
}
