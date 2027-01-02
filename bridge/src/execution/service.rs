//! Shared intake orchestration over the existing scheduler and read services.

use super::session::{ClientSessions, RequestContext, SessionError, SessionLease};
use super::{dispatch::Dispatcher, CallContext, FrameHandler, Invocation};
use crate::timing::WaitTimer;
use crate::transport::Frame;
use serde_json::Value;
use std::sync::{Arc, Mutex};
use tokio::sync::{oneshot, OwnedSemaphorePermit, Semaphore};

const MAX_ASSET_READS: usize = 8;

pub struct ExecutionService {
    pub(crate) dispatcher: Arc<Dispatcher>,
    sessions: Arc<ClientSessions>,
    asset_reads: Arc<Semaphore>,
}

/// The caller keeps this handle through writing its response. Dropping it
/// cancels queued interest/delivery, while admitted external work settles.
#[must_use = "retain the call through response completion; dropping cancels delivery"]
pub struct Call {
    request: RequestContext,
    outcome: oneshot::Receiver<()>,
}

#[derive(Debug, thiserror::Error)]
pub enum CallError {
    #[error("request delivery ended before a final reply")]
    Closed,
}

impl Call {
    pub async fn reply(&mut self) -> Result<(), CallError> {
        (&mut self.outcome).await.map_err(|_| CallError::Closed)?;
        if !self.request.reply().is_live() {
            return Err(CallError::Closed);
        }
        Ok(())
    }
    pub fn cancel(&self) {
        self.request.cancellation().cancel();
    }
    pub fn context(&self) -> &RequestContext {
        &self.request
    }
}

impl ExecutionService {
    pub fn new(handler: FrameHandler) -> Arc<Self> {
        Self::from_dispatcher(Arc::new(Dispatcher::new(handler)))
    }
    #[cfg(test)]
    pub(crate) fn with_capacity(
        handler: FrameHandler,
        queue_depth: usize,
        workers: usize,
    ) -> Arc<Self> {
        Self::from_dispatcher(Arc::new(Dispatcher::with_capacity(
            handler,
            queue_depth,
            workers,
        )))
    }
    pub(crate) fn from_dispatcher(dispatcher: Arc<Dispatcher>) -> Arc<Self> {
        let sessions = Arc::new(ClientSessions::new(crate::bridge_epoch::current()));
        let cleanup = Arc::downgrade(&dispatcher);
        sessions.set_cleanup_hook(Arc::new(move |session| {
            if let Some(dispatcher) = cleanup.upgrade() {
                dispatcher.retire_opening(session.id());
            }
        }));
        Arc::new(Self {
            dispatcher,
            sessions,
            asset_reads: Arc::new(Semaphore::new(MAX_ASSET_READS)),
        })
    }
    pub(crate) fn try_asset_read(&self) -> Option<OwnedSemaphorePermit> {
        self.asset_reads.clone().try_acquire_owned().ok()
    }

    pub(crate) fn open_asset(
        &self,
        locator: crate::app::asset_reads::AssetLocator,
    ) -> Result<crate::app::asset_reads::AssetReader, crate::api::ApiError> {
        let handler = self.dispatcher.handler();
        let open = handler
            .assets
            .as_ref()
            .ok_or_else(|| crate::api::ApiError::unavailable("asset reader unavailable"))?;
        open(locator)
    }

