//! Voice goes on after either side of it is held up for a moment, and nothing
//! from before the hold-up is heard late.

use std::{future::Future, time::Duration};

use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{future::join_all, StreamExt};
use serde_json::{json, Value};
use tokio::{
    net::TcpStream,
    task::yield_now,
    time::{advance, sleep, timeout, Instant},
};
use tokio_tungstenite::{tungstenite::Message, WebSocketStream};

use super::{
    ignored_speech::Session,
    page_clock::tests::{OWN_TIME, SLEPT_MS},
};

const BLOCK_MS: i64 = 40;
const LATE: u8 = 11;
const LIVE: u8 = 29;

pub(super) async fn for_each_stall<T: From<u16>, F: Future<Output = ()>>(test: impl Fn(T) -> F) {
    let all = join_all([500, 1000, 2000, 3000].map(|ms| test(ms.into())));
    in_own_time(15, all).await;
}

/// A test's own time ends with it, also when it fails.
struct OwnTime;

impl OwnTime {
    fn begin() -> Self {
        tokio::time::pause();
        OWN_TIME.set(Some(Instant::now()));
        Self
    }
}

impl Drop for OwnTime {
    fn drop(&mut self) {
        OWN_TIME.set(None);
        tokio::time::resume();
    }
}

/// Run a test in its own time, which goes on once everybody has done what there
/// is to do. So nobody is late on a slow computer. Tokio's own way to skip time
/// doesn't wait for what is on its way through a socket.
pub(super) async fn in_own_time<T>(seconds: u64, test: impl Future<Output = T>) -> T {
    let _own_time = OwnTime::begin();
    let time_goes_on = async {
        loop {
            // One message may lead to the next, over several sockets.
            for _ in 0..8 {
                yield_now().await;
            }
            advance(Duration::from_millis(1)).await;
        }
    };
    tokio::select! {
        done = timeout(Duration::from_secs(seconds), test) => done.unwrap(),
        () = time_goes_on => unreachable!(),
    }
}

#[test]
fn a_test_that_fails_leaves_its_own_time() {
    let failed = std::panic::catch_unwind(|| {
        tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap()
            .block_on(in_own_time(1, async {
                assert!(OWN_TIME.get().is_none(), "this fails on purpose");
            }));
    });
    assert!(failed.is_err());
    assert!(OWN_TIME.get().is_none());
}

async fn pause(ms: i64) {
    sleep(Duration::from_millis(ms.unsigned_abs())).await;
}

/// The microphone's sound the model gets, by its mark, up to this one.
async fn heard_until(model: &mut WebSocketStream<TcpStream>, last: u8) -> Vec<u8> {
    let mut marks = Vec::new();
    while let Some(mark) = next_heard(model).await {
        if mark == last {
            return marks;
        }
        marks.push(mark);
    }
    panic!("the session ended after {marks:?}");
}

/// The mark of the next sound the model gets, unless the bridge leaves it.
async fn next_heard(model: &mut WebSocketStream<TcpStream>) -> Option<u8> {
    while let Some(Ok(Message::Text(event))) = model.next().await {
        let event: Value = serde_json::from_str(&event).unwrap();
        if event["type"] == "input_audio_buffer.append" {
            let audio = STANDARD.decode(event["audio"].as_str().unwrap()).unwrap();
            return Some(audio[0]);
        }
    }
    None
}

/// Everything that was said during a hold-up comes at once. The newest of it is
/// no older than sound may be, and is marked as live.
async fn catches_up(session: &mut Session, ms: i64) {
    for age in (0..ms / BLOCK_MS).rev().map(|block| block * BLOCK_MS) {
        let mark = if age >= 500 { LATE } else { LIVE };
        session.sends_a_block(mark, age).await;
    }
}

#[tokio::test]
async fn speech_held_up_on_the_way_is_dropped_and_the_next_is_heard() {
    for_each_stall(|ms| async move {
        let mut session = Session::open().await;
        session.speak(1).await;
        pause(ms).await;
        catches_up(&mut session, ms).await;
        session.speak(2).await;
        let heard = heard_until(&mut session.model, 2).await;
        assert_eq!(heard[0], 1);
        assert!(heard.len() > 5, "{ms} ms: {heard:?}");
        assert!(!heard.contains(&LATE), "{ms} ms: {heard:?}");
    })
    .await;
}

