use crate::api::v1::voice_services;
use crate::api::{self, ApiError, API_VERSION};
use crate::app::runtime::agents::endpoints::ScopedEndpointError;
use crate::app::runtime::busy_ticks::BackgroundAdmission;
use crate::app::runtime::terminals::{term_close, TerminalAttachError};
use crate::app::session_summaries::UserActivityWrite;
use crate::app::VerbReply;
use crate::app::{
    agent_attach, agent_interrupt, agent_start, rtc_close, rtc_ice, rtc_offer, session_hello,
    stream_start, term_ack, term_attach, term_create, term_input, term_resize, AppMutex, AppState,
    DeferredNext, DeliveryRunner, PeersSlot,
};
use crate::execution::AfterReply;
use crate::execution::CallContext as SessionSender;
use crate::execution::FrameHandler;
use crate::orchestrator::OrchestratorError;
use crate::session_summary::UserSession;
use crate::timing::workspace_review::{self as profile, Stage};
use crate::timing::FrameTimer;
use crate::timing::LoggedAppLock;
use crate::transport;
use crate::transport::Frame;
use crate::update::AdmissionLease;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// The verbs that count as the human acting on an entity, and the param naming
/// it. Deliberately asymmetric: opening a stage doc counts, because a task is
/// a queue you triage by reading and reading one IS engaging with it — while a
/// worktree needs an action, since looking at a diff is not the same as doing
/// something about it. An agent's own work never appears here; if it did, the
/// rail would reorder itself while you watched.
pub(in crate::app) const INTERACTION_VERBS: &[(&str, &str)] = &[
    ("run.request_changes", "run_id"),
    ("run.message", "run_id"),
    ("run.git_action", "run_id"),
    ("run.abandon", "run_id"),
    ("run.adopt", "worktree_id"),
    ("workspace.ensure_conversation", "workspace_id"),
    ("project.ensure_conversation", "project_id"),
    ("thread.post", "entity_id"),
];

/// The verbs that are the user acting, for the user's session (spec: Tasks
/// dashboard → Done since you left). Broader than [`INTERACTION_VERBS`]: that
/// table decides which entity rises in the rail, this one only whether the
/// user was here. Reading counts, so the read marks are in it.
///
/// A list and not "every write", because some writes a client makes on its
/// own — acks, resizes, subscriptions, re-attaching after a reconnect — and a
/// tab left open overnight must not keep a session alive. `term.input` stays
/// out for the same reason: a terminal answers a program's queries by itself.
///
/// `agent.start`, `agent.interrupt` and `term.create` are answered outside
/// `dispatch` ([`session_scoped`]), so [`dispatch_frame`] stamps those itself.
/// `user.present` is not listed: it records the arrival and answers the
/// session in one step.
pub(in crate::app) const USER_ACTIVITY_VERBS: &[&str] = &[
    "project.rename",
    "environment.rename",
    "environment.add_source",
    "environment.remove_source",
    "environment.update_source",
    "environment.sync_source",
    "environment.set_isolation",
    "environment.create",
    "environment.create_project",
    "environment.discard_unused",
    "agent.add",
    "agent.choose",
    "agent.interrupt",
    "agent.remove",
    "agent.start",
    "alerts.answer",
    "alerts.clear",
    "alerts.snooze",
    "alerts.unsnooze",
    "branch.dispatch",
    "branch.finish",
    "bridge.install_update",
    "bridge.install_rift",
    "transcription.cancel",
    "transcription.configure",
    "transcription.engine_cancel",
    "transcription.engine_install",
    "transcription.engine_remove",
    "transcription.live_append",
    "transcription.live_cancel",
    "transcription.live_start",
    "transcription.live_status",
    "transcription.start",
    "capture.answer",
    "capture.cancel",
    "capture.create",
    "capture.reroute",
    "conversation.complete",
    "conversation.set_level",
    "conversation.settings",
    "conversation.snooze",
    "conversation.unsnooze",
    "conversation.unwatch",
    "conversation.watch",
    "entity.dismiss",
    "entity.mute",
    "entity.seen",
    "fs.createDirectory",
    "fs.createFile",
    "fs.mkdir",
    "fs.uploadAbort",
    "fs.uploadBegin",
    "fs.uploadChunk",
    "fs.uploadFinish",
    "fs.write",
    "git.checkout_ref",
    "git.commit",
    "git.discard",
    "git.fetch",
    "git.merge_abort",
    "git.pull",
    "git.push",
    "git.stage",
    "git.stash",
    "git.stash_pop",
    "tasks.assign",
    "tasks.attach",
    "tasks.close",
    "tasks.comment",
    "tasks.create",
    "tasks.dismiss_ask",
    "tasks.read_through",
    "tasks.reopen",
    "tasks.set_level",
    "tasks.snooze",
    "tasks.unsnooze",
    "tasks.unwatch",
    "tasks.update",
    "tasks.watch",
    "project.archive",
    "project.restore",
    "project.add_source",
    "project.create",
    "project.delete",
    "environment.delete",
    "project.init_git",
    "project.remove_source",
    "project.set_isolation",
    "project.set_remote",
    "project.set_space",
    "project.set_task_stall_thresholds",
    "project.update_source",
    "run.abandon",
    "run.adopt",
    "run.git_action",
    "run.message",
    "run.request_changes",
    "settings.set",
    "term.create",
    "thread.attach",
    "thread.dismiss_failed",
    "thread.post",
    "workspace.add_directory",
    "workspace.create",
    "workspace.delete",
    "workspace.finish",
    "workspace.init_git",
    "workspace.reclaim",
    "workspace.resume",
    "workspace.suspend",
    "workspace.remove_directory",
    "workspace.rename",
    "workspace.set_locked",
    "workspace.set_auto_suspend",
    "workspace.retry",
];

/// A lookup that found no update service still admits the request. Exempt
/// liveness verbs instead let their drain consult admission independently.
enum RequestAdmission {
    Entered(Option<AdmissionLease>),
    Bypassed,
}

impl RequestAdmission {
    fn enter(state: &Arc<AppMutex>, method: &str) -> Result<Self, ApiError> {
        if matches!(method, "ping" | "bridge.stats" | "bridge.update_status") {
            return Ok(Self::Bypassed);
        }
        // The service is installed before sharing AppState. A completed lookup
        // finding no service is admitted and must not fetch it again at drain.
        let gate = state.update_admission();
        let lease = match gate {
            Some(gate) => Some(
                gate.try_enter()
                    .ok_or_else(|| ApiError::busy("bridge update handoff in progress"))?,
            ),
            None => None,
        };
        Ok(Self::Entered(lease))
    }
}

