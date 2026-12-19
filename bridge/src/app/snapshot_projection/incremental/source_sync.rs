//! A sync-status tick patches the accepted list rows and their push payloads.
use super::*;
use crate::app::projects::ProjectSource;
use crate::changes::BoardLists;

impl AppState {
    pub(in crate::app) fn note_source_sync_status_changed(&self) {
        if self.defer_maintenance_notice(BoardLists::PROJECTS) {
            return;
        }
        if self.can_publish_snapshot_projection() {
            self.read_view.publish_current(|previous, version| {
                self.prepare_source_sync_statuses(previous, version)
            });
        }
        self.changes.note_board_lists(BoardLists::PROJECTS);
    }

    fn prepare_source_sync_statuses(
        &self,
        previous: &ReadView,
        version: u64,
    ) -> Option<SnapshotDelta> {
        let mut cache = previous.global.as_deref()?.clone();
        let projects_changed = self.patch_project_sync_statuses(&mut cache);
        let environments = self.patch_environment_sync_statuses(&cache);
        if !projects_changed && environments.is_none() {
            return None;
        }
        let mut delta = SnapshotDelta::new(version);
        if let Some(environments) = environments {
            let mut board = previous.get_shared("board.list", "")?.fields()?.clone();
            board.insert("environments".into(), environments.clone());
            delta = delta
                .put_shared("board.list", "", SharedJson::object(board))
                .put_shared(
                    "environment.list",
                    "",
                    SharedJson::object([("environments".into(), environments.clone())]),
                );
            cache
                .board_fields
                .insert("environments".into(), environments);
        }
        let projects = rows::array(&cache.projects);
        if projects_changed {
            if let Some(layout) = &mut cache.layout {
                Arc::make_mut(layout).refresh_source_sync_statuses(self);
            }
            delta = delta.put_shared(
                "project.list",
                "",
                SharedJson::object([("projects".into(), projects.clone())]),
            );
        }
        let facts = (*previous.facts)
            .clone()
            .with_source_sync_lists(projects, cache.board_fields["environments"].clone());
        Some(delta.set_global(Arc::new(cache)).set_facts(Arc::new(facts)))
    }

    fn patch_project_sync_statuses(&self, cache: &mut GlobalProjection) -> bool {
        let mut changed = false;
        for row in &mut cache.projects {
            let Some(project) = self.projects.get(&row.id) else {
                continue;
            };
            let value = row.value.leaf().expect("project row is a rendered leaf");
            if let Some(value) = patch_status_row(value, &project.sources) {
                *row = rows::Row::new("project_id", value);
                changed = true;
            }
        }
        changed
    }

    fn patch_environment_sync_statuses(&self, cache: &GlobalProjection) -> Option<SharedJson> {
        let mut changed = false;
        let mut environments = cache.board_fields["environments"].leaf()?.clone();
        for row in environments.as_array_mut()? {
            let Some(environment) = row["environment_id"]
                .as_str()
                .and_then(|id| self.projects.environment(id))
            else {
                continue;
            };
            if let Some(value) = patch_status_row(row, &environment.sources) {
                *row = value;
                changed = true;
            }
        }
        changed.then(|| SharedJson::value(environments))
    }
}

pub(super) fn patch_status_row(row: &Value, sources: &[ProjectSource]) -> Option<Value> {
    let mut updated = None;
    for (index, item) in row["sources"].as_array()?.iter().enumerate() {
        let Some(source) = sources.iter().find(|source| {
            item["id"] == source.id
                && item["path"] == source.path.display().to_string()
                && item["base_branch"] == source.base_branch
                && item["is_git"] == source.is_git
        }) else {
            continue;
        };
        let sync = json!(source.sync_status);
        if item["sync"] != sync {
            updated.get_or_insert_with(|| row.clone())["sources"][index]["sync"] = sync;
        }
    }
    updated
}
