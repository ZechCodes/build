//! A loopback TURN server that really forwards, so a test can put a whole
//! connection across a relay without leaving the machine. It checks no
//! credentials and keeps no lifetimes: a test's peer is the only client.

use std::collections::hash_map::{Entry, HashMap};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ::rtc::stun::attributes::{ATTR_NONCE, ATTR_REALM};
use ::rtc::stun::error_code::CODE_UNAUTHORIZED;
use ::rtc::stun::message::{
    Getter, Message, MessageType, Method, Setter, TransactionId, CLASS_ERROR_RESPONSE,
    CLASS_INDICATION, CLASS_SUCCESS_RESPONSE, METHOD_ALLOCATE, METHOD_CHANNEL_BIND, METHOD_DATA,
    METHOD_SEND,
};
use ::rtc::stun::textattrs::{Nonce, Realm};
use ::rtc::turn::proto::chandata::ChannelData;
use ::rtc::turn::proto::channum::ChannelNumber;
use ::rtc::turn::proto::data::Data;
use ::rtc::turn::proto::lifetime::Lifetime;
use ::rtc::turn::proto::peeraddr::PeerAddress;
use ::rtc::turn::proto::relayaddr::RelayedAddress;
use tokio::net::UdpSocket;
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};
use tokio::task::JoinSet;
use tokio::time::Instant;

pub(super) struct ForwardingTurn {
    pub(super) url: String,
    stalled: Arc<AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}

impl ForwardingTurn {
    pub(super) async fn start() -> Self {
        Self::with_upload(1_000_000_000).await
    }

    /// The client's upload takes this many bits a second.
    pub(super) async fn with_upload(bits: u32) -> Self {
        let socket = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let url = format!("turn:{}?transport=udp", socket.local_addr().unwrap());
        let stalled = Arc::new(AtomicBool::new(false));
        Self {
            url,
            stalled: stalled.clone(),
            task: tokio::spawn(serve(socket, stalled, bits)),
        }
    }

    /// Lose every datagram, both ways, for `time`.
    pub(super) fn stall_for(&self, time: Duration) {
        self.stalled.store(true, Ordering::Relaxed);
        let stalled = self.stalled.clone();
        tokio::spawn(async move {
            tokio::time::sleep(time).await;
            stalled.store(false, Ordering::Relaxed);
        });
    }
}

impl Drop for ForwardingTurn {
    fn drop(&mut self) {
        self.task.abort();
    }
}

type Channels = Arc<Mutex<HashMap<SocketAddr, ChannelNumber>>>;

struct Allocation {
    relay: Arc<UdpSocket>,
    channels: Channels,
}

/// The most that waits for a slow upload. What comes on top is lost.
const QUEUE: Duration = Duration::from_millis(500);

/// Each datagram the client sends, once its upload has carried it.
async fn upload(
    socket: Arc<UdpSocket>,
    stalled: Arc<AtomicBool>,
    bits: u32,
    carried: UnboundedSender<(Instant, SocketAddr, Vec<u8>)>,
) {
    let mut free = Instant::now();
    let mut buffer = [0; 2048];
    while let Ok((length, client)) = socket.recv_from(&mut buffer).await {
        let now = Instant::now();
        let begins = free.max(now);
        if stalled.load(Ordering::Relaxed) || begins - now > QUEUE {
            continue;
        }
        free = begins + Duration::from_secs(8) * u32::try_from(length).unwrap() / bits;
        let _ = carried.send((free, client, buffer[..length].to_vec()));
    }
}

async fn serve(socket: Arc<UdpSocket>, stalled: Arc<AtomicBool>, bits: u32) {
    let mut allocations = HashMap::new();
    let mut forwarders = JoinSet::new();
    let (carried, mut arriving) = unbounded_channel();
    forwarders.spawn(upload(socket.clone(), stalled.clone(), bits, carried));
    while let Some((at, client, datagram)) = arriving.recv().await {
        tokio::time::sleep_until(at).await;
        let allocation = match allocations.entry(client) {
            Entry::Occupied(held) => held.into_mut(),
            Entry::Vacant(free) => {
                let relay = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
                let channels = Channels::default();
                forwarders.spawn(forward(
                    relay.clone(),
                    channels.clone(),
                    socket.clone(),
                    client,
                    stalled.clone(),
                ));
                free.insert(Allocation { relay, channels })
            }
        };
        if let Some(reply) = allocation.take(&datagram).await {
            let _ = socket.send_to(&reply.raw, client).await;
        }
    }
}