/// Dispatch one decrypted request frame. [`session_scoped`] answers the verbs
/// that need the shared `Arc` (background producer/pump) or the caller's own
/// `SessionSender` (somewhere to push live output to); [`routed`] answers
/// everything else, under a short-held lock, through `api::v1` first and the
/// legacy table second. Both outcomes leave here as one reply envelope
/// ([`crate::api::reply`]), so the success shape and the refusal shape — code,
/// retryability, details — are written in exactly one place.
fn dispatch_frame(
    state: &Arc<AppMutex>,
    peers: &PeersSlot,
    sender: SessionSender,
    frame: Frame,
    timer: FrameTimer,
    after_reply: &mut AfterReply,
) -> Value {
    #[cfg(test)]
    let _scope_trace = state.scopes().trace_enabled().then(|| {
        use super::scopes::{ScopeTraceContext, ScopeTracePhase};
        ScopeTraceContext {
            request_id: crate::timing::reservation_request_id(&frame),
            phase: ScopeTracePhase::Action,
        }
        .enter()
    });
    // A session ended (client `close` frame, or the relay's session_closed on
    // browser disconnect): release its attachments so the bridge stops encrypting
    // terminal output into a session nobody will ever read.
    if frame.frame_type == transport::CLOSE_FRAME_TYPE {
        close_session(state, peers, sender.session_id(), &timer);
        timer.clock().clients().forget(sender.session_id());
        return json!({ "ok": true });
    }
    let id = frame.payload.get("id").cloned().unwrap_or(Value::Null);
    let method = frame
        .payload
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let params = frame
        .payload
        .get("params")
        .cloned()
        .unwrap_or_else(|| json!({}));

    if !sender.method_is_live(&method) {
        return api::reply(
            id,
            Err(ApiError::unavailable("request authorization has ended")),
        );
    }

    // Signaling first, and off the app mutex entirely: an offer or a candidate
    // touches the peers and nothing else, and an ICE restart that waits behind
    // a busy app is a phone that gives up on the device (task #128). Admission
    // is not consulted either — a peer negotiating across an update handoff
    // reads and writes no state the handoff protects.
    if let Some(outcome) = signaling(peers, &sender, &method, &params) {
        return api::reply(id, outcome.map_err(ApiError::from));
    }

    // Keep a request admitted through its off-lock git work and queue drain.
    // The idle updater can claim the bridge only between complete requests.
    let admission = match RequestAdmission::enter(state, &method) {
        Ok(admission) => admission,
        Err(error) => return api::reply(id, Err(error)),
    };

    if !sender.method_is_live(&method) {
        return api::reply(
            id,
            Err(ApiError::unavailable("request authorization has ended")),
        );
    }

    if let Some(metadata) = frame.payload.get("write") {
        return super::creation::dispatch(state, &sender, id, &method, params, metadata.clone());
    }

    if method == voice_services::METHOD {
        return api::reply(id, peers.get().list_voice(&sender, &params));
    }

    let result = match session_scoped(state, &sender, &method, &params, &timer, after_reply) {
        Some(outcome) => noted_as_user_activity(state, &method, outcome, &timer),
        None => routed(state, &sender, &method, &params, &timer, &admission),
    };
    api::reply(id, result)
}

#[cfg(test)]
pub(in crate::app) fn dispatch_frame_for_test(
    state: &Arc<AppMutex>,
    peers: &PeersSlot,
    sender: SessionSender,
    frame: Frame,
    timer: FrameTimer,
) -> Value {
    crate::execution::FrameReply::capture(|after_reply| {
        dispatch_frame(state, peers, sender, frame, timer, after_reply)
    })
    .into_payload()
}

pub(in crate::app) fn scoped_session_refusal(
    method: &str,
    params: &Value,
    error: String,
) -> ApiError {
    if error == PROJECT_DELETION_IN_PROGRESS {
        ApiError::unavailable(error)
    } else if error == crate::reclaim::RESERVED {
        ApiError::busy(error)
    } else {
        terminal_session_refusal(method, params, error)
    }
}

pub(in crate::app) fn terminal_attach_refusal(
    method: &str,
    params: &Value,
    error: TerminalAttachError,
) -> ApiError {
    match error {
        TerminalAttachError::Domain(error) => scoped_session_refusal(method, params, error),
        TerminalAttachError::SnapshotTooLarge => ApiError::SnapshotTooLarge,
    }
}

fn scoped_endpoint_refusal(method: &str, params: &Value, error: ScopedEndpointError) -> ApiError {
    match error {
        ScopedEndpointError::Ended => ApiError::unavailable("request authorization has ended"),
        ScopedEndpointError::Domain(error) => scoped_session_refusal(method, params, error),
    }
}

fn conversation_session_refusal(error: String) -> ApiError {
    if error.starts_with("stale thread_id")
        || error.starts_with("stale unversioned mutation")
        || error.contains("conversation is being cleared")
    {
        ApiError::classify(error)
    } else {
        ApiError::from(error)
    }
}

pub(in crate::app) fn terminal_session_refusal(
    method: &str,
    params: &Value,
    error: String,
) -> ApiError {
    if (method.starts_with("term.") && super::runtime::terminals::source_scope_requested(params))
        || error == crate::app::SOURCE_TERMINAL_BUSY
    {
        ApiError::classify(error)
    } else {
        conversation_session_refusal(error)
    }
}

/// Release what an ended session held. With the handler's leaves installed
/// this never waits for the app mutex: its uploads are dropped only if the
/// guard is free now. The dispatcher also requests a coalesced output sweep
/// when an opening ends, even when the exact close frame is suppressed.
fn close_session(state: &Arc<AppMutex>, peers: &PeersSlot, session_id: &str, timer: &FrameTimer) {
    let Some(leaves) = state.session_leaves() else {
        let (changes, watchers) = {
            let mut app = timer.lock(state);
            app.drop_session(session_id);
            app.session_pushes.unsubscribe(session_id);
            (app.changes(), app.watchers())
        };
        changes.unsubscribe(session_id);
        watchers.wake();
        return;
    };
    if let Ok(mut app) = state.try_lock() {
        let uploads = app.drop_ended_session_uploads(session_id);
        drop(app);
        for upload in uploads {
            upload.dispose();
        }
    }
    leaves.close(state, peers, session_id);
}

fn try_output_cleanup(
    state: &AppMutex,
    admission: &Mutex<BackgroundAdmission>,
) -> Option<Duration> {
    let mut admission = admission.lock().unwrap();
    let uploads = admission
        .device(state, "outputs.cleanup")
        .map(|mut app| app.prune_output_resources());
    let delay = admission.delay(Duration::ZERO);
    drop(admission);
    let Some(uploads) = uploads else {
        return Some(delay);
    };
    for upload in uploads {
        upload.dispose();
    }
    None
}

