//! #1549's held-lock exercise: several HTTP clients and several WebRTC
//! sessions on one shared wire pool keep greeting and re-subscribing
//! through a real app-mutex hold (60 s by default), with ordinary dispatch
//! saturated. One HTTP client and one WebRTC session first connect after
//! saturation; every HTTP session lease is renewed through
//! `Sessions::resume` each round. A change published on the bus during the
//! hold reaches every client exactly once, and the first change after the
//! hold reaches them all too.
//!
//! This drives the production intake in process — `ExecutionService` for
//! HTTP and `FrameIntake` for WebRTC — with in-memory sinks; it does not
//! run the REST routes or an SSE stream over a socket.
//!
//! Ignored by default because it takes the hold's length. Run it with
//!
//! ```text
//! cargo test --lib reconnect_storm -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! `RECONNECT_HOLD_SECS` shortens or lengthens the hold.

use super::session_control::{
    all_state, http_caller, reconnect_state, saturate, HeldApp, HttpClient, PROMPT,
};
use super::*;
use crate::carrier::testing::{client_request, session_init, ChannelWire};
use crate::carrier::FrameIntake;

const HTTP_CLIENTS: usize = 6;
const WEBRTC_SESSIONS: usize = 3;
/// How often every client greets and renews during the hold.
const ROUND: Duration = Duration::from_secs(5);
const SUBSCRIPTION: &str = "s-live";

fn hold_length() -> Duration {
    let seconds = std::env::var("RECONNECT_HOLD_SECS")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(60);
    Duration::from_secs(seconds)
}

/// One WebRTC session on its own wire, all served by one intake.
pub(in crate::app::tests) struct WebRtcClient {
    wire: ChannelWire,
    session_id: String,
    key: String,
    sent: usize,
    /// Board changes seen on the wire, beside replies or on their own.
    board_changes: usize,
}

impl WebRtcClient {
    pub(in crate::app::tests) async fn open(
        intake: &FrameIntake,
        keys: &crate::transport::KeyPairB64,
        n: usize,
    ) -> Self {
        let mut wire = ChannelWire::open();
        let key = crate::transport::generate_session_key();
        let session_id = format!("rtc-{n}");
        let init = session_init(&session_id, &keys.public_key_b64, &key);
        wire.open_session(intake, &session_id, &init).unwrap();
        tokio::time::timeout(PROMPT, wire.outbound.recv())
            .await
            .unwrap()
            .unwrap();
        Self {
            wire,
            session_id,
            key,
            sent: 0,
            board_changes: 0,
        }
    }

    /// Send `method` and wait for its reply; the pushes seen on the way are
    /// returned beside it.
    pub(in crate::app::tests) async fn answer(
        &mut self,
        intake: &FrameIntake,
        method: &str,
        params: Value,
    ) -> Value {
        self.sent += 1;
        let id = format!("{method}-{}", self.sent);
        let request = json!({"id": id, "method": method, "params": params});
        let frame = client_request(&self.key, &self.session_id, "data", request);
        tokio::time::timeout(PROMPT, self.wire.accept(intake, frame))
            .await
            .unwrap_or_else(|_| panic!("{}: intake waited for {method}", self.session_id))
            .unwrap();
        let deadline = tokio::time::Instant::now() + PROMPT;
        loop {
            let encrypted = tokio::time::timeout_at(deadline, self.wire.outbound.recv())
                .await
                .unwrap_or_else(|_| panic!("{}: {method} unanswered", self.session_id))
                .unwrap();
            let payload = crate::carrier::SessionSender::decrypt_push(&self.key, &encrypted);
            // The receipt (`accepted`) shares the id; the reply carries `ok`.
            if payload["id"] == id.as_str() && payload.get("ok").is_some() {
                return payload;
            }
            self.board_changes += usize::from(is_board_change(&payload));
        }
    }

