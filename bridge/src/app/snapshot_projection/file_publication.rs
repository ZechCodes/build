//! Sparse publication for file replacements within a known checkout layout.
use super::{AppState, BTreeSet, SnapshotDelta};
use std::path::{Path, PathBuf};

impl AppState {
    pub(in crate::app) fn publish_file_save_snapshot(
        &self,
        recorded_root: &Path,
        root: &Path,
        file: &Path,
    ) -> bool {
        if !self.can_publish_snapshot_projection()
            || !self.snapshot_observations.pending_owners.is_empty()
            || !self.workspaces.observation_changes().is_empty()
            || self.maintenance_notice.get().is_some()
        {
            return false;
        }
        let previous = self.read_view.load();
        if previous.global.is_none() || previous.observations.is_none() {
            return false;
        }
        let Some(workspaces) = self.file_save_workspace_ids(recorded_root, root, file) else {
            return false;
        };
        if workspaces.is_empty() {
            return true;
        }
        let _ownership = self.begin_snapshot_ownership();
        let delta =
            SnapshotDelta::new(self.read_view.next_version()).based_on_projection(&previous);
        let delta = self.prepare_workspace_snapshot_details_for_ids(delta, &previous, workspaces);
        self.publish_projection_observed(&delta, |_| {})
    }

    fn file_save_workspace_ids(
        &self,
        recorded_root: &Path,
        root: &Path,
        file: &Path,
    ) -> Option<BTreeSet<String>> {
        let paths = self.snapshot_ownership_paths();
        // The prepare stage resolved the destination root off-lock. If its
        // observation differs, other path aliases may also be out of date.
        if paths.get(recorded_root).map(PathBuf::as_path) != Some(root) {
            return None;
        }
        let mut affected = BTreeSet::new();
        for workspace in self.workspaces.iter() {
            let roots = std::iter::once(&workspace.root).chain(
                workspace
                    .directories
                    .iter()
                    .map(|directory| &directory.path),
            );
            let mut touched = false;
            for path in roots {
                touched |= file.starts_with(paths.get(path)?);
            }
            if touched {
                affected.insert(workspace.id.clone());
            }
        }
        Some(affected)
    }
}
