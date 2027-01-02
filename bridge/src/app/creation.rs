//! One durable command owns the project and any requested first workspace.
use super::AppState;
use crate::api::writes::{ProgressState, WriteMetadata, WriteProgress};
use crate::api::ApiError;
use crate::app::workspaces::filesystem_claims::FilesystemLease;
use crate::app::AppMutex;
use crate::store::{
    MutationAdmission, MutationOwner, MutationRecord, MutationResource, StoreWriter,
};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

pub(in crate::app) const PRINCIPAL: &str = "device_user";
mod agent;
mod claims;
mod environment;
mod execution;
mod recovery;
mod rift_preflight;
mod service;
mod sources;
pub(in crate::app) use execution::execute;
#[cfg(test)]
use execution::project_step;
pub(in crate::app) use recovery::RecoveryDestination;
pub(in crate::app) use service::{dispatch, start, CreationDispatches};
#[cfg(test)]
mod tests;

pub(in crate::app) fn admit(
    state: &Arc<AppMutex>,
    method: &str,
    params: Value,
    metadata: WriteMetadata,
) -> Result<MutationRecord, ApiError> {
    let params = crate::api::v1::normalize_read_params(method, &params)?;
    validate_creation(method, &params)?;
    let _archive_hold = ArchiveAdmissionHold::enter(state, method, &params)?;
    let writer = state
        .lock()
        .unwrap()
        .store
        .as_ref()
        .ok_or_else(|| ApiError::unavailable("creation needs a durable store"))?
        .writer();
    if let Some(record) = writer
        .creation_record(PRINCIPAL, &metadata.operation_id)
        .map_err(admission_error)?
    {
        guard_archived_creation_record(&state.lock().unwrap(), &record)?;
        return retry_recorded(&writer, record, method, params, metadata);
    }
    let CreationScope {
        writer,
        scope,
        owner,
        project_key,
    } = capture_scope(&state.lock().unwrap(), method, &params)?;
    validate_continuation(&writer, &params, &scope, project_key.as_deref())?;
    let retained = writer
        .creation_record(PRINCIPAL, &metadata.operation_id)
        .map_err(admission_error)?;
    let (acceptance, reservations) = match retained {
        Some(record) => {
            guard_archived_creation_record(&state.lock().unwrap(), &record)?;
            (record.acceptance, record.reservations)
        }
        None => reserve_attempt(state, method, &params, &owner, &metadata.operation_id)?,
    };
    // The new environment owns its attempt before its config exists. This also
    // orders later create_project claims behind an unresolved first attempt.
    let owner = if method == "environment.create" {
        reservations
            .first()
            .ok_or_else(|| ApiError::unavailable("environment reservation missing"))?
            .owner
            .clone()
    } else {
        owner
    };
    #[cfg(test)]
    tests::at_boundary(tests::Boundary::AdmissionPrepared);
    writer
        .admit_mutation(&MutationAdmission {
            principal: PRINCIPAL.into(),
            operation_id: metadata.operation_id,
            method: method.into(),
            params,
            scope,
            owners: vec![owner],
            resources: vec![],
            reservations,
            after: metadata.after,
            recovery_policy: "external".into(),
            accepted_epoch: crate::bridge_epoch::current().into(),
            acceptance,
        })
        .map_err(admission_error)
}
/// A replay can carry an existing project only in its saved authority, rather
/// than its environment-scoped input. Terminal outcomes remain readable.
fn guard_archived_creation_record(app: &AppState, record: &MutationRecord) -> Result<(), ApiError> {
    if matches!(record.state.as_str(), "succeeded" | "failed") {
        return Ok(());
    }
    if record.creation_recovery_refusal.is_some() {
        return Err(ApiError::unavailable(recovery::DESTINATION_REFUSAL));
    }
    if let Some(id) = record.execution["project_key"]
        .as_str()
        .and_then(|key| app.project_id_for_archive_key(key))
    {
        app.refuse_archived_project(&id)?;
    }
    Ok(())
}

