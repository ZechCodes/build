//! A request that the model heard only a part of can look things up, and is
//! marked so that the page lets it change nothing.

use std::{future::Future, time::Duration};

use serde_json::{json, Value};
use tokio::{
    net::TcpStream,
    time::{sleep, timeout},
};
use tokio_tungstenite::WebSocketStream;

use super::{
    edgeinstant::tests::{begin_assistant, finish_synthetic_reply, send, send_synthetic_call},
    end_turn_tests::{print, run_wire_probe, ProbedModel},
    ignored_speech::Session,
    page_clock::tests::SLEPT_MS,
    uplink::BLOCK_MS,
};

/// How long a part of the request takes, in blocks.
const PART: u64 = 6;

struct Talk {
    session: Session,
}

impl Talk {
    async fn open() -> Self {
        let mut session = Session::open().await;
        session.speak(1).await;
        Self { session }
    }

    /// How many blocks the model got.
    fn heard(&self) -> u64 {
        self.session.sent_blocks()
    }

    async fn says(&mut self, blocks: u64) {
        for _ in 0..blocks {
            self.session.speak(1).await;
        }
    }

    /// The page has no sound of this, as when its connection takes none.
    async fn loses(&mut self, blocks: u64) {
        self.session.leaves_out(blocks);
        sleep(Duration::from_millis(blocks * BLOCK_MS)).await;
    }

    /// The server knows where speech began by the sound that it got.
    async fn is_heard_from(&mut self, block: u64) {
        let started = json!({"type":"input_audio_buffer.speech_started",
            "audio_start_ms":block * BLOCK_MS});
        send(&mut self.session.model, started).await;
        let stopped = json!({"type":"input_audio_buffer.speech_stopped",
            "audio_end_ms":self.heard() * BLOCK_MS});
        send(&mut self.session.model, stopped).await;
    }

    /// The model calls a function. Whether the page is told that a part of the
    /// request is missing.
    async fn calls_for_half_a_request(&mut self) -> bool {
        let call = self.session.calls_a_function_and_shows().await;
        self.session.result().await;
        call.get("incomplete") == Some(&json!(true))
    }

    /// The user says all of it, a while after what came before.
    async fn says_it_again(&mut self) {
        self.says(1100 / BLOCK_MS).await;
        let began = self.heard();
        self.says(3 * PART).await;
        self.is_heard_from(began).await;
    }

    async fn says_what_it_found(&mut self) {
        self.session.begins().await;
        self.session.ends("completed").await;
    }

    /// "Don't" is lost, and the rest is heard.
    async fn hears_half_a_request(&mut self) {
        let began = self.heard();
        self.loses(PART).await;
        self.says(20).await;
        self.is_heard_from(began).await;
    }

    async fn passes_over_what_it_hears(&mut self) {
        self.session.hears("ignore").await;
        self.session.shown("build.speech_ignored").await;
    }

    /// The user says "hello?" a while later, and the model calls a function.
    /// Whether the page is told that a part is missing, and the user as well.
    async fn calls_at_the_next_word(&mut self) -> (bool, bool) {
        self.says(1200 / BLOCK_MS).await;
        let began = self.heard();
        self.says(PART).await;
        self.is_heard_from(began).await;
        self.session.model_calls_a_function().await;
        let mut told = false;
        loop {
            self.says(1).await;
            let next = Duration::from_millis(BLOCK_MS);
            while let Ok(frame) = timeout(next, self.session.next_frame()).await {
                told |= frame["kind"] == "build.speech_missed";
                if frame["kind"] == "response.function_call_arguments.done" {
                    return (frame["incomplete"] == json!(true), told);
                }
            }
        }
    }

    async fn asks_the_user_to_repeat(&mut self) {
        self.session.shown("build.speech_missed").await;
    }
}

async fn within(test: impl Future<Output = ()>) {
    timeout(Duration::from_secs(10), test).await.unwrap();
}