/// Resume, Stop and a new terminal are answered by [`session_scoped`] and
/// never reach `dispatch`, whose stamp is the only other one; so a
/// successful one is noted here. A refusal is not the user being here.
fn noted_as_user_activity<E>(
    state: &Arc<AppMutex>,
    method: &str,
    outcome: Result<Value, E>,
    timer: &FrameTimer,
) -> Result<Value, E> {
    if outcome.is_ok() && USER_ACTIVITY_VERBS.contains(&method) {
        let now = i64::try_from(crate::agent::now_ms()).unwrap_or(i64::MAX);
        // Off the lock when the published project list allows; the store
        // wait never extends an application guard either way.
        let noted = state
            .session_leaves()
            .is_some_and(|leaves| leaves.note_activity(state, now));
        if noted {
            return outcome;
        }
        if method == "term.create" {
            note_terminal_activity(state, now, timer);
        } else {
            timer.lock(state).note_user_activity(now);
        }
    }
    outcome
}

/// Terminal creation's store wait must not extend any application guard.
fn note_terminal_activity(state: &Arc<AppMutex>, now: i64, timer: &FrameTimer) {
    let (updated, store) = {
        let app = timer.lock(state);
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("term.create.activity");
        (app.observe_user_activity(now), app.store.clone())
    };
    super::session_summaries::persist_activity(store.as_ref(), updated);
}

/// The three signaling verbs, answered from the peers slot alone. `None` is
/// every other verb.
fn signaling(
    peers: &PeersSlot,
    sender: &SessionSender,
    method: &str,
    params: &Value,
) -> Option<Result<Value, String>> {
    let peers = peers.get();
    Some(match method {
        "rtc.offer" => rtc_offer(&peers, sender, params),
        "rtc.ice" => rtc_ice(&peers, sender, params),
        "rtc.close" => rtc_close(&peers, sender, params),
        _ => return None,
    })
}

/// What a `ping` answers, wherever it is answered from.
///
/// Two places answer it and they must answer identically: the carrier's fast
/// path ([`crate::carrier::FrameIntake::accept`]), which is the one a browser's
/// liveness probe reaches, and [`AppState::route_legacy`] for the callers that
/// dispatch a frame directly.
///
/// `push_events` rides the probe as well as the greeting: a client that only
/// ever pings can still tell whether this bridge will invalidate for it, and an
/// old client ignores the extra field.
pub(crate) fn pong() -> Value {
    json!({
        "pong": true,
        "api_version": API_VERSION,
        "push_events": true,
        "message_context": { "version": 1 },
    })
}

/// Reuse session mutation admission's app guard. Clock-only reads and
/// attachment controls must not acquire a guard just to discover they are exempt.
fn session_mutation_preflight(
    state: &Arc<AppMutex>,
    method: &str,
    params: &Value,
    timer: &FrameTimer,
) -> Result<(), ApiError> {
    let deletion_allowed = allowed_during_project_deletion(method);
    if deletion_allowed && !super::projects::archive_guard_required(method) {
        return Ok(());
    }
    if let Some(admitted) = published_preflight(state, method, params, deletion_allowed) {
        return admitted;
    }
    let app = timer.lock(state);
    if !deletion_allowed && app.project_deletion_in_progress {
        return Err(ApiError::unavailable(PROJECT_DELETION_IN_PROGRESS));
    }
    app.guard_archived_rpc(method, params)
}

/// Params [`AppState::guard_archived_rpc`] and the deletion fence check.
/// A request naming none of them, and not a secret edit, is refused only
/// while a project deletion is in progress, which the read context
/// publishes; `None` sends everything else to the locked check.
fn published_preflight(
    state: &AppMutex,
    method: &str,
    params: &Value,
    deletion_allowed: bool,
) -> Option<Result<(), ApiError>> {
    const ADDRESSES: [&str; 8] = [
        "project_id",
        "workspace_id",
        "entity_id",
        "run_id",
        "plan_id",
        "id",
        "task_id",
        "alert_id",
    ];
    if method == "secrets.edit" || ADDRESSES.iter().any(|field| params.get(*field).is_some()) {
        return None;
    }
    let context = state.read_context()?;
    if !deletion_allowed && context.deleting_project() {
        return Some(Err(ApiError::unavailable(PROJECT_DELETION_IN_PROGRESS)));
    }
    Some(Ok(()))
}

/// The verbs that cannot go through [`AppState::route`]: each needs the
/// caller's own [`SessionSender`] (somewhere to push to) or the shared `Arc`
/// (a background producer or pump to spawn). `None` means "not one of mine",
/// which is every verb `route` — and so `api::v1` — answers.
fn session_scoped(
    state: &Arc<AppMutex>,
    sender: &SessionSender,
    method: &str,
    params: &Value,
    timer: &FrameTimer,
    after_reply: &mut AfterReply,
) -> Option<Result<Value, ApiError>> {
    if !matches!(
        method,
        "session.hello"
            | "bridge.stats"
            | "stream.start"
            | "term.create"
            | "term.attach"
            | "term.close"
            | "term.input"
            | "term.resize"
            | "term.ack"
            | "agent.attach"
            | "agent.start"
            | "agent.interrupt"
    ) {
        return None;
    }
    if let Err(error) = session_mutation_preflight(state, method, params, timer) {
        return Some(Err(error));
    }
    if !sender.execution_is_live() {
        return Some(Err(ApiError::unavailable(
            "request authorization has ended",
        )));
    }
    let outcome = match method {
        // The greeting: what this bridge can do for the session, and — for the
        // capabilities that need somewhere to send to — the subscription
        // itself. Needs the caller's own `SessionSender`, which is why it is
        // here and not in `route`.
        "session.hello" => session_hello(state, sender, params, timer),
        // Answered from the frame clock alone, never from `AppState`: the frame
        // that asks what is wedging the daemon must not queue behind the wedge.
        "bridge.stats" => Ok(timer.clock().stats()),
        // QA-only (`BRIDGE_QA_AGENT=1`); unknown to everyone else.
        "stream.start" if state.qa_agent() => stream_start(state, params, timer),
        "term.create" => {
            #[cfg(test)]
            pause_terminal_create_after_admission(state, timer);
            term_create(state, Some(sender), params, timer, after_reply)
        }
        "term.attach" => return Some(term_attach(state, sender, params, timer, after_reply)),
        "term.close" => return Some(term_close(state, sender, params, timer, after_reply)),
        // A write to a child's pty blocks while the child is not draining, so
        // both of these take the handle under the lock and write with it
        // released.
        "term.input" => term_input(state, sender, params, timer),
        "term.resize" => term_resize(state, sender, params, timer),
        // Needs the caller's own session: an ack speaks for one client's
        // receive queue, not for the screen.
        "term.ack" => term_ack(state, sender, params, timer),
        "agent.attach" => {
            return Some(
                agent_attach(state, sender, params, timer)
                    .map_err(|error| terminal_attach_refusal(method, params, error)),
            )
        }
        // Bypasses `dispatch` because it hands its queued turn to
        // `DeliveryRunner`, which needs the shared handle `dispatch` does not
        // have.
        "agent.start" => {
            return Some(
                agent_start(state, sender, params, timer)
                    .map_err(|error| scoped_endpoint_refusal(method, params, error)),
            )
        }
        // Upstream's stop control, on the same footing as `agent.start`: it
        // reaches the harness through the shared handle, which `dispatch`
        // does not hold.
        "agent.interrupt" => {
            return Some(
                agent_interrupt(state, sender, params, timer)
                    .map_err(|error| scoped_endpoint_refusal(method, params, error)),
            )
        }
        _ => return None,
    };
    Some(outcome.map_err(|error| scoped_session_refusal(method, params, error)))
}

