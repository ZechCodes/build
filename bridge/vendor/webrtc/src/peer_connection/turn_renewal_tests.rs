//! Driver handoffs over direct sockets and, optionally, loopback coturn.
use super::*;
use crate::runtime::{Receiver, timeout};
use std::time::Duration;

struct Candidates {
    gathered: Sender<RTCIceCandidate>,
    disconnected: Sender<()>,
    completed: Sender<()>,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Candidates {
    async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
        self.gathered.try_send(event.candidate).unwrap();
    }
    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let _ = self.completed.try_send(());
        }
    }
    async fn on_ice_connection_state_change(&self, state: RTCIceConnectionState) {
        if state == RTCIceConnectionState::Disconnected {
            let _ = self.disconnected.try_send(());
        }
    }
}

struct Side {
    peer: Box<dyn PeerConnection>,
    app: Arc<dyn DataChannel>,
    assets: Arc<dyn DataChannel>,
    voice: Arc<dyn DataChannel>,
    disconnected: Receiver<()>,
    completed: Receiver<()>,
    candidates: Receiver<RTCIceCandidate>,
    previous_port: u16,
}

impl Side {
    async fn open(config: RTCConfiguration) -> Self {
        Self::open_at(config, "127.0.0.1:0").await
    }
    async fn open_at(config: RTCConfiguration, addr: &str) -> Self {
        Self::configured(config, addr, SettingEngine::default()).await
    }
    async fn configured(config: RTCConfiguration, addr: &str, mut settings: SettingEngine) -> Self {
        settings.set_turn_renewal(true);
        settings.set_relay_acceptance_min_wait(Some(Duration::ZERO));
        let (gathered, candidates) = channel(8);
        let (disconnected, lost) = channel(1);
        let (completed, completions) = channel(4);
        let peer = PeerConnectionBuilder::new()
            .with_configuration(config)
            .with_setting_engine(settings)
            .with_data_channel_send_buffer_limit(1024 * 1024)
            .with_handler(Arc::new(Candidates {
                gathered,
                disconnected,
                completed,
            }))
            .with_udp_addrs(vec![addr.to_owned()])
            .build()
            .await
            .unwrap();
        let channel = |label, id| {
            peer.create_data_channel(
                label,
                Some(RTCDataChannelInit {
                    negotiated: Some(id),
                    ordered: true,
                    ..Default::default()
                }),
            )
        };
        let app = channel("app", 0).await.unwrap();
        let voice = channel("voice", 2).await.unwrap();
        let assets = channel("assets", 3).await.unwrap();
        Self {
            disconnected: lost,
            completed: completions,
            voice,
            assets,
            peer: Box::new(peer),
            app,
            candidates,
            previous_port: 0,
        }
    }
    async fn gathered(&mut self, kind: RTCIceCandidateType) -> RTCIceCandidateInit {
        let fresh = self.candidates.recv().await.unwrap();
        assert_eq!(fresh.typ, kind);
        assert_ne!(fresh.port, self.previous_port);
        self.previous_port = fresh.port;
        fresh.to_json().unwrap()
    }
    async fn send(&self, other: &Self, content: &str) {
        self.app.send_text(content).await.unwrap();
        Self::receive(&*other.app, content.as_bytes()).await;
    }
    async fn download(&self, other: &Self, index: usize) {
        let chunk = vec![index as u8; 16_000];
        self.assets
            .try_send(bytes::BytesMut::from(&chunk[..]))
            .await
            .unwrap();
        Self::receive(&*other.assets, &chunk).await;
    }
    async fn receive(channel: &dyn DataChannel, expected: &[u8]) {
        loop {
            match channel.poll().await {
                Some(DataChannelEvent::OnMessage(msg)) => {
                    assert_eq!(&msg.data[..], expected);
                    return;
                }
                Some(
                    DataChannelEvent::OnBufferedAmountLow | DataChannelEvent::OnBufferedAmountHigh,
                ) => {}
                _ => panic!("channel did not survive ICE restart"),
            }
        }
    }
    async fn wait_for_nomination(&self) {
        let rt = default_runtime().unwrap();
        loop {
            let report = self
                .peer
                .get_stats(Instant::now(), StatsSelector::None)
                .await;
            if report.candidate_pairs().any(|pair| pair.nominated) {
                return;
            }
            rt.sleep(Duration::from_millis(5)).await;
        }
    }
}

