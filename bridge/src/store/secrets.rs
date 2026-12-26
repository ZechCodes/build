//! Dedicated secret metadata. Values and sealed uploads never enter SQLite.
//! Trusted service callers supply authorized canonical contexts. Message admission
//! must call `attach_in` inside its own main-store operation transaction.
mod attach;
mod post;
pub use post::attach_post_in;
pub(crate) use post::attach_post_with_clock_in;
mod audit;
mod audit_metadata;
pub(crate) mod change;
pub(crate) use audit_metadata::append_metadata_in;
mod eligibility;
mod release;
pub(super) use release::committed_member;
pub(crate) use release::{clock_observe_in, ReleaseGrant, ReleaseRecord};
mod format_floor;
mod key_state;
mod membership;
#[cfg(test)]
pub(crate) use membership::seed_current_project_for_test;
pub mod inventory;
pub(crate) mod management;
mod metadata;
mod read_retries;
pub(crate) use read_retries::SecretReadRetries;
mod agent_stage;
mod blobs;
mod records;
pub(crate) use blobs::Payer;
mod material;
pub(crate) use material::{
    publish_secret_version_in, retire_in as retire_blob_in, BlobOrigin, BlobStatus,
    VersionPublication, VersionSource,
};
mod retirement;
mod revoke;
pub(crate) use revoke::Revocation;
mod schema;
mod task;
mod task_body;
mod task_detail;
mod task_upload;
pub(crate) use agent_stage::require_current;
pub(super) use task::authorize_task_destination;
pub use task::{
    attach_task_secrets_in, revoke_task_secret_in, stage_task_secret_in, TaskSecretClaim,
    TaskSecretCreator, TaskSecretOwner, TaskSecretRecord,
};
pub use task_body::{edit_task_body_secrets_in, BodySecretChanges, BodySecretEdit};
pub(crate) use task_body::{validate_body_ref_ids, MAX_TASK_SECRET_REFS};
#[cfg(test)]
pub(crate) use task_detail::testing as task_detail_testing;
pub(crate) use task_detail::TaskSecretDescriptors;
mod writes;

pub use attach::attach_in;
pub(crate) use retirement::ProjectTaskRetirement;
pub(super) use retirement::{
    retire_agent_in, retire_conversation_in, retire_owner_in, retire_project_in,
    retire_project_task_bindings_in,
};
pub(super) use schema::{holds_no_secret_state, initialize_store, upgrade_edit_schema};
pub(super) use task::authorize_current_task_project;

pub(crate) fn store_error(error: crate::secrets::SecretError) -> super::StoreError {
    match error {
        crate::secrets::SecretError::Database(error) => super::StoreError::Db(error),
        crate::secrets::SecretError::Io(error) => super::StoreError::Io(error),
        error => super::StoreError::Io(std::io::Error::other(error.to_string())),
    }
}

pub(super) fn task_claim_store_error(error: crate::secrets::SecretError) -> super::StoreError {
    use super::StoreError;
    use crate::secrets::SecretError;
    match error {
        SecretError::Unavailable => StoreError::TaskSecretUnavailable,
        SecretError::Invalid => StoreError::TaskSecretInvalid,
        error => store_error(error),
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod key_tests;

#[cfg(test)]
mod expiry_tests;

#[cfg(test)]
mod edit_migration_tests;

#[cfg(test)]
mod post_tests;

#[cfg(test)]
mod task_tests;
