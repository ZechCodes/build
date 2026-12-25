use super::super::fixture::{engine_saying, release_with, serve, HEARS_THE_CLIP};
use super::*;
use crate::transcription::WavAudio;
use std::time::Duration;
use tempfile::TempDir;
use wiremock::{MockServer, ResponseTemplate};

const RELEASE: &str = "test-1";

struct Bench {
    _state: TempDir,
    server: MockServer,
    service: Arc<EngineService>,
}

impl Bench {
    async fn with(program: &str) -> Self {
        let (server, release) = release_with(program).await;
        let state = tempfile::tempdir().unwrap();
        let installer = Installer::new(
            state.path().join(FOLDER),
            release,
            Downloader::allowing_http(),
            ScratchRoot::open(state.path()),
        );
        Self {
            service: EngineService::with(Some(installer)),
            server,
            _state: state,
        }
    }

    async fn working() -> Self {
        Self::with(&engine_saying(HEARS_THE_CLIP)).await
    }

    async fn stalled() -> Self {
        let bench = Self::working().await;
        bench.server.reset().await;
        let slow = ResponseTemplate::new(200).set_delay(Duration::from_secs(60));
        serve(&bench.server, "engine.tar.bz2", slow).await;
        bench
    }

    async fn settled(&self) -> EngineStatus {
        for _ in 0..500 {
            let status = self.service.status();
            if matches!(
                status.state,
                EngineState::Installed | EngineState::NotInstalled
            ) {
                return status;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the install never ended");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn installs_what_was_confirmed_and_removes_it() {
    let bench = Bench::working().await;
    let before = bench.service.status();
    assert_eq!(before.state, EngineState::NotInstalled);
    let offer = before.offer.unwrap();
    assert_eq!(
        (offer.release.as_str(), offer.language.as_str()),
        (RELEASE, "English")
    );
    assert!(offer.download_bytes > 0 && offer.memory_bytes > 0);
    assert!(bench.service.transcriber().is_none());

    assert_eq!(
        bench.service.install("test-0"),
        Err(InstallError::ReleaseChanged)
    );
    let started = bench.service.install(RELEASE).unwrap();
    assert_eq!(started.state, EngineState::Downloading);
    let status = bench.settled().await;
    assert_eq!((status.state, status.error), (EngineState::Installed, None));
    assert!(bench.service.transcriber().is_some());

    let again = bench.service.install(RELEASE).unwrap();
    assert_eq!(again.state, EngineState::Installed, "nothing to do");
    let removed = bench.service.remove().unwrap();
    assert_eq!(removed.state, EngineState::NotInstalled);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_install_says_why_until_the_next_one() {
    let bench = Bench::with("#!/bin/sh\nexit 1\n").await;
    bench.service.install(RELEASE).unwrap();
    let status = bench.settled().await;
    assert_eq!(status.state, EngineState::NotInstalled);
    assert_eq!(status.error.unwrap().code, "engine_unusable");
    assert_eq!(bench.service.install(RELEASE).unwrap().error, None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_running_install_is_joined_kept_from_removal_and_cancelled_cleanly() {
    let bench = Bench::stalled().await;
    bench.service.install(RELEASE).unwrap();
    let joined = bench.service.install(RELEASE).unwrap();
    assert_eq!(joined.state, EngineState::Downloading);
    assert_eq!(bench.service.remove(), Err(InstallError::Busy));

    bench.service.cancel();
    let status = bench.settled().await;
    assert_eq!(
        (status.state, status.error),
        (EngineState::NotInstalled, None)
    );
    bench.service.install(RELEASE).unwrap();
    bench.service.cancel();
    bench.settled().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_machine_without_a_release_is_offered_nothing() {
    let service = EngineService::with(None);
    let status = service.status();
    assert_eq!(
        (status.state, status.offer),
        (EngineState::NotInstalled, None)
    );
    assert_eq!(service.install(RELEASE), Err(InstallError::Unsupported));
    assert_eq!(service.remove(), Err(InstallError::Unsupported));
}

/// The published engine, end to end: install it, transcribe a second of
/// silence and, when `BUILD_TEST_RECORDING` names a WAV file, that, then remove
/// it. Prints what it heard and how long each step took.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "downloads 183 MB: run by hand on each platform before a release"]
async fn the_published_engine_installs_transcribes_and_goes() {
    use crate::transcription::Transcriber;

    let state = tempfile::tempdir().unwrap();
    let service = EngineService::open(state.path(), ScratchRoot::open(state.path()));
    let release = service.status().offer.unwrap().release;
    let began = std::time::Instant::now();
    service.install(&release).unwrap();
    while service.status().state != EngineState::Installed {
        assert_eq!(service.status().error, None);
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    println!("installed in {:?}", began.elapsed());

    let engine = service.transcriber().unwrap();
    let silence = WavAudio::from_samples(&[0; 16_000]);
    assert_eq!(engine.transcribe(&silence).await, Ok(String::new()));
    if let Some(path) = std::env::var_os("BUILD_TEST_RECORDING") {
        let recording = WavAudio::parse(std::fs::read(path).unwrap()).unwrap();
        let began = std::time::Instant::now();
        let text = engine.transcribe(&recording).await.unwrap();
        println!("transcribed in {:?}: {text}", began.elapsed());
        assert!(!text.is_empty());
    }

    service.remove().unwrap();
    let folder = state.path().join(FOLDER).join(release);
    assert!(!folder.exists());
}
