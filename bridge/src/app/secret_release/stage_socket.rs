//! One stage operation per connection, with no read-ahead into the value.
use super::transport::{self, RateLimits};
use super::SecretStageBackend;
use crate::secrets::{Result, SecretError, SecretValue, MAX_VALUE_BYTES};
use serde::Deserialize;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::{timeout_at, Instant};
use zeroize::Zeroizing;

const VALUE_BUDGET: Duration = Duration::from_secs(1);
const MAX_STAGE_CONNECTIONS: usize = transport::MAX_CONNECTIONS - 1;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Header {
    pub(super) op: Operation,
    pub(super) agent_id: String,
    #[serde(deserialize_with = "read_token")]
    pub(super) capability: Zeroizing<String>,
    pub(super) request_id: String,
    pub(super) destination: Option<Destination>,
    pub(super) name: Option<String>,
    pub(super) ttl_seconds: Option<i64>,
    pub(super) length: Option<usize>,
}

fn read_token<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> std::result::Result<Zeroizing<String>, D::Error> {
    String::deserialize(input).map(Zeroizing::new)
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Operation {
    StageTask,
    StageStatus,
}

#[derive(Deserialize)]
#[serde(tag = "target", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Destination {
    NewBody { draft_id: String },
    Body { draft_id: String, task_id: String },
    Comment { draft_id: String, task_id: String },
}

impl Destination {
    pub(super) fn in_project(self, project_id: String) -> crate::secrets::TaskStageContext {
        use crate::secrets::{TaskStageContext, TaskStageTarget};
        TaskStageContext::Task(match self {
            Self::NewBody { draft_id } => TaskStageTarget::NewBody {
                project_id,
                draft_id,
            },
            Self::Body { draft_id, task_id } => TaskStageTarget::Body {
                project_id,
                draft_id,
                task_id,
            },
            Self::Comment { draft_id, task_id } => TaskStageTarget::Comment {
                project_id,
                draft_id,
                task_id,
            },
        })
    }
}

impl Header {
    fn validate(&self) -> Result<()> {
        crate::secrets::validate_text(&self.agent_id)?;
        crate::secrets::validate_text(&self.capability)?;
        crate::secrets::validate_uuid(&self.request_id)?;
        let valid = match self.op {
            Operation::StageTask => {
                self.destination.is_some()
                    && self.name.is_some()
                    && self
                        .length
                        .is_some_and(|length| (1..=MAX_VALUE_BYTES).contains(&length))
            }
            Operation::StageStatus => {
                self.destination.is_none()
                    && self.name.is_none()
                    && self.length.is_none()
                    && self.ttl_seconds.is_none()
            }
        };
        if !valid {
            return Err(SecretError::Invalid);
        }
        Ok(())
    }
}

pub(super) struct Plane {
    backend: Arc<SecretStageBackend>,
    connections: Arc<Semaphore>,
    stage_connections: Arc<Semaphore>,
    limits: Mutex<RateLimits>,
    enabled: bool,
}

impl Plane {
    pub(super) fn new(
        backend: Arc<SecretStageBackend>,
        connections: Arc<Semaphore>,
        enabled: bool,
    ) -> Self {
        Self {
            backend,
            connections,
            stage_connections: Arc::new(Semaphore::new(MAX_STAGE_CONNECTIONS)),
            limits: Mutex::new(RateLimits::default()),
            enabled,
        }
    }

    fn admit(&self) -> Option<ConnectionPermits> {
        let stage = self.stage_connections.clone().try_acquire_owned().ok()?;
        Some(ConnectionPermits {
            _stage: stage,
            _shared: self.connections.clone().try_acquire_owned().ok()?,
        })
    }
}

struct ConnectionPermits {
    _stage: OwnedSemaphorePermit,
    _shared: OwnedSemaphorePermit,
}

pub(super) async fn serve(listener: UnixListener, plane: Arc<Plane>) {
    let mut backoff =
        crate::backoff::Backoff::new(Duration::from_millis(100), Duration::from_secs(5));
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                backoff.reset();
                if let Some(permits) = plane.admit() {
                    let deadline = Instant::now() + transport::PRE_AUTH_BUDGET;
                    tokio::spawn(handle(stream, plane.clone(), permits, deadline));
                }
            }
            Err(_) => {
                tokio::time::sleep(backoff.current()).await;
                backoff.increase();
            }
        }
    }
}