    pub fn sessions(&self) -> Arc<ClientSessions> {
        self.sessions.clone()
    }
    pub fn greeting(&self, session: &SessionLease) -> Result<Value, SessionError> {
        if !session.is_live() {
            return Err(SessionError::Unauthorized);
        }
        let handler = self.dispatcher.handler();
        let greeting = handler.greeting(crate::bridge_epoch::current());
        if !session.is_live() {
            return Err(SessionError::Unauthorized);
        }
        Ok(greeting)
    }
    /// No durable acceptance is implied. SQL/I/O capacity still parks here on
    /// the same per-opening queues as WebRTC; adapters never choose a lane.
    pub async fn submit(
        &self,
        context: RequestContext,
        invocation: Invocation,
    ) -> Result<Call, SessionError> {
        if !context.is_live() {
            return Err(SessionError::Unauthorized);
        }
        let frame = invocation.into_frame(context.session().id(), context.request_order());
        let (done, outcome) = oneshot::channel();
        let done = Arc::new(Mutex::new(Some(done)));
        let sender = CallContext::from_request(&context).with_reply_observer(move || {
            if let Some(done) = done.lock().unwrap().take() {
                let _ = done.send(());
            }
        });
        let call = Call {
            request: context,
            outcome,
        };
        self.submit_frame(sender, frame, WaitTimer::start()).await;
        Ok(call)
    }
    pub(crate) fn event_views(&self) -> Option<crate::application_events::views::ReadView> {
        self.dispatcher.handler().event_views()
    }

    pub(crate) fn event_bus(&self) -> Option<Arc<crate::changes::ChangeBus>> {
        self.dispatcher.handler().event_bus()
    }

    pub(crate) fn event_agent_owner(&self, agent: &str) -> Option<String> {
        self.dispatcher.handler().event_agent_owner(agent)
    }

    pub(crate) fn event_thread_owner(&self, thread: &str) -> Option<String> {
        self.dispatcher.handler().event_thread_owner(thread)
    }

    pub(crate) fn offers_v2(&self) -> bool {
        self.dispatcher.handler().offers_v2()
    }

    pub(crate) async fn submit_v2(
        &self,
        sender: CallContext,
        matched: crate::api::v2::Matched,
        id: crate::api::v2::RequestId,
        complete: impl FnOnce(crate::api::v2::Response) + Send + Sync + 'static,
    ) {
        self.submit_v2_since(sender, matched, id, complete, WaitTimer::start())
            .await;
    }

    pub(crate) async fn submit_v2_since(
        &self,
        sender: CallContext,
        matched: crate::api::v2::Matched,
        id: crate::api::v2::RequestId,
        complete: impl FnOnce(crate::api::v2::Response) + Send + Sync + 'static,
        arrived: WaitTimer,
    ) {
        if sender.read_is_live() {
            self.dispatcher
                .dispatch_v2(
                    sender,
                    super::sql::V2Job {
                        matched,
                        id,
                        complete: Box::new(complete),
                    },
                    arrived,
                )
                .await;
        }
    }

    pub(crate) async fn submit_frame(&self, sender: CallContext, frame: Frame, arrived: WaitTimer) {
        let method = frame.payload["method"]
            .as_str()
            .unwrap_or(&frame.frame_type);
        if !sender.method_is_live(method) {
            return;
        }
        let handler = self.dispatcher.handler();
        let arrived = match handler.snapshot_since(&frame, arrived) {
            Ok(reply) => {
                sender.push_read_reply(reply);
                return;
            }
            Err(arrived) => arrived,
        };
        let Err(arrived) = handler.session_control(&sender, &frame, arrived) else {
            return;
        };
        if frame.payload["method"] == "bridge.stats" {
            if sender.read_is_live() {
                sender.push_read_reply(handler.call_since(sender.clone(), frame, arrived));
            }
            return;
        }
        if frame.payload["method"] == "ping" {
            sender.push_read_reply(crate::api::reply(
                frame.payload["id"].clone(),
                Ok(crate::app::pong()),
            ));
            return;
        }
        self.dispatcher.dispatch_since(sender, frame, arrived).await;
    }
    /// Called by the daemon's liveness tick; returns ended exact allocations
    /// after their cleanup hook has been handed off once.
    pub fn reap_expired(&self) -> usize {
        let ended = self.sessions.reap_expired().len();
        self.dispatcher.schedule_output_cleanup();
        ended
    }
}

#[cfg(test)]
#[path = "service_tests.rs"]
mod tests;
