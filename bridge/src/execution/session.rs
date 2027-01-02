//! Authenticated client openings and allocation-fenced application output.
//!
//! Sinks perform bounded, nonblocking enqueue only. Adapters recheck
//! `EncodedEvent::is_live` immediately before writing queued output.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};

use serde_json::Value;
use tokio::sync::Notify;
use tokio::time::Instant;

const MAX_REQUESTS: usize = 32;
mod snapshots;
pub(crate) use snapshots::{
    SnapshotBusy, SnapshotPool, SnapshotWaitError, TerminalSnapshotLane,
    TerminalSnapshotReservation,
};

pub(crate) fn next_request_order() -> u64 {
    static NEXT_REQUEST: AtomicU64 = AtomicU64::new(1);
    NEXT_REQUEST.fetch_add(1, Ordering::Relaxed)
}

/// Allocation identity, shared with the trusted rendezvous adapter.
#[derive(Clone)]
pub struct Opening(Arc<OpeningState>);

struct OpeningState {
    is_open: AtomicBool,
    client_hint: OnceLock<uuid::Uuid>,
    rtc_session: OnceLock<Option<uuid::Uuid>>,
    greeted: AtomicBool,
    ordinal: u64,
    diagnostic_key: std::collections::hash_map::RandomState,
    closed: Notify,
    output_gate: Mutex<()>,
    terminal_snapshot_timed_out: AtomicBool,
    /// The newest peer negotiation this opening began. It outlives every native
    /// peer, so a replayed offer cannot reopen an earlier one.
    negotiation: AtomicU64,
}

impl Opening {
    pub(crate) fn new() -> Self {
        static OPENED: AtomicU64 = AtomicU64::new(0);
        Self(Arc::new(OpeningState {
            is_open: AtomicBool::new(true),
            client_hint: OnceLock::new(),
            rtc_session: OnceLock::new(),
            greeted: AtomicBool::new(false),
            ordinal: OPENED.fetch_add(1, Ordering::Relaxed),
            diagnostic_key: std::collections::hash_map::RandomState::new(),
            closed: Notify::new(),
            output_gate: Mutex::new(()),
            terminal_snapshot_timed_out: AtomicBool::new(false),
            negotiation: AtomicU64::new(0),
        }))
    }

    /// Claim a peer negotiation. Refused unless it is newer than every one
    /// this opening has begun.
    pub(crate) fn begin_negotiation(&self, negotiation: u64) -> bool {
        self.0.negotiation.fetch_max(negotiation, Ordering::SeqCst) < negotiation
    }

    /// Whether no later negotiation has begun since this one.
    pub(crate) fn is_latest_negotiation(&self, negotiation: u64) -> bool {
        self.0.negotiation.load(Ordering::SeqCst) == negotiation
    }

    /// Whether this opening has ever negotiated unsealed payloads.
    pub(crate) fn has_negotiated(&self) -> bool {
        self.0.negotiation.load(Ordering::SeqCst) > 0
    }

    #[cfg(any(test, feature = "testing"))]
    pub fn testing() -> Self {
        Self::new()
    }

    pub(crate) fn terminal_snapshot_timed_out(&self) -> bool {
        self.0.terminal_snapshot_timed_out.load(Ordering::Acquire)
    }

    /// The caller holds the Opening output gate.
    pub(crate) fn set_terminal_snapshot_timeout(&self, timed_out: bool) {
        self.0
            .terminal_snapshot_timed_out
            .store(timed_out, Ordering::Release);
    }

    pub fn is_open(&self) -> bool {
        self.0.is_open.load(Ordering::SeqCst)
    }
    pub fn is(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
    /// Serialize legacy adapter emission with exact opening invalidation.
    /// The callback must not reenter session methods taking this output gate.
    pub(crate) fn while_open<T>(&self, f: impl FnOnce() -> T) -> Option<T> {
        let _output = self.0.output_gate.lock().unwrap();
        self.is_open().then(f)
    }
    pub(crate) fn invalidate(&self) {
        let _output = self.0.output_gate.lock().unwrap();
        self.invalidate_unlocked();
    }
    fn invalidate_unlocked(&self) {
        self.0.is_open.store(false, Ordering::SeqCst);
        self.0.closed.notify_waiters();
    }
    pub(crate) async fn closed(&self) {
        let closed = self.0.closed.notified();
        if self.is_open() {
            closed.await;
        }
    }
    pub(crate) fn diagnostic_id(&self) -> u64 {
        self.0.ordinal
    }
    pub(crate) fn diagnostic_key(&self) -> std::collections::hash_map::RandomState {
        self.0.diagnostic_key.clone()
    }
    /// An ICE restart must keep the sign-in of the first sealed offer. An
    /// absent id is the legacy protocol and is pinned just like a present id.
    pub(crate) fn bind_rtc_session(&self, id: Option<uuid::Uuid>) -> Result<(), &'static str> {
        if *self.0.rtc_session.get_or_init(|| id) != id {
            return Err("the sign-in for this connection changed");
        }
        Ok(())
    }

    pub(crate) fn rtc_session(&self) -> Option<uuid::Uuid> {
        self.0.rtc_session.get().copied().flatten()
    }

    pub(crate) fn renewable_turn(&self) -> bool {
        self.rtc_session().is_some()
    }

    pub(crate) fn bind_client_hint(&self, offered: Option<uuid::Uuid>) -> Option<uuid::Uuid> {
        if let Some(hint) = offered {
            let _ = self.0.client_hint.set(hint);
        }
        self.client_hint()
    }
    pub(crate) fn client_hint(&self) -> Option<uuid::Uuid> {
        self.0.client_hint.get().copied()
    }
    pub(crate) fn mark_greeted(&self) {
        self.0.greeted.store(true, Ordering::Release);
    }
    pub(crate) fn has_greeted(&self) -> bool {
        self.0.greeted.load(Ordering::Acquire)
    }
    pub(crate) fn opened_after(&self, other: &Self) -> bool {
        self.0.ordinal > other.0.ordinal
    }
}

/// Verified binding metadata; possession of this value grants no authority.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HttpIdentity {
    pub issuer: String,
    pub account_id: String,
    pub device_id: String,
    pub family_id: String,
    pub origin: String,
    pub endpoint_epoch: String,
    pub authorization_epoch: u64,
}

type Validity = Arc<dyn Fn() -> bool + Send + Sync>;

/// Only trusted adapters may mint caller authority. Never deserialized.
pub struct VerifiedCaller {
    identity: Identity,
    deadline: Option<Instant>,
    live: Validity,
    opening: Opening,
}

#[derive(Clone, PartialEq, Eq)]
enum Identity {
    Http(HttpIdentity),
    Relay(String),
}

impl VerifiedCaller {
    /// Called only after the HTTP account verifier has validated the grant.
    // Restricted adapter seam; production callers arrive in reviewed #911 wiring.
    #[allow(dead_code)]
    pub(crate) fn verified_http(identity: HttpIdentity, deadline: Instant, live: Validity) -> Self {
        Self {
            identity: Identity::Http(identity),
            deadline: Some(deadline),
            live,
            opening: Opening::new(),
        }
    }
    /// Called only at authenticated, owner-authorized relay intake.
    // Restricted adapter seam; only #909 trusted relay intake may call this.
    #[allow(dead_code)]
    pub(crate) fn verified_relay(device_id: impl Into<String>, opening: Opening) -> Self {
        Self {
            identity: Identity::Relay(device_id.into()),
            deadline: None,
            live: Arc::new(|| true),
            opening,
        }
    }
    pub(crate) fn for_terminal_effect(mut self, interest: &Arc<TerminalInterest>) -> Self {
        let revision = interest.revision.load(Ordering::Acquire);
        let interest = interest.clone();
        let verified = self.live;
        self.live = Arc::new(move || {
            interest.is_live()
                && interest.revision.load(Ordering::Acquire) == revision
                && verified()
        });
        self
    }

    pub fn device_id(&self) -> &str {
        self.identity.device_id()
    }
}

impl Identity {
    fn device_id(&self) -> &str {
        match self {
            Self::Http(identity) => &identity.device_id,
            Self::Relay(device) => device,
        }
    }
}

struct AuthorizationState {
    deadline: Option<Instant>,
    live: Validity,
    retired: bool,
}

/// A live proof fence, separate from update or executor admission.
#[derive(Clone)]
pub struct AuthorizationLease {
    opening: Opening,
    state: Arc<Mutex<AuthorizationState>>,
}