/// A layer can give the mutex back during persistence while retaining the
/// dispatch grant. Hand any deferred job back before running it.
pub(in crate::app) type ReservedRoute =
    for<'a> fn(
        &'a AppMutex,
        &'a FrameTimer,
        crate::timing::LockedFor<'a, AppState>,
        &str,
        &Value,
        &SessionSender,
    ) -> (Result<Value, ApiError>, Option<crate::app::DeferredJob>);

/// A route that admits itself without the app mutex. It checks liveness,
/// deletion and archive state from the published read context once its scope
/// grant is held. `None` sends the request down the locked route.
pub(in crate::app) type UnlockedRoute =
    fn(
        &AppMutex,
        &FrameTimer,
        &str,
        &Value,
        &SessionSender,
    ) -> Option<(Result<Value, ApiError>, Option<crate::app::DeferredJob>)>;

fn unlocked_route(method: &str) -> Option<UnlockedRoute> {
    crate::app::tracker::scoped::unlocked_route(method)
        .or_else(|| crate::app::config::unlocked_route(method))
}

fn reserved_route(method: &str) -> Option<ReservedRoute> {
    use crate::app::{runtime::agents, tracker, workspaces};
    agents::scoped::route(method)
        .or_else(|| tracker::scoped::route(method))
        .or_else(|| workspaces::scoped::route(method))
}

/// A previous registry write can leave reconciliation for the next
/// dispatcher. That work scans the entire device, even on a local verb.
/// Re-enter before any authorization checks or mutation, never upgrade.
pub(super) fn route_guard<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    method: &str,
    params: &Value,
) -> Result<crate::timing::LockedFor<'a, AppState>, ApiError> {
    use crate::app::scopes::{ScopeKey, ScopeMode};
    let app = state
        .dispatch_lock(timer, method, params, None)
        .map_err(ApiError::busy)?;
    if app.device_lifecycle_dirty.get()
        && !app
            .reservation()
            .covers(&ScopeKey::Device, ScopeMode::Exclusive)
        && !dispatches_beside_registry_job(&app, method)
    {
        drop(app);
        return Ok(timer.lock(state));
    }
    Ok(app)
}

/// An in-flight registry writer prevents device reconciliation. Dismissing an
/// ask only writes its task, and a delete checks its own removal conflicts.
fn dispatches_beside_registry_job(app: &AppState, method: &str) -> bool {
    app.device_registry_job_count() != 0
        && matches!(method, "tasks.dismiss_ask" | "workspace.delete")
}

impl AppState {
    /// The checks every routed verb passes under its dispatch guard. A route
    /// that gives its grant back and takes a wider one runs them again.
    pub(in crate::app) fn admit_routed(
        &self,
        method: &str,
        params: &Value,
        context: &SessionSender,
    ) -> Result<(), ApiError> {
        if !context.method_is_live(method) {
            return Err(ApiError::unavailable("request authorization has ended"));
        }
        // Refuse before dispatch_deferring can take an existing deferred job
        // or checkpoint queued work, just as the session precheck did.
        if !allowed_during_project_deletion(method) && self.project_deletion_in_progress {
            return Err(ApiError::unavailable(PROJECT_DELETION_IN_PROGRESS));
        }
        // Archive admission precedes deferred-work/queue capture, under the
        // dispatch guard already held by this route rather than a new entry.
        self.guard_archived_rpc(method, params)
    }
}

/// Everything else: `route` (v1 first, legacy second) under a short-held lock,
/// with the git work it defers run with the mutex released.
fn routed(
    state: &Arc<AppMutex>,
    context: &SessionSender,
    method: &str,
    params: &Value,
    timer: &FrameTimer,
    admission: &RequestAdmission,
) -> Result<Value, ApiError> {
    // A verb whose git work must not run under the lock hands that work back
    // rather than doing it here; the drain below runs it with the mutex
    // released. See `VerbReply`.
    #[cfg(test)]
    timer.mark_request("dispatch_start");
    let action = profile::Action::of(method);
    let (dispatched, deferred) = profile::in_action(action, || -> Result<_, ApiError> {
        let _dispatch = profile::stage(Stage::Dispatch);
        if let Some(unlocked) =
            unlocked_route(method).and_then(|route| route(state, timer, method, params, context))
        {
            return Ok(unlocked);
        }
        let mut app = route_guard(state, timer, method, params)?;
        app.admit_routed(method, params, context)?;
        Ok(match reserved_route(method) {
            Some(route) => route(state, timer, app, method, params, context),
            None => app.dispatch_deferring_with_context(method, params, Some(context)),
        })
    })?;
    #[cfg(test)]
    timer.mark_request("dispatch_end");
    let (dispatched, released_removal_hold) = match deferred {
        // THE POINT OF ALL THIS: seconds to minutes of git — a status walk, a
        // fetch, a merge, a `git worktree remove` of a six-gigabyte checkout —
        // with every other frame, every terminal pump and the relay's own read
        // loop free to make progress meanwhile.
        Some(mut deferred) => loop {
            #[cfg(test)]
            timer.mark_request("external_start");
            let done = profile::in_action(action, || deferred.run());
            #[cfg(test)]
            timer.mark_request("external_end");
            #[cfg(test)]
            timer.mark_request("apply_start");
            let (applied, wake_delivery, activity) =
                profile::in_action(action, || done.settle_stage(state, timer, method, params));
            #[cfg(test)]
            timer.mark_request("apply_end");
            UserActivityWrite::persist(activity);
            match applied {
                DeferredNext::Answered(answer) => {
                    break (answer.map_err(ApiError::classify), wake_delivery);
                }
                DeferredNext::Again(next) => deferred = next,
            }
        },
        None => (dispatched, false),
    };
    // A verb speaks to a worktree's agent by queuing a turn, and the frame's
    // own answer never waits for it to arrive: the mutation is durable, and a
    // cold spawn blocks for seconds on the harness's readiness wait while the
    // browser gives up at twelve.
    if dispatched.is_ok() || released_removal_hold {
        #[cfg(test)]
        timer.mark_request("drain_start");
        match admission {
            RequestAdmission::Entered(lease) => {
                DeliveryRunner::drain_admitted(state, timer, lease.clone());
            }
            RequestAdmission::Bypassed => DeliveryRunner::drain(state, timer),
        }
        #[cfg(test)]
        timer.mark_request("drain_end");
    }
    // Queued only once this request holds nothing and has no stage left, so
    // no later stage or drain of its own waits behind the Device settle.
    state.settle_deferred_device_lifecycle(timer);
    dispatched
}

