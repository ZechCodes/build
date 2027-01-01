//! Whether this device may still carry WebRTC connections (#1929).
//!
//! A WebRTC connection runs from browser to bridge with no server on it, so
//! nothing but the bridge can end one. What it goes by is its own signed
//! heartbeat (`crate::presence`), which the api refuses once the device is
//! revoked or its account disabled or removed.
//!
//! **Boundary** the heartbeat reports what it asked and what it heard; the
//! peers (`crate::rtc::SessionPeers`) ask whether they may open and wait to be
//! told to end. **Hides** the rule between them: a refusal withdraws the
//! authority at once. Only an accepted heartbeat restores it. Silence
//! withdraws legacy peers after [`LONGEST_UNCONFIRMED`]. A negotiated
//! peer survives silence and also checks its own sign-in independently.
//!
//! It is created before the heartbeat and the peers and outlives any one
//! heartbeat task, so a replaced heartbeat resets neither the clock nor a
//! refusal.

mod sessions;
pub(crate) use sessions::SessionCheck;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::watch;
use tokio::time::Instant;

/// How long legacy connections outlive the api's last word about this device. Long
/// enough that a deploy or an outage ends nothing, short enough that blocking
/// the bridge's way to the api does not keep a revoked device's connections.
pub const LONGEST_UNCONFIRMED: Duration = Duration::from_secs(60 * 60);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Standing {
    /// The api accepted the last heartbeat, or none has been sent yet.
    Confirmed,
    /// No heartbeat has been accepted since the one sent at this moment.
    UnconfirmedSince(Instant),
    /// The api said this device has no authority.
    Refused,
}

impl Standing {
    fn withdrawn(self) -> bool {
        match self {
            Standing::Confirmed => false,
            Standing::UnconfirmedSince(asked) => asked.elapsed() >= LONGEST_UNCONFIRMED,
            Standing::Refused => true,
        }
    }

    /// Wait until this standing, left as it is, ends connections.
    async fn withdrawal(self) {
        match self {
            Standing::Confirmed => std::future::pending().await,
            Standing::UnconfirmedSince(asked) => {
                tokio::time::sleep_until(asked + LONGEST_UNCONFIRMED).await
            }
            Standing::Refused => {}
        }
    }
}

/// Whether whoever acts on a withdrawal still has anything to end.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Watching {
    On,
    Done,
}

/// The one answer the heartbeat and the peers share. Clones share it.
#[derive(Clone)]
pub struct DeviceAuthority {
    pub(crate) sessions: Option<Arc<dyn SessionCheck>>,
    standing: Arc<watch::Sender<Standing>>,
    /// One receiver per peer the bridge holds, so the count cannot drift from
    /// the peers themselves.
    held: Arc<watch::Sender<()>>,
}

/// Held for as long as its peer is a session's.
#[derive(Debug)]
pub struct HeldPeer {
    _held: watch::Receiver<()>,
    pub(crate) checks: tokio::task::JoinSet<()>,
}

impl Default for DeviceAuthority {
    fn default() -> Self {
        DeviceAuthority {
            sessions: None,
            standing: Arc::new(watch::channel(Standing::Confirmed).0),
            held: Arc::new(watch::channel(()).0),
        }
    }
}

impl DeviceAuthority {
    pub fn with_session_checks(api: &str, identity: &crate::relay::DeviceIdentity) -> Self {
        Self {
            sessions: Some(Arc::new(sessions::Issuer::new(api, identity))),
            ..Self::default()
        }
    }

    #[cfg(test)]
    pub(crate) fn checking(sessions: Arc<dyn SessionCheck>) -> Self {
        Self {
            sessions: Some(sessions),
            ..Self::default()
        }
    }

    /// Only an explicit refusal withdraws a peer with independent sign-in
    /// checks. A missed heartbeat still bounds the legacy protocol.
    pub(crate) fn withdrawn_for(&self, renewable: bool) -> bool {
        let standing = *self.standing.borrow();
        standing == Standing::Refused || (!renewable && standing.withdrawn())
    }

    /// A heartbeat is on its way. The clock starts at the first one the api
    /// does not accept, whatever becomes of it: a failure, or a heartbeat that
    /// never comes back.
    pub fn asked(&self) {
        self.standing.send_if_modified(|standing| {
            let starts = *standing == Standing::Confirmed;
            if starts {
                *standing = Standing::UnconfirmedSince(Instant::now());
            }
            starts
        });
    }

    /// The api accepted a heartbeat.
    pub fn confirmed(&self) {
        self.standing.send_replace(Standing::Confirmed);
    }

    /// The api refused a heartbeat because this device has no authority.
    pub fn refused(&self) {
        self.standing.send_replace(Standing::Refused);
    }

