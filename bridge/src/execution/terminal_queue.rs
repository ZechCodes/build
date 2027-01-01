//! One terminal attachment's output on the wire, sealed or not, including the frame the
//! writer is sending. At EOF the pump no longer ticks, so the last frame
//! can notify the screen once. A stalled writer holds no waiting task.

use super::session::DeliveryError;
use std::sync::{Arc, Mutex, Weak};

pub(crate) trait OnDrain: Send + Sync + 'static {
    /// Called outside the queue lock. Only schedule work here: the last
    /// charge can drop on a failed send with the producer's locks held.
    fn drained(self: Arc<Self>);
}

#[derive(Debug, Default)]
struct State {
    used: usize,
    listener: Option<Weak<dyn OnDrain>>,
}

#[derive(Debug)]
pub(crate) struct TerminalQueue {
    limit: usize,
    state: Mutex<State>,
}

impl TerminalQueue {
    pub(crate) fn new(limit: usize) -> Self {
        Self {
            limit,
            state: Mutex::default(),
        }
    }

    pub(crate) fn available(&self) -> usize {
        self.limit - self.state.lock().unwrap().used
    }

    pub(crate) fn reserve(self: &Arc<Self>, bytes: usize) -> Result<QueueCharge, DeliveryError> {
        if bytes > self.limit {
            return Err(DeliveryError::TooLarge);
        }
        let mut state = self.state.lock().unwrap();
        if bytes > self.limit - state.used {
            return Err(DeliveryError::Full);
        }
        state.used += bytes;
        Ok(QueueCharge {
            queue: self.clone(),
            bytes,
        })
    }

    /// Check and register under the same lock as the writer's release.
    /// Dropping the registration on the screen cancels the notification.
    pub(crate) fn on_drain(&self, listener: &Arc<impl OnDrain>) {
        let mut state = self.state.lock().unwrap();
        if state.used == 0 {
            drop(state);
            listener.clone().drained();
        } else {
            let weak = Arc::downgrade(listener);
            state.listener = Some(weak);
        }
    }
}

#[derive(Debug)]
pub(crate) struct QueueCharge {
    queue: Arc<TerminalQueue>,
    bytes: usize,
}

impl Drop for QueueCharge {
    fn drop(&mut self) {
        let mut state = self.queue.state.lock().unwrap();
        state.used -= self.bytes;
        if state.used == 0 {
            let listener = state.listener.take();
            drop(state);
            if let Some(listener) = listener.and_then(|weak| weak.upgrade()) {
                listener.drained();
            }
        }
    }
}
