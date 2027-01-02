use super::claims;
use super::*;
use crate::app::workspaces::journal_creation::{WorkspaceCreationEvent, WorkspaceCreationObserver};
use crate::app::AppMutex;
pub(super) use crate::store::mutations::creation_error::STALE_PROJECT_IDENTITY;
use crate::store::mutations::creation_error::{error_text, CreationFailure, RecoveryError};
use crate::timing::LoggedAppLock;
use crate::workspace::Workspace;

pub(in crate::app) fn execute(state: &Arc<AppMutex>, record: MutationRecord) -> Result<(), String> {
    if matches!(record.state.as_str(), "succeeded" | "failed") {
        return Ok(());
    }
    let (writer, clock) = {
        let app = claims::lock(state, "creation.execute", &record.execution);
        let store = app.store.as_ref().ok_or("creation store missing")?;
        (store.writer(), app.frame_clock.clone())
    };
    let result = execute_claimed(state, &writer, record);
    // A section under its project leaves a lifecycle reconcile to Device.
    state.settle_deferred_device_lifecycle(&clock.frame("creation.lifecycle_settle"));
    result
}
fn execute_claimed(
    state: &Arc<AppMutex>,
    writer: &StoreWriter,
    mut record: MutationRecord,
) -> Result<(), String> {
    let _activity = CreationActivity::new(state, &record)?;
    #[cfg(test)]
    if let Some(pause) = _activity.pause.as_ref() {
        pause.arrive();
    }
    if record.state == "accepted"
        && !writer
            .claim_mutation(PRINCIPAL, &record.operation_id)
            .map_err(string)?
    {
        return Ok(());
    }
    record = writer
        .creation_record(PRINCIPAL, &record.operation_id)
        .map_err(string)?
        .ok_or("creation disappeared")?;
    // A sweep can have read an unknown attempt before confirmed deletion
    // cancelled it. Its project (and therefore its fence) may already be gone.
    if matches!(record.state.as_str(), "succeeded" | "failed") {
        return Ok(());
    }
    if record.creation_recovery_refusal.is_some() {
        return Err(recovery::DESTINATION_REFUSAL.into());
    }
    if record.state == "committed" {
        return Err(committed_creation_error(&record));
    }
    let service = {
        let mut app = claims::lock(state, "creation.track", &record.execution);
        app.track_creation_workspace(&record.execution);
        app.mutation_service()
    };
    // A stale identity parks cleanup as unknown without discarding its residue.
    // If authority returns, resume that cleanup rather than provisioning again.
    let result = if let Some(error) = record.execution["failure_intent"]["error"].as_str() {
        Err(error.to_owned())
    } else if record.execution["effect_state"] == "settled" {
        Err("settled failure intent missing; outcome unknown".into())
    } else if record.state == "reconciling" || !record.execution["residue"].is_null() {
        cleanup(state, writer, &record)
    } else {
        provision(state, writer, &record)
    };
    match result {
        Ok(Some(result)) => {
            #[cfg(test)]
            if workspace_params(&record).is_some() {
                tests::at_boundary(tests::Boundary::WorkspaceProvisioned);
            }
            service.clear_progress(&record.operation_id);
            writer
                .finish_creation(
                    PRINCIPAL,
                    &record.operation_id,
                    json!({"state":"succeeded","result":result}),
                )
                .map_err(string)?;
        }
        Ok(None) => {}
        Err(error) => {
            finish_failure(state, writer, &record, &error)?;
        }
    }
    if let Some(record) = writer
        .creation_record(PRINCIPAL, &record.operation_id)
        .map_err(string)?
    {
        if matches!(record.state.as_str(), "succeeded" | "failed") {
            let mut app = claims::lock(state, "creation.release", &record.execution);
            state.creation_dispatches.settle(&record.operation_id);
            app.release_creation_workspace(&record.execution);
        }
    }
    Ok(())
}

pub(super) fn committed_creation_error(record: &MutationRecord) -> String {
    format!(
        "{} operation {} has a committed journal result without a publication adapter",
        record.method, record.operation_id
    )
}

