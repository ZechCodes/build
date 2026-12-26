use super::*;
use crate::transcription::{CommandSettings, WavAudio};
use async_trait::async_trait;
use tokio::time::{advance, sleep};

// The answer changes as the window grows. Silence alone gives no words.
struct Length;

#[async_trait]
impl Transcriber for Length {
    async fn transcribe(&self, audio: &WavAudio) -> Result<String, TranscribeError> {
        let voiced = audio
            .samples()
            .iter()
            .filter(|sample| **sample != 0)
            .count();
        Ok(if voiced == 0 {
            String::new()
        } else {
            voiced.to_string()
        })
    }
}

struct Hanging;

#[async_trait]
impl Transcriber for Hanging {
    async fn transcribe(&self, _: &WavAudio) -> Result<String, TranscribeError> {
        std::future::pending().await
    }
}

struct Fixture {
    _root: tempfile::TempDir,
    service: Arc<TranscriptionService>,
    owner: Opening,
}

impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        Self {
            service: TranscriptionService::open(root.path()),
            owner: Opening::testing(),
            _root: root,
        }
    }

    fn start(&self, engine: impl Transcriber + 'static) -> String {
        self.service.listen(&self.owner, Box::new(engine)).unwrap()
    }

    fn append(
        &self,
        id: &str,
        sequence: u32,
        audio: &str,
        finish: bool,
    ) -> Result<LiveWords, TranscribeError> {
        self.service
            .live_append(&self.owner, id, sequence, audio, finish)
    }

    async fn read(&self, id: &str) -> LiveWords {
        tokio::task::yield_now().await;
        self.service.live_status(&self.owner, id).unwrap()
    }

    async fn free(&self) {
        for _ in 0..10 {
            if self.service.running.available_permits() == MAX_RUNNING {
                return;
            }
            tokio::task::yield_now().await;
        }
        panic!("an engine still holds a place");
    }
}

fn second() -> String {
    STANDARD.encode([100; 32_000])
}