#[tokio::test]
async fn speech_goes_on_when_the_page_left_out_what_it_could_not_send() {
    for_each_stall(|ms| async move {
        let mut session = Session::open().await;
        session.speak(1).await;
        pause(ms).await;
        for block in 0..4 {
            session
                .sends_a_block(LATE, ms + 500 - block * BLOCK_MS)
                .await;
        }
        session.leaves_out(ms.unsigned_abs() / 40);
        session.speak(LIVE).await;
        assert_eq!(heard_until(&mut session.model, LIVE).await, [1], "{ms} ms");
    })
    .await;
}

/// The stall may begin before the microphone was closed, or while it was.
#[tokio::test]
async fn speech_held_up_around_a_mute_is_never_heard() {
    for_each_stall(|ms| async move {
        let mut session = Session::open().await;
        session.speak(1).await;
        pause(ms).await;
        catches_up(&mut session, ms.min(440)).await;
        session.opens_microphone(false).await;
        session.opens_microphone(true).await;
        for block in 0..8 {
            session.sends_a_block(LATE, 1000 - block * BLOCK_MS).await;
        }
        session.speak(2).await;
        let heard = heard_until(&mut session.model, 2).await;
        assert!(!heard.contains(&LATE), "{ms} ms: {heard:?}");
    })
    .await;
}

#[tokio::test]
async fn voice_ends_and_says_so_when_the_sound_stays_late() {
    let test = async {
        let mut session = Session::open().await;
        session.speak(1).await;
        let ending = loop {
            session.sends_a_block(LATE, 1500).await;
            let wait = Duration::from_millis(BLOCK_MS.unsigned_abs());
            if let Ok(ending) = timeout(wait, session.ending()).await {
                break ending;
            }
        };
        assert_eq!(ending, "slow_connection");
        assert_eq!(next_heard(&mut session.model).await, Some(1));
        assert_eq!(next_heard(&mut session.model).await, None);
    };
    in_own_time(15, test).await;
}

#[tokio::test]
async fn sound_from_before_the_bridge_slept_is_not_heard_after_it() {
    let test = async {
        let mut session = Session::open().await;
        session.speak(1).await;
        // The page goes on, so its clock shows the time that the bridge slept.
        SLEPT_MS.set(60_000);
        session.sends_a_block(LATE, 60_000).await;
        session.sends_a_block(LATE, 2_000).await;
        session.speak(LIVE).await;
        SLEPT_MS.set(0);
        assert_eq!(heard_until(&mut session.model, LIVE).await, [1]);
    };
    in_own_time(5, test).await;
}

/// A page from before the clock is served as it was.
#[tokio::test]
async fn an_earlier_page_gives_no_time_and_must_leave_nothing_out() {
    let test = async {
        for wrong in [
            json!({"kind":"build.clock", "id":1, "at":5}),
            json!({"kind":"build.input_gate", "open":true, "at":5}),
        ] {
            let mut session = Session::open_earlier_page().await;
            session.tell(wrong).await;
            assert_eq!(session.ending().await, "protocol");
        }
        let mut session = Session::open_earlier_page().await;
        session.opens_microphone(true).await;
        session.speak(LIVE).await;
        assert!(heard_until(&mut session.model, LIVE).await.is_empty());
        session.leaves_out(1);
        session.speak(LIVE).await;
        assert_eq!(session.ending().await, "protocol");
    };
    in_own_time(5, test).await;
}

/// The clock comes once, and before any sound.
#[tokio::test]
async fn a_page_has_a_clock_from_the_start_or_not_at_all() {
    let test = async {
        let mut session = Session::open_earlier_page().await;
        session.opens_microphone(true).await;
        session.speak(1).await;
        session
            .tell(json!({"kind":"build.clock", "id":0, "at":5}))
            .await;
        assert_eq!(session.ending().await, "protocol");
    };
    in_own_time(5, test).await;
}
