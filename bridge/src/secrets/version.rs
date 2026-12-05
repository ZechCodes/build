use super::{validate_id, validate_text, GrantScope, Result, SecretError, StageContext};
use serde::Serialize;

/// Authenticated, committed context of an edited value. The material version
/// is stored independently of the grant's mutable metadata revision.
#[derive(Clone, PartialEq, Eq, Serialize)]
pub struct VersionContext {
    pub id: String,
    pub device_id: String,
    pub creator: String,
    pub name: String,
    pub created_at: i64,
    pub attached_at: i64,
    pub expires_at: Option<i64>,
    pub grant: GrantScope,
    pub origin: VersionOrigin,
    pub agent_creator: Option<AgentCreator>,
}

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum VersionOrigin {
    Thread {
        stage: StageContext,
        operation_id: String,
        upload_request_id: String,
        original_ttl: Option<i64>,
        binding: Option<ThreadBinding>,
    },
    Task {
        project_id: String,
        target: String,
        task_id: Option<String>,
        draft_id: String,
        operation_id: String,
        upload_request_id: String,
        original_ttl: Option<i64>,
        binding: Option<TaskBinding>,
    },
    SettingsMove {
        predecessor_id: String,
        operation_id: String,
        actor_id: String,
        agent_project_id: Option<String>,
        agent_owner_id: Option<String>,
    },
}

#[derive(Clone, PartialEq, Eq, Serialize)]
pub struct AgentCreator {
    pub id: String,
    pub generation: String,
    pub incarnation: String,
}

#[derive(Clone, PartialEq, Eq, Serialize)]
pub struct ThreadBinding {
    pub project_id: String,
    pub owner_id: String,
    pub agent_id: String,
    pub conversation_id: String,
    pub generation: String,
    pub environment_id: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize)]
pub struct TaskBinding {
    pub task_id: String,
    pub comment_id: Option<String>,
    pub operation_id: String,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct SelectedVersion {
    pub physical_id: String,
    pub material_version: Option<i64>,
    pub context: VersionContext,
}

impl VersionContext {
    pub(crate) fn validate(&self) -> Result<()> {
        validate_id(&self.id)?;
        for field in [&self.device_id, &self.creator, &self.name] {
            validate_text(field)?;
        }
        if self.created_at < 0
            || self.attached_at < self.created_at
            || self.expires_at.is_some_and(|at| at <= self.attached_at)
        {
            return Err(SecretError::Invalid);
        }
        Ok(())
    }
}
