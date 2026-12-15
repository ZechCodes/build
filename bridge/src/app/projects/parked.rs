//! A project whose folder is away is parked, never forgotten.
//!
//! A boot that cannot find a configured project's folder does not load it,
//! because nothing in it can be read. It keeps the project's configuration
//! as it was written, saves it back on every save, and looks again whenever
//! something would need the project: a worker starting, the project list,
//! the project's own conversation, and the source-sync timer. The moment the
//! folder is back the project is loaded under its own id, and every owner a
//! boot could bind to no project — the project's own conversation among them,
//! with its pin and workers — is bound to it again.

use super::configured_primary_path;
use crate::app::AppState;
use serde_json::Value;

impl AppState {
    /// Load every parked project whose folder is back, and answer their ids.
    pub(in crate::app) fn revive_parked_projects(&mut self) -> Vec<String> {
        let returned = Self::probe_parked_projects(self.projects.parked().to_vec());
        self.revive_observed_projects(returned)
    }

    pub(in crate::app) fn probe_parked_projects(mut parked: Vec<Value>) -> Vec<Value> {
        parked.retain(|entry| {
            configured_primary_path(entry).is_some_and(|path| std::path::Path::new(path).exists())
        });
        parked
    }

    pub(in crate::app) fn revive_observed_projects(&mut self, returned: Vec<Value>) -> Vec<String> {
        if returned.is_empty()
            || !self
                .projects
                .parked()
                .iter()
                .any(|entry| returned.contains(entry))
        {
            return Vec::new();
        }
        if let Err(error) = self.mark_device_lifecycle_dirty() {
            eprintln!("device sync project revival: {error}");
            return Vec::new();
        }
        self.device_lifecycle_holds += 1;
        // Match the complete captured configuration. Restoration checks the
        // live deletion fence and re-parks folders that have disappeared.
        let returned = self
            .projects
            .take_returned(|entry| returned.contains(entry));
        let revived: Vec<String> = returned
            .iter()
            .filter_map(|entry| self.restore_configured_project(entry))
            .collect();
        for project_id in &revived {
            self.projects.bind_retained_entities(project_id);
        }
        if !revived.is_empty() {
            self.note_board_lists_changed(crate::changes::BoardLists::PROJECTS);
        }
        self.device_lifecycle_holds -= 1;
        self.settle_device_lifecycle();
        revived
    }
}
