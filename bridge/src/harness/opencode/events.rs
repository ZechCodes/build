//! The SSE stream is volatile. A successful connection only means subscribed.
//! The coordinator reconciles from the session log whenever events are lost.

use std::time::Duration;

use reqwest::Response;
use serde::Deserialize;
use serde_json::Value;

use super::{client::Client, Error};

const MAX_EVENT: usize = 2 * 1024 * 1024;
const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(35);

#[derive(Deserialize)]
pub(super) struct Event {
    #[serde(rename = "type")]
    pub kind: String,
    pub data: Value,
}

pub(super) struct Events {
    response: Response,
    buffer: Vec<u8>,
    cursor: usize,
    data: Vec<u8>,
}

impl Events {
    pub(super) async fn subscribe(client: &Client) -> Result<Self, Error> {
        let mut stream = Self {
            response: client.events().await?,
            buffer: Vec::new(),
            cursor: 0,
            data: Vec::new(),
        };
        // OpenCode flushes its connected event once it has subscribed.
        let ready = tokio::time::timeout(Duration::from_secs(5), stream.read_event())
            .await
            .map_err(|_| Error::TimedOut)??;
        if ready.kind != "server.connected" {
            return Err(Error::Request);
        }
        Ok(stream)
    }

    pub(super) async fn next(&mut self) -> Result<Event, Error> {
        // Keep already read bytes, including partial records, across select
        // cancellation.
        tokio::time::timeout(HEARTBEAT_TIMEOUT, self.read_event())
            .await
            .map_err(|_| Error::TimedOut)?
    }

    async fn read_event(&mut self) -> Result<Event, Error> {
        loop {
            while let Some(end) = self.buffer[self.cursor..].iter().position(|&b| b == b'\n') {
                let line = &self.buffer[self.cursor..self.cursor + end];
                self.cursor += end + 1;
                let line = line.strip_suffix(b"\r").unwrap_or(line);
                if line.is_empty() && !self.data.is_empty() {
                    return serde_json::from_slice(&std::mem::take(&mut self.data))
                        .map_err(|_| Error::Request);
                }
                if let Some(value) = line.strip_prefix(b"data:") {
                    if self.data.len() + value.len() + 1 > MAX_EVENT {
                        return Err(Error::TooLarge);
                    }
                    self.data.extend(value.strip_prefix(b" ").unwrap_or(value));
                    self.data.push(b'\n');
                }
            }
            self.buffer.drain(..self.cursor);
            self.cursor = 0;
            let chunk = self
                .response
                .chunk()
                .await
                .map_err(|_| Error::Request)?
                .ok_or(Error::Request)?;
            if self.buffer.len() + chunk.len() > MAX_EVENT {
                return Err(Error::TooLarge);
            }
            self.buffer.extend_from_slice(&chunk);
        }
    }
}
