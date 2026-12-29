//! The SSE stream is volatile. A successful connection only means subscribed.
//! The coordinator reconciles from the session log whenever events are lost.

use std::time::Duration;

use reqwest::Response;
use serde::Deserialize;
use serde_json::Value;
use tokio::time::Instant;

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
    last_chunk: Instant,
}

impl Events {
    pub(super) async fn subscribe(client: &Client) -> Result<Self, Error> {
        let mut stream = Self {
            response: client.events().await?,
            buffer: Vec::new(),
            cursor: 0,
            data: Vec::new(),
            last_chunk: Instant::now(),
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
        self.read_event().await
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
            let deadline = self.last_chunk + HEARTBEAT_TIMEOUT;
            let chunk = tokio::time::timeout_at(deadline, self.response.chunk())
                .await
                .map_err(|_| Error::TimedOut)?
                .map_err(|_| Error::Request)?
                .ok_or(Error::Request)?;
            self.last_chunk = Instant::now();
            if self.buffer.len() + chunk.len() > MAX_EVENT {
                return Err(Error::TooLarge);
            }
            self.buffer.extend_from_slice(&chunk);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::header, routing::get, Router};
    use futures_util::{stream, StreamExt};
    use std::{convert::Infallible, net::SocketAddr};

    #[tokio::test]
    async fn cancelled_reads_do_not_extend_the_stream_deadline() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let SocketAddr::V4(address) = listener.local_addr().unwrap() else {
            panic!("IPv4 fixture")
        };
        let router = Router::new().route(
            "/api/event",
            get(|| async {
                let handshake = stream::once(async {
                    Ok::<_, Infallible>(bytes::Bytes::from_static(
                        b"data: {\"type\":\"server.connected\",\"data\":{}}\n\n",
                    ))
                });
                (
                    [(header::CONTENT_TYPE, "text/event-stream")],
                    Body::from_stream(handshake.chain(stream::pending())),
                )
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = Client::new(address, "/fixture".into(), "synthetic-fixture").unwrap();
        let mut events = Events::subscribe(&client).await.unwrap();
        let stamp = events.last_chunk;
        assert!(
            tokio::time::timeout(Duration::from_millis(10), events.next())
                .await
                .is_err()
        );
        assert_eq!(events.last_chunk, stamp);
        events.last_chunk = Instant::now() - HEARTBEAT_TIMEOUT;
        assert!(matches!(events.next().await, Err(Error::TimedOut)));
        server.abort();
    }
}
