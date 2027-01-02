//! Icon identity and image bytes travel separately. Only the exact revision
//! listed for an owner can be read, so a late read cannot fetch a replacement.
use super::{answer, Answer, Handler, NoParams};
use crate::api::ApiError;
use crate::app::AppState;
use crate::store::IconDescriptor;
use crate::{v1_method, v1_methods};
use serde::{Deserialize, Serialize};

pub const CAPABILITY: &str = "icons.v1";

pub fn methods() -> &'static [(&'static str, Handler)] {
    v1_methods![
        v1_method!("icon.list", list, NoParams, IconList),
        v1_method!("icon.read", read, IconReadParams, IconImage),
        v1_method!("icon.set", set, IconSetParams, SavedIcon),
    ]
}

#[derive(Deserialize, Serialize)]
struct IconReadParams {
    project_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    agent_id: Option<String>,
    revision: String,
}

#[derive(Deserialize, Serialize)]
struct IconSetParams {
    project_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    agent_id: Option<String>,
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    emoji: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    png_base64: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct IconList {
    icons: Vec<IconDescriptor>,
}

#[derive(Deserialize, Serialize)]
struct IconImage {
    png_base64: String,
}

#[derive(Deserialize, Serialize)]
struct SavedIcon {
    icon: Option<IconDescriptor>,
}

fn list(app: &mut AppState, _: NoParams) -> Result<Answer<IconList>, ApiError> {
    answer(Ok(app.icon_list()?))
}

fn read(app: &mut AppState, params: IconReadParams) -> Result<Answer<IconImage>, ApiError> {
    answer(Ok(app.icon_read(
        &params.project_id,
        params.agent_id.as_deref(),
        &params.revision,
    )?))
}

fn set(app: &mut AppState, params: IconSetParams) -> Result<Answer<SavedIcon>, ApiError> {
    let saved = app.icon_set(
        &params.project_id,
        params.agent_id.as_deref(),
        &params.kind,
        params.emoji.as_deref(),
        params.png_base64.as_deref(),
    )?;
    app.notify_icons_changed();
    answer(Ok(saved))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_fixture_round_trips_and_rejects_untrusted_url_fields() {
        for (name, handler) in methods() {
            super::super::testing::fixture_round_trips(methods(), name);
            let mut params = super::super::testing::fixture(name)["params"].clone();
            params["url"] = "https://example.org/file.png".into();
            assert!(handler.parse_params(&params).is_err());
            assert_eq!(
                crate::api::effects::requires_write_scope(name),
                Some(*name == "icon.set")
            );
        }
    }
}
