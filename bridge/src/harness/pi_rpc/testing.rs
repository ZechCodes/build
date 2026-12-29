//! Observations for the isolated native fixture.

use std::sync::{mpsc, Mutex};

use serde_json::Value;

type QueueProbe = (String, mpsc::Sender<usize>);
static QUEUE_PROBE: Mutex<Option<QueueProbe>> = Mutex::new(None);

/// Count occurrences of one synthetic follow-up in the next successful clear.
pub fn observe_next_queue_clear(expected: &str) -> mpsc::Receiver<usize> {
    let (send, receive) = mpsc::channel();
    assert!(QUEUE_PROBE
        .lock()
        .unwrap()
        .replace((expected.into(), send))
        .is_none());
    receive
}

pub(super) fn queue_cleared(data: &Value) {
    let Some((expected, reply)) = QUEUE_PROBE.lock().unwrap().take() else {
        return;
    };
    let count = data["followUp"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|turn| turn.as_str() == Some(expected.as_str()))
        .count();
    let _ = reply.send(count);
}
