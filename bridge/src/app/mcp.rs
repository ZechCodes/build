#[cfg(unix)]
mod comment_receipts;
#[cfg(unix)]
mod read_lane;
mod task_secret_capability;
#[cfg(all(test, unix))]
pub(in crate::app) use read_lane::probe::{SqlReadProbe, SqlReadProbeEvent};

use crate::app::read_context::ReadContextSlot;
use crate::app::runtime::agents::scoped::mcp as scoped;
#[cfg(unix)]
use crate::app::session_summaries::UserActivityWrite;
use crate::app::tracker::scoped::mutation::TaskAdmission;
use crate::app::tracker::{AgentFilePlan, AgentFiles};
use crate::app::transactions::AgentWrite;
use crate::app::{
    apply_thread_action, off_the_workers, AppMutex, AppState, DeferredJob, DeferredNext,
    DeliveryRunner, SessionRegistry, VerbReply,
};
#[cfg(unix)]
use crate::mcp::control_timing;
use crate::mcp::{BridgeAction, DoneReport, TASK_SECRET_MCP_UNAVAILABLE};
use crate::store::now_rfc3339;
use crate::timing::workspace_review::{self as profile, Stage};
use crate::timing::{FrameClock, FrameTimer, WaitTimer};
use crate::update::AdmissionLease;
use serde_json::{json, Value};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

/// Who is on the other end of an authenticated MCP control frame.
///
/// The kind decides the tool surface, and it is read off the identity the frame
/// authenticated with — never off the frame's own claim about itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::app) enum AddressedSession {
    /// An agent working a plan or a run.
    Coding(McpConversationGeneration),
    /// A router deciding where one capture goes.
    Router {
        capture_id: String,
        agent_id: String,
    },
}

/// The conversation generation authenticated before a writer frame waits for
/// its mutation lock. Never retarget it after crossing an async boundary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::app) struct McpConversationGeneration {
    pub entity_id: String,
    pub agent_id: String,
    pub thread_id: String,
}

impl McpConversationGeneration {
    pub(in crate::app) fn guard(&self, state: &AppState) -> Result<(), String> {
        let address = state.resolve_conversation_address(&self.entity_id, Some(&self.agent_id))?;
        state.guard_mutation_thread_id(&address, Some(&Value::String(self.thread_id.clone())))
    }
}

/// The private method name used when applying MCP deferred work. Socket timing
/// uses the bounded families in `control_timing`.
pub(in crate::app) const MCP_CONTROL_METHOD: &str = "mcp.control";

/// How many mutation/report frames may enter the control plane's writer lane.
///
/// The remaining writers wait asynchronously instead of parking a dozen
/// blocking threads at the app mutex. Explicit read adapters bypass these
/// permits and use the once-captured immutable read service for admission,
/// query work and final fences, without acquiring the app mutex.
pub(in crate::app) const CONTROL_FRAMES_AT_THE_LOCK: usize = 2;

#[cfg(all(test, unix))]
pub(in crate::app) fn is_independent_read(frame: &Value) -> bool {
    read_lane::action(frame).is_some()
}

#[cfg(all(test, unix))]
pub(in crate::app) fn probe_guarded_mcp_read(
    state: &Arc<AppMutex>,
    frame: &Value,
    before_final: impl FnOnce(),
) -> (Value, usize) {
    read_lane::probe_guarded_read(state, frame, before_final)
}

#[cfg(all(test, unix))]
pub(in crate::app) fn probe_guarded_mcp_executables(
    state: &Arc<AppMutex>,
    frame: &Value,
) -> (Value, usize) {
    read_lane::probe_guarded_executables(state, frame)
}

/// The arrival clock shared by every control stream and the bounded mutation
/// turns used by writers and completion reports.
pub(in crate::app) struct ControlPlane {
    clock: Arc<FrameClock>,
    turns: Arc<tokio::sync::Semaphore>,
    owners: ReadContextSlot,
    delivery_wakes: OnceLock<tokio::sync::mpsc::Sender<Option<AdmissionLease>>>,
    #[cfg(unix)]
    comment_reads: crate::app::comment_reads::CommentReads,
    #[cfg(test)]
    legacy_task_secret_admission: bool,
    #[cfg(unix)]
    reads: Arc<read_lane::service::McpReadService>,
    #[cfg(test)]
    at_the_lock: std::sync::atomic::AtomicUsize,
    #[cfg(test)]
    most_at_the_lock: std::sync::atomic::AtomicUsize,
}

impl ControlPlane {
    #[cfg(all(test, unix))]
    pub(in crate::app) fn with_sql_probe(app: &AppState, probe: SqlReadProbe) -> Arc<Self> {
        let mut plane = Self::new(app);
        let service = &mut Arc::get_mut(&mut plane).unwrap().reads;
        Arc::get_mut(service).unwrap().sql_probe = Some(probe);
        plane
    }

    #[cfg(test)]
    pub(in crate::app) fn legacy_task_secret_peer(app: &AppState) -> Arc<Self> {
        let mut plane = Self::new(app);
        Arc::get_mut(&mut plane)
            .unwrap()
            .legacy_task_secret_admission = true;
        plane
    }

    pub(in crate::app) fn new(app: &AppState) -> Arc<ControlPlane> {
        Arc::new(ControlPlane {
            clock: Arc::clone(&app.frame_clock),
            owners: Arc::clone(&app.read_context),
            delivery_wakes: OnceLock::new(),
            #[cfg(unix)]
            comment_reads: app.comment_reads.clone(),
            #[cfg(unix)]
            reads: read_lane::service::McpReadService::capture(app),
            turns: Arc::new(tokio::sync::Semaphore::new(CONTROL_FRAMES_AT_THE_LOCK)),
            #[cfg(test)]
            legacy_task_secret_admission: false,
            #[cfg(test)]
            at_the_lock: Default::default(),
            #[cfg(test)]
            most_at_the_lock: Default::default(),
        })
    }

    /// Route exact supported reads independently; other frames take a writer
    /// turn. The arrival timer includes permit, pool and app-lock waits.
    #[cfg(unix)]
    async fn answer(
        self: &Arc<Self>,
        state: Arc<AppMutex>,
        frame: Value,
    ) -> Option<(Value, crate::thread::CommentExcerpts)> {
        let arrived = self.clock.queued();
        if let Some(action) = read_lane::action(&frame) {
            let timer = arrived.start(control_timing::READ);
            return Some(read_lane::answer(Arc::clone(&self.reads), frame, action, timer).await);
        }
        self.start_delivery_worker(&state);
        let timer = arrived.start_internal(control_timing::writer(&frame));
        let action = frame["request"]["action"]
            .as_str()
            .and_then(profile::Action::of);
        let turn = Turn::take_profiled(self, &timer, action).await;
        answer_off_the_workers(state, frame, timer, turn)
            .await
            .map(|response| (response, Default::default()))
    }

    #[cfg(unix)]
    fn start_delivery_worker(&self, state: &Arc<AppMutex>) {
        self.delivery_wakes.get_or_init(|| {
            let (wakes, mut requests) = tokio::sync::mpsc::channel(1);
            let state = Arc::downgrade(state);
            let clock = Arc::clone(&self.clock);
            tokio::spawn(async move {
                while let Some(lease) = requests.recv().await {
                    let Some(state) = state.upgrade() else {
                        return;
                    };
                    let clock = Arc::clone(&clock);
                    let drained = tokio::task::spawn_blocking(move || {
                        let timer = clock.frame("mcp.delivery_drain");
                        DeliveryRunner::drain_admitted(&state, &timer, lease);
                    });
                    if let Err(error) = drained.await {
                        eprintln!("MCP delivery drain failed: {error}");
                    }
                }
            });
            wakes
        });
    }

