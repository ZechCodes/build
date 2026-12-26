//! Inventory and record admission on the deferred blocking lane.
use super::admission::CapturedDeletion;
use super::*;
use crate::app::git::deferred::DeferredGitWork;
use std::sync::Mutex;

enum Preparation {
    New(CapturedDeletion),
    Resume(ProjectDeletion),
}
pub(super) struct PrepareDeletion {
    preparation: Preparation,
    store: Store,
    operation: DeletionOperation,
    sources: Vec<PathBuf>,
    records: Mutex<Option<Vec<ProjectDeletion>>>,
    cancelled: Mutex<Vec<crate::store::MutationRecord>>,
    prior: Vec<ProjectDeletion>,
    failure: DeletionFailure,
    handed_on: HandedOn,
    #[cfg(test)]
    gate: Option<crate::app::OffLockGate>,
}
impl PrepareDeletion {
    pub(super) fn new(
        app: &AppState,
        captured: CapturedDeletion,
        operation: DeletionOperation,
    ) -> Result<Self, String> {
        let sources = captured.sources.clone();
        Self::capture(app, Preparation::New(captured), operation, sources)
    }
    pub(super) fn resume(
        app: &AppState,
        deletion: ProjectDeletion,
        operation: DeletionOperation,
    ) -> Result<Self, String> {
        Self::capture(
            app,
            Preparation::Resume(deletion),
            operation,
            app.deletion_sources(),
        )
    }
    fn capture(
        app: &AppState,
        preparation: Preparation,
        operation: DeletionOperation,
        sources: Vec<PathBuf>,
    ) -> Result<Self, String> {
        Ok(Self {
            preparation,
            store: app.store.clone().ok_or("missing deletion store")?,
            operation,
            sources,
            records: Mutex::new(None),
            cancelled: Mutex::default(),
            prior: app.project_deletion_cache.clone(),
            failure: DeletionFailure::capture(app),
            handed_on: HandedOn::default(),
            #[cfg(test)]
            gate: app.off_lock_gate.clone(),
        })
    }
    fn prepare(&self) -> Result<ProjectDeletion, String> {
        match &self.preparation {
            Preparation::New(captured) => {
                #[cfg(test)]
                if let Some(gate) = &self.gate {
                    gate.arrive();
                }
                if captured.preview.is_none()
                    && pending_creation(&self.store, &captured.plan.project_key)?
                {
                    return Err(crate::reclaim::BUSY.into());
                }
                self.failure.check("record")?;
                let mut plan = complete_capture(captured)?;
                if let Some(inputs) = &captured.preview {
                    let (history, records) = inputs.verify(&self.store, captured, &mut plan)?;
                    let deletion = self
                        .store
                        .writer()
                        .begin_checked_project_deletion(plan, Some(&history), &records)
                        .map_err(|e| e.to_string())?;
                    *self.cancelled.lock().unwrap() = records;
                    return Ok(deletion);
                }
                self.store
                    .writer()
                    .begin_project_deletion(plan)
                    .map_err(|e| e.to_string())
            }
            Preparation::Resume(deletion) => {
                validate_plan(&self.store, deletion, &self.sources)?;
                Ok(deletion.clone())
            }
        }
    }
}
impl DeferredGitWork for PrepareDeletion {
    fn run(&self, _: &Value) -> Result<Value, String> {
        let result = self.prepare();
        let mut records = self
            .store
            .writer()
            .project_deletions()
            .unwrap_or_else(|_| self.prior.clone());
        if let Ok(deletion) = &result {
            records.retain(|record| record.command_id != deletion.command_id);
            records.push(deletion.clone());
        }
        *self.records.lock().unwrap() = Some(records);
        result.map(|deletion| json!(deletion))
    }
    fn settle(&self, app: &mut AppState, value: Value) -> Result<crate::app::VerbReply, String> {
        self.operation.check(app)?;
        if let Some(records) = self.records.lock().unwrap().clone() {
            app.publish_deletion_records(&self.operation.id, records);
        }
        let deletion: ProjectDeletion = serde_json::from_value(value).map_err(|e| e.to_string())?;
        // Only this checked owner's successful journal admission hands off
        // provisional authority. Publishing any other record cannot do so.
        app.release_deleted_creations(&self.cancelled.lock().unwrap());
        app.project_deletion_provisional.remove(&self.operation.id);
        app.refresh_deletion_fences();
        app.publish_read_metadata();
        self.operation.report("stopping");
        let retirement = app.deletion_retirement(deletion, self.operation.clone())?;
        Ok(self.handed_on.hand_on(retirement))
    }
    fn invalidates_on_error(&self) -> bool {
        true
    }
    fn invalidate(&self, app: &mut AppState) {
        if self.operation.check(app).is_err() {
            return;
        }
        if let Some(records) = self.records.lock().unwrap().clone() {
            app.publish_deletion_records(&self.operation.id, records);
        }
        if !self.handed_on.get() {
            self.operation.finish(app);
        }
    }
}
pub(super) fn pending_creation(store: &Store, key: &str) -> Result<bool, String> {
    Ok(store
        .writer()
        .pending_creations()
        .map_err(|e| e.to_string())?
        .iter()
        .any(|record| record.execution["project_key"].as_str() == Some(key)))
}

