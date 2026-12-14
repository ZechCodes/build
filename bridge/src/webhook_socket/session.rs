//! One authenticated connection: the handshake, then calls into the inbox
//! and outcomes out of it until the socket ends.

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

use super::codes::hosted_outcome;
use super::gate::RevocationGate;
use super::protocol::{
    parse_inbound, valid_nonce, AckResult, HookList, Inbound, NackReason, Outbound,
};
use super::reporter::{OutcomeReporter, OUTCOME_BATCH};
use crate::http::hosted::WebhookSocketProof;
use crate::logline::say;
use crate::store::webhook_inbox::{
    SealedWebhookCall, WebhookAcceptance, WebhookCallId, WebhookInboxError,
};
use crate::store::webhook_outcome_rejections::OutcomeRejectionReason;
use crate::store::{Store, StoreError};

/// How long the hosted service has to send its challenge, and then its
/// welcome after the proof.
pub const HANDSHAKE_WAIT: Duration = Duration::from_secs(10);
/// How often unreported outcomes are offered.
pub const OUTCOME_PERIOD: Duration = Duration::from_secs(5);
/// How often the bridge pings.
pub const PING_PERIOD: Duration = Duration::from_secs(20);
/// A peer silent this long is dropped.
pub const SILENCE_LIMIT: Duration = Duration::from_secs(60);

/// Why a connection ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionEnd {
    /// The hosted service closed it, with this code.
    Closed(Option<u16>),
    /// The bridge refused the handshake.
    Refused(&'static str),
    /// The transport failed or the peer broke the protocol.
    Dropped(String),
    /// Nothing arrived for [`SILENCE_LIMIT`] or a handshake deadline.
    Silent,
}

/// What a connection needs from the bridge.
pub(super) struct Context<'a> {
    pub store: &'a Store,
    pub gate: &'a RevocationGate,
    pub signer: &'a WebhookSocketProof,
    pub origin: &'a str,
    pub device_id: &'a str,
}

/// Run `work` on the blocking pool: the store is SQLite. `None` if it
/// panicked.
async fn blocking<T: Send + 'static>(
    store: &Store,
    work: impl FnOnce(&Store) -> T + Send + 'static,
) -> Option<T> {
    let store = store.clone();
    tokio::task::spawn_blocking(move || work(&store)).await.ok()
}

pub(super) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// Answer the challenge and wait for the welcome. Nothing but the welcome
/// is acted on before it: a call that arrives early is dropped, unstored
/// and unanswered, and the hosted service sends it again.
pub(super) async fn authenticate<S>(
    ws: &mut WebSocketStream<S>,
    context: &Context<'_>,
) -> Result<HookList, SessionEnd>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let write_deadline = Instant::now() + HANDSHAKE_WAIT;
    let (nonce, issuer) = match next_frame(ws, context.device_id, HANDSHAKE_WAIT).await? {
        Inbound::Challenge { nonce, issuer } => (nonce, issuer),
        _ => return Err(SessionEnd::Dropped("expected a challenge".into())),
    };
    if issuer != context.origin {
        return Err(refuse(
            ws,
            "challenge issuer is not the paired origin",
            write_deadline,
        )
        .await);
    }
    if !valid_nonce(&nonce) {
        return Err(refuse(ws, "challenge nonce is malformed", write_deadline).await);
    }
    let proof = context
        .signer
        .nonce_proof(&nonce, now_ms() / 1000)
        .map_err(|error| SessionEnd::Dropped(format!("cannot sign the proof: {error}")))?;
    send(ws, &Outbound::Auth { proof }, write_deadline).await?;
    let welcome = async {
        loop {
            if let Inbound::Welcome(list) =
                next_frame(ws, context.device_id, HANDSHAKE_WAIT).await?
            {
                return Ok(list);
            }
        }
    };
    tokio::time::timeout(HANDSHAKE_WAIT, welcome)
        .await
        .unwrap_or(Err(SessionEnd::Silent))
}

async fn refuse<S>(ws: &mut WebSocketStream<S>, why: &'static str, deadline: Instant) -> SessionEnd
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let frame = CloseFrame {
        code: CloseCode::Policy,
        reason: why.into(),
    };
    let _ = tokio::time::timeout_at(deadline, ws.close(Some(frame))).await;
    SessionEnd::Refused(why)
}

