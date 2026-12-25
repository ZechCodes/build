//! Installing the pinned Rift CLI for the bridge's own user. The caller names
//! only the device and release it confirmed; it cannot choose either.

use super::{Handler, NoParams};
use crate::api::ApiError;
use crate::app::AppState;
use crate::rift_install::{InstallAction, RequestError, RiftInstallService, RiftInstallStatus};
use crate::{v1_method, v1_methods};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// Since 3.57.0: `bridge.rift_install_status` and `bridge.install_rift`.
pub const RIFT_INSTALL_CAPABILITY: &str = "rift.install";

pub fn methods() -> &'static [(&'static str, Handler)] {
    v1_methods![
        v1_method!(
            "bridge.rift_install_status",
            status,
            NoParams,
            RiftInstallAnswer
        ),
        v1_method!(
            "bridge.install_rift",
            install,
            InstallRiftParams,
            RiftInstallAnswer
        ),
    ]
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct InstallRiftParams {
    /// The device the person confirmed.
    pub device_id: String,
    /// The release the person confirmed.
    pub version: String,
    /// What the status offered: a check is refused rather than downloading.
    pub action: InstallAction,
}

/// The device's install, beside what installing cannot change.
#[derive(Debug, Deserialize, Serialize)]
pub struct RiftInstallAnswer {
    #[serde(flatten)]
    pub status: RiftInstallStatus,
    /// Why Rift stays unavailable in the device's settings even once it works.
    pub project_reason: Option<String>,
}

fn answer(app: &AppState, status: RiftInstallStatus) -> RiftInstallAnswer {
    RiftInstallAnswer {
        status,
        project_reason: app.rift_project_reason(),
    }
}

fn service(app: &AppState) -> Result<Arc<RiftInstallService>, ApiError> {
    offered(app.rift_install_service())
}

pub(crate) fn offered(
    service: Option<Arc<RiftInstallService>>,
) -> Result<Arc<RiftInstallService>, ApiError> {
    service.ok_or_else(|| ApiError::unavailable("this bridge cannot install Rift"))
}

fn status(app: &mut AppState, _params: NoParams) -> Result<RiftInstallAnswer, ApiError> {
    Ok(answer(app, service(app)?.status()))
}

fn install(app: &mut AppState, params: InstallRiftParams) -> Result<RiftInstallAnswer, ApiError> {
    let status = service(app)?
        .request(&params.device_id, &params.version, params.action)
        .map_err(refused)?;
    Ok(answer(app, status))
}

fn refused(error: RequestError) -> ApiError {
    match error {
        RequestError::NotOffered(_) => ApiError::unavailable(error.to_string()),
        RequestError::VersionChanged | RequestError::OtherDevice | RequestError::StepChanged => {
            ApiError::conflict(error.to_string(), None)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixture_shapes_match_typed_status() {
        for (method, _) in methods() {
            super::super::testing::fixture_round_trips(methods(), method);
        }
    }
}
