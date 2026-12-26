use super::*;

pub(super) fn check(
    state: &AppMutex,
    record: &MutationRecord,
    writer: &StoreWriter,
    evidence: &mut Value,
) -> Result<(), String> {
    if let Err(error) = inspect(state, record, evidence) {
        // Keep the wizard on the project form so the isolation choice is
        // available even when this was an attempt to make a new environment.
        evidence["source_refusal"] = json!({"step":"project"});
        writer
            .checkpoint_creation(PRINCIPAL, &record.operation_id, evidence.clone())
            .map_err(|error| error.to_string())?;
        return Err(error);
    }
    Ok(())
}

fn inspect(state: &AppMutex, record: &MutationRecord, evidence: &Value) -> Result<(), String> {
    use crate::isolation::Isolation;
    use std::path::PathBuf;

    let project = if record.method == "environment.create" {
        &record.params["project"]
    } else {
        &record.params
    };
    let requested = |value: &Value| value.as_str().and_then(Isolation::from_wire);
    let (worktrees_root, inherited) = {
        let app = state.lock().unwrap();
        if evidence["project_key"]
            .as_str()
            .is_some_and(|key| app.project_by_key(key).is_some())
        {
            // A resumed creation already has a project. Its workspace can
            // use that project's own Rift registry, including private formats.
            return Ok(());
        }
        let environment = evidence["environment_id"]
            .as_str()
            .and_then(|id| app.projects.environment(id));
        let isolation = requested(&project["workspace"]["isolation"])
            .or_else(|| environment.and_then(|environment| environment.isolation))
            .or_else(|| {
                (record.method == "environment.create")
                    .then(|| requested(&record.params["isolation"]))
                    .flatten()
            })
            .unwrap_or(app.isolation);
        if isolation != Isolation::Rift {
            return Ok(());
        }
        let paths = environment
            .into_iter()
            .flat_map(|environment| environment.sources.iter().map(|source| source.path.clone()))
            .collect::<Vec<_>>();
        (app.worktrees_root.clone(), paths)
    };
    let planned = evidence["source_plan"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| entry["source"]["path"].as_str().map(PathBuf::from));
    for source in inherited.into_iter().chain(planned) {
        crate::isolation::preflight_rift_source(&worktrees_root, &source)
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}
