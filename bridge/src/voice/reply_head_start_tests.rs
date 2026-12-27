//! The start of a reply is sent ahead of playing speed (#2020). An interruption
//! still stops it at once, and only what was played counts as heard.
//!
//! The clock stands still here. What arrives was sent at once, however busy the
//! computer is, and what has to wait never comes.

use std::{
    future::Future,
    time::{Duration, Instant},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use tokio::task::yield_now;

use super::edgeinstant::tests::{audio_delta, begin_assistant, send};
use super::end_turn_tests::{fixture, Session};
use super::wire::{BLOCK_BYTES, BLOCK_SAMPLES};

const DEADLINE: Duration = Duration::from_secs(5);
/// Real time in which a block that is sent at once has long arrived.
const QUIET: Duration = Duration::from_millis(50);

/// A paused clock runs on by itself once every task waits, so one never does.
async fn keep_the_clock_still(real: Duration) {
    let started = Instant::now();
    while started.elapsed() < real {
        yield_now().await;
    }
}

async fn at_one_moment(test: impl Future<Output = ()>) {
    tokio::select! {
        () = test => {}
        () = keep_the_clock_still(DEADLINE) => panic!("something had to wait for its time"),
    }
}

async fn open() -> Session {
    Session::open(fixture()["definitions"].clone()).await
}

/// The model says half a second or so, faster than it can be played.
async fn says_twelve_blocks(session: &mut Session, turn: u64) {
    begin_assistant(&mut session.model, turn).await;
    let sound = STANDARD.encode([turn as u8; 2 * BLOCK_BYTES]);
    let samples = 2 * BLOCK_SAMPLES as u64;
    for start in (0..6).map(|delta| delta * samples) {
        send(
            &mut session.model,
            audio_delta(turn, start, samples, &sound),
        )
        .await;
    }
}

async fn hears_block(session: &mut Session, turn: u64) {
    let block = session.heard().await;
    assert_eq!(block["kind"], "response.output_audio.delta", "{block}");
    assert_eq!(block["turn"], turn);
}

async fn hears_the_start_at_once(session: &mut Session, turn: u64) {
    for _ in 0..5 {
        hears_block(session, turn).await;
    }
    hears_nothing(session).await;
}

async fn was_cut_at(session: &mut Session, turn: u64, heard_ms: u64) {
    let told = session.told().await;
    assert_eq!(told["type"], "conversation.item.truncate", "{told}");
    assert_eq!(told["item_id"], format!("item_{turn}"));
    assert_eq!(told["audio_end_ms"], heard_ms);
}

async fn finishes_cancelled(session: &mut Session, turn: u64) {
    let done = json!({"type":"response.done", "turn":turn,
        "response":{"id":format!("resp_{turn}"), "status":"cancelled"}});
    send(&mut session.model, done).await;
}

async fn hears_nothing(session: &mut Session) {
    tokio::select! {
        more = session.heard() => panic!("{more}"),
        () = keep_the_clock_still(QUIET) => {}
    }
}

/// The page played this much of a turn before it went quiet.
fn page(kind: &str, turn: u64, played_ms: u64) -> Value {
    json!({"kind":kind, "turn":turn, "samples":played_ms * 24})
}

#[tokio::test(start_paused = true)]
async fn the_user_cuts_a_reply_short_and_the_next_one_starts_as_fast() {
    at_one_moment(async {
        let mut session = open().await;
        says_twelve_blocks(&mut session, 1).await;
        hears_the_start_at_once(&mut session, 1).await;
        session.send(page("playback.interrupt", 1, 20)).await;
        was_cut_at(&mut session, 1, 20).await;
        finishes_cancelled(&mut session, 1).await;
        says_twelve_blocks(&mut session, 2).await;
        hears_the_start_at_once(&mut session, 2).await;
        session.close().await;
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_program_that_stops_itself_is_told_only_what_was_played() {
    at_one_moment(async {
        let mut session = open().await;
        says_twelve_blocks(&mut session, 1).await;
        hears_the_start_at_once(&mut session, 1).await;
        let stop = json!({"type":"edgeinstant.playback.stop_requested", "turn":1,
            "response_id":"resp_1", "emitted_samples":12 * BLOCK_SAMPLES, "played_samples":0,
            "reason":"yield"});
        send(&mut session.model, stop).await;
        while session.heard().await["kind"] != "output_audio_buffer.cleared" {}
        finishes_cancelled(&mut session, 1).await;
        says_twelve_blocks(&mut session, 2).await;
        hears_nothing(&mut session).await;

        session.send(page("playback.cut_ack", 1, 60)).await;
        was_cut_at(&mut session, 1, 60).await;
        hears_the_start_at_once(&mut session, 2).await;
        session.close().await;
    })
    .await;
}
