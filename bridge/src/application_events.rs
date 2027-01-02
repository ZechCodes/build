//! Carried deltas and bounded application-event output shared by the carriers.

use std::{
    collections::VecDeque,
    io::{self, Write},
    sync::{Arc, Mutex},
};

use serde::Serialize;
use serde_json::{value::RawValue, Value};
use tokio::sync::Notify;

pub(crate) mod rtc;
mod thread_data;
pub(crate) mod views;
pub(crate) mod watch;

const MAX_DATA_BYTES: usize = 16 * 1024;

pub(crate) struct Delta<'a> {
    before: &'a str,
    after: &'a str,
    data: Box<RawValue>,
}

impl<'a> Delta<'a> {
    /// The source must supply the complete change in its authorized GET
    /// representation. Missing cursors or oversized bodies leave only a link.
    pub(crate) fn complete(before: &'a str, after: &'a str, data: &Value) -> Option<Self> {
        if before.is_empty() || after.is_empty() || before == after {
            return None;
        }
        let mut output = DeltaBytes(Vec::new());
        serde_json::to_writer(&mut output, data).ok()?;
        let data = RawValue::from_string(String::from_utf8(output.0).ok()?).ok()?;
        Some(Self {
            before,
            after,
            data,
        })
    }
}

struct DeltaBytes(Vec<u8>);

impl Write for DeltaBytes {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > MAX_DATA_BYTES - self.0.len() {
            return Err(io::Error::other("application event data is too large"));
        }
        self.0.write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[derive(PartialEq, Eq)]
struct ChangeKey {
    watch: String,
    resource: String,
}

impl ChangeKey {
    fn link(&self) -> String {
        self.encode(None)
    }

    fn encode(&self, delta: Option<Delta<'_>>) -> String {
        #[derive(Serialize)]
        struct Changed<'a> {
            #[serde(rename = "type")]
            kind: &'static str,
            subscription: &'a str,
            resource: &'a str,
            #[serde(skip_serializing_if = "Option::is_none")]
            before: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            after: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            data: Option<&'a RawValue>,
        }
        serde_json::to_string(&Changed {
            kind: "changed",
            subscription: &self.watch,
            resource: &self.resource,
            before: delta.as_ref().map(|body| body.before),
            after: delta.as_ref().map(|body| body.after),
            data: delta.as_ref().map(|body| body.data.as_ref()),
        })
        .expect("application event contains only strings and validated JSON")
    }
}

pub(crate) struct Frame {
    change: Option<ChangeKey>,
    text: String,
}

impl Frame {
    pub(crate) fn changed(watch: &str, resource: &str, delta: Option<Delta<'_>>) -> Self {
        let key = ChangeKey {
            watch: watch.to_owned(),
            resource: resource.to_owned(),
        };
        let text = key.encode(delta);
        Self {
            change: Some(key),
            text,
        }
    }

    pub(crate) fn from_event(payload: &Value, text: String) -> Self {
        let change = (|| {
            if payload["type"] != "changed" {
                return None;
            }
            Some(ChangeKey {
                watch: payload["subscription"].as_str()?.to_owned(),
                resource: payload["resource"].as_str()?.to_owned(),
            })
        })();
        match change {
            Some(change) => Self {
                change: Some(change),
                text,
            },
            None => Self::control(text),
        }
    }

    pub(crate) fn into_changed(self) -> Option<(String, String, String, String)> {
        let key = self.change?;
        let link = key.link();
        Some((key.watch, key.resource, self.text, link))
    }

    pub(crate) fn into_payload(self) -> Value {
        serde_json::from_str(&self.text).expect("application events are encoded JSON")
    }

    pub(crate) fn control(text: String) -> Self {
        Self { change: None, text }
    }
}

pub(crate) struct Queue {
    limits: Charge,
    state: Mutex<State>,
    ready: Notify,
}

#[derive(Default)]
struct Charge {
    count: usize,
    bytes: usize,
}

#[derive(Default)]
struct State {
    pending: VecDeque<Frame>,
    charge: Charge,
    end: Option<End>,
}