/// What a peer sent to the relayed address goes to the client it belongs to.
async fn forward(
    relay: Arc<UdpSocket>,
    channels: Channels,
    socket: Arc<UdpSocket>,
    client: SocketAddr,
    stalled: Arc<AtomicBool>,
) {
    let mut buffer = [0; 2048];
    while let Ok((length, peer)) = relay.recv_from(&mut buffer).await {
        if stalled.load(Ordering::Relaxed) {
            continue;
        }
        let data = buffer[..length].to_vec();
        let channel = channels.lock().unwrap().get(&peer).copied();
        let raw = match channel {
            Some(number) => {
                let mut framed = ChannelData {
                    data,
                    number,
                    raw: Vec::new(),
                };
                framed.encode();
                framed.raw
            }
            None => indication(peer, data).raw,
        };
        let _ = socket.send_to(&raw, client).await;
    }
}

impl Allocation {
    /// One datagram from the client, and the reply it is owed.
    async fn take(&self, datagram: &[u8]) -> Option<Message> {
        if ChannelData::is_channel_data(datagram) {
            let mut framed = ChannelData {
                raw: datagram.to_vec(),
                ..Default::default()
            };
            framed.decode().ok()?;
            let peer = self.peer_on(framed.number)?;
            let _ = self.relay.send_to(&framed.data, peer).await;
            return None;
        }
        let mut request = Message::new();
        request.raw = datagram.to_vec();
        request.decode().ok()?;
        match request.typ.method {
            METHOD_SEND => {
                let mut data = Data::default();
                data.get_from(&request).ok()?;
                let _ = self.relay.send_to(&data.0, peer_of(&request)?).await;
                None
            }
            METHOD_CHANNEL_BIND => {
                let mut number = ChannelNumber::default();
                number.get_from(&request).ok()?;
                self.channels
                    .lock()
                    .unwrap()
                    .insert(peer_of(&request)?, number);
                Some(success(&request, METHOD_CHANNEL_BIND, Vec::new()))
            }
            METHOD_ALLOCATE if request.get(ATTR_NONCE).is_err() => Some(challenge(&request)),
            METHOD_ALLOCATE => {
                let relayed = self.relay.local_addr().unwrap();
                let relayed = RelayedAddress {
                    ip: relayed.ip(),
                    port: relayed.port(),
                };
                Some(success(&request, METHOD_ALLOCATE, vec![Box::new(relayed)]))
            }
            method => Some(success(&request, method, Vec::new())),
        }
    }

    fn peer_on(&self, number: ChannelNumber) -> Option<SocketAddr> {
        let channels = self.channels.lock().unwrap();
        channels
            .iter()
            .find_map(|(peer, bound)| (*bound == number).then_some(*peer))
    }
}

fn peer_of(request: &Message) -> Option<SocketAddr> {
    let mut peer = PeerAddress::default();
    peer.get_from(request).ok()?;
    Some(SocketAddr::new(peer.ip, peer.port))
}

fn message(attributes: &[Box<dyn Setter>]) -> Message {
    let mut message = Message::new();
    message.build(attributes).unwrap();
    message
}

fn indication(peer: SocketAddr, data: Vec<u8>) -> Message {
    message(&[
        Box::new(TransactionId::new()),
        Box::new(MessageType::new(METHOD_DATA, CLASS_INDICATION)),
        Box::new(PeerAddress {
            ip: peer.ip(),
            port: peer.port(),
        }),
        Box::new(Data(data)),
    ])
}

fn success(request: &Message, method: Method, extra: Vec<Box<dyn Setter>>) -> Message {
    let mut attributes: Vec<Box<dyn Setter>> = vec![
        Box::new(request.transaction_id),
        Box::new(MessageType::new(method, CLASS_SUCCESS_RESPONSE)),
        Box::new(Lifetime(Duration::from_secs(600))),
    ];
    attributes.extend(extra);
    message(&attributes)
}

fn challenge(request: &Message) -> Message {
    message(&[
        Box::new(request.transaction_id),
        Box::new(MessageType::new(METHOD_ALLOCATE, CLASS_ERROR_RESPONSE)),
        Box::new(CODE_UNAUTHORIZED),
        Box::new(Realm::new(ATTR_REALM, "test-only".to_owned())),
        Box::new(Nonce::new(ATTR_NONCE, "test-nonce".to_owned())),
    ])
}
