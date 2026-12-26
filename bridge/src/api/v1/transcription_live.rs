//! Live dictation is private to the initiating Opening. All four operations
//! require write authority, including status, which consumes the final answer.
//! Only the short admission step runs under the app lock.

use super::transcription::{service, TranscriptionCancelled};
use super::{Handler, NoParams};
use crate::api::ApiError;
use crate::app::AppState;
use crate::execution::CallContext;
use crate::transcription::{LiveWords, TranscribeError};
use crate::{v1_context_method, v1_methods};
use serde::{Deserialize, Serialize};

pub const LIVE_CAPABILITY: &str = "transcription.live";

pub fn methods() -> &'static [(&'static str, Handler)] {
    v1_methods![
        v1_context_method!("transcription.live_start", start, NoParams, LiveStarted),
        v1_context_method!("transcription.live_append", append, LiveAppend, LiveWords),
        v1_context_method!("transcription.live_status", status, LiveSession, LiveWords),
        v1_context_method!(
            "transcription.live_cancel",
            cancel,
            LiveSession,
            TranscriptionCancelled
        ),
    ]
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct LiveSession {
    pub session_id: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct LiveAppend {
    pub session_id: String,
    pub sequence: u32,
    /// Raw, little-endian 16 kHz mono PCM16. Only the last chunk may be empty.
    pub audio_b64: String,
    #[serde(default)]
    pub finish: bool,
}

#[derive(Deserialize, Serialize)]
pub struct LiveStarted {
    pub session_id: String,
}

fn start(app: &mut AppState, caller: &CallContext, _: NoParams) -> Result<LiveStarted, ApiError> {
    let session_id = service(app)?
        .live_start(&caller.opening())
        .map_err(refused)?;
    Ok(LiveStarted { session_id })
}

fn append(
    app: &mut AppState,
    caller: &CallContext,
    params: LiveAppend,
) -> Result<LiveWords, ApiError> {
    service(app)?
        .live_append(
            &caller.opening(),
            &params.session_id,
            params.sequence,
            &params.audio_b64,
            params.finish,
        )
        .map_err(refused)
}

fn status(
    app: &mut AppState,
    caller: &CallContext,
    params: LiveSession,
) -> Result<LiveWords, ApiError> {
    service(app)?
        .live_status(&caller.opening(), &params.session_id)
        .map_err(refused)
}

fn cancel(
    app: &mut AppState,
    caller: &CallContext,
    params: LiveSession,
) -> Result<TranscriptionCancelled, ApiError> {
    service(app)?.live_cancel(&caller.opening(), &params.session_id);
    Ok(TranscriptionCancelled {})
}

fn refused(error: TranscribeError) -> ApiError {
    match error {
        TranscribeError::SessionEnded => ApiError::not_found(error.to_string()),
        TranscribeError::AudioTooLong | TranscribeError::AudioInvalid => {
            ApiError::invalid_params(error.to_string())
        }
        _ => ApiError::unavailable(error.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_live_call_needs_write_scope_and_skips_the_journal() {
        for (method, _) in methods() {
            super::super::testing::fixture_round_trips(methods(), method);
            assert_eq!(
                crate::api::effects::requires_write_scope(method),
                Some(true)
            );
            assert!(!crate::api::writes::ACK_CONFIRM_METHODS.contains(method));
        }
    }
}
