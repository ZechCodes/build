//! One-use credentials and exact Voice bindings for the HTTPS Opening.

use std::{
    collections::HashMap,
    future::Future,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, Weak,
    },
    time::Duration,
};

use aws_lc_rs::rand::{SecureRandom, SystemRandom};
use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures_util::StreamExt;
use serde::{Deserialize, Deserializer};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::{
    sync::{Notify, OwnedSemaphorePermit, Semaphore},
    time::Instant,
};
use tokio_tungstenite::tungstenite::protocol::{frame::coding::CloseCode, CloseFrame};

use super::{
    auth_refusal, bearer, body_refusal, grant_expiry, refusal, require_voice_scope,
    resource_opening, resource_session_id, HttpResult, HttpState, ResourceOpening,
    VerifiedAuthority,
};
use crate::{
    execution::session::{
        AuthorizationLease, DeliveryError, EncodedEvent, EventBinding, EventSink, HttpIdentity,
        SessionLease, StreamClass,
    },
    http::{
        listener::{
            terminal_upgrade::{Handshake, TerminalSocket, TerminalUpgrade},
            OutputAuthority,
        },
        policy::{self, SocketOrigin},
    },
    voice::{
        ToolDefinitions, VoiceDestination, VoiceRefusal, VoiceSelection, VoiceService,
        TOOL_REQUEST_BYTES,
    },
};

pub(super) const TICKET_PATH: &str = "/v1/voice-tickets";
pub(super) use crate::http::listener::terminal_upgrade::VOICE_PATH;
const MAX_AGE: Duration = Duration::from_secs(15);
const HANDOFF_WAIT: Duration = Duration::from_secs(2);
const GOODBYE_WAIT: Duration = Duration::from_secs(1);
const TAKEN_OVER_CLOSE: u16 = 4001;
const MAX_PENDING: usize = 128;
const MAX_FAMILY_PENDING: usize = 8;
const ISSUE_INTERVAL: Duration = Duration::from_secs(1);
const ISSUE_BURST: u32 = 8;
const TICKET_BYTES: usize = 32;
const REQUEST_BYTES: usize = TOOL_REQUEST_BYTES;
type DigestBytes = [u8; TICKET_BYTES];

pub(super) struct VoiceTickets {
    registry: Mutex<Registry>,
    sockets: Arc<Semaphore>,
}

impl Default for VoiceTickets {
    fn default() -> Self {
        Self {
            registry: Mutex::default(),
            sockets: Arc::new(Semaphore::new(crate::http::limits::MAX_VOICE_SOCKETS)),
        }
    }
}

#[derive(Default)]
struct Registry {
    pending: HashMap<DigestBytes, PendingTicket>,
    last: HashMap<String, LastBinding>,
    active: Weak<VoiceAdmission>,
    handoff: Option<DigestBytes>,
    full_at: HashMap<String, Instant>,
}

struct LastBinding {
    binding: EventBinding,
    proof: Weak<VoiceProof>,
}

struct PendingTicket {
    authority: VerifiedAuthority,
    session: SessionLease,
    generation: String,
    origin: String,
    expires: Instant,
    predecessor: Option<EventBinding>,
    mint_live: Arc<AtomicBool>,
    tools: ToolDefinitions,
    selection: VoiceSelection,
    local_debug: bool,
    kind: TicketKind,
}

#[derive(Clone)]
enum TicketKind {
    Start,
    Offer(Weak<VoiceAdmission>),
    Handoff { retire_previous: bool },
}

impl PendingTicket {
    fn is_live(&self, now: Instant) -> bool {
        now < self.expires && self.session.authorization().is_valid() && self.authority.is_live()
    }

    fn belongs_to(&self, request: &Self) -> bool {
        self.session.opening().is(request.session.opening())
            && self.generation == request.generation
            && self.origin == request.origin
            && self.authority.same_credential(&request.authority)
            && self.selection.same_generation(&request.selection)
            && self.local_debug == request.local_debug
    }
}

