//! Read-only preparation. The confirmation binds the plan, not just the
//! visible totals. Only the project.delete writer can admit that plan.
use super::admission::CapturedDeletion;
use super::*;
use crate::app::git::deferred::DeferredGitWork;
use crate::reclaim::containment::WorkspaceBoundary;
use crate::store::mutations::project_deletion::HistoryPreview;
use crate::workspace::WorkspaceStatus;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

struct Preview {
    store: Store,
    captured: CapturedDeletion,
}

pub(super) struct Inputs {
    pub(super) confirmation: Option<String>,
    pub(super) blockers: Vec<String>,
    project_name: String,
    kept: BTreeSet<PathBuf>,
    agents: Vec<Value>,
    conversations: BTreeSet<String>,
}

impl AppState {
    pub(crate) fn project_delete_preview(&self, id: &str) -> Result<VerbReply, String> {
        if let Some(phase) = self.project_deletion_operations.get(id) {
            return Ok(progress(id, *phase.lock().unwrap(), true));
        }
        let prior = self
            .project_deletion_cache
            .iter()
            .rev()
            .find(|r| r.plan.project_id == id);
        if let Some(record) = prior.filter(|r| r.tombstone.as_deref() != Some("abandoned")) {
            let phase = match record.phase.as_str() {
                "prepared" if self.projects.get(id).is_some() => "stopping",
                "prepared" | "config_removed" => "removing_files",
                "files_removed" => "removing_history",
                "complete" => "complete",
                _ => "finalizing",
            };
            return Ok(progress(id, phase, false));
        }
        let preview = Preview {
            store: self
                .store
                .clone()
                .ok_or("Project deletion needs a durable store")?,
            captured: self.capture_deletion(id, true, true)?,
        };
        Ok(VerbReply::deferred(DeferredWork::Git(Box::new(
            DeferredGit {
                call: Box::new(preview),
                params: Value::Null,
                invalidates: false,
                registry_change: false,
                #[cfg(test)]
                gate: None,
            },
        ))))
    }
}

fn progress(id: &str, phase: &str, active: bool) -> VerbReply {
    json!({"project_id":id, "phase":phase, "active":active}).into()
}

impl Inputs {
    pub(super) fn capture(
        app: &AppState,
        captured: &CapturedDeletion,
        shell_pending: bool,
    ) -> Self {
        let plan = &captured.plan;
        let project = app
            .projects
            .get(&plan.project_id)
            .expect("captured project");
        let mut kept = BTreeSet::from([project.home_path.clone(), project.repo_path.clone()]);
        kept.extend(project.sources.iter().map(|source| source.path.clone()));
        kept.extend(
            captured
                .workspaces
                .iter()
                .filter(|w| !w.managed)
                .map(|w| w.root.clone()),
        );
        let mut blockers = Vec::new();
        for w in &captured.workspaces {
            if w.status == WorkspaceStatus::Provisioning {
                blockers.push(format!(
                    "Wait for {} to finish being created so Build can check its files.",
                    w.name
                ));
            }
        }
        if shell_pending || filesystem_busy(app, captured) {
            blockers
                .push("Wait for the current file operation to finish, then check again.".into());
        }
        blockers.extend(agents::blocker(app, plan));
        Self {
            project_name: project.name.clone(),
            confirmation: None,
            conversations: agents::roster(app, plan)
                .map(|a| a.conversation_id().to_owned())
                .collect(),
            agents: agents::running(app, plan),
            kept,
            blockers,
        }
    }

    pub(super) fn verify(
        &self,
        store: &Store,
        captured: &CapturedDeletion,
        plan: &mut ProjectDeletionPlan,
    ) -> Result<String, String> {
        let history = store
            .project_history_preview(&plan.project_key)
            .map_err(|e| e.to_string())?;
        let current = self.describe(captured, Some(plan), &history, vec![], false)?;
        if self.confirmation.is_none()
            || current["confirmation"].as_str() != self.confirmation.as_deref()
        {
            return Err(
                "Project changed since preview. Review the updated details before deleting.".into(),
            );
        }
        Ok(history.fingerprint)
    }