async fn negotiate(a: &Side, b: &Side, restart: bool) {
    let offer = a
        .peer
        .create_offer(Some(RTCOfferOptions {
            ice_restart: restart,
        }))
        .await
        .unwrap();
    a.peer.set_local_description(offer.clone()).await.unwrap();
    b.peer.set_remote_description(offer).await.unwrap();
    let answer = b.peer.create_answer(None).await.unwrap();
    b.peer.set_local_description(answer.clone()).await.unwrap();
    a.peer.set_remote_description(answer).await.unwrap();
}

#[test]
fn turn_renewal_recovers_sends_after_disconnect() {
    recover_sends(true);
}

#[test]
fn turn_renewal_recovers_sends_after_handoff_expires() {
    recover_sends(false);
}

fn recover_sends(disconnect: bool) {
    let rt = default_runtime().unwrap();
    rt.block_on(Box::pin(async {
        let mut phase = "opening the original channels";
        timeout(&*rt, Duration::from_secs(30), async {
            let open = || {
                let mut settings = SettingEngine::default();
                if disconnect {
                    // Only the loopback peers should drive this test. Unrelated
                    // multicast traffic can mask a missing channel-open event.
                    settings.set_multicast_dns_mode(MulticastDnsMode::Disabled);
                    // Keep the normal five-second ICE grace period for DTLS
                    // and SCTP setup. Without keepalives both peers then idle
                    // into a real disconnect before the restart.
                    settings.set_ice_timeouts(None, None, Some(Duration::ZERO));
                }
                Side::configured(
                    RTCConfigurationBuilder::new().build(),
                    "127.0.0.1:0",
                    settings,
                )
            };
            let mut a = open().await;
            let mut b = open().await;
            negotiate(&a, &b, false).await;
            let host = RTCIceCandidateType::Host;
            b.peer
                .add_ice_candidate(a.gathered(host).await)
                .await
                .unwrap();
            a.peer
                .add_ice_candidate(b.gathered(host).await)
                .await
                .unwrap();
            for side in [&a, &b] {
                for channel in [&side.app, &side.voice, &side.assets] {
                    assert!(matches!(
                        channel.poll().await,
                        Some(DataChannelEvent::OnOpen)
                    ));
                }
            }
            // One three-part download on the same ordered stream. Withhold
            // its middle part until the previous path is unusable.
            phase = "delivering the pre-restart messages";
            b.download(&a, 1).await;
            b.send(&a, "before restart").await;
            // Both disconnect events can already be queued by the time the
            // channels open. Receipt isn't an SCTP acknowledgement. Drain the
            // first transfer so only the gap writes count against the limits.
            phase = "acknowledging the pre-restart messages";
            for channel in [&b.app, &b.assets] {
                while channel.outstanding_bytes().await.unwrap() != 0 {
                    rt.sleep(Duration::from_millis(5)).await;
                }
            }
            if disconnect {
                phase = "waiting for both disconnect events";
                a.disconnected.recv().await.unwrap();
                b.disconnected.recv().await.unwrap();
            }
            phase = "restarting ICE";
            let old = b.previous_port;
            negotiate(&a, &b, true).await;
            let from_a = a.gathered(host).await;
            let from_b = b.gathered(host).await;
            // The answerer's old socket survives only a connected restart.
            assert_eq!(
                std::net::UdpSocket::bind(("127.0.0.1", old)).is_ok(),
                disconnect
            );
            if !disconnect {
                // Exercise the real 15 s deadline without changing it for tests.
                rt.sleep(Duration::from_secs(15)).await;
                while std::net::UdpSocket::bind(("127.0.0.1", old)).is_err() {
                    rt.sleep(Duration::from_millis(10)).await;
                }
            }
            // No remote candidates yet. An error here permanently ends a bridge writer.
            phase = "queueing messages without a path";
            let app = b.app.send_text("queued").await;
            let voice = b.voice.send_text("voice during restart").await;
            let assets = b
                .assets
                .try_send(bytes::BytesMut::from(&[2; 16_000][..]))
                .await;
            assert!(
                app.is_ok() && voice.is_ok() && assets.is_ok(),
                "app={app:?} voice={voice:?} assets={assets:?}"
            );
            // Let the driver flush without a path. The unacknowledged bytes
            // must still count against the channel's usual send buffer limit.
            rt.sleep(Duration::from_millis(100)).await;
            assert!(b.app.outstanding_bytes().await.unwrap() >= "queued".len());
            assert!(b.voice.outstanding_bytes().await.unwrap() >= "voice during restart".len());
            assert_eq!(b.assets.outstanding_bytes().await.unwrap(), 16_000);
            phase = "nominating the replacement path";
            b.peer.add_ice_candidate(from_a).await.unwrap();
            a.peer.add_ice_candidate(from_b).await.unwrap();
            b.wait_for_nomination().await;
            a.wait_for_nomination().await;
            phase = "receiving the queued messages";
            Side::receive(&*a.app, b"queued").await;
            Side::receive(&*a.voice, b"voice during restart").await;
            Side::receive(&*a.assets, &[2; 16_000]).await;
            phase = "delivering messages after nomination";
            b.send(&a, "after nomination").await;
            b.voice.send_text("voice after nomination").await.unwrap();
            Side::receive(&*a.voice, b"voice after nomination").await;
            b.download(&a, 3).await;
            phase = "closing the peers";
            a.peer.close().await.unwrap();
            b.peer.close().await.unwrap();
        })
        .await
        .unwrap_or_else(|_| panic!("timed out while {phase}"));
    }));
}