    /// Whether legacy connections must end and none may open.
    pub fn is_withdrawn(&self) -> bool {
        self.standing.borrow().withdrawn()
    }

    /// Run `end` each time connections must end, until it says it is done. The
    /// deadline is a timer of its own, not the next heartbeat's, which an api
    /// may put off for minutes. `end` may run again for one withdrawal, so that
    /// an authority given back and taken away in between is never missed.
    pub async fn on_withdrawal(&self, mut end: impl FnMut() -> Watching) {
        let mut standings = self.standing.subscribe();
        loop {
            let standing = *standings.borrow_and_update();
            tokio::select! {
                () = standing.withdrawal() => {
                    if end() == Watching::Done {
                        return;
                    }
                    // This holds the sender, so the channel cannot close.
                    let _ = standings.changed().await;
                }
                _ = standings.changed() => {}
            }
        }
    }

    /// Record a peer the bridge holds, until the returned value is dropped.
    pub fn holding_peer(&self) -> HeldPeer {
        HeldPeer {
            _held: self.held.subscribe(),
            checks: tokio::task::JoinSet::new(),
        }
    }

    /// Whether the bridge holds any peer. While it does the heartbeat goes on
    /// asking, even with the relay gone, or a refusal would never be heard.
    pub fn holds_a_peer(&self) -> bool {
        self.held.receiver_count() > 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// How long until the next withdrawal, on the paused clock.
    async fn withdrawn_after(authority: &DeviceAuthority) -> Duration {
        let from = Instant::now();
        authority.on_withdrawal(|| Watching::Done).await;
        from.elapsed()
    }

    #[tokio::test(start_paused = true)]
    async fn a_refusal_withdraws_at_once_and_only_an_accepted_heartbeat_restores() {
        let authority = DeviceAuthority::default();
        assert!(!authority.is_withdrawn());
        authority.asked();
        authority.refused();
        assert_eq!(withdrawn_after(&authority).await, Duration::ZERO);

        // Heartbeats that fail after a refusal say nothing about the device.
        authority.asked();
        tokio::time::sleep(LONGEST_UNCONFIRMED * 2).await;
        assert!(authority.is_withdrawn());

        authority.confirmed();
        assert!(!authority.is_withdrawn());
    }

    /// The clock runs from the first unaccepted heartbeat, not the latest, and
    /// runs out with nothing more said.
    #[tokio::test(start_paused = true)]
    async fn silence_withdraws_an_hour_after_the_first_unanswered_heartbeat() {
        let authority = DeviceAuthority::default();
        authority.asked();
        tokio::time::sleep(LONGEST_UNCONFIRMED - Duration::from_secs(60)).await;
        authority.asked();
        assert!(!authority.is_withdrawn());
        assert_eq!(withdrawn_after(&authority).await, Duration::from_secs(60));
        assert!(authority.is_withdrawn());
    }

    #[tokio::test(start_paused = true)]
    async fn an_accepted_heartbeat_starts_the_clock_over() {
        let authority = DeviceAuthority::default();
        authority.asked();
        let waiting = tokio::spawn({
            let authority = authority.clone();
            async move { withdrawn_after(&authority).await }
        });
        tokio::time::sleep(LONGEST_UNCONFIRMED - Duration::from_secs(1)).await;
        authority.confirmed();
        tokio::time::sleep(Duration::from_secs(30)).await;
        authority.asked();
        assert_eq!(
            waiting.await.unwrap(),
            LONGEST_UNCONFIRMED * 2 + Duration::from_secs(29)
        );
    }

    /// Both changes land before the watcher runs again, on this one thread.
    #[tokio::test(start_paused = true)]
    async fn an_authority_given_back_and_taken_away_at_once_is_withdrawn_again() {
        let authority = DeviceAuthority::default();
        let (ended, mut withdrawals) = tokio::sync::mpsc::unbounded_channel();
        let watching = tokio::spawn({
            let authority = authority.clone();
            async move {
                authority
                    .on_withdrawal(|| {
                        ended.send(()).unwrap();
                        Watching::On
                    })
                    .await
            }
        });
        authority.refused();
        withdrawals.recv().await.unwrap();
        tokio::task::yield_now().await;
        authority.confirmed();
        authority.refused();
        tokio::time::timeout(Duration::from_secs(1), withdrawals.recv())
            .await
            .expect("the second withdrawal is heard");
        watching.abort();
    }

    #[test]
    fn a_peer_is_held_until_its_record_is_dropped() {
        let authority = DeviceAuthority::default();
        let (first, second) = (authority.holding_peer(), authority.holding_peer());
        drop(first);
        assert!(authority.holds_a_peer());
        drop(second);
        assert!(!authority.holds_a_peer());
    }
}