pub(super) fn complete_capture(captured: &CapturedDeletion) -> Result<ProjectDeletionPlan, String> {
    // Resolving the roots below would name whatever a link stands for.
    refuse_linked_library(&captured.library)?;
    if captured.preview.is_some() {
        preview::verify_storage(captured)?;
    }
    let mut plan = captured.plan.clone();
    plan.roots = plan
        .roots
        .iter()
        .map(|p| AppState::canonical_root(p))
        .collect();
    validate_paths(&plan.roots, &captured.sources, &captured.workspaces)?;
    // Before the deletion is recorded: a refusal leaves the project as it was.
    let candidates = captured.candidates.iter();
    crate::isolation::location_lock::verify_all_removable(
        &captured.storage_roots,
        candidates.map(|(source, path, _)| (source.as_path(), path.as_path())),
    )
    .map_err(|e| format!("Project deletion refused: {e}. Retry project.delete"))?;
    for (source, path, registry_root) in &captured.candidates {
        let Some(isolation) = crate::isolation::Isolation::of(path) else {
            continue;
        };
        let registered_name =
            crate::isolation::checkout_name(path).ok_or("checkout has no registration name")?;
        if captured.preview.is_some() {
            crate::isolation::WorktreeBackend::default()
                .verify_recorded(source, path, &registered_name)
                .map_err(|error| {
                    format!(
                        "Restore the repository at {} and check again. {error}",
                        source.display()
                    )
                })?;
            crate::isolation::location_lock::verify_project_checkout(
                &captured.storage_roots,
                source,
                path,
                &registered_name,
            )
            .map_err(|e| e.to_string())?;
        }
        plan.checkouts.push(crate::store::ProjectDeletionCheckout {
            source: source.clone(),
            path: path.clone(),
            registry_root: registry_root.clone(),
            registered_name,
            isolation,
            git_evidence: None,
        });
    }
    plan.lock_markers = plan
        .lock_markers
        .iter()
        .map(|path| {
            let parent = path.parent().ok_or("invalid workspace marker parent")?;
            let name = path.file_name().ok_or("invalid workspace marker name")?;
            Ok(crate::worktree::canonical_planned_path(parent).join(name))
        })
        .collect::<Result<Vec<_>, String>>()?;
    plan.inventory = capture_plan_inventory(&plan)?;
    Ok(plan)
}
/// Build never links a project's library folder, so what a link there leads to
/// is not Build's to delete. Only that folder is asked: the state folder above
/// it may be a link.
fn refuse_linked_library(library: &std::path::Path) -> Result<(), String> {
    match std::fs::symlink_metadata(library) {
        Ok(found) if found.is_symlink() => Err(format!(
            "Project deletion refused: its library folder {} is a link. Nothing was deleted. \
             Remove the link, then retry project.delete",
            library.display()
        )),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!(
            "Project deletion refused: inspect library folder {}: {error}. Retry project.delete",
            library.display()
        )),
    }
}
fn validate_paths(
    roots: &[PathBuf],
    sources: &[PathBuf],
    workspaces: &[crate::workspace::Workspace],
) -> Result<(), String> {
    let sources: Vec<_> = sources
        .iter()
        .map(|p| AppState::canonical_root(p))
        .collect();
    if roots
        .iter()
        .any(|root| sources.iter().any(|source| source.starts_with(root)))
    {
        return Err("Cannot delete a workspace containing a source repository".into());
    }
    for w in workspaces.iter().filter(|w| w.managed) {
        let root = AppState::canonical_root(&w.root);
        if w.directories
            .iter()
            .any(|d| !AppState::canonical_root(&d.path).starts_with(&root))
        {
            return Err(
                "Cannot delete a workspace whose source checkout resolves outside its managed root"
                    .into(),
            );
        }
    }
    Ok(())
}