#[test]
#[ignore = "needs a loopback TURN server and fresh test accounts"]
fn turn_renewal_keeps_both_sides_sending_across_real_relay_changes() {
    let port: u16 = std::env::var("TEST_TURN_PORT").unwrap().parse().unwrap();
    let users = std::fs::read_to_string(std::env::var("TEST_TURN_USERS").unwrap()).unwrap();
    let configurations = users.lines().map(|line| {
        let (username, password) = line.split_once(':').unwrap();
        RTCConfigurationBuilder::new()
            .with_ice_transport_policy(RTCIceTransportPolicy::Relay)
            .with_ice_servers(vec![RTCIceServer {
                urls: vec![format!("turn:127.0.0.1:{port}?transport=udp")],
                username: username.to_owned(),
                credential: password.to_owned(),
            }])
            .build()
    });
    exercise_switches(configurations, RTCIceCandidateType::Relay);
}

#[test]
fn turn_renewal_keeps_direct_sockets_sending_during_restart() {
    let direct = RTCConfigurationBuilder::new().build();
    assert!(direct.ice_servers().is_empty());
    exercise_switches(std::iter::repeat_n(direct, 3), RTCIceCandidateType::Host);
}

fn exercise_switches(
    mut configurations: impl Iterator<Item = RTCConfiguration>,
    kind: RTCIceCandidateType,
) {
    let rt = default_runtime().unwrap();
    rt.block_on(Box::pin(async {
        let first = configurations.next().unwrap();
        let mut a = Side::open(first.clone()).await;
        let mut b = Side::open(first.clone()).await;
        for (round, config) in std::iter::once(first).chain(configurations).enumerate() {
            timeout(&*rt, Duration::from_secs(8), async {
                let restart = round != 0;
                if restart {
                    a.peer.set_configuration(config.clone()).await.unwrap();
                    b.peer.set_configuration(config).await.unwrap();
                }
                negotiate(&a, &b, restart).await;
                // Both drivers have rebound, but neither has the other's new address.
                // Only the detached selected sockets can carry these messages.
                let old_port = a.previous_port;
                let from_a = a.gathered(kind).await;
                let from_b = b.gathered(kind).await;
                if restart {
                    a.send(&b, "during rotation").await;
                    b.send(&a, "during rotation reply").await;
                    b.download(&a, 2 * round - 1).await;
                }
                b.peer.add_ice_candidate(from_a).await.unwrap();
                a.peer.add_ice_candidate(from_b).await.unwrap();
                a.wait_for_nomination().await;
                b.wait_for_nomination().await;
                if !restart {
                    for side in [&a, &b] {
                        for channel in [&side.app, &side.assets] {
                            assert!(matches!(
                                channel.poll().await,
                                Some(DataChannelEvent::OnOpen)
                            ));
                        }
                    }
                }
                b.download(&a, 2 * round).await;
                a.send(&b, "on new path").await;
                b.send(&a, "on new path reply").await;
                if restart && kind == RTCIceCandidateType::Host {
                    // A delayed DTLS datagram to the old candidate must still
                    // have a listener after the new path carries both ways.
                    assert!(std::net::UdpSocket::bind(("127.0.0.1", old_port)).is_err());
                }
                eprintln!("generation {round} carried in both directions");
            })
            .await
            .unwrap_or_else(|_| panic!("rotation {round} timed out"));
        }
        a.peer.close().await.unwrap();
        b.peer.close().await.unwrap();
    }));
}

