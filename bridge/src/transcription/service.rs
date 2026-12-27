//! Transcriptions running on this machine, and what became of them.
//!
//! One can outlive any request a client will wait for, so starting one
//! answers a job to ask about. A finished job is kept for a while, because
//! the answer that carried its text may be lost on the way.

use super::builtin::EngineService;
use super::command::CommandTranscriber;
use super::scratch::ScratchRoot;
use super::server::ServerTranscriber;
use super::{
    AudioError, Mode, Settings, SettingsError, SettingsStore, SettingsUpdate, SettingsView,
    TranscribeError, Transcriber, TranscriberKind, WavAudio, MAX_AUDIO_BYTES,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::future::Future;
use std::path::Path;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::task::AbortHandle;

mod live;
pub(crate) use live::LiveWords;

/// Transcriptions running at once.
const MAX_RUNNING: usize = 2;
/// Jobs kept, running or finished.
const MAX_JOBS: usize = 32;
const TIME_LIMIT: Duration = Duration::from_secs(120);
const KEPT_FOR: Duration = Duration::from_secs(300);

/// What to transcribe.
pub enum Request {
    /// A client's recording, as base64 WAV.
    Recording(String),
    /// A second of silence, to test the saved settings. Hearing nothing is
    /// then a success.
    Test,
}

/// Where a job stands. `Debug` is left out, since it would print the text.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum JobState {
    Running,
    Done { text: String },
    Failed { code: String, message: String },
}

struct Job {
    state: JobState,
    task: Option<AbortHandle>,
}

pub struct TranscriptionService {
    store: SettingsStore,
    scratch: ScratchRoot,
    engine: Arc<EngineService>,
    jobs: Mutex<HashMap<String, Job>>,
    live: Mutex<HashMap<String, live::Session>>,
    running: Arc<Semaphore>,
}

impl TranscriptionService {
    pub fn open(state_root: &Path) -> Arc<Self> {
        let scratch = ScratchRoot::open(state_root);
        Arc::new(Self {
            store: SettingsStore::open(state_root),
            engine: EngineService::open(state_root, scratch.clone()),
            scratch,
            jobs: Mutex::default(),
            live: Mutex::default(),
            running: Arc::new(Semaphore::new(MAX_RUNNING)),
        })
    }

    pub fn settings(&self) -> SettingsView {
        self.store.settings().view(self.engine.is_installed())
    }

    pub fn configure(&self, update: SettingsUpdate) -> Result<SettingsView, SettingsError> {
        let installed = self.engine.is_installed();
        let settings = self.store.update(update, installed)?;
        if settings.mode == Mode::Off || settings.transcriber != TranscriberKind::BuiltIn {
            self.live.lock().unwrap().clear();
        }
        Ok(settings.view(installed))
    }

    /// Build's own engine: its install, and removing it.
    pub fn engine(&self) -> &Arc<EngineService> {
        &self.engine
    }

    /// Start transcribing with the settings as they are now, and answer the
    /// job's id.
    pub fn start(self: &Arc<Self>, request: Request) -> Result<String, TranscribeError> {
        let settings = self.store.settings();
        if matches!(request, Request::Recording(_)) && settings.mode == Mode::Off {
            return Err(TranscribeError::TurnedOff);
        }
        let transcriber = self.transcriber(settings)?;
        self.run(transcription(transcriber, request))
    }

    /// `None` for a job this bridge does not hold, or no longer does.
    pub fn status(&self, job_id: &str) -> Option<JobState> {
        let jobs = self.jobs.lock().unwrap();
        jobs.get(job_id).map(|job| job.state.clone())
    }

    /// Stop a job, if it still runs, and forget it.
    pub fn cancel(&self, job_id: &str) {
        let job = self.jobs.lock().unwrap().remove(job_id);
        if let Some(task) = job.and_then(|job| job.task) {
            task.abort();
        }
    }

    fn transcriber(&self, settings: Settings) -> Result<Box<dyn Transcriber>, TranscribeError> {
        if !settings.ready(self.engine.is_installed()) {
            return Err(TranscribeError::NotConfigured);
        }
        Ok(match settings.transcriber {
            TranscriberKind::Server => Box::new(ServerTranscriber::new(&settings.server)?),
            TranscriberKind::Command => Box::new(CommandTranscriber::new(
                settings.command,
                self.scratch.clone(),
            )),
            TranscriberKind::BuiltIn => Box::new(
                self.engine
                    .transcriber()
                    .ok_or(TranscribeError::NotConfigured)?,
            ),
        })
    }

