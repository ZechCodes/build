//! Application caller/output compatibility while producers migrate to events.
//! No carrier framing, session key or transport codec enters this boundary.

use super::session::{
    DeliveryError, Opening, RequestContext, TerminalInterest, TerminalSnapshotReservation,
};
use super::terminal_queue::TerminalQueue;
use serde_json::{json, Value};
use std::{
    borrow::Cow,
    sync::{Arc, Mutex},
};
use tokio::sync::OwnedSemaphorePermit;

type Output = Arc<dyn Fn(Value) -> bool + Send + Sync>;
type ReplyOutput = Arc<dyn Fn(Value, Option<OwnedSemaphorePermit>) -> bool + Send + Sync>;
enum EventBudget<'a> {
    Ordinary,
    Snapshot(Arc<TerminalSnapshotReservation>),
    Unsent(&'a Arc<TerminalQueue>),
}
type EventOutput = Arc<dyn Fn(Value, EventBudget<'_>) -> Result<(), DeliveryError> + Send + Sync>;
type Liveness = Arc<dyn Fn() -> bool + Send + Sync>;

#[derive(Clone)]
pub struct CallContext {
    session_id: String,
    verified_device: Option<Arc<str>>,
    http_family: Option<Arc<str>>,
    http_account: Option<Arc<str>>,
    bridge_epoch: Arc<str>,
    opening: Opening,
    events: EventOutput,
    reply: ReplyOutput,
    /// Clones of one admitted caller share a slot. Its reply moves the slot
    /// into the writer; an abandoned caller releases it when its work drops.
    reply_slot: Option<Arc<Mutex<Option<OwnedSemaphorePermit>>>>,
    session_live: Liveness,
    reply_live: Liveness,
    read_live: Liveness,
    request_scoped: bool,
    clear_app: bool,
    event_live: Liveness,
    scope: Option<u64>,
    terminal_interest: Option<Arc<TerminalInterest>>,
    terminal_producer: bool,
    request_order: u64,
    has_events: bool,
    subscription_limit: Option<usize>,
    gate: Arc<Mutex<()>>,
}

/// Application object prepared outside producer locks; framing belongs to sinks.
pub(crate) struct PreparedOutput(Value);

impl CallContext {
    pub fn session_id(&self) -> &str {
        &self.session_id
    }
    pub(crate) fn http_account(&self) -> Option<&str> {
        self.http_account.as_deref()
    }

    pub(crate) fn is_verified_device(&self, device: &str) -> bool {
        self.verified_device() == Some(device)
    }

    // Group outstanding reservations across page reloads. The RTC hint
    // can only tighten a quota and never authorizes a write or a resume.
    pub(crate) fn upload_quota_group(&self) -> Option<String> {
        self.http_family
            .as_ref()
            .map(|family| format!("http-{family}"))
            .or_else(|| self.opening.client_hint().map(|hint| format!("rtc-{hint}")))
    }

    pub(crate) fn for_clear_app(mut self, clear_app: bool) -> Self {
        self.clear_app = clear_app;
        self
    }

    pub(crate) fn is_clear_app(&self) -> bool {
        self.clear_app
    }

    pub(crate) fn verified_device(&self) -> Option<&str> {
        self.verified_device.as_deref()
    }

    pub(crate) fn with_verified_relay_device(mut self, device: Option<Arc<str>>) -> Self {
        self.verified_device = device;
        self
    }

    pub(crate) fn bridge_epoch(&self) -> &str {
        &self.bridge_epoch
    }
    pub(crate) fn request_order(&self) -> u64 {
        self.request_order
    }
    pub(crate) fn set_request_order(&mut self, order: u64) {
        self.request_order = order;
    }
    pub(crate) fn read_scope(&self) -> (u64, Option<u64>) {
        (self.opening.diagnostic_id(), self.scope)
    }
    pub(crate) fn opening(&self) -> Opening {
        self.opening.clone()
    }
    pub(crate) fn session_is_open(&self) -> bool {
        self.opening.is_open() && (self.session_live)()
    }
    pub(crate) fn read_is_live(&self) -> bool {
        self.session_is_open() && (self.reply_live)() && (self.read_live)()
    }
    /// Fence one nonblocking step of writing to a separate channel against
    /// both Opening and app-carrier retirement.
    pub(crate) fn while_read_live<T>(&self, action: impl FnOnce() -> T) -> Option<T> {
        let _gate = self.gate.lock().unwrap();
        self.opening
            .while_open(|| self.read_is_live().then(action))
            .flatten()
    }
    /// Legacy admitted work survives one carrier closing while its opening lives.
    /// Per-request work additionally retains the initiating request's cancellation.
    pub(crate) fn execution_is_live(&self) -> bool {
        self.session_is_open()
            && (!self.request_scoped || (self.reply_live)())
            && self
                .terminal_interest
                .as_ref()
                .is_none_or(|interest| interest.is_live())
    }
    pub(crate) fn method_is_live(&self, method: &str) -> bool {
        self.execution_is_live() && (!super::requires_read_interest(method) || self.read_is_live())
    }
    pub fn has_events(&self) -> bool {
        self.has_events
    }
    pub(crate) fn events_are_live(&self) -> bool {
        self.has_events
            && self.session_is_open()
            && (self.event_live)()
            && (self.terminal_interest.is_none() || self.terminal_producer || (self.reply_live)())
    }
    pub(crate) fn logical_subscription_limit(&self) -> Option<usize> {
        self.subscription_limit
    }
    /// A pure folded read retains all live interests through worker waits.
    pub(crate) fn for_fold(mut self, callers: Vec<Self>) -> Self {
        self.request_scoped = true;
        self.reply_live = Arc::new(move || callers.iter().any(Self::read_is_live));
        self.read_live = Arc::new(|| true);
        self
    }

    /// Producer state must never retain one request's response/budget resources.
    pub(crate) fn event_context(&self) -> Self {
        let mut producer = self.clone();
        producer.terminal_producer = true;
        producer.reply = Arc::new(|_, _| false);
        producer.reply_slot = None;
        producer.reply_live = producer.event_live.clone();
        producer.read_live = Arc::new(|| true);
        producer
    }

    pub(crate) fn event_liveness(&self) -> Arc<dyn Fn() -> bool + Send + Sync> {
        let opening = self.opening.clone();
        let session = self.session_live.clone();
        let event = self.event_live.clone();
        let has_events = self.has_events;
        Arc::new(move || has_events && opening.is_open() && session() && event())
    }
    pub(crate) fn with_reply_observer(
        mut self,
        observe: impl Fn() + Send + Sync + 'static,
    ) -> Self {
        let send = self.reply.clone();
        self.reply = Arc::new(move |value, slot| {
            let accepted = send(value, slot);
            if accepted {
                observe();
            }
            accepted
        });
        self
    }

    pub(crate) fn with_reply_slot(mut self, slot: OwnedSemaphorePermit) -> Self {
        self.reply_slot = Some(Arc::new(Mutex::new(Some(slot))));
        self
    }

    pub(crate) fn legacy(session_id: &str, opening: Opening, send: Output) -> Self {
        Self::queued(session_id, opening, move |value, _, _| {
            send(value).then_some(()).ok_or(DeliveryError::Closed)
        })
    }

    pub(crate) fn queued(
        session_id: &str,
        opening: Opening,
        send: impl Fn(
                Value,
                Option<&Arc<TerminalQueue>>,
                Option<OwnedSemaphorePermit>,
            ) -> Result<(), DeliveryError>
            + Send
            + Sync
            + 'static,
    ) -> Self {
        let send = Arc::new(send);
        let event = send.clone();
        Self {
            session_id: session_id.into(),
            verified_device: None,
            http_family: None,
            http_account: None,
            bridge_epoch: crate::bridge_epoch::current().into(),
            opening,
            events: Arc::new(move |payload, budget| {
                let queue = match budget {
                    EventBudget::Unsent(queue) => Some(queue),
                    _ => None,
                };
                event(payload, queue, None)
            }),
            reply: Arc::new(move |payload, slot| send(payload, None, slot).is_ok()),
            reply_slot: None,
            session_live: Arc::new(|| true),
            reply_live: Arc::new(|| true),
            read_live: Arc::new(|| true),
            request_scoped: false,
            clear_app: false,
            event_live: Arc::new(|| true),
            scope: None,
            terminal_interest: None,
            terminal_producer: false,
            request_order: 0,
            has_events: true,
            subscription_limit: None,
            gate: Arc::new(Mutex::new(())),
        }
    }

    pub(crate) fn from_request(request: &RequestContext) -> Self {
        let session = request.session().clone();
        let reply = request.reply();
        let reply_live = reply.clone();
        let events = request.events();
        let event_live = events.clone();
        let interest = request.terminal_interest.clone();
        let event_interest = interest.clone();
        let scope = events.as_ref().and_then(|events| events.read_scope().1);
        Self {
            session_id: session.id().into(),
            verified_device: Some(session.device_id().into()),
            http_family: session.http_family().map(Into::into),
            http_account: session.http_account().map(Into::into),
            bridge_epoch: crate::bridge_epoch::current().into(),
            opening: session.opening().clone(),
            has_events: events.is_some(),
            subscription_limit: Some(8),
            scope,
            terminal_interest: interest.clone(),
            terminal_producer: false,
            request_order: request.request_order(),
            events: Arc::new(move |payload, budget| {
                let snapshot = match budget {
                    EventBudget::Snapshot(reservation) => Some(reservation),
                    _ => None,
                };
                events.as_ref().ok_or(DeliveryError::Closed)?.push_terminal(
                    payload,
                    interest.clone(),
                    snapshot,
                )
            }),
            reply: Arc::new(move |payload, _| reply.send(payload).is_ok()),
            reply_slot: None,
            session_live: Arc::new(move || session.is_live()),
            reply_live: Arc::new(move || reply_live.is_live()),
            read_live: request.read_interest(),
            request_scoped: true,
            clear_app: false,
            event_live: Arc::new(move || {
                event_live.as_ref().is_some_and(|events| events.is_live())
                    && event_interest
                        .as_ref()
                        .is_none_or(|interest| interest.is_live())
            }),
            gate: Arc::new(Mutex::new(())),
        }
    }

    pub(crate) fn terminal_effect_is_live(&self) -> bool {
        self.terminal_interest.is_none() || self.execution_is_live()
    }

    pub(crate) fn terminal_interest(&self) -> Option<&Arc<TerminalInterest>> {
        self.terminal_interest.as_ref()
    }

    pub(crate) fn push_terminal_snapshot(
        &self,
        payload: Value,
        reservation: Arc<TerminalSnapshotReservation>,
    ) -> bool {
        self.seal(payload).is_some_and(|prepared| {
            self.send_event(prepared, EventBudget::Snapshot(reservation))
                .is_ok()
        })
    }

    pub(crate) fn terminal_client_id(&self) -> &str {
        self.terminal_interest
            .as_ref()
            .map_or(self.session_id(), |interest| interest.id())
    }

    /// Screen registration uses an interest key. Dispatcher lanes and all
    /// application code continue to use the authenticated session ID.
    pub(crate) fn for_terminal_screen(&self) -> Cow<'_, Self> {
        if let Some(interest) = &self.terminal_interest {
            let mut sender = self.clone();
            sender.session_id = interest.id().into();
            Cow::Owned(sender)
        } else {
            Cow::Borrowed(self)
        }
    }

    pub(crate) fn bound(mut self, scope: u64, live: Liveness, gate: Arc<Mutex<()>>) -> Self {
        self.scope = Some(scope);
        self.reply_live = live.clone();
        self.event_live = live;
        self.gate = gate;
        self
    }

    pub fn detached(session_id: impl Into<String>) -> Self {
        Self::legacy(&session_id.into(), Opening::new(), Arc::new(|_| false))
    }

    /// Producer events remain attached to the captured event generation.
    pub fn push(&self, payload: Value) -> bool {
        self.seal(payload)
            .is_some_and(|prepared| self.send_sealed(prepared))
    }
    pub(crate) fn push_scoped(&self, payload: Value) -> bool {
        self.push(payload)
    }
    pub(crate) fn seal(&self, mut payload: Value) -> Option<PreparedOutput> {
        payload
            .as_object_mut()?
            .insert("bridge_epoch".into(), json!(self.bridge_epoch()));
        Some(PreparedOutput(payload))
    }
    pub(crate) fn send_sealed(&self, prepared: PreparedOutput) -> bool {
        self.send_event(prepared, EventBudget::Ordinary).is_ok()
    }

    pub(crate) fn push_terminal_output(
        &self,
        payload: Value,
        unsent: &Arc<TerminalQueue>,
    ) -> Result<(), DeliveryError> {
        let prepared = self.seal(payload).ok_or(DeliveryError::InvalidPayload)?;
        self.send_event(prepared, EventBudget::Unsent(unsent))
    }

    fn send_event(
        &self,
        prepared: PreparedOutput,
        budget: EventBudget<'_>,
    ) -> Result<(), DeliveryError> {
        let _gate = self.gate.lock().unwrap();
        if !self.session_is_open() || !(self.event_live)() {
            return Err(DeliveryError::Closed);
        }
        (self.events)(prepared.0, budget)
    }
    pub(crate) fn push_reply(&self, payload: Value) -> bool {
        let Some(prepared) = self.seal(payload) else {
            return false;
        };
        let _gate = self.gate.lock().unwrap();
        if !self.session_is_open() || !(self.reply_live)() {
            return false;
        }
        let slot = self
            .reply_slot
            .as_ref()
            .and_then(|slot| slot.lock().unwrap().take());
        (self.reply)(prepared.0, slot)
    }
    pub(crate) fn push_read_reply(&self, payload: Value) {
        if self.read_is_live() {
            self.push_reply(payload);
        }
    }

    #[cfg(test)]
    pub(crate) fn push_observed(
        &self,
        payload: Value,
        clock: &crate::timing::FrameClock,
        observed: &Option<crate::transport::Frame>,
        read_fenced: bool,
    ) {
        if let Some(frame) = observed {
            clock.mark_request(frame, "reply_sealed", std::time::Instant::now());
        }
        if read_fenced {
            self.push_read_reply(payload);
        } else {
            self.push_reply(payload);
        }
    }
    #[cfg(test)]
    pub(crate) fn set_epoch_for_test(&mut self, epoch: Arc<str>) {
        self.bridge_epoch = epoch;
    }

    #[cfg(test)]
    pub(crate) fn opening_ended(&self) {
        self.opening.invalidate();
    }
}
