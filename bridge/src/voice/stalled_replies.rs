//! A reply goes on after either side of the bridge is held up for a moment. It
//! has a gap then, and not a delay.

use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::{
    net::TcpStream,
    time::{interval, sleep, timeout, Instant},
};
use tokio_tungstenite::{tungstenite::Message, WebSocketStream};

use super::edgeinstant::tests::{begin_assistant, send};
use super::ignored_speech::Session;
use super::stalls::for_each_stall;
use super::{uplink::BLOCK_MS, wire::BLOCK_BYTES, BLOCK_SAMPLES};

async fn pause(ms: u64) {
    sleep(Duration::from_millis(ms)).await;
}

async fn next_event(model: &mut WebSocketStream<TcpStream>) -> Value {
    let message = model.next().await.expect("the session ended").unwrap();
    serde_json::from_str(message.to_text().unwrap()).unwrap()
}

async fn truncated(model: &mut WebSocketStream<TcpStream>) -> (String, u64) {
    loop {
        let event = next_event(model).await;
        if event["type"] == "conversation.item.truncate" {
            let item = event["item_id"].as_str().unwrap().to_owned();
            return (item, event["audio_end_ms"].as_u64().unwrap());
        }
    }
}

/// Two blocks of a reply, each marked with its place in it, counted from 1.
async fn says(model: &mut WebSocketStream<TcpStream>, turn: u64, first: u64) {
    let pcm: Vec<u8> = [first + 1, first + 2]
        .into_iter()
        .flat_map(|mark| [u8::try_from(mark).unwrap(); BLOCK_BYTES])
        .collect();
    let start = first * BLOCK_SAMPLES as u64;
    let delta = json!({"type":"response.output_audio.delta", "turn":turn,
        "response_id":format!("resp_{turn}"), "item_id":format!("item_{turn}"), "output_index":0,
        "content_index":0, "rate":24000, "sample_start":start,
        "sample_end":start + 2 * BLOCK_SAMPLES as u64, "delta":STANDARD.encode(pcm)});
    send(model, delta).await;
}

/// The model stops itself after this many blocks, because the user spoke.
async fn is_interrupted(model: &mut WebSocketStream<TcpStream>, turn: u64, blocks: u64) {
    let response = format!("resp_{turn}");
    let samples = blocks * BLOCK_SAMPLES as u64;
    let stop = json!({"type":"edgeinstant.playback.stop_requested", "turn":turn,
        "response_id":response, "emitted_samples":samples, "played_samples":0, "reason":"yield"});
    send(model, stop).await;
    let done = json!({"type":"response.done", "turn":turn,
        "response":{"id":response, "status":"cancelled"}});
    send(model, done).await;
}

/// The next sound that the page is sent: its turn, its place and its mark.
async fn next_sound(session: &mut Session) -> (u64, u64, u8) {
    let frame = session.shown("response.output_audio.delta").await;
    let pcm = STANDARD.decode(frame["delta"].as_str().unwrap()).unwrap();
    let [turn, start] = ["turn", "start"].map(|name| frame[name].as_u64().unwrap());
    (turn, start, pcm[0])
}

#[tokio::test]
async fn a_reply_goes_on_without_added_delay_after_the_page_is_held_up() {
    for_each_stall(|ms: u64| async move {
        let mut session = Session::open().await;
        let (mut page_side, blocks) = (0, (ms + 2000) / BLOCK_MS);
        let began = Instant::now();
        begin_assistant(&mut session.model, 1).await;
        let Session { page, model, .. } = session;
        let talking = tokio::spawn(async move {
            let mut model = model;
            let mut pace = interval(Duration::from_millis(2 * BLOCK_MS));
            for first in (0..blocks).step_by(2) {
                pace.tick().await;
                says(&mut model, 1, first).await;
            }
            model
        });
        pause(ms).await;
        let mut page = page;
        loop {
            let message = page.next().await.expect("the session ended").unwrap();
            let Message::Binary(frame) = message else {
                continue;
            };
            let frame: Value = serde_json::from_slice(&frame).unwrap();
            assert_ne!(frame["kind"], "error", "{ms} ms: {frame}");
            if frame["kind"] != "response.output_audio.delta" {
                continue;
            }
            assert_eq!(frame["start"], page_side, "the page ends voice at a gap");
            page_side += BLOCK_SAMPLES as u64;
            let pcm = STANDARD.decode(frame["delta"].as_str().unwrap()).unwrap();
            if u64::from(pcm[0]) == blocks {
                break;
            }
        }
        let spoken = Duration::from_millis(blocks * BLOCK_MS);
        assert!(began.elapsed() < spoken + Duration::from_secs(1), "{ms} ms");
        drop(talking.await.unwrap());
    })
    .await;
}