impl Drop for PendingTicket {
    fn drop(&mut self) {
        self.mint_live.store(false, Ordering::Release);
    }
}

impl Registry {
    fn reap(&mut self, now: Instant) {
        self.pending.retain(|_, ticket| ticket.is_live(now));
        self.full_at.retain(|_, full_at| *full_at > now);
        if self
            .handoff
            .is_some_and(|digest| !self.pending.contains_key(&digest))
        {
            self.handoff = None;
        }
    }

    fn issue(&mut self, mut ticket: PendingTicket, now: Instant) -> HttpResult<IssuedTicket> {
        self.reap(now);
        let family = &ticket.authority.identity.family_id;
        let previous = self.pending.iter().find_map(|(digest, pending)| {
            pending
                .session
                .opening()
                .is(ticket.session.opening())
                .then_some(*digest)
        });
        let pending_family = self
            .pending
            .values()
            .filter(|pending| pending.authority.identity.family_id == *family)
            .count();
        if previous.is_none()
            && (pending_family >= MAX_FAMILY_PENDING || self.pending.len() >= MAX_PENDING)
        {
            return Err(overloaded());
        }
        self.charge_issue(family, now)?;
        let mut raw = [0; TICKET_BYTES];
        SystemRandom::new()
            .fill(&mut raw)
            .map_err(|_| refusal(StatusCode::SERVICE_UNAVAILABLE, "unavailable"))?;
        let digest = Sha256::digest(raw).into();
        if self.pending.contains_key(&digest) {
            return Err(refusal(StatusCode::SERVICE_UNAVAILABLE, "unavailable").into());
        }
        if let Some(previous) = previous {
            self.pending.remove(&previous);
        }
        ticket.predecessor = self
            .last
            .get(ticket.session.id())
            .map(|last| last.binding.clone());
        let issued = IssuedTicket {
            token: URL_SAFE_NO_PAD.encode(raw),
            digest,
            expires: ticket.expires,
            live: ticket.mint_live.clone(),
            kind: ticket.kind.clone(),
            selection: ticket.selection.clone(),
        };
        self.pending.insert(digest, ticket);
        Ok(issued)
    }

    fn charge_issue(&mut self, family: &str, now: Instant) -> HttpResult<()> {
        let next = match self.full_at.get(family) {
            Some(&full_at) => full_at.max(now) + ISSUE_INTERVAL,
            None if self.full_at.len() >= super::MAX_OPENINGS => return Err(overloaded()),
            None => now + ISSUE_INTERVAL,
        };
        if next > now + ISSUE_INTERVAL * ISSUE_BURST {
            return Err(overloaded());
        }
        self.full_at.insert(family.to_owned(), next);
        Ok(())
    }
}

impl VoiceTickets {
    pub(super) fn reap(&self) {
        self.registry.lock().unwrap().reap(Instant::now());
    }

    pub(super) fn retire(&self, session: &SessionLease) {
        let mut registry = self.registry.lock().unwrap();
        registry.last.remove(session.id());
        registry
            .pending
            .retain(|_, ticket| !ticket.session.opening().is(session.opening()));
    }

    pub(super) fn clear(&self) {
        *self.registry.lock().unwrap() = Registry::default();
    }

    /// PATCH orders Voice before Terminal, then the Opening output gate.
    /// Independent mint and redemption only take their own registry.
    pub(super) fn renew(
        &self,
        fresh: &VerifiedAuthority,
        voice_scope: &AtomicBool,
        terminal: Option<&super::terminal_tickets::TerminalTickets>,
        resume: impl FnOnce() -> HttpResult<SessionLease>,
    ) -> HttpResult<SessionLease> {
        let mut registry = self.registry.lock().unwrap();
        let mut update = |session: &SessionLease| {
            voice_scope.store(fresh.ensure_interactive_scope().is_ok(), Ordering::Release);
            registry.renew(session, fresh);
        };
        if let Some(terminal) = terminal {
            terminal.renew(fresh, resume, update)
        } else {
            let session = resume()?;
            session
                .opening()
                .while_open(|| update(&session))
                .ok_or_else(invalid)?;
            Ok(session)
        }
    }