impl AuthorizationLease {
    pub fn is_valid(&self) -> bool {
        let mut state = self.state.lock().unwrap();
        if !self.opening.is_open() || state.retired {
            return false;
        }
        let valid = state
            .deadline
            .is_none_or(|deadline| Instant::now() < deadline)
            && (state.live)();
        if !valid {
            state.retired = true;
        }
        valid
    }
    pub fn deadline(&self) -> Option<Instant> {
        self.state.lock().unwrap().deadline
    }
    /// Late renewals cannot shorten a newer verified lifecycle. A decision
    /// after an outage always replaces temporary authority, even if shorter.
    fn renew(&self, renewal: &AuthorizationLease, mode: ResumeMode) {
        let renewed = renewal.state.lock().unwrap();
        let mut current = self.state.lock().unwrap();
        let reaches_further = renewed
            .deadline
            .is_none_or(|renewed| current.deadline.is_some_and(|current| renewed >= current));
        if reaches_further || matches!(mode, ResumeMode::AfterOutage) {
            current.deadline = renewed.deadline;
            current.live = renewed.live.clone();
        }
    }
}

/// Exact authority captured from one freshly verified HTTP request. The
/// adapter cannot construct or widen it; session/opening liveness remains an
/// independent fence when this proof is used for dispatch and output.
#[derive(Clone)]
pub struct RequestAuthorization(AuthorizationLease);

impl RequestAuthorization {
    pub(crate) fn is_valid(&self) -> bool {
        self.0.is_valid()
    }

