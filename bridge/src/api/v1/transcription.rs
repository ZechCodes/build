//! A recording turned into text on this machine, and the settings that say
//! when and by what. Settings and jobs are `crate::transcription`'s.

use super::{Handler, NoParams};
use crate::api::ApiError;
use crate::app::AppState;
use crate::transcription::{
    JobState, Request, SettingsError, SettingsUpdate, SettingsView, TranscribeError,
    TranscriptionService,
};
use crate::{v1_method, v1_methods};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// Since 3.72.0: the `transcription.*` verbs.
pub const TRANSCRIPTION_CAPABILITY: &str = "transcription";

pub const TRANSCRIPTION_METHODS: [&str; 5] = [
    "transcription.cancel",
    "transcription.configure",
    "transcription.settings",
    "transcription.start",
    "transcription.status",
];

pub fn methods() -> &'static [(&'static str, Handler)] {
    v1_methods![
        v1_method!("transcription.settings", settings, NoParams, SettingsView),
        v1_method!(
            "transcription.configure",
            configure,
            SettingsUpdate,
            SettingsView
        ),
        v1_method!(
            "transcription.start",
            start,
            StartTranscriptionParams,
            TranscriptionAnswer
        ),
        v1_method!(
            "transcription.status",
            status,
            TranscriptionJobParams,
            TranscriptionAnswer
        ),
        v1_method!(
            "transcription.cancel",
            cancel,
            TranscriptionJobParams,
            TranscriptionCancelled
        ),
    ]
}

/// A recording, or nothing to test the saved settings with silence.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct StartTranscriptionParams {
    /// 16 kHz mono 16-bit WAV, as base64.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_b64: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TranscriptionJobParams {
    pub job_id: String,
}

/// Where a transcription stands. One refused at the start failed, with no
/// `job_id` to ask about.
#[derive(Deserialize, Serialize)]
pub struct TranscriptionAnswer {
    pub job_id: Option<String>,
    #[serde(flatten)]
    pub job: JobState,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct TranscriptionCancelled {}

pub(super) fn service(app: &AppState) -> Result<Arc<TranscriptionService>, ApiError> {
    offered(app.transcription_service())
}

pub(crate) fn offered(
    service: Option<Arc<TranscriptionService>>,
) -> Result<Arc<TranscriptionService>, ApiError> {
    service.ok_or_else(|| ApiError::unavailable("this bridge cannot transcribe"))
}

fn settings(app: &mut AppState, _params: NoParams) -> Result<SettingsView, ApiError> {
    Ok(service(app)?.settings())
}

fn configure(app: &mut AppState, update: SettingsUpdate) -> Result<SettingsView, ApiError> {
    service(app)?.configure(update).map_err(refused)
}

fn refused(error: SettingsError) -> ApiError {
    match error {
        SettingsError::NotSaved => ApiError::unavailable(error.to_string()),
        _ => ApiError::invalid_params(error.to_string()),
    }
}

fn start(
    app: &mut AppState,
    params: StartTranscriptionParams,
) -> Result<TranscriptionAnswer, ApiError> {
    let request = params.audio_b64.map_or(Request::Test, Request::Recording);
    Ok(started(service(app)?.start(request)))
}

fn started(job: Result<String, TranscribeError>) -> TranscriptionAnswer {
    match job {
        Ok(job_id) => TranscriptionAnswer {
            job_id: Some(job_id),
            job: JobState::Running,
        },
        Err(error) => TranscriptionAnswer {
            job_id: None,
            job: error.into(),
        },
    }
}

fn status(
    app: &mut AppState,
    params: TranscriptionJobParams,
) -> Result<TranscriptionAnswer, ApiError> {
    let service = service(app)?;
    job_status(&service, params)
}

pub(crate) fn job_status(
    service: &TranscriptionService,
    params: TranscriptionJobParams,
) -> Result<TranscriptionAnswer, ApiError> {
    let job = service
        .status(&params.job_id)
        .ok_or_else(|| ApiError::not_found("this transcription is no longer held"))?;
    Ok(TranscriptionAnswer {
        job_id: Some(params.job_id),
        job,
    })
}

fn cancel(
    app: &mut AppState,
    params: TranscriptionJobParams,
) -> Result<TranscriptionCancelled, ApiError> {
    service(app)?.cancel(&params.job_id);
    Ok(TranscriptionCancelled {})
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn fixture_shapes_match_the_types() {
        for (method, _) in methods() {
            super::super::testing::fixture_round_trips(methods(), method);
        }
        let names: Vec<_> = methods().iter().map(|(name, _)| *name).collect();
        assert!(TRANSCRIPTION_METHODS
            .iter()
            .all(|name| names.contains(name)));
        assert_eq!(names.len(), TRANSCRIPTION_METHODS.len());
    }

    #[test]
    fn a_transcription_refused_at_the_start_reads_as_a_failed_one() {
        let answer = serde_json::to_value(started(Err(TranscribeError::Busy))).unwrap();
        assert_eq!(answer["job_id"], json!(null));
        assert_eq!(answer["state"], "failed");
        assert_eq!(answer["code"], "busy");
    }

    /// The reply holds no key, whatever the request held.
    #[test]
    fn configuring_never_answers_the_key() {
        let state = tempfile::tempdir().unwrap();
        let service = TranscriptionService::open(state.path());
        let update: SettingsUpdate = serde_json::from_value(json!({
            "server": { "url": "https://stt.example", "model": "whisper-1", "key": "hidden-value" }
        }))
        .unwrap();
        assert!(!format!("{update:?}").contains("hidden-value"));
        let answer = serde_json::to_string(&service.configure(update).unwrap()).unwrap();
        assert!(!answer.contains("hidden-value"));
        assert!(answer.contains("\"key_set\":true"));
    }
}