fn retry_recorded(
    writer: &StoreWriter,
    record: MutationRecord,
    method: &str,
    params: Value,
    metadata: WriteMetadata,
) -> Result<MutationRecord, ApiError> {
    // The paired-device principal can read its retained result even when the
    // original scope is gone. Reuse its saved authority and reservations, but
    // let the journal compare the submitted method, intent and dependencies.
    writer
        .admit_mutation(&MutationAdmission {
            principal: PRINCIPAL.into(),
            operation_id: metadata.operation_id,
            method: method.into(),
            params,
            scope: record.scope,
            owners: record
                .owners
                .into_iter()
                .map(|owner| MutationOwner {
                    kind: owner.kind,
                    id: owner.id,
                    generation: owner.generation,
                })
                .collect(),
            resources: record.resources,
            reservations: record.reservations,
            after: metadata.after,
            recovery_policy: record.recovery_policy,
            accepted_epoch: record.accepted_epoch,
            acceptance: record.acceptance,
        })
        .map_err(admission_error)
}

struct CreationScope {
    writer: StoreWriter,
    scope: Value,
    owner: MutationOwner,
    project_key: Option<String>,
}
fn capture_scope(app: &AppState, method: &str, params: &Value) -> Result<CreationScope, ApiError> {
    app.refuse_creation_recovery(method, params)
        .map_err(ApiError::unavailable)?;
    if app.project_deletion_in_progress {
        return Err(ApiError::busy(super::rpc::PROJECT_DELETION_IN_PROGRESS));
    }
    let store = app
        .store
        .as_ref()
        .ok_or_else(|| ApiError::unavailable("creation needs a durable store"))?;
    if method != "workspace.create" && app.config_path.is_none() {
        return Err(ApiError::unavailable(
            "creation needs durable project configuration",
        ));
    }
    let (kind, id, project_key) = if method == "environment.create" {
        ("device", "local", None)
    } else if method == "environment.create_project" {
        let id = params["environment_id"].as_str().unwrap();
        app.projects
            .environment(id)
            .ok_or_else(|| ApiError::invalid_params("unknown environment"))?;
        ("environment", id, None)
    } else {
        let id = params["project_id"].as_str().unwrap();
        let project = app.project_for(id).map_err(ApiError::from)?;
        ("project", id, Some(project.project_key.clone()))
    };
    Ok(CreationScope {
        writer: store.writer(),
        scope: json!({format!("{kind}_id"):id}),
        owner: MutationOwner {
            kind: kind.into(),
            id: id.into(),
            generation: 0,
        },
        project_key,
    })
}
fn reserve_attempt(
    state: &Arc<AppMutex>,
    method: &str,
    params: &Value,
    owner: &MutationOwner,
    operation_id: &str,
) -> Result<(Value, Vec<MutationResource>), ApiError> {
    let creation = if method != "workspace.create" {
        sources::reserve(state, method, params, operation_id)?
    } else {
        let app = state.lock().unwrap();
        let project = app
            .project_for(params["project_id"].as_str().unwrap())
            .map_err(ApiError::from)?;
        let workspace = app
            .reserve_creation_workspace(params["project_id"].as_str().unwrap(), params)
            .map_err(ApiError::from)?;
        json!({"project_id":params["project_id"],"project_key":project.project_key,"workspace":workspace,"steps":[]})
    };
    let (kind, id) = if method != "workspace.create" {
        ("project", creation["project_key"].as_str())
    } else {
        ("workspace", creation["workspace"]["id"].as_str())
    };
    let id = id.ok_or_else(|| ApiError::unavailable("creation reservation missing"))?;
    let reservation = MutationResource {
        kind: kind.into(),
        id: id.into(),
        owner: if method == "environment.create" {
            MutationOwner {
                kind: "environment".into(),
                id: creation["environment_id"]
                    .as_str()
                    .ok_or_else(|| ApiError::unavailable("environment reservation missing"))?
                    .into(),
                generation: 0,
            }
        } else {
            owner.clone()
        },
    };
    let mut creation = creation;
    creation["effect_state"] = json!("not_started");
    creation["effect_step"] = json!(if method != "workspace.create" {
        if creation["source_plan"]
            .as_array()
            .is_some_and(|p| !p.is_empty())
        {
            "sources"
        } else {
            "project"
        }
    } else {
        "workspace"
    });
    Ok((json!({"creation":creation}), vec![reservation]))
}
fn admission_error(error: crate::store::StoreError) -> ApiError {
    match error {
        crate::store::StoreError::OperationConflict { operation_id } => ApiError::conflict(
            "A conflicting creation attempt is retained",
            Some(json!({"operation_id":operation_id})),
        ),
        crate::store::StoreError::MutationBusy => {
            ApiError::busy("creation journal capacity reached")
        }
        crate::store::StoreError::MutationInvalid(message) => ApiError::invalid_params(message),
        error => ApiError::unavailable(error.to_string()),
    }
}
fn validation_refusal(message: impl Into<String>, step: &str) -> ApiError {
    ApiError::InvalidParams {
        message: message.into(),
        details: Some(json!({"creation":{"step":step}})),
    }
}
fn validate_creation(method: &str, params: &Value) -> Result<(), ApiError> {
    if !matches!(
        method,
        "environment.create" | "environment.create_project" | "workspace.create"
    ) {
        return Err(ApiError::unavailable("method is not a journaled creation"));
    }
    let project = if method == "environment.create" {
        &params["project"]
    } else {
        params
    };
    let workspace = if method != "workspace.create" {
        super::spaces::requested_space(project).map_err(ApiError::invalid_params)?;
        validate_project_name(project)?;
        &project["workspace"]
    } else {
        params
    };
    if method == "environment.create" {
        validate_environment(params)?;
    }
    if let Some(isolation) = workspace.get("isolation").and_then(Value::as_str) {
        if crate::isolation::Isolation::from_wire(isolation).is_none() {
            return Err(validation_refusal(
                format!("unknown isolation: {isolation}"),
                "workspace",
            ));
        }
    }
    Ok(())
}
fn validate_project_name(project: &Value) -> Result<(), ApiError> {
    let name = project["name"].as_str().unwrap_or("");
    if name.trim().is_empty() || name.len() > 256 || name.chars().any(char::is_control) {
        return Err(validation_refusal(
            "project name must be one line between 1 and 256 bytes",
            "project",
        ));
    }
    Ok(())
}
fn validate_environment(params: &Value) -> Result<(), ApiError> {
    if params["sources"].as_array().is_none_or(Vec::is_empty) {
        return Err(validation_refusal(
            "an environment must have at least one source",
            "environment",
        ));
    }
    if let Some(name) = params["name"].as_str() {
        if name.trim().is_empty() || name.len() > 256 || name.chars().any(char::is_control) {
            return Err(validation_refusal(
                "environment name must be one line between 1 and 256 bytes",
                "environment",
            ));
        }
    }
    if let Some(isolation) = params["isolation"].as_str() {
        if crate::isolation::Isolation::from_wire(isolation).is_none() {
            return Err(validation_refusal(
                "unknown environment isolation",
                "environment",
            ));
        }
    }
    Ok(())
}
fn validate_continuation(
    writer: &StoreWriter,
    params: &Value,
    scope: &Value,
    project_key: Option<&str>,
) -> Result<(), ApiError> {
    let Some(id) = params.get("continues").and_then(Value::as_str) else {
        return Ok(());
    };
    let record = writer
        .creation_record(PRINCIPAL, id)
        .map_err(|e| ApiError::unavailable(e.to_string()))?
        .ok_or_else(|| ApiError::invalid_params("continued attempt not found"))?;
    if !matches!(
        record.method.as_str(),
        "environment.create" | "environment.create_project" | "workspace.create"
    ) {
        return Err(ApiError::invalid_params(
            "continued operation is not a creation attempt",
        ));
    }
    if !matches!(record.state.as_str(), "succeeded" | "failed")
        || record
            .outcome
            .as_ref()
            .is_some_and(|o| o["effect"] == "unknown")
    {
        return Err(ApiError::busy(
            "continued attempt is still checking or needs cleanup",
        ));
    }
    // A reused project number is not ownership evidence, even for equal scopes.
    // Environment chaining remains bound to its existing environment scope.
    let same_scope = match project_key {
        Some(key) => record.execution["project_key"].as_str() == Some(key),
        None => {
            record.scope == *scope
                || (record.method == "environment.create"
                    && record.execution["environment_id"] == scope["environment_id"]
                    && scope["environment_id"].is_string())
        }
    };
    if !same_scope {
        return Err(ApiError::invalid_params(
            "continued attempt belongs to another scope",
        ));
    }
    Ok(())
}
/// Held by operation from creation through terminal recording, including
/// recovery. The project may be visible before the agent step has run.
#[derive(Default)]
pub(in crate::app) struct ProjectClaims {
    sources: Vec<super::projects::SourceDirectoryLease>,
    initial_agent: Option<(String, Value)>,
}