    /// Authenticate the one-use ticket before a network request can trigger a
    /// filesystem scan. Redemption repeats these checks after the scan.
    fn authorize_redemption(
        &self,
        state: &HttpState,
        token: &[u8; TICKET_BYTES],
        origin: &SocketOrigin<'_>,
    ) -> HttpResult<()> {
        let digest = Sha256::digest(token).into();
        let registry = self.registry.lock().unwrap();
        authorized_ticket(&registry, state, &digest, origin).map(|_| ())
    }

    fn redeem<P>(
        &self,
        state: &HttpState,
        token: &[u8; TICKET_BYTES],
        origin: SocketOrigin<'_>,
        reserve_model: impl FnOnce() -> HttpResult<P>,
    ) -> HttpResult<(Arc<VoiceAdmission>, P)> {
        let digest: DigestBytes = Sha256::digest(token).into();
        let mut registry = self.registry.lock().unwrap();
        registry.reap(Instant::now());
        let selection = authorized_ticket(&registry, state, &digest, &origin)?
            .selection
            .clone();
        let result = selection.while_current(|| {
            if registry.handoff.is_some_and(|handoff| handoff != digest) {
                return Err(busy());
            }
            let socket_permit = self
                .sockets
                .clone()
                .try_acquire_owned()
                .map_err(|_| overloaded())?;
            let model_permit = reserve_model()?;
            let admission = Arc::new(bind(state, &registry.pending[&digest], socket_permit)?);
            registry.active = Arc::downgrade(&admission);
            registry.remove(&digest);
            registry.last.insert(
                admission.session.id().into(),
                LastBinding {
                    binding: admission.binding.clone(),
                    proof: Arc::downgrade(&admission.proof),
                },
            );
            Ok((admission, model_permit))
        });
        match result {
            Ok(admission) => admission,
            Err(reason) => {
                registry.remove(&digest);
                Err(destination_refusal(reason))
            }
        }
    }
}

impl Registry {
    fn remove(&mut self, digest: &DigestBytes) {
        self.pending.remove(digest);
        if self.handoff.as_ref() == Some(digest) {
            self.handoff = None;
        }
    }

    fn choose(
        &self,
        ticket: &PendingTicket,
        choice: Option<&str>,
        active: Option<&Arc<VoiceAdmission>>,
        model_busy: bool,
    ) -> HttpResult<TicketKind> {
        if let Some(choice) = choice {
            return self.confirm(ticket, choice, active);
        }
        if let Some(handoff) = self.handoff.and_then(|digest| self.pending.get(&digest)) {
            return if handoff.belongs_to(ticket) {
                Ok(TicketKind::Handoff {
                    retire_previous: false,
                })
            } else {
                Err(busy())
            };
        }
        if let Some(active) = active {
            if active.can_be_replaced(ticket) {
                return Ok(TicketKind::Offer(Arc::downgrade(active)));
            }
            return Err(busy());
        }
        if model_busy {
            return Err(busy());
        }
        Ok(TicketKind::Start)
    }

    fn confirm(
        &self,
        ticket: &PendingTicket,
        choice: &str,
        active: Option<&Arc<VoiceAdmission>>,
    ) -> HttpResult<TicketKind> {
        let active = active.ok_or_else(stale)?;
        let mut raw = [0; TICKET_BYTES];
        if URL_SAFE_NO_PAD.decode_slice(choice, &mut raw) != Ok(raw.len()) {
            return Err(stale());
        }
        let digest: DigestBytes = Sha256::digest(raw).into();
        let offered = self.pending.get(&digest).ok_or_else(stale)?;
        let TicketKind::Offer(target) = &offered.kind else {
            return Err(stale());
        };
        if !target.ptr_eq(&Arc::downgrade(active))
            || !offered.belongs_to(ticket)
            || !active.can_be_replaced(ticket)
        {
            return Err(stale());
        }
        Ok(TicketKind::Handoff {
            retire_previous: true,
        })
    }