/// The next text frame, parsed; a close or a failure ends the connection.
async fn next_frame<S>(
    ws: &mut WebSocketStream<S>,
    device_id: &str,
    wait: Duration,
) -> Result<Inbound, SessionEnd>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    loop {
        let message = tokio::time::timeout(wait, ws.next())
            .await
            .map_err(|_| SessionEnd::Silent)?;
        match end_or_message(message)? {
            Message::Text(text) => return Ok(parse_inbound(&text, device_id)),
            Message::Close(frame) => return Err(closed(frame)),
            _ => {}
        }
    }
}

fn end_or_message(
    message: Option<Result<Message, tokio_tungstenite::tungstenite::Error>>,
) -> Result<Message, SessionEnd> {
    match message {
        None => Err(SessionEnd::Dropped("the socket ended".into())),
        Some(Err(error)) => Err(SessionEnd::Dropped(error.to_string())),
        Some(Ok(message)) => Ok(message),
    }
}

fn closed(frame: Option<CloseFrame<'_>>) -> SessionEnd {
    SessionEnd::Closed(frame.map(|frame| u16::from(frame.code)))
}

async fn send<S>(
    ws: &mut WebSocketStream<S>,
    frame: &Outbound,
    deadline: Instant,
) -> Result<(), SessionEnd>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let Some(text) = frame.to_text() else {
        say("webhook socket: a frame over the outbound limit was not sent");
        return Ok(());
    };
    write(ws, Message::Text(text), deadline).await
}

/// Write one message, ending the connection if the peer has not taken it by
/// `deadline`. Deadlines are absolute, so a run of writes cannot stretch
/// them, and a peer that stops reading cannot hold the connection (or the
/// gate's hook list) open.
async fn write<S>(
    ws: &mut WebSocketStream<S>,
    message: Message,
    deadline: Instant,
) -> Result<(), SessionEnd>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    match tokio::time::timeout_at(deadline, ws.send(message)).await {
        Ok(sent) => sent.map_err(|error| SessionEnd::Dropped(error.to_string())),
        Err(_) => Err(SessionEnd::Silent),
    }
}

/// The connection after its welcome.
pub(super) struct Session<'a, S> {
    ws: WebSocketStream<S>,
    context: &'a Context<'a>,
    device_epoch: u64,
    reporter: OutcomeReporter,
    last_heard: Instant,
}

