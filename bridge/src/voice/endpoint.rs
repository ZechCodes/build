//! Where this machine's voice model listens: a loopback port, or a Unix socket
//! only the bridge's own account can reach.

use hyper::{client::conn::http1, header, Request, StatusCode};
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

use super::edgeinstant::ProviderError;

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
        match ready_status(self).await {
            Ok(StatusCode::OK) => Probe::Ready,
            Ok(StatusCode::SERVICE_UNAVAILABLE) => Probe::Starting,
            Err(Closed::Refused) => Probe::Unsafe,
            _ => Probe::NotRunning,
        }
    }
}

pub(super) struct Readiness(Semaphore);

#[derive(Clone, Copy)]
pub(super) enum Probe {
    Ready,
    Starting,
    NotRunning,
    Unsafe,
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
        Ok(timeout(Duration::from_secs(1), endpoint.readiness())
            .await
            .unwrap_or(Probe::NotRunning))
    }
}

impl Probe {
    pub(super) fn state(self) -> ServiceState {
        match self {
            Self::Ready => ServiceState::Ready,
            Self::Starting => ServiceState::Starting,
            Self::NotRunning => ServiceState::NotRunning,
            Self::Unsafe => ServiceState::Unsafe,
        }
    }

    pub(super) fn require_ready(self) -> Result<(), ProviderError> {
        match self {
            Self::Ready => Ok(()),
            Self::Starting => Err(ProviderError::NotReady),
            Self::NotRunning => Err(ProviderError::Unavailable),
            Self::Unsafe => Err(ProviderError::Unsafe),
        }
    }
}

async fn ready_status(endpoint: &Endpoint) -> Result<StatusCode, Closed> {
    let stream: Box<dyn ProviderStream> = match endpoint {
        Endpoint::Port(port) => Box::new(
            TcpStream::connect(SocketAddrV4::new(Ipv4Addr::LOCALHOST, *port))
                .await
                .map_err(|_| Closed::Unreachable)?,
        ),
        Endpoint::Socket(path) => Box::new(open_private(path).await?),
    };
    let request = Request::get("/readyz")
        .header(header::HOST, endpoint.authority())
        .header(header::CONNECTION, "close")
        .body(String::new())
        .map_err(|_| Closed::Unreachable)?;
    let (mut sender, connection) = http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|_| Closed::Unreachable)?;
    // Read the status only, then drop this connection and any unread body.
    let response = sender.send_request(request);
    tokio::pin!(connection, response);
    let response = tokio::select! {
        biased;
        result = &mut response => result,
        _ = &mut connection => response.await,
    };
    response
        .map(|reply| reply.status())
        .map_err(|_| Closed::Unreachable)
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
