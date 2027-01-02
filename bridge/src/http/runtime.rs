//! Production HTTP mount over the daemon's one shared execution service.

use std::{
    collections::HashMap,
    net::IpAddr,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};

use async_trait::async_trait;
use axum::{
    body::Body,
    extract::{Path, State},
    http::{
        header::{ACCEPT, ALLOW, AUTHORIZATION, CONTENT_ENCODING, CONTENT_TYPE},
        Extensions, HeaderMap, HeaderValue, Request, StatusCode,
    },
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post},
    Router,
};
use serde::Deserialize;
use serde_json::json;
use tokio::{sync::Semaphore, time::Instant};

use super::{
    auth::{
        AuthError, HttpAuthVerifier, HttpGrantBinding, OpeningRenewalPermit, VerificationMode,
        VerifiedHttpGrant,
    },
    listener::PeerAddress,
};
use crate::execution::{
    session::{
        AuthorizationLease, DeliveryError, EncodedEvent, EventBinding, HttpIdentity, ReplySink,
        RequestAuthorization, RequestContext, SessionLease, VerifiedCaller,
    },
    ExecutionService, Invocation, RequestMetadata,
};
use crate::{api::v1::voice_services, voice::VoiceSelection};

mod admission;
pub(super) mod assets;
mod discovery;
mod event_socket;
mod opening_diagnostics;
mod renewal;
mod subscriptions;
mod terminal;
mod terminal_tickets;
mod v2;
mod voice_tickets;

use opening_diagnostics::{OpeningTrace, RequestTimer, Stage};

const LIFECYCLE_BYTES: usize = 64 * 1024;
const MAX_FAMILY_OPENINGS: usize = 16;
const MAX_OPENINGS: usize = 1024;

#[derive(Clone)]
struct VerifiedAuthority {
    identity: HttpIdentity,
    deadline: Instant,
    live: Arc<dyn Fn() -> bool + Send + Sync>,
    scopes: Arc<[String]>,
    credential_digest: [u8; 32],
    changed: Arc<tokio::sync::Notify>,
}

fn matches_binding(identity: &HttpIdentity, binding: &HttpGrantBinding) -> bool {
    let HttpIdentity {
        issuer,
        account_id,
        device_id,
        family_id,
        origin,
        endpoint_epoch,
        authorization_epoch,
    } = identity;
    issuer == binding.issuer()
        && account_id == binding.account_id()
        && device_id == binding.device_id()
        && family_id == binding.family_id()
        && origin == binding.origin()
        && endpoint_epoch == binding.endpoint_epoch()
        && *authorization_epoch == binding.authorization_epoch()
}

impl VerifiedAuthority {
    fn ensure_interactive_scope(&self) -> Result<(), AuthError> {
        self.ensure_scope("bridge:read")?;
        self.ensure_scope("bridge:write")
    }

    fn same_credential(&self, other: &Self) -> bool {
        self.identity == other.identity
            && self.credential_digest == other.credential_digest
            && self.scopes == other.scopes
    }

    fn from_grant(grant: VerifiedHttpGrant) -> Self {
        let binding = grant.binding();
        let identity = HttpIdentity {
            issuer: binding.issuer().into(),
            account_id: binding.account_id().into(),
            device_id: binding.device_id().into(),
            family_id: binding.family_id().into(),
            origin: binding.origin().into(),
            endpoint_epoch: binding.endpoint_epoch().into(),
            authorization_epoch: binding.authorization_epoch(),
        };
        let scopes = binding.scopes().to_vec().into();
        let deadline = grant.deadline();
        let credential_digest = grant.credential_digest();
        let retained = grant.clone();
        let live = Arc::new(move || retained.check().is_ok());
        Self {
            identity,
            deadline,
            live,
            scopes,
            credential_digest,
            changed: grant.authority_changed(),
        }
    }

    fn is_live(&self) -> bool {
        (self.live)() && Instant::now() < self.deadline
    }

    fn caller(&self) -> VerifiedCaller {
        VerifiedCaller::verified_http(self.identity.clone(), self.deadline, self.live.clone())
    }

    fn ensure_scope(&self, required: &str) -> Result<(), AuthError> {
        if !self.is_live() {
            return Err(AuthError::Expired);
        }
        self.scopes
            .iter()
            .any(|scope| scope == required)
            .then_some(())
            .ok_or(AuthError::ForbiddenScope)
    }
}

#[async_trait]
trait GrantVerifier: Send + Sync {
    async fn verify(
        &self,
        bearer: &str,
        source: Option<IpAddr>,
    ) -> Result<VerifiedAuthority, AuthError>;
    /// Verifies with hosted afresh, never from cached evidence. Required, so
    /// no verifier can renew an opening from a cache by default.
    async fn revalidate(
        &self,
        bearer: &str,
        source: Option<IpAddr>,
        opening_renewal: Option<OpeningRenewalPermit>,
    ) -> Result<VerifiedAuthority, AuthError>;
    fn continue_opening(&self, _digest: [u8; 32]) -> Result<VerifiedAuthority, AuthError> {
        Err(AuthError::Unavailable)
    }
    fn remember_opening(&self, _identity: &HttpIdentity, _session: &SessionLease) {}
    fn close(&self) {}
}

#[async_trait]
impl GrantVerifier for HttpAuthVerifier {
    async fn verify(
        &self,
        bearer: &str,
        source: Option<IpAddr>,
    ) -> Result<VerifiedAuthority, AuthError> {
        self.verify_from(bearer, source, VerificationMode::Cached)
            .await
            .map(VerifiedAuthority::from_grant)
    }

    async fn revalidate(
        &self,
        bearer: &str,
        source: Option<IpAddr>,
        opening_renewal: Option<OpeningRenewalPermit>,
    ) -> Result<VerifiedAuthority, AuthError> {
        let mode =
            opening_renewal.map_or(VerificationMode::Fresh, VerificationMode::OpeningRenewal);
        self.verify_from(bearer, source, mode)
            .await
            .map(VerifiedAuthority::from_grant)
    }

    fn continue_opening(&self, digest: [u8; 32]) -> Result<VerifiedAuthority, AuthError> {
        HttpAuthVerifier::continue_opening(self, digest).map(VerifiedAuthority::from_grant)
    }

    fn close(&self) {
        HttpAuthVerifier::close(self);
    }

    fn remember_opening(&self, identity: &HttpIdentity, session: &SessionLease) {
        HttpAuthVerifier::remember_opening(self, session.authorization(), |binding| {
            matches_binding(identity, binding)
        });
    }
}

#[derive(Clone)]
struct HttpState {
    execution: Arc<ExecutionService>,
    verifier: Arc<dyn GrantVerifier>,
    openings: Arc<Mutex<HashMap<String, MountedOpening>>>,
    accepting: Arc<AtomicBool>,
    buffers: Arc<super::limits::BufferBudget>,
    refusals: Arc<admission::Refusals>,
    discovery: Option<Arc<discovery::Discovery>>,
    terminal_tickets: Option<Arc<terminal_tickets::TerminalTickets>>,
    event_tickets: Arc<event_socket::Tickets>,
    #[cfg(test)]
    event_watch_reply: Arc<Mutex<Option<Arc<event_socket::WatchReplyGate>>>>,
    voice: Option<Arc<VoiceMount>>,
    #[cfg(test)]
    output_observer: Arc<Mutex<Option<OutputObserver>>>,
    #[cfg(test)]
    reap_observer: Arc<Mutex<Option<TestObserver>>>,
    #[cfg(test)]
    open_observer: Arc<Mutex<Option<TestObserver>>>,
    #[cfg(test)]
    opening_log: Arc<Mutex<Vec<String>>>,
    /// Tests only: when set, every connection's stalled writes wait for this
    /// to be notified instead of the stalled-write clock.
    #[cfg(test)]
    stall_cut: StallCut,
}

#[cfg(test)]
type StallCut = Arc<Mutex<Option<Arc<tokio::sync::Notify>>>>;

#[cfg(test)]
type OutputObserver = Arc<dyn Fn(super::listener::OutputAuthority) + Send + Sync>;
#[cfg(test)]
type TestObserver = Arc<dyn Fn() + Send + Sync>;

#[derive(Clone)]
pub struct HttpRuntime {
    state: HttpState,
}

struct VoiceMount {
    service: Arc<crate::voice::VoiceService>,
    tickets: voice_tickets::VoiceTickets,
}

struct MountedOpening {
    credential: Arc<Mutex<renewal::OpeningCredential>>,
    trace: Arc<OpeningTrace>,
    session: SessionLease,
    generation: String,
    identity: HttpIdentity,
    budget: Arc<super::limits::OpeningBudget>,
    streams: Arc<subscriptions::Streams>,
    renewal_slots: Arc<Semaphore>,
    voice_scope: Arc<AtomicBool>,
    legacy_voice: Option<VoiceSelection>,
}

struct ResourceReplySink {
    sender: Mutex<Option<tokio::sync::oneshot::Sender<EncodedEvent>>>,
    _reservation: Arc<super::limits::BufferReservation>,
}

impl ReplySink for ResourceReplySink {
    fn try_send(&self, event: EncodedEvent) -> Result<(), DeliveryError> {
        self.sender
            .lock()
            .unwrap()
            .take()
            .ok_or(DeliveryError::Closed)?
            .send(event)
            .map_err(|_| DeliveryError::Closed)
    }
}

fn request_source(extensions: &Extensions) -> Option<IpAddr> {
    extensions.get::<PeerAddress>().map(|peer| peer.0)
}

impl HttpState {
    async fn verify_bearer(
        &self,
        bearer: &str,
        session_id: &str,
        extensions: &Extensions,
    ) -> Result<VerifiedAuthority, AuthError> {
        if let Some(authority) = renewal::continued_authority(self, session_id, bearer) {
            return Ok(authority);
        }
        self.verifier
            .verify(bearer, request_source(extensions))
            .await
    }

    fn reap_ended(&self) -> usize {
        #[cfg(test)]
        if let Some(observer) = self.reap_observer.lock().unwrap().clone() {
            observer();
        }
        self.execution.sessions().reap_expired();
        let mut ended = Vec::new();
        let mut due = Vec::new();
        let now = Instant::now();
        {
            let openings = self.openings.lock().unwrap();
            for (id, opening) in openings.iter() {
                if !opening.session.opening().is_open() {
                    ended.push((id.clone(), opening.session.clone()));
                } else if opening.trace.due(now) {
                    due.push(opening.trace.clone());
                }
            }
        }
        for trace in due {
            trace.finish("deadline");
        }
        let mut removed = Vec::new();
        {
            let mut openings = self.openings.lock().unwrap();
            for (id, ended) in ended {
                let exact_closed = openings.get(&id).is_some_and(|current| {
                    current.session.opening().is(ended.opening())
                        && !current.session.opening().is_open()
                });
                if exact_closed {
                    if let Some(opening) = openings.remove(&id) {
                        removed.push(opening);
                    }
                }
            }
        }
        let count = removed.len();
        // Binding retirement can wake body cleanup, which may reap again.
        // Never retain the openings registry lock across that handoff.
        for opening in removed {
            self.retire_mounted(opening);
        }
        if let Some(tickets) = &self.terminal_tickets {
            tickets.reap();
        }
        if let Some(voice) = &self.voice {
            voice.tickets.reap();
        }
        count
    }

    fn retire_mounted(&self, opening: MountedOpening) {
        let expired = opening
            .session
            .authorization()
            .deadline()
            .is_some_and(|deadline| deadline <= Instant::now());
        opening
            .trace
            .finish(if expired { "expired" } else { "closed" });
        opening.streams.close();
        if let Some(tickets) = &self.terminal_tickets {
            tickets.retire(&opening.session);
        }
        if let Some(voice) = &self.voice {
            voice.tickets.retire(&opening.session);
        }
    }

    fn retire_all(&self) -> usize {
        let removed = {
            let mut openings = self.openings.lock().unwrap();
            openings
                .drain()
                .map(|(_, opening)| opening)
                .collect::<Vec<_>>()
        };
        let count = removed.len();
        for opening in removed {
            opening.trace.finish("shutdown");
            opening.streams.close();
            self.execution.sessions().close(&opening.session);
        }
        if let Some(tickets) = &self.terminal_tickets {
            tickets.clear();
        }
        if let Some(voice) = &self.voice {
            voice.tickets.clear();
        }
        count
    }
}

/// Mount lifecycle routes before the explicit resource resolver.
pub fn router(execution: Arc<ExecutionService>, verifier: HttpAuthVerifier) -> Router {
    mount(execution, verifier).router()
}

pub fn mount(execution: Arc<ExecutionService>, verifier: HttpAuthVerifier) -> HttpRuntime {
    let runtime = runtime_with(execution, Arc::new(verifier.clone()));
    let openings = Arc::downgrade(&runtime.state.openings);
    verifier.find_live_openings(move |binding| {
        let openings = openings.upgrade()?;
        find_opening(&openings, binding)
    });
    runtime
}

fn find_opening(
    openings: &Mutex<HashMap<String, MountedOpening>>,
    binding: &HttpGrantBinding,
) -> Option<AuthorizationLease> {
    // The verifier calls here with its own lock held. Snapshot possible leases
    // before checking them, outside the transport registry lock.
    let candidates: Vec<_> = openings
        .lock()
        .unwrap()
        .values()
        .filter(|opening| matches_binding(&opening.identity, binding))
        .map(|opening| opening.session.authorization())
        .collect();
    candidates.into_iter().find(AuthorizationLease::is_valid)
}

impl HttpRuntime {
    /// Attach the same configured signer used for endpoint registration.
    pub fn with_discovery(mut self, signer: Arc<super::discovery::DeviceProofSigner>) -> Self {
        self.state.discovery = Some(Arc::new(discovery::Discovery::new(signer)));
        self
    }

    pub(crate) fn with_voice(mut self, voice: Option<Arc<crate::voice::VoiceService>>) -> Self {
        self.state.voice = voice.map(|service| {
            Arc::new(VoiceMount {
                service,
                tickets: Default::default(),
            })
        });
        self
    }

    pub fn router(&self) -> Router {
        let router = Router::new()
            .route("/.well-known/build-bridge", post(discovery::discover))
            .route("/v1/sessions", post(open_session))
            .route(event_socket::TICKET_PATH, post(event_socket::issue))
            .route(
                event_socket::watches::CLIENT_PATH,
                axum::routing::put(event_socket::watches::register),
            )
            .route(
                event_socket::watches::WATCH_PATH,
                axum::routing::put(event_socket::watches::put)
                    .delete(event_socket::watches::delete),
            )
            .route(
                super::listener::terminal_upgrade::EVENTS_PATH,
                axum::routing::any(event_socket::upgrade),
            )
            .route(assets::PATH, axum::routing::any(assets::get_asset))
            .route(
                "/v1/sessions/{session_id}",
                patch(renewal::renew).delete(close_session),
            )
            .route("/v1/subscriptions", post(subscriptions::create))
            .route(
                "/v1/subscriptions/{subscription_id}",
                delete(subscriptions::delete),
            )
            .route(
                "/v1/subscriptions/{subscription_id}/events",
                get(subscriptions::events)
                    .head(|| async { (StatusCode::METHOD_NOT_ALLOWED, [(ALLOW, "GET")]) }),
            );
        let router = if self.state.terminal_tickets.is_some() {
            router
                .route(terminal_tickets::PATH, post(terminal_tickets::create))
                .route(terminal::PATH, axum::routing::any(terminal::upgrade))
        } else {
            router
        };
        let router = if self.state.voice.is_some() {
            router
                .route(voice_tickets::TICKET_PATH, post(voice_tickets::create))
                .route(
                    voice_tickets::VOICE_PATH,
                    axum::routing::any(voice_tickets::upgrade),
                )
        } else {
            router
        };
        let router = router
            .fallback(resource_request)
            .with_state(self.state.clone());
        #[cfg(test)]
        let router = router.layer(axum::middleware::from_fn_with_state(
            self.state.stall_cut.clone(),
            cut_stalls_by_hand,
        ));
        router
    }

    pub fn shutdown(&self) -> usize {
        self.state.accepting.store(false, Ordering::SeqCst);
        self.state.verifier.close();
        self.state.retire_all()
    }

    #[cfg(test)]
    fn opening_count(&self) -> usize {
        self.state.openings.lock().unwrap().len()
    }
}

fn runtime_with(execution: Arc<ExecutionService>, verifier: Arc<dyn GrantVerifier>) -> HttpRuntime {
    HttpRuntime {
        state: HttpState {
            execution,
            verifier,
            openings: Arc::new(Mutex::new(HashMap::new())),
            accepting: Arc::new(AtomicBool::new(true)),
            buffers: Arc::new(super::limits::BufferBudget::default()),
            refusals: Arc::default(),
            discovery: None,
            terminal_tickets: Some(Arc::default()),
            event_tickets: Arc::default(),
            #[cfg(test)]
            event_watch_reply: Arc::default(),
            voice: None,
            #[cfg(test)]
            output_observer: Arc::new(Mutex::new(None)),
            #[cfg(test)]
            reap_observer: Arc::new(Mutex::new(None)),
            #[cfg(test)]
            open_observer: Arc::new(Mutex::new(None)),
            #[cfg(test)]
            opening_log: Arc::default(),
            #[cfg(test)]
            stall_cut: Arc::new(Mutex::new(None)),
        },
    }
}

async fn resource_request(State(state): State<HttpState>, request: Request<Body>) -> Response {
    let mut timer = RequestTimer::start();
    let response = if request.uri().path().starts_with("/v2/") || request.uri().path() == "/v2" {
        v2::request(&state, request).await
    } else {
        resource_response(&state, request, &mut timer)
            .await
            .unwrap_or_else(|error| *error)
    };
    timer.response(response.status());
    response
}

type HttpResult<T> = Result<T, Box<Response>>;

const DYNAMIC_CATALOG_ACCEPT: &str = "application/json; build-model-catalog=dynamic";

