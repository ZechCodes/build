use super::*;
use crate::isolation::test_fixture::write_executable;
use crate::transcription::CommandSettings;
use std::path::PathBuf;

struct Fixture {
    state: tempfile::TempDir,
    service: Arc<TranscriptionService>,
}

impl Fixture {
    fn new() -> Self {
        let state = tempfile::tempdir().unwrap();
        let service = TranscriptionService::open(state.path());
        Self { state, service }
    }

    /// Transcription on, by a script with this body.
    fn with_command(body: &str) -> Self {
        let fixture = Self::new();
        let program = fixture.path("transcriber");
        write_executable(&program, &format!("#!/bin/sh\n{body}\n"));
        let update = SettingsUpdate {
            mode: Some(Mode::Always),
            transcriber: Some(TranscriberKind::Command),
            command: Some(CommandSettings {
                program: program.to_str().unwrap().into(),
                args: vec![],
            }),
            ..SettingsUpdate::default()
        };
        fixture.service.configure(update).unwrap();
        fixture
    }

    fn path(&self, name: &str) -> PathBuf {
        self.state.path().join(name)
    }

    fn start(&self, request: Request) -> String {
        self.service.start(request).unwrap()
    }

    async fn ended(&self, job_id: &str) -> JobState {
        for _ in 0..1000 {
            match self.service.status(job_id).expect("the job is held") {
                JobState::Running => tokio::time::sleep(Duration::from_millis(10)).await,
                ended => return ended,
            }
        }
        panic!("the job never ended");
    }

    async fn outcome(&self, request: Request) -> Result<String, String> {
        match self.ended(&self.start(request)).await {
            JobState::Done { text } => Ok(text),
            JobState::Failed { code, message } => {
                assert!(!message.is_empty());
                Err(code)
            }
            JobState::Running => unreachable!(),
        }
    }
}

fn recording() -> Request {
    Request::Recording(STANDARD.encode(WavAudio::silence().bytes()))
}

#[tokio::test]
async fn answers_the_words_and_goes_on_answering_them() {
    let fixture = Fixture::with_command("echo ' hello there '");
    let job_id = fixture.start(recording());
    for _ in 0..2 {
        let ended = fixture.ended(&job_id).await;
        assert!(
            ended
                == JobState::Done {
                    text: "hello there".into()
                }
        );
    }
}

#[tokio::test]
async fn hearing_nothing_fails_a_recording_and_passes_a_test() {
    let fixture = Fixture::with_command("true");
    assert_eq!(fixture.outcome(recording()).await, Err("no_speech".into()));
    assert_eq!(fixture.outcome(Request::Test).await, Ok(String::new()));
}

#[tokio::test]
async fn refuses_audio_that_is_not_the_one_format() {
    let fixture = Fixture::with_command("echo never");
    let long = "A".repeat(MAX_AUDIO_BYTES.div_ceil(3) * 4 + 4);
    for (encoded, code) in [
        ("not base64!", "audio_invalid"),
        ("AAAA", "audio_invalid"),
        (long.as_str(), "audio_too_long"),
    ] {
        let outcome = fixture.outcome(Request::Recording(encoded.into())).await;
        assert_eq!(outcome, Err(code.into()));
    }
}

#[tokio::test]
async fn off_takes_no_recording_and_still_runs_a_test() {
    let fixture = Fixture::with_command("true");
    let off = SettingsUpdate {
        mode: Some(Mode::Off),
        ..SettingsUpdate::default()
    };
    fixture.service.configure(off).unwrap();
    assert_eq!(
        fixture.service.start(recording()),
        Err(TranscribeError::TurnedOff)
    );
    assert!(fixture.outcome(Request::Test).await.is_ok());
    assert_eq!(
        Fixture::new().service.start(Request::Test),
        Err(TranscribeError::NotConfigured)
    );
}

#[tokio::test]
async fn runs_two_at_once_and_cancelling_frees_a_place() {
    let fixture = Fixture::with_command("exec sleep 600");
    let first = fixture.start(recording());
    let _second = fixture.start(recording());
    assert_eq!(
        fixture.service.start(recording()),
        Err(TranscribeError::Busy)
    );
    fixture.service.cancel(&first);
    assert!(fixture.service.status(&first).is_none());
    for _ in 0..500 {
        if fixture.service.start(recording()).is_ok() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the cancelled job kept its place");
}

#[tokio::test(start_paused = true)]
async fn stops_at_the_time_limit_and_forgets_the_answer_later() {
    let fixture = Fixture::new();
    let job_id = fixture.service.run(std::future::pending()).unwrap();
    tokio::time::sleep(TIME_LIMIT + Duration::from_secs(1)).await;
    let ended = fixture.service.status(&job_id);
    assert!(matches!(ended, Some(JobState::Failed { code, .. }) if code == "timed_out"));
    tokio::time::sleep(KEPT_FOR).await;
    assert!(fixture.service.status(&job_id).is_none());
}

#[tokio::test]
async fn a_panic_ends_the_job() {
    let fixture = Fixture::new();
    let job_id = fixture
        .service
        .run(async { panic!("a transcriber bug") })
        .unwrap();
    let ended = fixture.ended(&job_id).await;
    assert!(matches!(ended, JobState::Failed { code, .. } if code == "internal"));
}

#[tokio::test]
async fn keeps_a_bounded_number_of_finished_jobs() {
    let fixture = Fixture::new();
    for _ in 0..MAX_JOBS + 3 {
        let job_id = fixture.service.run(async { Ok("text".into()) }).unwrap();
        fixture.ended(&job_id).await;
        tokio::task::yield_now().await;
    }
    assert!(fixture.service.jobs.lock().unwrap().len() <= MAX_JOBS);
}