    fn wake_delivery(&self, state: &Arc<AppMutex>, timer: &FrameTimer) {
        let Some(wakes) = self.delivery_wakes.get() else {
            DeliveryRunner::drain(state, timer);
            return;
        };
        let lease = match state.update_admission() {
            Some(gate) => match gate.try_enter() {
                Some(lease) => Some(lease),
                None => return,
            },
            None => None,
        };
        // A pending wake already covers every committed turn and carries its
        // own lease. Work queued during the running drain leaves one more wake.
        if let Err(tokio::sync::mpsc::error::TrySendError::Closed(lease)) = wakes.try_send(lease) {
            DeliveryRunner::drain_admitted(state, timer, lease);
        }
    }

    /// The most writer/report frames admitted to the mutation lane at once.
    #[cfg(test)]
    pub(in crate::app) fn most_at_the_lock(&self) -> usize {
        self.most_at_the_lock
            .load(std::sync::atomic::Ordering::SeqCst)
    }
}

/// One mutation/report frame's turn in the bounded writer lane.
///
/// Held while the frame is at the lock, and given back while it waits on the
/// git it handed back: that git runs with the guard released, and a turn kept
/// through it would let two slow workspace operations stand every other
/// agent's frame in line with the mutex free. The frame takes a turn again
/// before it writes the git's outcome down. Its connection reads nothing more
/// until it is answered, so one agent's frames still land in the order sent.
pub(in crate::app) struct Turn {
    plane: Arc<ControlPlane>,
    permit: Option<tokio::sync::OwnedSemaphorePermit>,
    action: Option<profile::Action>,
}

impl Turn {
    #[cfg(test)]
    pub(in crate::app) async fn take(plane: &Arc<ControlPlane>, timer: &FrameTimer) -> Turn {
        Self::take_profiled(plane, timer, None).await
    }

    async fn take_profiled(
        plane: &Arc<ControlPlane>,
        timer: &FrameTimer,
        action: Option<profile::Action>,
    ) -> Turn {
        let mut turn = Turn {
            plane: Arc::clone(plane),
            permit: None,
            action,
        };
        turn.take_again(timer).await;
        turn
    }

    /// Give the turn back for as long as `work` runs, and wait for another
    /// after it.
    pub(in crate::app) async fn aside<T>(
        &mut self,
        timer: &FrameTimer,
        work: impl std::future::Future<Output = T>,
    ) -> T {
        self.give_back();
        let done = work.await;
        self.take_again(timer).await;
        done
    }

    async fn take_again(&mut self, timer: &FrameTimer) {
        let waiting = WaitTimer::start();
        let permit = Arc::clone(&self.plane.turns)
            .acquire_owned()
            .await
            .expect("the control plane's turns are never closed");
        let waited = waiting.elapsed();
        timer.record_permit_wait(waited);
        if let Some(action) = self.action {
            action.record(Stage::PermitWait, waited);
        }
        #[cfg(test)]
        {
            use std::sync::atomic::Ordering::SeqCst;
            let now = self.plane.at_the_lock.fetch_add(1, SeqCst) + 1;
            self.plane.most_at_the_lock.fetch_max(now, SeqCst);
        }
        self.permit = Some(permit);
    }

    fn give_back(&mut self) {
        if let Some(permit) = self.permit.take() {
            // Counted out while the permit is still held: dropped first, a
            // waiter it wakes could count itself in before this one left.
            #[cfg(test)]
            self.plane
                .at_the_lock
                .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
            drop(permit);
        }
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        self.give_back();
    }
}

/// Resolve a control frame only when it carries the current per-session
/// capability, returning the AGENT that sent it. The token is never included in
/// errors or logs.
///
/// `task_id` is the legacy spelling of the identity baked into the harness's
/// argv; that identity is the agent now, and the entity behind it is a lookup
/// away.
pub(in crate::app) fn authenticated_mcp_owner<'a>(
    frame: &'a Value,
    sessions: &SessionRegistry,
) -> Option<&'a str> {
    let owner = frame.get("task_id")?.as_str()?;
    let supplied = frame.get("session_token")?.as_str()?;
    sessions.token_matches(owner, supplied).then_some(owner)
}

#[cfg(unix)]
/// Run the git a socket line handed back — with the guard released and the
/// frame's turn given back, on a blocking thread so several harnesses at once
/// park no runtime worker — and write it down under the same timer. The
/// socket's twin of the drain in [`dispatch_frame`], for a router's tool and a
/// coding agent's report alike.
pub(in crate::app) async fn apply_off_the_socket(
    state: &Arc<AppMutex>,
    timer: &FrameTimer,
    turn: &mut Turn,
    mut deferred: DeferredJob,
) -> Result<Value, String> {
    let action = turn.action;
    let dispatch_scope = deferred.dispatch_scope();
    loop {
        let waiting = WaitTimer::start();
        #[cfg(test)]
        let scope_trace = super::scopes::ScopeTraceContext::current();
        let (done, pool_wait) = turn
            .aside(
                timer,
                tokio::task::spawn_blocking(move || {
                    #[cfg(test)]
                    let _scope_trace = scope_trace.map(|context| context.enter());
                    let waited = waiting.elapsed();
                    (profile::in_action(action, || deferred.run()), waited)
                }),
            )
            .await
            .expect("the lifecycle job panicked");
        timer.record_pool_wait(pool_wait);
        if let Some(action) = action {
            action.record(Stage::PoolWait, pool_wait);
        }
        let (next, _, activity) = profile::in_action(action, || {
            done.settle_stage(state, timer, MCP_CONTROL_METHOD, &Value::Null)
        });
        UserActivityWrite::persist(activity);
        match next {
            DeferredNext::Answered(answer) => return answer,
            DeferredNext::Again(next) => deferred = next.under(dispatch_scope.clone()),
        }
    }
}

pub(in crate::app) fn bind_done_listener(
    path: &std::path::Path,
) -> std::io::Result<tokio::net::UnixListener> {
    use std::os::unix::fs::PermissionsExt;

    let listener = tokio::net::UnixListener::bind(path)?;
    // bind(2) applies the process umask, but a permissive or changed umask must
    // never make the lifecycle control plane available to other local users.
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

#[cfg(unix)]
pub(in crate::app) async fn serve_done_listener(
    state: Arc<AppMutex>,
    listener: tokio::net::UnixListener,
) {
    let plane = {
        let state = Arc::clone(&state);
        off_the_workers(move || {
            let app = state.lock().unwrap();
            ControlPlane::new(&app)
        })
        .await
    };
    let mut accept_backoff =
        crate::backoff::Backoff::new(Duration::from_millis(100), Duration::from_secs(5));
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                accept_backoff.reset();
                tokio::spawn(handle_done_stream(
                    Arc::clone(&state),
                    stream,
                    Arc::clone(&plane),
                ));
            }
            Err(error) => {
                let wait = accept_backoff.current();
                eprintln!("done socket: accept error: {error}; retrying in {wait:?}");
                tokio::time::sleep(wait).await;
                accept_backoff.increase();
            }
        }
    }
}

