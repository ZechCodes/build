//! Peer connection driver (event loop)
//!
//! Follows the rtc EventLoop pattern with async select

use super::host_sweep::{HostSweep, SweepCredentials, SweepSubnet, binding_indication};
use super::transports::stun_gatherer::{
    RTCStunGatherEventIn, RTCStunGatherEventOut, RTCStunGatherer,
};
use super::transports::turn_relayer::{
    IceHandoff, RTCTurnRelayEventIn, RTCTurnRelayEventOut, RTCTurnRelayer,
};
use crate::data_channel::{DataChannelEvent, DataChannelImpl, RTCDataChannelId};
use crate::media_stream::track_local::TrackLocalEvent;
use crate::media_stream::track_remote::static_rtp::TrackRemoteStaticRTP;
use crate::media_stream::track_remote::{TrackRemote, TrackRemoteEvent};
use crate::peer_connection::PeerConnectionRef;
use crate::peer_connection::transports::tcp_transport::RTCTcpTransport;
use crate::peer_connection::transports::{
    MAX_GSO_SEGMENTS, MIN_GSO_RUN, SocketRecvResult, UDP_RECV_BUF_LEN, gro_recv_buf_len,
    is_retryable_socket_recv_error, max_gso_batch_bytes,
};
use crate::rtp_transceiver::rtp_receiver::RtpReceiverImpl;
use crate::rtp_transceiver::{RtpReceiver, RtpTransceiverImpl};
use crate::runtime::{
    AsyncTcpStream, AsyncUdpSocket, EcnCodepoint, Receiver, RecvMeta, Sender, Transmit,
    TrySendError, channel,
};
use bytes::BytesMut;
use futures::FutureExt; // For .fuse() in futures::select!
use futures::future::{FusedFuture, OptionFuture};
use futures::stream::{FuturesUnordered, StreamExt};
use log::{debug, error, trace, warn};
use rtc::ice::candidate::{Candidate, CandidateType};
use rtc::ice::mdns::MulticastDnsMode;
use rtc::interceptor::{Interceptor, NoopInterceptor};
use rtc::mdns::{MDNS_PORT, MulticastSocket};
use rtc::media_stream::MediaStreamTrack;
use rtc::peer_connection::configuration::{RTCIceServer, RTCIceTransportPolicy};
use rtc::peer_connection::event::{RTCDataChannelEvent, RTCPeerConnectionEvent, RTCTrackEvent};
use rtc::peer_connection::message::RTCMessage;
use rtc::peer_connection::state::RTCIceGatheringState;
use rtc::peer_connection::transport::RTCIceCandidateInit;
use rtc::rtp_transceiver::{RTCRtpReceiverId, RTCRtpSenderId};
use rtc::sansio::Protocol;
use rtc::shared::error::{Error, Result};
use rtc::shared::ifaces::{Interface, ifaces};
use rtc::shared::{FourTuple, TaggedBytesMut, TransportContext, TransportProtocol};
use rtc::{rtcp, rtp};
use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::io::IoSliceMut;
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

/// Capacity of the internal driver event channel (WriteNotify, IceGathering, Close, …).
pub(crate) const PEER_CONNECTION_DRIVER_EVENT_CHANNEL_CAPACITY: usize = 256;

/// Capacity of each data-channel event channel (OnOpen, OnMessage, OnClose, …).
pub(crate) const DATA_CHANNEL_EVENT_CHANNEL_CAPACITY: usize = 256;

/// Capacity of each track-remote event channel (OnMute, OnUnmute, OnEnded, OnRtpPacket, OnRtcpPacket, …).
pub(crate) const TRACK_REMOTE_EVENT_CHANNEL_CAPACITY: usize = 256;
pub(crate) const TRACK_LOCAL_EVENT_CHANNEL_CAPACITY: usize = 256;

const DEFAULT_TIMEOUT_DURATION: Duration = Duration::from_secs(86400); // 1 day duration

/// The resolution at which an already-expired deadline is worth re-handling.
///
/// Network protocol timers are millisecond-grained — SCTP retransmits, ICE consent, DTLS
/// backoff, TURN refresh. Handling an expired deadline more than once within the same
/// millisecond therefore cannot advance any of them; it can only spin. So when a deadline is
/// already past *and* less than this has elapsed since the last time one was handled, the loop
/// waits out the remainder instead of looping straight back.
///
/// That waiting is the point. `select!` is the only place this loop reads sockets, takes driver
/// events, or notices `Close`, and the previous code reached it only when a deadline was in the
/// future — so a source that never advanced past `now` starved the connection *and* the
/// shutdown meant to end it. See [webrtc#862](https://github.com/webrtc-rs/webrtc/issues/862).
///
/// Deliberately a time bound rather than a comparison of successive deadlines. A source stuck
/// at one instant is only the easiest shape to spot; one returning a *different* expired
/// instant each time — a timer advancing slower than the clock, or a deadline derived from the
/// newest packet's arrival — spins exactly as hard while never repeating a value. Rate-limiting
/// by elapsed time catches every shape.
const MIN_IMMEDIATE_TIMEOUT_INTERVAL: Duration = Duration::from_millis(1);

/// How many extra rounds of events, reads and writes a wake takes because relayed input reached the
/// core (see [`PeerConnectionDriver::poll_pass`]).
///
/// One is all a wake can use. The extra round pumps the events that input raised and sends what
/// they queue; a further round would need its reads to feed the core again, and relayed input
/// reaches the core (3.a) only from datagrams the TURN client read in `select!`, all of which the
/// first round's 2.b already turned into reads. The bound states that, and keeps sockets, timers
/// and `Close`, which are read only in `select!`, from waiting behind the loop if it ever stopped
/// being true.
const MAX_EXTRA_ROUNDS: usize = 1;

/// Insert `sender` for `channel_id`, returning `true` if the channel should be announced.
pub(crate) fn insert_data_channel_event_sender(
    data_channels: &mut HashMap<RTCDataChannelId, Sender<DataChannelEvent>>,
    channel_id: RTCDataChannelId,
    sender: Sender<DataChannelEvent>,
) -> bool {
    match data_channels.entry(channel_id) {
        Entry::Vacant(e) => {
            e.insert(sender);
            true
        }
        Entry::Occupied(mut e) if e.get().is_closed() => {
            e.insert(sender);
            true
        }
        Entry::Occupied(_) => false,
    }
}

/// Send `buf` to `target` without allocating.
///
/// Polls [`AsyncUdpSocket::poll_send`] directly rather than going through the trait's
/// boxed-future convenience (`send_to`), which would cost one heap allocation per datagram
/// on the hot path. `segment_size` of `0` sends a single datagram; non-zero requests UDP
/// GSO — only valid when the socket reports `max_gso_segments() > 1`. `ecn` carries the raw
/// two codepoint bits.
async fn send_datagrams(
    socket: &dyn AsyncUdpSocket,
    buf: &[u8],
    segment_size: usize,
    target: SocketAddr,
    ecn: Option<u8>,
) -> Result<usize> {
    let transmit = Transmit {
        destination: target,
        ecn: ecn.and_then(EcnCodepoint::from_bits),
        contents: buf,
        // `0` means "no segmentation": hand the whole buffer over as one datagram rather
        // than asking the kernel to shred it into 0-byte segments.
        segment_size: (segment_size != 0).then_some(segment_size),
        src_ip: None,
    };
    futures::future::poll_fn(|cx| socket.poll_send(cx, &transmit))
        .await
        .map_err(Error::from)
}

/// One address to bind, as produced by [`resolve_bind_addrs`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct BindAddr {
    addr: SocketAddr,
    /// True when this address came from enumerating the local interfaces rather than from the
    /// application's configuration.
    ///
    /// Both are skipped when they fail to bind — see
    /// [`bind_transports`](PeerConnectionDriver::bind_transports) — so this only says how loudly
    /// to say so. An enumerated address that has gone away between the enumeration and the bind
    /// (the interface disappeared, or an IPv6 address is still in duplicate-address detection) is
    /// routine; a *configured* one that cannot be bound is something the application asked for
    /// and did not get, which is worth an error in its log even when the connection survives it.
    enumerated: bool,
}

/// Resolve the configured bind addresses into the concrete addresses to bind **now**.
///
/// Called on every [`bind_transports`](PeerConnectionDriver::bind_transports) rather than once at
/// construction, because between the initial bind and an ICE-restart rebind the device may have
/// changed network (webrtc#874): a host name can point somewhere new, and — the case that matters
/// on mobile — the set of local interfaces is different. Resolving late is what lets the rebind
/// follow the handover instead of asking for an address that no longer exists.
fn resolve_bind_addrs<A: ToSocketAddrs>(addrs: &[A]) -> Result<Vec<BindAddr>> {
    let mut resolved: Vec<BindAddr> = Vec::new();
    for addr in addrs {
        for addr in addr.to_socket_addrs()? {
            if addr.ip().is_unspecified() {
                expand_wildcard(addr, &mut resolved);
            } else {
                push_unique(&mut resolved, addr, false);
            }
        }
    }
    Ok(resolved)
}

/// Expand a wildcard address (`0.0.0.0`, `[::]`) into one address per usable local interface of
/// the same family, falling back to the wildcard itself when there is none.
///
/// A wildcard socket receives on every interface, so binding it verbatim is fine for I/O — but
/// every host candidate is derived from the socket's local address (see
/// [`RTCStunGatherer::gather_host_candidates`]), and for a wildcard socket that is `0.0.0.0:port`,
/// an address no peer can use. Enumerating the interfaces here is what turns a wildcard into real
/// host candidates, and it is what makes `0.0.0.0` mean "whatever interfaces exist at bind time":
/// an ICE restart after a Wi-Fi/cellular handover re-enumerates and picks up the new address
/// rather than rebinding the one that disappeared (webrtc#874).
///
/// Skipped: loopback (no peer can reach it), unspecified, and link-local addresses (`169.254/16`,
/// `fe80::/10` — an IPv6 link-local is meaningless to the peer without its scope id, which does
/// not survive into a candidate).
fn expand_wildcard(wildcard: SocketAddr, out: &mut Vec<BindAddr>) {
    let interfaces = match ifaces() {
        Ok(interfaces) => interfaces,
        Err(err) => {
            // Nothing to enumerate from: bind the wildcard as configured. Host candidates are
            // then as unusable as they were before this expansion existed, which is the right
            // failure — the connection still works over srflx/relay.
            warn!("Failed to enumerate local interfaces for {wildcard}: {err}");
            push_unique(out, wildcard, false);
            return;
        }
    };

    let port = wildcard.port();
    // Counts usable interfaces, not pushes: one already listed explicitly by the application is
    // deduplicated away, and mistaking that for "no interface" would add the wildcard back
    // alongside it.
    let mut usable = 0;
    for interface in interfaces {
        let Some(addr) = interface.addr else { continue };
        if addr.is_ipv4() != wildcard.is_ipv4() {
            continue;
        }
        let ip = addr.ip();
        if ip.is_loopback() || ip.is_unspecified() || is_link_local(&ip) {
            continue;
        }
        usable += 1;
        push_unique(out, SocketAddr::new(ip, port), true);
    }

    if usable == 0 {
        // A host with no usable interface of this family — a machine that is offline, or one
        // where only loopback is up. Keep the wildcard so the bind still succeeds and the
        // connection can come up over a relay.
        debug!("No usable local interface to expand {wildcard} into; binding it as configured");
        out.push(BindAddr {
            addr: wildcard,
            enumerated: false,
        });
    }
}

fn push_unique(out: &mut Vec<BindAddr>, addr: SocketAddr, enumerated: bool) {
    // `ifaces()` can report the same address more than once, and configured lists may overlap
    // the enumerated ones. Binding a duplicate is not an error — with `:0` it silently doubles
    // the sockets, candidates and STUN traffic for one interface.
    if !out.iter().any(|bind| bind.addr == addr) {
        out.push(BindAddr { addr, enumerated });
    }
}

/// Link-local unicast: `169.254.0.0/16` (RFC 3927) and `fe80::/10` (RFC 4291).
fn is_link_local(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => ip.is_link_local(),
        // `Ipv6Addr::is_unicast_link_local` is still unstable.
        IpAddr::V6(ip) => (ip.segments()[0] & 0xffc0) == 0xfe80,
    }
}

#[cfg(target_os = "linux")]
fn sweep_interface_index(name: &str) -> u32 {
    let Ok(name) = std::ffi::CString::new(name) else {
        return 0;
    };
    // SAFETY: CString supplies the NUL-terminated interface name required by libc.
    unsafe { libc::if_nametoindex(name.as_ptr()) }
}

#[cfg(not(target_os = "linux"))]
fn sweep_interface_index(_: &str) -> u32 {
    0
}

/// How long one interface list stands for the sweep: the age bound of the neighbour
/// snapshots that authorize a destination, so neither read is older than the other.
const SWEEP_INTERFACES_FRESH: Duration = Duration::from_millis(100);

/// The interface list sweep passes validate against, read before the core lock is taken.
///
/// `getifaddrs` is a netlink dump. Read under the core lock on every probe, it held up every
/// data-channel write queued behind it (#376), so it is read at most once per
/// [`SWEEP_INTERFACES_FRESH`], outside the lock, with the index of each interface it names.
/// What a send checks against them, the source interface's index, address and mask, which
/// interfaces hold the source address and whether the destination is local, stands only while
/// the kernel has reported no IPv4 address change since the list was read. That report is a
/// nonblocking peek at a socket; a send asks the kernel nothing else, since an interface ioctl
/// would wait on RTNL under the core lock. See [`SweepSubnet::still_owned`].
pub(super) struct SweepInterfaces {
    read: fn() -> std::io::Result<Vec<Interface>>,
    pub(super) index: fn(&str) -> u32,
    #[cfg(target_os = "linux")]
    pub(super) watch: fn() -> std::io::Result<std::os::fd::OwnedFd>,
    #[cfg(target_os = "linux")]
    watching: Option<std::os::fd::OwnedFd>,
    /// Latched once a change is seen, since an overflow is reported only once.
    changed: std::sync::atomic::AtomicBool,
    read_at: Option<Instant>,
    list: Option<Vec<Interface>>,
    indices: Vec<(String, u32)>,
}

impl SweepInterfaces {
    pub(super) fn reading(read: fn() -> std::io::Result<Vec<Interface>>) -> Self {
        Self {
            read,
            index: sweep_interface_index,
            #[cfg(target_os = "linux")]
            watch: super::host_sweep::address_watch,
            #[cfg(target_os = "linux")]
            watching: None,
            changed: std::sync::atomic::AtomicBool::new(false),
            read_at: None,
            list: None,
            indices: Vec::new(),
        }
    }

    pub(super) fn refresh(&mut self, now: Instant) {
        if self.stale(now) {
            // The watch is drained or opened before the reads, so a change during them counts
            // against the new list rather than being lost. An interface removed and recreated
            // under the same name between the list and its index takes its addresses with it,
            // which the watch reports.
            #[cfg(target_os = "linux")]
            match &self.watching {
                Some(watching) => super::host_sweep::drain_address_watch(watching),
                None => self.watching = (self.watch)().ok(),
            }
            *self.changed.get_mut() = false;
            self.list = (self.read)().ok();
            self.indices.clear();
            for interface in self.list.iter().flatten() {
                if !self.indices.iter().any(|(name, _)| *name == interface.name) {
                    let index = (self.index)(&interface.name);
                    self.indices.push((interface.name.clone(), index));
                }
            }
            self.read_at = Some(now);
        }
    }

    /// Whether the kernel has reported no IPv4 address change since the list was read. Without
    /// a watch nothing vouches for the list, so it never stands.
    fn unchanged(&self) -> bool {
        use std::sync::atomic::Ordering;

        if self.changed.load(Ordering::Relaxed) {
            return false;
        }
        #[cfg(target_os = "linux")]
        let quiet = self
            .watching
            .as_ref()
            .is_some_and(|watching| !super::host_sweep::address_changed(watching));
        #[cfg(not(target_os = "linux"))]
        let quiet = false;
        if !quiet {
            self.changed.store(true, Ordering::Relaxed);
        }
        quiet
    }

    /// Whether the list read is [`SWEEP_INTERFACES_FRESH`] old or more at `now`, or missing.
    pub(super) fn stale(&self, now: Instant) -> bool {
        !self
            .read_at
            .is_some_and(|at| now >= at && now.duration_since(at) < SWEEP_INTERFACES_FRESH)
    }

    /// When the list lapses: a send at or after this instant may not use it.
    pub(super) fn usable_until(&self) -> Option<Instant> {
        self.read_at.map(|at| at + SWEEP_INTERFACES_FRESH)
    }

    /// The list, while it is still within its age bound at `now`.
    pub(super) fn current(&self, now: Instant) -> Option<&[Interface]> {
        (!self.stale(now)).then_some(self.list.as_deref()).flatten()
    }

    pub(super) fn owns(
        &self,
        now: Instant,
        subnet: &SweepSubnet,
        destination: std::net::Ipv4Addr,
    ) -> bool {
        self.current(now).is_some_and(|interfaces| {
            self.unchanged()
                && subnet.still_owned(
                    interfaces,
                    |name| {
                        self.indices
                            .iter()
                            .find_map(|(read, index)| (read == name).then_some(*index))
                            .unwrap_or(0)
                    },
                    destination,
                )
        })
    }
}

impl Default for SweepInterfaces {
    fn default() -> Self {
        Self::reading(ifaces)
    }
}

/// The last instant a real indication may leave: whichever lapses first of the neighbour
/// snapshot that authorized the destination, the probe's window and the interface list
/// ownership was checked against. `send_real` checks it after its last wait; a missing
/// snapshot or list lapses at `now`.
pub(super) fn real_send_deadline(
    neighbors: Option<Instant>,
    window: Instant,
    interfaces: Option<Instant>,
    now: Instant,
) -> Instant {
    neighbors
        .unwrap_or(now)
        .min(window)
        .min(interfaces.unwrap_or(now))
}

/// Each sweep-capable host socket's subnet, or why it has none, built outside the core lock
/// for a pass with a port due for preparation. `Err` holds the reason no socket has one.
type PreparedSubnets = std::result::Result<
    HashMap<SocketAddr, std::result::Result<SweepSubnet, &'static str>>,
    &'static str,
>;

/// Unified inner message type for the peer connection driver
#[derive(Debug)]
pub(crate) enum PeerConnectionDriverEvent {
    SenderRtp(RTCRtpSenderId, rtp::Packet),
    SenderRtcp(RTCRtpSenderId, Vec<Box<dyn rtcp::Packet>>),
    ReceiverRtcp(RTCRtpReceiverId, Vec<Box<dyn rtcp::Packet>>),
    RemoteIceTcpPassiveCandidate(Candidate),
    IncomingTcpStream(FourTuple, Arc<dyn AsyncTcpStream>),
    WriteNotify,
    UpdateIceConfiguration {
        ice_servers: Vec<RTCIceServer>,
        ice_transport_policy: RTCIceTransportPolicy,
    },
    IceGathering(u64),
    StartHostSweep {
        generation: u64,
        credentials: SweepCredentials,
        port: u16,
    },
    CancelHostSweep {
        generation: u64,
        remote_ufrag: String,
        port: u16,
    },
    HostSweepSkipped {
        generation: u64,
        reason: &'static str,
    },
    Close,
}

