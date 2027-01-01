//! The browser side of the carrier boundary, as a test builds it.
//!
//! One home for the frames a client sends the device and for the handler that
//! reports what arrived, so the crate's own tests and the integration tests
//! that drive a real relay socket state each shape once. Compiled for tests
//! only, never into the daemon.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::mpsc;

use super::{
    CarrierError, CarrierHandle, FrameHandler, FrameIntake, OutboundEnvelope, SessionSender,
};
use crate::transport::{self, Envelope, Frame, FrameFields, OuterFields, SessionInit};

/// One client's end of a wire: what the device pushes, and what reads it, the
/// session key of a sealed wire or the binding of a clear one.
#[cfg(test)]
pub(crate) type Wire = (
    SessionSender,
    mpsc::UnboundedReceiver<OutboundEnvelope>,
    String,
);

#[cfg(test)]
pub(crate) fn sealed_wire(session_id: &str) -> Wire {
    SessionSender::observable(session_id)
}

/// Run each listed `fn(fn(&str) -> Wire)` as one test per kind of wire, so what
/// is promised of a sealed channel is held of a clear one.
#[cfg(test)]
macro_rules! on_each_wire {
    ([$($test:ident),* $(,)?] async [$($waits:ident),* $(,)?]) => {
        on_each_wire!(@on sealed, $crate::carrier::testing::sealed_wire,
            [$($test),*] [$($waits),*]);
        on_each_wire!(@on unsealed, $crate::carrier::SessionSender::observable_clear,
            [$($test),*] [$($waits),*]);
    };
    (@on $wire:ident, $open:path, [$($test:ident),*] [$($waits:ident),*]) => {
        mod $wire {
            $(#[test]
            fn $test() {
                super::$test($open);
            })*
            $(#[tokio::test]
            async fn $waits() {
                super::$waits($open).await;
            })*
        }
    };
}
#[cfg(test)]
pub(crate) use on_each_wire;

/// The synthetic device identity shared by the browser and relay fixtures.
pub const DEVICE_ID: &str = "dev-1";

/// What a browser sends to open a session: its fresh session key, wrapped to
/// the device's transport public key.
pub fn session_init(
    session_id: &str,
    transport_public_key: &str,
    session_key: &str,
) -> SessionInit {
    SessionInit {
        session_id: session_id.to_string(),
        device_id: DEVICE_ID.into(),
        wrapped_session_key: transport::wrap_session_key(transport_public_key, session_key)
            .expect("a browser can wrap to the device's transport key"),
    }
}

/// One encrypted frame from the browser, addressed to the device as every
/// client frame is.
pub fn client_request(
    session_key: &str,
    session_id: &str,
    frame_type: &str,
    payload: Value,
) -> Envelope {
    transport::encrypt_frame(
        session_key,
        &OuterFields {
            session_id: session_id.to_string(),
            route_to: format!("device:{DEVICE_ID}"),
        },
        &FrameFields {
            frame_type: frame_type.into(),
            sender: transport::SENDER_CLIENT.into(),
            payload,
            message_id: None,
            created_at: None,
        },
        None,
    )
    .expect("the client can encrypt to its own session key")
}

/// `handler`, with every frame it is given reported as
/// `<frame_type>:<session_id>` — the synthetic `close` a session gets when it
/// ends among them. Read the reports with [`within_patience`].
///
/// The one home of that shape: a test that only needs to see what arrived uses
/// [`reporting_handler`], and one that needs the device to answer too wraps its
/// own handler here.
pub fn reporting(handler: FrameHandler) -> (FrameHandler, mpsc::UnboundedReceiver<String>) {
    let (reported, reports) = mpsc::unbounded_channel();
    let watched = FrameHandler::with_reply_work(
        Arc::clone(&handler.clock),
        move |sender: SessionSender, frame: Frame, timer, after_reply| {
            let _ = reported.send(format!("{}:{}", frame.frame_type, frame.session_id));
            handler.dispatch_with_reply_work(sender, frame, timer, after_reply)
        },
    );
    (watched, reports)
}

/// [`reporting`] over a handler that answers and does nothing else.
pub fn reporting_handler() -> (FrameHandler, mpsc::UnboundedReceiver<String>) {
    reporting(FrameHandler::new(
        crate::timing::FrameClock::new(),
        |_sender, _frame, _timer| json!({ "ok": true }),
    ))
}

/// How long a test waits on the code under test before the run has hung rather
/// than failed. One home for that number, whatever channel is being read.
pub const PATIENCE: Duration = Duration::from_secs(10);

/// The next value off a channel, or a failed test.
pub async fn within_patience<T>(next: impl Future<Output = Option<T>>) -> T {
    settled(next).await.expect("the channel is open")
}

/// Whether the channel being read closed rather than answering — the shape of
/// "the device took this wire down", which is a value a test waits for too.
pub async fn closed_within_patience<T>(next: impl Future<Output = Option<T>>) -> bool {
    settled(next).await.is_none()
}

async fn settled<T>(next: impl Future<Output = Option<T>>) -> Option<T> {
    tokio::time::timeout(PATIENCE, next)
        .await
        .expect("the code under test answered in time")
}

/// A DataChannel wire as a test drives it: the carrier the peer transport
/// opens for a negotiated channel (`rtc::DataChannelCarrier`), with the test
/// at the browser's end. The relay is not a data plane — a request over it is
/// refused before the dispatcher (`FrameIntake::accept`) — so a test that
/// needs the device's handler pool to be doing something puts the work in
/// through one of these, the way a browser's requests actually arrive.
pub struct ChannelWire {
    carrier: CarrierHandle,
    /// What the device pushed to this wire, as the channel's writer would
    /// take it: every reply and push for the sessions riding the wire.
    pub outbound: mpsc::UnboundedReceiver<OutboundEnvelope>,
}

impl ChannelWire {
    pub fn open() -> Self {
        let (carrier, outbound) = CarrierHandle::open_channel();
        ChannelWire { carrier, outbound }
    }

    /// A test session opened over this wire without relay owner authority.
    pub fn open_session(
        &self,
        intake: &FrameIntake,
        session_id: &str,
        init: &SessionInit,
    ) -> Result<(), CarrierError> {
        intake.open(session_id, init, &self.carrier)
    }

    /// One envelope arrived on this wire.
    pub async fn accept(
        &self,
        intake: &FrameIntake,
        envelope: Envelope,
    ) -> Result<(), CarrierError> {
        intake.accept(envelope, &self.carrier).await
    }

    /// The wire closed under whatever it was carrying.
    pub fn close(self, intake: &FrameIntake) {
        intake.close_carrier(&self.carrier);
    }
}

/// The actual SQL worker width, exposed only to crate test fixtures.
#[cfg(test)]
pub(crate) fn sql_worker_count() -> usize {
    super::sql::SQL_WORKERS
}