#[cfg(unix)]
pub(in crate::app) async fn handle_done_stream(
    state: Arc<AppMutex>,
    stream: tokio::net::UnixStream,
    plane: Arc<ControlPlane>,
) {
    let (read_half, mut write_half) = stream.into_split();
    let mut lines = tokio::io::BufReader::new(read_half).lines();
    let mut pending: Option<comment_receipts::Pending> = None;
    while let Ok(Some(line)) = lines.next_line().await {
        // An opted-in adapter confirms on this same connection after its
        // stdout flush. EOF, cancellation or a different frame discards it.
        if let Some(read) = pending.take() {
            if line.is_empty() {
                read.delivered(&plane.comment_reads);
                continue;
            }
        }
        let Ok(frame) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        #[cfg(test)]
        let tool = read_lane::action(&frame).map(|action| action.tool_name());
        let reader = comment_receipts::Reader::capture(&plane, &frame);
        if let Some((response, excerpts)) = plane.answer(Arc::clone(&state), frame).await {
            #[cfg(test)]
            let serialized = match tool {
                Some(tool) => plane
                    .clock
                    .sample_serialization(tool, || response.to_string()),
                None => response.to_string(),
            };
            #[cfg(not(test))]
            let serialized = response.to_string();
            if write_half.write_all(serialized.as_bytes()).await.is_err()
                || write_half.write_all(b"\n").await.is_err()
                || write_half.flush().await.is_err()
            {
                break;
            }
            pending =
                reader.and_then(|reader| reader.sent(&response, excerpts, &plane.comment_reads));
        }
    }
}

/// Answer one writer/report frame on the blocking pool after permit admission.
///
/// App-lock waits and synchronous writer work must not park a runtime worker.
/// The frame's deferred awaits, including Git work with the guard released,
/// are driven from the same blocking thread. Supported reads use read_lane.
#[cfg(unix)]
async fn answer_off_the_workers(
    state: Arc<AppMutex>,
    frame: Value,
    timer: FrameTimer,
    mut turn: Turn,
) -> Option<Value> {
    let runtime = tokio::runtime::Handle::current();
    let waiting = WaitTimer::start();
    off_the_workers(move || {
        let waited = waiting.elapsed();
        timer.record_pool_wait(waited);
        if let Some(action) = turn.action {
            action.record(Stage::PoolWait, waited);
        }
        #[cfg(test)]
        let _scope_trace = state.scopes().trace_enabled().then(|| {
            use super::scopes::{ScopeTraceContext, ScopeTracePhase};
            ScopeTraceContext {
                request_id: crate::timing::mcp_reservation_request_id(),
                phase: ScopeTracePhase::Action,
            }
            .enter()
        });
        crate::timing::driving_runtime(|| {
            runtime.block_on(handle_authenticated_mcp_frame(
                &state, &frame, &timer, &mut turn,
            ))
        })
    })
    .await
}

pub(in crate::app) async fn handle_authenticated_mcp_frame(
    state: &Arc<AppMutex>,
    frame: &Value,
    timer: &FrameTimer,
    turn: &mut Turn,
) -> Option<Value> {
    #[cfg(test)]
    timer.sample_tool(
        serde_json::from_value::<BridgeAction>(frame["request"].clone())
            .as_ref()
            .map(BridgeAction::tool_name)
            .unwrap_or("done"),
    );
    let admission = state.update_admission();
    let _lease = match admission {
        Some(gate) => match gate.try_enter() {
            Some(lease) => Some(lease),
            None => {
                return Some(json!({
                    "ok": false,
                    "error": "bridge update handoff in progress"
                }))
            }
        },
        None => None,
    };
    let addressed = {
        let app = match state.reserve_dispatch(timer, || {
            let context = turn.plane.owners.load();
            scoped::preflight(context.as_deref()?, frame["task_id"].as_str()?)
        }) {
            Ok(app) => app,
            Err(error) => return Some(mcp_action_response(Err(error.into()))),
        };
        if frame.get("discover").is_some() {
            let result = task_secret_capability::discover(&app, frame);
            #[cfg(test)]
            let result = result.map(|mut reply| {
                if turn.plane.legacy_task_secret_admission {
                    reply["capabilities"] = json!([]);
                }
                reply
            });
            return Some(mcp_action_response(result));
        }
        authenticated_mcp_owner(frame, &app.session_registry)
            .map(str::to_string)
            .and_then(|agent_id| app.addressed_session(agent_id))
    };
    let reply = match addressed {
        Some(AddressedSession::Router { capture_id, .. }) => {
            handle_router_mcp_frame(state, frame, &capture_id, timer, turn).await
        }
        Some(AddressedSession::Coding(generation)) => {
            handle_coding_mcp_frame(state, frame, &generation, timer, turn).await
        }
        None => Some(json!({ "ok": false, "error": "unauthorized MCP session" })),
    };
    // No foreground state section remains. Socket delivery drains independently.
    state.settle_deferred_device_lifecycle(timer);
    reply
}

pub(in crate::app) async fn handle_router_mcp_frame(
    state: &Arc<AppMutex>,
    frame: &Value,
    capture_id: &str,
    timer: &FrameTimer,
    turn: &mut Turn,
) -> Option<Value> {
    if let Ok(report) =
        serde_json::from_value::<DoneReport>(frame.get("report").cloned().unwrap_or(Value::Null))
    {
        timer.lock(state).on_router_done(capture_id, report);
        return None;
    }
    let action = match parse_action_request(frame) {
        Ok(action) => action,
        Err(error) => return Some(mcp_action_response(Err(error))),
    };
    if action.requires_task_secret_attachments() {
        return Some(mcp_action_response(Err(TASK_SECRET_MCP_UNAVAILABLE.into())));
    }
    let (answered, deferred) = timer.lock(state).router_deferring(capture_id, action);
    let result = match deferred {
        Some(deferred) => apply_off_the_socket(state, timer, turn, deferred).await,
        None => answered,
    };
    turn.plane.wake_delivery(state, timer);
    Some(mcp_action_response(result))
}

pub(in crate::app) async fn handle_coding_mcp_frame(
    state: &Arc<AppMutex>,
    frame: &Value,
    generation: &McpConversationGeneration,
    timer: &FrameTimer,
    turn: &mut Turn,
) -> Option<Value> {
    if let Ok(report) =
        serde_json::from_value::<DoneReport>(frame.get("report").cloned().unwrap_or(Value::Null))
    {
        {
            let mut app = match crate::app::runtime::agents::scoped::completion::lock_done(
                state,
                timer,
                generation,
                report.status,
            ) {
                Ok(app) => app,
                Err(error) => return Some(mcp_action_response(Err(error.into()))),
            };
            if let Err(error) = generation.guard(&app) {
                return Some(mcp_action_response(Err(error)));
            }
            if let Err(error) = app
                .refuse_archived_entity(&generation.entity_id)
                .and_then(|_| app.refuse_run_recovery(&generation.entity_id))
            {
                return Some(mcp_action_response(Err(error)));
            }
            app.done_for_agent(&generation.entity_id, &generation.agent_id, report);
        }
        turn.plane.wake_delivery(state, timer);
        return None;
    }
    let action = match parse_action_request(frame) {
        Ok(action) => action,
        Err(error) => return Some(mcp_action_response(Err(error))),
    };
    let files = match stage_agent_files(state, frame, &action, generation, timer, turn).await {
        Ok(files) => files,
        Err(error) => return Some(mcp_action_response(Err(error))),
    };
    let profile_action = turn.action;
    let (answered, deferred) = match profile::in_action(profile_action, || {
        let _dispatch = profile::stage(Stage::Dispatch);
        let (guard, task_admission) =
            match scoped::lock_action(state, timer, &action, &frame["request"], generation) {
                Ok(app) => app,
                Err(error) => return Err(error.into()),
            };
        let mut app = AgentWrite::reserved(state, timer, guard);
        app.authorized_agent_action(
            frame,
            generation,
            action,
            &turn.plane,
            &task_admission,
            &files,
        )
    }) {
        Ok(dispatched) => dispatched,
        Err(error) => return Some(mcp_action_response(Err(error))),
    };
    let result = match deferred {
        Some(deferred) => apply_off_the_socket(state, timer, turn, deferred).await,
        None => answered,
    };
    turn.plane.wake_delivery(state, timer);
    Some(mcp_action_response(result))
}