    fn renew(&mut self, session: &SessionLease, fresh: &VerifiedAuthority) {
        let scoped = fresh.ensure_interactive_scope().is_ok();
        self.pending.retain(|_, ticket| {
            !ticket.session.opening().is(session.opening())
                || (scoped && ticket.authority.same_credential(fresh))
        });
        if let Some(proof) = self
            .last
            .get(session.id())
            .and_then(|last| last.proof.upgrade())
        {
            proof.renew(fresh);
        }
    }
}

fn authorized_ticket<'a>(
    registry: &'a Registry,
    state: &HttpState,
    digest: &DigestBytes,
    origin: &SocketOrigin<'_>,
) -> HttpResult<&'a PendingTicket> {
    let ticket = registry.pending.get(digest).ok_or_else(invalid)?;
    if matches!(ticket.kind, TicketKind::Offer(_)) || !ticket.is_live(Instant::now()) {
        return Err(invalid());
    }
    if !origin.matches_bridge(&ticket.authority.identity.origin) {
        return Err(policy::authority_mismatch().into());
    }
    if ticket.origin != origin.caller() {
        return Err(policy::origin_forbidden().into());
    }
    let openings = state.openings.lock().unwrap();
    let mounted = openings.get(ticket.session.id()).ok_or_else(invalid)?;
    if !mounted.session.opening().is(ticket.session.opening())
        || mounted.generation != ticket.generation
        || mounted.identity != ticket.authority.identity
        || !mounted.voice_scope.load(Ordering::Acquire)
    {
        return Err(invalid());
    }
    Ok(ticket)
}

fn bind(
    state: &HttpState,
    ticket: &PendingTicket,
    socket_permit: OwnedSemaphorePermit,
) -> HttpResult<VoiceAdmission> {
    let binding = state
        .execution
        .sessions()
        .replace_events_if(
            &ticket.session,
            StreamClass::Voice,
            ticket.predecessor.as_ref(),
            Arc::new(NoEvents),
            || state.accepting.load(Ordering::SeqCst) && ticket.is_live(Instant::now()),
        )
        .map_err(|_| invalid())?;
    Ok(VoiceAdmission {
        session: ticket.session.clone(),
        binding,
        lifecycle: ticket.session.authorization(),
        proof: Arc::new(VoiceProof {
            authority: Mutex::new(Some(ticket.authority.clone())),
            changed: Notify::new(),
            taken_over: AtomicBool::new(false),
        }),
        accepting: state.accepting.clone(),
        socket_permit: Arc::new(socket_permit),
        tools: ticket.tools.clone(),
        selection: ticket.selection.clone(),
        local_debug: ticket.local_debug,
    })
}

struct NoEvents;

impl EventSink for NoEvents {
    fn is_live(&self) -> bool {
        false
    }

    fn try_send(&self, _event: EncodedEvent) -> Result<(), DeliveryError> {
        Err(DeliveryError::Closed)
    }
}

struct VoiceProof {
    authority: Mutex<Option<VerifiedAuthority>>,
    changed: Notify,
    taken_over: AtomicBool,
}

impl VoiceProof {
    fn current(&self) -> Option<VerifiedAuthority> {
        self.authority
            .lock()
            .unwrap()
            .clone()
            .filter(VerifiedAuthority::is_live)
    }

    fn is_live(&self) -> bool {
        self.authority
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(VerifiedAuthority::is_live)
    }

    fn deadline(&self) -> Option<Instant> {
        self.authority
            .lock()
            .unwrap()
            .as_ref()
            .map(|proof| proof.deadline)
    }

