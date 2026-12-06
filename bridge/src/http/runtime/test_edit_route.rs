//! Explicit opt-in resource used only by carrier tests.
use crate::http::routes::{self, ResourceMatch, ResourceOperation, RouteError};
use crate::secrets::edit::METHOD;
use crate::secrets::upload::MAX_EDIT_REQUEST_BYTES;
use std::sync::LazyLock;

static EDIT: LazyLock<ResourceOperation> = LazyLock::new(|| ResourceOperation {
    method: METHOD.into(),
    operation_id: "secrets_edit".into(),
    verb: "POST".into(),
    path: "/v1/secrets/{secret_id}/edits".into(),
    path_params: vec!["secret_id".into()],
    request_max_bytes: MAX_EDIT_REQUEST_BYTES,
    response_max_bytes: 16 * 1024,
    requires_events: false,
});

pub(super) fn match_resource(
    verb: &str,
    path: &str,
    query: Option<&str>,
) -> Result<ResourceMatch, RouteError> {
    routes::match_operations(
        verb,
        path,
        query,
        routes::manifest().operations.iter().chain([&*EDIT]),
    )
}