#[derive(Clone, Copy)]
enum End {
    Reset,
    Closed,
}

impl State {
    fn release(&mut self, bytes: usize) {
        self.charge.count -= 1;
        self.charge.bytes -= bytes;
    }

    fn discard(&mut self, end: End) {
        self.end = Some(end);
        while let Some(frame) = self.pending.pop_front() {
            self.release(frame.text.len());
        }
    }

    fn coalesce(&mut self, key: &ChangeKey) -> bool {
        if let Some(frame) = self
            .pending
            .iter_mut()
            .find(|frame| frame.change.as_ref() == Some(key))
        {
            let link = key.link();
            self.charge.bytes -= frame.text.len() - link.len();
            frame.text = link;
            true
        } else {
            false
        }
    }
}

impl Queue {
    pub(crate) fn new(count: usize, bytes: usize) -> Arc<Self> {
        Arc::new(Self {
            limits: Charge { count, bytes },
            state: Mutex::default(),
            ready: Notify::new(),
        })
    }

    #[cfg(test)]
    pub(crate) fn buffered(&self) -> (usize, usize) {
        let state = self.state.lock().unwrap();
        (state.charge.count, state.charge.bytes)
    }

    /// Enqueue without waiting for the transport. The writer keeps the frame
    /// charged until its physical send completes or is abandoned.
    pub(crate) fn push(&self, frame: Frame) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.end.is_some() {
            return false;
        }
        if frame.change.as_ref().is_some_and(|key| state.coalesce(key)) {
            return true;
        }
        let bytes = frame.text.len();
        let fits = state.charge.count < self.limits.count
            && bytes <= self.limits.bytes - state.charge.bytes;
        if fits {
            state.charge.count += 1;
            state.charge.bytes += bytes;
            state.pending.push_back(frame);
        } else {
            state.discard(End::Reset);
        }
        self.ready.notify_one();
        fits
    }

    pub(crate) fn remove_watch(&self, watch: &str) {
        let mut state = self.state.lock().unwrap();
        let mut removed = Charge::default();
        state.pending.retain(|frame| {
            let keep = frame.change.as_ref().is_none_or(|key| key.watch != watch);
            if !keep {
                removed.count += 1;
                removed.bytes += frame.text.len();
            }
            keep
        });
        state.charge.count -= removed.count;
        state.charge.bytes -= removed.bytes;
    }

    pub(crate) fn reset(&self) {
        let mut state = self.state.lock().unwrap();
        if state.end.is_none() {
            state.discard(End::Reset);
            self.ready.notify_one();
        }
    }

    pub(crate) fn close(&self) {
        self.state.lock().unwrap().discard(End::Closed);
        self.ready.notify_one();
    }

    fn take(self: &Arc<Self>) -> Top {
        let mut state = self.state.lock().unwrap();
        match state.end {
            Some(End::Reset) => {
                state.end = Some(End::Closed);
                Top::Reset
            }
            Some(End::Closed) => Top::Closed,
            None => state.pending.pop_front().map_or(Top::Empty, |frame| {
                Top::Frame(PendingFrame {
                    queue: self.clone(),
                    frame,
                })
            }),
        }
    }

    pub(crate) async fn next(self: &Arc<Self>) -> Top {
        loop {
            let notified = self.ready.notified();
            match self.take() {
                Top::Empty => notified.await,
                frame => return frame,
            }
        }
    }
}

pub(crate) enum Top {
    Empty,
    Frame(PendingFrame),
    Reset,
    Closed,
}

pub(crate) struct PendingFrame {
    queue: Arc<Queue>,
    frame: Frame,
}

impl PendingFrame {
    pub(crate) fn text(&self) -> &str {
        &self.frame.text
    }

    pub(crate) fn watch(&self) -> Option<&str> {
        self.frame.change.as_ref().map(|key| key.watch.as_str())
    }
}

impl Drop for PendingFrame {
    fn drop(&mut self) {
        self.queue
            .state
            .lock()
            .unwrap()
            .release(self.frame.text.len());
    }
}

#[cfg(test)]
mod tests;