    fn renew(&self, fresh: &VerifiedAuthority) {
        let mut proof = self.authority.lock().unwrap();
        match proof.as_mut() {
            // Revalidation has already refreshed the verified issuer evidence.
            // A rotated token with the same authority keeps this conversation.
            Some(old)
                if old.is_live()
                    && old.identity == fresh.identity
                    && fresh.ensure_interactive_scope().is_ok() =>
            {
                if !old.same_credential(fresh) || fresh.deadline > old.deadline {
                    *old = fresh.clone();
                }
            }
            _ => *proof = None,
        }
        self.changed.notify_waiters();
    }
}

struct VoiceAdmission {
    session: SessionLease,
    binding: EventBinding,
    lifecycle: AuthorizationLease,
    proof: Arc<VoiceProof>,
    accepting: Arc<AtomicBool>,
    socket_permit: Arc<OwnedSemaphorePermit>,
    tools: ToolDefinitions,
    selection: VoiceSelection,
    local_debug: bool,
}

impl VoiceAdmission {
    fn is_live(&self) -> bool {
        !self.is_taken_over() && self.may_write()
    }

    fn is_taken_over(&self) -> bool {
        self.proof.taken_over.load(Ordering::SeqCst)
    }

    /// A takeover ends voice without revoking its owner, whose socket stays
    /// writable just long enough to say why.
    fn may_write(&self) -> bool {
        self.accepting.load(Ordering::SeqCst)
            && self.binding.is_current()
            && self.lifecycle.is_valid()
            && self.proof.is_live()
            && self.selection.ensure_current().is_ok()
    }

    fn deadline(&self) -> Instant {
        self.proof
            .deadline()
            .zip(self.lifecycle.deadline())
            .map(|(proof, lifecycle)| proof.min(lifecycle))
            .unwrap_or_else(Instant::now)
    }

    fn can_be_replaced(&self, challenger: &PendingTicket) -> bool {
        self.is_live()
            && !self.session.opening().is(challenger.session.opening())
            && self.proof.current().is_some_and(|current| {
                same_owner(&current.identity, &challenger.authority.identity)
            })
    }

    fn retire_for_takeover(&self) -> bool {
        self.session
            .opening()
            .while_open(|| {
                if !self.is_live() {
                    return false;
                }
                self.proof.taken_over.store(true, Ordering::SeqCst);
                self.proof.changed.notify_waiters();
                true
            })
            .unwrap_or(false)
    }

    async fn ended(&self) {
        loop {
            let changed = self.proof.changed.notified();
            let Some(proof) = self.proof.current() else {
                return;
            };
            let revoked = proof.changed.notified();
            if !self.is_live() {
                return;
            }
            tokio::select! {
                _ = changed => {},
                _ = revoked => {},
                _ = self.session.opening().closed() => return,
                _ = self.selection.invalidated() => return,
                _ = tokio::time::sleep_until(self.deadline()) => {},
            }
        }
    }
}

impl Drop for VoiceAdmission {
    fn drop(&mut self) {
        self.binding.close();
    }
}

fn same_owner(previous: &HttpIdentity, current: &HttpIdentity) -> bool {
    previous.issuer == current.issuer
        && previous.account_id == current.account_id
        && previous.device_id == current.device_id
        && previous.origin == current.origin
        && previous.endpoint_epoch == current.endpoint_epoch
        && previous.authorization_epoch == current.authorization_epoch
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IssueRequest {
    opening_generation: String,
    #[serde(default)]
    tools: ToolDefinitions,
    takeover: Option<String>,
    #[serde(default, deserialize_with = "present")]
    service_id: Option<Value>,
    #[serde(default, deserialize_with = "present")]
    binding: Option<Value>,
    #[serde(default, deserialize_with = "present")]
    local_debug: Option<Value>,
}

/// Admission distinguishes explicit JSON null from omission.
fn present<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}

struct StartRequest {
    tools: ToolDefinitions,
    takeover: Option<String>,
    selection: VoiceSelection,
    local_debug: bool,
}

