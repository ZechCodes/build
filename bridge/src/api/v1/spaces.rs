//! Key material goes only to an authenticated app request, never a durable write.
use super::{answer, board::ProjectRow, Answer, Handler, NoParams};
use crate::{
    api::ApiError, app::AppState, execution::CallContext, v1_context_method, v1_method, v1_methods,
};
use serde::{Deserialize, Serialize};

pub const CAPABILITY: &str = "spaces.v1";

pub fn methods() -> &'static [(&'static str, Handler)] {
    v1_methods![
        v1_context_method!("space.key_get", get, NoParams, KeyReply),
        v1_context_method!("space.key_install", install, Install, KeyReply),
        v1_method!("project.set_space", assign, Assignment, ProjectRow),
    ]
}

#[derive(Deserialize, Serialize)]
pub(crate) struct Install {
    pub account_id: String,
    pub key: String,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct KeyReply {
    pub account_id: String,
    pub key: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Assignment {
    project_id: String,
    space_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    if_space_id: Option<String>,
}

fn get(
    app: &mut AppState,
    caller: &CallContext,
    _: NoParams,
) -> Result<Answer<KeyReply>, ApiError> {
    app.space_key(caller, None)
}

fn install(
    app: &mut AppState,
    caller: &CallContext,
    params: Install,
) -> Result<Answer<KeyReply>, ApiError> {
    app.space_key(caller, Some(params))
}

fn assign(app: &mut AppState, params: Assignment) -> Result<Answer<ProjectRow>, ApiError> {
    answer(Ok(app.project_set_space(
        &params.project_id,
        &params.space_id,
        params.if_space_id.as_deref(),
    )?))
}

#[cfg(test)]
#[test]
fn spaces_require_write_scope_and_reject_an_account_selector_on_export() {
    for (method, handler) in methods() {
        super::testing::fixture_round_trips(methods(), method);
        assert_eq!(
            crate::api::effects::requires_write_scope(method),
            Some(true)
        );
        if *method == "space.key_get" {
            assert!(handler
                .parse_params(&serde_json::json!({"account_id":"other"}))
                .is_err());
        }
    }
}