    fn describe(
        &self,
        captured: &CapturedDeletion,
        plan: Option<&mut ProjectDeletionPlan>,
        history: &HistoryPreview,
        mut blockers: Vec<String>,
        retryable: bool,
    ) -> Result<Value, String> {
        if history.recovery_pending {
            blockers.push(
                "Finish or recover the pending review opening, merge or sync, then check again."
                    .into(),
            );
        }
        let (losses, evidence) = if plan.is_some() {
            loss::inspect(&captured.workspaces)
        } else {
            Default::default()
        };
        let mut result = json!({
            "project_id": captured.plan.project_id,
            "project_name": self.project_name,
            "workspaces": workspace_rows(captured, &losses, history),
            "agents": self.agents,
            "conversations": self.conversations.len(),
            "tasks": history.tasks,
            "kept_paths": self.kept,
            "blockers": blockers,
            "retryable": retryable,
            "confirmation": null,
        });
        if let Some(plan) = plan.filter(|_| blockers.is_empty()) {
            for checkout in &mut plan.checkouts {
                checkout.git_evidence = evidence.get(&checkout.path).cloned();
            }
            // Serialize directly into the digest. The inventory may contain
            // millions of paths and must never appear in a browser response.
            let mut hash = Sha256::new();
            serde_json::to_writer(
                &mut hash,
                &(
                    plan,
                    &captured.workspaces,
                    &self.conversations,
                    evidence,
                    &history.fingerprint,
                    &result,
                ),
            )
            .map_err(|e| e.to_string())?;
            result["confirmation"] = json!(format!("{:x}", hash.finalize()));
        }
        Ok(result)
    }
}

fn filesystem_busy(app: &AppState, captured: &CapturedDeletion) -> bool {
    let plan = &captured.plan;
    app.project_deletion_in_progress
        || app.deletion_config_write
        || app.project_filesystem_busy(&plan.project_id)
        || app
            .session_registry
            .pending_shell_for_project(&plan.project_id)
        || app.workspace_reclaim_overlaps(&plan.roots)
        || plan.roots.iter().any(|root| app.path_filesystem_busy(root))
        || captured
            .candidates
            .iter()
            .any(|(source, _, _)| app.git_registration_filesystem_busy(source))
}

fn workspace_rows(
    captured: &CapturedDeletion,
    losses: &BTreeMap<String, loss::Loss>,
    history: &HistoryPreview,
) -> Vec<Value> {
    let mut rows = Vec::new();
    for w in &captured.workspaces {
        let unknown = loss::Loss {
            unchecked: w.managed,
            ..Default::default()
        };
        let risk = losses.get(&w.id).unwrap_or(&unknown);
        let reviews = usize::from(history.reviews.contains(&w.id));
        let attention =
            risk.unchecked || w.locked || risk.unsaved_files + risk.unique_commits + reviews > 0;
        rows.push((!attention, json!({
            "id": w.id, "name": w.name, "locked": w.locked, "unchecked": risk.unchecked,
            "unsaved_files": risk.unsaved_files, "unique_commits": risk.unique_commits, "open_reviews": reviews,
        })));
    }
    rows.sort_by_key(|(clean, _)| *clean);
    rows.into_iter().map(|(_, row)| row).collect()
}

impl DeferredGitWork for Preview {
    fn blocks_unrelated_filesystem(&self) -> bool {
        false
    }
    fn invalidate(&self, _: &mut AppState) {}

    fn run(&self, _: &Value) -> Result<Value, String> {
        let captured = &self.captured;
        let inputs = captured.preview.as_ref().expect("preview inputs");
        let key = &captured.plan.project_key;
        let mut blockers = inputs.blockers.clone();
        if preparation::pending_creation(&self.store, key)? && blockers.is_empty() {
            blockers.push("Wait for workspace creation to finish, then check again.".into());
        }
        let retryable = !blockers.is_empty();
        let mut plan = if retryable {
            None
        } else {
            preparation::complete_capture(captured)
                .map_err(|reason| blockers.push(reason))
                .ok()
        };
        let history = self
            .store
            .project_history_preview(key)
            .map_err(|e| e.to_string())?;
        inputs.describe(captured, plan.as_mut(), &history, blockers, retryable)
    }
}

/// A manifest path is insufficient proof of ownership. Reuse the same
/// registered storage and directory identities as workspace.delete.
pub(super) fn verify_storage(captured: &CapturedDeletion) -> Result<(), String> {
    captured
        .storage_roots
        .verify_project(&captured.plan.project_id)?;
    for w in captured.workspaces.iter().filter(|w| w.managed) {
        let boundary = WorkspaceBoundary::new(
            captured.storage_roots.anchor_for(&w.root),
            &w.root,
            w.directories.iter().map(|d| d.path.clone()).collect(),
        );
        if boundary.and_then(|b| b.validate_removal().ok()).is_none() {
            return Err(format!(
                "Build couldn’t verify the managed folder for {}. Restore {} and check again.",
                w.name,
                w.root.display()
            ));
        }
    }
    Ok(())
}
