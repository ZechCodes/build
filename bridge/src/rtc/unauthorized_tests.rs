//! A device that loses its authority keeps no peer and gets none (#1929),
//! including through an offer that was already on its way when it was lost.

use super::ice_diagnostic_tests::with_ice_credentials;
use super::recording::{AnswerGate, RecordingPeerFactory};
use super::*;
use crate::device_authority::LONGEST_UNCONFIRMED;
use tokio::sync::Semaphore;

/// Real peers, each of whose offers waits at the gate before the peer sees it:
/// registered, and not yet negotiating.
struct PausedPeers {
    real: Arc<WebrtcPeerFactory>,
    gate: Arc<AnswerGate>,
    opened: Mutex<Vec<Arc<PausedPeer>>>,
}

struct PausedPeer {
    real: Arc<dyn SessionPeer>,
    gate: Arc<AnswerGate>,
    closes: Semaphore,
}

impl PausedPeers {
    fn new() -> Arc<Self> {
        let (handler, _) = crate::carrier::testing::reporting_handler();
        let intake = FrameIntake::new(handler, crate::transport::generate_transport_keypair());
        Arc::new(PausedPeers {
            real: WebrtcPeerFactory::new(intake, IcePolicy::default()),
            gate: AnswerGate::new(),
            opened: Mutex::default(),
        })
    }

    fn latest(&self) -> Arc<PausedPeer> {
        self.opened.lock().unwrap().last().unwrap().clone()
    }
}

impl SessionPeerFactory for PausedPeers {
    fn open(&self, session_id: &str) -> Result<Arc<dyn SessionPeer>, RtcError> {
        let peer = Arc::new(PausedPeer {
            real: self.real.open(session_id)?,
            gate: self.gate.clone(),
            closes: Semaphore::new(0),
        });
        self.opened.lock().unwrap().push(peer.clone());
        Ok(peer)
    }
}

impl PausedPeer {
    async fn closed(&self) {
        self.closes.acquire().await.unwrap().forget();
    }

    /// Whether the real peer has a connection: only then does it take a
    /// candidate.
    async fn is_negotiating(&self) -> bool {
        let candidate = json!({ "candidate": "" });
        !matches!(
            self.real.add_remote_candidate(candidate).await,
            Err(RtcError::NoPeer(_))
        )
    }
}

#[async_trait]
impl SessionPeer for PausedPeer {
    async fn answer(
        &self,
        offer_sdp: &str,
        ice_servers: &[Value],
        signaling: SessionSender,
    ) -> Result<String, RtcError> {
        self.gate.hold().await;
        self.real.answer(offer_sdp, ice_servers, signaling).await
    }

    async fn add_remote_candidate(&self, candidate: Value) -> Result<(), RtcError> {
        self.real.add_remote_candidate(candidate).await
    }

    async fn close(&self) {
        self.real.close().await;
        self.closes.add_permits(1);
    }
}

fn browser_offer() -> String {
    use rtc::peer_connection::RTCPeerConnectionBuilder;

    let mut browser = RTCPeerConnectionBuilder::new().build().unwrap();
    browser.create_data_channel("app", None).unwrap();
    browser.create_offer(None).unwrap().sdp
}

type Answering = tokio::task::JoinHandle<Result<String, RtcError>>;

/// Offer from a blocking thread, the way a frame handler does.
fn offer(peers: &Arc<SessionPeers>, sender: &SessionSender, sdp: String) -> Answering {
    let (peers, sender) = (Arc::clone(peers), sender.clone());
    tokio::task::spawn_blocking(move || peers.offer(&sdp, &[], sender))
}

fn unauthorized(answered: Result<String, RtcError>) {
    assert!(
        matches!(answered, Err(RtcError::Unauthorized)),
        "{answered:?}"
    );
}

/// The offer went with its connection.
fn ended(answered: Result<String, RtcError>) {
    assert!(matches!(answered, Err(RtcError::Closed(_))), "{answered:?}");
}

