//! Short, session-bound exchanges. Only the sealed envelope crosses the API.
use super::Handler;
use crate::api::ApiError;
use crate::app::AppState;
use crate::execution::CallContext;
use crate::{v1_context_method, v1_methods};
use serde::{Deserialize, Serialize};

pub fn methods() -> &'static [(&'static str, Handler)] {
    v1_methods![v1_context_method!(
        "connections.setup",
        setup,
        SetupRequest,
        SetupResult
    )]
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "phase", rename_all = "lowercase", deny_unknown_fields)]
pub enum SetupRequest {
    Challenge {},
    Submit { nonce: String, sealed: String },
    Poll { nonce: String },
}

#[derive(Serialize, Deserialize)]
#[serde(untagged)]
pub enum SetupResult {
    Challenge { nonce: String },
    Pending { pending: bool },
    Complete { sealed: String },
}

fn setup(
    app: &mut AppState,
    context: &CallContext,
    request: SetupRequest,
) -> Result<SetupResult, ApiError> {
    app.connection_setup
        .as_mut()
        .and_then(|s| s.handle(context, request).ok())
        .ok_or_else(|| ApiError::unavailable("Could not verify or apply HTTPS settings"))
}
