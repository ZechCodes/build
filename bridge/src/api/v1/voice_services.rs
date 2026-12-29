//! The service discovery wire contract. Voice-capable transports dispatch it
//! with their verified owner and Opening or peer authority.

use super::Handler;
use crate::api::ApiError;
use crate::app::AppState;
use crate::{v1_method, v1_methods};
use serde::{Deserialize, Serialize};

pub const METHOD: &str = "voice.services.list";
pub const CAPABILITY: &str = "voice.services.v1";
pub const DEBUG_CAPABILITY: &str = "voice.debug.v1";
pub const OPERATION_ID: &str = "voice_services_list";
pub(crate) const SCOPED_CAPABILITIES: &[&str] = &[METHOD, CAPABILITY, DEBUG_CAPABILITY];

pub fn methods() -> &'static [(&'static str, Handler)] {
    v1_methods![v1_method!(
        "voice.services.list",
        require_transport,
        ListParams,
        ListResult
    )]
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ListParams {
    #[serde(default)]
    pub check: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ListResult {
    pub bridge_epoch: String,
    pub revision: u64,
    pub services: Vec<ServiceRow>,
    pub registration_error: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub debug_log_path: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ServiceRow {
    pub id: String,
    pub name: String,
    pub adapter: String,
    pub binding: String,
    pub transport_kind: TransportKind,
    pub state: ServiceState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub features: Option<Vec<String>>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TransportKind {
    Port,
    Socket,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceState {
    Unchecked,
    Ready,
    NotRunning,
    Starting,
    Busy,
    Incompatible,
    Unsafe,
}

fn require_transport(_: &mut AppState, _: ListParams) -> Result<ListResult, ApiError> {
    Err(ApiError::unavailable(
        "voice service discovery requires a verified voice session",
    ))
}