    /// Count the board changes that arrive before `until`.
    async fn count_changes(&mut self, until: tokio::time::Instant) {
        while let Ok(Some(encrypted)) =
            tokio::time::timeout_at(until, self.wire.outbound.recv()).await
        {
            let payload = crate::carrier::SessionSender::decrypt_push(&self.key, &encrypted);
            self.board_changes += usize::from(is_board_change(&payload));
        }
    }
}

fn is_board_change(push: &Value) -> bool {
    push["type"] == "changes"
        && push["subscription_id"] == SUBSCRIPTION
        && push["items"].as_array().is_some_and(|items| {
            items
                .iter()
                .any(|item| item["entity_id"] == crate::changes::BOARD_ITEM_ID)
        })
}

fn assert_greeted(who: &str, hello: &Value) {
    assert_eq!(hello["ok"], true, "{who}: {hello}");
    assert_eq!(hello["result"]["push_events"], true, "{who}: {hello}");
}

fn assert_renewed(who: &str, subscribed: &Value) {
    assert_eq!(subscribed["ok"], true, "{who}: {subscribed}");
    assert_eq!(
        subscribed["result"]["subscription_id"], SUBSCRIPTION,
        "{who}"
    );
}

/// One HTTP client and the board changes its event stream has carried.
struct HttpSeat {
    client: HttpClient,
    board_changes: usize,
}

impl HttpSeat {
    fn open(service: &Arc<crate::execution::ExecutionService>) -> Self {
        Self {
            client: HttpClient::open(service),
            board_changes: 0,
        }
    }

    /// Renew the session lease, greet and re-subscribe, all within PROMPT.
    async fn reconnect(&mut self, who: &str) {
        let sessions = self.client.service.sessions();
        let renewed = sessions
            .resume(http_caller(), self.client.session.id())
            .unwrap_or_else(|error| panic!("{who}: lease renewal refused: {error:?}"));
        assert_eq!(renewed.id(), self.client.session.id(), "{who}");
        let hello = self.client.answer("session.hello", json!({}), PROMPT).await;
        assert_greeted(who, &hello);
        let subscribed = self
            .client
            .answer("changes.subscribe", all_state(SUBSCRIPTION), PROMPT)
            .await;
        assert_renewed(who, &subscribed);
        self.count_changes();
    }

    fn count_changes(&mut self) {
        while let Ok(pushed) = self.client.pushed.try_recv() {
            self.board_changes += usize::from(is_board_change(pushed.payload()));
        }
    }
}

/// Every client's board-change count, named.
fn board_counts(http: &[HttpSeat], rtc: &[WebRtcClient]) -> Vec<(String, usize)> {
    let http = http
        .iter()
        .enumerate()
        .map(|(n, seat)| (format!("http-{n}"), seat.board_changes));
    let rtc = rtc
        .iter()
        .map(|client| (client.session_id.clone(), client.board_changes));
    http.chain(rtc).collect()
}

async fn reconnect_everyone(http: &mut [HttpSeat], rtc: &mut [WebRtcClient], intake: &FrameIntake) {
    for (n, seat) in http.iter_mut().enumerate() {
        seat.reconnect(&format!("http-{n}")).await;
    }
    for client in rtc {
        let who = client.session_id.clone();
        let hello = client.answer(intake, "session.hello", json!({})).await;
        assert_greeted(&who, &hello);
        let renewed = client
            .answer(intake, "changes.subscribe", all_state(SUBSCRIPTION))
            .await;
        assert_renewed(&who, &renewed);
    }
}

/// Let pushes in flight land, then count them on every client.
async fn settle_changes(http: &mut [HttpSeat], rtc: &mut [WebRtcClient], wait: Duration) {
    let until = tokio::time::Instant::now() + wait;
    for client in rtc.iter_mut() {
        client.count_changes(until).await;
    }
    tokio::time::sleep_until(until).await;
    for seat in http {
        seat.count_changes();
    }
}