fn living_by(
    authority: &DeviceAuthority,
    factory: Arc<dyn SessionPeerFactory>,
) -> Arc<SessionPeers> {
    let driver = tokio::runtime::Handle::current();
    SessionPeers::with_authority(factory, driver, authority.clone())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_first_offer_paused_across_the_refusal_connects_nothing() {
    let (authority, factory) = (DeviceAuthority::default(), PausedPeers::new());
    let peers = living_by(&authority, factory.clone());
    let sender = SessionSender::detached("first");
    let paused = offer(&peers, &sender, browser_offer());
    factory.gate.wait_until_answering().await;
    let peer = factory.latest();

    authority.refused();
    peer.closed().await;
    factory.gate.open();

    ended(paused.await.unwrap());
    assert!(!peer.is_negotiating().await, "the closed peer connected");
    assert_eq!(peers.count(), 0);
    assert!(!authority.holds_a_peer());

    unauthorized(offer(&peers, &sender, browser_offer()).await.unwrap());
    authority.confirmed();
    offer(&peers, &sender, browser_offer())
        .await
        .unwrap()
        .expect("an accepted heartbeat lets the device connect again");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_ice_restart_paused_across_the_refusal_connects_nothing() {
    let (authority, factory) = (DeviceAuthority::default(), PausedPeers::new());
    let peers = living_by(&authority, factory.clone());
    let sender = SessionSender::detached("restart");
    let sdp = browser_offer();
    let first = offer(&peers, &sender, sdp.clone());
    factory.gate.wait_until_answering().await;
    factory.gate.release();
    first.await.unwrap().unwrap();
    let peer = factory.latest();
    assert!(peer.is_negotiating().await);

    let restart = with_ice_credentials(&sdp, "restarted", "restarted-password-0123456789");
    let paused = offer(&peers, &sender, restart);
    factory.gate.wait_until_answering().await;
    authority.refused();
    peer.closed().await;
    factory.gate.open();

    ended(paused.await.unwrap());
    assert!(!peer.is_negotiating().await, "the closed peer reconnected");
    assert_eq!(peers.count(), 0);
}

/// The page's own close, not a refusal: an offer it overtook used to rebuild
/// the connection on a peer that had left the registry, out of reach of every
/// later cutoff. Nor does that offer touch the peer the page opened next.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_offer_a_close_overtook_connects_nothing() {
    let (authority, factory) = (DeviceAuthority::default(), PausedPeers::new());
    let peers = living_by(&authority, factory.clone());
    let sender = SessionSender::detached("overtaken");
    let overtaken = offer(&peers, &sender, browser_offer());
    factory.gate.wait_until_answering().await;
    let closed = factory.latest();
    {
        let (peers, sender) = (peers.clone(), sender.clone());
        let closing = tokio::task::spawn_blocking(move || peers.close(&sender));
        closing.await.unwrap().unwrap();
    }
    let next = offer(&peers, &sender, browser_offer());
    factory.gate.wait_until_answering().await;
    let fresh = factory.latest();

    // Once for each of the two offers waiting.
    factory.gate.open();
    factory.gate.release();
    ended(overtaken.await.unwrap());
    assert!(!closed.is_negotiating().await);
    next.await.unwrap().unwrap();
    assert!(fresh.is_negotiating().await);
    assert_eq!(peers.count(), 1);

    authority.refused();
    fresh.closed().await;
    assert!(!fresh.is_negotiating().await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_peer_built_while_the_refusal_lands_is_never_registered() {
    let (authority, factory) = (DeviceAuthority::default(), RecordingPeerFactory::new());
    let peers = living_by(&authority, factory.clone());
    factory.on_open({
        let authority = authority.clone();
        move || authority.refused()
    });

    let sender = SessionSender::detached("building");
    unauthorized(offer(&peers, &sender, "v=0".into()).await.unwrap());

    let built = factory.peer_of("building").unwrap();
    assert!(built.is_closed());
    assert!(built.offers().is_empty());
    assert_eq!(peers.count(), 0);
}

/// Between the refusal and the cutoff the peer is still registered. With no
/// cutoff running, that moment holds still.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_peer_about_to_be_ended_takes_no_more_offers() {
    let (authority, factory) = (DeviceAuthority::default(), RecordingPeerFactory::new());
    let peers = SessionPeers::built(factory.clone(), None, authority.clone());
    let sender = SessionSender::detached("riding");
    let first = offer(&peers, &sender, "v=0".into());
    first.await.unwrap().unwrap();

    authority.refused();
    unauthorized(offer(&peers, &sender, "v=1".into()).await.unwrap());
    assert_eq!(factory.peer_of("riding").unwrap().offers().len(), 1);
}

/// An outage ends nothing until the limit, then ends everything and opens
/// nothing until the api answers.
#[tokio::test(start_paused = true)]
async fn an_outage_ends_every_peer_only_once_the_limit_is_up() {
    let (authority, factory) = (DeviceAuthority::default(), RecordingPeerFactory::new());
    let peers = living_by(&authority, factory.clone());
    let sessions = ["one", "two"].map(SessionSender::detached);
    for sender in &sessions {
        let opening = offer(&peers, sender, "v=0".into());
        opening.await.unwrap().unwrap();
    }

    authority.asked();
    tokio::time::sleep(LONGEST_UNCONFIRMED - Duration::from_secs(1)).await;
    let restart = offer(&peers, &sessions[0], "v=1".into());
    restart.await.unwrap().unwrap();
    assert_eq!(peers.count(), 2, "a shorter outage ends nothing");

    tokio::time::sleep(Duration::from_secs(1)).await;
    for sender in &sessions {
        let peer = factory.peer_of(sender.session_id()).unwrap();
        peer.closed().await;
    }
    assert_eq!(peers.count(), 0);
    unauthorized(offer(&peers, &sessions[0], "v=2".into()).await.unwrap());

    authority.confirmed();
    let again = offer(&peers, &sessions[0], "v=3".into());
    again.await.unwrap().unwrap();
}

#[tokio::test(start_paused = true)]
async fn signed_in_peer_survives_silence_but_not_a_refusal() {
    let (authority, factory) = (DeviceAuthority::default(), RecordingPeerFactory::new());
    let peers = living_by(&authority, factory.clone());
    let sender = SessionSender::detached("signed-in");
    let opening = sender.opening();
    opening
        .bind_rtc_session(Some(uuid::Uuid::new_v4()))
        .unwrap();
    offer(&peers, &sender, "v=0".into()).await.unwrap().unwrap();
    let peer = factory.peer_of(sender.session_id()).unwrap();

    authority.asked();
    tokio::time::sleep(LONGEST_UNCONFIRMED * 2).await;
    assert_eq!(peers.count(), 1);
    assert!(!peer.is_closed());
    authority.refused();
    peer.closed().await;
    assert_eq!(peers.count(), 0);
}

/// The issuer can answer after a peer has opened or while another is still
/// answering. Nothing on the app or relay socket needs to be alive to ask.
struct Decide {
    target: uuid::Uuid,
    asked: Semaphore,
    deny: Semaphore,
}

#[async_trait]
impl crate::device_authority::SessionCheck for Decide {
    async fn refused(&self, id: uuid::Uuid) -> bool {
        if self.target != id {
            return false;
        }
        self.asked.add_permits(1);
        self.deny.acquire().await.unwrap().forget();
        true
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_refusal_closes_matching_live_and_pending_peers_without_the_relay() {
    let target = uuid::Uuid::new_v4();
    let check = Arc::new(Decide {
        target,
        asked: Semaphore::new(0),
        deny: Semaphore::new(0),
    });
    let authority = DeviceAuthority::checking(check.clone());
    let factory = PausedPeers::new();
    let peers = living_by(&authority, factory.clone());
    let start = |name, id| {
        let sender = SessionSender::detached(name);
        sender.opening().bind_rtc_session(Some(id)).unwrap();
        let task = offer(&peers, &sender, browser_offer());
        (task, sender)
    };

    let (other, sibling) = start("other", uuid::Uuid::new_v4());
    factory.gate.wait_until_answering().await;
    let independent = factory.latest();
    factory.gate.release();
    other.await.unwrap().unwrap();

    let (first, sender) = start("first", target);
    factory.gate.wait_until_answering().await;
    let live = factory.latest();
    factory.gate.release();
    first.await.unwrap().unwrap();
    let (paused, pending_sender) = start("pending", target);
    factory.gate.wait_until_answering().await;
    let pending = factory.latest();
    check.asked.acquire_many(2).await.unwrap().forget();
    check.deny.add_permits(1);
    tokio::time::timeout(Duration::from_secs(5), async {
        live.closed().await;
        pending.closed().await;
    })
    .await
    .unwrap();
    factory.gate.open();
    ended(paused.await.unwrap());
    assert!(!sender.opening().is_open());
    assert!(!pending_sender.opening().is_open());
    assert!(sibling.opening().is_open());
    assert!(independent.is_negotiating().await);
    assert_eq!(peers.count(), 1);
    assert!(matches!(
        offer(&peers, &sender, browser_offer()).await.unwrap(),
        Err(RtcError::Ended(_))
    ));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn turn_renewal_refusal_during_construction_fences_only_that_sign_in() {
    let target = uuid::Uuid::new_v4();
    let check = Arc::new(Decide {
        target,
        asked: Semaphore::new(0),
        deny: Semaphore::new(0),
    });
    let factory = RecordingPeerFactory::new();
    let peers = living_by(&DeviceAuthority::checking(check.clone()), factory.clone());
    let signed = |name, id| {
        let sender = SessionSender::detached(name);
        sender.opening().bind_rtc_session(Some(id)).unwrap();
        sender
    };
    let a = signed("live", target);
    let b = signed("building", target);
    let other = signed("other", uuid::Uuid::new_v4());
    for sender in [&a, &other] {
        offer(&peers, sender, "v=0".into()).await.unwrap().unwrap();
    }
    check.asked.acquire().await.unwrap().forget();
    let live = factory.peer_of("live").unwrap();
    let runtime = tokio::runtime::Handle::current();
    factory.on_open(move || {
        check.deny.add_permits(1);
        runtime.block_on(live.closed());
    });
    let result = offer(&peers, &b, "v=0".into()).await.unwrap();
    unauthorized(result);
    assert!(factory.peer_of("building").unwrap().is_closed());
    assert!(!a.opening().is_open());
    assert!(other.opening().is_open());
    assert_eq!(peers.count(), 1);
    offer(&peers, &other, "v=1".into()).await.unwrap().unwrap();
}
