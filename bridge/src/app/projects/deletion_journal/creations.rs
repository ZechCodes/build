//! Inspect durable reservations off-lock. A live creation holds a filesystem
//! lease from before claim through settlement. Confirmation rechecks these
//! records behind the project's exclusive removal claim and deletion fence.
use super::admission::CapturedDeletion;
use crate::store::{MutationRecord, Store};
use crate::workspace::Workspace;

pub(super) fn inspect(
    store: &Store,
    captured: &CapturedDeletion,
) -> Result<Vec<MutationRecord>, String> {
    let mut records = store
        .writer()
        .pending_creations()
        .map_err(|e| e.to_string())?;
    records.retain(|record| record.execution["project_key"] == captured.plan.project_key);
    for record in &records {
        let evidence = &record.execution;
        if evidence["project_id"] != captured.plan.project_id
            || record.state == "committed"
            || !evidence["residue"].is_null()
        {
            return Err("Wait for creation recovery to finish. Resolve any workspace cleanup errors, then check again.".into());
        }
        let step = evidence["effect_step"].as_str();
        let effect = evidence["effect_state"].as_str();
        if record.method != "workspace.create"
            && evidence.get("workspace").is_none()
            && matches!(
                (step, effect),
                (Some("project"), Some("started")) | (Some("workspace"), Some("not_started"))
            )
        {
            // The project was published before its first workspace reservation.
            continue;
        }
        let reserved: Workspace = serde_json::from_value(evidence["workspace"].clone())
            .map_err(|_| "Wait for recovery of the interrupted workspace reservation.")?;
        let absent = matches!(std::fs::symlink_metadata(&reserved.root), Err(e) if e.kind() == std::io::ErrorKind::NotFound);
        let safe = match effect {
            Some("not_started") => absent,
            Some("settled") => absent && evidence["failure_intent"]["error"].is_string(),
            // The reservation alone never grants deletion authority. A
            // published workspace must independently be in the checked plan,
            // including durable proof of each Git branch.
            Some("started") => captured.workspaces.iter().any(|w| {
                w.managed
                    && w.id == reserved.id
                    && w.project_id == reserved.project_id
                    && w.root == reserved.root
                    && captured.plan.roots.contains(&w.root)
                    && w.directories == reserved.directories
                    && w.directories
                        .iter()
                        .all(|d| !d.is_git || d.branch.is_some())
            }),
            _ => false,
        };
        if !safe
            || !reserved.managed
            || reserved.project_id != captured.plan.project_id
            || step != Some("workspace")
        {
            return Err(format!("Wait for workspace creation to recover. Build couldn’t verify ownership or cleanup at {}. Check the folder and retry.", reserved.root.display()));
        }
    }
    Ok(records)
}