/// The entity ids a frame names — in the params it was called with, and in the
/// result it produced. Order-preserving and deduped.
///
/// One list rather than a per-verb table, because the surface addresses an
/// entity three ways: by a bare `id` where the caller holds one entity and
/// knows nothing else about it, by its kind (`task_id` / `run_id` /
/// `worktree_id`) where the verb is that kind's, and out of the result where
/// the call is what minted it. `project_id` is deliberately absent: a project
/// is not an entity a browser holds a detail view of.
pub(in crate::app) fn entity_ids_of(params: &Value, result: &Value) -> Vec<String> {
    const ENTITY_KEYS: [&str; 7] = [
        "id",
        "entity_id",
        "task_id",
        "plan_id",
        "run_id",
        "worktree_id",
        "workspace_id",
    ];
    let mut ids: Vec<String> = Vec::new();
    for source in [params, result] {
        for key in ENTITY_KEYS {
            let Some(id) = source.get(key).and_then(Value::as_str) else {
                continue;
            };
            if id.is_empty() || ids.iter().any(|seen| seen == id) {
                continue;
            }
            ids.push(id.to_string());
        }
    }
    ids
}

pub(in crate::app) fn err(e: OrchestratorError) -> String {
    e.to_string()
}

/// How this bridge tells a client a param it needed was not there — written
/// once, so every required param reads the same to the client.
pub(in crate::app) fn missing_param(key: &str) -> String {
    format!("missing required param: {key}")
}

pub(in crate::app) const PROJECT_DELETION_IN_PROGRESS: &str =
    "a project is being deleted; retry after deletion completes";

#[cfg(test)]
fn pause_terminal_create_after_admission(state: &Arc<AppMutex>, timer: &FrameTimer) {
    let gate = timer.lock(state).terminal_create_admission_gate.clone();
    if let Some(gate) = gate {
        gate.arrive();
    }
}

/// Keep observations and session subscriptions available during filesystem cleanup.
/// New verbs default to blocked until their read-only behavior is established.
pub(in crate::app) fn allowed_during_project_deletion(method: &str) -> bool {
    matches!(
        method,
        "ping"
            | "session.hello"
            | "bridge.stats"
            | "bridge.update_status"
            | "bridge.check_update"
            | "bridge.rift_install_status"
            | "transcription.settings"
            | "transcription.status"
            | "transcription.cancel"
            | "transcription.engine_status"
            | "transcription.engine_cancel"
            | "transcription.live_cancel"
            | "transcription.live_status"
            | "device.metrics"
            | "device.metrics_history"
            | "changes.subscribe"
            | "changes.unsubscribe"
            | "rtc.offer"
            | "rtc.ice"
            | "rtc.close"
            | voice_services::METHOD
            | "term.list"
            | "term.attach"
            | "term.ack"
            | "term.resize"
            | "agent.attach"
            | "stream.events"
            | "stream.state"
            | "archived.list"
            | "board.list"
            | "capture.get"
            | "models.list"
            | "project.activity"
            | "project.activity_commits"
            | "project.disk"
            | "project.delete_preview"
            | "project.library"
            | "project.page"
            | "project.asset_read"
            | "project.list"
            | "environment.list"
            | "settings.get"
            | "fs.list"
            | "fs.read"
            | "fs.tree"
            | "git.changeset_diff"
            | "git.diff"
            | "git.log"
            | "git.refs"
            | "git.show"
            | "git.status"
            | "git.unpushed"
            | "task.stage_diff"
            | "task.doc"
            | "task.get"
            | "task.stage_doc"
            | "task.stages"
            | "run.diff"
            | "worktree.diff"
            | "thread.activity"
            | "thread.attachment"
            | "thread.operation"
            | "thread.page"
            | "thread.revision"
            | "thread.user_messages"
            | "workspace.get"
            | "workspace.list"
            | "workspace.git_init_options"
    )
}

pub(in crate::app) fn optional_nonempty_string<'a>(
    params: &'a Value,
    field: &str,
) -> Result<Option<&'a str>, String> {
    match params.get(field) {
        None => Ok(None),
        Some(Value::String(value)) if value.is_empty() => Err(format!("{field} cannot be empty")),
        Some(Value::String(value)) => Ok(Some(value)),
        Some(_) => Err(format!("{field} must be a string")),
    }
}

pub(in crate::app) fn require_array(params: &Value, key: &str) -> Result<Vec<Value>, String> {
    require_value(params, key)?
        .as_array()
        .cloned()
        .ok_or_else(|| missing_param(key))
}

pub(in crate::app) fn require_str(params: &Value, key: &str) -> Result<String, String> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| missing_param(key))
}

pub(in crate::app) fn require_value(params: &Value, key: &str) -> Result<Value, String> {
    params.get(key).cloned().ok_or_else(|| missing_param(key))
}

impl AppState {
    /// The relay's frame handler over a shared state. `stream.start`/`term.attach`
    /// need the shared handle (background producers/pumps), so it dispatches
    /// through [`dispatch_frame`].
    ///
    /// The clock comes off the state, not the handler: the MCP done socket takes
    /// this mutex with no handler behind it, and both must record against one
    /// set of since-boot counters.
    pub fn handler(state: Arc<AppMutex>) -> FrameHandler {
        Self::try_handler(state).expect("creation recovery must finish before building the handler")
    }

