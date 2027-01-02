//! Application WebSocket admission and writing on the supervised HTTP listener.

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use axum::{
    body::Body,
    extract::State,
    http::{Request, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::{FutureExt, SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::json;
use tokio::time::{interval_at, timeout, Instant, MissedTickBehavior};
use tokio_tungstenite::tungstenite::{
    protocol::{frame::coding::CloseCode, CloseFrame},
    Message,
};

use crate::{
    application_events::{watch::Watches, Frame, Queue, Top},
    execution::session::{
        DeliveryError, EncodedEvent, EventBinding, EventSink, SessionError, SessionLease,
        StreamClass,
    },
    http::{
        listener::{
            terminal_upgrade::{Handshake, TerminalSocket, TerminalUpgrade},
            OutputAuthority,
        },
        policy,
        sse::{SseEvent, SseSender, MAX_QUEUED_BYTES, MAX_QUEUED_EVENTS},
        stream_slot::StreamError,
    },
};

use super::{
    refusal, renewal,
    subscriptions::{stream_refusal, BindRefusal, HttpStream, Streams},
    HttpResult, HttpState,
};

#[cfg(test)]
#[derive(Default)]
pub(super) struct WatchReplyGate {
    pub(super) entering: tokio::sync::Notify,
    pub(super) installed: tokio::sync::Notify,
    pub(super) release: tokio::sync::Notify,
}

mod tickets;
pub(super) mod watches;
pub(super) use tickets::Tickets;
pub(super) const TICKET_PATH: &str = tickets::PATH;

const PING_INTERVAL: Duration = Duration::from_secs(15);
const CHECK_INTERVAL: Duration = Duration::from_secs(1);
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const RESET: &str = r#"{"type":"reset","reason":"slow_reader"}"#;

pub(super) struct EventSocket {
    output: EventOutput,
    database: Option<String>,
    watches: Watches,
    registered: AtomicBool,
    mutations: tokio::sync::Mutex<()>,
    active_watch: Mutex<Option<String>>,
}

enum EventOutput {
    WebSocket(Arc<Queue>),
    Sse(SseSender),
}

impl EventSocket {
    fn new(output: EventOutput, database: Option<String>) -> Arc<Self> {
        Arc::new(Self {
            output,
            database,
            watches: Watches::default(),
            registered: AtomicBool::new(false),
            mutations: tokio::sync::Mutex::new(()),
            active_watch: Mutex::new(None),
        })
    }

    pub(super) fn sse(sender: SseSender, database: String) -> Arc<Self> {
        Self::new(EventOutput::Sse(sender), Some(database))
    }

    #[cfg(test)]
    pub(super) fn buffered(&self) -> (usize, usize) {
        match &self.output {
            EventOutput::Sse(sender) => sender.buffered(),
            EventOutput::WebSocket(queue) => queue.buffered(),
        }
    }

    fn remove_watch(&self, id: &str) -> Option<String> {
        let token = self.watches.remove(id)?;
        match &self.output {
            EventOutput::WebSocket(queue) => queue.remove_watch(id),
            EventOutput::Sse(sender) => sender.remove_watch(id),
        }
        Some(token)
    }

    pub(super) fn close(&self) {
        match &self.output {
            EventOutput::WebSocket(queue) => queue.close(),
            EventOutput::Sse(sender) => sender.close(),
        }
    }

    fn accepts(&self, payload: &serde_json::Value) -> bool {
        payload["subscription"]
            .as_str()
            .is_some_and(|id| self.watches.contains(id))
    }

    fn send_sse(&self, sender: &SseSender, event: &EncodedEvent) -> Result<(), DeliveryError> {
        let mut sent = Ok(());
        if event.payload()["type"] == "changed" {
            if !self.accepts(event.payload()) {
                return Ok(());
            }
            let text =
                std::str::from_utf8(event.bytes()).map_err(|_| DeliveryError::InvalidPayload)?;
            sent = SseEvent::changed(Frame::from_event(event.payload(), text.to_owned()))
                .and_then(|frame| sender.try_send(frame));
        } else if !self
            .watches
            .route(event.payload(), self.database.as_deref(), |frame| {
                sent = SseEvent::changed(frame).and_then(|frame| sender.try_send(frame));
            })
        {
            sent =
                SseEvent::json("event", event.payload()).and_then(|frame| sender.try_send(frame));
        }
        if sent.is_err_and(|error| error != crate::http::sse::DeliveryError::Full) {
            sender.close();
        }
        sent.map_err(super::subscriptions::delivery_error)
    }
}

impl EventSink for EventSocket {
    fn try_send(&self, event: EncodedEvent) -> Result<(), DeliveryError> {
        let EventOutput::WebSocket(queue) = &self.output else {
            let EventOutput::Sse(sender) = &self.output else {
                unreachable!()
            };
            return self.send_sse(sender, &event);
        };
        if self
            .watches
            .publish_with_data(event.payload(), queue, self.database.as_deref())
        {
            return Ok(());
        }
        if event.payload()["type"] == "changed" && !self.accepts(event.payload()) {
            return Ok(());
        }
        // Keep the binding live through its terminal reset frame. Overflow
        // closes admission to the queue immediately and the writer retires it.
        if event.bytes().len() > MAX_QUEUED_BYTES {
            queue.reset();
        } else {
            let text =
                std::str::from_utf8(event.bytes()).map_err(|_| DeliveryError::InvalidPayload)?;
            queue.push(Frame::from_event(event.payload(), text.to_owned()));
        }
        Ok(())
    }
}

pub(super) async fn issue(State(state): State<HttpState>, request: Request<Body>) -> Response {
    tickets::issue(&state, request)
        .await
        .unwrap_or_else(|error| *error)
}

pub(super) async fn upgrade(
    State(state): State<HttpState>,
    mut request: Request<Body>,
) -> Response {
    upgraded(&state, &mut request).unwrap_or_else(|error| *error)
}

fn upgraded(state: &HttpState, request: &mut Request<Body>) -> HttpResult<Response> {
    let origin = policy::socket_origin(request)?;
    let handshake =
        Handshake::parse_events(request).map_err(|error| Box::new(error.into_response()))?;
    let upgrade = request
        .extensions()
        .get::<TerminalUpgrade>()
        .cloned()
        .ok_or_else(unavailable)?;
    let output = request
        .extensions()
        .get::<OutputAuthority>()
        .cloned()
        .ok_or_else(unavailable)?;
    let (socket, reservation) =
        state
            .event_tickets
            .redeem(handshake.ticket(), origin, |ticket, family| {
                if !state.accepting.load(Ordering::Acquire) {
                    return Err(unavailable());
                }
                let reservation = state
                    .buffers
                    .reserve_stream(family)
                    .map_err(|_| overloaded())?;
                let socket = SocketBinding::install(state, ticket)?;
                Ok((socket, reservation))
            })?;
    socket.fence(&output);
    super::observe_output(state, &output);
    upgrade
        .accept_events(request, handshake, Arc::new(reservation), move |wire| {
            Box::pin(async move { socket.serve(wire).await })
        })
        .map_err(|error| Box::new(error.into_response()))
}

struct SocketBinding {
    session: SessionLease,
    binding: EventBinding,
    streams: Arc<Streams>,
    handle: String,
    hello: String,
    socket: Arc<EventSocket>,
}

impl SocketBinding {
    fn install(state: &HttpState, ticket: &tickets::Ticket) -> HttpResult<Self> {
        let greeting = state
            .execution
            .greeting(&ticket.session)
            .map_err(|_| unauthorized())?;
        let handle = uuid::Uuid::new_v4().to_string();
        let queue = Queue::new(MAX_QUEUED_EVENTS, MAX_QUEUED_BYTES);
        let database = greeting["journal_incarnation"].as_str();
        let carried_data = database.is_some() && ticket.carried_data;
        let hello = json!({
            "type": "hello",
            "binding": handle,
            "database_id": database.unwrap_or(crate::bridge_epoch::current()),
            "changed_data": carried_data,
        })
        .to_string();
        let socket = EventSocket::new(
            EventOutput::WebSocket(queue),
            database.filter(|_| carried_data).map(str::to_owned),
        );
        let sessions = state.execution.sessions();
        let stream = ticket
            .streams
            .replace_bound(ticket.predecessor.as_deref(), &handle, |prior| {
                sessions
                    .replace_events_if(
                        &ticket.session,
                        StreamClass::Application,
                        prior.map(|stream| &stream.binding),
                        socket.clone(),
                        || ticket.valid(),
                    )
                    .map(|binding| HttpStream::socket(binding, socket.clone()))
                    .map_err(BindRefusal::Session)
            })
            .map_err(|error| match error {
                BindRefusal::Slot(error) => stream_refusal(error),
                BindRefusal::Session(error) => session_refusal(error),
            })?;
        Ok(Self {
            session: ticket.session.clone(),
            binding: stream.binding,
            streams: ticket.streams.clone(),
            handle,
            hello,
            socket,
        })
    }

    fn fence(&self, output: &OutputAuthority) {
        let (authorized, deadline) = renewal::lifecycle_fences(&self.session);
        let binding = self.binding.clone();
        let socket = self.socket.clone();
        // The listener rechecks under the Opening gate during each write and
        // flush, including a send that was parked during a revoke or rebind.
        output.bind(
            Arc::new(move || {
                authorized()
                    && binding.is_current()
                    && socket
                        .active_watch
                        .lock()
                        .unwrap()
                        .as_deref()
                        .is_none_or(|watch| socket.watches.contains(watch))
            }),
            deadline,
            self.session.opening().clone(),
        );
    }

    async fn serve(self, wire: &mut TerminalSocket) {
        let EventOutput::WebSocket(queue) = &self.socket.output else {
            return;
        };
        if !send(wire, &self.hello).await {
            return;
        }
        let mut heartbeat = Heartbeat::new();
        let mut checks = interval_at(Instant::now(), CHECK_INTERVAL);
        checks.set_missed_tick_behavior(MissedTickBehavior::Skip);
        loop {
            if !self.binding.is_live() || !self.session.authorization().is_valid() {
                break;
            }
            let next = tokio::select! {
                _ = checks.tick() => continue,
                frame = queue.next() => Next::Queued(frame),
                _ = heartbeat.tick.tick() => Next::Ping,
                content = wire.next() => Next::Incoming(content.and_then(Result::ok)),
            };
            if !self.send_next(wire, &mut heartbeat, next).await {
                break;
            }
        }
    }

    async fn send_next(
        &self,
        wire: &mut TerminalSocket,
        heartbeat: &mut Heartbeat,
        next: Next,
    ) -> bool {
        let payload = match next {
            Next::Queued(Top::Frame(frame)) => {
                if frame
                    .watch()
                    .is_some_and(|watch| !self.socket.watches.contains(watch))
                {
                    return true;
                }
                *self.socket.active_watch.lock().unwrap() = frame.watch().map(str::to_owned);
                let sent = send(wire, frame.text()).await;
                *self.socket.active_watch.lock().unwrap() = None;
                return sent;
            }
            Next::Queued(Top::Reset) => {
                if send(wire, RESET).await {
                    let _ = timeout(WRITE_TIMEOUT, wire.send(Message::Close(None))).await;
                }
                return false;
            }
            Next::Queued(_) | Next::Incoming(None) => return false,
            Next::Ping => heartbeat.ping(),
            Next::Incoming(Some(Message::Text(text))) => match heartbeat.receive(text.as_str()) {
                Ok(Some(payload)) => Some(payload),
                Ok(None) => return true,
                Err(()) => {
                    let _ = timeout(
                        WRITE_TIMEOUT,
                        wire.send(Message::Close(Some(CloseFrame {
                            code: CloseCode::Policy,
                            reason: "invalid application event message".into(),
                        }))),
                    )
                    .await;
                    return false;
                }
            },
            Next::Incoming(Some(Message::Ping(_))) => {
                return timeout(WRITE_TIMEOUT, wire.flush())
                    .await
                    .is_ok_and(|result| result.is_ok())
            }
            Next::Incoming(Some(Message::Pong(_))) => return true,
            Next::Incoming(Some(_)) => return false,
        };
        match payload {
            Some(payload) => send(wire, &payload).await,
            None => false,
        }
    }
}

impl Drop for SocketBinding {
    fn drop(&mut self) {
        self.streams.release(&self.handle);
    }
}

async fn send(wire: &mut TerminalSocket, text: &str) -> bool {
    match timeout(
        WRITE_TIMEOUT,
        wire.send(Message::Text(text.to_owned().into())),
    )
    .await
    {
        Ok(Ok(())) => true,
        Ok(Err(_)) => false,
        Err(_) => {
            let _ = wire.send(Message::Text(RESET.into())).now_or_never();
            false
        }
    }
}

enum Next {
    Queued(Top),
    Ping,
    Incoming(Option<Message>),
}

struct Heartbeat {
    tick: tokio::time::Interval,
    pending: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum HeartbeatMessage {
    Ping { nonce: String },
    Pong { nonce: String },
}

impl Heartbeat {
    fn new() -> Self {
        let mut tick = interval_at(Instant::now() + PING_INTERVAL, PING_INTERVAL);
        tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
        Self {
            tick,
            pending: None,
        }
    }

    fn ping(&mut self) -> Option<String> {
        if self.pending.is_some() {
            return None;
        }
        let nonce = uuid::Uuid::new_v4().to_string();
        let ping = json!({"type": "ping", "nonce": nonce}).to_string();
        self.pending = Some(nonce);
        Some(ping)
    }

    fn receive(&mut self, text: &str) -> Result<Option<String>, ()> {
        match serde_json::from_str(text).map_err(|_| ())? {
            HeartbeatMessage::Ping { nonce } if !nonce.is_empty() && nonce.len() <= 128 => {
                Ok(Some(json!({"type": "pong", "nonce": nonce}).to_string()))
            }
            HeartbeatMessage::Pong { nonce } if self.pending.as_deref() == Some(nonce.as_str()) => {
                self.pending = None;
                Ok(None)
            }
            _ => Err(()),
        }
    }
}

fn invalid() -> Box<Response> {
    refusal(StatusCode::BAD_REQUEST, "invalid_request").into()
}

fn unauthorized() -> Box<Response> {
    refusal(StatusCode::UNAUTHORIZED, "invalid_credential").into()
}

fn overloaded() -> Box<Response> {
    refusal(StatusCode::TOO_MANY_REQUESTS, "overloaded").into()
}

fn session_refusal(error: SessionError) -> Box<Response> {
    match error {
        SessionError::Full => overloaded(),
        SessionError::StaleBinding => stream_refusal(StreamError::Replaced),
        _ => unauthorized(),
    }
}

fn unavailable() -> Box<Response> {
    refusal(StatusCode::SERVICE_UNAVAILABLE, "unavailable").into()
}
