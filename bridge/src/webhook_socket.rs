//! Webhook socket (#1518): one outbound WebSocket to the paired hosted
//! service that streams sealed webhook calls into the local inbox and
//! reports their outcomes back. The wire contract is
//! `planning/v2/Webhook Socket Protocol.md`.
//!
//! # Entry point
//!
//! ```ignore
//! let gate = RevocationGate::new();
//! let targets = gate.then(registry); // the runner's WebhookTargets
//! tokio::spawn(webhook_socket::run(store, identity, api_url, gate, shutdown));
//! ```
//!
//! [`run`] dials
//! `wss://<origin>/api/devices/{device_id}/webhook-socket`, answers the
//! challenge with a `WebhookSocketProof` and serves the session; on any end
//! it redials with jittered exponential backoff (1 s to 60 s, reset after a
//! healthy session). Every connection authenticates afresh, so a 4409 close
//! simply ends the session and the next dial proves the pairing again.
//!
//! - A call frame is answered `stored` only after `webhook_accept` returned
//!   Accepted or Duplicate; otherwise it is nacked `conflict`, `storage` or
//!   `invalid`. A call that arrives before the welcome is dropped untouched.
//! - Outcomes go out on the welcome and every 5 s, at most 32 in flight,
//!   resent after 30 s or a reconnect. `applied`/`already_applied` marks one
//!   reported; `refused`/`invalid` is recorded in
//!   `store::webhook_outcome_rejections` and offered again hourly.
//! - The [`RevocationGate`] holds the current connection's hook list. It
//!   answers a transient error before a welcome and from each disconnect to
//!   the next welcome, so the runner neither runs nor charges a call then.
//!
//! - Every write ends at an absolute deadline: 10 s from the start of the
//!   handshake, then [`session::SILENCE_LIMIT`] after the last frame heard.
//!   A peer that stops reading ends the connection, and with it the gate's
//!   hook list, within that limit.
//!
//! # Restart recovery is the runner's
//!
//! The socket never touches a running call: redialing or restarting it
//! leaves every lease with the runner that holds it. The #1520 runner owns
//! recovery. Exactly once per process, before its first claim and before it
//! starts [`run`], it calls `Store::webhook_recover_after_restart` (which
//! ignores leases), retrying until that succeeds. It also calls
//! `Store::webhook_recover_expired` periodically, so a call whose lease ran
//! out returns to pending.
//!
//! Store calls run on the blocking pool and never take the app lock.

pub mod client;
pub mod codes;
pub mod gate;
pub mod protocol;
mod reporter;
pub mod session;

pub use client::{BackoffPolicy, WebhookSocket, WebhookSocketError};
pub use gate::{Gated, RevocationGate};

use crate::identity::StoredIdentity;
use crate::store::Store;

/// Run the webhook socket for `identity` against its paired `api_url`
/// until `shutdown` resolves. Fails at once if the identity is not paired
/// to `api_url`. Does no restart recovery: the runner must have recovered
/// interrupted calls before calling this (see the module docs).
pub async fn run(
    store: Store,
    identity: StoredIdentity,
    api_url: String,
    gate: RevocationGate,
    shutdown: impl std::future::Future<Output = ()>,
) -> Result<(), WebhookSocketError> {
    WebhookSocket::new(store, &identity, &api_url, gate)?
        .run(shutdown)
        .await;
    Ok(())
}

#[cfg(test)]
mod tests;
