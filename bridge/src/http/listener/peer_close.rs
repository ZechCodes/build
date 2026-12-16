//! Notices that a client has closed its connection while nothing reads it.
//!
//! Hyper reads one chunk of a request body ahead of its handler and then
//! leaves the socket alone until the handler reads. A handler that waits
//! before then would learn that its client had hung up only when it came to
//! read, unless the whole body fit in that chunk. This is a second
//! registration of the same socket, on a duplicate descriptor, that asks
//! whether the peer has closed its side. It never reads.
//!
//! A close arrives behind every byte the client sent before it, and bytes
//! past the socket's receive buffer cannot arrive while nothing reads. So a
//! client that hangs up with more of its body sent than that buffer holds is
//! not seen here either, only when the body is read.
use std::convert::Infallible;
use std::future::pending;
use std::os::fd::{AsFd, OwnedFd};

use tokio::io::{unix::AsyncFd, Interest};
use tokio::net::TcpStream;

use super::OutputAuthority;

/// The connection's own task holds this, so the duplicate descriptor closes
/// with the connection and cannot keep the socket open after it.
pub(super) struct PeerClose(Option<AsyncFd<OwnedFd>>);

impl PeerClose {
    /// A socket that cannot be watched is served all the same. A handler that
    /// waits on it then waits out its own deadline.
    pub(super) fn watch(socket: &TcpStream) -> Self {
        let watched = socket
            .as_fd()
            .try_clone_to_owned()
            .and_then(|descriptor| AsyncFd::with_interest(descriptor, Interest::READABLE));
        Self(watched.ok())
    }

    /// Tells `authority` once the peer has closed its side. Never returns.
    pub(super) async fn publish(self, authority: &OutputAuthority) -> Infallible {
        if let Some(socket) = &self.0 {
            if closed(socket).await.is_ok() {
                authority.peer_has_closed();
            }
        }
        pending().await
    }
}

/// Bytes the peer sent keep the socket readable while nothing reads them, so
/// each wake is asked whether it was the close.
async fn closed(socket: &AsyncFd<OwnedFd>) -> std::io::Result<()> {
    loop {
        let mut woken = socket.readable().await?;
        if woken.ready().is_read_closed() {
            return Ok(());
        }
        woken.clear_ready();
    }
}