/// Keep deletion and reclaim fenced through publication and terminal recording.
struct CreationActivity {
    _filesystem: FilesystemLease,
    #[cfg(test)]
    pause: Option<crate::test_support::off_lock::OffLockGate>,
}
impl CreationActivity {
    fn new(state: &Arc<AppMutex>, record: &MutationRecord) -> Result<Self, String> {
        let mut app = claims::lock(state, "creation.activity", &record.execution);
        guard_archived_creation_record(&app, record)
            .map_err(crate::app::projects::archive_error_string)?;
        let project = record.execution["project_key"]
            .as_str()
            .and_then(|key| app.project_id_for_archive_key(key));
        let lease = match project {
            Some(project) => app.claim_project_filesystem(&project),
            None => app.claim_device_filesystem(),
        };
        Ok(Self {
            _filesystem: lease,
            #[cfg(test)]
            pause: app.creation_activity_pause.take(),
        })
    }
}
fn provision(
    state: &Arc<AppMutex>,
    writer: &StoreWriter,
    record: &MutationRecord,
) -> Result<Option<Value>, String> {
    let mut evidence = project_step(state, record)?;
    let id = evidence["project_id"]
        .as_str()
        .ok_or("missing saved project identity")?
        .to_string();
    if let Some(choice) = project_agent_params(record) {
        super::agent::step(state, writer, record, &mut evidence, &id, choice)?;
    }
    let conversation = evidence.get("conversation").cloned();
    let workspace = workspace_params(record)
        .map(|params| provision_workspace(state, writer, record, evidence, &id, params))
        .transpose()?;
    creation_result(state, record, &id, workspace, conversation).map(Some)
}
fn provision_workspace(
    state: &Arc<AppMutex>,
    writer: &StoreWriter,
    record: &MutationRecord,
    mut evidence: Value,
    id: &str,
    params: &Value,
) -> Result<Value, String> {
    if evidence.get("workspace").is_none() {
        let reserved = claims::lock(state, "creation.reserve_workspace", &evidence)
            .reserve_creation_workspace(id, params)?;
        evidence["workspace"] = json!(reserved);
        writer
            .checkpoint_creation(PRINCIPAL, &record.operation_id, evidence.clone())
            .map_err(string)?;
    }
    let reserved: Workspace =
        serde_json::from_value(evidence["workspace"].clone()).map_err(string)?;
    let recovered = {
        let mut app = claims::lock(state, "creation.recover_workspace", &evidence);
        app.track_creation_workspace(&evidence);
        app.workspaces.recovered_creation_workspace(&reserved)?
    };
    if let Some(existing) = recovered {
        evidence["workspace"] = json!(existing);
        complete_workspace(state, writer, record, &mut evidence)?;
        return Ok(crate::app::workspaces::workspace_json(&existing));
    }
    // Capture proof before Started is written. Replay from durable not_started
    // also excludes older effects; every new Git failure must prove its unwind.
    let no_prior_workspace_effects =
        evidence["effect_step"] == "workspace" && evidence["effect_state"] == "not_started";
    let evidence = Arc::new(Mutex::new(evidence));
    let observer = observer(state, writer, record, evidence.clone());
    progress(
        state,
        &record.operation_id,
        &evidence.lock().unwrap(),
        "workspace",
        "running",
        None,
    );
    let result = run_workspace(
        state,
        &record.execution,
        &reserved,
        Some(observer),
        no_prior_workspace_effects,
    )?;
    let mut saved = evidence.lock().unwrap();
    complete_workspace(state, writer, record, &mut saved)?;
    Ok(result)
}
fn complete_workspace(
    state: &Arc<AppMutex>,
    writer: &StoreWriter,
    record: &MutationRecord,
    evidence: &mut Value,
) -> Result<(), String> {
    evidence["workspace"]["status"] = json!("ready");
    set_step(evidence, "workspace", "done", None);
    writer
        .checkpoint_creation(PRINCIPAL, &record.operation_id, evidence.clone())
        .map_err(string)?;
    progress(
        state,
        &record.operation_id,
        evidence,
        "workspace",
        "done",
        None,
    );
    Ok(())
}
fn creation_result(
    state: &Arc<AppMutex>,
    record: &MutationRecord,
    id: &str,
    workspace: Option<Value>,
    conversation: Option<Value>,
) -> Result<Value, String> {
    let app = claims::lock(state, "creation.result", &record.execution);
    let project = app.project_for(id)?;
    checked_creation_result(&app, record, project, workspace, conversation)
}