async fn resource_response(
    state: &HttpState,
    request: Request<Body>,
    timer: &mut RequestTimer,
) -> HttpResult<Response> {
    let bearer = bearer(request.headers())
        .ok_or_else(|| refusal(StatusCode::UNAUTHORIZED, "invalid_credential"))?;
    // An authenticated request for an unmounted route still receives 404.
    // Require the session header only once we know this is a resource.
    let session_id = resource_session_id(request.headers());
    let authority = state
        .verify_bearer(
            bearer,
            session_id.as_deref().unwrap_or_default(),
            request.extensions(),
        )
        .await
        .map_err(|error| admission::unverified(state, error))?;
    authority
        .ensure_scope("bridge:read")
        .map_err(auth_refusal)?;
    let mut route = super::routes::match_resource(
        request.method().as_str(),
        request.uri().path(),
        request.uri().query(),
    )
    .map_err(route_refusal)?;
    let operation = route.0;
    if operation.method == "models.list"
        && request.headers().get(ACCEPT) == Some(&HeaderValue::from_static(DYNAMIC_CATALOG_ACCEPT))
    {
        route.1.insert("include_dynamic".into(), json!(true));
    }
    authorize_resource(&authority, operation, request.headers())?;
    let session_id = session_id?;
    let output = request
        .extensions()
        .get::<super::listener::OutputAuthority>()
        .cloned()
        .ok_or_else(|| refusal(StatusCode::SERVICE_UNAVAILABLE, "unavailable"))?;
    observe_output(state, &output);
    let opening = resource_opening(state, session_id, &authority)?;
    if operation.method == voice_services::METHOD {
        if state.voice.is_none() {
            return Err(refusal(StatusCode::NOT_FOUND, "not_found").into());
        }
        require_voice_scope(&opening.voice_scope)?;
    }
    timer.resource(&opening.trace, &operation.method);
    let events = subscriptions::resource_events(
        &opening.streams,
        request.headers(),
        operation.requires_events,
    )?;
    let family = &authority.identity.family_id;
    let reservation =
        Arc::new(admission::admit(state, operation, &opening.budget, family, &output).await?);
    let metadata = request_metadata(request.headers())?;
    let body_authorization = opening.authorization.clone();
    let body_deadline = body_authorization
        .deadline()
        .ok_or_else(|| refusal(StatusCode::UNAUTHORIZED, "invalid_credential"))?;
    let body = super::body::read_json_authorized(
        request.into_body(),
        operation.request_max_bytes,
        body_deadline,
        || body_authorization.is_valid(),
    )
    .await
    .map_err(body_refusal)?;
    let resolved = super::routes::resolve_matched(route, body).map_err(route_refusal)?;
    let invocation = Invocation::decode(resolved.method, &resolved.params)
        .and_then(|invocation| invocation.with_metadata(metadata))
        .map_err(api_refusal)?;
    let (event, call) = execute_resource(
        state,
        opening,
        invocation,
        events.as_ref(),
        reservation.clone(),
    )
    .await?;
    if event.bytes().len() > resolved.operation.response_max_bytes {
        return Err(refusal(StatusCode::INTERNAL_SERVER_ERROR, "response_too_large").into());
    }
    timer.reply(event.payload());
    Ok(resource_output(event, call, reservation, output))
}

fn authorize_resource(
    authority: &VerifiedAuthority,
    operation: &super::routes::ResourceOperation,
    headers: &HeaderMap,
) -> HttpResult<()> {
    if headers.contains_key(CONTENT_ENCODING) {
        return Err(refusal(StatusCode::BAD_REQUEST, "invalid_request").into());
    }
    if operation.method == voice_services::METHOD {
        return authority
            .ensure_interactive_scope()
            .map_err(|error| auth_refusal(error).into());
    }
    match crate::api::effects::requires_write_scope(&operation.method) {
        Some(false) => {}
        Some(true) => authority
            .ensure_scope("bridge:write")
            .map_err(auth_refusal)?,
        None => return Err(refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal").into()),
    }
    Ok(())
}

fn require_voice_scope(scope: &AtomicBool) -> HttpResult<()> {
    if scope.load(Ordering::Acquire) {
        Ok(())
    } else {
        Err(auth_refusal(AuthError::ForbiddenScope).into())
    }
}

fn resource_session_id(headers: &HeaderMap) -> HttpResult<&str> {
    match exact_header(headers, "X-Build-Session") {
        Ok(Some(session_id)) if !session_id.is_empty() && session_id.len() <= 128 => Ok(session_id),
        _ => Err(refusal(StatusCode::UNAUTHORIZED, "invalid_credential").into()),
    }
}

/// Hands the test's stall cut to the connection behind every request.
#[cfg(test)]
async fn cut_stalls_by_hand(
    State(cut): State<StallCut>,
    request: Request<Body>,
    next: axum::middleware::Next,
) -> Response {
    let cut = cut.lock().unwrap().clone();
    if let (Some(cut), Some(output)) = (
        cut,
        request
            .extensions()
            .get::<super::listener::OutputAuthority>(),
    ) {
        output.cut_stalled_writes_on(cut);
    }
    next.run(request).await
}

fn observe_output(state: &HttpState, output: &super::listener::OutputAuthority) {
    #[cfg(not(test))]
    let _ = (state, output);
    #[cfg(test)]
    if let Some(observer) = state.output_observer.lock().unwrap().clone() {
        observer(output.clone());
    }
}

struct ResourceOpening {
    trace: Arc<OpeningTrace>,
    budget: Arc<super::limits::OpeningBudget>,
    session: SessionLease,
    authorization: RequestAuthorization,
    streams: Arc<subscriptions::Streams>,
    generation: String,
    voice_scope: Arc<AtomicBool>,
    legacy_voice: Option<VoiceSelection>,
}

fn resource_opening(
    state: &HttpState,
    session_id: &str,
    authority: &VerifiedAuthority,
) -> HttpResult<ResourceOpening> {
    resume_resource_opening(state, session_id, authority)
        .map_err(|_| refusal(StatusCode::UNAUTHORIZED, "invalid_credential").into())
}

fn resume_resource_opening(
    state: &HttpState,
    session_id: &str,
    authority: &VerifiedAuthority,
) -> Result<ResourceOpening, crate::execution::session::SessionError> {
    use crate::execution::session::SessionError;
    let (budget, session, streams, generation, trace, voice_scope, legacy_voice) = {
        let openings = state.openings.lock().unwrap();
        let opening = openings.get(session_id).ok_or(SessionError::Unauthorized)?;
        if opening.identity != authority.identity {
            return Err(SessionError::WrongCaller);
        }
        (
            opening.budget.clone(),
            opening.session.clone(),
            opening.streams.clone(),
            opening.generation.clone(),
            opening.trace.clone(),
            opening.voice_scope.clone(),
            opening.legacy_voice.clone(),
        )
    };
    let caller = authority.caller();
    let (resumed, request_authorization) = state
        .execution
        .sessions()
        .resume_with_request_authority(caller, session_id)?;
    debug_assert!(resumed.opening().is(session.opening()));
    Ok(ResourceOpening {
        trace,
        budget,
        session: resumed,
        authorization: request_authorization,
        streams,
        generation,
        voice_scope,
        legacy_voice,
    })
}

async fn execute_resource(
    state: &HttpState,
    opening: ResourceOpening,
    invocation: Invocation,
    events: Option<&EventBinding>,
    reservation: Arc<super::limits::BufferReservation>,
) -> HttpResult<(EncodedEvent, ResourceCall)> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let sink = Arc::new(ResourceReplySink {
        sender: Mutex::new(Some(sender)),
        _reservation: reservation.clone(),
    });
    let context = state
        .execution
        .sessions()
        .request_authorized(&opening.session, sink, events, opening.authorization)
        .map_err(|_| refusal(StatusCode::UNAUTHORIZED, "invalid_credential"))?;
    let call = if invocation.method() == voice_services::METHOD {
        let mount = state
            .voice
            .as_ref()
            .ok_or_else(|| refusal(StatusCode::NOT_FOUND, "not_found"))?;
        list_voice_services(mount, &context, invocation, &opening.voice_scope).await?;
        ResourceCall::Voice(context, opening.voice_scope)
    } else {
        let mut call = state
            .execution
            .submit(context, invocation)
            .await
            .map_err(|_| refusal(StatusCode::SERVICE_UNAVAILABLE, "unavailable"))?;
        call.reply()
            .await
            .map_err(|_| refusal(StatusCode::UNAUTHORIZED, "invalid_credential"))?;
        ResourceCall::Application(call)
    };
    let event = receiver
        .await
        .ok()
        .filter(EncodedEvent::is_live)
        .ok_or_else(|| refusal(StatusCode::UNAUTHORIZED, "invalid_credential"))?;
    Ok((event, call))
}

/// Voice discovery depends on the transport's own Opening, so serve it
/// here after regular resource admission. The reply uses the same fence,
/// request order and buffer reservation as an application request.
async fn list_voice_services(
    mount: &VoiceMount,
    context: &RequestContext,
    invocation: Invocation,
    scope: &AtomicBool,
) -> HttpResult<()> {
    let unauthorized = || refusal(StatusCode::UNAUTHORIZED, "invalid_credential");
    if !context.is_live() {
        return Err(unauthorized().into());
    }
    require_voice_scope(scope)?;
    let params: voice_services::ListParams = serde_json::from_value(invocation.params().clone())
        .map_err(|_| refusal(StatusCode::BAD_REQUEST, "invalid_params"))?;
    let frame = invocation.into_frame(context.session().id(), context.request_order());
    let epoch = crate::bridge_epoch::current();
    let result = tokio::select! {
        biased;
        _ = context.cancelled() => return Err(unauthorized().into()),
        result = mount.service.list(epoch, params.check) => result,
    };
    require_voice_scope(scope)?;
    context
        .reply()
        .send(json!({
            "id": frame.payload["id"],
            "ok": true,
            "result": result,
        }))
        .map_err(|_| unauthorized().into())
}

enum ResourceCall {
    Application(crate::execution::Call),
    Voice(RequestContext, Arc<AtomicBool>),
}

impl ResourceCall {
    fn context(&self) -> &RequestContext {
        match self {
            Self::Application(call) => call.context(),
            Self::Voice(context, _) => context,
        }
    }

    fn voice_scope(&self) -> Option<Arc<AtomicBool>> {
        match self {
            Self::Application(_) => None,
            Self::Voice(_, scope) => Some(scope.clone()),
        }
    }
}

fn resource_output(
    event: EncodedEvent,
    call: ResourceCall,
    reservation: Arc<super::limits::BufferReservation>,
    output: super::listener::OutputAuthority,
) -> Response {
    let authorization = call.context().authorization();
    let cancellation = call.context().cancellation();
    let opening = call.context().session().opening().clone();
    let voice_scope = call.voice_scope();
    let deadline = authorization
        .deadline()
        .expect("verified HTTP request authorization has a deadline");
    let ticket = output.bind(
        Arc::new(move || {
            !cancellation.is_cancelled()
                && authorization.is_valid()
                && voice_scope
                    .as_ref()
                    .is_none_or(|scope| scope.load(Ordering::Acquire))
        }),
        Arc::new(move || deadline),
        opening,
    );
    let bytes = bytes::Bytes::from_owner(ResourceBytes {
        event,
        call: Some(call),
        reservation: Some(reservation),
        ticket: Some(ticket),
    });
    let mut response = Response::new(Body::from(bytes));
    response
        .headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    response
}

/// Retain the execution call and reservation until the listener confirms that
/// Hyper's accepted bytes have crossed the production socket flush boundary.
struct ResourceBytes {
    event: crate::execution::session::EncodedEvent,
    call: Option<ResourceCall>,
    reservation: Option<Arc<super::limits::BufferReservation>>,
    ticket: Option<super::listener::OutputTicket>,
}

impl AsRef<[u8]> for ResourceBytes {
    fn as_ref(&self) -> &[u8] {
        self.event.bytes()
    }
}

impl Drop for ResourceBytes {
    fn drop(&mut self) {
        if let (Some(ticket), Some(call), Some(reservation)) = (
            self.ticket.take(),
            self.call.take(),
            self.reservation.take(),
        ) {
            ticket.release_with((call, reservation));
        }
    }
}

#[cfg(test)]
fn router_with(execution: Arc<ExecutionService>, verifier: Arc<dyn GrantVerifier>) -> Router {
    runtime_with(execution, verifier).router()
}

pub async fn serve_mounted(
    listener: tokio::net::TcpListener,
    tls: Arc<rustls::ServerConfig>,
    policy: super::policy::HttpPolicy,
    runtime: HttpRuntime,
    shutdown: tokio::sync::watch::Receiver<bool>,
) -> std::io::Result<()> {
    let router = policy.apply(runtime.router());
    serve_runtime(listener, tls, router, runtime, shutdown).await
}

/// Source headers are used only by the dedicated connector listener.
#[cfg(any(
    test,
    all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )
))]
pub(super) async fn serve_hosted_mounted(
    listener: tokio::net::TcpListener,
    tls: Arc<rustls::ServerConfig>,
    policy: super::policy::HttpPolicy,
    runtime: HttpRuntime,
    shutdown: tokio::sync::watch::Receiver<bool>,
) -> std::io::Result<()> {
    if !listener.local_addr()?.ip().is_loopback() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "connector ingress requires a loopback listener",
        ));
    }
    let router = super::listener::with_connector_sources(policy.apply(runtime.router()));
    serve_runtime(listener, tls, router, runtime, shutdown).await
}

async fn serve_runtime(
    listener: tokio::net::TcpListener,
    tls: Arc<rustls::ServerConfig>,
    router: Router,
    runtime: HttpRuntime,
    mut shutdown: tokio::sync::watch::Receiver<bool>,
) -> std::io::Result<()> {
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let serving = super::listener::serve(listener, tls, router, stopped);
    tokio::pin!(serving);
    if *shutdown.borrow() {
        runtime.shutdown();
        let _ = stop.send(true);
        return serving.await;
    }
    let mut reaper = tokio::time::interval(std::time::Duration::from_secs(1));
    reaper.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            result = &mut serving => {
                runtime.shutdown();
                return result;
            }
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    runtime.shutdown();
                    let _ = stop.send(true);
                    return serving.await;
                }
            }
            _ = reaper.tick() => {
                runtime.state.reap_ended();
            }
        }
    }
}

async fn close_session(
    Path(session_id): Path<String>,
    State(state): State<HttpState>,
    request: Request<Body>,
) -> Response {
    if session_id.is_empty() || session_id.len() > 128 {
        return refusal(StatusCode::NOT_FOUND, "not_found");
    }
    let bearer = match bearer(request.headers()) {
        Some(bearer) => bearer,
        None => return refusal(StatusCode::UNAUTHORIZED, "invalid_credential"),
    };
    let authority = match state
        .verify_bearer(bearer, &session_id, request.extensions())
        .await
    {
        Ok(authority) => authority,
        Err(error) => return auth_refusal(error),
    };
    if let Err(error) = authority.ensure_scope("bridge:read") {
        return auth_refusal(error);
    }
    let session = {
        let openings = state.openings.lock().unwrap();
        match openings.get(&session_id) {
            Some(opening) if opening.identity == authority.identity => {
                Some(opening.session.clone())
            }
            _ => None,
        }
    };
    let Some(session) = session else {
        return refusal(StatusCode::NOT_FOUND, "not_found");
    };
    state.execution.sessions().close(&session);
    let removed = {
        let mut openings = state.openings.lock().unwrap();
        let exact = openings
            .get(&session_id)
            .is_some_and(|current| current.session.opening().is(session.opening()));
        exact.then(|| openings.remove(&session_id)).flatten()
    };
    if let Some(opening) = removed {
        state.retire_mounted(opening);
    }
    StatusCode::NO_CONTENT.into_response()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OpenSessionRequest {
    api_range: String,
}

async fn open_session(
    State(state): State<HttpState>,
    request: Request<axum::body::Body>,
) -> Response {
    let trace = OpeningTrace::new(&state);
    let mut timer = RequestTimer::start();
    timer.stage(&trace, Stage::Open);
    let response = open_response(&state, request, &trace).await;
    timer.response(response.status());
    response
}

fn opening_limit(
    openings: &HashMap<String, MountedOpening>,
    identity: &HttpIdentity,
) -> Option<&'static str> {
    if openings.len() >= MAX_OPENINGS {
        return Some("global_limit");
    }
    let family = openings
        .values()
        .filter(|opening| opening.identity.family_id == identity.family_id)
        .count();
    (family >= MAX_FAMILY_OPENINGS).then_some("family_limit")
}

