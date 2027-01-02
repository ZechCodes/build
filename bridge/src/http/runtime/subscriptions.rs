//! Mounted SSE subscriptions: one application event stream per HTTP opening.
//!
//! `POST /v1/subscriptions` issues a handle, `GET .../events` binds the
//! opening's application `EventBinding` to a bounded SSE body, and `DELETE`
//! retires it. Resource requests name the handle in `X-Build-Subscription`.
//! There is no event ID or replay: reconnecting refreshes current state.
use std::sync::{Arc, Mutex};

use axum::{
    body::Body,
    extract::{Path, State},
    http::{
        header::{CACHE_CONTROL, CONTENT_TYPE},
        request::Parts,
        HeaderMap, HeaderValue, Request, StatusCode,
    },
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::json;

use super::{
    auth_refusal, bearer, body_refusal, exact_header, refusal, resource_opening,
    resource_session_id, HttpResult, HttpState, OpeningTrace, RequestTimer, Stage, LIFECYCLE_BYTES,
};
use crate::execution::session::{
    DeliveryError, EncodedEvent, EventBinding, EventSink, RequestAuthorization, SessionError,
    SessionLease, StreamClass,
};
use crate::http::{
    listener::OutputAuthority,
    sse::{self, SseEvent, SseReceiver, SseSender},
    sse_stream,
    stream_slot::{RetireBinding, StreamError, StreamSlot},
};

pub(super) type Streams = StreamSlot<HttpStream>;

/// The installed application binding and the SSE queue it feeds.
#[derive(Clone)]
pub(super) struct HttpStream {
    pub(super) binding: EventBinding,
    output: StreamOutput,
}

#[derive(Clone)]
enum StreamOutput {
    Sse(SseSender),
    Socket(Arc<super::event_socket::EventSocket>),
}

impl HttpStream {
    pub(super) fn socket(
        binding: EventBinding,
        socket: Arc<super::event_socket::EventSocket>,
    ) -> Self {
        Self {
            binding,
            output: StreamOutput::Socket(socket),
        }
    }

    pub(super) fn event_socket(&self) -> Option<&Arc<super::event_socket::EventSocket>> {
        match &self.output {
            StreamOutput::Socket(socket) => Some(socket),
            StreamOutput::Sse(_) => None,
        }
    }
}

#[cfg(test)]
impl HttpStream {
    /// Events and bytes still charged to this stream's queue.
    pub(super) fn queued(&self) -> (usize, usize) {
        match &self.output {
            StreamOutput::Sse(sender) => sender.buffered(),
            StreamOutput::Socket(socket) => socket.sse_buffered(),
        }
    }
}

impl RetireBinding for HttpStream {
    fn retire(&self) {
        self.binding.close();
        match &self.output {
            StreamOutput::Sse(sender) => sender.close(),
            StreamOutput::Socket(socket) => socket.close(),
        }
    }
}

/// Application pushes become `event` frames; the queue never waits on a socket.
struct SseSink(SseSender);

impl EventSink for SseSink {
    /// A failed delivery retires the binding, so it also ends the stream now
    /// and returns its reservation, rather than at the next heartbeat. A full
    /// queue has already closed itself and keeps its `reset_required` frame.
    fn try_send(&self, event: EncodedEvent) -> Result<(), DeliveryError> {
        let delivered =
            SseEvent::json("event", event.payload()).and_then(|event| self.0.try_send(event));
        if delivered.is_err_and(|error| error != sse::DeliveryError::Full) {
            self.0.close();
        }
        delivered.map_err(delivery_error)
    }
}

pub(super) fn delivery_error(error: sse::DeliveryError) -> DeliveryError {
    match error {
        sse::DeliveryError::Closed => DeliveryError::Closed,
        sse::DeliveryError::Full => DeliveryError::Full,
        sse::DeliveryError::TooLarge => DeliveryError::TooLarge,
        sse::DeliveryError::Unsupported => DeliveryError::InvalidPayload,
    }
}

/// A verified caller's own opening, resumed under this request's grant.
struct StreamOpening {
    trace: Arc<OpeningTrace>,
    session: SessionLease,
    authorization: RequestAuthorization,
    deadline: tokio::time::Instant,
    streams: Arc<Streams>,
    generation: String,
    output: OutputAuthority,
    family_id: String,
}

async fn stream_opening(state: &HttpState, request: &Parts) -> HttpResult<StreamOpening> {
    let bearer = bearer(&request.headers)
        .ok_or_else(|| refusal(StatusCode::UNAUTHORIZED, "invalid_credential"))?;
    let session_id = resource_session_id(&request.headers)?;
    let authority = state
        .verify_bearer(bearer, session_id, &request.extensions)
        .await
        .map_err(auth_refusal)?;
    authority
        .ensure_scope("bridge:read")
        .map_err(auth_refusal)?;
    let output = request
        .extensions
        .get::<OutputAuthority>()
        .cloned()
        .ok_or_else(|| refusal(StatusCode::SERVICE_UNAVAILABLE, "unavailable"))?;
    let opening = resource_opening(state, session_id, &authority)?;
    let deadline = opening
        .authorization
        .deadline()
        .ok_or_else(|| refusal(StatusCode::UNAUTHORIZED, "invalid_credential"))?;
    Ok(StreamOpening {
        trace: opening.trace,
        session: opening.session,
        authorization: opening.authorization,
        deadline,
        streams: opening.streams,
        generation: opening.generation,
        output,
        family_id: authority.identity.family_id.clone(),
    })
}

impl StreamOpening {
    fn check(&self) -> Arc<dyn Fn() -> bool + Send + Sync> {
        let authorization = self.authorization.clone();
        Arc::new(move || authorization.is_valid())
    }

    fn bind_output(
        &self,
        check: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> crate::http::listener::OutputTicket {
        let deadline = self.deadline;
        self.output.bind(
            check,
            Arc::new(move || deadline),
            self.session.opening().clone(),
        )
    }

    fn json(&self, status: StatusCode, value: serde_json::Value) -> Response {
        let encoded = serde_json::to_vec(&value).expect("lifecycle replies are plain JSON");
        let bytes = crate::http::body::authority_bytes(encoded, self.bind_output(self.check()));
        let mut response = Response::new(Body::from(bytes));
        *response.status_mut() = status;
        response
            .headers_mut()
            .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        response
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateRequest {
    kind: SubscriptionKind,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum SubscriptionKind {
    Application,
}

pub(super) async fn create(State(state): State<HttpState>, request: Request<Body>) -> Response {
    let mut timer = RequestTimer::start();
    let response = created(&state, request, &mut timer)
        .await
        .unwrap_or_else(|error| *error);
    timer.response(response.status());
    response
}

async fn created(
    state: &HttpState,
    request: Request<Body>,
    timer: &mut RequestTimer,
) -> HttpResult<Response> {
    let (parts, body) = request.into_parts();
    let opening = stream_opening(state, &parts).await?;
    timer.stage(&opening.trace, Stage::Subscribe);
    let predecessor = subscription_header(&parts.headers)?.map(str::to_owned);
    let check = opening.check();
    let body =
        crate::http::body::read_json_authorized(body, LIFECYCLE_BYTES, opening.deadline, || {
            check()
        })
        .await
        .map_err(body_refusal)?;
    let CreateRequest {
        kind: SubscriptionKind::Application,
    } = serde_json::from_value(body)
        .map_err(|_| refusal(StatusCode::BAD_REQUEST, "invalid_request"))?;
    let subscription_id = opening
        .streams
        .replace(predecessor.as_deref())
        .map_err(stream_refusal)?;
    Ok(opening.json(
        StatusCode::CREATED,
        json!({
            "subscription_id": subscription_id,
            "opening_generation": opening.generation,
            "events_path": format!("/v1/subscriptions/{subscription_id}/events"),
            "durable": false,
        }),
    ))
}

pub(super) async fn events(
    Path(subscription_id): Path<String>,
    State(state): State<HttpState>,
    request: Request<Body>,
) -> Response {
    let mut timer = RequestTimer::start();
    match streamed(&state, subscription_id, request, &mut timer).await {
        Ok(response) => response.map(|body| timer.observe_hello(body)),
        Err(error) => {
            timer.response(error.status());
            *error
        }
    }
}

async fn streamed(
    state: &HttpState,
    subscription_id: String,
    request: Request<Body>,
    timer: &mut RequestTimer,
) -> HttpResult<Response> {
    let (parts, _) = request.into_parts();
    let opening = stream_opening(state, &parts).await?;
    timer.stage(&opening.trace, Stage::Sse);
    if parts.headers.contains_key("Last-Event-ID") {
        return Err(refusal(StatusCode::BAD_REQUEST, "cursor_unsupported").into());
    }
    let reservation = state
        .buffers
        .reserve_stream(&opening.family_id)
        .map_err(|_| refusal(StatusCode::TOO_MANY_REQUESTS, "overloaded"))?;
    let (sender, receiver) = sse::channel();
    let database = event_database(state, &opening, &parts.headers)?;
    // Queued before the binding exists, so no application push precedes it.
    sender
        .try_send(hello(
            &subscription_id,
            &opening.generation,
            database.as_deref(),
        ))
        .map_err(|_| refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal"))?;
    let stream = bind_stream(state, &opening, &subscription_id, &sender, database)?;
    Ok(event_response(
        state,
        opening,
        subscription_id,
        stream,
        sender,
        receiver,
        reservation,
    ))
}

const EVENTS_V2_ACCEPT: &str = "text/event-stream; build-events=2";

fn event_database(
    state: &HttpState,
    opening: &StreamOpening,
    headers: &HeaderMap,
) -> HttpResult<Option<String>> {
    if !state.execution.offers_v2()
        || headers
            .get(axum::http::header::ACCEPT)
            .and_then(|value| value.to_str().ok())
            != Some(EVENTS_V2_ACCEPT)
    {
        return Ok(None);
    }
    let greeting = state
        .execution
        .greeting(&opening.session)
        .map_err(|_| refusal(StatusCode::UNAUTHORIZED, "invalid_credential"))?;
    Ok(greeting["journal_incarnation"].as_str().map(str::to_owned))
}

fn hello(subscription_id: &str, generation: &str, database: Option<&str>) -> SseEvent {
    let mut greeting = json!({
        "durable": false,
        "recovery": "current_state_refresh",
        "subscription_id": subscription_id,
        "opening_generation": generation,
        "bridge_epoch": crate::bridge_epoch::current(),
    });
    if let Some(database) = database {
        greeting["database_id"] = json!(database);
        greeting["changed_data"] = json!(true);
    }
    SseEvent::json("hello", &greeting).expect("the hello frame is small and named")
}

/// Why a GET could not install its binding.
pub(super) enum BindRefusal {
    Slot(StreamError),
    Session(SessionError),
}

impl From<StreamError> for BindRefusal {
    fn from(error: StreamError) -> Self {
        Self::Slot(error)
    }
}

/// Installs the binding while this handle is current and unconsumed.
fn bind_stream(
    state: &HttpState,
    opening: &StreamOpening,
    subscription_id: &str,
    sender: &SseSender,
    database: Option<String>,
) -> HttpResult<HttpStream> {
    let sessions = state.execution.sessions();
    let bound = opening.streams.bind(subscription_id, |predecessor| {
        let socket = database
            .map(|database| super::event_socket::EventSocket::sse(sender.clone(), database));
        let sink: Arc<dyn EventSink> = match &socket {
            Some(socket) => socket.clone(),
            None => Arc::new(SseSink(sender.clone())),
        };
        sessions
            .replace_events(
                &opening.session,
                StreamClass::Application,
                predecessor.map(|stream| &stream.binding),
                sink,
            )
            .map(|binding| HttpStream {
                binding,
                output: socket
                    .map_or_else(|| StreamOutput::Sse(sender.clone()), StreamOutput::Socket),
            })
            .map_err(BindRefusal::Session)
    });
    bound.map_err(|refused| match refused {
        BindRefusal::Slot(error) => stream_refusal(error),
        BindRefusal::Session(SessionError::StaleBinding) => stream_refusal(StreamError::Replaced),
        BindRefusal::Session(_) => refusal(StatusCode::UNAUTHORIZED, "invalid_credential").into(),
    })
}

fn event_response(
    state: &HttpState,
    opening: StreamOpening,
    subscription_id: String,
    stream: HttpStream,
    sender: SseSender,
    receiver: SseReceiver,
    reservation: crate::http::limits::BufferReservation,
) -> Response {
    // The stream outlives this GET's grant only while the opening is renewed.
    let (authorized, deadline) = super::renewal::lifecycle_fences(&opening.session);
    let binding = stream.binding.clone();
    let check: Arc<dyn Fn() -> bool + Send + Sync> =
        Arc::new(move || authorized() && binding.is_live());
    let ticket = Mutex::new(Some(opening.output.bind(
        check.clone(),
        deadline.clone(),
        opening.session.opening().clone(),
    )));
    super::observe_output(state, &opening.output);
    let timing = opening.output.stream_timing();
    let streams = opening.streams.clone();
    let session = opening.session.clone();
    let cleanup = state.clone();
    let close = Arc::new(move || {
        streams.release(&subscription_id);
        if let Some(ticket) = ticket.lock().unwrap().take() {
            ticket.release();
        }
        if !session.is_live() {
            cleanup.reap_ended();
        }
    });
    let body = sse_stream::application_body(
        sender,
        receiver,
        Arc::new(reservation),
        check,
        deadline,
        close,
        timing,
    );
    let mut response = Response::new(body);
    let headers = response.headers_mut();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("text/event-stream; charset=utf-8"),
    );
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

pub(super) async fn delete(
    Path(subscription_id): Path<String>,
    State(state): State<HttpState>,
    request: Request<Body>,
) -> Response {
    deleted(&state, &subscription_id, request)
        .await
        .unwrap_or_else(|error| *error)
}

async fn deleted(
    state: &HttpState,
    subscription_id: &str,
    request: Request<Body>,
) -> HttpResult<Response> {
    let (parts, _) = request.into_parts();
    let opening = stream_opening(state, &parts).await?;
    opening
        .streams
        .delete(subscription_id)
        .map_err(stream_refusal)?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// The binding a resource request captures; required methods need a live one.
pub(super) fn resource_events(
    streams: &Streams,
    headers: &HeaderMap,
    requires_events: bool,
) -> HttpResult<Option<EventBinding>> {
    match subscription_header(headers)? {
        None if requires_events => Err(stream_refusal(StreamError::Required)),
        None => Ok(None),
        Some(handle) => streams
            .binding(Some(handle))
            .ok()
            .filter(|stream| stream.binding.is_live())
            .map(|stream| Some(stream.binding))
            .ok_or_else(|| stream_refusal(StreamError::Replaced)),
    }
}

pub(super) fn subscription_header(headers: &HeaderMap) -> HttpResult<Option<&str>> {
    match exact_header(headers, "X-Build-Subscription") {
        Ok(None) => Ok(None),
        Ok(Some(handle)) if !handle.is_empty() && handle.len() <= 128 => Ok(Some(handle)),
        _ => Err(refusal(StatusCode::BAD_REQUEST, "invalid_request").into()),
    }
}

pub(super) fn stream_refusal(error: StreamError) -> Box<Response> {
    let code = match error {
        StreamError::Required => "stream_required",
        StreamError::Replaced | StreamError::Consumed => "stream_replaced",
    };
    refusal(StatusCode::CONFLICT, code).into()
}