pub(super) fn restored_creation_result(
    app: &AppState,
    record: &MutationRecord,
    workspace: &Workspace,
) -> Result<Value, String> {
    let id = &workspace.project_id;
    let project = app.project_for(id)?;
    if record.execution["project_id"] != id.as_str()
        || record.execution["project_key"] != project.project_key
    {
        return Err(STALE_PROJECT_IDENTITY.into());
    }
    app.refuse_archived_project(id)
        .map_err(|error| error.message().to_owned())?;
    if record.method != "workspace.create"
        && record.execution["environment_id"] != project.environment_id
    {
        return Err(STALE_PROJECT_IDENTITY.into());
    }
    let conversation = record.execution.get("conversation").cloned();
    if project_agent_params(record).is_some() && conversation.as_ref().is_none_or(Value::is_null) {
        return Err("created conversation was not checkpointed".into());
    }
    checked_creation_result(
        app,
        record,
        project,
        Some(crate::app::workspaces::workspace_json(workspace)),
        conversation,
    )
}

fn checked_creation_result(
    app: &AppState,
    record: &MutationRecord,
    project: &crate::app::projects::Project,
    workspace: Option<Value>,
    conversation: Option<Value>,
) -> Result<Value, String> {
    let result = if record.method == "workspace.create" {
        workspace.ok_or("created workspace missing")?
    } else {
        project_creation_result(app, record, project, workspace, conversation)?
    };
    crate::api::v1::check_read_result(&record.method, result).map_err(|e| e.message().to_string())
}
fn project_creation_result(
    app: &AppState,
    record: &MutationRecord,
    project: &crate::app::projects::Project,
    workspace: Option<Value>,
    conversation: Option<Value>,
) -> Result<Value, String> {
    let mut result = json!({"project":app.project_json(project)});
    if record.method == "environment.create" {
        let environments = app.environment_list();
        let environment = environments["environments"]
            .as_array()
            .and_then(|rows| {
                rows.iter()
                    .find(|e| e["environment_id"] == project.environment_id)
            })
            .ok_or("created environment missing")?;
        result["environment"] = environment.clone();
    }
    if let Some(workspace) = workspace {
        result["workspace"] = workspace;
    }
    if let Some(conversation) = conversation {
        result["conversation"] = conversation;
    }
    Ok(result)
}
pub(super) fn project_step(
    state: &Arc<AppMutex>,
    record: &MutationRecord,
) -> Result<Value, String> {
    let writer = claims::lock(state, "creation.project_step", &record.execution)
        .store
        .as_ref()
        .ok_or("creation store missing")?
        .writer();
    let mut evidence = record.execution.clone();
    if record.method == "workspace.create" {
        validate_saved_project(state, &evidence)?;
        return Ok(evidence);
    }
    super::rift_preflight::check(state, record, &writer, &mut evidence)?;
    super::sources::prepare(state, &writer, record, &mut evidence)?;
    if !super::environment::cloned_paths(&evidence).is_empty() {
        super::rift_preflight::check(state, record, &writer, &mut evidence)?;
    }
    super::environment::step(state, &writer, record, &mut evidence)?;
    progress(
        state,
        &record.operation_id,
        &evidence,
        "project",
        "running",
        None,
    );
    if evidence.get("project_id").is_none() {
        evidence["project_id"] =
            json!(format!("proj-{}", state.lock().unwrap().projects.next_id()));
        writer
            .checkpoint_creation(PRINCIPAL, &record.operation_id, evidence.clone())
            .map_err(string)?;
    }
    #[cfg(test)]
    tests::at_boundary(tests::Boundary::ProjectCheckpointed);
    let key = evidence["project_key"]
        .as_str()
        .ok_or("key missing")?
        .to_owned();
    let provisional_id = evidence["project_id"]
        .as_str()
        .ok_or("id missing")?
        .to_owned();
    let mut added = super::sources::prepared(&evidence)?;
    let count = evidence["environment_source_count"].as_u64().unwrap_or(0) as usize;
    added.drain(..count);
    let environment_id = evidence["environment_id"]
        .as_str()
        .or_else(|| record.params["environment_id"].as_str())
        .ok_or("environment missing")?
        .to_owned();
    let result = {
        let mut app = LoggedAppLock::lock(state, "project.creation.publish");
        app.hold_creation_agent(record);
        app.publish_creation_sources(&evidence);
        app.validate_creation_additions(
            &environment_id,
            &mut added,
            &super::environment::cloned_paths(&evidence),
        )?;
        app.create_environment_project(
            &environment_id,
            project_params(record)["name"]
                .as_str()
                .ok_or("name missing")?,
            &key,
            (
                &provisional_id,
                crate::app::spaces::requested_space(project_params(record))?,
            ),
            added,
            |project_id| {
                evidence["project_id"] = json!(project_id);
                if evidence["effect_step"] == "project" {
                    evidence["effect_state"] = json!("started");
                }
                writer
                    .checkpoint_creation(PRINCIPAL, &record.operation_id, evidence.clone())
                    .map_err(string)?;
                #[cfg(test)]
                tests::at_boundary(tests::Boundary::ProjectIdentityCheckpointed);
                Ok(())
            },
        )
    };
    if let Err(error) = result {
        // Config replacement reports errors only before its atomic rename.
        // With no project by this key and no workspace, its effects are settled.
        if evidence.get("workspace").is_none() && !failure_resources(state, Some(&key)).0 {
            checkpoint_effect(&writer, &record.operation_id, &mut evidence, "not_started")?;
        }
        return Err(error);
    }
    #[cfg(test)]
    tests::at_boundary(tests::Boundary::ProjectPersisted);
    set_step(&mut evidence, "project", "done", None);
    // Looking up an already landed project must not reset workspace evidence.
    if let Some(next) = after_project(record) {
        advance_effect_step(&mut evidence, "project", next);
    }
    writer
        .checkpoint_creation(PRINCIPAL, &record.operation_id, evidence.clone())
        .map_err(string)?;
    progress(
        state,
        &record.operation_id,
        &evidence,
        "project",
        "done",
        None,
    );
    Ok(evidence)
}
fn observer(
    state: &Arc<AppMutex>,
    writer: &StoreWriter,
    record: &MutationRecord,
    evidence: Arc<Mutex<Value>>,
) -> WorkspaceCreationObserver {
    let state = Arc::downgrade(state);
    let writer = writer.clone();
    let id = record.operation_id.clone();
    Arc::new(move |event| {
        let mut saved = evidence.lock().unwrap();
        match event {
            #[cfg(test)]
            WorkspaceCreationEvent::MaterializedBeforeCheckpoint => {
                tests::at_boundary(tests::Boundary::BeforeDirectoryCheckpoint);
            }
            WorkspaceCreationEvent::Started => {
                saved["effect_step"] = json!("workspace");
                checkpoint_effect(&writer, &id, &mut saved, "started")?;
                #[cfg(test)]
                tests::at_boundary(tests::Boundary::WorkspaceStarted);
            }
            WorkspaceCreationEvent::RolledBack { error } => {
                checkpoint_settlement(&writer, &id, &mut saved, &CreationFailure::new(&error))?;
            }
            WorkspaceCreationEvent::Step {
                step,
                state: status,
                detail,
            } => {
                if let Some(app) = state.upgrade() {
                    progress(&app, &id, &saved, &step, &status, detail.as_deref());
                }
                if status != "running" {
                    set_step(&mut saved, &step, &status, detail.as_deref());
                    if status == "failed" {
                        writer
                            .checkpoint_creation(PRINCIPAL, &id, saved.clone())
                            .map_err(string)?;
                    }
                }
            }
            WorkspaceCreationEvent::Checkpoint(workspace) => {
                saved["workspace"] = json!(workspace);
                writer
                    .checkpoint_creation(PRINCIPAL, &id, saved.clone())
                    .map_err(string)?;
                #[cfg(test)]
                tests::at_boundary(tests::Boundary::WorkspaceMaterialized);
            }
            WorkspaceCreationEvent::Residue { workspace, error } => {
                #[cfg(test)]
                tests::at_boundary(tests::Boundary::BeforeResidueCheckpoint);
                saved["workspace"] = json!(workspace);
                saved["residue"] = json!({"paths":[workspace.root],"error":error});
                writer
                    .park_creation(PRINCIPAL, &id, "reconciling", saved.clone())
                    .map_err(string)?;
            }
        }
        Ok(())
    })
}
fn run_workspace(
    state: &Arc<AppMutex>,
    evidence: &Value,
    reserved: &Workspace,
    observer: Option<WorkspaceCreationObserver>,
    no_prior_workspace_effects: bool,
) -> Result<Value, String> {
    let (work, filesystem) = {
        let mut app = claims::lock(state, "workspace.creation.prepare", evidence);
        let work =
            app.prepare_creation_workspace(reserved, observer, no_prior_workspace_effects)?;
        let filesystem = app.claim_git_filesystem(&work);
        app.active_device_registry_jobs += 1;
        (work, filesystem)
    };
    run_work(state, evidence, work, filesystem)
}
fn run_work(
    state: &Arc<AppMutex>,
    evidence: &Value,
    work: crate::app::DeferredGit,
    filesystem: Option<FilesystemLease>,
) -> Result<Value, String> {
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| work.run()));
    let mut app = claims::lock(state, "workspace.creation.settle", evidence);
    drop(filesystem);
    app.active_device_registry_jobs -= 1;
    #[cfg(test)]
    let result = match result {
        Err(crash) if crash.is::<tests::SimulatedCrash>() => {
            drop(app);
            std::panic::resume_unwind(crash);
        }
        result => result,
    };
    let result = result.map_err(|_| "workspace worker panicked; outcome unknown".to_string())?;
    // A creation stage answers; it never hands a next stage on.
    let result = result.and_then(|value| {
        work.call
            .settle(&mut app, value)
            .map(|reply| reply.expect_answered("workspace.create"))
    });
    work.call.invalidate(&mut app);
    app.note_board_lists_changed(crate::changes::BoardLists::WORKSPACES);
    result
}
fn finish_failure(
    state: &Arc<AppMutex>,
    writer: &StoreWriter,
    prior: &MutationRecord,
    error: &str,
) -> Result<(), String> {
    let id = &prior.operation_id;
    let mut record = writer
        .creation_record(PRINCIPAL, id)
        .map_err(string)?
        .ok_or("creation disappeared")?;
    let failure = CreationFailure::from_checkpoint(&record.execution["failure_intent"])
        .unwrap_or_else(|| CreationFailure::new(error));
    let error = failure.error.as_str();
    // A workspace command captures its existing project's key for authority.
    let created_key = record.execution["project_key"]
        .as_str()
        .filter(|_| record.method != "workspace.create");
    let (project_landed, mut details) = failure_resources(state, created_key);
    let environment = created_environment(state, &record);
    let environment_landed = environment.is_some();
    if let Some(environment) = environment {
        details["environment"] = environment;
    }
    if let Some(conversation) = record.execution.get("conversation") {
        details["conversation"] = conversation.clone();
    }
    let landed = project_landed || environment_landed;
    if !landed
        && (failure.recovery != RecoveryError::OutcomeUnknown
            || record.execution["source_failure"].is_string())
        && source_rollback_is_proven_safe(&record.execution)
        && record.execution["source_plan"]
            .as_array()
            .is_some_and(|p| !p.is_empty())
        && record.execution["effect_state"] != "settled"
    {
        let mut evidence = record.execution.clone();
        if let Err(cleanup) =
            super::sources::rollback(state, writer, &record, &mut evidence, &failure)
        {
            return retain_nonterminal(state, writer, &record, &CreationFailure::new(&cleanup));
        }
        record = writer
            .creation_record(PRINCIPAL, id)
            .map_err(string)?
            .ok_or("creation disappeared")?;
    }
    // This is the sole failure-finalization gate. Recovery classification and
    // durable effect proof must both permit settlement.
    if retain_failure(
        prior,
        &record,
        project_landed,
        environment_landed,
        failure.recovery,
    ) {
        return retain_nonterminal(state, writer, &record, &failure);
    }
    let after_project = after_project(&record);
    let mut evidence = record.execution;
    checkpoint_landed_steps(
        &mut evidence,
        &details,
        project_landed,
        environment_landed,
        after_project,
    )?;
    let step = failed_step(
        &record.method,
        &evidence,
        project_landed,
        environment_landed,
        after_project,
    );
    details["creation"] = evidence
        .get("source_refusal")
        .cloned()
        .unwrap_or_else(|| json!({"step":step}));
    set_step(&mut evidence, step, "failed", Some(error));
    // The failed step and its terminal intent must survive the same checkpoint.
    // Restart completes this failure; it must never provision this attempt again.
    evidence["failure_intent"] = json!(failure);
    let failed = writer
        .park_creation(PRINCIPAL, id, "reconciling", evidence)
        .map_err(string)?;
    progress(state, id, &failed.execution, step, "failed", Some(error));
    claims::lock(state, "creation.failure", &failed.execution)
        .mutation_service()
        .clear_progress(id);
    #[cfg(test)]
    tests::at_boundary(tests::Boundary::BeforeFailureTerminal);
    writer.finish_creation(PRINCIPAL,id,json!({"state":"failed","effect":if landed{"partial"}else{"unapplied"},"error":{"code":"creation_failed","message":error,"retryable":false,"details":details}})).map_err(string)?;
    Ok(())
}
fn retain_failure(
    prior: &MutationRecord,
    current: &MutationRecord,
    landed: bool,
    environment_landed: bool,
    recovery: RecoveryError,
) -> bool {
    let evidence = &current.execution;
    if !evidence["residue"].is_null() {
        return true;
    }
    if evidence["source_failure"].is_string() && evidence["effect_state"] == "settled" {
        return !evidence["failure_intent"]["error"].is_string();
    }
    if recovery == RecoveryError::StaleProject || ambiguous_workspace(evidence, recovery) {
        return true;
    }
    if evidence["effect_state"] == "settled" {
        return !evidence["failure_intent"]["error"].is_string();
    }
    if prior.execution["effect_state"].as_str().is_none()
        || !matches!(
            evidence["effect_state"].as_str(),
            Some("not_started" | "started")
        )
    {
        return true;
    }
    let unstarted_failure = evidence["effect_state"] == "not_started"
        && evidence["failure_intent"]["error"].is_string();
    if !unstarted_failure
        && (!matches!(prior.state.as_str(), "accepted" | "executing")
            || !matches!(current.state.as_str(), "accepted" | "executing"))
    {
        return true;
    }
    match evidence["effect_step"].as_str() {
        Some("environment") => evidence["effect_state"] != "not_started" && !environment_landed,
        Some("sources") => evidence["effect_state"] != "not_started",
        Some("project") => {
            !(evidence["effect_state"] == "not_started"
                || (landed && evidence.get("workspace").is_none()))
        }
        Some("agent") => !landed || evidence["effect_state"] != "not_started",
        Some("workspace") => evidence["effect_state"] != "not_started",
        _ => true,
    }
}
fn retain_nonterminal(
    state: &Arc<AppMutex>,
    writer: &StoreWriter,
    record: &MutationRecord,
    failure: &CreationFailure,
) -> Result<(), String> {
    let id = &record.operation_id;
    let retained_state =
        if record.state == "reconciling" && failure.recovery != RecoveryError::StaleProject {
            progress(
                state,
                id,
                &record.execution,
                "workspace",
                "failed",
                Some(&format!("Needs cleanup: {}", failure.error)),
            );
            "reconciling"
        } else {
            claims::lock(state, "creation.retain", &record.execution)
                .mutation_service()
                .clear_progress(id);
            "unknown"
        };
    writer
        .park_creation(PRINCIPAL, id, retained_state, record.execution.clone())
        .map_err(string)?;
    Ok(())
}
pub(super) fn checkpoint_effect(
    writer: &StoreWriter,
    id: &str,
    evidence: &mut Value,
    effect: &str,
) -> Result<(), String> {
    evidence["effect_state"] = json!(effect);
    writer
        .checkpoint_creation(PRINCIPAL, id, evidence.clone())
        .map_err(string)?;
    Ok(())
}
fn checkpoint_settlement(
    writer: &StoreWriter,
    id: &str,
    evidence: &mut Value,
    failure: &CreationFailure,
) -> Result<(), String> {
    evidence["effect_state"] = json!("settled");
    evidence["effect_step"] = json!("workspace");
    evidence["failure_intent"] = json!(failure);
    writer
        .park_creation(PRINCIPAL, id, "reconciling", evidence.clone())
        .map_err(string)?;
    #[cfg(test)]
    tests::at_boundary(tests::Boundary::SettlementCheckpointed);
    Ok(())
}
fn ambiguous_workspace(evidence: &Value, recovery: RecoveryError) -> bool {
    if recovery == RecoveryError::OutcomeUnknown {
        return true;
    }
    recovery == RecoveryError::WorkspaceOwnershipUnproven
        && evidence["workspace"]["root"]
            .as_str()
            .is_some_and(|root| std::fs::symlink_metadata(root).is_ok())
}
fn failure_resources(state: &Arc<AppMutex>, key: Option<&str>) -> (bool, Value) {
    let app = claims::lock_for_key(state, "creation.failure_resources", key);
    let project = app
        .projects
        .iter()
        .find(|p| Some(p.project_key.as_str()) == key);
    if let Some(project) = project {
        return (
            true,
            json!({"project":app.project_json(project),"workspace":null}),
        );
    }
    let parked = app
        .projects
        .parked()
        .iter()
        .find(|p| p["project_key"].as_str() == key && key.is_some());
    match parked {
        Some(project) => (
            true,
            json!({"project":{"project_id":project["id"],"name":project["name"]},"workspace":null}),
        ),
        None => (false, json!({"workspace":null})),
    }
}
fn validate_saved_project(state: &Arc<AppMutex>, evidence: &Value) -> Result<(), String> {
    let id = evidence["project_id"]
        .as_str()
        .ok_or(STALE_PROJECT_IDENTITY)?;
    let key = evidence["project_key"]
        .as_str()
        .ok_or(STALE_PROJECT_IDENTITY)?;
    let app = claims::lock(state, "creation.validate_project", evidence);
    let project = app.project_for(id).map_err(|_| STALE_PROJECT_IDENTITY)?;
    if project.project_key != key {
        return Err(STALE_PROJECT_IDENTITY.into());
    }
    Ok(())
}
fn cleanup(
    state: &Arc<AppMutex>,
    writer: &StoreWriter,
    record: &MutationRecord,
) -> Result<Option<Value>, String> {
    validate_saved_project(state, &record.execution)?;
    let reserved: Workspace =
        serde_json::from_value(record.execution["workspace"].clone()).map_err(string)?;
    progress(
        state,
        &record.operation_id,
        &record.execution,
        "workspace",
        "running",
        Some("Cleaning up…"),
    );
    let (work, filesystem) = {
        let mut app = claims::lock(
            state,
            "workspace.creation.prepare_cleanup",
            &record.execution,
        );
        let work = app.prepare_creation_cleanup(&reserved)?;
        let filesystem = app.claim_git_filesystem(&work);
        app.active_device_registry_jobs += 1;
        (work, filesystem)
    };
    if let Err(error) = run_work(state, &record.execution, work, filesystem) {
        progress(
            state,
            &record.operation_id,
            &record.execution,
            "workspace",
            "failed",
            Some(&format!("Needs cleanup: {error}")),
        );
        return Ok(None);
    }
    let mut evidence = record.execution.clone();
    evidence
        .as_object_mut()
        .ok_or("creation evidence missing")?
        .remove("residue");
    let failure = CreationFailure::from_checkpoint(&record.execution["residue"])
        .unwrap_or_else(|| CreationFailure::new("workspace creation failed; residue cleaned"));
    checkpoint_settlement(writer, &record.operation_id, &mut evidence, &failure)?;
    Err(failure.error)
}
pub(super) fn set_step(evidence: &mut Value, step: &str, status: &str, detail: Option<&str>) {
    if !evidence["steps"].is_array() {
        evidence["steps"] = json!([]);
    }
    let steps = evidence["steps"].as_array_mut().unwrap();
    let value = json!({"step":step,"state":status,"detail":detail});
    if let Some(old) = steps.iter_mut().find(|old| old["step"] == step) {
        *old = value;
    } else {
        steps.push(value);
    }
    steps.sort_by_key(|item| match item["step"].as_str() {
        Some("sources") => 0,
        Some("environment") => 1,
        Some("project") => 2,
        Some("agent") => 3,
        Some("workspace") => 4,
        _ => 5,
    });
}
pub(super) fn progress(
    state: &Arc<AppMutex>,
    id: &str,
    evidence: &Value,
    step: &str,
    status: &str,
    detail: Option<&str>,
) {
    let service = claims::lock(state, "creation.progress", evidence).mutation_service();
    let mut list: Vec<WriteProgress> = service
        .current_progress(id)
        .unwrap_or_else(|| serde_json::from_value(evidence["steps"].clone()).unwrap_or_default());
    list.retain(|item| item.step != step);
    list.push(WriteProgress {
        step: step.into(),
        state: match status {
            "done" => ProgressState::Done,
            "failed" => ProgressState::Failed,
            _ => ProgressState::Running,
        },
        detail: detail.map(|text| json!(error_text(text))),
    });
    service.set_progress(id, list);
}
fn string(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn project_params(record: &MutationRecord) -> &Value {
    if record.method == "environment.create" {
        &record.params["project"]
    } else {
        &record.params
    }
}
pub(super) fn workspace_params(record: &MutationRecord) -> Option<&Value> {
    if record.method == "workspace.create" {
        Some(&record.params)
    } else {
        project_params(record).get("workspace")
    }
}
pub(super) fn project_agent_params(record: &MutationRecord) -> Option<&Value> {
    project_params(record).get("project_agent")
}
fn after_project(record: &MutationRecord) -> Option<&'static str> {
    project_agent_params(record)
        .map(|_| "agent")
        .or_else(|| workspace_params(record).map(|_| "workspace"))
}
fn created_environment(state: &Arc<AppMutex>, record: &MutationRecord) -> Option<Value> {
    if record.method != "environment.create" {
        return None;
    }
    let app = claims::lock(state, "creation.environment", &record.execution);
    app.environment_list()["environments"]
        .as_array()?
        .iter()
        .find(|e| e["environment_id"] == record.execution["environment_id"])
        .cloned()
}