/// Open and copy files after authentication but before taking the mutation
/// lock. Publication later rechecks the caller, destination and task state.
async fn stage_agent_files(
    state: &Arc<AppMutex>,
    frame: &Value,
    action: &BridgeAction,
    generation: &McpConversationGeneration,
    timer: &FrameTimer,
    turn: &mut Turn,
) -> Result<AgentFiles, String> {
    if AgentFilePlan::listed(action).is_empty() {
        return Ok(AgentFiles::default());
    }
    let plan = {
        let app = timer.lock(state);
        let session = task_secret_capability::guard_action(&app, frame, generation, action)?;
        app.guard_archived_action(&generation.entity_id, action)?;
        let surface = app.agent_mcp_surface(&generation.entity_id, &generation.agent_id);
        if !action.allowed_on(surface) {
            return Err("This session cannot attach files here.".into());
        }
        if session.is_some() {
            task_secret_capability::prepare_write(&app, frame, action.clone(), session)?;
        }
        AgentFilePlan::capture(
            &app,
            crate::app::AgentSender {
                entity_id: &generation.entity_id,
                agent_id: &generation.agent_id,
            },
            action,
        )?
    };
    turn.aside(timer, tokio::task::spawn_blocking(move || plan.stage()))
        .await
        .map_err(|_| "The attachment copy was interrupted.".into())
}

fn parse_action_request(frame: &Value) -> Result<BridgeAction, String> {
    // Serde errors can echo untrusted action names and field contents. Return
    // one fixed refusal after session authentication, including for actions
    // introduced by an adapter newer than this daemon.
    let request = &frame["request"];
    check_legacy_task_secret_action(request)?;
    serde_json::from_value(request.clone()).map_err(|_| "invalid MCP action request".to_string())
}

fn check_legacy_task_secret_action(mut request: &Value) -> Result<(), String> {
    while request["action"] == "tracker_with_waiting_on" {
        if let Some(error) = crate::mcp::legacy_task_secret_refusal(Some(request)) {
            return Err(error.into());
        }
        request = &request["wrapped"];
    }
    if matches!(
        request["action"].as_str(),
        Some("tracker_create_task" | "tracker_comment_task" | "tracker_review_comment_task")
    ) {
        if let Some(error) = crate::mcp::legacy_task_secret_refusal(Some(request)) {
            return Err(error.into());
        }
    }
    Ok(())
}

pub(in crate::app) fn mcp_action_response(result: Result<Value, String>) -> Value {
    match result {
        Ok(result) => {
            let mut response = serde_json::Map::new();
            response.insert("ok".into(), Value::Bool(true));
            response.insert("result".into(), result);
            Value::Object(response)
        }
        Err(error) => match crate::api::v1::reviews::errors::decode(&error) {
            Some(error) => {
                let mut response = error.into_reply(Value::Null);
                response.as_object_mut().unwrap().remove("id");
                response
            }
            None => json!({ "ok": false, "error": error }),
        },
    }
}

type AgentActionReply = (Result<Value, String>, Option<DeferredJob>);

impl AppState {
    pub(in crate::app) fn mcp_conversation_generation(
        &self,
        entity_id: &str,
        agent_id: &str,
    ) -> Result<McpConversationGeneration, String> {
        let address = self.resolve_conversation_address(entity_id, Some(agent_id))?;
        Ok(McpConversationGeneration {
            entity_id: entity_id.into(),
            agent_id: agent_id.into(),
            thread_id: self.conversation_at(&address)?.id.clone(),
        })
    }

    /// Listen on the daemon control socket for `done` reports forwarded by the
    /// per-task `build-bridge mcp` servers, and route each to its task's `on_done`.
    pub fn spawn_done_socket(state: Arc<AppMutex>, path: String) {
        tokio::spawn(async move {
            if let Some(parent) = std::path::Path::new(&path).parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            // A socket file that ANSWERS belongs to a running daemon: its
            // harnesses dial this path for every `done`, and unlinking it out
            // from under them silently breaks each one's report. A second
            // bridge (a dev stack launched from inside an agent session that
            // inherited BRIDGE_MCP_SOCKET, say) must refuse loudly instead of
            // stealing the control plane. Only a DEAD file — one nothing
            // accepts on — is stale debris to clear.
            if std::os::unix::net::UnixStream::connect(&path).is_ok() {
                eprintln!(
                    "done socket: {path} is already served by a live daemon; refusing to \
                     replace it. Set BRIDGE_MCP_SOCKET to a private path for this instance."
                );
                return;
            }
            let _ = std::fs::remove_file(&path);
            let listener = match bind_done_listener(std::path::Path::new(&path)) {
                Ok(l) => l,
                Err(e) => {
                    eprintln!("done socket: bind {path} failed: {e}");
                    return;
                }
            };
            eprintln!("done socket: listening on {path}");
            serve_done_listener(state, listener).await;
        });
    }

    /// Route an agent's `done` to its owner's lifecycle transition, by owner
    /// lookup (plans map, then runs map), without draining: a report whose
    /// follow-up has git to run hands that git back HERE, to the socket that
    /// can release the guard before running it. The
    /// `done` twin of [`AppState::dispatch_deferring`].
    #[cfg(test)]
    pub(in crate::app) fn done_for_entity(&mut self, entity_id: &str, report: DoneReport) {
        let agent_id = self
            .entity_agents(entity_id)
            .ok()
            .and_then(|agents| agents.primary())
            .map(|agent| agent.id.clone());
        self.done_for_resolved_agent(entity_id, agent_id.as_deref(), report);
    }

    fn done_for_resolved_agent(
        &mut self,
        entity_id: &str,
        agent_id: Option<&str>,
        report: DoneReport,
    ) {
        if self.plans.contains_key(entity_id) {
            self.on_plan_agent_done(entity_id, agent_id, report);
        } else if self.runs.contains_key(entity_id) {
            self.on_run_agent_done(entity_id, agent_id, report);
        } else {
            eprintln!("on_agent_done: unknown entity {entity_id}");
        }
    }

    /// Route a report while retaining the authenticated actor long enough to
    /// stop only that agent's execution clock.
    ///
    /// The report is the user's to read, whoever started the turn. An agent
    /// that was asked for something by another agent answers it with
    /// `message_agent`; nothing here carries these words to anybody else.
    pub(in crate::app) fn done_for_agent(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        report: DoneReport,
    ) {
        self.record_agent_working_since(entity_id, agent_id, None);
        // A Complete hands the task the agent holds on to In review (spec:
        // Tasks → Automatic activity), and then says what it still holds
        // (spec: Tasks → The Complete reminder). Both before the lifecycle
        // routing below, which may end the run this agent belongs to and take
        // the binding the task is found through with it.
        //
        // The reminder runs second so that a task this very report handed on
        // is described as it now stands rather than as it stood a moment ago —
        // which is also what keeps it out of the list.
        if report.status == crate::mcp::DoneStatus::Completed {
            self.move_held_task_on_complete(entity_id, agent_id);
            self.remind_of_open_tasks(entity_id, agent_id);
        }
        self.done_for_resolved_agent(entity_id, Some(agent_id), report);
    }