    /// Build the daemon's handler only after the creation recovery fences are restored.
    pub fn try_handler(state: Arc<AppMutex>) -> Result<FrameHandler, String> {
        let (
            clock,
            peers,
            pool,
            reads,
            snapshots,
            observations,
            mutations,
            greeting,
            secret_reads,
            inventory,
            management,
            control,
            leaves,
        ) = {
            let mut app = LoggedAppLock::lock(&state, "rpc.handler.initialize");
            if !app.snapshot_projection_initialized() {
                drop(app);
                Self::retry_snapshot_projection(&state);
                app = LoggedAppLock::lock(&state, "rpc.handler.initialize");
            }
            app.initialize_read_context();
            (
                Arc::clone(&app.frame_clock),
                app.peers_slot(),
                app.store.as_ref().map(crate::store::Store::read_pool),
                app.read_service(),
                app.snapshot_service(),
                app.observation_service().with_state(&state),
                app.mutation_service(),
                app.session_greeting(crate::bridge_epoch::current()),
                app.secret_read_service(),
                app.secret_inventory_reader(),
                app.secret_management,
                app.session_control_services(&state),
                app.session_leaves(),
            )
        };
        state.install_session_leaves(leaves);
        super::creation::start(&state)?;
        let control = super::session_control::SessionControl::start(control);
        let cleanup_state = Arc::clone(&state);
        let cleanup_admission = Mutex::new(BackgroundAdmission::default());
        let handler =
            FrameHandler::with_reply_work(clock, move |sender, frame, timer, after_reply| {
                dispatch_frame(&state, &peers, sender, frame, timer, after_reply)
            });
        let asset_pool = pool.clone();
        let asset_observations = observations.clone();
        let handler = handler
            .with_asset_reads(move |locator| {
                asset_observations.open_asset(asset_pool.as_ref(), locator)
            })
            .with_secret_management(management)
            .with_observation_reply_work(pool.clone(), move |frame, connection| {
                observations.prepare_reply(frame, connection)
            })
            .with_v2_reads(reads.clone())
            .with_sql_reads(pool, move |sender, frame, _timer, connection| {
                if frame.payload["method"] == "secrets.inventory" {
                    inventory.call(&sender, frame, connection)
                } else if matches!(
                    frame.payload["method"].as_str(),
                    Some("secrets.list" | "secrets.audit")
                ) {
                    secret_reads.call(&sender, frame, connection)
                } else if matches!(
                    frame.payload["method"].as_str(),
                    Some("writes.status" | "writes.subscribe")
                ) {
                    mutations.call(sender, frame, connection)
                } else {
                    let read = || {
                        if frame.payload["method"] == "tasks.secretDetail" {
                            return secret_reads.task_detail(&reads, &sender, frame, connection);
                        }
                        reads.call_for_opening(
                            frame,
                            connection,
                            &sender.opening().diagnostic_id().to_string(),
                            sender.bridge_epoch(),
                        )
                    };
                    #[cfg(test)]
                    {
                        _timer.sample_read_work(read)
                    }
                    #[cfg(not(test))]
                    {
                        read()
                    }
                }
            })
            .with_snapshot_reads(move |frame| snapshots.call(frame))
            .with_session_control(move |sender, frame, arrived| {
                control.offer(sender, frame, arrived)
            })
            .with_greeting_reads(move |epoch| {
                let mut greeting = greeting.clone();
                greeting["bridge_epoch"] = json!(epoch);
                greeting
            })
            .with_output_cleanup(move || try_output_cleanup(&cleanup_state, &cleanup_admission));
        Ok(handler)
    }

    pub(in crate::app) fn prune_output_resources(&mut self) -> Vec<super::fs::uploads::Upload> {
        if self.changes().prune_closed() > 0 {
            self.watchers.wake();
        }
        for screen in self.session_registry.screen_handles() {
            screen.prune_closed_clients();
        }
        self.session_pushes.prune_closed();
        self.drop_retired_uploads()
    }

    /// Convenience for tests: own the state and build a handler in one step.
    pub fn into_handler(self) -> FrameHandler {
        Self::handler(self.shared())
    }

    /// Mark only the test-only inline drain. Pump/delivery self handles keep
    /// their normal behavior; only source preflight capture uses this flag.
    #[cfg(test)]
    pub(in crate::app) fn with_inline_deferred<R>(
        &mut self,
        work: impl FnOnce(&mut Self) -> R,
    ) -> R {
        let previous = self.inline_deferred;
        self.inline_deferred = true;
        let result = work(self);
        self.inline_deferred = previous;
        result
    }

    /// Synchronous dispatch used by the unit tests (no background producer). The
    /// running handler goes through [`dispatch_frame`].
    #[cfg(test)]
    pub(in crate::app) fn handle(&mut self, frame: Frame) -> Value {
        self.handle_with_context(frame, None)
    }

    #[cfg(test)]
    pub(in crate::app) fn handle_with_context(
        &mut self,
        frame: Frame,
        context: Option<&SessionSender>,
    ) -> Value {
        let id = frame.payload.get("id").cloned().unwrap_or(Value::Null);
        let method = frame
            .payload
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let params = frame
            .payload
            .get("params")
            .cloned()
            .unwrap_or_else(|| json!({}));

        api::reply(
            id,
            self.dispatch_api_with_context(&method, &params, context),
        )
    }

    /// Route a verb, record it if it counts as the human touching something,
    /// and run the deferred git work inline — the synchronous entry
    /// point ([`AppState::handle`] and the unit tests), which owns the state
    /// directly and has no mutex to release. Everything running is
    /// [`dispatch_frame`], which runs the same work with the lock free.
    #[cfg(test)]
    pub(in crate::app) fn dispatch(
        &mut self,
        method: &str,
        params: &Value,
    ) -> Result<Value, String> {
        self.dispatch_api(method, params)
            .map_err(|error| error.message().to_string())
    }

    /// [`AppState::dispatch`] with the refusal's code kept — what
    /// [`AppState::handle`] answers from, and what the tests that assert on
    /// `error_code` read.
    #[cfg(test)]
    pub(in crate::app) fn dispatch_api(
        &mut self,
        method: &str,
        params: &Value,
    ) -> Result<Value, ApiError> {
        self.dispatch_api_with_context(method, params, None)
    }

    #[cfg(test)]
    pub(in crate::app) fn dispatch_api_with_context(
        &mut self,
        method: &str,
        params: &Value,
        context: Option<&SessionSender>,
    ) -> Result<Value, ApiError> {
        self.with_inline_deferred(|app| {
            let (outcome, deferred) = app.dispatch_deferring_with_context(method, params, context);
            // No `Arc` to release the mutex through — the synchronous entry point.
            // The git work runs right here, exactly as it did before the split;
            // [`dispatch_frame`] is the caller that runs it with the lock free.
            let Some(mut deferred) = deferred else {
                return outcome;
            };
            loop {
                let done = deferred.run();
                match app.apply_deferred_stage(method, params, done) {
                    DeferredNext::Answered(answer) => return answer.map_err(ApiError::classify),
                    DeferredNext::Again(next) => deferred = next,
                }
            }
        })
    }

    /// v1 first, legacy second (wire spec Part 2, step 2.2). A verb
    /// [`api::v1`] registers is answered from its typed handler; everything
    /// else falls through to [`AppState::route_legacy`], whose bare
    /// `Err(String)` has no code of its own and so reads as `internal`. A verb
    /// neither answers is `unknown_method` — which is what every verb cut
    /// before release (#207) now is.
    ///
    /// [`api::v1`]: crate::api::v1
    pub(in crate::app) fn route(
        &mut self,
        method: &str,
        params: &Value,
        context: Option<&SessionSender>,
    ) -> Result<VerbReply, ApiError> {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("routing.handler");
        if self.project_deletion_in_progress && !allowed_during_project_deletion(method) {
            return Err(ApiError::unavailable(PROJECT_DELETION_IN_PROGRESS));
        }
        self.guard_archived_rpc(method, params)?;
        if let Some(answered) = crate::api::v1::dispatch_with_context(self, method, params, context)
        {
            return answered;
        }
        match self.route_legacy(method, params) {
            Some(outcome) => outcome
                .map(VerbReply::from)
                .map_err(|error| terminal_session_refusal(method, params, error)),
            None => Err(ApiError::unknown_method(method)),
        }
    }