async fn open_response(
    state: &HttpState,
    request: Request<Body>,
    trace: &Arc<OpeningTrace>,
) -> Response {
    if !state.accepting.load(Ordering::SeqCst) {
        return refusal(StatusCode::UNAUTHORIZED, "invalid_credential");
    }
    let bearer = match bearer(request.headers()) {
        Some(bearer) => bearer,
        None => return refusal(StatusCode::UNAUTHORIZED, "invalid_credential"),
    };
    trace.verifying();
    let authority = match state
        .verifier
        .revalidate(bearer, request_source(request.extensions()), None)
        .await
    {
        Ok(authority) => authority,
        Err(error) => return auth_refusal(error),
    };
    trace.verified();
    if let Err(error) = authority.ensure_scope("bridge:read") {
        return auth_refusal(error);
    }
    let output = match request
        .extensions()
        .get::<super::listener::OutputAuthority>()
    {
        Some(output) => output.clone(),
        None => return refusal(StatusCode::SERVICE_UNAVAILABLE, "unavailable"),
    };
    let body = match super::body::read_json_authorized(
        request.into_body(),
        LIFECYCLE_BYTES,
        authority.deadline,
        || (authority.live)(),
    )
    .await
    {
        Ok(body) => body,
        Err(error) => return body_refusal(error),
    };
    let request: OpenSessionRequest = match serde_json::from_value(body) {
        Ok(request) => request,
        Err(_) => return refusal(StatusCode::BAD_REQUEST, "invalid_request"),
    };
    let range = match api_range(&request.api_range) {
        Some(range) => range,
        None => return refusal(StatusCode::BAD_REQUEST, "invalid_request"),
    };
    let version = semver::Version::parse(crate::api::API_VERSION)
        .expect("the compiled API version is valid semver");
    if !range.matches(&version) {
        return refusal(StatusCode::UPGRADE_REQUIRED, "unsupported_version");
    }

    let checking = Instant::now();
    state.reap_ended();
    let limit = opening_limit(&state.openings.lock().unwrap(), &authority.identity);
    trace.capacity(checking, limit);
    if limit.is_some() {
        return refusal(StatusCode::TOO_MANY_REQUESTS, "overloaded");
    }
    let caller = VerifiedCaller::verified_http(
        authority.identity.clone(),
        authority.deadline,
        authority.live.clone(),
    );
    let session = match state.execution.sessions().open(caller) {
        Ok(session) => session,
        Err(_) => return refusal(StatusCode::UNAUTHORIZED, "invalid_credential"),
    };
    let response_caller = VerifiedCaller::verified_http(
        authority.identity.clone(),
        authority.deadline,
        authority.live.clone(),
    );
    let response_authorization = match state
        .execution
        .sessions()
        .resume_with_request_authority(response_caller, session.id())
    {
        Ok((_, authorization)) => authorization,
        Err(_) => {
            state.execution.sessions().close(&session);
            return refusal(StatusCode::UNAUTHORIZED, "invalid_credential");
        }
    };
    #[cfg(test)]
    if let Some(observer) = state.open_observer.lock().unwrap().clone() {
        observer();
    }
    let greeting = match state.execution.greeting(&session) {
        Ok(greeting) => greeting,
        Err(_) => {
            state.execution.sessions().close(&session);
            return refusal(StatusCode::UNAUTHORIZED, "invalid_credential");
        }
    };
    let generation = uuid::Uuid::new_v4().to_string();
    let session_id = session.id().to_owned();
    let (response, legacy_voice) = opening_body(
        state,
        &session_id,
        &generation,
        greeting,
        authority.deadline,
        &authority,
        LegacyVoiceOffer::New,
    );
    let checking = Instant::now();
    let limit;
    let publish_error = {
        let mut openings = state.openings.lock().unwrap();
        limit = opening_limit(&openings, &authority.identity);
        if !state.accepting.load(Ordering::SeqCst) {
            Some(refusal(StatusCode::UNAUTHORIZED, "invalid_credential"))
        } else if limit.is_some() {
            Some(refusal(StatusCode::TOO_MANY_REQUESTS, "overloaded"))
        } else {
            openings.insert(
                session_id,
                MountedOpening {
                    credential: Arc::new(Mutex::new(renewal::OpeningCredential::new(&authority))),
                    trace: trace.clone(),
                    session: session.clone(),
                    generation,
                    identity: authority.identity.clone(),
                    budget: Arc::new(super::limits::OpeningBudget::default()),
                    streams: Arc::default(),
                    renewal_slots: Arc::new(Semaphore::new(renewal::MAX_OPENING_RENEWALS)),
                    voice_scope: Arc::new(AtomicBool::new(
                        authority.ensure_interactive_scope().is_ok(),
                    )),
                    legacy_voice,
                },
            );
            None
        }
    };
    trace.capacity(checking, limit);
    if let Some(error) = publish_error {
        state.execution.sessions().close(&session);
        return error;
    }
    // The verifier can look up Openings while verifying. Enter it only after
    // releasing the registry mutex used to publish this Opening.
    state
        .verifier
        .remember_opening(&authority.identity, &session);
    let deadline = response_authorization
        .deadline()
        .expect("verified HTTP opening authorization has a deadline");
    let ticket = output.bind(
        Arc::new(move || response_authorization.is_valid()),
        Arc::new(move || deadline),
        session.opening().clone(),
    );
    let encoded = match serde_json::to_vec(&response) {
        Ok(encoded) => encoded,
        Err(_) => return refusal(StatusCode::INTERNAL_SERVER_ERROR, "invalid_configuration"),
    };
    let bytes = super::body::authority_bytes(encoded, ticket);
    let mut response = Response::new(Body::from(bytes));
    *response.status_mut() = StatusCode::CREATED;
    response
        .headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    response
}

/// A renewal keeps the same Opening. An older client cannot identify a newer
/// legacy offer in its ticket, so only a new Opening can capture one.
enum LegacyVoiceOffer<'a> {
    New,
    Pinned(Option<&'a VoiceSelection>),
}

/// The Opening both `POST /v1/sessions` and its renewal reply with.
fn opening_body(
    state: &HttpState,
    session_id: &str,
    generation: &str,
    mut greeting: serde_json::Value,
    deadline: Instant,
    authority: &VerifiedAuthority,
    legacy: LegacyVoiceOffer<'_>,
) -> (serde_json::Value, Option<VoiceSelection>) {
    let voice_mounted = state
        .voice
        .as_ref()
        .filter(|_| authority.ensure_interactive_scope().is_ok());
    let mut operation_ids = super::routes::manifest()
        .operations
        .iter()
        .filter(|operation| {
            !crate::api::UNADVERTISED_CAPABILITIES.contains(&operation.method.as_str())
                && (operation.method != voice_services::METHOD || voice_mounted.is_some())
        })
        .map(|operation| operation.operation_id.as_str())
        .collect::<Vec<_>>();
    if state.execution.offers_v2() {
        operation_ids.extend(crate::api::v2::operations().map(|operation| operation.id));
        if let Some(capabilities) = greeting["capabilities"].as_array_mut() {
            capabilities.extend(crate::api::v2::operations().map(|operation| json!(operation.id)));
        }
    }
    let mut transport = json!({
        "resource_manifest_version": super::routes::manifest().version,
        "operation_ids": operation_ids,
        "terminal": "webrtc",
        "durable_events": false,
        "application_events": {
            "version": 2,
            "protocol": super::listener::terminal_upgrade::EVENTS_PROTOCOL,
            "changed_data": state.execution.offers_v2(),
        },
        "asset_stream": {"version": 1},
        "library_asset_stream": {"version": 1},
    });
    if state.terminal_tickets.is_some() {
        transport["terminal_websocket"] = json!({
            "version": 1,
            "protocol": super::listener::terminal_upgrade::PROTOCOL,
        });
    }
    let legacy_voice = voice_mounted.and_then(|mount| {
        transport["voice_websocket"] = json!({
            "version": 1,
            "protocol": crate::voice::PROTOCOL,
        });
        advertise_voice(mount, &mut greeting, legacy)
    });
    (
        json!({
            "session_id": session_id,
            "opening_generation": generation,
            "greeting": greeting,
            "grant_expires_at": grant_expiry(deadline),
            "transport": transport,
        }),
        legacy_voice,
    )
}

fn advertise_voice(
    mount: &VoiceMount,
    greeting: &mut serde_json::Value,
    legacy: LegacyVoiceOffer<'_>,
) -> Option<VoiceSelection> {
    let offered = mount.service.advertise(greeting);
    let LegacyVoiceOffer::Pinned(pinned) = legacy else {
        return offered;
    };
    if let (Some(pinned), Some(offered)) = (pinned, &offered) {
        if pinned.same_generation(offered) {
            return Some(offered.clone());
        }
    }
    if let Some(object) = greeting.as_object_mut() {
        object.remove("voice");
    }
    if let Some(capabilities) = greeting["capabilities"].as_array_mut() {
        capabilities.retain(|capability| capability != "voice.duplex.v1");
    }
    None
}

fn api_range(raw: &str) -> Option<semver::VersionReq> {
    if raw.len() > 128 || raw.chars().any(char::is_control) {
        return None;
    }
    let comparators: Vec<_> = raw.split_ascii_whitespace().collect();
    let normalized = if comparators.len() > 1 && !raw.contains(',') {
        comparators.join(", ")
    } else {
        raw.to_owned()
    };
    semver::VersionReq::parse(&normalized).ok()
}

fn grant_expiry(deadline: Instant) -> String {
    let remaining = deadline.saturating_duration_since(Instant::now());
    let expiry = time::OffsetDateTime::now_utc()
        + time::Duration::try_from(remaining).unwrap_or(time::Duration::MAX);
    expiry
        .format(&time::format_description::well_known::Rfc3339)
        .expect("UTC grant deadline formats as RFC3339")
}

fn body_refusal(error: super::body::BodyError) -> Response {
    let (status, code) = body_error(error);
    refusal(status, code)
}

fn body_error(error: super::body::BodyError) -> (StatusCode, &'static str) {
    match error {
        super::body::BodyError::TooLarge => (StatusCode::PAYLOAD_TOO_LARGE, "request_too_large"),
        super::body::BodyError::Timeout => (StatusCode::REQUEST_TIMEOUT, "timeout"),
        super::body::BodyError::Unauthorized => (StatusCode::UNAUTHORIZED, "invalid_credential"),
        super::body::BodyError::InvalidJson
        | super::body::BodyError::Disconnected
        | super::body::BodyError::Encoding => (StatusCode::BAD_REQUEST, "invalid_request"),
    }
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    let mut values = headers.get_all(AUTHORIZATION).iter();
    let value = values.next()?.to_str().ok()?;
    if values.next().is_some() {
        return None;
    }
    let token = value.strip_prefix("Bearer ")?;
    (!token.is_empty()).then_some(token)
}

fn exact_header<'a>(headers: &'a HeaderMap, name: &str) -> Result<Option<&'a str>, ()> {
    let mut values = headers.get_all(name).iter();
    let Some(value) = values.next() else {
        return Ok(None);
    };
    let value = value.to_str().map_err(|_| ())?;
    if values.next().is_some() {
        return Err(());
    }
    Ok(Some(value))
}

fn request_metadata(headers: &HeaderMap) -> HttpResult<RequestMetadata> {
    let request_id = exact_header(headers, "X-Build-Request-Id")
        .map_err(|_| refusal(StatusCode::BAD_REQUEST, "invalid_request"))?
        .map(str::to_owned)
        .filter(|value| !value.is_empty() && value.len() <= 128);
    if headers.contains_key("X-Build-Request-Id") && request_id.is_none() {
        return Err(refusal(StatusCode::BAD_REQUEST, "invalid_request").into());
    }
    let priority = match exact_header(headers, "X-Build-Priority")
        .map_err(|_| refusal(StatusCode::BAD_REQUEST, "invalid_request"))?
    {
        None | Some("user") => crate::timing::Priority::Foreground,
        Some("background") => crate::timing::Priority::Background,
        Some(_) => return Err(refusal(StatusCode::BAD_REQUEST, "invalid_request").into()),
    };
    let operation_id = exact_header(headers, "Idempotency-Key")
        .map_err(|_| refusal(StatusCode::BAD_REQUEST, "invalid_request"))?;
    let after = exact_header(headers, "X-Build-After")
        .map_err(|_| refusal(StatusCode::BAD_REQUEST, "invalid_request"))?;
    let write = match (operation_id, after) {
        (None, None) => None,
        (None, Some(_)) => return Err(refusal(StatusCode::BAD_REQUEST, "invalid_request").into()),
        (Some(operation_id), after) => {
            let mut value = json!({"operation_id": operation_id});
            if let Some(after) = after {
                value["after"] = serde_json::from_str(after)
                    .map_err(|_| refusal(StatusCode::BAD_REQUEST, "invalid_request"))?;
            }
            Some(
                serde_json::from_value(value)
                    .map_err(|_| refusal(StatusCode::BAD_REQUEST, "invalid_request"))?,
            )
        }
    };
    Ok(RequestMetadata {
        request_id,
        priority,
        write,
    })
}

