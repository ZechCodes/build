//! Installing and removing Build's own transcription engine. The caller names
//! only the release it was shown; where it comes from is fixed in the bridge.

use super::transcription::service;
use super::{Handler, NoParams};
use crate::api::ApiError;
use crate::app::AppState;
use crate::transcription::builtin::{EngineStatus, InstallError};
use crate::{v1_method, v1_methods};
use serde::{Deserialize, Serialize};

/// Since 3.73.0: the `transcription.engine_*` verbs and the `built_in`
/// transcriber.
pub const ENGINE_CAPABILITY: &str = "transcription.engine";

pub const ENGINE_METHODS: [&str; 4] = [
    "transcription.engine_cancel",
    "transcription.engine_install",
    "transcription.engine_remove",
    "transcription.engine_status",
];

pub fn methods() -> &'static [(&'static str, Handler)] {
    v1_methods![
        v1_method!(
            "transcription.engine_status",
            status,
            NoParams,
            EngineStatus
        ),
        v1_method!(
            "transcription.engine_install",
            install,
            InstallEngineParams,
            EngineStatus
        ),
        v1_method!(
            "transcription.engine_cancel",
            cancel,
            NoParams,
            EngineStatus
        ),
        v1_method!(
            "transcription.engine_remove",
            remove,
            NoParams,
            EngineStatus
        ),
    ]
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct InstallEngineParams {
    /// The release the person confirmed.
    pub release: String,
}

fn status(app: &mut AppState, _params: NoParams) -> Result<EngineStatus, ApiError> {
    Ok(service(app)?.engine().status())
}

fn install(app: &mut AppState, params: InstallEngineParams) -> Result<EngineStatus, ApiError> {
    let started = service(app)?.engine().install(&params.release);
    started.map_err(refused)
}

fn cancel(app: &mut AppState, _params: NoParams) -> Result<EngineStatus, ApiError> {
    Ok(service(app)?.engine().cancel())
}

fn remove(app: &mut AppState, _params: NoParams) -> Result<EngineStatus, ApiError> {
    service(app)?.engine().remove().map_err(refused)
}

fn refused(error: InstallError) -> ApiError {
    match error {
        InstallError::Busy | InstallError::ReleaseChanged => {
            ApiError::conflict(error.to_string(), None)
        }
        _ => ApiError::unavailable(error.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixture_shapes_match_the_types() {
        for (method, _) in methods() {
            super::super::testing::fixture_round_trips(methods(), method);
        }
        let mut names: Vec<_> = methods().iter().map(|(name, _)| *name).collect();
        names.sort_unstable();
        assert_eq!(names, ENGINE_METHODS);
    }

    #[test]
    fn what_changed_under_the_caller_is_a_conflict() {
        let code = |error| serde_json::to_value(refused(error).code).unwrap();
        assert_eq!(code(InstallError::Busy), "conflict");
        assert_eq!(code(InstallError::ReleaseChanged), "conflict");
        assert_eq!(code(InstallError::Unsupported), "unavailable");
    }
}