impl AppState {
    fn hold_creation_agent(&mut self, record: &MutationRecord) {
        let (Some(owner), Some(key), Some(choice)) = (
            record.execution["source_owner"].as_str(),
            record.execution["project_key"].as_str(),
            execution::project_agent_params(record),
        ) else {
            return;
        };
        self.project_creation_claims
            .entry(owner.to_owned())
            .or_default()
            .initial_agent = Some((key.to_owned(), choice.clone()));
    }

    pub(in crate::app) fn pending_project_agent(&self, key: &str) -> Option<(&str, &Value)> {
        self.project_creation_claims
            .iter()
            .find_map(|(operation, claims)| {
                let (project_key, choice) = claims.initial_agent.as_ref()?;
                (key == project_key).then_some((operation.as_str(), choice))
            })
    }

    pub(in crate::app) fn refuse_pending_creation(&self, project_id: &str) -> Result<(), String> {
        let Some(project) = self.projects.get(project_id) else {
            return Ok(());
        };
        let Some(store) = &self.store else {
            return Ok(());
        };
        let pending = store
            .writer()
            .pending_creations()
            .map_err(|e| e.to_string())?;
        if pending.iter().any(|record| {
            record.execution["project_key"].as_str() == Some(project.project_key.as_str())
        }) {
            return Err(crate::reclaim::BUSY.into());
        }
        Ok(())
    }
    pub(in crate::app) fn refuse_pending_environment_creation(
        &self,
        environment: &str,
    ) -> Result<(), String> {
        let Some(store) = &self.store else {
            return Ok(());
        };
        if store
            .writer()
            .pending_creations()
            .map_err(|e| e.to_string())?
            .iter()
            .any(|r| {
                r.execution["environment_id"] == environment
                    || r.scope["environment_id"] == environment
            })
        {
            return Err("environment has a pending creation; wait for it to settle".into());
        }
        Ok(())
    }
    pub(in crate::app) fn track_creation_workspace(&mut self, evidence: &Value) {
        if let (Some(id), Some(root)) = (
            evidence["workspace"]["id"].as_str(),
            evidence["workspace"]["root"].as_str(),
        ) {
            self.workspace_claims
                .track_creation(id, std::path::Path::new(root));
        }
    }
    pub(in crate::app) fn release_deleted_creations(&mut self, records: &[MutationRecord]) {
        let state = self.self_handle.as_ref().and_then(std::sync::Weak::upgrade);
        for record in records {
            self.creation_recovery_blocks.remove(&record.command_id);
            if let Some(state) = &state {
                state.creation_dispatches.settle(&record.operation_id);
            }
            if let Some(service) = &self.mutation_service {
                service.clear_progress(&record.operation_id);
            }
            self.release_creation_workspace(&record.execution);
        }
    }
    pub(in crate::app) fn release_creation_workspace(&mut self, evidence: &Value) {
        if let Some(owner) = evidence["source_owner"].as_str() {
            self.project_creation_claims.remove(owner);
        }
        if let Some(id) = evidence["workspace"]["id"].as_str() {
            self.workspace_claims.release_creation(id);
        }
    }
    pub(in crate::app) fn mutation_service(&mut self) -> super::mutations::MutationService {
        if let Some(service) = &self.mutation_service {
            return service.clone();
        }
        let service = super::mutations::MutationService::new(self);
        self.mutation_service = Some(service.clone());
        service
    }
    pub(crate) fn environment_create_project(&mut self, _params: &Value) -> Result<Value, String> {
        Err("environment.create_project requires frame write.operation_id".into())
    }
}

/// Keep archive out of the admission gap before the durable reservation exists.
struct ArchiveAdmissionHold {
    _filesystem: Option<FilesystemLease>,
}
impl ArchiveAdmissionHold {
    fn enter(state: &Arc<AppMutex>, method: &str, params: &Value) -> Result<Self, ApiError> {
        if method != "workspace.create" {
            return Ok(Self { _filesystem: None });
        }
        let mut app = state.lock().unwrap();
        app.guard_archived_rpc(method, params)?;
        let lease = match params["project_id"].as_str() {
            Some(project) => app.claim_project_filesystem(project),
            None => app.claim_device_filesystem(),
        };
        Ok(Self {
            _filesystem: Some(lease),
        })
    }
}