#[test]
fn turn_renewal_accepts_an_explicitly_empty_server_list() {
    let config = RTCConfigurationBuilder::new()
        .with_ice_servers(vec![RTCIceServer {
            urls: vec!["turn:127.0.0.1:3478".to_owned()],
            username: "test".into(),
            credential: "placeholder".into(),
        }])
        .build();
    let mut settings = SettingEngine::default();
    settings.set_turn_renewal(true);
    let mut peer = RTCPeerConnectionBuilder::new()
        .with_setting_engine(settings)
        .with_configuration(config)
        .build()
        .unwrap();
    peer.set_configuration(RTCConfigurationBuilder::new().build())
        .unwrap();
    assert!(peer.get_configuration().ice_servers().is_empty());
}

#[test]
fn turn_renewal_debug_hides_all_server_material() {
    let server = RTCIceServer {
        urls: vec!["turn:private.example:3478".into()],
        username: "private-id".into(),
        credential: "private-value".into(),
    };
    assert!(!format!("{server:?}").contains("private"));
}

#[test]
fn turn_renewal_survives_overlapping_checks() {
    during_restart(false, false);
}

#[test]
fn turn_renewal_survives_failed_rebind() {
    during_restart(true, false);
}

#[cfg(feature = "runtime-tokio")]
#[test]
fn turn_renewal_serves_the_old_path_during_dns() {
    during_restart(false, true);
}

