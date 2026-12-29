//! Passive OpenCode evidence. Per-provider login comes from the bound
//! server's filtered integration metadata when it opens a session.

use std::{path::PathBuf, time::SystemTime};

use super::{AuthAdapter, AuthFacts, AuthMethod, AuthStatus, DeviceEnvironment, ObservationFailed};
use crate::harness::inventory::Evidence;

pub(crate) static OPENCODE_AUTH: OpenCodeAuth = OpenCodeAuth;

pub(crate) struct OpenCodeAuth;

impl AuthAdapter for OpenCodeAuth {
    fn context(&self) -> &'static str {
        "opencode"
    }

    fn watched(&self, _environment: &DeviceEnvironment) -> Vec<PathBuf> {
        Vec::new()
    }

    fn observe(
        &self,
        environment: &DeviceEnvironment,
        _now: SystemTime,
    ) -> Result<AuthFacts, ObservationFailed> {
        if environment.has("OPENCODE_API_KEY") {
            return Ok(AuthFacts::saved(
                AuthMethod::ApiKey,
                AuthStatus::SignedIn,
                vec![Evidence::Environment],
            ));
        }
        // Project config, external credential stores and local providers
        // can all work without an OpenCode key in the daemon environment.
        Ok(AuthFacts::unobserved())
    }
}
