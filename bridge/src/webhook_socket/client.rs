//! The reconnecting client: connect, authenticate and serve sessions until
//! shutdown. It never touches a running call; restart recovery is the
//! runner's (see the module docs).

use std::future::Future;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite};
use tokio::time::Instant;
use tokio_tungstenite::WebSocketStream;

use super::gate::RevocationGate;
use super::protocol::websocket_config;
use super::session::{authenticate, Context, Session, SessionEnd};
use crate::http::discovery::{CanonicalOrigin, ProofError};
use crate::http::hosted::WebhookSocketProof;
use crate::identity::StoredIdentity;
use crate::logline::say;
use crate::store::Store;

/// How long a dial may take.
const CONNECT_WAIT: Duration = Duration::from_secs(30);
/// A session that lasted this long after its welcome resets the backoff.
const HEALTHY_SESSION: Duration = Duration::from_secs(30);

/// The wait between connections: doubling from `initial` up to `max`, each
/// wait jittered down to half of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BackoffPolicy {
    pub initial: Duration,
    pub max: Duration,
}

impl BackoffPolicy {
    pub const DEFAULT: Self = Self {
        initial: Duration::from_secs(1),
        max: Duration::from_secs(60),
    };
}

#[derive(Debug)]
struct Backoff {
    policy: BackoffPolicy,
    next: Duration,
}

impl Backoff {
    fn new(policy: BackoffPolicy) -> Self {
        Self {
            policy,
            next: policy.initial,
        }
    }

    fn reset(&mut self) {
        self.next = self.policy.initial;
    }

    fn delay(&mut self) -> Duration {
        let base = self.next;
        self.next = (self.next * 2).min(self.policy.max);
        let per_mille = (uuid::Uuid::new_v4().as_u128() % 1001) as u32;
        base / 2 + base / 2 * per_mille / 1000
    }
}

/// Why the client cannot start.
#[derive(Debug, thiserror::Error)]
pub enum WebhookSocketError {
    #[error("webhook socket cannot authenticate to {0}: {1}")]
    Unpaired(String, ProofError),
}

/// The webhook socket of one paired bridge.
pub struct WebhookSocket {
    store: Store,
    signer: WebhookSocketProof,
    origin: String,
    device_id: String,
    url: String,
    gate: RevocationGate,
    backoff: BackoffPolicy,
}

impl WebhookSocket {
    /// A client for the identity's paired origin. `api_url` must be that
    /// origin (`approved_by`); the socket is always `wss://`.
    pub fn new(
        store: Store,
        identity: &StoredIdentity,
        api_url: &str,
        gate: RevocationGate,
    ) -> Result<Self, WebhookSocketError> {
        let unpaired = |error| WebhookSocketError::Unpaired(api_url.to_owned(), error);
        let origin = CanonicalOrigin::parse(api_url).map_err(unpaired)?;
        let signer = WebhookSocketProof::new(identity, api_url).map_err(unpaired)?;
        let host = origin
            .as_str()
            .strip_prefix("https://")
            .ok_or(ProofError::InvalidOrigin)
            .map_err(unpaired)?;
        let device_id = identity.device_id.clone();
        Ok(Self {
            url: format!("wss://{host}/api/devices/{device_id}/webhook-socket"),
            store,
            signer,
            origin: origin.as_str().to_owned(),
            device_id,
            gate,
            backoff: BackoffPolicy::DEFAULT,
        })
    }

    /// Test only: dial `url` (a plain, non-TLS WebSocket URL is allowed) with `backoff`.
    #[cfg(test)]
    pub(crate) fn dialing(mut self, url: &str, backoff: BackoffPolicy) -> Self {
        url.clone_into(&mut self.url);
        self.backoff = backoff;
        self
    }

    /// The URL this client dials.
    pub fn url(&self) -> &str {
        &self.url
    }

    /// Connect and serve until `shutdown` resolves.
    pub async fn run(self, shutdown: impl Future<Output = ()>) {
        tokio::select! {
            () = shutdown => {}
            () = self.reconnect_forever() => {}
        }
        self.gate.invalidate();
    }

    async fn reconnect_forever(&self) {
        let mut backoff = Backoff::new(self.backoff);
        loop {
            let (end, healthy) = self.connect_once().await;
            if healthy {
                backoff.reset();
            }
            let wait = backoff.delay();
            say(format!(
                "webhook socket: connection ended ({end:?}); redialing in {} ms",
                wait.as_millis()
            ));
            tokio::time::sleep(wait).await;
        }
    }

    /// One connection. Returns how it ended and whether it was healthy.
    async fn connect_once(&self) -> (SessionEnd, bool) {
        let dial = tokio_tungstenite::connect_async_tls_with_config(
            self.url.as_str(),
            Some(websocket_config()),
            false,
            None,
        );
        match tokio::time::timeout(CONNECT_WAIT, dial).await {
            Ok(Ok((ws, _))) => self.serve(ws).await,
            Ok(Err(error)) => (SessionEnd::Dropped(error.to_string()), false),
            Err(_) => (SessionEnd::Silent, false),
        }
    }

    /// Authenticate and serve one dialed connection; the gate holds its
    /// hook list from the welcome until the connection ends.
    pub(super) async fn serve<S>(&self, mut ws: WebSocketStream<S>) -> (SessionEnd, bool)
    where
        S: AsyncRead + AsyncWrite + Unpin,
    {
        let context = Context {
            store: &self.store,
            gate: &self.gate,
            signer: &self.signer,
            origin: &self.origin,
            device_id: &self.device_id,
        };
        let welcome = match authenticate(&mut ws, &context).await {
            Ok(welcome) => welcome,
            Err(end) => return (end, false),
        };
        let _forget_on_disconnect = InvalidateOnDrop(&self.gate);
        self.gate.update(&self.device_id, &welcome);
        let started = Instant::now();
        let end = Session::new(ws, &context, welcome.device_epoch).run().await;
        (end, started.elapsed() >= HEALTHY_SESSION)
    }
}

/// Forgets the gate's hook list when a connection ends, however it ends.
struct InvalidateOnDrop<'a>(&'a RevocationGate);

impl Drop for InvalidateOnDrop<'_> {
    fn drop(&mut self) {
        self.0.invalidate();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_doubles_to_its_cap_with_jitter_and_resets() {
        let mut backoff = Backoff::new(BackoffPolicy::DEFAULT);
        let mut bases = Vec::new();
        for _ in 0..9 {
            let base = backoff.next;
            let wait = backoff.delay();
            assert!(wait >= base / 2 && wait <= base, "{wait:?} of {base:?}");
            bases.push(base.as_secs());
        }
        assert_eq!(bases, [1, 2, 4, 8, 16, 32, 60, 60, 60]);
        backoff.reset();
        assert_eq!(backoff.next, Duration::from_secs(1));
    }
}