    pub(crate) fn deadline(&self) -> Option<Instant> {
        self.0.deadline()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SessionError {
    #[error("session is closed")]
    Closed,
    #[error("caller authorization expired or was revoked")]
    Unauthorized,
    #[error("verified caller binding differs")]
    WrongCaller,
    #[error("binding belongs to another opening")]
    WrongOpening,
    #[error("opening request limit reached")]
    Full,
    #[error("this opening already has a shared session")]
    AlreadyOpen,
    #[error("event replacement does not name the last binding")]
    StaleBinding,
    #[error("request event binding has the wrong stream class")]
    WrongStreamClass,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum DeliveryError {
    #[error("output binding is closed")]
    Closed,
    #[error("output queue is full")]
    Full,
    #[error("output caller is unauthorized")]
    Unauthorized,
    #[error("output exceeds the adapter byte budget")]
    TooLarge,
    #[error("application output must be an object")]
    InvalidPayload,
}

/// Implementations must not block or reenter ClientSessions during enqueue.
pub trait EventSink: Send + Sync {
    fn is_live(&self) -> bool {
        true
    }
    fn try_send(&self, event: EncodedEvent) -> Result<(), DeliveryError>;
}
pub trait ReplySink: Send + Sync {
    fn try_send(&self, event: EncodedEvent) -> Result<(), DeliveryError>;
}

/// A stamped application object, encoded once, with its exact delivery fence.
#[derive(Clone)]
pub struct EncodedEvent {
    payload: Value,
    encoded: Arc<[u8]>,
    fence: OutputFence,
    snapshot: Option<Arc<TerminalSnapshotReservation>>,
}
impl EncodedEvent {
    fn new(mut payload: Value, fence: OutputFence) -> Result<Self, DeliveryError> {
        let object = payload
            .as_object_mut()
            .ok_or(DeliveryError::InvalidPayload)?;
        object.insert(
            "bridge_epoch".into(),
            Value::String(
                fence
                    .session
                    .upgrade()
                    .ok_or(DeliveryError::Closed)?
                    .epoch
                    .to_string(),
            ),
        );
        let encoded = serde_json::to_vec(&payload)
            .map_err(|_| DeliveryError::InvalidPayload)?
            .into();
        Ok(Self {
            payload,
            encoded,
            fence,
            snapshot: None,
        })
    }
    pub fn payload(&self) -> &Value {
        &self.payload
    }
    pub fn bytes(&self) -> &[u8] {
        &self.encoded
    }
    pub fn is_live(&self) -> bool {
        self.fence.is_live()
    }
    pub(crate) fn terminal_interest(&self) -> Option<&Arc<TerminalInterest>> {
        match &self.fence.target {
            OutputTarget::TerminalEvent(_, interest) => Some(interest),
            _ => None,
        }
    }
    pub(crate) fn into_wire(
        self,
    ) -> (
        Arc<[u8]>,
        OutputFence,
        Option<Arc<TerminalSnapshotReservation>>,
    ) {
        (self.encoded, self.fence, self.snapshot)
    }
}

/// Trusted screen registration identity, separate from both the Opening
/// and the client-chosen attach request ID.
pub(crate) struct TerminalInterest {
    id: String,
    state: AtomicU8,
    revision: AtomicU64,
    ended: Notify,
    pub(crate) snapshots: Option<TerminalSnapshotLane>,
}

impl TerminalInterest {
    pub(crate) fn new(snapshots: Option<TerminalSnapshotLane>) -> Arc<Self> {
        Arc::new(Self {
            id: uuid::Uuid::new_v4().to_string(),
            state: AtomicU8::new(TerminalInterestState::Live as u8),
            revision: AtomicU64::new(0),
            ended: Notify::new(),
            snapshots,
        })
    }

    pub(crate) fn id(&self) -> &str {
        &self.id
    }

    pub(crate) fn is_live(&self) -> bool {
        self.state() == TerminalInterestState::Live
    }

    pub(crate) fn state(&self) -> TerminalInterestState {
        match self.state.load(Ordering::Acquire) {
            0 => TerminalInterestState::Live,
            1 => TerminalInterestState::Detached,
            2 => TerminalInterestState::Superseded,
            _ => unreachable!("terminal interest state"),
        }
    }

    async fn ended(&self) {
        let ended = self.ended.notified();
        if self.is_live() {
            ended.await;
        }
    }

    /// The caller holds the Opening output gate.
    pub(crate) fn rekey(&self) {
        self.revision.fetch_add(1, Ordering::Release);
    }

    /// The caller holds the Opening output gate.
    pub(crate) fn retire(&self) {
        self.state
            .store(TerminalInterestState::Detached as u8, Ordering::Release);
        self.ended.notify_waiters();
    }

    /// The caller holds the Opening output gate.
    pub(crate) fn supersede(&self) {
        self.state
            .store(TerminalInterestState::Superseded as u8, Ordering::Release);
        self.ended.notify_waiters();
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub(crate) enum TerminalInterestState {
    Live = 0,
    Detached = 1,
    Superseded = 2,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StreamClass {
    Application,
    Terminal,
    Voice,
}
impl StreamClass {
    fn index(self) -> usize {
        match self {
            Self::Application => 0,
            Self::Terminal => 1,
            Self::Voice => 2,
        }
    }
}

struct SessionState {
    bindings: [Option<Arc<EventState>>; 3],
    last_bindings: [Option<Arc<AtomicBool>>; 3],
    inflight: usize,
}
struct Session {
    id: String,
    epoch: Arc<str>,
    opening: Opening,
    identity: Identity,
    authorization: AuthorizationLease,
    active_authorizations: Mutex<Vec<Weak<Mutex<AuthorizationState>>>>,
    state: Mutex<SessionState>,
}

#[derive(Clone)]
pub struct SessionLease(Arc<Session>);
pub(crate) const DEVICE_PRINCIPAL: &str = "device_user";
impl SessionLease {
    pub fn id(&self) -> &str {
        &self.0.id
    }
    pub fn opening(&self) -> &Opening {
        &self.0.opening
    }
    pub fn principal(&self) -> &'static str {
        DEVICE_PRINCIPAL
    }
    pub(crate) fn device_id(&self) -> &str {
        self.0.identity.device_id()
    }
    pub(crate) fn http_account(&self) -> Option<&str> {
        match &self.0.identity {
            Identity::Http(identity) => Some(&identity.account_id),
            Identity::Relay(_) => None,
        }
    }
    pub(crate) fn http_family(&self) -> Option<&str> {
        match &self.0.identity {
            Identity::Http(identity) => Some(&identity.family_id),
            Identity::Relay(_) => None,
        }
    }
    pub fn authorization(&self) -> AuthorizationLease {
        self.0.authorization.clone()
    }
    pub fn is_live(&self) -> bool {
        if !self.opening().is_open() {
            return false;
        }
        let mut any_live = self.0.authorization.is_valid();
        self.prune_active_authorizations(&mut any_live);
        any_live
    }
    fn prune_active_authorizations(&self, any_live: &mut bool) -> usize {
        let mut authorizations = self.0.active_authorizations.lock().unwrap();
        authorizations.retain(|state| {
            let Some(state) = state.upgrade() else {
                return false;
            };
            let live = AuthorizationLease {
                opening: self.opening().clone(),
                state,
            }
            .is_valid();
            *any_live |= live;
            live
        });
        authorizations.len()
    }
    fn capture_authorization(
        &self,
        authorization: &AuthorizationLease,
    ) -> Result<(), SessionError> {
        let mut authorizations = self.0.active_authorizations.lock().unwrap();
        authorizations.retain(|state| {
            let Some(state) = state.upgrade() else {
                return false;
            };
            AuthorizationLease {
                opening: self.opening().clone(),
                state,
            }
            .is_valid()
        });
        if authorizations.len() >= MAX_REQUESTS {
            return Err(SessionError::Full);
        }
        authorizations.push(Arc::downgrade(&authorization.state));
        Ok(())
    }
}

type CleanupHook = Arc<dyn Fn(&SessionLease) + Send + Sync>;
#[cfg(test)]
type AdmissionHook = Arc<dyn Fn() + Send + Sync>;

/// One registry is shared by every transport adapter in the daemon.
pub struct ClientSessions {
    epoch: Arc<str>,
    sessions: Mutex<HashMap<String, SessionLease>>,
    terminal_snapshots: OnceLock<Arc<SnapshotPool>>,
    cleanup_hook: Mutex<Option<CleanupHook>>,
    #[cfg(test)]
    admission_hook: Mutex<Option<AdmissionHook>>,
}

#[derive(Clone, Copy)]
enum ResumeMode {
    Request,
    Renew,
    AfterOutage,
}

impl ClientSessions {
    // Opening-bound mutations use one lock order everywhere: output gate,
    // session state, active authorization state, then the session registry.
    // Transport indexes (including the HTTP map) must never be held while
    // entering this order or while cleanup hooks run.
    pub fn new(epoch: impl Into<Arc<str>>) -> Self {
        Self {
            epoch: epoch.into(),
            sessions: Mutex::new(HashMap::new()),
            terminal_snapshots: OnceLock::new(),
            cleanup_hook: Mutex::new(None),
            #[cfg(test)]
            admission_hook: Mutex::new(None),
        }
    }
    pub(crate) fn terminal_snapshot_pool(&self) -> Arc<SnapshotPool> {
        self.terminal_snapshots.get_or_init(Arc::default).clone()
    }

    pub fn open(&self, caller: VerifiedCaller) -> Result<SessionLease, SessionError> {
        self.reap_expired();
        let authorization = AuthorizationLease {
            opening: caller.opening.clone(),
            state: Arc::new(Mutex::new(AuthorizationState {
                deadline: caller.deadline,
                live: caller.live,
                retired: false,
            })),
        };
        if !authorization.is_valid() {
            return Err(SessionError::Unauthorized);
        }
        let session = SessionLease(Arc::new(Session {
            id: uuid::Uuid::new_v4().to_string(),
            epoch: self.epoch.clone(),
            opening: caller.opening,
            identity: caller.identity,
            authorization,
            active_authorizations: Mutex::new(Vec::new()),
            state: Mutex::new(SessionState {
                bindings: Default::default(),
                last_bindings: Default::default(),
                inflight: 0,
            }),
        }));
        let mut sessions = self.sessions.lock().unwrap();
        if sessions
            .values()
            .any(|existing| existing.opening().is(session.opening()))
        {
            return Err(SessionError::AlreadyOpen);
        }
        sessions.insert(session.id().into(), session.clone());
        Ok(session)
    }
    /// Renewal requires a newly verified proof of the exact HTTP family binding.
    pub fn resume(&self, caller: VerifiedCaller, id: &str) -> Result<SessionLease, SessionError> {
        self.resume_inner(caller, id, ResumeMode::Renew)
            .map(|(session, _)| session)
    }

    pub(crate) fn resume_after_outage(
        &self,
        caller: VerifiedCaller,
        id: &str,
    ) -> Result<SessionLease, SessionError> {
        self.resume_inner(caller, id, ResumeMode::AfterOutage)
            .map(|(session, _)| session)
    }
    pub(crate) fn resume_with_request_authority(
        &self,
        caller: VerifiedCaller,
        id: &str,
    ) -> Result<(SessionLease, RequestAuthorization), SessionError> {
        self.resume_inner(caller, id, ResumeMode::Request)
    }
    fn resume_inner(
        &self,
        caller: VerifiedCaller,
        id: &str,
        mode: ResumeMode,
    ) -> Result<(SessionLease, RequestAuthorization), SessionError> {
        let renew_lifecycle = !matches!(mode, ResumeMode::Request);
        if renew_lifecycle {
            self.reap_expired();
        }
        let session = self
            .sessions
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or(SessionError::Closed)?;
        let _output = session.opening().0.output_gate.lock().unwrap();
        let _state = session.0.state.lock().unwrap();
        if !session.opening().is_open() {
            return Err(SessionError::Closed);
        }
        // Renewal extends only a lifecycle still in force; a request proof
        // that outlives it keeps the session, not the lifecycle, alive.
        let alive = if renew_lifecycle {
            session.0.authorization.is_valid()
        } else {
            session.is_live()
        };
        if !alive {
            return Err(SessionError::Unauthorized);
        }
        if !matches!(caller.identity, Identity::Http(_)) || caller.identity != session.0.identity {
            return Err(SessionError::WrongCaller);
        }
        if caller
            .deadline
            .is_some_and(|deadline| Instant::now() >= deadline)
            || !(caller.live)()
        {
            return Err(SessionError::Unauthorized);
        }
        let request_authorization = AuthorizationLease {
            opening: session.opening().clone(),
            state: Arc::new(Mutex::new(AuthorizationState {
                deadline: caller.deadline,
                live: caller.live.clone(),
                retired: false,
            })),
        };
        if renew_lifecycle {
            session.0.authorization.renew(&request_authorization, mode);
        } else {
            #[cfg(test)]
            if let Some(hook) = self.admission_hook.lock().unwrap().clone() {
                hook();
            }
            session.capture_authorization(&request_authorization)?;
        }
        drop(_state);
        drop(_output);
        Ok((session, RequestAuthorization(request_authorization)))
    }
    pub fn bind_events(
        &self,
        session: &SessionLease,
        class: StreamClass,
        sink: Arc<dyn EventSink>,
    ) -> Result<EventBinding, SessionError> {
        self.replace_events(session, class, None, sink)
    }
    /// Compare against the last allocation, including its closed tombstone.
    pub fn replace_events(
        &self,
        session: &SessionLease,
        class: StreamClass,
        expected: Option<&EventBinding>,
        sink: Arc<dyn EventSink>,
    ) -> Result<EventBinding, SessionError> {
        self.replace_events_if(session, class, expected, sink, || true)
    }

    /// Compare the exact predecessor and check adapter-specific authority under
    /// the same Opening gate before the new binding can carry any output.
    pub(crate) fn replace_events_if(
        &self,
        session: &SessionLease,
        class: StreamClass,
        expected: Option<&EventBinding>,
        sink: Arc<dyn EventSink>,
        authorized: impl FnOnce() -> bool,
    ) -> Result<EventBinding, SessionError> {
        let _output = session.opening().0.output_gate.lock().unwrap();
        let mut state = session.0.state.lock().unwrap();
        Self::authorize(session)?;
        if let Some(expected) = expected {
            if !expected.session.opening().is(session.opening()) || expected.class != class {
                return Err(SessionError::WrongOpening);
            }
        }
        let matches_last = match (&state.last_bindings[class.index()], expected) {
            (None, None) => true,
            (Some(last), Some(expected)) => Arc::ptr_eq(last, &expected.binding.live),
            _ => false,
        };
        if !matches_last {
            return Err(SessionError::StaleBinding);
        }
        if !authorized() {
            return Err(SessionError::Unauthorized);
        }
        // Legacy carrier IDs occupy the low half; application bindings have a
        // disjoint namespace while both output paths coexist during extraction.
        static BINDINGS: AtomicU64 = AtomicU64::new(1);
        let binding = Arc::new(EventState {
            ordinal: BINDINGS.fetch_add(1, Ordering::Relaxed) | (1 << 63),
            live: Arc::new(AtomicBool::new(true)),
            sink,
        });
        if let Some(old) = state.bindings[class.index()].replace(binding.clone()) {
            old.live.store(false, Ordering::SeqCst);
        }
        state.last_bindings[class.index()] = Some(binding.live.clone());
        Ok(EventBinding {
            session: session.clone(),
            class,
            binding,
        })
    }
    pub fn request(
        &self,
        session: &SessionLease,
        sink: Arc<dyn ReplySink>,
        events: Option<&EventBinding>,
    ) -> Result<RequestContext, SessionError> {
        self.request_for_stream_with_authority(
            session,
            StreamClass::Application,
            sink,
            events,
            session.authorization(),
            true,
        )
    }
    pub(crate) fn request_authorized(
        &self,
        session: &SessionLease,
        sink: Arc<dyn ReplySink>,
        events: Option<&EventBinding>,
        authorization: RequestAuthorization,
    ) -> Result<RequestContext, SessionError> {
        self.request_for_stream_with_authority(
            session,
            StreamClass::Application,
            sink,
            events,
            authorization.0,
            false,
        )
    }
    /// Terminal callers must explicitly request the separately bound stream.
    pub fn request_for_stream(
        &self,
        session: &SessionLease,
        class: StreamClass,
        sink: Arc<dyn ReplySink>,
        events: Option<&EventBinding>,
    ) -> Result<RequestContext, SessionError> {
        self.request_for_stream_with_authority(
            session,
            class,
            sink,
            events,
            session.authorization(),
            true,
        )
    }
    /// Bind a per-call proof to the exact terminal stream. The adapter's
    /// proof also fences work already queued when this stream is replaced.
    pub(crate) fn request_terminal(
        &self,
        binding: &EventBinding,
        caller: VerifiedCaller,
        sink: Arc<dyn ReplySink>,
        interest: Option<Arc<TerminalInterest>>,
    ) -> Result<RequestContext, SessionError> {
        let session = &binding.session;
        if caller.identity != session.0.identity || !matches!(caller.identity, Identity::Http(_)) {
            return Err(SessionError::WrongCaller);
        }
        let authorization = AuthorizationLease {
            opening: session.opening().clone(),
            state: Arc::new(Mutex::new(AuthorizationState {
                deadline: caller.deadline,
                live: caller.live,
                retired: false,
            })),
        };
        let mut request = self.request_for_stream_with_authority(
            session,
            StreamClass::Terminal,
            sink,
            Some(binding),
            authorization,
            true,
        )?;
        request.terminal_interest = interest;
        Ok(request)
    }

    fn request_for_stream_with_authority(
        &self,
        session: &SessionLease,
        class: StreamClass,
        sink: Arc<dyn ReplySink>,
        events: Option<&EventBinding>,
        authorization: AuthorizationLease,
        require_session_authorization: bool,
    ) -> Result<RequestContext, SessionError> {
        self.reap_expired();
        let _output = session.opening().0.output_gate.lock().unwrap();
        let mut state = session.0.state.lock().unwrap();
        if !session.opening().is_open() {
            return Err(SessionError::Closed);
        }
        if require_session_authorization && !session.0.authorization.is_valid() {
            return Err(SessionError::Unauthorized);
        }
        if !authorization.opening.is(session.opening()) {
            return Err(SessionError::WrongOpening);
        }
        if !authorization.is_valid() {
            return Err(SessionError::Unauthorized);
        }
        if let Some(events) = events {
            if !events.session.opening().is(session.opening()) {
                return Err(SessionError::WrongOpening);
            }
            if events.class != class {
                return Err(SessionError::WrongStreamClass);
            }
            if !events.binding.live.load(Ordering::SeqCst) {
                return Err(SessionError::Closed);
            }
        }
        if state.inflight >= MAX_REQUESTS {
            return Err(SessionError::Full);
        }
        state.inflight += 1;
        let cancellation = RequestCancellation {
            state: Arc::new(CancellationState {
                cancelled: AtomicBool::new(false),
                notify: Notify::new(),
            }),
            authorization,
        };
        Ok(RequestContext {
            terminal_interest: None,
            read_interest: Arc::new(ReadInterest::default()),
            stream_class: class,
            session: session.clone(),
            reply: ReplyLease {
                session: session.clone(),
                sink,
                cancellation,
                _permit: Arc::new(RequestPermit {
                    session: Arc::downgrade(&session.0),
                }),
            },
            events: events.map(EventBinding::events),
            request_order: next_request_order(),
            intake_time: Instant::now(),
        })
    }
    /// Install a nonblocking handoff for exact application attachment cleanup.
    /// Called once per removed allocation, after all registry/output locks are
    /// released, including expiry first observed by an admission call.
    pub fn set_cleanup_hook(&self, hook: Arc<dyn Fn(&SessionLease) + Send + Sync>) {
        *self.cleanup_hook.lock().unwrap() = Some(hook);
    }
    #[cfg(test)]
    pub(crate) fn set_admission_hook(&self, hook: Option<AdmissionHook>) {
        *self.admission_hook.lock().unwrap() = hook;
    }
    /// Daemon ticks must call this even when no requests arrive. Returned leases
    /// are already closed; retaining them deliberately retains their metadata.
    pub fn reap_expired(&self) -> Vec<SessionLease> {
        let candidates: Vec<_> = self.sessions.lock().unwrap().values().cloned().collect();
        candidates
            .into_iter()
            .filter(|session| !session.is_live() && self.retire_if_inactive(session))
            .collect()
    }
    pub fn close(&self, session: &SessionLease) {
        self.retire(session);
    }
    fn retire(&self, session: &SessionLease) -> bool {
        let output = session.opening().0.output_gate.lock().unwrap();
        let state = session.0.state.lock().unwrap();
        self.retire_locked(session, output, state)
    }
    fn retire_if_inactive(&self, session: &SessionLease) -> bool {
        let output = session.opening().0.output_gate.lock().unwrap();
        let state = session.0.state.lock().unwrap();
        if session.is_live() {
            return false;
        }
        self.retire_locked(session, output, state)
    }
    fn retire_locked(
        &self,
        session: &SessionLease,
        output: std::sync::MutexGuard<'_, ()>,
        mut state: std::sync::MutexGuard<'_, SessionState>,
    ) -> bool {
        session.opening().invalidate_unlocked();
        let bindings = std::mem::take(&mut state.bindings);
        state.last_bindings = Default::default();
        for binding in bindings.iter().flatten() {
            binding.live.store(false, Ordering::SeqCst);
        }
        let mut sessions = self.sessions.lock().unwrap();
        let exact = sessions
            .get(session.id())
            .is_some_and(|current| Arc::ptr_eq(&current.0, &session.0));
        if exact {
            sessions.remove(session.id());
        }
        drop(sessions);
        drop(state);
        drop(output);
        drop(bindings);
        if exact {
            let hook = self.cleanup_hook.lock().unwrap().clone();
            if let Some(hook) = hook {
                hook(session);
            }
        }
        exact
    }
    fn authorize(session: &SessionLease) -> Result<(), SessionError> {
        if !session.opening().is_open() {
            return Err(SessionError::Closed);
        }
        if !session.is_live() {
            return Err(SessionError::Unauthorized);
        }
        Ok(())
    }
}

struct EventState {
    ordinal: u64,
    live: Arc<AtomicBool>,
    sink: Arc<dyn EventSink>,
}

/// Replacing this handle retires only its stream class, never request replies.
#[derive(Clone)]
pub struct EventBinding {
    session: SessionLease,
    class: StreamClass,
    binding: Arc<EventState>,
}
impl EventBinding {
    pub fn events(&self) -> SessionEvents {
        SessionEvents(self.clone())
    }
    pub fn is_live(&self) -> bool {
        self.is_current() && self.session.is_live() && self.binding.sink.is_live()
    }
    pub(crate) fn is_current(&self) -> bool {
        self.binding.live.load(Ordering::SeqCst)
    }
    pub fn close(&self) {
        let _output = self.session.opening().0.output_gate.lock().unwrap();
        let mut state = self.session.0.state.lock().unwrap();
        self.binding.live.store(false, Ordering::SeqCst);
        let slot = &mut state.bindings[self.class.index()];
        if slot
            .as_ref()
            .is_some_and(|binding| Arc::ptr_eq(binding, &self.binding))
        {
            *slot = None;
        }
    }
}

#[derive(Clone)]
pub struct SessionEvents(EventBinding);
impl SessionEvents {
    pub fn session(&self) -> &SessionLease {
        &self.0.session
    }
    pub fn opening(&self) -> &Opening {
        self.session().opening()
    }
    pub fn read_scope(&self) -> (u64, Option<u64>) {
        (self.opening().diagnostic_id(), Some(self.0.binding.ordinal))
    }

    pub fn push(&self, payload: Value) -> Result<(), DeliveryError> {
        self.push_with_interest(payload, None)
    }

    pub(crate) fn push_with_interest(
        &self,
        payload: Value,
        interest: Option<Arc<TerminalInterest>>,
    ) -> Result<(), DeliveryError> {
        self.push_terminal(payload, interest, None)
    }

    pub(crate) fn push_terminal(
        &self,
        payload: Value,
        interest: Option<Arc<TerminalInterest>>,
        snapshot: Option<Arc<TerminalSnapshotReservation>>,
    ) -> Result<(), DeliveryError> {
        let binding = &self.0;
        let live = binding.binding.live.clone();
        let target = match interest {
            Some(interest) => OutputTarget::TerminalEvent(live, interest),
            None => OutputTarget::Event(live),
        };
        let _output = binding.session.opening().0.output_gate.lock().unwrap();
        let mut state = binding.session.0.state.lock().unwrap();
        let fence = OutputFence {
            session: Arc::downgrade(&binding.session.0),
            target,
        };
        fence.check()?;
        let mut encoded = EncodedEvent::new(payload, fence)?;
        encoded.snapshot = snapshot;
        let result = binding.binding.sink.try_send(encoded);
        if matches!(
            result,
            Err(DeliveryError::Full
                | DeliveryError::TooLarge
                | DeliveryError::Closed
                | DeliveryError::InvalidPayload)
        ) {
            binding.binding.live.store(false, Ordering::SeqCst);
            state.bindings[binding.class.index()] = None;
        }
        result
    }
    pub fn is_live(&self) -> bool {
        self.0.is_live()
    }
}

struct CancellationState {
    cancelled: AtomicBool,
    notify: Notify,
}
#[derive(Clone)]
pub struct RequestCancellation {
    state: Arc<CancellationState>,
    authorization: AuthorizationLease,
}
impl RequestCancellation {
    pub fn is_cancelled(&self) -> bool {
        self.state.cancelled.load(Ordering::SeqCst) || !self.authorization.is_valid()
    }
    pub fn cancel(&self) {
        self.state.cancelled.store(true, Ordering::SeqCst);
        self.state.notify.notify_waiters();
    }
    pub async fn cancelled(&self) {
        loop {
            let notified = self.state.notify.notified();
            let closed = self.authorization.opening.0.closed.notified();
            tokio::pin!(notified, closed);
            notified.as_mut().enable();
            closed.as_mut().enable();
            if self.is_cancelled() {
                return;
            }
            let deadline = self.authorization.deadline();
            tokio::select! {
                _ = notified => {},
                _ = closed => {},
                _ = async {
                    match deadline {
                        Some(deadline) => tokio::time::sleep_until(deadline).await,
                        None => std::future::pending().await,
                    }
                } => {},
            }
        }
    }
}

/// Executor-owned request capacity survives cancelled caller interest. The
/// final reply owner releases this only after leaving output/state critical
/// sections; request cancellation itself never releases running work capacity.
struct RequestPermit {
    session: Weak<Session>,
}
impl Drop for RequestPermit {
    fn drop(&mut self) {
        if let Some(session) = self.session.upgrade() {
            session.state.lock().unwrap().inflight -= 1;
        }
    }
}

#[derive(Clone)]
pub struct ReplyLease {
    session: SessionLease,
    sink: Arc<dyn ReplySink>,
    cancellation: RequestCancellation,
    _permit: Arc<RequestPermit>,
}
impl ReplyLease {
    pub fn send(&self, payload: Value) -> Result<(), DeliveryError> {
        let _output = self.session.opening().0.output_gate.lock().unwrap();
        let _state = self.session.0.state.lock().unwrap();
        let fence = OutputFence {
            session: Arc::downgrade(&self.session.0),
            target: OutputTarget::Reply(self.cancellation.clone()),
        };
        fence.check()?;
        self.sink.try_send(EncodedEvent::new(payload, fence)?)
    }
    pub fn is_live(&self) -> bool {
        !self.cancellation.is_cancelled() && self.session.opening().is_open()
    }
}

type ReadInterestCallback = Arc<dyn Fn() -> bool + Send + Sync>;

/// Advisory read interest only: it cannot grant or extend caller authority.
#[derive(Default)]
struct ReadInterest {
    state: Mutex<ReadInterestState>,
}
#[derive(Default)]
struct ReadInterestState {
    restrictions: Vec<ReadInterestCallback>,
    retired: bool,
}
impl ReadInterest {
    fn is_live(&self) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.retired {
            return false;
        }
        if state.restrictions.iter().all(|restriction| restriction()) {
            true
        } else {
            state.retired = true;
            false
        }
    }
}

pub struct RequestContext {
    pub(crate) terminal_interest: Option<Arc<TerminalInterest>>,
    read_interest: Arc<ReadInterest>,
    stream_class: StreamClass,
    session: SessionLease,
    reply: ReplyLease,
    events: Option<SessionEvents>,
    request_order: u64,
    intake_time: Instant,
}
impl RequestContext {
    /// Trusted adapters may only narrow read interest for this exact opening.
    /// Callbacks must be nonblocking and must not reenter this proof state.
    // Restricted adapter seam; production callers arrive in reviewed #909 binding wiring.
    #[allow(dead_code)]
    pub(crate) fn narrow_read_interest(
        self,
        opening: &Opening,
        callback: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> Result<Self, SessionError> {
        if !self.session.opening().is(opening) {
            return Err(SessionError::WrongOpening);
        }
        self.read_interest
            .state
            .lock()
            .unwrap()
            .restrictions
            .push(callback);
        Ok(self)
    }

    /// Capture only read proof state, never a request, reply sink or permit.
    pub(crate) fn read_interest(&self) -> Arc<dyn Fn() -> bool + Send + Sync> {
        let interest = self.read_interest.clone();
        Arc::new(move || interest.is_live())
    }

    pub fn stream_class(&self) -> StreamClass {
        self.stream_class
    }
    pub fn session(&self) -> &SessionLease {
        &self.session
    }
    pub fn authorization(&self) -> AuthorizationLease {
        self.reply.cancellation.authorization.clone()
    }
    pub fn reply(&self) -> ReplyLease {
        self.reply.clone()
    }
    pub fn events(&self) -> Option<SessionEvents> {
        self.events.clone()
    }
    pub fn request_order(&self) -> u64 {
        self.request_order
    }
    pub fn intake_time(&self) -> Instant {
        self.intake_time
    }
    pub fn cancellation(&self) -> RequestCancellation {
        self.reply.cancellation.clone()
    }
    pub fn is_live(&self) -> bool {
        self.reply.is_live()
    }
    pub async fn cancelled(&self) {
        self.reply.cancellation.cancelled().await
    }
}
impl Drop for RequestContext {
    fn drop(&mut self) {
        self.reply.cancellation.cancel();
    }
}

#[derive(Clone)]
pub(crate) struct OutputFence {
    session: Weak<Session>,
    target: OutputTarget,
}
#[derive(Clone)]
enum OutputTarget {
    Event(Arc<AtomicBool>),
    TerminalEvent(Arc<AtomicBool>, Arc<TerminalInterest>),
    Reply(RequestCancellation),
}
impl OutputFence {
    /// A pane failure retires the interest at enqueue, but its final control
    /// still belongs to this exact event binding.
    pub(crate) fn terminal_failure(mut self) -> Self {
        if let OutputTarget::TerminalEvent(live, _) = self.target {
            self.target = OutputTarget::Event(live);
        }
        self
    }

    /// Caller holds the session output gate during the synchronous enqueue.
    pub(crate) fn check(&self) -> Result<(), DeliveryError> {
        let session = self.session.upgrade().ok_or(DeliveryError::Closed)?;
        let live = match &self.target {
            OutputTarget::Event(live) => live.load(Ordering::SeqCst),
            OutputTarget::TerminalEvent(live, interest) => {
                live.load(Ordering::SeqCst) && interest.is_live()
            }
            OutputTarget::Reply(cancellation) => !cancellation.is_cancelled(),
        };
        if !live || !session.opening.is_open() {
            return Err(DeliveryError::Closed);
        }
        if !matches!(self.target, OutputTarget::Reply(_)) && !session.authorization.is_valid() {
            return Err(DeliveryError::Unauthorized);
        }
        Ok(())
    }
    pub(crate) fn deadline(&self) -> Option<Instant> {
        match &self.target {
            OutputTarget::Reply(request) => request.authorization.deadline(),
            _ => None,
        }
    }
    pub(crate) fn is_live(&self) -> bool {
        let Some(session) = self.session.upgrade() else {
            return false;
        };
        let _output = session.opening.0.output_gate.lock().unwrap();
        let _state = session.state.lock().unwrap();
        self.check().is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::AtomicUsize;
    use std::time::Duration;

    #[derive(Default)]
    struct Sink(Mutex<Vec<EncodedEvent>>);
    impl EventSink for Sink {
        fn try_send(&self, event: EncodedEvent) -> Result<(), DeliveryError> {
            self.0.lock().unwrap().push(event);
            Ok(())
        }
    }
    impl ReplySink for Sink {
        fn try_send(&self, event: EncodedEvent) -> Result<(), DeliveryError> {
            EventSink::try_send(self, event)
        }
    }

    fn identity() -> HttpIdentity {
        HttpIdentity {
            issuer: "issuer".into(),
            account_id: "owner".into(),
            device_id: "device".into(),
            family_id: "family".into(),
            origin: "https://device.example".into(),
            endpoint_epoch: "endpoint-1".into(),
            authorization_epoch: 1,
        }
    }
    fn caller() -> VerifiedCaller {
        VerifiedCaller::verified_http(
            identity(),
            Instant::now() + Duration::from_secs(20),
            Arc::new(|| true),
        )
    }

    #[test]
    fn replaced_application_stream_does_not_retire_terminal_or_independent_reply() {
        let sessions = ClientSessions::new("epoch");
        let session = sessions.open(caller()).unwrap();
        let old_sink = Arc::new(Sink::default());
        let old = sessions
            .bind_events(&session, StreamClass::Application, old_sink.clone())
            .unwrap();
        let term = sessions
            .bind_events(&session, StreamClass::Terminal, Arc::new(Sink::default()))
            .unwrap();
        let reply_sink = Arc::new(Sink::default());
        let request = sessions
            .request(&session, reply_sink.clone(), Some(&old))
            .unwrap();
        let fresh = sessions
            .replace_events(
                &session,
                StreamClass::Application,
                Some(&old),
                Arc::new(Sink::default()),
            )
            .unwrap();
        assert_eq!(
            old.events().push(json!({"type":"old"})),
            Err(DeliveryError::Closed)
        );
        old.close();
        fresh.events().push(json!({"type":"fresh"})).unwrap();
        term.events().push(json!({"type":"terminal"})).unwrap();
        request
            .reply()
            .send(json!({"ok":true,"bridge_epoch":"spoof"}))
            .unwrap();
        assert_eq!(
            reply_sink.0.lock().unwrap()[0].payload()["bridge_epoch"],
            "epoch"
        );
        assert!(old_sink.0.lock().unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn deadline_and_shared_revocation_fence_admission_and_output() {
        let live = Arc::new(AtomicBool::new(true));
        let captured = live.clone();
        let caller = VerifiedCaller::verified_http(
            identity(),
            Instant::now() + Duration::from_secs(20),
            Arc::new(move || captured.load(Ordering::SeqCst)),
        );
        let sessions = ClientSessions::new("epoch");
        let session = sessions.open(caller).unwrap();
        let request = sessions
            .request(&session, Arc::new(Sink::default()), None)
            .unwrap();
        live.store(false, Ordering::SeqCst);
        assert!(!request.is_live());
        assert_eq!(
            request.reply().send(json!({"ok":true})),
            Err(DeliveryError::Closed)
        );
        assert!(matches!(
            sessions.request(&session, Arc::new(Sink::default()), None),
            Err(SessionError::Closed)
        ));
        let other = sessions.open(super::tests::caller()).unwrap();
        tokio::time::advance(Duration::from_secs(21)).await;
        assert!(!other.authorization().is_valid());
        assert!(matches!(
            sessions.resume(super::tests::caller(), other.id()),
            Err(SessionError::Closed)
        ));
    }

    #[test]
    fn renewal_requires_every_binding_field_and_preserves_principal() {
        let sessions = ClientSessions::new("epoch");
        let session = sessions.open(caller()).unwrap();
        let mut changes: Vec<HttpIdentity> = Vec::new();
        for field in 0..8 {
            let mut changed = identity();
            match field {
                0 => changed.issuer.push('x'),
                1 => changed.account_id.push('x'),
                2 => changed.device_id.push('x'),
                3 => changed.family_id.push('x'),
                4 => changed.origin.push('x'),
                5 => changed.endpoint_epoch.push('x'),
                6 => changed.authorization_epoch += 1,
                _ => changed.account_id.clear(),
            }
            changes.push(changed);
        }
        for changed in changes {
            let different = VerifiedCaller::verified_http(
                changed,
                Instant::now() + Duration::from_secs(25),
                Arc::new(|| true),
            );
            assert!(matches!(
                sessions.resume(different, session.id()),
                Err(SessionError::WrongCaller)
            ));
        }
        let renewed = sessions.resume(caller(), session.id()).unwrap();
        assert!(session.opening().is(renewed.opening()));
        assert_eq!(renewed.principal(), "device_user");
        sessions.close(&session);
        assert!(matches!(
            sessions.resume(caller(), session.id()),
            Err(SessionError::Closed)
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn explicit_renewal_before_expiry_survives_the_original_idle_deadline() {
        let sessions = ClientSessions::new("epoch");
        let session = sessions
            .open(VerifiedCaller::verified_http(
                identity(),
                Instant::now() + Duration::from_secs(2),
                Arc::new(|| true),
            ))
            .unwrap();
        tokio::time::advance(Duration::from_secs(1)).await;
        sessions
            .resume(
                VerifiedCaller::verified_http(
                    identity(),
                    Instant::now() + Duration::from_secs(20),
                    Arc::new(|| true),
                ),
                session.id(),
            )
            .unwrap();
        tokio::time::advance(Duration::from_secs(2)).await;
        assert!(sessions.reap_expired().is_empty());
        assert!(session.is_live());
        sessions.close(&session);
        assert!(matches!(
            sessions.resume(caller(), session.id()),
            Err(SessionError::Closed)
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn a_renewal_after_the_lifecycle_expires_cannot_revive_it() {
        let grant = || {
            VerifiedCaller::verified_http(
                identity(),
                Instant::now() + Duration::from_secs(30),
                Arc::new(|| true),
            )
        };
        let sessions = ClientSessions::new("epoch");
        let session = sessions.open(grant()).unwrap();
        tokio::time::advance(Duration::from_secs(25)).await;
        let (_, in_flight) = sessions
            .resume_with_request_authority(grant(), session.id())
            .unwrap();
        tokio::time::advance(Duration::from_secs(6)).await;
        assert!(!session.authorization().is_valid());

        assert!(matches!(
            sessions.resume(grant(), session.id()),
            Err(SessionError::Unauthorized)
        ));
        assert!(
            !session.authorization().is_valid(),
            "an expired lifecycle stays retired while a request outlives it"
        );
        drop(in_flight);
    }

    #[tokio::test(start_paused = true)]
    async fn renewals_completing_out_of_order_keep_the_later_deadline() {
        let sessions = ClientSessions::new("epoch");
        let session = sessions.open(caller()).unwrap();
        let later = Instant::now() + Duration::from_secs(40);
        let earlier = Instant::now() + Duration::from_secs(25);
        for deadline in [later, earlier] {
            sessions
                .resume(
                    VerifiedCaller::verified_http(identity(), deadline, Arc::new(|| true)),
                    session.id(),
                )
                .unwrap();
        }

        assert_eq!(session.authorization().deadline(), Some(later));
    }

    #[tokio::test(start_paused = true)]
    async fn expiry_retirement_rechecks_liveness_after_a_stale_observation() {
        let sessions = ClientSessions::new("epoch");
        let session = sessions
            .open(VerifiedCaller::verified_http(
                identity(),
                Instant::now() + Duration::from_secs(1),
                Arc::new(|| true),
            ))
            .unwrap();
        tokio::time::advance(Duration::from_secs(2)).await;
        assert!(!session.is_live(), "reaper observes the old proof expired");

        {
            let _output = session.opening().0.output_gate.lock().unwrap();
            let _state = session.0.state.lock().unwrap();
            let mut lifecycle = session.0.authorization.state.lock().unwrap();
            lifecycle.deadline = Some(Instant::now() + Duration::from_secs(20));
            lifecycle.live = Arc::new(|| true);
            lifecycle.retired = false;
        }

        assert!(
            !sessions.retire_if_inactive(&session),
            "stale expiry observation cannot retire the renewed opening"
        );
        assert!(session.is_live());
        assert!(session.opening().is_open());
    }

    #[tokio::test(start_paused = true)]
    async fn fresh_request_cannot_revive_an_opening_after_every_prior_proof_expires() {
        let sessions = ClientSessions::new("epoch");
        let session = sessions
            .open(VerifiedCaller::verified_http(
                identity(),
                Instant::now() + Duration::from_secs(1),
                Arc::new(|| true),
            ))
            .unwrap();
        tokio::time::advance(Duration::from_secs(2)).await;
        assert!(matches!(
            sessions.resume_with_request_authority(caller(), session.id()),
            Err(SessionError::Unauthorized)
        ));
        assert!(sessions
            .reap_expired()
            .iter()
            .any(|ended| ended.opening().is(session.opening())));
    }

    #[test]
    fn pre_dispatch_authorization_captures_are_bounded_and_pruned() {
        let sessions = ClientSessions::new("epoch");
        let session = sessions.open(caller()).unwrap();
        let mut retained = Vec::new();
        for _ in 0..MAX_REQUESTS {
            retained.push(
                sessions
                    .resume_with_request_authority(caller(), session.id())
                    .unwrap()
                    .1,
            );
        }
        assert!(matches!(
            sessions.resume_with_request_authority(caller(), session.id()),
            Err(SessionError::Full)
        ));
        drop(retained);
        for _ in 0..MAX_REQUESTS * 2 {
            drop(
                sessions
                    .resume_with_request_authority(caller(), session.id())
                    .unwrap(),
            );
        }
    }

    #[tokio::test]
    async fn shared_request_limit_drop_cancellation_and_foreign_binding() {
        let sessions = ClientSessions::new("epoch");
        let session = sessions.open(caller()).unwrap();
        let other = sessions.open(caller()).unwrap();
        let foreign = sessions
            .bind_events(&other, StreamClass::Application, Arc::new(Sink::default()))
            .unwrap();
        assert!(matches!(
            sessions.request(&session, Arc::new(Sink::default()), Some(&foreign)),
            Err(SessionError::WrongOpening)
        ));
        let mut requests = Vec::new();
        for _ in 0..32 {
            requests.push(
                sessions
                    .request(&session, Arc::new(Sink::default()), None)
                    .unwrap(),
            );
        }
        assert!(matches!(
            sessions.request(&session, Arc::new(Sink::default()), None),
            Err(SessionError::Full)
        ));
        let request = requests.pop().unwrap();
        let reply = request.reply();
        let cancellation = request.cancellation();
        drop(request);
        cancellation.cancelled().await;
        assert_eq!(reply.send(json!({"ok":true})), Err(DeliveryError::Closed));
        drop(reply);
        assert!(sessions
            .request(&session, Arc::new(Sink::default()), None)
            .is_ok());
    }

    #[test]
    fn close_is_exact_and_relay_authority_does_not_expire() {
        let sessions = ClientSessions::new("epoch");
        let opening = Opening::new();
        let relay = sessions
            .open(VerifiedCaller::verified_relay("device", opening.clone()))
            .unwrap();
        assert!(opening.is(relay.opening()));
        assert_eq!(relay.principal(), "device_user");
        let event = sessions
            .bind_events(&relay, StreamClass::Application, Arc::new(Sink::default()))
            .unwrap();
        sessions.close(&relay);
        assert!(!opening.is_open());
        assert_eq!(
            event.events().push(json!({"type":"event"})),
            Err(DeliveryError::Closed)
        );
        let fresh = sessions
            .open(VerifiedCaller::verified_relay("device", Opening::new()))
            .unwrap();
        sessions.close(&relay);
        assert!(fresh.is_live());
    }

    struct FullSink(AtomicUsize);
    impl EventSink for FullSink {
        fn try_send(&self, _: EncodedEvent) -> Result<(), DeliveryError> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Err(DeliveryError::Full)
        }
    }
    #[test]
    fn overflow_retires_only_exact_event_binding() {
        let sessions = ClientSessions::new("epoch");
        let session = sessions.open(caller()).unwrap();
        let sink = Arc::new(FullSink(AtomicUsize::new(0)));
        let binding = sessions
            .bind_events(&session, StreamClass::Application, sink.clone())
            .unwrap();
        assert_eq!(
            binding.events().push(json!({"type":"event"})),
            Err(DeliveryError::Full)
        );
        assert_eq!(
            binding.events().push(json!({"type":"event"})),
            Err(DeliveryError::Closed)
        );
        assert_eq!(sink.0.load(Ordering::SeqCst), 1);
        assert!(session.is_live());
    }
    struct RefusingSink;
    impl EventSink for RefusingSink {
        fn try_send(&self, _: EncodedEvent) -> Result<(), DeliveryError> {
            Err(DeliveryError::InvalidPayload)
        }
    }
    #[test]
    fn a_sink_that_refuses_a_payload_retires_its_binding() {
        let sessions = ClientSessions::new("epoch");
        let session = sessions.open(caller()).unwrap();
        let binding = sessions
            .bind_events(&session, StreamClass::Application, Arc::new(RefusingSink))
            .unwrap();
        assert_eq!(
            binding.events().push(json!({"type":"event"})),
            Err(DeliveryError::InvalidPayload)
        );
        assert!(!binding.events().is_live(), "its stream has already ended");
        assert!(session.is_live());
    }
    #[test]
    fn one_opening_cannot_allocate_two_independent_admission_budgets() {
        let sessions = ClientSessions::new("epoch");
        let opening = Opening::new();
        let first = sessions
            .open(VerifiedCaller::verified_relay("device", opening.clone()))
            .unwrap();
        let duplicate = sessions.open(VerifiedCaller::verified_relay("device", opening));
        assert!(matches!(duplicate, Err(SessionError::AlreadyOpen)));
        assert!(first.is_live());
    }

    #[tokio::test(start_paused = true)]
    async fn expiry_and_opening_close_wake_queued_request_waiters() {
        let sessions = ClientSessions::new("epoch");
        let session = sessions.open(caller()).unwrap();
        let request = sessions
            .request(&session, Arc::new(Sink::default()), None)
            .unwrap();
        let cancellation = request.cancellation();
        tokio::time::advance(Duration::from_secs(21)).await;
        cancellation.cancelled().await;
        assert!(!request.is_live());
        let other = sessions.open(caller()).unwrap();
        let request = sessions
            .request(&other, Arc::new(Sink::default()), None)
            .unwrap();
        let cancellation = request.cancellation();
        sessions.close(&other);
        cancellation.cancelled().await;
    }

    #[test]
    fn queued_payloads_are_fenced_at_adapter_write_and_released_without_cycles() {
        let sessions = ClientSessions::new("epoch");
        let session = sessions.open(caller()).unwrap();
        let weak_session = Arc::downgrade(&session.0);
        let sink = Arc::new(Sink::default());
        let binding = sessions
            .bind_events(&session, StreamClass::Application, sink.clone())
            .unwrap();
        binding.events().push(json!({"type":"update"})).unwrap();
        assert!(sink.0.lock().unwrap()[0].is_live());
        sessions.close(&session);
        assert!(!sink.0.lock().unwrap()[0].is_live());
        drop(binding);
        drop(session);
        assert!(weak_session.upgrade().is_none());
    }

    #[test]
    fn event_replacement_requires_last_allocation_even_after_close_or_overflow() {
        let sessions = ClientSessions::new("epoch");
        let session = sessions.open(caller()).unwrap();
        let first = sessions
            .bind_events(
                &session,
                StreamClass::Application,
                Arc::new(Sink::default()),
            )
            .unwrap();
        assert!(matches!(
            sessions.bind_events(
                &session,
                StreamClass::Application,
                Arc::new(Sink::default())
            ),
            Err(SessionError::StaleBinding)
        ));
        first.close();
        assert!(matches!(
            sessions.bind_events(
                &session,
                StreamClass::Application,
                Arc::new(Sink::default())
            ),
            Err(SessionError::StaleBinding)
        ));
        let second = sessions
            .replace_events(
                &session,
                StreamClass::Application,
                Some(&first),
                Arc::new(FullSink(AtomicUsize::new(0))),
            )
            .unwrap();
        assert_eq!(
            second.events().push(json!({"type":"event"})),
            Err(DeliveryError::Full)
        );
        assert!(matches!(
            sessions.replace_events(
                &session,
                StreamClass::Application,
                Some(&first),
                Arc::new(Sink::default())
            ),
            Err(SessionError::StaleBinding)
        ));
        let third = sessions
            .replace_events(
                &session,
                StreamClass::Application,
                Some(&second),
                Arc::new(Sink::default()),
            )
            .unwrap();
        second.close();
        third.events().push(json!({"type":"current"})).unwrap();
    }
    #[test]
    fn event_scope_and_legacy_output_gate_preserve_exact_opening_identity() {
        let sessions = ClientSessions::new("epoch");
        let session = sessions.open(caller()).unwrap();
        let app = sessions
            .bind_events(
                &session,
                StreamClass::Application,
                Arc::new(Sink::default()),
            )
            .unwrap();
        let events = app.events();
        assert!(events.opening().is(session.opening()));
        assert_eq!(events.session().id(), session.id());
        let (opening, binding) = events.read_scope();
        assert_eq!(opening, session.opening().diagnostic_id());
        assert!(binding.unwrap() & (1 << 63) != 0);
        assert_eq!(session.opening().while_open(|| 7), Some(7));
        let fresh = sessions
            .replace_events(
                &session,
                StreamClass::Application,
                Some(&app),
                Arc::new(Sink::default()),
            )
            .unwrap();
        assert_ne!(events.read_scope(), fresh.events().read_scope());
        session.opening().invalidate();
        assert_eq!(session.opening().while_open(|| 9), None);
    }
    #[tokio::test(start_paused = true)]
    async fn admission_reaps_expired_openings_without_retaining_cleanup_objects() {
        let sessions = ClientSessions::new("epoch");
        let cleanups = Arc::new(AtomicUsize::new(0));
        let count = cleanups.clone();
        sessions.set_cleanup_hook(Arc::new(move |_| {
            count.fetch_add(1, Ordering::SeqCst);
        }));
        let mut previous: Option<Weak<Session>> = None;
        for _ in 0..64 {
            let session = sessions.open(caller()).unwrap();
            assert_eq!(sessions.sessions.lock().unwrap().len(), 1);
            if let Some(previous) = previous.take() {
                assert!(previous.upgrade().is_none());
            }
            previous = Some(Arc::downgrade(&session.0));
            drop(session);
            tokio::time::advance(Duration::from_secs(21)).await;
        }
        let ended = sessions.reap_expired();
        assert_eq!(ended.len(), 1);
        assert!(!ended[0].opening().is_open());
        drop(ended);
        assert!(previous.unwrap().upgrade().is_none());
        assert_eq!(cleanups.load(Ordering::SeqCst), 64);
        assert!(sessions.reap_expired().is_empty());
        assert!(sessions.sessions.lock().unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn automatic_reaping_before_open_resume_and_request_releases_sinks_and_waiters() {
        let sessions = ClientSessions::new("epoch");
        let expired = sessions.open(caller()).unwrap();
        let sink = Arc::new(Sink::default());
        let weak_sink = Arc::downgrade(&sink);
        let binding = sessions
            .bind_events(&expired, StreamClass::Application, sink.clone())
            .unwrap();
        drop(binding);
        drop(sink);
        let waiting = sessions
            .request(&expired, Arc::new(Sink::default()), None)
            .unwrap();
        tokio::time::advance(Duration::from_secs(21)).await;
        let live = sessions.open(caller()).unwrap();
        waiting.cancelled().await;
        assert!(weak_sink.upgrade().is_none());
        assert_eq!(sessions.sessions.lock().unwrap().len(), 1);
        tokio::time::advance(Duration::from_secs(21)).await;
        assert!(sessions.resume(caller(), live.id()).is_err());
        assert!(sessions.sessions.lock().unwrap().is_empty());
        let expired = sessions.open(caller()).unwrap();
        tokio::time::advance(Duration::from_secs(21)).await;
        assert!(sessions
            .request(&expired, Arc::new(Sink::default()), None)
            .is_err());
        assert!(sessions.sessions.lock().unwrap().is_empty());
    }

    #[test]
    fn revocation_cleanup_is_exact_once_and_runs_after_all_output_and_registry_locks() {
        let sessions = Arc::new(ClientSessions::new("epoch"));
        let weak_registry = Arc::downgrade(&sessions);
        let cleanups = Arc::new(AtomicUsize::new(0));
        let count = cleanups.clone();
        sessions.set_cleanup_hook(Arc::new(move |session| {
            assert!(session.opening().0.output_gate.try_lock().is_ok());
            assert!(session.0.state.try_lock().is_ok());
            assert!(weak_registry.upgrade().unwrap().sessions.try_lock().is_ok());
            count.fetch_add(1, Ordering::SeqCst);
        }));
        let live = Arc::new(AtomicBool::new(true));
        let checked = live.clone();
        let proof = VerifiedCaller::verified_http(
            identity(),
            Instant::now() + Duration::from_secs(20),
            Arc::new(move || checked.load(Ordering::SeqCst)),
        );
        let expired = sessions.open(proof).unwrap();
        let current = sessions.open(caller()).unwrap();
        live.store(false, Ordering::SeqCst);
        let ended = sessions.reap_expired();
        assert_eq!(ended.len(), 1);
        assert!(ended[0].opening().is(expired.opening()));
        sessions.close(&expired);
        assert!(sessions.reap_expired().is_empty());
        assert_eq!(cleanups.load(Ordering::SeqCst), 1);
        assert!(current.is_live());
    }

    #[test]
    fn stale_cleanup_cannot_remove_a_new_allocation_using_the_same_locator() {
        let sessions = ClientSessions::new("epoch");
        let old = sessions.open(caller()).unwrap();
        let mut current = sessions.open(caller()).unwrap();
        sessions.sessions.lock().unwrap().remove(old.id());
        sessions.sessions.lock().unwrap().remove(current.id());
        Arc::get_mut(&mut current.0).unwrap().id = old.id().to_string();
        sessions
            .sessions
            .lock()
            .unwrap()
            .insert(current.id().to_string(), current.clone());
        sessions.close(&old);
        let resumed = sessions.resume(caller(), current.id()).unwrap();
        assert!(resumed.opening().is(current.opening()));
        assert!(current.is_live());
    }

    #[test]
    fn application_request_cannot_inherit_terminal_events_without_explicit_stream_class() {
        let sessions = ClientSessions::new("epoch");
        let session = sessions.open(caller()).unwrap();
        let terminal = sessions
            .bind_events(&session, StreamClass::Terminal, Arc::new(Sink::default()))
            .unwrap();
        assert!(matches!(
            sessions.request(&session, Arc::new(Sink::default()), Some(&terminal)),
            Err(SessionError::WrongStreamClass)
        ));
        let request = sessions
            .request_for_stream(
                &session,
                StreamClass::Terminal,
                Arc::new(Sink::default()),
                Some(&terminal),
            )
            .unwrap();
        assert_eq!(request.stream_class(), StreamClass::Terminal);
    }
    #[test]
    fn cancelled_request_retains_inflight_slot_until_worker_reply_lease_is_released() {
        let sessions = ClientSessions::new("epoch");
        let session = sessions.open(caller()).unwrap();
        let request = sessions
            .request(&session, Arc::new(Sink::default()), None)
            .unwrap();
        let worker_reply = request.reply();
        drop(request);
        assert!(
            !worker_reply.is_live(),
            "request drop must cancel delivery immediately"
        );
        let mut remaining = Vec::new();
        for _ in 0..31 {
            remaining.push(
                sessions
                    .request(&session, Arc::new(Sink::default()), None)
                    .unwrap(),
            );
        }
        assert!(matches!(
            sessions.request(&session, Arc::new(Sink::default()), None),
            Err(SessionError::Full)
        ));
        drop(worker_reply);
        let recovered = sessions
            .request(&session, Arc::new(Sink::default()), None)
            .unwrap();
        assert!(recovered.is_live());
    }
    #[test]
    fn read_interest_defaults_true_and_retains_no_request_or_sink_resources() {
        let sessions = ClientSessions::new("epoch");
        let session = sessions.open(caller()).unwrap();
        let sink = Arc::new(Sink::default());
        let weak_sink = Arc::downgrade(&sink);
        let request = sessions.request(&session, sink.clone(), None).unwrap();
        drop(sink);
        let interest = request.read_interest();
        assert!(interest());
        drop(request);
        assert!(weak_sink.upgrade().is_none());
        assert!(
            interest(),
            "read proof is separate from request cancellation"
        );
        let mut replacements = Vec::new();
        for _ in 0..32 {
            replacements.push(
                sessions
                    .request(&session, Arc::new(Sink::default()), None)
                    .unwrap(),
            );
        }
    }

    #[test]
    fn read_interest_narrowing_conjoins_and_false_observation_cannot_revive() {
        let sessions = ClientSessions::new("epoch");
        let session = sessions.open(caller()).unwrap();
        let request = sessions
            .request(&session, Arc::new(Sink::default()), None)
            .unwrap();
        let captured_before_narrowing = request.read_interest();
        let first = Arc::new(AtomicBool::new(true));
        let checked_first = first.clone();
        let request = request
            .narrow_read_interest(
                session.opening(),
                Arc::new(move || checked_first.load(Ordering::SeqCst)),
            )
            .unwrap();
        let second = Arc::new(AtomicBool::new(true));
        let checked_second = second.clone();
        let request = request
            .narrow_read_interest(
                session.opening(),
                Arc::new(move || checked_second.load(Ordering::SeqCst)),
            )
            .unwrap();
        assert!(captured_before_narrowing());
        first.store(false, Ordering::SeqCst);
        assert!(
            !captured_before_narrowing(),
            "second restriction must not replace first"
        );
        first.store(true, Ordering::SeqCst);
        let request = request
            .narrow_read_interest(session.opening(), Arc::new(|| true))
            .unwrap();
        assert!(!request.read_interest()(), "retired proof cannot revive");
        assert!(
            request.is_live(),
            "read retirement must not revoke caller/reply authority"
        );
        request.reply().send(json!({"ok":true})).unwrap();
    }

    #[test]
    fn read_interest_rejects_a_different_opening_without_evaluating_its_callback() {
        let sessions = ClientSessions::new("epoch");
        let session = sessions.open(caller()).unwrap();
        let other = sessions.open(caller()).unwrap();
        let request = sessions
            .request(&session, Arc::new(Sink::default()), None)
            .unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let observed = calls.clone();
        assert!(matches!(
            request.narrow_read_interest(
                other.opening(),
                Arc::new(move || {
                    observed.fetch_add(1, Ordering::SeqCst);
                    true
                })
            ),
            Err(SessionError::WrongOpening)
        ));
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }
}
