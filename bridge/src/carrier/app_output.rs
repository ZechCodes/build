//! Emergency memory limit for queued and in-flight app envelopes.

use super::{OutboundEnvelope, Unsent};
use crate::{
    execution::{session::DeliveryError, terminal_queue::TerminalQueue},
    rtc::{binding::data_frame_bytes, chunk::CHUNK_BYTES},
};
use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tokio::sync::{mpsc, Notify, OwnedSemaphorePermit};

const MAX_QUEUED_BYTES: usize = 64 * 1024 * 1024;

#[derive(Clone)]
pub(super) struct Outbox {
    sender: mpsc::UnboundedSender<OutboundEnvelope>,
    app: Option<Arc<AppOutput>>,
}

struct AppOutput {
    queue: Arc<TerminalQueue>,
    released: Arc<AtomicBool>,
    retired: Arc<Notify>,
    overflowed: AtomicBool,
}

impl Outbox {
    pub(super) fn new(sender: mpsc::UnboundedSender<OutboundEnvelope>) -> Self {
        Self { sender, app: None }
    }

    pub(super) fn limit_app(&mut self, released: Arc<AtomicBool>, retired: Arc<Notify>) {
        self.limit(released, retired, MAX_QUEUED_BYTES);
    }

    fn limit(&mut self, released: Arc<AtomicBool>, retired: Arc<Notify>, bytes: usize) {
        self.app = Some(Arc::new(AppOutput {
            queue: Arc::new(TerminalQueue::new(bytes)),
            released,
            retired,
            overflowed: AtomicBool::new(false),
        }));
    }

    pub(super) fn overflowed(&self) -> bool {
        self.app
            .as_ref()
            .is_some_and(|app| app.overflowed.load(Ordering::Acquire))
    }

    pub(super) fn send(&self, frame: OutboundEnvelope) -> Result<(), DeliveryError> {
        self.send_reply(frame, None)
    }

    pub(super) fn send_reply(
        &self,
        mut frame: OutboundEnvelope,
        slot: Option<OwnedSemaphorePermit>,
    ) -> Result<(), DeliveryError> {
        if let Some(app) = &self.app {
            app.charge(&mut frame)?;
        }
        if let Some(slot) = slot {
            frame.unsent_mut()._slot = Some(Arc::new(slot));
        }
        self.sender.send(frame).map_err(|_| DeliveryError::Closed)
    }
}

impl AppOutput {
    fn charge(&self, frame: &mut OutboundEnvelope) -> Result<(), DeliveryError> {
        if self.released.load(Ordering::SeqCst) {
            return Err(DeliveryError::Closed);
        }
        let bytes = match frame {
            OutboundEnvelope::Frame(frame) => super::envelope_size(&mut frame.envelope)?,
            OutboundEnvelope::Clear {
                binding_id,
                payload,
                ..
            } => {
                data_frame_bytes(binding_id, payload).map_err(|_| DeliveryError::InvalidPayload)?
            }
            OutboundEnvelope::SessionAccept {
                session_id,
                envelope,
                ..
            } => json_size(&super::session_accept_message(session_id, envelope))?,
            OutboundEnvelope::Control { message, .. } => json_size(message)?,
        };
        // A multipart wrapper can escape each quote or backslash in compact
        // JSON. Include its header and the largest possible UTF-8 cut loss.
        let bytes = if bytes <= CHUNK_BYTES {
            bytes
        } else {
            2 * bytes + 96 * bytes.div_ceil(CHUNK_BYTES - 3)
        };
        match self.queue.reserve(bytes) {
            Ok(charge) => {
                frame.unsent_mut()._app_charge = Some(Arc::new(charge));
                Ok(())
            }
            Err(error) => {
                self.overflowed.store(true, Ordering::Release);
                self.released.store(true, Ordering::SeqCst);
                self.retired.notify_waiters();
                Err(error)
            }
        }
    }
}

impl OutboundEnvelope {
    fn unsent_mut(&mut self) -> &mut Unsent {
        match self {
            Self::Frame(frame) => &mut frame.unsent,
            Self::Clear { unsent, .. }
            | Self::SessionAccept { unsent, .. }
            | Self::Control { unsent, .. } => unsent,
        }
    }
}

pub(super) fn json_size(value: &impl Serialize) -> Result<usize, DeliveryError> {
    #[derive(Default)]
    struct Count(usize);
    impl std::io::Write for Count {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 += bytes.len();
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut written = Count::default();
    serde_json::to_writer(&mut written, value).map_err(|_| DeliveryError::InvalidPayload)?;
    Ok(written.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::carrier::{CarrierHandle, Opening, SessionSender};
    use serde_json::json;
    use tokio::sync::Semaphore;

    #[tokio::test]
    async fn emergency_ceiling_counts_in_flight_multipart_output_and_releases_on_close() {
        let (mut carrier, mut receiver) = CarrierHandle::open_app_channel(true);
        carrier.out.limit(
            carrier.released.clone(),
            carrier.retired.clone(),
            6 * CHUNK_BYTES,
        );
        let sender = SessionSender::clear(
            "session",
            "00112233445566778899aabbccddeeff".into(),
            carrier.out.clone(),
            Opening::new(),
        );
        let slots = Arc::new(Semaphore::new(2));
        let page = || json!({"ok": true, "result": "x".repeat(2 * CHUNK_BYTES)});
        let first = slots.clone().try_acquire_owned().unwrap();
        assert!(sender.clone().with_reply_slot(first).push_reply(page()));
        let frame = receiver.try_recv().unwrap();
        let in_flight = frame.unsent();
        drop(frame);
        assert_eq!(slots.available_permits(), 1);

        let refused = slots.clone().try_acquire_owned().unwrap();
        assert!(!sender.clone().with_reply_slot(refused).push_reply(page()));
        assert!(carrier.output_overflowed());
        carrier.retired().await;
        assert!(receiver.try_recv().is_err());
        assert_eq!(slots.available_permits(), 1);
        drop(in_flight);
        assert_eq!(slots.available_permits(), 2);
    }

    #[test]
    fn held_large_replies_leave_terminal_output_and_eof_on_their_existing_path() {
        let (carrier, mut receiver) = CarrierHandle::open_app_channel(true);
        let sender = SessionSender::clear(
            "viewer",
            "00112233445566778899aabbccddeeff".into(),
            carrier.out.clone(),
            Opening::new(),
        );
        let slots = Arc::new(Semaphore::new(2));
        for id in 1..=2 {
            let slot = slots.clone().try_acquire_owned().unwrap();
            assert!(sender
                .clone()
                .with_reply_slot(slot)
                .push_reply(json!({"id": id, "ok": true})));
        }
        let first = receiver.try_recv().unwrap();
        let second = receiver.try_recv().unwrap();
        let terminal = crate::screen::ScreenHandle::new("agent:ending", 80, 24);
        terminal.attach(&sender, None);
        terminal.ack("viewer", 0);
        terminal.feed(b"last line\n");
        terminal.session_ended("agent_session_ended");

        let mut next = || SessionSender::decrypt_push("", &receiver.try_recv().unwrap());
        assert_eq!(next()["type"], "term.output");
        assert_eq!(next()["type"], "term.closed");
        assert_eq!(slots.available_permits(), 0);
        drop((first, second));
        assert_eq!(slots.available_permits(), 2);
    }
}