pub(super) async fn create(State(state): State<HttpState>, request: Request) -> Response {
    let Some(mount) = &state.voice else {
        return *invalid();
    };
    issue_response(&state, &mount.tickets, &mount.service, request)
        .await
        .unwrap_or_else(|error| *error)
}

async fn issue_response(
    state: &HttpState,
    tickets: &VoiceTickets,
    service: &VoiceService,
    request: Request,
) -> HttpResult<Response> {
    if !state.accepting.load(Ordering::SeqCst) {
        return Err(invalid());
    }
    if request.uri().query().is_some() {
        return Err(refusal(StatusCode::BAD_REQUEST, "invalid_request").into());
    }
    let origin = policy::socket_origin(&request)?;
    let bearer = bearer(request.headers()).ok_or_else(invalid)?;
    let session_id = resource_session_id(request.headers())?;
    let authority = state
        .verify_bearer(bearer, session_id, request.extensions())
        .await
        .map_err(auth_refusal)?;
    authority.ensure_interactive_scope().map_err(auth_refusal)?;
    if !origin.matches_bridge(&authority.identity.origin) {
        return Err(policy::authority_mismatch().into());
    }
    let opening = resource_opening(state, session_id, &authority)?;
    require_voice_scope(&opening.voice_scope)?;
    let initiating_origin = origin.caller().to_owned();
    let output = extension::<OutputAuthority>(&request)?;
    let body = crate::http::body::read_json_authorized(
        request.into_body(),
        REQUEST_BYTES,
        authority.deadline,
        || opening.authorization.is_valid(),
    )
    .await
    .map_err(body_refusal)?;
    let body: IssueRequest = serde_json::from_value(body)
        .map_err(|_| refusal(StatusCode::BAD_REQUEST, "invalid_request"))?;
    if opening.generation != body.opening_generation {
        return Err(invalid());
    }
    let destination = VoiceDestination::parse(body.service_id.as_ref(), body.binding.as_ref())
        .map_err(|_| refusal(StatusCode::BAD_REQUEST, "invalid_request"))?;
    let local_debug =
        VoiceDestination::debug_consent(destination.as_ref(), body.local_debug.as_ref())
            .map_err(|_| refusal(StatusCode::BAD_REQUEST, "invalid_request"))?;
    if local_debug && !service.supports_debug() {
        return Err(refusal(StatusCode::BAD_REQUEST, "invalid_request").into());
    }
    service.refresh().await;
    if !state.accepting.load(Ordering::SeqCst) || !opening.authorization.is_valid() {
        return Err(invalid());
    }
    require_voice_scope(&opening.voice_scope)?;
    let selection = service
        .select(destination.as_ref(), opening.legacy_voice.as_ref())
        .map_err(destination_refusal)?;
    let start = StartRequest {
        tools: body.tools,
        takeover: body.takeover,
        selection,
        local_debug,
    };
    let issued = mint(
        state,
        tickets,
        &opening,
        authority,
        initiating_origin,
        start,
        || service.is_busy(),
    )?;
    if matches!(issued.kind, TicketKind::Handoff { .. }) {
        wait_for_handoff(tickets, &output, &issued, service.when_idle()).await?;
    }
    Ok(issue_output(opening, output, issued))
}

struct IssuedTicket {
    token: String,
    digest: DigestBytes,
    expires: Instant,
    live: Arc<AtomicBool>,
    kind: TicketKind,
    selection: VoiceSelection,
}

struct WaitingHandoff<'a> {
    tickets: &'a VoiceTickets,
    digest: Option<DigestBytes>,
}

impl Drop for WaitingHandoff<'_> {
    fn drop(&mut self) {
        if let Some(digest) = self.digest {
            self.tickets.registry.lock().unwrap().remove(&digest);
        }
    }
}