    /// The probe and QA stream fixtures, answered outside [`api::v1`].
    /// `None` is "no such verb here", which [`AppState::route`]
    /// turns into `unknown_method`.
    ///
    /// Every name here is also named in `tests/api_contract.rs`'s
    /// `LEGACY_METHODS`, which is what keeps "answered outside v1" a decision
    /// rather than an oversight.
    ///
    /// [`api::v1`]: crate::api::v1
    pub(in crate::app) fn route_legacy(
        &mut self,
        method: &str,
        params: &Value,
    ) -> Option<Result<Value, String>> {
        Some(match method {
            // `push_events` rides the probe as well as the greeting: a client
            // that only ever pings can still tell whether this bridge will
            // invalidate for it, and an old client ignores the extra field.
            "ping" => Ok(pong()),
            // QA-only (`BRIDGE_QA_AGENT=1`), and unknown to everyone else: the
            // scripted stream is a test fixture, not part of `api/v1`.
            "stream.events" if self.qa_agent => self.stream_events(params),
            "stream.state" if self.qa_agent => self.stream_state(params),
            _ => return None,
        })
    }

    /// Stamp the entity a successful verb acted on, if that verb counts as an
    /// interaction. One table rather than fifteen call sites: the policy is the
    /// kind of thing that drifts when it lives next to the code it describes.
    pub(in crate::app) fn stamp_interaction_for(&mut self, method: &str, params: &Value) {
        let observed = self.observe_interaction_for(method, params);
        super::session_summaries::persist_activity(self.store.as_ref(), observed);
    }

    pub(in crate::app) fn observe_interaction_for(
        &mut self,
        method: &str,
        params: &Value,
    ) -> Option<UserSession> {
        let param = |key: &str| params.get(key).and_then(Value::as_str).map(str::to_string);
        let touched: Vec<String> = INTERACTION_VERBS
            .iter()
            .filter(|(verb, _)| *verb == method)
            .filter_map(|(_, key)| param(key))
            .collect();
        for id in touched {
            self.touch_attention(&id);
        }
        if !USER_ACTIVITY_VERBS.contains(&method) {
            return None;
        }
        self.observe_user_activity(super::session_summaries::now_ms())
    }
}

#[cfg(test)]
mod explicit_context_tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[test]
    fn scoped_authorization_refusal_preserves_its_unavailable_code() {
        let error = scoped_endpoint_refusal("agent.start", &json!({}), ScopedEndpointError::Ended);
        assert_eq!(error.code(), "unavailable");
    }

    #[test]
    fn scoped_endpoints_keep_live_request_authority_without_an_event_binding() {
        use crate::execution::session::{
            ClientSessions, DeliveryError, EncodedEvent, Opening, ReplySink, VerifiedCaller,
        };
        struct Reply;
        impl ReplySink for Reply {
            fn try_send(&self, _event: EncodedEvent) -> Result<(), DeliveryError> {
                Ok(())
            }
        }
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::new_unrooted(temp.path(), "main", true, "unused.sock").shared();
        let sessions = ClientSessions::new(crate::bridge_epoch::current());
        let session = sessions
            .open(VerifiedCaller::verified_relay("device", Opening::new()))
            .unwrap();
        let request = sessions.request(&session, Arc::new(Reply), None).unwrap();
        let sender = SessionSender::from_request(&request);
        assert!(!sender.has_events());
        let peers = state.lock().unwrap().peers_slot();
        for method in ["agent.start", "agent.interrupt"] {
            let frame = Frame {
                session_id: session.id().into(),
                message_id: "scoped-auth-test".into(),
                frame_type: transport::DATA_FRAME_TYPE.into(),
                sender: "client".into(),
                created_at: String::new(),
                payload: json!({"id": "scoped-auth-test", "method": method, "params": {}}),
            };
            let timer = crate::timing::FrameClock::new().frame(method);
            let reply = dispatch_frame_for_test(&state, &peers, sender.clone(), frame, timer);
            assert_eq!(reply["error_code"], "internal", "{method}: {reply}");
            let expected = if method == "agent.start" {
                "missing id"
            } else {
                "missing required param: entity_id"
            };
            assert_eq!(reply["error"], expected);
        }
        assert!(state.lock().unwrap().delivery_queue.is_idle());
    }

    #[test]
    fn caller_expiring_while_waiting_for_app_lock_has_no_subscription_effect() {
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::new_unrooted(temp.path(), "main", true, "unused.sock").shared();
        let live = Arc::new(AtomicBool::new(true));
        let check = live.clone();
        let context = SessionSender::legacy(
            "waiting-context",
            crate::execution::session::Opening::new(),
            Arc::new(|_| true),
        )
        .bound(
            42,
            Arc::new(move || check.load(Ordering::Acquire)),
            Arc::new(Mutex::new(())),
        );
        let held = state.lock().unwrap();
        let caller_state = state.clone();
        let (started, waiting) = std::sync::mpsc::channel();
        let caller = std::thread::spawn(move || {
            let timer = crate::timing::FrameClock::new().frame("changes.subscribe");
            started.send(()).unwrap();
            routed(
                &caller_state,
                &context,
                "changes.subscribe",
                &json!({
                    "subscription_id": "must-not-exist",
                    "scope": {"kind": "all"},
                    "kinds": ["state"],
                    "mode": "realtime"
                }),
                &timer,
                &RequestAdmission::Bypassed,
            )
        });
        waiting.recv().unwrap();
        live.store(false, Ordering::Release);
        drop(held);
        let error = caller.join().unwrap().unwrap_err();
        assert_eq!(error.code(), "unavailable");
        assert!(state
            .lock()
            .unwrap()
            .changes()
            .list("waiting-context")
            .is_empty());
    }
}

