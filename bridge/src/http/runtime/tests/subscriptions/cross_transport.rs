//! Cross-transport acceptance criteria use the production HTTP router and the
//! negotiated DataChannel carrier boundary, sharing one execution service.
//! No installed daemon, relay, account service or external network is used.
use super::*;
use crate::http::limits::{MAX_FAMILY_STREAMS, STREAM_BUFFER_BYTES};
use std::time::Duration;

mod admission;
mod cancellation;
mod device_sync;
mod drain;
mod fixture;
mod load;
mod reaping;
mod revocation;
mod timing;

struct Families {
    live: Arc<AtomicBool>,
}

#[async_trait]
impl GrantVerifier for Families {
    async fn verify(
        &self,
        bearer: &str,
        _source: Option<std::net::IpAddr>,
    ) -> Result<VerifiedAuthority, AuthError> {
        let mut authority = authority_with(self.live.clone(), Duration::from_secs(60));
        authority.identity.family_id = bearer.to_owned();
        Ok(authority)
    }

    async fn revalidate(
        &self,
        bearer: &str,
        _source: Option<std::net::IpAddr>,
        _opening_renewal: Option<crate::http::auth::OpeningRenewalPermit>,
    ) -> Result<VerifiedAuthority, AuthError> {
        self.verify(bearer, None).await
    }
}

/// Pass: the mounted runtime's production reaper must end all 32 idle streams
/// and sessions within 25 ms of local authority revocation, alongside teardown
/// of four RTC carriers. No request, push or heartbeat discovers the change.
/// Warm up real TLS/listener setup first, then pause only the deadline phase.
#[tokio::test]
async fn cross_transport_idle_revocation_within_one_authority_recheck() {
    use fixture::{handler, Fixture, POOL_STREAMS};
    use futures_util::StreamExt;
    let mut f = Fixture::new(handler());
    f.fill_stream_pool().await;
    let reaped = Arc::new(AtomicUsize::new(0));
    let observed = reaped.clone();
    *f.runtime.state.reap_observer.lock().unwrap() = Some(Arc::new(move || {
        observed.fetch_add(1, Ordering::SeqCst);
    }));
    let mounted = mounted_tls(f.runtime.clone()).await;
    tokio::time::timeout(fixture::WATCHDOG, async {
        while reaped.load(Ordering::SeqCst) == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the production mounted reaper starts");
    let mut ended = tokio::task::JoinSet::new();
    let waiting = Arc::new(AtomicUsize::new(0));
    for client in f.http.drain(..) {
        let waiting = waiting.clone();
        ended.spawn(async move {
            let mut events = client.events;
            let next = events.next();
            tokio::pin!(next);
            assert!(futures_util::poll!(&mut next).is_pending());
            waiting.fetch_add(1, Ordering::SeqCst);
            assert!(matches!(next.await, None | Some(Err(_))));
        });
    }
    tokio::time::timeout(fixture::WATCHDOG, async {
        while waiting.load(Ordering::SeqCst) != POOL_STREAMS {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("all 32 bodies are pending before revocation");
    tokio::time::pause();
    let revoked = Instant::now();
    f.live.store(false, Ordering::SeqCst);
    f.close_rtc();
    tokio::time::advance(Duration::from_millis(25)).await;
    tokio::time::timeout(Duration::from_secs(2), async {
        while let Some(result) = ended.join_next().await {
            result.unwrap();
        }
    })
    .await
    .expect("production mounted cleanup eventually ends every idle stream");
    let elapsed = revoked.elapsed();
    assert_eq!(f.runtime.opening_count(), 0);
    assert_eq!(
        f.runtime.state.buffers.streams_available(),
        STREAM_BUFFER_BYTES
    );
    tokio::time::resume();
    mounted.shutdown().await;
    println!("mounted runtime idle revocation: {POOL_STREAMS} streams ended after {elapsed:?}; required <=25ms");
    assert!(
        elapsed <= Duration::from_millis(25),
        "idle revocation exceeded one 25 ms AUTHORITY_RECHECK (family limit {MAX_FAMILY_STREAMS})"
    );
}

/// A relay restart drops the complete signaling carrier, including a session
/// that has already migrated onto a channel. Both that channel and HTTPS
/// share the same device execution service and must keep answering.
#[tokio::test]
async fn relay_restart_preserves_established_http_and_channel_traffic() {
    use crate::carrier::{testing, CarrierHandle};
    use crate::transport;
    use fixture::{handler, json_response, Fixture, RtcClient};

    let f = Fixture::new(handler());
    let mut http = f.http_client("family").await;
    let (relay, _receiver) = CarrierHandle::open();
    let (carrier, outbound) = CarrierHandle::open_channel();
    let id = "migrated".to_owned();
    let key = transport::generate_session_key();
    f.intake
        .open(
            &id,
            &testing::session_init(&id, f.intake.transport_public_key(), &key),
            &relay,
        )
        .unwrap();
    let mut peer = RtcClient {
        carrier,
        outbound,
        id,
        key,
    };
    for request in 1..=2 {
        peer.send(&f.intake, request).await.unwrap();
        peer.reply(request).await;
        let response = f.app.clone().oneshot(f.greeting(&http)).await.unwrap();
        assert_eq!(json_response(response).await.0, StatusCode::OK);
        assert_eq!(
            next_event(&mut http.events).await.1["type"],
            "probe.cross_transport"
        );
        if request == 1 {
            f.intake.close_carrier(&relay);
        }
    }
    f.intake.close_carrier(&peer.carrier);
}
