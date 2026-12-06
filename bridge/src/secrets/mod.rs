//! Device-local encrypted secret storage and private issued-session releases.
mod model;
mod version;
pub use version::*;
pub mod vault;
pub use model::*;

pub type Result<T> = std::result::Result<T, SecretError>;

/// Errors deliberately carry no secret values or caller-controlled context.
#[derive(Debug, thiserror::Error)]
pub enum SecretError {
    #[error("secret_io")]
    Io(#[from] std::io::Error),
    #[error("secret_database")]
    Database(#[from] rusqlite::Error),
    #[error("secret_invalid")]
    Invalid,
    #[error("secret_limit")]
    Limit,
    #[error("secret_unavailable")]
    Unavailable,
    #[error(
        "vault format floor admission refused (supported format {}). Use a matching task database and a compatible bridge.",
        vault::format_floor::SUPPORTED_FORMAT
    )]
    VaultFormatFloor,
    #[error("unauthorized")]
    Unauthorized,
    #[error("project_archived")]
    ProjectArchived,
    #[error("secret_expired")]
    Expired,
    #[error("secret_revoked")]
    Revoked,
    #[error("edit_abandoned")]
    EditAbandoned,
    #[error("secret_conflict")]
    Conflict,
    #[error("secret_clock_rollback")]
    ClockRollback,
}

impl From<crate::store::StoreError> for SecretError {
    fn from(error: crate::store::StoreError) -> Self {
        match error {
            crate::store::StoreError::Db(error) => Self::Database(error),
            crate::store::StoreError::Io(error) => Self::Io(error),
            _ => Self::Unavailable,
        }
    }
}
pub(crate) mod edit;
pub use edit::{EditReply, EditRequest};
mod lifecycle;
pub use lifecycle::*;
#[cfg(test)]
mod backup_tests;
pub(crate) mod clock;
pub use clock::Clock;
mod sweeper;
pub use sweeper::SweeperHandle;

mod recovery;

mod release_model;
pub use release_model::{SecretAuditRecord, SecretAuditSummary, SecretCaller};

mod post;
pub mod upload;
pub use post::SecretPostBinding;