fn log_queue_failure(event: &str, channel: RTCDataChannelId, err: TrySendError<DataChannelEvent>) {
    match err {
        TrySendError::Full(_) => {
            error!(target: "rtc_channel_queue_full", "event={event} channel={channel} reason=full")
        }
        TrySendError::Disconnected(_) => {
            error!(target: "rtc_channel_queue_disconnected", "event={event} channel={channel} reason=disconnected")
        }
    }
}

/// The driver for a peer connection
///
/// Runs the event loop following rtc's EventLoop pattern with select!
pub(crate) struct PeerConnectionDriver<I = NoopInterceptor, A = SocketAddr>
where
    I: Interceptor,
{
    inner: Arc<PeerConnectionRef<I>>,
    stun_gatherer: RTCStunGatherer,
    turn_relayer: RTCTurnRelayer,
    // Old sockets are receive-only after nomination. Never move their
    // deadlines when another restart arrives during the same checks.
    handoffs: Vec<IceHandoff>,
    gather_generation: u64,
    // A second answer can change servers without changing ICE credentials.
    gather_id: u64,
    tcp_transport: RTCTcpTransport,
    mdns_socket: Option<Arc<dyn AsyncUdpSocket>>,
    udp_sockets: HashMap<SocketAddr, Arc<dyn AsyncUdpSocket>>,
    pub(super) host_sweep: HostSweep,
    pub(super) sweep_interfaces: SweepInterfaces,
    #[cfg(all(target_os = "linux", feature = "runtime-tokio"))]
    host_scouts: super::host_scout::HostScouts,
    /// Reused scratch buffer for concatenating a run of same-destination datagrams
    /// into one UDP GSO send (see [`flush_writes`](Self::flush_writes)).
    gso_scratch: Vec<u8>,
    ice_gathering_active: bool,
    stun_gathering_complete: bool,
    turn_gathering_complete: bool,
    pending_ice_configuration: Option<(Vec<RTCIceServer>, RTCIceTransportPolicy)>,
    /// The addresses as the application configured them, held **unresolved** and re-resolved on
    /// every bind by [`resolve_bind_addrs`].
    ///
    /// Keeping the configured form rather than the bound one is what lets an ephemeral `:0` draw
    /// a fresh port on a rebind instead of asking for the one being replaced. Keeping it
    /// *unresolved* is what lets the rebind follow a network change (webrtc#874): a host name
    /// re-resolves, and a wildcard re-enumerates the interfaces that exist at that moment rather
    /// than the ones that existed when the connection was built.
    udp_addrs: Vec<A>,
    tcp_addrs: Vec<A>,
    mdns_mode: MulticastDnsMode,
    ice_servers: Vec<RTCIceServer>,
    ice_gather_policy: RTCIceTransportPolicy,
    /// Mirrors `SettingEngine::discard_local_candidates_during_ice_restart`, because discarding the
    /// old candidates and replacing the transports they name are the same decision (webrtc#868).
    discard_local_candidates_during_ice_restart: bool,
}