    /// Execute an MCP thread request against the conversation owner resolved
    /// from the agent identity baked into that session's MCP command. The
    /// authenticated agent resolves to its current plan or run; planned runs
    /// resolve unread/reply actions to the owning Task (legacy plan id), while
    /// planless adopted runs retain their independent worktree conversation.
    #[cfg(test)]
    pub(in crate::app) fn on_mcp_action(
        &mut self,
        entity_id: &str,
        action: BridgeAction,
    ) -> Result<Value, String> {
        let agent_id = self.entity_agents(entity_id)?.resolve(None)?.id.clone();
        self.on_agent_mcp_action(entity_id, &agent_id, action)
    }

    #[cfg(test)]
    pub(in crate::app) fn authorized_agent_action(
        &mut self,
        frame: &Value,
        generation: &McpConversationGeneration,
        action: BridgeAction,
        plane: &ControlPlane,
    ) -> Result<AgentActionReply, String> {
        let files = AgentFiles::inline(self, &generation.entity_id, &generation.agent_id, &action);
        AgentWrite::inline(self).authorized_agent_action(
            frame,
            generation,
            action,
            plane,
            &TaskAdmission::Unscoped,
            &files,
        )
    }
}

impl AgentWrite<'_> {
    fn authorized_agent_action(
        &mut self,
        frame: &Value,
        generation: &McpConversationGeneration,
        action: BridgeAction,
        _plane: &ControlPlane,
        task_admission: &TaskAdmission,
        files: &AgentFiles,
    ) -> Result<AgentActionReply, String> {
        #[cfg(test)]
        if _plane.legacy_task_secret_admission && action.requires_task_secret_attachments() {
            return Err(crate::mcp::TASK_SECRET_MCP_UNAVAILABLE.into());
        }
        let session = task_secret_capability::guard_action(self, frame, generation, &action)?;
        let (action, secret) = task_secret_capability::prepare_write(self, frame, action, session)?;
        if self.uses_candidate()
            && secret.is_none()
            && files.is_empty()
            && (scoped::conversation_write(action.tool_name(), &frame["request"])
                || task_admission.filing_id().is_some()
                || (task_admission.footprint().is_some() && scoped::plain_task_write(&action)))
        {
            // A reset of a different owner may delete an attachment that
            // this task is about to reference. File-bearing posts keep the
            // app lock from attachment validation through the commit.
            // No registry reconciliation, deferred job or rollback checkpoint
            // may span a detached save. A send queues only an accepted receipt.
            let tool = action.tool_name();
            let answer = self
                .on_agent_mcp_action(
                    &generation.entity_id,
                    &generation.agent_id,
                    action,
                    task_admission,
                    files,
                )
                .map(|reply| reply.expect_answered(tool));
            #[cfg(test)]
            if let Some(work) = self.returned_or_probe(None) {
                return Ok((
                    answer,
                    Some(self.claim_deferred(work, None).under_entered_grant()),
                ));
            }
            return Ok((answer, None));
        }
        Ok(self.agent_action_with_secret_deferring(
            &generation.entity_id,
            &generation.agent_id,
            action,
            secret,
            task_admission,
            files,
        ))
    }
}

impl AppState {
    /// One agent's tool, without draining: the coding and project surfaces'
    /// twin of [`AppState::router_deferring`]. A project agent's write tool can
    /// hand back git the way a verb does — cutting a workspace is the same
    /// `workspace.create` the browser calls — and the socket is the one place
    /// that can run it with the guard released.
    #[cfg(test)]
    pub(in crate::app) fn agent_action_deferring(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        action: BridgeAction,
    ) -> AgentActionReply {
        let files = AgentFiles::inline(self, entity_id, agent_id, &action);
        self.agent_action_with_secret_deferring(
            entity_id,
            agent_id,
            action,
            None,
            &TaskAdmission::Unscoped,
            &files,
        )
    }

    fn agent_action_with_secret_deferring(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        action: BridgeAction,
        secret: Option<crate::store::TaskSecretRequest>,
        task_admission: &TaskAdmission,
        files: &AgentFiles,
    ) -> AgentActionReply {
        let queued_before = self.delivery_queue.checkpoint();
        self.device_lifecycle_holds += 1;
        #[cfg(test)]
        let action = match action {
            BridgeAction::TaskSecretProbe { topic } => BridgeAction::SetTopic { topic },
            action => action,
        };
        let answered = match secret {
            Some(request) => AgentWrite::inline(self)
                .task_surface_action(
                    entity_id,
                    agent_id,
                    &action,
                    Some(request),
                    &TaskAdmission::Unscoped,
                    files,
                )
                .unwrap_or_else(|| Err("invalid MCP action request".into())),
            None => AgentWrite::inline(self).on_agent_mcp_action(
                entity_id,
                agent_id,
                action,
                task_admission,
                files,
            ),
        };
        self.device_lifecycle_holds -= 1;
        if answered.is_err() {
            self.drop_turns_queued_since(queued_before);
        }
        let (answered, returned) = match answered.map(VerbReply::into_parts) {
            Ok((answer, work)) => (Ok(answer), work),
            Err(refusal) => (Err(refusal), None),
        };
        // Work the tool returned is the job.
        let deferred = self
            .returned_or_probe(returned)
            .map(|work| self.claim_deferred(work, None).under_entered_grant());
        self.settle_device_lifecycle();
        (answered, deferred)
    }

    /// One agent's tool, drained — for the tests that own the state directly
    /// and have no mutex to release. Running it is what the MCP control socket
    /// does with the guard released.
    #[cfg(test)]
    pub(in crate::app) fn agent_action(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        action: BridgeAction,
    ) -> Result<Value, String> {
        self.with_inline_deferred(|app| {
            let (answered, deferred) = app.agent_action_deferring(entity_id, agent_id, action);
            let Some(mut deferred) = deferred else {
                return answered;
            };
            loop {
                let done = deferred.run();
                match app.apply_deferred_stage(MCP_CONTROL_METHOD, &Value::Null, done) {
                    DeferredNext::Answered(answer) => return answer,
                    DeferredNext::Again(next) => deferred = next,
                }
            }
        })
    }