fn during_restart(fixed: bool, slow_dns: bool) {
    let rt = default_runtime().unwrap();
    rt.block_on(Box::pin(async {
        timeout(&*rt, Duration::from_secs(4), async {
            let direct = RTCConfigurationBuilder::new().build();
            let addr = if fixed {
                std::net::UdpSocket::bind("127.0.0.1:0")
                    .unwrap()
                    .local_addr()
                    .unwrap()
                    .to_string()
            } else {
                "127.0.0.1:0".into()
            };
            let mut a = Side::open_at(direct.clone(), &addr).await;
            let mut b = Side::open(direct).await;
            for round in 0..=if fixed || slow_dns { 1 } else { 2 } {
                if round == 1 && slow_dns {
                    a.peer
                        .set_configuration(
                            RTCConfigurationBuilder::new()
                                .with_ice_servers(vec![RTCIceServer {
                                    urls: vec!["stun:pending.invalid:3478".into()],
                                    ..Default::default()
                                }])
                                .build(),
                        )
                        .await
                        .unwrap();
                }
                negotiate(&a, &b, round != 0).await;
                if round == 0 {
                    b.peer
                        .add_ice_candidate(a.gathered(RTCIceCandidateType::Host).await)
                        .await
                        .unwrap();
                    a.peer
                        .add_ice_candidate(b.gathered(RTCIceCandidateType::Host).await)
                        .await
                        .unwrap();
                    for side in [&a, &b] {
                        assert!(matches!(
                            side.app.poll().await,
                            Some(DataChannelEvent::OnOpen)
                        ));
                    }
                } else {
                    b.gathered(RTCIceCandidateType::Host).await;
                    if !fixed && !slow_dns {
                        a.gathered(RTCIceCandidateType::Host).await;
                    }
                    rt.sleep(Duration::from_millis(40)).await;
                    a.send(&b, "old socket").await;
                    b.send(&a, "reply").await;
                }
            }
            a.peer.close().await.unwrap();
            b.peer.close().await.unwrap();
        })
        .await
        .expect("the old path must keep carrying both directions");
    }));
}

#[cfg(feature = "runtime-tokio")]
#[test]
fn turn_renewal_supersedes_pending_gather_in_same_generation() {
    let rt = default_runtime().unwrap();
    rt.block_on(Box::pin(async {
        timeout(&*rt, Duration::from_secs(6), async {
            let server = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
            server.set_nonblocking(true).unwrap();
            let port = server.local_addr().unwrap().port();
            let empty = RTCConfigurationBuilder::new().build();
            let mut a = Side::open(empty.clone()).await;
            let mut b = Side::open(empty.clone()).await;
            negotiate(&a, &b, false).await;
            let host = RTCIceCandidateType::Host;
            b.peer
                .add_ice_candidate(a.gathered(host).await)
                .await
                .unwrap();
            a.peer
                .add_ice_candidate(b.gathered(host).await)
                .await
                .unwrap();
            for side in [&a, &b] {
                assert!(matches!(
                    side.app.poll().await,
                    Some(DataChannelEvent::OnOpen)
                ));
            }
            let pending = RTCConfigurationBuilder::new()
                .with_ice_servers(vec![RTCIceServer {
                    urls: vec![format!("turn:delayed.invalid:{port}")],
                    username: "test".into(),
                    credential: "test".into(),
                }])
                .build();
            b.completed.recv().await.unwrap();
            let (started, release) = crate::runtime::TokioRuntime::delayed_lookup();
            b.peer.set_configuration(pending).await.unwrap();
            negotiate(&a, &b, true).await;
            let from_a = a.gathered(host).await;
            started.notified().await;
            // A duplicate answer must not complete the still-pending lookup.
            negotiate(&a, &b, false).await;
            b.send(&a, "while DNS is paused").await;
            assert!(
                b.completed.try_recv().is_err(),
                "duplicate gather completed before DNS"
            );
            b.peer.set_configuration(empty).await.unwrap();
            negotiate(&a, &b, false).await;
            b.completed.recv().await.unwrap();
            let from_b = b.gathered(host).await;
            release.notify_one();
            b.peer.add_ice_candidate(from_a).await.unwrap();
            a.peer.add_ice_candidate(from_b).await.unwrap();
            b.wait_for_nomination().await;
            a.wait_for_nomination().await;
            b.send(&a, "same credentials").await;
            rt.sleep(Duration::from_millis(100)).await;
            assert!(b.completed.try_recv().is_err(), "gather finished twice");
            assert_eq!(
                server.recv_from(&mut [0; 1024]).unwrap_err().kind(),
                std::io::ErrorKind::WouldBlock,
                "superseded TURN credentials must not allocate"
            );
            a.peer.close().await.unwrap();
            b.peer.close().await.unwrap();
        })
        .await
        .expect("a second answer must not block the driver");
    }));
}