#[tokio::test]
async fn a_request_without_its_start_middle_or_end_is_marked_until_it_is_repeated() {
    let lose = |lost| async move {
        let mut talk = Talk::open().await;
        let began = talk.heard();
        for part in 0..3 {
            if part == lost {
                talk.loses(PART).await;
            } else {
                talk.says(PART).await;
            }
        }
        talk.says(PART).await;
        talk.is_heard_from(began).await;
        assert!(talk.calls_for_half_a_request().await, "part {lost}");
        // What it looked up may lead it to a change.
        assert!(talk.calls_for_half_a_request().await, "part {lost}");
        talk.says_what_it_found().await;
        talk.says_it_again().await;
        assert!(!talk.calls_for_half_a_request().await, "part {lost}");
    };
    within(async {
        tokio::join!(lose(0), lose(1), lose(2));
    })
    .await;
}

/// Nothing else would tell the user.
#[tokio::test]
async fn a_request_that_was_lost_whole_is_asked_for_again() {
    within(async {
        let mut talk = Talk::open().await;
        talk.loses(20).await;
        talk.says(1).await;
        talk.asks_the_user_to_repeat().await;
    })
    .await;
}

/// The recorder was too busy for the last words, and nothing comes after them.
#[tokio::test]
async fn a_request_whose_last_words_are_lost_to_a_mute_is_marked() {
    within(async {
        let mut talk = Talk::open().await;
        let began = talk.heard();
        talk.says(PART).await;
        talk.loses(PART).await;
        talk.session.opens_microphone(false).await;
        talk.is_heard_from(began).await;
        assert!(talk.calls_for_half_a_request().await);
    })
    .await;
}

#[tokio::test]
async fn a_request_that_ends_with_a_mute_is_whole() {
    within(async {
        let mut talk = Talk::open().await;
        let began = talk.heard();
        talk.says(PART).await;
        talk.session.opens_microphone(false).await;
        talk.is_heard_from(began).await;
        assert!(!talk.calls_for_half_a_request().await);
    })
    .await;
}

/// The model takes the start of the stall for the end of the request.
#[tokio::test]
async fn a_call_made_while_sound_is_held_up_waits_for_it() {
    let call_during = |stall: u64| async move {
        let mut talk = Talk::open().await;
        let began = talk.heard();
        talk.says(PART).await;
        talk.is_heard_from(began).await;
        talk.session.model_calls_a_function().await;
        let early = timeout(Duration::from_millis(stall), talk.session.shown_call()).await;
        assert!(early.is_err(), "it was passed on during the stall");
        for age in (0..stall / BLOCK_MS).rev() {
            let age = i64::try_from(age * BLOCK_MS).unwrap();
            talk.session.sends_a_block(1, age).await;
        }
        let call = talk.session.shown_call().await;
        call.get("incomplete") == Some(&json!(true))
    };
    within(async {
        let (short, long) = tokio::join!(call_during(320), call_during(1500));
        assert!(!short, "all of it came in time");
        assert!(long);
    })
    .await;
}

/// The model took back what it called for during a stall.
#[tokio::test]
async fn a_call_that_is_cancelled_while_it_waits_is_never_made() {
    within(async {
        let mut talk = Talk::open().await;
        talk.is_heard_from(0).await;
        talk.session.model_calls_a_function().await;
        talk.session.drops_the_calls().await;
        talk.session.model_calls_a_function().await;
        let call = loop {
            talk.says(1).await;
            let shown = talk.session.shown_call();
            if let Ok(call) = timeout(Duration::from_millis(BLOCK_MS), shown).await {
                break call;
            }
        };
        assert_eq!(call["call_id"], "call_2");
    })
    .await;
}

#[tokio::test]
async fn a_request_that_the_bridge_slept_through_is_marked() {
    within(async {
        let mut talk = Talk::open().await;
        let began = talk.heard();
        talk.says(PART).await;
        SLEPT_MS.set(5_000);
        talk.says(PART).await;
        talk.is_heard_from(began).await;
        assert!(talk.calls_for_half_a_request().await);
        SLEPT_MS.set(0);
    })
    .await;
}