    /// The project-scoped tools, each a thin wrapper over the verb the client
    /// calls. `None` is "not one of mine", which is every conversation tool and
    /// everything the router surface answers.
    ///
    /// Not the project agent's alone: an agent working in a checkout carries
    /// most of these too, and reaches the same handlers. Which project is read
    /// or written comes from the CALLING agent's own binding — a project
    /// conversation for the project agent, its run for an agent in a checkout —
    /// and never from a tool argument, so none of these carries a project id.
    fn project_scoped_action(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        action: &BridgeAction,
    ) -> Option<Result<Value, String>> {
        Some(match action {
            BridgeAction::SetAgentModel {
                agent_id: target,
                model,
                effort,
            } => self.set_agent_model(
                crate::app::AgentSender {
                    entity_id,
                    agent_id,
                },
                target,
                model,
                effort.as_deref(),
            ),
            BridgeAction::ListHarnesses => Ok(self.harness_table()),
            BridgeAction::ListWorkspaces => self.project_agent_workspaces(entity_id),
            BridgeAction::ListProjectSources => self.project_agent_sources(entity_id),
            BridgeAction::ListWorkspaceAgents { workspace_id } => {
                self.project_agent_workspace_agents(entity_id, workspace_id)
            }
            BridgeAction::AddWorkspaceAgent {
                workspace_id,
                level,
                harness,
                model,
                effort,
                name,
                role,
                capability,
            } => self.project_agent_add_workspace_agent(
                crate::app::AgentSender {
                    entity_id,
                    agent_id,
                },
                workspace_id,
                crate::app::AgentChoiceArgs {
                    harness: harness.as_deref(),
                    model: model.as_deref(),
                    effort: effort.as_deref(),
                    role: role.as_deref(),
                    capability: capability.as_deref(),
                },
                name.as_deref(),
                *level,
            ),
            BridgeAction::RemoveWorkspaceAgent {
                workspace_id,
                agent_id: removed,
            } => self.project_agent_remove_workspace_agent(
                entity_id,
                workspace_id,
                removed,
                agent_id,
            ),
            BridgeAction::ListProjectAgents => self.project_agent_project_agents(entity_id),
            BridgeAction::AddProjectAgent {
                level,
                harness,
                model,
                effort,
                name,
                role,
                capability,
            } => self.project_agent_add_project_agent(
                crate::app::AgentSender {
                    entity_id,
                    agent_id,
                },
                crate::app::AgentChoiceArgs {
                    harness: harness.as_deref(),
                    model: model.as_deref(),
                    effort: effort.as_deref(),
                    role: role.as_deref(),
                    capability: capability.as_deref(),
                },
                name.as_deref(),
                *level,
            ),
            _ => return None,
        })
    }

    /// The source tools, whose verbs hand back the git or configuration probe
    /// they defer; `None` for any other tool.
    fn source_tool_action(
        &mut self,
        entity_id: &str,
        action: &BridgeAction,
    ) -> Option<Result<VerbReply, String>> {
        Some(match action {
            BridgeAction::AddProjectSource {
                path,
                remote,
                name,
                base_branch,
            } => self.project_agent_add_project_source(
                entity_id,
                crate::app::ProjectSourceArgs {
                    path: path.as_deref(),
                    remote: remote.as_deref(),
                    name: name.as_deref(),
                    base_branch: base_branch.as_deref(),
                },
            ),
            BridgeAction::RemoveProjectSource { source_id } => {
                self.project_agent_remove_project_source(entity_id, source_id)
            }
            BridgeAction::AddEnvironmentSource {
                path,
                remote,
                name,
                base_branch,
            } => self.project_agent_add_environment_source(
                entity_id,
                crate::app::ProjectSourceArgs {
                    path: path.as_deref(),
                    remote: remote.as_deref(),
                    name: name.as_deref(),
                    base_branch: base_branch.as_deref(),
                },
            ),
            BridgeAction::RemoveEnvironmentSource { source_id } => {
                self.project_agent_remove_environment_source(entity_id, source_id)
            }
            _ => return None,
        })
    }

    /// The workspace tools, whose verbs hand back the filesystem work they
    /// defer; `None` for any other tool.
    fn workspace_tool_action(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        action: &BridgeAction,
    ) -> Option<Result<VerbReply, String>> {
        Some(match action {
            BridgeAction::CreateWorkspace { name, isolation } => {
                self.project_agent_create_workspace(entity_id, name, isolation.as_deref())
            }
            BridgeAction::DeleteWorkspace { workspace_id } => {
                self.project_agent_delete_workspace(entity_id, agent_id, workspace_id)
            }
            BridgeAction::SuspendWorkspace { workspace_id } => self.project_agent_suspension(
                entity_id,
                workspace_id,
                crate::app::workspaces::suspension::Action::Suspend,
            ),
            BridgeAction::SetWorkspaceAutoSuspend {
                workspace_id,
                enabled,
            } => self.project_agent_set_auto_suspend(entity_id, workspace_id, *enabled),
            BridgeAction::ResumeWorkspace { workspace_id } => self.project_agent_suspension(
                entity_id,
                workspace_id,
                crate::app::workspaces::suspension::Action::Resume,
            ),
            BridgeAction::ReclaimWorkspace { workspace_id } => {
                self.project_agent_reclaim_workspace(entity_id, agent_id, workspace_id)
            }
            BridgeAction::AddWorkspaceDirectory {
                workspace_id,
                source_id,
                path,
                remote,
                name,
            } => self.project_agent_add_workspace_directory(
                entity_id,
                workspace_id,
                crate::app::WorkspaceDirectoryArgs {
                    source_id: source_id.as_deref(),
                    path: path.as_deref(),
                    remote: remote.as_deref(),
                    name: name.as_deref(),
                },
            ),
            BridgeAction::RemoveWorkspaceDirectory {
                workspace_id,
                directory_id,
            } => {
                self.project_agent_remove_workspace_directory(entity_id, workspace_id, directory_id)
            }
            _ => return None,
        })
    }

    #[cfg(any(test, feature = "testing"))]
    pub(in crate::app) fn on_agent_mcp_action(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        action: BridgeAction,
    ) -> Result<Value, String> {
        let files = AgentFiles::inline(self, entity_id, agent_id, &action);
        let reply = AgentWrite::inline(self).on_agent_mcp_action(
            entity_id,
            agent_id,
            action,
            &TaskAdmission::Unscoped,
            &files,
        )?;
        // Run what the tool returned the way the socket would, so the answer
        // is the tool's final one.
        let (answer, work) = reply.into_parts();
        let Some(work) = work else {
            return Ok(answer);
        };
        let job = self.claim_deferred(work, None);
        self.apply_deferred(MCP_CONTROL_METHOD, &Value::Null, job.run())
    }
}

impl AgentWrite<'_> {
    fn agent_message_action(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        action: &BridgeAction,
        files: &AgentFiles,
    ) -> Option<Result<Value, String>> {
        Some(match action {
            BridgeAction::MessageAgent {
                agent_id: target,
                body,
                ..
            } => self.agent_message_agent(
                crate::app::AgentSender {
                    entity_id,
                    agent_id,
                },
                target,
                body,
                files,
            ),
            BridgeAction::MessageWorkspaceAgent {
                workspace_id,
                agent_id: addressed,
                body,
            } => self.project_agent_message_workspace_agent(
                entity_id,
                agent_id,
                crate::app::WorkspaceAgentAddress {
                    workspace_id,
                    agent_id: addressed.as_deref(),
                },
                body,
            ),
            _ => return None,
        })
    }
}