fn route_refusal(error: super::routes::RouteError) -> Response {
    match error {
        super::routes::RouteError::NotFound => refusal(StatusCode::NOT_FOUND, "not_found"),
        super::routes::RouteError::MethodNotAllowed { allow } => {
            let mut response = refusal(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed");
            if let Ok(value) = HeaderValue::from_str(&allow.join(", ")) {
                response.headers_mut().insert(ALLOW, value);
            }
            response
        }
        super::routes::RouteError::InvalidParams { .. } => {
            refusal(StatusCode::BAD_REQUEST, "invalid_params")
        }
    }
}

fn api_refusal(error: crate::api::ApiError) -> Response {
    let status = match error.code() {
        "not_found" => StatusCode::NOT_FOUND,
        "already_exists" | "locked" | "conflict" | "stale_version" | "stale_body"
        | "stale_secret_refs" => StatusCode::CONFLICT,
        "busy" => StatusCode::TOO_MANY_REQUESTS,
        "unavailable" => StatusCode::SERVICE_UNAVAILABLE,
        "internal" => StatusCode::INTERNAL_SERVER_ERROR,
        _ => StatusCode::BAD_REQUEST,
    };
    refusal(status, error.code())
}

fn auth_refusal(error: AuthError) -> Response {
    match error {
        AuthError::InvalidCredential
        | AuthError::Expired
        | AuthError::Closed
        | AuthError::BindingMismatch => refusal(StatusCode::UNAUTHORIZED, "invalid_credential"),
        AuthError::ForbiddenScope => refusal(StatusCode::FORBIDDEN, "forbidden_scope"),
        AuthError::Overloaded => refusal(StatusCode::TOO_MANY_REQUESTS, "overloaded"),
        AuthError::Unavailable | AuthError::IssuerOutage => {
            refusal(StatusCode::SERVICE_UNAVAILABLE, "unavailable")
        }
        AuthError::InvalidConfiguration => {
            refusal(StatusCode::INTERNAL_SERVER_ERROR, "invalid_configuration")
        }
    }
}

fn refusal(status: StatusCode, code: &'static str) -> Response {
    (status, axum::Json(error_body(code))).into_response()
}

fn error_body(code: &'static str) -> serde_json::Value {
    json!({
        "error": code,
        "error_code": code,
        "retryable": matches!(code, "busy" | "overloaded" | "unavailable" | "timeout"),
    })
}

#[cfg(test)]
pub(crate) use tests::secret_qualification::HttpQualification;

#[cfg(test)]
mod tests {
    pub(super) mod advertised;
    mod asset_stream;
    mod discovery;
    mod large_calls;
    mod planning_reads;
    mod project_details;
    mod project_unread;
    mod secret_edit;
    pub(super) mod secret_qualification;
    mod subscriptions;
    mod task_secret_guard;

    use super::*;
    use crate::app::AppMutex;
    use crate::http::test_time::{with_manual_time, WALL_CLOCK_TEST_TIMEOUT};
    use crate::{execution::FrameHandler, timing::FrameClock};
    use axum::{body::Body, http::header::CONTENT_TYPE};
    use futures_util::stream;
    use serde_json::json;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tower::ServiceExt;

    struct WitnessVerifier {
        calls: Arc<AtomicUsize>,
        authority: Option<VerifiedAuthority>,
    }

    struct NeverWakeWriter;

    impl tokio::io::AsyncWrite for NeverWakeWriter {
        fn poll_write(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
            _buf: &[u8],
        ) -> std::task::Poll<std::io::Result<usize>> {
            std::task::Poll::Pending
        }

        fn poll_flush(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            std::task::Poll::Pending
        }

        fn poll_shutdown(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            std::task::Poll::Pending
        }
    }

    #[derive(Clone, Copy)]
    enum GatedPollKind {
        Write,
        Flush,
        Shutdown,
    }

    struct GatedPollWriter {
        kind: GatedPollKind,
        entered: Option<std::sync::mpsc::SyncSender<()>>,
        release: Arc<Mutex<std::sync::mpsc::Receiver<()>>>,
    }

    impl GatedPollWriter {
        fn block(&mut self, kind: GatedPollKind) {
            if std::mem::discriminant(&self.kind) != std::mem::discriminant(&kind) {
                return;
            }
            if let Some(entered) = self.entered.take() {
                entered.send(()).unwrap();
                self.release
                    .lock()
                    .unwrap()
                    .recv_timeout(std::time::Duration::from_secs(2))
                    .expect("matrix controller releases the bounded output poll");
            }
        }
    }

    impl tokio::io::AsyncWrite for GatedPollWriter {
        fn poll_write(
            mut self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
            buf: &[u8],
        ) -> std::task::Poll<std::io::Result<usize>> {
            self.block(GatedPollKind::Write);
            std::task::Poll::Ready(Ok(buf.len()))
        }

        fn poll_flush(
            mut self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            self.block(GatedPollKind::Flush);
            std::task::Poll::Ready(Ok(()))
        }

        fn poll_shutdown(
            mut self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            self.block(GatedPollKind::Shutdown);
            std::task::Poll::Ready(Ok(()))
        }
    }

    #[async_trait]
    impl GrantVerifier for WitnessVerifier {
        /// Scripted, with no cache: every lookup is already fresh.
        async fn revalidate(
            &self,
            bearer: &str,
            _source: Option<std::net::IpAddr>,
            _opening_renewal: Option<OpeningRenewalPermit>,
        ) -> Result<VerifiedAuthority, AuthError> {
            self.verify(bearer, None).await
        }

        async fn verify(
            &self,
            _bearer: &str,
            _source: Option<std::net::IpAddr>,
        ) -> Result<VerifiedAuthority, AuthError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.authority.clone().ok_or(AuthError::InvalidCredential)
        }
    }

    struct PairVerifier {
        a_live: Arc<AtomicBool>,
        b_live: Arc<AtomicBool>,
        a_lifetime: std::time::Duration,
        b_lifetime: std::time::Duration,
        b_deadline: Option<Arc<Mutex<Option<Instant>>>>,
        b_fixed_lifetime: Option<std::time::Duration>,
        family_live: Arc<AtomicBool>,
    }

    #[async_trait]
    impl GrantVerifier for PairVerifier {
        /// Scripted, with no cache: every lookup is already fresh.
        async fn revalidate(
            &self,
            bearer: &str,
            _source: Option<std::net::IpAddr>,
            _opening_renewal: Option<OpeningRenewalPermit>,
        ) -> Result<VerifiedAuthority, AuthError> {
            self.verify(bearer, None).await
        }

        async fn verify(
            &self,
            bearer: &str,
            _source: Option<std::net::IpAddr>,
        ) -> Result<VerifiedAuthority, AuthError> {
            match bearer {
                "grant-a" => Ok(pair_authority(
                    self.a_live.clone(),
                    self.family_live.clone(),
                    self.a_lifetime,
                )),
                "grant-b" => {
                    let mut authority = pair_authority(
                        self.b_live.clone(),
                        self.family_live.clone(),
                        self.b_lifetime,
                    );
                    if self.b_fixed_lifetime.is_none() {
                        if let Some(deadline) = &self.b_deadline {
                            let mut deadline = deadline.lock().unwrap();
                            authority.deadline =
                                *deadline.get_or_insert_with(|| Instant::now() + self.b_lifetime);
                        }
                    }
                    Ok(authority)
                }
                "grant-b-expiring" => {
                    let lifetime = self.b_fixed_lifetime.ok_or(AuthError::InvalidCredential)?;
                    let mut authority =
                        pair_authority(self.b_live.clone(), self.family_live.clone(), lifetime);
                    if let Some(deadline) = &self.b_deadline {
                        let mut deadline = deadline.lock().unwrap();
                        authority.deadline =
                            *deadline.get_or_insert_with(|| Instant::now() + lifetime);
                    }
                    Ok(authority)
                }
                _ => Err(AuthError::InvalidCredential),
            }
        }
    }

    fn pair_authority(
        token_live: Arc<AtomicBool>,
        family_live: Arc<AtomicBool>,
        lifetime: std::time::Duration,
    ) -> VerifiedAuthority {
        let mut authority = authority_with(Arc::new(AtomicBool::new(true)), lifetime);
        authority.live = Arc::new(move || {
            token_live.load(Ordering::SeqCst) && family_live.load(Ordering::SeqCst)
        });
        authority
    }

    fn authority() -> VerifiedAuthority {
        authority_with(
            Arc::new(AtomicBool::new(true)),
            std::time::Duration::from_secs(60),
        )
    }

    fn authority_with(live: Arc<AtomicBool>, lifetime: std::time::Duration) -> VerifiedAuthority {
        VerifiedAuthority {
            identity: HttpIdentity {
                issuer: "https://account.example".into(),
                account_id: "account-1".into(),
                device_id: "device-1".into(),
                family_id: "family-1".into(),
                origin: "https://device.example".into(),
                endpoint_epoch: "endpoint-1".into(),
                authorization_epoch: 1,
            },
            deadline: Instant::now() + lifetime,
            live: Arc::new(move || live.load(Ordering::SeqCst)),
            scopes: vec!["bridge:read".into(), "bridge:write".into()].into(),
            credential_digest: [0; 32],
            changed: Arc::default(),
        }
    }

    fn execution() -> Arc<ExecutionService> {
        ExecutionService::new(
            FrameHandler::new(
                FrameClock::new(),
                |_, frame, _| json!({"id": frame.payload["id"], "ok": true, "result": {}}),
            )
            .with_greeting_reads(
                |epoch| json!({"api_version": crate::api::API_VERSION, "bridge_epoch": epoch}),
            ),
        )
    }

    fn blocking_handler(
        clock: Arc<FrameClock>,
    ) -> (
        FrameHandler,
        tokio::sync::mpsc::UnboundedReceiver<()>,
        std::sync::mpsc::SyncSender<()>,
        Arc<AtomicUsize>,
    ) {
        let (entered_tx, entered_rx) = tokio::sync::mpsc::unbounded_channel();
        let (release_tx, release_rx) = std::sync::mpsc::sync_channel(1);
        let release_rx = Arc::new(Mutex::new(release_rx));
        let calls = Arc::new(AtomicUsize::new(0));
        let call_count = calls.clone();
        let handler = FrameHandler::new(clock, move |_, frame, _| {
            if call_count.fetch_add(1, Ordering::SeqCst) == 0 {
                entered_tx.send(()).unwrap();
                release_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(WALL_CLOCK_TEST_TIMEOUT)
                    .expect("the HTTP test releases its blocked handler");
            }
            json!({"id": frame.payload["id"], "ok": true, "result": {}})
        })
        .with_greeting_reads(
            |epoch| json!({"api_version": crate::api::API_VERSION, "bridge_epoch": epoch}),
        );
        (handler, entered_rx, release_tx, calls)
    }

    fn retirement_lifetime(expires: bool) -> std::time::Duration {
        if expires {
            std::time::Duration::from_millis(40)
        } else {
            std::time::Duration::from_secs(60)
        }
    }

    async fn retire_test_grant(expires: bool, live: &AtomicBool) {
        if expires {
            tokio::time::advance(retirement_lifetime(true)).await;
        } else {
            live.store(false, Ordering::SeqCst);
        }
    }

    async fn wait_for_queued_request(clock: &FrameClock) {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while clock.stats()["queue_depth"] != 1 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("request A is queued before grant B renews the opening");
    }

    async fn wait_for_pending_output(output: &super::super::listener::OutputAuthority) {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while !output.has_pending_write() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("encoded A output is pending before grant B retires");
    }

    async fn wait_for_channel(receiver: std::sync::mpsc::Receiver<()>, message: &'static str) {
        tokio::task::spawn_blocking(move || {
            receiver
                .recv_timeout(std::time::Duration::from_secs(2))
                .expect(message)
        })
        .await
        .unwrap();
    }

    async fn observe_early_close(
        receiver: std::sync::mpsc::Receiver<()>,
    ) -> (bool, Option<std::sync::mpsc::Receiver<()>>) {
        tokio::task::spawn_blocking(move || {
            match receiver.recv_timeout(std::time::Duration::from_millis(50)) {
                Ok(()) => (true, None),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => (false, Some(receiver)),
                Err(error) => panic!("close completion channel failed: {error}"),
            }
        })
        .await
        .unwrap()
    }

    async fn wait_for_close(receiver: Option<std::sync::mpsc::Receiver<()>>) {
        if let Some(receiver) = receiver {
            wait_for_channel(
                receiver,
                "close completes after the bounded poll releases its gate",
            )
            .await;
        }
    }

    fn expected_poll_result(kind: GatedPollKind, written: usize) -> usize {
        if matches!(kind, GatedPollKind::Write) {
            written
        } else {
            0
        }
    }

    fn settings_request(session_id: &str, token: &str, body: &'static str) -> Request<Body> {
        let mut request = Request::patch("/v1/settings")
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .header(CONTENT_TYPE, "application/json")
            .header("X-Build-Session", session_id)
            .body(Body::from(body))
            .unwrap();
        request
            .extensions_mut()
            .insert(super::super::listener::OutputAuthority::default());
        request
    }

    fn health_request(
        session_id: &str,
        token: &str,
        output: super::super::listener::OutputAuthority,
    ) -> Request<Body> {
        let mut request = Request::get("/v1/health")
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .header("X-Build-Session", session_id)
            .body(Body::empty())
            .unwrap();
        request.extensions_mut().insert(output);
        request
    }

    async fn run_gated_poll(
        kind: GatedPollKind,
        mut io: super::super::listener::BoundedIo<GatedPollWriter>,
        bytes: Vec<u8>,
    ) -> (
        std::io::Result<usize>,
        super::super::listener::BoundedIo<GatedPollWriter>,
    ) {
        let result = match kind {
            GatedPollKind::Write => io.write(&bytes).await,
            GatedPollKind::Flush => io.flush().await.map(|()| 0),
            GatedPollKind::Shutdown => io.shutdown().await.map(|()| 0),
        };
        (result, io)
    }

    async fn write_and_flush_duplex(
        mut io: super::super::listener::BoundedIo<tokio::io::DuplexStream>,
        bytes: Vec<u8>,
    ) -> std::io::Result<()> {
        io.write_all(&bytes).await?;
        io.flush().await
    }

    async fn drain_duplex(mut peer: tokio::io::DuplexStream) -> Vec<u8> {
        let mut drained = Vec::new();
        peer.read_to_end(&mut drained).await.unwrap();
        drained
    }

    #[track_caller]
    fn assert_test_eq<T>(actual: T, expected: T, message: &str)
    where
        T: std::fmt::Debug + PartialEq,
    {
        assert_eq!(actual, expected, "{message}");
    }

    #[track_caller]
    fn assert_test(condition: bool, message: &str) {
        assert!(condition, "{message}");
    }

    async fn resource_json(
        app: &Router,
        method: &str,
        uri: impl AsRef<str>,
        session_id: &str,
        body: Option<serde_json::Value>,
    ) -> (StatusCode, serde_json::Value) {
        resource_json_with_token(app, method, uri, session_id, body, "account-bound-token").await
    }

    async fn resource_json_with_token(
        app: &Router,
        method: &str,
        uri: impl AsRef<str>,
        session_id: &str,
        body: Option<serde_json::Value>,
        token: &str,
    ) -> (StatusCode, serde_json::Value) {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri.as_ref())
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .header("X-Build-Session", session_id);
        let body = match body {
            Some(body) => {
                builder = builder.header(CONTENT_TYPE, "application/json");
                Body::from(serde_json::to_vec(&body).unwrap())
            }
            None => Body::empty(),
        };
        let mut request = builder.body(body).unwrap();
        request
            .extensions_mut()
            .insert(super::super::listener::OutputAuthority::default());
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 9 * 1024 * 1024)
            .await
            .unwrap();
        (status, serde_json::from_slice(&bytes).unwrap())
    }

    #[tokio::test]
    async fn session_open_rejects_missing_bearer_before_body_or_verifier() {
        let calls = Arc::new(AtomicUsize::new(0));
        let app = router_with(
            execution(),
            Arc::new(WitnessVerifier {
                calls: calls.clone(),
                authority: None,
            }),
        );
        let response = app
            .oneshot(
                Request::post("/v1/sessions")
                    .header(CONTENT_TYPE, "application/json")
                    .body(Body::from("{not-json"))
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn verified_session_open_returns_shared_execution_greeting() {
        let calls = Arc::new(AtomicUsize::new(0));
        let app = router_with(
            execution(),
            Arc::new(WitnessVerifier {
                calls: calls.clone(),
                authority: Some(authority()),
            }),
        );
        let response = app
            .oneshot(open_request(Body::from(
                r#"{"api_range":">=3.0.0 <4.0.0"}"#,
            )))
            .await
            .unwrap();

        assert_eq!(response.status(), StatusCode::CREATED);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        let opening: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(opening["greeting"]["api_version"], crate::api::API_VERSION);
        assert!(opening["session_id"]
            .as_str()
            .is_some_and(|id| !id.is_empty()));
        assert!(opening["opening_generation"]
            .as_str()
            .is_some_and(|generation| !generation.is_empty()));
        assert_eq!(opening["transport"]["resource_manifest_version"], 1);
        assert_eq!(opening["transport"]["terminal"], "webrtc");
        assert_eq!(opening["transport"]["durable_events"], false);
    }

    #[tokio::test]
    async fn default_mount_advertises_terminal_wss_on_post_and_patch() {
        let app = router_with(
            execution(),
            Arc::new(WitnessVerifier {
                calls: Arc::default(),
                authority: Some(authority()),
            }),
        );
        let (status, opened) = resource_json(
            &app,
            "POST",
            "/v1/sessions",
            "",
            Some(json!({"api_range": ">=3.24.0 <4.0.0"})),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{opened:?}");
        let session_id = opened["session_id"].as_str().unwrap();
        let (status, renewed) = resource_json(
            &app,
            "PATCH",
            format!("/v1/sessions/{session_id}"),
            session_id,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{renewed:?}");
        for opening in [opened, renewed] {
            assert_eq!(opening["transport"]["terminal"], "webrtc");
            assert_eq!(
                opening["transport"]["terminal_websocket"],
                json!({"version": 1, "protocol": "build.term.v1"})
            );
        }
    }

    #[tokio::test]
    async fn expired_openings_are_reclaimed_before_family_quota_is_counted() {
        struct ReplacingVerifier {
            calls: AtomicUsize,
            old_live: Arc<AtomicBool>,
        }
        #[async_trait]
        impl GrantVerifier for ReplacingVerifier {
            /// Scripted, with no cache: every lookup is already fresh.
            async fn revalidate(
                &self,
                bearer: &str,
                _source: Option<std::net::IpAddr>,
                _opening_renewal: Option<OpeningRenewalPermit>,
            ) -> Result<VerifiedAuthority, AuthError> {
                self.verify(bearer, None).await
            }

            async fn verify(
                &self,
                _bearer: &str,
                _source: Option<std::net::IpAddr>,
            ) -> Result<VerifiedAuthority, AuthError> {
                let call = self.calls.fetch_add(1, Ordering::SeqCst);
                let live = if call < MAX_FAMILY_OPENINGS {
                    self.old_live.clone()
                } else {
                    Arc::new(AtomicBool::new(true))
                };
                Ok(authority_with(live, std::time::Duration::from_secs(60)))
            }
        }

        let old_live = Arc::new(AtomicBool::new(true));
        let app = router_with(
            execution(),
            Arc::new(ReplacingVerifier {
                calls: AtomicUsize::new(0),
                old_live: old_live.clone(),
            }),
        );
        for _ in 0..MAX_FAMILY_OPENINGS {
            let response = app
                .clone()
                .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::CREATED);
        }
        old_live.store(false, Ordering::SeqCst);
        let replacement = app
            .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
            .await
            .unwrap();
        assert_eq!(replacement.status(), StatusCode::CREATED);
    }

    #[tokio::test]
    async fn authenticated_health_resource_uses_the_shared_execution_service() {
        let app = router_with(
            execution(),
            Arc::new(WitnessVerifier {
                calls: Arc::new(AtomicUsize::new(0)),
                authority: Some(authority()),
            }),
        );
        let opened = app
            .clone()
            .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
            .await
            .unwrap();
        assert_eq!(opened.status(), StatusCode::CREATED);
        let session_id = opening_id(opened).await;

        let mut request = Request::get("/v1/health")
            .header(AUTHORIZATION, "Bearer account-bound-token")
            .header("X-Build-Session", session_id)
            .body(Body::empty())
            .unwrap();
        request
            .extensions_mut()
            .insert(super::super::listener::OutputAuthority::default());
        let response = app.oneshot(request).await.unwrap();

        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        let reply: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(reply["ok"], true);
    }

    #[tokio::test]
    async fn mounted_models_resource_honors_only_the_explicit_dynamic_catalog_accept_value() {
        let dir = tempfile::tempdir().unwrap();
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../../fixtures/api/v1/models.list.json"))
                .unwrap();
        let contract = &fixture["dynamic_catalog"];
        let mut open_code = contract["dynamic_harnesses"][0].clone();
        open_code["complete"] = serde_json::json!(false);
        let aware = serde_json::json!([open_code]);
        let legacy = serde_json::json!([contract["partial_offer"]]);
        let readings = crate::harness::installed::Readings::inert();
        for offer in [&aware[0], &legacy[0]] {
            readings.publish_dynamic_offer(serde_json::from_value(offer.clone()).unwrap());
        }
        let state = crate::app::AppState::new_unrooted(
            dir.path().join("worktrees"),
            "main",
            true,
            "/tmp/dynamic-catalog-test.sock",
        )
        .with_cli_readings(readings)
        .shared();
        let app = router_with(
            ExecutionService::new(crate::app::AppState::handler(state)),
            Arc::new(WitnessVerifier {
                calls: Arc::new(AtomicUsize::new(0)),
                authority: Some(authority()),
            }),
        );
        let opened = app
            .clone()
            .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
            .await
            .unwrap();
        assert_eq!(opened.status(), StatusCode::CREATED);
        let body = axum::body::to_bytes(opened.into_body(), 64 * 1024)
            .await
            .unwrap();
        let opening: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(!opening["greeting"]["capabilities"]
            .as_array()
            .unwrap()
            .contains(&contract["capability"]));
        let session_id = opening["session_id"].as_str().unwrap();
        let accept = contract["http_accept"].as_str().unwrap();
        for (accept, expected, extended) in [
            ("application/json", None, None),
            (accept, Some(&legacy), Some(&aware)),
        ] {
            let mut request = Request::get("/v1/models")
                .header(AUTHORIZATION, "Bearer account-bound-token")
                .header("X-Build-Session", session_id)
                .header(ACCEPT, accept)
                .body(Body::empty())
                .unwrap();
            request
                .extensions_mut()
                .insert(super::super::listener::OutputAuthority::default());
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let body = axum::body::to_bytes(response.into_body(), 64 * 1024)
                .await
                .unwrap();
            let reply: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(reply["ok"], true);
            assert_eq!(reply["result"].get("dynamic_harnesses"), expected);
            assert_eq!(
                reply["result"].get("dynamic_harnesses_with_completeness"),
                extended
            );
        }
    }

    #[tokio::test]
    async fn mounted_resources_apply_real_task_file_and_agent_effects() {
        let dir = tempfile::tempdir().unwrap();
        let state_root = std::fs::canonicalize(dir.path()).unwrap();
        let repo = crate::git_fixture::init_repo_named(&state_root, "repo");
        std::fs::write(repo.join("mounted.txt"), "mounted resource\n").unwrap();
        let context = crate::harness::HarnessContext::resolved(
            state_root.join("mcp.sock"),
            state_root.clone(),
        )
        .unwrap();
        let mut app_state = crate::app::AppState::new_unrooted_configured(
            state_root.join("worktrees"),
            "main",
            true,
            context,
        )
        .with_task_store(state_root.join("store"))
        .unwrap();
        let project_id = app_state.add_project(repo, "main".into());
        let app_state = Arc::new(AppMutex::new(app_state));
        let execution = ExecutionService::new(crate::app::AppState::handler(app_state));
        let runtime = runtime_with(
            execution,
            Arc::new(WitnessVerifier {
                calls: Arc::new(AtomicUsize::new(0)),
                authority: Some(authority()),
            }),
        );
        let app = runtime.router();
        let opened = app
            .clone()
            .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
            .await
            .unwrap();
        let session_id = opening_id(opened).await;

        let (status, created) = resource_json(
            &app,
            "POST",
            format!("/v1/projects/{project_id}/tasks"),
            &session_id,
            Some(json!({"title":"Mounted resource task"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created:?}");
        assert_eq!(created["ok"], true, "{created:?}");
        let task_id = created["result"]["task"]["id"].as_str().unwrap().to_owned();
        let (status, read_task) = resource_json(
            &app,
            "GET",
            format!("/v1/tasks/{task_id}"),
            &session_id,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{read_task:?}");
        assert_eq!(
            read_task["result"]["task"]["title"],
            "Mounted resource task"
        );

        let (status, file) = resource_json(
            &app,
            "POST",
            "/v1/files/content-queries",
            &session_id,
            Some(json!({"project_id":project_id,"path":"mounted.txt"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{file:?}");
        assert_eq!(file["ok"], true, "{file:?}");
        assert_eq!(file["result"]["content_b64"], "bW91bnRlZCByZXNvdXJjZQo=");

        let (status, workspace) = resource_json(
            &app,
            "POST",
            "/v1/workspaces",
            &session_id,
            Some(json!({"project_id":project_id,"name":"mounted-agent","isolation":"worktree"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{workspace:?}");
        let workspace_id = workspace["result"]["workspace_id"].as_str().unwrap();
        let (status, conversation) = resource_json(
            &app,
            "POST",
            format!("/v1/workspaces/{workspace_id}/conversation"),
            &session_id,
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{conversation:?}");
        let run_id = conversation["result"]["run_id"].as_str().unwrap();
        let (status, started) = resource_json(
            &app,
            "POST",
            "/v1/agent-starts",
            &session_id,
            Some(json!({"id":run_id})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{started:?}");
        assert_eq!(started["ok"], true, "{started:?}");
        assert!(started["result"]["term_id"]
            .as_str()
            .is_some_and(|term_id| term_id.starts_with("agent:")));
        runtime.shutdown();
    }

    #[tokio::test]
    async fn sync_post_resources_return_scope_removed_after_project_deletion() {
        let dir = tempfile::tempdir().unwrap();
        let state_root = std::fs::canonicalize(dir.path()).unwrap();
        let repo = crate::git_fixture::init_repo_named(&state_root, "sync-repo");
        let context = crate::harness::HarnessContext::resolved(
            state_root.join("mcp.sock"),
            state_root.clone(),
        )
        .unwrap();
        let mut app_state = crate::app::AppState::new_unrooted_configured(
            state_root.join("worktrees"),
            "main",
            true,
            context,
        )
        .with_task_store(state_root.join("store"))
        .unwrap();
        let project_id = app_state.add_project(repo, "main".into());
        let state = Arc::new(AppMutex::new(app_state));
        let execution = ExecutionService::new(crate::app::AppState::handler(Arc::clone(&state)));
        let runtime = runtime_with(
            execution,
            Arc::new(WitnessVerifier {
                calls: Arc::new(AtomicUsize::new(0)),
                authority: Some(authority()),
            }),
        );
        let app = runtime.router();
        let opened = app
            .clone()
            .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
            .await
            .unwrap();
        let session_id = opening_id(opened).await;
        let (status, created) = resource_json(
            &app,
            "POST",
            format!("/v1/projects/{project_id}/tasks"),
            &session_id,
            Some(json!({"title":"HTTP removed scope"})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let task_id = created["result"]["task"]["id"].as_str().unwrap().to_owned();
        let project_scope = json!({"kind":"project_tasks","project_id":project_id});
        let task_scope = json!({"kind":"task","task_id":task_id});
        let mut cursors = Vec::new();
        for scope in [&project_scope, &task_scope] {
            let (status, snapshot) = resource_json(
                &app,
                "POST",
                "/v1/sync/snapshot-queries",
                &session_id,
                Some(json!({"scope":scope})),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{snapshot}");
            cursors.push(snapshot["result"]["cursor"].as_str().unwrap().to_owned());
        }
        let (status, deleted) = resource_json(
            &app,
            "DELETE",
            format!("/v1/projects/{project_id}"),
            &session_id,
            Some(json!({"confirm":true})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{deleted}");
        for (scope, cursor) in [project_scope, task_scope].into_iter().zip(cursors) {
            let (status, changes) = resource_json(
                &app,
                "POST",
                "/v1/sync/change-queries",
                &session_id,
                Some(json!({"scope":scope,"cursor":cursor})),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{changes}");
            assert_eq!(changes["result"]["status"], "resync_required", "{changes}");
            assert_eq!(changes["result"]["reason"], "scope_removed", "{changes}");
            assert!(changes["result"].get("changes").is_none());
        }
    }

    #[tokio::test]
    async fn read_only_grant_can_read_but_cannot_dispatch_a_mutation() {
        let mut read_only = authority();
        read_only.scopes = vec!["bridge:read".into()].into();
        let app = router_with(
            execution(),
            Arc::new(WitnessVerifier {
                calls: Arc::new(AtomicUsize::new(0)),
                authority: Some(read_only),
            }),
        );
        let opened = app
            .clone()
            .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
            .await
            .unwrap();
        let session_id = opening_id(opened).await;

        let mut read = Request::get("/v1/health")
            .header(AUTHORIZATION, "Bearer account-bound-token")
            .header("X-Build-Session", &session_id)
            .body(Body::empty())
            .unwrap();
        read.extensions_mut()
            .insert(super::super::listener::OutputAuthority::default());
        assert_eq!(
            app.clone().oneshot(read).await.unwrap().status(),
            StatusCode::OK
        );

        for request in [
            Request::patch("/v1/settings"),
            Request::put("/v1/tasks/task/comments/comment/dismissal"),
            Request::post("/v1/bridge/rift-installations"),
        ] {
            let mut write = request
                .header(AUTHORIZATION, "Bearer account-bound-token")
                .header(CONTENT_TYPE, "application/json")
                .header("X-Build-Session", &session_id)
                .body(Body::from("{}"))
                .unwrap();
            write
                .extensions_mut()
                .insert(super::super::listener::OutputAuthority::default());
            assert_eq!(
                app.clone().oneshot(write).await.unwrap().status(),
                StatusCode::FORBIDDEN
            );
        }
    }

    #[tokio::test]
    async fn duplicate_resource_metadata_headers_are_rejected() {
        let app = router_with(
            execution(),
            Arc::new(WitnessVerifier {
                calls: Arc::new(AtomicUsize::new(0)),
                authority: Some(authority()),
            }),
        );
        let opened = app
            .clone()
            .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
            .await
            .unwrap();
        let session_id = opening_id(opened).await;

        let mut request = Request::get("/v1/health")
            .header(AUTHORIZATION, "Bearer account-bound-token")
            .header("X-Build-Session", session_id)
            .header("X-Build-Priority", "user")
            .header("X-Build-Priority", "background")
            .body(Body::empty())
            .unwrap();
        request
            .extensions_mut()
            .insert(super::super::listener::OutputAuthority::default());

        assert_eq!(
            app.oneshot(request).await.unwrap().status(),
            StatusCode::BAD_REQUEST
        );
    }

    #[tokio::test]
    async fn sixteen_concurrent_default_http_calls_retain_replies_and_family_headroom() {
        struct FamilyVerifier;
        #[async_trait]
        impl GrantVerifier for FamilyVerifier {
            async fn verify(
                &self,
                bearer: &str,
                _source: Option<std::net::IpAddr>,
            ) -> Result<VerifiedAuthority, AuthError> {
                let mut verified = authority();
                verified.identity.family_id = bearer.to_owned();
                Ok(verified)
            }
            async fn revalidate(
                &self,
                bearer: &str,
                _source: Option<std::net::IpAddr>,
                _opening_renewal: Option<OpeningRenewalPermit>,
            ) -> Result<VerifiedAuthority, AuthError> {
                self.verify(bearer, None).await
            }
        }
        let runtime = runtime_with(execution(), Arc::new(FamilyVerifier));
        let app = runtime.router();
        let mut sessions = Vec::new();
        for token in ["a", "b"] {
            let response = app
                .clone()
                .oneshot(open_request_with_token(
                    Body::from(r#"{"api_range":">=3 <4"}"#),
                    token,
                ))
                .await
                .unwrap();
            sessions.push(opening_id(response).await);
        }
        let requests = (0..16).map(|_| {
            app.clone().oneshot(health_request(
                &sessions[0],
                "a",
                super::super::listener::OutputAuthority::default(),
            ))
        });
        // Keep every response body unconsumed, so all sixteen complete input and
        // output reservations remain live together, including executed replies.
        let responses = futures_util::future::join_all(requests).await;
        for response in &responses {
            assert_eq!(response.as_ref().unwrap().status(), StatusCode::OK);
        }
        let (status, refusal) =
            resource_json_with_token(&app, "GET", "/v1/health", &sessions[0], None, "a").await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(refusal["retryable"], true);
        assert_eq!(refusal["error_code"], "overloaded");
        let (status, _) =
            resource_json_with_token(&app, "GET", "/v1/health", &sessions[1], None, "b").await;
        assert_eq!(status, StatusCode::OK, "another family retains admission");
        for response in responses {
            let bytes = axum::body::to_bytes(response.unwrap().into_body(), 8 * 1024 * 1024)
                .await
                .unwrap();
            let frame: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(frame["ok"], true, "every executed reply survives");
        }
        assert_eq!(
            runtime.state.buffers.available(),
            super::super::limits::TOTAL_BUFFER_BYTES
        );
    }

    #[tokio::test]
    async fn resource_requests_reject_content_encoding() {
        let app = router_with(
            execution(),
            Arc::new(WitnessVerifier {
                calls: Arc::new(AtomicUsize::new(0)),
                authority: Some(authority()),
            }),
        );
        let opened = app
            .clone()
            .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
            .await
            .unwrap();
        let session_id = opening_id(opened).await;

        let mut request = Request::get("/v1/health")
            .header(AUTHORIZATION, "Bearer account-bound-token")
            .header("X-Build-Session", session_id)
            .header("Content-Encoding", "identity")
            .body(Body::empty())
            .unwrap();
        request
            .extensions_mut()
            .insert(super::super::listener::OutputAuthority::default());

        assert_eq!(
            app.oneshot(request).await.unwrap().status(),
            StatusCode::BAD_REQUEST
        );
    }

    #[tokio::test]
    async fn cancelled_http_request_retains_reservation_until_executor_settlement() {
        let (entered_tx, mut entered_rx) = tokio::sync::mpsc::unbounded_channel();
        let (release_tx, release_rx) = std::sync::mpsc::sync_channel(1);
        let release_rx = Arc::new(Mutex::new(release_rx));
        let handler = FrameHandler::new(FrameClock::new(), move |_, frame, _| {
            entered_tx.send(()).unwrap();
            release_rx.lock().unwrap().recv().unwrap();
            json!({"id": frame.payload["id"], "ok": true, "result": {}})
        })
        .with_greeting_reads(
            |epoch| json!({"api_version": crate::api::API_VERSION, "bridge_epoch": epoch}),
        );
        let runtime = runtime_with(
            ExecutionService::new(handler),
            Arc::new(WitnessVerifier {
                calls: Arc::new(AtomicUsize::new(0)),
                authority: Some(authority()),
            }),
        );
        let budget = runtime.state.buffers.clone();
        let initially_available = budget.available();
        let app = runtime.router();
        let opened = app
            .clone()
            .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
            .await
            .unwrap();
        let session_id = opening_id(opened).await;

        let mut request = Request::patch("/v1/settings")
            .header(AUTHORIZATION, "Bearer account-bound-token")
            .header(CONTENT_TYPE, "application/json")
            .header("X-Build-Session", session_id)
            .body(Body::from("{}"))
            .unwrap();
        request
            .extensions_mut()
            .insert(super::super::listener::OutputAuthority::default());
        let in_flight = tokio::spawn(app.oneshot(request));
        entered_rx.recv().await.unwrap();
        let reserved = budget.available();
        assert!(reserved < initially_available);

        in_flight.abort();
        assert!(
            in_flight.await.unwrap_err().is_cancelled(),
            "the HTTP future must be gone before inspecting executor ownership"
        );
        assert_eq!(
            budget.available(),
            reserved,
            "HTTP cancellation cannot release executor-owned capacity"
        );

        release_tx.send(()).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while budget.available() != initially_available {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("settled executor releases the reservation");
    }

    async fn pending_request_is_not_renewed_by_an_overlapping_grant(expire: bool) {
        let (handler, mut entered_rx, release_tx, _calls) = blocking_handler(FrameClock::new());
        let a_live = Arc::new(AtomicBool::new(true));
        let b_live = Arc::new(AtomicBool::new(true));
        let app = router_with(
            ExecutionService::new(handler),
            Arc::new(PairVerifier {
                a_live: a_live.clone(),
                b_live: b_live.clone(),
                a_lifetime: retirement_lifetime(expire),
                b_lifetime: std::time::Duration::from_secs(60),
                b_deadline: None,
                b_fixed_lifetime: None,
                family_live: Arc::new(AtomicBool::new(true)),
            }),
        );
        let opened = app
            .clone()
            .oneshot(open_request_with_token(
                Body::from(r#"{"api_range":">=3 <4"}"#),
                "grant-a",
            ))
            .await
            .unwrap();
        let session_id = opening_id(opened).await;

        let mut request_a = Request::patch("/v1/settings")
            .header(AUTHORIZATION, "Bearer grant-a")
            .header(CONTENT_TYPE, "application/json")
            .header("X-Build-Session", &session_id)
            .body(Body::from("{}"))
            .unwrap();
        request_a
            .extensions_mut()
            .insert(super::super::listener::OutputAuthority::default());
        let request_a = tokio::spawn(app.clone().oneshot(request_a));
        entered_rx.recv().await.unwrap();

        // This request renews the opening to B, then fails after renewal.
        let mut request_b = Request::patch("/v1/settings")
            .header(AUTHORIZATION, "Bearer grant-b")
            .header(CONTENT_TYPE, "application/json")
            .header("X-Build-Session", &session_id)
            .body(Body::from("{not-json"))
            .unwrap();
        request_b
            .extensions_mut()
            .insert(super::super::listener::OutputAuthority::default());
        assert_eq!(
            app.clone().oneshot(request_b).await.unwrap().status(),
            StatusCode::BAD_REQUEST
        );
        let output_b = super::super::listener::OutputAuthority::default();
        let mut live_b = Request::get("/v1/health")
            .header(AUTHORIZATION, "Bearer grant-b")
            .header("X-Build-Session", &session_id)
            .body(Body::empty())
            .unwrap();
        live_b.extensions_mut().insert(output_b.clone());
        let live_b = app.clone().oneshot(live_b).await.unwrap();
        assert_eq!(live_b.status(), StatusCode::OK);
        retire_test_grant(expire, &a_live).await;
        release_tx.send(()).unwrap();
        assert_eq!(
            request_a.await.unwrap().unwrap().status(),
            StatusCode::UNAUTHORIZED,
            "grant B must not replace queued request A's authority"
        );
        let bytes_b = axum::body::to_bytes(live_b.into_body(), 64 * 1024)
            .await
            .unwrap();
        let mut socket_b = super::super::listener::BoundedIo::new(tokio::io::sink(), output_b);
        socket_b.write_all(&bytes_b).await.unwrap();
        socket_b.flush().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn queued_request_keeps_its_exact_grant_after_overlapping_renewal() {
        with_manual_time(pending_request_is_not_renewed_by_an_overlapping_grant(
            false,
        ))
        .await;
    }

    #[tokio::test(start_paused = true)]
    async fn queued_request_keeps_its_exact_expiry_after_overlapping_renewal() {
        with_manual_time(pending_request_is_not_renewed_by_an_overlapping_grant(true)).await;
    }

    async fn live_requests_survive_later_grant_retirement(expire_b: bool) {
        let clock = FrameClock::new();
        let (handler, mut entered_rx, release_tx, calls) = blocking_handler(clock.clone());
        let b_live = Arc::new(AtomicBool::new(true));
        let runtime = runtime_with(
            ExecutionService::with_capacity(handler, 8, 1),
            Arc::new(PairVerifier {
                a_live: Arc::new(AtomicBool::new(true)),
                b_live: b_live.clone(),
                a_lifetime: std::time::Duration::from_secs(60),
                b_lifetime: retirement_lifetime(expire_b),
                b_deadline: Some(Arc::new(Mutex::new(None))),
                b_fixed_lifetime: None,
                family_live: Arc::new(AtomicBool::new(true)),
            }),
        );
        let app = runtime.router();
        let opened = app
            .clone()
            .oneshot(open_request_with_token(
                Body::from(r#"{"api_range":">=3 <4"}"#),
                "grant-a",
            ))
            .await
            .unwrap();
        let session_id = opening_id(opened).await;
        let in_handler = tokio::spawn(app.clone().oneshot(settings_request(
            &session_id,
            "grant-a",
            "{}",
        )));
        entered_rx.recv().await.unwrap();
        let queued = tokio::spawn(app.clone().oneshot(settings_request(
            &session_id,
            "grant-a",
            "{}",
        )));
        wait_for_queued_request(&clock).await;

        assert_test_eq(
            app.clone()
                .oneshot(settings_request(&session_id, "grant-b", "{not-json"))
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST,
            "malformed B is refused after admission",
        );
        let output_b = super::super::listener::OutputAuthority::default();
        let response_b = app
            .clone()
            .oneshot(health_request(&session_id, "grant-b", output_b.clone()))
            .await
            .unwrap();
        assert_test_eq(
            response_b.status(),
            StatusCode::OK,
            "B is admitted before retirement",
        );
        retire_test_grant(expire_b, &b_live).await;
        assert_test_eq(
            runtime.state.reap_ended(),
            0,
            "retired B cannot reap an opening with admitted live A",
        );
        let (b_status, _) =
            resource_json_with_token(&app, "GET", "/v1/health", &session_id, None, "grant-b").await;
        assert_test_eq(b_status, StatusCode::UNAUTHORIZED, "retired B fails closed");

        release_tx.send(()).unwrap();
        assert_test_eq(
            in_handler.await.unwrap().unwrap().status(),
            StatusCode::OK,
            "later retired B cannot suppress in-handler live A",
        );
        assert_test_eq(
            queued.await.unwrap().unwrap().status(),
            StatusCode::OK,
            "later retired B cannot suppress pre-handler queued live A",
        );
        assert_test_eq(
            calls.load(Ordering::SeqCst),
            2,
            "both A requests reach the handler",
        );
    }

    #[tokio::test(start_paused = true)]
    async fn live_in_handler_and_queued_requests_survive_later_expired_grant() {
        with_manual_time(live_requests_survive_later_grant_retirement(true)).await;
    }

    #[tokio::test(start_paused = true)]
    async fn live_in_handler_and_queued_requests_survive_later_revoked_grant() {
        with_manual_time(live_requests_survive_later_grant_retirement(false)).await;
    }

    #[tokio::test]
    async fn queued_before_handler_request_keeps_its_exact_grant() {
        let clock = FrameClock::new();
        let (entered_tx, mut entered_rx) = tokio::sync::mpsc::unbounded_channel();
        let (release_tx, release_rx) = std::sync::mpsc::sync_channel(1);
        let release_rx = Arc::new(Mutex::new(release_rx));
        let calls = Arc::new(AtomicUsize::new(0));
        let call_count = calls.clone();
        let handler = FrameHandler::new(clock.clone(), move |_, frame, _| {
            let call = call_count.fetch_add(1, Ordering::SeqCst);
            if call == 0 {
                entered_tx.send(()).unwrap();
                release_rx.lock().unwrap().recv().unwrap();
            }
            json!({"id": frame.payload["id"], "ok": true, "result": {}})
        })
        .with_greeting_reads(
            |epoch| json!({"api_version": crate::api::API_VERSION, "bridge_epoch": epoch}),
        );
        let execution = ExecutionService::with_capacity(handler, 8, 1);
        let a_live = Arc::new(AtomicBool::new(true));
        let app = router_with(
            execution,
            Arc::new(PairVerifier {
                a_live: a_live.clone(),
                b_live: Arc::new(AtomicBool::new(true)),
                a_lifetime: std::time::Duration::from_secs(60),
                b_lifetime: std::time::Duration::from_secs(60),
                b_deadline: None,
                b_fixed_lifetime: None,
                family_live: Arc::new(AtomicBool::new(true)),
            }),
        );
        let opened = app
            .clone()
            .oneshot(open_request_with_token(
                Body::from(r#"{"api_range":">=3 <4"}"#),
                "grant-a",
            ))
            .await
            .unwrap();
        let session_id = opening_id(opened).await;
        let request = |token: &'static str| {
            let mut request = Request::patch("/v1/settings")
                .header(AUTHORIZATION, format!("Bearer {token}"))
                .header(CONTENT_TYPE, "application/json")
                .header("X-Build-Session", &session_id)
                .body(Body::from("{}"))
                .unwrap();
            request
                .extensions_mut()
                .insert(super::super::listener::OutputAuthority::default());
            request
        };
        let blocker = tokio::spawn(app.clone().oneshot(request("grant-a")));
        entered_rx.recv().await.unwrap();
        let queued = tokio::spawn(app.clone().oneshot(request("grant-a")));
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while clock.stats()["queue_depth"] != 1 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("request A is queued before grant B renews the opening");

        let mut renewal = request("grant-b");
        *renewal.body_mut() = Body::from("{not-json");
        assert_eq!(
            app.oneshot(renewal).await.unwrap().status(),
            StatusCode::BAD_REQUEST
        );
        a_live.store(false, Ordering::SeqCst);
        release_tx.send(()).unwrap();
        assert_eq!(
            queued.await.unwrap().unwrap().status(),
            StatusCode::UNAUTHORIZED,
            "queued A cannot execute under grant B"
        );
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "queued A never reaches the handler"
        );
        assert_eq!(
            blocker.await.unwrap().unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
    }

    async fn assert_output_poll_linearizes_with_close(kind: GatedPollKind) {
        let runtime = runtime_with(
            execution(),
            Arc::new(WitnessVerifier {
                calls: Arc::new(AtomicUsize::new(0)),
                authority: Some(authority()),
            }),
        );
        let app = runtime.router();
        let opened = app
            .clone()
            .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
            .await
            .unwrap();
        let session_id = opening_id(opened).await;
        let session = runtime.state.openings.lock().unwrap()[&session_id]
            .session
            .clone();
        let output = super::super::listener::OutputAuthority::default();
        let mut request = Request::get("/v1/health")
            .header(AUTHORIZATION, "Bearer account-bound-token")
            .header("X-Build-Session", &session_id)
            .body(Body::empty())
            .unwrap();
        request.extensions_mut().insert(output.clone());
        let response = app.oneshot(request).await.unwrap();
        assert_test_eq(
            response.status(),
            StatusCode::OK,
            "the output request succeeds",
        );
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        let expected = bytes.len();
        let (poll_entered_tx, poll_entered_rx) = std::sync::mpsc::sync_channel(1);
        let (poll_release_tx, poll_release_rx) = std::sync::mpsc::sync_channel(1);
        let writer = GatedPollWriter {
            kind,
            entered: Some(poll_entered_tx),
            release: Arc::new(Mutex::new(poll_release_rx)),
        };
        let io = super::super::listener::BoundedIo::new(writer, output);
        let polling = tokio::spawn(run_gated_poll(kind, io, bytes.to_vec()));
        wait_for_channel(
            poll_entered_rx,
            "the bounded socket operation reaches its inner poll",
        )
        .await;
        let (close_started_tx, close_started_rx) = std::sync::mpsc::sync_channel(1);
        let (close_done_tx, close_done_rx) = std::sync::mpsc::sync_channel(1);
        let sessions = runtime.state.execution.sessions();
        let closing = tokio::task::spawn_blocking(move || {
            close_started_tx.send(()).unwrap();
            sessions.close(&session);
            close_done_tx.send(()).unwrap();
        });
        wait_for_channel(
            close_started_rx,
            "close starts while one bounded socket poll is active",
        )
        .await;
        let (closed_early, close_done_rx) = observe_early_close(close_done_rx).await;
        poll_release_tx.send(()).unwrap();
        let (result, mut io) = polling.await.unwrap();
        wait_for_close(close_done_rx).await;
        closing.await.unwrap();
        assert_test(
            !closed_early,
            "close must wait for the one synchronous poll",
        );
        assert_test_eq(
            result.unwrap(),
            expected_poll_result(kind, expected),
            "the active socket poll completes",
        );
        assert_test_eq(
            io.write(&[0]).await.unwrap_err().kind(),
            std::io::ErrorKind::PermissionDenied,
            "the next poll observes opening retirement",
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn output_write_poll_linearizes_with_opening_close() {
        assert_output_poll_linearizes_with_close(GatedPollKind::Write).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn output_flush_poll_linearizes_with_opening_close() {
        assert_output_poll_linearizes_with_close(GatedPollKind::Flush).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn output_shutdown_poll_linearizes_with_opening_close() {
        assert_output_poll_linearizes_with_close(GatedPollKind::Shutdown).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn matrix_7_encoded_pending_output_keeps_exact_grant_through_deferred_flush_release() {
        let a_live = Arc::new(AtomicBool::new(true));
        let b_live = Arc::new(AtomicBool::new(true));
        let runtime = runtime_with(
            execution(),
            Arc::new(PairVerifier {
                a_live: a_live.clone(),
                b_live: b_live.clone(),
                a_lifetime: std::time::Duration::from_secs(60),
                b_lifetime: std::time::Duration::from_secs(60),
                b_deadline: None,
                b_fixed_lifetime: None,
                family_live: Arc::new(AtomicBool::new(true)),
            }),
        );
        let app = runtime.router();
        let opened = app
            .clone()
            .oneshot(open_request_with_token(
                Body::from(r#"{"api_range":">=3 <4"}"#),
                "grant-a",
            ))
            .await
            .unwrap();
        let session_id = opening_id(opened).await;

        let output_a = super::super::listener::OutputAuthority::default();
        let response_a = app
            .clone()
            .oneshot(health_request(&session_id, "grant-a", output_a.clone()))
            .await
            .unwrap();
        assert_eq!(response_a.status(), StatusCode::OK);

        assert_eq!(
            app.clone()
                .oneshot(settings_request(&session_id, "grant-b", "{not-json"))
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );

        let output_b = super::super::listener::OutputAuthority::default();
        let mut request_b = Request::get("/v1/health")
            .header(AUTHORIZATION, "Bearer grant-b")
            .header("X-Build-Session", &session_id)
            .body(Body::empty())
            .unwrap();
        request_b.extensions_mut().insert(output_b.clone());
        let response_b = app.clone().oneshot(request_b).await.unwrap();
        assert_eq!(response_b.status(), StatusCode::OK);

        let bytes = axum::body::to_bytes(response_a.into_body(), 64 * 1024)
            .await
            .unwrap();
        let (socket, mut peer) = tokio::io::duplex(1);
        let mut io = super::super::listener::BoundedIo::new(socket, output_a.clone());
        let writing = tokio::spawn(async move {
            io.write_all(&bytes).await?;
            io.flush().await
        });
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while !output_a.has_pending_write() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("encoded A output is parked at the socket boundary");
        a_live.store(false, Ordering::SeqCst);
        let draining = tokio::spawn(async move {
            let mut drained = Vec::new();
            peer.read_to_end(&mut drained).await.unwrap();
            drained
        });
        let result = tokio::time::timeout(std::time::Duration::from_secs(2), writing)
            .await
            .expect("revoked A output settles rather than remaining socket-blocked")
            .unwrap();
        assert_eq!(
            result.unwrap_err().kind(),
            std::io::ErrorKind::PermissionDenied,
            "grant B must not flush encoded output admitted under revoked grant A"
        );
        let _ = draining.await.unwrap();

        let closed_output = super::super::listener::OutputAuthority::default();
        let mut before_close = Request::get("/v1/health")
            .header(AUTHORIZATION, "Bearer grant-b")
            .header("X-Build-Session", &session_id)
            .body(Body::empty())
            .unwrap();
        before_close.extensions_mut().insert(closed_output.clone());
        let response = app.clone().oneshot(before_close).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes_b = axum::body::to_bytes(response_b.into_body(), 64 * 1024)
            .await
            .unwrap();
        let mut live_socket = super::super::listener::BoundedIo::new(tokio::io::sink(), output_b);
        live_socket.write_all(&bytes_b).await.unwrap();
        live_socket.flush().await.unwrap();
        let closed_bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        let mut never_wakes =
            super::super::listener::BoundedIo::new(NeverWakeWriter, closed_output.clone());
        let parked_bytes = closed_bytes.clone();
        let parked = tokio::spawn(async move { never_wakes.write_all(&parked_bytes).await });
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while !closed_output.has_pending_write() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("output is parked in an inner writer that never wakes itself");
        let mut close = close_request_with_token(&session_id, "grant-b");
        close
            .extensions_mut()
            .insert(super::super::listener::OutputAuthority::default());
        assert_eq!(
            app.oneshot(close).await.unwrap().status(),
            StatusCode::NO_CONTENT
        );
        let parked = tokio::time::timeout(std::time::Duration::from_secs(2), parked)
            .await
            .expect("opening invalidation wakes and settles a parked output")
            .unwrap();
        assert_eq!(
            parked.unwrap_err().kind(),
            std::io::ErrorKind::PermissionDenied
        );
        let mut closed_socket =
            super::super::listener::BoundedIo::new(tokio::io::sink(), closed_output);
        assert_eq!(
            closed_socket
                .write_all(&closed_bytes)
                .await
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::PermissionDenied,
            "session close remains an independent fence"
        );

        let gate_runtime = runtime_with(
            execution(),
            Arc::new(WitnessVerifier {
                calls: Arc::new(AtomicUsize::new(0)),
                authority: Some(authority()),
            }),
        );
        let gate_app = gate_runtime.router();
        let opened = gate_app
            .clone()
            .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
            .await
            .unwrap();
        let gate_session_id = opening_id(opened).await;
        let gate_session = gate_runtime.state.openings.lock().unwrap()[&gate_session_id]
            .session
            .clone();
        let gate_output = super::super::listener::OutputAuthority::default();
        let mut request = Request::get("/v1/health")
            .header(AUTHORIZATION, "Bearer account-bound-token")
            .header("X-Build-Session", &gate_session_id)
            .body(Body::empty())
            .unwrap();
        request.extensions_mut().insert(gate_output.clone());
        let response = gate_app.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        let expected = bytes.len();
        let (poll_entered_tx, poll_entered_rx) = std::sync::mpsc::sync_channel(1);
        let (poll_release_tx, poll_release_rx) = std::sync::mpsc::sync_channel(1);
        let writer = GatedPollWriter {
            kind: GatedPollKind::Write,
            entered: Some(poll_entered_tx),
            release: Arc::new(Mutex::new(poll_release_rx)),
        };
        let mut gated_io = super::super::listener::BoundedIo::new(writer, gate_output);
        let writing = tokio::spawn(async move {
            let result = gated_io.write(&bytes).await;
            (result, gated_io)
        });
        tokio::task::spawn_blocking(move || {
            poll_entered_rx
                .recv_timeout(std::time::Duration::from_secs(2))
                .expect("the bounded socket poll reaches its inner writer")
        })
        .await
        .unwrap();
        let (close_started_tx, close_started_rx) = std::sync::mpsc::sync_channel(1);
        let (close_done_tx, close_done_rx) = std::sync::mpsc::sync_channel(1);
        let sessions = gate_runtime.state.execution.sessions();
        let closing = tokio::task::spawn_blocking(move || {
            close_started_tx.send(()).unwrap();
            sessions.close(&gate_session);
            close_done_tx.send(()).unwrap();
        });
        tokio::task::spawn_blocking(move || {
            close_started_rx
                .recv_timeout(std::time::Duration::from_secs(2))
                .expect("close starts while one bounded socket poll is active")
        })
        .await
        .unwrap();
        let (closed_early, close_done_rx) =
            tokio::task::spawn_blocking(move || {
                match close_done_rx.recv_timeout(std::time::Duration::from_millis(50)) {
                    Ok(()) => (true, None),
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => (false, Some(close_done_rx)),
                    Err(error) => panic!("close completion channel failed: {error}"),
                }
            })
            .await
            .unwrap();
        poll_release_tx.send(()).unwrap();
        let (written, mut gated_io) = writing.await.unwrap();
        if let Some(close_done_rx) = close_done_rx {
            tokio::task::spawn_blocking(move || {
                close_done_rx
                    .recv_timeout(std::time::Duration::from_secs(2))
                    .expect("close completes after the bounded poll releases its gate")
            })
            .await
            .unwrap();
        }
        closing.await.unwrap();
        assert!(
            !closed_early,
            "close must wait for the one synchronous poll"
        );
        assert_eq!(written.unwrap(), expected);
        assert_eq!(
            gated_io.write(&[0]).await.unwrap_err().kind(),
            std::io::ErrorKind::PermissionDenied,
            "the next poll observes opening retirement"
        );
        assert_output_poll_linearizes_with_close(GatedPollKind::Flush).await;
        assert_output_poll_linearizes_with_close(GatedPollKind::Shutdown).await;
    }

    #[tokio::test]
    async fn family_revocation_fences_every_admitted_request_and_reaps_the_opening() {
        let family_live = Arc::new(AtomicBool::new(true));
        let runtime = runtime_with(
            execution(),
            Arc::new(PairVerifier {
                a_live: Arc::new(AtomicBool::new(true)),
                b_live: Arc::new(AtomicBool::new(true)),
                a_lifetime: std::time::Duration::from_secs(60),
                b_lifetime: std::time::Duration::from_secs(60),
                b_deadline: None,
                b_fixed_lifetime: None,
                family_live: family_live.clone(),
            }),
        );
        let app = runtime.router();
        let opened = app
            .clone()
            .oneshot(open_request_with_token(
                Body::from(r#"{"api_range":">=3 <4"}"#),
                "grant-a",
            ))
            .await
            .unwrap();
        let session_id = opening_id(opened).await;

        let response = |token: &'static str, output: super::super::listener::OutputAuthority| {
            let app = app.clone();
            let session_id = session_id.clone();
            async move {
                let mut request = Request::get("/v1/health")
                    .header(AUTHORIZATION, format!("Bearer {token}"))
                    .header("X-Build-Session", session_id)
                    .body(Body::empty())
                    .unwrap();
                request.extensions_mut().insert(output);
                app.oneshot(request).await.unwrap()
            }
        };
        let output_a = super::super::listener::OutputAuthority::default();
        let response_a = response("grant-a", output_a.clone()).await;
        assert_eq!(response_a.status(), StatusCode::OK);
        let bytes_a = axum::body::to_bytes(response_a.into_body(), 64 * 1024)
            .await
            .unwrap();
        let output_b = super::super::listener::OutputAuthority::default();
        let response_b = response("grant-b", output_b.clone()).await;
        assert_eq!(response_b.status(), StatusCode::OK);
        let bytes_b = axum::body::to_bytes(response_b.into_body(), 64 * 1024)
            .await
            .unwrap();

        family_live.store(false, Ordering::SeqCst);
        assert_eq!(runtime.state.reap_ended(), 1);
        for (output, bytes) in [(output_a, bytes_a), (output_b, bytes_b)] {
            let mut socket = super::super::listener::BoundedIo::new(tokio::io::sink(), output);
            assert_eq!(
                socket.write_all(&bytes).await.unwrap_err().kind(),
                std::io::ErrorKind::PermissionDenied
            );
        }
    }

    async fn pending_live_output_survives_later_grant_retirement(expire_b: bool) {
        let b_live = Arc::new(AtomicBool::new(true));
        let runtime = runtime_with(
            execution(),
            Arc::new(PairVerifier {
                a_live: Arc::new(AtomicBool::new(true)),
                b_live: b_live.clone(),
                a_lifetime: std::time::Duration::from_secs(60),
                b_lifetime: retirement_lifetime(expire_b),
                b_deadline: Some(Arc::new(Mutex::new(None))),
                b_fixed_lifetime: None,
                family_live: Arc::new(AtomicBool::new(true)),
            }),
        );
        let app = runtime.router();
        let opened = app
            .clone()
            .oneshot(open_request_with_token(
                Body::from(r#"{"api_range":">=3 <4"}"#),
                "grant-a",
            ))
            .await
            .unwrap();
        let session_id = opening_id(opened).await;
        let output_a = super::super::listener::OutputAuthority::default();
        let response_a = app
            .clone()
            .oneshot(health_request(&session_id, "grant-a", output_a.clone()))
            .await
            .unwrap();
        assert_test_eq(response_a.status(), StatusCode::OK, "A output is admitted");
        let bytes_a = axum::body::to_bytes(response_a.into_body(), 64 * 1024)
            .await
            .unwrap();

        assert_test_eq(
            app.clone()
                .oneshot(settings_request(&session_id, "grant-b", "{not-json"))
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST,
            "malformed B is refused after admission",
        );

        let (socket, peer) = tokio::io::duplex(1);
        let io = super::super::listener::BoundedIo::new(socket, output_a.clone());
        let writing = tokio::spawn(write_and_flush_duplex(io, bytes_a.to_vec()));
        wait_for_pending_output(&output_a).await;
        retire_test_grant(expire_b, &b_live).await;
        assert_test_eq(
            runtime.state.reap_ended(),
            0,
            "retired B cannot reap an opening with pending live A output",
        );
        let (b_status, _) =
            resource_json_with_token(&app, "GET", "/v1/health", &session_id, None, "grant-b").await;
        assert_test_eq(b_status, StatusCode::UNAUTHORIZED, "retired B fails closed");

        let draining = tokio::spawn(drain_duplex(peer));
        tokio::time::timeout(std::time::Duration::from_secs(2), writing)
            .await
            .expect("live A output settles")
            .unwrap()
            .expect("later retired B cannot suppress pending live A output");
        assert_test(
            !draining.await.unwrap().is_empty(),
            "live A bytes reach the peer",
        );
    }

    #[tokio::test(start_paused = true)]
    async fn pending_live_output_survives_later_expired_grant() {
        with_manual_time(pending_live_output_survives_later_grant_retirement(true)).await;
    }

    #[tokio::test(start_paused = true)]
    async fn pending_live_output_survives_later_revoked_grant() {
        with_manual_time(pending_live_output_survives_later_grant_retirement(false)).await;
    }

    #[tokio::test(start_paused = true)]
    async fn authenticated_trickle_body_cannot_outlive_grant() {
        let app = router_with(
            execution(),
            Arc::new(WitnessVerifier {
                calls: Arc::new(AtomicUsize::new(0)),
                authority: Some(authority_with(
                    Arc::new(AtomicBool::new(true)),
                    std::time::Duration::from_millis(40),
                )),
            }),
        );
        let chunks_read = Arc::new(AtomicUsize::new(0));
        let chunks = stream::unfold(chunks_read.clone(), |count| async {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            count.fetch_add(1, Ordering::SeqCst);
            Some((
                Ok::<_, std::io::Error>(bytes::Bytes::from_static(b" ")),
                count,
            ))
        });
        let response = tokio::time::timeout(
            std::time::Duration::from_millis(150),
            app.oneshot(open_request(Body::from_stream(chunks))),
        )
        .await
        .expect("grant deadline ends a body that keeps beating the idle timeout")
        .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert!(
            chunks_read.load(Ordering::SeqCst) > 0,
            "the grant was live at body admission"
        );
    }

    #[tokio::test]
    async fn opening_output_is_fenced_at_the_socket_after_revocation() {
        let live = Arc::new(AtomicBool::new(true));
        let app = router_with(
            execution(),
            Arc::new(WitnessVerifier {
                calls: Arc::new(AtomicUsize::new(0)),
                authority: Some(authority_with(
                    live.clone(),
                    std::time::Duration::from_secs(60),
                )),
            }),
        );
        let output = super::super::listener::OutputAuthority::default();
        let mut request = open_request(Body::from(r#"{"api_range":">=3 <4"}"#));
        request.extensions_mut().insert(output.clone());
        let response = app.oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);

        live.store(false, Ordering::SeqCst);
        let mut socket = super::super::listener::BoundedIo::new(tokio::io::sink(), output);
        let error = socket.write_all(b"buffered opening").await.unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
        drop(response);
    }

    #[tokio::test(start_paused = true)]
    async fn matrix_3_production_tls_socket_fences_revocation_and_expiry() {
        with_manual_time(async {
            let mut fixture = TlsFenceFixture::start().await;
            fixture.revoking_a_truncates_only_its_own_response().await;
            fixture.retiring_b_leaves_a_live().await;
            fixture.expiring_b_leaves_a_live().await;
            fixture.stop().await;
        })
        .await;
    }

    type TlsSocket = tokio_rustls::client::TlsStream<tokio::net::TcpStream>;

    /// Grants A and B on one production TLS listener whose responses are too
    /// large for the socket buffers, so each one parks in a pending write.
    struct TlsFenceFixture {
        runtime: HttpRuntime,
        port: u16,
        client: reqwest::Client,
        connector: tokio_rustls::TlsConnector,
        a_live: Arc<AtomicBool>,
        b_live: Arc<AtomicBool>,
        b_deadline: Arc<Mutex<Option<Instant>>>,
        outputs: tokio::sync::mpsc::UnboundedReceiver<super::super::listener::OutputAuthority>,
        shutdown: tokio::sync::watch::Sender<bool>,
        server: tokio::task::JoinHandle<std::io::Result<()>>,
        _identity: tempfile::TempDir,
    }

    impl TlsFenceFixture {
        async fn start() -> Self {
            let identity = tempfile::tempdir().unwrap();
            let (cert, tls) = self_signed_tls(identity.path());
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let policy = super::super::policy::HttpPolicy::new(
                &format!("https://localhost:{port}"),
                &["https://app.example".to_owned()],
            )
            .unwrap();
            let a_live = Arc::new(AtomicBool::new(true));
            let b_live = Arc::new(AtomicBool::new(true));
            let b_deadline = Arc::new(Mutex::new(None));
            let runtime = runtime_with(
                large_reply_execution(),
                Arc::new(PairVerifier {
                    a_live: a_live.clone(),
                    b_live: b_live.clone(),
                    a_lifetime: std::time::Duration::from_secs(60),
                    b_lifetime: std::time::Duration::from_secs(60),
                    b_deadline: Some(b_deadline.clone()),
                    b_fixed_lifetime: Some(std::time::Duration::from_secs(2)),
                    family_live: Arc::new(AtomicBool::new(true)),
                }),
            );
            let (output_tx, outputs) = tokio::sync::mpsc::unbounded_channel();
            *runtime.state.output_observer.lock().unwrap() = Some(Arc::new(move |output| {
                output_tx.send(output).unwrap();
            }));
            let (shutdown, stopped) = tokio::sync::watch::channel(false);
            let server_runtime = runtime.clone();
            let server = tokio::spawn(async move {
                serve_mounted(listener, tls, policy, server_runtime, stopped).await
            });
            Self {
                runtime,
                port,
                client: control_client(&cert),
                connector: tls_connector(&cert),
                a_live,
                b_live,
                b_deadline,
                outputs,
                shutdown,
                server,
                _identity: identity,
            }
        }

        async fn stop(self) {
            self.shutdown.send(true).unwrap();
            self.server.await.unwrap().unwrap();
        }

        async fn revoking_a_truncates_only_its_own_response(&mut self) {
            let session = self.open_session().await;
            let (mut socket, _) = self.park_response("grant-a", &session, "live A").await;
            assert_complete(
                read_response(&mut socket).await,
                "the identical live authority completes the parked response",
            );

            let (mut socket, _) = self.park_response("grant-a", &session, "revoked A").await;
            self.renew_with_b(&session).await;
            let response_b = self.health("grant-b", &session).await;
            assert_eq!(response_b.status(), StatusCode::OK);
            self.a_live.store(false, Ordering::SeqCst);
            assert_truncated(
                read_response(&mut socket).await,
                "revocation must truncate the parked production socket response",
            );
            assert!(
                !response_b.bytes().await.unwrap().is_empty(),
                "grant B remains live and completes through the production TLS socket"
            );
            self.a_live.store(true, Ordering::SeqCst);
        }

        async fn retiring_b_leaves_a_live(&mut self) {
            let session = self.open_session().await;
            self.discard_observed_outputs();
            let (mut socket_a, _) = self.park_response("grant-a", &session, "live A").await;
            let (mut socket_b, _) = self.park_response("grant-b", &session, "later B").await;
            self.b_live.store(false, Ordering::SeqCst);

            assert_truncated(
                read_response(&mut socket_b).await,
                "retired B must truncate its own parked production response",
            );
            assert_complete(
                read_response(&mut socket_a).await,
                "later retired B cannot suppress the earlier live A production response",
            );
            self.b_live.store(true, Ordering::SeqCst);
        }

        async fn expiring_b_leaves_a_live(&mut self) {
            *self.b_deadline.lock().unwrap() = None;
            let session = self.open_session().await;
            self.discard_observed_outputs();
            let (mut socket_a, _) = self.park_response("grant-a", &session, "expiry A").await;
            let (mut socket_b, output_b) = self
                .park_response("grant-b-expiring", &session, "expiry B")
                .await;
            self.expire_b(&output_b).await;

            assert_truncated(
                read_response(&mut socket_b).await,
                "expired B must truncate without reader readiness",
            );
            assert_complete(
                read_response(&mut socket_a).await,
                "B expiry cannot suppress the earlier live A production response",
            );
            let response_a = self.health("grant-a", &session).await;
            assert_eq!(response_a.status(), StatusCode::OK);
        }

        /// End B's authority only after its socket has a pending write. Advance
        /// one timer tick past its exact deadline so its wake can run.
        async fn expire_b(&self, output_b: &super::super::listener::OutputAuthority) {
            let expiry = self
                .b_deadline
                .lock()
                .unwrap()
                .expect("B verifier fixes one absolute deadline at admission");
            let tick = std::time::Duration::from_millis(1);
            tokio::time::advance(expiry - Instant::now() + tick).await;
            self.runtime.state.reap_ended();
            tokio::time::timeout(std::time::Duration::from_secs(2), async {
                while output_b.has_pending_write() {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("expired B parked output must settle before reader readiness");
        }

        async fn open_session(&self) -> String {
            let opening: serde_json::Value = self
                .client
                .post(format!("https://localhost:{}/v1/sessions", self.port))
                .header("origin", "https://app.example")
                .bearer_auth("grant-a")
                .json(&json!({"api_range":">=3 <4"}))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            opening["session_id"].as_str().unwrap().to_owned()
        }

        /// B's verified request renews the session even though its body is refused.
        async fn renew_with_b(&self, session: &str) {
            let renewal = self
                .client
                .patch(format!("https://localhost:{}/v1/settings", self.port))
                .header("origin", "https://app.example")
                .header("X-Build-Session", session)
                .header(CONTENT_TYPE.as_str(), "application/json")
                .bearer_auth("grant-b")
                .body("{not-json")
                .send()
                .await
                .unwrap();
            assert_eq!(renewal.status(), StatusCode::BAD_REQUEST);
        }

        async fn health(&self, grant: &str, session: &str) -> reqwest::Response {
            self.client
                .get(format!("https://localhost:{}/v1/health", self.port))
                .header("origin", "https://app.example")
                .header("X-Build-Session", session)
                .bearer_auth(grant)
                .send()
                .await
                .unwrap()
        }

        fn discard_observed_outputs(&mut self) {
            while self.outputs.try_recv().is_ok() {}
        }

        /// Request a large response without reading it, and return once the
        /// server's write of it is pending.
        async fn park_response(
            &mut self,
            grant: &str,
            session: &str,
            response: &str,
        ) -> (TlsSocket, super::super::listener::OutputAuthority) {
            let socket = self.request_socket(grant, session).await;
            let wait = std::time::Duration::from_secs(2);
            let output = tokio::time::timeout(wait, self.outputs.recv())
                .await
                .unwrap_or_else(|_| panic!("{response} output observer must fire"))
                .unwrap();
            tokio::time::timeout(wait, async {
                while !output.has_pending_write() {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap_or_else(|_| panic!("{response} output reaches its pending-write barrier"));
            (socket, output)
        }

        async fn request_socket(&self, grant: &str, session: &str) -> TlsSocket {
            let port = self.port;
            let request = format!(
                "PATCH /v1/settings HTTP/1.1\r\nHost: localhost:{port}\r\nOrigin: https://app.example\r\nAuthorization: Bearer {grant}\r\nX-Build-Session: {session}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
            );
            let socket = tokio::net::TcpSocket::new_v4().unwrap();
            socket.set_recv_buffer_size(128 * 1024).unwrap();
            let socket = socket
                .connect((std::net::Ipv4Addr::LOCALHOST, port).into())
                .await
                .unwrap();
            let name = rustls::pki_types::ServerName::try_from("localhost").unwrap();
            let mut socket = self.connector.connect(name, socket).await.unwrap();
            socket.write_all(request.as_bytes()).await.unwrap();
            socket
        }
    }

    fn self_signed_tls(dir: &std::path::Path) -> (rcgen::Certificate, Arc<rustls::ServerConfig>) {
        let rcgen::CertifiedKey { cert, key_pair } =
            rcgen::generate_simple_self_signed(vec!["localhost".to_owned()]).unwrap();
        let cert_path = dir.join("cert.pem");
        let key_path = dir.join("key.pem");
        std::fs::write(&cert_path, cert.pem()).unwrap();
        std::fs::write(&key_path, key_pair.serialize_pem()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        let tls = super::super::tls::load(&cert_path, &key_path).unwrap();
        (cert, tls)
    }

    fn large_reply_execution() -> Arc<ExecutionService> {
        let payload = "x".repeat(7 * 1024 * 1024);
        ExecutionService::new(
            FrameHandler::new(FrameClock::new(), move |_, frame, _| {
                json!({"id": frame.payload["id"], "ok": true, "result": {"payload": payload.clone()}})
            })
            .with_greeting_reads(
                |epoch| json!({"api_version": crate::api::API_VERSION, "bridge_epoch": epoch}),
            ),
        )
    }

    fn control_client(cert: &rcgen::Certificate) -> reqwest::Client {
        reqwest::Client::builder()
            .no_proxy()
            .http1_only()
            // Use a fresh connection for each control request. The socket
            // checks between requests can race the listener's idle header timer.
            .pool_max_idle_per_host(0)
            .add_root_certificate(reqwest::Certificate::from_pem(cert.pem().as_bytes()).unwrap())
            .build()
            .unwrap()
    }

    fn tls_connector(cert: &rcgen::Certificate) -> tokio_rustls::TlsConnector {
        let mut roots = rustls::RootCertStore::empty();
        roots.add(cert.der().clone()).unwrap();
        let client_config = rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
        tokio_rustls::TlsConnector::from(Arc::new(client_config))
    }

    struct SocketResponse {
        read: std::io::Result<usize>,
        received: usize,
        content_length: usize,
    }

    async fn read_response(socket: &mut TlsSocket) -> SocketResponse {
        let mut response = Vec::new();
        let read = tokio::time::timeout(
            std::time::Duration::from_secs(4),
            socket.read_to_end(&mut response),
        )
        .await
        .expect("the socket response must settle");
        let split = response
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
            .map(|position| position + 4)
            .expect("HTTP response has headers");
        let headers = std::str::from_utf8(&response[..split]).unwrap();
        let content_length = headers
            .lines()
            .find_map(|line| {
                line.to_ascii_lowercase()
                    .strip_prefix("content-length: ")
                    .and_then(|value| value.parse::<usize>().ok())
            })
            .expect("bounded resource response has a content length");
        SocketResponse {
            read,
            received: response.len() - split,
            content_length,
        }
    }

    fn assert_truncated(response: SocketResponse, message: &str) {
        assert!(
            response.read.is_err() || response.received < response.content_length,
            "{message}"
        );
    }

    fn assert_complete(response: SocketResponse, message: &str) {
        response.read.unwrap();
        assert_eq!(response.received, response.content_length, "{message}");
    }

    #[tokio::test]
    async fn explicit_close_recovers_quota_and_stale_close_cannot_harm_successor() {
        let runtime = runtime_with(
            execution(),
            Arc::new(WitnessVerifier {
                calls: Arc::new(AtomicUsize::new(0)),
                authority: Some(authority()),
            }),
        );
        let app = runtime.router();
        let mut first = None;
        for _ in 0..MAX_FAMILY_OPENINGS {
            let response = app
                .clone()
                .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::CREATED);
            let id = opening_id(response).await;
            first.get_or_insert(id);
        }
        assert_eq!(runtime.opening_count(), MAX_FAMILY_OPENINGS);
        let first = first.unwrap();
        let closed = app.clone().oneshot(close_request(&first)).await.unwrap();
        assert_eq!(closed.status(), StatusCode::NO_CONTENT);

        let replacement = app
            .clone()
            .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
            .await
            .unwrap();
        assert_eq!(replacement.status(), StatusCode::CREATED);
        let replacement_id = opening_id(replacement).await;
        let stale = app.oneshot(close_request(&first)).await.unwrap();
        assert_eq!(stale.status(), StatusCode::NOT_FOUND);
        assert_ne!(first, replacement_id);
        assert_eq!(runtime.opening_count(), MAX_FAMILY_OPENINGS);
    }

    #[tokio::test]
    async fn shutdown_retires_every_exact_opening() {
        let runtime = runtime_with(
            execution(),
            Arc::new(WitnessVerifier {
                calls: Arc::new(AtomicUsize::new(0)),
                authority: Some(authority()),
            }),
        );
        for _ in 0..3 {
            let response = runtime
                .router()
                .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::CREATED);
        }
        assert_eq!(runtime.opening_count(), 3);
        assert_eq!(runtime.shutdown(), 3);
        assert_eq!(runtime.opening_count(), 0);
        assert_eq!(runtime.shutdown(), 0);
    }

    #[tokio::test]
    async fn global_opening_bound_recovers_after_revocation() {
        struct UniqueFamilyVerifier {
            calls: AtomicUsize,
            old_live: Arc<AtomicBool>,
        }
        #[async_trait]
        impl GrantVerifier for UniqueFamilyVerifier {
            /// Scripted, with no cache: every lookup is already fresh.
            async fn revalidate(
                &self,
                bearer: &str,
                _source: Option<std::net::IpAddr>,
                _opening_renewal: Option<OpeningRenewalPermit>,
            ) -> Result<VerifiedAuthority, AuthError> {
                self.verify(bearer, None).await
            }

            async fn verify(
                &self,
                _bearer: &str,
                _source: Option<std::net::IpAddr>,
            ) -> Result<VerifiedAuthority, AuthError> {
                let call = self.calls.fetch_add(1, Ordering::SeqCst);
                let live = if call <= MAX_OPENINGS {
                    self.old_live.clone()
                } else {
                    Arc::new(AtomicBool::new(true))
                };
                let mut authority = authority_with(live, std::time::Duration::from_secs(60));
                authority.identity.family_id = format!("family-{call}");
                Ok(authority)
            }
        }

        let old_live = Arc::new(AtomicBool::new(true));
        let runtime = runtime_with(
            execution(),
            Arc::new(UniqueFamilyVerifier {
                calls: AtomicUsize::new(0),
                old_live: old_live.clone(),
            }),
        );
        for _ in 0..MAX_OPENINGS {
            let response = runtime
                .router()
                .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::CREATED);
        }
        let full = runtime
            .router()
            .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
            .await
            .unwrap();
        assert_eq!(full.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(runtime.opening_count(), MAX_OPENINGS);

        old_live.store(false, Ordering::SeqCst);
        let recovered = runtime
            .router()
            .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
            .await
            .unwrap();
        assert_eq!(recovered.status(), StatusCode::CREATED);
        assert_eq!(runtime.opening_count(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn real_listener_applies_policy_and_shutdown_fences_openings() {
        with_manual_time(listener_policy_and_shutdown()).await;
    }

    async fn listener_policy_and_shutdown() {
        struct IssuingVerifier;

        #[async_trait]
        impl GrantVerifier for IssuingVerifier {
            /// Scripted, with no cache: every lookup is already fresh.
            async fn revalidate(
                &self,
                bearer: &str,
                _source: Option<std::net::IpAddr>,
                _opening_renewal: Option<OpeningRenewalPermit>,
            ) -> Result<VerifiedAuthority, AuthError> {
                self.verify(bearer, None).await
            }

            async fn verify(
                &self,
                _bearer: &str,
                _source: Option<std::net::IpAddr>,
            ) -> Result<VerifiedAuthority, AuthError> {
                Ok(authority_with(
                    Arc::new(AtomicBool::new(true)),
                    std::time::Duration::from_millis(300),
                ))
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let rcgen::CertifiedKey { cert, key_pair } =
            rcgen::generate_simple_self_signed(vec!["localhost".to_owned()]).unwrap();
        let cert_path = dir.path().join("cert.pem");
        let key_path = dir.path().join("key.pem");
        std::fs::write(&cert_path, cert.pem()).unwrap();
        std::fs::write(&key_path, key_pair.serialize_pem()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        let tls = super::super::tls::load(&cert_path, &key_path).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let policy = super::super::policy::HttpPolicy::new(
            &format!("https://localhost:{port}"),
            &["https://app.example".to_owned()],
        )
        .unwrap();
        let runtime = runtime_with(execution(), Arc::new(IssuingVerifier));
        let (stop, stopped) = tokio::sync::watch::channel(false);
        let server_runtime = runtime.clone();
        let server = tokio::spawn(async move {
            serve_mounted(listener, tls, policy, server_runtime, stopped).await
        });
        let client = reqwest::Client::builder()
            .no_proxy()
            .http1_only()
            .add_root_certificate(reqwest::Certificate::from_pem(cert.pem().as_bytes()).unwrap())
            .build()
            .unwrap();
        let url = format!("https://localhost:{port}/v1/sessions");

        let denied = client
            .post(&url)
            .header("origin", "https://wrong.example")
            .bearer_auth("account-bound-token")
            .json(&json!({"api_range":">=3 <4"}))
            .send()
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::FORBIDDEN);
        let opened = client
            .post(&url)
            .header("origin", "https://app.example")
            .bearer_auth("account-bound-token")
            .json(&json!({"api_range":">=3 <4"}))
            .send()
            .await
            .unwrap();
        assert_eq!(opened.status(), StatusCode::CREATED);
        assert_eq!(runtime.opening_count(), 1);

        // Advance past the listener's first periodic sweep and observe it
        // reclaiming the expired opening before shutting the listener down.
        tokio::time::advance(std::time::Duration::from_millis(1_001)).await;
        while runtime.opening_count() != 0 {
            tokio::task::yield_now().await;
        }

        stop.send(true).unwrap();
        server.await.unwrap().unwrap();
        assert_eq!(runtime.opening_count(), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn matrix_1_http_reaper_cannot_close_a_newly_published_request_lease() {
        let a_live = Arc::new(AtomicBool::new(true));
        let runtime = runtime_with(
            execution(),
            Arc::new(PairVerifier {
                a_live: a_live.clone(),
                b_live: Arc::new(AtomicBool::new(true)),
                a_lifetime: std::time::Duration::from_secs(60),
                b_lifetime: std::time::Duration::from_secs(60),
                b_deadline: None,
                b_fixed_lifetime: None,
                family_live: Arc::new(AtomicBool::new(true)),
            }),
        );
        let app = runtime.router();
        let opened = app
            .clone()
            .oneshot(open_request_with_token(
                Body::from(r#"{"api_range":">=3 <4"}"#),
                "grant-a",
            ))
            .await
            .unwrap();
        let session_id = opening_id(opened).await;
        let cleanup_calls = Arc::new(AtomicUsize::new(0));
        let cleanup_count = cleanup_calls.clone();
        runtime
            .state
            .execution
            .sessions()
            .set_cleanup_hook(Arc::new(move |_| {
                cleanup_count.fetch_add(1, Ordering::SeqCst);
            }));

        let admission_once = Arc::new(AtomicBool::new(false));
        let (admission_entered_tx, admission_entered_rx) = std::sync::mpsc::sync_channel(1);
        let (admission_release_tx, admission_release_rx) = std::sync::mpsc::sync_channel(1);
        let admission_release_rx = Arc::new(Mutex::new(admission_release_rx));
        runtime
            .state
            .execution
            .sessions()
            .set_admission_hook(Some(Arc::new({
                let admission_once = admission_once.clone();
                move || {
                    if !admission_once.swap(true, Ordering::SeqCst) {
                        admission_entered_tx.send(()).unwrap();
                        admission_release_rx
                            .lock()
                            .unwrap()
                            .recv_timeout(std::time::Duration::from_secs(2))
                            .expect("matrix controller releases admission");
                    }
                }
            })));
        let reaper_once = Arc::new(AtomicBool::new(false));
        let (reaper_entered_tx, reaper_entered_rx) = std::sync::mpsc::sync_channel(1);
        let (reaper_release_tx, reaper_release_rx) = std::sync::mpsc::sync_channel(1);
        let reaper_release_rx = Arc::new(Mutex::new(reaper_release_rx));
        *runtime.state.reap_observer.lock().unwrap() = Some(Arc::new({
            let reaper_once = reaper_once.clone();
            move || {
                if !reaper_once.swap(true, Ordering::SeqCst) {
                    reaper_entered_tx.send(()).unwrap();
                    reaper_release_rx
                        .lock()
                        .unwrap()
                        .recv_timeout(std::time::Duration::from_secs(2))
                        .expect("matrix controller releases the HTTP reaper");
                }
            }
        }));

        let output_b = super::super::listener::OutputAuthority::default();
        let mut request_b = Request::get("/v1/health")
            .header(AUTHORIZATION, "Bearer grant-b")
            .header("X-Build-Session", &session_id)
            .body(Body::empty())
            .unwrap();
        request_b.extensions_mut().insert(output_b.clone());
        let response_b = tokio::spawn(app.clone().oneshot(request_b));
        tokio::task::spawn_blocking(move || {
            admission_entered_rx
                .recv_timeout(std::time::Duration::from_secs(2))
                .expect("B reaches the guarded pre-capture barrier")
        })
        .await
        .unwrap();
        a_live.store(false, Ordering::SeqCst);
        let reaper_state = runtime.state.clone();
        let reaped = tokio::task::spawn_blocking(move || reaper_state.reap_ended());
        tokio::task::spawn_blocking(move || {
            reaper_entered_rx
                .recv_timeout(std::time::Duration::from_secs(2))
                .expect("reaper reaches its non-destructive observation barrier")
        })
        .await
        .unwrap();
        admission_release_tx.send(()).unwrap();
        let response_b = response_b.await.unwrap().unwrap();
        assert_eq!(response_b.status(), StatusCode::OK);
        let bytes_b = axum::body::to_bytes(response_b.into_body(), 64 * 1024)
            .await
            .unwrap();
        reaper_release_tx.send(()).unwrap();
        assert_eq!(reaped.await.unwrap(), 0);
        assert_eq!(runtime.opening_count(), 1);
        assert_eq!(cleanup_calls.load(Ordering::SeqCst), 0);
        let mut socket_b = super::super::listener::BoundedIo::new(tokio::io::sink(), output_b);
        socket_b.write_all(&bytes_b).await.unwrap();
        socket_b.flush().await.unwrap();
        runtime.state.execution.sessions().set_admission_hook(None);
        *runtime.state.reap_observer.lock().unwrap() = None;
    }

    #[tokio::test]
    async fn matrix_2_retirement_wins_and_fully_expired_openings_cannot_revive() {
        for use_http_cleanup in [false, true] {
            let a_live = Arc::new(AtomicBool::new(true));
            let runtime = runtime_with(
                execution(),
                Arc::new(PairVerifier {
                    a_live: a_live.clone(),
                    b_live: Arc::new(AtomicBool::new(true)),
                    a_lifetime: std::time::Duration::from_secs(60),
                    b_lifetime: std::time::Duration::from_secs(60),
                    b_deadline: None,
                    b_fixed_lifetime: None,
                    family_live: Arc::new(AtomicBool::new(true)),
                }),
            );
            let app = runtime.router();
            let opened = app
                .clone()
                .oneshot(open_request_with_token(
                    Body::from(r#"{"api_range":">=3 <4"}"#),
                    "grant-a",
                ))
                .await
                .unwrap();
            let session_id = opening_id(opened).await;
            a_live.store(false, Ordering::SeqCst);
            if use_http_cleanup {
                runtime.state.reap_ended();
            } else {
                runtime.state.execution.sessions().reap_expired();
                runtime.state.reap_ended();
            }
            let (status, _) =
                resource_json_with_token(&app, "GET", "/v1/health", &session_id, None, "grant-b")
                    .await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
            assert_eq!(runtime.opening_count(), 0);
        }

        let a_live = Arc::new(AtomicBool::new(true));
        let runtime = runtime_with(
            execution(),
            Arc::new(PairVerifier {
                a_live: a_live.clone(),
                b_live: Arc::new(AtomicBool::new(true)),
                a_lifetime: std::time::Duration::from_secs(60),
                b_lifetime: std::time::Duration::from_secs(60),
                b_deadline: None,
                b_fixed_lifetime: None,
                family_live: Arc::new(AtomicBool::new(true)),
            }),
        );
        let app = runtime.router();
        let opened = app
            .clone()
            .oneshot(open_request_with_token(
                Body::from(r#"{"api_range":">=3 <4"}"#),
                "grant-a",
            ))
            .await
            .unwrap();
        let session_id = opening_id(opened).await;
        a_live.store(false, Ordering::SeqCst);
        let (status, _) =
            resource_json_with_token(&app, "GET", "/v1/health", &session_id, None, "grant-b").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn matrix_4_opening_response_keeps_its_own_proof_after_b_admission() {
        let a_live = Arc::new(AtomicBool::new(true));
        let runtime = runtime_with(
            execution(),
            Arc::new(PairVerifier {
                a_live: a_live.clone(),
                b_live: Arc::new(AtomicBool::new(true)),
                a_lifetime: std::time::Duration::from_secs(60),
                b_lifetime: std::time::Duration::from_secs(60),
                b_deadline: None,
                b_fixed_lifetime: None,
                family_live: Arc::new(AtomicBool::new(true)),
            }),
        );
        let app = runtime.router();
        let output_a = super::super::listener::OutputAuthority::default();
        let mut open_a =
            open_request_with_token(Body::from(r#"{"api_range":">=3 <4"}"#), "grant-a");
        open_a.extensions_mut().insert(output_a.clone());
        let response_a = app.clone().oneshot(open_a).await.unwrap();
        assert_eq!(response_a.status(), StatusCode::CREATED);
        let session_id = runtime
            .state
            .openings
            .lock()
            .unwrap()
            .keys()
            .next()
            .unwrap()
            .clone();
        let output_b = super::super::listener::OutputAuthority::default();
        let mut request_b = Request::get("/v1/health")
            .header(AUTHORIZATION, "Bearer grant-b")
            .header("X-Build-Session", &session_id)
            .body(Body::empty())
            .unwrap();
        request_b.extensions_mut().insert(output_b.clone());
        let response_b = app.clone().oneshot(request_b).await.unwrap();
        assert_eq!(response_b.status(), StatusCode::OK);
        a_live.store(false, Ordering::SeqCst);
        let bytes_a = axum::body::to_bytes(response_a.into_body(), 64 * 1024)
            .await
            .unwrap();
        let bytes_b = axum::body::to_bytes(response_b.into_body(), 64 * 1024)
            .await
            .unwrap();
        let mut socket_a = super::super::listener::BoundedIo::new(tokio::io::sink(), output_a);
        assert_eq!(
            socket_a.write_all(&bytes_a).await.unwrap_err().kind(),
            std::io::ErrorKind::PermissionDenied
        );
        let mut socket_b = super::super::listener::BoundedIo::new(tokio::io::sink(), output_b);
        socket_b.write_all(&bytes_b).await.unwrap();
        socket_b.flush().await.unwrap();
    }

    #[tokio::test]
    async fn matrix_5_capture_failures_roll_back_without_renewing_or_killing_a() {
        let runtime = runtime_with(
            execution(),
            Arc::new(PairVerifier {
                a_live: Arc::new(AtomicBool::new(true)),
                b_live: Arc::new(AtomicBool::new(true)),
                a_lifetime: std::time::Duration::from_secs(60),
                b_lifetime: std::time::Duration::from_secs(60),
                b_deadline: None,
                b_fixed_lifetime: None,
                family_live: Arc::new(AtomicBool::new(true)),
            }),
        );
        let app = runtime.router();
        let opened = app
            .clone()
            .oneshot(open_request_with_token(
                Body::from(r#"{"api_range":">=3 <4"}"#),
                "grant-a",
            ))
            .await
            .unwrap();
        let session_id = opening_id(opened).await;
        let opening_budget = runtime.state.openings.lock().unwrap()[&session_id]
            .budget
            .clone();
        let held = runtime
            .state
            .buffers
            .reserve(
                1,
                super::super::limits::OPENING_BUFFER_BYTES - 1,
                &opening_budget,
            )
            .unwrap();
        let (status, _) =
            resource_json_with_token(&app, "GET", "/v1/health", &session_id, None, "grant-b").await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        drop(held);

        for _ in 0..40 {
            let mut request = Request::patch("/v1/settings")
                .header(AUTHORIZATION, "Bearer grant-b")
                .header(CONTENT_TYPE, "application/json")
                .header("X-Build-Session", &session_id)
                .header("X-Build-Request-Id", "one")
                .body(Body::from("{not-json"))
                .unwrap();
            request
                .headers_mut()
                .append("X-Build-Request-Id", HeaderValue::from_static("two"));
            request
                .extensions_mut()
                .insert(super::super::listener::OutputAuthority::default());
            assert_eq!(
                app.clone().oneshot(request).await.unwrap().status(),
                StatusCode::BAD_REQUEST
            );
        }
        for _ in 0..40 {
            let mut request = Request::patch("/v1/settings")
                .header(AUTHORIZATION, "Bearer grant-b")
                .header(CONTENT_TYPE, "application/json")
                .header("X-Build-Session", &session_id)
                .body(Body::from("{not-json"))
                .unwrap();
            request
                .extensions_mut()
                .insert(super::super::listener::OutputAuthority::default());
            assert_eq!(
                app.clone().oneshot(request).await.unwrap().status(),
                StatusCode::BAD_REQUEST
            );
        }
        let (status, _) =
            resource_json_with_token(&app, "GET", "/v1/health", &session_id, None, "grant-a").await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn matrix_6_body_intake_stops_when_the_opening_closes() {
        let runtime = runtime_with(
            execution(),
            Arc::new(WitnessVerifier {
                calls: Arc::new(AtomicUsize::new(0)),
                authority: Some(authority()),
            }),
        );
        let app = runtime.router();
        let opened = app
            .clone()
            .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
            .await
            .unwrap();
        let session_id = opening_id(opened).await;
        let session = runtime.state.openings.lock().unwrap()[&session_id]
            .session
            .clone();
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
        let stream = futures_util::stream::poll_fn(move |_| {
            if let Some(entered_tx) = entered_tx.lock().unwrap().take() {
                let _ = entered_tx.send(());
            }
            std::task::Poll::<Option<Result<bytes::Bytes, std::io::Error>>>::Pending
        });
        let mut request = Request::patch("/v1/settings")
            .header(AUTHORIZATION, "Bearer account-bound-token")
            .header(CONTENT_TYPE, "application/json")
            .header("X-Build-Session", &session_id)
            .body(Body::from_stream(stream))
            .unwrap();
        request
            .extensions_mut()
            .insert(super::super::listener::OutputAuthority::default());
        let pending = tokio::spawn(app.clone().oneshot(request));
        entered_rx.await.unwrap();
        runtime.state.execution.sessions().close(&session);
        let response = tokio::time::timeout(std::time::Duration::from_millis(250), pending)
            .await
            .expect("opening close must wake body intake")
            .unwrap()
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn matrix_8_shutdown_cannot_lose_a_verified_opening_before_publication() {
        let runtime = runtime_with(
            execution(),
            Arc::new(WitnessVerifier {
                calls: Arc::new(AtomicUsize::new(0)),
                authority: Some(authority()),
            }),
        );
        let app = runtime.router();
        let (entered_tx, entered_rx) = std::sync::mpsc::sync_channel(1);
        let (release_tx, release_rx) = std::sync::mpsc::sync_channel(1);
        let release_rx = Arc::new(Mutex::new(release_rx));
        *runtime.state.open_observer.lock().unwrap() = Some(Arc::new(move || {
            entered_tx.send(()).unwrap();
            release_rx
                .lock()
                .unwrap()
                .recv_timeout(std::time::Duration::from_secs(2))
                .expect("matrix controller releases opening publication");
        }));
        let opening =
            tokio::spawn(app.oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#))));
        tokio::task::spawn_blocking(move || {
            entered_rx
                .recv_timeout(std::time::Duration::from_secs(2))
                .expect("verified opening reaches pre-publication barrier")
        })
        .await
        .unwrap();
        let (shutdown_started_tx, shutdown_started_rx) = std::sync::mpsc::sync_channel(1);
        let shutdown_runtime = runtime.clone();
        let shutdown = tokio::task::spawn_blocking(move || {
            shutdown_started_tx.send(()).unwrap();
            shutdown_runtime.shutdown();
        });
        tokio::task::spawn_blocking(move || {
            shutdown_started_rx
                .recv_timeout(std::time::Duration::from_secs(2))
                .expect("shutdown reaches the publication race")
        })
        .await
        .unwrap();
        release_tx.send(()).unwrap();
        let response = opening.await.unwrap().unwrap();
        shutdown.await.unwrap();
        assert!(
            response.status() == StatusCode::CREATED
                || response.status() == StatusCode::UNAUTHORIZED,
            "the racing verified opening must either linearize before shutdown or be rejected"
        );
        assert_eq!(runtime.opening_count(), 0);
        assert_eq!(runtime.state.execution.sessions().reap_expired().len(), 0);
    }

    async fn opening_id(response: Response) -> String {
        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
            .await
            .unwrap();
        serde_json::from_slice::<serde_json::Value>(&bytes).unwrap()["session_id"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    fn close_request(session_id: &str) -> Request<Body> {
        close_request_with_token(session_id, "account-bound-token")
    }

    fn close_request_with_token(session_id: &str, token: &str) -> Request<Body> {
        Request::delete(format!("/v1/sessions/{session_id}"))
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .body(Body::empty())
            .unwrap()
    }

    fn open_request(body: Body) -> Request<Body> {
        open_request_with_token(body, "account-bound-token")
    }

    fn open_request_with_token(body: Body, token: &str) -> Request<Body> {
        let mut request = Request::post("/v1/sessions")
            .header(CONTENT_TYPE, "application/json")
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .body(body)
            .unwrap();
        request
            .extensions_mut()
            .insert(super::super::listener::OutputAuthority::default());
        request
    }
}
