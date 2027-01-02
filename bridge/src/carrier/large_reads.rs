//! Park potentially large app replies before dispatch, off the socket reader.

use super::{app_output::json_size, Admitted, CarrierHandle, SessionSender};
use crate::{api::ApiError, execution::dispatch::Dispatcher};
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::{mpsc, Notify, OwnedSemaphorePermit, Semaphore};

const LARGE_REPLY_SLOTS: usize = 2;
const MAX_WAITING: usize = 32;
const MAX_WAITING_BYTES: usize = 16 * 1024 * 1024;
const SMALL_BODY_BYTES: u64 = 64 * 1024;

struct Waiting {
    request: Admitted,
    _count: OwnedSemaphorePermit,
    _bytes: OwnedSemaphorePermit,
}

pub(super) struct LargeReads {
    tx: mpsc::UnboundedSender<Waiting>,
    count: Arc<Semaphore>,
    bytes: Arc<Semaphore>,
    changed: Arc<Notify>,
    #[cfg(test)]
    slots: Arc<Semaphore>,
}

impl LargeReads {
    pub(super) fn start(carrier: CarrierHandle, dispatcher: Arc<Dispatcher>) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        let slots = Arc::new(Semaphore::new(LARGE_REPLY_SLOTS));
        let changed = Arc::new(Notify::new());
        tokio::spawn(drain(
            rx,
            carrier,
            dispatcher,
            slots.clone(),
            changed.clone(),
        ));
        Self {
            tx,
            count: Arc::new(Semaphore::new(MAX_WAITING)),
            bytes: Arc::new(Semaphore::new(MAX_WAITING_BYTES)),
            changed,
            #[cfg(test)]
            slots,
        }
    }

    pub(super) fn admit(&self, request: Admitted) {
        if self.tx.is_closed() || !request.sender.read_is_live() {
            return;
        }
        // Both permits must be obtained before enqueue. They also count the
        // head while it is out of the mailbox waiting for a reply slot.
        let reserve = || {
            let count = self.count.clone().try_acquire_owned().ok()?;
            let bytes = u32::try_from(json_size(&request.frame).ok()?).ok()?;
            let bytes = self.bytes.clone().try_acquire_many_owned(bytes).ok()?;
            Some((count, bytes))
        };
        if let Some((_count, _bytes)) = reserve() {
            let _ = self.tx.send(Waiting {
                request,
                _count,
                _bytes,
            });
        } else {
            let id = request.frame.payload["id"].clone();
            request.sender.push(
                ApiError::busy("too many pending large reads on this connection; retry")
                    .into_reply(id),
            );
        }
    }

    pub(super) fn wake(&self) {
        self.changed.notify_one();
    }
}

async fn drain(
    mut rx: mpsc::UnboundedReceiver<Waiting>,
    carrier: CarrierHandle,
    dispatcher: Arc<Dispatcher>,
    slots: Arc<Semaphore>,
    changed: Arc<Notify>,
) {
    while let Some(waiting) = tokio::select! {
        biased;
        _ = carrier.retired() => None,
        request = rx.recv() => request,
    } {
        let Some(slot) = wait_for_slot(&waiting.request.sender, &carrier, &slots, &changed).await
        else {
            continue;
        };
        let Waiting {
            request:
                Admitted {
                    sender,
                    frame,
                    arrived,
                },
            ..
        } = waiting;
        let opening = sender.opening();
        tokio::select! {
            biased;
            _ = carrier.retired() => return,
            _ = opening.closed() => {},
            _ = dispatcher.dispatch_since(sender.with_reply_slot(slot), frame, arrived) => {},
        }
    }
}

async fn wait_for_slot(
    sender: &SessionSender,
    carrier: &CarrierHandle,
    slots: &Arc<Semaphore>,
    changed: &Notify,
) -> Option<OwnedSemaphorePermit> {
    let opening = sender.opening();
    while sender.read_is_live() {
        tokio::select! {
            biased;
            _ = carrier.retired() => return None,
            _ = opening.closed() => return None,
            _ = changed.notified() => continue,
            slot = slots.clone().acquire_owned() => return slot.ok(),
        }
    }
    None
}

pub(super) fn can_be_large(payload: &Value) -> bool {
    let params = &payload["params"];
    let small = |value: &Value| {
        value
            .as_u64()
            .is_some_and(|bytes| bytes <= SMALL_BODY_BYTES)
    };
    let small_range = || small(&params["range"]["bytes"]);
    let patch = || params["patch"].as_bool() != Some(false);
    match payload["method"].as_str() {
        Some("fs.read" | "git.diff" | "git.changeset_diff") => !small_range(),
        Some("tasks.attachment" | "thread.attachment" | "project.asset_read") => {
            !small(&params["length"])
        }
        Some("git.show") => !small_range() && !small(&params["max_bytes"]),
        Some("git.unpushed" | "worktree.diff" | "run.diff") => patch(),
        Some("task.stage_diff") => true,
        Some("tasks.review.diff") => match params["mode"].as_str() {
            Some("tree" | "commits") => false,
            Some("blob") => !small_range(),
            _ => patch() && !small_range(),
        },
        _ => false,
    }
}

#[cfg(test)]
mod tests;