impl<I, A> PeerConnectionDriver<I, A>
where
    I: Interceptor + 'static,
    A: ToSocketAddrs,
{
    /// Builds every transport the driver owns, replacing whatever it had.
    ///
    /// The one place sockets, listeners and gatherers come into existence — called once at the
    /// top of [`event_loop`](Self::event_loop) and again whenever an ICE restart replaces the
    /// transport (webrtc#868). Two construction paths would be two paths to keep in step, and
    /// the rebind is exactly "do startup again".
    ///
    /// Binding happens here rather than at `build()` time because a runtime's I/O resource must
    /// be created on the reactor that will poll it, and this runs inside the driver's own future.
    ///
    /// **Old transports are dropped first.** Binding the new ones while the old are still open
    /// fails with `EADDRINUSE` for any fixed port, which would silently reduce the rebind to a
    /// no-op for deployments that pin their ports. Renewable peers are the exception:
    /// detach the selected UDP socket first and keep it through the handoff deadline,
    /// including when binding the replacement fails.
    ///
    /// **One address failing to bind is not a failure.** An address is skipped and logged, and
    /// only binding *nothing at all* is an error, because that is the only outcome the connection
    /// cannot continue from. A single dead address is exactly what a network handover leaves
    /// behind (webrtc#874), and taking the whole connection down for it would throw away every
    /// interface that is still there — the ones the restart exists to move onto.
    async fn bind_transports(&mut self) -> Result<()> {
        let runtime = Arc::clone(&self.inner.runtime);

        // Drop before binding — see above. Also drops every accepted TCP stream, which is
        // correct: they belong to the generation being replaced.
        // The selected UDP socket is kept outside the new set. TURN then
        // gets a distinct five-tuple, even when the server URL is unchanged.
        if !self.udp_sockets.is_empty() {
            let selected = self.inner.core.lock().await.pending_ice_handoff();
            if let Some(old) = self.turn_relayer.retire(&self.udp_sockets, selected) {
                self.handoffs.push(old);
            }
            self.turn_relayer.close()?;
        }
        self.udp_sockets.clear();
        self.mdns_socket = None;
        self.tcp_transport = RTCTcpTransport::new(HashMap::new());

        if self.mdns_mode != MulticastDnsMode::Disabled {
            self.mdns_socket = Some(runtime.wrap_udp_socket(MulticastSocket::new().into_std()?)?);
        }

        // Resolve here, not at construction: this runs again on every ICE-restart rebind, which
        // is what makes the rebind follow a network change (webrtc#874).
        for bind in resolve_bind_addrs(&self.udp_addrs)? {
            let socket = match std::net::UdpSocket::bind(bind.addr) {
                Ok(socket) => socket,
                Err(err) => {
                    if bind.enumerated {
                        warn!("Skipping UDP bind on local address {}: {err}", bind.addr);
                    } else {
                        error!("Failed to bind UDP on address {}: {err}", bind.addr);
                    }
                    continue;
                }
            };
            socket.set_nonblocking(true)?;
            let local_addr = socket.local_addr()?;
            self.udp_sockets
                .insert(local_addr, runtime.wrap_udp_socket(socket)?);
        }

        let mut tcp_listeners = HashMap::new();
        for bind in resolve_bind_addrs(&self.tcp_addrs)? {
            let listener = match std::net::TcpListener::bind(bind.addr) {
                Ok(listener) => listener,
                Err(err) => {
                    if bind.enumerated {
                        warn!("Skipping TCP bind on local address {}: {err}", bind.addr);
                    } else {
                        error!("Failed to bind TCP on address {}: {err}", bind.addr);
                    }
                    continue;
                }
            };
            listener.set_nonblocking(true)?;
            let local_addr = listener.local_addr()?;
            tcp_listeners.insert(local_addr, runtime.wrap_tcp_listener(listener)?);
        }
        if self.udp_sockets.is_empty() && tcp_listeners.is_empty() {
            return Err(Error::Other(
                "no udp_sockets or tcp_listeners available".to_owned(),
            ));
        }

        #[cfg(all(target_os = "linux", feature = "runtime-tokio"))]
        if self.inner.host_candidate_sweep {
            let owners = ifaces()
                .ok()
                .map(|interfaces| {
                    self.udp_sockets
                        .iter()
                        .filter_map(|(local, socket)| {
                            socket
                                .supports_host_candidate_sweep()
                                .then(|| {
                                    SweepSubnet::for_socket(
                                        *local,
                                        &interfaces,
                                        sweep_interface_index,
                                    )
                                    .ok()
                                })
                                .flatten()
                                .map(|subnet| subnet.interface_index)
                        })
                        .collect()
                })
                .unwrap_or_default();
            self.inner.host_sweep_control.set_owners(owners);
        }

        self.tcp_transport = RTCTcpTransport::new(tcp_listeners);

        self.reset_gatherers();
        Ok(())
    }

    fn reset_gatherers(&mut self) {
        let runtime = self.inner.runtime.clone();
        // Rebuilt, not updated: a gatherer's STUN clients and TURN allocations are keyed by
        // 5-tuples that no longer exist, so there is nothing in the old ones worth carrying over.
        let local_addrs: Vec<SocketAddr> = self.udp_sockets.keys().copied().collect();
        self.stun_gatherer = RTCStunGatherer::new(
            local_addrs.clone(),
            self.ice_servers.clone(),
            self.ice_gather_policy,
            Arc::clone(&runtime),
        );
        self.turn_relayer = RTCTurnRelayer::new(
            local_addrs,
            self.ice_servers.clone(),
            self.ice_gather_policy,
            runtime,
        )
        .with_diagnostic_context(self.inner.turn_diagnostic_context.clone());
    }

    /// Create a new driver for the given peer connection.
    ///
    /// Records configuration only; every transport is built by
    /// [`bind_transports`](Self::bind_transports) once the event loop starts, on the runtime that
    /// will poll it. The addresses are taken as configured and are not resolved here — see
    /// [`udp_addrs`](Self::udp_addrs).
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        inner: Arc<PeerConnectionRef<I>>,
        udp_addrs: Vec<A>,
        tcp_addrs: Vec<A>,
        mdns_mode: MulticastDnsMode,
        ice_servers: Vec<RTCIceServer>,
        ice_gather_policy: RTCIceTransportPolicy,
        discard_local_candidates_during_ice_restart: bool,
    ) -> Self {
        let runtime = Arc::clone(&inner.runtime);
        let turn_diagnostic_context = inner.turn_diagnostic_context.clone();
        Self {
            inner,
            // Placeholders until `bind_transports` runs; constructing them costs no I/O.
            stun_gatherer: RTCStunGatherer::new(
                Vec::new(),
                ice_servers.clone(),
                ice_gather_policy,
                Arc::clone(&runtime),
            ),
            handoffs: Vec::new(),
            gather_generation: 0,
            gather_id: 0,
            turn_relayer: RTCTurnRelayer::new(
                Vec::new(),
                ice_servers.clone(),
                ice_gather_policy,
                runtime,
            )
            .with_diagnostic_context(turn_diagnostic_context),
            mdns_socket: None,
            udp_sockets: HashMap::new(),
            host_sweep: HostSweep::default(),
            sweep_interfaces: SweepInterfaces::default(),
            #[cfg(all(target_os = "linux", feature = "runtime-tokio"))]
            host_scouts: super::host_scout::HostScouts::default(),
            gso_scratch: Vec::new(),
            tcp_transport: RTCTcpTransport::new(HashMap::new()),
            ice_gathering_active: false,
            stun_gathering_complete: false,
            turn_gathering_complete: false,
            pending_ice_configuration: None,
            udp_addrs,
            tcp_addrs,
            mdns_mode,
            ice_servers,
            ice_gather_policy,
            discard_local_candidates_during_ice_restart,
        }
    }

    /// Mark the connection closing and wake any sender parked in send back-pressure.
    ///
    /// Called once the driver's [`event_loop`](Self::event_loop) has returned for ANY reason
    /// — a clean `close()`/`Drop` (where `closing` is already set) OR an abnormal error exit
    /// (a fatal SCTP/DTLS error on a timer tick, all UDP sockets gone, …), where nothing has
    /// set `closing`. Once the driver stops it no longer drains `outstanding_bytes` nor wakes
    /// `data_channel_backpressure`, so without this a blocking `send()` parked at the
    /// send-buffer limit would re-park forever. Setting `closing` makes the parked
    /// [`writable`](crate::data_channel::DataChannel::writable) loop return `ErrDataChannelClosed`
    /// on its next re-check; the wake makes that immediate. Idempotent on the clean path.
    pub(crate) async fn signal_stopped(&mut self) {
        self.inner.closing.store(true, Ordering::Release);
        self.inner.host_sweep_control.clear();
        self.inner.data_channel_backpressure.notify_waiters();
        // Readers hold a reference to inner while waiting for this very sender.
        self.inner.data_channel_events_tx.lock().await.clear();
        self.close_allocations();
    }

    fn close_allocations(&mut self) {
        self.handoffs.clear();
        self.turn_relayer.retire(&self.udp_sockets, None);
        if let Err(err) = self.turn_relayer.close() {
            error!("Failed to close turn_relayer: {}", err);
        }
    }

    /// Run the driver event loop
    ///
    /// This follows rtc Event Loop pattern exactly with select!
    pub(crate) async fn event_loop(
        &mut self,
        mut driver_event_rx: Receiver<PeerConnectionDriverEvent>,
        init_tx: Sender<Result<()>>,
    ) -> Result<()> {
        // Build the transports before reporting init, so `build()` sees a bind or wrap failure
        // as an error instead of returning a healthy-looking connection in front of a dead
        // driver. Capacity-1 channel, sent exactly once → `try_send` never fails as Full.
        if let Err(err) = self.bind_transports().await {
            let _ = init_tx.try_send(Err(Error::Other(err.to_string())));
            return Err(err);
        }
        let _ = init_tx.try_send(Ok(()));

        // Poll DNS alongside packet I/O. The future owns only the new
        // gatherers. Superseding it drops all outstanding lookups.
        let mut replacement = futures::future::Fuse::terminated();

        // Helper function to create a recv future for a specific socket. Polls
        // `poll_recv` directly rather than boxing a future per receive; one message may
        // hold several GRO-coalesced datagrams, and `stride` carries the per-datagram
        // size for de-segmentation by the caller.
        //
        // TODO(perf): `poll_recv` accepts up to `BATCH_SIZE` messages per syscall
        // (`recvmmsg` on Linux), but this asks for one. Widening it to a slab of
        // `BATCH_SIZE` buffers would collapse the burst-drain loop below into a single
        // syscall; the buffer bookkeeping is the only reason it is staged separately.
        let create_udp_recv_future = |idx: usize,
                                      local_addr: SocketAddr,
                                      socket: Arc<dyn AsyncUdpSocket>,
                                      mut buf: Vec<u8>| async move {
            let mut meta = [RecvMeta::default(); 1];
            let recv = futures::future::poll_fn(|cx| {
                let mut bufs = [IoSliceMut::new(&mut buf)];
                socket.poll_recv(cx, &mut bufs, &mut meta)
            })
            .await;
            match recv {
                Ok(_) => SocketRecvResult::Packet {
                    n: meta[0].len,
                    stride: meta[0].stride,
                    local_addr,
                    peer_addr: meta[0].addr,
                    idx,
                    buf,
                },
                Err(err) => SocketRecvResult::Error {
                    err,
                    local_addr,
                    idx,
                    buf,
                },
            }
        };

        // Socket indices and futures must change together on rebind and
        // when the last reference to the previous UDP socket is released.
        let receivers = |driver: &Self| {
            let sockets: Vec<_> = driver
                .udp_sockets
                .iter()
                .map(|(addr, sock)| (*addr, sock.clone()))
                .chain(driver.mdns_socket.iter().filter_map(|socket| {
                    socket.local_addr().ok().map(|addr| (addr, socket.clone()))
                }))
                .chain(
                    driver
                        .handoffs
                        .iter()
                        .map(|old| (old.local, old.socket.clone())),
                )
                .collect();
            let futures: FuturesUnordered<_> = sockets
                .iter()
                .enumerate()
                .map(|(idx, (addr, socket))| {
                    let buf = vec![0u8; gro_recv_buf_len(socket.max_gro_segments())];
                    create_udp_recv_future(idx, *addr, socket.clone(), buf).boxed()
                })
                .collect();
            let count = sockets.len();
            (sockets, futures, count)
        };
        let (mut udp_socket_list, mut udp_recv_futures, mut active_socket_count) = receivers(self);
        // When an already-expired deadline was last handled, so the loop can decline to do it
        // again within the same millisecond. `None` once a deadline lands in the future, so a
        // connection behaving normally never carries state from an earlier stall.
        let mut last_immediate_timeout: Option<Instant> = None;

        // Batch-drain: after one datagram wakes the select, non-blockingly drain a
        // bounded burst of additional ready datagrams from the same socket and feed
        // them all to handle_read before the next flush. Paired with the SCTP
        // handler's deferred flush, a burst of DATA coalesces into a single SACK and
        // amortizes the per-iteration cost (poll_writes/events/reads core locks,
        // timeout recompute, select setup).
        const MAX_UDP_RECV_BURST: usize = 64;
        // The burst buffer is shared across sockets, so size it for the largest GRO
        // capacity among them (falls back to the plain size when none support GRO).
        let burst_buf_len = udp_socket_list
            .iter()
            .map(|(_, socket)| gro_recv_buf_len(socket.max_gro_segments()))
            .max()
            .unwrap_or(UDP_RECV_BUF_LEN);
        let mut burst_buf = vec![0u8; burst_buf_len];

        loop {
            // Shutdown safety-net. `close()`/`Drop` set this flag and best-effort
            // wake the driver with a `Close` event. If that wake was dropped (a
            // momentarily full channel), this check still guarantees the loop —
            // and thus a dedicated reactor thread — terminates instead of leaking.
            if self.inner.closing.load(Ordering::Acquire) {
                self.host_sweep.clear("closed");
                #[cfg(all(target_os = "linux", feature = "runtime-tokio"))]
                self.host_scouts.close();
                self.report_host_sweep().await;
                self.close_allocations();
                return Ok(());
            }

            self.poll_pass().await?;
            let now = Instant::now();
            if self.handoffs.iter().any(|old| now >= old.until) {
                self.handoffs.retain(|old| now < old.until);
                (udp_socket_list, udp_recv_futures, active_socket_count) = receivers(self);
            }
            self.poll_host_sweep(Instant::now()).await;

            // Wake senders blocked in `DataChannel::writable()`: the poll_* passes above
            // applied any SCTP buffer releases (acked/abandoned bytes) to the per-channel
            // `outstanding_bytes` counters, so a blocked `send()` can re-check and proceed.
            // Skipped entirely on the default unbounded path — `writable()` never parks when
            // the limit is `usize::MAX`, so there can be no waiter, and this keeps the
            // (throughput-sensitive) hot loop free of the per-iteration `Notify` lock.
            if self.inner.data_channel_send_buffer_limit != usize::MAX {
                self.inner.data_channel_backpressure.notify_waiters();
            }

            // 4.a poll next timeout
            let timeout = self.poll_timeout().await;
            let now = Instant::now();
            let delay_from_now = timeout.saturating_duration_since(now);

            // 4.b handle immediate timeout
            // Rate-limited, not unconditional. Handling an expired deadline and looping
            // straight back is the right fast path, but it is also the only way this loop can
            // fail to reach `select!` — where sockets, driver events and `Close` are read.
            let delay_from_now = if delay_from_now.is_zero() {
                let too_soon = last_immediate_timeout
                    .map(|last| now.saturating_duration_since(last))
                    .filter(|elapsed| *elapsed < MIN_IMMEDIATE_TIMEOUT_INTERVAL);

                match too_soon {
                    // Less than a millisecond since the last one: no protocol timer can have
                    // become due, so wait out the remainder in `select!` rather than spin.
                    // The timeout is handled on the next pass, with a clock that has moved.
                    Some(elapsed) => {
                        last_immediate_timeout = None;
                        MIN_IMMEDIATE_TIMEOUT_INTERVAL - elapsed
                    }
                    // First expired deadline, or a millisecond has passed: handle it now.
                    None => {
                        last_immediate_timeout = Some(now);
                        self.handle_timeout(now).await?;
                        continue;
                    }
                }
            } else {
                last_immediate_timeout = None;
                delay_from_now
            };

            let timer = self.inner.runtime.sleep(delay_from_now);
            futures::pin_mut!(timer);

            let udp_recv_future: OptionFuture<_> = if !udp_recv_futures.is_empty() {
                Some(udp_recv_futures.next())
            } else {
                None
            }
            .into();
            futures::pin_mut!(udp_recv_future);

            let tcp_accept_future: OptionFuture<_> =
                if !self.tcp_transport.accept_futures.is_empty() {
                    Some(self.tcp_transport.accept_futures.next())
                } else {
                    None
                }
                .into();
            futures::pin_mut!(tcp_accept_future);

            let tcp_read_future: OptionFuture<_> = if !self.tcp_transport.read_futures.is_empty() {
                Some(self.tcp_transport.read_futures.next())
            } else {
                None
            }
            .into();
            futures::pin_mut!(tcp_read_future);

            // Runtime-agnostic select!
            futures::select! {
                // Timer expired
                _ = timer.fuse() => {
                    self.handle_timeout(Instant::now()).await?;
                }

                (id, generation, stun, turn) = replacement => {
                    if id == self.gather_id && generation == self.inner.core.lock().await.ice_generation() {
                        self.stun_gatherer = stun;
                        self.turn_relayer = turn;
                    }
                }

                // Driver events (RTP, RTCP, or ICE candidate)
                evt = driver_event_rx.recv().fuse() => {
                    if let Some(evt) = evt {
                        // Rebind before the gathering it must precede. `IceGathering` is the
                        // message that starts a generation gathering, so an ICE restart that
                        // replaces the sockets has to swap them here — gathering over the old
                        // ones would produce candidates for addresses about to disappear.
                        if let PeerConnectionDriverEvent::IceGathering(generation) = &evt
                            && *generation != self.inner.core.lock().await.ice_generation()
                        {
                            continue;
                        }
                        let rebind = matches!(evt, PeerConnectionDriverEvent::IceGathering(_))
                            && self.inner.ice_restart_rebind_pending.swap(false, Ordering::AcqRel);
                        if rebind {
                            // The driver's map is not the only owner. This loop keeps a clone
                            // per socket in `udp_socket_list`, and every in-flight recv future
                            // owns another. Drop them *before* rebinding: `bind_transports`
                            // clears the map, but these clones would keep the old sockets open,
                            // and a configured fixed port cannot be reclaimed while its previous
                            // socket still holds it — the bind fails with `EADDRINUSE` and takes
                            // the connection down with it.
                            udp_recv_futures.clear();
                            udp_socket_list.clear();

                            replacement = futures::future::Fuse::terminated();
                            let bound = self.bind_transports().await;
                            (udp_socket_list, udp_recv_futures, active_socket_count) = receivers(self);
                            if let Err(err) = bound {
                                let selected = self.inner.core.lock().await.pending_ice_handoff();
                                if !self.handoffs.iter().any(|old| Some((old.path, old.until)) == selected) {
                                    return Err(err);
                                }
                                warn!("ICE rebind failed, keeping the selected socket: {err}");
                                // Never advertise the old generation as a new candidate.
                                self.ice_gathering_active = false;
                                continue;
                            }
                        }
                        if let PeerConnectionDriverEvent::IceGathering(generation) = evt
                            && generation != 0
                        {
                            // A repeat answer must never run a gather on the empty
                            // stand-ins while the lookup owns the real gatherers.
                            if !rebind && self.duplicate_gather(generation) {
                                self.pending_ice_configuration = None;
                                continue;
                            }
                            if rebind || !replacement.is_terminated() {
                                if !rebind {
                                    // The sockets still belong to this generation.
                                    // Rebuild against them and drop the old DNS future.
                                    self.reset_gatherers();
                                }
                                self.prepare_gather(generation).await;
                                let id = self.gather_id;
                                let mut stun = std::mem::replace(&mut self.stun_gatherer,
                                    RTCStunGatherer::new(vec![], vec![], self.ice_gather_policy, self.inner.runtime.clone()));
                                let mut turn = std::mem::replace(&mut self.turn_relayer,
                                    RTCTurnRelayer::new(vec![], vec![], self.ice_gather_policy, self.inner.runtime.clone()));
                                replacement = async move {
                                    Self::gather(&mut stun, &mut turn).await;
                                    (id, generation, stun, turn)
                                }.boxed().fuse();
                                continue;
                            }
                        }

                        let is_closed = self.handle_driver_event(evt).await;
                        if is_closed {
                            trace!("Driver event channel closed, exiting event loop");
                            return Ok(());
                        }
                    }
                }

                // Incoming network packet from any udp socket
                udp_recv_result = udp_recv_future => {
                    if let Some(res) = udp_recv_result {
                        match res {
                            Some(SocketRecvResult::Packet { n, stride, local_addr, peer_addr, idx, buf }) => {
                                trace!("Received {} bytes from {} to {}", n, peer_addr, local_addr);

                                // A single recv may return several GRO-coalesced
                                // datagrams; split `buf[..n]` back into individual
                                // datagrams by `stride` and deliver each.
                                self.deliver_udp_batch(&buf, n, stride, local_addr, peer_addr).await;

                                // Immediately create a new future for this socket and reuse the buffer
                                let (socket_local_addr, socket) = &udp_socket_list[idx];
                                let socket_local_addr = *socket_local_addr;
                                let socket = socket.clone();
                                udp_recv_futures.push(
                                    create_udp_recv_future(idx, socket_local_addr, socket.clone(), buf).boxed()
                                );

                                // Batch-drain: drain a bounded burst of additional
                                // ready datagrams from this socket without blocking.
                                //
                                // Probes via `poll_once` on the poll-based primitive, so a
                                // "nothing ready" answer — the common case that ends every
                                // burst — costs no allocation. A boxed-future probe would
                                // allocate per attempt just to discard it.
                                //
                                // TODO(perf): each probe is one syscall for one message.
                                // On `recvmmsg` platforms a slab of `BATCH_SIZE` buffers
                                // would drain the same burst in a single call.
                                let mut burst = 0;
                                let mut burst_meta = [RecvMeta::default(); 1];
                                while burst < MAX_UDP_RECV_BURST {
                                    let probe = crate::runtime::poll_once(|cx| {
                                        let mut bufs = [IoSliceMut::new(&mut burst_buf)];
                                        socket.poll_recv(cx, &mut bufs, &mut burst_meta)
                                    });
                                    match probe {
                                        Some(Ok(_)) => {
                                            let m = burst_meta[0];
                                            self.deliver_udp_batch(&burst_buf, m.len, m.stride, socket_local_addr, m.addr).await;
                                            burst += 1;
                                        }
                                        _ => break, // would-block (pending) or error
                                    }
                                }
                            }
                            Some(SocketRecvResult::Error { err, local_addr, idx, buf }) => {
                                if is_retryable_socket_recv_error(&err) {
                                    trace!("Transient socket recv error on {}: {}", local_addr, err);

                                    let (socket_local_addr, socket) = &udp_socket_list[idx];
                                    udp_recv_futures.push(
                                        create_udp_recv_future(idx, *socket_local_addr, socket.clone(), buf).boxed()
                                    );
                                    continue;
                                }

                                error!("Socket recv error on {}: {}", local_addr, err);
                                self.udp_sockets.remove(&local_addr);
                                active_socket_count -= 1;

                                if active_socket_count == 0 && self.tcp_transport.is_empty() {
                                    return Err(err.into());
                                }
                            }
                            None => {
                                // All socket futures completed (should never happen in normal operation)
                                if self.tcp_transport.is_empty() {
                                    return Err(Error::Other("all socket futures completed".to_owned()));
                                }
                            }
                        }
                    }
                }

                tcp_accept_result = tcp_accept_future => {
                    if let Some(Some((local_addr, res))) = tcp_accept_result {
                        self.tcp_transport.on_accept(local_addr, res);
                    }
                }

                // Incoming TCP frame data from any tcp stream
                tcp_read_result = tcp_read_future => {
                    if let Some(Some(res) ) = tcp_read_result {
                        let packets = self.tcp_transport.on_read(res);
                        for packet in packets {
                            if let Err(err) = self.handle_read(packet).await {
                                error!("handle_read error on TCP: {}", err);
                            }
                        }
                    }
                }
            }
        }
    }

    /// One probe at most per wake; the scheduler shares one 200pps budget across all ports.
    /// The system reads come first, before the core lock (#376). The core lock then covers
    /// validation and the nonblocking syscall, so restart and selection cannot change the
    /// socket's generation between the two.
    pub(super) async fn poll_host_sweep(&mut self, now: Instant) {
        if !self.inner.host_candidate_sweep {
            return;
        }
        let prepared = self.read_sweep_state(now);
        let inner = Arc::clone(&self.inner);
        let core = inner.core.lock().await;
        // The reads and the lock take time, and the scouts' snapshots must not postdate `now`.
        let now = Instant::now();
        if !self.host_sweep.is_empty() && self.sweep_interfaces.stale(now) {
            // The wait for the lock outlasted the list's age bound, or a plan arrived after
            // the reads. Leaving the pass undone keeps it due, so the next wake reads afresh.
            return;
        }
        if self.host_sweep.is_empty() {
            #[cfg(all(target_os = "linux", feature = "runtime-tokio"))]
            if core
                .selected_ice_candidates()
                .is_some_and(|(local, remote)| {
                    local.candidate_type() != CandidateType::Relay
                        && remote.candidate_type() != CandidateType::Relay
                })
            {
                inner.host_sweep_control.retire_baseline();
            }
            drop(core);
            self.report_host_sweep().await;
            return;
        }
        let (ufrag, password) = core.remote_ice_credentials();
        self.host_sweep.sync_credentials(ufrag, password);
        self.host_sweep.cancel_inactive(&inner.host_sweep_control);
        let relay = self.observe_sweep_pair(core.selected_ice_candidates());
        if let Some((local, remote)) =
            core.authenticated_peer_reflexive_pairs()
                .find(|(local, remote)| {
                    self.host_sweep
                        .matches_authenticated_hit(local.addr(), remote.addr())
                })
        {
            self.host_sweep.observe_prflx(local.addr(), remote.addr());
            self.host_sweep.note_authenticated_hit();
        }
        let hosts = core
            .local_ice_candidates()
            .iter()
            .filter(|candidate| {
                candidate.candidate_type() == CandidateType::Host
                    && candidate.network_type().is_udp()
                    && candidate.component() == 1
            })
            .map(Candidate::addr)
            .collect::<Vec<_>>();
        let live_hosts = hosts
            .iter()
            .copied()
            .filter(|local| {
                self.udp_sockets
                    .get(local)
                    .is_some_and(|socket| socket.supports_host_candidate_sweep())
            })
            .collect::<Vec<_>>();
        let nat = super::host_sweep_nat::evidence(
            core.local_ice_candidates(),
            core.remote_ice_candidates(),
            &live_hosts,
        );
        if self.host_sweep.gate_nat(now, nat.reason()) {
            self.prepare_host_sweep_ports(now, &hosts, prepared);
            #[cfg(all(target_os = "linux", feature = "runtime-tokio"))]
            self.poll_host_scouts(now, relay, &live_hosts);
        } else {
            #[cfg(all(target_os = "linux", feature = "runtime-tokio"))]
            self.host_scouts.suspend();
        }
        #[cfg(all(target_os = "linux", feature = "runtime-tokio"))]
        if self.host_sweep.all_plans_expired(now) {
            inner.host_sweep_control.retire_baseline();
        }
        self.host_sweep.defer_tick(now);
        drop(core);
        self.report_host_sweep().await;
    }

    /// Reads the system state a sweep pass decides from, without the core lock that every
    /// data-channel write waits on: the interface list, the scouts' neighbour dumps and, when a
    /// port is due for preparation, its subnets. Each read can take up to 5 ms.
    fn read_sweep_state(&mut self, now: Instant) -> Option<PreparedSubnets> {
        if self.host_sweep.is_empty() {
            return None;
        }
        self.sweep_interfaces.refresh(now);
        #[cfg(all(target_os = "linux", feature = "runtime-tokio"))]
        self.host_scouts.refresh(now);
        (self.host_sweep.nat_open() && !self.host_sweep.unprepared_ports(now).is_empty())
            .then(|| self.read_sweep_subnets(now))
    }

    #[cfg(all(target_os = "linux", feature = "runtime-tokio"))]
    fn poll_host_scouts(&mut self, now: Instant, relay: bool, hosts: &[SocketAddr]) {
        let subnets = self.operational_sweep_subnets(now, hosts);
        self.host_scouts.sync(
            self.host_sweep.generation(),
            subnets,
            &self.inner.host_sweep_control,
            (
                self.host_sweep.remote_ufrag(),
                self.host_sweep.remote_password(),
            ),
            self.host_sweep.initial_grace_until().unwrap_or(now),
            now,
        );
        let scouts = &self.host_scouts;
        self.host_sweep.settle_discovery(
            now,
            relay,
            |subnet, ip| scouts.usable(subnet, ip, now),
            |subnet| scouts.settled(subnet, now),
        );
        if let Some(probe) = self.host_sweep.next_priority_probe(
            now,
            relay,
            |subnet, ip| scouts.usable(subnet, ip, now),
            |subnet, ip| scouts.early_usable(subnet, ip, now),
        ) {
            self.send_host_probe(now, probe);
        } else if self.host_sweep.combined_attempts() < 32768
            && self.host_sweep.scouts_allowed(now, false)
            && let Some((port, expires)) = self.host_sweep.active_port(now)
            && let Some(reason) = self.host_scouts.send_one(
                now,
                &self.inner.host_sweep_control,
                self.host_sweep.remote_ufrag(),
                port,
                expires,
                self.sweep_interfaces.usable_until().unwrap_or(now),
                |subnet, destination| self.sweep_interfaces.owns(now, subnet, destination),
            )
        {
            self.host_sweep.note_progress(reason);
        }
        self.host_sweep
            .set_scout_counters(self.host_scouts.counters);
        let active = self.operational_sweep_subnets(now, hosts);
        self.host_scouts.sync(
            self.host_sweep.generation(),
            active,
            &self.inner.host_sweep_control,
            (
                self.host_sweep.remote_ufrag(),
                self.host_sweep.remote_password(),
            ),
            self.host_sweep.initial_grace_until().unwrap_or(now),
            now,
        );
    }

    #[cfg(all(target_os = "linux", feature = "runtime-tokio"))]
    fn operational_sweep_subnets(
        &mut self,
        now: Instant,
        hosts: &[SocketAddr],
    ) -> Vec<SweepSubnet> {
        self.host_sweep
            .active_subnets(now)
            .into_iter()
            .filter(|subnet| {
                hosts.contains(&subnet.local)
                    && self
                        .udp_sockets
                        .get(&subnet.local)
                        .is_some_and(|socket| socket.supports_host_candidate_sweep())
            })
            .collect()
    }

    fn observe_sweep_pair(&mut self, selected: Option<(&Candidate, &Candidate)>) -> bool {
        let relay = selected.is_some_and(|(local, remote)| {
            local.candidate_type() == CandidateType::Relay
                || remote.candidate_type() == CandidateType::Relay
        });
        if let Some((local, remote)) = selected {
            if remote.candidate_type() == CandidateType::PeerReflexive {
                self.host_sweep.observe_prflx(local.addr(), remote.addr());
            }
            if !relay {
                self.host_sweep.stop_all("direct-selected");
                #[cfg(all(target_os = "linux", feature = "runtime-tokio"))]
                self.inner.host_sweep_control.retire_baseline();
            }
        }
        relay
    }

    fn prepare_host_sweep_ports(
        &mut self,
        now: Instant,
        hosts: &[SocketAddr],
        prepared: Option<PreparedSubnets>,
    ) {
        let ports = self.host_sweep.unprepared_ports(now);
        if ports.is_empty() {
            return;
        }
        if hosts.is_empty() && self.ice_gathering_active {
            for port in ports {
                self.host_sweep.defer_preparation(port, now);
            }
            return;
        }
        // Nothing was read for a port that fell due after this pass's reads, or that waited at
        // the NAT gate it just passed. It stays due, so the next pass reads for it at once.
        let Some(prepared) = prepared else {
            return;
        };
        let (subnets, reasons) = self.sweep_subnets(hosts, prepared);
        for port in ports {
            if subnets.is_empty() {
                self.host_sweep
                    .skip(port, reasons.first().copied().unwrap_or("no-host-socket"));
            } else {
                self.host_sweep.prepare(port, subnets.clone());
            }
            for reason in &reasons {
                self.host_sweep.note_skip(reason);
            }
        }
    }

    async fn report_host_sweep(&mut self) {
        while let Some(event) = self.host_sweep.pop_event() {
            self.inner.handler.on_host_candidate_sweep(event).await;
        }
    }

    /// Enumerate and prioritize once per pass, sharing the authorized address arrays across
    /// due ports. Neighbor queries share one absolute budget.
    fn read_sweep_subnets(&self, now: Instant) -> PreparedSubnets {
        if !cfg!(all(target_os = "linux", feature = "runtime-tokio")) {
            return Err("unsupported-platform");
        }
        let interfaces = self
            .sweep_interfaces
            .current(now)
            .ok_or("no-on-link-interface")?;
        #[cfg(target_os = "linux")]
        let neighbor_deadline = Instant::now() + Duration::from_millis(5);
        Ok(self
            .udp_sockets
            .iter()
            .filter(|(_, socket)| socket.supports_host_candidate_sweep())
            .map(|(local, _)| {
                let subnet = SweepSubnet::for_socket(*local, interfaces, sweep_interface_index);
                #[cfg(target_os = "linux")]
                let subnet = subnet.map(|mut subnet| {
                    if let Ok(neighbors) = super::host_neighbors::snapshot_until(
                        subnet.interface_index,
                        neighbor_deadline,
                    ) {
                        subnet.prioritize(&neighbors);
                    }
                    subnet
                });
                (*local, subnet)
            })
            .collect())
    }

    fn sweep_subnets(
        &self,
        hosts: &[SocketAddr],
        prepared: PreparedSubnets,
    ) -> (Vec<SweepSubnet>, Vec<&'static str>) {
        let prepared = match prepared {
            Ok(prepared) => prepared,
            Err(reason) => return (Vec::new(), vec![reason]),
        };
        let mut subnets = Vec::new();
        let mut reasons = Vec::new();
        for local in hosts {
            let Some(socket) = self.udp_sockets.get(local) else {
                reasons.push("no-host-socket");
                continue;
            };
            if !socket.supports_host_candidate_sweep() {
                reasons.push("unsupported-platform");
                continue;
            }
            match prepared.get(local).cloned() {
                Some(Ok(subnet)) => subnets.push(subnet),
                Some(Err(reason)) => reasons.push(reason),
                None => reasons.push("no-host-socket"),
            }
        }
        reasons.sort_unstable();
        reasons.dedup();
        (subnets, reasons)
    }

    fn send_host_probe(&mut self, now: Instant, probe: super::host_sweep::SweepProbe) {
        // Recheck before each emission: a route is no longer safe after its
        // interface/address/mask disappears or changes. No routing fallback is allowed.
        if !self
            .sweep_interfaces
            .owns(now, &probe.subnet, probe.destination)
        {
            self.host_sweep.skip(probe.port, "no-on-link-interface");
            return;
        }
        let Some(socket) = self.udp_sockets.get(&probe.subnet.local) else {
            self.host_sweep.skip(probe.port, "no-host-socket");
            return;
        };
        let (Ok(payload), IpAddr::V4(source)) = (binding_indication(), probe.subnet.local.ip())
        else {
            self.host_sweep.skip(probe.port, "send-error");
            return;
        };
        let destination = std::net::SocketAddrV4::new(probe.destination, probe.port);
        #[cfg(all(target_os = "linux", feature = "runtime-tokio"))]
        let expires = real_send_deadline(
            self.host_scouts.usable_until(&probe.subnet),
            probe.expires,
            self.sweep_interfaces.usable_until(),
            Instant::now(),
        );
        let result = self.inner.host_sweep_control.while_allowed(
            self.host_sweep.generation(),
            self.host_sweep.remote_ufrag(),
            probe.port,
            || -> std::io::Result<usize> {
                #[cfg(all(target_os = "linux", feature = "runtime-tokio"))]
                return super::host_scout::send_real(expires, || {
                    socket.try_send_on_interface(
                        &payload,
                        source,
                        probe.subnet.interface_index,
                        destination,
                    )
                });
                #[cfg(not(all(target_os = "linux", feature = "runtime-tokio")))]
                Err(std::io::ErrorKind::Unsupported.into())
            },
        );
        match result {
            Some(Ok(sent)) if sent == payload.len() => {
                self.host_sweep
                    .record_result_at(probe.port, true, Instant::now())
            }
            Some(Err(error)) if error.kind() == std::io::ErrorKind::WouldBlock => {
                self.host_sweep.record_result(probe.port, false)
            }
            Some(Err(error)) if error.kind() == std::io::ErrorKind::Unsupported => {
                self.host_sweep.skip(probe.port, "unsupported-platform")
            }
            Some(_) => self.host_sweep.skip(probe.port, "send-error"),
            None => {
                let ufrag = self.host_sweep.remote_ufrag().to_owned();
                self.host_sweep
                    .cancel(self.host_sweep.generation(), &ufrag, probe.port);
            }
        }
    }

    async fn handle_write(&mut self, msg: TaggedBytesMut) -> Result<usize> {
        if let Some(old) = self
            .handoffs
            .iter_mut()
            .find(|old| old.path == msg.transport)
        {
            return old.send(msg).await;
        }
        if msg.transport.transport_protocol == TransportProtocol::TCP {
            self.tcp_transport.write(&msg).await
        } else if msg.transport.peer_addr.port() == MDNS_PORT {
            if let Some(socket) = &self.mdns_socket {
                Ok(socket
                    .send_to(&msg.message, msg.transport.peer_addr)
                    .await?)
            } else {
                trace!(
                    "None mDNS socket, drop the packet to {:?} from {:?}",
                    msg.transport.peer_addr, msg.transport.local_addr
                );
                Err(Error::Other("no mDNS socket for outgoing packet".into()))
            }
        } else if self
            .turn_relayer
            .contains_local_addr(msg.transport.local_addr)
        {
            let n = msg.message.len();
            self.turn_relayer.handle_write(msg)?;
            Ok(n)
        } else if let Some(udp_socket) = self.udp_sockets.get(&msg.transport.local_addr) {
            Ok(udp_socket
                .send_to(&msg.message, msg.transport.peer_addr)
                .await?)
        } else {
            warn!(
                "None tcp/udp socket, drop the packet to {:?} from {:?} for {:?}",
                msg.transport.peer_addr, msg.transport.local_addr, msg.transport.transport_protocol
            );
            Err(Error::Other("no socket for outgoing packet".into()))
        }
    }

    /// Split a (possibly GRO-coalesced) UDP receive buffer into individual datagrams
    /// and feed each to [`handle_read`](Self::handle_read).
    ///
    /// `buf[..n]` holds one or more datagrams of `stride` bytes each (the last may be
    /// shorter). When `stride == n` (no GRO, or a lone datagram) this delivers exactly
    /// one datagram — identical to the pre-GRO behavior. A zero-length datagram
    /// (`n == 0`) is dropped (the loop never runs); empty UDP datagrams carry no
    /// STUN/DTLS/SCTP payload, so this is harmless.
    async fn deliver_udp_batch(
        &mut self,
        buf: &[u8],
        n: usize,
        stride: usize,
        local_addr: SocketAddr,
        peer_addr: SocketAddr,
    ) {
        let step = stride.max(1);
        let mut off = 0;
        while off < n {
            let end = (off + step).min(n);
            if let Err(err) = self
                .handle_read(TaggedBytesMut {
                    now: Instant::now(),
                    transport: TransportContext {
                        local_addr,
                        peer_addr,
                        ecn: None,
                        transport_protocol: TransportProtocol::UDP,
                    },
                    message: BytesMut::from(&buf[off..end]),
                })
                .await
            {
                error!("handle_read error: {}", err);
            }
            off = end;
        }
    }

    async fn handle_read(&mut self, msg: TaggedBytesMut) -> Result<()> {
        if let Some(old) = self
            .handoffs
            .iter_mut()
            .find(|old| old.local == msg.transport.local_addr)
        {
            if let Some(packet) = old.receive(msg) {
                self.inner.core.lock().await.handle_read(packet)?;
            }
        } else if self.turn_relayer.is_turn_message(&msg) {
            self.turn_relayer.handle_read(msg)?;
        } else if self.stun_gatherer.is_stun_message(&msg) {
            self.stun_gatherer.handle_read(msg)?;
        } else {
            let mut core = self.inner.core.lock().await;
            core.handle_read(msg)?;
        }

        Ok(())
    }

    async fn handle_stun_gather_event(&mut self, event: RTCStunGatherEventOut) {
        match event {
            RTCStunGatherEventOut::LocalIceCandidate(candidate) => {
                trace!("LocalIceCandidate {:?}", candidate);
                let mut core = self.inner.core.lock().await;
                if core.ice_generation() == self.gather_generation
                    && let Err(err) = core.add_local_candidate(candidate)
                {
                    error!("Failed to add local candidate: {}", err);
                }
            }
            RTCStunGatherEventOut::StunGatheringComplete => {
                self.stun_gathering_complete = true;
                self.finish_gathering_if_ready().await;
            }
        }
    }

    async fn handle_turn_relay_event(&mut self, event: RTCTurnRelayEventOut) {
        match event {
            RTCTurnRelayEventOut::LocalIceCandidate(candidate) => {
                trace!("LocalRelayCandidate {:?}", candidate);
                let mut core = self.inner.core.lock().await;
                if core.ice_generation() == self.gather_generation
                    && let Err(err) = core.add_local_candidate(candidate)
                {
                    error!("Failed to add relay local candidate: {}", err);
                }
            }
            RTCTurnRelayEventOut::TurnGatheringComplete => {
                self.turn_gathering_complete = true;
                self.finish_gathering_if_ready().await;
            }
        }
    }

    async fn finish_gathering_if_ready(&mut self) {
        if self.ice_gathering_active && self.stun_gathering_complete && self.turn_gathering_complete
        {
            self.ice_gathering_active = false;
            let end_of_candidates = RTCIceCandidateInit::default();
            let mut core = self.inner.core.lock().await;
            if core.ice_generation() == self.gather_generation
                && let Err(err) = core.add_local_candidate(end_of_candidates)
            {
                error!("Failed to add end_of_candidates: {}", err);
            }
        }
    }

    async fn handle_rtc_event(&mut self, event: RTCPeerConnectionEvent) {
        match event {
            RTCPeerConnectionEvent::OnNegotiationNeededEvent => {
                self.inner.handler.on_negotiation_needed().await;
            }
            RTCPeerConnectionEvent::OnIceCandidateEvent(evt) => {
                self.inner.handler.on_ice_candidate(evt).await;
            }
            RTCPeerConnectionEvent::OnIceCandidateErrorEvent(evt) => {
                self.inner.handler.on_ice_candidate_error(evt).await;
            }
            RTCPeerConnectionEvent::OnSignalingStateChangeEvent(state) => {
                self.inner.handler.on_signaling_state_change(state).await;
            }
            RTCPeerConnectionEvent::OnIceConnectionStateChangeEvent(state) => {
                self.inner
                    .handler
                    .on_ice_connection_state_change(state)
                    .await;
            }
            RTCPeerConnectionEvent::OnIceGatheringStateChangeEvent(state) => {
                self.inner
                    .handler
                    .on_ice_gathering_state_change(state)
                    .await;
            }
            RTCPeerConnectionEvent::OnConnectionStateChangeEvent(state) => {
                self.inner.handler.on_connection_state_change(state).await;
            }
            RTCPeerConnectionEvent::OnDataChannel(evt) => {
                let channel_id = match evt {
                    RTCDataChannelEvent::OnOpen(id) => id,
                    RTCDataChannelEvent::OnError(id) => id,
                    RTCDataChannelEvent::OnClosing(id) => id,
                    RTCDataChannelEvent::OnClose(id) => id,
                    RTCDataChannelEvent::OnBufferedAmountLow(id) => id,
                    RTCDataChannelEvent::OnBufferedAmountHigh(id) => id,
                };

                if let RTCDataChannelEvent::OnOpen(_) = &evt {
                    let data_channel_exist = {
                        let mut core = self.inner.core.lock().await;
                        core.data_channel(channel_id).is_some()
                    };

                    if data_channel_exist {
                        let (evt_tx, evt_rx) = channel(DATA_CHANNEL_EVENT_CHANNEL_CAPACITY);

                        let should_announce = {
                            let mut data_channels = self.inner.data_channel_events_tx.lock().await;
                            insert_data_channel_event_sender(&mut data_channels, channel_id, evt_tx)
                        };

                        if should_announce {
                            let data_channel = Arc::new(DataChannelImpl::new(
                                channel_id,
                                self.inner.clone(),
                                evt_rx,
                            ));
                            self.inner.handler.on_data_channel(data_channel).await;
                        }
                    }
                }

                let data_channels = self.inner.data_channel_events_tx.lock().await;
                if let Some(evt_tx) = data_channels.get(&channel_id) {
                    let result = match evt {
                        RTCDataChannelEvent::OnOpen(_) => evt_tx.try_send(DataChannelEvent::OnOpen),
                        RTCDataChannelEvent::OnError(_) => {
                            evt_tx.try_send(DataChannelEvent::OnError)
                        }
                        RTCDataChannelEvent::OnClosing(_) => {
                            evt_tx.try_send(DataChannelEvent::OnClosing)
                        }
                        RTCDataChannelEvent::OnClose(_) => {
                            evt_tx.try_send(DataChannelEvent::OnClose)
                        }
                        RTCDataChannelEvent::OnBufferedAmountLow(_) => {
                            evt_tx.try_send(DataChannelEvent::OnBufferedAmountLow)
                        }
                        RTCDataChannelEvent::OnBufferedAmountHigh(_) => {
                            evt_tx.try_send(DataChannelEvent::OnBufferedAmountHigh)
                        }
                    };
                    if let Err(err) = result {
                        log_queue_failure("state", channel_id, err);
                    }
                } else {
                    error!(
                        "Failed to get data_channel: {} for RTCDataChannelEvent",
                        channel_id
                    );
                }
            }
            RTCPeerConnectionEvent::OnTrack(evt) => {
                let track_id = match &evt {
                    RTCTrackEvent::OnOpen(init) => &init.track_id,
                    RTCTrackEvent::OnError(id) => id,
                    RTCTrackEvent::OnClosing(id) => id,
                    RTCTrackEvent::OnClose(id) => id,
                };

                let mut pending_on_track = None;

                if let RTCTrackEvent::OnOpen(init) = &evt {
                    let (id, track) = {
                        let mut core = self.inner.core.lock().await;
                        (
                            init.receiver_id.into(),
                            core.rtp_receiver(init.receiver_id).map(|receiver| {
                                let track = receiver.track();
                                MediaStreamTrack::new(
                                    track.stream_id().clone(),
                                    track.track_id().clone(),
                                    track.label().clone(),
                                    track.kind(),
                                    vec![],
                                )
                            }),
                        )
                    };

                    if let Some(track) = track {
                        // For simulcast, multiple RTCTrackEvent::OnOpen fire for the same
                        // track_id (one per RID as each layer's first RTP packet arrives).
                        // Only create the TrackRemote and call on_track the first time.
                        let already_open = self
                            .inner
                            .track_remote_events_tx
                            .lock()
                            .await
                            .contains_key(track_id);

                        if !already_open {
                            let (evt_tx, evt_rx) = channel(TRACK_REMOTE_EVENT_CHANNEL_CAPACITY);
                            let track_remote: Arc<dyn TrackRemote> =
                                Arc::new(TrackRemoteStaticRTP::new(
                                    track,
                                    init.receiver_id,
                                    self.inner.driver_event_tx.clone(),
                                    evt_rx,
                                ));

                            {
                                let mut rtp_transceivers = self.inner.rtp_transceivers.lock().await;
                                rtp_transceivers.entry(id).or_insert_with(|| {
                                    Arc::new(RtpTransceiverImpl::new(id, Arc::clone(&self.inner)))
                                });

                                let rtp_transceiver = rtp_transceivers.get(&id).unwrap();

                                let receiver: Arc<dyn RtpReceiver> =
                                    Arc::new(RtpReceiverImpl::new(
                                        id.into(),
                                        Arc::clone(&self.inner),
                                        Arc::clone(&track_remote),
                                    ));
                                rtp_transceiver.set_receiver(Some(receiver)).await;
                            }

                            self.inner
                                .track_remote_events_tx
                                .lock()
                                .await
                                .insert(track_id.clone(), (evt_tx, Arc::clone(&track_remote)));

                            pending_on_track = Some(track_remote);
                        }
                    }
                }

                let track_remote_entry = self
                    .inner
                    .track_remote_events_tx
                    .lock()
                    .await
                    .get(track_id)
                    .map(|(evt_tx, track_remote)| (evt_tx.clone(), Arc::clone(track_remote)));

                if let Some((evt_tx, track_remote)) = track_remote_entry {
                    let (track_id, result) = match evt {
                        RTCTrackEvent::OnOpen(init) => {
                            Self::populate_track_remote_codings(
                                self.inner.clone(),
                                init.receiver_id,
                                init.ssrc,
                                &track_remote,
                            )
                            .await;
                            (
                                init.track_id.clone(),
                                evt_tx.try_send(TrackRemoteEvent::OnOpen(init)),
                            )
                        }
                        RTCTrackEvent::OnError(track_id) => {
                            (track_id, evt_tx.try_send(TrackRemoteEvent::OnError))
                        }
                        RTCTrackEvent::OnClosing(track_id) => {
                            (track_id, evt_tx.try_send(TrackRemoteEvent::OnEnding))
                        }
                        RTCTrackEvent::OnClose(track_id) => {
                            (track_id, evt_tx.try_send(TrackRemoteEvent::OnEnded))
                        }
                    };
                    if let Err(err) = result {
                        error!(
                            "Failed to send RTCTrackEvent to track remote {}: {:?}",
                            track_id, err
                        );
                    }
                } else {
                    error!("Failed to get track_remote: {} for RTCTrackEvent", track_id);
                }

                if let Some(track_remote) = pending_on_track {
                    self.inner.handler.on_track(track_remote).await;
                }
            }
        }
    }

    async fn handle_rtc_message(&mut self, message: RTCMessage) {
        match message {
            RTCMessage::DataChannelMessage(channel_id, dc_message) => {
                let data_channels = self.inner.data_channel_events_tx.lock().await;
                if let Some(evt_tx) = data_channels.get(&channel_id) {
                    if let Err(err) = evt_tx.try_send(DataChannelEvent::OnMessage(dc_message)) {
                        log_queue_failure("message", channel_id, err);
                    }
                } else {
                    error!(
                        "Failed to get data_channel: {} for DataChannelMessage",
                        channel_id
                    );
                }
            }
            RTCMessage::RtpPacket(track_id, packet) => {
                let track_remotes = self.inner.track_remote_events_tx.lock().await;
                if let Some(evt_tx) = track_remotes.get(&track_id) {
                    if let Err(err) = evt_tx.0.try_send(TrackRemoteEvent::OnRtpPacket(packet)) {
                        error!(
                            "Failed to send RtpPacket to track remote {}: {:?}",
                            track_id, err
                        );
                    }
                } else {
                    error!("Failed to get track_remote: {} for RtpPacket", track_id);
                }
            }
            RTCMessage::RtcpPacket(track_id, packets) => {
                // RTCP about a *received* track goes to its TrackRemote; RTCP about a *sent*
                // track (feedback from the remote — RR/PLI/FIR — tagged with the sender's
                // track id) goes to its TrackLocal.
                let remote_tx = self
                    .inner
                    .track_remote_events_tx
                    .lock()
                    .await
                    .get(&track_id)
                    .map(|(evt_tx, _)| evt_tx.clone());
                if let Some(evt_tx) = remote_tx {
                    if let Err(err) = evt_tx.try_send(TrackRemoteEvent::OnRtcpPacket(packets)) {
                        error!(
                            "Failed to send RtcpPacket to track remote {}: {:?}",
                            track_id, err
                        );
                    }
                    return;
                }

                let local_tx = self
                    .inner
                    .track_local_events_tx
                    .lock()
                    .await
                    .get(&track_id)
                    .cloned();
                if let Some(evt_tx) = local_tx {
                    if let Err(err) = evt_tx.try_send(TrackLocalEvent::OnRtcpPacket(packets)) {
                        error!(
                            "Failed to send RtcpPacket to track local {}: {:?}",
                            track_id, err
                        );
                    }
                } else {
                    error!("Failed to route RtcpPacket: no track for {}", track_id);
                }
            }
        }
    }

    async fn start_host_sweep(
        &mut self,
        generation: u64,
        credentials: SweepCredentials,
        port: u16,
    ) {
        let core = self.inner.core.lock().await;
        if self.inner.host_candidate_sweep
            && credentials.matches(core.remote_ice_credentials())
            && self
                .inner
                .host_sweep_control
                .generation_allowed(generation, credentials.ufrag())
        {
            let (ufrag, password) = core.remote_ice_credentials();
            self.host_sweep.sync_credentials(ufrag, password);
            let now = Instant::now();
            #[cfg(all(target_os = "linux", feature = "runtime-tokio"))]
            if self.host_sweep.all_plans_expired(now) {
                self.inner.host_sweep_control.retire_baseline();
            }
            self.host_sweep
                .start(generation, credentials.ufrag().into(), port, now);
        }
    }

    fn note_sweep_skip(&mut self, generation: u64, reason: &'static str) {
        if generation == self.host_sweep.generation() {
            self.host_sweep.note_skip(reason);
        }
    }

    fn duplicate_gather(&self, generation: u64) -> bool {
        generation == self.gather_generation
            && self
                .pending_ice_configuration
                .as_ref()
                .is_none_or(|(servers, policy)| {
                    *servers == self.ice_servers && *policy == self.ice_gather_policy
                })
    }

    async fn prepare_gather(&mut self, generation: u64) {
        self.gather_id += 1;
        self.gather_generation = generation;
        if let Some((ice_servers, ice_transport_policy)) = self.pending_ice_configuration.take() {
            self.stun_gatherer
                .update_configuration(ice_servers.clone(), ice_transport_policy);
            self.turn_relayer
                .update_configuration(ice_servers.clone(), ice_transport_policy);
            // Also retain it: a later rebind rebuilds the gatherers from these fields,
            // and rebuilding from the construction-time configuration would silently
            // undo every `set_configuration` since.
            self.ice_servers = ice_servers;
            self.ice_gather_policy = ice_transport_policy;
        }

        self.ice_gathering_active = true;
        self.stun_gathering_complete = false;
        self.turn_gathering_complete = false;

        // Gather TCP candidates
        let ice_gather_policy = {
            let core = self.inner.core.lock().await;
            core.get_configuration().ice_transport_policy()
        };

        if ice_gather_policy != RTCIceTransportPolicy::Relay {
            let candidates = self.tcp_transport.gather_candidates();
            let mut core = self.inner.core.lock().await;
            for candidate_init in candidates {
                trace!("TCP LocalIceCandidate {:?}", candidate_init);
                if let Err(err) = core.add_local_candidate(candidate_init) {
                    error!("Failed to add TCP local candidate: {}", err);
                }
            }
        }
    }

    async fn gather(stun: &mut RTCStunGatherer, turn: &mut RTCTurnRelayer) {
        if stun.state() != RTCIceGatheringState::Gathering
            && let Err(err) = stun.gather().await
        {
            error!("Failed to gather ice gathering: {}", err);
        }
        if turn.state() != RTCIceGatheringState::Gathering
            && let Err(err) = turn.gather().await
        {
            error!("Failed to gather relay candidates: {}", err);
        }
    }

    pub(super) async fn handle_driver_event(&mut self, evt: PeerConnectionDriverEvent) -> bool {
        match evt {
            PeerConnectionDriverEvent::StartHostSweep {
                generation,
                credentials,
                port,
            } => self.start_host_sweep(generation, credentials, port).await,
            PeerConnectionDriverEvent::CancelHostSweep {
                generation,
                remote_ufrag,
                port,
            } => {
                self.host_sweep.cancel(generation, &remote_ufrag, port);
            }
            PeerConnectionDriverEvent::HostSweepSkipped { generation, reason } => {
                self.note_sweep_skip(generation, reason);
            }
            PeerConnectionDriverEvent::SenderRtp(sender_id, packet) => {
                let mut core = self.inner.core.lock().await;
                if let Some(mut sender) = core.rtp_sender(sender_id) {
                    if let Err(err) = sender.write_rtp(packet) {
                        error!("Failed to send RTP: {}", err);
                    }
                } else {
                    error!(
                        "Failed to send RTP due to unknown sender id {:?}",
                        sender_id
                    );
                }
            }
            PeerConnectionDriverEvent::SenderRtcp(sender_id, rtcp_packets) => {
                let mut core = self.inner.core.lock().await;
                if let Some(mut sender) = core.rtp_sender(sender_id) {
                    if let Err(err) = sender.write_rtcp(rtcp_packets) {
                        error!("Failed to send RTCP: {}", err);
                    }
                } else {
                    error!(
                        "Failed to send RTCP feedback due to unknown sender id {:?}",
                        sender_id
                    );
                }
            }
            PeerConnectionDriverEvent::ReceiverRtcp(receiver_id, rtcp_packets) => {
                let mut core = self.inner.core.lock().await;
                if let Some(mut receiver) = core.rtp_receiver(receiver_id) {
                    if let Err(err) = receiver.write_rtcp(rtcp_packets) {
                        error!("Failed to send RTCP feedback: {}", err);
                    }
                } else {
                    error!(
                        "Failed to send RTCP feedback due to unknown receiver id {:?}",
                        receiver_id
                    );
                }
            }
            PeerConnectionDriverEvent::WriteNotify => {
                // Coalesced write-flush poke: wake up so the next loop iteration's
                // poll_writes drains the core. The `write_pending` gate (cleared at
                // the start of each write phase) ensures a burst of sends enqueues at
                // most one of these.
            }
            PeerConnectionDriverEvent::UpdateIceConfiguration {
                ice_servers,
                ice_transport_policy,
            } => {
                // Keep the active gathering/allocation intact. The new configuration
                // takes effect when the next gathering phase starts.
                self.pending_ice_configuration = Some((ice_servers, ice_transport_policy));
            }
            PeerConnectionDriverEvent::IceGathering(generation) => {
                self.prepare_gather(generation).await;
                Self::gather(&mut self.stun_gatherer, &mut self.turn_relayer).await;
            }
            PeerConnectionDriverEvent::RemoteIceTcpPassiveCandidate(candidate) => {
                RTCTcpTransport::connect(
                    &candidate,
                    self.inner.runtime.clone(),
                    self.inner.driver_event_tx.clone(),
                );
            }
            PeerConnectionDriverEvent::IncomingTcpStream(four_tuple, stream) => {
                trace!("TCP stream connection established: {:?}", four_tuple);
                self.tcp_transport.register_stream(four_tuple, stream);
            }
            PeerConnectionDriverEvent::Close => {
                self.host_sweep.clear("closed");
                #[cfg(all(target_os = "linux", feature = "runtime-tokio"))]
                self.host_scouts.close();
                self.report_host_sweep().await;
                self.close_allocations();
                return true;
            }
        }

        false
    }

    async fn populate_track_remote_codings(
        inner: Arc<PeerConnectionRef<I>>,
        receiver_id: RTCRtpReceiverId,
        ssrc: u32,
        track_remote: &Arc<dyn TrackRemote>,
    ) {
        let codings = {
            let mut core = inner.core.lock().await;
            core.rtp_receiver(receiver_id).map(|receiver| {
                receiver
                    .track()
                    .codings()
                    .iter()
                    .filter(|coding| {
                        coding
                            .rtp_coding_parameters
                            .ssrc
                            .is_some_and(|coding_ssrc| coding_ssrc == ssrc)
                    })
                    .cloned()
                    .collect::<Vec<_>>()
            })
        };

        let Some(codings) = codings else {
            return;
        };
        let mut existing_ssrcs = track_remote.ssrcs().await;
        for coding in codings {
            if let Some(coding_ssrc) = coding.rtp_coding_parameters.ssrc
                && !existing_ssrcs.contains(&coding_ssrc)
            {
                track_remote.add_coding(coding).await;
                existing_ssrcs.push(coding_ssrc);
            }
        }
    }

    async fn drain_core_writes(inner: Arc<PeerConnectionRef<I>>) -> Vec<TaggedBytesMut> {
        let mut writes = Vec::new();
        let mut core = inner.core.lock().await;
        while let Some(msg) = core.poll_write() {
            writes.push(msg);
        }
        writes
    }

    async fn drain_core_events(inner: Arc<PeerConnectionRef<I>>) -> Vec<RTCPeerConnectionEvent> {
        let mut events = Vec::new();
        let mut core = inner.core.lock().await;
        while let Some(event) = core.poll_event() {
            events.push(event);
        }
        events
    }

    async fn drain_core_reads(inner: Arc<PeerConnectionRef<I>>) -> Vec<RTCMessage> {
        let mut messages = Vec::new();
        let mut core = inner.core.lock().await;
        while let Some(message) = core.poll_read() {
            messages.push(message);
        }
        messages
    }

    async fn poll_writes(&mut self) -> Result<()> {
        // Clear the coalescing write-flush gate BEFORE draining. 1.c drains the core
        // unconditionally, so clearing here can never strand data: a send that set the
        // flag is either already enqueued (drained below) or enqueues a fresh
        // `WriteNotify` for the next wake.
        self.inner.write_pending.store(false, Ordering::Release);

        // 1.a stun_gatherer poll_write()
        while let Some(msg) = self.stun_gatherer.poll_write() {
            let four_tuple: FourTuple = FourTuple::from(&msg.transport);
            if let Err(err) = self.handle_write(msg).await {
                error!(
                    "Failed to write packet to {:?} from {:?}: {}",
                    four_tuple.peer_addr, four_tuple.local_addr, err
                );
                if let Err(err) = self
                    .stun_gatherer
                    .handle_event(RTCStunGatherEventIn::SocketWriteFailure(four_tuple))
                {
                    error!(
                        "Failed to handle event in stun_gatherer to {:?} from {:?}: {}",
                        four_tuple.peer_addr, four_tuple.local_addr, err
                    );
                }
            }
        }

        // 1.b and 1.d turn_relayer poll_write() - on both sides of the core, because the
        // TURN client both makes traffic of its own and carries the core's. Its own
        // (allocations, permissions, refreshes, retransmits) leaves first, so no core send
        // awaiting a full socket holds it; the core's relayed writes, which 1.c hands it,
        // leave after, in the same drain.
        self.drain_turn_relayer_writes().await;

        // 1.c peer_connection poll_write() - Send all outgoing packets, coalescing
        // consecutive same-destination datagrams into single UDP GSO syscalls.
        let writes = Self::drain_core_writes(self.inner.clone()).await;
        self.flush_writes(writes).await;

        // 1.d turn_relayer poll_write() - the core's relayed writes (see 1.b).
        self.drain_turn_relayer_writes().await;

        Ok(())
    }

    /// Send everything the TURN client holds (1.b and 1.d).
    async fn drain_turn_relayer_writes(&mut self) {
        while let Some(msg) = self.turn_relayer.poll_write() {
            let four_tuple: FourTuple = FourTuple::from(&msg.transport);
            if let Err(err) = self.handle_write(msg).await {
                error!(
                    "Failed to write packet to {:?} from {:?}: {}",
                    four_tuple.peer_addr, four_tuple.local_addr, err
                );
                if let Err(err) = self
                    .turn_relayer
                    .handle_event(RTCTurnRelayEventIn::SocketWriteFailure(four_tuple))
                {
                    error!(
                        "Failed to handle event in turn_relayer to {:?} from {:?}: {}",
                        four_tuple.peer_addr, four_tuple.local_addr, err
                    );
                }
            }
        }
    }

    /// Send a drained batch of outgoing packets, coalescing maximal runs of
    /// consecutive datagrams sharing the same UDP `(local_addr, peer_addr, ecn)`
    /// into a single `UDP_SEGMENT` (GSO) syscall.
    ///
    /// During a bulk transfer the ICE handler stamps every non-STUN packet with the
    /// one selected candidate pair, so these runs are long and homogeneous (each an
    /// MTU-sized DTLS record → equal-size datagram) — the ideal GSO case. A run is
    /// extended while the next datagram has the same 4-tuple and is exactly
    /// `segment_size` bytes (a shorter datagram can only be the run's final segment,
    /// a larger one starts a fresh run), capped by the socket's GSO segment limit and
    /// [`max_gso_batch_bytes`] for the peer. Everything the GSO path can't own — TCP, mDNS,
    /// TURN-relayed, or datagrams for an unknown socket — falls back to the
    /// per-packet [`handle_write`](Self::handle_write) path unchanged.
    async fn flush_writes(&mut self, mut writes: Vec<TaggedBytesMut>) {
        // Borrow the reusable concat buffer out of `self` so the sends below don't
        // hold a `&self` borrow across `.await`.
        let mut scratch = std::mem::take(&mut self.gso_scratch);
        let n = writes.len();
        let mut i = 0;
        while i < n {
            let tp = writes[i].transport;
            let seg = writes[i].message.len();

            // Only plain UDP datagrams routed to one of our sockets are GSO-eligible.
            let plain_udp = tp.transport_protocol == TransportProtocol::UDP
                && tp.peer_addr.port() != MDNS_PORT
                && !self.turn_relayer.contains_local_addr(tp.local_addr)
                && self.udp_sockets.contains_key(&tp.local_addr);
            if !plain_udp {
                // TCP / mDNS / TURN-relayed / unknown-socket: owned per-packet path.
                // Move the message out (writes[i] is never read again) rather than
                // cloning it — this runs for every packet on a TURN-relayed connection,
                // so a per-packet deep copy here would be a real cost.
                let msg = TaggedBytesMut {
                    now: writes[i].now,
                    transport: writes[i].transport,
                    message: std::mem::take(&mut writes[i].message),
                };
                let four_tuple: FourTuple = FourTuple::from(&msg.transport);
                if let Err(err) = self.handle_write(msg).await {
                    error!(
                        "Failed to write packet to {:?} from {:?}: {}",
                        four_tuple.peer_addr, four_tuple.local_addr, err
                    );
                }
                i += 1;
                continue;
            }

            let socket = self.udp_sockets.get(&tp.local_addr).unwrap().clone();
            let ecn = tp.ecn.map(|e| e as u8);

            // Max datagrams the kernel accepts in one GSO `sendmsg` for this socket
            // (1 = GSO unavailable / empty first datagram → no batching).
            let max_seg = if seg > 0 {
                socket.max_gso_segments().min(MAX_GSO_SEGMENTS)
            } else {
                1
            };

            // Grow the GSO run [i, end) while the 4-tuple matches and the size rule holds.
            let mut end = i + 1;
            if max_seg > 1 {
                let max_bytes = max_gso_batch_bytes(tp.peer_addr);
                let mut total = seg;
                while (end - i) < max_seg && end < n {
                    let w_tp = writes[end].transport;
                    // Same 4-tuple (local, peer) already implies non-mDNS and
                    // non-TURN-relayed here (tp passed the plain_udp gate), so those two
                    // checks are not repeated; protocol/ecn still must match.
                    if w_tp.transport_protocol != TransportProtocol::UDP
                        || w_tp.peer_addr != tp.peer_addr
                        || w_tp.local_addr != tp.local_addr
                        || w_tp.ecn.map(|e| e as u8) != ecn
                    {
                        break;
                    }
                    let wl = writes[end].message.len();
                    // A larger datagram cannot be a GSO segment — it starts the next run.
                    if wl == 0 || wl > seg || total + wl > max_bytes {
                        break;
                    }
                    total += wl;
                    end += 1;
                    // A shorter datagram is only valid as the run's final segment.
                    if wl < seg {
                        break;
                    }
                }
            }

            // GSO only when the run is both worth it and physically batchable. Clamp the
            // threshold to `max_seg` so a socket with a small GSO limit (< MIN_GSO_RUN)
            // still batches rather than degrading to all-singleton sends.
            if max_seg > 1 && end - i >= MIN_GSO_RUN.min(max_seg) {
                // Large run: one GSO sendmsg beats end-i individual send_to syscalls.
                scratch.clear();
                for w in &writes[i..end] {
                    scratch.extend_from_slice(&w.message);
                }
                if let Err(err) = send_datagrams(&*socket, &scratch, seg, tp.peer_addr, ecn).await {
                    error!(
                        "Failed to GSO-send {} datagrams to {:?} from {:?}: {}",
                        end - i,
                        tp.peer_addr,
                        tp.local_addr,
                        err
                    );
                }
            } else {
                // Small run (or singleton): individual send_to is cheaper than the GSO
                // setup. (ECN is carried only on the GSO run path; inert today since the
                // rtc core always emits ecn: None.)
                for w in &writes[i..end] {
                    if let Err(err) =
                        send_datagrams(&*socket, &w.message, 0, tp.peer_addr, None).await
                    {
                        error!(
                            "Failed to write packet to {:?} from {:?}: {}",
                            tp.peer_addr, tp.local_addr, err
                        );
                    }
                }
            }
            i = end;
        }

        scratch.clear();
        self.gso_scratch = scratch;
    }

    /// 1–3, then 1 again: writes, events, reads and writes, so a wake ends only after sending the
    /// output its own events and reads produced.
    ///
    /// The loop waits in `select!` only for sockets, timers and driver events, so output still
    /// queued when it gets there waits for whichever of those comes next: on an idle connection,
    /// the ICE agent's next tick, up to 200 ms later. The first write phase sends what woke the
    /// driver (a datagram's replies, a timer's retransmits, the application's writes) before the
    /// events and reads phases run callbacks. Those phases give the components more output: a
    /// TURN permission grant releases held packets (2.b), pumping the core's events can queue
    /// packets (2.c: a completed DTLS handshake queues the SCTP INIT), and relayed input handed to
    /// the core leaves replies (3.a). The closing write phase sends all of it, the core's relayed
    /// writes included (1.c, then 1.d).
    ///
    /// rtc has no query for output the core holds, short of draining it, and pumping its events
    /// (2.c) can queue output even when no event comes out. So there is no readiness flag to
    /// check: draining is the check. What no write phase can reach is work the core has not
    /// processed yet, and relayed input (3.a) is the one thing handed to it after its events are
    /// pumped. The events that input raises (the handshake completing on the last relayed flight)
    /// become output only when 2.c pumps them, so when 3.a fed the core the wake takes one more
    /// round, at most [`MAX_EXTRA_ROUNDS`].
    async fn poll_pass(&mut self) -> Result<()> {
        self.poll_writes().await?;
        let mut rounds = 0;
        loop {
            self.poll_events().await;
            let core_was_fed = self.poll_reads().await?;
            self.poll_writes().await?;
            if !core_was_fed || rounds == MAX_EXTRA_ROUNDS {
                return Ok(());
            }
            rounds += 1;
        }
    }

    async fn poll_events(&mut self) {
        // 2.a stun_gatherer poll_event()
        while let Some(event) = self.stun_gatherer.poll_event() {
            self.handle_stun_gather_event(event).await;
        }

        // 2.b turn_relayer poll_event()
        while let Some(event) = self.turn_relayer.poll_event() {
            self.handle_turn_relay_event(event).await;
        }

        // 2.c peer_connection poll_event() - Process all events
        for event in Self::drain_core_events(self.inner.clone()).await {
            self.handle_rtc_event(event).await;
        }
    }

    /// Returns whether the core was handed relayed input, which can leave it holding replies.
    async fn poll_reads(&mut self) -> Result<bool> {
        // 3.a turn_relayer poll_read() - deliver decapsulated relay data,
        // but no need for stun_gatherer poll_read()
        let mut turn_messages = Vec::new();
        while let Some(message) = self.turn_relayer.poll_read() {
            turn_messages.push(message);
        }
        let core_was_fed = !turn_messages.is_empty();
        if core_was_fed {
            let mut core = self.inner.core.lock().await;
            for message in turn_messages {
                core.handle_read(message)?;
            }
        }

        // 3.b peer_connection poll_read() - Process incoming messages
        for message in Self::drain_core_reads(self.inner.clone()).await {
            self.handle_rtc_message(message).await;
        }

        Ok(core_was_fed)
    }

    async fn poll_timeout(&mut self) -> Instant {
        let core_timeout = {
            let mut core = self.inner.core.lock().await;
            core.poll_timeout()
        };
        let stun_timeout = self.stun_gatherer.poll_timeout();
        let turn_timeout = self.turn_relayer.poll_timeout();

        [
            core_timeout,
            stun_timeout,
            turn_timeout,
            self.handoffs.iter().map(|old| old.until).min(),
            self.host_sweep.deadline(),
            #[cfg(all(target_os = "linux", feature = "runtime-tokio"))]
            self.host_scouts.deadline(),
        ]
        .into_iter()
        .flatten()
        .min()
        .unwrap_or_else(|| Instant::now() + DEFAULT_TIMEOUT_DURATION)
    }

    async fn handle_timeout(&mut self, now: Instant) -> Result<()> {
        self.stun_gatherer.handle_timeout(now)?;
        self.turn_relayer.handle_timeout(now)?;
        let mut core = self.inner.core.lock().await;
        core.handle_timeout(now)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::channel;

    #[test]
    fn insert_data_channel_event_sender_replaces_closed_sender() {
        let mut map: HashMap<RTCDataChannelId, Sender<DataChannelEvent>> = HashMap::new();
        let channel_id = 0;

        let (old_tx, old_rx) = channel::<DataChannelEvent>(1);
        drop(old_rx);
        map.insert(channel_id, old_tx);

        let (new_tx, _new_rx) = channel::<DataChannelEvent>(1);
        let should_announce = insert_data_channel_event_sender(&mut map, channel_id, new_tx);
        // Before the fix this returns false (Occupied check refuses);
        // after the fix it returns true (closed sender is replaced).
        assert!(should_announce);

        let sender = map.get(&channel_id).cloned().unwrap();
        assert!(!sender.is_closed());
    }

    #[test]
    fn insert_data_channel_event_sender_skips_live_sender() {
        let mut map: HashMap<RTCDataChannelId, Sender<DataChannelEvent>> = HashMap::new();
        let channel_id = 0;

        let (live_tx, _live_rx) = channel::<DataChannelEvent>(1);
        map.insert(channel_id, live_tx);

        let (new_tx, _new_rx) = channel::<DataChannelEvent>(1);
        let should_announce = insert_data_channel_event_sender(&mut map, channel_id, new_tx);
        assert!(!should_announce);

        let sender = map.get(&channel_id).cloned().unwrap();
        assert!(!sender.is_closed());
    }
    #[test]
    fn resolve_bind_addrs_keeps_concrete_addresses_and_deduplicates() {
        let resolved =
            resolve_bind_addrs(&["127.0.0.1:4444", "127.0.0.1:4444", "[::1]:0"]).unwrap();

        assert_eq!(
            resolved,
            vec![
                BindAddr {
                    addr: "127.0.0.1:4444".parse().unwrap(),
                    enumerated: false,
                },
                BindAddr {
                    addr: "[::1]:0".parse().unwrap(),
                    enumerated: false,
                },
            ],
            "a configured address is bound as configured — loopback included"
        );
    }

    #[test]
    fn resolve_bind_addrs_reports_an_unresolvable_address() {
        assert!(resolve_bind_addrs(&["not a socket address"]).is_err());
    }

    /// A wildcard never reaches `bind()` as a wildcard while the host has a usable interface —
    /// that is the whole point of the expansion (webrtc#874). What the addresses *are* depends on
    /// the machine, so this asserts the properties that must hold on any of them.
    #[test]
    fn resolve_bind_addrs_expands_a_wildcard_into_interface_addresses() {
        let resolved = resolve_bind_addrs(&["0.0.0.0:5555"]).unwrap();
        assert!(!resolved.is_empty(), "always at least the wildcard itself");

        if resolved.len() == 1 && resolved[0].addr.ip().is_unspecified() {
            // A host with no usable IPv4 interface: the wildcard is kept so the bind still
            // succeeds, and it is *not* marked enumerated — failing to bind it is fatal.
            assert!(!resolved[0].enumerated);
            return;
        }

        for bind in &resolved {
            assert!(bind.enumerated);
            assert_eq!(
                bind.addr.port(),
                5555,
                "the configured port is carried over"
            );
            assert!(bind.addr.is_ipv4(), "IPv4 wildcard expands to IPv4 only");
            assert!(!bind.addr.ip().is_loopback());
            assert!(!bind.addr.ip().is_unspecified());
            assert!(!is_link_local(&bind.addr.ip()));
        }
    }

    #[test]
    fn expand_wildcard_deduplicates_against_configured_addresses() {
        // Whatever the first entry expands to, the second must not add it again: two sockets on
        // one interface is twice the candidates and twice the STUN traffic for one path.
        let resolved = resolve_bind_addrs(&["0.0.0.0:0", "0.0.0.0:0"]).unwrap();
        let mut unique: Vec<SocketAddr> = resolved.iter().map(|bind| bind.addr).collect();
        let total = unique.len();
        unique.sort();
        unique.dedup();
        assert_eq!(
            unique.len(),
            total,
            "duplicate bind addresses: {resolved:?}"
        );
    }

    /// Deduplication must not be mistaken for "this host has no interface".
    ///
    /// An application that lists one interface explicitly *and* a wildcard expands to a set the
    /// explicit entry already covers. Counting pushes rather than usable interfaces would read
    /// that as an empty expansion and bind the wildcard alongside it — one extra socket, and a
    /// `0.0.0.0` host candidate right next to the real ones.
    #[test]
    fn expand_wildcard_does_not_fall_back_when_deduplicated_away() {
        let expanded = resolve_bind_addrs(&["0.0.0.0:6666"]).unwrap();
        if expanded.iter().any(|bind| bind.addr.ip().is_unspecified()) {
            return; // No usable IPv4 interface on this host; nothing to deduplicate against.
        }

        let configured = expanded[0].addr.to_string();
        let resolved = resolve_bind_addrs(&[configured.as_str(), "0.0.0.0:6666"]).unwrap();

        assert!(
            !resolved.iter().any(|bind| bind.addr.ip().is_unspecified()),
            "the wildcard came back despite every interface being covered: {resolved:?}"
        );
        assert_eq!(
            resolved.len(),
            expanded.len(),
            "listing an interface explicitly must not change what gets bound"
        );
    }

    #[test]
    fn link_local_addresses_are_recognised() {
        assert!(is_link_local(&"169.254.1.2".parse::<IpAddr>().unwrap()));
        assert!(is_link_local(&"fe80::1".parse::<IpAddr>().unwrap()));
        assert!(is_link_local(&"febf::1".parse::<IpAddr>().unwrap()));
        assert!(!is_link_local(&"10.90.24.129".parse::<IpAddr>().unwrap()));
        assert!(!is_link_local(&"169.253.1.2".parse::<IpAddr>().unwrap()));
        assert!(!is_link_local(&"fec0::1".parse::<IpAddr>().unwrap()));
        assert!(!is_link_local(&"2001:db8::1".parse::<IpAddr>().unwrap()));
    }

    /// Records when the connection reaches `Connected`: the driver reports it from the events
    /// phase, in the pass that took the DTLS handshake's completion.
    struct Connected(Arc<std::sync::atomic::AtomicBool>);

    #[async_trait::async_trait]
    impl crate::peer_connection::PeerConnectionEventHandler for Connected {
        async fn on_connection_state_change(
            &self,
            state: rtc::peer_connection::state::RTCPeerConnectionState,
        ) {
            if state == rtc::peer_connection::state::RTCPeerConnectionState::Connected {
                self.0.store(true, Ordering::Release);
            }
        }
    }

    /// Records when ICE reaches `Connected`: the core reports it in the same events phase as the
    /// selected pair, which is when a DTLS client starts its handshake.
    struct IceConnected(Arc<std::sync::atomic::AtomicBool>);

    #[async_trait::async_trait]
    impl crate::peer_connection::PeerConnectionEventHandler for IceConnected {
        async fn on_ice_connection_state_change(
            &self,
            state: rtc::peer_connection::state::RTCIceConnectionState,
        ) {
            if state == rtc::peer_connection::state::RTCIceConnectionState::Connected {
                self.0.store(true, Ordering::Release);
            }
        }
    }

    /// A far end played by a sans-I/O `rtc` core that answers as the DTLS server, so the
    /// driver's core is the DTLS client and opens SCTP (its INIT) when the handshake completes.
    fn dtls_server_peer() -> rtc::peer_connection::RTCPeerConnection {
        let mut settings =
            rtc::peer_connection::configuration::setting_engine::SettingEngine::default();
        settings
            .set_answering_dtls_role(rtc::peer_connection::transport::RTCDtlsRole::Server)
            .unwrap();
        rtc::peer_connection::RTCPeerConnectionBuilder::new()
            .with_setting_engine(settings)
            .build()
            .unwrap()
    }

    /// Drains the far end's events, reporting whether it reached `Connected`. The DTLS server
    /// gets there on the client's Finished, and the flight it writes in answer is the last of
    /// the handshake.
    fn reached_connected(peer: &mut rtc::peer_connection::RTCPeerConnection) -> bool {
        let mut connected = false;
        while let Some(event) = peer.poll_event() {
            connected |= matches!(
                event,
                RTCPeerConnectionEvent::OnConnectionStateChangeEvent(
                    rtc::peer_connection::state::RTCPeerConnectionState::Connected
                )
            );
        }
        connected
    }

    fn candidate(addr: SocketAddr, typ: &str) -> RTCIceCandidateInit {
        RTCIceCandidateInit {
            candidate: format!(
                "candidate:1 1 udp 2130706431 {} {} typ {typ}",
                addr.ip(),
                addr.port()
            ),
            sdp_mid: Some("0".to_owned()),
            sdp_mline_index: Some(0),
            ..Default::default()
        }
    }

    /// The SCTP INIT is output the core gains in the events phase, not from a socket, a timer or
    /// the application: when the DTLS handshake completes, pumping the core's events hands the
    /// completion to its SCTP handler, which queues the INIT. A direct connection must send it
    /// in the pass that took the completion; nothing else would wake the driver to send it
    /// before the next timer.
    mod direct_output {
        use super::*;
        use crate::peer_connection::new_test_peer_connection;
        use crate::runtime::default_runtime;
        use std::net::UdpSocket;
        use std::sync::atomic::AtomicBool;

        #[test]
        fn the_sctp_init_leaves_in_the_pass_that_completes_the_handshake() {
            let rt = default_runtime().unwrap();
            let runtime = rt.clone();
            rt.block_on(Box::pin(async move {
                let (mut inner, _rx) = new_test_peer_connection().await;
                let connected = Arc::new(AtomicBool::new(false));
                Arc::get_mut(&mut inner).unwrap().handler = Arc::new(Connected(connected.clone()));
                let mut driver = PeerConnectionDriver::new(
                    inner,
                    Vec::<SocketAddr>::new(),
                    Vec::new(),
                    MulticastDnsMode::Disabled,
                    Vec::new(),
                    RTCIceTransportPolicy::All,
                    false,
                );

                let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
                let local = socket.local_addr().unwrap();
                driver
                    .udp_sockets
                    .insert(local, runtime.wrap_udp_socket(socket).unwrap());
                let far_socket = UdpSocket::bind("127.0.0.1:0").unwrap();
                let far = far_socket.local_addr().unwrap();
                far_socket.set_nonblocking(true).unwrap();

                let mut peer = dtls_server_peer();
                {
                    let mut core = driver.inner.core.lock().await;
                    core.create_data_channel("app", None).unwrap();
                    core.add_local_candidate(candidate(local, "host")).unwrap();
                    let offer = core.create_offer(None).unwrap();
                    core.set_local_description(offer.clone()).unwrap();
                    peer.set_remote_description(offer).unwrap();
                    peer.add_local_candidate(candidate(far, "host")).unwrap();
                    let answer = peer.create_answer(None).unwrap();
                    peer.set_local_description(answer.clone()).unwrap();
                    core.set_remote_description(answer).unwrap();
                    core.add_remote_candidate(candidate(far, "host")).unwrap();
                    peer.add_remote_candidate(candidate(local, "host")).unwrap();
                    core.handle_timeout(Instant::now()).unwrap();
                }
                peer.handle_timeout(Instant::now()).unwrap();

                let mut buf = [0u8; 2048];
                let mut last_flight_delivered = false;
                let start = Instant::now();
                while start.elapsed() < Duration::from_secs(5) {
                    driver.poll_pass().await.unwrap();
                    assert!(
                        connected.load(Ordering::Acquire) || !last_flight_delivered,
                        "the pass that took the handshake's last flight returned without \
                         completing it; the completion and the INIT waited for another wake"
                    );
                    if connected.load(Ordering::Acquire) {
                        // Everything that pass sent is out of the way; with no input, no timer
                        // and no application write, another pass has nothing to send.
                        while far_socket.recv_from(&mut buf).is_ok() {}
                        let next_timer_in = driver
                            .poll_timeout()
                            .await
                            .saturating_duration_since(Instant::now());
                        driver.poll_pass().await.unwrap();
                        if let Ok((n, _)) = far_socket.recv_from(&mut buf) {
                            panic!(
                                "the pass that completed the handshake returned holding {n} \
                                 bytes, which would have waited {next_timer_in:?} for the \
                                 next timer"
                            );
                        }
                        return;
                    }

                    // The far end reads what the driver sent and answers through its socket arm.
                    while let Ok((n, _)) = far_socket.recv_from(&mut buf) {
                        peer.handle_read(TaggedBytesMut {
                            now: Instant::now(),
                            transport: TransportContext {
                                local_addr: far,
                                peer_addr: local,
                                ecn: None,
                                transport_protocol: TransportProtocol::UDP,
                            },
                            message: BytesMut::from(&buf[..n]),
                        })
                        .unwrap();
                    }
                    last_flight_delivered |= reached_connected(&mut peer);
                    while let Some(packet) = peer.poll_write() {
                        let len = packet.message.len();
                        driver
                            .deliver_udp_batch(&packet.message, len, len, local, far)
                            .await;
                    }
                    let now = Instant::now();
                    if driver.poll_timeout().await <= now {
                        driver.handle_timeout(now).await.unwrap();
                    }
                    if peer.poll_timeout().is_some_and(|deadline| deadline <= now) {
                        peer.handle_timeout(now).unwrap();
                    }
                    std::thread::sleep(Duration::from_millis(1));
                }
                panic!("the DTLS handshake did not complete");
            }));
        }

        /// The ClientHello is output the core gains in the events phase too: the bridge answers,
        /// so its core is the DTLS client, and it starts the handshake when pumping its events
        /// hands the selected pair to its DTLS handler. The far end here offers, as the browser
        /// does, so it is the ICE agent that nominates. The pass that selects the pair must send
        /// the ClientHello; the core's timers must not be what sends it.
        #[test]
        fn the_client_hello_leaves_in_the_pass_that_selects_the_pair() {
            let rt = default_runtime().unwrap();
            let runtime = rt.clone();
            rt.block_on(Box::pin(async move {
                let (mut inner, _rx) = new_test_peer_connection().await;
                let ice_connected = Arc::new(AtomicBool::new(false));
                Arc::get_mut(&mut inner).unwrap().handler =
                    Arc::new(IceConnected(ice_connected.clone()));
                let mut driver = PeerConnectionDriver::new(
                    inner,
                    Vec::<SocketAddr>::new(),
                    Vec::new(),
                    MulticastDnsMode::Disabled,
                    Vec::new(),
                    RTCIceTransportPolicy::All,
                    false,
                );

                let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
                let local = socket.local_addr().unwrap();
                driver
                    .udp_sockets
                    .insert(local, runtime.wrap_udp_socket(socket).unwrap());
                let far_socket = UdpSocket::bind("127.0.0.1:0").unwrap();
                let far = far_socket.local_addr().unwrap();
                far_socket.set_nonblocking(true).unwrap();

                let mut peer = rtc::peer_connection::RTCPeerConnectionBuilder::new()
                    .build()
                    .unwrap();
                {
                    let mut core = driver.inner.core.lock().await;
                    peer.create_data_channel("app", None).unwrap();
                    peer.add_local_candidate(candidate(far, "host")).unwrap();
                    let offer = peer.create_offer(None).unwrap();
                    peer.set_local_description(offer.clone()).unwrap();
                    core.set_remote_description(offer).unwrap();
                    core.add_local_candidate(candidate(local, "host")).unwrap();
                    let answer = core.create_answer(None).unwrap();
                    core.set_local_description(answer.clone()).unwrap();
                    peer.set_remote_description(answer).unwrap();
                    peer.add_remote_candidate(candidate(local, "host")).unwrap();
                    core.add_remote_candidate(candidate(far, "host")).unwrap();
                    core.handle_timeout(Instant::now()).unwrap();
                }
                peer.handle_timeout(Instant::now()).unwrap();

                let mut buf = [0u8; 2048];
                let start = Instant::now();
                while start.elapsed() < Duration::from_secs(5) {
                    driver.poll_pass().await.unwrap();
                    if ice_connected.load(Ordering::Acquire) {
                        let mut sent = Vec::new();
                        while let Ok((n, _)) = far_socket.recv_from(&mut buf) {
                            sent.push(buf[..n].to_vec());
                        }
                        let next_timer_in = driver
                            .poll_timeout()
                            .await
                            .saturating_duration_since(Instant::now());
                        // A DTLS handshake record (22) carrying a ClientHello (1).
                        assert!(
                            sent.iter().any(|datagram| datagram.len() > 13
                                && datagram[0] == 22
                                && datagram[13] == 1),
                            "the pass that selected the pair returned without sending the \
                             ClientHello; it would have waited {next_timer_in:?} for the next \
                             timer"
                        );
                        return;
                    }

                    // The far end reads what the driver sent and answers through its socket arm.
                    while let Ok((n, _)) = far_socket.recv_from(&mut buf) {
                        peer.handle_read(TaggedBytesMut {
                            now: Instant::now(),
                            transport: TransportContext {
                                local_addr: far,
                                peer_addr: local,
                                ecn: None,
                                transport_protocol: TransportProtocol::UDP,
                            },
                            message: BytesMut::from(&buf[..n]),
                        })
                        .unwrap();
                    }
                    while peer.poll_event().is_some() {}
                    while let Some(packet) = peer.poll_write() {
                        let len = packet.message.len();
                        driver
                            .deliver_udp_batch(&packet.message, len, len, local, far)
                            .await;
                    }
                    let now = Instant::now();
                    if driver.poll_timeout().await <= now {
                        driver.handle_timeout(now).await.unwrap();
                    }
                    if peer.poll_timeout().is_some_and(|deadline| deadline <= now) {
                        peer.handle_timeout(now).unwrap();
                    }
                    std::thread::sleep(Duration::from_millis(1));
                }
                panic!("ICE did not connect");
            }));
        }
    }

    /// A relayed connection must not go to sleep holding output it can already send: the loop
    /// waits in `select!` for sockets, timers and driver events only, so a packet still queued in
    /// the TURN client when it gets there leaves on the next of those (on an idle connection,
    /// the ICE agent's tick, up to 200 ms later). These drive the real driver against a TURN
    /// server played by the test: its socket records what the driver sent, and its answers are
    /// delivered the way `select!` delivers a datagram. Nothing else runs between steps, so
    /// "the server has it after one `poll_pass`" means it left in that pass, with no timer and no
    /// inbound packet to carry it.
    mod relayed_output {
        use super::*;
        use crate::peer_connection::new_test_peer_connection;
        use crate::runtime::default_runtime;
        use rtc::peer_connection::RTCPeerConnectionBuilder;
        use rtc::stun::attributes::{ATTR_NONCE, ATTR_REALM};
        use rtc::stun::error_code::CODE_UNAUTHORIZED;
        use rtc::stun::message::{
            CLASS_ERROR_RESPONSE, CLASS_INDICATION, CLASS_REQUEST, CLASS_SUCCESS_RESPONSE, Getter,
            METHOD_ALLOCATE, METHOD_CREATE_PERMISSION, METHOD_SEND, Message as StunMessage,
            MessageType,
        };
        use rtc::stun::textattrs::{Nonce, Realm};
        use rtc::turn::proto::data::Data;
        use rtc::turn::proto::lifetime::Lifetime;
        use rtc::turn::proto::peeraddr::PeerAddress;
        use rtc::turn::proto::relayaddr::RelayedAddress;
        use std::net::{Ipv4Addr, UdpSocket};

        const RELAY: SocketAddr = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)), 50000);
        const PEER: SocketAddr = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 2)), 40000);

        /// The TURN server's side: a real socket the driver sends to, read without blocking.
        struct Server {
            socket: UdpSocket,
            addr: SocketAddr,
        }

        impl Server {
            fn bind() -> Self {
                let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
                socket.set_nonblocking(true).unwrap();
                let addr = socket.local_addr().unwrap();
                Self { socket, addr }
            }

            /// Everything the driver has sent so far. Loopback delivery is synchronous, so a
            /// datagram the driver sent before this call is already here.
            fn received(&self) -> Vec<StunMessage> {
                let mut buf = [0u8; 2048];
                let mut out = Vec::new();
                while let Ok(n) = self.socket.recv(&mut buf) {
                    let mut msg = StunMessage::new();
                    msg.raw = buf[..n].to_vec();
                    msg.decode()
                        .expect("the driver sent the TURN server a STUN message");
                    out.push(msg);
                }
                out
            }
        }

        fn is(
            msg: &StunMessage,
            method: rtc::stun::message::Method,
            class: rtc::stun::message::MessageClass,
        ) -> bool {
            msg.typ == MessageType::new(method, class)
        }

        fn answer(request: &StunMessage) -> StunMessage {
            let mut msg = StunMessage::new();
            let tid = Box::new(request.transaction_id);
            match request.typ.method {
                METHOD_ALLOCATE if request.get(ATTR_NONCE).is_err() => msg.build(&[
                    tid,
                    Box::new(MessageType::new(METHOD_ALLOCATE, CLASS_ERROR_RESPONSE)),
                    Box::new(CODE_UNAUTHORIZED),
                    Box::new(Realm::new(ATTR_REALM, "webrtc.rs".to_owned())),
                    Box::new(Nonce::new(ATTR_NONCE, "nonce".to_owned())),
                ]),
                METHOD_ALLOCATE => msg.build(&[
                    tid,
                    Box::new(MessageType::new(METHOD_ALLOCATE, CLASS_SUCCESS_RESPONSE)),
                    Box::new(RelayedAddress {
                        ip: RELAY.ip(),
                        port: RELAY.port(),
                    }),
                    Box::new(Lifetime(Duration::from_secs(600))),
                ]),
                METHOD_CREATE_PERMISSION => msg.build(&[
                    tid,
                    Box::new(MessageType::new(
                        METHOD_CREATE_PERMISSION,
                        CLASS_SUCCESS_RESPONSE,
                    )),
                ]),
                other => panic!("the test server does not answer {other}"),
            }
            .unwrap();
            msg
        }

        /// Hand the driver a datagram from the TURN server, as `select!`'s socket arm does.
        async fn deliver(
            driver: &mut PeerConnectionDriver,
            server: &Server,
            local: SocketAddr,
            msg: &StunMessage,
        ) {
            driver
                .deliver_udp_batch(&msg.raw, msg.raw.len(), msg.raw.len(), local, server.addr)
                .await;
        }

        /// A driver whose TURN client (on a real local socket) holds an allocation at `RELAY`.
        async fn allocated_driver(server: &Server) -> (PeerConnectionDriver, SocketAddr) {
            allocated_driver_with_policy(server, RTCIceTransportPolicy::Relay).await
        }

        async fn allocated_driver_with_policy(
            server: &Server,
            policy: RTCIceTransportPolicy,
        ) -> (PeerConnectionDriver, SocketAddr) {
            let runtime = default_runtime().unwrap();
            let (inner, _rx) = new_test_peer_connection().await;
            let ice_servers = vec![RTCIceServer {
                urls: vec![format!("turn:{}?transport=udp", server.addr)],
                username: "user".to_owned(),
                credential: "pass".to_owned(),
            }];
            let mut driver = PeerConnectionDriver::new(
                inner,
                Vec::<SocketAddr>::new(),
                Vec::new(),
                MulticastDnsMode::Disabled,
                ice_servers.clone(),
                policy,
                false,
            );
            let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
            let local = socket.local_addr().unwrap();
            driver
                .udp_sockets
                .insert(local, runtime.wrap_udp_socket(socket).unwrap());
            driver.turn_relayer = RTCTurnRelayer::new(vec![local], ice_servers, policy, runtime);
            driver.turn_relayer.gather().await.unwrap();

            // Allocate → 401 → authenticated Allocate → success.
            for _ in 0..2 {
                driver.poll_pass().await.unwrap();
                let sent = server.received();
                let [allocate] = sent.as_slice() else {
                    panic!("expected one Allocate, got {sent:?}")
                };
                assert!(is(allocate, METHOD_ALLOCATE, CLASS_REQUEST));
                deliver(&mut driver, server, local, &answer(allocate)).await;
            }
            driver.poll_pass().await.unwrap();
            assert!(
                driver.turn_relayer.contains_local_addr(RELAY),
                "the allocation took"
            );
            assert!(server.received().is_empty());
            (driver, local)
        }

        #[test]
        fn turn_renewal_final_close_deallocates() {
            let runtime = default_runtime().unwrap();
            runtime.block_on(Box::pin(async move {
                let server = Server::bind();
                let (mut driver, _) = allocated_driver(&server).await;
                driver
                    .handle_driver_event(PeerConnectionDriverEvent::Close)
                    .await;
                let sent = server.received();
                assert_eq!(sent.len(), 1);
                assert!(is(
                    &sent[0],
                    rtc::stun::message::METHOD_REFRESH,
                    CLASS_REQUEST
                ));
                let mut lifetime = Lifetime::default();
                lifetime.get_from(&sent[0]).unwrap();
                assert!(lifetime.0.is_zero());
            }));
        }

        #[test]
        fn turn_renewal_stopped_driver_releases_reader() {
            let runtime = default_runtime().unwrap();
            runtime.block_on(Box::pin(async move {
                let server = Server::bind();
                let (mut driver, _) = allocated_driver(&server).await;
                let (tx, rx) = channel(1);
                driver
                    .inner
                    .data_channel_events_tx
                    .lock()
                    .await
                    .insert(1, tx);
                driver.signal_stopped().await;
                assert!(rx.is_closed());
            }));
        }

        #[test]
        fn turn_renewal_expired_handoff_rejects_write() {
            let runtime = default_runtime().unwrap();
            runtime.block_on(Box::pin(async move {
                let server = Server::bind();
                let (mut driver, _) = allocated_driver(&server).await;
                let path = TransportContext {
                    local_addr: RELAY,
                    peer_addr: PEER,
                    ..Default::default()
                };
                let old = driver
                    .turn_relayer
                    .retire(&driver.udp_sockets, Some((path, Instant::now())))
                    .unwrap();
                driver.handoffs.push(old);
                let packet = TaggedBytesMut {
                    now: Instant::now(),
                    transport: path,
                    message: BytesMut::from(&[23, 0][..]),
                };
                assert!(driver.handle_write(packet).await.is_err());
            }));
        }

        #[test]
        fn turn_renewal_rejects_late_native_candidate_events_after_a_restart() {
            use rtc::peer_connection::configuration::{
                RTCOfferOptions, setting_engine::SettingEngine,
            };
            let runtime = default_runtime().unwrap();
            runtime.block_on(Box::pin(async move {
                let server = Server::bind();
                let (mut driver, _) = allocated_driver(&server).await;
                {
                    let mut settings = SettingEngine::default();
                    settings.set_turn_renewal(true);
                    let mut peer = driver.inner.core.lock().await;
                    *peer = RTCPeerConnectionBuilder::new()
                        .with_setting_engine(settings)
                        .build()
                        .unwrap();
                    peer.create_data_channel("app", None).unwrap();
                    peer.create_offer(Some(RTCOfferOptions { ice_restart: true }))
                        .unwrap();
                }
                // The previous gather finishes after applying the new SDP
                // but before the driver's new IceGathering message arrives.
                driver
                    .handle_turn_relay_event(RTCTurnRelayEventOut::LocalIceCandidate(candidate(
                        RELAY, "relay",
                    )))
                    .await;
                driver
                    .handle_stun_gather_event(RTCStunGatherEventOut::LocalIceCandidate(candidate(
                        PEER, "host",
                    )))
                    .await;
                assert!(
                    driver
                        .inner
                        .core
                        .lock()
                        .await
                        .local_ice_candidates()
                        .is_empty()
                );
            }));
        }

        #[test]
        fn turn_renewal_releases_unused_allocations_and_authenticates_the_next_allocate() {
            use rtc::stun::{attributes::ATTR_USERNAME, message::METHOD_REFRESH};
            let runtime = default_runtime().unwrap();
            runtime.block_on(Box::pin(async move {
                let server = Server::bind();
                let (mut driver, old) = allocated_driver(&server).await;
                driver.udp_addrs = vec!["127.0.0.1:0".parse().unwrap()];
                let mut servers = driver.ice_servers.clone();
                servers[0].username = "next".into();
                driver
                    .handle_driver_event(PeerConnectionDriverEvent::UpdateIceConfiguration {
                        ice_servers: servers,
                        ice_transport_policy: RTCIceTransportPolicy::Relay,
                    })
                    .await;
                driver.bind_transports().await.unwrap();
                let retired = server.received();
                let [release] = retired.as_slice() else {
                    panic!("expected a deallocation for the superseded relay")
                };
                assert!(is(release, METHOD_REFRESH, CLASS_REQUEST));
                let mut lifetime = Lifetime::default();
                lifetime.get_from(release).unwrap();
                assert!(lifetime.0.is_zero());

                let local = *driver.udp_sockets.keys().next().unwrap();
                assert_ne!(local, old);
                driver
                    .handle_driver_event(PeerConnectionDriverEvent::IceGathering(0))
                    .await;
                driver.poll_pass().await.unwrap();
                let challenge = server.received();
                assert_eq!(challenge.len(), 1);
                deliver(&mut driver, &server, local, &answer(&challenge[0])).await;
                driver.poll_pass().await.unwrap();
                let authenticated = server.received();
                let [allocate] = authenticated.as_slice() else {
                    panic!("expected an authenticated allocate")
                };
                assert!(is(allocate, METHOD_ALLOCATE, CLASS_REQUEST));
                assert_eq!(allocate.get(ATTR_USERNAME).unwrap(), b"next");
            }));
        }

        fn sent_to_peer(msgs: &[StunMessage]) -> Vec<Vec<u8>> {
            msgs.iter()
                .filter(|msg| is(msg, METHOD_SEND, CLASS_INDICATION))
                .map(|msg| {
                    let mut peer = PeerAddress::default();
                    peer.get_from(msg).unwrap();
                    assert_eq!(SocketAddr::new(peer.ip, peer.port), PEER);
                    let mut data = Data::default();
                    data.get_from(msg).unwrap();
                    data.0
                })
                .collect()
        }

        fn relayed(message: &[u8]) -> TaggedBytesMut {
            TaggedBytesMut {
                now: Instant::now(),
                transport: TransportContext {
                    local_addr: RELAY,
                    peer_addr: PEER,
                    ecn: None,
                    transport_protocol: TransportProtocol::UDP,
                },
                message: BytesMut::from(message),
            }
        }

        /// A packet to a peer the relay has no permission for waits for the grant, and not a
        /// moment longer: the grant is consumed in the events phase (2.b), after the pass's
        /// first write phase, and the packet must still leave in that pass.
        #[test]
        fn a_packet_held_for_a_permission_leaves_in_the_pass_that_takes_the_grant() {
            let rt = default_runtime().unwrap();
            rt.block_on(Box::pin(async move {
                let server = Server::bind();
                let (mut driver, local) = allocated_driver(&server).await;

                // What 1.c does with a relayed core write.
                driver
                    .handle_write(relayed(b"held for a permission"))
                    .await
                    .unwrap();
                driver.poll_pass().await.unwrap();
                let sent = server.received();
                let [request] = sent.as_slice() else {
                    panic!("expected one CreatePermission, got {sent:?}")
                };
                assert!(is(request, METHOD_CREATE_PERMISSION, CLASS_REQUEST));

                deliver(&mut driver, &server, local, &answer(request)).await;
                driver.poll_pass().await.unwrap();

                assert_eq!(
                    sent_to_peer(&server.received()),
                    vec![b"held for a permission".to_vec()],
                    "the packet left in the pass that consumed the grant"
                );
            }));
        }

        /// The idle reply: the core writes to a peer the relay already has a permission for,
        /// in 1.c, and the TURN client must send it (1.d) in the same pass.
        #[test]
        fn a_relayed_core_write_leaves_in_the_same_pass() {
            let rt = default_runtime().unwrap();
            rt.block_on(Box::pin(async move {
                let server = Server::bind();
                let (mut driver, local) = allocated_driver(&server).await;

                // A remote description, so the core's ICE agent has a peer to check.
                {
                    let mut remote = RTCPeerConnectionBuilder::new().build().unwrap();
                    let mut core = driver.inner.core.lock().await;
                    let _ = core.create_data_channel("app", None).unwrap();
                    let offer = core.create_offer(None).unwrap();
                    core.set_local_description(offer.clone()).unwrap();
                    remote.set_remote_description(offer).unwrap();
                    let answer = remote.create_answer(None).unwrap();
                    remote.set_local_description(answer.clone()).unwrap();
                    core.set_remote_description(answer).unwrap();
                    core.add_remote_candidate(RTCIceCandidateInit {
                        candidate: format!(
                            "candidate:1 1 udp 2130706431 {} {} typ host",
                            PEER.ip(),
                            PEER.port()
                        ),
                        sdp_mid: Some("0".to_owned()),
                        sdp_mline_index: Some(0),
                        ..Default::default()
                    })
                    .unwrap();
                    core.add_local_candidate(RTCIceCandidateInit {
                        candidate: format!(
                            "candidate:2 1 udp 16777215 {} {} typ relay raddr {} rport {}",
                            RELAY.ip(),
                            RELAY.port(),
                            local.ip(),
                            local.port()
                        ),
                        sdp_mid: Some("0".to_owned()),
                        sdp_mline_index: Some(0),
                        ..Default::default()
                    })
                    .unwrap();
                }

                // First check: the relay has no permission for the peer yet; get one. Two passes
                // each time, standing in for a later wake, so this setup does not depend on the
                // behaviour under test and only the last step below does.
                driver.handle_timeout(Instant::now()).await.unwrap();
                driver.poll_pass().await.unwrap();
                driver.poll_pass().await.unwrap();
                let sent = server.received();
                let request = sent
                    .iter()
                    .find(|msg| is(msg, METHOD_CREATE_PERMISSION, CLASS_REQUEST))
                    .unwrap_or_else(|| {
                        panic!("the core's first check asks for a permission: {sent:?}")
                    });
                deliver(&mut driver, &server, local, &answer(request)).await;
                driver.poll_pass().await.unwrap();
                driver.poll_pass().await.unwrap();
                assert!(
                    !sent_to_peer(&server.received()).is_empty(),
                    "the first check left once the permission was granted"
                );

                // Now permitted: the next check the core writes must leave in its own pass.
                driver
                    .handle_timeout(Instant::now() + Duration::from_secs(1))
                    .await
                    .unwrap();
                assert!(
                    server.received().is_empty(),
                    "timers write nothing themselves"
                );
                driver.poll_pass().await.unwrap();
                let checks = sent_to_peer(&server.received());
                assert!(
                    !checks.is_empty(),
                    "the core's relayed write reached the socket in the pass that drained it"
                );
            }));
        }

        /// A host socket that takes no datagram: every send stays pending, as a full socket
        /// buffer's does, and records that it was tried.
        #[derive(Debug)]
        struct PendingHostSocket {
            inner: Arc<dyn AsyncUdpSocket>,
            attempted: Arc<std::sync::atomic::AtomicBool>,
        }

        impl AsyncUdpSocket for PendingHostSocket {
            fn local_addr(&self) -> std::io::Result<SocketAddr> {
                self.inner.local_addr()
            }

            fn poll_send(
                &self,
                _cx: &mut std::task::Context<'_>,
                _transmit: &Transmit<'_>,
            ) -> std::task::Poll<std::io::Result<usize>> {
                self.attempted.store(true, Ordering::SeqCst);
                std::task::Poll::Pending
            }

            fn poll_recv(
                &self,
                cx: &mut std::task::Context<'_>,
                bufs: &mut [std::io::IoSliceMut<'_>],
                meta: &mut [RecvMeta],
            ) -> std::task::Poll<std::io::Result<usize>> {
                self.inner.poll_recv(cx, bufs, meta)
            }
        }

        /// TURN control the timer queued leaves even when a core send, on another socket,
        /// cannot: the write phase drains the TURN client before it awaits the core's sends.
        #[test]
        fn a_blocked_host_send_does_not_hold_ready_turn_control() {
            let rt = default_runtime().unwrap();
            let runtime = rt.clone();
            rt.block_on(Box::pin(async move {
                let server = Server::bind();
                let (mut driver, _) =
                    allocated_driver_with_policy(&server, RTCIceTransportPolicy::All).await;

                // A CreatePermission the server never answers, so its transaction retransmits
                // at the TURN client's next deadline.
                driver
                    .handle_write(relayed(b"await permission"))
                    .await
                    .unwrap();
                driver.poll_writes().await.unwrap();
                let sent = server.received();
                assert!(
                    sent.iter()
                        .any(|msg| is(msg, METHOD_CREATE_PERMISSION, CLASS_REQUEST)),
                    "the first write asked for a permission: {sent:?}"
                );
                let turn_deadline = driver.turn_relayer.poll_timeout().unwrap();

                // A host candidate on a socket that takes nothing, and a core with an ICE
                // check queued for it.
                let host_socket = UdpSocket::bind("127.0.0.1:0").unwrap();
                let host = host_socket.local_addr().unwrap();
                let far_socket = UdpSocket::bind("127.0.0.1:0").unwrap();
                let far = far_socket.local_addr().unwrap();
                let attempted = Arc::new(std::sync::atomic::AtomicBool::new(false));
                driver.udp_sockets.insert(
                    host,
                    Arc::new(PendingHostSocket {
                        inner: runtime.wrap_udp_socket(host_socket).unwrap(),
                        attempted: attempted.clone(),
                    }),
                );
                {
                    let mut remote = RTCPeerConnectionBuilder::new().build().unwrap();
                    let mut core = driver.inner.core.lock().await;
                    core.create_data_channel("app", None).unwrap();
                    core.add_local_candidate(candidate(host, "host")).unwrap();
                    let offer = core.create_offer(None).unwrap();
                    core.set_local_description(offer.clone()).unwrap();
                    remote.set_remote_description(offer).unwrap();
                    remote.add_local_candidate(candidate(far, "host")).unwrap();
                    let answer = remote.create_answer(None).unwrap();
                    remote.set_local_description(answer.clone()).unwrap();
                    core.set_remote_description(answer).unwrap();
                    core.add_remote_candidate(candidate(far, "host")).unwrap();
                    core.handle_timeout(Instant::now()).unwrap();
                }

                // The timer arm of the loop: the TURN retransmit is now queued beside the
                // core's check. One poll of the write phase, which the host send leaves pending.
                driver
                    .handle_timeout(turn_deadline + Duration::from_millis(1))
                    .await
                    .unwrap();
                assert!(driver.poll_writes().now_or_never().is_none());
                assert!(
                    attempted.load(Ordering::SeqCst),
                    "the core's host check reached its socket"
                );
                let sent = server.received();
                assert!(
                    sent.iter()
                        .any(|msg| is(msg, METHOD_CREATE_PERMISSION, CLASS_REQUEST)),
                    "the TURN retransmit left before the blocked host send: {sent:?}"
                );
            }));
        }

        /// The INIT over a relay: the handshake's last flight arrives as relayed input (3.a),
        /// so the completion is pumped in a later events phase than the one that fed it, and
        /// the INIT then goes core → TURN client → socket. All of it before the driver waits.
        #[test]
        fn the_sctp_init_after_a_relayed_handshake_leaves_before_the_driver_waits() {
            use rtc::stun::message::{METHOD_DATA, TransactionId};
            use std::sync::atomic::AtomicBool;

            let rt = default_runtime().unwrap();
            rt.block_on(Box::pin(async move {
                let server = Server::bind();
                let (mut driver, local) = allocated_driver(&server).await;
                let connected = Arc::new(AtomicBool::new(false));
                Arc::get_mut(&mut driver.inner).unwrap().handler =
                    Arc::new(Connected(connected.clone()));

                let mut peer = dtls_server_peer();
                {
                    let mut core = driver.inner.core.lock().await;
                    core.create_data_channel("app", None).unwrap();
                    let offer = core.create_offer(None).unwrap();
                    core.set_local_description(offer.clone()).unwrap();
                    peer.set_remote_description(offer).unwrap();
                    peer.add_local_candidate(candidate(PEER, "host")).unwrap();
                    let answer = peer.create_answer(None).unwrap();
                    peer.set_local_description(answer.clone()).unwrap();
                    core.set_remote_description(answer).unwrap();
                    core.add_remote_candidate(candidate(PEER, "host")).unwrap();
                    peer.add_remote_candidate(RTCIceCandidateInit {
                        candidate: format!(
                            "candidate:2 1 udp 16777215 {} {} typ relay raddr {} rport {}",
                            RELAY.ip(),
                            RELAY.port(),
                            local.ip(),
                            local.port()
                        ),
                        sdp_mid: Some("0".to_owned()),
                        sdp_mline_index: Some(0),
                        ..Default::default()
                    })
                    .unwrap();
                    core.handle_timeout(Instant::now()).unwrap();
                }
                peer.handle_timeout(Instant::now()).unwrap();

                let mut last_flight_delivered = false;
                let start = Instant::now();
                while start.elapsed() < Duration::from_secs(5) {
                    driver.poll_pass().await.unwrap();
                    assert!(
                        connected.load(Ordering::Acquire) || !last_flight_delivered,
                        "the pass that took the handshake's last flight returned without \
                         completing it; the completion and the INIT waited for another wake"
                    );
                    if connected.load(Ordering::Acquire) {
                        server.received();
                        let next_timer_in = driver
                            .poll_timeout()
                            .await
                            .saturating_duration_since(Instant::now());
                        driver.poll_pass().await.unwrap();
                        let first = sent_to_peer(&server.received());
                        driver.poll_pass().await.unwrap();
                        let second = sent_to_peer(&server.received());
                        assert!(
                            first.is_empty() && second.is_empty(),
                            "the pass that completed the handshake returned holding output: \
                             later passes with no input sent {:?} then {:?} bytes, which would \
                             have waited {next_timer_in:?} for the next timer",
                            first.iter().map(Vec::len).collect::<Vec<_>>(),
                            second.iter().map(Vec::len).collect::<Vec<_>>()
                        );
                        return;
                    }

                    // The TURN server grants permissions and hands the peer what the driver
                    // sent it; ChannelBind stays unanswered, so data keeps flowing as Send and
                    // Data indications.
                    for packet in server.received() {
                        if is(&packet, METHOD_CREATE_PERMISSION, CLASS_REQUEST) {
                            deliver(&mut driver, &server, local, &answer(&packet)).await;
                        } else if is(&packet, METHOD_SEND, CLASS_INDICATION) {
                            for data in sent_to_peer(&[packet]) {
                                peer.handle_read(TaggedBytesMut {
                                    now: Instant::now(),
                                    transport: TransportContext {
                                        local_addr: PEER,
                                        peer_addr: RELAY,
                                        ecn: None,
                                        transport_protocol: TransportProtocol::UDP,
                                    },
                                    message: BytesMut::from(&data[..]),
                                })
                                .unwrap();
                            }
                        }
                    }
                    last_flight_delivered |= reached_connected(&mut peer);
                    while let Some(packet) = peer.poll_write() {
                        let mut indication = StunMessage::new();
                        indication
                            .build(&[
                                Box::new(TransactionId::new()),
                                Box::new(MessageType::new(METHOD_DATA, CLASS_INDICATION)),
                                Box::new(PeerAddress {
                                    ip: PEER.ip(),
                                    port: PEER.port(),
                                }),
                                Box::new(Data(packet.message.to_vec())),
                            ])
                            .unwrap();
                        deliver(&mut driver, &server, local, &indication).await;
                    }
                    let now = Instant::now();
                    if driver.poll_timeout().await <= now {
                        driver.handle_timeout(now).await.unwrap();
                    }
                    if peer.poll_timeout().is_some_and(|deadline| deadline <= now) {
                        peer.handle_timeout(now).unwrap();
                    }
                    std::thread::sleep(Duration::from_millis(1));
                }
                panic!("the relayed DTLS handshake did not complete");
            }));
        }
    }

    /// A negotiated channel's first message can arrive in the same read burst as the datagram
    /// that completes the SCTP handshake. The far end is the SCTP server, so its association is
    /// up on the COOKIE ECHO and it may send before the COOKIE ACK reaches this side; the driver
    /// then reads the ACK and the DATA before it pumps the core's events, which is where the
    /// negotiated channels were opened. The message must reach the channel all the same: SCTP
    /// has acked it, so nothing will send it again (#298).
    mod negotiated_channels {
        use super::*;
        use rtc::data_channel::RTCDataChannelInit;

        const APP_STREAM: u16 = 0;

        fn negotiated_app(peer: &mut rtc::peer_connection::RTCPeerConnection) -> RTCDataChannelId {
            let init = RTCDataChannelInit {
                ordered: true,
                negotiated: Some(APP_STREAM),
                ..Default::default()
            };
            peer.create_data_channel("app", Some(init)).unwrap().id()
        }

        fn deliver(
            to: &mut rtc::peer_connection::RTCPeerConnection,
            datagrams: Vec<BytesMut>,
            local_addr: SocketAddr,
            peer_addr: SocketAddr,
        ) {
            for message in datagrams {
                // A datagram the core refuses is the test's answer, not its failure.
                let _ = to.handle_read(TaggedBytesMut {
                    now: Instant::now(),
                    transport: TransportContext {
                        local_addr,
                        peer_addr,
                        ecn: None,
                        transport_protocol: TransportProtocol::UDP,
                    },
                    message,
                });
            }
        }

        fn written(peer: &mut rtc::peer_connection::RTCPeerConnection) -> Vec<BytesMut> {
            std::iter::from_fn(|| peer.poll_write().map(|packet| packet.message)).collect()
        }

        fn opened(peer: &mut rtc::peer_connection::RTCPeerConnection) -> bool {
            let mut open = false;
            while let Some(event) = peer.poll_event() {
                open |= matches!(
                    event,
                    RTCPeerConnectionEvent::OnDataChannel(RTCDataChannelEvent::OnOpen(_))
                );
            }
            open
        }

        fn texts(peer: &mut rtc::peer_connection::RTCPeerConnection) -> Vec<String> {
            let mut texts = Vec::new();
            while let Some(message) = peer.poll_read() {
                if let RTCMessage::DataChannelMessage(_, message) = message {
                    texts.push(String::from_utf8_lossy(&message.data).into_owned());
                }
            }
            texts
        }

        #[test]
        fn turn_renewal_carries_bidirectional_data_while_new_ice_checks_are_pending() {
            use rtc::peer_connection::RTCPeerConnectionBuilder;
            use rtc::peer_connection::configuration::{
                RTCOfferOptions, setting_engine::SettingEngine,
            };
            let local = "127.0.0.1:40001".parse().unwrap();
            let far = "127.0.0.1:40002".parse().unwrap();
            let mut settings = SettingEngine::default();
            settings.set_turn_renewal(true);
            settings.set_relay_acceptance_min_wait(Some(Duration::ZERO));
            let mut bridge = RTCPeerConnectionBuilder::new()
                .with_setting_engine(settings.clone())
                .build()
                .unwrap();
            let mut browser = RTCPeerConnectionBuilder::new()
                .with_setting_engine(settings)
                .build()
                .unwrap();
            let app = negotiated_app(&mut bridge);
            let client = negotiated_app(&mut browser);

            for round in 0..3 {
                let offer = browser
                    .create_offer(Some(RTCOfferOptions {
                        ice_restart: round != 0,
                    }))
                    .unwrap();
                browser.set_local_description(offer.clone()).unwrap();
                bridge.set_remote_description(offer).unwrap();
                let answer = bridge.create_answer(None).unwrap();
                bridge.set_local_description(answer.clone()).unwrap();
                browser.set_remote_description(answer).unwrap();
                if round > 0 {
                    for peer in [&bridge, &browser] {
                        assert!(peer.selected_ice_candidates().is_none());
                        assert!(peer.local_ice_candidates().is_empty());
                    }
                    bridge.data_channel(app).unwrap().send_text("app").unwrap();
                    browser
                        .data_channel(client)
                        .unwrap()
                        .send_text("client")
                        .unwrap();
                    deliver(&mut browser, written(&mut bridge), far, local);
                    deliver(&mut bridge, written(&mut browser), local, far);
                    opened(&mut bridge);
                    opened(&mut browser);
                    assert_eq!(texts(&mut browser), ["app"]);
                    assert_eq!(texts(&mut bridge), ["client"]);
                }
                let relay = RTCIceCandidateInit {
                    candidate: "candidate:1 1 udp 16777215 127.0.0.1 40001 typ relay raddr 127.0.0.1 rport 40000".into(),
                    ..Default::default()
                };
                bridge.add_local_candidate(relay.clone()).unwrap();
                browser.add_remote_candidate(relay).unwrap();
                browser.add_local_candidate(candidate(far, "host")).unwrap();
                bridge.add_remote_candidate(candidate(far, "host")).unwrap();
                let mut ready = round > 0;
                let start = Instant::now();
                loop {
                    assert!(
                        start.elapsed() < Duration::from_secs(5),
                        "generation {round} failed"
                    );
                    let now = Instant::now();
                    for peer in [&mut bridge, &mut browser] {
                        if peer.poll_timeout().is_some_and(|deadline| deadline <= now) {
                            peer.handle_timeout(now).unwrap();
                        }
                    }
                    deliver(&mut browser, written(&mut bridge), far, local);
                    deliver(&mut bridge, written(&mut browser), local, far);
                    opened(&mut browser);
                    ready |= opened(&mut bridge);
                    // The peer can go silent after the SCTP handshake. The
                    // same event pump must announce the newly open channel.
                    if round == 0 {
                        assert_eq!(
                            ready,
                            bridge.data_channel(app).unwrap().ready_state()
                                == rtc::data_channel::RTCDataChannelState::Open,
                            "OnOpen must not depend on another datagram"
                        );
                    }
                    if ready
                        && bridge.selected_ice_candidates().is_some()
                        && browser.selected_ice_candidates().is_some()
                    {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(1));
                }
            }
        }

        #[test]
        fn the_first_message_in_the_burst_that_completes_the_handshake_is_delivered() {
            let bridge_addr: SocketAddr = "127.0.0.1:40001".parse().unwrap();
            let far_addr: SocketAddr = "127.0.0.1:40002".parse().unwrap();
            // The bridge answers, as it does in production, so it is the DTLS client and the
            // SCTP client; the far end offers, as the browser does.
            let mut bridge = rtc::peer_connection::RTCPeerConnectionBuilder::new()
                .build()
                .unwrap();
            let mut far = rtc::peer_connection::RTCPeerConnectionBuilder::new()
                .build()
                .unwrap();
            let bridge_app = negotiated_app(&mut bridge);
            let far_app = negotiated_app(&mut far);

            far.add_local_candidate(candidate(far_addr, "host"))
                .unwrap();
            let offer = far.create_offer(None).unwrap();
            far.set_local_description(offer.clone()).unwrap();
            bridge.set_remote_description(offer).unwrap();
            bridge
                .add_local_candidate(candidate(bridge_addr, "host"))
                .unwrap();
            let answer = bridge.create_answer(None).unwrap();
            bridge.set_local_description(answer.clone()).unwrap();
            far.set_remote_description(answer).unwrap();
            far.add_remote_candidate(candidate(bridge_addr, "host"))
                .unwrap();
            bridge
                .add_remote_candidate(candidate(far_addr, "host"))
                .unwrap();

            let mut sent = false;
            let mut answered = false;
            let mut received = Vec::new();
            let start = Instant::now();
            while start.elapsed() < Duration::from_secs(5) {
                // Everything the far end wrote since the last turn, the ping included, is read
                // by the bridge back to back before it pumps a single event.
                let to_bridge = written(&mut far);
                deliver(&mut bridge, to_bridge, bridge_addr, far_addr);
                opened(&mut bridge);
                if !answered && texts(&mut bridge).iter().any(|text| text == "ping") {
                    // The answer rides the channel the ping opened, as a reply to a call does.
                    bridge
                        .data_channel(bridge_app)
                        .unwrap()
                        .send_text("pong".to_owned())
                        .unwrap();
                    answered = true;
                }
                let to_far = written(&mut bridge);
                deliver(&mut far, to_far, far_addr, bridge_addr);
                opened(&mut far);
                received.extend(texts(&mut far));
                if received.iter().any(|text| text == "pong") {
                    return;
                }
                // The far end can send the moment its association is up, which is when it
                // takes the COOKIE ECHO. The COOKIE ACK that brings the bridge's up is still in
                // its queue, so the ping leaves right behind it.
                if !sent {
                    sent = far
                        .data_channel(far_app)
                        .unwrap()
                        .send_text("ping".to_owned())
                        .is_ok();
                }

                let now = Instant::now();
                for peer in [&mut bridge, &mut far] {
                    if peer.poll_timeout().is_some_and(|deadline| deadline <= now) {
                        peer.handle_timeout(now).unwrap();
                    }
                }
                std::thread::sleep(Duration::from_millis(1));
            }
            assert!(sent, "the far end's negotiated channel never opened");
            assert!(
                answered,
                "the bridge never delivered the far end's first message"
            );
            panic!("the bridge's answer never reached the far end; it read {received:?}");
        }
    }

    /// A GSO batch must fit one UDP datagram of the peer's IP family, or the kernel refuses the
    /// whole `sendmsg` with EMSGSIZE and every segment in it is lost.
    mod gso_batches {
        use super::*;
        use crate::peer_connection::new_test_peer_connection;
        use crate::runtime::default_runtime;
        use std::net::UdpSocket;

        /// Flushes `count` equal `segment`-byte datagrams from `socket` to a receiver bound to
        /// `far` and returns how many arrive, or `None` where the host cannot bind those
        /// addresses or has no GSO to batch with.
        fn delivered(
            socket: std::io::Result<UdpSocket>,
            far: &str,
            peer: impl Fn(u16) -> SocketAddr,
            count: usize,
            segment: usize,
        ) -> Option<usize> {
            let rt = default_runtime().unwrap();
            let runtime = rt.clone();
            let (Ok(socket), Ok(receiver)) = (socket, UdpSocket::bind(far)) else {
                return None;
            };
            let peer = peer(receiver.local_addr().unwrap().port());
            receiver
                .set_read_timeout(Some(Duration::from_millis(200)))
                .unwrap();
            let mut arrived = None;
            rt.block_on(Box::pin(async {
                let (inner, _rx) = new_test_peer_connection().await;
                let mut driver = PeerConnectionDriver::new(
                    inner,
                    Vec::<SocketAddr>::new(),
                    Vec::new(),
                    MulticastDnsMode::Disabled,
                    Vec::new(),
                    RTCIceTransportPolicy::All,
                    false,
                );
                let local = socket.local_addr().unwrap();
                let socket = runtime.wrap_udp_socket(socket).unwrap();
                if socket.max_gso_segments() < count {
                    // Linux offers 64-segment GSO on loopback; elsewhere there is no batch.
                    assert!(
                        !cfg!(target_os = "linux"),
                        "UDP GSO unavailable on loopback"
                    );
                    return;
                }
                driver.udp_sockets.insert(local, socket);
                let writes = (0..count)
                    .map(|_| TaggedBytesMut {
                        now: Instant::now(),
                        transport: TransportContext {
                            local_addr: local,
                            peer_addr: peer,
                            ecn: None,
                            transport_protocol: TransportProtocol::UDP,
                        },
                        message: BytesMut::from(&vec![7u8; segment][..]),
                    })
                    .collect();
                driver.flush_writes(writes).await;

                let mut buf = [0u8; 2048];
                let mut received = 0;
                while let Ok(n) = receiver.recv(&mut buf) {
                    assert_eq!(n, segment);
                    received += 1;
                }
                arrived = Some(received);
            }));
            arrived
        }

        #[test]
        fn a_65508_byte_ipv4_batch_is_sent() {
            // 53 × 1236 = 65508: one byte over IPv4's 65507-byte UDP payload ceiling.
            let Some(arrived) = delivered(
                UdpSocket::bind("127.0.0.1:0"),
                "127.0.0.1:0",
                |port| SocketAddr::from(([127, 0, 0, 1], port)),
                53,
                1236,
            ) else {
                return eprintln!("skipped: no UDP GSO on this host");
            };
            assert_eq!(
                arrived, 53,
                "every datagram of the 65508-byte batch arrives"
            );
        }

        /// `[::]:0` with IPV6_V6ONLY cleared before the bind, so it reaches IPv4 peers whatever
        /// the host's `net.ipv6.bindv6only` default.
        #[cfg(target_os = "linux")]
        fn dual_stack_socket() -> std::io::Result<UdpSocket> {
            use std::os::fd::FromRawFd;

            let check = |result: libc::c_int| {
                if result < 0 {
                    Err(std::io::Error::last_os_error())
                } else {
                    Ok(result)
                }
            };
            // SAFETY: plain socket creation; the descriptor is owned by `socket` below.
            let fd = check(unsafe {
                libc::socket(libc::AF_INET6, libc::SOCK_DGRAM | libc::SOCK_CLOEXEC, 0)
            })?;
            // SAFETY: `fd` is a fresh descriptor nothing else owns.
            let socket = unsafe { UdpSocket::from_raw_fd(fd) };
            let v6_only: libc::c_int = 0;
            // SAFETY: the option value is a live c_int of the length passed.
            check(unsafe {
                libc::setsockopt(
                    fd,
                    libc::IPPROTO_IPV6,
                    libc::IPV6_V6ONLY,
                    (&v6_only as *const libc::c_int).cast(),
                    std::mem::size_of::<libc::c_int>() as libc::socklen_t,
                )
            })?;
            // SAFETY: an all-zero sockaddr_in6 is the unspecified address, port 0.
            let mut any: libc::sockaddr_in6 = unsafe { std::mem::zeroed() };
            any.sin6_family = libc::AF_INET6 as libc::sa_family_t;
            // SAFETY: `any` is a live sockaddr_in6 of the length passed.
            check(unsafe {
                libc::bind(
                    fd,
                    (&any as *const libc::sockaddr_in6).cast(),
                    std::mem::size_of::<libc::sockaddr_in6>() as libc::socklen_t,
                )
            })?;
            Ok(socket)
        }

        /// Linux only: elsewhere IPv6 sockets may default to IPv6-only, and the fixture has no
        /// portable way to clear that before binding.
        #[cfg(target_os = "linux")]
        #[test]
        fn a_65508_byte_batch_to_an_ipv4_mapped_peer_is_sent() {
            // A dual-stack socket sends to a v4-mapped peer as IPv4, under IPv4's ceiling.
            let Some(arrived) = delivered(
                dual_stack_socket(),
                "127.0.0.1:0",
                |port| SocketAddr::new("::ffff:127.0.0.1".parse().unwrap(), port),
                53,
                1236,
            ) else {
                return eprintln!("skipped: no dual-stack socket or UDP GSO on this host");
            };
            assert_eq!(
                arrived, 53,
                "every datagram of the 65508-byte batch arrives"
            );
        }

        #[test]
        fn a_65532_byte_ipv6_batch_is_sent() {
            // 43 × 1524 = 65532: over IPv6's 65527-byte UDP payload ceiling.
            let Some(arrived) = delivered(
                UdpSocket::bind("[::1]:0"),
                "[::1]:0",
                |port| SocketAddr::new("::1".parse().unwrap(), port),
                43,
                1524,
            ) else {
                return eprintln!("skipped: no IPv6 loopback or UDP GSO on this host");
            };
            assert_eq!(
                arrived, 43,
                "every datagram of the 65532-byte batch arrives"
            );
        }
    }
}