#[tokio::test]
async fn live_is_only_for_an_enabled_builtin_engine() {
    let f = Fixture::new();
    assert_eq!(
        f.service.live_start(&f.owner),
        Err(TranscribeError::TurnedOff)
    );
    f.service
        .configure(SettingsUpdate {
            mode: Some(Mode::Always),
            transcriber: Some(TranscriberKind::Command),
            command: Some(CommandSettings {
                program: "/usr/bin/true".into(),
                args: vec![],
            }),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(
        f.service.live_start(&f.owner),
        Err(TranscribeError::NotConfigured)
    );
}

#[tokio::test(start_paused = true)]
async fn revises_only_the_last_phrase_and_consumes_the_final_answer_once() {
    let f = Fixture::new();
    let id = f.start(Length);
    f.append(&id, 0, &second(), false).unwrap();
    assert_eq!(f.read(&id).await.partial, "16000");
    f.append(&id, 1, &second(), false).unwrap();
    assert_eq!(f.read(&id).await.partial, "32000");
    advance(Duration::from_secs(1)).await;
    f.append(&id, 2, &STANDARD.encode([0; 16_000]), false)
        .unwrap();
    let paused = f.read(&id).await;
    assert_eq!(paused.settled, "32000");
    assert_eq!(paused.settled_samples, 36_000);
    assert!(paused.partial.is_empty());
    advance(Duration::from_secs(1)).await;
    f.append(&id, 3, &second(), false).unwrap();
    let more = f.read(&id).await;
    assert_eq!(more.settled, paused.settled);
    assert_eq!(more.partial, "16000");
    f.append(&id, 4, "", true).unwrap();
    let answer = f.read(&id).await;
    assert!(answer.done && answer.partial.is_empty());
    assert_eq!(answer.settled, "32000 16000");
    assert_eq!(answer.settled_samples, 56_000);
    assert!(f.service.live_status(&f.owner, &id).is_err());
    f.free().await;
}

#[tokio::test(start_paused = true)]
async fn one_opening_owns_the_audio_results_and_cancellation() {
    let f = Fixture::new();
    let id = f.start(Hanging);
    let stranger = Opening::testing();
    assert!(f
        .service
        .live_append(&stranger, &id, 0, &second(), false)
        .is_err());
    assert!(f.service.live_status(&stranger, &id).is_err());
    f.service.live_cancel(&stranger, &id);
    f.append(&id, 0, &second(), false).unwrap();
    let _ = f.read(&id).await;
    f.owner.invalidate();
    f.free().await;
    assert!(f.service.live_status(&f.owner, &id).is_err());
    assert!(f.service.listen(&f.owner, Box::new(Length)).is_err());
}

#[tokio::test(start_paused = true)]
async fn shares_the_batch_limit_and_stops_even_a_stuck_engine_on_cancel_or_idle() {
    let f = Fixture::new();
    let first = f.start(Hanging);
    let second_id = f.start(Hanging);
    assert_eq!(
        f.service.run(std::future::pending()),
        Err(TranscribeError::Busy)
    );
    assert_eq!(
        f.service.listen(&f.owner, Box::new(Length)),
        Err(TranscribeError::Busy)
    );
    for id in [&first, &second_id] {
        f.append(id, 0, &second(), false).unwrap();
        let _ = f.read(id).await;
    }
    f.service.live_cancel(&f.owner, &first);
    tokio::task::yield_now().await;
    assert_eq!(f.service.running.available_permits(), 1);
    sleep(Duration::from_secs(11)).await;
    f.free().await;
    assert!(matches!(
        f.service.live_status(&f.owner, &second_id),
        Err(TranscribeError::TimedOut)
    ));
}

#[tokio::test(start_paused = true)]
async fn bad_audio_wrong_order_and_overflow_end_the_session() {
    let f = Fixture::new();
    for (sequence, bytes) in [
        (0, "".into()),
        (0, "!".into()),
        (0, STANDARD.encode([1])),
        (0, STANDARD.encode([1; 32_002])),
        (1, second()),
    ] {
        let id = f.start(Length);
        assert!(f.append(&id, sequence, &bytes, false).is_err());
        assert!(f.service.live_status(&f.owner, &id).is_err());
        f.free().await;
    }
    let id = f.start(Length);
    f.append(&id, 0, &second(), false).unwrap();
    assert!(f.append(&id, 0, &second(), true).is_err());
    f.free().await;

    let id = f.start(Length);
    f.append(&id, 0, &second(), false).unwrap();
    f.append(&id, 1, &second(), false).unwrap();
    assert!(
        f.append(&id, 2, &second(), false).is_err(),
        "audio cannot run ahead"
    );
    f.free().await;
}

#[tokio::test(start_paused = true)]
async fn caps_the_chunk_rate_and_recording_length() {
    let f = Fixture::new();
    let id = f.start(Length);
    for sequence in 0..8 {
        f.append(&id, sequence, "AAA=", false).unwrap();
        tokio::task::yield_now().await;
    }
    assert!(f.append(&id, 8, "AAA=", false).is_err());
    f.free().await;

    let id = f.start(Length);
    let audio = second();
    for sequence in 0..150 {
        f.append(&id, sequence, &audio, false).unwrap();
        sleep(Duration::from_secs(1)).await;
    }
    let words = f.read(&id).await;
    assert!(!words.settled.is_empty(), "continuous speech also settles");
    assert!(matches!(
        f.append(&id, 150, "AAA=", true),
        Err(TranscribeError::AudioTooLong)
    ));
}

#[tokio::test(start_paused = true)]
async fn a_slow_trickle_cannot_extend_the_hard_limit() {
    let f = Fixture::new();
    let id = f.start(Length);
    for sequence in 0..36 {
        f.append(&id, sequence, "AAA=", false).unwrap();
        sleep(Duration::from_secs(5)).await;
    }
    sleep(Duration::from_secs(1)).await;
    f.free().await;
    assert!(matches!(
        f.service.live_status(&f.owner, &id),
        Err(TranscribeError::TimedOut)
    ));
}

#[tokio::test(start_paused = true)]
async fn silence_is_a_failure_and_abandoned_answers_expire() {
    let f = Fixture::new();
    let id = f.start(Length);
    f.append(&id, 0, "AAA=", true).unwrap();
    f.free().await;
    assert!(matches!(
        f.service.live_status(&f.owner, &id),
        Err(TranscribeError::NoSpeech)
    ));
    let id = f.start(Length);
    f.append(&id, 0, &second(), true).unwrap();
    f.free().await;
    sleep(Duration::from_secs(11)).await;
    assert!(f.service.live_status(&f.owner, &id).is_err());
}

// Only the complete recording supplies enough context for the middle word.
struct Uncertain(TranscribeError);

#[async_trait]
impl Transcriber for Uncertain {
    async fn transcribe(&self, audio: &WavAudio) -> Result<String, TranscribeError> {
        let samples = audio.samples();
        if samples.contains(&300) && samples.contains(&500) {
            return Ok("first middle last first".into());
        }
        match samples.iter().copied().find(|sample| *sample != 0) {
            Some(300) => Ok("first".into()),
            Some(400) => Err(self.0),
            Some(500) => Ok("last".into()),
            Some(600) if samples.last() == Some(&600) => Ok("maybe".into()),
            _ => Ok(String::new()),
        }
    }
}

fn phrase(value: i16) -> Vec<i16> {
    // Give the 500 ms pause detector enough complete 20 ms slices even
    // when a cut leaves the next phrase halfway through a slice.
    [vec![value; 16_000], vec![0; 9_600]].concat()
}

#[tokio::test]
async fn noise_before_speech_keeps_live_words_coming() {
    for error in [TranscribeError::SpeechMissed, TranscribeError::LostTrack] {
        let engine = Uncertain(error);
        let mut window = Window::default();
        window.extend(phrase(400));
        let noise = window.hear(&engine, false).await.unwrap();
        assert_eq!(noise.settled_samples, 0);
        window.extend(vec![500; 16_000]);
        let speech = window.hear(&engine, false).await.unwrap();
        assert_eq!(speech.partial, "last");
        assert_eq!(window.hear(&engine, true).await.err(), Some(error));
    }
}

#[tokio::test]
async fn a_click_at_stop_finishes_live_without_a_retry() {
    let engine = Uncertain(TranscribeError::SpeechMissed);
    let mut window = Window::default();
    window.extend(phrase(300));
    assert_eq!(window.hear(&engine, false).await.unwrap().settled, "first");
    window.extend(vec![700; 320]); // one 20 ms click
    let answer = window.hear(&engine, true).await.unwrap();
    assert!(answer.done && answer.partial.is_empty());
    assert_eq!(answer.settled, "first");
    assert_eq!(answer.settled_samples, 25_920);
}

#[tokio::test]
async fn a_click_between_phrases_still_settles_both() {
    let engine = Uncertain(TranscribeError::SpeechMissed);
    let mut window = Window::default();
    window.extend(phrase(300));
    window.extend(vec![700; 320]);
    window.extend(vec![0; 11_200]);
    window.extend(phrase(500));
    let words = window.hear(&engine, false).await.unwrap();
    assert_eq!(words.settled, "first last");
    assert_eq!(words.settled_samples, 57_120);
    assert!(words.partial.is_empty());
    assert!(window.hear(&engine, true).await.unwrap().done);
}

#[tokio::test]
async fn stop_retries_from_before_a_missed_phrase_even_after_more_pauses() {
    let engine = Uncertain(TranscribeError::SpeechMissed);
    let mut window = Window::default();
    window.extend(phrase(300));
    let first = window.hear(&engine, false).await.unwrap();
    assert_eq!(first.settled, "first");
    assert_eq!(first.settled_samples, 20_000);
    window.extend(phrase(400));
    window.extend(phrase(500));
    let later = window.hear(&engine, false).await.unwrap();
    assert_eq!(later.settled, first.settled);
    assert_eq!(later.settled_samples, first.settled_samples);
    assert_eq!(later.partial, "last");
    window.extend(vec![300; 16_000]);
    let preview = window.hear(&engine, false).await.unwrap();
    assert_eq!(preview.partial, "last first");
    assert_eq!(preview.settled_samples, first.settled_samples);
    assert!(matches!(
        window.hear(&engine, true).await,
        Err(TranscribeError::SpeechMissed)
    ));

    // Stop retries the saved WAV if the live answer fails.
    let recording = [phrase(300), phrase(400), phrase(500), vec![300; 16_000]].concat();
    let wav = WavAudio::from_samples(&recording);
    let request = Request::Recording(STANDARD.encode(wav.bytes()));
    let recovered = transcription(Box::new(engine), request).await.unwrap();
    assert_eq!(recovered, "first middle last first");
}

#[tokio::test]
async fn empty_final_pass_after_a_preview_does_not_end_dictation() {
    let mut window = Window::default();
    let engine = Uncertain(TranscribeError::SpeechMissed);
    window.extend(vec![600; 16_000]);
    assert_eq!(window.hear(&engine, false).await.unwrap().partial, "maybe");
    window.extend(vec![0; 8_000]);
    window.extend(phrase(500));
    let later = window.hear(&engine, false).await.unwrap();
    assert_eq!(later.settled_samples, 0);
    assert_eq!(later.partial, "maybe last");
    assert!(matches!(
        window.hear(&engine, true).await,
        Err(TranscribeError::SpeechMissed)
    ));
}

fn real_fixture() -> Fixture {
    let f = Fixture::new();
    // Read the fixture's release folder. Settings and scratch stay in the
    // empty temporary state root created by the test.
    let engine = std::env::var_os("BUILD_TEST_TRANSCRIPTION_ROOT").unwrap();
    std::os::unix::fs::symlink(engine, f._root.path().join("transcription-engine")).unwrap();
    f.service
        .configure(SettingsUpdate {
            mode: Some(Mode::Always),
            transcriber: Some(TranscriberKind::BuiltIn),
            ..Default::default()
        })
        .unwrap();
    f
}

#[tokio::test]
#[ignore = "requires BUILD_TEST_TRANSCRIPTION_ROOT with a pinned local engine fixture"]
async fn real_engine_previews_speech_after_noise_and_recovers_on_stop() {
    let f = real_fixture();
    let engine = f.service.transcriber(f.service.store.settings()).unwrap();
    // A 100 Hz hum for six loud slices, enough to trigger SpeechMissed.
    let mut recording: Vec<i16> = (0..9_600)
        .map(|i| if i % 160 < 80 { 500 } else { -500 })
        .collect();
    recording.extend([0; 8_000]);
    let mut window = Window::default();
    window.extend(recording.clone());
    let noise = window.hear(&*engine, false).await.unwrap();
    assert!(noise.settled.is_empty() && noise.partial.is_empty());

    let clip = include_bytes!("../../builtin/test-clip.wav");
    let mut speech = WavAudio::parse(clip.to_vec()).unwrap().samples();
    speech.extend([0; 8_000]);
    recording.extend_from_slice(&speech);
    window.extend(speech);
    let heard = window.hear(&*engine, false).await.unwrap();
    assert_eq!(heard.settled_samples, 0);
    assert!(heard.partial.to_lowercase().contains("kindly"));
    assert!(matches!(
        window.hear(&*engine, true).await,
        Err(TranscribeError::SpeechMissed)
    ));
    let wav = WavAudio::from_samples(&recording);
    let request = Request::Recording(STANDARD.encode(wav.bytes()));
    let recovered = transcription(engine, request).await.unwrap();
    assert!(recovered.to_lowercase().contains("kindly"));
}

#[tokio::test]
#[ignore = "requires BUILD_TEST_TRANSCRIPTION_ROOT with a pinned local engine fixture"]
async fn real_engine_settles_two_phrases() {
    let f = real_fixture();
    let id = f.service.live_start(&f.owner).unwrap();
    let clip = include_bytes!("../../builtin/test-clip.wav");
    let speech = &clip[44..];
    let recording = [speech, &[0; 24_000], speech].concat();
    let mut preview = false;
    let mut first = String::new();
    for (sequence, chunk) in recording.chunks(8_000).enumerate() {
        sleep(Duration::from_millis(250)).await;
        let answer = f
            .append(&id, sequence as u32, &STANDARD.encode(chunk), false)
            .unwrap();
        preview |= !answer.partial.is_empty();
        if first.is_empty() && !answer.settled.is_empty() {
            first = answer.settled;
        }
    }
    f.append(&id, recording.len().div_ceil(8_000) as u32, "", true)
        .unwrap();
    let final_words = loop {
        sleep(Duration::from_millis(100)).await;
        let answer = f.service.live_status(&f.owner, &id).unwrap();
        if answer.done {
            break answer.settled;
        }
    };
    assert!(preview && first.to_lowercase().contains("kindly"));
    assert!(final_words.starts_with(&first));
    assert_eq!(final_words.to_lowercase().matches("nature").count(), 2);
    assert_eq!(final_words.to_lowercase().matches("kindly").count(), 2);
}

#[tokio::test(start_paused = true)]
async fn status_polls_are_bounded_and_do_not_extend_a_session() {
    let f = Fixture::new();
    let id = f.start(Hanging);
    for _ in 0..16 {
        assert!(f.service.live_status(&f.owner, &id).is_ok());
    }
    assert!(matches!(
        f.service.live_status(&f.owner, &id),
        Err(TranscribeError::Busy)
    ));
    f.free().await;
    let id = f.start(Hanging);
    for _ in 0..10 {
        let _ = f.read(&id).await;
        sleep(Duration::from_secs(1)).await;
    }
    sleep(Duration::from_secs(1)).await;
    f.free().await;
}

#[tokio::test]
async fn quiet_previews_skip_recognition_but_soft_audio_is_still_finalized() {
    let mut window = Window::default();
    window.extend(vec![80; 16_000]);
    let preview = window.hear(&Length, false).await.unwrap();
    assert!(preview.partial.is_empty());
    let final_words = window.hear(&Length, true).await.unwrap();
    assert_eq!(final_words.settled, "16000");
}

#[tokio::test(start_paused = true)]
async fn no_samples_are_dropped_when_a_slow_worker_combines_chunks() {
    let f = Fixture::new();
    let id = f.start(Length);
    let chunk = STANDARD.encode([10; 8_000]);
    for sequence in 0..8 {
        f.append(&id, sequence, &chunk, sequence == 7).unwrap();
    }
    let answer = f.read(&id).await;
    assert!(answer.done);
    assert_eq!(answer.settled, "32000");
}
