//! Where this machine's voice model listens: a loopback port, or a Unix socket
//! only the bridge's own account can reach.

use hyper::{body::Incoming, client::conn::http1, header, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use std::fs::Metadata;
use std::io::ErrorKind;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpStream, UnixStream};
use tokio::sync::Semaphore;
use tokio::time::timeout;

use crate::api::v1::voice_services::ServiceState;

use super::{
    config::Adapter,
    edgeinstant::ProviderError,
    service_v1::{bounded_json_body, is_json, offers, v1_unavailable},
};

const REFUSED: &str =
    "Voice model refused: its socket failed the privacy checks. See the voice guide.";
const REFUSED_EVERY: Duration = Duration::from_secs(60 * 60);

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Endpoint {
    Port(u16),
    Socket(PathBuf),
}

pub trait ProviderStream: AsyncRead + AsyncWrite + Send + Unpin {}
impl<S: AsyncRead + AsyncWrite + Send + Unpin> ProviderStream for S {}

impl Endpoint {
    /// `None` for a port or path the bridge would never dial. Whether a socket
    /// is private is checked on every connection, since the model may make it
    /// after the bridge starts.
    pub fn valid(self) -> Option<Self> {
        let valid = match &self {
            Self::Port(port) => *port >= 1024,
            Self::Socket(path) => {
                path.is_absolute()
                    && path.file_name().is_some()
                    && std::os::unix::net::SocketAddr::from_pathname(path).is_ok()
            }
        };
        valid.then_some(self)
    }

    /// The host part of a request. A socket has no address of its own.
    pub fn authority(&self) -> String {
        match self {
            Self::Port(port) => format!("127.0.0.1:{port}"),
            Self::Socket(_) => "127.0.0.1".to_owned(),
        }
    }

    pub async fn open(&self) -> Result<Box<dyn ProviderStream>, ProviderError> {
        match self {
            Self::Port(port) => {
                let tcp = TcpStream::connect(SocketAddrV4::new(Ipv4Addr::LOCALHOST, *port))
                    .await
                    .map_err(|_| ProviderError::Unavailable)?;
                tcp.set_nodelay(true)
                    .map_err(|_| ProviderError::Unavailable)?;
                Ok(Box::new(tcp))
            }
            Self::Socket(path) => Ok(Box::new(
                open_private(path).await.map_err(Closed::provider_error)?,
            )),
        }
    }

    pub(super) async fn readiness(&self) -> Probe {
        self.readiness_for(Adapter::Edgeinstant).await
    }

    pub(super) async fn readiness_for(&self, adapter: Adapter) -> Probe {
        match probe(self, adapter).await {
            Ok(Some(features)) => Probe::BuildReady(features),
            Ok(None) => Probe::Ready,
            Err(ProviderError::Unsafe) => Probe::Unsafe,
            Err(ProviderError::NotReady) => Probe::Starting,
            Err(ProviderError::Busy) => Probe::Busy,
            Err(ProviderError::Protocol) => Probe::Incompatible,
            _ => Probe::NotRunning,
        }
    }
}

pub(super) struct Readiness(Semaphore);

#[derive(Clone, Copy)]
pub(super) enum Probe {
    Ready,
    BuildReady(super::service_v1::Features),
    Starting,
    NotRunning,
    Unsafe,
    Busy,
    Incompatible,
}

impl Default for Readiness {
    fn default() -> Self {
        Self(Semaphore::new(Self::CONCURRENT))
    }
}

impl Readiness {
    pub(super) const CONCURRENT: usize = 2;

    /// Bound discovery probes independently of the conversation's setup budget.
    pub(super) async fn check(
        &self,
        endpoint: &Endpoint,
        adapter: Adapter,
        is_live: impl Fn() -> bool,
    ) -> Result<Probe, ProviderError> {
        let _probe = self
            .0
            .acquire()
            .await
            .expect("readiness pool is never closed");
        if !is_live() {
            return Err(ProviderError::Closed);
        }
        Ok(
            timeout(Duration::from_secs(1), endpoint.readiness_for(adapter))
                .await
                .unwrap_or(Probe::NotRunning),
        )
    }
}

impl Probe {
    pub(super) fn features(self) -> Option<super::service_v1::Features> {
        match self {
            Self::BuildReady(features) => Some(features),
            _ => None,
        }
    }

    pub(super) fn state(self) -> ServiceState {
        match self {
            Self::Ready | Self::BuildReady(_) => ServiceState::Ready,
            Self::Starting => ServiceState::Starting,
            Self::NotRunning => ServiceState::NotRunning,
            Self::Unsafe => ServiceState::Unsafe,
            Self::Busy => ServiceState::Busy,
            Self::Incompatible => ServiceState::Incompatible,
        }
    }

    pub(super) fn require_ready(self) -> Result<super::service_v1::Features, ProviderError> {
        match self {
            Self::Ready => Ok(super::service_v1::Features::default()),
            Self::BuildReady(features) => Ok(features),
            Self::Starting => Err(ProviderError::NotReady),
            Self::NotRunning => Err(ProviderError::Unavailable),
            Self::Unsafe => Err(ProviderError::Unsafe),
            Self::Busy => Err(ProviderError::Busy),
            Self::Incompatible => Err(ProviderError::Protocol),
        }
    }
}