impl AgentWrite<'_> {
    /// The same, for a caller that knows WHICH agent is speaking — every real
    /// one, since the MCP control plane authenticates an agent.
    fn on_agent_mcp_action(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        action: BridgeAction,
        task_admission: &TaskAdmission,
        files: &AgentFiles,
    ) -> Result<VerbReply, String> {
        // The surface a session is on is a property of the SESSION — its
        // agent's persisted purpose says which one, never its id's prefix or
        // anything its launch declared — and the gate is here as well as in
        // the tool inventory each surface is shown: a harness that writes its
        // own frames must not reach past the surface it was opened on.
        self.guard_archived_action(entity_id, &action)?;
        let surface = self.agent_mcp_surface(entity_id, agent_id);
        if !action.allowed_on(surface) {
            return Err(format!(
                "{} is a {} tool; this session is on the {} surface",
                action.tool_name(),
                action.surface_name(),
                surface.as_str()
            ));
        }
        if let Some(answered) = self.agent_message_action(entity_id, agent_id, &action, files) {
            return answered.map(VerbReply::from);
        }
        // The task tracker, before the per-surface tables: it is the one
        // family both working surfaces carry, so it is answered in one place
        // rather than once in each.
        if let Some(answered) = self.review_surface_action(entity_id, agent_id, &action) {
            return answered;
        }
        if let Some(answered) =
            self.task_surface_action(entity_id, agent_id, &action, None, task_admission, files)
        {
            return answered;
        }
        // A hook's work comes back with its reply. No table before it names
        // a hook tool, so answering it here keeps the order.
        if let Some(answered) = self.webhook_tool_action(entity_id, agent_id, &action) {
            return answered;
        }
        if let Some(answered) = self.alert_tool_action(agent_id, &action) {
            return answered.map(VerbReply::from);
        }
        // Copying a file in happens off the app mutex, with the reply.
        if let Some(answered) = self.library_tool_action(entity_id, agent_id, &action) {
            return answered;
        }
        // A workspace tool's work comes back with its reply too. It was the
        // first table `on_agent_tool_action` read, so the order holds.
        if let Some(answered) = self.workspace_tool_action(entity_id, agent_id, &action) {
            return answered;
        }
        if let Some(answered) = self.source_tool_action(entity_id, &action) {
            return answered;
        }
        self.on_agent_tool_action(entity_id, agent_id, action, files)
            .map(VerbReply::from)
    }

    /// The tools past the tracker, each answered before it returns.
    fn on_agent_tool_action(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        mut action: BridgeAction,
        files: &AgentFiles,
    ) -> Result<Value, String> {
        if let Some(answered) = self.project_scoped_action(entity_id, agent_id, &action) {
            return answered;
        }
        let sender = crate::app::AgentSender {
            entity_id,
            agent_id,
        };
        if let Some(answered) = self.compaction_action(sender, &action) {
            return answered;
        }
        if let BridgeAction::SearchConversation { query } = &action {
            return self.search_agent_conversations(entity_id, agent_id, query);
        }
        // The topic is the AGENT's, not the conversation's: two agents sharing
        // a Task's thread each name their own work, and the record is where
        // the bubble reads it from.
        if let BridgeAction::SetTopic { topic } = &action {
            return self.set_agent_topic(entity_id, agent_id, topic);
        }
        // And its name, which is the agent itself rather than its current
        // work. Refusable where the topic is not: two agents on one
        // conversation cannot both be "Tracker".
        if let BridgeAction::SetName { name } = &action {
            return self.set_agent_name(entity_id, agent_id, name);
        }
        if let BridgeAction::SetWorkspaceName { name } = &action {
            return self.set_workspace_name(entity_id, name);
        }
        let attachments = if let BridgeAction::PostThreadMessage {
            body,
            waiting,
            alert,
            ..
        } = &action
        {
            crate::app::conversations::validate_agent_message_body(body)?;
            if *waiting {
                self.require_an_open_ask(agent_id, alert.as_ref())?;
            }
            self.register_agent_message_files(entity_id, agent_id, files.publish(self)?)?
        } else {
            Vec::new()
        };
        let posted_still_working = match &mut action {
            BridgeAction::PostThreadMessage { still_working, .. } => {
                *still_working = *still_working && self.can_report_working(entity_id, agent_id);
                Some(*still_working)
            }
            _ => None,
        };
        // Where an agent speaks — its own conversation, or its Task's when it
        // is the implementation's first — is one rule, and it is
        // `edit_agent_conversation`'s.
        let now = now_rfc3339();
        let result = self.edit_agent_conversation(entity_id, agent_id, |thread, _| {
            apply_thread_action(thread, action, attachments, &now)
        });
        if result.is_ok() {
            match posted_still_working {
                Some(true) => self.start_agent_working(entity_id, agent_id, &now),
                Some(false) => self.record_agent_working_since(entity_id, agent_id, None),
                None => {}
            }
            self.observe_conversation_working(entity_id, &now);
        }
        result
    }
}

impl AppState {
    /// A report buffered before EOF may still reach the thread. Only a
    /// registered session or its in-progress launch can claim ongoing work.
    fn can_report_working(&self, owner: &str, agent: &str) -> bool {
        self.entity_agent_snapshot_root(owner).is_some_and(|root| {
            let key = crate::app::TabKey::agent(&root, agent);
            self.session_registry
                .has_live_agent_session(&key, owner, agent)
                || self.session_registry.claim_is_held(&key)
        })
    }

    /// One agent's `done`, for the tests that own the state directly: the
    /// synchronous twin of what the MCP control socket does with a report.
    #[cfg(test)]
    pub(in crate::app) fn on_agent_done(&mut self, entity_id: &str, report: DoneReport) {
        let agent_id = self
            .entity_agents(entity_id)
            .ok()
            .and_then(|agents| agents.primary())
            .map(|agent| agent.id.clone());
        match agent_id {
            Some(agent_id) => self.done_for_agent(entity_id, &agent_id, report),
            None => self.done_for_entity(entity_id, report),
        }
    }
}

#[cfg(test)]
mod pr_error_tests {
    use super::*;

    #[test]
    fn mcp_pr_refusals_decode_without_exposing_the_internal_marker() {
        for (code, retryable) in [
            ("stale_version", false),
            ("busy", true),
            ("conflict", false),
        ] {
            let details = json!({"task_id":"task-1","directory_id":"dir-1","recovery":"Read get_review","reason":code});
            let error = crate::api::v1::reviews::errors::encode(
                code,
                "Review state changed",
                details.clone(),
            );
            let response = mcp_action_response(Err(error));
            assert_eq!(
                response,
                json!({"ok":false,"error":"Review state changed","error_code":code,"retryable":retryable,"details":details})
            );
            assert!(!response.to_string().contains("review_api_error:"));
        }
    }

    #[test]
    fn legacy_mcp_errors_and_successes_keep_their_exact_envelopes() {
        assert_eq!(
            mcp_action_response(Err("legacy refusal".into())),
            json!({"ok":false,"error":"legacy refusal"})
        );
        assert_eq!(
            mcp_action_response(Ok(json!({"task_id":"task-1"}))),
            json!({"ok":true,"result":{"task_id":"task-1"}})
        );
    }
}

#[cfg(test)]
#[path = "tests/runtime/mcp_wait_timing.rs"]
mod wait_timing_tests;

#[cfg(all(test, unix))]
mod scope_tests {
    use super::*;
    use crate::agent::{derived_agent_id, AgentRoster};
    use crate::app::scopes::{OwnerChain, Reservation, ScopeKey, ScopeLevel, ScopeMode, ScopeSet};
    use crate::orchestrator::ActiveRun;
    use crate::run::RunId;
    use std::sync::mpsc;

    fn fixture() -> (
        tempfile::TempDir,
        Arc<AppMutex>,
        Arc<ControlPlane>,
        McpConversationGeneration,
    ) {
        let root = tempfile::tempdir().unwrap();
        let repository = root.path().join("repo");
        std::fs::create_dir(&repository).unwrap();
        let app = AppState::new(
            repository,
            root.path().join("worktrees"),
            "main",
            true,
            "unused",
        );
        let store = app.state_root.join("store");
        let mut app = app.with_task_store(store).unwrap();
        for owner in ["sender", "target", "alias", "sibling"] {
            let mut run = ActiveRun::workspace_conversation(
                RunId::new(owner),
                owner.into(),
                root.path().into(),
                Default::default(),
            );
            run.agents = AgentRoster::with_first(owner, Default::default(), "");
            if owner == "alias" {
                run.agents
                    .primary_mut()
                    .unwrap()
                    .bind_conversation(derived_agent_id("target"));
            }
            app.runs.insert(owner.into(), run);
            app.projects.bind_entity(owner.into(), "proj-1".into());
        }
        app.initialize_snapshot_projection();
        let agent = derived_agent_id("sender");
        let caller = app.mcp_conversation_generation("sender", &agent).unwrap();
        app.test_install_mcp_token(agent, "sender-token".into());
        let plane = ControlPlane::new(&app);
        (root, Arc::new(AppMutex::new(app)), plane, caller)
    }

