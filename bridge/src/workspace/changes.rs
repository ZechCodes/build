//! Track actual registry rows without turning status publication into a scan.
use super::*;
use crate::observation_changes::ChangeKeys;
use std::ops::{Deref, DerefMut};

pub(super) struct WorkspaceMutation<'a> {
    id: String,
    before: Workspace,
    current: &'a mut Workspace,
    changes: &'a ChangeKeys,
    placements: &'a WorkspacePlacements,
    topology: &'a mut HashMap<String, TopologyRegistration>,
}

impl Deref for WorkspaceMutation<'_> {
    type Target = Workspace;

    fn deref(&self) -> &Workspace {
        self.current
    }
}

impl DerefMut for WorkspaceMutation<'_> {
    fn deref_mut(&mut self) -> &mut Workspace {
        self.current
    }
}

impl Drop for WorkspaceMutation<'_> {
    fn drop(&mut self) {
        // A failed save that rolls its candidate back emits nothing. Mutators
        // that retain real checkpoint/physical changes keep their old semantics.
        if self.before != *self.current {
            self.placements.upsert(self.current);
            self.changes.mark(self.id.clone());
            self.topology
                .insert(self.id.clone(), TopologyRegistration::default());
        }
    }
}

impl WorkspaceRegistry {
    pub(crate) fn observation_changes(&self) -> &ChangeKeys {
        &self.observation_changes
    }

    pub(super) fn observed_workspace_mut(
        &mut self,
        id: &str,
    ) -> Result<WorkspaceMutation<'_>, String> {
        let current = self
            .workspaces
            .get_mut(id)
            .map(Arc::make_mut)
            .ok_or_else(|| format!("unknown workspace_id: {id}"))?;
        Ok(WorkspaceMutation {
            id: id.into(),
            before: current.clone(),
            current,
            changes: &self.observation_changes,
            placements: &self.placements,
            topology: &mut self.topology,
        })
    }

    pub(super) fn install_workspace(&mut self, workspace: Workspace) {
        self.install_shared_workspace(Arc::new(workspace));
    }

    pub(crate) fn install_shared_workspace(&mut self, workspace: Arc<Workspace>) {
        if !workspace.waiting_for_name {
            self.name_requests.remove(&workspace.id);
        }
        if self.workspaces.get(&workspace.id) != Some(&workspace) {
            self.placements.upsert(&workspace);
            self.observation_changes.mark(workspace.id.clone());
            self.topology
                .insert(workspace.id.clone(), TopologyRegistration::default());
            self.workspaces.insert(workspace.id.clone(), workspace);
        }
    }

    pub(super) fn install_reloaded_workspaces(
        &mut self,
        loaded: Option<HashMap<String, Workspace>>,
    ) {
        let refresh_legacy = loaded.is_some();
        let legacy = self.root.join(".legacy");
        let mut previous = std::mem::take(&mut self.workspaces);
        // reload() captured the active IDs before reading disk. Preserve
        // their prior rows even when a worker dropped its lease meanwhile.
        let mut rows: WorkspaceRows = self
            .manifest_publications
            .keys()
            .filter_map(|id| previous.remove(id).map(|row| (id.clone(), row)))
            .collect();
        let loaded = loaded
            .unwrap_or_default()
            .into_iter()
            .filter(|(id, _)| !self.manifest_publications.contains_key(id));
        for (id, mut workspace) in loaded {
            if !workspace.managed {
                refresh_adopted_record(&mut workspace, &legacy);
            }
            let row = match previous.remove(&id) {
                Some(old) if *old == workspace => old,
                _ => {
                    self.observation_changes.mark(id.clone());
                    self.topology
                        .insert(id.clone(), TopologyRegistration::default());
                    Arc::new(workspace)
                }
            };
            rows.insert(id, row);
        }
        for (id, mut workspace) in previous {
            if workspace.managed {
                self.topology.remove(&id);
                self.observation_changes.mark(id);
            } else {
                if refresh_legacy && refresh_adopted_record(Arc::make_mut(&mut workspace), &legacy)
                {
                    self.observation_changes.mark(id.clone());
                    self.topology
                        .insert(id.clone(), TopologyRegistration::default());
                }
                rows.insert(id, workspace);
            }
        }
        self.name_requests.retain(|id| {
            rows.get(id)
                .is_some_and(|workspace| workspace.waiting_for_name)
        });
        self.placements.reconcile(&rows);
        self.workspaces = rows;
    }
}

fn refresh_adopted_record(workspace: &mut Workspace, legacy: &Path) -> bool {
    let proof = fs::read(legacy.join(&workspace.id))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Workspace>(&bytes).ok());
    let Some(proof) = proof else {
        let changed = workspace.status != WorkspaceStatus::Ready || workspace.archived_at.is_some();
        workspace.status = WorkspaceStatus::Ready;
        workspace.archived_at = None;
        return changed;
    };
    let mut changed =
        workspace.status != WorkspaceStatus::Finished || workspace.archived_at != proof.archived_at;
    workspace.status = WorkspaceStatus::Finished;
    workspace.archived_at = proof.archived_at;
    for directory in &mut workspace.directories {
        let head = proof
            .directories
            .iter()
            .find(|candidate| candidate.source_id == directory.source_id)
            .and_then(|candidate| candidate.finished_head.clone());
        changed |= directory.finished_head != head;
        directory.finished_head = head;
    }
    changed
}
