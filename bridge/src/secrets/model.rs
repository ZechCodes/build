use super::{Result, SecretError};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::fmt;

pub const MAX_VALUE_BYTES: usize = 16 * 1024;
pub const MAX_STAGED_PER_CREATOR: usize = 100;
pub const MAX_RETAINED_BLOBS: usize = 1_000;
pub const MAX_CONCURRENT_JOBS: usize = 4;
pub const STAGED_LIFETIME_SECONDS: i64 = 24 * 60 * 60;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "scope", rename_all = "snake_case", deny_unknown_fields)]
pub enum GrantScope {
    Agent {
        agent_id: String,
        conversation_id: String,
        generation: String,
    },
    Project {
        project_id: String,
    },
    Environment {
        environment_id: String,
    },
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StageContext {
    pub owner_id: String,
    pub conversation_id: String,
    pub generation: String,
    pub draft_id: Option<String>,
}

/// The tagged task shape is separate from the original untagged thread shape.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TaskStageContext {
    Task(TaskStageTarget),
}

/// New tasks have no task ID. Edits and comments require one.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "target", rename_all = "snake_case", deny_unknown_fields)]
pub enum TaskStageTarget {
    NewBody {
        project_id: String,
        draft_id: String,
    },
    Body {
        project_id: String,
        draft_id: String,
        task_id: String,
    },
    Comment {
        project_id: String,
        draft_id: String,
        task_id: String,
    },
}

impl TaskStageContext {
    pub(crate) fn project_id(&self) -> &str {
        let Self::Task(target) = self;
        match target {
            TaskStageTarget::NewBody { project_id, .. }
            | TaskStageTarget::Body { project_id, .. }
            | TaskStageTarget::Comment { project_id, .. } => project_id,
        }
    }
}

mod sealed {
    pub trait Sealed {}
    impl Sealed for super::StageContext {}
    impl Sealed for super::TaskStageContext {}
}

/// Only the built-in stage codecs can supply authenticated upload and vault context.
pub trait SecretStage: sealed::Sealed + Clone + Eq + Serialize + DeserializeOwned {
    fn validate(&self, grant: &GrantScope) -> Result<()>;
}

/// Immutable context authenticated by every vault blob. Metadata only.
/// The default keeps existing thread admission and persistence thread-typed.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SecretContext<S = StageContext> {
    pub id: String,
    pub device_id: String,
    pub creator: String,
    pub name: String,
    pub ttl_seconds: Option<i64>,
    pub grant: GrantScope,
    pub stage: S,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecretRecord<S = StageContext, D = String> {
    pub context: SecretContext<S>,
    pub created_at: i64,
    pub attached_at: Option<i64>,
    pub expires_at: Option<i64>,
    pub revoked_at: Option<i64>,
    pub revocation_reason: Option<String>,
    pub revision: i64,
    pub message_operation_id: Option<String>,
    pub upload_request_id: String,
    /// Digest of the sealed upload bytes. Private task stages carry no digest.
    pub upload_digest: D,
    pub blob_present: bool,
}

// Names and arbitrary caller metadata can be sensitive even when a value is
// absent. Debug formatting never traverses those fields, including nested ones.
impl fmt::Debug for StageContext {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("StageContext")
            .finish_non_exhaustive()
    }
}

impl<S> fmt::Debug for SecretContext<S> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SecretContext")
            .field("name", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

impl<S, D> fmt::Debug for SecretRecord<S, D> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SecretRecord")
            .field("context", &self.context)
            .field("revision", &self.revision)
            .finish_non_exhaustive()
    }
}

/// Intentionally neither Debug nor Serialize. Borrow only for encryption/release.
pub struct SecretValue(Vec<u8>);

impl SecretValue {
    pub fn new(bytes: Vec<u8>) -> Result<Self> {
        let value = Self(bytes);
        if value.0.len() > MAX_VALUE_BYTES || value.0.contains(&0) {
            return Err(SecretError::Invalid);
        }
        Ok(value)
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.0
    }
}

impl Drop for SecretValue {
    fn drop(&mut self) {
        // zeroize prevents the compiler from eliding this buffer cleanup.
        zeroize::Zeroize::zeroize(&mut self.0);
    }
}

pub fn validate_id(id: &str) -> Result<()> {
    let raw = id.strip_prefix("sec_").ok_or(SecretError::Invalid)?;
    validate_uuid(raw)
}

pub(crate) fn validate_uuid(value: &str) -> Result<()> {
    let uuid = uuid::Uuid::parse_str(value).map_err(|_| SecretError::Invalid)?;
    if uuid.hyphenated().to_string() != value {
        return Err(SecretError::Invalid);
    }
    Ok(())
}

impl SecretStage for StageContext {
    fn validate(&self, grant: &GrantScope) -> Result<()> {
        for text in [&self.owner_id, &self.conversation_id, &self.generation] {
            validate_text(text)?;
        }
        if let Some(draft) = &self.draft_id {
            validate_text(draft)?;
        }
        match grant {
            GrantScope::Agent {
                agent_id,
                conversation_id,
                generation,
            } => {
                for text in [agent_id, conversation_id, generation] {
                    validate_text(text)?;
                }
            }
            GrantScope::Project { project_id } => validate_text(project_id)?,
            GrantScope::Environment { environment_id } => validate_text(environment_id)?,
        }
        Ok(())
    }
}

impl SecretStage for TaskStageContext {
    fn validate(&self, grant: &GrantScope) -> Result<()> {
        let Self::Task(target) = self;
        let (project, draft, task) = match target {
            TaskStageTarget::NewBody {
                project_id,
                draft_id,
            } => (project_id, draft_id, None),
            TaskStageTarget::Body {
                project_id,
                draft_id,
                task_id,
            }
            | TaskStageTarget::Comment {
                project_id,
                draft_id,
                task_id,
            } => (project_id, draft_id, Some(task_id)),
        };
        validate_text(project)?;
        validate_uuid(draft)?;
        if let Some(task) = task {
            validate_text(task)?;
        }
        match grant {
            GrantScope::Project { project_id } if project_id == project => Ok(()),
            _ => Err(SecretError::Invalid),
        }
    }
}

impl<S: SecretStage> SecretContext<S> {
    pub fn validate(&self) -> Result<()> {
        validate_id(&self.id)?;
        for text in [&self.device_id, &self.creator, &self.name] {
            validate_text(text)?;
        }
        if self.ttl_seconds.is_some_and(|ttl| ttl <= 0) {
            return Err(SecretError::Invalid);
        }
        self.stage.validate(&self.grant)
    }
}

pub(crate) fn validate_text(text: &str) -> Result<()> {
    if text.is_empty() || text.len() > 128 || text.contains('\0') {
        return Err(SecretError::Invalid);
    }
    Ok(())
}

#[cfg(test)]
#[path = "model_tests.rs"]
mod tests;