#[cfg(test)]
mod request_effect_lock_tests {
    use super::*;
    use crate::execution::session::{
        ClientSessions, DeliveryError, EncodedEvent, Opening, ReplySink, VerifiedCaller,
    };
    use std::time::Duration;
    struct Sink;
    impl ReplySink for Sink {
        fn try_send(&self, _: EncodedEvent) -> Result<(), DeliveryError> {
            Ok(())
        }
    }
    #[derive(Default)]
    struct ObservedTerminal {
        writes: std::sync::atomic::AtomicUsize,
        resizes: std::sync::atomic::AtomicUsize,
    }
    impl crate::harness::AgentSession for ObservedTerminal {
        fn send_turn(&self, _: &crate::harness::Turn) -> Result<(), crate::harness::HarnessError> {
            Ok(())
        }
        fn status(&self) -> crate::harness::AgentStatus {
            crate::harness::AgentStatus::Waiting
        }
        fn quiet_for(&self) -> Duration {
            Duration::ZERO
        }
        fn exited_within(&self, _: Duration) -> bool {
            false
        }
        fn end(&self) {}
        fn backdate_last_output(&self, _: Duration) {}
        fn terminal(&self) -> Option<&dyn crate::harness::TerminalView> {
            Some(self)
        }
    }
    impl crate::harness::TerminalView for ObservedTerminal {
        fn subscribe(&self) -> tokio::sync::broadcast::Receiver<Vec<u8>> {
            tokio::sync::broadcast::channel(1).1
        }
        fn write_input(&self, _: &[u8]) -> Result<(), crate::harness::HarnessError> {
            self.writes
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        }
        fn resize(&self, _: portable_pty::PtySize) -> Result<(), crate::harness::HarnessError> {
            self.resizes
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        }
        fn pid(&self) -> Option<u32> {
            None
        }
    }
    #[test]
    fn terminal_effects_recheck_cancel_after_app_lock_wait() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        for method in ["term.create", "term.input", "term.resize"] {
            let dir = tempfile::tempdir().unwrap();
            let mut app = AppState::new(
                dir.path(),
                dir.path().join("worktrees"),
                "main",
                true,
                "unused.sock",
            );
            let project_id = app.project_at(0).id.clone();
            let root = AppState::canonical_root(dir.path());
            let key = crate::app::TabKey {
                root: root.clone(),
                tab_id: "term-1".into(),
            };
            let terminal = Arc::new(ObservedTerminal::default());
            let tab = crate::app::Tab {
                tab_id: key.tab_id.clone(),
                root,
                role: crate::app::TabRole::Shell,
                project_source: None,
                created_at: String::new(),
                session: terminal.clone(),
                session_instance: None,
                screen: Some(crate::screen::ScreenHandle::new("term-1", 80, 24)),
                live: true,
                end: Default::default(),
                call_sequences: Default::default(),
                last_delivered_at: None,
            };
            app.session_registry.test_insert_tab(key, tab);
            let params = json!({"term_id":"term-1","data":"eA==","project_id":project_id,"cols":100,"rows":40});
            let scope = crate::app::runtime::terminals::terminal_scope_root(&mut app, &params);
            assert!(
                scope.is_ok(),
                "project must be a viable terminal scope: {scope:?}"
            );
            let state = app.shared();
            let clock = crate::timing::FrameClock::new();
            let timer = clock.frame("control");
            let live_sender = SessionSender::detached("control");
            term_input(&state, &live_sender, &params, &timer).unwrap();
            term_resize(&state, &live_sender, &params, &timer).unwrap();
            assert_eq!(terminal.writes.load(Ordering::SeqCst), 1);
            assert_eq!(terminal.resizes.load(Ordering::SeqCst), 1);
            let spawn_count = Arc::new(AtomicUsize::new(0));
            let sessions = ClientSessions::new("epoch");
            let session = sessions
                .open(VerifiedCaller::verified_relay("device", Opening::new()))
                .unwrap();
            let request = sessions.request(&session, Arc::new(Sink), None).unwrap();
            let sender = SessionSender::from_request(&request);
            if method != "term.create" {
                // Input and resize read the published tab index and never
                // wait for the app mutex (#158 S7): a cancelled request is
                // refused at once, with the app still held elsewhere.
                request.cancellation().cancel();
                let held = state.lock().unwrap();
                let result = match method {
                    "term.input" => term_input(&state, &sender, &params, &timer),
                    _ => term_resize(&state, &sender, &params, &timer),
                };
                drop(held);
                assert!(
                    result
                        .unwrap_err()
                        .contains("request authorization has ended"),
                    "{method}"
                );
                assert_eq!(terminal.writes.load(Ordering::SeqCst), 1, "{method}");
                assert_eq!(terminal.resizes.load(Ordering::SeqCst), 1, "{method}");
                continue;
            }
            let held = state.lock().unwrap();
            std::thread::scope(|scope| {
                let (started, waiting) = std::sync::mpsc::channel();
                let state = &state;
                let sender = &sender;
                let worker = scope.spawn(move || {
                    let clock = crate::timing::FrameClock::new();
                    let timer = clock.frame(method);
                    crate::timing::install_test_lock_witness(started);
                    crate::timing::observe_test_terminal_spawns(spawn_count.clone());
                    let result = match method {
                        "term.create" => term_create(
                            state,
                            Some(sender),
                            &params,
                            &timer,
                            &mut AfterReply::default(),
                        ),
                        "term.input" => term_input(state, sender, &params, &timer),
                        "term.resize" => term_resize(state, sender, &params, &timer),
                        _ => unreachable!(),
                    };
                    (result, spawn_count.load(Ordering::SeqCst))
                });
                waiting
                    .recv_timeout(Duration::from_secs(10))
                    .expect("app admission contention witnessed");
                request.cancellation().cancel();
                drop(held);
                let (result, spawned) = worker.join().unwrap();
                assert!(
                    result
                        .unwrap_err()
                        .contains("request authorization has ended"),
                    "{method}"
                );
                assert_eq!(spawned, 0, "{method} must not spawn");
            });
            assert_eq!(
                terminal.writes.load(Ordering::SeqCst),
                1,
                "{method} must not write"
            );
            assert_eq!(
                terminal.resizes.load(Ordering::SeqCst),
                1,
                "{method} must not resize"
            );
            assert_eq!(
                state.lock().unwrap().shell_tab_count(),
                1,
                "{method} must not register another shell"
            );
        }
    }
}

#[cfg(test)]
mod admission_scopes {
    use super::*;
    use crate::app::scopes::{OwnerChain, ScopeKey, ScopeLevel, ScopeSet};
    use crate::timing::install_test_lock_witness;
    use std::sync::mpsc;
    use std::time::Duration;

    fn post_lookup_contends(keys: ScopeSet) -> bool {
        let root = tempfile::tempdir().unwrap();
        let app = AppState::new_unrooted(root.path(), "main", true, "unused").with_update_service(
            Arc::new(crate::update::UpdateService::disabled(
                "test".into(),
                "test".into(),
            )),
        );
        let state = Arc::new(AppMutex::new(app));
        let grant = state.scopes().reserve("sibling", keys, None).unwrap();
        let (tx, rx) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            install_test_lock_witness(tx);
            assert!(matches!(
                RequestAdmission::enter(&state, "thread.post"),
                Ok(RequestAdmission::Entered(Some(_)))
            ));
        });
        let result = rx.recv_timeout(Duration::from_secs(5));
        drop(grant);
        worker.join().unwrap();
        assert_ne!(result, Err(mpsc::RecvTimeoutError::Timeout));
        result.is_ok()
    }

    /// The update gate is installed before the state is shared, so even a
    /// whole-device holder does not delay a request's admission.
    #[test]
    fn request_admission_never_waits_for_a_scope_holder() {
        let owner = OwnerChain {
            record: Some(ScopeKey::Run("sibling".into())),
            ..OwnerChain::project("project")
        };
        assert!(!post_lookup_contends(ScopeSet::legacy_exclusive()));
        assert!(!post_lookup_contends(
            ScopeSet::builder()
                .exclusive(&owner, ScopeLevel::Record)
                .build()
        ));
    }
}

#[cfg(test)]
mod off_mutex_tests;
