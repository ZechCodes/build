//! Transient application SSE output. There is deliberately no event ID/replay log.
//!
//! A dequeued event retains its allocation until its delivery lease is dropped.
//! The socket body transfers that lease into Bytes::from_owner, retaining its
//! charge through the actual socket handoff. Stalled writes have a hard timeout.
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use tokio::sync::Notify;

pub const MAX_QUEUED_EVENTS: usize = 128;
pub const MAX_QUEUED_BYTES: usize = 1_048_576;
pub const MAX_EVENT_BYTES: usize = 1_048_576;
pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
pub const STALLED_WRITE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryError {
    Closed,
    Full,
    TooLarge,
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseEvent {
    wire: Arc<str>,
    changed: Option<Arc<Changed>>,
}

#[derive(Debug, PartialEq, Eq)]
struct Changed {
    watch: String,
    resource: String,
    link: Arc<str>,
}

impl SseEvent {
    pub fn json(name: &str, payload: &Value) -> Result<Self, DeliveryError> {
        if !matches!(
            name,
            "hello" | "changes" | "operation" | "event" | "reset_required" | "closing"
        ) {
            return Err(DeliveryError::Unsupported);
        }
        let framing = name.len() + "event: \ndata: \n\n".len();
        let data = super::body::encode_json(payload, MAX_EVENT_BYTES - framing)
            .map_err(|_| DeliveryError::TooLarge)?;
        let data = String::from_utf8(data).map_err(|_| DeliveryError::Unsupported)?;
        let encoded = format!("event: {name}\ndata: {data}\n\n");
        if encoded.len() > MAX_EVENT_BYTES {
            return Err(DeliveryError::TooLarge);
        }
        Ok(Self {
            wire: encoded.into(),
            changed: None,
        })
    }

    pub(crate) fn changed(frame: crate::application_events::Frame) -> Result<Self, DeliveryError> {
        let (watch, resource, text, link) =
            frame.into_changed().ok_or(DeliveryError::Unsupported)?;
        let wire = format!("event: v2-event\ndata: {text}\n\n");
        if wire.len() > MAX_EVENT_BYTES {
            return Err(DeliveryError::TooLarge);
        }
        let changed = Changed {
            watch,
            resource,
            link: format!("event: v2-event\ndata: {link}\n\n").into(),
        };
        Ok(Self {
            wire: wire.into(),
            changed: Some(Arc::new(changed)),
        })
    }

    pub fn heartbeat() -> Self {
        Self {
            wire: ": keepalive\n\n".into(),
            changed: None,
        }
    }

    pub fn as_str(&self) -> &str {
        &self.wire
    }

    pub fn len(&self) -> usize {
        self.wire.len()
    }

    pub fn is_empty(&self) -> bool {
        self.wire.is_empty()
    }
}

#[derive(Default)]
struct State {
    queue: VecDeque<SseEvent>,
    events: usize,
    bytes: usize,
    closed: bool,
    reset: bool,
}

impl State {
    fn coalesce(&mut self, incoming: &Changed) -> bool {
        let Some(old) = self.queue.iter_mut().find(|event| {
            event
                .changed
                .as_ref()
                .is_some_and(|key| key.watch == incoming.watch && key.resource == incoming.resource)
        }) else {
            return false;
        };
        self.bytes -= old.len() - incoming.link.len();
        old.wire = incoming.link.clone();
        true
    }

    fn discard_queued(&mut self) {
        for event in self.queue.drain(..) {
            self.events -= 1;
            self.bytes -= event.len();
        }
    }
}

#[derive(Default)]
struct Shared {
    state: Mutex<State>,
    wake: Notify,
}

#[derive(Clone)]
pub struct SseSender(Arc<Shared>);

pub struct SseReceiver(Arc<Shared>);

/// Output already offered to the HTTP body, still charged to this binding.
pub struct DeliveryLease {
    event: SseEvent,
    shared: Arc<Shared>,
}

pub fn channel() -> (SseSender, SseReceiver) {
    let shared = Arc::new(Shared::default());
    (SseSender(shared.clone()), SseReceiver(shared))
}

impl SseSender {
    /// Never awaits a socket or waits for consumer capacity.
    pub fn try_send(&self, event: SseEvent) -> Result<(), DeliveryError> {
        let mut state = self.0.state.lock().unwrap();
        if state.closed {
            return Err(DeliveryError::Closed);
        }
        if event
            .changed
            .as_ref()
            .is_some_and(|key| state.coalesce(key))
        {
            return Ok(());
        }
        if state.events >= MAX_QUEUED_EVENTS || state.bytes + event.len() > MAX_QUEUED_BYTES {
            state.closed = true;
            state.reset = true;
            state.discard_queued();
            self.0.wake.notify_one();
            return Err(DeliveryError::Full);
        }
        state.bytes += event.len();
        state.events += 1;
        state.queue.push_back(event);
        self.0.wake.notify_one();
        Ok(())
    }

    pub(crate) fn remove_watch(&self, watch: &str) {
        let mut state = self.0.state.lock().unwrap();
        let mut removed_events = 0;
        let mut removed_bytes = 0;
        state.queue.retain(|event| {
            let keep = event.changed.as_ref().is_none_or(|key| key.watch != watch);
            if !keep {
                removed_events += 1;
                removed_bytes += event.len();
            }
            keep
        });
        state.events -= removed_events;
        state.bytes -= removed_bytes;
    }

    /// Expiry/revocation closes without emitting any queued application data.
    pub fn close(&self) {
        let mut state = self.0.state.lock().unwrap();
        state.closed = true;
        state.reset = false;
        state.discard_queued();
        self.0.wake.notify_one();
    }

    pub fn is_closed(&self) -> bool {
        self.0.state.lock().unwrap().closed
    }

    pub fn buffered(&self) -> (usize, usize) {
        let state = self.0.state.lock().unwrap();
        (state.events, state.bytes)
    }
}

impl SseReceiver {
    pub async fn next(&mut self) -> Option<DeliveryLease> {
        loop {
            let notified = self.0.wake.notified();
            {
                let mut state = self.0.state.lock().unwrap();
                if let Some(event) = state.queue.pop_front() {
                    return Some(DeliveryLease {
                        event,
                        shared: self.0.clone(),
                    });
                }
                if state.reset && state.events == 0 {
                    let event = reset_event();
                    state.reset = false;
                    state.bytes += event.len();
                    state.events += 1;
                    return Some(DeliveryLease {
                        event,
                        shared: self.0.clone(),
                    });
                }
                if state.closed && !state.reset {
                    return None;
                }
            }
            notified.await;
        }
    }
}

impl Drop for SseReceiver {
    fn drop(&mut self) {
        SseSender(self.0.clone()).close();
    }
}

impl DeliveryLease {
    pub fn as_str(&self) -> &str {
        self.event.as_str()
    }
}

impl AsRef<[u8]> for DeliveryLease {
    fn as_ref(&self) -> &[u8] {
        self.event.as_str().as_bytes()
    }
}

impl Drop for DeliveryLease {
    fn drop(&mut self) {
        let mut state = self.shared.state.lock().unwrap();
        state.events -= 1;
        state.bytes -= self.event.len();
        self.shared.wake.notify_one();
    }
}

fn reset_event() -> SseEvent {
    SseEvent::json(
        "reset_required",
        &serde_json::json!({
            "reason": "output_overflow", "recovery": "current_state_refresh", "durable": false
        }),
    )
    .expect("fixed bounded reset event")
}

#[cfg(test)]
#[tokio::test]
async fn application_event_sse_coalesces_carried_data_to_one_link() {
    use crate::application_events::{Delta, Frame};
    use serde_json::json;

    let (sender, mut receiver) = channel();
    let data = json!({"items":[{"id":"message"}],"removed":[]});
    let add = |before, after| {
        let frame = Frame::changed(
            "thread",
            "/v2/threads/thread:a/messages",
            Delta::complete(before, after, &data),
        );
        sender.try_send(SseEvent::changed(frame).unwrap()).unwrap();
    };
    add("one", "two");
    let (_, first_bytes) = sender.buffered();
    add("two", "three");
    let (events, bytes) = sender.buffered();
    assert_eq!(events, 1);
    assert!(bytes < first_bytes);
    let frame = receiver.next().await.unwrap();
    assert_eq!(frame.as_str(), "event: v2-event\ndata: {\"type\":\"changed\",\"subscription\":\"thread\",\"resource\":\"/v2/threads/thread:a/messages\"}\n\n");
    assert_eq!(sender.buffered(), (1, bytes));
    drop(frame);
    assert_eq!(sender.buffered(), (0, 0));
}