fn source_rollback_is_proven_safe(evidence: &Value) -> bool {
    if evidence.get("workspace").is_some() {
        return false;
    }
    match evidence["effect_step"].as_str() {
        Some("sources") => evidence["effect_state"] == "started",
        Some("environment" | "project") => {
            evidence["effect_state"] == "not_started" && evidence["sources_prepared"] == true
        }
        _ => false,
    }
}
fn checkpoint_landed_steps(
    evidence: &mut Value,
    details: &Value,
    project: bool,
    environment: bool,
    after_project: Option<&str>,
) -> Result<(), String> {
    if environment {
        set_step(evidence, "environment", "done", None);
        advance_effect_step(evidence, "environment", "project");
    }
    if project {
        evidence["project_id"] = json!(details["project"]["project_id"]
            .as_str()
            .ok_or("landed project identity missing")?);
        set_step(evidence, "project", "done", None);
        if let Some(next) = after_project {
            advance_effect_step(evidence, "project", next);
        }
    }
    Ok(())
}
pub(super) fn advance_effect_step(evidence: &mut Value, from: &str, to: &str) {
    if evidence["effect_step"] == from {
        evidence["effect_step"] = json!(to);
        evidence["effect_state"] = json!("not_started");
    }
}
fn failed_step(
    method: &str,
    evidence: &Value,
    project: bool,
    environment: bool,
    after_project: Option<&'static str>,
) -> &'static str {
    if method == "workspace.create" || (project && evidence["effect_step"] == "workspace") {
        return "workspace";
    }
    if project {
        return after_project.unwrap_or("project");
    }
    if method == "environment.create" && !environment {
        return if evidence["effect_step"] == "sources" {
            "sources"
        } else {
            "environment"
        };
    }
    "project"
}