impl<'a, S> Session<'a, S>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    pub(super) fn new(ws: WebSocketStream<S>, context: &'a Context<'a>, device_epoch: u64) -> Self {
        Self {
            ws,
            context,
            device_epoch,
            reporter: OutcomeReporter::default(),
            last_heard: Instant::now(),
        }
    }

    /// Serve the connection until it ends. Nothing is sent after the
    /// hosted service's close.
    pub(super) async fn run(mut self) -> SessionEnd {
        let mut outcomes = tokio::time::interval(OUTCOME_PERIOD);
        let mut pings = tokio::time::interval_at(Instant::now() + PING_PERIOD, PING_PERIOD);
        loop {
            let silence = tokio::time::sleep_until(self.last_heard + SILENCE_LIMIT);
            let step = tokio::select! {
                message = self.ws.next() => self.on_message(message).await,
                _ = outcomes.tick() => self.report_outcomes().await,
                _ = pings.tick() => self.ping().await,
                () = silence => Err(SessionEnd::Silent),
            };
            if let Err(end) = step {
                return end;
            }
        }
    }

    /// Writes must land before the peer would count as silent.
    fn write_deadline(&self) -> Instant {
        self.last_heard + SILENCE_LIMIT
    }

    async fn ping(&mut self) -> Result<(), SessionEnd> {
        let deadline = self.write_deadline();
        write(&mut self.ws, Message::Ping(Vec::new()), deadline).await
    }

    async fn send(&mut self, frame: &Outbound) -> Result<(), SessionEnd> {
        let deadline = self.write_deadline();
        send(&mut self.ws, frame, deadline).await
    }

    async fn on_message(
        &mut self,
        message: Option<Result<Message, tokio_tungstenite::tungstenite::Error>>,
    ) -> Result<(), SessionEnd> {
        let message = end_or_message(message)?;
        self.last_heard = Instant::now();
        match message {
            Message::Text(text) => self.on_text(&text).await,
            Message::Close(frame) => Err(closed(frame)),
            _ => Ok(()),
        }
    }

    async fn on_text(&mut self, text: &str) -> Result<(), SessionEnd> {
        match parse_inbound(text, self.context.device_id) {
            Inbound::Call(Ok(call)) => self.on_call(call).await,
            Inbound::Call(Err(rejected)) => match rejected.delivery_id {
                Some(delivery_id) => self.nack(delivery_id, NackReason::Invalid).await,
                None => Ok(()),
            },
            Inbound::Hooks(list) => {
                self.context.gate.update(self.context.device_id, &list);
                Ok(())
            }
            Inbound::OutcomeAck {
                delivery_id,
                result,
            } => {
                self.on_outcome_ack(&delivery_id, result).await;
                Ok(())
            }
            _ => Ok(()),
        }
    }

    /// `stored` only once the inbox committed the call or confirmed an
    /// identical one; every other answer is a nack.
    async fn on_call(&mut self, call: SealedWebhookCall) -> Result<(), SessionEnd> {
        let delivery_id = call.id.delivery_id.clone();
        if call.id.device_epoch != self.device_epoch {
            return self.nack(delivery_id, NackReason::Invalid).await;
        }
        let accepted = blocking(self.context.store, move |store| store.webhook_accept(&call)).await;
        match accept_reply(accepted) {
            None => self.send(&Outbound::Stored { delivery_id }).await,
            Some(reason) => self.nack(delivery_id, reason).await,
        }
    }

    async fn nack(&mut self, delivery_id: String, reason: NackReason) -> Result<(), SessionEnd> {
        self.send(&Outbound::Nack {
            delivery_id,
            reason,
        })
        .await
    }

    async fn on_outcome_ack(&mut self, delivery_id: &str, result: AckResult) {
        let Some(id) = self.reporter.acked(delivery_id) else {
            return;
        };
        let rejection = match result {
            AckResult::Applied | AckResult::AlreadyApplied => None,
            AckResult::Refused => Some(OutcomeRejectionReason::Refused),
            AckResult::Invalid => Some(OutcomeRejectionReason::Invalid),
        };
        let recorded = blocking(self.context.store, move |store| {
            record_ack(store, &id, rejection)
        })
        .await;
        if !matches!(recorded, Some(Ok(()))) {
            say("webhook socket: an outcome ack could not be recorded; it is sent again later");
        }
    }

    async fn report_outcomes(&mut self) -> Result<(), SessionEnd> {
        let now = now_ms();
        let fetched = blocking(self.context.store, move |store| {
            store.webhook_outcomes_to_report(now, OUTCOME_BATCH)
        })
        .await;
        let Some(Ok(outcomes)) = fetched else {
            say("webhook socket: unreported outcomes could not be read");
            return Ok(());
        };
        let deadline = self.write_deadline();
        for outcome in self.reporter.due(outcomes, Instant::now()) {
            let Some(hosted) = hosted_outcome(&outcome) else {
                self.reporter.release(&outcome.id);
                continue;
            };
            let frame = Outbound::Outcome {
                delivery_id: outcome.id.delivery_id.clone(),
                status: hosted.status.as_str(),
                code: hosted.code,
            };
            send(&mut self.ws, &frame, deadline).await?;
        }
        Ok(())
    }
}

/// The nack for an acceptance result, or `None` to send `stored`.
fn accept_reply(result: Option<Result<WebhookAcceptance, StoreError>>) -> Option<NackReason> {
    match result {
        Some(Ok(WebhookAcceptance::Accepted | WebhookAcceptance::Duplicate)) => None,
        Some(Err(StoreError::WebhookInbox(WebhookInboxError::Conflict))) => {
            Some(NackReason::Conflict)
        }
        Some(Err(StoreError::WebhookInbox(WebhookInboxError::Invalid))) => {
            Some(NackReason::Invalid)
        }
        Some(Err(_)) | None => Some(NackReason::Storage),
    }
}

/// Only `applied` and `already_applied` report an outcome; a refusal is
/// recorded and the outcome stays unreported.
fn record_ack(
    store: &Store,
    id: &WebhookCallId,
    rejection: Option<OutcomeRejectionReason>,
) -> Result<(), StoreError> {
    match rejection {
        None => store.webhook_mark_outcome_reported(id),
        Some(reason) => {
            say(format!(
                "webhook socket: the hosted service refused an outcome ({reason})"
            ));
            store.webhook_record_outcome_rejection(id, reason, now_ms())
        }
    }
}
