//! Driver handoffs over direct sockets and, optionally, loopback coturn.
use super::*;
use crate::runtime::{Receiver, timeout};
use std::time::Duration;

struct Candidates(Sender<RTCIceCandidate>);

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Candidates {
    async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
        self.0.try_send(event.candidate).unwrap();
    }
}

struct Side {
    peer: Box<dyn PeerConnection>,
    app: Arc<dyn DataChannel>,
    assets: Arc<dyn DataChannel>,
    candidates: Receiver<RTCIceCandidate>,
    previous_port: u16,
}

impl Side {
    async fn open(config: RTCConfiguration) -> Self {
        Self::open_at(config, "127.0.0.1:0").await
    }
    async fn open_at(config: RTCConfiguration, addr: &str) -> Self {
        let mut settings = SettingEngine::default();
        settings.set_turn_renewal(true);
        settings.set_relay_acceptance_min_wait(Some(Duration::ZERO));
        let (tx, candidates) = channel(8);
        let peer = PeerConnectionBuilder::new()
            .with_configuration(config)
            .with_setting_engine(settings)
            .with_handler(Arc::new(Candidates(tx)))
            .with_udp_addrs(vec![addr.to_owned()])
            .build()
            .await
            .unwrap();
        let app = peer
            .create_data_channel(
                "app",
                Some(RTCDataChannelInit {
                    negotiated: Some(0),
                    ordered: true,
                    ..Default::default()
                }),
            )
            .await
            .unwrap();
        let assets = peer
            .create_data_channel(
                "assets",
                Some(RTCDataChannelInit {
                    negotiated: Some(3),
                    ordered: true,
                    ..Default::default()
                }),
            )
            .await
            .unwrap();
        Self {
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
            .send(bytes::BytesMut::from(&chunk[..]))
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
                let offer = a
                    .peer
                    .create_offer(Some(RTCOfferOptions {
                        ice_restart: round != 0,
                    }))
                    .await
                    .unwrap();
                a.peer.set_local_description(offer.clone()).await.unwrap();
                b.peer.set_remote_description(offer).await.unwrap();
                let answer = b.peer.create_answer(None).await.unwrap();
                b.peer.set_local_description(answer.clone()).await.unwrap();
                a.peer.set_remote_description(answer).await.unwrap();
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