/// Neither an announcement nor the button is the user saying it again.
#[tokio::test]
async fn a_reply_that_was_only_asked_for_leaves_the_request_half_heard() {
    within(async {
        let mut talk = Talk::open().await;
        talk.says(PART).await;
        talk.loses(PART).await;
        talk.says(1100 / BLOCK_MS).await;
        talk.session.announce("Task 7 is finished.").await;
        assert_eq!(talk.session.answers().await, 1);
        assert!(talk.calls_for_half_a_request().await, "an announcement");
        talk.says_what_it_found().await;
        let id = talk
            .session
            .ignores("speech_started speech_stopped ignore")
            .await;
        talk.session.answer(id).await;
        assert_eq!(talk.session.answers().await, 1);
        assert!(talk.calls_for_half_a_request().await, "the button");
    })
    .await;
}

/// The model still has "send that to Ana", and could act on it at any word.
#[tokio::test]
async fn half_a_request_that_the_model_passes_over_is_marked_at_the_next_word() {
    within(async {
        let mut talk = Talk::open().await;
        talk.hears_half_a_request().await;
        talk.passes_over_what_it_hears().await;
        assert_eq!(talk.calls_at_the_next_word().await, (true, true));
    })
    .await;
}

/// The user was told about the silence, and not about "don't".
#[tokio::test]
async fn half_a_request_after_a_loss_the_user_knows_of_is_marked_at_the_next_word() {
    within(async {
        let mut talk = Talk::open().await;
        talk.loses(600 / BLOCK_MS).await;
        talk.says(1).await;
        talk.asks_the_user_to_repeat().await;
        talk.says(1200 / BLOCK_MS).await;
        talk.hears_half_a_request().await;
        talk.passes_over_what_it_hears().await;
        assert_eq!(talk.calls_at_the_next_word().await, (true, true));
    })
    .await;
}

#[tokio::test]
async fn half_a_request_before_an_announcement_is_marked_at_the_next_word() {
    within(async {
        let mut talk = Talk::open().await;
        talk.hears_half_a_request().await;
        talk.session.announce("Task 7 is finished.").await;
        talk.says_what_it_found().await;
        assert_eq!(talk.calls_at_the_next_word().await, (true, true));
    })
    .await;
}

#[tokio::test]
async fn half_a_request_before_a_noise_is_marked_at_the_next_word() {
    within(async {
        let mut talk = Talk::open().await;
        talk.hears_half_a_request().await;
        talk.says(1200 / BLOCK_MS).await;
        talk.passes_over_what_it_hears().await;
        assert_eq!(talk.calls_at_the_next_word().await, (true, true));
    })
    .await;
}

/// A model that makes the call it is asked for, about speech from the block
/// `heard_from` on, says what it was told, and replies to the result.
#[derive(Default)]
struct CallingModel {
    turn: u64,
}

impl ProbedModel for CallingModel {
    async fn asked(&mut self, request: &Value, socket: &mut WebSocketStream<TcpStream>) {
        let from = request["heard_from"].as_u64().unwrap() * BLOCK_MS;
        for heard in [
            json!({"type":"input_audio_buffer.speech_started", "audio_start_ms":from}),
            json!({"type":"input_audio_buffer.speech_stopped", "audio_end_ms":from + 1000}),
        ] {
            send(socket, heard).await;
        }
        self.turn += 1;
        let name = request["name"].as_str().unwrap();
        send_synthetic_call(socket, self.turn, name, &request["arguments"]).await;
    }

    async fn told(&mut self, event: Value, socket: &mut WebSocketStream<TcpStream>) {
        if event["item"]["type"] == "function_call_output" {
            self.turn += 1;
            begin_assistant(socket, self.turn).await;
            finish_synthetic_reply(socket, self.turn).await;
        }
        if event["type"] != "input_audio_buffer.append" {
            print(&json!({"model":event}));
        }
    }
}

/// Lets `spa/test/voiceMissedSpeechWire.test.js` run the app against a model. It
/// does nothing unless that test asks for it.
#[tokio::test]
async fn calling_model_wire_probe() {
    if std::env::var_os("BUILD_VOICE_CALLING_MODEL").is_some() {
        run_wire_probe(CallingModel::default()).await;
    }
}