    fn run(
        self: &Arc<Self>,
        work: impl Future<Output = Result<String, TranscribeError>> + Send + 'static,
    ) -> Result<String, TranscribeError> {
        let permit = Arc::clone(&self.running)
            .try_acquire_owned()
            .map_err(|_| TranscribeError::Busy)?;
        let job_id = uuid::Uuid::new_v4().to_string();
        let mut jobs = self.jobs.lock().unwrap();
        make_room(&mut jobs)?;
        // The job cannot settle before it is in the table: settling takes the
        // lock held here.
        let settled = Settled {
            service: Arc::downgrade(self),
            job_id: job_id.clone(),
            state: TranscribeError::Internal.into(),
        };
        let task = tokio::spawn(finish(work, settled, permit)).abort_handle();
        let job = Job {
            state: JobState::Running,
            task: Some(task),
        };
        jobs.insert(job_id.clone(), job);
        Ok(job_id)
    }

    fn settle(self: &Arc<Self>, job_id: &str, state: JobState) {
        let mut jobs = self.jobs.lock().unwrap();
        let Some(job) = jobs.get_mut(job_id) else {
            return;
        };
        *job = Job { state, task: None };
        let (service, job_id) = (Arc::downgrade(self), job_id.to_owned());
        tokio::spawn(async move {
            tokio::time::sleep(KEPT_FOR).await;
            if let Some(service) = service.upgrade() {
                service.jobs.lock().unwrap().remove(&job_id);
            }
        });
    }
}

/// Forget a finished job when the table is full.
fn make_room(jobs: &mut HashMap<String, Job>) -> Result<(), TranscribeError> {
    if jobs.len() < MAX_JOBS {
        return Ok(());
    }
    let finished = jobs.iter().find(|(_, job)| job.task.is_none());
    let job_id = finished.map(|(id, _)| id.clone());
    jobs.remove(&job_id.ok_or(TranscribeError::Busy)?);
    Ok(())
}

async fn transcription(
    transcriber: Box<dyn Transcriber>,
    request: Request,
) -> Result<String, TranscribeError> {
    match request {
        Request::Test => transcriber.transcribe(&WavAudio::silence()).await,
        Request::Recording(encoded) => {
            let audio = tokio::task::spawn_blocking(move || decoded(&encoded))
                .await
                .map_err(|_| TranscribeError::Internal)??;
            let text = transcriber.transcribe(&audio).await?;
            Some(text)
                .filter(|text| !text.is_empty())
                .ok_or(TranscribeError::NoSpeech)
        }
    }
}

fn decoded(encoded: &str) -> Result<WavAudio, TranscribeError> {
    if encoded.len() > MAX_AUDIO_BYTES.div_ceil(3) * 4 {
        return Err(AudioError::TooLong.into());
    }
    let bytes = STANDARD
        .decode(encoded)
        .map_err(|_| AudioError::WrongFormat)?;
    Ok(WavAudio::parse(bytes)?)
}

async fn finish(
    work: impl Future<Output = Result<String, TranscribeError>>,
    mut settled: Settled,
    _running: OwnedSemaphorePermit,
) {
    let answer = tokio::time::timeout(TIME_LIMIT, work).await;
    settled.state = match answer.unwrap_or(Err(TranscribeError::TimedOut)) {
        Ok(text) => JobState::Done { text },
        Err(error) => error.into(),
    };
}

impl From<TranscribeError> for JobState {
    fn from(error: TranscribeError) -> Self {
        Self::Failed {
            code: error.code().to_owned(),
            message: error.to_string(),
        }
    }
}

/// Records how a job ended when dropped, so a panic cannot leave it running.
struct Settled {
    service: Weak<TranscriptionService>,
    job_id: String,
    state: JobState,
}

impl Drop for Settled {
    fn drop(&mut self) {
        if let Some(service) = self.service.upgrade() {
            let state = std::mem::replace(&mut self.state, JobState::Running);
            service.settle(&self.job_id, state);
        }
    }
}

#[cfg(test)]
#[path = "service_tests.rs"]
mod tests;
