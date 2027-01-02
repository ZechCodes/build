//! Icon mutations change presentation only. No roster, task, thread or
//! project record is written, so activity cannot advance on an icon edit.
use super::AppState;
use crate::api::ApiError;
use crate::store::{IconDescriptor, ReadTransaction, Store, StoreError};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};

mod image;

impl AppState {
    fn icon_store(&self) -> Result<&Store, ApiError> {
        self.store
            .as_ref()
            .ok_or_else(|| ApiError::internal("Icons require a durable store"))
    }

    pub(crate) fn icon_list(&self) -> Result<Value, ApiError> {
        self.icon_store()?
            .read_task_projection(|read| Ok(list(read)))
            .map_err(ApiError::classify)?
    }

    pub(crate) fn icon_read(
        &self,
        project_id: &str,
        agent_id: Option<&str>,
        revision: &str,
    ) -> Result<Value, ApiError> {
        self.icon_store()?
            .read_task_projection(|read| Ok(image_at(read, project_id, agent_id, revision)))
            .map_err(ApiError::classify)?
    }

    pub(crate) fn icon_set(
        &mut self,
        project_id: &str,
        agent_id: Option<&str>,
        kind: &str,
        emoji: Option<&str>,
        png_base64: Option<&str>,
    ) -> Result<Value, ApiError> {
        validate_owner_ids(project_id, agent_id)?;
        self.refuse_archived_project(project_id)?;
        if self.projects.get(project_id).is_none() {
            return Err(ApiError::not_found("Unknown project"));
        }
        if let Some(id) = agent_id {
            self.agent_of_this_project(project_id, id)
                .map_err(|_| ApiError::not_found("Unknown agent for this project"))?;
        }
        let png = validated_image(kind, agent_id.is_some(), emoji, png_base64)?;
        let icon = IconDescriptor {
            project_id: project_id.to_owned(),
            agent_id: agent_id.map(str::to_owned),
            kind: kind.to_owned(),
            revision: uuid::Uuid::new_v4().to_string(),
            emoji: emoji.map(str::to_owned),
        };
        self.icon_store()?
            .save_icon(&icon, png.as_deref())
            .map_err(storage_error)?;
        Ok(json!({ "icon": (kind != "default").then_some(icon) }))
    }
}

/// The shared SQL lane calls these after typed wire normalization. It can
/// serve a cache miss even when a mutation has reserved the app.
pub(super) fn list(read: &ReadTransaction<'_>) -> Result<Value, ApiError> {
    let icons = read.icon_descriptors().map_err(storage_error)?;
    Ok(json!({ "icons": icons }))
}

pub(super) fn image_at(
    read: &ReadTransaction<'_>,
    project_id: &str,
    agent_id: Option<&str>,
    revision: &str,
) -> Result<Value, ApiError> {
    validate_owner_ids(project_id, agent_id)?;
    let bytes = read
        .icon_bytes(project_id, agent_id, revision)
        .map_err(storage_error)?
        .ok_or_else(|| ApiError::not_found("Icon image is no longer available"))?;
    Ok(json!({ "png_base64": STANDARD.encode(bytes) }))
}

fn validate_owner_ids(project_id: &str, agent_id: Option<&str>) -> Result<(), ApiError> {
    if project_id.is_empty() || agent_id == Some("") {
        return Err(ApiError::invalid_params("Icon owner IDs must be nonempty"));
    }
    Ok(())
}

fn storage_error(error: StoreError) -> ApiError {
    ApiError::internal(format!("Icon store: {error}"))
}

fn validated_image(
    kind: &str,
    agent: bool,
    emoji: Option<&str>,
    png: Option<&str>,
) -> Result<Option<Vec<u8>>, ApiError> {
    match (kind, emoji, png) {
        ("default", None, None) => Ok(None),
        ("project" | "harness", None, None) if agent => Ok(None),
        ("emoji", Some(value), None) => {
            const EMOJI: &str = include_str!("../../../fixtures/icons/emoji.txt");
            if EMOJI.lines().any(|candidate| candidate == value) {
                Ok(None)
            } else {
                Err(ApiError::invalid_params("Choose exactly one emoji"))
            }
        }
        ("image", None, Some(data)) => image::normalize(data).map(Some),
        _ => Err(ApiError::invalid_params(
            "Invalid icon choice or extra icon data",
        )),
    }
}
