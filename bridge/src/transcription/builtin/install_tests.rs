use super::super::fixture::{engine_saying, release_with, serve, HEARS_THE_CLIP};
use super::*;
use std::sync::Mutex;
use tempfile::TempDir;
use wiremock::{MockServer, ResponseTemplate};

struct Bench {
    state: TempDir,
    installer: Installer,
    server: MockServer,
}

impl Bench {
    async fn with(program: &str) -> Self {
        let (server, release) = release_with(program).await;
        let state = tempfile::tempdir().unwrap();
        let installer = installer(state.path(), release);
        Self {
            state,
            installer,
            server,
        }
    }

    async fn working() -> Self {
        Self::with(&engine_saying(HEARS_THE_CLIP)).await
    }

    async fn run(&self) -> Result<(), InstallError> {
        self.installer.run(&|_| {}).await
    }

    /// Everything in the engine's folder but the lock.
    fn left(&self) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(self.state.path().join("engine"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|name| name != ".install.lock")
            .collect();
        names.sort();
        names
    }

    async fn replace(&self, name: &str, answer: ResponseTemplate) {
        self.server.reset().await;
        serve(&self.server, name, answer).await;
    }
}

fn installer(state: &Path, release: Release) -> Installer {
    Installer::new(
        state.join("engine"),
        release,
        Downloader::allowing_http(),
        ScratchRoot::open(state),
    )
}

#[test]
fn the_test_clip_is_a_recording_build_accepts() {
    let clip = WavAudio::parse(TEST_CLIP.to_vec()).unwrap();
    assert!(clip.bytes().len() < 100_000);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_finished_install_transcribes_and_leaves_nothing_else() {
    let bench = Bench::working().await;
    assert!(bench.installer.installed().is_none());

    let steps = Mutex::new(Vec::new());
    let progress = |step| steps.lock().unwrap().push(step);
    bench.installer.run(&progress).await.unwrap();

    let total = bench.installer.release().download_bytes();
    let steps = steps.into_inner().unwrap();
    let ending = [
        Step::Downloading { received: total },
        Step::Unpacking,
        Step::Checking,
    ];
    assert_eq!(steps[steps.len() - 3..], ending);
    assert_eq!(bench.left(), ["test-1"]);
    let engine = bench.installer.installed().unwrap();
    let text = engine.transcribe(&WavAudio::silence()).await.unwrap();
    assert_eq!(text, HEARS_THE_CLIP);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_changed_download_installs_nothing_and_runs_nothing() {
    let bench = Bench::working().await;
    let other = ResponseTemplate::new(200).set_body_string("another archive");
    bench.replace("engine.tar.bz2", other).await;
    assert_eq!(bench.run().await, Err(InstallError::Changed));
    assert!(bench.left().is_empty());
    let asked = bench.server.received_requests().await.unwrap();
    assert_eq!(asked.len(), 1, "it stops at the first mismatch");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_engine_that_fails_or_mishears_the_clip_is_removed_with_the_reason() {
    for (program, reason) in [
        ("#!/bin/sh\nexit 127\n".to_string(), "exit code 127"),
        (engine_saying("Something else."), "misheard"),
        ("#!/bin/sh\necho hello\n".to_string(), "did not transcribe"),
    ] {
        let bench = Bench::with(&program).await;
        let error = bench.run().await.unwrap_err();
        assert_eq!(error.code(), "engine_unusable");
        assert!(error.to_string().contains(reason), "{error}");
        assert!(bench.left().is_empty());
        assert!(bench.installer.installed().is_none());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_damaged_engine_is_not_installed_and_can_be_replaced() {
    let bench = Bench::working().await;
    let old = bench.state.path().join("engine/older-release");
    fs::create_dir_all(&old).unwrap();
    bench.run().await.unwrap();
    assert_eq!(bench.left(), ["test-1"], "an older release goes");

    let tokens = bench.state.path().join("engine/test-1/tokens.txt");
    fs::write(&tokens, "torn").unwrap();
    assert!(bench.installer.installed().is_none());
    bench.run().await.unwrap();
    assert!(bench.installer.installed().is_some());
}

#[tokio::test(flavor = "multi_thread")]
async fn one_install_at_a_time_and_a_dropped_one_leaves_nothing() {
    let bench = Bench::working().await;
    let slow = ResponseTemplate::new(200).set_delay(Duration::from_secs(60));
    bench.replace("engine.tar.bz2", slow).await;
    let mut running = Box::pin(bench.run());
    let waited = tokio::time::timeout(Duration::from_millis(200), &mut running).await;
    assert!(waited.is_err());
    assert_eq!(bench.run().await, Err(InstallError::Busy));
    drop(running);
    assert!(bench.left().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn removing_deletes_the_engine_and_tidying_what_a_crash_left() {
    let bench = Bench::working().await;
    assert!(bench.installer.remove().unwrap().is_none());
    bench.run().await.unwrap();
    let removed = bench.installer.remove().unwrap();
    assert!(bench.installer.installed().is_none());
    drop(removed);
    assert!(bench.left().is_empty());

    fs::create_dir(bench.state.path().join("engine/.staging-crashed")).unwrap();
    bench.installer.tidy();
    assert!(bench.left().is_empty());
}