    // Probe from a different thread because the writer keeps its live
    // reservation while it releases the app mutex to enter SQLite.
    fn check_next_save(state: &Arc<AppMutex>) -> mpsc::Receiver<()> {
        let peer = Arc::clone(state);
        let (signal, seen) = mpsc::channel();
        crate::app::transactions::save_probe::on_next_save(move || {
            std::thread::spawn(move || {
                let app = peer.try_project_read("proj-1").expect("app free at SQL");
                let sender = app.runs["sender"].agents.primary().unwrap();
                assert!(sender.topic.is_none());
                assert_eq!(sender.thread.last_sequence(), 0);
            })
            .join()
            .unwrap();
            signal.send(()).unwrap();
        });
        seen
    }

    #[tokio::test]
    async fn authenticated_agent_copy_keeps_checkout_edits_out_of_the_durable_file() {
        let (root, state, plane, caller) = fixture();
        let path = root.path().join("report.pdf");
        let bytes = vec![42u8; 512 * 1024 + 1];
        std::fs::write(&path, &bytes).unwrap();
        let frame = json!({
            "task_id":caller.agent_id,"session_token":"sender-token",
            "request":{"action":"post_thread_message","still_working":true,"body":"report",
                       "attachments":[{"path":path}]}
        });
        let timer = plane.clock.frame(control_timing::writer(&frame));
        let mut turn = Turn::take(&plane, &timer).await;
        let reply = handle_authenticated_mcp_frame(&state, &frame, &timer, &mut turn)
            .await
            .unwrap();
        assert_eq!(reply["ok"], true, "{reply}");
        let app = state.lock().unwrap();
        let stored = format!("{}-report.pdf", &crate::app::sha256_hex(&bytes)[..12]);
        let worktree = app
            .attachment_homes("sender")
            .unwrap()
            .worktree
            .unwrap()
            .join(&stored);
        let local = app.local_attachments_dir().join(stored);
        assert_eq!(std::fs::read(&worktree).unwrap(), bytes);
        std::fs::write(worktree, b"edited").unwrap();
        assert_eq!(std::fs::read(local).unwrap(), bytes);
    }

    #[test]
    fn message_agent_reserves_both_records_but_not_a_sibling() {
        let (_dir, state, plane, caller) = fixture();
        let request = json!({
            "action": "message_agent", "agent_id": derived_agent_id("alias"), "body": "hello"
        });
        let timer = plane.clock.frame("mcp.control.conversation");
        let frame = json!({"request": request, "task_id": caller.agent_id, "session_token": "sender-token"});
        let action = parse_action_request(&frame).unwrap();
        let (guard, admission) =
            scoped::lock_action(&state, &timer, &action, &request, &caller).unwrap();
        let grant = guard.reservation();
        assert!(!grant.covers(&ScopeKey::Device, ScopeMode::Exclusive));
        assert!(!grant.covers(&ScopeKey::Run("sibling".into()), ScopeMode::Shared));
        assert!(grant.covers(&ScopeKey::Run("alias".into()), ScopeMode::Exclusive));
        assert!(grant.covers(
            &ScopeKey::Agent(derived_agent_id("alias")),
            ScopeMode::Exclusive
        ));
        for owner in ["sender", "target"] {
            assert!(grant.covers(&ScopeKey::Run(owner.into()), ScopeMode::Exclusive));
            assert!(grant.covers(
                &ScopeKey::Agent(derived_agent_id(owner)),
                ScopeMode::Exclusive
            ));
            assert!(grant.covers(
                &ScopeKey::Conversation(derived_agent_id(owner)),
                ScopeMode::Exclusive
            ));
        }
        let saved = check_next_save(&state);
        let mut writer = AgentWrite::reserved(&state, &timer, guard);
        let (answer, job) = writer
            .authorized_agent_action(
                &frame,
                &caller,
                action,
                &plane,
                &admission,
                &Default::default(),
            )
            .unwrap();
        let reply = answer.unwrap();
        assert!(job.is_none());
        saved.try_recv().expect("recipient save reached SQLite");
        let id = reply["operation_id"].as_str().unwrap();
        let receipt = writer.operation_receipt(id).unwrap().unwrap();
        assert_eq!(receipt.agent_id, derived_agent_id("alias"));
        assert_eq!(receipt.conversation_id, derived_agent_id("target"));
        assert_eq!(writer.delivery_queue.queued_len(), 1);
        assert_eq!(
            writer.runs["sender"]
                .agents
                .primary()
                .unwrap()
                .thread
                .last_sequence(),
            1
        );
        drop(writer);
        assert_mixed_tools_keep_device(&state, &timer, &caller);
    }

    fn assert_mixed_tools_keep_device(
        state: &AppMutex,
        timer: &FrameTimer,
        caller: &McpConversationGeneration,
    ) {
        for (verb, params) in [
            ("done", json!({"status": "completed", "summary":"done"})),
            (
                "message_agent",
                json!({"action": "message_agent", "agent_id": "missing"}),
            ),
            (
                "message_agent",
                json!({"action": "message_agent", "agent_id": derived_agent_id("target"), "attachments":[{}]}),
            ),
            ("post_thread_message", json!({"action": "router_message"})),
            (
                "set_workspace_name",
                json!({"action": "set_workspace_name", "name": "test"}),
            ),
        ] {
            let grant = Reservation::from(
                state
                    .dispatch_lock(timer, verb, &params, Some(caller))
                    .unwrap(),
            );
            assert!(
                grant.covers(&ScopeKey::Device, ScopeMode::Exclusive),
                "{params}"
            );
        }
    }

    #[test]
    fn socket_discovery_auth_and_status_do_not_wait_for_a_sibling_save() {
        let (_dir, state, plane, caller) = fixture();
        let sibling = OwnerChain {
            record: Some(ScopeKey::Run("sibling".into())),
            ..OwnerChain::project("proj-1")
        };
        let set = ScopeSet::builder()
            .exclusive(&sibling, ScopeLevel::Record)
            .build();
        let grant = state.scopes().try_reserve("sibling", set).unwrap();
        let (signal, waits) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            crate::timing::install_test_lock_witness(signal);
            let saved = check_next_save(&state);
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            runtime.block_on(async {
                let mut requests = [
                    json!({"discover": crate::mcp::TASK_APPROVAL_EDGES}),
                    json!({"request":{"action": "set_topic", "topic":"testing"}}),
                    json!({"request":{"action": "post_thread_message", "still_working":true, "body":"progress"}}),
                ];
                for frame in &mut requests {
                    frame["task_id"] = json!(caller.agent_id);
                    frame["session_token"] = json!("sender-token");
                    let timer = plane.clock.frame(control_timing::writer(frame));
                    let mut turn = Turn::take(&plane, &timer).await;
                    let reply = handle_authenticated_mcp_frame(&state, frame, &timer, &mut turn).await.unwrap();
                    assert_eq!(reply["ok"], true, "{reply}");
                }
            });
            saved.try_recv().expect("MCP status save reached SQLite");
        });
        let observed = waits.recv_timeout(Duration::from_secs(5));
        drop(grant);
        worker.join().unwrap();
        assert_eq!(
            observed,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected)
        );
    }
}