#[tokio::test]
async fn a_reply_goes_on_after_the_models_sound_is_held_up() {
    for_each_stall(|ms: u64| async move {
        let mut session = Session::open().await;
        begin_assistant(&mut session.model, 1).await;
        let held_up = 12 + ms.div_ceil(2 * BLOCK_MS) * 2;
        for first in (0..held_up).step_by(2) {
            says(&mut session.model, 1, first).await;
        }
        let mut next = 0;
        loop {
            let (turn, start, mark) = next_sound(&mut session).await;
            assert_eq!((turn, start), (1, next));
            next += BLOCK_SAMPLES as u64;
            if u64::from(mark) == held_up {
                break;
            }
        }
    })
    .await;
}

#[tokio::test]
async fn an_interruption_during_a_stall_leaves_none_of_the_old_reply() {
    for_each_stall(|ms: u64| async move {
        let mut session = Session::open().await;
        begin_assistant(&mut session.model, 1).await;
        let blocks = ms / (2 * BLOCK_MS) * 2;
        for first in (0..blocks).step_by(2) {
            says(&mut session.model, 1, first).await;
            pause(2 * BLOCK_MS).await;
        }
        is_interrupted(&mut session.model, 1, blocks).await;
        begin_assistant(&mut session.model, 2).await;
        says(&mut session.model, 2, 0).await;
        session.shown("output_audio_buffer.cleared").await;
        // The page's answer is held up as well.
        pause(ms).await;
        session
            .tell(json!({"kind":"playback.cut_ack", "turn":1, "samples":0}))
            .await;
        assert_eq!(next_sound(&mut session).await, (2, 0, 1), "{ms} ms");
        assert_eq!(truncated(&mut session.model).await, ("item_1".into(), 0));
    })
    .await;
}

#[tokio::test]
async fn a_second_interruption_waits_for_the_first() {
    let test = async {
        let mut session = Session::open().await;
        begin_assistant(&mut session.model, 1).await;
        says(&mut session.model, 1, 0).await;
        next_sound(&mut session).await;
        is_interrupted(&mut session.model, 1, 2).await;
        begin_assistant(&mut session.model, 2).await;
        says(&mut session.model, 2, 0).await;
        is_interrupted(&mut session.model, 2, 2).await;
        begin_assistant(&mut session.model, 3).await;
        says(&mut session.model, 3, 0).await;
        session.shown("output_audio_buffer.cleared").await;
        assert_eq!(truncated(&mut session.model).await, ("item_2".into(), 0));
        session
            .tell(json!({"kind":"playback.cut_ack", "turn":1, "samples":480}))
            .await;
        assert_eq!(truncated(&mut session.model).await, ("item_1".into(), 20));
        assert_eq!(next_sound(&mut session).await, (3, 0, 1));
    };
    timeout(Duration::from_secs(5), test).await.unwrap();
}

/// The page counts what it was sent, the model what it said.
#[tokio::test]
async fn an_interruption_after_dropped_sound_names_the_models_own_place() {
    let test = async {
        let mut session = Session::open().await;
        begin_assistant(&mut session.model, 1).await;
        for first in (0..60).step_by(2) {
            says(&mut session.model, 1, first).await;
        }
        let (mut place, mut said) = (0, 0);
        while said < 55 {
            let (_, start, mark) = next_sound(&mut session).await;
            (place, said) = (start + BLOCK_SAMPLES as u64, u64::from(mark));
        }
        assert!(place < said * BLOCK_SAMPLES as u64, "some was dropped");
        session
            .tell(json!({"kind":"playback.interrupt", "turn":1, "samples":place}))
            .await;
        let end = truncated(&mut session.model).await;
        assert_eq!(end, ("item_1".into(), said * BLOCK_MS));
    };
    timeout(Duration::from_secs(5), test).await.unwrap();
}

/// The events that came while the page took nothing are read at once after it.
#[tokio::test]
async fn a_talkative_model_is_no_flood_after_a_stall() {
    let test = async {
        let mut session = Session::open().await;
        talks_on(&mut session.model, 800).await;
        begin_assistant(&mut session.model, 1).await;
        says(&mut session.model, 1, 0).await;
        assert_eq!(next_sound(&mut session).await, (1, 0, 1));

        talks_on(&mut session.model, 1100).await;
        assert_eq!(session.ending().await, "provider_unavailable");
    };
    timeout(Duration::from_secs(5), test).await.unwrap();
}

async fn talks_on(model: &mut WebSocketStream<TcpStream>, events: usize) {
    for _ in 0..events {
        // The bridge may have ended the session before it got them all.
        let event = json!({"type":"response.output_audio_transcript.delta"});
        _ = model.send(Message::Text(event.to_string())).await;
    }
}