async fn wait_for_handoff(
    tickets: &VoiceTickets,
    output: &OutputAuthority,
    issued: &IssuedTicket,
    idle: impl Future<Output = ()>,
) -> HttpResult<()> {
    let mut waiting = WaitingHandoff {
        tickets,
        digest: Some(issued.digest),
    };
    let deadline = issued.expires.min(Instant::now() + HANDOFF_WAIT);
    tokio::select! {
        biased;
        _ = output.peer_closed() => Err(busy()),
        reason = issued.selection.invalidated() => Err(destination_refusal(reason)),
        _ = tokio::time::sleep_until(deadline) => Err(busy()),
        _ = idle => {
            issued.selection.ensure_current().map_err(destination_refusal)?;
            waiting.digest = None;
            Ok(())
        }
    }
}

fn mint(
    state: &HttpState,
    tickets: &VoiceTickets,
    opening: &ResourceOpening,
    authority: VerifiedAuthority,
    origin: String,
    request: StartRequest,
    model_busy: impl FnOnce() -> bool,
) -> HttpResult<IssuedTicket> {
    let mut registry = tickets.registry.lock().unwrap();
    registry.reap(Instant::now());
    // Keep this Arc outside the output gate. Dropping its last reference closes
    // the binding and takes that gate.
    let active = registry.active.upgrade().filter(|active| active.is_live());
    opening
        .session
        .opening()
        .while_open(|| {
            let now = Instant::now();
            let expires = authority
                .deadline
                .min(
                    opening
                        .session
                        .authorization()
                        .deadline()
                        .ok_or_else(invalid)?,
                )
                .min(now + MAX_AGE);
            let live = Arc::new(AtomicBool::new(true));
            let selection = request.selection.clone();
            let ticket = PendingTicket {
                authority,
                session: opening.session.clone(),
                generation: opening.generation.clone(),
                origin,
                expires,
                predecessor: None,
                mint_live: live,
                kind: TicketKind::Start,
                tools: request.tools,
                selection: request.selection,
                local_debug: request.local_debug,
            };
            if !state.accepting.load(Ordering::SeqCst) || !ticket.is_live(now) {
                return Err(invalid());
            }
            require_voice_scope(&opening.voice_scope)?;
            selection
                .while_current(|| {
                    registry.mint_current(
                        ticket,
                        request.takeover.as_deref(),
                        active.as_ref(),
                        model_busy(),
                        now,
                    )
                })
                .map_err(destination_refusal)?
        })
        .ok_or_else(invalid)?
}

impl Registry {
    fn mint_current(
        &mut self,
        mut ticket: PendingTicket,
        takeover: Option<&str>,
        active: Option<&Arc<VoiceAdmission>>,
        model_busy: bool,
        now: Instant,
    ) -> HttpResult<IssuedTicket> {
        ticket.kind = self.choose(&ticket, takeover, active, model_busy)?;
        let issued = self.issue(ticket, now)?;
        if let TicketKind::Handoff { retire_previous } = issued.kind {
            // Serialize takeover before either of the two Opening gates.
            if retire_previous && !active.is_some_and(|active| active.retire_for_takeover()) {
                self.remove(&issued.digest);
                return Err(stale());
            }
            self.handoff = Some(issued.digest);
        }
        Ok(issued)
    }
}

fn issue_output(
    opening: ResourceOpening,
    output: OutputAuthority,
    issued: IssuedTicket,
) -> Response {
    let IssuedTicket {
        token,
        expires,
        live,
        kind,
        selection,
        ..
    } = issued;
    let mut body = json!({
        "expires_at": grant_expiry(expires),
        "opening_generation": opening.generation,
    });
    let status = match kind {
        TicketKind::Offer(_) => {
            body["error"] = json!("takeover_available");
            body["error_code"] = json!("takeover_available");
            body["takeover"] = json!(token);
            StatusCode::CONFLICT
        }
        _ => {
            body["ticket"] = json!(token);
            StatusCode::CREATED
        }
    };
    let lifecycle = opening.session.authorization();
    let fence = output.bind(
        Arc::new(move || {
            live.load(Ordering::Acquire)
                && lifecycle.is_valid()
                && opening.authorization.is_valid()
                && selection.ensure_current().is_ok()
        }),
        Arc::new(move || expires),
        opening.session.opening().clone(),
    );
    let bytes = crate::http::body::authority_bytes(
        serde_json::to_vec(&body).expect("Voice ticket reply is plain JSON"),
        fence,
    );
    (
        status,
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            ),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
        ],
        Body::from(bytes),
    )
        .into_response()
}

