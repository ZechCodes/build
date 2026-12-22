//! Reading every storage root's manifests into one staged set of rows.

use super::storage::StorageRoot;
use super::*;

type LoadedRows = HashMap<String, Workspace>;

impl WorkspaceRegistry {
    pub(super) fn load_workspace_records(&self) -> Result<Option<LoadedRows>, String> {
        if !self.root.exists() {
            return Ok(None);
        }
        let mut loaded = self.read_storage_root(self.storage.primary())?;
        for location in self.storage.locations() {
            loaded.extend(self.read_project_location(location));
        }
        Ok(Some(loaded))
    }

    /// One project's drive can be missing or damaged without costing any other
    /// workspace. Rows already known there stay until it can be read again.
    fn read_project_location(&self, location: &StorageRoot) -> LoadedRows {
        location
            .verify()
            .and_then(|()| self.read_storage_root(location))
            .unwrap_or_else(|error| {
                eprintln!("load workspace location: {error}");
                self.workspaces
                    .iter()
                    .filter(|(_, workspace)| workspace.managed && location.owns(&workspace.root))
                    .map(|(id, workspace)| (id.clone(), workspace.as_ref().clone()))
                    .collect()
            })
    }

    fn read_storage_root(&self, storage: &StorageRoot) -> Result<LoadedRows, String> {
        let registry_root = storage.resolve()?;
        let mut loaded = HashMap::new();
        let mut staged = HashMap::new();
        for project in storage.project_directories()? {
            for entry in read_dirs(&project)? {
                if crate::reclaim::containment::is_cleanup_marker(&entry.file_name()) {
                    if let Some(workspace) = self.read_staged_workspace_manifest(
                        &entry.path(),
                        &project,
                        &registry_root,
                    )? {
                        staged.insert(workspace.id.clone(), workspace);
                    }
                    continue;
                }
                if entry.file_type().map(|kind| !kind.is_dir()).unwrap_or(true) {
                    continue;
                }
                if let Some(workspace) =
                    self.read_workspace_manifest(storage, &entry.path(), &project, &registry_root)?
                {
                    loaded.insert(workspace.id.clone(), workspace);
                }
            }
        }
        // A staged row wins over anything recreated at the original path. Its
        // cleanup marker is the durable evidence that reclaim could not roll
        // the original workspace back without overwriting that replacement.
        loaded.extend(staged);
        Ok(loaded)
    }
}