async fn handle(
    mut stream: UnixStream,
    plane: Arc<Plane>,
    permits: ConnectionPermits,
    deadline: Instant,
) {
    let permits = Arc::new(permits);
    let result = process(&mut stream, plane, permits.clone(), deadline).await;
    match result {
        Ok(reply) => {
            let mut line = reply.to_string();
            line.push('\n');
            let _ =
                tokio::time::timeout(transport::IO_BUDGET, stream.write_all(line.as_bytes())).await;
        }
        Err(code) => transport::write_error(&mut stream, code).await,
    }
}

async fn process(
    stream: &mut UnixStream,
    plane: Arc<Plane>,
    permits: Arc<ConnectionPermits>,
    deadline: Instant,
) -> std::result::Result<serde_json::Value, &'static str> {
    let header = timeout_at(deadline, read_header(stream))
        .await
        .map_err(|_| "unauthorized")?
        .map_err(stage_error)?;
    if !plane.enabled {
        return Err("unsupported_feature");
    }
    header.validate().map_err(stage_error)?;
    if !plane
        .limits
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .admit(&header.capability, std::time::Instant::now())
    {
        return Err("secret_limit");
    }
    let authorization = plane.backend.authenticate(&header).map_err(stage_error)?;
    if Instant::now() >= deadline {
        return Err("unauthorized");
    }
    let backend = plane.backend.clone();
    let pending = permits.clone();
    let preflight = blocking(move || {
        let _permits = pending;
        backend.prepare(header, authorization)
    })
    .await?;
    let prepared = match preflight {
        super::StageAdmission::Ready(prepared) => prepared,
        super::StageAdmission::Reply(reply) => return Ok(reply),
    };
    plane.backend.recheck(&prepared).map_err(stage_error)?;
    let value_deadline = Instant::now() + VALUE_BUDGET;
    let value = timeout_at(value_deadline, read_value(stream, prepared.length))
        .await
        .map_err(|_| "secret_invalid")?
        .map_err(stage_error)?;
    if Instant::now() >= value_deadline {
        return Err("secret_invalid");
    }
    blocking(move || {
        let _permits = permits;
        plane.backend.commit(*prepared, value)
    })
    .await
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> std::result::Result<T, &'static str> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|_| "secret_unavailable")?
        .map_err(stage_error)
}

async fn read_header(stream: &mut UnixStream) -> Result<Header> {
    let mut bytes = Zeroizing::new(vec![0; transport::MAX_FRAME_BYTES]);
    for end in 1..=transport::MAX_FRAME_BYTES {
        // Buffered socket readers can pull plaintext into a second buffer
        // before authentication. Consume just the header, including its LF.
        stream.read_exact(&mut bytes[end - 1..end]).await?;
        if bytes[end - 1] == b'\n' {
            return serde_json::from_slice(&bytes[..end]).map_err(|_| SecretError::Unauthorized);
        }
    }
    Err(SecretError::Unauthorized)
}

async fn read_value(stream: &mut UnixStream, length: usize) -> Result<SecretValue> {
    stream
        .write_all(b"{\"ok\":true,\"status\":\"ready\"}\n")
        .await?;
    let mut bytes = Zeroizing::new(vec![0; length + 1]);
    let (value, trailing) = bytes.split_at_mut(length);
    stream
        .read_exact(value)
        .await
        .map_err(|_| SecretError::Invalid)?;
    // The sender half-closes its write side after the body. EOF distinguishes
    // a complete frame from trailing bytes even when they arrive separately.
    if stream.read(trailing).await? != 0 || std::str::from_utf8(value).is_err() {
        return Err(SecretError::Invalid);
    }
    bytes.truncate(length);
    SecretValue::new(std::mem::take(&mut *bytes))
}

fn stage_error(error: SecretError) -> &'static str {
    match error {
        SecretError::Invalid => "secret_invalid",
        SecretError::Conflict => "secret_conflict",
        _ => transport::error_code(&error),
    }
}

#[cfg(test)]
mod tests;
