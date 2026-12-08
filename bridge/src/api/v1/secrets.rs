//! Sealed uploads and bounded, metadata-only secret operations.
use super::{Answer, Handler};
use crate::api::ApiError;
use crate::app::AppState;
use crate::execution::CallContext;
use crate::secrets::{
    EditReply, EditRequest, GrantScope, SecretRecord, SecretStage, StageContext, TaskStageContext,
};
use crate::store::secrets::inventory::{
    InventoryPage, InventoryQuery, InventoryRow, InventorySource,
};
use crate::{v1_context_method, v1_methods};
use serde::{Deserialize, Serialize};

pub(crate) const MAX_INVENTORY_REQUEST_BYTES: usize = 8 * 1024;

pub fn methods() -> &'static [(&'static str, Handler)] {
    v1_methods![
        v1_context_method!("secrets.create", create, CreateParams, SecretMetadata),
        v1_context_method!("secrets.list", list, ListParams, MetadataPage),
        v1_context_method!("secrets.revoke", revoke, RevokeRequest, RevokeReply),
        v1_context_method!("secrets.audit", audit, AuditRequest, AuditPage),
        v1_context_method!(
            "secrets.inventory",
            inventory,
            InventoryQuery,
            InventoryPage
        ),
        v1_context_method!("secrets.edit", edit, EditRequest, EditReply),
    ]
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SecretScope {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<StageContext>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub task_attachments: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_stage: Option<TaskStageContext>,
}

impl SecretScope {
    pub fn validate(&self) -> crate::secrets::Result<()> {
        if self.task_attachments {
            return self.validate_task_selector();
        }
        if self.task_stage.is_some() {
            return Err(crate::secrets::SecretError::Invalid);
        }
        let mut fields = match (&*self.project_id, &self.environment_id, &self.stage) {
            ("", Some(environment), None) => vec![environment.as_str()],
            (project, None, _) if !project.is_empty() => vec![project],
            _ => return Err(crate::secrets::SecretError::Invalid),
        };
        if let Some(stage) = &self.stage {
            fields.extend([
                stage.owner_id.as_str(),
                stage.conversation_id.as_str(),
                stage.generation.as_str(),
            ]);
            if let Some(draft) = &stage.draft_id {
                let id = uuid::Uuid::parse_str(draft)
                    .map_err(|_| crate::secrets::SecretError::Invalid)?;
                if id.hyphenated().to_string() != *draft {
                    return Err(crate::secrets::SecretError::Invalid);
                }
            }
        }
        if fields
            .iter()
            .any(|field| field.is_empty() || field.len() > 128 || field.contains('\0'))
        {
            return Err(crate::secrets::SecretError::Invalid);
        }
        Ok(())
    }

    fn validate_task_selector(&self) -> crate::secrets::Result<()> {
        if self.environment_id.is_some() || self.stage.is_some() {
            return Err(crate::secrets::SecretError::Invalid);
        }
        crate::secrets::validate_text(&self.project_id)?;
        if let Some(stage) = &self.task_stage {
            stage.validate(&GrantScope::Project {
                project_id: self.project_id.clone(),
            })?;
        }
        Ok(())
    }

    pub(crate) fn require_grant_selector(&self) -> crate::secrets::Result<()> {
        if self.task_stage.is_some() {
            return Err(crate::secrets::SecretError::Invalid);
        }
        Ok(())
    }
}

// Upload bytes deliberately have no Debug implementation.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CreateParams {
    pub request_id: String,
    pub device_id: String,
    pub creator: String,
    pub scope: WireStageContext,
    pub grant: GrantScope,
    pub name: String,
    pub ttl_seconds: Option<i64>,
    pub sealed_payload: String,
}

pub fn default_limit() -> usize {
    100
}

