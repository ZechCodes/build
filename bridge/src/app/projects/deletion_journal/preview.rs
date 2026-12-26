//! Read-only preparation. The confirmation binds the plan, not just the
//! visible totals. Only the project.delete writer can admit that plan.
use super::admission::CapturedDeletion;
use super::*;
use crate::app::git::deferred::DeferredGitWork;
use crate::reclaim::containment::WorkspaceBoundary;
use crate::store::mutations::project_deletion::HistoryPreview;
use crate::store::MutationRecord;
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
    files_busy: bool,
    project_name: String,
    repo_path: PathBuf,
    kept: BTreeSet<PathBuf>,
    original_checkouts: BTreeSet<String>,
    agents: Vec<Value>,
    conversations: BTreeSet<String>,
    runs: BTreeMap<String, PathBuf>,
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
                .filter(|w| !w.managed && !owned_run_alias(plan, w))
                .map(|w| w.root.clone()),
        );
        let mut blockers = Vec::new();
        let files_busy = shell_pending || filesystem_busy(app, captured);
        if files_busy {
            blockers
                .push("Wait for the current file operation to finish, then check again.".into());
        }
        let runs = plan
            .run_ids
            .iter()
            .filter_map(|id| {
                let path = &app.runs[id].worktree.path;
                (plan.roots.contains(path)
                    && !app.is_project_conversation_owner(id)
                    && !captured
                        .workspaces
                        .iter()
                        .any(|w| w.managed && path.starts_with(&w.root)))
                .then(|| (id.clone(), path.clone()))
            })
            .collect();
        blockers.extend(agents::blocker(app, plan));
        Self {
            project_name: project.name.clone(),
            repo_path: project.repo_path.clone(),
            original_checkouts: captured
                .workspaces
                .iter()
                .filter(|w| app.is_projects_own_checkout(w) && !w.locked)
                .map(|w| w.id.clone())
                .collect(),
            runs,
            files_busy,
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
    ) -> Result<(String, Vec<MutationRecord>), String> {
        let history = store
            .project_history_preview(&plan.project_key)
            .map_err(|e| e.to_string())?;
        creations::inspect(&history.creations, captured)?;
        let current = self.describe(captured, Some(plan), &history, vec![])?;
        if self.confirmation.is_none()
            || current["confirmation"].as_str() != self.confirmation.as_deref()
        {
            return Err(
                "Project changed since preview. Review the updated details before deleting.".into(),
            );
        }
        Ok((history.fingerprint, history.creations))
    }

    fn describe(
        &self,
        captured: &CapturedDeletion,
        plan: Option<&mut ProjectDeletionPlan>,
        history: &HistoryPreview,
        mut blockers: Vec<String>,
    ) -> Result<Value, String> {
        if history.recovery_pending {
            blockers.push(
                "Finish or recover the pending review opening, merge or sync, then check again."
                    .into(),
            );
        }
        let (mut losses, mut evidence) = if plan.is_some() {
            loss::inspect(&captured.workspaces)
        } else {
            Default::default()
        };
        if plan.is_some() {
            for (id, path) in &self.runs {
                let (risk, digest) = loss::run_checkout(path, &self.repo_path);
                losses.insert(id.clone(), risk);
                if let Some(digest) = digest {
                    evidence.insert(path.clone(), digest);
                }
            }
        }
        let mut rows = workspace_rows(captured, self, &losses, history);
        if self.files_busy {
            show_creation_wait(&mut rows, &mut blockers, history);
        }
        let mut result = json!({
            "project_id": captured.plan.project_id,
            "project_name": self.project_name,
            "workspaces": rows,
            "agents": self.agents,
            "conversations": self.conversations.len(),
            "tasks": history.tasks,
            "cancelled_creations": if plan.is_some() { history.creations.len() } else { 0 },
            "kept_paths": self.kept,
            "blockers": blockers,
            "retryable": !self.blockers.is_empty(),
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
                    losses
                        .values()
                        .map(|loss| &loss.status_evidence)
                        .collect::<Vec<_>>(),
                    history
                        .creations
                        .iter()
                        .map(|r| (r.command_id, r.revision))
                        .collect::<Vec<_>>(),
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

/// Journaled workspaces can still be private while a writer is creating
/// them. Their names belong in the wait message only, never in deletion authority.
fn show_creation_wait(rows: &mut Vec<Value>, blockers: &mut Vec<String>, history: &HistoryPreview) {
    for record in &history.creations {
        let reserved = &record.execution["workspace"];
        let (Some(id), Some(name)) = (reserved["id"].as_str(), reserved["name"].as_str()) else {
            continue;
        };
        if rows.iter().any(|row| row["id"] == id) {
            continue;
        }
        let mut row = loss_row(id, name, None, history, true);
        row["provisioning"] = json!(true);
        rows.push(row);
    }
    let mut messages = rows
        .iter()
        .filter(|row| row["provisioning"] == true)
        .filter_map(|row| row["name"].as_str())
        .map(|name| {
            format!("{name} is still being created. You can delete the project when it’s ready.")
        })
        .peekable();
    if messages.peek().is_some() {
        // Replace the generic file wait. Keep independent blockers.
        blockers.splice(..1, messages);
    }
}

fn workspace_rows(
    captured: &CapturedDeletion,
    inputs: &Inputs,
    losses: &BTreeMap<String, loss::Loss>,
    history: &HistoryPreview,
) -> Vec<Value> {
    let mut rows = Vec::new();
    for w in &captured.workspaces {
        if inputs.original_checkouts.contains(&w.id) && !history.reviews.contains(&w.id) {
            continue;
        }
        let creating = w.status == WorkspaceStatus::Provisioning;
        let mut row = loss_row(
            &w.id,
            &w.name,
            losses.get(&w.id),
            history,
            w.managed && creating,
        );
        row["locked"] = json!(w.locked);
        row["provisioning"] = json!(inputs.files_busy && creating);
        rows.push(row);
    }
    for (id, path) in &inputs.runs {
        if captured.plan.workspace_ids.contains(id) {
            continue;
        }
        let name = format!("Checkout {}", path.display());
        rows.push(loss_row(id, &name, losses.get(id), history, false));
    }
    rows.sort_by_key(|row| {
        row["unchecked"] == false
            && row["locked"] == false
            && row["unsaved_files"] == 0
            && row["unique_commits"] == 0
            && row["stashes"] == 0
            && row["open_reviews"] == 0
    });
    rows
}

fn loss_row(
    id: &str,
    name: &str,
    risk: Option<&loss::Loss>,
    history: &HistoryPreview,
    interrupted: bool,
) -> Value {
    let unknown = loss::Loss {
        unchecked: true,
        ..Default::default()
    };
    let risk = risk.unwrap_or(&unknown);
    json!({
        "id":id, "name":name, "locked":false, "provisioning":false,
        "unchecked": risk.unchecked || interrupted,
        "unsaved_files":risk.unsaved_files, "unique_commits":risk.unique_commits,
        "kept_commits":risk.kept_commits, "ignored_files":risk.ignored_files, "stashes":risk.stashes,
        "open_reviews":usize::from(history.reviews.contains(id)),
    })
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
        let history = self
            .store
            .project_history_preview(key)
            .map_err(|e| e.to_string())?;
        let mut plan = if blockers.is_empty() {
            creations::inspect(&history.creations, captured)
                .and_then(|()| preparation::complete_capture(captured))
                .map_err(|reason| blockers.push(reason))
                .ok()
        } else {
            None
        };
        inputs.describe(captured, plan.as_mut(), &history, blockers)
    }
}

/// A manifest path is insufficient proof of ownership. Reuse the same
/// registered storage and directory identities as workspace.delete.
pub(super) fn verify_storage(captured: &CapturedDeletion) -> Result<(), String> {
    captured
        .storage_roots
        .verify_project(&captured.plan.project_id)?;
    for root in &captured.plan.roots {
        match std::fs::symlink_metadata(root) {
            Ok(meta) if meta.is_symlink() => {
                return Err(format!(
                    "Remove the link at {} and check again.",
                    root.display()
                ))
            }
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                return Err(error.to_string())
            }
            _ => {}
        }
    }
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