async fn probe(
    endpoint: &Endpoint,
    adapter: Adapter,
) -> Result<Option<super::service_v1::Features>, ProviderError> {
    let stream = endpoint.open().await?;
    let request = Request::get("/readyz")
        .header(header::HOST, endpoint.authority())
        .header(header::CONNECTION, "close")
        .body(String::new())
        .map_err(|_| ProviderError::Unavailable)?;
    let mut builder = http1::Builder::new();
    if adapter == Adapter::Build {
        builder.max_headers(32).max_buf_size(16 * 1024);
    }
    let (mut sender, connection) = builder
        .handshake(TokioIo::new(stream))
        .await
        .map_err(|_| ProviderError::Unavailable)?;
    let exchange = async {
        let reply = sender.send_request(request).await.map_err(|error| {
            if adapter == Adapter::Build && error.is_parse() {
                ProviderError::Protocol
            } else {
                ProviderError::Unavailable
            }
        })?;
        match adapter {
            Adapter::Edgeinstant => match reply.status() {
                StatusCode::OK => Ok(None),
                StatusCode::SERVICE_UNAVAILABLE => Err(ProviderError::NotReady),
                _ => Err(ProviderError::Unavailable),
            },
            Adapter::Build => build_ready(reply).await.map(Some),
        }
    };
    tokio::pin!(connection, exchange);
    tokio::select! {
        biased;
        result = &mut exchange => result,
        _ = &mut connection => exchange.await,
    }
}

async fn build_ready(
    response: Response<Incoming>,
) -> Result<super::service_v1::Features, ProviderError> {
    let status = response.status();
    if !matches!(status, StatusCode::OK | StatusCode::SERVICE_UNAVAILABLE) || !is_json(&response) {
        return Err(ProviderError::Protocol);
    }
    let value = bounded_json_body(response.into_body()).await?;
    if status == StatusCode::SERVICE_UNAVAILABLE {
        return Err(v1_unavailable(&value));
    }
    let versions = value["versions"]
        .as_array()
        .ok_or(ProviderError::Protocol)?;
    if versions.len() > 64 {
        return Err(ProviderError::Protocol);
    }
    let mut majors = std::collections::BTreeSet::new();
    for version in versions {
        let major = version
            .as_u64()
            .filter(|major| (1..=(1 << 53) - 1).contains(major))
            .ok_or(ProviderError::Protocol)?;
        if !majors.insert(major) {
            return Err(ProviderError::Protocol);
        }
    }
    if majors.contains(&1) && offers(&value["features"]) {
        Ok(super::service_v1::Features::offered(&value["features"]))
    } else {
        Err(ProviderError::Protocol)
    }
}

/// Why a socket was not used. Only a refusal is worth a line in the log.
#[derive(Debug, PartialEq, Eq)]
enum Closed {
    /// Missing, or nothing is listening.
    Unreachable,
    /// Another account could reach it, or could be the one listening.
    Refused,
}

impl Closed {
    fn provider_error(self) -> ProviderError {
        match self {
            Self::Unreachable => ProviderError::Unavailable,
            Self::Refused => ProviderError::Unsafe,
        }
    }
}

async fn open_private(path: &Path) -> Result<UnixStream, Closed> {
    static LOGGED: Mutex<Option<Instant>> = Mutex::new(None);
    connect_private(path, own_uid())
        .await
        .inspect_err(|closed| {
            if *closed == Closed::Refused && log_is_due(&LOGGED, Instant::now()) {
                eprintln!("{REFUSED}");
            }
        })
}

/// At most one line per `REFUSED_EVERY`, however often a page tries again.
fn log_is_due(logged: &Mutex<Option<Instant>>, now: Instant) -> bool {
    let mut logged = logged.lock().unwrap_or_else(PoisonError::into_inner);
    let due = logged.is_none_or(|last| now.saturating_duration_since(last) >= REFUSED_EVERY);
    if due {
        *logged = Some(now);
    }
    due
}

/// Connects only to a socket, in a folder, that belong to the bridge's account
/// and are closed to every other. The account that listens is checked last, so
/// swapping a parent folder gains another account nothing.
async fn connect_private(path: &Path, listener: u32) -> Result<UnixStream, Closed> {
    let folder = entry(path.parent().ok_or(Closed::Refused)?)?;
    let socket = entry(path)?;
    if !(folder.is_dir() && private(&folder) && socket.file_type().is_socket() && private(&socket))
    {
        return Err(Closed::Refused);
    }
    let stream = UnixStream::connect(path)
        .await
        .map_err(|_| Closed::Unreachable)?;
    match stream.peer_cred() {
        Ok(peer) if peer.uid() == listener => Ok(stream),
        _ => Err(Closed::Refused),
    }
}

/// The entry itself, never what a link points to.
fn entry(path: &Path) -> Result<Metadata, Closed> {
    std::fs::symlink_metadata(path).map_err(|error| match error.kind() {
        ErrorKind::NotFound => Closed::Unreachable,
        _ => Closed::Refused,
    })
}

fn private(metadata: &Metadata) -> bool {
    metadata.uid() == own_uid() && metadata.mode() & 0o077 == 0
}

fn own_uid() -> u32 {
    rustix::process::geteuid().as_raw()
}

#[cfg(test)]
mod tests;