fn is_false(value: &bool) -> bool {
    !value
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ListParams {
    pub scope: SecretScope,
    #[serde(default, skip_serializing_if = "is_false")]
    pub include_environment: bool,
    #[serde(default)]
    pub secret_ids: Vec<String>,
    #[serde(default)]
    pub request_ids: Vec<String>,
    #[serde(default)]
    pub after: Option<String>,
    #[serde(default = "default_limit")]
    pub limit: usize,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RevokeParams {
    pub scope: SecretScope,
    pub secret_id: String,
    pub operation_id: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AuditParams {
    pub scope: SecretScope,
    pub secret_id: String,
    #[serde(default)]
    pub after: AuditPosition,
    #[serde(default = "default_limit")]
    pub limit: usize,
}

/// Inventory selectors opt in by carrying a tagged scope. Keep the ordinary
/// decoder and its diagnostics for existing callers.
#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum ScopedRequest<Legacy, Management> {
    Legacy(Legacy),
    Management(Management),
}

impl<'de, Legacy, Management> Deserialize<'de> for ScopedRequest<Legacy, Management>
where
    Legacy: serde::de::DeserializeOwned,
    Management: serde::de::DeserializeOwned,
{
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let params = serde_json::Value::deserialize(deserializer)?;
        let scope = &params["scope"];
        if scope.is_object() && management_selector(scope) {
            serde_json::from_value(params)
                .map(Self::Management)
                .map_err(|_| serde::de::Error::custom("secret_invalid"))
        } else {
            serde_json::from_value(params)
                .map(Self::Legacy)
                .map_err(serde::de::Error::custom)
        }
    }
}

pub(crate) type AuditRequest = ScopedRequest<AuditParams, ManagementAuditParams>;
pub(crate) type RevokeRequest = ScopedRequest<RevokeParams, ManagementRevokeParams>;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ManagementAuditParams {
    pub scope: InventorySource,
    pub secret_id: String,
    #[serde(default)]
    pub after: Option<String>,
    #[serde(default = "default_limit")]
    pub limit: usize,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ManagementRevokeParams {
    pub scope: InventorySource,
    pub secret_id: String,
    pub operation_id: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ManagementRevokeReceipt {
    pub secret: InventoryRow,
    pub revoked_at: i64,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
pub(crate) enum RevokeReply {
    Legacy(SecretMetadata),
    Management(ManagementRevokeReceipt),
}

#[derive(Deserialize)]
struct ManagementSelector {
    // A present tag opts in even when the selector will fail typed validation.
    #[serde(rename = "kind")]
    _kind: serde::de::IgnoredAny,
}

pub(crate) fn management_selector<'de>(scope: impl serde::Deserializer<'de>) -> bool {
    ManagementSelector::deserialize(scope).is_ok()
}

// Use the same compiled switch for dispatch and the published capability.
pub(crate) const MANAGEMENT_ENABLED: bool = true;

#[derive(Clone, Copy, Default)]
pub(crate) struct ManagementRollout {
    #[cfg(test)]
    override_for_test: Option<bool>,
}

impl ManagementRollout {
    #[cfg(test)]
    pub(crate) fn override_for_test(enabled: bool) -> Self {
        Self {
            override_for_test: Some(enabled),
        }
    }

    pub(crate) fn is_enabled(self) -> bool {
        #[cfg(test)]
        if let Some(enabled) = self.override_for_test {
            return enabled;
        }
        MANAGEMENT_ENABLED
    }

    pub(crate) fn require(self) -> Result<(), ApiError> {
        if self.is_enabled() {
            Ok(())
        } else {
            Err(ApiError::UnsupportedFeature {
                message: "Secret management is not supported",
            })
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum AuditPosition {
    Legacy(i64),
    Scoped(String),
}

impl Default for AuditPosition {
    fn default() -> Self {
        Self::Legacy(0)
    }
}

/// Keep the thread and task shapes strict while preserving the common wire
/// envelope's named field refusals.
#[derive(Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum WireStageContext {
    Thread(StageContext),
    Task(TaskStageContext),
}

impl From<StageContext> for WireStageContext {
    fn from(stage: StageContext) -> Self {
        Self::Thread(stage)
    }
}

impl From<TaskStageContext> for WireStageContext {
    fn from(stage: TaskStageContext) -> Self {
        Self::Task(stage)
    }
}

/// Explicit allowlist: storage blob facts and ciphertext digests never escape.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SecretMetadata {
    pub secret_id: String,
    pub request_id: String,
    pub name: String,
    pub ttl_seconds: Option<i64>,
    pub grant: GrantScope,
    pub scope: WireStageContext,
    pub created_at: i64,
    pub attached_at: Option<i64>,
    pub expires_at: Option<i64>,
    pub revoked_at: Option<i64>,
    pub revision: i64,
    pub status: String,
}

impl SecretMetadata {
    pub fn from_record<S: Clone + Into<WireStageContext>, D>(
        record: &SecretRecord<S, D>,
        now: i64,
    ) -> Self {
        let status = SecretLifecycle {
            created_at: record.created_at,
            attached_at: record.attached_at,
            expires_at: record.expires_at,
            revoked_at: record.revoked_at,
            revocation_reason: record.revocation_reason.as_deref(),
            blob_present: record.blob_present,
        }
        .status(now);
        Self {
            secret_id: record.context.id.clone(),
            request_id: record.upload_request_id.clone(),
            name: record.context.name.clone(),
            ttl_seconds: record.context.ttl_seconds,
            grant: record.context.grant.clone(),
            scope: record.context.stage.clone().into(),
            created_at: record.created_at,
            attached_at: record.attached_at,
            expires_at: record.expires_at,
            revoked_at: record.revoked_at,
            revision: record.revision,
            status: status.into(),
        }
    }
}

/// Status rules shared by stage metadata and committed inventory snapshots.
pub(crate) struct SecretLifecycle<'a> {
    pub created_at: i64,
    pub attached_at: Option<i64>,
    pub expires_at: Option<i64>,
    pub revoked_at: Option<i64>,
    pub revocation_reason: Option<&'a str>,
    pub blob_present: bool,
}

impl SecretLifecycle<'_> {
    pub(crate) fn status(&self, now: i64) -> &'static str {
        if self.revocation_reason == Some("expired") {
            "expired"
        } else if self.revoked_at.is_some() {
            "revoked"
        } else if self.expires_at.is_some_and(|expiry| now >= expiry)
            || (self.attached_at.is_none()
                && now.saturating_sub(self.created_at) >= crate::secrets::STAGED_LIFETIME_SECONDS)
        {
            "expired"
        } else if !self.blob_present {
            "unavailable"
        } else if self.attached_at.is_none() {
            "staged"
        } else {
            "available"
        }
    }
}

#[derive(Deserialize, Serialize)]
pub struct MetadataPage {
    pub secrets: Vec<SecretMetadata>,
    pub server_now: i64,
    pub next: Option<String>,
}

#[derive(Deserialize, Serialize)]
pub struct AuditPage {
    pub events: Vec<AuditEvent>,
    pub server_now: i64,
    pub next: Option<AuditPosition>,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
pub enum AuditEvent {
    Management(ManagementAuditEvent),
    Task(TaskAuditEvent),
    Legacy(crate::secrets::SecretAuditRecord),
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ManagementAuditEvent {
    pub sequence: i64,
    pub secret_id: String,
    pub actor_kind: Option<String>,
    pub actor_id: Option<String>,
    pub occurred_at: i64,
    pub attempt_count: i64,
    pub last_occurred_at: i64,
    pub outcome: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edit: Option<ManagementAuditEdit>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ManagementAuditEdit {
    pub previous_revision: Option<i64>,
    pub revision: i64,
    pub value_changed: bool,
    pub expiry_changed: bool,
    pub previous_expires_at: Option<i64>,
    pub expires_at: Option<i64>,
}

/// Task lifecycle facts carry the authenticated actor and any resolved task
/// owner. The legacy thread event shape remains byte-compatible.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TaskAuditEvent {
    pub sequence: i64,
    pub secret_id: String,
    pub project_id: String,
    pub task_id: Option<String>,
    pub comment_id: Option<String>,
    pub actor_kind: String,
    pub actor_id: String,
    pub actor_generation: Option<String>,
    pub actor_incarnation: Option<String>,
    pub request_id: String,
    pub occurred_at: i64,
    pub attempt_count: i64,
    pub last_occurred_at: i64,
    pub outcome: String,
}

fn create(
    app: &mut AppState,
    context: &CallContext,
    params: CreateParams,
) -> Result<Answer<SecretMetadata>, ApiError> {
    app.secret_create(Some(context), params)
}
fn revoke(
    app: &mut AppState,
    context: &CallContext,
    params: RevokeRequest,
) -> Result<Answer<RevokeReply>, ApiError> {
    match params {
        ScopedRequest::Legacy(params) => app.secret_revoke(Some(context), params),
        ScopedRequest::Management(params) => {
            app.require_secret_management()?;
            app.secret_management_revoke(context, params)
        }
    }
}
fn list(
    app: &mut AppState,
    context: &CallContext,
    params: ListParams,
) -> Result<Answer<MetadataPage>, ApiError> {
    app.secret_list(Some(context), params)
}
fn audit(
    app: &mut AppState,
    context: &CallContext,
    params: AuditRequest,
) -> Result<Answer<AuditPage>, ApiError> {
    match params {
        ScopedRequest::Legacy(params) => app.secret_audit(Some(context), params),
        ScopedRequest::Management(params) => {
            app.require_secret_management()?;
            app.secret_management_audit(context, params)
        }
    }
}

fn inventory(
    app: &mut AppState,
    context: &CallContext,
    params: InventoryQuery,
) -> Result<Answer<InventoryPage>, ApiError> {
    app.require_secret_management()?;
    app.secret_inventory(context, params)
}

fn edit(
    app: &mut AppState,
    context: &CallContext,
    params: EditRequest,
) -> Result<Answer<EditReply>, ApiError> {
    app.require_secret_management()?;
    app.secret_edit(context, params)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn management_audit_accepts_inventory_source() {
        let params = serde_json::json!({
            "scope": {"kind": "agent", "project_id": "fixture-project"},
            "secret_id": "sec_00000000-0000-4000-8000-000000000007",
            "limit": 1,
        });
        let parsed = super::super::normalize_read_params("secrets.audit", &params);
        assert!(
            parsed.is_ok(),
            "management audit should accept the inventory source selector"
        );
    }

    #[test]
    fn management_wire_keeps_existing_secret_contracts_and_refuses_mixed_selectors() {
        use super::super::normalize_read_params;
        use super::super::testing::{fixture, fixture_round_trips};

        for method in ["secrets.audit", "secrets.revoke"] {
            fixture_round_trips(methods(), method);
            let fixture = fixture(method);
            for example in fixture["examples"].as_array().unwrap() {
                super::super::check_read_result(method, example["result"].clone()).unwrap();
                normalize_read_params(method, &example["params"]).unwrap();
            }
        }

        let params = serde_json::json!({
            "scope": {"kind":"environment", "environment_id":"fixture", "SYNTHETIC_HIDDEN_FIELD":true},
            "secret_id": "sec_00000000-0000-4000-8000-000000000007",
        });
        let error = normalize_read_params("secrets.audit", &params).unwrap_err();
        assert_eq!(error.message(), "secret_invalid");
    }

    #[test]
    fn swept_expiry_tombstone_remains_expired_metadata() {
        let context = crate::secrets::SecretContext {
            id: format!("sec_{}", uuid::Uuid::new_v4()),
            device_id: "synthetic-device".into(),
            creator: "device_user".into(),
            name: "TEST".into(),
            ttl_seconds: Some(60),
            grant: GrantScope::Project {
                project_id: "synthetic-project".into(),
            },
            stage: StageContext {
                owner_id: "owner".into(),
                conversation_id: "agent".into(),
                generation: "thread".into(),
                draft_id: None,
            },
        };
        let record = SecretRecord {
            context,
            created_at: 100,
            attached_at: Some(100),
            expires_at: Some(160),
            revoked_at: Some(160),
            revocation_reason: Some("expired".into()),
            revision: 3,
            message_operation_id: Some("operation".into()),
            upload_request_id: uuid::Uuid::new_v4().to_string(),
            upload_digest: "a".repeat(64),
            blob_present: false,
        };
        assert_eq!(SecretMetadata::from_record(&record, 160).status, "expired");
    }
    #[test]
    fn secret_contract_fixtures_round_trip() {
        for (method, _) in methods() {
            super::super::testing::fixture_round_trips(methods(), method);
        }
    }
}