#[ignore = "holds the app mutex for RECONNECT_HOLD_SECS (60 s by default)"]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reconnect_storm_survives_a_held_app_and_catches_up() {
    let temp = tempfile::tempdir().unwrap();
    let state = reconnect_state(temp.path());
    let bus = state.lock().unwrap().changes();
    let keys = crate::transport::generate_transport_keypair();
    let intake = FrameIntake::with_pool(AppState::handler(state.clone()), keys.clone(), 1, 1);
    let service = intake.execution();
    let busy = HttpClient::open(&service);
    let mut http: Vec<HttpSeat> = (0..HTTP_CLIENTS)
        .map(|_| HttpSeat::open(&service))
        .collect();
    let mut rtc = Vec::new();
    for n in 0..WEBRTC_SESSIONS {
        rtc.push(WebRtcClient::open(&intake, &keys, n).await);
    }

    let hold = hold_length();
    let app = HeldApp::hold(&state);
    let held_at = std::time::Instant::now();
    let held_calls = saturate(&busy).await;
    // Clients whose first connection meets a held app and a full queue.
    http.push(HttpSeat::open(&service));
    rtc.push(WebRtcClient::open(&intake, &keys, WEBRTC_SESSIONS).await);
    let clients = http.len() + rtc.len();

    let mut rounds = 0;
    let mut slowest = Duration::ZERO;
    let mut published_at = None;
    while rounds == 0 || held_at.elapsed() + ROUND <= hold {
        let round = std::time::Instant::now();
        reconnect_everyone(&mut http, &mut rtc, &intake).await;
        slowest = slowest.max(round.elapsed());
        rounds += 1;
        if published_at.is_none() {
            // A change a service publishes while the app is held: on the
            // bus, which takes no app lock.
            settle_changes(&mut http, &mut rtc, Duration::from_millis(500)).await;
            for (who, seen) in board_counts(&http, &rtc) {
                assert_eq!(seen, 0, "{who}: a board change before any was published");
            }
            bus.note_board_lists(crate::changes::BoardLists::default());
            published_at = Some(held_at.elapsed());
        }
        tokio::time::sleep(ROUND.saturating_sub(round.elapsed())).await;
    }
    settle_changes(&mut http, &mut rtc, Duration::ZERO).await;
    let during_hold = board_counts(&http, &rtc);
    tokio::time::sleep(hold.saturating_sub(held_at.elapsed())).await;
    let held_for = held_at.elapsed();
    drop(app);
    for (mut call, mut replies) in held_calls {
        tokio::time::timeout(Duration::from_secs(30), call.reply())
            .await
            .expect("the saturating calls drain once the app is free")
            .unwrap();
        let reply = replies
            .recv()
            .await
            .expect("the held call's reply sink stays open");
        assert_eq!(reply.payload()["ok"], true, "{}", reply.payload());
    }

    // The change published during the hold reached every client once.
    settle_changes(&mut http, &mut rtc, Duration::from_secs(2)).await;
    for (who, seen) in board_counts(&http, &rtc) {
        assert_eq!(
            seen, 1,
            "{who}: the change published during the hold, {seen} times"
        );
    }

    // Catch-up: the first change after the hold reaches every client on the
    // subscription it renewed while the app was held.
    state.lock().unwrap().note_board_changed();
    settle_changes(&mut http, &mut rtc, Duration::from_secs(10)).await;
    for (who, seen) in board_counts(&http, &rtc) {
        assert!(seen >= 2, "{who}: no change after the hold ({seen} in all)");
    }
    eprintln!(
        "reconnect storm: held {held_for:?}, {rounds} rounds of lease renewal+hello+subscribe for {clients} clients (2 first connected during the hold), slowest round {slowest:?}; change published at {published_at:?}, delivered during the hold: {during_hold:?}",
    );
    assert!(held_for >= hold, "{held_for:?}");
}