pub(super) async fn upgrade(State(state): State<HttpState>, request: Request) -> Response {
    upgrade_response(&state, request)
        .await
        .unwrap_or_else(|error| *error)
}

async fn upgrade_response(state: &HttpState, mut request: Request) -> HttpResult<Response> {
    let mount = state.voice.as_ref().ok_or_else(invalid)?;
    let origin = policy::socket_origin(&request)?;
    let handshake = Handshake::parse_voice(&request).map_err(upgrade_refusal)?;
    let output = extension::<OutputAuthority>(&request)?;
    let upgrade = extension::<TerminalUpgrade>(&request)?;
    let service = mount.service.clone();
    mount
        .tickets
        .authorize_redemption(state, handshake.ticket(), &origin)?;
    service.refresh().await;
    let (admission, model_permit) =
        mount
            .tickets
            .redeem(state, handshake.ticket(), origin, || {
                service.reserve().ok_or_else(busy)
            })?;
    let run = admission.clone();
    let response = upgrade
        .accept_voice(
            &mut request,
            handshake,
            admission.socket_permit.clone(),
            move |socket| {
                Box::pin(async move {
                    tokio::select! {
                        biased;
                        _ = run.ended() => {},
                        _ = service.run_selected_debug(socket, model_permit, run.tools.clone(), (run.selection.clone(), run.local_debug), || run.is_live()) => {},
                    }
                    if run.is_taken_over() {
                        let _ = tokio::time::timeout(GOODBYE_WAIT, say_taken_over(socket)).await;
                    }
                    run.binding.close();
                })
            },
        )
        .map_err(upgrade_refusal)?;
    super::observe_output(state, &output);
    output.limit_voice_stall();
    let opening = admission.session.opening().clone();
    let deadline = admission.clone();
    output.bind(
        Arc::new(move || admission.may_write()),
        Arc::new(move || deadline.deadline()),
        opening,
    );
    Ok(response)
}

/// Reads until the device answers: closing on unread microphone audio can reset
/// the connection and lose the reason.
async fn say_taken_over(socket: &mut TerminalSocket) {
    let reason = CloseFrame {
        code: CloseCode::from(TAKEN_OVER_CLOSE),
        reason: "taken_over".into(),
    };
    if socket.close(Some(reason)).await.is_ok() {
        while let Some(Ok(_)) = socket.next().await {}
    }
}

fn extension<T: Clone + Send + Sync + 'static>(request: &Request) -> HttpResult<T> {
    request
        .extensions()
        .get::<T>()
        .cloned()
        .ok_or_else(|| refusal(StatusCode::SERVICE_UNAVAILABLE, "unavailable").into())
}

fn upgrade_refusal(
    error: crate::http::listener::terminal_upgrade::UpgradeRefusal,
) -> Box<Response> {
    Box::new(error.into_response())
}

fn invalid() -> Box<Response> {
    refusal(StatusCode::UNAUTHORIZED, "invalid_credential").into()
}

fn overloaded() -> Box<Response> {
    refusal(StatusCode::TOO_MANY_REQUESTS, "overloaded").into()
}

fn busy() -> Box<Response> {
    refusal(StatusCode::CONFLICT, "busy").into()
}

fn destination_refusal(reason: VoiceRefusal) -> Box<Response> {
    refusal(StatusCode::CONFLICT, reason.code()).into()
}

fn stale() -> Box<Response> {
    refusal(StatusCode::CONFLICT, "takeover_stale").into()
}

#[cfg(test)]
mod tests;
